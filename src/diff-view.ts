// diff 渲染（变更面板打开的 diff 标签共用）：旧 / 新行号 + 增删着色，随后按文件扩展名叠加语法高亮。样式见 styles.css 的 .dv
import { type DiffLine, classifyDiff } from "./git-utils";
import { type CodeLang, editorLang, isCodeLang } from "./preview-utils";
import { diffLineSpans } from "./syntax-utils";
import { t } from "./i18n";

/** diff 显示的行数上限 */
export const DIFF_LINES = 3000;

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = "") => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
};

/** 「目录/」淡色 + 文件名加粗（未跟踪目录以 / 结尾，整段算名字） */
export function pathEl(cls: string, p: string) {
  const i = p.replace(/\/$/, "").lastIndexOf("/");
  const s = el("span", cls);
  if (i >= 0) s.append(el("span", "dir", p.slice(0, i + 1)));
  s.append(el("b", "", p.slice(i + 1)));
  s.title = p;
  return s;
}

/** 带新旧行号的 diff；files 为多文件 diff 各文件的名字，按 diff --git 的先后插文件头；path 为单文件 diff 的文件名（定语法高亮的语言） */
export function diffEl(text: string, cut: boolean, files?: string[], path?: string) {
  const { lines, truncated } = classifyDiff(text, DIFF_LINES);
  const box = el("div", "dv");
  /** 各内容行的文字格（下标同 lines），供随后替换为语法高亮 */
  const cells = new Map<number, HTMLElement>();
  let fi = 0;
  lines.forEach((l, i) => {
    if (l.kind === "meta") {
      if (files && l.text.startsWith("diff ")) box.append(pathEl("dfile", files[fi++] ?? l.text));
      return;
    }
    const c = el("span", "c", l.kind === "hunk" ? l.text : l.text.slice(1));
    if (l.kind !== "hunk") cells.set(i, c);
    const row = el("div", `dl ${l.kind}`);
    row.append(el("span", "n", l.old === undefined ? "" : String(l.old)), el("span", "n", l.new === undefined ? "" : String(l.new)), c);
    box.append(row);
  });
  // 没有内容：patch 被截断而没包含此文件时如实提示，否则为二进制 / 无可显示的改动
  if (!box.childElementCount) return el("div", cut ? "cp-note warn" : "cp-note", t(cut ? "changes.cutMissing" : "changes.noDiff"));
  if (cut || truncated) box.append(el("div", "cp-note warn", t("git.truncated", { lines: DIFF_LINES })));
  void highlightDiff(box, lines, cells, (i) => (files ? files[i] : path));
  return box;
}

/** diff 先按纯文本显示，随后按文件扩展名加载语言包、逐 hunk 解析新旧两侧，把高亮叠加在增删底色上；
 *  不认识的语言、或 diff 已被替换（换了文件 / 标签切走）时不做 */
async function highlightDiff(box: HTMLElement, lines: DiffLine[], cells: Map<number, HTMLElement>, pathOf: (file: number) => string | undefined) {
  const n = Math.max(1, lines.filter((l) => l.kind === "meta" && l.text.startsWith("diff ")).length);
  const want = new Map<number, CodeLang>();
  for (let i = 0; i < n; i++) {
    const p = pathOf(i);
    const lang = p ? editorLang(p) : "plain";
    if (isCodeLang(lang)) want.set(i, lang);
  }
  if (!want.size || !cells.size) return;
  const { fillLine, highlightLines, loadLanguage, mountHighlightCss } = await import("./syntax");
  const loaded = new Map<number, Awaited<ReturnType<typeof loadLanguage>>["language"]>();
  for (const [i, lang] of want) loaded.set(i, (await loadLanguage(lang)).language);
  await new Promise(requestAnimationFrame);
  if (!box.isConnected) return;
  mountHighlightCss();
  const per = diffLineSpans(lines, (text, file) => {
    const language = loaded.get(file);
    return language ? highlightLines(text, language) : null;
  });
  for (const [i, spans] of per) {
    const c = cells.get(i);
    if (c) fillLine(c, lines[i].text.slice(1), spans);
  }
}
