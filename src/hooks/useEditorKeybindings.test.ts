import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/ipc", () => ({ writeFile: vi.fn(async () => {}) }));
import { useOutputStore } from "../state/outputStore";
import { useLayoutStore } from "../state/layoutStore";
import { writeFile } from "../lib/ipc";
import {
  getActiveDoc,
  initialEditorData,
  isDirty,
  useEditorStore,
} from "../state/editorStore";
import {
  closeActiveTab,
  focusAdjacentTab,
  saveActiveDoc,
  saveAllDocs,
} from "./useEditorKeybindings";

const get = () => useEditorStore.getState();

beforeEach(() => {
  useEditorStore.setState(initialEditorData, false);
  vi.mocked(writeFile).mockClear();
});

describe("saveActiveDoc", () => {
  it("coalesces repeated saves and never marks a reopened tab saved", async () => {
    const path = "/w/a.ts";
    get().openDoc({ path, content: "init", language: "typescript" });
    get().updateContent(path, "first");
    let release!: () => void;
    vi.mocked(writeFile).mockReturnValueOnce(new Promise<void>((resolve) => { release = resolve; }));
    const one = saveActiveDoc();
    const two = saveActiveDoc();
    get().updateContent(path, "second");
    const count = vi.mocked(writeFile).mock.calls.length;
    release();
    await Promise.all([one, two]);
    expect(count).toBe(1);
    expect(isDirty(get().docs[0])).toBe(true);
    await saveActiveDoc();
    expect(vi.mocked(writeFile).mock.calls.map(([, text]) => text)).toEqual(["first", "second"]);
    expect(get().docs[0].savedContent).toBe("second");

    get().updateContent(path, "third");
    const three = saveActiveDoc();
    get().closeDoc(path);
    get().openDoc({ path, content: "reopened", language: "typescript" });
    await three;
    expect(get().docs[0].savedContent).toBe("reopened");
  });

  it("saves the latest remaining tabs after an earlier Save All write completes", async () => {
    for (const path of ["a", "b", "c"]) {
      get().openDoc({ path, content: "", language: "plaintext" });
      get().updateContent(path, "old");
    }
    const batch = saveAllDocs();
    get().updateContent("b", "new");
    get().closeDoc("c");
    await batch;
    expect(vi.mocked(writeFile).mock.calls).toEqual([["a", "old"], ["b", "new"]]);
  });

  it("surfaces a failed save, leaves the tab dirty, and allows a retry", async () => {
    get().openDoc({ path: "/w/a", content: "", language: "plaintext" });
    get().updateContent("/w/a", "new");
    vi.mocked(writeFile).mockRejectedValueOnce(new Error("disk full"));
    await saveActiveDoc();
    expect(isDirty(get().docs[0])).toBe(true);
    expect(useOutputStore.getState().lines.slice(-1)[0]).toMatch(/Failed to save .*disk full/);
    expect(useLayoutStore.getState().activeBottomTab).toBe("output");
    await saveActiveDoc();
    expect(isDirty(get().docs[0])).toBe(false);
  });

  it("writes the active doc and clears its dirty state", async () => {
    get().openDoc({ path: "/w/a.ts", content: "x", language: "typescript" });
    get().updateContent("/w/a.ts", "changed");
    expect(isDirty(getActiveDoc(get())!)).toBe(true);

    await saveActiveDoc();

    expect(writeFile).toHaveBeenCalledWith("/w/a.ts", "changed");
    expect(isDirty(getActiveDoc(get())!)).toBe(false);
  });

  it("is a no-op when nothing is open", async () => {
    await saveActiveDoc();
    expect(writeFile).not.toHaveBeenCalled();
  });

  it("does not rewrite a clean active document", async () => {
    get().openDoc({ path: "/w/a.ts", content: "x", language: "typescript" });

    await saveActiveDoc();

    expect(writeFile).not.toHaveBeenCalled();
  });

  it("does not save viewer tabs", async () => {
    get().openDoc({
      path: "/w/paper.pdf",
      content: "",
      language: "pdf",
      kind: "pdf",
    });

    await saveActiveDoc();

    expect(writeFile).not.toHaveBeenCalled();
  });
});

describe("saveAllDocs", () => {
  it("writes every dirty text doc and clears their dirty state", async () => {
    get().openDoc({ path: "/w/a.ts", content: "a", language: "typescript" });
    get().openDoc({ path: "/w/b.ts", content: "b", language: "typescript" });
    get().openDoc({ path: "/w/clean.ts", content: "c", language: "typescript" });
    get().updateContent("/w/a.ts", "a!");
    get().updateContent("/w/b.ts", "b!");

    await saveAllDocs();

    expect(writeFile).toHaveBeenCalledTimes(2);
    expect(writeFile).toHaveBeenCalledWith("/w/a.ts", "a!");
    expect(writeFile).toHaveBeenCalledWith("/w/b.ts", "b!");
    expect(get().docs.filter((d) => isDirty(d))).toHaveLength(0);
  });

  it("is a no-op when no docs are dirty", async () => {
    get().openDoc({ path: "/w/a.ts", content: "a", language: "typescript" });
    await saveAllDocs();
    expect(writeFile).not.toHaveBeenCalled();
  });

  it("ignores viewer (pdf/image) tabs", async () => {
    get().openDoc({ path: "/w/p.pdf", content: "", language: "pdf", kind: "pdf" });
    await saveAllDocs();
    expect(writeFile).not.toHaveBeenCalled();
  });
});

describe("focusAdjacentTab", () => {
  it("cycles forward and backward with wraparound", () => {
    get().openDoc({ path: "/a", content: "", language: "plaintext" });
    get().openDoc({ path: "/b", content: "", language: "plaintext" });
    get().setActive("/a");

    focusAdjacentTab(1);
    expect(get().activePath).toBe("/b");
    focusAdjacentTab(1);
    expect(get().activePath).toBe("/a"); // wraps
    focusAdjacentTab(-1);
    expect(get().activePath).toBe("/b"); // wraps back
  });

  it("Previous selects the last tab when no tab is active", () => {
    // Docs opened in the background (activate:false) with activePath still null —
    // reachable when a superseded open-file request resolves late.
    get().openDoc({ path: "/a", content: "", language: "plaintext", activate: false });
    get().openDoc({ path: "/b", content: "", language: "plaintext", activate: false });
    get().openDoc({ path: "/c", content: "", language: "plaintext", activate: false });
    expect(get().activePath).toBeNull();

    focusAdjacentTab(-1);
    // Must land on the LAST tab, not the second-to-last that (-1 + -1 + N) % N gives.
    expect(get().activePath).toBe("/c");
  });

  it("Next selects the first tab when no tab is active", () => {
    get().openDoc({ path: "/a", content: "", language: "plaintext", activate: false });
    get().openDoc({ path: "/b", content: "", language: "plaintext", activate: false });
    expect(get().activePath).toBeNull();

    focusAdjacentTab(1);
    expect(get().activePath).toBe("/a");
  });
});

describe("closeActiveTab", () => {
  it("cannot close a replacement tab reopened at the same path during a close", async () => {
    const input = { path: "/a", content: "", language: "plaintext" };
    get().openDoc(input);
    const closing = closeActiveTab();
    get().closeDoc(input.path);
    get().openDoc(input);
    get().updateContent(input.path, "new text");
    await closing;
    expect(get().docs[0]?.content).toBe("new text");
  });

  it("closes the active tab", async () => {
    get().openDoc({ path: "/a", content: "", language: "plaintext" });
    await closeActiveTab();
    expect(get().docs).toHaveLength(0);
  });
});
