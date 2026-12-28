// 侧边文件树：显示当前激活会话的目录树（本地磁盘 / 远程 SFTP 由 daemon 按会话区分），右键菜单操作，拖入上传
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { homeDir } from "@tauri-apps/api/path";
import { open } from "@tauri-apps/plugin-dialog";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import type { OpenFile } from "./preview";
import { editBlock, editorLang, previewKind } from "./preview-utils";
import { icon } from "./icons";
import { clampFilesWidth } from "./term-utils";
import { claudeMentions } from "./claude-paths";
import { resolveInput } from "./fs-path";
import type { SessionInfo } from "./protocol";
import type { Reveal } from "./search-utils";
import { type Component, type Ctx, html } from "./ui/component";
import { ask, type MenuItem, showMenu } from "./ui/dialogs";
import { overlay } from "./ui/layout";
import { type AppState, type Store, activeSession, shallow } from "./ui/store";
import { type ChangeNode, type FileMark, changeTree, dirCounts, mapChanges, markOf, relUnder } from "./file-changes";
import { fileBadgeHtml } from "./file-icon";
import type { GitSource } from "./git-source";
import { groupSessions } from "./workspace";
// 本文件中 t 多为目录树（Tree）变量，词条函数以 tr 引入
import { type MessageKey, fmtDateTime, fmtNum, onLocaleChange, t as tr, tn } from "./i18n";

// 与 proto crate 的文件树协议保持一致
export interface FsEntry {
  name: string;
  isDir: boolean;
  isLink: boolean;
  size: number;
  mtime: number;
}

export type FsServerMsg =
  | { type: "fsEntries"; reqId: number; path: string; entries: FsEntry[] }
  | ({ type: "fsContent"; reqId: number; path: string } & FsText)
  /** fsWrite 的结果：conflict 时文件已被外部修改、未写入 */
  | { type: "fsSaved"; reqId: number; conflict: boolean; mtime: number; size: number }
  | { type: "fsResult"; reqId: number; error: string | null }
  | { type: "transfer"; reqId: number; name: string; done: number; total: number };

export type FsClientMsg =
  | { type: "fsList" | "fsMkdir" | "fsCreateFile" | "fsDelete" | "fsRead"; reqId: number; sessionId: number; path: string }
  | { type: "fsOpen"; reqId: number; sessionId: number; path: string; mode: OpenMode }
  | { type: "fsRename"; reqId: number; sessionId: number; from: string; to: string }
  /** 写回文本（按原编码与换行），mtime / size 与读取时不一致则回 fsSaved conflict，force 跳过比对 */
  | ({ type: "fsWrite"; reqId: number; sessionId: number; path: string; text: string; encoding: TextEncoding; force: boolean } & Omit<FsText, "text" | "encoding">)
  | { type: "upload"; reqId: number; sessionId: number; localPaths: string[]; destDir: string }
  | { type: "download"; reqId: number; sessionId: number; paths: string[]; localDir: string }
  | { type: "fsCopy"; reqId: number; sessionId: number; source: FsSource; items: CopyItem[]; destDir: string }
  /** SSH 会话所属连接的文件树以 root 浏览（sudo 启动 sftp-server）/ 恢复普通身份，回 fsResult */
  | { type: "fsRoot"; reqId: number; sessionId: number; enabled: boolean };

type TextEncoding = "utf8" | "utf8Bom" | "utf16Le" | "utf16Be" | "ansi";
/** 读取的文本：encoding 为 null 表示有非法字节被替换（不可写回）；crlf 为原文件换行风格；mtime / size 供写回时检测外部修改 */
interface FsText {
  text: string;
  encoding: TextEncoding | null;
  crlf: boolean;
  mtime: number;
  size: number;
}

/** 复制源位置：本地，或按主机 id（源会话关闭后，主机可连接即可粘贴） */
type FsSource = { kind: "local" } | { kind: "remote"; hostId: string };
/** keepBoth：目标已有同名项时改名为 `name (1).ext`… */
type CopyItem = { path: string; keepBoth: boolean };

/** 文件树用到的会话字段（与 SessionInfo 结构兼容） */
interface FsSession {
  id: number;
  cwd: string;
  host: string | null;
  hostId?: string;
  /** 文件树正以 root 浏览（按 SSH 连接，同一连接的会话一致） */
  fsRoot?: boolean;
}

/** default：系统默认程序；browser：默认浏览器 */
type OpenMode = "default" | "browser";

type NewTarget = { kind: "local"; cwd: string } | { kind: "remote"; hostId: string; cwd?: string };

interface Deps {
  send: (msg: FsClientMsg) => void;
  /** 当前激活会话 */
  active: () => FsSession | undefined;
  newSession: (target: NewTarget) => void;
  /** 向当前激活会话粘贴文字（不回车） */
  paste: (text: string) => void;
  /** 拖放落在文件树之外（CSS 像素坐标） */
  dropElsewhere: (x: number, y: number, paths: string[]) => void;
  /** 在应用内预览 / 编辑 */
  openPreview: (f: OpenFile, edit?: boolean) => void;
  /** 打开 Find in Files，范围限定为该目录 / 文件 */
  findIn: (scope: { path: string; isDir: boolean }) => void;
}

export interface FilesPanel extends Component {
  /** 激活会话变化时调用（同一会话重复调用不重绘） */
  show(): void;
  /** 会话关闭后丢弃其浏览状态 */
  forget(id: number): void;
  /** 终端提示符变为 root：文件树未提权时显示“同步提权”提示，不自动切换 */
  suggestRoot(id: number): void;
  /** 终端输出中的文件路径链接（失败静默） */
  openPath(s: SessionInfo, path: string): void;
  /** 在应用内预览文本文件（s 须为当前会话；未知类型按文本）；reveal 为打开后定位 */
  preview(s: SessionInfo, path: string, reveal?: Reveal): void;
  /** 文件树获得焦点且只选中一项时的该项（Ctrl+Shift+F 的搜索范围）；远程会话为 undefined */
  searchTarget(): { path: string; isDir: boolean } | undefined;
  /** daemon 的文件树消息 */
  onMessage(m: FsServerMsg): void;
  /** 文件栏当前浏览目录：仅本地会话，盘符列表除外 */
  dir(): string | undefined;
}

/** 每个会话各自的浏览状态 */
interface Tree {
  /** 当前浏览目录；初始为会话启动目录，本地空串表示盘符列表 */
  root: string;
  expanded: Set<string>;
  /** 目录内容，字符串为读取失败的错误信息 */
  cache: Map<string, FsEntry[] | string>;
  loading: Set<string>;
  /** 展开失败、按文件处理的远程符号链接 */
  notDir: Set<string>;
  /** 选中项（Ctrl 单击增减、Shift 单击同一目录内连选）；anchor 为最近单击的项，作连选起点与 Ctrl+V 目标 */
  selected: Set<string>;
  anchor?: string;
  /** 「只看变更」时收起的目录（默认全部展开；未跟踪的整个目录仍按 expanded，默认收起） */
  collapsed: Set<string>;
  /** 缓存内容对应的身份（是否 root）；身份变化时清空缓存重新读取 */
  asRoot?: boolean;
}

/** 文件树内部剪贴板：按位置 + 绝对路径记录；seq 为复制时的系统剪贴板序号，之后系统剪贴板有新的资源管理器文件则优先粘贴它们 */
interface Clip {
  source: FsSource;
  paths: string[];
  seq: number;
}

type Reply = { entries?: FsEntry[]; path?: string; file?: FsText; saved?: { conflict: boolean; mtime: number; size: number }; error?: string | null };
type Conflict = "overwrite" | "skip" | "keep";

/** 当前目录所在仓库的变更：key 为工作区 key，marks / counts 见 file-changes.ts */
interface GitView {
  key: string;
  marks: Map<string, FileMark>;
  counts: Map<string, number>;
}

const STORE_KEY = "tether.files.open";
const WIDTH_KEY = "tether.files.width";
const ONLY_KEY = "tether.files.onlyChanges";
const FOLDER_SVG = icon("folder", "fs-icon");
const FOLDER_OPEN_SVG = icon("folder-open", "fs-icon");
const ARROW_SVG = icon("chevron-right");

let panel: HTMLElement;
let gitSrc: GitSource;
let conflictDlg: HTMLDialogElement;
/** 在本组件的元素（文件栏、同名冲突对话框）中按 id 查找 */
const $ = <T extends HTMLElement = HTMLElement>(id: string) => (panel.querySelector<T>(`#${id}`) ?? conflictDlg.querySelector<T>(`#${id}`))!;
let treeEl: HTMLElement;
let pathEl: HTMLElement;
let pathInput: HTMLInputElement;
let upBtn: HTMLButtonElement;
let toggleBtn: HTMLButtonElement;
let transfersEl: HTMLElement;
let rootBtn: HTMLButtonElement;
let rootTag: HTMLElement;
let rootBanner: HTMLElement;
let rootHint: HTMLElement;

const trees = new Map<number, Tree>();
const waiting = new Map<number, (r: Reply) => void>();
const transfers = new Map<number, HTMLElement>();
let deps: Deps;
/** 多个窗口共用一条 daemon 连接、回复广播给所有窗口：各窗口的 reqId 起点随机错开，避免误认别的窗口的回复 */
let reqSeq = Math.floor(Math.random() * 2 ** 40);
let opened = true;
/** 上次渲染的会话，切换会话时才整体重绘 */
let shownId: number | undefined;
/** 上次渲染时该会话是否以 root 浏览，变化时也重绘 */
let shownRoot = false;
/** 终端已变为 root、待显示“同步提权”提示的会话 */
const rootHints = new Set<number>();
/** 提权 / 恢复请求进行中（可能在等 sudo 密码输入） */
let rootPending = false;
let dropEl: HTMLElement | undefined;
let clip: Clip | undefined;
let store: Store<AppState>;
let onlyBtn: HTMLButtonElement;
/** 「只看变更」开关 */
let onlyChanges = false;
/** 上次渲染时当前目录的变更（右键「查看变更」用） */
let git: GitView | undefined;

export function createFiles(ctx: Ctx, git: GitSource): FilesPanel {
  gitSrc = git;
  panel = html(`    <aside id="files">
      <!-- 左缘拖动调整文件栏宽度 -->
      <div id="fs-resize"></div>
      <section class="tree-panel">
        <div id="files-head">
          <svg class="i fs-head-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 10a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1h-2.5a1 1 0 0 1-.8-.4l-.9-1.2A1 1 0 0 0 15 3h-2a1 1 0 0 0-1 1v5a1 1 0 0 0 1 1Z"/><path d="M20 21a1 1 0 0 0 1-1v-3a1 1 0 0 0-1-1h-2.9a1 1 0 0 1-.88-.55l-.42-.85a1 1 0 0 0-.92-.6H13a1 1 0 0 0-1 1v5a1 1 0 0 0 1 1Z"/><path d="M3 5a2 2 0 0 0 2 2h3"/><path d="M3 3v13a2 2 0 0 0 2 2h3"/></svg>
          <span id="fs-title" data-i18n="files.title"></span>
          <span id="fs-root-tag" hidden>root</span>
          <button id="fs-root" class="fs-btn" hidden></button>
          <button id="fs-only" class="fs-btn">${icon("file-diff")}</button>
          <button id="fs-up" class="fs-btn" data-i18n-title="files.up"><svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 7-7 7 7"/><path d="M12 19V5"/></svg></button>
          <button id="fs-refresh" class="fs-btn" data-i18n-title="common.refresh"><svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/></svg></button>
          <button id="fs-toggle" class="fs-btn"></button>
        </div>
        <div id="fs-path"></div>
        <input id="fs-path-input" hidden spellcheck="false" autocomplete="off" />
        <!-- SSH 会话“以 root 浏览”时的警示，与终端已是 root 时的提权提示（files.ts 控制显示） -->
        <div id="fs-root-banner" hidden data-i18n="files.rootBanner"></div>
        <div id="fs-root-hint" hidden><span data-i18n="files.rootHint"></span><button type="button" id="fs-root-hint-ok" class="pill-primary" data-i18n="files.rootHintOk"></button><button type="button" id="fs-root-hint-no" data-i18n="files.rootHintNo"></button></div>
        <div id="fs-tree" tabindex="0"></div>
        <div id="fs-transfers"></div>
      </section>
    </aside>`);
  conflictDlg = html(`    <dialog id="fs-conflict">
      <form method="dialog">
        <p id="fs-c-msg"></p>
        <p id="fs-c-hint" class="hint"></p>
        <label class="check" id="fs-c-all-row"><input type="checkbox" id="fs-c-all" /><span id="fs-c-all-text"></span></label>
        <div class="actions">
          <button value="keep" autofocus data-i18n="files.conflict.keep"></button>
          <button value="skip" data-i18n="files.conflict.skip"></button>
          <button value="overwrite" data-i18n="common.overwrite"></button>
        </div>
      </form>
    </dialog>`);
  treeEl = $("fs-tree");
  pathEl = $("fs-path");
  pathInput = $("fs-path-input");
  upBtn = $("fs-up");
  toggleBtn = $("fs-toggle");
  transfersEl = $("fs-transfers");
  rootBtn = $("fs-root");
  rootTag = $("fs-root-tag");
  rootBanner = $("fs-root-banner");
  rootHint = $("fs-root-hint");
  onlyBtn = $("fs-only");
  store = ctx.store;
  const { actions } = ctx;
  deps = {
    send: ctx.send,
    active: () => activeSession(ctx.store.get()),
    newSession: (target) => actions.createAt(target),
    paste: actions.paste,
    dropElsewhere: actions.dropOnTerminal,
    openPreview: (f, edit) => void actions.openPreview(f, edit),
    findIn: actions.findIn,
  };
  try {
    opened = localStorage.getItem(STORE_KEY) !== "0";
    onlyChanges = localStorage.getItem(ONLY_KEY) === "1";
  } catch {}
  applyOpened();
  initResize();
  onLocaleChange(applyOpened);
  // 变更数据随 changes-refresher 更新（不另外轮询）
  store.select((st) => [st.changes, st.roots], render, shallow);

  onlyBtn.addEventListener("click", () => {
    onlyChanges = !onlyChanges;
    try {
      localStorage.setItem(ONLY_KEY, onlyChanges ? "1" : "0");
    } catch {}
    render();
  });

  toggleBtn.addEventListener("click", () => {
    opened = !opened;
    try {
      localStorage.setItem(STORE_KEY, opened ? "1" : "0");
    } catch {}
    applyOpened();
  });
  upBtn.addEventListener("click", () => {
    const s = deps.active();
    if (!s) return;
    const up = parentOf(s, tree(s).root);
    if (up !== null) enter(s, up);
  });
  initPathEdit();
  $("fs-refresh").addEventListener("click", () => {
    const s = deps.active();
    if (s) refreshAll(s);
  });
  rootBtn.innerHTML = icon("shield");
  rootBtn.addEventListener("click", () => {
    const s = deps.active();
    if (s) setRoot(s, !s.fsRoot);
  });
  $("fs-root-hint-ok").addEventListener("click", () => {
    const s = deps.active();
    if (s) setRoot(s, true);
  });
  $("fs-root-hint-no").addEventListener("click", () => {
    const s = deps.active();
    if (s) rootHints.delete(s.id);
    render();
  });

  treeEl.addEventListener("click", (ev) => {
    const s = deps.active();
    const row = rowOf(ev.target);
    if (!s || !row) return;
    const t = tree(s);
    const path = row.dataset.path!;
    // 双击按第二次 click 判定：每次 click 都会 render() 重建行，第二次按下落在新节点上，浏览器不再派发 dblclick
    // 文件夹不响应双击（两次单击照常展开 / 收起），进入文件夹用 Enter 或右键菜单
    if (ev.detail === 2 && !ev.ctrlKey && !ev.shiftKey && !row.dataset.dir) {
      if (row.dataset.gone) return;
      else if (previewKind(path)) preview(s, path);
      else openFile(s, path);
      return;
    }
    if (ev.ctrlKey) {
      if (!t.selected.delete(path)) t.selected.add(path);
      t.anchor = path;
    } else if (ev.shiftKey && t.anchor) selectRange(s, t, t.anchor, path);
    else {
      select(t, path);
      if (row.dataset.dir) {
        const set = row.dataset.chain ? t.collapsed : t.expanded;
        if (!set.delete(path)) set.add(path);
      }
    }
    render();
  });
  // 复制 / 粘贴快捷键只在文件树获得焦点时生效，终端的 Ctrl+C / Ctrl+V 不受影响
  treeEl.addEventListener("keydown", (ev) => {
    // Enter：进入选中的文件夹
    if (ev.key === "Enter" && !ev.ctrlKey && !ev.shiftKey && !ev.altKey && !ev.metaKey) {
      const s = deps.active();
      const dir = s && selectedDir(tree(s));
      if (s && dir !== undefined) {
        ev.preventDefault();
        enter(s, dir);
      }
      return;
    }
    if (!ev.ctrlKey || ev.shiftKey || ev.altKey || ev.metaKey || (ev.code !== "KeyC" && ev.code !== "KeyV")) return;
    ev.preventDefault();
    const s = deps.active();
    if (!s) return;
    const t = tree(s);
    if (ev.code === "KeyC") copySelection(s, t);
    else paste(s, dirFor(s, t, rowFor(t.anchor)));
  });
  panel.addEventListener("contextmenu", async (ev) => {
    ev.preventDefault();
    const s = deps.active();
    if (!s || !treeEl.contains(ev.target as Node)) return;
    const row = rowOf(ev.target);
    const t = tree(s);
    // 右键已选中的项保留多选，否则只选中该项
    if (row && !t.selected.has(row.dataset.path!)) {
      select(t, row.dataset.path!);
      render();
    }
    const pasteCount = (await pasteSource())?.paths.length ?? 0;
    showMenu(ev.clientX, ev.clientY, menuItems(s, t, row, pasteCount));
  });

  // 从资源管理器拖入：坐标为相对 webview 的物理像素，需按 devicePixelRatio 换算为 CSS 像素；落在文件树上为上传，其余交给 dropElsewhere
  getCurrentWebview().onDragDropEvent(({ payload: p }) => {
    if (p.type === "leave") return highlight(undefined);
    const [x, y] = [p.position.x / devicePixelRatio, p.position.y / devicePixelRatio];
    const target = dropTarget(x, y);
    if (p.type !== "drop") return highlight(target?.el);
    highlight(undefined);
    if (!p.paths.length) return;
    if (target) upload(target.s, target.dir, p.paths);
    else deps.dropElsewhere(x, y, p.paths);
  });
  return {
    el: panel,
    mount: () => overlay().append(conflictDlg),
    unmount: () => conflictDlg.remove(),
    show: showFiles,
    forget: forgetFiles,
    suggestRoot,
    openPath: openPathQuiet,
    preview: (s, path, reveal) => void preview(s, path, undefined, undefined, reveal),
    searchTarget,
    onMessage: onFsMessage,
    dir: filesDir,
  };
}

/** daemon 的文件树消息 */
function onFsMessage(m: FsServerMsg) {
  if (m.type === "transfer") return showTransfer(m);
  const done = waiting.get(m.reqId);
  if (!done) return;
  waiting.delete(m.reqId);
  transfers.get(m.reqId)?.remove();
  transfers.delete(m.reqId);
  if (m.type === "fsEntries") done({ entries: m.entries, path: m.path });
  else if (m.type === "fsContent") done({ file: m });
  else if (m.type === "fsSaved") done({ saved: m });
  else done({ error: m.error });
}

/** 激活会话变化时调用（同一会话重复调用不重绘） */
function showFiles() {
  const s = deps.active();
  if (s?.id === shownId && !!s?.fsRoot === shownRoot) return;
  shownId = s?.id;
  shownRoot = !!s?.fsRoot;
  render();
}

/** 终端提示符变为 root（main.ts 检测）：文件树未提权时显示“同步提权”提示，不自动切换 */
function suggestRoot(id: number) {
  rootHints.add(id);
  if (deps.active()?.id === id) render();
}

/** 文件栏当前浏览目录：仅本地会话，盘符列表除外 */
function filesDir(): string | undefined {
  const s = deps.active();
  if (!s || isRemote(s)) return undefined;
  return tree(s).root || undefined;
}

/** 文件树获得焦点且只选中一项时的该项（仅本地会话） */
function searchTarget(): { path: string; isDir: boolean } | undefined {
  const s = deps.active();
  if (!s || isRemote(s) || !treeEl.contains(document.activeElement)) return undefined;
  const t = tree(s);
  if (t.selected.size !== 1 || t.anchor === undefined || !t.selected.has(t.anchor)) return undefined;
  const row = rowFor(t.anchor);
  if (!row || row.dataset.gone) return undefined;
  return { path: t.anchor, isDir: !!row.dataset.dir };
}

/** 会话关闭后丢弃其浏览状态 */
function forgetFiles(id: number) {
  trees.delete(id);
  rootHints.delete(id);
}

/** 拖动左缘调整文件栏宽度，记住上次宽度 */
function initResize() {
  const handle = $("fs-resize");
  const apply = (w: number) => {
    const px = clampFilesWidth(w, window.innerWidth);
    panel.style.setProperty("--files-w", `${px}px`);
    return px;
  };
  try {
    const saved = Number(localStorage.getItem(WIDTH_KEY));
    if (saved) apply(saved);
  } catch {}
  handle.addEventListener("pointerdown", (ev) => {
    ev.preventDefault();
    handle.setPointerCapture(ev.pointerId);
    const startX = ev.clientX;
    const startW = panel.offsetWidth;
    let w = startW;
    const move = (e: PointerEvent) => (w = apply(startW + startX - e.clientX));
    const up = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      handle.removeEventListener("pointercancel", up);
      try {
        localStorage.setItem(WIDTH_KEY, String(w));
      } catch {}
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
    handle.addEventListener("pointercancel", up);
  });
}

function applyOpened() {
  panel.classList.toggle("collapsed", !opened);
  toggleBtn.innerHTML = icon(opened ? "panel-right-close" : "panel-right-open");
  toggleBtn.title = opened ? tr("files.collapse") : tr("files.expand");
  if (opened) render();
}

function tree(s: FsSession): Tree {
  let t = trees.get(s.id);
  if (!t) {
    t = { root: s.cwd, expanded: new Set(), cache: new Map(), loading: new Set(), notDir: new Set(), selected: new Set(), collapsed: new Set() };
    trees.set(s.id, t);
  }
  return t;
}

// ---------------- 路径：远程一律 `/`，本地 `\`；本地盘符根的上一级为空串（盘符列表） ----------------

const isRemote = (s: FsSession) => s.host !== null;

function join(s: FsSession, dir: string, name: string) {
  if (dir === "") return name;
  const sep = isRemote(s) ? "/" : "\\";
  return dir.endsWith(sep) ? dir + name : dir + sep + name;
}

function parentOf(s: FsSession, p: string): string | null {
  if (isRemote(s)) {
    const t = p.replace(/\/+$/, "");
    if (!t) return null;
    const i = t.lastIndexOf("/");
    return i <= 0 ? "/" : t.slice(0, i);
  }
  if (p === "") return null;
  if (/^[A-Za-z]:\\?$/.test(p)) return "";
  const t = p.replace(/\\+$/, "");
  const i = t.lastIndexOf("\\");
  if (i < 0) return "";
  const up = t.slice(0, i);
  return /^[A-Za-z]:$/.test(up) ? up + "\\" : up;
}

const isHtml = (p: string) => /\.html?$/i.test(p);

function baseName(p: string) {
  return p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;
}

// ---------------- 请求 ----------------

const nextId = () => ++reqSeq;

function call(msg: FsClientMsg): Promise<Reply> {
  deps.send(msg);
  return new Promise((resolve) => waiting.set(msg.reqId, resolve));
}

/** 失败时提示并返回 true；action 为操作名词条 */
function failed(r: Reply, action: MessageKey) {
  if (!r.error) return false;
  alert(tr("files.failed", { action: tr(action), error: r.error }));
  return true;
}

/** 以 root 浏览 / 恢复普通身份；需要 sudo 密码时 daemon 弹窗询问，成功后由会话列表推送的 fsRoot 刷新界面 */
async function setRoot(s: FsSession, enabled: boolean) {
  if (rootPending) return;
  rootPending = true;
  render();
  const r = await call({ type: "fsRoot", reqId: nextId(), sessionId: s.id, enabled });
  rootPending = false;
  if (!failed(r, enabled ? "files.action.rootOn" : "files.action.rootOff")) rootHints.delete(s.id);
  render();
}

async function load(s: FsSession, t: Tree, dir: string, link = false) {
  if (t.loading.has(dir)) return;
  t.loading.add(dir);
  const r = await call({ type: "fsList", reqId: nextId(), sessionId: s.id, path: dir });
  t.loading.delete(dir);
  if (r.entries) t.cache.set(dir, r.entries);
  else if (link) {
    // 远程符号链接按目录列出失败：当作文件
    t.notDir.add(dir);
    t.expanded.delete(dir);
  } else t.cache.set(dir, r.error ?? tr("files.readFailed"));
  if (deps.active()?.id === s.id) render();
}

/** 重新读取某目录（仅当它正显示在树中） */
function refreshDir(s: FsSession, t: Tree, dir: string) {
  if (dir === t.root || t.expanded.has(dir)) load(s, t, dir);
  else t.cache.delete(dir);
}

function refreshAll(s: FsSession) {
  const t = tree(s);
  for (const dir of [...t.cache.keys()]) if (dir !== t.root && !t.expanded.has(dir)) t.cache.delete(dir);
  t.notDir.clear();
  for (const dir of [t.root, ...t.expanded]) load(s, t, dir);
}

function enter(s: FsSession, dir: string) {
  const t = tree(s);
  t.root = dir;
  t.selected.clear();
  t.anchor = undefined;
  render();
}

function select(t: Tree, path: string) {
  t.selected = new Set([path]);
  t.anchor = path;
}

/** 只选中了一个（显示中的）文件夹时返回其路径 */
function selectedDir(t: Tree) {
  return t.selected.size === 1 && rowFor(t.anchor)?.dataset.dir ? t.anchor : undefined;
}

/** 地址栏：单击进入编辑（预填当前显示的路径），Enter 跳转，Esc / 失焦取消 */
function initPathEdit() {
  const close = () => {
    pathInput.hidden = true;
    pathEl.hidden = false;
  };
  pathEl.addEventListener("click", () => {
    const s = deps.active();
    if (!s) return;
    pathInput.value = selectedDir(tree(s)) ?? tree(s).root;
    pathEl.hidden = true;
    pathInput.hidden = false;
    pathInput.focus();
    pathInput.select();
  });
  pathInput.addEventListener("keydown", (ev) => {
    if (ev.key !== "Enter" && ev.key !== "Escape") return;
    ev.preventDefault();
    const value = pathInput.value;
    close();
    treeEl.focus();
    const s = deps.active();
    if (ev.key === "Enter" && s) goTo(s, value);
  });
  pathInput.addEventListener("blur", close);
}

/** 主目录：本地取系统用户目录；远程列出 `.`（SFTP 相对路径即 home，daemon 回复解析后的绝对路径）。失败返回 null */
async function homeOf(s: FsSession): Promise<string | null> {
  if (!isRemote(s)) return homeDir().catch(() => null);
  const r = await call({ type: "fsList", reqId: nextId(), sessionId: s.id, path: "." });
  return r.path?.startsWith("/") ? r.path : null;
}

/** 地址栏跳转：目录 → 进入；文件 → 进入其所在目录并选中；不存在 / 无法解析 → 提示并留在原目录 */
async function goTo(s: FsSession, input: string) {
  if (!input.trim()) return;
  const t = tree(s);
  const home = input.trim().startsWith("~") ? await homeOf(s) : null;
  const dir = resolveInput(input, t.root, home, isRemote(s));
  if (dir === null) return void alert(tr("files.failed", { action: tr("files.goTo"), error: tr("files.badPath") }));
  const r = await call({ type: "fsList", reqId: nextId(), sessionId: s.id, path: dir });
  if (r.entries) {
    t.cache.set(dir, r.entries);
    return enter(s, dir);
  }
  // 列目录失败：看是否为文件（本地不区分大小写）
  const up = parentOf(s, dir);
  const l = up === null || up === "" ? undefined : await call({ type: "fsList", reqId: nextId(), sessionId: s.id, path: up });
  const fold = (n: string) => (isRemote(s) ? n : n.toLowerCase());
  const file = l?.entries?.find((e) => !e.isDir && fold(e.name) === fold(baseName(dir)));
  if (!file || !l?.entries) return void failed(r, "files.goTo");
  t.cache.set(up!, l.entries);
  enter(s, up!);
  select(t, join(s, up!, file.name));
  render();
  rowFor(t.anchor)?.scrollIntoView({ block: "nearest" });
}

/** Shift 单击：选中同一目录列表中 from 与 to 之间的项；不在同一目录时只选中 to */
function selectRange(s: FsSession, t: Tree, from: string, to: string) {
  const dir = parentOf(s, to);
  const entries = dir === null ? undefined : t.cache.get(dir);
  if (dir === null || parentOf(s, from) !== dir || !Array.isArray(entries)) return select(t, to);
  const paths = entries.map((e) => join(s, dir, e.name));
  let [i, j] = [paths.indexOf(from), paths.indexOf(to)];
  if (i < 0 || j < 0) return select(t, to);
  if (i > j) [i, j] = [j, i];
  t.selected = new Set(paths.slice(i, j + 1));
}

// ---------------- 渲染 ----------------

function render() {
  if (!opened) return;
  const s = deps.active();
  renderRoot(s);
  onlyBtn.classList.toggle("on", onlyChanges);
  onlyBtn.setAttribute("aria-pressed", String(onlyChanges));
  onlyBtn.title = tr(onlyChanges ? "files.showAll" : "files.onlyChanges");
  if (!s) {
    pathEl.textContent = "";
    pathEl.title = "";
    upBtn.disabled = true;
    treeEl.replaceChildren(note(tr("files.noSession"), 0));
    return;
  }
  const t = tree(s);
  // 身份变化（提权 / 恢复 / 连接断开）后，原缓存的目录内容与权限不再准确
  const asRoot = !!s.fsRoot;
  if (t.asRoot !== undefined && t.asRoot !== asRoot) {
    t.cache.clear();
    t.notDir.clear();
  }
  t.asRoot = asRoot;
  upBtn.disabled = parentOf(s, t.root) === null;
  git = gitView(s, t.root);
  const scroll = treeEl.scrollTop;
  if (!onlyChanges) treeEl.replaceChildren(...rows(s, t, t.root, 0));
  else if (!git?.marks.size) treeEl.replaceChildren(note(tr(git ? "files.noChanges" : "files.notRepo"), 0));
  else treeEl.replaceChildren(...changeRows(s, t, changeTree(git.marks), 0));
  treeEl.scrollTop = scroll;
  // 地址栏：选中单个文件夹时显示该文件夹，否则显示当前浏览目录
  const shown = selectedDir(t) ?? t.root;
  pathEl.textContent = shown || tr("files.thisPc");
  pathEl.title = `${shown || tr("files.thisPc")}
${tr("files.editPath")}`;
}

/** “以 root 浏览”按钮、root 标签 / 描边 / 警示条与“同步提权”提示：仅 SSH 会话显示 */
function renderRoot(s: FsSession | undefined) {
  const remote = !!s && isRemote(s);
  const on = remote && !!s.fsRoot;
  rootBtn.hidden = !remote;
  rootBtn.disabled = rootPending;
  rootBtn.classList.toggle("on", on);
  rootBtn.title = on ? tr("files.rootOffTitle") : tr("files.rootOnTitle");
  rootTag.hidden = !on;
  rootBanner.hidden = !on;
  panel.classList.toggle("as-root", on);
  rootHint.hidden = !remote || on || !rootHints.has(s.id);
  $<HTMLButtonElement>("fs-root-hint-ok").disabled = rootPending;
}

function rows(s: FsSession, t: Tree, dir: string, depth: number): HTMLElement[] {
  const c = t.cache.get(dir);
  if (c === undefined) {
    load(s, t, dir, depth > 0 && t.expanded.has(dir) && isLinkCandidate(s, t, dir));
    return [note(tr("common.loading"), depth)];
  }
  if (typeof c === "string") return [note(c, depth, true)];
  if (!c.length) return [note(tr("files.empty"), depth)];
  const out: HTMLElement[] = [];
  for (const e of c) {
    const path = join(s, dir, e.name);
    const folder = e.isDir || (e.isLink && !t.notDir.has(path));
    const expanded = folder && t.expanded.has(path);
    const el = row(t, e, path, depth, folder, expanded);
    if (git) {
      const rel = relOf(t.root, path);
      decorate(el, markOf(git.marks, rel), git.counts.get(rel));
    }
    out.push(el);
    if (expanded) out.push(...rows(s, t, path, depth + 1));
  }
  return out;
}

/** 「只看变更」的树：变更文件与其目录链（目录默认展开，按 collapsed 收起）；删除的文件加删除线、不可预览；
 *  未跟踪的整个目录按普通目录展开（内容从文件系统读取） */
function changeRows(s: FsSession, t: Tree, nodes: ChangeNode[], depth: number): HTMLElement[] {
  const out: HTMLElement[] = [];
  for (const n of nodes) {
    const path = n.rel.split("/").reduce((d, name) => join(s, d, name), t.root);
    const chain = n.isDir && !n.mark;
    const expanded = n.isDir && (chain ? !t.collapsed.has(path) : t.expanded.has(path));
    const el = row(t, { name: n.name, isDir: n.isDir, isLink: false, size: 0, mtime: 0 }, path, depth, n.isDir, expanded);
    el.title = n.rel;
    if (chain) el.dataset.chain = "1";
    if (n.mark?.kind === "deleted") el.dataset.gone = "1";
    decorate(el, n.mark, chain ? git?.counts.get(n.rel) : undefined);
    out.push(el);
    if (expanded) out.push(...(chain ? changeRows(s, t, n.children, depth + 1) : rows(s, t, path, depth + 1)));
  }
  return out;
}

/** 当前目录所在仓库的变更：在同一位置（本地 / 同一主机）的工作区里找仓库根包含 dir 的（嵌套仓库取最深的）；不在任何仓库里为 undefined */
function gitView(s: FsSession, dir: string): GitView | undefined {
  if (dir === "") return undefined;
  const st = store.get();
  const host = s.hostId ?? s.host;
  let best: { key: string; root: string; marks: Map<string, FileMark> } | undefined;
  for (const w of groupSessions(st.sessions, st.roots)) {
    const same = s.host === null ? w.host === null : w.sessions.some((x) => x.host !== null && (x.hostId ?? x.host) === host);
    const cs = same ? st.changes.get(w.key) : undefined;
    const marks = cs && mapChanges(cs, dir);
    if (cs && marks && (!best || cs.root.length > best.root.length)) best = { key: w.key, root: cs.root, marks };
  }
  return best && { key: best.key, marks: best.marks, counts: dirCounts(best.marks) };
}

/** 树中路径相对当前目录的部分（`/` 分隔） */
function relOf(root: string, path: string) {
  return path.slice(root.length).replace(/^[\\/]/, "").replace(/\\/g, "/");
}

/** 变更标注：文件（与未跟踪的目录）名称按状态着色，含变更的目录名称按修改着色；状态与变更数写在悬停提示里 */
function decorate(el: HTMLElement, m: FileMark | undefined, count = 0) {
  if (m) {
    el.classList.add(`git-${m.kind}`);
    el.dataset.git = m.path;
    el.title += `\n${tr(`changes.kind.${m.kind}` as MessageKey)}${m.orig ? `  ${m.orig} → ${m.path}` : ""}`;
  } else if (count) {
    el.classList.add("git-dir");
    el.title += `\n${tn("files.changesIn", count)}`;
  }
}

/** 该路径是否为（未确认是目录的）远程符号链接 */
function isLinkCandidate(s: FsSession, t: Tree, path: string) {
  const up = parentOf(s, path);
  const entries = up === null ? undefined : t.cache.get(up);
  const e = Array.isArray(entries) ? entries.find((x) => join(s, up!, x.name) === path) : undefined;
  return !!e && e.isLink && !e.isDir;
}

function row(t: Tree, e: FsEntry, path: string, depth: number, folder: boolean, expanded: boolean) {
  const el = document.createElement("div");
  el.className = "fs-row";
  el.classList.toggle("selected", t.selected.has(path));
  el.classList.toggle("link", e.isLink);
  el.dataset.path = path;
  el.dataset.dir = folder ? "1" : "";
  // 每级缩进 16px（箭头 12 + 间距 4），子项箭头落在父项图标下；--d 供 CSS 画缩进参考线
  el.style.setProperty("--d", String(depth));
  el.classList.toggle("open", folder && expanded);
  // 多选时，最近单击的项（键盘光标）加细框
  el.classList.toggle("lead", t.selected.size > 1 && t.anchor === path);
  const ico = folder ? (expanded ? FOLDER_OPEN_SVG : FOLDER_SVG) : fileBadgeHtml(e.name);
  el.innerHTML = `<span class="fs-arrow">${folder ? ARROW_SVG : ""}</span>${ico}<span class="fs-name"></span>`;
  el.querySelector(".fs-name")!.textContent = e.name;
  const info = [e.name];
  if (!folder) info.push(fmtSize(e.size));
  if (e.mtime) info.push(fmtDateTime(e.mtime));
  el.title = info.join("\n");
  return el;
}

function note(text: string, depth: number, error = false) {
  const el = document.createElement("div");
  el.className = error ? "fs-note error" : "fs-note";
  el.style.paddingLeft = `${24 + depth * 16}px`;
  el.textContent = text;
  return el;
}

function rowOf(target: EventTarget | null) {
  return (target as Element | null)?.closest<HTMLElement>(".fs-row") ?? undefined;
}

/** 当前显示的某路径的行 */
function rowFor(path: string | undefined) {
  if (path === undefined) return undefined;
  return [...treeEl.querySelectorAll<HTMLElement>(".fs-row")].find((r) => r.dataset.path === path);
}

function fmtSize(n: number) {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${i ? fmtNum(n, 1) : n} ${units[i]}`;
}

// ---------------- 右键菜单 ----------------

function menuItems(s: FsSession, t: Tree, row: HTMLElement | undefined, pasteCount: number): MenuItem[] {
  const copy = (p: string): MenuItem => [tr("files.copyPath"), () => navigator.clipboard.writeText(p).catch(() => {})];
  const here = (p: string): MenuItem => [tr("files.newSessionHere"), () => newSessionAt(s, p)];
  const pasteItem: MenuItem = [pasteCount ? tn("files.pasteN", pasteCount) : tr("files.paste"), () => paste(s, dirFor(s, t, row)), !pasteCount];
  const n = t.selected.size;
  const copyItem: MenuItem = [n > 1 ? tn("files.copyN", n) : tr("files.copy"), () => copySelection(s, t)];
  const refresh = tr("common.refresh");
  const newFolder = tr("files.newFolder");
  const newFile = tr("files.newFile");
  const openDefault = tr("files.openDefault");
  // 盘符列表：只能进入 / 在盘符根新建会话
  if (t.root === "") {
    if (!row) return [[refresh, () => refreshAll(s)]];
    return [[tr("files.enterFolder"), () => enter(s, row.dataset.path!)], here(row.dataset.path!), copy(row.dataset.path!)];
  }
  // 在此目录 / 文件中查找（仅本地会话）
  const find = (path: string, isDir: boolean, sepBefore = false): MenuItem[] => {
    if (isRemote(s)) return [];
    const item: MenuItem = [tr(isDir ? "files.findInDir" : "files.findInFile"), () => deps.findIn({ path, isDir })];
    return sepBefore ? [null, item, null] : [item, null];
  };
  if (!row) {
    return [
      ...find(t.root, true),
      [newFolder, () => create(s, t, t.root, false)],
      [newFile, () => create(s, t, t.root, true)],
      null,
      pasteItem,
      null,
      here(t.root),
      null,
      copy(t.root),
      [refresh, () => refreshAll(s)],
    ];
  }
  const path = row.dataset.path!;
  const repoPath = row.dataset.git;
  const view: MenuItem[] = repoPath !== undefined && git ? [[tr("files.viewChange"), () => viewChange(git!.key, repoPath)], null] : [];
  // 已删除的文件（只看变更时列出）：只能查看变更、复制路径
  if (row.dataset.gone) return [...view, copy(path)];
  const common: MenuItem[] = [
    [n > 1 ? tn("files.sendToClaudeN", n) : tr("files.sendToClaude"), () => sendToClaude(s, t)],
    [tr("files.downloadTo"), () => download(s, path)],
    null,
    copyItem,
    pasteItem,
    null,
    [tr("files.rename"), () => rename(s, t, path)],
    [n > 1 ? tn("files.deleteN", n) : tr("common.delete"), () => (n > 1 ? removeSelection(s, t) : remove(s, t, path, !!row.dataset.dir))],
    null,
    copy(path),
  ];
  if (!row.dataset.dir) {
    const kind = previewKind(path);
    const asText: MenuItem = [tr("files.openAsText"), () => preview(s, path, "text")];
    const open: MenuItem[] =
      kind === "md"
        ? [[tr("files.preview"), () => preview(s, path)], asText, [openDefault, () => openFile(s, path)]]
        : kind === "text"
          ? [
              [tr("common.edit"), () => preview(s, path)],
              ...(isHtml(path) ? [[tr("files.openBrowser"), () => openFile(s, path, "browser")] as MenuItem] : []),
              [openDefault, () => openFile(s, path)],
            ]
          : [[tr("files.open"), () => openFile(s, path)], asText];
    return [...open, ...(view.length ? [null, ...view] : []), ...find(path, false, true), ...common];
  }
  return [
    [tr("files.enterFolder"), () => enter(s, path)],
    // 本地会话：explorer.exe 打开目录即在资源管理器中显示
    ...(isRemote(s) ? [] : [[tr("files.openInExplorer"), () => openFile(s, path)] as MenuItem]),
    null,
    ...find(path, true),
    ...view,
    [newFolder, () => create(s, t, path, false)],
    [newFile, () => create(s, t, path, true)],
    null,
    here(path),
    ...common,
    [refresh, () => refreshDir(s, t, path)],
  ];
}

// ---------------- 对话框（输入名称 / 确认删除） ----------------

/** 读名称：空或含路径分隔符时返回 null */
async function askName(message: string, initial: string) {
  const name = await ask(message, tr("common.ok"), initial);
  if (!name) return null;
  if (/[\\/]/.test(name)) {
    alert(tr("files.invalidName"));
    return null;
  }
  return name;
}

// ---------------- 操作 ----------------

async function create(s: FsSession, t: Tree, dir: string, file: boolean) {
  const name = await askName(file ? tr("files.newFile") : tr("files.newFolder"), "");
  if (!name) return;
  const path = join(s, dir, name);
  const r = await call({ type: file ? "fsCreateFile" : "fsMkdir", reqId: nextId(), sessionId: s.id, path });
  if (failed(r, file ? "files.newFile" : "files.newFolder")) return;
  if (dir !== t.root) t.expanded.add(dir);
  select(t, path);
  refreshDir(s, t, dir);
}

async function rename(s: FsSession, t: Tree, path: string) {
  const old = baseName(path);
  const name = await askName(tr("files.renameTitle", { name: old }), old);
  const dir = parentOf(s, path);
  if (!name || name === old || dir === null) return;
  const to = join(s, dir, name);
  const r = await call({ type: "fsRename", reqId: nextId(), sessionId: s.id, from: path, to });
  if (failed(r, "files.rename")) return;
  if (t.expanded.delete(path)) t.expanded.add(to);
  select(t, to);
  refreshDir(s, t, dir);
}

async function remove(s: FsSession, t: Tree, path: string, folder: boolean) {
  const name = baseName(path);
  const msg = tr(folder ? "files.confirmDeleteFolder" : "files.confirmDelete", { name });
  if ((await ask(msg, tr("common.delete"))) === null) return;
  const r = await call({ type: "fsDelete", reqId: nextId(), sessionId: s.id, path });
  if (failed(r, "common.delete")) return;
  t.expanded.delete(path);
  const dir = parentOf(s, path);
  if (dir !== null) refreshDir(s, t, dir);
}

/** 删除显示中的全部选中项（一次确认）；祖先也被选中的项随祖先删除，不单独删 */
async function removeSelection(s: FsSession, t: Tree) {
  const shown = new Set([...treeEl.querySelectorAll<HTMLElement>(".fs-row")].map((r) => r.dataset.path));
  const sel = [...t.selected].filter((p) => shown.has(p));
  const paths = sel.filter((p) => !sel.some((q) => q !== p && (p.startsWith(`${q}\\`) || p.startsWith(`${q}/`))));
  if (!paths.length) return;
  if ((await ask(tn("files.confirmDeleteN", sel.length), tr("common.delete"))) === null) return;
  const dirs = new Set<string>();
  for (const path of paths) {
    const r = await call({ type: "fsDelete", reqId: nextId(), sessionId: s.id, path });
    if (failed(r, "common.delete")) break;
    t.expanded.delete(path);
    const dir = parentOf(s, path);
    if (dir !== null) dirs.add(dir);
  }
  for (const dir of dirs) refreshDir(s, t, dir);
}

/** 本地直接用默认程序 / 默认浏览器打开；远程先下载到临时目录（显示传输进度）再打开 */
async function openFile(s: FsSession, path: string, mode: OpenMode = "default") {
  const reqId = nextId();
  if (isRemote(s)) startTransfer(reqId, tr("files.transfer.open", { name: baseName(path) }));
  failed(await call({ type: "fsOpen", reqId, sessionId: s.id, path, mode }), "files.open");
}

/** 终端输出中的文件路径链接：同 openFile，但失败（如文件不存在）静默忽略 */
function openPathQuiet(s: FsSession, path: string) {
  const reqId = nextId();
  if (isRemote(s)) startTransfer(reqId, tr("files.transfer.open", { name: baseName(path) }));
  call({ type: "fsOpen", reqId, sessionId: s.id, path, mode: "default" });
}

/** 读取文本并在应用内预览 / 编辑（kind 默认按文件类型，“以文本打开”强制 text）；读取期间已切换会话则不再显示。
 *  编码、换行、mtime 留在闭包里，保存时按原样带回 daemon，保存成功后更新 mtime / size */
async function preview(s: FsSession, path: string, kind = previewKind(path) ?? "text", edit?: boolean, reveal?: Reveal) {
  const r = await call({ type: "fsRead", reqId: nextId(), sessionId: s.id, path });
  if (failed(r, "files.open") || !r.file || deps.active()?.id !== s.id) return;
  let meta = r.file;
  deps.openPreview(
    {
      path,
      text: meta.text,
      kind,
      lang: editorLang(path),
      readonly: editBlock(meta.size, meta.encoding),
      openDefault: () => openFile(s, path),
      save: async (text, force) => {
        const { encoding, crlf, mtime, size } = meta;
        const w = await call({ type: "fsWrite", reqId: nextId(), sessionId: s.id, path, text, encoding: encoding!, crlf, mtime, size, force });
        if (w.error) return { error: w.error };
        if (w.saved?.conflict) return { conflict: true };
        meta = { ...meta, mtime: w.saved!.mtime, size: w.saved!.size };
        return {};
      },
      reload: (edit) => preview(s, path, kind, edit),
      reveal,
      encoding: meta.encoding,
      crlf: meta.crlf,
      gitDiff: () => gitDiffOf(s, path),
    },
    edit,
  );
}

/** 文件相对 HEAD 的 diff（编辑器行号栏的改动标记）：按 store 里的变更判断，没有变更为空串，不在仓库里为 undefined */
async function gitDiffOf(s: FsSession, path: string): Promise<string | undefined> {
  const dir = parentOf(s, path);
  const g = dir === null ? undefined : gitView(s, dir);
  const cs = g && store.get().changes.get(g.key);
  const rel = cs && relUnder(path, cs.root);
  if (!g || !cs || !rel) return undefined;
  // 未跟踪的目录只有目录本身一条记录（在上级目录里才能对上）
  const m = markOf(g.marks, baseName(path)) ?? cs.files.find((f) => f.kind === "untracked" && f.path.endsWith("/") && rel.startsWith(f.path));
  if (!m || m.kind === "deleted") return "";
  const untracked = m.kind === "untracked";
  const target = isRemote(s) ? { kind: "remote" as const, sessionId: s.id } : { kind: "local" as const };
  return (await gitSrc.diff(target, cs.root, untracked ? rel : m.path, untracked)).text;
}

async function download(s: FsSession, path: string) {
  const dir = await open({ directory: true, title: tr("files.downloadTo") });
  if (typeof dir !== "string") return;
  const reqId = nextId();
  startTransfer(reqId, tr("files.transfer.download", { name: baseName(path) }));
  failed(await call({ type: "download", reqId, sessionId: s.id, paths: [path], localDir: dir }), "files.download");
}

async function upload(s: FsSession, dir: string, paths: string[]) {
  const reqId = nextId();
  startTransfer(reqId, paths.length === 1 ? tr("files.transfer.upload", { name: baseName(paths[0]) }) : tn("files.transfer.uploadN", paths.length));
  const r = await call({ type: "upload", reqId, sessionId: s.id, localPaths: paths, destDir: dir });
  if (failed(r, "files.upload")) return;
  const t = tree(s);
  if (dir !== t.root) t.expanded.add(dir);
  refreshDir(s, t, dir);
}

/** 把显示中的选中项（按显示顺序）以 @ 引用粘贴到当前会话；远程会话用远程路径 */
function sendToClaude(s: FsSession, t: Tree) {
  const paths = [...treeEl.querySelectorAll<HTMLElement>(".fs-row")].map((r) => r.dataset.path!).filter((p) => t.selected.has(p));
  if (paths.length) deps.paste(claudeMentions(paths, s.cwd, isRemote(s)));
}

/** 打开该文件的 diff 标签（工作区 key + 相对仓库根的路径），经 store 交给变更面板（它持有 git 数据源） */
function viewChange(key: string, repoPath: string) {
  store.set({ changesSel: { ws: key, path: repoPath } });
}

function newSessionAt(s: FsSession, dir: string) {
  if (!isRemote(s)) return deps.newSession({ kind: "local", cwd: dir });
  if (s.hostId) deps.newSession({ kind: "remote", hostId: s.hostId, cwd: dir });
}

// ---------------- 复制 / 粘贴 ----------------

/** 复制当前显示中的选中项到内部剪贴板，同时把文件名（多项按行分隔）写入系统剪贴板，可直接粘贴到终端；盘符不能复制 */
async function copySelection(s: FsSession, t: Tree) {
  if (t.root === "" || (isRemote(s) && !s.hostId)) return;
  const shown = new Set([...treeEl.querySelectorAll<HTMLElement>(".fs-row")].map((r) => r.dataset.path));
  const paths = [...t.selected].filter((p) => shown.has(p));
  if (!paths.length) return;
  const source: FsSource = isRemote(s) ? { kind: "remote", hostId: s.hostId! } : { kind: "local" };
  await writeText(paths.map(baseName).join("\n")).catch(() => {});
  // 写入文件名后再取序号：之后系统剪贴板若再变化（如资源管理器复制文件），粘贴时以系统剪贴板为准
  const seq = await invoke<number>("clipboard_seq").catch(() => 0);
  clip = { source, paths, seq };
}

/** 待粘贴的内容：系统剪贴板中有资源管理器复制的文件，且内部剪贴板为空或其后系统剪贴板变化过 → 这些本地文件；否则内部剪贴板 */
async function pasteSource(): Promise<{ source: FsSource; paths: string[] } | undefined> {
  const [seq, files] = await invoke<[number, string[]]>("clipboard_files").catch((): [number, string[]] => [0, []]);
  if (files.length && (!clip || seq !== clip.seq)) return { source: { kind: "local" }, paths: files };
  return clip;
}

/** 源与目标会话是否在同一位置（同为本地，或同一主机） */
function sameLocation(src: FsSource, s: FsSession) {
  return src.kind === "local" ? !isRemote(s) : s.hostId === src.hostId;
}

/** 粘贴到会话 s 的目录 dir：同名项逐个询问；粘贴回源所在目录时自动“都保留” */
async function paste(s: FsSession, dir: string) {
  if (dir === "") return;
  const src = await pasteSource();
  if (!src) return;
  const listing = await call({ type: "fsList", reqId: nextId(), sessionId: s.id, path: dir });
  if (failed(listing, "files.paste")) return;
  // 本地不区分大小写
  const fold = (n: string) => (isRemote(s) ? n : n.toLowerCase());
  const existing = new Map((listing.entries ?? []).map((e) => [fold(e.name), e]));
  const same = sameLocation(src.source, s);
  const plan = src.paths.map((path) => {
    const up = same ? parentOf(s, path) : null;
    if (up !== null && fold(up) === fold(dir)) return { path, auto: true, hit: undefined };
    return { path, auto: false, hit: existing.get(fold(baseName(path))) };
  });
  let left = plan.filter((p) => p.hit).length;
  let all: Conflict | undefined;
  const items: CopyItem[] = [];
  for (const p of plan) {
    if (p.auto || !p.hit) {
      items.push({ path: p.path, keepBoth: p.auto });
      continue;
    }
    left--;
    let choice = all;
    if (!choice) {
      const r = await askConflict(baseName(p.path), p.hit.isDir, left);
      if (!r) return;
      choice = r.choice;
      if (r.all) all = choice;
    }
    if (choice !== "skip") items.push({ path: p.path, keepBoth: choice === "keep" });
  }
  if (!items.length) return;
  const reqId = nextId();
  startTransfer(reqId, items.length === 1 ? tr("files.transfer.paste", { name: baseName(items[0].path) }) : tn("files.transfer.pasteN", items.length));
  const r = await call({ type: "fsCopy", reqId, sessionId: s.id, source: src.source, items, destDir: dir });
  failed(r, "files.paste");
  // 失败时也刷新：可能已复制了一部分
  const t = tree(s);
  if (dir !== t.root) t.expanded.add(dir);
  refreshDir(s, t, dir);
}

/** 同名冲突对话框：返回选择与是否应用到其余 left 个同名项；Esc 取消整个粘贴返回 null */
function askConflict(name: string, isDir: boolean, left: number): Promise<{ choice: Conflict; all: boolean } | null> {
  $("fs-c-msg").textContent = tr(isDir ? "files.conflict.msgDir" : "files.conflict.msgFile", { name });
  $("fs-c-hint").textContent = tr(isDir ? "files.conflict.hintDir" : "files.conflict.hintFile");
  const allBox = $<HTMLInputElement>("fs-c-all");
  allBox.checked = false;
  $("fs-c-all-row").hidden = left === 0;
  $("fs-c-all-text").textContent = tn("files.conflict.all", left);
  conflictDlg.returnValue = "";
  conflictDlg.showModal();
  return new Promise((resolve) =>
    conflictDlg.addEventListener(
      "close",
      () => {
        const v = conflictDlg.returnValue;
        resolve(v === "overwrite" || v === "skip" || v === "keep" ? { choice: v, all: allBox.checked } : null);
      },
      { once: true },
    ),
  );
}

// ---------------- 拖入上传 ----------------

/** 拖入 / 粘贴的目标目录：文件夹行 → 该文件夹；文件行 → 其所在文件夹；没有行（空白处）→ 当前浏览目录 */
function dirFor(s: FsSession, t: Tree, row: HTMLElement | undefined) {
  if (!row) return t.root;
  return row.dataset.dir ? row.dataset.path! : (parentOf(s, row.dataset.path!) ?? t.root);
}

/** 鼠标所在的目标目录 */
function dropTarget(x: number, y: number) {
  const s = deps.active();
  const hit = document.elementFromPoint(x, y);
  if (!s || !opened || !hit || !treeEl.contains(hit)) return undefined;
  const t = tree(s);
  const dir = dirFor(s, t, rowOf(hit));
  // 盘符列表不能作为上传目标
  if (dir === "") return undefined;
  const el = dir === t.root ? treeEl : [...treeEl.querySelectorAll<HTMLElement>(".fs-row")].find((r) => r.dataset.path === dir);
  return { s, dir, el: el ?? treeEl };
}

function highlight(el: HTMLElement | undefined) {
  if (dropEl === el) return;
  dropEl?.classList.remove("drop");
  el?.classList.add("drop");
  dropEl = el;
}

// ---------------- 传输进度 ----------------

function startTransfer(reqId: number, label: string) {
  const el = document.createElement("div");
  el.className = "fs-transfer";
  el.innerHTML = `<div class="fs-t-line"><span class="fs-t-name"></span><span class="fs-t-pct"></span></div><div class="fs-t-bar"><i></i></div>`;
  el.querySelector(".fs-t-name")!.textContent = label;
  el.querySelector(".fs-t-pct")!.textContent = tr("files.transfer.preparing");
  el.title = label;
  transfersEl.appendChild(el);
  transfers.set(reqId, el);
}

function showTransfer(m: { reqId: number; name: string; done: number; total: number }) {
  const el = transfers.get(m.reqId);
  if (!el) return;
  if (m.name) el.querySelector(".fs-t-name")!.textContent = m.name;
  const pct = m.total ? Math.floor((m.done * 100) / m.total) : 100;
  el.querySelector(".fs-t-pct")!.textContent = `${pct}%  ${fmtSize(m.done)} / ${fmtSize(m.total)}`;
  el.querySelector<HTMLElement>(".fs-t-bar i")!.style.width = `${pct}%`;
}
