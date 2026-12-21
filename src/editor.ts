// 预览面板的文本编辑器（CodeMirror 6）：由 preview.ts 在进入编辑时动态加载，语言包与 YAML 校验再按需加载
import { EditorState, type Extension, RangeSet, RangeSetBuilder, StateEffect, StateField, type Text } from "@codemirror/state";
import {
  Decoration, type DecorationSet, EditorView, GutterMarker, type Panel, type ViewUpdate, ViewPlugin, drawSelection, gutter, highlightActiveLine,
  highlightActiveLineGutter, highlightSpecialChars, keymap, lineNumbers, runScopeHandlers,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { StreamLanguage, bracketMatching, foldGutter, getIndentUnit, indentOnInput, indentUnit, syntaxHighlighting } from "@codemirror/language";
import {
  SearchQuery as CmQuery, closeSearchPanel, findNext, findPrevious, getSearchQuery, gotoLine, highlightSelectionMatches, replaceAll, replaceNext, search,
  searchKeymap, setSearchQuery,
} from "@codemirror/search";
import { lintGutter, linter } from "@codemirror/lint";
import type { LineMarkKind } from "./git-utils";
import { icon } from "./icons";
import { type EditorLang, detectIndent, isCodeLang } from "./preview-utils";
import { highlight, loadLanguage } from "./syntax";
import type { Reveal } from "./search-utils";
import type { YamlProblem } from "./yaml-check";
import { type MessageKey, t as tr } from "./i18n";

export interface Editor {
  view: EditorView;
  /** 内容与上次保存（或打开）时不同 */
  dirty(): boolean;
  /** 记下已保存的内容 */
  setSaved(doc: Text): void;
  /** 第一处 YAML 语法错误；非 YAML 或无错误为 undefined */
  yamlError(): YamlProblem | undefined;
  /** 定位到行（全局搜索结果）：选中首个匹配并高亮全部匹配，预置查找条件（F3 / Shift+F3 继续在文件内查找） */
  reveal(r: Reveal): void;
  /** 光标所在行列（1 起）、选中的字符数与选中的文字（最多 MAX_SELECTION 字符；无选区为空串） */
  selectionInfo(): { line: number; col: number; chars: number; text: string };
  /** 打开时按内容检测出的缩进（状态栏显示） */
  indent: { tabs: boolean; size: number };
  /** 打开跳到行（状态栏的行列） */
  goto(): void;
  /** 行号栏的 git 改动标记（相对 HEAD，行号 1 起）；之后的编辑随文档映射位置 */
  setGitMarks(marks: { line: number; kind: LineMarkKind }[]): void;
}

/** 上报的选区文字上限 */
const MAX_SELECTION = 10_000;

// 全局搜索跳转后的匹配高亮：文档改动或按 Esc 时清除（查找面板未打开时 CodeMirror 自身不高亮匹配）
const setHits = StateEffect.define<{ from: number; to: number }[]>();
const hitMark = Decoration.mark({ class: "cm-searchHit" });
const hits = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setHits)) return Decoration.set(e.value.map((r) => hitMark.range(r.from, r.to)), true);
    return tr.docChanged ? Decoration.none : value;
  },
  provide: (f) => EditorView.decorations.from(f),
});
/** 有高亮时 Esc 只清除高亮（不关闭文档）；没有时交给其它处理 */
const clearHits = (view: EditorView) => {
  if (!view.state.field(hits).size) return false;
  view.dispatch({ effects: setHits.of([]) });
  return true;
};

// 行号栏的 git 改动标记：新增 / 修改为竖条，删除为删除处上一行底部的小三角
class GitMarker extends GutterMarker {
  constructor(readonly kind: LineMarkKind) {
    super();
  }
  eq(o: GitMarker) {
    return o.kind === this.kind;
  }
  toDOM() {
    const e = document.createElement("div");
    e.className = `cm-git-${this.kind}`;
    return e;
  }
}
const GIT_MARKERS = { add: new GitMarker("add"), mod: new GitMarker("mod"), del: new GitMarker("del") };
const setGit = StateEffect.define<{ line: number; kind: LineMarkKind }[]>();
const gitMarks = StateField.define<RangeSet<GutterMarker>>({
  create: () => RangeSet.empty,
  update(value, tr) {
    let v = value.map(tr.changes);
    for (const e of tr.effects) {
      if (!e.is(setGit)) continue;
      const doc = tr.state.doc;
      v = RangeSet.of(e.value.filter((m) => m.line <= doc.lines).map((m) => GIT_MARKERS[m.kind].range(doc.line(m.line).from)), true);
    }
    return v;
  },
});
const gitGutter = [gitMarks, gutter({ class: "cm-gitGutter", markers: (v) => v.state.field(gitMarks) })];

// 缩进参考线：可见行行首空白里，每个缩进单位的第一个字符画左边线
const guideMark = Decoration.mark({ class: "cm-indentGuide" });
function guides(view: EditorView): DecorationSet {
  const { state } = view;
  const unit = Math.max(1, getIndentUnit(state));
  const b = new RangeSetBuilder<Decoration>();
  for (const { from, to } of view.visibleRanges) {
    for (let pos = from; pos <= to; ) {
      const line = state.doc.lineAt(pos);
      for (let i = 0, col = 0; i < line.length; i++) {
        const ch = line.text.charCodeAt(i);
        if (ch !== 32 && ch !== 9) break;
        if (col % unit === 0) b.add(line.from + i, line.from + i + 1, guideMark);
        col = ch === 9 ? col + state.tabSize - (col % state.tabSize) : col + 1;
      }
      pos = line.to + 1;
    }
  }
  return b.finish();
}
const indentGuides = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = guides(view);
    }
    update(u: ViewUpdate) {
      if (u.docChanged || u.viewportChanged) this.decorations = guides(u.view);
    }
  },
  { decorations: (v) => v.decorations },
);

/** 折叠箭头：展开时向下，折叠时向右 */
const fold = foldGutter({
  markerDOM(open) {
    const e = document.createElement("span");
    e.className = `cm-foldMarker${open ? " open" : ""}`;
    e.innerHTML = icon("chevron-right");
    return e;
  },
});

/** 顶部查找栏：输入框内是 Cc / W / .* 开关，旁边是「第几个 / 共几个」与上一个 / 下一个；左侧箭头展开替换行 */
const MAX_COUNT = 9999;
function searchPanel(view: EditorView): Panel {
  const dom = document.createElement("div");
  dom.className = "tf-search";
  dom.innerHTML = `<div class="tf-row">
      <button type="button" class="tf-ib tf-more">${icon("chevron-right")}</button>
      <label class="tf-in"><input name="search" main-field="true" spellcheck="false"><span class="tf-opt" data-opt="caseSensitive">Cc</span><span class="tf-opt" data-opt="wholeWord">W</span><span class="tf-opt" data-opt="regexp">.*</span></label>
      <span class="tf-n"></span>
      <button type="button" class="tf-ib" name="prev">${icon("arrow-up")}</button>
      <button type="button" class="tf-ib" name="next">${icon("arrow-down")}</button>
      <button type="button" class="tf-ib tf-end" name="close">${icon("x")}</button>
    </div>
    <div class="tf-row" hidden>
      <span class="tf-sp"></span>
      <label class="tf-in"><input name="replace" spellcheck="false"></label>
      <button type="button" class="tf-btn" name="replace"></button>
      <button type="button" class="tf-btn" name="replaceAll"></button>
    </div>`;
  const q = <T extends HTMLElement>(sel: string) => dom.querySelector<T>(sel)!;
  const find = q<HTMLInputElement>("input[name=search]");
  const repl = q<HTMLInputElement>("input[name=replace]");
  const count = q(".tf-n");
  const replRow = dom.querySelectorAll<HTMLElement>(".tf-row")[1];
  const more = q<HTMLButtonElement>(".tf-more");
  const phrase = (s: string) => view.state.phrase(s);
  find.placeholder = phrase("Find");
  repl.placeholder = phrase("Replace");
  q("[data-opt=caseSensitive]").title = phrase("match case");
  q("[data-opt=wholeWord]").title = phrase("by word");
  q("[data-opt=regexp]").title = phrase("regexp");
  q("[name=prev]").title = phrase("previous");
  q("[name=next]").title = phrase("next");
  q("[name=close]").title = phrase("close");
  q("button[name=replace]").textContent = phrase("replace");
  q("button[name=replaceAll]").textContent = phrase("replace all");
  let query = getSearchQuery(view.state);
  const opts = { caseSensitive: false, wholeWord: false, regexp: false };
  const show = (qq: CmQuery) => {
    query = qq;
    if (find.value !== qq.search) find.value = qq.search;
    if (repl.value !== qq.replace) repl.value = qq.replace;
    for (const k of Object.keys(opts) as (keyof typeof opts)[]) {
      opts[k] = qq[k];
      q(`[data-opt=${k}]`).classList.toggle("on", qq[k]);
    }
  };
  const commit = () => {
    const nq = new CmQuery({ search: find.value, replace: repl.value, ...opts });
    if (!nq.eq(query)) {
      query = nq;
      view.dispatch({ effects: setSearchQuery.of(nq) });
    }
  };
  const recount = (state: EditorState) => {
    if (!query.search || !query.valid) {
      count.textContent = "";
      return;
    }
    const { main } = state.selection;
    let n = 0;
    let at = 0;
    const cur = query.getCursor(state);
    for (let r = cur.next(); !r.done && n < MAX_COUNT; r = cur.next()) {
      n++;
      if (r.value.from === main.from && r.value.to === main.to) at = n;
    }
    const total = n >= MAX_COUNT ? `${MAX_COUNT}+` : String(n);
    count.textContent = !n ? tr("editor.noMatch") : at ? tr("editor.matchOf", { i: at, n: total }) : tr("editor.matchTotal", { n: total });
    count.classList.toggle("none", !n);
  };
  show(query);
  // Esc 关闭、F3 等沿用 searchKeymap 的 search-panel 作用域（输入框里的 Enter 在下面单独处理）
  dom.addEventListener("keydown", (ev) => {
    if (ev.key !== "Enter" && runScopeHandlers(view, ev, "search-panel")) ev.preventDefault();
  });
  find.addEventListener("input", commit);
  repl.addEventListener("input", commit);
  for (const el of dom.querySelectorAll<HTMLElement>(".tf-opt")) {
    el.addEventListener("mousedown", (ev) => ev.preventDefault());
    el.addEventListener("click", () => {
      const k = el.dataset.opt as keyof typeof opts;
      opts[k] = !opts[k];
      el.classList.toggle("on", opts[k]);
      commit();
    });
  }
  find.addEventListener("keydown", (ev) => {
    if (ev.key !== "Enter") return;
    ev.preventDefault();
    (ev.shiftKey ? findPrevious : findNext)(view);
  });
  repl.addEventListener("keydown", (ev) => {
    if (ev.key !== "Enter") return;
    ev.preventDefault();
    replaceNext(view);
  });
  more.addEventListener("click", () => {
    replRow.hidden = !replRow.hidden;
    more.classList.toggle("open", !replRow.hidden);
    (replRow.hidden ? find : repl).focus();
  });
  q("[name=prev]").addEventListener("click", () => findPrevious(view));
  q("[name=next]").addEventListener("click", () => findNext(view));
  q("[name=close]").addEventListener("click", () => closeSearchPanel(view));
  q("button[name=replace]").addEventListener("click", () => replaceNext(view));
  q("button[name=replaceAll]").addEventListener("click", () => replaceAll(view));
  return {
    dom,
    top: true,
    mount: () => recount(view.state),
    update(u) {
      for (const tr of u.transactions) for (const e of tr.effects) if (e.is(setSearchQuery) && !e.value.eq(query)) show(e.value);
      if (u.docChanged || u.selectionSet || u.transactions.some((t) => t.effects.some((e) => e.is(setSearchQuery)))) recount(u.state);
    },
  };
}

// 配色全部引用应用主题的 CSS 变量，切换主题 / 亮暗即时生效
const theme = EditorView.theme({
  "&": { height: "100%", color: "var(--text)", backgroundColor: "transparent", fontSize: "calc(15px + var(--font-adj))" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "var(--f-mono)", lineHeight: "1.46" },
  ".cm-content": { caretColor: "var(--text)" },
  ".cm-line": { padding: "0 2px 0 10px" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--text)", borderLeftWidth: "1.5px" },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": {
    backgroundColor: "var(--selection)",
  },
  ".cm-activeLine": { backgroundColor: "color-mix(in srgb, var(--accent) 8%, transparent)" },
  // 行号栏：git 标记 | 行号 | 折叠箭头，右侧细分隔线
  ".cm-gutters": { color: "var(--text-3)", backgroundColor: "transparent", border: "none", borderRight: "1px solid var(--border)" },
  ".cm-lineNumbers .cm-gutterElement": { fontSize: "calc(14px + var(--font-adj))", padding: "0 2px 0 6px", minWidth: "3.4em" },
  ".cm-activeLineGutter": { color: "var(--text)", backgroundColor: "color-mix(in srgb, var(--accent) 8%, transparent)" },
  ".cm-gitGutter": { width: "8px" },
  ".cm-gitGutter .cm-gutterElement": { position: "relative" },
  ".cm-git-add, .cm-git-mod": { position: "absolute", left: "5px", top: 0, bottom: 0, width: "3px" },
  ".cm-git-add": { backgroundColor: "var(--success-text)" },
  ".cm-git-mod": { backgroundColor: "var(--git-mod)" },
  ".cm-git-del": { position: "absolute", zIndex: 1, left: "5px", bottom: "-4px", border: "4px solid transparent", borderLeft: "5px solid var(--danger)" },
  ".cm-foldGutter .cm-gutterElement": { width: "18px", display: "grid", placeItems: "center" },
  ".cm-foldMarker": { display: "grid", placeItems: "center", color: "var(--text-3)", cursor: "pointer" },
  ".cm-foldMarker:hover": { color: "var(--text)" },
  ".cm-foldMarker svg.i": { width: "11px", height: "11px" },
  ".cm-foldMarker.open svg.i": { transform: "rotate(90deg)" },
  ".cm-foldPlaceholder": { margin: "0 3px", padding: "0 5px", color: "var(--text-3)", backgroundColor: "var(--surface-hover)", border: "none", borderRadius: "3px" },
  ".cm-indentGuide": { boxShadow: "inset 1px 0 0 color-mix(in srgb, var(--text-3) 40%, transparent)" },
  // 四种高亮分开：括号只画框，同名出现处淡强调色，当前搜索匹配实底，其它搜索匹配淡暖色
  ".cm-selectionMatch": { backgroundColor: "color-mix(in srgb, var(--accent) 18%, transparent)", borderRadius: "2px" },
  "&.cm-focused .cm-matchingBracket": { color: "inherit", backgroundColor: "transparent", borderRadius: "2px", boxShadow: "inset 0 0 0 1px var(--text-2)" },
  ".cm-searchMatch": { backgroundColor: "color-mix(in srgb, var(--warning) 30%, transparent)", borderRadius: "2px" },
  ".cm-searchHit": { backgroundColor: "color-mix(in srgb, var(--warning) 30%, transparent)", borderRadius: "2px" },
  ".cm-searchMatch.cm-searchMatch-selected, .cm-searchMatch-selected *": { color: "#1f1606", backgroundColor: "var(--warning)" },
  ".cm-specialChar": { color: "var(--danger)" },
  ".cm-panels": { color: "var(--text)", backgroundColor: "rgb(var(--surface-rgb))" },
  ".cm-panels.cm-panels-bottom": { borderTop: "1px solid var(--border)" },
  ".cm-panels.cm-panels-top": { borderBottom: "1px solid var(--border)" },
  ".cm-textfield": {
    color: "var(--text)",
    backgroundColor: "rgb(var(--bg-rgb))",
    border: "1px solid var(--border)",
    borderRadius: "8px",
    padding: "2px 6px",
    font: "inherit",
  },
  ".cm-textfield:focus": { outline: "none", borderColor: "var(--accent)" },
  ".cm-button": {
    color: "var(--text)",
    backgroundImage: "none",
    backgroundColor: "rgb(var(--surface-hover-rgb))",
    border: "none",
    borderRadius: "99px",
    padding: "2px 10px",
    font: "inherit",
  },
  ".cm-panel button[name=close]": { color: "var(--text-2)" },
  ".cm-tooltip": { color: "var(--text)", backgroundColor: "var(--popover)", border: "1px solid var(--border)", borderRadius: "8px" },
  ".cm-diagnostic-error": { borderLeftColor: "var(--danger)" },
});

/** 查找替换面板等的界面文字（CodeMirror phrases → 词条），按创建编辑器时的语言；已打开的编辑器下次打开时生效 */
const PHRASES: Record<string, MessageKey> = {
  Find: "editor.find",
  Replace: "editor.replace",
  next: "editor.next",
  previous: "editor.previous",
  all: "editor.all",
  "match case": "editor.matchCase",
  "by word": "editor.byWord",
  regexp: "editor.regexp",
  replace: "editor.replaceOne",
  "replace all": "editor.replaceAll",
  close: "common.close",
  "current match": "editor.currentMatch",
  "replaced match on line $": "editor.replacedOnLine",
  "replaced $ matches": "editor.replacedN",
  "on line": "editor.onLine",
  "Go to line": "editor.goToLine",
  go: "editor.go",
  Diagnostics: "editor.diagnostics",
  "No diagnostics": "editor.noDiagnostics",
};
const phrases = () => EditorState.phrases.of(Object.fromEntries(Object.entries(PHRASES).map(([k, v]) => [k, tr(v)])));

/** 语言包与（YAML 的）校验；按需动态加载，各自打成独立的包 */
async function language(lang: EditorLang): Promise<{ ext: Extension; check?: (text: string) => YamlProblem[] }> {
  switch (lang) {
    case "yaml": {
      const [{ yaml }, { yamlProblems }] = await Promise.all([import("@codemirror/lang-yaml"), import("./yaml-check")]);
      const lint = linter((view) =>
        yamlProblems(view.state.doc.toString()).map((p) => ({ from: p.from, to: p.to, severity: "error" as const, message: p.message })),
      );
      return { ext: [yaml(), lint, lintGutter()], check: yamlProblems };
    }
    case "markdown":
      return { ext: [(await import("@codemirror/lang-markdown")).markdown(), EditorView.lineWrapping] };
    case "json":
      return { ext: (await import("@codemirror/lang-json")).json() };
    case "properties":
      return { ext: StreamLanguage.define((await import("@codemirror/legacy-modes/mode/properties")).properties) };
    case "toml":
      return { ext: StreamLanguage.define((await import("@codemirror/legacy-modes/mode/toml")).toml) };
    case "shell":
      return { ext: StreamLanguage.define((await import("@codemirror/legacy-modes/mode/shell")).shell) };
    default:
      if (isCodeLang(lang)) return { ext: (await loadLanguage(lang)).ext };
      // 纯文本（日志、txt 等）长行折行显示
      return { ext: EditorView.lineWrapping };
  }
}

/** 在 parent 中创建编辑器；change 在内容变化后调用，save 由 Ctrl+S 触发 */
export async function createEditor(parent: HTMLElement, text: string, lang: EditorLang, on: { change: () => void; save: () => void; cursor?: () => void }): Promise<Editor> {
  const { ext, check } = await language(lang);
  const indent = detectIndent(text);
  let saved: Text | undefined;
  let isDirty = false;
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: text,
      extensions: [
        gitGutter,
        lineNumbers(),
        fold,
        highlightActiveLineGutter(),
        highlightSpecialChars(),
        history(),
        drawSelection(),
        EditorState.allowMultipleSelections.of(true),
        indentOnInput(),
        bracketMatching(),
        highlightActiveLine(),
        highlightSelectionMatches(),
        search({ top: true, createPanel: searchPanel }),
        hits,
        indentUnit.of(indent.tabs ? "\t" : " ".repeat(indent.size)),
        EditorState.tabSize.of(indent.size),
        indentGuides,
        // Ctrl+G 跳到行（searchKeymap 中 Mod-g 为查找下一个，跳行为 Mod-Alt-g，按 IDEA 习惯改到前面）；F3 / Shift+F3 沿用 searchKeymap
        keymap.of([
          { key: "Mod-s", run: () => (on.save(), true), preventDefault: true },
          { key: "Mod-g", run: gotoLine, preventDefault: true },
          ...defaultKeymap,
          ...searchKeymap,
          { key: "Escape", run: clearHits },
          ...historyKeymap,
          indentWithTab,
        ]),
        syntaxHighlighting(highlight),
        theme,
        phrases(),
        ext,
        EditorView.updateListener.of((u) => {
          if (u.selectionSet || u.docChanged) on.cursor?.();
          if (!u.docChanged) return;
          isDirty = !u.state.doc.eq(saved!);
          on.change();
        }),
      ],
    }),
  });
  saved = view.state.doc;
  return {
    view,
    dirty: () => isDirty,
    setSaved(doc) {
      saved = doc;
      isDirty = !view.state.doc.eq(doc);
    },
    yamlError: () => check?.(view.state.doc.toString())[0],
    indent,
    goto: () => gotoLine(view),
    setGitMarks: (marks) => view.dispatch({ effects: setGit.of(marks) }),
    reveal(r) {
      const doc = view.state.doc;
      const ln = doc.line(Math.min(Math.max(1, r.line), doc.lines));
      const at = (c: number) => Math.min(ln.to, ln.from + Math.max(0, c));
      const ranges = (r.ranges ?? []).map(([a, b]) => ({ from: at(a), to: at(b) })).filter((x) => x.to > x.from);
      const first = ranges[0];
      const pos = first ? first.from : at((r.col ?? 1) - 1);
      const effects: StateEffect<unknown>[] = [EditorView.scrollIntoView(pos, { y: "center" }), setHits.of(ranges)];
      const q = r.query;
      if (q?.query) effects.push(setSearchQuery.of(new CmQuery({ search: q.query, caseSensitive: q.caseSensitive, regexp: q.isRegex, wholeWord: q.wholeWord, literal: !q.isRegex })));
      view.dispatch({ selection: first ? { anchor: first.from, head: first.to } : { anchor: pos }, effects });
      view.focus();
    },
    selectionInfo() {
      const { main } = view.state.selection;
      const line = view.state.doc.lineAt(main.head);
      return { line: line.number, col: main.head - line.from + 1, chars: main.to - main.from, text: view.state.sliceDoc(main.from, Math.min(main.to, main.from + MAX_SELECTION)) };
    },
  };
}
