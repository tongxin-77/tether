//! MCP：`tetherd mcp`（stdio 上的 MCP server，由 Claude Code 等启动）桥接到常驻 daemon 的 `-mcp` 管道；
//! daemon 侧实现工具（搜索、文件查找、git 变更、编辑器上下文、在编辑器中打开、系统通知），并负责注册到 Claude Code

pub mod bridge;
pub mod jsonrpc;
pub mod register;
pub mod server;
pub mod tools;
