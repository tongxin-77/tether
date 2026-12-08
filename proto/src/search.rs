//! 工作区搜索的消息类型：GUI（Find in Files / Go to File）与 MCP 工具共用

use serde::{Deserialize, Serialize};

/// 结果条数上限（GUI 与 MCP 共用）
pub const MAX_RESULTS_CAP: u32 = 2000;
/// 单行预览的最大字符数
pub const LINE_PREVIEW_CHARS: usize = 300;
/// 跳过大于此值的文件（字节）
pub const MAX_FILE_SIZE: u64 = 5 * 1024 * 1024;

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SearchQuery {
    pub query: String,
    pub is_regex: bool,
    pub case_sensitive: bool,
    pub whole_word: bool,
    /// glob（gitignore 语义，不含 / 的模式匹配任意层级文件名），大小写不敏感；空为不限
    pub include: Vec<String>,
    pub exclude: Vec<String>,
    /// 0 = 默认（GUI 2000 / MCP 200）；daemon 统一钳到 1..=2000
    pub max_results: u32,
}

/// 一个文件中的一行匹配
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LineMatch {
    /// 1 起始的行号
    pub line: u32,
    /// 首个匹配在整行中的列，1 起始，UTF-16 码元
    pub col: u32,
    /// 行预览：最多 300 字符；首个匹配太靠后时从其前 80 字符起截取并加 "…"；已去掉行尾 \r\n
    pub text: String,
    /// 匹配在 text 中的 [start, end)，UTF-16 码元
    pub ranges: Vec<[u32; 2]>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileMatches {
    /// 相对 root 的路径，'/' 分隔
    pub path: String,
    pub matches: Vec<LineMatch>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileHit {
    pub path: String,
    pub score: i32,
    /// 命中字符在 path 中的位置（UTF-16 下标），用于高亮
    pub positions: Vec<u32>,
}
