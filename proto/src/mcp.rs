//! MCP 桥（`tetherd mcp`，由 Claude Code 等以 stdio 启动）与常驻 daemon 之间的协议：
//! 独立的 `<主管道名>-mcp` 管道，换行分隔 JSON。工具名与参数原样透传，新旧 daemon 总能按 id 回复

use serde::{Deserialize, Serialize};

/// -mcp 管道协议版本，与 PROTO_VERSION 独立
pub const MCP_PROTO: u32 = 1;

/// 主管道名（含 `\\.\pipe\` 前缀）→ MCP 管道名
pub fn pipe_name_for(main: &str) -> String {
    format!("{main}-mcp")
}

/// 桥 → daemon
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum BridgeMsg {
    /// 连接后的首条消息
    Hello {
        proto: u32,
        version: String,
        /// TETHER_SESSION
        #[serde(default)]
        session: Option<u32>,
        /// CLAUDE_PROJECT_DIR
        #[serde(default)]
        project_dir: Option<String>,
        /// 桥进程 cwd
        #[serde(default)]
        cwd: Option<String>,
        pid: u32,
    },
    /// 工具调用：tool / args 即 MCP tools/call 的 name / arguments
    Call {
        id: u64,
        tool: String,
        #[serde(default)]
        args: serde_json::Value,
    },
}

/// daemon → 桥
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum DaemonMsg {
    /// 回复 Hello：workspace 为解析出的工作区根；error 非空表示无法确定工作区（工具调用将得到同样错误）
    Welcome {
        proto: u32,
        version: String,
        #[serde(default)]
        workspace: Option<String>,
        #[serde(default)]
        session: Option<u32>,
        #[serde(default)]
        error: Option<String>,
    },
    /// 工具结果文本（已格式化给模型读）；is_error 对应 MCP isError
    Result { id: u64, text: String, is_error: bool },
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bridge_messages_json() {
        let call: BridgeMsg = serde_json::from_str(r#"{"type":"call","id":3,"tool":"find_files"}"#).unwrap();
        let BridgeMsg::Call { id: 3, tool, args } = call else { panic!() };
        assert_eq!((tool.as_str(), args), ("find_files", serde_json::Value::Null));
        let hello = BridgeMsg::Hello { proto: MCP_PROTO, version: "1".into(), session: Some(2), project_dir: None, cwd: None, pid: 9 };
        assert_eq!(
            serde_json::to_string(&hello).unwrap(),
            r#"{"type":"hello","proto":1,"version":"1","session":2,"projectDir":null,"cwd":null,"pid":9}"#
        );
        let r: DaemonMsg = serde_json::from_str(r#"{"type":"result","id":1,"text":"x","isError":true}"#).unwrap();
        assert!(matches!(r, DaemonMsg::Result { id: 1, is_error: true, .. }));
        assert_eq!(pipe_name_for(r"\\.\pipe\a"), r"\\.\pipe\a-mcp");
    }
}
