import type { PageViewport } from "pdfjs-dist/types/src/display/page_viewport";
import { clampZoom } from "./pdf";

/** Coordinates are in displayed page pixels at scale 1, including the crop,
 * UserUnit and intrinsic rotation. Scale them once, after zoom has committed. */
export interface PdfDestination {
  left: number;
  top: number;
  center: "vertical" | "both" | null;
  zoom: number | null;
}

export function pdfDestination(
  viewport: Pick<
    PageViewport,
    | "width"
    | "height"
    | "rotation"
    | "convertToViewportPoint"
    | "convertToPdfPoint"
  >,
  dest: unknown[],
  availableWidth: number,
  availableHeight: number,
): PdfDestination {
  const result: PdfDestination = { left: 0, top: 0, center: null, zoom: null };
  const command = (dest[1] as { name?: string } | null)?.name;
  const number = (i: number) => {
    const n = dest[i];
    return typeof n === "number" && Number.isFinite(n) ? n : null;
  };
  const scale = (n: number | null) =>
    n !== null && n > 0 && Number.isFinite(n) ? clampZoom(n) : null;
  const widthScale = availableWidth / viewport.width;
  const heightScale = availableHeight / viewport.height;

  switch (command) {
    case "Fit":
    case "FitB":
      result.zoom = scale(Math.min(widthScale, heightScale));
      break;
    case "FitR": {
      const x1 = number(2),
        y1 = number(3),
        x2 = number(4),
        y2 = number(5);
      if (x1 === null || y1 === null || x2 === null || y2 === null) break;
      const a = viewport.convertToViewportPoint(x1, y1);
      const b = viewport.convertToViewportPoint(x2, y2);
      const width = Math.abs(a[0] - b[0]);
      const height = Math.abs(a[1] - b[1]);
      if (!width || !height) break;
      result.zoom = scale(
        Math.min(availableWidth / width, availableHeight / height),
      );
      result.left = (a[0] + b[0]) / 2;
      result.top = (a[1] + b[1]) / 2;
      result.center = "both";
      break;
    }
    case "XYZ":
    case "FitH":
    case "FitBH":
    case "FitV":
    case "FitBV": {
      const horizontal = command === "FitH" || command === "FitBH";
      const vertical = command === "FitV" || command === "FitBV";
      result.zoom = scale(
        horizontal ? widthScale : vertical ? heightScale : number(4),
      );
      // Unspecified axes start at the displayed top-left. The PDF coordinates
      // of that corner depend on the crop origin and rotation.
      const x = horizontal ? null : number(2);
      const y = vertical ? null : number(horizontal ? 2 : 3);
      if (x === null && y === null) break;
      const origin =
        x === null || y === null ? viewport.convertToPdfPoint(0, 0) : [];
      [result.left, result.top] = viewport.convertToViewportPoint(
        x ?? origin[0],
        y ?? origin[1],
      );
      const rotated = viewport.rotation % 180 !== 0;
      if ((rotated ? x : y) !== null) result.center = "vertical";
      break;
    }
  }
  result.left = Math.max(0, Math.min(viewport.width, result.left));
  result.top = Math.max(0, Math.min(viewport.height, result.top));
  return result;
}
