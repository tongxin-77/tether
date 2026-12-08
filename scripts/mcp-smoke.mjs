// MCP 桥冒烟测试：启动 `tetherd.exe mcp`，经 stdio 发 JSON-RPC 并断言回复。
// 用法：node scripts/mcp-smoke.mjs <tetherd.exe> [sessionId]
//   需先运行对应构建的 daemon（debug 构建连 tetherd-dev-<用户名> 管道）；不带 sessionId 时用 CLAUDE_PROJECT_DIR=仓库根 推定工作区
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const exe = process.argv[2];
const session = process.argv[3];
if (!exe) {
  console.error("用法：node scripts/mcp-smoke.mjs <tetherd.exe> [sessionId]");
  process.exit(2);
}
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const debug = /[\\/]debug[\\/]/i.test(exe);
const env = { ...process.env, CLAUDE_PROJECT_DIR: repo };
// 按 exe 构建类型选管道（在 Tether 会话中运行时，继承的 TETHER_PIPE 指向安装版 daemon，须覆盖）
env.TETHER_PIPE = process.env.SMOKE_PIPE || `${debug ? "tetherd-dev" : "tetherd"}-${process.env.USERNAME}`;
if (session) env.TETHER_SESSION = session;
else delete env.TETHER_SESSION;

const child = spawn(exe, ["mcp"], { env, stdio: ["pipe", "pipe", "inherit"] });
const replies = new Map();
const extra = [];
createInterface({ input: child.stdout }).on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    fail(`stdout 出现非 JSON 行：${line}`);
  }
  if (msg.id === undefined || msg.id === null) extra.push(msg);
  else replies.set(msg.id, msg);
});

const send = (obj) => child.stdin.write(JSON.stringify(obj) + "\n");
let failures = 0;
function fail(m) {
  console.error("FAIL", m);
  failures++;
}
function check(cond, m) {
  if (cond) console.log("ok  ", m);
  else fail(m);
}
const wait = (id, ms = 15000) =>
  new Promise((res) => {
    const t0 = Date.now();
    const tick = () => (replies.has(id) ? res(replies.get(id)) : Date.now() - t0 > ms ? res(undefined) : setTimeout(tick, 20));
    tick();
  });
const text = (r) => r?.result?.content?.[0]?.text ?? "";

send({ jsonrpc: "2.0", id: 0, method: "server/discover", params: {} });
send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "smoke", version: "0" } } });
send({ jsonrpc: "2.0", method: "notifications/initialized" });
send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "search_text", arguments: { query: "PROTO_VERSION", include: ["*.rs"] } } });
send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "find_files", arguments: { query: "preview" } } });
send({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "open_in_editor", arguments: { path: "..\\..\\Windows\\win.ini" } } });
send({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "get_workspace_changes", arguments: {} } });

const r0 = await wait(0);
check(r0?.error?.code === -32601, "server/discover → -32601");
const r1 = await wait(1);
check(r1?.result?.protocolVersion === "2025-11-25", "initialize 回显 2025-11-25");
const r2 = await wait(2);
check(r2?.result?.tools?.length === 6, `tools/list 返回 6 个工具（${r2?.result?.tools?.length}）`);
const r3 = await wait(3);
check(r3 && !r3.result?.isError && /proto\/src\/lib\.rs/.test(text(r3)), `search_text 命中 proto/src/lib.rs：${text(r3).split("\n")[0]}`);
const r4 = await wait(4);
check(r4 && !r4.result?.isError && /preview/.test(text(r4)), `find_files：${text(r4).split("\n")[0]}`);
const r5 = await wait(5);
check(r5?.result?.isError === true, `open_in_editor 路径越界被拒：${text(r5)}`);
const r6 = await wait(6);
check(r6 && !r6.result?.isError && /^branch /.test(text(r6)), `get_workspace_changes：${text(r6).split("\n")[0]}`);
check(extra.length === 0, "通知没有任何回复");

child.stdin.end();
await new Promise((r) => child.on("exit", r));
console.log(failures ? `${failures} 项失败` : "全部通过");
process.exit(failures ? 1 : 0);
