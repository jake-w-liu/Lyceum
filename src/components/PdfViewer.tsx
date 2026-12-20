// Lazy PDF.js viewer (M6): renders every page stacked in one continuously
// scrolling column. Each page draws to its own <canvas> with a text overlay,
// but only while it is near the viewport (IntersectionObserver) — pages that
// scroll far away release their bitmap so a large document doesn't hold one
// canvas per page. The toolbar pages/zooms; per-file page+zoom is persisted in
// the preview store so reopening a PDF restores roughly where it was.

import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  PDFDocumentLoadingTask,
  PDFDocumentProxy,
  PDFPageProxy,
  RefProxy,
  RenderTask,
} from "pdfjs-dist/types/src/display/api";
import type { CatalogAttachmentContent } from "pdfjs-dist/types/src/core/catalog";
import type {
  AnnotationLayer as PdfAnnotationLayer,
} from "pdfjs-dist/types/src/display/annotation_layer";
import type { PDFLinkService } from "pdfjs-dist/types/web/pdf_link_service";
import * as pdfjsLib from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

import { pdfDestination, type PdfDestination } from "../lib/pdfDestination";
import { EDIT_DEBOUNCE_MS } from "../lib/uiTiming";
import { lineHeightPx, wheelPixels } from "../lib/wheel";
import { readPreviewBytes } from "../lib/previewRead";
import { usePreviewStore, type PdfFitMode } from "../state/previewStore";
import { Icon } from "./Icon";
import {
  capOutputScale,
  clampPage,
  clampZoom,
  zoomFromWheel,
  zoomIn,
  zoomOut,
} from "../lib/pdf";
import {
  buildPageIndex,
  findMatches,
  matchRectsForPage,
  MAX_PDF_MATCHES,
  type PdfMatch,
  type PdfPageIndex,
} from "../lib/pdfSearch";
import { registerPdfTextSelection } from "../lib/pdfTextSelection";
import { readPdfTextContent } from "../lib/pdfTextContent";

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;

// pdf.js decodes some content with runtime files it fetches itself: wasm
// decoders for JBIG2/JPEG2000 images (scanned PDFs), ICC color profiles,
// non-embedded base fonts, and CID-keyed CMaps. They are served under
// /pdfjs-assets/ (see vite.config.ts) — the worker resolves them itself, so
// they must be absolute URLs that work under the tauri:// origin too.
function pdfJsAssetUrl(dir: string): string {
  return new URL(`pdfjs-assets/${dir}`, document.baseURI).href;
}

type TextLayerRender = {
  cancel: () => void;
  render: () => Promise<unknown>;
};

type WebKitGestureEvent = Event & {
  scale?: number;
};

type PdfDestArray = unknown[];

type PageJump = {
  pageNumber: number;
  requestId: number;
  destination?: PdfDestination;
};

type PageRefs = MutableRefObject<Map<number, HTMLDivElement>>;

/** A search match to paint on a page: its ordinal among that page's matches
 *  (used to re-locate it in the text layer) plus whether it's the active one. */
type PageHighlight = { occurrence: number; active: boolean };

// US Letter in PDF points (8.5 × 11 inches at 72 points per inch);
// replaced by the page's real size the moment it first renders.
const FALLBACK_SIZE = { w: 612, h: 792 };

type PageSize = { w: number; h: number };

// Match .pdf-scroll when the element has no computed layout (e.g. first paint).
const DEFAULT_SCROLL_PADDING = 12;

function fallbackVisiblePages(center: number, numPages: number): Set<number> {
  const visible = new Set<number>();
  const first = Math.max(1, center - 1);
  const last = Math.min(numPages, center + 1);
  for (let pageNumber = first; pageNumber <= last; pageNumber += 1) {
    visible.add(pageNumber);
  }
  return visible;
}

type ViewportAnchor = {
  pageNumber: number;
  scrollTop: number;
  ratioY: number;
  gapY: number;
  ratioX: number;
};

type PdfLinkHandlers = {
  getPdf: () => PDFDocumentProxy | null;
  getPage: () => number;
  getPagesCount: () => number;
  scrollToPage: (pageNumber: number) => void;
  navigation: MutableRefObject<number>;
  scrollToDestination: (
    pageNumber: number,
    destArray: PdfDestArray,
    requestId: number,
  ) => Promise<void>;
};

function scheduleFrame(cb: FrameRequestCallback): number {
  if (typeof requestAnimationFrame === "function") {
    return requestAnimationFrame(cb);
  }
  return window.setTimeout(() => cb(performance.now()), 0);
}

function cancelFrame(id: number): void {
  if (typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(id);
    return;
  }
  window.clearTimeout(id);
}

function parseCssPixels(value: string): number {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function scrollPadding(el: HTMLElement): { top: number; left: number } {
  const style = window.getComputedStyle?.(el);
  if (!style) return { top: DEFAULT_SCROLL_PADDING, left: DEFAULT_SCROLL_PADDING };
  return {
    top: parseCssPixels(style.paddingTop) || DEFAULT_SCROLL_PADDING,
    left: parseCssPixels(style.paddingLeft) || DEFAULT_SCROLL_PADDING,
  };
}

function pageOffset(
  wrap: HTMLElement,
  pageEl: HTMLElement,
): { top: number; left: number; width: number; height: number } {
  const wrapRect = wrap.getBoundingClientRect();
  const pageRect = pageEl.getBoundingClientRect();
  return {
    top: pageRect.top - wrapRect.top + wrap.scrollTop,
    left: pageRect.left - wrapRect.left + wrap.scrollLeft,
    width: pageRect.width || pageEl.offsetWidth,
    height: pageRect.height || pageEl.offsetHeight,
  };
}

function pageAtVerticalOffset(
  pageRefs: PageRefs,
  numPages: number,
  target: number,
): number | null {
  let low = 1;
  let high = numPages;
  let preceding: number | null = null;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const pageEl = pageRefs.current.get(middle);
    if (!pageEl) return null;
    const top = pageEl.offsetTop;
    const bottom = top + pageEl.offsetHeight;
    if (target < top) {
      high = middle - 1;
    } else if (target >= bottom) {
      preceding = middle;
      low = middle + 1;
    } else {
      return middle;
    }
  }

  // The target is before the first page, after the last, or in a page gap.
  // Preserve the old nearest-page behavior while inspecting at most two boxes.
  const following = low <= numPages ? low : null;
  if (preceding === null) return following;
  if (following === null) return preceding;
  const precedingTop = pageRefs.current.get(preceding)?.offsetTop;
  const followingTop = pageRefs.current.get(following)?.offsetTop;
  if (precedingTop === undefined || followingTop === undefined) return null;
  return Math.abs(target - precedingTop) <= Math.abs(target - followingTop)
    ? preceding
    : following;
}

function captureViewportAnchor(
  wrap: HTMLElement,
  pageRefs: PageRefs,
  numPages: number,
): ViewportAnchor | null {
  if (numPages < 1) return null;
  const padding = scrollPadding(wrap);
  const viewportY = wrap.scrollTop + padding.top;
  // Anchor X to the viewport's horizontal CENTER, not its left edge: a page
  // narrower than the pane is centered by auto margins, so its left edge does
  // not correspond to scrollLeft + padding. Anchoring the edge would drop
  // ratioX to 0 for every centered page and snap the content to the left on the
  // next zoom-in past the pane width, instead of keeping the centered point.
  const viewportX = wrap.scrollLeft + wrap.clientWidth / 2;
  const pageNumber = pageAtVerticalOffset(pageRefs, numPages, viewportY);
  if (pageNumber === null) return null;
  const pageEl = pageRefs.current.get(pageNumber);
  if (!pageEl) return null;
  const offset = pageOffset(wrap, pageEl);
  const height = Math.max(1, offset.height);
  const width = Math.max(1, offset.width);
  // A centered link can put the viewport edge in the gap before the
  // target page. Scale the in-page portion only. Keep the signed distance
  // through the fixed CSS gap when a late measurement repositions the page.
  const relativeY = viewportY - offset.top;
  const insideY = Math.min(height, Math.max(0, relativeY));
  return {
    pageNumber,
    scrollTop: wrap.scrollTop,
    ratioY: insideY / height,
    gapY: relativeY - insideY,
    ratioX: Math.min(1, Math.max(0, (viewportX - offset.left) / width)),
  };
}

function isPdfRefProxy(value: unknown): value is RefProxy {
  return (
    typeof value === "object" &&
    value !== null &&
    Number.isInteger((value as Partial<RefProxy>).num) &&
    Number.isInteger((value as Partial<RefProxy>).gen)
  );
}

// Only everyday web schemes may leave the app. A crafted PDF annotation can
// carry javascript:/file:/custom-handler URIs; handing those to the OS opener
// could invoke external handlers, so anything else is refused.
const ALLOWED_EXTERNAL_SCHEMES = new Set([
  "http:",
  "https:",
  "mailto:",
  "tel:",
]);

function isAllowedExternalUrl(url: string): boolean {
  try {
    return ALLOWED_EXTERNAL_SCHEMES.has(new URL(url).protocol.toLowerCase());
  } catch {
    return false;
  }
}

async function openExternalHref(href: string): Promise<void> {
  if (!isAllowedExternalUrl(href)) return;
  try {
    const { openUrl } = await import("@tauri-apps/plugin-opener");
    await openUrl(href);
  } catch {
    // In browser-only tests/dev, preventing app-shell navigation is enough.
  }
}

type LocalPdfLinkServiceContract = Omit<
  PDFLinkService,
  | "eventBus"
  | "externalLinkTarget"
  | "externalLinkRel"
  | "_ignoreDestinationZoom"
  | "baseUrl"
  | "pdfDocument"
  | "pdfViewer"
  | "pdfHistory"
>;

class LocalPdfLinkService implements LocalPdfLinkServiceContract {
  externalLinkEnabled = true;
  eventBus = null;
  externalLinkTarget = 0;
  externalLinkRel = "noopener noreferrer nofollow";
  _ignoreDestinationZoom = false;
  baseUrl: string | null = null;

  constructor(private handlers: MutableRefObject<PdfLinkHandlers>) {}

  setDocument(_pdfDocument: unknown, baseUrl: string | null = null): void {
    this.baseUrl = baseUrl;
  }

  setViewer(_pdfViewer: unknown): void {
    // Lyceum owns navigation directly rather than through PDF.js's full viewer.
  }

  setHistory(_pdfHistory: unknown): void {
    // Browser-history integration is intentionally absent in the desktop app.
  }

  get pagesCount(): number {
    return this.handlers.current.getPagesCount();
  }

  get page(): number {
    return this.handlers.current.getPage();
  }

  set page(value: number) {
    this.goToPage(value);
  }

  get rotation(): number {
    return 0;
  }

  set rotation(_value: number) {
    // Rotation is not exposed by Lyceum's compact PDF toolbar yet.
  }

  get isInPresentationMode(): boolean {
    return false;
  }

  async goToDestination(dest: string | PdfDestArray): Promise<void> {
    const pdf = this.handlers.current.getPdf();
    if (!pdf) return;
    // Claim navigation before resolving either the name or page reference.
    // Both may finish long after another link or user gesture has won.
    const { navigation } = this.handlers.current;
    const requestId = ++navigation.current;
    let explicitDest: PdfDestArray | null;
    try {
      explicitDest =
        typeof dest === "string" ? await pdf.getDestination(dest) : await dest;
    } catch (error) {
      // A corrupt name tree must not turn a link click into an unhandled
      // rejection (pdf.js logs and ignores the same failure).
      console.warn(`Unable to resolve PDF destination "${String(dest)}":`, error);
      return;
    }
    if (navigation.current !== requestId || !Array.isArray(explicitDest)) return;

    const pageNumber = await this.pageNumberFromDestination(pdf, explicitDest);
    if (!pageNumber || navigation.current !== requestId) return;
    await this.handlers.current.scrollToDestination(pageNumber, explicitDest, requestId);
  }

  goToPage(val: number | string): void {
    const pageNumber = typeof val === "number" ? val : Number.parseInt(val, 10);
    if (!Number.isInteger(pageNumber)) return;
    if (pageNumber < 1 || pageNumber > this.pagesCount) return;
    this.handlers.current.scrollToPage(pageNumber);
  }

  goToXY(
    pageNumber: number,
    x: number,
    y: number,
    _options: object = {},
  ): void {
    if (!Number.isInteger(pageNumber)) return;
    void this.goToDestination([pageNumber - 1, { name: "XYZ" }, x, y, null]);
  }

  async getAttachmentContent(id: string): Promise<CatalogAttachmentContent> {
    const pdf = this.handlers.current.getPdf();
    if (!pdf) return null;
    try {
      return await pdf.getAttachmentContent(id);
    } catch (error) {
      console.warn(`Unable to load PDF attachment ${id}:`, error);
      return null;
    }
  }

  addLinkAttributes(
    link: HTMLAnchorElement,
    url: string,
    _newWindow = false,
  ): void {
    if (!url || typeof url !== "string") return;
    if (!this.externalLinkEnabled || !isAllowedExternalUrl(url)) {
      // Keep the URI text visible in the tooltip, but never put an unsafe or
      // disabled URL in `href` where middle-click/context-menu opens could
      // bypass the guarded click path.
      link.href = "";
      link.title = `Disabled: ${url}`;
      link.onclick = (event) => {
        event.preventDefault();
        return false;
      };
      return;
    }
    link.href = url;
    link.title = url;
    link.target = "_blank";
    link.rel = "noopener noreferrer nofollow";
    link.addEventListener("click", (event) => {
      event.preventDefault();
      void openExternalHref(url);
    });
  }

  getDestinationHash(dest: string | unknown[]): string {
    if (typeof dest === "string" && dest.length > 0) {
      return this.getAnchorUrl(`#${encodeURIComponent(dest)}`);
    }
    if (Array.isArray(dest)) {
      const serialized = JSON.stringify(dest);
      if (serialized.length > 0) {
        return this.getAnchorUrl(`#${encodeURIComponent(serialized)}`);
      }
    }
    return this.getAnchorUrl("");
  }

  getAnchorUrl(hash: string): string {
    return this.baseUrl ? `${this.baseUrl}${hash}` : hash;
  }

  setHash(hash: string): void {
    const pageMatch = /(?:^|&)page=(\d+)/.exec(hash.replace(/^#/, ""));
    if (pageMatch) this.goToPage(Number.parseInt(pageMatch[1], 10));
  }

  executeNamedAction(action: string): void {
    switch (action) {
      case "FirstPage":
        this.goToPage(1);
        break;
      case "LastPage":
        this.goToPage(this.pagesCount);
        break;
      case "NextPage":
        this.goToPage(this.page + 1);
        break;
      case "PrevPage":
        this.goToPage(this.page - 1);
        break;
      default:
        break;
    }
  }

  async executeSetOCGState(_action: object): Promise<void> {
    // Optional-content-group actions are ignored in the compact viewer.
  }

  private async pageNumberFromDestination(
    pdf: PDFDocumentProxy,
    destArray: PdfDestArray,
  ): Promise<number | null> {
    const destRef = destArray[0];
    let pageNumber: number | null = null;
    if (isPdfRefProxy(destRef)) {
      try {
        pageNumber = (await pdf.getPageIndex(destRef)) + 1;
      } catch {
        pageNumber = null;
      }
    } else if (Number.isInteger(destRef)) {
      pageNumber = (destRef as number) + 1;
    }
    if (
      !pageNumber ||
      !Number.isInteger(pageNumber) ||
      pageNumber < 1 ||
      pageNumber > this.pagesCount
    ) {
      return null;
    }
    return pageNumber;
  }
}

/**
 * One page in the continuous scroll. Renders its canvas + text layer only when
 * `visible`, releasing both when it scrolls out so memory stays bounded. The
 * outer box keeps its (page-sized) dimensions either way so scroll height and
 * position are stable as pages render and release.
 */
const PdfPage = memo(function PdfPage({
  doc,
  pageNumber,
  zoom,
  visible,
  pageRefs,
  linkService,
  searchQuery,
  highlights,
  size,
  onSize,
  onRevealMatch,
}: {
  doc: PDFDocumentProxy;
  pageNumber: number;
  zoom: number;
  visible: boolean;
  pageRefs: PageRefs;
  linkService: LocalPdfLinkService;
  searchQuery: string;
  highlights: PageHighlight[] | undefined;
  size: PageSize;
  onRevealMatch: (pageNumber: number, box: HTMLElement) => void;
  onSize: (pageNumber: number, size: PageSize) => void;
}) {
  const elRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textLayerRef = useRef<HTMLDivElement | null>(null);
  const annotationLayerRef = useRef<HTMLDivElement | null>(null);
  const highlightLayerRef = useRef<HTMLDivElement | null>(null);
  const [renderError, setRenderError] = useState<string | null>(null);
  // True once this page's text layer is in the DOM, so search highlights can be
  // measured against it. Reset whenever the page re-renders or is released.
  const [textReady, setTextReady] = useState(false);

  // Register the element so the parent can observe it and scroll to it. Runs
  // before the parent's observer effect (child effects fire first), so the map
  // is populated when the observer starts.
  useLayoutEffect(() => {
    const map = pageRefs.current;
    const el = elRef.current;
    if (el) map.set(pageNumber, el);
    return () => {
      map.delete(pageNumber);
    };
  }, [pageNumber, pageRefs]);

  useEffect(() => {
    if (!visible) {
      setTextReady(false);
      // Drop any stale render error so a released (off-screen) page doesn't keep
      // a "Failed to render page N" overlay that flashes when it scrolls back.
      setRenderError(null);
      return;
    }

    let cancelled = false;
    // React detaches refs before the passive cleanup on removal. Retain the
    // actual canvas so releasing an off-screen page frees its backing store.
    const canvas = canvasRef.current;
    const reading = new AbortController();
    let renderedPage: PDFPageProxy | undefined;
    let task: RenderTask | null = null;
    let textLayer: TextLayerRender | null = null;
    let annotationLayer: PdfAnnotationLayer | null = null;
    let unregisterTextSelection: (() => void) | null = null;
    setRenderError(null);
    setTextReady(false);
    (async () => {
      try {
        const pdfPage = await doc.getPage(pageNumber);
        if (cancelled) return;
        renderedPage = pdfPage;
        const viewport = pdfPage.getViewport({ scale: zoom });
        const baseViewport = zoom === 1 ? viewport : pdfPage.getViewport({ scale: 1 });
        // One source of truth for placeholders and rendered boxes. The parent
        // can now position a jump against the measured box in the same commit.
        onSize(pageNumber, {
          w: baseViewport.width,
          h: baseViewport.height,
        });

        const textLayerElement = textLayerRef.current;
        const annotationLayerElement = annotationLayerRef.current;
        if (!canvas || !textLayerElement || !annotationLayerElement) return;
        textLayerElement.replaceChildren();
        annotationLayerElement.replaceChildren();
        // PDF.js measures DOM layers in unrotated user space. The canvas
        // viewport already includes UserUnit, but CSS needs it explicitly.
        const scale = String(zoom * (viewport.userUnit ?? 1));
        textLayerElement.style.setProperty("--scale-factor", scale);
        annotationLayerElement.style.setProperty("--scale-factor", scale);

        if (!canvas.getContext("2d")) throw new Error("Canvas unavailable");
        // Render at the device pixel ratio so pages are crisp on HiDPI/Retina
        // displays: the bitmap is sized in physical pixels (viewport × dpr) while
        // its CSS box stays in layout pixels, and the draw is scaled by transform.
        // The scale is capped (pdf.js-style maxCanvasPixels) so huge pages at
        // high zoom can't allocate a canvas WebKit refuses to paint; the CSS box
        // still reflects the requested zoom, so the page just renders softer.
        const outputScale = capOutputScale(
          viewport.width,
          viewport.height,
          window.devicePixelRatio || 1,
        );
        canvas.width = Math.max(1, Math.floor(viewport.width * outputScale));
        canvas.height = Math.max(1, Math.floor(viewport.height * outputScale));
        canvas.style.width = `${viewport.width}px`;
        canvas.style.height = `${viewport.height}px`;
        // Account for rounding each physical dimension independently.
        const sx = canvas.width / viewport.width;
        const sy = canvas.height / viewport.height;
        const transform = sx === 1 && sy === 1 ? undefined : [sx, 0, 0, sy, 0, 0];

        task = pdfPage.render({ canvas, viewport, transform });
        // Keep canvas, selection and links independent. Damaged or slow text
        // streams must not leave an otherwise readable page without links.
        const renderText = async () => {
          const textContent = await readPdfTextContent(pdfPage, {
            includeMarkedContent: true,
            disableNormalization: true,
          }, reading.signal);
          if (cancelled) return;
          textLayer = new pdfjsLib.TextLayer({
            container: textLayerElement,
            textContentSource: textContent,
            viewport,
          });
          await textLayer.render();
          if (cancelled) return;
          unregisterTextSelection = registerPdfTextSelection(textLayerElement);
          setTextReady(true);
        };
        const renderAnnotations = async () => {
          const annotations = await pdfPage.getAnnotations({ intent: "display" });
          if (cancelled) return;
          const annotationViewport = viewport.clone({ dontFlip: true });
          // PDF.js types require the full viewer's service. The adapter covers
          // the annotation-facing methods without loading that bundle.
          const options = {
            div: annotationLayerElement,
            page: pdfPage,
            viewport: annotationViewport,
            linkService: linkService as unknown as PDFLinkService,
            annotationStorage: doc.annotationStorage,
          };
          annotationLayer = new pdfjsLib.AnnotationLayer({
            ...options,
            accessibilityManager: null,
            annotationCanvasMap: null,
            annotationEditorUIManager: null,
            structTreeLayer: null,
            commentManager: null,
          });
          await annotationLayer.render({
            ...options,
            annotations,
            renderForms: true,
            enableScripting: false,
          });
        };
        await Promise.all([task.promise, renderText(), renderAnnotations()]);
      } catch (e) {
        if (!cancelled) {
          setRenderError(e instanceof Error ? e.message : String(e));
        }
      }
    })();
    return () => {
      cancelled = true;
      reading.abort();
      unregisterTextSelection?.();
      task?.cancel();
      textLayer?.cancel();
      annotationLayer?.destroy();
      if (canvas && canvas !== canvasRef.current) {
        canvas.width = canvas.height = 0;
      }
      if (canvas !== canvasRef.current) renderedPage?.cleanup();
    };
  }, [visible, doc, pageNumber, zoom, linkService, onSize]);

  // Paint search highlights over the rendered text. Rects are measured from the
  // live text layer, so this re-runs when the page renders (`textReady`), when
  // the matches change, or on zoom (which re-lays-out the text and changes the
  // page box origin). Positions are relative to the page box, hence scroll-safe.
  useEffect(() => {
    const layer = highlightLayerRef.current;
    if (!layer) return;
    layer.replaceChildren();
    const textEl = textLayerRef.current;
    const pageEl = elRef.current;
    if (!textReady || !textEl || !pageEl || !searchQuery || !highlights?.length) {
      return;
    }
    const pageRect = pageEl.getBoundingClientRect();
    let activeBox: HTMLDivElement | null = null;
    const rects = matchRectsForPage(textEl, searchQuery, highlights.length);
    const boxes = document.createDocumentFragment();
    for (const h of highlights) {
      for (const rect of rects[h.occurrence] ?? []) {
        const box = document.createElement("div");
        box.className =
          "pdf-search-highlight" +
          (h.active ? " pdf-search-highlight--active" : "");
        box.style.left = `${rect.left - pageRect.left}px`;
        box.style.top = `${rect.top - pageRect.top}px`;
        box.style.width = `${rect.width}px`;
        box.style.height = `${rect.height}px`;
        boxes.appendChild(box);
        if (h.active && !activeBox) activeBox = box;
      }
    }
    layer.appendChild(boxes);
    // Nudge the active match into view. `nearest` is a no-op when it's already
    // visible, so navigating within one screenful doesn't jolt the scroll.
    if (activeBox) onRevealMatch(pageNumber, activeBox);
  }, [textReady, searchQuery, highlights, zoom, onRevealMatch, pageNumber]);

  return (
    <div
      ref={elRef}
      data-page={pageNumber}
      className="pdf-page-layer"
      style={{ width: size.w * zoom, height: size.h * zoom }}
    >
      {visible && (
        <>
          <canvas ref={canvasRef} className="pdf-canvas" />
          <div
            ref={textLayerRef}
            className="pdf-text-layer textLayer"
            aria-label={`Page ${pageNumber} text`}
          />
          <div
            ref={annotationLayerRef}
            className="pdf-annotation-layer annotationLayer"
            aria-label={`Page ${pageNumber} annotations`}
          />
          <div
            ref={highlightLayerRef}
            className="pdf-highlight-layer"
            aria-hidden="true"
          />
          {renderError && (
            <div className="pdf-error pdf-error-inline" role="alert">
              Failed to render page {pageNumber}: {renderError}
            </div>
          )}
        </>
      )}
    </div>
  );
});

// Editable current-page indicator: shows "N / total", and on Enter/blur jumps to
// the typed page. Follows the live `page` as the user scrolls (resets the draft).
function PdfPageInput({
  page,
  numPages,
  onGo,
}: {
  page: number;
  numPages: number;
  onGo: (n: number) => void;
}) {
  const [draft, setDraft] = useState(String(page));
  // Escape must cancel, but blur() still fires onBlur → commit, which would
  // read the stale draft and navigate. The ref marks that blur as a cancel.
  const cancelledRef = useRef(false);
  useEffect(() => {
    setDraft(String(page));
  }, [page]);
  const commit = () => {
    if (cancelledRef.current) {
      cancelledRef.current = false;
      return;
    }
    const n = Number.parseInt(draft, 10);
    if (Number.isFinite(n)) {
      // Reconcile the draft to the clamped target HERE rather than relying on the
      // `[page]` effect: when the typed value clamps to the page already shown,
      // navigation is a no-op so `page` never changes and the effect never fires,
      // leaving the input showing the stale out-of-range draft (e.g. "999 / 3").
      const target = Math.min(Math.max(n, 1), Math.max(numPages, 1));
      setDraft(String(target));
      onGo(target);
    } else {
      setDraft(String(page));
    }
  };
  return (
    <span className="pdf-page-indicator">
      <input
        className="pdf-page-input"
        aria-label="Page number"
        inputMode="numeric"
        value={draft}
        onChange={(e) => setDraft(e.target.value.replace(/[^0-9]/g, ""))}
        onFocus={(e) => e.currentTarget.select()}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.currentTarget.blur();
          else if (e.key === "Escape") {
            cancelledRef.current = true;
            setDraft(String(page));
            e.currentTarget.blur();
          }
        }}
      />
      {` / ${numPages}`}
    </span>
  );
}

export default function PdfViewer({ path }: { path: string }) {
  // A hidden WebView still has a layout viewport. Its intersection observer
  // alone never releases the on-screen canvases, text or annotation layers.
  const [hidden, setHidden] = useState(() => document.hidden);
  useEffect(() => {
    const sync = () => setHidden(document.hidden);
    document.addEventListener("visibilitychange", sync);
    sync();
    return () => document.removeEventListener("visibilitychange", sync);
  }, []);
  const saved = usePreviewStore.getState().viewState[path];
  const docRef = useRef<PDFDocumentProxy | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pageRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const gestureScaleRef = useRef(1);
  const restoredRef = useRef(false);
  const pendingAnchorRef = useRef<ViewportAnchor | null>(null);
  const [jump, setJump] = useState<PageJump | null>(null);
  // Centering a near-top link can leave part of the preceding page visible.
  // Retain the explicit destination until the reader moves away from it.
  const placedJumpRef = useRef<{
    requestId: number;
    scrollTop: number;
    zoom: number;
  } | null>(null);
  const navigationRequestRef = useRef(0);
  const pageStateRef = useRef(saved?.page ?? 1);
  // Latest fit re-applier, read by the ResizeObserver without re-subscribing.
  const reapplyFitRef = useRef<() => void>(() => {});
  // Live viewport anchor (top page + ratio), refreshed on scroll, used to keep
  // the view pinned when a page box above the viewport is measured/resized
  // (WKWebView has no CSS scroll anchoring, so this is done in JS).
  const scrollAnchorRef = useRef<ViewportAnchor | null>(null);
  // Last observed pane size, so the ResizeObserver re-fits only on real changes.
  const lastPaneSizeRef = useRef<{ w: number; h: number } | null>(null);

  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [pageSizes, setPageSizes] = useState<Record<number, PageSize>>({});
  const [page, setPage] = useState(saved?.page ?? 1);
  const [zoom, setZoom] = useState(saved?.zoom ?? 1);
  // Active fit mode. When not "none", the zoom is re-derived from the pane size
  // whenever the surrounding layout (Explorer/terminal/preview) resizes, so the
  // page keeps fitting. Manual zoom (buttons/wheel/pinch) drops back to "none".
  const [fitMode, setFitMode] = useState<PdfFitMode>(saved?.fitMode ?? "none");
  const fitModeRef = useRef(fitMode);
  useEffect(() => {
    fitModeRef.current = fitMode;
  }, [fitMode]);
  const [visiblePages, setVisiblePages] = useState<Set<number>>(new Set());
  // A fatal load error replaces the whole viewer; per-page render errors are
  // shown inline by each PdfPage so the rest of the document stays usable.
  const [loadError, setLoadError] = useState<string | null>(null);

  // Find-in-document state. The text index is built lazily on first search and
  // cached per-document; matches/activeMatch drive the count, navigation, and
  // per-page highlights.
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [matches, setMatches] = useState<PdfMatch[]>([]);
  const pendingMatchRef = useRef<{
    pageNumber: number;
    requestId: number;
  } | null>(null);
  const [activeMatch, setActiveMatch] = useState(-1);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const findTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const indexRef = useRef<{
    doc: PDFDocumentProxy;
    controller: AbortController;
    index: Promise<PdfPageIndex[]>;
  } | null>(null);
  const searchQuery = findQuery.trim();

  // Placeholder size for a not-yet-rendered page box. Most PDFs are uniform,
  // so the first measured page is a far better guess than the A4 fallback —
  // without it, a link jump to an unvisited page in a non-letter document sums
  // the wrong heights for every page above the target and lands off-target,
  // then visibly shifts as the real sizes stream in.
  const commonPageSize = useMemo(
    () => pageSizes[1] ?? Object.values(pageSizes)[0] ?? FALLBACK_SIZE,
    [pageSizes],
  );

  useEffect(() => {
    pageStateRef.current = page;
  }, [page]);

  // Mirror visiblePages into a ref so the active-match scroll effect can read the
  // latest visibility WITHOUT depending on it (which would re-run that effect on
  // every scroll and re-snap the view).
  const visiblePagesRef = useRef(visiblePages);
  useEffect(() => {
    visiblePagesRef.current = visiblePages;
  }, [visiblePages]);

  const navigate = useCallback(
    (next: PageJump) => {
      pendingAnchorRef.current = null;
      setJump(next);
      if (typeof IntersectionObserver === "undefined") {
        setVisiblePages(fallbackVisiblePages(next.pageNumber, numPages));
      }
    },
    [numPages],
  );

  const scrollToPage = useCallback(
    (target: number) => {
      if (!numPages) return;
      navigate({
        pageNumber: clampPage(target, numPages),
        requestId: ++navigationRequestRef.current,
      });
    },
    [navigate, numPages],
  );

  const updateCurrentPageFromScroll = useCallback(() => {
    const wrap = scrollRef.current;
    if (!wrap || numPages === 0) return;
    const padding = scrollPadding(wrap);
    const first = pageRefs.current.get(1);
    // jsdom/hidden layouts have no usable offsets; keep the explicit/restored
    // page instead of deriving a bogus value from zero-sized boxes.
    if (!first || first.offsetHeight <= 0) return;
    const placed = placedJumpRef.current;
    if (placed && placed.scrollTop === wrap.scrollTop) return;
    if (placed?.requestId === navigationRequestRef.current) {
      navigationRequestRef.current += 1;
    }
    placedJumpRef.current = null;
    const target = wrap.scrollTop + padding.top;
    // Page boxes are in document order. Binary search their layout offsets
    // instead of forcing getBoundingClientRect on every page every frame.
    const found = pageAtVerticalOffset(pageRefs, numPages, target);
    if (found !== null) {
      setPage(found);
      if (typeof IntersectionObserver === "undefined") {
        setVisiblePages(fallbackVisiblePages(found, numPages));
      }
    }
    // Remember where the viewport sits so a later page-box measurement above it
    // can re-pin to the same content (see the pageSizes layout effect).
    scrollAnchorRef.current = captureViewportAnchor(wrap, pageRefs, numPages);
  }, [numPages]);

  const setZoomPreservingAnchor = useCallback(
    (nextZoom: (current: number) => number) => {
      const wrap = scrollRef.current;
      // A centered destination is a stronger anchor than the topmost
      // visible page (which can be its predecessor). Reposition it at the
      // new scale instead of restoring two competing anchors.
      const placed = placedJumpRef.current;
      const pinned = placed && wrap && placed.scrollTop === wrap.scrollTop;
      pendingAnchorRef.current =
        !pinned && wrap && numPages > 0
          ? captureViewportAnchor(wrap, pageRefs, numPages)
          : null;
      if (!pinned) placedJumpRef.current = null;
      setZoom((current) => {
        const next = clampZoom(nextZoom(current));
        if (next === current) pendingAnchorRef.current = null;
        return next;
      });
    },
    [numPages],
  );

  // Any explicit user zoom (buttons, ctrl/cmd+wheel, pinch) leaves fit mode so
  // the page no longer snaps back on the next layout resize.
  const manualZoom = useCallback(
    (next: (current: number) => number) => {
      navigationRequestRef.current += 1;
      setFitMode("none");
      setZoomPreservingAnchor(next);
    },
    [setZoomPreservingAnchor],
  );

  const recordPageSize = useCallback((pageNumber: number, size: PageSize) => {
    if (
      !Number.isFinite(size.w) ||
      !Number.isFinite(size.h) ||
      size.w <= 0 ||
      size.h <= 0
    ) {
      return;
    }
    setPageSizes((current) => {
      const previous = current[pageNumber];
      if (previous?.w === size.w && previous.h === size.h) return current;
      return { ...current, [pageNumber]: size };
    });
  }, []);

  const scrollToDestination = useCallback(
    async (pageNumber: number, dest: PdfDestArray, requestId: number) => {
      const pdf = docRef.current;
      if (!pdf) return;
      let viewport;
      try {
        const target = await pdf.getPage(pageNumber);
        viewport = target.getViewport({ scale: 1 });
      } catch (error) {
        // Leave the target page accessible, including its inline render error.
        console.warn("Unable to measure PDF destination:", error);
      }
      const wrap = scrollRef.current;
      if (
        !wrap ||
        navigationRequestRef.current !== requestId ||
        docRef.current !== pdf
      )
        return;
      if (!viewport) {
        navigate({ pageNumber, requestId });
        return;
      }
      const padding = scrollPadding(wrap);
      const width = wrap.clientWidth - 2 * padding.left;
      const height = wrap.clientHeight - 2 * padding.top;
      const destination = pdfDestination(viewport, dest, width, height);
      recordPageSize(pageNumber, { w: viewport.width, h: viewport.height });
      // A user-selected fit mode takes precedence over a destination scale.
      if (fitModeRef.current === "none" && destination.zoom !== null) {
        setZoom(destination.zoom);
      }
      navigate({ pageNumber, requestId, destination });
    },
    [navigate, recordPageSize],
  );

  const linkHandlersRef = useRef<PdfLinkHandlers>({
    getPdf: () => null,
    getPage: () => 1,
    getPagesCount: () => 0,
    scrollToPage: () => {},
    navigation: navigationRequestRef,
    scrollToDestination: async () => {},
  });
  linkHandlersRef.current = {
    getPdf: () => docRef.current,
    getPage: () => pageStateRef.current,
    getPagesCount: () => numPages,
    scrollToPage,
    navigation: navigationRequestRef,
    scrollToDestination,
  };
  const linkServiceRef = useRef<LocalPdfLinkService | null>(null);
  if (!linkServiceRef.current) {
    linkServiceRef.current = new LocalPdfLinkService(linkHandlersRef);
  }
  const linkService = linkServiceRef.current;

  const applyGestureScale = useCallback(
    (scale: number) => {
      if (!Number.isFinite(scale) || scale <= 0) return;
      manualZoom((current) => current * scale);
    },
    [manualZoom],
  );

  // Trackpad pinch-zoom (Safari/WebKit gesture events) over the scroll area.
  useEffect(() => {
    const wrap = scrollRef.current;
    if (!wrap) return;
    const onGestureStart = (event: Event) => {
      event.preventDefault();
      gestureScaleRef.current = 1;
    };
    const onGestureChange = (event: Event) => {
      event.preventDefault();
      const scale = (event as WebKitGestureEvent).scale ?? 1;
      applyGestureScale(scale / gestureScaleRef.current);
      gestureScaleRef.current = scale;
    };
    const onGestureEnd = (event: Event) => {
      event.preventDefault();
      gestureScaleRef.current = 1;
    };
    wrap.addEventListener("gesturestart", onGestureStart);
    wrap.addEventListener("gesturechange", onGestureChange);
    wrap.addEventListener("gestureend", onGestureEnd);
    return () => {
      wrap.removeEventListener("gesturestart", onGestureStart);
      wrap.removeEventListener("gesturechange", onGestureChange);
      wrap.removeEventListener("gestureend", onGestureEnd);
    };
  }, [applyGestureScale]);

  // Ctrl/Cmd + wheel = zoom. React's onWheel is passive, so attach a non-passive
  // native listener to actually preventDefault the browser zoom/scroll.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const handler = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      event.stopPropagation();
      const pixels = wheelPixels(event.deltaY, event.deltaMode, el, el.clientHeight);
      manualZoom((current) => zoomFromWheel(current, pixels));
    };
    el.addEventListener("wheel", handler, { passive: false });
    return () => el.removeEventListener("wheel", handler);
  }, [manualZoom]);

  // Load the document.
  useEffect(() => {
    let cancelled = false;
    const read = new AbortController();
    let loadingTask: PDFDocumentLoadingTask | null = null;
    setLoadError(null);
    (async () => {
      try {
        const data = await readPreviewBytes(path, read.signal);
        if (cancelled) return;
        const task = pdfjsLib.getDocument({
          data,
          cMapUrl: pdfJsAssetUrl("cmaps/"),
          cMapPacked: true,
          iccUrl: pdfJsAssetUrl("iccs/"),
          standardFontDataUrl: pdfJsAssetUrl("standard_fonts/"),
          wasmUrl: pdfJsAssetUrl("wasm/"),
          // Fetch wasm/cmaps/fonts on the main thread: WKWebView does not
          // reliably route WORKER fetch() calls through the tauri:// custom
          // scheme, and the payloads are small enough that relaying them is
          // cheap.
          useWorkerFetch: false,
        });
        loadingTask = task;
        const pdf = await task.promise;
        if (cancelled) return;
        // Mount immediately. Exact dimensions are learned only when a page enters
        // the virtualized render window; asking pdf.js for every page up front
        // made first paint and its internal page cache grow with document length.
        docRef.current = pdf;
        setPageSizes({});
        setNumPages(pdf.numPages);
        setDoc(pdf);
      } catch (e) {
        if (!cancelled) {
          setLoadError(e instanceof Error ? e.message : String(e));
        }
      }
    })();
    return () => {
      cancelled = true;
      navigationRequestRef.current += 1;
      read.abort();
      if (loadingTask && !loadingTask.destroyed) {
        void loadingTask.destroy().catch((error) => {
          console.warn("Failed to destroy PDF loading task:", error);
        });
      }
      indexRef.current?.controller.abort();
      indexRef.current = null;
      docRef.current = null;
    };
  }, [path]);

  // Once the page count is known, seed the restored page (so it renders without
  // waiting for the observer) and scroll to it after the first paint.
  useEffect(() => {
    if (numPages === 0 || restoredRef.current) return;
    restoredRef.current = true;
    const start = clampPage(saved?.page ?? 1, numPages);
    setPage(start);
    setVisiblePages((prev) => new Set(prev).add(start));
    let frame = 0;
    if (start > 1) {
      const requestId = navigationRequestRef.current;
      frame = scheduleFrame(() => {
        if (requestId === navigationRequestRef.current) scrollToPage(start);
      });
    }
    return () => {
      if (frame) cancelFrame(frame);
    };
    // `saved` is read once at mount; intentionally not a dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [numPages, scrollToPage]);

  // Observe which pages are near the viewport so only those render. Without
  // IntersectionObserver (e.g. jsdom), explicit navigation renders its target.
  useEffect(() => {
    if (numPages === 0) return;
    if (typeof IntersectionObserver === "undefined") {
      // Older WebViews/tests without IntersectionObserver still keep rendering
      // bounded. Manual scrolling and explicit navigation slide this window.
      setVisiblePages((prev) =>
        prev.size > 0
          ? prev
          : fallbackVisiblePages(
              clampPage(pageStateRef.current, numPages),
              numPages,
            ),
      );
      return;
    }
    const wrap = scrollRef.current;
    // Pre-render up to half the pane on each side. Size this to the actual
    // reading pane so a short panel does not keep full screens of extra pages.
    const createObserver = () => new IntersectionObserver(
      (entries) => {
        setVisiblePages((prev) => {
          const next = new Set(prev);
          for (const entry of entries) {
            const n = Number((entry.target as HTMLElement).dataset.page);
            if (!n) continue;
            if (entry.isIntersecting) next.add(n);
            else next.delete(n);
          }
          return next;
        });
      },
      { root: wrap, rootMargin: Math.ceil((wrap?.clientHeight ?? 0) / 2) + "px 0px" },
    );
    let io = createObserver();
    let height = wrap?.clientHeight;
    for (const el of pageRefs.current.values()) io.observe(el);
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => {
      if (height === wrap?.clientHeight) return;
      height = wrap?.clientHeight;
      io.disconnect();
      io = createObserver();
      for (const el of pageRefs.current.values()) io.observe(el);
    });
    if (wrap) resize?.observe(wrap);
    return () => {
      resize?.disconnect();
      io.disconnect();
    };
  }, [numPages]);

  // The page indicator tracks the topmost page actually in the viewport. Keep
  // this separate from lazy-render visibility, whose rootMargin intentionally
  // includes pages that are not yet current.
  useEffect(() => {
    const wrap = scrollRef.current;
    if (!wrap || numPages === 0) return;
    let frame = 0;
    const scheduleUpdate = () => {
      if (frame) return;
      frame = scheduleFrame(() => {
        frame = 0;
        updateCurrentPageFromScroll();
      });
    };
    // A real user gesture owns the viewport. Invalidate any asynchronous PDF
    // destination lookup so it cannot complete later and jump back.
    const cancelPendingNavigation = () => {
      navigationRequestRef.current += 1;
    };
    wrap.addEventListener("scroll", scheduleUpdate, { passive: true });
    wrap.addEventListener("wheel", cancelPendingNavigation, { passive: true });
    wrap.addEventListener("pointerdown", cancelPendingNavigation, {
      passive: true,
    });
    return () => {
      wrap.removeEventListener("scroll", scheduleUpdate);
      wrap.removeEventListener("wheel", cancelPendingNavigation);
      wrap.removeEventListener("pointerdown", cancelPendingNavigation);
      if (frame) cancelFrame(frame);
    };
  }, [numPages, updateCurrentPageFromScroll]);

  useLayoutEffect(() => {
    const wrap = scrollRef.current;
    const anchor = pendingAnchorRef.current;
    if (!wrap || !anchor) return;
    pendingAnchorRef.current = null;
    const pageEl = pageRefs.current.get(anchor.pageNumber);
    if (!pageEl) return;
    const padding = scrollPadding(wrap);
    const offset = pageOffset(wrap, pageEl);
    wrap.scrollTop = Math.max(
      0,
      offset.top + offset.height * anchor.ratioY + anchor.gapY - padding.top,
    );
    // ratioX anchors the viewport's horizontal center (see
    // captureViewportAnchor), so the restore mirrors the same center.
    wrap.scrollLeft = Math.max(
      0,
      offset.left + offset.width * anchor.ratioX - wrap.clientWidth / 2,
    );
    updateCurrentPageFromScroll();
  }, [zoom, updateCurrentPageFromScroll]);

  // Lay out the measured page at the requested scale before scrolling. Repeat
  // when estimates above it settle, unless the reader has since moved away.
  useLayoutEffect(() => {
    const wrap = scrollRef.current;
    if (!jump || !wrap) return;
    const { requestId, pageNumber, destination } = jump;
    const placed = placedJumpRef.current;
    if (placed?.requestId === requestId) {
      // Zoom can clamp scrollTop as the document shrinks. A change at the
      // same scale means the reader scrolled before our next animation frame.
      if (placed.zoom === zoom && placed.scrollTop !== wrap.scrollTop) {
        placedJumpRef.current = null;
        if (navigationRequestRef.current === requestId)
          navigationRequestRef.current += 1;
        return;
      }
    } else if (requestId !== navigationRequestRef.current) {
      return;
    }
    const el = pageRefs.current.get(pageNumber);
    if (!el) return;
    const padding = scrollPadding(wrap);
    const offset = pageOffset(wrap, el);
    const availableWidth = Math.max(0, wrap.clientWidth - 2 * padding.left);
    const center = destination?.center;
    const shiftY =
      center === "both"
        ? wrap.clientHeight / 2
        : center === "vertical"
          ? Math.max(padding.top, (wrap.clientHeight + padding.top) / 2)
          : padding.top;
    wrap.scrollTop = Math.max(
      0,
      offset.top + (destination?.top ?? 0) * zoom - shiftY,
    );
    if (offset.width <= availableWidth) {
      wrap.scrollLeft = 0;
    } else if (placed?.requestId !== requestId || placed.zoom !== zoom) {
      const shiftX = center === "both" ? wrap.clientWidth / 2 : padding.left;
      // A wider neighbor must not allow scrolling past this page's right edge.
      wrap.scrollLeft = Math.max(
        0,
        Math.min(
          destination
            ? offset.left + destination.left * zoom - shiftX
            : wrap.scrollLeft,
          offset.left + offset.width - availableWidth - padding.left,
        ),
      );
    }
    // Publish the page only once its jump has committed. An earlier scroll
    // frame may still have read the old offsets while the lookup was pending.
    setPage(pageNumber);
    placedJumpRef.current = { requestId, scrollTop: wrap.scrollTop, zoom };
    scrollAnchorRef.current = captureViewportAnchor(wrap, pageRefs, numPages);
  }, [jump, zoom, pageSizes, numPages]);

  // Keep the viewport pinned when a page box is measured/resized. WKWebView has
  // no CSS scroll anchoring, so when a page above the viewport changes size
  // (fallback -> real intrinsic size), the content below it — the viewport —
  // would otherwise shift down, reading as an intermittent upward-scroll
  // "rollback". After the layout settles, re-pin scrollTop to the last scroll
  // anchor (top page + ratio) so the visible content stays put. Runs on
  // pageSizes only; zoom changes are re-pinned by the zoom-anchor effect above.
  useLayoutEffect(() => {
    const wrap = scrollRef.current;
    const anchor = scrollAnchorRef.current;
    if (
      !wrap ||
      !anchor ||
      placedJumpRef.current ||
      wrap.scrollTop !== anchor.scrollTop
    )
      return;
    const pageEl = pageRefs.current.get(anchor.pageNumber);
    if (!pageEl) return;
    const padding = scrollPadding(wrap);
    const offset = pageOffset(wrap, pageEl);
    const nextTop = Math.max(
      0,
      offset.top + offset.height * anchor.ratioY + anchor.gapY - padding.top,
    );
    // Fractional page positions can round to the same physical pixel. Avoid
    // firing another scroll event when the displayed position is unchanged.
    const scale = window.devicePixelRatio || 1;
    if (Math.round(nextTop * scale) !== Math.round(wrap.scrollTop * scale)) {
      wrap.scrollTop = nextTop;
      anchor.scrollTop = wrap.scrollTop;
    }
  }, [pageSizes]);

  // Keep the active fit mode applied as the surrounding layout (Explorer,
  // terminal, preview split, window) resizes the PDF pane. The lastPaneSize
  // guard ignores no-op callbacks and the initial observation (which must not
  // disturb the restored zoom); rAF coalesces bursts. Manual zoom sets
  // fitMode="none", which short-circuits the re-fit.
  useEffect(() => {
    const wrap = scrollRef.current;
    if (!wrap || typeof ResizeObserver === "undefined") return;
    let frame = 0;
    const ro = new ResizeObserver(() => {
      const w = wrap.clientWidth;
      const h = wrap.clientHeight;
      if (w <= 0 || h <= 0) return;
      const last = lastPaneSizeRef.current;
      if (last && last.w === w && last.h === h) return;
      lastPaneSizeRef.current = { w, h };
      if (last === null) return;
      if (fitModeRef.current === "none") return;
      if (frame) cancelFrame(frame);
      frame = scheduleFrame(() => {
        frame = 0;
        reapplyFitRef.current();
      });
    });
    ro.observe(wrap);
    return () => {
      ro.disconnect();
      if (frame) cancelFrame(frame);
    };
  }, []);

  // Persist current page + zoom for restore-on-reopen.
  useEffect(() => {
    if (numPages === 0) return;
    usePreviewStore.getState().setViewState(path, { page, zoom, fitMode });
  }, [page, zoom, fitMode, path, numPages]);

  // Cache the work itself. A new query can arrive before a large document
  // finishes indexing, and closing Find must also release an unfinished scan.
  const ensureIndex = useCallback((): Promise<PdfPageIndex[]> => {
    const pdf = docRef.current;
    if (!pdf) return Promise.resolve([]);
    if (indexRef.current?.doc === pdf) return indexRef.current.index;
    const controller = new AbortController();
    const { signal } = controller;
    const index = (async () => {
      const pages: PdfPageIndex[] = [];
      for (let n = 1; n <= pdf.numPages; n += 1) {
        if (signal.aborted) return [];
        try {
          const pdfPage = await pdf.getPage(n);
          if (signal.aborted) return [];
          const content = await readPdfTextContent(
            pdfPage,
            {
              disableNormalization: true,
            },
            signal,
          );
          pages.push(buildPageIndex(n, content));
        } catch {
          if (signal.aborted) return [];
          pages.push({ pageNumber: n, lower: "" });
        }
      }
      return pages;
    })();
    indexRef.current = { doc: pdf, controller, index };
    return index;
  }, []);

  // Debounced search whenever the query changes while the find bar is open.
  useEffect(() => {
    if (!findOpen) return;
    if (findTimerRef.current) clearTimeout(findTimerRef.current);
    setMatches([]);
    setActiveMatch(-1);
    if (!searchQuery) return;
    let cancelled = false;
    findTimerRef.current = setTimeout(() => {
      void (async () => {
        const index = await ensureIndex();
        if (cancelled) return;
        const found = findMatches(index, searchQuery);
        setMatches(found);
        // Start at the first match at or after the current page so navigation
        // feels anchored to where the reader already is.
        const current = pageStateRef.current;
        const initial = found.findIndex((m) => m.pageNumber >= current);
        setActiveMatch(found.length ? (initial === -1 ? 0 : initial) : -1);
      })();
    }, EDIT_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      if (findTimerRef.current) clearTimeout(findTimerRef.current);
    };
    // `doc` re-runs the search against a freshly opened document's index.
  }, [searchQuery, findOpen, ensureIndex, doc]);

  // Clear stale results immediately when the document swaps (the search effect
  // above then re-runs against the new index if find is still open).
  useEffect(() => {
    setMatches([]);
    setActiveMatch(-1);
  }, [doc]);

  // Jump to the active match's page as it changes — but only when that page is
  // not already visible. When several matches share one visible page, forcing
  // scrollToPage would snap to the page top on every Next/Prev before the
  // highlight layer's scrollIntoView nudges the match back, a visible jolt. If
  // the page is already on screen, the per-page highlight scrollIntoView alone
  // brings the specific match into view without resetting scroll.
  useLayoutEffect(() => {
    pendingMatchRef.current = null;
    if (activeMatch < 0 || activeMatch >= matches.length) return;
    const target = matches[activeMatch].pageNumber;
    if (!visiblePagesRef.current.has(target)) scrollToPage(target);
    else navigationRequestRef.current += 1;
    pendingMatchRef.current = {
      pageNumber: target,
      requestId: navigationRequestRef.current,
    };
  }, [activeMatch, matches, scrollToPage]);

  // A zoom, re-render or virtualized remount repaints the highlights, but
  // only a new Find selection should take control of the viewport.
  const revealMatch = useCallback((target: number, box: HTMLElement) => {
    const pending = pendingMatchRef.current;
    if (
      pending?.pageNumber !== target ||
      pending.requestId !== navigationRequestRef.current
    )
      return;
    pendingMatchRef.current = null;
    box.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, []);

  // Focus the input each time the find bar opens.
  useEffect(() => {
    if (findOpen) findInputRef.current?.select();
  }, [findOpen]);

  // Group matches by page (with per-page ordinals) so each PdfPage can re-locate
  // and highlight them, marking the active one.
  const highlightsByPage = useMemo(() => {
    const byPage = new Map<number, PageHighlight[]>();
    matches.forEach((m, i) => {
      const list = byPage.get(m.pageNumber) ?? [];
      list.push({ occurrence: m.occurrence, active: i === activeMatch });
      byPage.set(m.pageNumber, list);
    });
    return byPage;
  }, [matches, activeMatch]);

  const goToMatch = useCallback(
    (step: number) => {
      setActiveMatch((i) => {
        if (matches.length === 0) return -1;
        const base = i < 0 ? 0 : i;
        return (base + step + matches.length) % matches.length;
      });
    },
    [matches.length],
  );

  const closeFind = useCallback(() => {
    setFindOpen(false);
    setMatches([]);
    setActiveMatch(-1);
    // Drop the full-document text index; it's rebuilt lazily on the next
    // search. (pdf.js keeps managing its own page-proxy caches.)
    indexRef.current?.controller.abort();
    indexRef.current = null;
  }, []);

  // Cmd/Ctrl+F opens find when focus is anywhere inside the viewer.
  const handleRootKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    // Keyboard scrolling has the same ownership rule as wheel/pointer input.
    // Text-entry keys do not cancel navigation from a PDF link.
    const target = event.target as HTMLElement;
    const isTextEntry =
      target.tagName === "INPUT" ||
      target.tagName === "TEXTAREA" ||
      target.isContentEditable;
    const isScrollKey =
      event.key === "ArrowUp" ||
      event.key === "ArrowDown" ||
      event.key === "ArrowLeft" ||
      event.key === "ArrowRight" ||
      event.key === "PageUp" ||
      event.key === "PageDown" ||
      event.key === "Home" ||
      event.key === "End" ||
      event.key === " ";
    if (isScrollKey && !isTextEntry) {
      navigationRequestRef.current += 1;
      // The focusable root is not itself scrollable and the scroll pane is a
      // descendant rather than an ancestor, so key scrolling only reaches it
      // when applied manually. Interactive children keep their native key
      // behavior (Space activates a focused button; arrows scroll a focused
      // link's scrollable ancestor).
      const wrap = scrollRef.current;
      const interactive = !!target.closest("button, a, select");
      if (wrap && !interactive) {
        event.preventDefault();
        // One arrow press advances three text lines. Page keys retain that
        // much reading context across consecutive screens.
        const lineStep = 3 * lineHeightPx(wrap);
        const pageStep = Math.max(lineStep, wrap.clientHeight - lineStep);
        switch (event.key) {
          case "ArrowUp":
            wrap.scrollTop -= lineStep;
            break;
          case "ArrowDown":
            wrap.scrollTop += lineStep;
            break;
          case "ArrowLeft":
            wrap.scrollLeft -= lineStep;
            break;
          case "ArrowRight":
            wrap.scrollLeft += lineStep;
            break;
          case "PageUp":
            wrap.scrollTop -= pageStep;
            break;
          case "PageDown":
            wrap.scrollTop += pageStep;
            break;
          case " ":
            wrap.scrollTop += event.shiftKey ? -pageStep : pageStep;
            break;
          case "Home":
            wrap.scrollTop = 0;
            break;
          case "End":
            wrap.scrollTop = wrap.scrollHeight;
            break;
          default:
            break;
        }
        // Programmatic key scroll: refresh the re-pin anchor now so a page-size
        // commit before the scroll event cannot pin back the stale position.
        scrollAnchorRef.current = captureViewportAnchor(
          wrap,
          pageRefs,
          numPages,
        );
      }
    }
    if (
      (event.metaKey || event.ctrlKey) &&
      (event.key === "f" || event.key === "F")
    ) {
      event.preventDefault();
      setFindOpen(true);
      findInputRef.current?.select();
    }
  };

  // Zoom the current page to fit the pane. Guards zero-size/hidden layouts so a
  // collapsed pane never produces a bogus (zero/negative) zoom.
  const applyFit = useCallback(
    (mode: "width" | "page", base: PageSize) => {
      const wrap = scrollRef.current;
      if (!wrap || base.w <= 0 || base.h <= 0) return;
      const padding = scrollPadding(wrap);
      const availWidth = wrap.clientWidth - padding.left * 2;
      if (availWidth <= 0) return;
      if (mode === "width") {
        setZoomPreservingAnchor(() => availWidth / base.w);
        return;
      }
      const availHeight = wrap.clientHeight - padding.top * 2;
      if (availHeight <= 0) return;
      setZoomPreservingAnchor(() =>
        Math.min(availWidth / base.w, availHeight / base.h),
      );
    },
    [setZoomPreservingAnchor],
  );

  // Refit the actual page on page changes, first measurement and resize.
  // No second asynchronous lookup can override a later manual zoom.
  const currentSize = pageSizes[page];
  useLayoutEffect(() => {
    const reapply = () => {
      if (fitMode !== "none" && currentSize) applyFit(fitMode, currentSize);
    };
    reapplyFitRef.current = reapply;
    reapply();
  }, [applyFit, currentSize, fitMode]);

  const fitTo = (mode: "width" | "page") => {
    navigationRequestRef.current += 1;
    setFitMode(mode);
    if (fitMode === mode && currentSize) applyFit(mode, currentSize);
  };

  const fitWidth = () => void fitTo("width");
  const fitPage = () => void fitTo("page");

  if (loadError) {
    return (
      <div className="pdf-viewer">
        <div className="pdf-error">Failed to load PDF: {loadError}</div>
      </div>
    );
  }

  return (
    <div
      className="pdf-viewer"
      ref={rootRef}
      tabIndex={0}
      onKeyDown={handleRootKeyDown}
      onPointerDown={(event) => {
        // Clicking a page does not focus anything (canvas/layers are not
        // focusable), which would leave key scrolling unreachable. Move focus
        // to the viewer root unless the press landed on something interactive.
        const target = event.target as HTMLElement;
        if (
          target.closest(
            "input, textarea, button, a, select, [contenteditable]",
          )
        ) {
          return;
        }
        rootRef.current?.focus();
      }}
    >
      <div className="pdf-toolbar">
        <button
          type="button"
          aria-label="Previous page"
          disabled={page <= 1}
          onClick={() => scrollToPage(clampPage(page - 1, numPages))}
        >
          Prev
        </button>
        <PdfPageInput
          page={page}
          numPages={numPages}
          onGo={(n) => scrollToPage(clampPage(n, numPages))}
        />
        <button
          type="button"
          aria-label="Next page"
          disabled={page >= numPages}
          onClick={() => scrollToPage(clampPage(page + 1, numPages))}
        >
          Next
        </button>
        <button
          type="button"
          aria-label="Zoom out"
          onClick={() => manualZoom(zoomOut)}
        >
          -
        </button>
        <span className="pdf-zoom-indicator">{Math.round(zoom * 100)}%</span>
        <button
          type="button"
          aria-label="Zoom in"
          onClick={() => manualZoom(zoomIn)}
        >
          +
        </button>
        <button type="button" aria-label="Fit width" onClick={fitWidth}>
          Fit width
        </button>
        <button type="button" aria-label="Fit page" onClick={fitPage}>
          Fit page
        </button>
        <button
          type="button"
          className={"pdf-find-toggle" + (findOpen ? " active" : "")}
          aria-label="Find in document"
          aria-pressed={findOpen}
          title="Find in document"
          onClick={() => (findOpen ? closeFind() : setFindOpen(true))}
        >
          <Icon name="search" />
        </button>
      </div>
      {findOpen && (
        <div className="pdf-find" role="search">
          <input
            ref={findInputRef}
            className="pdf-find-input"
            type="text"
            aria-label="Find in document"
            placeholder="Find"
            value={findQuery}
            onChange={(e) => setFindQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                goToMatch(e.shiftKey ? -1 : 1);
              } else if (e.key === "Escape") {
                e.preventDefault();
                closeFind();
              }
            }}
          />
          <span className="pdf-find-count" aria-live="polite">
            {matches.length > 0
              ? `${activeMatch + 1} of ${matches.length}` +
                (matches.length >= MAX_PDF_MATCHES ? "+" : "")
              : searchQuery
                ? "No results"
                : ""}
          </span>
          <button
            type="button"
            aria-label="Previous match"
            disabled={matches.length === 0}
            onClick={() => goToMatch(-1)}
          >
            <Icon name="chevron-up" />
          </button>
          <button
            type="button"
            aria-label="Next match"
            disabled={matches.length === 0}
            onClick={() => goToMatch(1)}
          >
            <Icon name="chevron-down" />
          </button>
          <button
            type="button"
            className="icon-button"
            aria-label="Close find"
            onClick={closeFind}
          >
            <Icon name="close" />
          </button>
        </div>
      )}
      <div ref={scrollRef} className="pdf-scroll">
        {doc &&
          Array.from({ length: numPages }, (_, i) => {
            const n = i + 1;
            return (
              <PdfPage
                key={n}
                doc={doc}
                pageNumber={n}
                zoom={zoom}
                visible={!hidden && (n === page || visiblePages.has(n))}
                pageRefs={pageRefs}
                linkService={linkService}
                searchQuery={searchQuery}
                highlights={highlightsByPage.get(n)}
                size={pageSizes[n] ?? commonPageSize}
                onSize={recordPageSize}
                onRevealMatch={revealMatch}
              />
            );
          })}
      </div>
    </div>
  );
}
