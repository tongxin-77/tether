// 工作区搜索的纯逻辑与类型（与 proto crate 的 search 模块保持一致）：Go to File 的 `路径:行` 解析、文件掩码、
// 结果有序合并、高亮分段、双击 Shift 判定、结果行到编辑器定位（便于单测）

/** 内容搜索的条件 */
export interface SearchQuery {
  query: string;
  isRegex: boolean;
  caseSensitive: boolean;
  wholeWord: boolean;
  /** glob（gitignore 语义），大小写不敏感；空为不限 */
  include: string[];
  exclude: string[];
  /** 0 为默认（GUI 2000） */
  maxResults: number;
}

/** 一个文件中的匹配行 */
export interface LineMatch {
  /** 行号，1 起 */
  line: number;
  /** 首个匹配在整行中的列，1 起，UTF-16 码元 */
  col: number;
  /** 行预览（最多 300 字符；首个匹配靠后时从其前 80 字符起截，前缀 "…"） */
  text: string;
  /** 匹配在 text 中的 [start, end)，UTF-16 码元 */
  ranges: [number, number][];
}

export interface FileMatches {
  /** 相对 root，'/' 分隔 */
  path: string;
  matches: LineMatch[];
}

export interface FileHit {
  path: string;
  score: number;
  /** 命中字符在 path 中的下标（UTF-16），用于高亮 */
  positions: number[];
}

/** 打开文件后的定位：line 1 起；col 1 起；ranges 为整行中的匹配 [start, end)（0 起，UTF-16）；query 供编辑器内 F3 继续查找 */
export interface Reveal {
  line: number;
  col?: number;
  ranges?: [number, number][];
  query?: SearchQuery;
}

/** Go to File 输入：末尾的 `:行` 或 `:行:列` 拆出来（兼容 `C:\x\a.ts:7`）；输入中途的末尾冒号忽略 */
export function parseGoto(input: string): { path: string; line?: number; col?: number } {
  const s = input.trim();
  const m = /^(.+?):(\d+)(?::(\d+))?:?$/.exec(s);
  if (m && !/^[a-zA-Z]$/.test(m[1])) return { path: m[1], line: Number(m[2]) || undefined, col: m[3] ? Number(m[3]) || undefined : undefined };
  return { path: s.replace(/:$/, "") };
}

/** 文件掩码 `*.ts, !*.test.ts`：逗号 / 分号分隔，`!` 开头为排除 */
export function parseMask(mask: string): { include: string[]; exclude: string[] } {
  const include: string[] = [];
  const exclude: string[] = [];
  for (const raw of mask.split(/[,;]/)) {
    const p = raw.trim();
    if (p.startsWith("!")) {
      if (p.length > 1) exclude.push(p.slice(1).trim());
    } else if (p) include.push(p);
  }
  return { include, exclude };
}

/** 按路径有序插入一个文件的结果（同一路径合并）；原地修改并返回插入位置 */
export function insertSorted(groups: FileMatches[], fm: FileMatches): number {
  let lo = 0;
  let hi = groups.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (groups[mid].path < fm.path) lo = mid + 1;
    else hi = mid;
  }
  if (groups[lo]?.path === fm.path) groups[lo] = { path: fm.path, matches: [...groups[lo].matches, ...fm.matches].sort((a, b) => a.line - b.line) };
  else groups.splice(lo, 0, fm);
  return lo;
}

/** 按匹配范围把文字切成片段（hit 为高亮）；范围越界时截断，重叠时合并 */
export function segments(text: string, ranges: readonly (readonly [number, number])[]): { text: string; hit: boolean }[] {
  const rs = ranges
    .map(([a, b]) => [Math.max(0, Math.min(a, text.length)), Math.max(0, Math.min(b, text.length))] as [number, number])
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0]);
  const out: { text: string; hit: boolean }[] = [];
  let pos = 0;
  for (const [a0, b] of rs) {
    const a = Math.max(a0, pos);
    if (b <= a) continue;
    if (a > pos) out.push({ text: text.slice(pos, a), hit: false });
    out.push({ text: text.slice(a, b), hit: true });
    pos = b;
  }
  if (pos < text.length || !out.length) out.push({ text: text.slice(pos), hit: false });
  return out;
}

/** 结果行 → 编辑器定位：预览可能从首个匹配前截取，按首个匹配的整行列号换算出各匹配在整行中的位置 */
export function revealOf(m: LineMatch, query?: SearchQuery): Reveal {
  const first = m.ranges[0];
  const off = first ? m.col - 1 - first[0] : 0;
  return { line: m.line, col: m.col, ranges: m.ranges.map(([a, b]) => [a + off, b + off] as [number, number]), query };
}

const isWin = (p: string) => /^[a-zA-Z]:/.test(p) || p.startsWith("\\\\");

/** path 相对 root 的路径（'/' 分隔）；不在 root 下返回原路径。Windows 路径忽略大小写 */
export function relTo(root: string, path: string): string {
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
  const [r, p] = [norm(root), norm(path)];
  const [rc, pc] = isWin(root) ? [r.toLowerCase(), p.toLowerCase()] : [r, p];
  if (pc === rc) return "";
  return pc.startsWith(rc + "/") ? p.slice(r.length + 1) : path;
}

/** root 下的相对路径（'/' 分隔）→ 绝对路径，按 root 的分隔符风格 */
export function joinRel(root: string, rel: string): string {
  const sep = isWin(root) ? "\\" : "/";
  const base = root.replace(/[\\/]+$/, "");
  return rel ? `${base}${sep}${rel.replace(/\//g, sep)}` : base;
}

/** 搜索结果中的选中项：按文件与行列记，结果流式插入新文件时不会错位 */
export interface SelKey {
  path: string;
  line: number;
  col: number;
}

/** 选中项 → 组下标 / 组内下标；找不到为 undefined */
export function selIndex(groups: readonly FileMatches[], key: SelKey | undefined): { g: number; m: number } | undefined {
  if (!key) return undefined;
  const g = groups.findIndex((x) => x.path === key.path);
  const m = g < 0 ? -1 : groups[g].matches.findIndex((x) => x.line === key.line && x.col === key.col);
  return m >= 0 ? { g, m } : undefined;
}

/** 组下标 / 组内下标 → 选中项 */
export function selAt(groups: readonly FileMatches[], g: number, m: number): SelKey | undefined {
  const x = groups[g]?.matches[m];
  return x && { path: groups[g].path, line: x.line, col: x.col };
}

/** 跨文件组移动 d 行（夹在首尾）；没有选中时从第一项起 */
export function moveSel(groups: readonly FileMatches[], key: SelKey | undefined, d: number): SelKey | undefined {
  const flat: [number, number][] = [];
  groups.forEach((g, gi) => g.matches.forEach((_, mi) => flat.push([gi, mi])));
  if (!flat.length) return undefined;
  const cur = selIndex(groups, key);
  const i = cur ? flat.findIndex(([g, m]) => g === cur.g && m === cur.m) + d : 0;
  const [g, m] = flat[Math.max(0, Math.min(flat.length - 1, i))];
  return selAt(groups, g, m);
}

/** path 是否在 root 之下（或就是 root）；Windows 路径忽略大小写 */
export function isUnder(root: string, path: string): boolean {
  return relTo(root, path) !== path;
}

/** 搜索的根（结果相对路径的基准）：范围在工作区内用工作区根，在工作区外用该目录（文件则其所在目录） */
export function searchRoot(wsRoot: string, scope: { path: string; isDir: boolean } | undefined): string {
  if (!scope || isUnder(wsRoot, scope.path)) return wsRoot;
  if (scope.isDir) return scope.path;
  const p = scope.path.replace(/[\\/]+$/, "");
  const i = Math.max(p.lastIndexOf("\\"), p.lastIndexOf("/"));
  return i > 0 ? p.slice(0, i) : p;
}

/** 正则模式下把文字原样作为查询（转义元字符） */
export function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 双击 Shift 的判定（IDEA 风格）：两次单独、短按的 Shift 抬起间隔在 gap 内触发。
 *  中间按了别的键、带修饰键、长按、自动重复、输入法组合中，以及点击 / 窗口失焦都会复位 */
export function createDoubleShift(now: () => number = () => performance.now(), gap = 350, hold = 400) {
  let downAt: number | undefined;
  let clean = false;
  let lastUp: number | undefined;
  const reset = () => {
    downAt = undefined;
    clean = false;
    lastUp = undefined;
  };
  type K = Pick<KeyboardEvent, "key" | "repeat" | "ctrlKey" | "altKey" | "metaKey" | "isComposing">;
  return {
    reset,
    keydown(ev: K) {
      if (ev.key !== "Shift") return reset();
      if (ev.repeat) return;
      if (ev.ctrlKey || ev.altKey || ev.metaKey || ev.isComposing) return reset();
      downAt = now();
      clean = true;
    },
    /** 返回是否触发 */
    keyup(ev: Pick<KeyboardEvent, "key">): boolean {
      if (ev.key !== "Shift") return false;
      const t = now();
      const ok = clean && downAt !== undefined && t - downAt < hold;
      clean = false;
      downAt = undefined;
      if (!ok) {
        lastUp = undefined;
        return false;
      }
      if (lastUp !== undefined && t - lastUp < gap) {
        reset();
        return true;
      }
      lastUp = t;
      return false;
    },
  };
}
