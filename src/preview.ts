// 文件预览 / 编辑面板：覆盖在终端区域上方，以标签页组织（终端标签不可关闭 + 每个打开的文档一个标签），关掉全部文档后回到原终端。Markdown 默认渲染预览、可切到源码编辑；
// 其余文本类文件直接进编辑器（CodeMirror，首次编辑时才加载），过大或编码无法识别时只读预览
// 大文件分段：每段一个 .pv-sec（content-visibility: auto），屏外段落跳过布局与绘制；DOM 仍完整，原生查找与复制不受影响
import type { Editor } from "./editor";
import { renderMarkdownSections } from "./markdown";
import { chunkLines, type EditorLang } from "./preview-utils";
import { t } from "./i18n";
import { type Component, type Ctx, html } from "./ui/component";
import { overlay } from "./ui/layout";
import { icon } from "./icons";

interface Deps {
  /** 用默认浏览器打开 http(s) 链接（走 daemon） */
  openUrl: (url: string) => void;
  /** 回到终端（关闭面板或切到终端标签；重新 fit 并聚焦当前终端） */
  onClose: () => void;
  /** 确认框：确定返回 ""，取消返回 null */
  ask: (message: string, ok: string) => Promise<string | null>;
}

/** 面板中打开的文件；读写细节（会话、编码、mtime）由 files.ts 的闭包持有 */
export interface OpenFile {
  path: string;
  text: string;
  /** md：渲染预览，可切换编辑；text：直接编辑 */
  kind: "md" | "text";
  lang: EditorLang;
  /** 不可编辑的原因（只读预览） */
  readonly?: string;
  openDefault: () => void;
  /** 写回；force 时不检测外部修改 */
  save: (text: string, force: boolean) => Promise<{ conflict?: boolean; error?: string }>;
  /** 重新读取并打开（edit 为 true 时直接进编辑） */
  reload: (edit: boolean) => void;
}

export interface Preview extends Component {
  /** 在新标签打开文件（已打开则切过去）；text 类默认直接编辑 */
  show(f: OpenFile, edit?: boolean): Promise<void>;
  /** 任一文档有未保存的修改 */
  dirty(): boolean;
  /** 关闭全部文档（有未保存的修改时先确认）；返回是否已关闭 */
  requestClose(): Promise<boolean>;
  /** 直接关闭全部文档（丢弃未保存的修改，如会话已关闭） */
  close(): void;
}

let panel: HTMLElement;
let tabsEl: HTMLElement;
let termTab: HTMLElement;
let noteEl: HTMLElement;
let editBtn: HTMLButtonElement;
let saveBtn: HTMLButtonElement;
let cancelBtn: HTMLButtonElement;
let openBtn: HTMLButtonElement;
let bodyEl: HTMLElement;
let docEl: HTMLElement;
let editorEl: HTMLElement;
let conflictDlg: HTMLDialogElement;
/** 文档标签激活期间登记 Esc（关闭当前文档） */
let esc: (open: boolean) => void;

let deps: Deps;

/** 一个文档标签。省内存：只有当前标签的预览 DOM 在内存里，后台的预览标签只留原文与滚动位置，切回时重新渲染；
 *  编辑中的标签保留 CodeMirror 实例（未保存的修改、撤销历史都在里面；其 DOM 只渲染可见行，开销小） */
interface Tab {
  file: OpenFile;
  editor?: Editor;
  /** 离开时的滚动位置（预览模式） */
  scroll: number;
  saving: boolean;
  el: HTMLElement;
  nameEl: HTMLElement;
}
let tabs: Tab[] = [];
/** 当前标签；undefined 为终端标签 */
let cur: Tab | undefined;

export function createPreview(ctx: Ctx): Preview {
  panel = html(`      <!-- 文件预览：有文档打开时覆盖在终端卡片上方，顶部为标签栏（终端 + 各文档）；终端标签激活时只留标签栏 -->
      <div id="preview" hidden>
        <div id="pv-head">
          <div id="pv-tabs">
            <div class="pv-tab pv-tab-term">${icon("terminal")}<span class="pv-tab-name" data-i18n="preview.terminal"></span></div>
          </div>
          <span id="pv-note" hidden></span>
          <button id="pv-edit" class="pv-btn" hidden data-i18n="common.edit"></button>
          <button id="pv-cancel" class="pv-btn" hidden data-i18n="common.cancel"></button>
          <button id="pv-save" class="pv-btn primary" data-i18n-title="preview.saveTitle" data-i18n="common.save" hidden></button>
          <button id="pv-open" class="pv-btn" data-i18n="files.openDefault"></button>
        </div>
        <div id="pv-body" tabindex="-1"><article id="pv-doc"></article></div>
        <div id="pv-editor" hidden></div>
      </div>`);
  conflictDlg = html(`    <!-- 编辑器保存时发现文件已被外部修改（preview.ts） -->
    <dialog id="pv-conflict">
      <form method="dialog">
        <p id="pv-c-msg"></p>
        <p class="hint" data-i18n="preview.conflict.hint"></p>
        <div class="actions">
          <button value="overwrite" class="danger" data-i18n="common.overwrite"></button>
          <button value="reload" data-i18n="preview.conflict.reload"></button>
          <button value="cancel" autofocus data-i18n="common.cancel"></button>
        </div>
      </form>
    </dialog>`);
  const $ = <T extends HTMLElement = HTMLElement>(id: string) => panel.querySelector<T>(`#${id}`)!;
  tabsEl = $("pv-tabs");
  termTab = tabsEl.querySelector(".pv-tab-term")!;
  noteEl = $("pv-note");
  editBtn = $("pv-edit");
  saveBtn = $("pv-save");
  cancelBtn = $("pv-cancel");
  openBtn = $("pv-open");
  bodyEl = $("pv-body");
  docEl = $("pv-doc");
  editorEl = $("pv-editor");
  deps = { openUrl: (url) => ctx.send({ type: "openUrl", url }), onClose: () => ctx.actions.focusTerminal(true), ask: ctx.actions.ask };
  // 编辑器已处理的 Esc（关闭查找框、取消多选等）不再关闭文档（keymap 跳过 defaultPrevented）
  esc = ctx.keymap.esc(() => cur && void closeTab(cur));
  termTab.addEventListener("click", () => switchTo(undefined));
  openBtn.addEventListener("click", () => cur?.file.openDefault());
  editBtn.addEventListener("click", () => cur && void startEdit(cur));
  saveBtn.addEventListener("click", () => cur && void save(cur));
  cancelBtn.addEventListener("click", () => cur && void cancelEdit(cur));
  // 链接一律不在 webview 内导航：锚点在预览内滚动，http(s) 交给默认浏览器，其它（已被净化去掉 href）忽略
  docEl.addEventListener("click", (ev) => {
    const a = (ev.target as Element).closest("a");
    if (!a) return;
    ev.preventDefault();
    const href = a.getAttribute("href");
    if (!href) return;
    if (href.startsWith("#")) scrollToAnchor(href.slice(1));
    else deps.openUrl(a.href);
  });
  // 中键 / Ctrl+点击也不能让 webview 打开新窗口
  docEl.addEventListener("auxclick", (ev) => {
    if ((ev.target as Element).closest("a")) ev.preventDefault();
  });
  return {
    el: panel,
    mount: () => overlay().append(conflictDlg),
    unmount: () => conflictDlg.remove(),
    show: showPreview,
    dirty: previewDirty,
    requestClose: requestClosePreview,
    close: closePreview,
  };
}

/** 打开文件：已打开的同一文件切到其标签（无未保存修改时按新内容刷新）；text 类默认直接编辑 */
async function showPreview(f: OpenFile, edit = f.kind === "text") {
  let tab = tabs.find((x) => x.file.path === f.path);
  if (tab?.editor?.dirty()) return switchTo(tab);
  if (!tab) tab = addTab(f);
  dropEditor(tab);
  tab.file = f;
  // 先切过去但不渲染旧内容，随后按新内容渲染或进编辑
  switchTo(tab, false);
  if (edit && !f.readonly) await startEdit(tab);
  else renderView(tab);
}

function addTab(f: OpenFile): Tab {
  const el = html(`<div class="pv-tab"><span class="pv-tab-name"></span><button class="pv-tab-x" data-i18n-title="common.close">${icon("x")}</button></div>`);
  const tab: Tab = { file: f, scroll: 0, saving: false, el, nameEl: el.querySelector(".pv-tab-name")! };
  el.title = f.path;
  el.addEventListener("click", () => switchTo(tab));
  // 中键关闭
  el.addEventListener("auxclick", (ev) => ev.button === 1 && void closeTab(tab));
  el.querySelector("button")!.addEventListener("click", (ev) => {
    ev.stopPropagation();
    void closeTab(tab);
  });
  tabs.push(tab);
  tabsEl.append(el);
  return tab;
}

/** 切换标签（undefined 为终端）：离开的文档只记滚动位置，预览 DOM 随即释放；render 为 false 时由调用方随后渲染 */
function switchTo(tab: Tab | undefined, render = true) {
  // 点已激活的文档标签：不重复渲染
  if (tab && tab === cur && render) return;
  if (cur && cur !== tab) cur.scroll = bodyEl.scrollTop;
  cur = tab;
  panel.hidden = false;
  panel.classList.toggle("on-term", !tab);
  termTab.classList.toggle("active", !tab);
  for (const x of tabs) x.el.classList.toggle("active", x === tab);
  esc(!!tab);
  if (!tab) {
    docEl.replaceChildren();
    editorEl.replaceChildren();
    setMode(false);
    deps.onClose();
    return;
  }
  docEl.replaceChildren();
  if (!tab.editor) {
    editorEl.replaceChildren();
    return render ? renderView(tab, tab.scroll) : setMode(false);
  }
  editorEl.replaceChildren(tab.editor.view.dom);
  setMode(true);
  tab.editor.view.requestMeasure();
  tab.editor.view.focus();
}

/** 关闭一个文档标签（有未保存的修改时先确认）；关掉最后一个时收起面板 */
async function closeTab(tab: Tab) {
  if (!(await confirmDiscard(tab))) return false;
  const i = tabs.indexOf(tab);
  if (i < 0) return true;
  tabs.splice(i, 1);
  tab.el.remove();
  tab.editor?.view.destroy();
  if (!tabs.length) closePreview();
  else if (cur === tab) {
    cur = undefined;
    switchTo(tabs[Math.min(i, tabs.length - 1)]);
  }
  return true;
}

/** 有未保存的修改（任一文档） */
function previewDirty() {
  return tabs.some((x) => x.editor?.dirty());
}

/** 关闭全部文档（各有未保存的修改时逐个确认）；返回是否已关闭 */
async function requestClosePreview() {
  for (const tab of [...tabs]) {
    if (!tab.editor?.dirty()) continue;
    switchTo(tab);
    if (!(await confirmDiscard(tab))) return false;
  }
  closePreview();
  return true;
}

/** 直接关闭全部文档（丢弃未保存的修改，如会话已关闭） */
function closePreview() {
  if (panel.hidden) return;
  panel.hidden = true;
  esc(false);
  for (const x of tabs) {
    x.editor?.view.destroy();
    x.el.remove();
  }
  tabs = [];
  cur = undefined;
  docEl.replaceChildren();
  editorEl.replaceChildren();
  deps.onClose();
}

async function confirmDiscard(tab: Tab) {
  if (!tab.editor?.dirty()) return true;
  return (await deps.ask(t("preview.discardConfirm", { name: baseName(tab.file.path) }), t("preview.discard"))) !== null;
}

/** 渲染预览（Markdown）或只读纯文本；仅当前标签渲染（后台标签切回时再渲染），scroll 为恢复的滚动位置 */
function renderView(tab: Tab, scroll = 0) {
  tab.scroll = scroll;
  updateTitle(tab);
  if (cur !== tab) return;
  const f = tab.file;
  const markdown = f.kind === "md";
  // 段数可能上万，逐个 append 到 fragment（避免展开参数过多）
  const frag = document.createDocumentFragment();
  if (markdown) {
    for (const { html, lines } of renderMarkdownSections(f.text)) section(frag, lines).innerHTML = html;
  } else {
    // 块末为空行时补一个换行，否则该空行在块边界处不占高度
    for (const c of chunkLines(f.text)) section(frag, c.lines).textContent = c.text.endsWith("\n") || !c.text ? c.text + "\n" : c.text;
  }
  // 标题锚点（GitHub 风格 slug）记在 data 属性上，不写 id，避免 DOM clobbering
  const used = new Map<string, number>();
  for (const h of frag.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6")) {
    const base = slug(h.textContent ?? "");
    const n = used.get(base) ?? 0;
    used.set(base, n + 1);
    h.dataset.anchor = n ? `${base}-${n}` : base;
  }
  docEl.classList.toggle("plain", !markdown);
  editorEl.replaceChildren();
  docEl.replaceChildren(frag);
  setMode(false);
  bodyEl.scrollTop = scroll;
  // 焦点移出终端，避免按键继续输入到被遮住的终端
  bodyEl.focus();
}

/** 进入编辑（首次加载 CodeMirror 与语言包；先建在游离节点上，标签仍在当前时再挂进面板） */
async function startEdit(tab: Tab) {
  const f = tab.file;
  if (tab.editor || f.readonly) return;
  const { createEditor } = await import("./editor");
  const ed = await createEditor(document.createElement("div"), f.text, f.lang, { change: () => updateTitle(tab), save: () => void save(tab) });
  // 加载期间已换了文件、关了标签或重复点击：丢弃这个
  if (tab.file !== f || tab.editor || !tabs.includes(tab)) return ed.view.destroy();
  tab.editor = ed;
  updateTitle(tab);
  if (cur !== tab) return;
  docEl.replaceChildren();
  editorEl.replaceChildren(ed.view.dom);
  setMode(true);
  ed.view.requestMeasure();
  ed.view.focus();
}

/** Markdown 编辑中“取消”：放弃修改回到预览 */
async function cancelEdit(tab: Tab) {
  if (!(await confirmDiscard(tab))) return;
  dropEditor(tab);
  renderView(tab);
}

async function save(tab: Tab, force = false) {
  const f = tab.file;
  const ed = tab.editor;
  if (!ed || tab.saving) return;
  if (!force) {
    const e = ed.yamlError();
    if (e && (await deps.ask(t("preview.yamlError", { line: e.line, message: e.message }), t("preview.saveAnyway"))) === null) return;
  }
  const doc = ed.view.state.doc;
  const text = doc.toString();
  tab.saving = true;
  updateTitle(tab);
  const r = await f.save(text, force).finally(() => (tab.saving = false));
  if (tab.file !== f || tab.editor !== ed || !tabs.includes(tab)) return;
  updateTitle(tab);
  if (r.error) return alert(t("preview.saveFailed", { error: r.error }));
  if (r.conflict) {
    const choice = await askConflict(baseName(f.path));
    if (choice === "overwrite") return save(tab, true);
    if (choice === "reload") {
      ed.setSaved(ed.view.state.doc);
      f.reload(true);
    }
    return;
  }
  f.text = text;
  ed.setSaved(doc);
  updateTitle(tab);
  // Markdown 保存后回到预览（按新内容渲染）；保存期间又有输入则留在编辑
  if (f.kind === "md" && !ed.dirty()) {
    dropEditor(tab);
    renderView(tab);
  }
}

/** 文件已被外部修改：覆盖 / 重新加载 / 取消 */
function askConflict(name: string): Promise<"overwrite" | "reload" | ""> {
  conflictDlg.querySelector("#pv-c-msg")!.textContent = t("preview.conflict.msg", { name });
  conflictDlg.returnValue = "";
  conflictDlg.showModal();
  return new Promise((resolve) =>
    conflictDlg.addEventListener("close", () => resolve(conflictDlg.returnValue as "overwrite" | "reload" | ""), { once: true }),
  );
}

/** 按当前标签设置头部按钮；终端标签时全部隐藏 */
function setMode(editing: boolean) {
  const f = cur?.file;
  bodyEl.hidden = editing || !f;
  editorEl.hidden = !editing;
  noteEl.hidden = !f?.readonly;
  noteEl.textContent = f?.readonly ?? "";
  editBtn.hidden = editing || f?.kind !== "md" || !!f.readonly;
  saveBtn.hidden = !editing;
  cancelBtn.hidden = !editing || f?.kind !== "md";
  openBtn.hidden = !f;
  if (cur) updateTitle(cur);
}

/** 标签名：未保存时名字前加 •；当前标签的保存按钮仅在有修改时可用 */
function updateTitle(tab: Tab) {
  const dirty = !!tab.editor?.dirty();
  tab.nameEl.textContent = (dirty ? "• " : "") + baseName(tab.file.path);
  tab.el.title = tab.file.path;
  if (tab === cur) saveBtn.disabled = !dirty || tab.saving;
}

function dropEditor(tab: Tab) {
  if (!tab.editor) return;
  tab.editor.view.destroy();
  tab.editor = undefined;
  if (tab === cur) editorEl.replaceChildren();
}

function baseName(path: string) {
  return path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;
}

/** 追加一个分段；未渲染时按行数估算高度（渲染过后浏览器记住实际高度） */
function section(parent: DocumentFragment, lines: number) {
  const el = document.createElement("div");
  el.className = "pv-sec";
  el.style.containIntrinsicSize = `auto ${(lines * 1.7).toFixed(1)}em`;
  parent.append(el);
  return el;
}

function slug(s: string) {
  return s
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

function scrollToAnchor(raw: string) {
  let id = raw;
  try {
    id = decodeURIComponent(raw);
  } catch {}
  const q = CSS.escape(id);
  docEl.querySelector(`[data-anchor="${q}"], [id="${q}"], [name="${q}"]`)?.scrollIntoView();
}
