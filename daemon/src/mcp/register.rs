//! 把 Tether 注册为 Claude Code 的用户级 MCP server（`~/.claude.json` 顶层 `mcpServers`，settings.json 不读该键）。
//! 优先调用 `claude mcp add-json / remove --scope user`（由 Claude 自己处理并发写），找不到 claude.exe 或调用后仍不符时
//! 退回原子改写：只动 `mcpServers[NAME]`，写前备份（保留最近 3 份），替换前若文件已被改动则重读重试

use std::{
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::Mutex,
    thread,
    time::{Duration, Instant, SystemTime},
};

use proto::ServerMsg;
use serde_json::{Map, Value, json};

use crate::session::Shared;

/// 注册名：debug 构建用 tether-dev，与安装版隔离
pub const NAME: &str = if cfg!(debug_assertions) { "tether-dev" } else { "tether" };
const CLI_TIMEOUT: Duration = Duration::from_secs(20);
const KEEP_BACKUPS: usize = 3;
const RETRIES: usize = 3;

/// CLAUDE_CONFIG_DIR 非空时为 `<dir>\.claude.json`，否则为 `%USERPROFILE%\.claude.json`
pub fn claude_json_path() -> Option<PathBuf> {
    match std::env::var_os("CLAUDE_CONFIG_DIR").filter(|d| !d.is_empty()) {
        Some(d) => Some(PathBuf::from(d).join(".claude.json")),
        None => Some(PathBuf::from(std::env::var_os("USERPROFILE")?).join(".claude.json")),
    }
}

/// 期望的条目
pub fn desired(exe: &Path) -> Value {
    json!({ "type": "stdio", "command": exe.display().to_string(), "args": ["mcp"], "env": {} })
}

fn same_command(a: &str, b: &str) -> bool {
    let norm = |s: &str| s.trim().trim_matches('"').replace('/', "\\").to_lowercase();
    norm(a) == norm(b)
}

/// 读 .claude.json：不存在为 None；非法 JSON / 顶层不是对象时报错（不覆盖）
fn read(path: &Path) -> Result<Option<Map<String, Value>>, String> {
    let text = match std::fs::read_to_string(path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(tr!("claude.read_failed", path = path.display(), error = e)),
    };
    let text = text.trim_start_matches('\u{feff}');
    if text.trim().is_empty() {
        return Ok(Some(Map::new()));
    }
    match serde_json::from_str(text) {
        Ok(Value::Object(m)) => Ok(Some(m)),
        Ok(_) => Err(tr!("claude.not_object", path = path.display())),
        Err(e) => Err(tr!("claude.invalid_json", path = path.display(), error = e)),
    }
}

/// (已注册, 路径已过期)：只看 mcpServers[NAME]
pub fn installed(path: &Path, exe: &Path) -> (bool, bool) {
    let Ok(Some(root)) = read(path) else { return (false, false) };
    match root.get("mcpServers").and_then(|m| m.get(NAME)) {
        None => (false, false),
        Some(entry) => {
            let cmd = entry.get("command").and_then(Value::as_str).unwrap_or_default();
            let args_ok = entry.get("args") == Some(&json!(["mcp"]));
            (true, !(same_command(cmd, &exe.display().to_string()) && args_ok))
        }
    }
}

fn meta(path: &Path) -> Option<(SystemTime, u64)> {
    std::fs::metadata(path).ok().and_then(|m| Some((m.modified().ok()?, m.len())))
}

/// 原子改写 mcpServers[NAME]：entry 为 None 时删除（mcpServers 因此变空则一并删除）；内容不变时不写。
/// before_replace 在替换前调用（测试模拟并发写入）
fn write_entry(path: &Path, entry: Option<&Value>, before_replace: &dyn Fn()) -> Result<(), String> {
    for _ in 0..RETRIES {
        let Some(m0) = meta(path) else {
            return if entry.is_some() { Err(tr!("mcp.claude_not_found")) } else { Ok(()) };
        };
        let Some(mut root) = read(path)? else { return if entry.is_some() { Err(tr!("mcp.claude_not_found")) } else { Ok(()) } };
        let original = root.clone();
        match entry {
            Some(e) => {
                let servers = root.entry("mcpServers").or_insert_with(|| json!({}));
                let servers = servers.as_object_mut().ok_or_else(|| tr!("claude.not_object", path = path.display()))?;
                servers.insert(NAME.into(), e.clone());
            }
            None => {
                if let Some(servers) = root.get_mut("mcpServers").and_then(Value::as_object_mut) {
                    // shift_remove：保持其余键的顺序（remove 等同 swap_remove）
                    servers.shift_remove(NAME);
                    if servers.is_empty() && original.get("mcpServers").and_then(Value::as_object).is_some_and(|o| o.contains_key(NAME)) {
                        root.remove("mcpServers");
                    }
                }
            }
        }
        if root == original {
            return Ok(());
        }
        backup(path)?;
        let json = serde_json::to_string_pretty(&root).map_err(|e| e.to_string())?;
        // 临时文件写好并落盘后、紧挨替换前再比对：Claude Code 刚改写过文件就放弃这次替换，重读重试，避免覆盖它的改动
        let replaced = crate::fs::replace_local_checked(&path.display().to_string(), json.as_bytes(), || {
            before_replace();
            meta(path) == Some(m0)
        })?;
        if replaced {
            return Ok(());
        }
        thread::sleep(Duration::from_millis(100));
    }
    Err(tr!("mcp.write_conflict", path = path.display()))
}

/// 备份为 `.claude.json.tether-bak-<毫秒>`，只保留最近 KEEP_BACKUPS 份
fn backup(path: &Path) -> Result<(), String> {
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or(".claude.json").to_string();
    std::fs::copy(path, path.with_file_name(format!("{name}.tether-bak-{}", crate::now_ms()))).map_err(|e| tr!("claude.backup_failed", error = e))?;
    let prefix = format!("{name}.tether-bak-");
    let dir = path.parent().unwrap_or(Path::new("."));
    let mut olds: Vec<(u64, PathBuf)> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let n = e.file_name().to_string_lossy().into_owned();
            n.strip_prefix(&prefix).and_then(|ts| ts.parse().ok()).map(|ts| (ts, e.path()))
        })
        .collect();
    olds.sort();
    let extra = olds.len().saturating_sub(KEEP_BACKUPS);
    for (_, p) in olds.into_iter().take(extra) {
        let _ = std::fs::remove_file(p);
    }
    Ok(())
}

/// 查找 claude.exe：PATH 中，及原生安装位置 `%USERPROFILE%\.local\bin`（daemon 的 PATH 在登录时就已固定）。
/// 只用 .exe：npm 的 claude.cmd 经 cmd.exe 转义 JSON 引号不可靠，改走文件方式
fn find_claude() -> Option<PathBuf> {
    let path_dirs = std::env::var_os("PATH").map(|p| std::env::split_paths(&p).collect::<Vec<_>>()).unwrap_or_default();
    let local = std::env::var_os("USERPROFILE").map(|h| PathBuf::from(h).join(".local").join("bin"));
    path_dirs.into_iter().chain(local).map(|d| d.join("claude.exe")).find(|p| p.is_file())
}

/// 运行 claude CLI（无窗口、去掉 Claude 会话的环境变量、工作目录为用户目录），超时即结束；返回是否成功退出
fn run_cli(exe: &Path, args: &[&str]) -> bool {
    use std::os::windows::process::CommandExt;
    let mut cmd = Command::new(exe);
    cmd.args(args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).creation_flags(0x0800_0000);
    for (k, _) in std::env::vars_os() {
        let k = k.to_string_lossy();
        if k == "CLAUDECODE" || k.starts_with("CLAUDE_CODE_") {
            cmd.env_remove(k.as_ref());
        }
    }
    if let Some(home) = std::env::var_os("USERPROFILE") {
        cmd.current_dir(home);
    }
    let Ok(mut child) = cmd.spawn() else { return false };
    let deadline = Instant::now() + CLI_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(100)),
            _ => {
                let _ = child.kill();
                log!("claude {args:?} 超时，已结束");
                return false;
            }
        }
    }
}

/// 注册（已是目标状态时什么都不做）：先试 CLI，不符再改文件
pub fn enable(path: &Path, exe: &Path) -> Result<(), String> {
    let (reg, outdated) = installed(path, exe);
    if reg && !outdated {
        return Ok(());
    }
    if claude_json_path().as_deref() == Some(path)
        && let Some(cli) = find_claude()
    {
        if reg {
            run_cli(&cli, &["mcp", "remove", NAME, "--scope", "user"]);
        }
        let entry = desired(exe).to_string();
        let ok = run_cli(&cli, &["mcp", "add-json", NAME, &entry, "--scope", "user"]);
        if installed(path, exe) == (true, false) {
            return Ok(());
        }
        log!("claude mcp add-json 未生效（退出成功：{ok}），改为直接写 {}", path.display());
    }
    write_entry(path, Some(&desired(exe)), &|| {})
}

/// 移除注册：先试 CLI，不符再改文件
pub fn disable(path: &Path) -> Result<(), String> {
    if read(path)?.and_then(|r| r.get("mcpServers").and_then(|m| m.get(NAME)).cloned()).is_none() {
        return Ok(());
    }
    if claude_json_path().as_deref() == Some(path)
        && let Some(cli) = find_claude()
    {
        run_cli(&cli, &["mcp", "remove", NAME, "--scope", "user"]);
        if read(path)?.and_then(|r| r.get("mcpServers").and_then(|m| m.get(NAME)).cloned()).is_none() {
            return Ok(());
        }
    }
    disable_file(path)
}

/// 只用文件方式移除（卸载时用：不调用 CLI，避免卡住卸载程序）
pub fn disable_file(path: &Path) -> Result<(), String> {
    write_entry(path, None, &|| {})
}

/// 当前状态
pub fn status_msg(enabled: bool, error: Option<String>) -> ServerMsg {
    let path = claude_json_path();
    let exe = crate::stable_exe().unwrap_or_default();
    let (registered, outdated) = path.as_deref().map(|p| installed(p, &exe)).unwrap_or_default();
    ServerMsg::McpStatus { enabled, registered, outdated, path: path.map(|p| p.display().to_string()).unwrap_or_default(), error }
}

/// 在线程中读状态并推给 GUI（.claude.json 可能有数 MB，不在锁内读）
pub fn push_status(state: &Shared, enabled: bool, error: Option<String>) {
    let state = state.clone();
    thread::spawn(move || {
        let msg = status_msg(enabled, error);
        state.lock().unwrap().send(&msg);
    });
}

/// 注册 / 移除串行执行：SetMcp 与启动同步各在线程中运行，不串行时慢的 add-json 可能在随后的移除之后才写入
static SYNC_LOCK: Mutex<()> = Mutex::new(());

/// 开 / 关（SetMcp，配置已落盘）：在线程中按拿到锁时的最新开关注册 / 移除，完成后推送（最新开关的）状态
pub fn apply(state: &Shared) {
    let state = state.clone();
    thread::spawn(move || {
        let _g = SYNC_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let enabled = state.lock().unwrap().config.mcp;
        let result = sync(enabled);
        log!("MCP 注册{}：{result:?}", if enabled { "启用" } else { "移除" });
        let msg = status_msg(state.lock().unwrap().config.mcp, result.err());
        state.lock().unwrap().send(&msg);
    });
}

fn sync(enabled: bool) -> Result<(), String> {
    let path = claude_json_path().ok_or_else(|| tr!("common.no_home"))?;
    if enabled {
        let exe = crate::stable_exe().map_err(|e| tr!("claude.exe_path_failed", error = e))?;
        enable(&path, &exe)
    } else {
        disable(&path)
    }
}

/// daemon 启动时：开关开启则确保已注册（已正确时不写文件）。debug 构建只在设置 TETHER_DEV_MCP=1 时同步，避免开发时改动真实配置
pub fn sync_on_start(state: &Shared) {
    if cfg!(debug_assertions) && std::env::var("TETHER_DEV_MCP").as_deref() != Ok("1") {
        return;
    }
    let state = state.clone();
    thread::spawn(move || {
        let _g = SYNC_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        // 拿到锁时再读开关：期间用户已关闭则不再注册（移除由 apply 负责）
        if !state.lock().unwrap().config.mcp {
            return;
        }
        let result = sync(true);
        log!("启动时同步 MCP 注册：{result:?}");
    });
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;

    use super::*;

    fn temp(name: &str, content: Option<&str>) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("tether-mcp-reg-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join(".claude.json");
        if let Some(c) = content {
            std::fs::write(&p, c).unwrap();
        }
        p
    }

    fn read_v(p: &Path) -> Value {
        serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
    }

    fn backups(p: &Path) -> usize {
        std::fs::read_dir(p.parent().unwrap()).unwrap().flatten().filter(|e| e.file_name().to_string_lossy().contains(".tether-bak-")).count()
    }

    const EXE: &str = r"C:\Tools\Tether\tetherd.exe";

    #[test]
    fn adds_only_own_entry_preserving_others_and_order() {
        let p = temp("add", Some(r#"{"zeta":1,"mcpServers":{"other":{"command":"x"}},"alpha":{"b":2}}"#));
        write_entry(&p, Some(&desired(Path::new(EXE))), &|| {}).unwrap();
        let v = read_v(&p);
        assert_eq!(v["mcpServers"]["other"]["command"], "x");
        assert_eq!(v["mcpServers"][NAME]["command"], EXE);
        assert_eq!(v["mcpServers"][NAME]["args"], json!(["mcp"]));
        let keys: Vec<&String> = v.as_object().unwrap().keys().collect();
        assert_eq!(keys, ["zeta", "mcpServers", "alpha"]);
        assert_eq!(installed(&p, Path::new(EXE)), (true, false));
        assert_eq!(backups(&p), 1);
    }

    #[test]
    fn remove_only_own_entry_and_empty_container() {
        let p = temp("rm", Some(r#"{"a":1}"#));
        write_entry(&p, Some(&desired(Path::new(EXE))), &|| {}).unwrap();
        disable_file(&p).unwrap();
        assert_eq!(read_v(&p), json!({ "a": 1 }));
        // 有其它 server 时保留 mcpServers
        let p = temp("rm2", Some(r#"{"mcpServers":{"other":{}}}"#));
        write_entry(&p, Some(&desired(Path::new(EXE))), &|| {}).unwrap();
        disable_file(&p).unwrap();
        assert_eq!(read_v(&p), json!({ "mcpServers": { "other": {} } }));
        // 用户原本的空 mcpServers 保留
        let p = temp("rm3", Some(r#"{"mcpServers":{}}"#));
        disable_file(&p).unwrap();
        assert_eq!(read_v(&p), json!({ "mcpServers": {} }));
    }

    /// 移除自己的条目后其余 server 的顺序不变
    #[test]
    fn remove_keeps_key_order() {
        let p = temp("order", Some(&format!(r#"{{"mcpServers":{{"a":{{}},"{NAME}":{{}},"b":{{}},"c":{{}}}}}}"#)));
        disable_file(&p).unwrap();
        let v = read_v(&p);
        let keys: Vec<&str> = v["mcpServers"].as_object().unwrap().keys().map(String::as_str).collect();
        assert_eq!(keys, ["a", "b", "c"]);
    }

    #[test]
    fn idempotent_no_write_when_same() {
        let p = temp("idem", Some("{}"));
        write_entry(&p, Some(&desired(Path::new(EXE))), &|| {}).unwrap();
        let m = meta(&p);
        write_entry(&p, Some(&desired(Path::new(EXE))), &|| {}).unwrap();
        assert_eq!(meta(&p), m);
        assert_eq!(backups(&p), 1);
        // 不存在的文件：不创建
        let missing = temp("missing", None);
        assert!(write_entry(&missing, Some(&desired(Path::new(EXE))), &|| {}).is_err());
        assert!(!missing.exists());
        assert!(disable_file(&missing).is_ok());
    }

    #[test]
    fn outdated_path_detected_and_rewritten() {
        let p = temp("outdated", Some("{}"));
        write_entry(&p, Some(&desired(Path::new(r"D:\old\tetherd.exe"))), &|| {}).unwrap();
        assert_eq!(installed(&p, Path::new(EXE)), (true, true));
        // 大小写 / 分隔符差异不算过期
        assert_eq!(installed(&p, Path::new("d:/OLD/tetherd.exe")), (true, false));
        write_entry(&p, Some(&desired(Path::new(EXE))), &|| {}).unwrap();
        assert_eq!(installed(&p, Path::new(EXE)), (true, false));
    }

    #[test]
    fn invalid_json_refused() {
        let p = temp("bad", Some("{ not json"));
        assert!(write_entry(&p, Some(&desired(Path::new(EXE))), &|| {}).is_err());
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "{ not json");
        let p = temp("arr", Some("[]"));
        assert!(write_entry(&p, Some(&desired(Path::new(EXE))), &|| {}).is_err());
    }

    #[test]
    fn concurrent_change_retries() {
        let p = temp("race", Some(r#"{"n":0}"#));
        let calls = Cell::new(0);
        let p2 = p.clone();
        write_entry(&p, Some(&desired(Path::new(EXE))), &|| {
            // 第一次替换前模拟 Claude Code 写入
            if calls.get() == 0 {
                std::thread::sleep(Duration::from_millis(20));
                std::fs::write(&p2, r#"{"n":1,"extra":true}"#).unwrap();
            }
            calls.set(calls.get() + 1);
        })
        .unwrap();
        assert_eq!(calls.get(), 2);
        let v = read_v(&p);
        assert_eq!((v["n"].as_i64(), v["extra"].as_bool()), (Some(1), Some(true)));
        assert_eq!(v["mcpServers"][NAME]["command"], EXE);
        // 放弃的那次替换不留临时文件
        let tmp = std::fs::read_dir(p.parent().unwrap()).unwrap().flatten().filter(|e| e.file_name().to_string_lossy().ends_with(".tether-tmp")).count();
        assert_eq!(tmp, 0);
    }

    #[test]
    fn backup_rotation_keeps_three() {
        let p = temp("rot", Some("{}"));
        for i in 0..6 {
            write_entry(&p, Some(&desired(Path::new(&format!(r"C:\v{i}\tetherd.exe")))), &|| {}).unwrap();
            std::thread::sleep(Duration::from_millis(3));
        }
        assert_eq!(backups(&p), KEEP_BACKUPS);
    }

    #[test]
    fn claude_json_path_respects_config_dir() {
        // 只读环境变量，不修改（测试并行）：按当前环境核对规则
        let p = claude_json_path().unwrap();
        match std::env::var_os("CLAUDE_CONFIG_DIR").filter(|d| !d.is_empty()) {
            Some(d) => assert_eq!(p, PathBuf::from(d).join(".claude.json")),
            None => assert_eq!(p, PathBuf::from(std::env::var_os("USERPROFILE").unwrap()).join(".claude.json")),
        }
    }

    #[test]
    fn debug_name_is_tether_dev() {
        assert_eq!(NAME, "tether-dev");
    }
}
