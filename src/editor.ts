// 预览面板的文本编辑器（CodeMirror 6）：由 preview.ts 在进入编辑时动态加载，语言包与 YAML 校验再按需加载
import { EditorState, type Extension, StateEffect, StateField, type Text } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, drawSelection, highlightActiveLine, highlightActiveLineGutter, highlightSpecialChars, keymap, lineNumbers } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { StreamLanguage, bracketMatching, indentOnInput, syntaxHighlighting } from "@codemirror/language";
import { SearchQuery as CmQuery, gotoLine, highlightSelectionMatches, search, searchKeymap, setSearchQuery } from "@codemirror/search";
import { lintGutter, linter } from "@codemirror/lint";
import { type EditorLang, isCodeLang } from "./preview-utils";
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
  /** 光标所在行列（1 起）与选中的文字（最多 MAX_SELECTION 字符；无选区为空串） */
  selectionInfo(): { line: number; col: number; text: string };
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

// 配色全部引用应用主题的 CSS 变量，切换主题 / 亮暗即时生效
const theme = EditorView.theme({
  "&": { height: "100%", color: "var(--text)", backgroundColor: "transparent", fontSize: "calc(13px + var(--font-adj))" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "var(--f-mono)", lineHeight: "1.6" },
  ".cm-content": { caretColor: "var(--accent)" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--accent)", borderLeftWidth: "2px" },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": {
    backgroundColor: "var(--selection)",
  },
  ".cm-activeLine": { backgroundColor: "rgb(var(--surface-rgb) / 0.55)" },
  ".cm-gutters": { color: "var(--text-3)", backgroundColor: "transparent", border: "none" },
  ".cm-activeLineGutter": { color: "var(--text)", backgroundColor: "transparent" },
  ".cm-selectionMatch": { backgroundColor: "var(--accent-soft)" },
  "&.cm-focused .cm-matchingBracket": { color: "inherit", backgroundColor: "var(--accent-soft)", outline: "1px solid var(--accent-muted)" },
  ".cm-searchMatch": { backgroundColor: "var(--warning-soft)", outline: "1px solid var(--warning)" },
  ".cm-searchHit": { backgroundColor: "var(--warning-soft)", outline: "1px solid var(--warning)" },
  ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "var(--accent-soft)", outline: "1px solid var(--accent)" },
  ".cm-specialChar": { color: "var(--danger)" },
  ".cm-panels": { color: "var(--text)", backgroundColor: "rgb(var(--surface-rgb))" },
  ".cm-panels.cm-panels-bottom": { borderTop: "1px solid var(--border)" },
  ".cm-panels.cm-panels-top": { borderBottom: "1px solid var(--border)" },
  ".cm-panel.cm-search": { padding: "6px 10px", fontFamily: "var(--f-ui)" },
  ".cm-panel.cm-search label": { fontSize: "inherit" },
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
  let saved: Text | undefined;
  let isDirty = false;
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: text,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightSpecialChars(),
        history(),
        drawSelection(),
        EditorState.allowMultipleSelections.of(true),
        indentOnInput(),
        bracketMatching(),
        highlightActiveLine(),
        highlightSelectionMatches(),
        search(),
        hits,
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
      return { line: line.number, col: main.head - line.from + 1, text: view.state.sliceDoc(main.from, Math.min(main.to, main.from + MAX_SELECTION)) };
    },
  };
}
