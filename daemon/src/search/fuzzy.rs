//! 文件名模糊匹配（Go to File）：query 不含 '/' 时只匹配文件名，含 '/' 时匹配整条相对路径；
//! 连续子串命中最优，其次为子序列（词边界 / 驼峰 / 连续命中加分），路径越长、间隔越多分越低

/// 查询预处理：`\` 视作 `/`；位于 root（显示形式）内的绝对路径转成相对路径，root 外的绝对路径返回 None（不会有匹配）
pub fn normalize_query(root: &str, query: &str) -> Option<String> {
    let q = query.trim().replace('\\', "/");
    let b = q.as_bytes();
    let absolute = (b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && b[2] == b'/') || q.starts_with("//");
    if !absolute {
        return Some(q);
    }
    let root = root.replace('\\', "/");
    let root = root.trim_end_matches('/');
    let (ql, rl) = (q.to_lowercase(), root.to_lowercase());
    if ql == rl {
        return Some(String::new());
    }
    ql.strip_prefix(&format!("{rl}/")).and_then(|_| q.get(root.len() + 1..)).map(str::to_string)
}

/// 匹配成功返回 (分数, 命中字符在 path 中的 UTF-16 下标)
pub fn score(query: &str, path: &str) -> Option<(i32, Vec<u32>)> {
    let q: Vec<char> = query.chars().filter(|c| !c.is_whitespace()).map(|c| if c == '\\' { '/' } else { c }).flat_map(char::to_lowercase).collect();
    if q.is_empty() {
        return None;
    }
    let all: Vec<char> = path.chars().collect();
    let name_start = if q.contains(&'/') { 0 } else { all.iter().rposition(|&c| c == '/').map_or(0, |i| i + 1) };
    let target = &all[name_start..];
    let lower: Vec<char> = target.iter().map(|c| c.to_lowercase().next().unwrap_or(*c)).collect();
    let boundary = |i: usize| i == 0 || matches!(target[i - 1], '/' | '\\' | '_' | '-' | '.' | ' ') || (target[i].is_uppercase() && target[i - 1].is_lowercase());

    let (mut score, idx) = match find_sub(&lower, &q) {
        // 连续子串：越靠前越好；整个名字相等、名字前缀额外加分
        Some(start) => {
            let mut s = 1000 - start as i32 * 5;
            if start == 0 {
                s += 300;
            }
            if q.len() == lower.len() {
                s += 1000;
            } else if boundary(start) {
                s += 100;
            }
            (s, (start..start + q.len()).collect::<Vec<_>>())
        }
        None => subsequence(&lower, &q, &boundary)?,
    };
    score -= all.len() as i32 / 4;
    let u16_before: Vec<u32> = all
        .iter()
        .scan(0u32, |acc, c| {
            let at = *acc;
            *acc += c.len_utf16() as u32;
            Some(at)
        })
        .collect();
    let positions = idx.into_iter().map(|i| u16_before[name_start + i]).collect();
    if name_start > 0 {
        score += 50;
    }
    Some((score, positions))
}

fn find_sub(hay: &[char], needle: &[char]) -> Option<usize> {
    (needle.len() <= hay.len()).then(|| hay.windows(needle.len()).position(|w| w == needle)).flatten()
}

/// 子序列匹配：每个 query 字符优先取下一个词边界上的出现，否则取最近的出现
fn subsequence(lower: &[char], q: &[char], boundary: &dyn Fn(usize) -> bool) -> Option<(i32, Vec<usize>)> {
    let mut idx = Vec::with_capacity(q.len());
    let mut from = 0;
    for (k, &c) in q.iter().enumerate() {
        let next = (from..lower.len()).find(|&i| lower[i] == c)?;
        // 上一个字符刚命中时优先连续；否则在剩余字符仍能匹配的前提下优先词边界
        let prefer_boundary = idx.last().is_none_or(|&l| l + 1 != next);
        let pick = if prefer_boundary {
            (next..lower.len()).find(|&i| lower[i] == c && boundary(i) && rest_matches(lower, i + 1, &q[k + 1..])).unwrap_or(next)
        } else {
            next
        };
        idx.push(pick);
        from = pick + 1;
    }
    let mut s = 0;
    for (k, &i) in idx.iter().enumerate() {
        s += 10;
        if boundary(i) {
            s += 30;
        }
        if k > 0 && idx[k - 1] + 1 == i {
            s += 20;
        }
        if k > 0 {
            s -= (i - idx[k - 1] - 1).min(10) as i32;
        }
    }
    if idx[0] == 0 {
        s += 50;
    }
    Some((s, idx))
}

fn rest_matches(lower: &[char], from: usize, q: &[char]) -> bool {
    let mut it = lower[from.min(lower.len())..].iter();
    q.iter().all(|c| it.any(|x| x == c))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rank<'a>(query: &str, paths: &[&'a str]) -> Vec<&'a str> {
        let mut v: Vec<(i32, &str)> = paths.iter().filter_map(|p| score(query, p).map(|(s, _)| (s, *p))).collect();
        v.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.len().cmp(&b.1.len())));
        v.into_iter().map(|(_, p)| p).collect()
    }

    #[test]
    fn exact_name_ranks_first() {
        let r = rank("preview.ts", &["src/preview-utils.ts", "src/preview.ts", "docs/old/preview.ts.bak"]);
        assert_eq!(r[0], "src/preview.ts");
    }

    #[test]
    fn camel_humps() {
        let r = rank("prevut", &["src/preview-utils.ts", "src/prevent.ts", "src/main.ts"]);
        assert_eq!(r, ["src/preview-utils.ts"]);
        assert!(score("GF", "src/GotoFile.ts").is_some());
        let r = rank("gf", &["src/components/goto-file.ts", "src/git-panel-file.ts"]);
        assert_eq!(r[0], "src/components/goto-file.ts");
    }

    #[test]
    fn path_segments_query() {
        // 含 '/' 时匹配整条路径
        assert!(score("comp/term", "src/components/terminal.ts").is_some());
        assert!(score("comp/term", "src/terminal.ts").is_none());
        // 不含 '/' 时只匹配文件名
        assert!(score("components", "src/components/terminal.ts").is_none());
    }

    #[test]
    fn positions_for_highlight() {
        let (_, pos) = score("main", "src/main.ts").unwrap();
        assert_eq!(pos, [4, 5, 6, 7]);
        // 非 BMP 字符占两个 UTF-16 码元
        let (_, pos) = score("a", "😀/a.ts").unwrap();
        assert_eq!(pos, [3]);
    }

    #[test]
    fn no_match_none() {
        assert!(score("xyz", "src/main.ts").is_none());
        assert!(score("", "src/main.ts").is_none());
    }

    #[test]
    fn backslash_and_absolute_queries() {
        // `\` 与 `/` 等价
        assert!(score(r"comp\term", "src/components/terminal.ts").is_some());
        let root = r"C:\work\proj";
        assert_eq!(normalize_query(root, r"src\main.ts").as_deref(), Some("src/main.ts"));
        // 工作区内的绝对路径（大小写、分隔符不同也算）→ 相对路径
        assert_eq!(normalize_query(root, r"c:\Work\proj\src\main.ts").as_deref(), Some("src/main.ts"));
        assert_eq!(normalize_query(root, "C:/work/proj/src/main.ts").as_deref(), Some("src/main.ts"));
        assert!(score(&normalize_query(root, r"C:\work\proj\src\main.ts").unwrap(), "src/main.ts").is_some());
        // 工作区外的绝对路径：没有匹配
        assert_eq!(normalize_query(root, r"C:\work\other\main.ts"), None);
        assert_eq!(normalize_query(root, r"C:\work\proj2\main.ts"), None);
        assert_eq!(normalize_query(r"\\srv\share\proj", r"\\srv\share\proj\a.ts").as_deref(), Some("a.ts"));
    }
}
