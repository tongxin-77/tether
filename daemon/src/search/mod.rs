//! 工作区搜索（GUI 的 Find in Files / Go to File 与 MCP 工具共用）：ripgrep 的库 crate，遵守 .gitignore。
//! 全部为阻塞调用，由调用方放到 spawn_blocking / 独立线程，不占用 daemon 的 current_thread 运行时

use std::path::Path;

use ignore::{WalkBuilder, overrides::OverrideBuilder};

pub mod files;
pub mod fuzzy;
pub mod gui;
pub mod text;

/// 遍历 scope（目录或单个文件）：遵守 .gitignore / .ignore，含隐藏文件但跳过 .git，不跟随符号链接；
/// content 为内容搜索时跳过大于 5MB 的文件（文件名索引不跳过）；include / exclude 为相对 base 的 glob（不含 / 时匹配任意层级文件名，大小写不敏感）。
/// base 在 git 仓库中时按 git 的规则：只认仓库根及以下的 .gitignore（上级目录如家目录 dotfiles 仓库里的 `*` 不起作用）；
/// 不在仓库中时也遵守 .gitignore，但不读 base 以上的忽略文件
pub fn walker(base: &Path, scope: &Path, include: &[String], exclude: &[String], content: bool) -> Result<WalkBuilder, String> {
    let mut ov = OverrideBuilder::new(base);
    ov.case_insensitive(true).map_err(|e| tr!("search.invalid_glob", error = e))?;
    for g in include.iter().map(|g| g.trim()).filter(|g| !g.is_empty()) {
        ov.add(g).map_err(|e| tr!("search.invalid_glob", error = e))?;
    }
    for g in exclude.iter().map(|g| g.trim().trim_start_matches('!')).filter(|g| !g.is_empty()) {
        ov.add(&format!("!{g}")).map_err(|e| tr!("search.invalid_glob", error = e))?;
    }
    let ov = ov.build().map_err(|e| tr!("search.invalid_glob", error = e))?;
    let in_git = proto::git::find_head(base).is_some();
    let mut wb = WalkBuilder::new(scope);
    wb.hidden(false)
        .require_git(in_git)
        .follow_links(false)
        .overrides(ov)
        .filter_entry(|e| e.file_name() != ".git");
    if !in_git {
        // 不在 git 仓库中时 require_git(false) 会让 base 以上各级的 .gitignore 全部生效：不读上级，
        // scope 在 base 之下时手动加入 base 到 scope 上一级之间的忽略文件
        wb.parents(false);
        for dir in scope.ancestors().skip(1).take_while(|d| d.starts_with(base)) {
            for name in [".gitignore", ".ignore"] {
                let f = dir.join(name);
                if f.is_file() {
                    let _ = wb.add_ignore(f);
                }
            }
        }
    }
    if content {
        wb.max_filesize(Some(proto::search::MAX_FILE_SIZE));
    }
    Ok(wb)
}

/// 并行遍历的线程数：逻辑核数的一半，2 ~ 8
pub fn threads() -> usize {
    std::thread::available_parallelism().map_or(2, |n| n.get() / 2).clamp(2, 8)
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("tether-walk-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn files(base: &Path, scope: &Path) -> Vec<String> {
        let mut v: Vec<String> = walker(base, scope, &[], &[], false)
            .unwrap()
            .build()
            .flatten()
            .filter(|e| e.file_type().is_some_and(|t| t.is_file()))
            .map(|e| crate::workspace::rel_display(base, e.path()))
            .collect();
        v.sort();
        v
    }

    /// 上级目录（如家目录 dotfiles 仓库）的 `*` 不影响其下独立的 git 仓库
    #[test]
    fn parent_gitignore_above_repo_ignored() {
        let outer = temp("outer");
        std::fs::write(outer.join(".gitignore"), "*\n").unwrap();
        let repo = outer.join("code").join("app");
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        std::fs::write(repo.join(".git").join("HEAD"), "ref: refs/heads/main\n").unwrap();
        std::fs::write(repo.join(".gitignore"), "dist/\n").unwrap();
        std::fs::create_dir_all(repo.join("dist")).unwrap();
        std::fs::write(repo.join("dist").join("x.js"), "").unwrap();
        std::fs::write(repo.join("a.txt"), "").unwrap();
        assert_eq!(files(&repo, &repo), [".gitignore", "a.txt"]);
    }

    /// 不在 git 仓库中：上级的 .gitignore 不生效，本目录及 scope 以上到 base 之间的仍生效
    #[test]
    fn non_git_reads_only_within_base() {
        let outer = temp("nongit");
        std::fs::write(outer.join(".gitignore"), "*\n").unwrap();
        let base = outer.join("ws");
        std::fs::create_dir_all(base.join("src").join("gen")).unwrap();
        std::fs::write(base.join(".gitignore"), "*.log\n").unwrap();
        std::fs::write(base.join("src").join("a.txt"), "").unwrap();
        std::fs::write(base.join("src").join("b.log"), "").unwrap();
        std::fs::write(base.join("src").join("gen").join("c.log"), "").unwrap();
        assert_eq!(files(&base, &base), [".gitignore", "src/a.txt"]);
        // scope 为子目录时 base 的 .gitignore 照样生效
        assert_eq!(files(&base, &base.join("src")), ["src/a.txt"]);
    }

    /// 文件名遍历不受 5MB 限制，内容搜索的遍历跳过
    #[test]
    fn size_limit_only_for_content() {
        let d = temp("size");
        std::fs::write(d.join("big.db"), vec![b'x'; proto::search::MAX_FILE_SIZE as usize + 1]).unwrap();
        assert_eq!(files(&d, &d), ["big.db"]);
        let content = walker(&d, &d, &[], &[], true).unwrap().build().flatten().filter(|e| e.file_type().is_some_and(|t| t.is_file())).count();
        assert_eq!(content, 0);
    }
}
