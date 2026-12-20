// The open-editors tab strip: one tab per open document, with an active
// indicator, an unsaved (dirty) dot, per-tab close buttons, and editor actions.
// Reads and drives editor state via useEditorStore.

import { memo, useLayoutEffect, useMemo, useRef } from "react";
import { Icon } from "./Icon";
import {
  isInlinePreviewPath,
  isTexSourcePath,
} from "../lib/fileTypes";
import { runActiveCode } from "../lib/codeRun";
import { runLatexBuild } from "../lib/latexBuild";
import { hasRunProfileForDoc } from "../lib/runProfiles";
import {
  closeWithConfirm,
  documentRows,
  isDirty,
  useEditorStore,
} from "../state/editorStore";
import { useLayoutStore } from "../state/layoutStore";
import { useOutputStore } from "../state/outputStore";
import {
  useContextMenuStore,
  type ContextMenuItem,
} from "../state/contextMenuStore";

import { wheelPixels } from "../lib/wheel";

// Keep a usable drag target even with hundreds of tabs. The idle timeout
// covers WebViews and gestures that do not dispatch scrollend.
const MIN_THUMB_WIDTH_PX = 24;
const SCROLL_IDLE_MS = 450;

function revealActiveTab(list: HTMLDivElement) {
  list.querySelector(".tab.active")?.scrollIntoView?.({
    inline: "nearest",
    block: "nearest",
  });
}

// WebKit can keep its overlay scrollbar on top of tab names while the
// pointer is over the strip. Leave scrolling native and show a thin thumb
// at the bottom only while moving. Avoid rendering every tab on each frame.
function useTabScrolling() {
  const tabListRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const list = tabListRef.current!;
    const thumb = thumbRef.current!;
    let idleTimer: number | undefined;
    let drag: { id: number; x: number; left: number; scale: number } | null =
      null;

    function hide() {
      window.clearTimeout(idleTimer);
      thumb.removeAttribute("data-scrolling");
    }

    function onScrollEnd() {
      if (!drag) hide();
    }

    function show() {
      const width = list.clientWidth;
      const total = list.scrollWidth;
      if (!width || total <= width) return hide();
      // Keep a grab target even for hundreds of tabs. The thumb must
      // still have room to travel across a very narrow editor.
      const size = Math.max(Math.min(MIN_THUMB_WIDTH_PX, width / 2), (width * width) / total);
      const progress = Math.max(
        0,
        Math.min(1, list.scrollLeft / (total - width)),
      );
      thumb.style.width = size + "px";
      thumb.style.transform = `translateX(${(width - size) * progress}px)`;
      thumb.setAttribute("data-scrolling", "");
      window.clearTimeout(idleTimer);
      // Bridge short pauses within a wheel gesture, including momentum.
      if (!drag) idleTimer = window.setTimeout(hide, SCROLL_IDLE_MS);
    }

    function onWheel(event: WheelEvent) {
      // The browser already handles horizontal gestures. React's delegated
      // wheel listener is passive and cannot cancel a second horizontal move.
      if (event.ctrlKey || event.defaultPrevented) return;
      const horizontal = Math.abs(event.deltaX) >= Math.abs(event.deltaY);
      // The thumb is a sibling of the scrollable element. When it moves
      // under the pointer, forward both axes so the gesture continues.
      if (horizontal && event.currentTarget !== thumb) return;
      if (list.scrollWidth <= list.clientWidth) return;
      const before = list.scrollLeft;
      list.scrollLeft += wheelPixels(
        horizontal ? event.deltaX : event.deltaY,
        event.deltaMode,
        list,
        list.clientWidth,
      );
      if (event.cancelable && list.scrollLeft !== before)
        event.preventDefault();
    }

    function startDrag(event: PointerEvent) {
      if (event.button !== 0 || drag) return;
      const travel = list.clientWidth - thumb.getBoundingClientRect().width;
      if (travel <= 0 || list.scrollWidth <= list.clientWidth) return;
      thumb.setPointerCapture(event.pointerId);
      drag = {
        id: event.pointerId,
        x: event.clientX,
        left: list.scrollLeft,
        scale: (list.scrollWidth - list.clientWidth) / travel,
      };
      window.clearTimeout(idleTimer);
    }
    function moveDrag(event: PointerEvent) {
      if (drag?.id === event.pointerId) {
        list.scrollLeft = drag.left + (event.clientX - drag.x) * drag.scale;
      }
    }
    function endDrag(event: PointerEvent) {
      if (drag?.id !== event.pointerId) return;
      drag = null;
      show();
    }

    const resize = new ResizeObserver(() => {
      hide();
      revealActiveTab(list);
    });
    resize.observe(list);
    list.addEventListener("wheel", onWheel, { passive: false });
    list.addEventListener("scroll", show);
    list.addEventListener("scrollend", onScrollEnd);
    thumb.addEventListener("wheel", onWheel, { passive: false });
    thumb.addEventListener("pointerdown", startDrag);
    thumb.addEventListener("pointermove", moveDrag);
    thumb.addEventListener("lostpointercapture", endDrag);
    return () => {
      resize.disconnect();
      hide();
      list.removeEventListener("wheel", onWheel);
      list.removeEventListener("scroll", show);
      list.removeEventListener("scrollend", onScrollEnd);
      thumb.removeEventListener("wheel", onWheel);
      thumb.removeEventListener("pointerdown", startDrag);
      thumb.removeEventListener("pointermove", moveDrag);
      thumb.removeEventListener("lostpointercapture", endDrag);
    };
  }, []);

  return { tabListRef, thumbRef };
}

// Typing replaces the docs array. Only labels whose visible state changed
// need to update.
const TabLabel = memo(function TabLabel({
  path,
  name,
  dirty,
  active,
}: {
  path: string;
  name: string;
  dirty: boolean;
  active: boolean;
}) {
  const setActive = useEditorStore((s) => s.setActive);
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      className="tab-label"
      title={path}
      onClick={() => setActive(path)}
    >
      {dirty && (
        <span className="tab-dirty" aria-hidden="true">
          ●
        </span>
      )}
      <span className="tab-name">{name}</span>
    </button>
  );
});

export function TabBar() {
  const docs = useEditorStore(
    useMemo(
      () =>
        documentRows(
          (doc) => ({
            path: doc.path,
            name: doc.name,
            kind: doc.kind,
            language: doc.language,
            dirty: isDirty(doc),
          }),
          (row, doc) =>
            row.path === doc.path &&
            row.name === doc.name &&
            row.kind === doc.kind &&
            row.language === doc.language &&
            row.dirty === isDirty(doc),
        ),
      [],
    ),
  );
  const activePath = useEditorStore((s) => s.activePath);
  const closeAllDocs = useEditorStore((s) => s.closeAllDocs);
  const editorPreview = useLayoutStore((s) => s.editorPreview);
  const toggleEditorPreview = useLayoutStore((s) => s.toggleEditorPreview);
  const outputRunning = useOutputStore((s) => s.running);

  const { tabListRef, thumbRef } = useTabScrolling();
  const activeDoc = docs.find((d) => d.path === activePath);
  const activeDirty = activeDoc?.dirty;

  useLayoutEffect(() => {
    if (tabListRef.current) revealActiveTab(tabListRef.current);
  }, [activePath, activeDirty, docs.length, tabListRef]);

  const canPreview = !!activeDoc && isInlinePreviewPath(activeDoc.path);
  const canLatexPreview =
    activeDoc?.kind === "text" && isTexSourcePath(activeDoc.path);
  const canRun = hasRunProfileForDoc(activeDoc);
  const previewing = canPreview && editorPreview;

  function openTabMenu(e: React.MouseEvent, path: string) {
    e.preventDefault();
    const store = useEditorStore.getState();
    const items: ContextMenuItem[] = [
      {
        label: "Close",
        run: () => void closeWithConfirm(path),
      },
      {
        label: "Close Others",
        run: () => void store.closeOtherDocs(path),
        separatorBefore: true,
      },
      { label: "Close to the Right", run: () => void store.closeDocsToRight(path) },
      { label: "Close Saved", run: () => void store.closeSavedDocs() },
      { label: "Close All", run: () => void store.closeAllDocs() },
    ];
    useContextMenuStore.getState().openMenu(e.clientX, e.clientY, items);
  }

  return (
    <div className="tab-bar">
      <div
        className="tab-list"
        role="tablist"
        aria-label="Open editors"
        ref={tabListRef}
      >
        {docs.map((doc) => {
          const active = doc.path === activePath;
          return (
            <div
              className={"tab" + (active ? " active" : "")}
              key={doc.path}
              onContextMenu={(e) => openTabMenu(e, doc.path)}
              // Middle-click closes the tab (VS Code behavior), with the same
              // dirty-confirm path as the close button.
              onAuxClick={(e) => {
                if (e.button === 1) {
                  e.preventDefault();
                  void closeWithConfirm(doc.path);
                }
              }}
            >
              <TabLabel
                path={doc.path}
                name={doc.name}
                active={active}
                dirty={doc.dirty}
              />
              <button
                type="button"
                className="tab-close icon-button"
                aria-label={`Close ${doc.name}`}
                onClick={() => void closeWithConfirm(doc.path)}
              >
                <Icon name="close" size={12} />
              </button>
            </div>
          );
        })}
      </div>
      <div ref={thumbRef} className="tab-scroll-thumb" aria-hidden="true" />
      <div className="tab-actions" aria-label="Editor actions">
        {canPreview && (
          <button
            type="button"
            className={"tab-action" + (previewing ? " active" : "")}
            aria-label={previewing ? "Show Source" : "Open Preview"}
            aria-pressed={previewing}
            title="Toggle Preview (⌘/Ctrl+Shift+V)"
            onClick={() => toggleEditorPreview()}
          >
            <Icon name={previewing ? "edit" : "preview"} size={14} />
            <span>{previewing ? "Edit" : "Preview"}</span>
          </button>
        )}
        {!canPreview && canLatexPreview && activeDoc && (
          <button
            type="button"
            className="tab-action"
            aria-label="Preview LaTeX PDF"
            title="Compile and Preview LaTeX PDF"
            disabled={outputRunning}
            onClick={() =>
              void runLatexBuild({ targetPath: activeDoc.path })
            }
          >
            <Icon name="preview" size={14} />
            <span>Preview</span>
          </button>
        )}
        {!canPreview && !canLatexPreview && canRun && (
          <button
            type="button"
            className="tab-action"
            aria-label="Run File or Selection"
            title="Run File or Selection"
            disabled={outputRunning}
            onClick={() => void runActiveCode()}
          >
            <Icon name="run" size={14} />
            <span>Run</span>
          </button>
        )}
        <button
          type="button"
          className="tab-close-all icon-button"
          aria-label="Close All Editors"
          title="Close All Editors"
          onClick={() => void closeAllDocs()}
        >
          <Icon name="close-all" size={15} />
        </button>
      </div>
    </div>
  );
}
