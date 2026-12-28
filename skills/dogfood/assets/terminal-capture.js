(() => {
  /**
   * @typedef {{
   *   translateToString: (trimRight?: boolean) => string,
   * }} XtermBufferLine
   */
  /**
   * @typedef {{
   *   viewportY?: number,
   *   baseY: number,
   *   cursorX: number,
   *   cursorY: number,
   *   getLine: (y: number) => XtermBufferLine | undefined,
   * }} XtermBuffer
   */
  /**
   * @typedef {{
   *   rows?: number,
   *   cols?: number,
   *   buffer?: { active?: XtermBuffer },
   *   element?: { children?: ArrayLike<Element> } | null,
   * }} XtermTerminal
   */
  /**
   * @typedef {Window & typeof globalThis & { term?: XtermTerminal }} TerminalWindow
   */
  /** @type {TerminalWindow} */
  const termWindow = window;
  const term = termWindow.term;
  if (!term?.buffer?.active) {
    return {
      ok: false,
      error: "xterm.js terminal not found at window.term",
      title: document.title,
      url: location.href,
    };
  }
  const reconnectPattern = /Press\s+(?:⏎|↵|Enter)\s+to\s+Reconnect/i;
  /** @param {Element} element */
  const hasReconnectOwnText = (element) =>
    Array.from(element.childNodes).some((node) => node.nodeType === 3 && reconnectPattern.test(node.textContent ?? ""));
  /** @param {Element} element */
  const isVisibleReconnectElement = (element) => {
    if (!hasReconnectOwnText(element)) {
      return false;
    }
    const style = getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden" || Number.parseFloat(style.opacity) === 0) {
      return false;
    }
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const reconnectOverlayVisible = () => {
    const children = term.element?.children;
    if (!children) {
      return false;
    }
    for (const element of Array.from(children)) {
      if (isVisibleReconnectElement(element)) {
        return true;
      }
    }
    return false;
  };
  if (reconnectOverlayVisible()) {
    return {
      ok: false,
      stale: true,
      error: "ttyd reconnect overlay is visible; terminal buffer is stale",
      title: document.title,
      url: location.href,
    };
  }
  const buffer = term.buffer.active;
  const rows = term.rows ?? 0;
  const cols = term.cols ?? 0;
  const viewportStart =
    typeof buffer.viewportY === "number" && Number.isFinite(buffer.viewportY) ? buffer.viewportY : buffer.baseY;
  const lines = Array.from({ length: rows }, (_, row) => {
    const line = buffer.getLine(viewportStart + row);
    return line ? line.translateToString(true) : "";
  });
  const absoluteY = buffer.baseY + buffer.cursorY;
  const cursorY = absoluteY - viewportStart;
  return {
    ok: true,
    title: document.title,
    url: location.href,
    cols,
    rows,
    viewportStart,
    baseY: buffer.baseY,
    cursor: {
      x: buffer.cursorX,
      y: cursorY,
      absoluteY,
      visible: cursorY >= 0 && cursorY < rows,
    },
    nonEmptyRows: lines.filter((line) => line.trim().length > 0).length,
    text: lines.join("\n"),
  };
})();
