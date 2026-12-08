//! `tetherd mcp`：由 Claude Code 等 MCP 客户端以 stdio 启动。initialize / ping / tools/list 在本进程直接回复，
//! tools/call 经 `-mcp` 管道转给常驻 daemon（首次调用时连接，断开后下次调用重连）。stdout 只写 JSON-RPC，日志只写 daemon.log

use std::{
    collections::HashMap,
    io::{BufRead, Write},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use proto::mcp::{BridgeMsg, DaemonMsg, MCP_PROTO, pipe_name_for};
use serde_json::Value;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader, WriteHalf},
    net::windows::named_pipe::{ClientOptions, NamedPipeClient},
    sync::{mpsc, oneshot},
};

use super::jsonrpc::{self, Route};

const ERROR_PIPE_BUSY: i32 = 231;
const CONNECT_LIMIT: Duration = Duration::from_secs(1);
const WELCOME_TIMEOUT: Duration = Duration::from_secs(5);

type Pending = Arc<Mutex<HashMap<u64, oneshot::Sender<(String, bool)>>>>;

pub fn run() {
    let config = crate::config::load();
    if let Some(l) = &config.locale {
        crate::i18n::set(l);
    }
    let Ok(rt) = tokio::runtime::Builder::new_current_thread().enable_all().build() else { return };
    rt.block_on(main_loop());
}

/// 每行一条 JSON-RPC 消息写 stdout 并立即 flush
fn write_out(line: &str) {
    let mut out = std::io::stdout().lock();
    let _ = out.write_all(line.as_bytes());
    let _ = out.write_all(b"\n");
    let _ = out.flush();
}

async fn main_loop() {
    let (tx, mut rx) = mpsc::unbounded_channel::<String>();
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            if tx.send(line).is_err() {
                break;
            }
        }
    });
    let tools = super::tools::definitions();
    let link = Arc::new(Link::from_env());
    log!("[mcp {}] 桥启动，管道 {}", std::process::id(), link.pipe);
    let mut inflight = Vec::new();
    while let Some(line) = rx.recv().await {
        match jsonrpc::route(&line, &tools) {
            Route::Reply(s) => write_out(&s),
            Route::Ignore => {}
            Route::Call { id, name, args } => {
                let link = link.clone();
                inflight.push(tokio::spawn(async move {
                    let (text, is_error) = link.call(&name, args).await;
                    write_out(&jsonrpc::tool_result(&id, &text, is_error));
                }));
                inflight.retain(|h| !h.is_finished());
            }
        }
    }
    // stdin 关闭：等已发出的调用回完（最多 5 秒）再退出
    let _ = tokio::time::timeout(Duration::from_secs(5), async {
        for h in inflight {
            let _ = h.await;
        }
    })
    .await;
    log!("[mcp {}] stdin 已关闭，退出", std::process::id());
}

struct Conn {
    writer: tokio::sync::Mutex<WriteHalf<NamedPipeClient>>,
    pending: Pending,
    alive: Arc<AtomicBool>,
}

struct Link {
    /// 主管道全名
    pipe: String,
    session: Option<u32>,
    project_dir: Option<String>,
    cwd: Option<String>,
    conn: tokio::sync::Mutex<Option<Arc<Conn>>>,
    next: AtomicU64,
}

impl Link {
    fn from_env() -> Self {
        let env = |k: &str| std::env::var(k).ok().filter(|v| !v.trim().is_empty());
        Self {
            pipe: env("TETHER_PIPE").map(|p| crate::claude::pipe_path(&p)).unwrap_or_else(proto::pipe_name),
            session: env("TETHER_SESSION").and_then(|s| s.trim().parse().ok()),
            project_dir: env("CLAUDE_PROJECT_DIR"),
            cwd: std::env::current_dir().ok().map(|d| d.display().to_string()),
            conn: tokio::sync::Mutex::new(None),
            next: AtomicU64::new(1),
        }
    }

    /// 转发一次工具调用；连接 / 发送失败作为错误结果返回
    async fn call(&self, tool: &str, args: Value) -> (String, bool) {
        let conn = match self.conn().await {
            Ok(c) => c,
            Err(e) => return (e, true),
        };
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        conn.pending.lock().unwrap().insert(id, tx);
        let line = serde_json::to_string(&BridgeMsg::Call { id, tool: tool.into(), args }).unwrap_or_default() + "\n";
        if conn.writer.lock().await.write_all(line.as_bytes()).await.is_err() {
            conn.alive.store(false, Ordering::Relaxed);
            conn.pending.lock().unwrap().remove(&id);
            return (tr!("mcp.daemon_not_running"), true);
        }
        rx.await.unwrap_or_else(|_| (tr!("mcp.daemon_not_running"), true))
    }

    async fn conn(&self) -> Result<Arc<Conn>, String> {
        let mut guard = self.conn.lock().await;
        if let Some(c) = guard.as_ref().filter(|c| c.alive.load(Ordering::Relaxed)) {
            return Ok(c.clone());
        }
        let c = Arc::new(self.connect().await?);
        *guard = Some(c.clone());
        Ok(c)
    }

    async fn connect(&self) -> Result<Conn, String> {
        let name = pipe_name_for(&self.pipe);
        let deadline = Instant::now() + CONNECT_LIMIT;
        let client = loop {
            match ClientOptions::new().open(&name) {
                Ok(c) => break c,
                Err(e) if e.raw_os_error() == Some(ERROR_PIPE_BUSY) && Instant::now() < deadline => {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    // 主管道还在：daemon 是没有 MCP 管道的旧版本。只打开即关闭，旧 daemon 读到 EOF 直接结束该连接，不影响 GUI
                    let main_alive = match std::fs::OpenOptions::new().write(true).open(&self.pipe) {
                        Ok(_) => true,
                        Err(e) => e.raw_os_error() == Some(ERROR_PIPE_BUSY),
                    };
                    return Err(if main_alive { tr!("mcp.old_daemon") } else { tr!("mcp.daemon_not_running") });
                }
                Err(e) => {
                    log!("[mcp {}] 连接 {name} 失败：{e}", std::process::id());
                    return Err(tr!("mcp.daemon_not_running"));
                }
            }
        };
        let (rd, mut wr) = tokio::io::split(client);
        let hello = BridgeMsg::Hello {
            proto: MCP_PROTO,
            version: env!("CARGO_PKG_VERSION").into(),
            session: self.session,
            project_dir: self.project_dir.clone(),
            cwd: self.cwd.clone(),
            pid: std::process::id(),
        };
        let line = serde_json::to_string(&hello).unwrap_or_default() + "\n";
        wr.write_all(line.as_bytes()).await.map_err(|_| tr!("mcp.daemon_not_running"))?;
        let mut lines = BufReader::new(rd).lines();
        let welcome = match tokio::time::timeout(WELCOME_TIMEOUT, lines.next_line()).await {
            Ok(Ok(Some(l))) => serde_json::from_str::<DaemonMsg>(&l).ok(),
            _ => None,
        };
        let Some(DaemonMsg::Welcome { proto, workspace, error, .. }) = welcome else { return Err(tr!("mcp.daemon_not_running")) };
        if proto < MCP_PROTO {
            return Err(tr!("mcp.old_daemon"));
        }
        log!("[mcp {}] 已连接 daemon：工作区 {workspace:?}，错误 {error:?}", std::process::id());
        let pending: Pending = Arc::default();
        let alive = Arc::new(AtomicBool::new(true));
        let (p, a) = (pending.clone(), alive.clone());
        tokio::spawn(async move {
            while let Ok(Some(line)) = lines.next_line().await {
                if let Ok(DaemonMsg::Result { id, text, is_error }) = serde_json::from_str(&line)
                    && let Some(tx) = p.lock().unwrap().remove(&id)
                {
                    let _ = tx.send((text, is_error));
                }
            }
            // 断开：未回复的调用以错误结束，下次调用重连
            a.store(false, Ordering::Relaxed);
            for (_, tx) in p.lock().unwrap().drain() {
                let _ = tx.send((tr!("mcp.daemon_not_running"), true));
            }
        });
        Ok(Conn { writer: tokio::sync::Mutex::new(wr), pending, alive })
    }
}
