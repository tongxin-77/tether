//! 文件名索引（Go to File / find_files）：按根目录缓存一次遍历的相对路径列表，超过 10 秒再查询时重建；
//! 最多缓存 4 个根（最近使用优先），单个根最多 30 万个文件

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use proto::search::FileHit;

const STALE: Duration = Duration::from_secs(10);
const MAX_FILES: usize = 300_000;
const MAX_ROOTS: usize = 4;

pub struct Index {
    pub files: Vec<String>,
    pub truncated: bool,
    built: Instant,
}

static INDEX: Mutex<Option<HashMap<PathBuf, (Arc<Index>, Instant)>>> = Mutex::new(None);

/// 遍历 root 建立索引（遵守 .gitignore，与内容搜索同一套规则）
fn build(root: &Path) -> Result<Index, String> {
    let walk = super::walker(root, root, &[], &[], false)?.build();
    let mut files = Vec::new();
    let mut truncated = false;
    for entry in walk.flatten() {
        if !entry.file_type().is_some_and(|t| t.is_file()) {
            continue;
        }
        if files.len() >= MAX_FILES {
            truncated = true;
            break;
        }
        files.push(crate::workspace::rel_display(root, entry.path()));
    }
    Ok(Index { files, truncated, built: Instant::now() })
}

/// 取 root 的索引：缓存不存在或已过期时在当前（阻塞）线程重建
pub fn index(root: &Path) -> Result<Arc<Index>, String> {
    let cached = {
        let mut g = INDEX.lock().unwrap();
        let map = g.get_or_insert_with(HashMap::new);
        map.get_mut(root).map(|(ix, used)| {
            *used = Instant::now();
            ix.clone()
        })
    };
    if let Some(ix) = cached.filter(|ix| ix.built.elapsed() < STALE) {
        return Ok(ix);
    }
    let ix = Arc::new(build(root)?);
    let mut g = INDEX.lock().unwrap();
    let map = g.get_or_insert_with(HashMap::new);
    map.insert(root.to_path_buf(), (ix.clone(), Instant::now()));
    while map.len() > MAX_ROOTS {
        let Some(oldest) = map.iter().min_by_key(|(_, (_, used))| *used).map(|(k, _)| k.clone()) else { break };
        map.remove(&oldest);
    }
    Ok(ix)
}

/// 按文件名模糊查找：返回 (最佳的 max 个, 匹配总数, 索引是否被截断)
pub fn find(root: &Path, query: &str, max: usize) -> Result<(Vec<FileHit>, u32, bool), String> {
    // 粘贴的绝对路径：工作区内的转成相对路径，工作区外的不会有匹配
    let Some(query) = super::fuzzy::normalize_query(&crate::workspace::display(root), query) else { return Ok((Vec::new(), 0, false)) };
    let query = query.as_str();
    let ix = index(root)?;
    let mut hits: Vec<FileHit> = ix
        .files
        .iter()
        .filter_map(|p| super::fuzzy::score(query, p).map(|(score, positions)| FileHit { path: p.clone(), score, positions }))
        .collect();
    let total = hits.len() as u32;
    hits.sort_by(|a, b| b.score.cmp(&a.score).then(a.path.len().cmp(&b.path.len())).then(a.path.cmp(&b.path)));
    hits.truncate(max.max(1));
    Ok((hits, total, ix.truncated))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("tether-files-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("src")).unwrap();
        dir
    }

    #[test]
    fn index_respects_gitignore() {
        let d = temp("gi");
        std::fs::write(d.join(".gitignore"), "dist/\n").unwrap();
        std::fs::create_dir_all(d.join("dist")).unwrap();
        std::fs::write(d.join("dist").join("main.js"), "").unwrap();
        std::fs::write(d.join("src").join("main.ts"), "").unwrap();
        let (hits, total, truncated) = find(&d, "main", 10).unwrap();
        assert_eq!((total, truncated), (1, false));
        assert_eq!(hits[0].path, "src/main.ts");
    }

    #[test]
    fn index_rebuilds_when_stale() {
        let d = temp("stale");
        std::fs::write(d.join("src").join("a.ts"), "").unwrap();
        assert_eq!(find(&d, "b.ts", 10).unwrap().1, 0);
        std::fs::write(d.join("src").join("b.ts"), "").unwrap();
        // 缓存未过期：仍看不到新文件
        assert_eq!(find(&d, "b.ts", 10).unwrap().1, 0);
        // 人为让缓存过期
        {
            let mut g = INDEX.lock().unwrap();
            let (ix, _) = g.as_mut().unwrap().get_mut(d.as_path()).unwrap();
            *ix = Arc::new(Index { files: ix.files.clone(), truncated: false, built: Instant::now() - STALE * 2 });
        }
        assert_eq!(find(&d, "b.ts", 10).unwrap().1, 1);
    }

    /// 粘贴的绝对路径（工作区内）按相对路径匹配；工作区外的没有结果；`\` 与 `/` 等价
    #[test]
    fn absolute_and_backslash_queries() {
        let d = std::fs::canonicalize(temp("abs")).unwrap();
        std::fs::write(d.join("src").join("main.ts"), "").unwrap();
        let abs = format!(r"{}\src\main.ts", crate::workspace::display(&d));
        let (hits, total, _) = find(&d, &abs, 10).unwrap();
        assert_eq!((total, hits[0].path.as_str()), (1, "src/main.ts"));
        assert_eq!(find(&d, r"src\main", 10).unwrap().1, 1);
        assert_eq!(find(&d, r"C:\definitely\elsewhere\main.ts", 10).unwrap().1, 0);
    }
}
