import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ipcMocks = vi.hoisted(() => ({
  readFileBytes: vi.fn(),
}));

const pdfMocks = vi.hoisted(() => ({
  destroy: vi.fn(),
  getDocument: vi.fn(),
  getAnnotations: vi.fn(),
  getDestination: vi.fn(),
  getPage: vi.fn(),
  getPageIndex: vi.fn(),
  textContent: vi.fn(),
  streamTextContent: vi.fn(),
  getViewport: vi.fn(),
  annotationLayerRender: vi.fn(),
  annotationLayerDestroy: vi.fn(),
  pageCleanup: vi.fn(),
  pageRender: vi.fn(),
  taskCancel: vi.fn(),
  textLayerCancel: vi.fn(),
  textLayerRender: vi.fn(),
}));

vi.mock("../lib/ipc", () => ({
  readFileBytes: (path: string) => ipcMocks.readFileBytes(path),
}));

vi.mock("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({
  default: "pdf-worker-url",
}));

vi.mock("pdfjs-dist", () => ({
  GlobalWorkerOptions: {},
  getDocument: pdfMocks.getDocument,
  normalizeUnicode: (text: string) => text.replace(/ﬃ/g, "ffi"),
  AnnotationLayer: vi.fn().mockImplementation(function AnnotationLayerMock({
    div,
  }: {
    div: HTMLDivElement;
  }) {
    return {
      destroy: pdfMocks.annotationLayerDestroy,
      render: (params: unknown) => pdfMocks.annotationLayerRender(params, div),
    };
  }),
  TextLayer: vi.fn().mockImplementation(function TextLayerMock() {
    return {
      cancel: pdfMocks.textLayerCancel,
      render: pdfMocks.textLayerRender,
    };
  }),
}));

// `css: false` in vitest.config blanks *.css imports (even with ?raw), so the
// stylesheet invariant test reads the file directly. Vitest runs under node
// from the project root; the frontend tsconfig just lacks node types.
// @ts-expect-error -- node builtins aren't in the frontend tsconfig lib set.
import { readFileSync } from "node:fs";
import PdfViewer from "./PdfViewer";
import { initialPreviewData, usePreviewStore } from "../state/previewStore";

const globalCss = readFileSync("src/styles/global.css", "utf8");

const originalGetContext = HTMLCanvasElement.prototype.getContext;

function mockPdfDocument(numPages: number) {
  const pageProxy = {
    cleanup: pdfMocks.pageCleanup,
    getAnnotations: pdfMocks.getAnnotations,
    streamTextContent: pdfMocks.streamTextContent,
    getViewport: pdfMocks.getViewport,
    render: pdfMocks.pageRender,
  };
  pdfMocks.getPage.mockResolvedValue(pageProxy);
  pdfMocks.getDocument.mockReturnValue({
    destroy: pdfMocks.destroy,
    destroyed: false,
    promise: Promise.resolve({
      annotationStorage: {},
      getDestination: pdfMocks.getDestination,
      getPage: pdfMocks.getPage,
      getPageIndex: pdfMocks.getPageIndex,
      numPages,
    }),
  });
}

beforeEach(() => {
  usePreviewStore.setState(initialPreviewData, false);
  Object.values(pdfMocks).forEach((mock) => mock.mockReset());
  ipcMocks.readFileBytes.mockReset();
  ipcMocks.readFileBytes.mockResolvedValue(new Uint8Array([1, 2, 3]));
  pdfMocks.getAnnotations.mockResolvedValue([]);
  pdfMocks.getDestination.mockResolvedValue(null);
  pdfMocks.getPageIndex.mockResolvedValue(0);
  pdfMocks.textContent.mockResolvedValue({ items: [], styles: {} });
  pdfMocks.streamTextContent.mockImplementation(
    () =>
      new ReadableStream({
        async start(controller) {
          try {
            controller.enqueue(await pdfMocks.textContent());
            controller.close();
          } catch (error) {
            controller.error(error);
          }
        },
      }),
  );
  pdfMocks.destroy.mockResolvedValue(undefined);
  pdfMocks.getViewport.mockImplementation(({ scale }: { scale: number }) => {
    const viewport = {
      height: 240 * scale,
      width: 180 * scale,
      rotation: 0,
      userUnit: 1,
      convertToPdfPoint: (x: number, y: number) => [x / scale, 240 - y / scale],
      clone: vi.fn(
        ({ scale: nextScale }: { scale?: number; dontFlip?: boolean } = {}) =>
          pdfMocks.getViewport({ scale: nextScale ?? scale }),
      ),
      convertToViewportPoint: vi.fn((x: number, y: number) => [
        x * scale,
        (240 - y) * scale,
      ]),
    };
    return viewport;
  });
  pdfMocks.annotationLayerRender.mockImplementation(
    async (_params: unknown, div: HTMLDivElement) => {
      div.replaceChildren();
    },
  );
  pdfMocks.pageRender.mockReturnValue({
    cancel: pdfMocks.taskCancel,
    promise: Promise.resolve(),
  });
  pdfMocks.textLayerRender.mockResolvedValue(undefined);
  Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
    configurable: true,
    value: vi.fn(() => ({})),
  });
});

afterEach(() => {
  Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
    configurable: true,
    value: originalGetContext,
  });
});

describe("PdfViewer", () => {
  it("releases page surfaces while hidden and redraws without reopening the PDF", async () => {
    mockPdfDocument(2);
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    try {
      const { container } = render(<PdfViewer path="/w/paper.pdf" />);
      await waitFor(() => expect(pdfMocks.pageRender).toHaveBeenCalled());
      const canvas = container.querySelector("canvas")!;
      expect(canvas.width).toBeGreaterThan(0);
      hidden.mockReturnValue(true);
      fireEvent(document, new Event("visibilitychange"));
      expect(canvas.width).toBe(0);
      expect(canvas.height).toBe(0);
      expect(container.querySelector("canvas")).toBeNull();
      expect(pdfMocks.pageCleanup).toHaveBeenCalled();
      hidden.mockReturnValue(false);
      fireEvent(document, new Event("visibilitychange"));
      await waitFor(() => expect(container.querySelector("canvas")?.width).toBeGreaterThan(0));
      expect(ipcMocks.readFileBytes).toHaveBeenCalledTimes(1);
    } finally {
      hidden.mockRestore();
    }
  });

  it("renders every page of a multi-page document in one continuous scroll", async () => {
    mockPdfDocument(3);

    const { container } = render(<PdfViewer path="/w/paper.pdf" />);

    // Indicator shows the total; the top page is current.
    const indicator = await screen.findByLabelText("Page number");
    expect(indicator).toHaveValue("1");
    await waitFor(
      () => expect(indicator.parentElement).toHaveTextContent("/ 3"),
      { timeout: 5_000 },
    );
    // One page-layer per page, stacked in a single scroll container — i.e. a
    // continuous document, not a single paged canvas.
    const scroll = container.querySelector(".pdf-scroll") as HTMLElement;
    expect(scroll.querySelectorAll(".pdf-page-layer")).toHaveLength(3);
    // The visible page actually renders (async).
    await waitFor(() => expect(pdfMocks.getPage).toHaveBeenCalledWith(1));
    expect(usePreviewStore.getState().viewState["/w/paper.pdf"]).toEqual({
      page: 1,
      zoom: 1,
      fitMode: "none",
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("opens documents with pdf.js runtime asset URLs (JBIG2/JPX fonts cmaps)", async () => {
    mockPdfDocument(1);
    render(<PdfViewer path="/w/paper.pdf" />);
    await screen.findByLabelText("Page number");

    // Without wasmUrl, JBIG2/JPEG2000 pages (image-scanned PDFs) fail to decode.
    await waitFor(() => expect(pdfMocks.getDocument).toHaveBeenCalled());
    const params = pdfMocks.getDocument.mock.calls[0][0] as Record<
      string,
      unknown
    >;
    expect(params.data).toBeInstanceOf(Uint8Array);
    expect(params.cMapPacked).toBe(true);
    for (const key of [
      "wasmUrl",
      "standardFontDataUrl",
      "cMapUrl",
      "iccUrl",
    ]) {
      expect(String(params[key])).toMatch(/\/pdfjs-assets\/[^/]+\/$/);
    }
    expect(String(params.wasmUrl)).toContain("/pdfjs-assets/wasm/");
  });

  it("loads exact page dimensions only when a page becomes visible", async () => {
    mockPdfDocument(2);
    pdfMocks.getPage.mockImplementation(async (pageNumber: number) => {
      const width = pageNumber === 1 ? 400 : 800;
      const height = pageNumber === 1 ? 200 : 300;
      const getViewport = ({ scale }: { scale: number }) => ({
        width: width * scale,
        height: height * scale,
        clone: vi.fn(
          ({ scale: nextScale }: { scale?: number } = {}) =>
            getViewport({ scale: nextScale ?? scale }),
        ),
        convertToViewportPoint: vi.fn((x: number, y: number) => [
          x * scale,
          (height - y) * scale,
        ]),
      });
      return {
        cleanup: pdfMocks.pageCleanup,
        getAnnotations: pdfMocks.getAnnotations,
        streamTextContent: pdfMocks.streamTextContent,
        getViewport,
        render: pdfMocks.pageRender,
      };
    });

    const { container } = render(<PdfViewer path="/w/mixed.pdf" />);
    await screen.findByLabelText("Page 1 text");

    const pages = container.querySelectorAll<HTMLElement>(".pdf-page-layer");
    await waitFor(() => expect(pages[0].style.width).toBe("400px"));
    expect(pages[0].style.height).toBe("200px");
    expect(pdfMocks.getPage).not.toHaveBeenCalledWith(2);
    // An unvisited page reserves space using the first measured sibling's size
    // (uniform docs land exactly) rather than the fixed A4 fallback.
    expect(pages[1].style.width).toBe("400px");
    expect(pages[1].style.height).toBe("200px");

    fireEvent.click(screen.getByLabelText("Next page"));
    await waitFor(() => expect(pdfMocks.getPage).toHaveBeenCalledWith(2));
    expect(pages[1].style.width).toBe("800px");
    expect(pages[1].style.height).toBe("300px");
  });

  it("keeps a bounded render window while tracking manual scroll without an observer", async () => {
    mockPdfDocument(5);

    const { container } = render(<PdfViewer path="/w/fallback-scroll.pdf" />);
    await screen.findByLabelText("Page 1 text");
    const scroll = container.querySelector(".pdf-scroll") as HTMLDivElement;
    const pages = Array.from(
      container.querySelectorAll<HTMLElement>(".pdf-page-layer"),
    );
    pages.forEach((page, index) => {
      Object.defineProperty(page, "offsetTop", {
        configurable: true,
        value: index * 252,
      });
      Object.defineProperty(page, "offsetHeight", {
        configurable: true,
        value: 240,
      });
    });

    // +12 px scroll padding lands inside page 3 (top 504, bottom 744).
    scroll.scrollTop = 500;
    fireEvent.scroll(scroll);

    await waitFor(() =>
      expect(screen.getByLabelText("Page number")).toHaveValue("3"),
    );
    await waitFor(() =>
      expect(container.querySelectorAll("canvas.pdf-canvas")).toHaveLength(3),
    );
    expect(pdfMocks.getPage).toHaveBeenCalledWith(2);
    expect(pdfMocks.getPage).toHaveBeenCalledWith(3);
    expect(pdfMocks.getPage).toHaveBeenCalledWith(4);
    expect(pdfMocks.getPage).not.toHaveBeenCalledWith(5);
  });

  it("registers and cleans up text-layer selection geometry", async () => {
    mockPdfDocument(1);

    const { container, unmount } = render(
      <PdfViewer path="/w/selectable.pdf" />,
    );
    await waitFor(() => {
      expect(
        container.querySelector(".pdf-text-layer .endOfContent"),
      ).not.toBeNull();
    });
    const textLayer = container.querySelector(
      ".pdf-text-layer",
    ) as HTMLDivElement;

    fireEvent.mouseDown(textLayer);
    expect(textLayer).toHaveClass("selecting");

    unmount();
    expect(textLayer).not.toHaveClass("selecting");
    expect(textLayer.querySelector(".endOfContent")).toBeNull();
    expect(pdfMocks.annotationLayerDestroy).toHaveBeenCalledOnce();
    expect(pdfMocks.destroy).toHaveBeenCalledOnce();
  });

  it("keeps the restored page instead of deriving current page from the render cache", async () => {
    usePreviewStore
      .getState()
      .setViewState("/w/page-two.pdf", { page: 2, zoom: 1 });
    mockPdfDocument(3);

    render(<PdfViewer path="/w/page-two.pdf" />);

    const indicator = await screen.findByLabelText("Page number");
    expect(indicator).toHaveValue("2");
    expect(indicator.parentElement).toHaveTextContent("/ 3");
    await waitFor(() => expect(pdfMocks.getPage).toHaveBeenCalledWith(2));
    expect(screen.getByLabelText("Page number")).toHaveValue("2");
  });

  it("restores the saved zoom on reopen", async () => {
    usePreviewStore
      .getState()
      .setViewState("/w/zoomed.pdf", { page: 1, zoom: 1.5 });
    mockPdfDocument(2);

    render(<PdfViewer path="/w/zoomed.pdf" />);

    expect(await screen.findByText("150%")).toBeInTheDocument();
    await waitFor(() =>
      expect(pdfMocks.getViewport).toHaveBeenCalledWith({ scale: 1.5 }),
    );
  });

  it("remembers fit-width mode and drops it on manual zoom", async () => {
    mockPdfDocument(2);
    const { container } = render(<PdfViewer path="/w/fit.pdf" />);
    await screen.findByLabelText("Page number");
    const scroll = container.querySelector(".pdf-scroll") as HTMLElement;
    Object.defineProperty(scroll, "clientWidth", {
      configurable: true,
      value: 600,
    });
    Object.defineProperty(scroll, "clientHeight", {
      configurable: true,
      value: 800,
    });
    // The current page must be measured so fit uses its cached intrinsic size.
    await waitFor(() => expect(pdfMocks.getPage).toHaveBeenCalledWith(1));

    fireEvent.click(screen.getByLabelText("Fit width"));
    await waitFor(() =>
      expect(
        usePreviewStore.getState().viewState["/w/fit.pdf"]?.fitMode,
      ).toBe("width"),
    );

    // An explicit zoom leaves fit mode so it won't snap back on the next resize.
    fireEvent.click(screen.getByLabelText("Zoom in"));
    await waitFor(() =>
      expect(
        usePreviewStore.getState().viewState["/w/fit.pdf"]?.fitMode,
      ).toBe("none"),
    );
  });

  it("renders the canvas at the device pixel ratio for crisp HiDPI output", async () => {
    const originalDpr = Object.getOwnPropertyDescriptor(
      window,
      "devicePixelRatio",
    );
    Object.defineProperty(window, "devicePixelRatio", {
      configurable: true,
      value: 2,
    });
    try {
      mockPdfDocument(1);
      const { container } = render(<PdfViewer path="/w/hd.pdf" />);
      await screen.findByLabelText("Page number");
      await waitFor(() => expect(pdfMocks.pageRender).toHaveBeenCalled());

      const canvas = container.querySelector(
        "canvas.pdf-canvas",
      ) as HTMLCanvasElement;
      // viewport at zoom 1 is 180×240; the bitmap is scaled by dpr=2 while the
      // CSS box stays at the layout size, and the draw is scaled via transform.
      expect(canvas.width).toBe(360);
      expect(canvas.height).toBe(480);
      expect(canvas.style.width).toBe("180px");
      expect(canvas.style.height).toBe("240px");
      expect(pdfMocks.pageRender.mock.calls[0][0].canvas).toBe(canvas);
      expect(pdfMocks.pageRender.mock.calls[0][0].canvasContext).toBeUndefined();
      expect(pdfMocks.pageRender.mock.calls[0][0].transform).toEqual([
        2, 0, 0, 2, 0, 0,
      ]);
      expect(pdfMocks.streamTextContent).toHaveBeenCalledWith({
        includeMarkedContent: true,
        disableNormalization: true,
      });
    } finally {
      if (originalDpr) {
        Object.defineProperty(window, "devicePixelRatio", originalDpr);
      } else {
        delete (window as unknown as Record<string, unknown>).devicePixelRatio;
      }
    }
  });

  it("renders PDF annotation links and jumps to internal destinations", async () => {
    const destinationRef = { num: 5, gen: 0 };
    pdfMocks.getAnnotations.mockResolvedValue([{ id: "link-1", dest: "sec" }]);
    pdfMocks.getDestination.mockResolvedValue([
      destinationRef,
      { name: "XYZ" },
      0,
      240,
      null,
    ]);
    pdfMocks.getPageIndex.mockResolvedValue(2);
    pdfMocks.annotationLayerRender.mockImplementation(
      async (
        params: {
          annotations: Array<{ dest?: string }>;
          linkService: {
            getDestinationHash: (dest: string) => string;
            goToDestination: (dest: string) => Promise<void>;
          };
        },
        div: HTMLDivElement,
      ) => {
        div.replaceChildren();
        for (const annotation of params.annotations) {
          if (!annotation.dest) continue;
          const section = document.createElement("section");
          section.className = "linkAnnotation";
          const link = document.createElement("a");
          link.href = params.linkService.getDestinationHash(annotation.dest);
          link.onclick = () => {
            void params.linkService.goToDestination(annotation.dest!);
            return false;
          };
          section.append(link);
          div.append(section);
        }
      },
    );
    mockPdfDocument(3);

    const { container } = render(<PdfViewer path="/w/links.pdf" />);

    expect(await screen.findByLabelText("Page number")).toHaveValue("1");
    await waitFor(() =>
      expect(container.querySelector(".pdf-annotation-layer a")).not.toBeNull(),
    );
    const scroll = container.querySelector(".pdf-scroll") as HTMLDivElement;
    const targetPage = container.querySelector(
      '[data-page="3"]',
    ) as HTMLDivElement;
    Object.defineProperty(scroll, "clientWidth", { value: 900 });
    Object.defineProperty(targetPage, "offsetWidth", { value: 600 });
    scroll.scrollLeft = 120;
    fireEvent.click(container.querySelector(".pdf-annotation-layer a")!);

    await waitFor(() =>
      expect(screen.getByLabelText("Page number")).toHaveValue("3"),
    );
    expect(pdfMocks.getDestination).toHaveBeenCalledWith("sec");
    expect(pdfMocks.getPageIndex).toHaveBeenCalledWith(destinationRef);
    expect(scroll.scrollLeft).toBe(0);

    // A destination page lookup can finish after the reader has already
    // resumed scrolling. The stale completion must not jump back.
    const destinationPage = await pdfMocks.getPage(3);
    let resolveDestination!: (page: typeof destinationPage) => void;
    const delayedDestination = new Promise<typeof destinationPage>((resolve) => {
      resolveDestination = resolve;
    });
    // Delay only page-3 lookups: an arg-blind mockReturnValueOnce can be
    // consumed by an unrelated render-effect getPage, letting the destination
    // resolve before the wheel gesture and silently invalidating the test.
    pdfMocks.getPage.mockImplementation((pageNumber: number) =>
      pageNumber === 3
        ? delayedDestination
        : Promise.resolve(destinationPage),
    );
    const callsBeforeDelayedJump = pdfMocks.getPage.mock.calls.length;
    scroll.scrollTop = 77;
    fireEvent.click(container.querySelector(".pdf-annotation-layer a")!);
    await waitFor(() =>
      expect(pdfMocks.getPage.mock.calls.length).toBe(
        callsBeforeDelayedJump + 1,
      ),
    );
    fireEvent.wheel(scroll, { deltaY: 12 });
    resolveDestination(destinationPage);
    await delayedDestination;
    await Promise.resolve();
    await Promise.resolve();
    expect(scroll.scrollTop).toBe(77);
  });

  it.each(["wheel", "new link", "zoom", "keyboard"])(
    "ignores a late named destination after %s",
    async (action) => {
      mockPdfDocument(4);
      const { container } = render(<PdfViewer path="/w/late.pdf" />);
      await waitFor(() =>
        expect(pdfMocks.annotationLayerRender).toHaveBeenCalled(),
      );
      const { linkService } = pdfMocks.annotationLayerRender.mock.calls[0][0];
      let resolve!: (dest: unknown[]) => void;
      pdfMocks.getDestination.mockReturnValue(
        new Promise<unknown[]>((done) => {
          resolve = done;
        }),
      );
      const pending = linkService.goToDestination("slow");
      const wrap = container.querySelector(".pdf-scroll")!;
      if (action === "wheel") fireEvent.wheel(wrap, { deltaY: 30 });
      if (action === "keyboard") fireEvent.keyDown(wrap, { key: "ArrowDown" });
      if (action === "zoom") fireEvent.click(screen.getByLabelText("Zoom in"));
      if (action === "new link") {
        await act(() =>
          linkService.goToDestination([1, { name: "XYZ" }, 0, 50, null]),
        );
      }
      await act(async () => {
        resolve([3, { name: "XYZ" }, 0, 150, 3]);
        await pending;
      });
      expect(screen.getByLabelText("Page number")).toHaveValue(
        action === "new link" ? "2" : "1",
      );
      expect(
        wrap.parentElement?.querySelector(".pdf-zoom-indicator"),
      ).toHaveTextContent(action === "zoom" ? "125%" : "100%");
    },
  );

  it("prevents a delayed indirect reference from replacing a toolbar jump", async () => {
    mockPdfDocument(4);
    render(<PdfViewer path="/w/late-ref.pdf" />);
    await waitFor(() =>
      expect(pdfMocks.annotationLayerRender).toHaveBeenCalled(),
    );
    const { linkService } = pdfMocks.annotationLayerRender.mock.calls[0][0];
    let resolve!: (page: number) => void;
    pdfMocks.getPageIndex.mockReturnValue(
      new Promise<number>((done) => {
        resolve = done;
      }),
    );
    const pending = linkService.goToDestination([
      { num: 17, gen: 0 },
      { name: "XYZ" },
      10,
      10,
      2,
    ]);
    await waitFor(() => expect(pdfMocks.getPageIndex).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByLabelText("Next page"));
    await act(async () => {
      resolve(3);
      await pending;
    });
    expect(screen.getByLabelText("Page number")).toHaveValue("2");
  });

  it("uses PDF user units for text and link coordinates at non-default zoom", async () => {
    mockPdfDocument(1);
    const getViewport = pdfMocks.getViewport.getMockImplementation()!;
    pdfMocks.getViewport.mockImplementation((args) => ({
      ...getViewport(args),
      userUnit: 2,
      rotation: 90,
    }));
    const { container } = render(<PdfViewer path="/w/units.pdf" />);
    await waitFor(() =>
      expect(pdfMocks.annotationLayerRender).toHaveBeenCalled(),
    );
    fireEvent.click(screen.getByLabelText("Zoom in"));
    await waitFor(() =>
      expect(pdfMocks.annotationLayerRender).toHaveBeenCalledTimes(2),
    );
    for (const selector of [".pdf-text-layer", ".pdf-annotation-layer"]) {
      const el = container.querySelector<HTMLElement>(selector)!;
      expect(el.style.getPropertyValue("--scale-factor")).toBe("2.5");
    }
    for (const rotation of [90, 180, 270]) {
      expect(globalCss).toContain(
        `:is(.pdf-text-layer, .pdf-annotation-layer)[data-main-rotation="${rotation}"]`,
      );
    }
  });

  it("uses the destination page's real dimensions when fitting a distant page", async () => {
    mockPdfDocument(8);
    const { container } = render(<PdfViewer path="/w/fit-mixed.pdf" />);
    await waitFor(() =>
      expect(pdfMocks.annotationLayerRender).toHaveBeenCalled(),
    );
    const { linkService } = pdfMocks.annotationLayerRender.mock.calls[0][0];
    const page = await pdfMocks.getPage(1);
    pdfMocks.getPage.mockResolvedValue({
      ...page,
      getViewport: ({ scale }: { scale: number }) => ({
        ...pdfMocks.getViewport({ scale }),
        width: 800 * scale,
        height: 300 * scale,
      }),
    });
    const wrap = container.querySelector(".pdf-scroll")!;
    Object.defineProperties(wrap, {
      clientWidth: { value: 424 },
      clientHeight: { value: 324 },
    });
    const target = container.querySelector('[data-page="8"]')!;
    Object.defineProperties(target, {
      offsetWidth: { value: 180 },
      offsetHeight: { value: 240 },
    });
    await act(() => linkService.goToDestination([7, { name: "Fit" }]));
    await waitFor(() => expect(target).toHaveStyle({ width: "400px" }));
    expect(screen.getByLabelText("Page number")).toHaveValue("8");
  });

  it("retains the centered link's page number until manual scrolling", async () => {
    mockPdfDocument(3);
    const { container } = render(<PdfViewer path="/w/target.pdf" />);
    await waitFor(() =>
      expect(pdfMocks.annotationLayerRender).toHaveBeenCalled(),
    );
    const { linkService } = pdfMocks.annotationLayerRender.mock.calls[0][0];
    const wrap = container.querySelector(".pdf-scroll")!;
    Object.defineProperty(wrap, "clientHeight", { value: 200 });
    container
      .querySelectorAll<HTMLElement>(".pdf-page-layer")
      .forEach((el, i) => {
        const top = 12 + i * 252;
        Object.defineProperties(el, {
          offsetTop: { value: top },
          offsetHeight: { value: 240 },
        });
        el.getBoundingClientRect = () =>
          new DOMRect(12, top - wrap.scrollTop, 180, 240);
      });
    await act(() =>
      linkService.goToDestination([1, { name: "XYZ" }, 0, 220, null]),
    );
    await waitFor(() => expect(wrap.scrollTop).toBe(178));
    await act(async () => {
      fireEvent.scroll(wrap);
      await new Promise(requestAnimationFrame);
    });
    expect(screen.getByLabelText("Page number")).toHaveValue("2");
    wrap.scrollTop = 100;
    fireEvent.scroll(wrap);
    await waitFor(() =>
      expect(screen.getByLabelText("Page number")).toHaveValue("1"),
    );
  });

  it("renders links independently of text extraction", async () => {
    mockPdfDocument(1);
    pdfMocks.textContent.mockRejectedValue(new Error("corrupt text"));
    render(<PdfViewer path="/w/partial.pdf" />);
    expect(await screen.findByRole("alert")).toHaveTextContent("corrupt text");
    expect(pdfMocks.annotationLayerRender).toHaveBeenCalledOnce();
  });

  it("shares a pending page scan and cancels it on close, releasing the canvas on unmount", async () => {
    const cancel = vi.fn();
    const scans = vi.fn();
    pdfMocks.streamTextContent.mockImplementation(({ includeMarkedContent }) =>
      new ReadableStream({
        start(controller) {
          if (includeMarkedContent) controller.close();
          else scans();
        },
        cancel,
      }),
    );
    mockPdfDocument(1);
    const { container, unmount } = render(<PdfViewer path="/w/long.pdf" />);
    await screen.findByLabelText("Page number");
    fireEvent.click(screen.getByRole("button", { name: "Find in document" }));
    const input = screen.getByRole("textbox", { name: "Find in document" });
    fireEvent.change(input, { target: { value: "a" } });
    await waitFor(() => expect(scans).toHaveBeenCalledTimes(1));
    fireEvent.change(input, { target: { value: "ab" } });
    await new Promise((resolve) => setTimeout(resolve, 220));
    expect(scans).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Close find" }));
    await waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));
    const canvas = container.querySelector("canvas")!;
    expect(canvas.width).toBeGreaterThan(0);
    unmount();
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
  });

  it("finds text and navigates matches via the find bar", async () => {
    pdfMocks.textContent.mockResolvedValue({
      items: [{ str: "the quick brown fox the" }],
      styles: {},
    });
    mockPdfDocument(1);

    render(<PdfViewer path="/w/find.pdf" />);
    await screen.findByLabelText("Page number");

    // Opening find reveals the input; "the" matches twice on the page.
    fireEvent.click(screen.getByRole("button", { name: "Find in document" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Find in document" }), {
      target: { value: "the" },
    });
    expect(await screen.findByText("1 of 2")).toBeInTheDocument();

    // Next wraps around; Escape closes the bar.
    fireEvent.click(screen.getByRole("button", { name: "Next match" }));
    expect(await screen.findByText("2 of 2")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Next match" }));
    expect(await screen.findByText("1 of 2")).toBeInTheDocument();

    fireEvent.keyDown(
      screen.getByRole("textbox", { name: "Find in document" }),
      { key: "Escape" },
    );
    expect(
      screen.queryByRole("textbox", { name: "Find in document" }),
    ).not.toBeInTheDocument();
  });

  it("reports no results for a query that is not present", async () => {
    pdfMocks.textContent.mockResolvedValue({
      items: [{ str: "lorem ipsum" }],
      styles: {},
    });
    mockPdfDocument(1);

    render(<PdfViewer path="/w/none.pdf" />);
    await screen.findByLabelText("Page number");

    fireEvent.click(screen.getByRole("button", { name: "Find in document" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Find in document" }), {
      target: { value: "zzz" },
    });
    expect(await screen.findByText("No results")).toBeInTheDocument();
  });

  it("scrolls the page pane on arrow/Page keys when the viewer is focused", async () => {
    mockPdfDocument(3);

    const { container } = render(<PdfViewer path="/w/keys.pdf" />);
    await screen.findByLabelText("Page number");
    const viewer = container.querySelector(".pdf-viewer") as HTMLElement;
    const scroll = container.querySelector(".pdf-scroll") as HTMLDivElement;
    Object.defineProperty(scroll, "clientHeight", {
      configurable: true,
      value: 600,
    });

    // Clicking a page must move focus to the viewer so keys reach the pane.
    fireEvent.pointerDown(scroll);
    expect(document.activeElement).toBe(viewer);

    fireEvent.keyDown(viewer, { key: "ArrowDown" });
    expect(scroll.scrollTop).toBe(48);
    fireEvent.keyDown(viewer, { key: "PageDown" });
    expect(scroll.scrollTop).toBe(48 + 552);
    fireEvent.keyDown(viewer, { key: "ArrowRight" });
    expect(scroll.scrollLeft).toBe(48);
    fireEvent.keyDown(viewer, { key: "End" });
    expect(scroll.scrollTop).toBe(scroll.scrollHeight);
    fireEvent.keyDown(viewer, { key: "Home" });
    expect(scroll.scrollTop).toBe(0);
  });

  it("does not scroll on Space when a toolbar button is focused", async () => {
    mockPdfDocument(1);

    const { container } = render(<PdfViewer path="/w/button-keys.pdf" />);
    const next = await screen.findByLabelText("Next page");
    const scroll = container.querySelector(".pdf-scroll") as HTMLDivElement;
    next.focus();
    fireEvent.keyDown(next, { key: " " });
    expect(scroll.scrollTop).toBe(0);
  });

  it("blocks unsafe external link schemes in annotations", async () => {
    pdfMocks.getAnnotations.mockResolvedValue([{ id: "link-1" }]);
    pdfMocks.annotationLayerRender.mockImplementation(
      async (
        params: {
          linkService: {
            addLinkAttributes: (link: HTMLAnchorElement, url: string) => void;
          };
        },
        div: HTMLDivElement,
      ) => {
        div.replaceChildren();
        for (const url of [
          "https://example.com",
          "javascript:alert(1)",
          "file:///etc/passwd",
        ]) {
          const link = document.createElement("a");
          params.linkService.addLinkAttributes(link, url);
          div.append(link);
        }
      },
    );
    mockPdfDocument(1);

    const { container } = render(<PdfViewer path="/w/schemes.pdf" />);
    await waitFor(() =>
      expect(
        container.querySelectorAll<HTMLAnchorElement>(
          ".pdf-annotation-layer a",
        ),
      ).toHaveLength(3),
    );
    const [safe, js, file] = Array.from(
      container.querySelectorAll<HTMLAnchorElement>(".pdf-annotation-layer a"),
    );
    expect(safe.href).toBe("https://example.com/");
    expect(js.getAttribute("href")).toBe("");
    expect(js.title).toBe("Disabled: javascript:alert(1)");
    expect(file.getAttribute("href")).toBe("");
  });

  it("positions the scroll pane so page offsetTop matches scroll coordinates", () => {
    // pageAtVerticalOffset compares pageEl.offsetTop against wrap.scrollTop.
    // That only works when .pdf-scroll is the pages' offsetParent — i.e. the
    // rule must keep `position: relative`; otherwise offsetTop resolves against
    // a higher positioned ancestor and the page math is biased by the height of
    // the toolbar/panel header in between.
    const rule = /\.pdf-scroll\s*\{([^}]*)\}/.exec(globalCss);
    expect(rule?.[1]).toMatch(/position:\s*relative/);
  });

  it("clamps a link destination above the page top to the page top", async () => {
    // Mock page height is 240; y=300 in PDF space lands above the page top.
    // pdf.js clamps such offsets at 0 — without the clamp the jump would scroll
    // into the previous page and report the wrong page.
    const dest = [1, { name: "XYZ" }, 0, 300, null];
    pdfMocks.getAnnotations.mockResolvedValue([{ id: "link-1", dest }]);
    pdfMocks.annotationLayerRender.mockImplementation(
      async (
        params: {
          annotations: Array<{ dest?: unknown[] }>;
          linkService: {
            getDestinationHash: (d: unknown) => string;
            goToDestination: (d: unknown) => Promise<void>;
          };
        },
        div: HTMLDivElement,
      ) => {
        div.replaceChildren();
        for (const annotation of params.annotations) {
          if (!annotation.dest) continue;
          const section = document.createElement("section");
          section.className = "linkAnnotation";
          const link = document.createElement("a");
          link.href = params.linkService.getDestinationHash(annotation.dest);
          link.onclick = () => {
            void params.linkService.goToDestination(annotation.dest!);
            return false;
          };
          section.append(link);
          div.append(section);
        }
      },
    );
    mockPdfDocument(2);

    const { container } = render(<PdfViewer path="/w/clamp.pdf" />);
    await waitFor(() =>
      expect(
        container.querySelector(".pdf-annotation-layer a"),
      ).not.toBeNull(),
    );
    const scroll = container.querySelector(".pdf-scroll") as HTMLDivElement;
    const page2 = container.querySelector('[data-page="2"]') as HTMLElement;
    // Page 2 sits at scroll-space top 1000. The rect must stay viewport-relative
    // (top = 1000 - scrollTop): a constant top would break pageOffset's
    // rect.top + scrollTop invariant and let the scroll-anchor re-pin compound
    // scrollTop on every pageSizes commit.
    page2.getBoundingClientRect = () =>
      ({
        top: 1000 - scroll.scrollTop,
        left: 12,
        width: 180,
        height: 240,
        right: 192,
        bottom: 1240 - scroll.scrollTop,
        x: 12,
        y: 1000 - scroll.scrollTop,
        toJSON: () => ({}),
      }) as DOMRect;

    fireEvent.click(container.querySelector(".pdf-annotation-layer a")!);

    // Destination top converts to -60 (300 - 240 above the page); the clamped
    // scroll lands at page top minus padding, not 60px into the previous page.
    await waitFor(() => expect(scroll.scrollTop).toBe(1000 - 12));
    await waitFor(() =>
      expect(screen.getByLabelText("Page number")).toHaveValue("2"),
    );
  });

  it.each([400, 268])("keeps the link destination centered in a %ipx pane after page measurement", async (height) => {
    const dest = [1, { name: "XYZ" }, 0, 120, null];
    pdfMocks.getAnnotations.mockResolvedValue([{ id: "link-1", dest }]);
    pdfMocks.annotationLayerRender.mockImplementation(
      async (
        params: {
          annotations: Array<{ dest?: unknown[] }>;
          linkService: {
            getDestinationHash: (d: unknown) => string;
            goToDestination: (d: unknown) => Promise<void>;
          };
        },
        div: HTMLDivElement,
      ) => {
        div.replaceChildren();
        for (const annotation of params.annotations) {
          if (!annotation.dest) continue;
          const section = document.createElement("section");
          section.className = "linkAnnotation";
          const link = document.createElement("a");
          link.href = params.linkService.getDestinationHash(annotation.dest);
          link.onclick = () => {
            void params.linkService.goToDestination(annotation.dest!);
            return false;
          };
          section.append(link);
          div.append(section);
        }
      },
    );
    mockPdfDocument(2);

    const { container } = render(<PdfViewer path="/w/center.pdf" />);
    await waitFor(() =>
      expect(
        container.querySelector(".pdf-annotation-layer a"),
      ).not.toBeNull(),
    );
    const scroll = container.querySelector(".pdf-scroll") as HTMLDivElement;
    const page2 = container.querySelector('[data-page="2"]') as HTMLElement;
    // Page 2 sits at scroll-space top 1000 with a 12px inter-page gap.
    // Viewport-relative rect (see the clamp test) so pageOffset stays stable
    // across scroll-anchor re-pins.
    page2.getBoundingClientRect = () =>
      ({
        top: 1000 - scroll.scrollTop,
        left: 12,
        width: 180,
        height: 240,
        right: 192,
        bottom: 1240 - scroll.scrollTop,
        x: 12,
        y: 1000 - scroll.scrollTop,
        toJSON: () => ({}),
      }) as DOMRect;
    Object.defineProperty(scroll, "clientHeight", { value: height });
    if (height === 268) {
      // The visible region begins at y=992, in the gap between pages.
      const first = container.querySelector('[data-page="1"]') as HTMLElement;
      Object.defineProperties(first, { offsetTop: { value: 748 }, offsetHeight: { value: 240 } });
      Object.defineProperties(page2, { offsetTop: { value: 1000 }, offsetHeight: { value: 240 } });
    }

    // Settle the destination and the subsequent render/size commit before
    // checking the final scroll. A transient correct first write is insufficient.
    await act(async () => {
      fireEvent.click(container.querySelector(".pdf-annotation-layer a")!);
    });
    expect(pdfMocks.pageRender).toHaveBeenCalledTimes(2);
    // PDF y=120 maps to y=1120. Center it in the visible 12..height region.
    expect(scroll.scrollTop).toBe(1120 - 12 - (height - 12) / 2);
    expect(screen.getByLabelText("Page number")).toHaveValue("2");
  });

  it("keeps a centered page centered when zooming past the pane width", async () => {
    usePreviewStore
      .getState()
      .setViewState("/w/centered-zoom.pdf", { page: 1, zoom: 3 });
    mockPdfDocument(1);

    const { container } = render(<PdfViewer path="/w/centered-zoom.pdf" />);
    await screen.findByLabelText("Page 1 text");
    const scroll = container.querySelector(".pdf-scroll") as HTMLDivElement;
    const page = container.querySelector('[data-page="1"]') as HTMLElement;
    const paneWidth = 600;
    const pad = 12; // jsdom has no layout; scrollPadding falls back to 12
    const available = paneWidth - pad * 2;
    Object.defineProperty(scroll, "clientWidth", {
      configurable: true,
      value: paneWidth,
    });
    scroll.getBoundingClientRect = () =>
      ({
        top: 0,
        left: 0,
        width: paneWidth,
        height: 800,
        right: paneWidth,
        bottom: 800,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    // Mirror the margin-inline:auto layout: centered while the box fits the
    // pane, pinned to the padding edge once it overflows.
    page.getBoundingClientRect = () => {
      const w = Number.parseFloat(page.style.width) || 0;
      const left = pad + (w <= available ? (available - w) / 2 : 0);
      return {
        top: pad,
        left,
        width: w,
        height: w * (240 / 180),
        right: left + w,
        bottom: 1000,
        x: left,
        y: pad,
        toJSON: () => ({}),
      } as DOMRect;
    };
    Object.defineProperty(page, "offsetTop", {
      configurable: true,
      value: pad,
    });
    Object.defineProperty(page, "offsetHeight", {
      configurable: true,
      value: 720,
    });
    // 180x240 page at zoom 3 -> 540px box, which still fits the 576px pane.
    await waitFor(() => expect(page.style.width).toBe("540px"));

    fireEvent.click(screen.getByLabelText("Zoom in"));
    // Zoom 3.75 -> 675px box, now overflowing: the point that was centered must
    // stay centered rather than snapping the content to the left edge.
    await waitFor(() => expect(page.style.width).toBe("675px"));
    expect(scroll.scrollLeft).toBeCloseTo(pad + 675 / 2 - paneWidth / 2, 5);
    expect(screen.getByLabelText("Page number")).toHaveValue("1");
  });
});
