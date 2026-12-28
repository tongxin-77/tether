//! 会话的内存占用：本地会话 shell 及其全部子孙进程（如 pwsh → claude → MCP 服务器 node）的专用工作集之和，
//! 与任务管理器“内存”列一致。
//!
//! 有 GUI 连接时每 5 秒采样一次，结果与上次推送的不同（或换了 GUI 连接）才以 ServerMsg::Memory 全量推送。
//! 采样时顺带检查进程树中是否还有 Claude 进程，交给 session::check_claude 发现异常退出、Esc 中断与未送达的 Stop；
//! 无 GUI 连接时照常每 5 秒检查，但只采有 Claude 状态的会话（没有则不做进程快照）。

use std::{
    collections::HashSet,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    time::Duration,
};

use proto::{ClaudeStatus, ServerMsg, SessionMemory};
use serde_json::Value;

use crate::session::{self, Shared};

const INTERVAL: Duration = Duration::from_secs(5);
/// 判断本轮结局只读对话文件末尾这么多字节
const TAIL: u64 = 64 * 1024;
/// idle 后这段时间内对话文件还看不出结局（结束标记可能尚未落盘）时先不纠正，下次采样再看
const SETTLE_MS: u64 = 30_000;

/// 启动采样任务（daemon 生命周期内常驻）
pub fn start(state: Shared) {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(INTERVAL);
        // 上次推送时的 GUI 连接与内容
        let mut last: Option<(u64, Vec<SessionMemory>)> = None;
        loop {
            tick.tick().await;
            let roots = {
                let st = state.lock().unwrap();
                if st.gui.is_none() {
                    last = None;
                }
                targets(st.gui.is_some(), session::local_pids(&st))
            };
            if roots.is_empty() {
                continue;
            }
            let Ok(sampled) = tokio::task::spawn_blocking(move || sample(&roots)).await else { continue };
            let stops = {
                let mut st = state.lock().unwrap();
                let stops = session::check_claude(&mut st, &sampled.iter().map(|(m, claude, idle)| (m.id, *claude, idle.clone())).collect::<Vec<_>>());
                let items: Vec<_> = sampled.into_iter().map(|(m, ..)| m).collect();
                if let Some(conn) = st.gui.as_ref().map(|g| g.conn)
                    && !last.as_ref().is_some_and(|(c, v)| *c == conn && *v == items)
                {
                    st.send(&ServerMsg::Memory { items: items.clone() });
                    last = Some((conn, items));
                }
                stops
            };
            // 合成的 Stop 走 hook 同一路径（claude_event 自己加锁）
            for ev in stops {
                session::claude_event(&state, ev);
            }
        }
    });
}

/// 本轮要采样的（会话 id, shell pid, Claude 状态）：有 GUI 时全部（显示内存）；否则只为纠正 Claude 状态，
/// 只采有 Claude 状态的会话
fn targets(gui: bool, sessions: Vec<(u32, u32, Option<ClaudeStatus>)>) -> Vec<(u32, u32, Option<ClaudeStatus>)> {
    sessions.into_iter().filter(|&(_, _, claude)| gui || claude.is_some()).collect()
}

/// 采样各会话（会话 id, shell pid）的进程树内存，及树中是否有 Claude 进程；shell 已不存在（或无权访问）的会话不出现在结果中。
/// Claude 进程：claude.exe（原生安装），或 Claude Code 写有 `<配置目录>\sessions\<pid>.json` 的进程（npm 安装时为 node）。
/// 第三项为树中首个 Claude 进程的 sessions/<pid>.json 处于 idle 时的 (sessionId, statusUpdatedAt, 本轮正常结束)，
/// 供识别 Esc 中断与未送达的 Stop；只对有 Claude 状态的会话（roots 第三项）读该文件，思考中的才再读对话文件末尾判断本轮结局
fn sample(roots: &[(u32, u32, Option<ClaudeStatus>)]) -> Vec<(SessionMemory, bool, Option<session::ClaudeIdle>)> {
    if roots.is_empty() {
        return Vec::new();
    }
    let (procs, claude) = snapshot();
    let dir = crate::claude::settings_path().and_then(|p| Some(p.parent()?.join("sessions")));
    let is_claude = |pid: u32| claude.contains(&pid) || dir.as_ref().is_some_and(|d| d.join(format!("{pid}.json")).is_file());
    roots
        .iter()
        .filter_map(|&(id, pid, state)| {
            let mut found = None;
            let bytes = tree_sum(&procs, pid, |p| {
                if found.is_none() && is_claude(p) {
                    found = Some(p);
                }
                query(p)
            })?;
            let json = found.filter(|_| state.is_some()).zip(dir.as_ref()).and_then(|(p, d)| std::fs::read_to_string(d.join(format!("{p}.json"))).ok());
            let idle = json.as_deref().and_then(idle_status).and_then(|(sid, at, cwd)| {
                if state != Some(ClaudeStatus::Thinking) {
                    return Some((sid, at, false));
                }
                let end = proto::claude_history::projects_dir().and_then(|p| find_transcript(&p, &cwd, &sid)).and_then(|p| read_tail(&p)).and_then(|t| turn_end(&t));
                // 看不出结局且刚变为 idle：结束标记可能还没落盘，这次先不纠正
                if end.is_none() && crate::now_ms().saturating_sub(at) < SETTLE_MS {
                    return None;
                }
                Some((sid, at, end == Some(true)))
            });
            Some((SessionMemory { id, bytes }, found.is_some(), idle))
        })
        .collect()
}

/// Claude Code 会话状态文件（sessions/<pid>.json，非公开格式）的 status 为 idle 时返回 (sessionId, statusUpdatedAt, cwd)；
/// 字段缺失（旧版）或其它状态（busy / waiting）为 None；cwd 缺失为空
fn idle_status(json: &str) -> Option<(String, u64, String)> {
    let v: Value = serde_json::from_str(json).ok()?;
    (v.get("status")?.as_str()? == "idle").then_some(())?;
    let cwd = v.get("cwd").and_then(Value::as_str).unwrap_or_default().to_string();
    Some((v.get("sessionId")?.as_str()?.to_string(), v.get("statusUpdatedAt")?.as_u64()?, cwd))
}

/// 对话文件：先按 cwd 推导的项目目录找；Claude 中途 cd 后 cwd 可能不是项目目录，再在各项目目录中按 id 找
fn find_transcript(projects: &Path, cwd: &str, sid: &str) -> Option<PathBuf> {
    let name = format!("{sid}.jsonl");
    proto::claude_history::transcript(projects, cwd, sid)
        .filter(|p| p.is_file())
        .or_else(|| std::fs::read_dir(projects).ok()?.flatten().map(|e| e.path().join(&name)).find(|p| p.is_file()))
}

/// 读文件末尾 TAIL 字节；不是从头读时丢掉开头不完整的一行
fn read_tail(path: &Path) -> Option<String> {
    let mut f = std::fs::File::open(path).ok()?;
    let start = f.metadata().ok()?.len().saturating_sub(TAIL);
    f.seek(SeekFrom::Start(start)).ok()?;
    let mut buf = Vec::new();
    f.read_to_end(&mut buf).ok()?;
    let text = String::from_utf8_lossy(&buf).into_owned();
    Some(if start > 0 { text.split_once('\n').map(|(_, rest)| rest.to_string()).unwrap_or_default() } else { text })
}

/// 由对话文件末尾判断最后一轮的结局：从后往前看到最后一条真实用户提示为止，其间有 Esc 中断留下的
/// “[Request interrupted by user…]” 为 Some(false)（中断后有时也写 turn_duration，中断优先）；有 Stop hook 跑完后写的
/// system stop_hook_summary 或一轮结束的 turn_duration 为 Some(true)；都没有（如结束标记尚未落盘）为 None。
/// 工具结果、isMeta 的 user 条目不算提示
fn turn_end(tail: &str) -> Option<bool> {
    let mut done = false;
    for line in tail.lines().rev() {
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        match v.get("type").and_then(Value::as_str) {
            Some("system") => done |= matches!(v.get("subtype").and_then(Value::as_str), Some("turn_duration" | "stop_hook_summary")),
            Some("user") if v.get("isMeta").and_then(Value::as_bool) != Some(true) => {
                let content = &v["message"]["content"];
                let text = match content {
                    Value::String(s) => Some(s.as_str()),
                    Value::Array(items) if !items.iter().any(|i| i.get("type").and_then(Value::as_str) == Some("tool_result")) => {
                        items.iter().find(|i| i.get("type").and_then(Value::as_str) == Some("text")).and_then(|i| i.get("text")?.as_str())
                    }
                    _ => None,
                };
                match text {
                    Some(t) if t.starts_with("[Request interrupted by user") => return Some(false),
                    Some(_) => break,
                    None => {}
                }
            }
            _ => {}
        }
    }
    done.then_some(true)
}

/// 进程树求和：从 root 起沿 (pid, ppid) 向下遍历，info 给出进程的 (创建时间, 字节)，取不到的进程连同其子树跳过。
/// Windows 会复用 pid：父进程退出后其 pid 可能被新进程占用，旧子进程的 ppid 便指向无关进程，
/// 故只认创建时间不早于父进程的子进程。root 本身取不到时为 None
pub fn tree_sum(procs: &[(u32, u32)], root: u32, mut info: impl FnMut(u32) -> Option<(u64, u64)>) -> Option<u64> {
    let (created, bytes) = info(root)?;
    let mut total = bytes;
    let mut stack = vec![(root, created)];
    let mut seen = HashSet::from([root]);
    while let Some((pid, created)) = stack.pop() {
        for &(child, _) in procs.iter().filter(|&&(c, ppid)| ppid == pid && c != pid) {
            if !seen.insert(child) {
                continue;
            }
            let Some((child_created, bytes)) = info(child) else { continue };
            if child_created < created {
                continue;
            }
            total += bytes;
            stack.push((child, child_created));
        }
    }
    Some(total)
}

/// 进程映像名是否为 claude.exe（不区分大小写；szExeFile 以 0 结尾）
fn is_claude_exe(name: &[u16]) -> bool {
    let len = name.iter().position(|&c| c == 0).unwrap_or(name.len());
    String::from_utf16_lossy(&name[..len]).eq_ignore_ascii_case("claude.exe")
}

/// 枚举全部进程的 (pid, ppid)，及其中 claude.exe 的 pid
fn snapshot() -> (Vec<(u32, u32)>, HashSet<u32>) {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, INVALID_HANDLE_VALUE},
        System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS},
    };
    let (mut out, mut claude) = (Vec::new(), HashSet::new());
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == INVALID_HANDLE_VALUE {
            return (out, claude);
        }
        let mut e: PROCESSENTRY32W = std::mem::zeroed();
        e.dwSize = size_of::<PROCESSENTRY32W>() as u32;
        let mut ok = Process32FirstW(snap, &mut e);
        while ok != 0 {
            out.push((e.th32ProcessID, e.th32ParentProcessID));
            if is_claude_exe(&e.szExeFile) {
                claude.insert(e.th32ProcessID);
            }
            ok = Process32NextW(snap, &mut e);
        }
        CloseHandle(snap);
    }
    (out, claude)
}

/// 单个进程的 (创建时间, 专用工作集字节)；专用工作集取不到（PROCESS_MEMORY_COUNTERS_EX2 需较新的 Windows）时退回 PrivateUsage
fn query(pid: u32) -> Option<(u64, u64)> {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, FILETIME},
        System::{
            ProcessStatus::{K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX, PROCESS_MEMORY_COUNTERS_EX2},
            Threading::{GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION},
        },
    };
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if h.is_null() {
            return None;
        }
        let (mut created, mut exited, mut kernel, mut user): (FILETIME, FILETIME, FILETIME, FILETIME) = std::mem::zeroed();
        let timed = GetProcessTimes(h, &mut created, &mut exited, &mut kernel, &mut user) != 0;
        let mut ex2: PROCESS_MEMORY_COUNTERS_EX2 = std::mem::zeroed();
        ex2.cb = size_of::<PROCESS_MEMORY_COUNTERS_EX2>() as u32;
        let private_ws = K32GetProcessMemoryInfo(h, &mut ex2 as *mut _ as *mut PROCESS_MEMORY_COUNTERS, ex2.cb) != 0;
        let bytes = match (private_ws, ex2.PrivateWorkingSetSize) {
            (true, n) if n > 0 => Some(n as u64),
            _ => {
                let mut ex: PROCESS_MEMORY_COUNTERS_EX = std::mem::zeroed();
                ex.cb = size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32;
                (K32GetProcessMemoryInfo(h, &mut ex as *mut _ as *mut PROCESS_MEMORY_COUNTERS, ex.cb) != 0).then_some(ex.PrivateUsage as u64)
            }
        };
        CloseHandle(h);
        let created = (created.dwHighDateTime as u64) << 32 | created.dwLowDateTime as u64;
        if timed { bytes.map(|b| (created, b)) } else { None }
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;

    fn sum(procs: &[(u32, u32)], root: u32, info: &HashMap<u32, (u64, u64)>) -> Option<u64> {
        tree_sum(procs, root, |p| info.get(&p).copied())
    }

    #[test]
    fn sums_whole_tree() {
        // 10 → 11 → 12、10 → 13；20 是无关进程
        let procs = [(10, 1), (11, 10), (12, 11), (13, 10), (20, 1)];
        let info = HashMap::from([(10, (100, 1)), (11, (101, 2)), (12, (102, 4)), (13, (103, 8)), (20, (50, 16))]);
        assert_eq!(sum(&procs, 10, &info), Some(15));
        assert_eq!(sum(&procs, 11, &info), Some(6));
        assert_eq!(sum(&procs, 99, &info), None);
    }

    #[test]
    fn pid_reuse_and_inaccessible_skipped() {
        // 12 早于父进程 11 创建：其原父进程已退出、pid 11 被复用，不计入；13 无权访问，连同子进程 14 跳过
        let procs = [(10, 1), (11, 10), (12, 11), (13, 10), (14, 13)];
        let info = HashMap::from([(10, (100, 1)), (11, (101, 2)), (12, (90, 4)), (14, (105, 8))]);
        assert_eq!(sum(&procs, 10, &info), Some(3));
    }

    #[test]
    fn cycle_terminates() {
        let procs = [(10, 11), (11, 10), (0, 0)];
        let info = HashMap::from([(10, (100, 1)), (11, (100, 2)), (0, (0, 4))]);
        assert_eq!(sum(&procs, 10, &info), Some(3));
        assert_eq!(sum(&procs, 0, &info), Some(4));
    }

    #[test]
    fn current_process_has_memory() {
        let pid = std::process::id();
        let (_, bytes) = query(pid).expect("取不到当前进程内存");
        assert!(bytes > 0);
        let (procs, _) = snapshot();
        assert!(procs.iter().any(|&(p, _)| p == pid));
        let items = sample(&[(1, pid, None)]);
        eprintln!("当前进程树内存：{items:?}");
        assert!(items[0].0.bytes > 0);
    }

    /// Claude Code 的 sessions/<pid>.json（Esc 中断后的现场样本）：status 为 idle 时取 (sessionId, statusUpdatedAt)
    #[test]
    fn idle_status_parse() {
        let idle = r#"{"pid":26144,"sessionId":"8e6ab0ad-7003","status":"idle","updatedAt":1795601699151,"statusUpdatedAt":1795601699151}"#;
        assert_eq!(idle_status(idle), Some(("8e6ab0ad-7003".into(), 1795601699151, String::new())));
        let with_cwd = r#"{"sessionId":"x","cwd":"C:\\w","status":"idle","statusUpdatedAt":2}"#;
        assert_eq!(idle_status(with_cwd), Some(("x".into(), 2, r"C:\w".into())));
        let busy = r#"{"sessionId":"x","status":"busy","statusUpdatedAt":1}"#;
        assert_eq!(idle_status(busy), None);
        let waiting = r#"{"sessionId":"x","status":"waiting","waitingFor":"input needed","statusUpdatedAt":1}"#;
        assert_eq!(idle_status(waiting), None);
        assert_eq!(idle_status(r#"{"pid":1,"sessionId":"x"}"#), None);
        assert_eq!(idle_status("not json"), None);
    }

    /// 没有 GUI 连接时仍要采样有 Claude 状态的会话（纠正 Esc 中断 / 异常退出）；无 Claude 状态的会话只为显示内存，无 GUI 时不采
    #[test]
    fn targets_without_gui() {
        let all = vec![(1, 10, Some(ClaudeStatus::Idle)), (2, 20, None)];
        assert_eq!(targets(true, all.clone()), all);
        assert_eq!(targets(false, all), [(1, 10, Some(ClaudeStatus::Idle))]);
        assert!(targets(false, vec![(2, 20, None)]).is_empty());
    }

    /// 对话文件末尾判定本轮结局（样本按 Claude Code 实际落盘格式精简）
    #[test]
    fn turn_end_from_transcript() {
        let prompt = r#"{"type":"user","message":{"role":"user","content":"修一下"}}"#;
        let prompt_blocks = r#"{"type":"user","message":{"role":"user","content":[{"type":"text","text":"修一下"}]}}"#;
        let assistant = r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"好"}]}}"#;
        let tool_result = r#"{"type":"user","message":{"role":"user","content":[{"tool_use_id":"t","type":"tool_result","content":"ok"}]}}"#;
        let meta = r#"{"type":"user","isMeta":true,"message":{"role":"user","content":"<command-caveat>"}}"#;
        let hooks = r#"{"type":"system","subtype":"stop_hook_summary","hookCount":1,"hookErrors":[]}"#;
        let duration = r#"{"type":"system","subtype":"turn_duration","durationMs":1000}"#;
        let interrupted = r#"{"type":"user","message":{"role":"user","content":[{"type":"text","text":"[Request interrupted by user]"}]}}"#;
        let interrupted_tool = r#"{"type":"user","message":{"role":"user","content":[{"type":"text","text":"[Request interrupted by user for tool use]"}]}}"#;
        let snapshot = r#"{"type":"file-history-snapshot","messageId":"m"}"#;
        let t = |lines: &[&str]| turn_end(&lines.join("\n"));
        // 正常结束：stop_hook_summary + turn_duration，或只有其一；之后的其它条目不影响
        assert_eq!(t(&[prompt, assistant, tool_result, assistant, hooks, duration]), Some(true));
        assert_eq!(t(&[prompt_blocks, assistant, hooks, r#"{"type":"last-prompt"}"#]), Some(true));
        assert_eq!(t(&[prompt, assistant, duration]), Some(true));
        // 中断：中断后也写了 turn_duration 时仍判中断
        assert_eq!(t(&[prompt, assistant, interrupted]), Some(false));
        assert_eq!(t(&[prompt, assistant, interrupted_tool, duration]), Some(false));
        // 判断不了：还没有结束标记；上一轮的结束标记不算本轮
        assert_eq!(t(&[prompt, assistant, tool_result]), None);
        assert_eq!(t(&[prompt, assistant, hooks, duration, snapshot, prompt, assistant]), None);
        // 上一轮中断、新提示正常结束；上一轮完成、新提示被中断
        assert_eq!(t(&[prompt, interrupted, prompt, assistant, hooks, duration]), Some(true));
        assert_eq!(t(&[prompt, assistant, duration, prompt, interrupted]), Some(false));
        // isMeta 的 user 条目不当作提示；非法行（读末尾时截断的半行）跳过
        assert_eq!(t(&["{\"type\":\"sys", prompt, assistant, hooks, meta]), Some(true));
        assert_eq!(t(&[]), None);
    }

    #[test]
    fn claude_exe_name() {
        let w = |s: &str| s.encode_utf16().chain([0, 'x' as u16]).collect::<Vec<_>>();
        assert!(is_claude_exe(&w("claude.exe")));
        assert!(is_claude_exe(&w("Claude.EXE")));
        assert!(!is_claude_exe(&w("claude.cmd")));
        assert!(!is_claude_exe(&w("node.exe")));
        assert!(!is_claude_exe(&w("myclaude.exe")));
    }
}
