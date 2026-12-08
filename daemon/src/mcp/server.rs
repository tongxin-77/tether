//! daemon 侧的 `-mcp` 管道服务：每个 `tetherd mcp` 桥一条连接，首条为 Hello（5 秒内），回 Welcome（解析出的工作区），
//! 之后每个 Call 各自在任务中执行，结果经单一写任务回写（同一连接可并发）。与主管道分开，旧 daemon 没有此管道，桥据此识别旧版本

use std::{sync::Arc, time::Duration};

use proto::mcp::{BridgeMsg, DaemonMsg, MCP_PROTO, pipe_name_for};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::windows::named_pipe::{NamedPipeServer, ServerOptions},
    sync::mpsc,
};

use super::tools::{self, Ctx};
use crate::{session::Shared, workspace};

const HELLO_TIMEOUT: Duration = Duration::from_secs(5);

pub async fn serve(state: Shared) {
    let name = pipe_name_for(&proto::pipe_name());
    let mut server = match ServerOptions::new().first_pipe_instance(true).create(&name) {
        Ok(s) => s,
        Err(e) => return log!("MCP 管道 {name} 创建失败：{e}"),
    };
    log!("MCP 管道监听 {name}");
    let mut conn = 0u64;
    loop {
        let connected = server.connect().await;
        let next = match ServerOptions::new().create(&name) {
            Ok(s) => s,
            Err(e) => return log!("创建 MCP 管道实例失败：{e}"),
        };
        let pipe = std::mem::replace(&mut server, next);
        if let Err(e) = connected {
            log!("等待 MCP 连接失败：{e}");
            continue;
        }
        conn += 1;
        tokio::spawn(handle(state.clone(), pipe, conn));
    }
}

async fn handle(state: Shared, pipe: NamedPipeServer, conn: u64) {
    let (rd, mut wr) = tokio::io::split(pipe);
    let mut lines = BufReader::new(rd).lines();
    let hello = match tokio::time::timeout(HELLO_TIMEOUT, lines.next_line()).await {
        Ok(Ok(Some(line))) => serde_json::from_str::<BridgeMsg>(&line).ok(),
        _ => None,
    };
    let Some(BridgeMsg::Hello { session, project_dir, cwd, pid, version, .. }) = hello else {
        return log!("MCP #{conn}：首条消息不是 Hello，断开");
    };
    let view: workspace::SessionView = {
        let st = state.lock().unwrap();
        st.sessions.iter().map(|(id, s)| (*id, crate::session::is_local(&st, *id), s.info.cwd.clone())).collect()
    };
    let ws = tokio::task::spawn_blocking(move || workspace::resolve(&view, session, project_dir.as_deref(), cwd.as_deref()))
        .await
        .unwrap_or_else(|e| Err(e.to_string()));
    log!(
        "MCP #{conn} 已连接（桥 pid {pid}，版本 {version}，会话 {session:?}）：{}",
        match &ws {
            Ok(w) => format!("工作区 {}", w.display),
            Err(e) => format!("无工作区：{e}"),
        }
    );
    let welcome = DaemonMsg::Welcome {
        proto: MCP_PROTO,
        version: env!("CARGO_PKG_VERSION").into(),
        workspace: ws.as_ref().ok().map(|w| w.display.clone()),
        session: ws.as_ref().ok().and_then(|w| w.session),
        error: ws.as_ref().err().cloned(),
    };
    let (tx, mut rx) = mpsc::unbounded_channel::<DaemonMsg>();
    let _ = tx.send(welcome);
    tokio::spawn(async move {
        while let Some(msg) = rx.recv().await {
            let Ok(line) = serde_json::to_string(&msg) else { continue };
            if wr.write_all((line + "\n").as_bytes()).await.is_err() {
                break;
            }
        }
    });
    let ctx = Arc::new(Ctx::new(conn, ws));
    while let Ok(Some(line)) = lines.next_line().await {
        match serde_json::from_str::<BridgeMsg>(&line) {
            Ok(BridgeMsg::Call { id, tool, args }) => {
                let (state, ctx, tx) = (state.clone(), ctx.clone(), tx.clone());
                tokio::spawn(async move {
                    let (text, is_error) = match tools::call(&state, &ctx, &tool, &args).await {
                        Ok(t) => (t, false),
                        Err(e) => (e, true),
                    };
                    let _ = tx.send(DaemonMsg::Result { id, text, is_error });
                });
            }
            Ok(BridgeMsg::Hello { .. }) => {}
            Err(e) => log!("MCP #{conn}：无法解析消息：{e}"),
        }
    }
    log!("MCP #{conn} 已断开");
}
