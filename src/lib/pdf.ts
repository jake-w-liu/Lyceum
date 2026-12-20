// Pure zoom/page helpers for the PDF preview.

export const ZOOM_MIN = 0.25;
export const ZOOM_MAX = 5;
// Toolbar actions use reciprocal 25% steps. A conventional 100 CSS pixel
// wheel notch changes the scale by exactly one toolbar step.
const ZOOM_STEP = 1.25;
const WHEEL_PIXELS_PER_STEP = 100;

export function clampZoom(z: number): number {
  if (Number.isNaN(z)) return 1; // 100% until a valid scale is available.
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z));
}

export function zoomIn(z: number): number {
  return clampZoom(z * ZOOM_STEP);
}

export function zoomOut(z: number): number {
  return clampZoom(z / ZOOM_STEP);
}

export function zoomFromWheel(z: number, deltaY: number): number {
  if (deltaY === 0 || !Number.isFinite(deltaY)) return clampZoom(z);
  return clampZoom(z * ZOOM_STEP ** (-deltaY / WHEEL_PIXELS_PER_STEP));
}

export function clampPage(page: number, total: number): number {
  if (!Number.isFinite(total) || total < 1 || Number.isNaN(page)) return 1;
  return Math.min(Math.floor(total), Math.max(1, Math.round(page)));
}

/**
 * Cap on a page canvas's total pixels (like pdf.js's `maxCanvasPixels`).
 * Beyond this, huge pages at high zoom on HiDPI displays cost hundreds of MB
 * of RGBA and can exceed WebKit's canvas size limits (rendering blank).
 */
// A single physical RGBA surface can use at most 128 MiB.
const MAX_CANVAS_BYTES = 128 * 1024 * 1024;
export const MAX_CANVAS_PIXELS = MAX_CANVAS_BYTES / 4;

/**
 * Largest single canvas side (in device pixels) WebKit will reliably paint.
 * The area cap alone allows a very elongated page (small area, huge one side)
 * to exceed this, so a per-side cap is applied as well.
 */
export const MAX_CANVAS_SIDE = 16384;

/** Reduce device scale to fit both the total area and each canvas side.
 * CSS dimensions remain unchanged so page links still align at extreme zoom.
 */
export function capOutputScale(
  width: number,
  height: number,
  outputScale: number,
  maxPixels = MAX_CANVAS_PIXELS,
  maxSide = MAX_CANVAS_SIDE,
): number {
  const area = width * height;
  if (area <= 0) return outputScale;
  const areaScale =
    area * outputScale * outputScale <= maxPixels
      ? outputScale
      : Math.sqrt(maxPixels / area);
  const longest = Math.max(width, height);
  const sideScale = longest > 0 ? maxSide / longest : areaScale;
  return Math.min(areaScale, sideScale);
}
