//! GUI 搜索消息的处理：内容搜索在阻塞线程中运行，结果每 100ms 或 50 个文件推送一批（短暂持锁），
//! 新请求取消旧请求；文件名查找同样在阻塞线程中完成

use std::{
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use proto::{
    ServerMsg,
    search::{MAX_RESULTS_CAP, SearchQuery},
};

use super::{files, text};
use crate::session::{self, Shared, State};

const FLUSH_EVERY: Duration = Duration::from_millis(100);
const FLUSH_FILES: usize = 50;
/// Go to File 默认 / 最多返回的条数
const FILES_DEFAULT: u32 = 100;
const FILES_CAP: u32 = 1000;

/// 本地会话检查：会话不存在或为远程会话时返回错误文字
fn local_only(st: &State, session_id: u32) -> Result<(), String> {
    match st.sessions.contains_key(&session_id) {
        false => Err(tr!("common.session_gone")),
        true if !session::is_local(st, session_id) => Err(tr!("search.remote_unsupported")),
        true => Ok(()),
    }
}

/// root 与 scope（目录或文件，相对路径相对 root；None 为整个 root）规范化并检查存在。
/// 来自 GUI（用户自己选的目录），不套用 MCP 的严格校验：允许 UNC（`\\wsl.localhost\…`、网络共享），也不要求 scope 在 root 内
/// （结果路径相对 root，不在 root 内时为完整路径；GUI 在 scope 位于工作区外时会把 root 换成 scope 所在目录）
fn resolve_scope(root: &str, scope: Option<&str>) -> Result<(PathBuf, PathBuf), String> {
    let base = std::fs::canonicalize(root).ok().filter(|b| b.is_dir()).ok_or_else(|| tr!("common.dir_not_found", dir = root))?;
    let scope = match scope.map(str::trim).filter(|s| !s.is_empty()) {
        Some(s) => {
            let p = std::path::Path::new(s);
            let joined = if p.is_absolute() || s.starts_with("\\\\") { p.to_path_buf() } else { base.join(p) };
            std::fs::canonicalize(&joined).map_err(|_| tr!("mcp.path_not_found", path = s))?
        }
        None => base.clone(),
    };
    Ok((base, scope))
}

pub fn start_text(state: &Shared, st: &mut State, req_id: u64, session_id: u32, root: String, scope: Option<String>, q: SearchQuery) {
    if let Err(error) = local_only(st, session_id) {
        return st.send(&ServerMsg::SearchDone { req_id, files: 0, matches: 0, truncated: false, cancelled: false, error: Some(error), elapsed_ms: 0 });
    }
    let flag = Arc::new(AtomicBool::new(false));
    if let Some((_, old)) = st.gui_search.replace((req_id, flag.clone())) {
        old.store(true, Ordering::Relaxed);
    }
    let state = state.clone();
    tokio::task::spawn_blocking(move || run_text(&state, req_id, &root, scope.as_deref(), &q, &flag));
}

/// 在当前（阻塞）线程中搜索并推送结果，结束时推送 SearchDone
fn run_text(state: &Shared, req_id: u64, root: &str, scope: Option<&str>, q: &SearchQuery, flag: &AtomicBool) {
    let t0 = Instant::now();
    let max = if q.max_results == 0 { MAX_RESULTS_CAP } else { q.max_results };
    let mut batch = Vec::new();
    let mut last = Instant::now();
    let flush = |batch: &mut Vec<_>| {
        if !batch.is_empty() && !flag.load(Ordering::Relaxed) {
            state.lock().unwrap().send(&ServerMsg::SearchHits { req_id, files: std::mem::take(batch) });
        }
        batch.clear();
    };
    let result = resolve_scope(root, scope).and_then(|(base, scope)| {
        text::run(&base, &scope, q, max, flag, |fm| {
            batch.push(fm);
            if batch.len() >= FLUSH_FILES || last.elapsed() >= FLUSH_EVERY {
                flush(&mut batch);
                last = Instant::now();
            }
            true
        })
    });
    flush(&mut batch);
    let elapsed_ms = t0.elapsed().as_millis() as u64;
    let mut st = state.lock().unwrap();
    if st.gui_search.as_ref().is_some_and(|(id, _)| *id == req_id) {
        st.gui_search = None;
    }
    let msg = match result {
        Ok(s) => {
            log!("搜索 #{req_id}「{}」：{} 个文件 {} 处匹配，{elapsed_ms}ms{}", q.query, s.files, s.matches, if s.cancelled { "（已取消）" } else { "" });
            ServerMsg::SearchDone { req_id, files: s.files, matches: s.matches, truncated: s.truncated, cancelled: s.cancelled, error: None, elapsed_ms }
        }
        Err(error) => ServerMsg::SearchDone { req_id, files: 0, matches: 0, truncated: false, cancelled: false, error: Some(error), elapsed_ms },
    };
    st.send(&msg);
}

/// 取消当前搜索；req_id 不是当前搜索时忽略
pub fn cancel(st: &mut State, req_id: u64) {
    if let Some((id, flag)) = &st.gui_search
        && *id == req_id
    {
        flag.store(true, Ordering::Relaxed);
    }
}

pub fn find_files(state: &Shared, st: &mut State, req_id: u64, session_id: u32, root: String, query: String, max: u32) {
    if let Err(error) = local_only(st, session_id) {
        return st.send(&ServerMsg::FileHits { req_id, files: Vec::new(), total: 0, truncated: false, error: Some(error) });
    }
    let max = if max == 0 { FILES_DEFAULT } else { max.min(FILES_CAP) };
    let state = state.clone();
    tokio::task::spawn_blocking(move || {
        let result = resolve_scope(&root, None).and_then(|(base, _)| files::find(&base, &query, max as usize));
        let msg = match result {
            Ok((files, total, truncated)) => ServerMsg::FileHits { req_id, files, total, truncated, error: None },
            Err(error) => ServerMsg::FileHits { req_id, files: Vec::new(), total: 0, truncated: false, error: Some(error) },
        };
        state.lock().unwrap().send(&msg);
    });
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use super::*;

    /// GUI 的 scope：相对路径相对 root，工作区外的绝对路径也可以，不存在的报错
    #[test]
    fn gui_scope_not_restricted_to_root() {
        let tmp = std::env::temp_dir().join(format!("tether-gui-scope-{}", std::process::id()));
        let (root, other) = (tmp.join("root"), tmp.join("other"));
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::create_dir_all(&other).unwrap();
        let r = root.display().to_string();
        let (base, scope) = resolve_scope(&r, Some("src")).unwrap();
        assert!(scope.starts_with(&base) && scope.ends_with("src"));
        let (_, scope) = resolve_scope(&r, Some(&other.display().to_string())).unwrap();
        assert_eq!(scope, std::fs::canonicalize(&other).unwrap());
        assert!(resolve_scope(&r, Some("missing")).is_err());
        assert!(resolve_scope(&tmp.join("nope").display().to_string(), None).is_err());
        let _ = std::fs::remove_dir_all(&tmp);
    }

    /// 两个测试并行共用：只建一次，避免一边删除重建一边在搜
    fn big_dir() -> PathBuf {
        static DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
        DIR.get_or_init(build_big_dir).clone()
    }

    fn build_big_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("tether-gui-search-{}", std::process::id()));
        if !dir.join("done").exists() {
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            let body: String = (0..200).map(|i| format!("line {i} hit something\n")).collect();
            for i in 0..3000 {
                std::fs::write(dir.join(format!("f{i}.txt")), &body).unwrap();
            }
            std::fs::write(dir.join("done"), "").unwrap();
        }
        dir
    }

    /// 搜索在阻塞线程中进行：current_thread 运行时上的定时器间隔不受影响
    #[tokio::test(flavor = "current_thread")]
    async fn gui_search_does_not_block_runtime() {
        let dir = big_dir();
        let state: Shared = Arc::new(Mutex::new(State::default()));
        let flag = Arc::new(AtomicBool::new(false));
        state.lock().unwrap().gui_search = Some((1, flag.clone()));
        let s2 = state.clone();
        let root = dir.display().to_string();
        let q = SearchQuery { query: "hit".into(), ..Default::default() };
        let h = tokio::task::spawn_blocking(move || run_text(&s2, 1, &root, None, &q, &flag));
        let mut tick = tokio::time::interval(Duration::from_millis(5));
        let mut worst = Duration::ZERO;
        let mut prev = Instant::now();
        while !h.is_finished() {
            tick.tick().await;
            worst = worst.max(prev.elapsed());
            prev = Instant::now();
        }
        assert!(worst < Duration::from_millis(50), "最大间隔 {worst:?}");
        assert!(state.lock().unwrap().gui_search.is_none());
    }

    #[tokio::test(flavor = "current_thread")]
    async fn new_search_cancels_previous() {
        let mut st = State::default();
        let first = Arc::new(AtomicBool::new(false));
        st.gui_search = Some((1, first.clone()));
        // 第二个请求覆盖第一个（会话不存在时直接回错误，不登记；这里直接模拟登记）
        if let Some((_, old)) = st.gui_search.replace((2, Arc::new(AtomicBool::new(false)))) {
            old.store(true, Ordering::Relaxed);
        }
        assert!(first.load(Ordering::Relaxed));
        // 取消只对当前请求生效
        cancel(&mut st, 1);
        assert!(!st.gui_search.as_ref().unwrap().1.load(Ordering::Relaxed));
        cancel(&mut st, 2);
        assert!(st.gui_search.as_ref().unwrap().1.load(Ordering::Relaxed));

        // 已取消的搜索以 cancelled 结束
        let dir = big_dir();
        let state: Shared = Arc::new(Mutex::new(State::default()));
        let flag = AtomicBool::new(true);
        let q = SearchQuery { query: "hit".into(), ..Default::default() };
        let sum = text::run(&dir, &dir, &q, 2000, &flag, |_| true).unwrap();
        assert!(sum.cancelled);
        drop(state);
    }
}
