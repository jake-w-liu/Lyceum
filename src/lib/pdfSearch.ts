// Find-in-PDF helpers. The viewer builds a per-page text index from pdf.js text
// content (`buildPageIndex`) and locates case-insensitive matches across the
// whole document (`findMatches`). Highlight geometry is derived later from the
// rendered text layer (`matchRectsForPage`) rather than from text-item
// transforms, so it stays accurate under any zoom/rotation the browser applied.

import { normalizePdfUnicode } from "./pdfTextSelection";

/** Just enough of pdf.js `TextContent` to read item strings. Items are typed
 *  loosely (`unknown`) because the real array mixes text items with
 *  marked-content markers that carry no `str`; `buildPageIndex` guards for it. */
export interface PdfTextContent {
  items: readonly unknown[];
}

export interface PdfPageIndex {
  pageNumber: number;
  /** Lowercased concatenation of the page's text items, matching the order the
   *  text layer appends its spans so occurrence ordinals line up with the DOM. */
  lower: string;
}

export interface PdfMatch {
  pageNumber: number;
  /** Zero-based ordinal of this match among matches on its own page — used to
   *  re-locate it in the rendered text layer for highlighting. */
  occurrence: number;
}

// Case-fold for search. Beyond toLowerCase, canonicalize the Greek word-final
// sigma ς (U+03C2) to medial σ (U+03C3): capital Σ lowercases to one or the other
// depending on the following letter (the Unicode Final_Sigma rule), so the
// whole-string fold in buildPageIndex and the per-text-node fold in
// matchRectsForPage otherwise diverge at an item boundary and the highlight is
// dropped/misplaced. Same-length substitution, so offset maps stay valid.
export function foldCase(s: string): string {
  return normalizePdfUnicode(s).toLowerCase().replace(/ς/g, "σ");
}

export function buildPageIndex(
  pageNumber: number,
  content: PdfTextContent,
): PdfPageIndex {
  let text = "";
  for (const item of content.items) {
    const str = (item as { str?: unknown } | null)?.str;
    if (typeof str === "string") text += str;
  }
  return { pageNumber, lower: foldCase(text) };
}

/** Upper bound on collected matches. Caps the matches array and the highlight
 *  DOM nodes it drives, so a very common query (e.g. "e") over a large document
 *  can't blow up memory. Reaching it is surfaced in the UI as "N+". */
export const MAX_PDF_MATCHES = 1000;

/** Non-overlapping, case-insensitive matches of `rawQuery`, in reading order
 *  (page, then position), capped at `limit`. Returns [] for an empty query. */
export function findMatches(
  index: PdfPageIndex[],
  rawQuery: string,
  limit: number = MAX_PDF_MATCHES,
): PdfMatch[] {
  const query = foldCase(rawQuery);
  if (!query || !(limit > 0)) return [];
  const matches: PdfMatch[] = [];
  for (const page of index) {
    let from = 0;
    let occurrence = 0;
    for (;;) {
      const at = page.lower.indexOf(query, from);
      if (at === -1) break;
      matches.push({ pageNumber: page.pageNumber, occurrence });
      occurrence += 1;
      from = at + query.length; // non-overlapping
      if (matches.length >= limit) return matches;
    }
  }
  return matches;
}

/** Measure all non-overlapping matches in reading order. Walk the text layer
 * once and advance the two endpoints monotonically through the folded text.
 * Read all geometry before writing any highlight elements to the live DOM. */
export function matchRectsForPage(
  container: Node,
  query: string,
  count: number,
): DOMRect[][] {
  const q = foldCase(query);
  if (!q || count <= 0) return [];
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  const ends: number[] = [];
  let flat = "";
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const node = n as Text;
    if (!node.length) continue;
    flat += foldCase(node.data);
    nodes.push(node);
    ends.push(flat.length);
  }

  let index = 0;
  let original = 0;
  let folded = 0;
  function locate(pos: number, end: boolean): [Text, number] {
    // A start exactly between spans belongs to the next span. An end belongs
    // to the preceding span, avoiding spurious rects for a neighboring line.
    while (pos > ends[index] || (!end && pos === ends[index])) {
      index += 1;
      original = folded = 0;
    }
    const node = nodes[index];
    const base = ends[index - 1] ?? 0;
    const offset = pos - base;
    if (ends[index] - base === node.length) return [node, offset];
    // An expanding character (İ or a ligature, for example) can contain a
    // match boundary. Round out to the glyph on each side of the range.
    while (original < node.length && folded < offset) {
      const glyph = String.fromCodePoint(node.data.codePointAt(original)!);
      const next = folded + foldCase(glyph).length;
      if (next > offset) return [node, original + (end ? glyph.length : 0)];
      folded = next;
      original += glyph.length;
    }
    return [node, original];
  }

  const rects: DOMRect[][] = [];
  const range = document.createRange();
  if (typeof range.getClientRects !== "function") return rects;
  let from = 0;
  while (rects.length < count) {
    const start = flat.indexOf(q, from);
    if (start < 0) break;
    from = start + q.length;
    range.setStart(...locate(start, false));
    range.setEnd(...locate(from, true));
    rects.push(Array.from(range.getClientRects()));
  }
  return rects;
}
