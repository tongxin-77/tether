// 文件预览的纯逻辑：可预览 / 编辑类型判定、编辑器语言、纯文本分块、Markdown 顶层块分组（便于单测）
import { t } from "./i18n";

/** 超过此大小的文件只读预览、不提供编辑 */
export const MAX_EDIT = 5 * 1024 * 1024;

/** 按文本打开的文件名（小写，精确匹配） */
const TEXT_NAMES = new Set([
  ".gitignore", ".gitattributes", ".gitmodules", ".dockerignore", ".editorconfig", ".npmrc", ".yarnrc", ".nvmrc",
  ".prettierrc", ".eslintrc", ".env", "dockerfile", "makefile",
]);
const TEXT_EXT = /\.(txt|log|ya?ml|ini|conf|cfg|properties|toml|jsonc?|xml|sh|bash|ps1|bat|cmd|csv)$/;
/** 模板副本后缀：按去掉后缀后的真实类型判定（如 config.yaml.example） */
const TEMPLATE = /\.(example|sample|template)$/;

/** 小写文件名，去掉模板后缀 */
function realName(path: string) {
  const name = path.replace(/[\\/]+$/, "").split(/[\\/]/).pop()!.toLowerCase();
  return { name: name.replace(TEMPLATE, ""), template: TEMPLATE.test(name) };
}

/**
 * 应用内打开的类型：md 渲染预览（可切换编辑），text 直接进编辑器（大文件只读）；其余返回 null（用默认程序打开）。
 * 模板副本（*.example / *.sample / *.template）总是按文本打开
 */
export function previewKind(path: string): "md" | "text" | null {
  const { name, template } = realName(path);
  if (/\.(md|markdown)$/.test(name)) return "md";
  if (template || TEXT_NAMES.has(name) || name.startsWith(".env.") || TEXT_EXT.test(name)) return "text";
  // 源码也在应用内打开（SVG 是图片，仍交给默认程序；需要时可右键按文本打开）
  if (codeLang(name) && !name.endsWith(".svg")) return "text";
  return null;
}

/** 有 Lezer / legacy 语言包的源码语言：编辑器、只读预览与 diff 共用（加载见 syntax.ts 的 loadLanguage） */
export type CodeLang =
  | "javascript" | "jsx" | "typescript" | "tsx" | "rust" | "go" | "python" | "java" | "cpp" | "csharp"
  | "html" | "vue" | "css" | "scss" | "sass" | "sql" | "xml";
export type EditorLang = "markdown" | "yaml" | "json" | "properties" | "toml" | "shell" | "plain" | CodeLang;

/** 扩展名 → 源码语言（小写文件名；按顺序取第一个） */
const CODE_EXT: [RegExp, CodeLang][] = [
  [/\.(ts|mts|cts)$/, "typescript"],
  [/\.tsx$/, "tsx"],
  [/\.(js|mjs|cjs)$/, "javascript"],
  [/\.jsx$/, "jsx"],
  [/\.rs$/, "rust"],
  [/\.go$/, "go"],
  [/\.(py|pyw|pyi)$/, "python"],
  [/\.java$/, "java"],
  [/\.(c|h|cpp|cc|cxx|c\+\+|hpp|hh|hxx|inl)$/, "cpp"],
  [/\.cs$/, "csharp"],
  [/\.html?$/, "html"],
  [/\.vue$/, "vue"],
  [/\.(css|less)$/, "css"],
  [/\.scss$/, "scss"],
  [/\.sass$/, "sass"],
  [/\.sql$/, "sql"],
  [/\.(xml|svg|xaml|csproj|vbproj|fsproj|vcxproj|props|targets|resx|xsd|xsl|xslt|plist|manifest)$/, "xml"],
];

function codeLang(name: string): CodeLang | undefined {
  return CODE_EXT.find(([re]) => re.test(name))?.[1];
}

const CODE_LANGS = new Set<EditorLang>(CODE_EXT.map(([, l]) => l));
export const isCodeLang = (lang: EditorLang): lang is CodeLang => CODE_LANGS.has(lang);

/** 编辑器的语法高亮语言（模板副本按去掉后缀后的类型） */
export function editorLang(path: string): EditorLang {
  const { name } = realName(path);
  if (/\.(md|markdown)$/.test(name)) return "markdown";
  const code = codeLang(name);
  if (code) return code;
  if (/\.ya?ml$/.test(name)) return "yaml";
  if (/\.jsonc?$/.test(name)) return "json";
  if (/\.toml$/.test(name)) return "toml";
  if (/\.(sh|bash)$/.test(name)) return "shell";
  if (/\.(ini|conf|cfg|properties)$/.test(name) || /^\.(env(\..*)?|editorconfig|npmrc|yarnrc|gitmodules)$/.test(name) || name === "env") {
    return "properties";
  }
  return "plain";
}

/** 不可编辑的原因（只读预览）；可编辑返回 undefined。encoding 为 null 表示解码时有非法字节被替换 */
export function editBlock(size: number, encoding: string | null): string | undefined {
  if (size > MAX_EDIT) return t("preview.tooLarge", { n: MAX_EDIT / 1024 / 1024 });
  if (encoding === null) return t("preview.badEncoding");
  return undefined;
}

export interface TextChunk {
  text: string;
  /** 块内行数（用于估算未渲染时的高度） */
  lines: number;
}

/**
 * 纯文本按行分块：每块最多 maxLines 行或约 maxChars 字符；超长单行切成多块（不拆开代理对）。
 * 兼容 CRLF；末尾换行不产生多余空行
 */
export function chunkLines(text: string, maxLines = 200, maxChars = 32 * 1024): TextChunk[] {
  const out: TextChunk[] = [];
  let buf: string[] = [];
  let size = 0;
  const flush = () => {
    if (buf.length) out.push({ text: buf.join("\n"), lines: buf.length });
    buf = [];
    size = 0;
  };
  const lines = text.split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  for (let line of lines) {
    while (line.length > maxChars) {
      flush();
      let end = maxChars;
      const c = line.charCodeAt(end - 1);
      if (c >= 0xd800 && c <= 0xdbff) end--;
      out.push({ text: line.slice(0, end), lines: 1 });
      line = line.slice(end);
    }
    buf.push(line);
    size += line.length + 1;
    if (buf.length >= maxLines || size >= maxChars) flush();
  }
  flush();
  return out;
}

const VOID_TAG = /^(area|base|br|col|embed|hr|img|input|link|meta|source|track|wbr)$/i;

/** HTML 片段中未闭合标签数的粗略估计（开标签 +1、闭标签 -1，忽略空元素与自闭合） */
export function htmlDepth(raw: string): number {
  let d = 0;
  for (const m of raw.matchAll(/<(\/?)([a-z][\w-]*)\b[^>]*?(\/?)>/gi)) {
    if (m[1]) d--;
    else if (!m[3] && !VOID_TAG.test(m[2])) d++;
  }
  return d;
}

/**
 * Markdown 顶层 token 按原文长度分组（每组约 maxChars）；块级 HTML 未闭合时（如 <details> 跨多个块）不切开，
 * 避免各组单独净化时标签被拆散
 */
export function groupBlocks<T extends { type: string; raw: string }>(tokens: T[], maxChars = 16 * 1024): T[][] {
  const out: T[][] = [];
  let cur: T[] = [];
  let size = 0;
  let depth = 0;
  for (const t of tokens) {
    cur.push(t);
    size += t.raw.length;
    if (t.type === "html") depth = Math.max(0, depth + htmlDepth(t.raw));
    if (size >= maxChars && depth === 0) {
      out.push(cur);
      cur = [];
      size = 0;
    }
  }
  if (cur.length) out.push(cur);
  return out;
}

/** 只读分段预览中第 line 行（1 起）所在的段：index 为段下标，within 为段内的行偏移（0 起）；超出时落在最后一段末尾。
 *  超长单行被切成的多块各按 1 行计，定位只是近似 */
export function sectionForLine(chunks: readonly { lines: number }[], line: number): { index: number; within: number } {
  let rest = Math.max(1, line) - 1;
  for (let i = 0; i < chunks.length; i++) {
    if (rest < chunks[i].lines) return { index: i, within: rest };
    rest -= chunks[i].lines;
  }
  const last = Math.max(0, chunks.length - 1);
  return { index: last, within: Math.max(0, (chunks[last]?.lines ?? 1) - 1) };
}

/** 标签栏同名文件的区分：每个路径返回最短的能和其它同名文件区分开的父目录（`/` 分隔）；文件名唯一的为空串。文件名比较忽略大小写 */
export function tabDirs(paths: readonly string[]): string[] {
  const parts = paths.map((p) => p.replace(/[\\/]+$/, "").split(/[\\/]+/));
  const key = (segs: string[]) => segs[segs.length - 1].toLowerCase();
  return parts.map((segs, i) => {
    const others = parts.filter((o, j) => j !== i && key(o) === key(segs));
    if (!others.length) return "";
    const dirs = segs.slice(0, -1);
    for (let k = 1; k <= dirs.length; k++) {
      const tail = dirs.slice(-k).join("/").toLowerCase();
      if (others.every((o) => o.slice(0, -1).slice(-k).join("/").toLowerCase() !== tail)) return dirs.slice(-k).join("/");
    }
    return dirs.join("/");
  });
}

/** 按文件内容判断缩进：以 Tab 开头的行多于以空格开头的行时用 Tab；否则取相邻缩进行的缩进差中最常见的 2 / 4 / 8。
 *  没有缩进行时为 4 个空格。只看前 maxLines 行 */
export function detectIndent(text: string, maxLines = 2000): { tabs: boolean; size: number } {
  let tabs = 0;
  let spaces = 0;
  let prev = 0;
  const votes = new Map<number, number>();
  for (const line of text.split(/\r?\n/, maxLines)) {
    if (!line.trim()) continue;
    if (line[0] === "\t") {
      tabs++;
      continue;
    }
    const n = line.length - line.trimStart().length;
    if (n && line[0] === " ") spaces++;
    const d = Math.abs(n - prev);
    if (d === 2 || d === 4 || d === 8) votes.set(d, (votes.get(d) ?? 0) + 1);
    prev = n;
  }
  if (tabs > spaces) return { tabs: true, size: 4 };
  let size = 4;
  let best = 0;
  for (const [d, c] of votes) if (c > best || (c === best && d < size)) [size, best] = [d, c];
  return { tabs: false, size };
}

/** 状态栏里显示的语言名；纯文本为空串（由调用方取本地化词条） */
export function langName(lang: EditorLang): string {
  const NAMES: Record<EditorLang, string> = {
    markdown: "Markdown", yaml: "YAML", json: "JSON", properties: "Properties", toml: "TOML", shell: "Shell", plain: "",
    javascript: "JavaScript", jsx: "JSX", typescript: "TypeScript", tsx: "TSX", rust: "Rust", go: "Go", python: "Python", java: "Java",
    cpp: "C/C++", csharp: "C#", html: "HTML", vue: "Vue", css: "CSS", scss: "SCSS", sass: "Sass", sql: "SQL", xml: "XML",
  };
  return NAMES[lang];
}
