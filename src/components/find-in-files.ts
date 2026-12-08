// Find in Files（IDEA 风格）：Ctrl+Shift+F 打开浮动面板，在当前会话所在工作区（或指定目录 / 文件）中搜索文件内容。
// 大小写 Alt+C、整词 Alt+W、正则 Alt+X（只在面板内生效，终端里照常透传）；文件掩码如 `*.ts, !*.test.ts`；
// 结果按文件分组流式出现，新的输入覆盖旧请求；↑↓ 选择、回车 / 单击打开并定位到行。不做替换
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { fmtNum, onLocaleChange, t } from "../i18n";
import type { SearchClient, SearchDone } from "../search-client";
import { type FileMatches, type SearchQuery, type SelKey, escapeRegex, insertSorted, joinRel, moveSel, parseMask, relTo, revealOf, searchRoot, segments, selAt, selIndex } from "../search-utils";
import { restoreFocus } from "../ui/focus";
import { type Component, type Ctx, html } from "../ui/component";
import { activeSession, shallow } from "../ui/store";
import { workspaceOf } from "../workspace";

const FLAGS_KEY = "tether.find.flags";
const MASKS_KEY = "tether.find.masks";
const MASK_HISTORY = 10;
const DEBOUNCE = 250;
/** 结果上限（daemon 同样钳到此值） */
const MAX_RESULTS = 2000;
/** 编辑器选区预填查询的长度上限 */
const PREFILL_MAX = 200;

type Scope = { path: string; isDir: boolean } | undefined;

export interface FindInFiles extends Component {
  /** 打开；scope 给出时范围限定为该目录 / 文件 */
  openFind(scope?: Scope): void;
}

const readJson = <T,>(key: string, fallback: T): T => {
  try {
    return { ...fallback, ...JSON.parse(localStorage.getItem(key) ?? "null") } as T;
  } catch {
    return fallback;
  }
};
const writeJson = (key: string, v: unknown) => {
  try {
    localStorage.setItem(key, JSON.stringify(v));
  } catch {}
};

export function createFindInFiles(ctx: Ctx, search: SearchClient): FindInFiles {
  const { store, actions, keymap } = ctx;
  const el = html(`<div id="find-files" class="search-pop" hidden>
      <div class="ff-row">
        <input id="ff-query" spellcheck="false" autocomplete="off" data-i18n-placeholder="find.placeholder" />
        <button type="button" class="ff-tog" id="ff-cs" data-i18n-title="find.matchCase">Cc</button>
        <button type="button" class="ff-tog" id="ff-ww" data-i18n-title="find.wholeWord">W</button>
        <button type="button" class="ff-tog" id="ff-re" data-i18n-title="find.regex">.*</button>
        <button type="button" class="ff-close" id="ff-close" data-i18n-title="common.close">×</button>
      </div>
      <div class="ff-row ff-opts">
        <label class="ff-check"><input type="checkbox" id="ff-mask-on" /><span data-i18n="find.mask"></span></label>
        <input id="ff-mask" list="ff-mask-hist" spellcheck="false" autocomplete="off" data-i18n-placeholder="find.maskPlaceholder" />
        <datalist id="ff-mask-hist"></datalist>
        <select id="ff-scope">
          <option value="ws" data-i18n="find.scopeWorkspace"></option>
          <option value="path" data-i18n="find.scopeDir"></option>
        </select>
        <span id="ff-scope-path"></span>
        <button type="button" id="ff-browse" data-i18n="find.browse"></button>
      </div>
      <div class="ff-status"><span id="ff-summary"></span><button type="button" id="ff-cancel" data-i18n="common.cancel" hidden></button></div>
      <div id="ff-results" class="sp-list" role="listbox"></div>
    </div>`);
  const $ = <T extends HTMLElement = HTMLElement>(id: string) => el.querySelector<T>(`#${id}`)!;
  const queryIn = $<HTMLInputElement>("ff-query");
  const maskOn = $<HTMLInputElement>("ff-mask-on");
  const maskIn = $<HTMLInputElement>("ff-mask");
  const scopeSel = $<HTMLSelectElement>("ff-scope");
  const scopePath = $("ff-scope-path");
  const summary = $("ff-summary");
  const cancelBtn = $<HTMLButtonElement>("ff-cancel");
  const results = $("ff-results");
  const toggles = { cs: $("ff-cs"), ww: $("ff-ww"), re: $("ff-re") };

  const flags = readJson(FLAGS_KEY, { cs: false, ww: false, re: false, maskOn: false, mask: "" });
  let masks: string[] = (() => {
    try {
      const v = JSON.parse(localStorage.getItem(MASKS_KEY) ?? "[]");
      return Array.isArray(v) ? v.filter((x) => typeof x === "string").slice(0, MASK_HISTORY) : [];
    } catch {
      return [];
    }
  })();
  maskOn.checked = flags.maskOn;
  maskIn.value = flags.mask;
  /** 搜索范围（目录 / 文件，绝对路径）；undefined 为整个工作区 */
  let scope: Scope;
  /** 本次搜索的会话与工作区根 */
  let target: { id: number; root: string } | undefined;
  let groups: FileMatches[] = [];
  /** 选中的结果：按文件与行列记（结果流式插入时下标会变） */
  let sel: SelKey | undefined;
  /** 本次搜索结果的相对路径基准（范围在工作区外时为该目录） */
  let runRoot = "";
  /** 搜索代数：清空结果 / 换目标后旧请求的回调作废 */
  let gen = 0;
  /** 打开前的焦点，关闭时还原 */
  let prevFocus: Element | null = null;
  let lastQuery: SearchQuery | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let renderQueued = false;
  let running = false;
  let doneMsg: SearchDone | undefined;
  const esc = keymap.esc(() => close());

  function saveFlags() {
    writeJson(FLAGS_KEY, { ...flags, maskOn: maskOn.checked, mask: maskIn.value });
  }

  function renderToggles() {
    toggles.cs.classList.toggle("on", flags.cs);
    toggles.ww.classList.toggle("on", flags.ww);
    toggles.re.classList.toggle("on", flags.re);
  }

  function renderScope() {
    scopeSel.value = scope ? "path" : "ws";
    const opt = scopeSel.options[1];
    opt.textContent = t(scope && !scope.isDir ? "find.scopeFile" : "find.scopeDir");
    // 工作区内显示相对路径，工作区外 relTo 原样返回完整路径
    scopePath.textContent = scope ? relTo(target?.root ?? "", scope.path) || "." : "";
    scopePath.title = scope?.path ?? target?.root ?? "";
  }

  function renderMasks() {
    $("ff-mask-hist").replaceChildren(...masks.map((m) => new Option(m)));
  }

  /** 按当前会话更新搜索目标；换了会话或工作区时取消在途搜索、旧结果与范围作废，返回是否换了 */
  function retarget(): boolean {
    const s = activeSession(store.get());
    const tg = s && s.host === null ? { id: s.id, root: workspaceOf(s, store.get().roots).dir } : undefined;
    const changed = tg?.id !== target?.id || tg?.root !== target?.root;
    if (changed) {
      stop();
      scope = undefined;
      clearResults();
    }
    target = tg;
    queryIn.disabled = !target;
    if (!s) setSummary(t("search.noSession"));
    else if (!target) setSummary(t("search.remoteUnsupported"));
    return changed;
  }

  function openFind(sc?: Scope) {
    const wasOpen = !el.hidden;
    if (!wasOpen) prevFocus = document.activeElement;
    el.hidden = false;
    esc(true);
    const changed = retarget();
    if (sc) scope = sc;
    renderToggles();
    renderScope();
    renderMasks();
    queryIn.focus();
    queryIn.select();
    if (target && (sc || !wasOpen || changed)) schedule(0);
  }

  /** 取消在途搜索 */
  function stop() {
    clearTimeout(timer);
    if (running) search.cancel();
    running = false;
    cancelBtn.hidden = true;
  }

  function close() {
    if (el.hidden) return;
    el.hidden = true;
    esc(false);
    stop();
    restoreFocus(prevFocus, actions);
    prevFocus = null;
  }

  function setSummary(text: string, error = false) {
    summary.textContent = text;
    summary.classList.toggle("error", error);
  }

  function clearResults() {
    gen++;
    groups = [];
    sel = undefined;
    doneMsg = undefined;
    results.replaceChildren();
    setSummary("");
  }

  function schedule(delay = DEBOUNCE) {
    clearTimeout(timer);
    timer = setTimeout(run, delay);
  }

  function currentQuery(): SearchQuery {
    const { include, exclude } = maskOn.checked ? parseMask(maskIn.value) : { include: [], exclude: [] };
    return { query: queryIn.value, isRegex: flags.re, caseSensitive: flags.cs, wholeWord: flags.ww, include, exclude, maxResults: MAX_RESULTS };
  }

  function run() {
    const tg = target;
    if (!tg || el.hidden) return;
    const q = currentQuery();
    if (!q.query) {
      if (running) search.cancel();
      running = false;
      cancelBtn.hidden = true;
      clearResults();
      return;
    }
    clearResults();
    const my = gen;
    lastQuery = q;
    runRoot = searchRoot(tg.root, scope);
    running = true;
    cancelBtn.hidden = false;
    setSummary(t("find.searching"));
    search.text(
      tg.id,
      runRoot,
      scope?.path ?? null,
      q,
      (files) => {
        if (my !== gen) return;
        for (const f of files) insertSorted(groups, f);
        queueRender();
      },
      (m) => {
        if (my !== gen) return;
        running = false;
        cancelBtn.hidden = true;
        doneMsg = m;
        if (!m.error && maskOn.checked && maskIn.value.trim()) rememberMask(maskIn.value.trim());
        queueRender();
      },
    );
  }

  function rememberMask(m: string) {
    masks = [m, ...masks.filter((x) => x !== m)].slice(0, MASK_HISTORY);
    writeJson(MASKS_KEY, masks);
    renderMasks();
  }

  function queueRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => {
      renderQueued = false;
      render();
    });
  }

  function renderStatus() {
    const m = doneMsg;
    const total = groups.reduce((n, g) => n + g.matches.length, 0);
    if (!m) return running && setSummary(t("find.searching") + (total ? ` ${fmtNum(total)}` : ""));
    if (m.error) return setSummary(m.error, true);
    if (m.cancelled) return setSummary(t("find.cancelled"));
    if (!m.matches) return setSummary(t("find.none"));
    const text = t("find.summary", { matches: fmtNum(m.matches), files: fmtNum(m.files), ms: fmtNum(m.elapsedMs) });
    setSummary(m.truncated ? `${text} · ${t("find.truncated", { n: fmtNum(MAX_RESULTS) })}` : text);
  }

  /** 结果整体重绘（最多 2000 行）；选中项保持在同一文件同一行 */
  function render() {
    renderStatus();
    if (!selIndex(groups, sel)) sel = selAt(groups, 0, 0);
    const at = selIndex(groups, sel);
    const frag = document.createDocumentFragment();
    groups.forEach((g, gi) => {
      const head = document.createElement("div");
      head.className = "ff-file";
      const name = document.createElement("span");
      name.textContent = g.path;
      const n = document.createElement("small");
      n.textContent = fmtNum(g.matches.length);
      head.append(name, n);
      frag.append(head);
      g.matches.forEach((m, mi) => {
        const row = document.createElement("div");
        row.className = "sp-item ff-line";
        row.setAttribute("role", "option");
        row.dataset.g = String(gi);
        row.dataset.m = String(mi);
        if (at?.g === gi && at.m === mi) row.classList.add("sel");
        const ln = document.createElement("span");
        ln.className = "ff-ln";
        ln.textContent = String(m.line);
        const text = document.createElement("span");
        text.className = "ff-text";
        for (const seg of segments(m.text, m.ranges)) text.append(seg.hit ? Object.assign(document.createElement("mark"), { textContent: seg.text }) : seg.text);
        row.append(ln, text);
        frag.append(row);
      });
    });
    results.replaceChildren(frag);
  }

  function rowOf(s: { g: number; m: number }) {
    return results.querySelector<HTMLElement>(`.ff-line[data-g="${s.g}"][data-m="${s.m}"]`);
  }

  function markSel() {
    for (const r of results.querySelectorAll(".ff-line.sel")) r.classList.remove("sel");
    const at = selIndex(groups, sel);
    const r = at && rowOf(at);
    r?.classList.add("sel");
    r?.scrollIntoView({ block: "nearest" });
  }

  /** 跨文件组移动选中项（跳过组头）；d 为行数，PageUp / PageDown 为 ±10 */
  function move(d: number) {
    const next = moveSel(groups, sel, d);
    if (!next) return;
    sel = next;
    markSel();
  }

  function openSel() {
    const s = activeSession(store.get());
    const tg = target;
    const at = selIndex(groups, sel);
    const m = at && groups[at.g].matches[at.m];
    if (!at || !m || !tg || s?.id !== tg.id) return;
    const path = joinRel(runRoot, groups[at.g].path);
    close();
    actions.previewFile(s, path, revealOf(m, lastQuery));
  }

  function toggle(k: "cs" | "ww" | "re") {
    flags[k] = !flags[k];
    renderToggles();
    saveFlags();
    schedule(0);
  }

  async function browse() {
    if (!target) return;
    const dir = await openDialog({ directory: true, defaultPath: scope?.path ?? target.root });
    if (typeof dir !== "string") return renderScope();
    scope = { path: dir, isDir: true };
    renderScope();
    schedule(0);
  }

  queryIn.addEventListener("input", () => schedule());
  maskIn.addEventListener("input", () => {
    saveFlags();
    if (maskOn.checked) schedule();
  });
  maskIn.addEventListener("change", () => {
    if (maskIn.value.trim() && !maskOn.checked) maskOn.checked = true;
    saveFlags();
    schedule(0);
  });
  maskOn.addEventListener("change", () => {
    saveFlags();
    schedule(0);
  });
  for (const k of ["cs", "ww", "re"] as const) toggles[k].addEventListener("click", () => toggle(k));
  scopeSel.addEventListener("change", () => {
    if (scopeSel.value === "ws") {
      scope = undefined;
      renderScope();
      schedule(0);
    } else void browse();
  });
  $("ff-browse").addEventListener("click", () => void browse());
  $("ff-close").addEventListener("click", close);
  cancelBtn.addEventListener("click", () => {
    search.cancel();
    running = false;
    cancelBtn.hidden = true;
    doneMsg = { type: "searchDone", reqId: 0, files: 0, matches: 0, truncated: false, cancelled: true, error: null, elapsedMs: 0 };
    renderStatus();
  });
  results.addEventListener("click", (ev) => {
    const row = (ev.target as Element).closest<HTMLElement>(".ff-line");
    if (!row) return;
    sel = selAt(groups, Number(row.dataset.g), Number(row.dataset.m));
    openSel();
  });
  // 面板内的按键：Alt+C / W / X 切换选项（只在面板内，不登记到全局 keymap，终端里照常透传给 readline 等）；↑↓ 等选择结果、回车打开
  el.addEventListener("keydown", (ev) => {
    if (ev.altKey && !ev.ctrlKey && !ev.shiftKey && !ev.metaKey) {
      const k = ({ KeyC: "cs", KeyW: "ww", KeyX: "re" } as const)[ev.code as "KeyC" | "KeyW" | "KeyX"];
      if (k) {
        ev.preventDefault();
        toggle(k);
      }
      return;
    }
    if (ev.target !== queryIn || ev.ctrlKey || ev.altKey || ev.metaKey) return;
    const d = { ArrowDown: 1, ArrowUp: -1, PageDown: 10, PageUp: -10 }[ev.key as "ArrowDown"];
    if (d) {
      ev.preventDefault();
      move(d);
    } else if (ev.key === "Enter") {
      ev.preventDefault();
      openSel();
    }
  });
  // 面板开着时切换会话 / 工作区：跟随到新会话（远程会话则提示），查询非空时在新工作区重新搜
  store.select(
    (st) => [st.activeId, st.roots],
    () => {
      if (el.hidden || !retarget()) return;
      renderScope();
      if (target) schedule(0);
    },
    shallow,
  );
  onLocaleChange(() => {
    renderScope();
    if (!el.hidden) renderStatus();
  });

  /** Ctrl+Shift+F：文件树中选中一项时范围设为该项；编辑器有单行选区时预填查询；否则保留上次的查询 */
  function onShortcut() {
    // 面板中再按：只聚焦并全选查询
    if (!el.hidden && el.contains(document.activeElement)) {
      queryIn.focus();
      return queryIn.select();
    }
    const sc = actions.filesTarget();
    if (sc) return openFind(sc);
    const text = actions.editorSelection()?.text;
    const q = text && flags.re ? escapeRegex(text) : text;
    if (q && q.length <= PREFILL_MAX && !/[\r\n]/.test(q) && q !== queryIn.value) {
      queryIn.value = q;
      openFind();
      return schedule(0);
    }
    openFind();
  }

  let unbind: (() => void) | undefined;
  return {
    el,
    mount() {
      unbind = keymap.bind("Ctrl+Shift+F", onShortcut);
    },
    unmount: () => unbind?.(),
    openFind,
  };
}
