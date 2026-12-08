//! MCP 的 JSON-RPC 2.0 分发（stdio，换行分隔）：只实现 initialize / ping / tools/list / tools/call 与通知；
//! 纯函数，桥据结果直接回复或把工具调用转给 daemon

use serde_json::{Value, json};

/// 支持的协议版本（新在前）；客户端请求其中之一时原样回显，否则回第一个
pub const VERSIONS: [&str; 4] = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const INSTRUCTIONS: &str = "Tether is the terminal workspace the user runs you in. Use search_text / find_files to search the \
current workspace (gitignore-aware, faster than shell grep), get_workspace_changes for uncommitted git changes, \
get_editor_context to see what the user has open or selected in Tether's editor, open_in_editor to show the user a file \
location, and notify_user to send a desktop notification.";

#[derive(Debug, PartialEq)]
pub enum Route {
    /// 直接回复这一行（不含换行）
    Reply(String),
    /// 工具调用，交给 daemon
    Call { id: Value, name: String, args: Value },
    /// 通知 / 响应 / 空行：不回复
    Ignore,
}

fn result(id: &Value, result: Value) -> String {
    json!({ "jsonrpc": "2.0", "id": id, "result": result }).to_string()
}

fn error(id: &Value, code: i32, message: &str, data: Option<Value>) -> String {
    let mut err = json!({ "code": code, "message": message });
    if let Some(d) = data {
        err["data"] = d;
    }
    json!({ "jsonrpc": "2.0", "id": id, "error": err }).to_string()
}

/// 工具调用的结果（模型能看到 isError 的原因，不用 JSON-RPC error）
pub fn tool_result(id: &Value, text: &str, is_error: bool) -> String {
    result(id, json!({ "content": [{ "type": "text", "text": text }], "isError": is_error }))
}

/// 分发一行输入；tools 为 tools/list 的工具定义数组
pub fn route(line: &str, tools: &Value) -> Route {
    let line = line.trim();
    if line.is_empty() {
        return Route::Ignore;
    }
    let msg: Value = match serde_json::from_str(line) {
        Ok(v) => v,
        Err(_) => return Route::Reply(error(&Value::Null, -32700, "Parse error", None)),
    };
    if msg.is_array() {
        return Route::Reply(error(&Value::Null, -32600, "Batch requests are not supported", None));
    }
    let Some(method) = msg.get("method").and_then(Value::as_str) else {
        // 客户端发来的响应（如对 server 请求的回复）：忽略
        if msg.get("result").is_some() || msg.get("error").is_some() {
            return Route::Ignore;
        }
        return Route::Reply(error(msg.get("id").unwrap_or(&Value::Null), -32600, "Invalid request", None));
    };
    // 没有 id 的是通知（notifications/initialized、notifications/cancelled 等），不回复
    let Some(id) = msg.get("id").filter(|id| !id.is_null()) else { return Route::Ignore };
    let params = msg.get("params").cloned().unwrap_or(Value::Null);
    match method {
        "initialize" => {
            let asked = params.get("protocolVersion").and_then(Value::as_str).unwrap_or_default();
            let version = VERSIONS.iter().find(|v| **v == asked).copied().unwrap_or(VERSIONS[0]);
            Route::Reply(result(
                id,
                json!({
                    "protocolVersion": version,
                    "capabilities": { "tools": { "listChanged": false } },
                    "serverInfo": { "name": "tether", "version": env!("CARGO_PKG_VERSION") },
                    "instructions": INSTRUCTIONS,
                }),
            ))
        }
        "ping" => Route::Reply(result(id, json!({}))),
        "tools/list" => Route::Reply(result(id, json!({ "tools": tools }))),
        "tools/call" => {
            let name = params.get("name").and_then(Value::as_str).unwrap_or_default();
            let known = tools.as_array().is_some_and(|ts| ts.iter().any(|t| t["name"] == name));
            if !known {
                return Route::Reply(error(id, -32602, &format!("Unknown tool: {name}"), None));
            }
            let args = params.get("arguments").cloned().filter(|a| !a.is_null()).unwrap_or_else(|| json!({}));
            Route::Call { id: id.clone(), name: name.into(), args }
        }
        // 2026-07-28 起的 server/discover 及其它方法：-32601，双版本客户端据此退回 initialize 握手
        _ => Route::Reply(error(id, -32601, &format!("Method not found: {method}"), Some(json!({ "supportedVersions": VERSIONS })))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tools() -> Value {
        crate::mcp::tools::definitions()
    }

    fn reply(line: &str) -> Value {
        match route(line, &tools()) {
            Route::Reply(s) => serde_json::from_str(&s).unwrap(),
            r => panic!("{r:?}"),
        }
    }

    #[test]
    fn initialize_echoes_supported_version() {
        let v = reply(r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{}}}"#);
        assert_eq!(v["id"], 1);
        assert_eq!(v["result"]["protocolVersion"], "2025-06-18");
        assert_eq!(v["result"]["serverInfo"]["name"], "tether");
        assert!(v["result"]["capabilities"]["tools"].is_object());
    }

    #[test]
    fn initialize_unknown_version_falls_back() {
        let v = reply(r#"{"jsonrpc":"2.0","id":"a","method":"initialize","params":{"protocolVersion":"2099-01-01"}}"#);
        assert_eq!((v["id"].as_str(), v["result"]["protocolVersion"].as_str()), (Some("a"), Some(VERSIONS[0])));
    }

    #[test]
    fn server_discover_is_method_not_found() {
        let v = reply(r#"{"jsonrpc":"2.0","id":0,"method":"server/discover","params":{}}"#);
        assert_eq!(v["error"]["code"], -32601);
        assert_eq!(v["error"]["data"]["supportedVersions"][0], VERSIONS[0]);
    }

    #[test]
    fn notifications_get_no_reply() {
        assert_eq!(route(r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#, &tools()), Route::Ignore);
        assert_eq!(route(r#"{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":3}}"#, &tools()), Route::Ignore);
        assert_eq!(route(r#"{"jsonrpc":"2.0","id":5,"result":{}}"#, &tools()), Route::Ignore);
        assert_eq!(route("   ", &tools()), Route::Ignore);
    }

    #[test]
    fn ping_empty_result() {
        assert_eq!(reply(r#"{"jsonrpc":"2.0","id":2,"method":"ping"}"#)["result"], json!({}));
    }

    #[test]
    fn tools_list_schemas_valid() {
        let v = reply(r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#);
        let list = v["result"]["tools"].as_array().unwrap();
        assert_eq!(list.len(), 6);
        for t in list {
            assert!(t["name"].is_string() && t["description"].is_string());
            assert_eq!(t["inputSchema"]["type"], "object");
            assert_eq!(t["inputSchema"]["additionalProperties"], false);
            for r in t["inputSchema"]["required"].as_array().into_iter().flatten() {
                assert!(t["inputSchema"]["properties"].get(r.as_str().unwrap()).is_some());
            }
        }
    }

    #[test]
    fn unknown_method_error() {
        assert_eq!(reply(r#"{"jsonrpc":"2.0","id":2,"method":"resources/list"}"#)["error"]["code"], -32601);
    }

    #[test]
    fn parse_error_id_null() {
        let v = reply("{not json");
        assert_eq!((v["error"]["code"].as_i64(), v["id"].is_null()), (Some(-32700), true));
    }

    #[test]
    fn batch_rejected() {
        assert_eq!(reply(r#"[{"jsonrpc":"2.0","id":1,"method":"ping"}]"#)["error"]["code"], -32600);
    }

    #[test]
    fn unknown_tool_invalid_params() {
        assert_eq!(reply(r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"rm_rf"}}"#)["error"]["code"], -32602);
        let call = route(r#"{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"find_files","arguments":{"query":"a"}}}"#, &tools());
        assert_eq!(call, Route::Call { id: json!(4), name: "find_files".into(), args: json!({ "query": "a" }) });
        let call = route(r#"{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"get_editor_context"}}"#, &tools());
        assert!(matches!(call, Route::Call { args, .. } if args == json!({})));
    }

    #[test]
    fn tool_result_shape() {
        let v: Value = serde_json::from_str(&tool_result(&json!(7), "hi", true)).unwrap();
        assert_eq!(v, json!({ "jsonrpc": "2.0", "id": 7, "result": { "content": [{ "type": "text", "text": "hi" }], "isError": true } }));
    }
}
