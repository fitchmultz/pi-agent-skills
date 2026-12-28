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
  const buffer = term.buffer.active;
  const rows = term.rows ?? 0;
  const cols = term.cols ?? 0;
  const viewportStart =
    typeof buffer.viewportY === "number" && Number.isFinite(buffer.viewportY) ? buffer.viewportY : buffer.baseY;
  const lines = Array.from({ length: rows }, (_, row) => {
    const line = buffer.getLine(viewportStart + row);
    return line ? line.translateToString(true) : "";
  });
  return {
    ok: true,
    title: document.title,
    url: location.href,
    cols,
    rows,
    viewportStart,
    baseY: buffer.baseY,
    cursor: { x: buffer.cursorX, y: buffer.cursorY, absoluteY: buffer.baseY + buffer.cursorY },
    nonEmptyRows: lines.filter((line) => line.trim().length > 0).length,
    text: lines.join("\n"),
  };
})();
