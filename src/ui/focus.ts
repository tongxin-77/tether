// 浮层 / 面板关闭后的焦点还原：打开前的元素仍在文档中且可见则还给它；
// 否则给主区域的当前标签（文档 / diff 标签在前台时终端是 visibility:hidden，聚焦终端没有效果）

/** 元素仍在文档中、可见（含 visibility / content-visibility）且不是 body */
export function canRefocus(e: Element | null): e is HTMLElement {
  if (!(e instanceof HTMLElement) || !e.isConnected || e === document.body) return false;
  return typeof e.checkVisibility === "function" ? e.checkVisibility({ visibilityProperty: true, contentVisibilityAuto: true }) : e.getClientRects().length > 0;
}

/** 还原焦点：prev 可用则聚焦它，没聚焦上则交给 focusMain（当前文档 / diff 标签，终端标签时为终端） */
export function restoreFocus(prev: Element | null, actions: { focusMain(): void }) {
  if (canRefocus(prev)) {
    prev.focus({ preventScroll: true });
    if (document.activeElement === prev) return;
  }
  actions.focusMain();
}
