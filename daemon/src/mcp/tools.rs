//! MCP 工具的 daemon 侧实现：参数校验、在阻塞线程中做 IO、把结果格式化为给模型读的纯文本（不超过 45000 字符）

use std::{
    fmt::Write as _,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use proto::{
    ServerMsg,
    search::{FileMatches, MAX_RESULTS_CAP, SearchQuery},
};
use serde_json::{Map, Value, json};
use tokio::sync::Semaphore;

use crate::{
    search::{files, text},
    session::Shared,
    workspace::{self, Workspace},
};

/// 输出上限（字符）：Claude Code 对超过 50000 字符的结果落盘，留出余量
const OUTPUT_BUDGET: usize = 45_000;
const SEARCH_TIMEOUT: Duration = Duration::from_secs(20);
const SEARCH_DEFAULT: u32 = 200;
const FILES_DEFAULT: u32 = 100;
const FILES_CAP: u32 = 1000;
const CHANGES_MAX_FILES: usize = 300;
const DIFF_CHARS: usize = 40_000;
const NOTIFY_INTERVAL: Duration = Duration::from_secs(5);

/// 一条 MCP 连接的上下文
pub struct Ctx {
    pub conn: u64,
    pub ws: Result<Workspace, String>,
    last_notify: Mutex<Option<Instant>>,
}

impl Ctx {
    pub fn new(conn: u64, ws: Result<Workspace, String>) -> Self {
        Self { conn, ws, last_notify: Mutex::new(None) }
    }
}

/// MCP 搜索的全局并发上限
fn permits() -> &'static Semaphore {
    static S: OnceLock<Semaphore> = OnceLock::new();
    S.get_or_init(|| Semaphore::new(2))
}

/// tools/list 的工具定义
pub fn definitions() -> Value {
    let ro = json!({ "readOnlyHint": true, "openWorldHint": false });
    json!([
        {
            "name": "search_text",
            "description": "Search file contents in the current Tether workspace (gitignore-aware, ripgrep engine). Regex uses Rust syntax (no look-around/backrefs). Skips binary files and files > 5MB. Prefer this over shell grep.",
            "annotations": ro,
            "inputSchema": { "type": "object", "properties": {
                "query": { "type": "string", "minLength": 1 },
                "is_regex": { "type": "boolean", "default": false },
                "case_sensitive": { "type": "boolean", "default": false },
                "whole_word": { "type": "boolean", "default": false },
                "include": { "type": "array", "items": { "type": "string" }, "description": "Globs, e.g. [\"*.ts\",\"src/**\"]" },
                "exclude": { "type": "array", "items": { "type": "string" } },
                "path": { "type": "string", "description": "Optional sub-directory or file, relative to the workspace root" },
                "max_results": { "type": "integer", "minimum": 1, "maximum": MAX_RESULTS_CAP, "default": SEARCH_DEFAULT }
            }, "required": ["query"], "additionalProperties": false }
        },
        {
            "name": "find_files",
            "description": "Find files by fuzzy file-name match (gitignore-aware). Returns paths relative to the workspace root, best first. Use '/' in query to match directories.",
            "annotations": ro,
            "inputSchema": { "type": "object", "properties": {
                "query": { "type": "string", "minLength": 1 },
                "max_results": { "type": "integer", "minimum": 1, "maximum": FILES_CAP, "default": FILES_DEFAULT }
            }, "required": ["query"], "additionalProperties": false }
        },
        {
            "name": "get_workspace_changes",
            "description": "Summarize uncommitted git changes (branch, ahead/behind, changed files with +/- lines). With 'path', return that file's diff against HEAD instead.",
            "annotations": ro,
            "inputSchema": { "type": "object", "properties": { "path": { "type": "string" } }, "additionalProperties": false }
        },
        {
            "name": "get_editor_context",
            "description": "The file the user has open in Tether's editor for this session, cursor line/column and selected text. Empty if nothing is open or the Tether window is closed.",
            "annotations": ro,
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        },
        {
            "name": "open_in_editor",
            "description": "Open a workspace file in Tether's editor and move the cursor to a line. Does not modify the file.",
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
            "inputSchema": { "type": "object", "properties": {
                "path": { "type": "string", "minLength": 1 },
                "line": { "type": "integer", "minimum": 1 },
                "column": { "type": "integer", "minimum": 1 },
                "focus": { "type": "boolean", "default": false, "description": "Also bring the Tether window to the front" }
            }, "required": ["path"], "additionalProperties": false }
        },
        {
            "name": "notify_user",
            "description": "Show a Windows notification to the user (e.g. a long task finished or input is needed).",
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "openWorldHint": false },
            "inputSchema": { "type": "object", "properties": {
                "message": { "type": "string", "minLength": 1, "maxLength": 500 },
                "title": { "type": "string", "maxLength": 80 }
            }, "required": ["message"], "additionalProperties": false }
        }
    ])
}

/// 校验后的参数读取
struct Args<'a>(&'a Map<String, Value>);

impl<'a> Args<'a> {
    /// 只接受对象，且键须在该工具的 schema 中
    fn new(tool: &str, v: &'a Value) -> Result<Self, String> {
        let obj = v.as_object().ok_or_else(|| tr!("mcp.bad_args", error = "arguments must be an object"))?;
        let defs = definitions();
        let props = defs.as_array().and_then(|ts| ts.iter().find(|t| t["name"] == tool)).map(|t| t["inputSchema"]["properties"].clone()).unwrap_or_default();
        if let Some(k) = obj.keys().find(|k| props.get(k.as_str()).is_none()) {
            return Err(tr!("mcp.bad_args", error = format!("unknown argument '{k}'")));
        }
        Ok(Self(obj))
    }

    fn str_opt(&self, k: &str) -> Result<Option<&'a str>, String> {
        match self.0.get(k) {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(s)) => Ok(Some(s)),
            _ => Err(tr!("mcp.bad_args", error = format!("'{k}' must be a string"))),
        }
    }

    fn str_req(&self, k: &str) -> Result<&'a str, String> {
        self.str_opt(k)?.filter(|s| !s.is_empty()).ok_or_else(|| tr!("mcp.bad_args", error = format!("'{k}' is required")))
    }

    fn bool(&self, k: &str) -> Result<bool, String> {
        match self.0.get(k) {
            None | Some(Value::Null) => Ok(false),
            Some(Value::Bool(b)) => Ok(*b),
            _ => Err(tr!("mcp.bad_args", error = format!("'{k}' must be a boolean"))),
        }
    }

    fn uint(&self, k: &str) -> Result<Option<u32>, String> {
        match self.0.get(k) {
            None | Some(Value::Null) => Ok(None),
            Some(v) => v.as_u64().filter(|n| *n >= 1).map(|n| Some(n.min(u32::MAX as u64) as u32)).ok_or_else(|| tr!("mcp.bad_args", error = format!("'{k}' must be a positive integer"))),
        }
    }

    fn strings(&self, k: &str) -> Result<Vec<String>, String> {
        match self.0.get(k) {
            None | Some(Value::Null) => Ok(Vec::new()),
            Some(Value::Array(a)) => a
                .iter()
                .map(|v| v.as_str().map(str::to_string).ok_or_else(|| tr!("mcp.bad_args", error = format!("'{k}' must be an array of strings"))))
                .collect(),
            _ => Err(tr!("mcp.bad_args", error = format!("'{k}' must be an array of strings"))),
        }
    }
}

/// 在阻塞线程中运行
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    tokio::task::spawn_blocking(f).await.map_err(|e| e.to_string())
}

/// 执行一个工具；Err 为给模型看的错误说明（isError）
pub async fn call(state: &Shared, ctx: &Ctx, tool: &str, args: &Value) -> Result<String, String> {
    let t0 = Instant::now();
    let result = run(state, ctx, tool, args).await;
    let summary = match &result {
        Ok(s) => format!("ok {} 字符", s.chars().count()),
        Err(e) => format!("错误：{e}"),
    };
    log!("MCP #{} {tool} {} → {summary}，{}ms", ctx.conn, brief(args), t0.elapsed().as_millis());
    result
}

/// 日志用的参数摘要：每个值最多 60 字符
fn brief(args: &Value) -> String {
    let Some(obj) = args.as_object() else { return String::new() };
    obj.iter()
        .map(|(k, v)| {
            let s = v.to_string();
            let s: String = s.chars().take(60).collect();
            format!("{k}={s}")
        })
        .collect::<Vec<_>>()
        .join(" ")
}

async fn run(state: &Shared, ctx: &Ctx, tool: &str, args: &Value) -> Result<String, String> {
    let a = Args::new(tool, args)?;
    let ws = ctx.ws.clone()?;
    match tool {
        "search_text" => search_text(ws, &a).await,
        "find_files" => {
            let query = a.str_req("query")?.to_string();
            let max = a.uint("max_results")?.unwrap_or(FILES_DEFAULT).min(FILES_CAP);
            let root = ws.root.clone();
            let (hits, total, truncated) = blocking(move || files::find(&root, &query, max as usize)).await??;
            Ok(format_files(&hits.iter().map(|h| h.path.as_str()).collect::<Vec<_>>(), total, truncated))
        }
        "get_workspace_changes" => {
            let path = a.str_opt("path")?.map(str::to_string);
            blocking(move || changes(&ws, path.as_deref())).await?
        }
        "get_editor_context" => Ok(editor_context(state, &ws).await),
        "open_in_editor" => {
            let path = a.str_req("path")?.to_string();
            let (line, col, focus) = (a.uint("line")?, a.uint("column")?, a.bool("focus")?);
            open_in_editor(state, &ws, &path, line, col, focus).await
        }
        "notify_user" => {
            let message: String = a.str_req("message")?.chars().take(500).collect();
            let title = a.str_opt("title")?.map(|t| t.chars().take(80).collect::<String>());
            notify_user(state, ctx, &ws, message, title).await
        }
        _ => Err(tr!("mcp.bad_args", error = format!("unknown tool '{tool}'"))),
    }
}

async fn search_text(ws: Workspace, a: &Args<'_>) -> Result<String, String> {
    let q = SearchQuery {
        query: a.str_req("query")?.to_string(),
        is_regex: a.bool("is_regex")?,
        case_sensitive: a.bool("case_sensitive")?,
        whole_word: a.bool("whole_word")?,
        include: a.strings("include")?,
        exclude: a.strings("exclude")?,
        max_results: a.uint("max_results")?.unwrap_or(SEARCH_DEFAULT).min(MAX_RESULTS_CAP),
    };
    let path = a.str_opt("path")?.map(str::to_string);
    let _permit = permits().acquire().await.map_err(|e| e.to_string())?;
    let cancel = Arc::new(AtomicBool::new(false));
    let flag = cancel.clone();
    let mut handle = tokio::task::spawn_blocking(move || {
        let scope = match path.as_deref() {
            Some(p) => workspace::resolve_path(&ws.root, p)?,
            None => ws.root.clone(),
        };
        let mut out = Vec::new();
        let sum = text::run(&ws.root, &scope, &q, q.max_results, &flag, |fm| {
            out.push(fm);
            true
        })?;
        Ok::<_, String>((out, sum, q.max_results))
    });
    let (timed_out, joined) = match tokio::time::timeout(SEARCH_TIMEOUT, &mut handle).await {
        Ok(j) => (false, j),
        Err(_) => {
            cancel.store(true, Ordering::Relaxed);
            (true, handle.await)
        }
    };
    let (mut files, sum, max) = joined.map_err(|e| e.to_string())??;
    files.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(format_search(&files, sum.matches, sum.truncated, max, timed_out))
}

/// search_text 的输出：首行汇总，之后每个文件一行路径、每处匹配一行 `  行:列: 内容`
pub fn format_search(files: &[FileMatches], matches: u32, truncated: bool, max: u32, timed_out: bool) -> String {
    if files.is_empty() {
        return if timed_out { "No matches (search timed out after 20s; narrow with include/path)".into() } else { "No matches".into() };
    }
    let mut out = format!("{matches} matches in {} files", files.len());
    if truncated {
        let _ = write!(out, " (stopped at max_results={max}; narrow with include/path)");
    }
    if timed_out {
        out.push_str(" (search timed out after 20s; results are partial)");
    }
    out.push('\n');
    let mut shown = 0u32;
    'outer: for f in files {
        let head = format!("{}\n", f.path);
        if out.len() + head.len() > OUTPUT_BUDGET {
            break;
        }
        out.push_str(&head);
        for m in &f.matches {
            let line = format!("  {}:{}: {}\n", m.line, m.col, m.text.trim_end());
            if out.len() + line.len() > OUTPUT_BUDGET {
                break 'outer;
            }
            out.push_str(&line);
            shown += 1;
        }
    }
    if shown < matches {
        let _ = write!(out, "… output truncated: {} more matches not shown\n", matches - shown);
    }
    out
}

fn format_files(paths: &[&str], total: u32, truncated: bool) -> String {
    if paths.is_empty() {
        return "No matching files".into();
    }
    let mut out = format!("{} of {total} matching files", paths.len());
    if truncated {
        out.push_str(" (workspace has more than 300000 files; index is partial)");
    }
    out.push('\n');
    for p in paths {
        if out.len() + p.len() + 1 > OUTPUT_BUDGET {
            out.push_str("… output truncated\n");
            break;
        }
        out.push_str(p);
        out.push('\n');
    }
    out
}

/// git 变更摘要；带 path 时为该文件相对 HEAD 的 diff
fn changes(ws: &Workspace, path: Option<&str>) -> Result<String, String> {
    use proto::git;
    let dir = ws.display.as_str();
    if let Some(p) = path {
        // 已删除的文件也要能取 diff：路径可以不存在（仍须在工作区内）
        let abs = workspace::resolve_path_allow_missing(&ws.root, p)?;
        let rel = workspace::rel_display(&ws.root, &abs);
        let shown = if rel.is_empty() { "." } else { rel.as_str() };
        let err = |e| crate::git::local_error(e, dir);
        // 相对 HEAD 的改动（文件或目录；未跟踪文件不在其中）
        let (mut text, mut truncated) = git::file_diff(dir, shown, false).map_err(err)?;
        if text.trim().is_empty() {
            // 没有已跟踪的改动：只有 ls-files 列为未跟踪的才是新文件，其余（已跟踪未修改 / 被忽略）就是没有改动
            let untracked = git::untracked(dir, shown).map_err(err)?;
            if abs.is_dir() {
                if untracked.is_empty() {
                    return Ok(format!("No changes in {shown}"));
                }
                let mut out = format!("No tracked changes in {shown}; {} untracked files:\n", untracked.len());
                for f in untracked.iter().take(CHANGES_MAX_FILES) {
                    let _ = writeln!(out, "untracked {f}");
                }
                if untracked.len() > CHANGES_MAX_FILES {
                    let _ = writeln!(out, "… {} more files", untracked.len() - CHANGES_MAX_FILES);
                }
                return Ok(out);
            }
            if untracked.is_empty() {
                return Ok(format!("No changes in {shown}"));
            }
            (text, truncated) = git::file_diff(dir, shown, true).map_err(err)?;
        }
        if text.trim().is_empty() {
            return Ok(format!("No changes in {shown}"));
        }
        if text.chars().count() > DIFF_CHARS {
            text = text.chars().take(DIFF_CHARS).collect();
            truncated = true;
        }
        if truncated {
            text.push_str("\n… diff truncated\n");
        }
        return Ok(text);
    }
    let raw = git::changes(dir, 5).map_err(|e| crate::git::local_error(e, dir))?;
    let cs = git::build_changes(&raw);
    let mut out = format!("branch {} (ahead {}, behind {})\n", if cs.branch.is_empty() { "(detached)" } else { &cs.branch }, cs.ahead, cs.behind);
    if cs.files.is_empty() {
        out.push_str("No uncommitted changes\n");
        return Ok(out);
    }
    let _ = writeln!(out, "{} changed files, +{} -{}", cs.files.len(), cs.added, cs.deleted);
    for f in cs.files.iter().take(CHANGES_MAX_FILES) {
        let nums = match (f.add, f.del) {
            (Some(a), Some(d)) => format!(" (+{a} -{d})"),
            _ => String::new(),
        };
        let orig = f.orig.as_deref().map(|o| format!(" (from {o})")).unwrap_or_default();
        let _ = writeln!(out, "{:<9} {}{orig}{nums}", f.kind, f.path);
    }
    if cs.files.len() > CHANGES_MAX_FILES {
        let _ = writeln!(out, "… {} more files", cs.files.len() - CHANGES_MAX_FILES);
    }
    Ok(out)
}

/// 编辑器上下文：优先本会话的；没有会话时取最近更新、路径在工作区内的。路径不在工作区内时不透露路径与选区。
/// GUI 上报的是会话 cwd 写法的路径（可能经过联接 / subst / 映射盘，大小写也可能不同），比较前在阻塞线程中规范化
async fn editor_context(state: &Shared, ws: &Workspace) -> String {
    let ctxs: Vec<crate::session::EditorCtx> = {
        let st = state.lock().unwrap();
        if st.gui.is_none() {
            return "The Tether window is not open; no editor context.".into();
        }
        match ws.session {
            Some(id) => st.editor.get(&id).cloned().into_iter().collect(),
            None => st.editor.values().filter(|c| c.path.is_some()).cloned().collect(),
        }
    };
    let root = PathBuf::from(&ws.display);
    let single = ws.session.is_some();
    blocking(move || {
        // 规范化后相对工作区根的路径；不在工作区内为 None
        let rel = |p: &str| {
            let canon = std::fs::canonicalize(p).map(|c| PathBuf::from(workspace::display(&c))).unwrap_or_else(|_| PathBuf::from(p));
            workspace::rel_ci(&root, &canon)
        };
        let ctx = if single { ctxs.into_iter().next() } else { ctxs.into_iter().filter(|c| c.path.as_deref().and_then(rel).is_some()).max_by_key(|c| c.at) };
        let Some(ctx) = ctx else { return "No file is open in Tether's editor.".into() };
        let Some(path) = &ctx.path else { return "No file is open in Tether's editor.".into() };
        let Some(file) = rel(path) else { return "The file the user has open is outside this workspace.".into() };
        let mut out = format!("file: {file}
");
        if ctx.line > 0 {
            let _ = writeln!(out, "cursor: line {}, column {}", ctx.line, ctx.col.max(1));
        }
        match ctx.selection.as_deref().filter(|s| !s.is_empty()) {
            Some(sel) => {
                let _ = writeln!(out, "selection:
```
{sel}
```");
            }
            None => out.push_str("selection: (none)
"),
        }
        let others: Vec<String> = ctx.open_files.iter().filter_map(|p| rel(p)).collect();
        if !others.is_empty() {
            let _ = writeln!(out, "open files: {}", others.join(", "));
        }
        out
    })
    .await
    .unwrap_or_else(|e| e)
}

async fn open_in_editor(state: &Shared, ws: &Workspace, path: &str, line: Option<u32>, col: Option<u32>, focus: bool) -> Result<String, String> {
    let root = ws.root.clone();
    let input = path.to_string();
    let file = blocking(move || {
        let p = workspace::resolve_path(&root, &input)?;
        if p.is_file() { Ok(p) } else { Err(tr!("mcp.not_a_file", path = input)) }
    })
    .await??;
    // 目标会话：本会话；否则在本地会话中找工作区根与本工作区相同的（优先 GUI 当前激活的）
    let (has_gui, active, local) = {
        let st = state.lock().unwrap();
        let local: Vec<(u32, String)> = st.sessions.iter().filter(|(id, _)| crate::session::is_local(&st, **id)).map(|(id, s)| (*id, s.info.cwd.clone())).collect();
        (st.gui.is_some(), st.gui.as_ref().and_then(|g| g.active()), local)
    };
    if !has_gui {
        return Err(tr!("mcp.gui_not_connected"));
    }
    let rel = workspace::rel_display(&ws.root, &file);
    let own = ws.session.filter(|id| local.iter().any(|(sid, _)| sid == id));
    let (root, canon_file) = (ws.root.clone(), file.clone());
    let rel2 = rel.clone();
    // 目标会话，及发给 GUI 的路径：用会话 cwd 那种写法（未规范化的仓库根 + 相对路径），与 GUI 自己打开的标签同一写法才会复用标签
    let (target, shown) = blocking(move || {
        let raw_root = |cwd: &str| {
            let dir = Path::new(cwd);
            proto::git::find_head(dir).map_or(dir.to_path_buf(), |(r, _)| r)
        };
        let same = |cwd: &str| std::fs::canonicalize(raw_root(cwd)).is_ok_and(|c| c == root);
        let target = match own {
            Some(id) => Some(id),
            None => {
                let matching: Vec<u32> = local.iter().filter(|(_, cwd)| same(cwd)).map(|(id, _)| *id).collect();
                active.filter(|a| matching.contains(a)).or(matching.first().copied())
            }
        };
        let shown = target
            .and_then(|id| local.iter().find(|(sid, _)| *sid == id))
            .filter(|(_, cwd)| same(cwd))
            .map(|(_, cwd)| rel2.split('/').filter(|s| !s.is_empty()).fold(raw_root(cwd), |p, s| p.join(s)).display().to_string())
            .unwrap_or_else(|| workspace::display(&canon_file));
        (target, shown)
    })
    .await?;
    let Some(target) = target else { return Err(tr!("mcp.no_session")) };
    let st = state.lock().unwrap();
    let Some(gui) = &st.gui else { return Err(tr!("mcp.gui_not_connected")) };
    gui.send(&ServerMsg::OpenInEditor { session_id: target, path: shown, line, col, focus });
    let at = line.map(|l| format!(" at line {l}")).unwrap_or_default();
    if gui.active() == Some(target) {
        Ok(format!("Opened {rel}{at} in Tether's editor"))
    } else {
        let name = st.sessions.get(&target).map(|s| s.info.display_name().to_string()).unwrap_or_default();
        Ok(format!("Queued: {rel}{at} will open when the user switches to session \"{name}\" in Tether"))
    }
}

async fn notify_user(state: &Shared, ctx: &Ctx, ws: &Workspace, message: String, title: Option<String>) -> Result<String, String> {
    {
        let mut last = ctx.last_notify.lock().unwrap();
        if last.is_some_and(|t| t.elapsed() < NOTIFY_INTERVAL) {
            return Err(tr!("mcp.notify_rate"));
        }
        *last = Some(Instant::now());
    }
    let session = ws.session.unwrap_or(0);
    let title = title.filter(|t| !t.trim().is_empty()).unwrap_or_else(|| {
        let st = state.lock().unwrap();
        match st.sessions.get(&session) {
            Some(s) => format!("Claude · {}", s.info.display_name()),
            None => "Claude".into(),
        }
    });
    let state = state.clone();
    blocking(move || crate::notify::toast(&state, session, &title, &message)).await?;
    Ok("Notification shown".into())
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use proto::search::LineMatch;

    use super::*;
    use crate::session::State;

    fn temp_ws(name: &str) -> Workspace {
        let dir = std::env::temp_dir().join(format!("tether-tools-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(dir.join("src").join("a.txt"), "hello world\nhello again\n").unwrap();
        let root = std::fs::canonicalize(&dir).unwrap();
        Workspace { display: workspace::display(&root), root, session: None }
    }

    fn state() -> Shared {
        Arc::new(Mutex::new(State::default()))
    }

    async fn call_ok(st: &Shared, ws: &Workspace, tool: &str, args: Value) -> Result<String, String> {
        call(st, &Ctx::new(1, Ok(ws.clone())), tool, &args).await
    }

    #[tokio::test(flavor = "current_thread")]
    async fn search_args_clamped_and_validated() {
        let (st, ws) = (state(), temp_ws("args"));
        let out = call_ok(&st, &ws, "search_text", json!({ "query": "hello", "max_results": 99999 })).await.unwrap();
        assert!(out.starts_with("2 matches in 1 files"), "{out}");
        assert!(out.contains("src/a.txt\n  1:1: hello world"));
        assert!(call_ok(&st, &ws, "search_text", json!({ "query": "" })).await.is_err());
        assert!(call_ok(&st, &ws, "search_text", json!({ "query": "x", "bogus": 1 })).await.is_err());
        assert!(call_ok(&st, &ws, "search_text", json!({ "query": "x", "max_results": -1 })).await.is_err());
        assert!(call_ok(&st, &ws, "search_text", json!({ "query": 5 })).await.is_err());
        assert!(call_ok(&st, &ws, "search_text", json!({ "query": "x", "path": "../.." })).await.is_err());
        let out = call_ok(&st, &ws, "find_files", json!({ "query": "a.txt" })).await.unwrap();
        assert!(out.contains("src/a.txt"));
        // 无法确定工作区时，工具返回同样的错误
        let err = call(&st, &Ctx::new(1, Err("no ws".into())), "find_files", &json!({ "query": "a" })).await.unwrap_err();
        assert_eq!(err, "no ws");
    }

    #[test]
    fn format_search_output_budget() {
        let line = "x".repeat(280);
        let files: Vec<FileMatches> = (0..100)
            .map(|i| FileMatches { path: format!("f{i}.txt"), matches: (1..=20).map(|l| LineMatch { line: l, col: 1, text: line.clone(), ranges: vec![[0, 1]] }).collect() })
            .collect();
        let out = format_search(&files, 2000, true, 2000, false);
        assert!(out.len() <= OUTPUT_BUDGET + 200);
        assert!(out.contains("more matches not shown"));
        assert!(out.lines().next().unwrap().contains("stopped at max_results=2000"));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn editor_context_outside_workspace_hidden() {
        let st = state();
        let ws = temp_ws("ctx");
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        {
            let mut g = st.lock().unwrap();
            g.gui = Some(crate::session::Gui::new(1, tx));
            g.editor.insert(
                3,
                crate::session::EditorCtx { path: Some(r"C:\elsewhere\secret.txt".into()), line: 2, col: 1, selection: Some("secret".into()), open_files: vec![], at: Instant::now() },
            );
        }
        let ws3 = Workspace { session: Some(3), ..ws.clone() };
        let out = editor_context(&st, &ws3).await;
        assert!(!out.contains("secret"), "{out}");
        // 工作区内的文件：给出相对路径与选区
        let inside = PathBuf::from(&ws.display).join("src").join("a.txt").display().to_string();
        st.lock().unwrap().editor.get_mut(&3).unwrap().path = Some(inside);
        let out = editor_context(&st, &ws3).await;
        assert!(out.contains("file: src/a.txt") && out.contains("secret") && out.contains("line 2"), "{out}");
        // GUI 未连接
        st.lock().unwrap().gui = None;
        assert!(editor_context(&st, &ws3).await.contains("not open"));
    }

    fn git(dir: &str, args: &[&str]) {
        let ok = std::process::Command::new("git").args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false"]).args(args).current_dir(dir).output().unwrap().status.success();
        assert!(ok, "git {args:?}");
    }

    /// 带 path：已跟踪未修改 → No changes（不再当成新文件）；未跟踪 → 新文件 diff；已删除 → 删除 diff；目录与根目录
    #[test]
    fn workspace_changes_with_path() {
        let ws = temp_ws("chg");
        let d = ws.display.as_str();
        std::fs::write(PathBuf::from(d).join(".gitignore"), "*.log\n").unwrap();
        std::fs::write(PathBuf::from(d).join("src").join("gone.txt"), "bye\n").unwrap();
        git(d, &["init", "-q"]);
        git(d, &["add", "."]);
        git(d, &["commit", "-q", "-m", "init"]);
        std::fs::write(PathBuf::from(d).join("src").join("new.txt"), "fresh\n").unwrap();
        std::fs::write(PathBuf::from(d).join("x.log"), "ignored\n").unwrap();
        std::fs::remove_file(PathBuf::from(d).join("src").join("gone.txt")).unwrap();
        assert_eq!(changes(&ws, Some("src/a.txt")).unwrap(), "No changes in src/a.txt");
        assert_eq!(changes(&ws, Some("x.log")).unwrap(), "No changes in x.log");
        let new = changes(&ws, Some("src/new.txt")).unwrap();
        assert!(new.contains("new file") && new.contains("+fresh"), "{new}");
        let gone = changes(&ws, Some("src/gone.txt")).unwrap();
        assert!(gone.contains("deleted file") && gone.contains("-bye"), "{gone}");
        let dir = changes(&ws, Some("src")).unwrap();
        assert!(dir.contains("-bye") && !dir.contains("fresh"), "{dir}");
        assert!(changes(&ws, Some(".")).unwrap().contains("-bye"));
        // 目录只有未跟踪文件
        std::fs::create_dir_all(PathBuf::from(d).join("docs")).unwrap();
        std::fs::write(PathBuf::from(d).join("docs").join("n.md"), "x\n").unwrap();
        let docs = changes(&ws, Some("docs")).unwrap();
        assert!(docs.contains("untracked docs/n.md"), "{docs}");
        assert!(changes(&ws, Some("../x")).is_err());
    }

    /// GUI 上报的路径与工作区根写法不同（大小写）时照样识别为工作区内
    #[tokio::test(flavor = "current_thread")]
    async fn editor_context_path_spelling() {
        let st = state();
        let ws = temp_ws("spell");
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let upper = PathBuf::from(ws.display.to_uppercase()).join("SRC").join("A.TXT").display().to_string();
        {
            let mut g = st.lock().unwrap();
            g.gui = Some(crate::session::Gui::new(1, tx));
            g.editor.insert(4, crate::session::EditorCtx { path: Some(upper.clone()), line: 1, col: 1, selection: None, open_files: vec![upper], at: Instant::now() });
        }
        let out = editor_context(&st, &Workspace { session: Some(4), ..ws.clone() }).await;
        assert!(out.contains("file: src/a.txt") && out.contains("open files: src/a.txt"), "{out}");
        // 无会话时也按规范化后的路径挑选
        let out = editor_context(&st, &ws).await;
        assert!(out.contains("file: src/a.txt"), "{out}");
        // 经联接（junction）的写法：建不了联接的环境跳过
        let link = std::env::temp_dir().join(format!("tether-tools-link-{}", std::process::id()));
        let _ = std::fs::remove_dir(&link);
        let made = std::process::Command::new("cmd").args(["/c", "mklink", "/J"]).arg(&link).arg(&ws.display).output().is_ok_and(|o| o.status.success());
        if made {
            let via = link.join("src").join("a.txt").display().to_string();
            st.lock().unwrap().editor.get_mut(&4).unwrap().path = Some(via);
            let out = editor_context(&st, &Workspace { session: Some(4), ..ws.clone() }).await;
            let _ = std::fs::remove_dir(&link);
            assert!(out.contains("file: src/a.txt"), "{out}");
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn open_in_editor_requires_gui() {
        let (st, ws) = (state(), temp_ws("gui"));
        let err = call_ok(&st, &ws, "open_in_editor", json!({ "path": "src/a.txt" })).await.unwrap_err();
        assert_eq!(err, tr!("mcp.gui_not_connected"));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn open_in_editor_rejects_traversal() {
        let (st, ws) = (state(), temp_ws("trav"));
        for p in [r"..\..\Windows\win.ini", r"C:\Windows\win.ini", "src"] {
            assert!(call_ok(&st, &ws, "open_in_editor", json!({ "path": p })).await.is_err(), "{p}");
        }
    }

    #[test]
    fn remote_session_error() {
        let sessions = vec![(4, false, "/srv".to_string())];
        let ws = workspace::resolve(&sessions, Some(4), None, None);
        assert_eq!(ws.unwrap_err(), tr!("mcp.remote_unsupported"));
    }
}
