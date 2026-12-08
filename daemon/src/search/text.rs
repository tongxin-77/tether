//! 文件内容搜索：并行遍历，每个文件一组匹配行，经 emit 逐个交给调用方；达到条数上限或被取消即停

use std::{
    path::Path,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        mpsc,
    },
};

use grep_matcher::Matcher;
use grep_regex::{RegexMatcher, RegexMatcherBuilder};
use grep_matcher::LineTerminator;
use grep_searcher::{BinaryDetection, Searcher, SearcherBuilder, Sink, SinkMatch};
use ignore::WalkState;
use proto::search::{FileMatches, LINE_PREVIEW_CHARS, LineMatch, MAX_RESULTS_CAP, SearchQuery};

/// 每行最多记录的匹配范围数
const MAX_RANGES: usize = 50;
/// 预览窗口：首个匹配之前保留的字符数
const LEAD: usize = 80;

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Summary {
    pub files: u32,
    pub matches: u32,
    pub truncated: bool,
    pub cancelled: bool,
}

/// 构造匹配器：字面量 / 正则、大小写、整词；CRLF 文件中 `$` 也能匹配行尾
pub fn matcher(q: &SearchQuery) -> Result<RegexMatcher, String> {
    if q.query.is_empty() {
        return Err(tr!("search.empty_query"));
    }
    RegexMatcherBuilder::new()
        .case_insensitive(!q.case_sensitive)
        .word(q.whole_word)
        .fixed_strings(!q.is_regex)
        .line_terminator(Some(b'\n'))
        .crlf(true)
        .build(&q.query)
        .map_err(|e| tr!("search.invalid_regex", error = e))
}

/// 在 scope（base 内的目录或文件）中搜索；max 为匹配行总数上限（钳到 1..=2000）。
/// emit 返回 false 时停止。路径相对 base，'/' 分隔
pub fn run(base: &Path, scope: &Path, q: &SearchQuery, max: u32, cancel: &AtomicBool, mut emit: impl FnMut(FileMatches) -> bool) -> Result<Summary, String> {
    let matcher = matcher(q)?;
    let max = max.clamp(1, MAX_RESULTS_CAP) as usize;
    let mut wb = super::walker(base, scope, &q.include, &q.exclude, true)?;
    wb.threads(super::threads());
    let walk = wb.build_parallel();
    let found = AtomicUsize::new(0);
    let (tx, rx) = mpsc::channel::<FileMatches>();
    let mut sum = Summary::default();
    std::thread::scope(|s| {
        let (matcher, found) = (&matcher, &found);
        s.spawn(move || {
            walk.run(|| {
                let tx = tx.clone();
                // 须与匹配器的 crlf 一致，否则 search_path 报配置错误
                let mut searcher = SearcherBuilder::new()
                    .line_terminator(LineTerminator::crlf())
                    .binary_detection(BinaryDetection::quit(0))
                    .line_number(true)
                    .heap_limit(Some(16 * 1024 * 1024))
                    .build();
                Box::new(move |entry| {
                    if cancel.load(Ordering::Relaxed) || found.load(Ordering::Relaxed) >= max {
                        return WalkState::Quit;
                    }
                    let Ok(entry) = entry else { return WalkState::Continue };
                    if !entry.file_type().is_some_and(|t| t.is_file()) {
                        return WalkState::Continue;
                    }
                    let lines = search_file(&mut searcher, matcher, entry.path(), max - found.load(Ordering::Relaxed).min(max));
                    if lines.is_empty() {
                        return WalkState::Continue;
                    }
                    found.fetch_add(lines.len(), Ordering::Relaxed);
                    let path = crate::workspace::rel_display(base, entry.path());
                    if tx.send(FileMatches { path, matches: lines }).is_err() {
                        return WalkState::Quit;
                    }
                    WalkState::Continue
                })
            });
        });
        // 接收端为准：总数超过上限时截掉多出的部分（多个线程可能同时越过上限）
        for mut fm in rx {
            if sum.truncated || cancel.load(Ordering::Relaxed) {
                continue;
            }
            fm.matches.truncate(max - sum.matches as usize);
            sum.files += 1;
            sum.matches += fm.matches.len() as u32;
            if !emit(fm) {
                cancel.store(true, Ordering::Relaxed);
            }
            if sum.matches as usize >= max {
                sum.truncated = true;
            }
        }
    });
    sum.cancelled = cancel.load(Ordering::Relaxed);
    Ok(sum)
}

/// 搜索单个文件，最多 limit 行；二进制文件（含 NUL）与读取失败返回空
fn search_file(searcher: &mut Searcher, matcher: &RegexMatcher, path: &Path, limit: usize) -> Vec<LineMatch> {
    let mut sink = Collect { matcher, lines: Vec::new(), limit };
    // 内容搜索只看不超过 5MB 的文件，整份读入
    let Ok(bytes) = std::fs::read(path) else { return Vec::new() };
    let _ = searcher.search_slice(matcher, &searchable(&bytes), &mut sink);
    sink.lines
}

/// 按编辑器打开时的同一规则（fs.rs 的 decode_text）准备待搜索的字节：UTF-8 原样（去掉 BOM），UTF-16 带 BOM 交给 searcher 转码，
/// 不是合法 UTF-8 的文本按系统 ANSI 代码页解码成 UTF-8：中文查询能命中 GBK 等文件，预览不乱码，列号与编辑器一致。
/// 前 8KB 含 NUL 的视为二进制，原样交给 searcher（遇 NUL 即停）
fn searchable(bytes: &[u8]) -> std::borrow::Cow<'_, [u8]> {
    use std::borrow::Cow;
    if let Some(rest) = bytes.strip_prefix(b"\xEF\xBB\xBF") {
        return Cow::Borrowed(rest);
    }
    if bytes.starts_with(b"\xFF\xFE") || bytes.starts_with(b"\xFE\xFF") || std::str::from_utf8(bytes).is_ok() || bytes[..bytes.len().min(8192)].contains(&0) {
        return Cow::Borrowed(bytes);
    }
    match crate::fs::ansi_decode(bytes) {
        Some(s) => Cow::Owned(s.into_bytes()),
        None => Cow::Borrowed(bytes),
    }
}

struct Collect<'a> {
    matcher: &'a RegexMatcher,
    lines: Vec<LineMatch>,
    limit: usize,
}

impl Sink for Collect<'_> {
    type Error = std::io::Error;

    fn matched(&mut self, _: &Searcher, m: &SinkMatch<'_>) -> Result<bool, Self::Error> {
        let mut bytes = m.bytes();
        while let [rest @ .., b'\n' | b'\r'] = bytes {
            bytes = rest;
        }
        let mut ranges = Vec::new();
        let _ = self.matcher.find_iter(bytes, |r| {
            if r.start() < r.end() || ranges.is_empty() {
                ranges.push((r.start(), r.end()));
            }
            ranges.len() < MAX_RANGES
        });
        if let Some(lm) = line_match(m.line_number().unwrap_or(0) as u32, bytes, &ranges) {
            self.lines.push(lm);
        }
        Ok(self.lines.len() < self.limit)
    }
}

/// 一行的预览：字节范围 → 字符；超过 300 字符时以首个匹配前 80 字符为起点截取并加 "…"；列与范围为 UTF-16
pub fn line_match(line: u32, bytes: &[u8], ranges: &[(usize, usize)]) -> Option<LineMatch> {
    let &(first, _) = ranges.first()?;
    let chars: Vec<char> = String::from_utf8_lossy(bytes).chars().collect();
    let to_char = |b: usize| String::from_utf8_lossy(&bytes[..b.min(bytes.len())]).chars().count();
    let ranges: Vec<(usize, usize)> = ranges.iter().map(|&(s, e)| (to_char(s), to_char(e))).collect();
    let first_c = to_char(first);
    let u16_len = |cs: &[char]| cs.iter().map(|c| c.len_utf16()).sum::<usize>() as u32;
    let col = u16_len(&chars[..first_c]) + 1;
    let start = if chars.len() > LINE_PREVIEW_CHARS && first_c > LEAD { first_c - LEAD } else { 0 };
    let end = (start + LINE_PREVIEW_CHARS).min(chars.len());
    let prefix = if start > 0 { "…" } else { "" };
    let text = format!("{prefix}{}", chars[start..end].iter().collect::<String>());
    let shift = prefix.encode_utf16().count() as u32;
    let pos = |c: usize| shift + u16_len(&chars[start..c.clamp(start, end)]);
    let ranges = ranges.into_iter().filter(|&(s, _)| s >= start && s < end.max(start + 1)).map(|(s, e)| [pos(s), pos(e)]).collect();
    Some(LineMatch { line, col, text, ranges })
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("tether-search-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn q(query: &str) -> SearchQuery {
        SearchQuery { query: query.into(), ..Default::default() }
    }

    fn search(dir: &Path, query: &SearchQuery, max: u32) -> (Vec<FileMatches>, Summary) {
        let mut out = Vec::new();
        let sum = run(dir, dir, query, max, &AtomicBool::new(false), |f| {
            out.push(f);
            true
        })
        .unwrap();
        out.sort_by(|a, b| a.path.cmp(&b.path));
        (out, sum)
    }

    fn paths(r: &[FileMatches]) -> Vec<&str> {
        r.iter().map(|f| f.path.as_str()).collect()
    }

    #[test]
    fn finds_literal_and_respects_gitignore() {
        let d = temp("gi");
        std::fs::write(d.join(".gitignore"), "ignored/\n").unwrap();
        std::fs::create_dir_all(d.join("ignored")).unwrap();
        std::fs::create_dir_all(d.join("src")).unwrap();
        std::fs::write(d.join("ignored").join("a.txt"), "needle\n").unwrap();
        std::fs::write(d.join("src").join("b.txt"), "x\nfoo needle.bar\n").unwrap();
        let (r, sum) = search(&d, &q("needle.bar"), 100);
        assert_eq!(paths(&r), ["src/b.txt"]);
        assert_eq!((r[0].matches[0].line, r[0].matches[0].col), (2, 5));
        assert_eq!(sum, Summary { files: 1, matches: 1, truncated: false, cancelled: false });
        // 字面量：`.` 不是通配
        assert!(search(&d, &q("needleXbar"), 100).0.is_empty());
    }

    #[test]
    fn regex_case_word_options() {
        let d = temp("opts");
        std::fs::write(d.join("a.txt"), "Foo\nfoo\nfoobar\n").unwrap();
        let count = |query: SearchQuery| search(&d, &query, 100).1.matches;
        assert_eq!(count(q("foo")), 3);
        assert_eq!(count(SearchQuery { case_sensitive: true, ..q("Foo") }), 1);
        assert_eq!(count(SearchQuery { whole_word: true, ..q("foo") }), 2);
        assert_eq!(count(SearchQuery { is_regex: true, ..q("^fo+b") }), 1);
    }

    #[test]
    fn include_exclude_masks() {
        let d = temp("mask");
        for f in ["a.ts", "a.test.ts", "b.rs"] {
            std::fs::write(d.join(f), "hit\n").unwrap();
        }
        let query = SearchQuery { include: vec!["*.ts".into()], exclude: vec!["*.test.ts".into()], ..q("hit") };
        assert_eq!(paths(&search(&d, &query, 100).0), ["a.ts"]);
        let upper = SearchQuery { include: vec!["*.TS".into()], ..q("hit") };
        assert_eq!(search(&d, &upper, 100).0.len(), 2);
    }

    #[test]
    fn skips_binary_and_large_files() {
        let d = temp("bin");
        std::fs::write(d.join("bin.dat"), b"hit\0hit\n").unwrap();
        std::fs::write(d.join("big.txt"), format!("hit\n{}", "x".repeat(6 * 1024 * 1024))).unwrap();
        std::fs::write(d.join("ok.txt"), "hit\n").unwrap();
        assert_eq!(paths(&search(&d, &q("hit"), 100).0), ["ok.txt"]);
    }

    #[test]
    fn truncates_long_lines_with_ranges() {
        let line = format!("{}needle{}", "a".repeat(500), "b".repeat(500));
        let lm = line_match(1, line.as_bytes(), &[(500, 506)]).unwrap();
        assert_eq!(lm.col, 501);
        assert!(lm.text.starts_with('…'));
        assert_eq!(lm.text.chars().count(), LINE_PREVIEW_CHARS + 1);
        let [s, e] = lm.ranges[0];
        let u: Vec<u16> = lm.text.encode_utf16().collect();
        assert_eq!(String::from_utf16(&u[s as usize..e as usize]).unwrap(), "needle");
    }

    #[test]
    fn utf16_columns() {
        let line = "中文😀 needle";
        let start = line.find("needle").unwrap();
        let lm = line_match(1, line.as_bytes(), &[(start, start + 6)]).unwrap();
        // 中、文各 1 个码元，😀 为 2 个，再加空格
        assert_eq!(lm.col, 6);
        assert_eq!(lm.ranges, [[5, 11]]);
    }

    #[test]
    fn max_results_truncates() {
        let d = temp("max");
        for i in 0..20 {
            std::fs::write(d.join(format!("f{i}.txt")), "hit\nhit\nhit\n").unwrap();
        }
        let (r, sum) = search(&d, &q("hit"), 10);
        assert_eq!(sum.matches, 10);
        assert!(sum.truncated);
        assert_eq!(r.iter().map(|f| f.matches.len()).sum::<usize>(), 10);
    }

    #[test]
    fn cancel_stops_early() {
        let d = temp("cancel");
        for i in 0..200 {
            std::fs::write(d.join(format!("f{i}.txt")), "hit\n").unwrap();
        }
        let cancel = AtomicBool::new(false);
        let mut n = 0;
        let sum = run(&d, &d, &q("hit"), 2000, &cancel, |_| {
            n += 1;
            n < 3
        })
        .unwrap();
        assert!(sum.cancelled);
        assert!(sum.files <= 3);
    }

    #[test]
    fn crlf_dollar() {
        let d = temp("crlf");
        std::fs::write(d.join("a.txt"), "foo\r\nbar\r\n").unwrap();
        let (r, _) = search(&d, &SearchQuery { is_regex: true, ..q("foo$") }, 10);
        assert_eq!(r.len(), 1);
        assert_eq!(r[0].matches[0].text, "foo");
    }

    #[test]
    fn invalid_regex_error() {
        let d = temp("badre");
        let r = run(&d, &d, &SearchQuery { is_regex: true, ..q("(") }, 10, &AtomicBool::new(false), |_| true);
        assert!(r.is_err());
        assert!(run(&d, &d, &q(""), 10, &AtomicBool::new(false), |_| true).is_err());
    }

    #[test]
    fn hidden_files_but_not_dot_git() {
        let d = temp("hidden");
        std::fs::create_dir_all(d.join(".github")).unwrap();
        std::fs::create_dir_all(d.join(".git")).unwrap();
        std::fs::write(d.join(".github").join("ci.yml"), "hit\n").unwrap();
        std::fs::write(d.join(".git").join("config"), "hit\n").unwrap();
        assert_eq!(paths(&search(&d, &q("hit"), 10).0), [".github/ci.yml"]);
    }

    #[test]
    fn symlink_not_followed() {
        let d = temp("link");
        let other = temp("link-target");
        std::fs::write(other.join("x.txt"), "hit\n").unwrap();
        let ok = std::process::Command::new("cmd")
            .args(["/c", "mklink", "/J", &d.join("j").display().to_string(), &other.display().to_string()])
            .output()
            .is_ok_and(|o| o.status.success());
        if !ok {
            return;
        }
        assert!(search(&d, &q("hit"), 10).0.is_empty());
    }

    #[test]
    fn scope_single_file() {
        let d = temp("single");
        std::fs::write(d.join("a.txt"), "hit\n").unwrap();
        std::fs::write(d.join("b.txt"), "hit\n").unwrap();
        let mut out = Vec::new();
        run(&d, &d.join("b.txt"), &q("hit"), 10, &AtomicBool::new(false), |f| {
            out.push(f);
            true
        })
        .unwrap();
        assert_eq!(paths(&out), ["b.txt"]);
    }
    /// UTF-8 BOM 不计入列号（与编辑器一致）
    #[test]
    fn utf8_bom_not_counted() {
        let d = temp("bom");
        std::fs::write(d.join("a.txt"), b"\xEF\xBB\xBFab needle").unwrap();
        let (r, _) = search(&d, &q("needle"), 10);
        assert_eq!((r[0].matches[0].col, r[0].matches[0].text.as_str()), (4, "ab needle"));
    }

    /// 非 UTF-8 文本按系统 ANSI 代码页解码后再搜：中文系统（936）上 GBK 文件可用中文查询命中、预览不乱码、列号按解码后的字符；
    /// 其它代码页至少能按字节命中 ASCII 查询
    #[test]
    fn ansi_file_decoded() {
        let d = temp("gbk");
        // GBK 的 "// 中文 needle"
        std::fs::write(d.join("a.c"), b"// \xD6\xD0\xCE\xC4 needle\r\n").unwrap();
        let (r, _) = search(&d, &q("needle"), 10);
        assert_eq!(r.len(), 1);
        if crate::fs::acp() == 936 {
            let m = &r[0].matches[0];
            assert_eq!((m.col, m.text.as_str()), (7, "// 中文 needle"));
            let (r, _) = search(&d, &q("中文"), 10);
            assert_eq!(r[0].matches[0].col, 4);
        }
    }

    /// 含 NUL 的二进制文件不解码、不命中
    #[test]
    fn binary_not_decoded() {
        let d = temp("bin");
        std::fs::write(d.join("a.bin"), b"\x00\xFF\xFE needle").unwrap();
        let (r, _) = search(&d, &q("needle"), 10);
        assert!(r.is_empty());
    }
}
