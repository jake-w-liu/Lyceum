// DOM_DELTA_LINE uses the scroller's line height. The CSS initial medium
// font size is the fallback for a WebView without a measured layout.
const DEFAULT_LINE_PX = 16;

export function lineHeightPx(element: Element): number {
  const style = getComputedStyle(element);
  return Number.parseFloat(style.lineHeight) || Number.parseFloat(style.fontSize) || DEFAULT_LINE_PX;
}

export function wheelPixels(
  delta: number,
  mode: number,
  element: HTMLElement,
  pageSize: number,
): number {
  if (mode === WheelEvent.DOM_DELTA_LINE) return delta * lineHeightPx(element);
  if (mode === WheelEvent.DOM_DELTA_PAGE) return delta * pageSize;
  return delta;
}
