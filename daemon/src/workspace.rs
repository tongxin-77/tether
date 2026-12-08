//! MCP 的工作区解析与路径安全：由会话 / CLAUDE_PROJECT_DIR / 进程 cwd 推定工作区根（git 仓库根，不在仓库中取目录本身），
//! 工具的路径参数一律规范化（解析符号链接与联接）后须位于根内。均做文件 IO，调用方在阻塞线程中执行

use std::path::{Component, Path, PathBuf};

/// 锁内拷贝出的会话快照：(id, 是否本地, 启动目录)
pub type SessionView = Vec<(u32, bool, String)>;

#[derive(Clone, Debug)]
pub struct Workspace {
    /// 规范化后的根（`\\?\` 形式），用于前缀比较
    pub root: PathBuf,
    /// 显示 / 运行 git 用的根（去掉 `\\?\` 前缀）
    pub display: String,
    /// 桥所在的 Tether 会话（存在且为本地时）
    pub session: Option<u32>,
}

/// 解析工作区：会话（远程报错；id 已不存在时视为无会话）→ 候选目录 project_dir > cwd（等于 Claude 配置目录或用户目录时丢弃）
/// > 会话启动目录 → 仓库根（不在仓库中取目录本身）；拒绝盘符根与用户目录本身
pub fn resolve(sessions: &SessionView, session: Option<u32>, project_dir: Option<&str>, cwd: Option<&str>) -> Result<Workspace, String> {
    let found = session.and_then(|id| sessions.iter().find(|(sid, ..)| *sid == id));
    if let Some((_, false, _)) = found {
        return Err(tr!("mcp.remote_unsupported"));
    }
    let session_cwd = found.map(|(.., cwd)| cwd.as_str());
    let home = std::env::var_os("USERPROFILE").map(PathBuf::from);
    let config_dir = match std::env::var_os("CLAUDE_CONFIG_DIR").filter(|d| !d.is_empty()) {
        Some(d) => Some(PathBuf::from(d)),
        None => home.as_ref().map(|h| h.join(".claude")),
    };
    let cwd = cwd.filter(|c| ![&home, &config_dir].iter().any(|p| p.as_deref().is_some_and(|p| same_path(p, Path::new(c)))));
    let dir = [project_dir, cwd, session_cwd]
        .into_iter()
        .flatten()
        .map(str::trim)
        .filter(|d| !d.is_empty())
        .map(PathBuf::from)
        .find(|d| d.is_dir())
        .ok_or_else(|| tr!("mcp.no_workspace"))?;
    let root = proto::git::find_head(&dir).map_or(dir, |(r, _)| r);
    let canon = std::fs::canonicalize(&root).map_err(|_| tr!("mcp.no_workspace"))?;
    if canon.parent().is_none() || home.as_deref().is_some_and(|h| same_path(h, &canon)) {
        return Err(tr!("mcp.no_workspace"));
    }
    Ok(Workspace { display: display(&canon), root: canon, session: found.map(|(id, ..)| *id) })
}

/// 工具的路径参数 → 根内已存在的规范路径：拒绝空串 / NUL、`\\` 开头（verbatim / 设备 / UNC）、ADS 与盘符相对路径、`..` 组件；
/// 相对路径相对 root；canonicalize（解析符号链接与联接）后按组件、忽略大小写比较须以 root 开头
pub fn resolve_path(root: &Path, input: &str) -> Result<PathBuf, String> {
    let joined = checked_join(root, input)?;
    let canon = std::fs::canonicalize(&joined).map_err(|_| tr!("mcp.path_not_found", path = input))?;
    if !inside(root, &canon) {
        return Err(tr!("mcp.path_outside", path = input));
    }
    Ok(canon)
}

/// 同 resolve_path，但允许路径不存在（如已删除的文件）：规范化最深的已存在上级（须在根内）再接上其余部分
pub fn resolve_path_allow_missing(root: &Path, input: &str) -> Result<PathBuf, String> {
    let joined = checked_join(root, input)?;
    if let Ok(canon) = std::fs::canonicalize(&joined) {
        return if inside(root, &canon) { Ok(canon) } else { Err(tr!("mcp.path_outside", path = input)) };
    }
    let base = joined.ancestors().skip(1).find(|a| a.exists()).ok_or_else(|| tr!("mcp.path_not_found", path = input))?;
    let canon = std::fs::canonicalize(base).map_err(|_| tr!("mcp.path_not_found", path = input))?;
    if !inside(root, &canon) {
        return Err(tr!("mcp.path_outside", path = input));
    }
    let rest = joined.strip_prefix(base).map_err(|_| tr!("mcp.path_invalid", path = input))?;
    Ok(canon.join(rest))
}

/// 路径参数的语法检查，并把相对路径接到 root 上（不访问文件系统）
fn checked_join(root: &Path, input: &str) -> Result<PathBuf, String> {
    let bad = || tr!("mcp.path_invalid", path = input);
    if input.trim().is_empty() || input.contains('\0') || input.starts_with("\\\\") || input.starts_with("//") {
        return Err(bad());
    }
    for (i, c) in input.char_indices() {
        // 只允许 `C:\` / `C:/` 形式的盘符冒号
        let drive = i == 1 && input.as_bytes()[0].is_ascii_alphabetic() && matches!(input.as_bytes().get(2), Some(b'\\' | b'/'));
        if c == ':' && !drive {
            return Err(bad());
        }
    }
    let p = Path::new(input);
    if p.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(bad());
    }
    Ok(if p.is_absolute() { p.to_path_buf() } else { root.join(p) })
}

/// p 是否为 root 本身或其下的路径（按组件、忽略大小写）
pub fn inside(root: &Path, p: &Path) -> bool {
    let key = |c: Component| c.as_os_str().to_string_lossy().to_lowercase();
    let mut pc = p.components();
    root.components().all(|r| pc.next().is_some_and(|c| key(c) == key(r)))
}

/// 相对 root 的路径，'/' 分隔（按组件、忽略大小写去前缀，与 inside 一致）；不在 root 内时为完整显示路径
pub fn rel_display(root: &Path, p: &Path) -> String {
    rel_ci(root, p).unwrap_or_else(|| display(p))
}

/// p 在 root 内时相对 root 的路径（'/' 分隔，root 本身为空串），否则 None
pub fn rel_ci(root: &Path, p: &Path) -> Option<String> {
    if !inside(root, p) {
        return None;
    }
    let n = root.components().count();
    Some(p.components().skip(n).map(|c| c.as_os_str().to_string_lossy().into_owned()).collect::<Vec<_>>().join("/"))
}

/// 去掉 canonicalize 产生的 `\\?\` 前缀（`\\?\UNC\` 还原为 `\\`）
pub fn display(p: &Path) -> String {
    let s = p.display().to_string();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else {
        s.strip_prefix(r"\\?\").map(str::to_string).unwrap_or(s)
    }
}

/// 两个路径是否指同一位置：能规范化时比规范路径，否则按字符串（忽略大小写与分隔符差异、末尾分隔符）
fn same_path(a: &Path, b: &Path) -> bool {
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(a), Ok(b)) => a == b || display(&a).eq_ignore_ascii_case(&display(&b)),
        _ => {
            let norm = |p: &Path| p.display().to_string().replace('/', "\\").trim_end_matches('\\').to_lowercase();
            norm(a) == norm(b)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("tether-ws-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(dir.join("src").join("a.txt"), "x").unwrap();
        std::fs::canonicalize(dir).unwrap()
    }

    #[test]
    fn resolves_relative_inside_root() {
        let root = temp("rel");
        let p = resolve_path(&root, "src/a.txt").unwrap();
        assert_eq!(rel_display(&root, &p), "src/a.txt");
        assert!(resolve_path(&root, "src\\a.txt").is_ok());
        assert!(resolve_path(&root, "src/missing.txt").is_err());
    }

    #[test]
    fn rejects_parent_dir() {
        let root = temp("parent");
        assert!(resolve_path(&root, "../x").is_err());
        assert!(resolve_path(&root, "src/../src/a.txt").is_err());
        assert!(resolve_path(&root, "..\\..\\Windows\\win.ini").is_err());
    }

    #[test]
    fn rejects_absolute_outside() {
        let root = temp("abs");
        let other = temp("abs-other");
        let outside = display(&other.join("src").join("a.txt"));
        assert!(resolve_path(&root, &outside).is_err());
        let ok = display(&root.join("src").join("a.txt"));
        assert!(resolve_path(&root, &ok).is_ok());
    }

    #[test]
    fn rejects_ads_unc_verbatim_device() {
        let root = temp("ads");
        for bad in ["src/a.txt:secret", r"\\?\C:\", r"\\srv\s", r"\\.\CON", "C:foo", "", "CON:"] {
            assert!(resolve_path(&root, bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn rejects_junction_escape() {
        let root = temp("junction");
        let other = temp("junction-target");
        let link = root.join("link");
        let ok = std::process::Command::new("cmd")
            .args(["/c", "mklink", "/J", &display(&link), &display(&other)])
            .output()
            .is_ok_and(|o| o.status.success());
        if !ok {
            return; // 无法创建联接时跳过
        }
        assert!(resolve_path(&root, "link/src/a.txt").is_err());
    }

    #[test]
    fn case_insensitive_root_prefix() {
        let root = temp("case");
        let upper = display(&root.join("SRC").join("A.TXT")).to_uppercase();
        assert!(resolve_path(&root, &upper).is_ok());
        assert!(inside(Path::new(r"C:\Repo"), Path::new(r"c:\repo\x")));
        assert!(!inside(Path::new(r"C:\Repo"), Path::new(r"C:\Repo2\x")));
    }

    #[test]
    fn root_prefers_project_dir_git_root() {
        let repo = temp("git");
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        std::fs::write(repo.join(".git").join("HEAD"), "ref: refs/heads/main\n").unwrap();
        let other = temp("git-other");
        let sub = display(&repo.join("src"));
        let ws = resolve(&vec![], None, Some(&sub), Some(&display(&other))).unwrap();
        assert_eq!(ws.root, repo);
        // 不在仓库中：取目录本身
        let ws = resolve(&vec![], None, None, Some(&display(&other))).unwrap();
        assert_eq!(ws.root, other);
    }

    #[test]
    fn rejects_home_or_drive_root() {
        assert!(resolve(&vec![], None, Some(r"C:\"), None).is_err());
        if let Ok(home) = std::env::var("USERPROFILE") {
            assert!(resolve(&vec![], None, Some(&home), None).is_err());
        }
        assert!(resolve(&vec![], None, None, None).is_err());
    }

    #[test]
    fn ignores_cwd_equal_to_claude_config_dir() {
        let Ok(home) = std::env::var("USERPROFILE") else { return };
        let claude = Path::new(&home).join(".claude");
        if !claude.is_dir() || std::env::var_os("CLAUDE_CONFIG_DIR").is_some() {
            return;
        }
        let proj = temp("cfg");
        // cwd 为 ~/.claude 被丢弃，退回会话目录
        let sessions = vec![(3, true, display(&proj))];
        let ws = resolve(&sessions, Some(3), None, Some(&claude.display().to_string())).unwrap();
        assert_eq!((ws.root, ws.session), (proj, Some(3)));
    }

    #[test]
    fn remote_session_rejected() {
        let sessions = vec![(2, false, "/home/u".to_string())];
        assert!(resolve(&sessions, Some(2), None, None).is_err());
    }

    #[test]
    fn stale_session_falls_back() {
        let proj = temp("stale");
        let ws = resolve(&vec![], Some(9), Some(&display(&proj)), None).unwrap();
        assert_eq!((ws.root, ws.session), (proj, None));
    }

    /// 已删除的文件：路径可以不存在，但同样不能越界
    #[test]
    fn allow_missing_inside_only() {
        let root = temp("missing");
        let p = resolve_path_allow_missing(&root, "src/gone.txt").unwrap();
        assert_eq!(rel_display(&root, &p), "src/gone.txt");
        assert_eq!(rel_display(&root, &resolve_path_allow_missing(&root, "new/dir/x.rs").unwrap()), "new/dir/x.rs");
        assert_eq!(rel_display(&root, &resolve_path_allow_missing(&root, "src/a.txt").unwrap()), "src/a.txt");
        assert!(resolve_path_allow_missing(&root, "../gone.txt").is_err());
        assert!(resolve_path_allow_missing(&root, r"C:\Windows\gone.txt").is_err());
        assert!(resolve_path_allow_missing(&root, r"\\srv\share\x").is_err());
    }

    /// 去前缀与 inside 一致：按组件、忽略大小写
    #[test]
    fn rel_case_insensitive() {
        let root = Path::new(r"C:\Work\Proj");
        assert_eq!(rel_ci(root, Path::new(r"c:\work\proj\Src\a.ts")).as_deref(), Some("Src/a.ts"));
        assert_eq!(rel_ci(root, Path::new(r"C:\Work\Proj")).as_deref(), Some(""));
        assert_eq!(rel_ci(root, Path::new(r"C:\Work\Proj2\a.ts")), None);
        assert_eq!(rel_display(root, Path::new(r"C:\other\a.ts")), r"C:\other\a.ts");
    }
}
