import type {
  getTextContentParameters,
  PDFPageProxy,
  TextContent,
} from "pdfjs-dist/types/src/display/api";

/**
 * Read a page's text stream without relying on ReadableStream async iteration,
 * which is absent in some macOS WKWebView releases supported by Lyceum.
 */
export async function readPdfTextContent(
  page: PDFPageProxy,
  params: getTextContentParameters = {},
  signal?: AbortSignal,
): Promise<TextContent> {
  if (signal?.aborted) throw signal.reason;
  const stream = page.streamTextContent(
    params,
  ) as ReadableStream<TextContent>;
  const reader = stream.getReader();
  const cancel = () => {
    // PDF.js asserts that cancel receives an Error before marking its worker
    // stream closed. Without one, late chunks reach a closed DOM controller.
    const reason = signal?.reason instanceof Error
      ? signal.reason
      : new Error("PDF text extraction cancelled");
    void reader.cancel(reason).catch((error) => {
      console.debug("PDF text stream cancellation failed", error);
    });
  };
  signal?.addEventListener("abort", cancel, { once: true });
  const content: TextContent = {
    items: [],
    styles: Object.create(null) as TextContent["styles"],
    lang: null,
  };

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (signal?.aborted) throw signal.reason;
      if (done) return content;
      if (!value) continue;
      content.lang ??= value.lang;
      Object.assign(content.styles, value.styles);
      for (const item of value.items) content.items.push(item);
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}
