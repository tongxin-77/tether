// Go to File（IDEA 风格）：Ctrl+Shift+N 或双击 Shift 打开浮层，按文件名模糊匹配当前会话所在工作区的文件（daemon 遍历，遵守 .gitignore），
// ↑↓ 选择、回车打开；输入 `名字:行[:列]` 打开后跳到该行。浮层用 div（keymap 在有 dialog[open] 时不处理按键）
import { t } from "../i18n";
import { previewKind } from "../preview-utils";
import type { SearchClient } from "../search-client";
import { type FileHit, createDoubleShift, joinRel, parseGoto } from "../search-utils";
import { type Component, type Ctx, html } from "../ui/component";
import { restoreFocus } from "../ui/focus";
import { activeSession } from "../ui/store";
import { workspaceOf } from "../workspace";

/** 请求的结果数与显示的条数 */
const REQUEST_MAX = 100;
const SHOW_MAX = 50;
const DEBOUNCE = 60;

export interface GotoFile extends Component {
  open(): void;
}

export function createGotoFile(ctx: Ctx, search: SearchClient): GotoFile {
  const { store, actions, keymap } = ctx;
  const el = html(`<div id="goto-file" class="search-pop" hidden>
      <input id="gf-input" spellcheck="false" autocomplete="off" data-i18n-placeholder="goto.placeholder" />
      <div id="gf-note" class="sp-note" hidden></div>
      <div id="gf-list" class="sp-list" role="listbox"></div>
    </div>`);
  const input = el.querySelector<HTMLInputElement>("#gf-input")!;
  const note = el.querySelector<HTMLElement>("#gf-note")!;
  const list = el.querySelector<HTMLElement>("#gf-list")!;
  let items: FileHit[] = [];
  let sel = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** 本次打开时的会话与工作区根 */
  let target: { id: number; root: string } | undefined;
  /** 查找代数：输入变化（含清空）后旧请求的结果作废 */
  let qgen = 0;
  /** 打开前的焦点，关闭时还原 */
  let prevFocus: Element | null = null;
  const esc = keymap.esc(() => close());

  function open() {
    const s = activeSession(store.get());
    if (el.hidden) prevFocus = document.activeElement;
    el.hidden = false;
    esc(true);
    items = [];
    render();
    if (!s) target = undefined;
    else if (s.host !== null) target = undefined;
    else target = { id: s.id, root: workspaceOf(s, store.get().roots).dir };
    input.disabled = !target;
    setNote(!s ? t("search.noSession") : !target ? t("search.remoteUnsupported") : "");
    input.focus();
    input.select();
    if (target && input.value.trim()) query();
  }

  function close() {
    if (el.hidden) return;
    el.hidden = true;
    esc(false);
    clearTimeout(timer);
    qgen++;
    restoreFocus(prevFocus, actions);
    prevFocus = null;
  }

  function setNote(text: string) {
    note.textContent = text;
    note.hidden = !text;
  }

  async function query() {
    const tg = target;
    const my = ++qgen;
    const { path } = parseGoto(input.value);
    if (!tg || !path) {
      items = [];
      setNote(tg ? "" : note.textContent ?? "");
      return render();
    }
    const r = await search.files(tg.id, tg.root, path, REQUEST_MAX);
    if (!r || el.hidden || target !== tg || my !== qgen) return;
    items = r.files.slice(0, SHOW_MAX);
    sel = 0;
    setNote(r.error ?? (!r.files.length ? t("goto.none") : r.total > items.length ? t("goto.more", { n: r.total, m: items.length }) : ""));
    render();
  }

  /** 文件名加粗、目录灰色，命中字符高亮 */
  function render() {
    list.replaceChildren(
      ...items.map((h, i) => {
        const row = document.createElement("div");
        row.className = "sp-item gf-item";
        row.classList.toggle("sel", i === sel);
        row.setAttribute("role", "option");
        const cut = h.path.lastIndexOf("/") + 1;
        const hit = new Set(h.positions);
        const part = (from: number, to: number, cls: string) => {
          const span = document.createElement("span");
          span.className = cls;
          for (let k = from; k < to; ) {
            const on = hit.has(k);
            let e = k + 1;
            while (e < to && hit.has(e) === on) e++;
            const text = h.path.slice(k, e);
            span.append(on ? Object.assign(document.createElement("mark"), { textContent: text }) : text);
            k = e;
          }
          return span;
        };
        row.append(part(cut, h.path.length, "gf-name"), part(0, Math.max(0, cut - 1), "gf-dir"));
        row.addEventListener("mousemove", () => i !== sel && ((sel = i), mark()));
        row.addEventListener("click", () => ((sel = i), openSel()));
        return row;
      }),
    );
  }

  function mark() {
    [...list.children].forEach((r, i) => r.classList.toggle("sel", i === sel));
    list.children[sel]?.scrollIntoView({ block: "nearest" });
  }

  function move(d: number) {
    if (!items.length) return;
    sel = Math.max(0, Math.min(items.length - 1, sel + d));
    mark();
  }

  /** 应用内能打开的类型（或指定了行号）在预览中打开并定位，其余交给默认程序 */
  function openSel() {
    const h = items[sel];
    const s = activeSession(store.get());
    if (!h || !target || s?.id !== target.id) return;
    const { line, col } = parseGoto(input.value);
    const path = joinRel(target.root, h.path);
    close();
    if (line || previewKind(path)) actions.previewFile(s, path, line ? { line, col } : undefined);
    else actions.openPath(s, path);
  }

  input.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(query, DEBOUNCE);
  });
  input.addEventListener("keydown", (ev) => {
    const k = ev.key;
    if (k === "ArrowDown" || k === "ArrowUp" || k === "PageDown" || k === "PageUp") {
      ev.preventDefault();
      move(k === "ArrowDown" ? 1 : k === "ArrowUp" ? -1 : k === "PageDown" ? 10 : -10);
    } else if (k === "Enter") {
      ev.preventDefault();
      openSel();
    }
  });
  // 点在浮层外关闭
  document.addEventListener("pointerdown", (ev) => !el.hidden && !el.contains(ev.target as Node) && close(), true);

  // 双击 Shift：只检测不拦截（单独的 Shift 不会发给终端）；有模态对话框或浮层已开时不触发
  const shift = createDoubleShift();
  window.addEventListener("keydown", (ev) => shift.keydown(ev), true);
  window.addEventListener("keyup", (ev) => {
    if (shift.keyup(ev) && el.hidden && !document.querySelector("dialog[open]")) open();
  }, true);
  window.addEventListener("pointerdown", () => shift.reset(), true);
  window.addEventListener("blur", () => shift.reset());

  let unbind: (() => void) | undefined;
  return {
    el,
    mount() {
      unbind = keymap.bind("Ctrl+Shift+N", open);
    },
    unmount: () => unbind?.(),
    open,
  };
}
