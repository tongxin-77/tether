// 文件预览 / 编辑面板：覆盖在终端区域上方，以标签页组织（终端标签不可关闭 + 每个打开的文档一个标签），关掉全部文档后回到原终端。Markdown 默认渲染预览、可切到源码编辑；
// 其余文本类文件直接进编辑器（CodeMirror，首次编辑时才加载），过大或编码无法识别时只读预览
// 变更面板打开的 diff 也是一种标签（DiffDoc）：后台时同样释放渲染 DOM，未提交的 diff 随 store.changes 刷新
// 其它组件自带 DOM 的视图（ViewDoc，如提交历史）也作为标签：切走时只隐藏、保留状态，关闭时交还给该组件清理
// 大文件分段：每段一个 .pv-sec（content-visibility: auto），屏外段落跳过布局与绘制；DOM 仍完整，原生查找与复制不受影响
import type { Editor } from "./editor";
import { diffEl } from "./diff-view";
import { fileBadgeHtml } from "./file-icon";
import { lineMarks } from "./git-utils";
import { onChangesPolled } from "./changes-refresher";
import { renderMarkdownSections } from "./markdown";
import { type CodeLang, type EditorLang, type TextChunk, chunkLines, isCodeLang, langName, sectionForLine, tabDirs } from "./preview-utils";
import type { Reveal } from "./search-utils";
import { t, tn } from "./i18n";
import { type Component, type Ctx, html } from "./ui/component";
import type { MenuItem } from "./ui/dialogs";
import { overlay } from "./ui/layout";
import type { AppState } from "./ui/store";
import { type IconName, icon } from "./icons";

interface Deps {
  /** 用默认浏览器打开 http(s) 链接（走 daemon） */
  openUrl: (url: string) => void;
  /** 回到终端（关闭面板或切到终端标签；重新 fit 并聚焦当前终端） */
  onClose: () => void;
  /** 确认框：确定返回 ""，取消返回 null */
  ask: (message: string, ok: string) => Promise<string | null>;
  /** 当前文档、光标或选区变化（app 防抖后上报编辑器上下文） */
  context: () => void;
  showMenu: (x: number, y: number, items: MenuItem[]) => void;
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
  /** 打开后定位到行（全局搜索 / MCP）；只用一次 */
  reveal?: Reveal;
  /** 编码（null 为有非法字节）与换行风格，状态栏显示 */
  encoding?: string | null;
  crlf?: boolean;
  /** 相对 HEAD 的 diff（编辑器行号栏的改动标记）；不在仓库里或读不到时为 undefined */
  gitDiff?: () => Promise<string | undefined>;
}

/** diff 标签：变更面板按来源（未提交 / 提交 + 文件）建，key 相同的只开一个 */
export interface DiffDoc {
  key: string;
  /** 标签名（文件名）、标记（「变更」或短哈希）与悬停提示（完整路径） */
  name: string;
  tag: string;
  tip: string;
  /** 文件路径（定语法高亮的语言） */
  path: string;
  load(): Promise<{ text: string; truncated: boolean }>;
  /** 未提交：由 store 推出当前版本，变了就重新读取；undefined 为该文件已无未提交变更，null 为暂无数据（不变） */
  version?(st: AppState): string | undefined | null;
  /** 未提交：所属工作区 key；该工作区每次轮询后重新读取（内容没变不重绘） */
  ws?: string;
}

/** 视图标签：内容 DOM 由打开方持有并渲染，面板只负责挂载与显隐；key 相同的只开一个 */
export interface ViewDoc {
  key: string;
  icon: IconName;
  /** 标签名、名后的附注（如分支名）与悬停提示；改动后调 updateView 刷新 */
  name: string;
  sub: string;
  tip: string;
  el: HTMLElement;
  /** 切到该标签时聚焦 */
  focus(): void;
  /** 标签已被关闭（清理状态；面板已移除 el） */
  onClose(): void;
}

export interface Preview extends Component {
  /** 在新标签打开文件（已打开则切过去）；text 类默认直接编辑 */
  show(f: OpenFile, edit?: boolean): Promise<void>;
  /** 打开 diff 标签（同 key 已打开则切过去并按新内容刷新） */
  showDiff(d: DiffDoc): void;
  /** 打开视图标签（同 key 已打开则换成新的 ViewDoc 并切过去） */
  showView(v: ViewDoc): void;
  /** 视图的 name / sub / tip 变化后刷新标签 */
  updateView(key: string): void;
  /** 关闭视图标签（未打开时忽略） */
  closeView(key: string): void;
  /** 有文档 / diff 标签在前台时聚焦它（编辑器或正文）并返回 true；终端标签时返回 false */
  focusDoc(): boolean;
  /** 任一文档有未保存的修改 */
  dirty(): boolean;
  /** 关闭全部文档（有未保存的修改时先确认）；返回是否已关闭 */
  requestClose(): Promise<boolean>;
  /** 直接关闭全部文档（丢弃未保存的修改，如会话已关闭） */
  close(): void;
  /** 当前文档：路径、光标行列（1 起；未进编辑为 0）与选中的文字；终端标签时为 undefined */
  selection(): { path: string; line: number; col: number; text: string } | undefined;
  /** 打开的文档路径（标签顺序） */
  openFiles(): string[];
}

let panel: HTMLElement;
let tabsEl: HTMLElement;
let termTab: HTMLElement;
let noteEl: HTMLElement;
let editBtn: HTMLButtonElement;
let cancelBtn: HTMLButtonElement;
let openBtn: HTMLButtonElement;
let bodyEl: HTMLElement;
let docEl: HTMLElement;
let editorEl: HTMLElement;
/** 视图标签的 DOM 容器（各视图的 el 都挂在这里，只显示当前的） */
let viewEl: HTMLElement;
let statusEl: HTMLElement;
let conflictDlg: HTMLDialogElement;
/** 文档标签激活期间登记 Esc（关闭当前文档） */
let esc: (open: boolean) => void;

let deps: Deps;
let store: Ctx["store"];

/** 一个文档标签。省内存：只有当前标签的预览 DOM 在内存里，后台的预览标签只留原文与滚动位置，切回时重新渲染；
 *  编辑中的标签保留 CodeMirror 实例（未保存的修改、撤销历史都在里面；其 DOM 只渲染可见行，开销小）。
 *  diff 标签没有 file，留读到的 diff 文本，切回时重新渲染 */
interface Tab {
  file?: OpenFile;
  diff?: DiffState;
  view?: ViewDoc;
  editor?: Editor;
  /** 离开时的滚动位置（预览模式） */
  scroll: number;
  saving: boolean;
  el: HTMLElement;
  nameEl: HTMLElement;
  /** 同名文件后面的父目录 */
  dirEl: HTMLElement;
}
/** diff 标签的状态：ver 为打开 / 上次读取时的版本；gone 为已无未提交变更；data 为已读到的 diff（失败不留） */
interface DiffState {
  doc: DiffDoc;
  ver?: string | null;
  gone: boolean;
  data?: { text: string; truncated: boolean };
  seq: number;
  /** 轮询后的静默重读进行中 */
  polling?: boolean;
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
          <button id="pv-open" class="pv-btn" data-i18n="files.openDefault"></button>
        </div>
        <div id="pv-body" tabindex="-1"><article id="pv-doc"></article></div>
        <div id="pv-editor" hidden></div>
        <div id="pv-view" hidden></div>
        <!-- 状态栏：编辑器与只读预览显示行列、选区、编码、换行、缩进、语言、只读 -->
        <div id="pv-status" hidden>
          <button class="sb-i" id="pv-st-pos" data-i18n-title="preview.status.goto"></button>
          <span class="sb-i txt" id="pv-st-sel"></span>
          <span class="sb-r">
            <span class="sb-i" id="pv-st-enc"></span>
            <span class="sb-i" id="pv-st-eol"></span>
            <span class="sb-i" id="pv-st-indent"></span>
            <span class="sb-i" id="pv-st-lang"></span>
            <span class="sb-i locked" id="pv-st-lock">${icon("lock")}</span>
          </span>
        </div>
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
  cancelBtn = $("pv-cancel");
  openBtn = $("pv-open");
  bodyEl = $("pv-body");
  docEl = $("pv-doc");
  editorEl = $("pv-editor");
  viewEl = $("pv-view");
  statusEl = $("pv-status");
  deps = {
    openUrl: (url) => ctx.send({ type: "openUrl", url }),
    onClose: () => ctx.actions.focusTerminal(true),
    ask: ctx.actions.ask,
    context: () => ctx.actions.editorChanged(),
    showMenu: ctx.actions.showMenu,
  };
  // 编辑器已处理的 Esc（关闭查找框、取消多选等）不再关闭文档（keymap 跳过 defaultPrevented）
  esc = ctx.keymap.esc(() => cur && void closeTab(cur));
  store = ctx.store;
  termTab.addEventListener("click", () => switchTo(undefined));
  openBtn.addEventListener("click", () => cur?.file?.openDefault());
  editBtn.addEventListener("click", () => cur && void startEdit(cur));
  $("pv-st-pos").addEventListener("click", () => cur?.editor?.goto());
  // 标签栏：滚轮横向滚动，两端有藏着的标签时渐隐
  tabsEl.addEventListener("wheel", (ev) => {
    if (!ev.deltaY || ev.deltaX) return;
    tabsEl.scrollLeft += ev.deltaY;
    ev.preventDefault();
  });
  tabsEl.addEventListener("scroll", updateFade);
  new ResizeObserver(updateFade).observe(tabsEl);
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
  // 未提交改动刷新后：打开的 diff 标签版本变了就重新读取，已无变更则显示空状态
  ctx.store.select((s) => s.changes, () => refreshDiffs(ctx.store.get()));
  // 每次轮询后：store 看不出的变化（未跟踪文件、增删行数不变）也要刷新
  onChangesPolled(pollDiffs);
  return {
    el: panel,
    mount: () => overlay().append(conflictDlg),
    unmount: () => conflictDlg.remove(),
    show: showPreview,
    showDiff,
    showView,
    updateView(key) {
      const tab = tabs.find((x) => x.view?.key === key);
      if (tab) updateTitle(tab);
    },
    closeView(key) {
      const tab = tabs.find((x) => x.view?.key === key);
      if (tab) void closeTab(tab);
    },
    focusDoc() {
      if (!cur || panel.hidden) return false;
      if (cur.view) cur.view.focus();
      else if (cur.editor) cur.editor.view.focus();
      else bodyEl.focus({ preventScroll: true });
      return true;
    },
    dirty: previewDirty,
    requestClose: requestClosePreview,
    close: closePreview,
    selection() {
      if (!cur?.file) return undefined;
      const info = cur.editor?.selectionInfo();
      return { path: cur.file.path, line: info?.line ?? 0, col: info?.col ?? 0, text: info?.text ?? "" };
    },
    openFiles: () => tabs.flatMap((x) => (x.file ? [x.file.path] : [])),
  };
}

/** 打开文件：已打开的同一文件切到其标签（无未保存修改时按新内容刷新）；text 类默认直接编辑。
 *  要定位到行时 Markdown 也直接进编辑（预览没有行号）；有未保存修改的标签不重新读取，只定位 */
async function showPreview(f: OpenFile, edit = f.kind === "text") {
  let tab = tabs.find((x) => x.file?.path === f.path);
  if (tab?.editor?.dirty()) {
    switchTo(tab);
    if (f.reveal) tab.editor.reveal(f.reveal);
    return;
  }
  if (f.reveal && f.kind === "md") edit = true;
  if (!tab) tab = addTab({ file: f });
  dropEditor(tab);
  tab.file = f;
  // 先切过去但不渲染旧内容，随后按新内容渲染或进编辑
  switchTo(tab, false);
  if (edit && !f.readonly) await startEdit(tab);
  else renderView(tab);
}

function addTab(init: Pick<Tab, "file" | "diff" | "view">): Tab {
  const badge = init.view ? icon(init.view.icon) : fileBadgeHtml(init.file?.path ?? init.diff!.doc.path);
  // 关闭槽：× 与未保存圆点共用一个位置（槽位一直占着，标签宽度不跳）
  const el = html(
    `<div class="pv-tab">${badge}<span class="pv-tab-name"></span><span class="pv-tab-dir"></span><span class="pv-tab-lock">${icon("lock")}</span><button class="pv-tab-x" data-i18n-title="common.close">${icon("x")}<span class="pv-tab-dot"></span></button></div>`,
  );
  const tab: Tab = { ...init, scroll: 0, saving: false, el, nameEl: el.querySelector(".pv-tab-name")!, dirEl: el.querySelector(".pv-tab-dir")! };
  if (init.diff) tab.dirEl.after(Object.assign(document.createElement("span"), { className: "pv-tab-tag" }));
  el.addEventListener("click", () => switchTo(tab));
  // 中键关闭
  el.addEventListener("auxclick", (ev) => ev.button === 1 && void closeTab(tab));
  el.addEventListener("contextmenu", (ev) => {
    ev.preventDefault();
    const i = tabs.indexOf(tab);
    deps.showMenu(ev.clientX, ev.clientY, [
      [t("preview.closeLeft"), () => void closeTabs(tabs.slice(0, i)), i <= 0],
      [t("preview.closeRight"), () => void closeTabs(tabs.slice(i + 1)), i >= tabs.length - 1],
      null,
      [t("preview.closeAll"), () => void requestClosePreview()],
    ]);
  });
  el.querySelector("button")!.addEventListener("click", (ev) => {
    ev.stopPropagation();
    void closeTab(tab);
  });
  tabs.push(tab);
  tabsEl.append(el);
  if (init.view) viewEl.append(init.view.el);
  updateDirs();
  return tab;
}

/** 打开视图标签：同 key 已打开则换成新的 ViewDoc（换了 el 时替换挂载的节点）并切过去 */
function showView(v: ViewDoc) {
  let tab = tabs.find((x) => x.view?.key === v.key);
  if (!tab) tab = addTab({ view: v });
  else if (tab.view !== v) {
    if (tab.view!.el !== v.el) {
      tab.view!.el.remove();
      viewEl.append(v.el);
    }
    tab.view = v;
  }
  updateTitle(tab);
  if (tab === cur) v.focus();
  else switchTo(tab);
}

/** 同名文件标签后面显示最短的能区分开的父目录（只比较文件标签） */
function updateDirs() {
  const files = tabs.filter((x) => x.file);
  const dirs = tabDirs(files.map((x) => x.file!.path));
  files.forEach((x, i) => (x.dirEl.textContent = dirs[i]));
  updateFade();
}

/** 标签栏两端还有藏着的标签时渐隐 */
function updateFade() {
  const { scrollLeft, scrollWidth, clientWidth } = tabsEl;
  tabsEl.classList.toggle("fade-l", scrollLeft > 0);
  tabsEl.classList.toggle("fade-r", scrollLeft + clientWidth < scrollWidth - 1);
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
  for (const x of tabs) {
    x.el.classList.toggle("active", x === tab);
    if (x.view) x.view.el.hidden = x !== tab;
  }
  viewEl.hidden = !tab?.view;
  (tab?.el ?? termTab).scrollIntoView({ block: "nearest", inline: "nearest" });
  esc(!!tab);
  deps.context();
  if (!tab) {
    docEl.replaceChildren();
    editorEl.replaceChildren();
    setMode(false);
    deps.onClose();
    return;
  }
  docEl.replaceChildren();
  if (tab.view) {
    editorEl.replaceChildren();
    setMode(false);
    tab.view.focus();
    return;
  }
  if (tab.diff) {
    editorEl.replaceChildren();
    if (render) void renderDiff(tab, tab.scroll);
    else setMode(false);
    // 焦点移出终端，避免按键继续输入到被遮住的终端（同步设置，打开方随后可以拿回焦点，如变更面板的列表）
    bodyEl.focus();
    return;
  }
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
  if (tab.view) {
    tab.view.el.remove();
    tab.view.onClose();
  }
  updateDirs();
  if (!tabs.length) closePreview();
  else if (cur === tab) {
    cur = undefined;
    switchTo(tabs[Math.min(i, tabs.length - 1)]);
  }
  return true;
}

/** 依次关闭这些标签（右键菜单“关闭左边 / 右边”）：有未保存修改的先切过去确认，取消则停止 */
async function closeTabs(list: Tab[]) {
  for (const tab of list) {
    if (!tabs.includes(tab)) continue;
    if (tab.editor?.dirty()) switchTo(tab);
    if (!(await closeTab(tab))) return;
  }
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
  const closed = tabs;
  for (const x of closed) {
    x.editor?.view.destroy();
    x.el.remove();
    x.view?.el.remove();
  }
  tabs = [];
  cur = undefined;
  docEl.replaceChildren();
  editorEl.replaceChildren();
  viewEl.hidden = true;
  for (const x of closed) x.view?.onClose();
  deps.onClose();
  deps.context();
}

async function confirmDiscard(tab: Tab) {
  if (!tab.editor?.dirty()) return true;
  return (await deps.ask(t("preview.discardConfirm", { name: baseName(tab.file!.path) }), t("preview.discard"))) !== null;
}

/** 渲染预览（Markdown）或只读纯文本；仅当前标签渲染（后台标签切回时再渲染），scroll 为恢复的滚动位置 */
function renderView(tab: Tab, scroll = 0) {
  tab.scroll = scroll;
  updateTitle(tab);
  if (cur !== tab) return;
  const f = tab.file!;
  const markdown = f.kind === "md";
  let chunks: ReturnType<typeof chunkLines> | undefined;
  // 段数可能上万，逐个 append 到 fragment（避免展开参数过多）
  const frag = document.createDocumentFragment();
  if (markdown) {
    for (const { html, lines } of renderMarkdownSections(f.text)) section(frag, lines).innerHTML = html;
  } else {
    // 每段左侧是行号列、右侧是正文；块末为空行时补一个换行，否则该空行在块边界处不占高度
    chunks = chunkLines(f.text);
    let ln = 1;
    for (const c of chunks) {
      const sec = section(frag, c.lines);
      const no = document.createElement("span");
      no.className = "pv-ln";
      no.textContent = Array.from({ length: c.lines }, (_, k) => ln + k).join("\n");
      ln += c.lines;
      const code = document.createElement("span");
      code.className = "pv-code";
      code.textContent = c.text.endsWith("\n") || !c.text ? c.text + "\n" : c.text;
      sec.append(no, code);
    }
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
  docEl.classList.remove("diffdoc");
  editorEl.replaceChildren();
  docEl.replaceChildren(frag);
  setMode(false);
  bodyEl.scrollTop = scroll;
  if (f.reveal && chunks) revealSection(chunks, f.reveal.line);
  f.reveal = undefined;
  if (chunks && isCodeLang(f.lang)) void highlightView(tab, f, f.lang, chunks, Array.from(docEl.children) as HTMLElement[]);
  // 焦点移出终端，避免按键继续输入到被遮住的终端
  bodyEl.focus();
}

/** 只读预览语法高亮的上限：超过时保持纯文本（解析与生成 span 的耗时、内存随文件线性增长） */
const HL_MAX_CHARS = 1024 * 1024;
const HL_MAX_LINES = 20_000;
/** 每帧替换的段数（每段至多 200 行），避免一次生成全部节点卡住界面 */
const HL_SECS_PER_FRAME = 10;

/** 只读预览先显示纯文本，随后解析整文件、逐段替换为高亮（标签已切走或内容已变则中止）；
 *  有超长单行被切成多块时行号对不上，不高亮 */
async function highlightView(tab: Tab, f: OpenFile, lang: CodeLang, chunks: TextChunk[], secs: HTMLElement[]) {
  if (f.text.length > HL_MAX_CHARS) return;
  const lines = f.text.split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  if (lines.length > HL_MAX_LINES || chunks.reduce((n, c) => n + c.lines, 0) !== lines.length) return;
  const live = () => cur === tab && tab.file === f && !tab.editor && secs[0]?.parentElement === docEl;
  const { highlightLines, lineNodes, loadLanguage, mountHighlightCss } = await import("./syntax");
  const { language } = await loadLanguage(lang);
  await new Promise(requestAnimationFrame);
  if (!live()) return;
  mountHighlightCss();
  const per = highlightLines(f.text, language);
  let line = 0;
  for (let i = 0; i < chunks.length; i++) {
    if (i && i % HL_SECS_PER_FRAME === 0) {
      await new Promise(requestAnimationFrame);
      if (!live()) return;
    }
    const frag = document.createDocumentFragment();
    for (let k = 0; k < chunks[i].lines; k++, line++) {
      if (k) frag.append("\n");
      lineNodes(lines[line], per[line] ?? [], frag);
    }
    // 与纯文本时一致：块末为空行时补一个换行
    if (chunks[i].text.endsWith("\n") || !chunks[i].text) frag.append("\n");
    secs[i].lastElementChild!.replaceChildren(frag);
  }
}

/** 只读分段预览滚动到第 line 行附近（屏外段按估算高度，只是大致位置，不高亮） */
function revealSection(chunks: { lines: number }[], line: number) {
  const { index, within } = sectionForLine(chunks, line);
  const sec = docEl.children[index] as HTMLElement | undefined;
  if (!sec) return;
  sec.scrollIntoView({ block: "start" });
  bodyEl.scrollTop += (within / Math.max(1, chunks[index].lines)) * sec.offsetHeight - bodyEl.clientHeight / 3;
}

/** 进入编辑（首次加载 CodeMirror 与语言包；先建在游离节点上，标签仍在当前时再挂进面板） */
async function startEdit(tab: Tab) {
  const f = tab.file;
  if (!f || tab.editor || f.readonly) return;
  const { createEditor } = await import("./editor");
  const ed = await createEditor(document.createElement("div"), f.text, f.lang, {
    change: () => updateTitle(tab),
    save: () => void save(tab),
    cursor: () => {
      if (tab !== cur) return;
      deps.context();
      renderStatus();
    },
  });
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
  if (f.reveal) ed.reveal(f.reveal);
  f.reveal = undefined;
  deps.context();
  void loadGitMarks(tab);
}

/** 读取相对 HEAD 的 diff，标到编辑器行号栏（进入编辑与保存后） */
async function loadGitMarks(tab: Tab) {
  const ed = tab.editor;
  const d = await tab.file?.gitDiff?.().catch(() => undefined);
  if (d !== undefined && tab.editor === ed) ed?.setGitMarks(lineMarks(d));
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
  if (!f || !ed || tab.saving) return;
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
  void loadGitMarks(tab);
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
  bodyEl.hidden = editing || !cur || !!cur.view;
  editorEl.hidden = !editing;
  noteEl.hidden = !f?.readonly;
  noteEl.textContent = f?.readonly ?? "";
  editBtn.hidden = editing || f?.kind !== "md" || !!f.readonly;
  cancelBtn.hidden = !editing || f?.kind !== "md";
  openBtn.hidden = !f;
  if (cur) updateTitle(cur);
  renderStatus();
}

const ENCODING: Record<string, string> = { utf8: "UTF-8", utf8Bom: "UTF-8 BOM", utf16Le: "UTF-16 LE", utf16Be: "UTF-16 BE", ansi: "ANSI" };

/** 状态栏：编辑器与只读纯文本预览显示（Markdown 渲染预览、diff、终端标签隐藏）；编码 / 换行 / 缩进只显示，不能切换 */
function renderStatus() {
  const f = cur?.file;
  const ed = cur?.editor;
  statusEl.hidden = !f || (!ed && f.kind === "md");
  if (statusEl.hidden) return;
  const set = (id: string, text: string) => {
    const e = statusEl.querySelector<HTMLElement>(`#${id}`)!;
    e.hidden = !text;
    if (text) e.textContent = text;
  };
  const info = ed?.selectionInfo();
  set("pv-st-pos", info ? `${info.line}:${info.col}` : "");
  set("pv-st-sel", info?.chars ? tn("preview.status.selected", info.chars) : "");
  set("pv-st-enc", f!.encoding ? ENCODING[f!.encoding] ?? f!.encoding : "");
  set("pv-st-eol", f!.crlf === undefined ? "" : f!.crlf ? "CRLF" : "LF");
  set("pv-st-indent", !ed ? "" : ed.indent.tabs ? t("preview.status.tab") : tn("preview.status.spaces", ed.indent.size));
  set("pv-st-lang", langName(f!.lang) || t("preview.status.plain"));
  const lock = statusEl.querySelector<HTMLElement>("#pv-st-lock")!;
  lock.hidden = !f!.readonly;
  lock.title = f!.readonly ?? "";
}

/** 标签名：未保存时关闭槽显示圆点、只读时名字后加锁；diff 标签为文件名 + 标记 */
function updateTitle(tab: Tab) {
  if (tab.view) {
    tab.nameEl.textContent = tab.view.name;
    tab.dirEl.textContent = tab.view.sub;
    tab.el.title = tab.view.tip;
    return;
  }
  if (tab.diff) {
    const d = tab.diff.doc;
    tab.nameEl.textContent = d.name;
    tab.el.querySelector(".pv-tab-tag")!.textContent = d.tag;
    tab.el.title = d.tip;
    return;
  }
  tab.el.classList.toggle("dirty", !!tab.editor?.dirty());
  tab.el.classList.toggle("readonly", !!tab.file!.readonly);
  tab.nameEl.textContent = baseName(tab.file!.path);
  tab.el.title = tab.file!.path;
}

function dropEditor(tab: Tab) {
  if (!tab.editor) return;
  tab.editor.view.destroy();
  tab.editor = undefined;
  if (tab === cur) editorEl.replaceChildren();
}

/** 打开 diff 标签：同 key 已打开则换成新的 DiffDoc（重新读取）并切过去 */
function showDiff(d: DiffDoc) {
  let tab = tabs.find((x) => x.diff?.doc.key === d.key);
  if (!tab) tab = addTab({ diff: { doc: d, gone: false, seq: 0 } });
  const st = tab.diff!;
  const v = d.version?.(store.get());
  st.doc = d;
  st.ver = v;
  st.gone = !!d.version && v === undefined;
  st.data = undefined;
  st.seq++;
  switchTo(tab, false);
  void renderDiff(tab, 0);
}

/** 渲染 diff 标签（仅当前标签）：没有读过时先读取；keep 为刷新时保留旧内容直到新内容到达（滚动位置不变） */
async function renderDiff(tab: Tab, scroll = 0, keep = false) {
  tab.scroll = scroll;
  updateTitle(tab);
  if (cur !== tab) return;
  const st = tab.diff!;
  docEl.classList.remove("plain");
  docEl.classList.add("diffdoc");
  editorEl.replaceChildren();
  setMode(false);
  if (st.gone) {
    docEl.replaceChildren(note(t("changes.diffGone")));
    return;
  }
  if (!st.data) {
    if (!keep) docEl.replaceChildren(note(t("git.loadingDiff")));
    const seq = ++st.seq;
    const d = st.doc;
    try {
      const data = await d.load();
      if (seq !== st.seq) return;
      st.data = data;
    } catch (e) {
      if (seq !== st.seq || cur !== tab) return;
      const pre = note(typeof e === "string" ? e : String(e), "pre");
      pre.classList.add("err");
      docEl.replaceChildren(pre);
      return;
    }
    if (cur !== tab) return;
  }
  docEl.replaceChildren(diffEl(st.data.text, st.data.truncated, undefined, st.doc.path));
  bodyEl.scrollTop = tab.scroll;
}

/** store.changes 更新：未提交 diff 标签的版本变了则重新读取（当前标签就地刷新、保持滚动位置），已无变更则显示空状态 */
function refreshDiffs(state: AppState) {
  for (const tab of tabs) {
    const st = tab.diff;
    if (!st?.doc.version) continue;
    const v = st.doc.version(state);
    if (v === null) continue;
    if (v === undefined) {
      if (st.gone) continue;
      st.gone = true;
    } else {
      if (v === st.ver && !st.gone) continue;
      st.gone = false;
      st.ver = v;
    }
    st.data = undefined;
    st.seq++;
    if (tab === cur) void renderDiff(tab, bodyEl.scrollTop, true);
  }
}

/** 工作区 key 刚查完：当前标签静默重读、内容变了才重绘（保持滚动）；后台标签丢掉已读内容，切回时重读 */
function pollDiffs(key: string) {
  for (const tab of tabs) {
    const st = tab.diff;
    if (!st?.doc.version || st.doc.ws !== key || st.gone || !st.data) continue;
    if (tab !== cur) {
      st.data = undefined;
      continue;
    }
    if (st.polling) continue;
    st.polling = true;
    const seq = st.seq;
    void st.doc
      .load()
      .then((data) => {
        const old = st.data;
        if (seq !== st.seq || st.gone || !old || (data.text === old.text && data.truncated === old.truncated)) return;
        st.data = data;
        if (cur === tab) void renderDiff(tab, bodyEl.scrollTop, true);
      })
      .catch(() => {})
      .finally(() => (st.polling = false));
  }
}

function note(text: string, tag: "div" | "pre" = "div") {
  const e = document.createElement(tag);
  e.className = "cp-note";
  e.textContent = text;
  return e;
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
