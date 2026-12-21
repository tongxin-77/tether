// 语法高亮（按需加载）：编辑器、只读预览与变更面板 diff 共用的配色（HighlightStyle）与语言包加载；
// 各语言包动态 import，各自打成独立的包。只读预览 / diff 不建编辑器，直接用 Lezer 解析后 highlightTree 生成带类名的区间
import type { Extension } from "@codemirror/state";
import { HighlightStyle, type Language, StreamLanguage } from "@codemirror/language";
import { highlightTree, tags as t } from "@lezer/highlight";
import type { CodeLang } from "./preview-utils";
import { type Span, spansByLine } from "./syntax-utils";

// 配色全部引用应用主题的 CSS 变量，切换主题 / 亮暗即时生效
export const highlight = HighlightStyle.define([
  { tag: [t.keyword, t.controlKeyword, t.operatorKeyword, t.modifier, t.definitionKeyword], color: "var(--accent-strong)" },
  { tag: [t.propertyName, t.attributeName, t.definition(t.propertyName)], color: "var(--special)" },
  // 函数（调用与定义）、宏
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.function(t.definition(t.variableName)), t.macroName], color: "var(--special)" },
  { tag: [t.string, t.special(t.string), t.regexp, t.character], color: "var(--success-text)" },
  { tag: [t.number, t.bool, t.null, t.atom, t.unit, t.escape, t.constant(t.variableName)], color: "var(--warning-text)" },
  { tag: t.comment, color: "var(--text-3)", fontStyle: "italic" },
  { tag: [t.meta, t.labelName, t.typeName, t.tagName, t.processingInstruction, t.className, t.namespace], color: "var(--accent)" },
  { tag: [t.punctuation, t.separator, t.bracket, t.operator], color: "var(--text-2)" },
  { tag: t.heading, color: "var(--accent-strong)", fontWeight: "bold" },
  { tag: t.strong, fontWeight: "bold" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strikethrough, textDecoration: "line-through" },
  { tag: [t.link, t.url], color: "var(--accent-strong)", textDecoration: "underline" },
  { tag: t.monospace, color: "var(--special)" },
  { tag: [t.quote, t.contentSeparator], color: "var(--text-2)" },
  { tag: t.invalid, color: "var(--danger)" },
]);

/** 源码语言 → 编辑器扩展（完整语言支持）与解析用的 Language */
async function load(lang: CodeLang): Promise<{ ext: Extension; language: Language }> {
  const support = async () => {
    switch (lang) {
      case "javascript":
      case "jsx":
      case "typescript":
      case "tsx": {
        const { javascript } = await import("@codemirror/lang-javascript");
        return javascript({ jsx: lang === "jsx" || lang === "tsx", typescript: lang === "typescript" || lang === "tsx" });
      }
      case "rust":
        return (await import("@codemirror/lang-rust")).rust();
      case "go":
        return (await import("@codemirror/lang-go")).go();
      case "python":
        return (await import("@codemirror/lang-python")).python();
      case "java":
        return (await import("@codemirror/lang-java")).java();
      case "cpp":
        return (await import("@codemirror/lang-cpp")).cpp();
      case "html":
        return (await import("@codemirror/lang-html")).html();
      case "vue":
        return (await import("@codemirror/lang-vue")).vue();
      case "css":
        return (await import("@codemirror/lang-css")).css();
      case "scss":
      case "sass":
        return (await import("@codemirror/lang-sass")).sass({ indented: lang === "sass" });
      case "sql":
        return (await import("@codemirror/lang-sql")).sql();
      case "xml":
        return (await import("@codemirror/lang-xml")).xml();
      case "csharp":
        return undefined;
    }
  };
  const s = await support();
  if (s) return { ext: s, language: s.language };
  const language = StreamLanguage.define((await import("@codemirror/legacy-modes/mode/clike")).csharp);
  return { ext: language, language };
}

const cache = new Map<CodeLang, Promise<{ ext: Extension; language: Language }>>();
/** 加载源码语言（同一语言只加载一次） */
export function loadLanguage(lang: CodeLang) {
  let p = cache.get(lang);
  if (!p) {
    p = load(lang);
    // 加载失败（如 chunk 下载失败）不缓存，下次重试
    p.catch(() => cache.delete(lang));
    cache.set(lang, p);
  }
  return p;
}

let mounted = false;
/** 只读预览 / diff 不经编辑器，自行挂上 HighlightStyle 生成的样式规则（一次） */
export function mountHighlightCss() {
  if (mounted) return;
  mounted = true;
  const rules = highlight.module?.getRules();
  if (!rules) return;
  const style = document.createElement("style");
  style.textContent = rules;
  document.head.append(style);
}

/** 解析整段文本，返回每行的高亮区间（相对行首） */
export function highlightLines(text: string, language: Language): Span[][] {
  const spans: Span[] = [];
  highlightTree(language.parser.parse(text), highlight, (from, to, cls) => spans.push({ from, to, cls }));
  return spansByLine(text, spans);
}

/** 把一行文字按区间填进 el（替换原有内容） */
export function fillLine(el: HTMLElement, text: string, spans: readonly Span[]) {
  el.replaceChildren(lineNodes(text, spans));
}

/** 一行文字按区间生成节点：高亮部分为带类名的 span，其余为纯文本节点 */
export function lineNodes(text: string, spans: readonly Span[], frag = document.createDocumentFragment()) {
  let pos = 0;
  for (const s of spans) {
    if (s.from > pos) frag.append(text.slice(pos, s.from));
    const span = document.createElement("span");
    span.className = s.cls;
    span.textContent = text.slice(s.from, s.to);
    frag.append(span);
    pos = s.to;
  }
  if (pos < text.length) frag.append(text.slice(pos));
  return frag;
}
