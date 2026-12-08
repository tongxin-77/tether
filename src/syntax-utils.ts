// 语法高亮的纯逻辑（不依赖 CodeMirror，便于单测）：整段文本的高亮区间按行切分、diff 按 hunk 重建新旧两侧再映射回各行
import type { DiffKind } from "./git-utils";

/** 一段高亮：[from, to) 为偏移（UTF-16），cls 为 HighlightStyle 生成的类名 */
export interface Span {
  from: number;
  to: number;
  cls: string;
}

/** 整段文本的高亮区间（升序、不重叠）→ 每行的区间（相对行首）。行按 \n 切分，行尾 \r 不计入 */
export function spansByLine(text: string, spans: readonly Span[]): Span[][] {
  const starts = [0];
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  const out: Span[][] = starts.map(() => []);
  let line = 0;
  for (const s of spans) {
    let from = s.from;
    while (from < s.to) {
      while (line + 1 < starts.length && starts[line + 1] <= from) line++;
      const start = starts[line];
      // 行内容止于 \n（不含）；行尾的 \r 也不计入
      let end = line + 1 < starts.length ? starts[line + 1] - 1 : text.length;
      if (end > start && text.charCodeAt(end - 1) === 13) end--;
      const to = Math.min(s.to, end);
      if (to > from) out[line].push({ from: from - start, to: to - start, cls: s.cls });
      if (line + 1 >= starts.length) break;
      from = Math.max(to, starts[line + 1]);
    }
  }
  return out;
}

interface Side {
  /** 该侧的行（不含行首的 +/-/空格） */
  lines: string[];
  /** 各行在 diff 行数组中的下标；为 -1 表示该行只作上下文（如旧侧的上下文行，渲染时用新侧的结果） */
  rows: number[];
}

/** diff 的一个 hunk：file 为所属文件（多文件 diff 中第几个 diff --git，从 0 起） */
export interface DiffHunk {
  file: number;
  old: Side;
  new: Side;
}

/** 按 hunk 重建新旧两侧：旧侧 = 上下文 + 删行，新侧 = 上下文 + 增行；上下文行的高亮取新侧 */
export function diffHunks(lines: readonly { kind: DiffKind; text: string }[]): DiffHunk[] {
  const out: DiffHunk[] = [];
  let file = -1;
  let cur: DiffHunk | undefined;
  lines.forEach((l, i) => {
    if (l.kind === "meta") {
      if (l.text.startsWith("diff ")) {
        file++;
        cur = undefined;
      }
      return;
    }
    if (l.kind === "hunk") {
      cur = { file: Math.max(0, file), old: { lines: [], rows: [] }, new: { lines: [], rows: [] } };
      out.push(cur);
      return;
    }
    if (!cur) return;
    const body = l.text.slice(1);
    if (l.kind !== "add") {
      cur.old.lines.push(body);
      cur.old.rows.push(l.kind === "del" ? i : -1);
    }
    if (l.kind !== "del") {
      cur.new.lines.push(body);
      cur.new.rows.push(i);
    }
  });
  return out;
}

/**
 * diff 各行（下标 → 行内区间，相对去掉首字符后的内容）。tokenize 按文件下标解析一段文本、返回每行区间，
 * 不支持的文件返回 null；maxChars 为单个 hunk 一侧的字符上限，超出的 hunk 不高亮
 */
export function diffLineSpans(
  lines: readonly { kind: DiffKind; text: string }[],
  tokenize: (text: string, file: number) => Span[][] | null,
  maxChars = 200_000,
): Map<number, Span[]> {
  const out = new Map<number, Span[]>();
  for (const h of diffHunks(lines)) {
    for (const side of [h.old, h.new]) {
      const text = side.lines.join("\n");
      if (!text || text.length > maxChars) continue;
      const per = tokenize(text, h.file);
      if (!per) continue;
      side.rows.forEach((row, k) => {
        if (row >= 0 && per[k]?.length) out.set(row, per[k]);
      });
    }
  }
  return out;
}
