import { beforeEach, describe, expect, it, vi } from "vitest";
import { reloadOpenEditorPaths } from "./editorReload";
import { initialEditorData, useEditorStore } from "../state/editorStore";
import { readFile } from "./ipc";

vi.mock("./ipc", () => ({ readFile: vi.fn() }));

const path = "/w/main.ts";
const editor = () => useEditorStore.getState();

function startSlowRead() {
  let finish!: (text: string) => void;
  vi.mocked(readFile).mockReturnValueOnce(
    new Promise<string>((resolve) => {
      finish = resolve;
    }),
  );
  void reloadOpenEditorPaths([path]);
  return finish;
}

beforeEach(() => {
  useEditorStore.setState(initialEditorData);
  editor().openDoc({ path, content: "base", language: "typescript" });
  vi.mocked(readFile).mockReset().mockResolvedValue("latest");
});

describe("watcher reloads", () => {
  it("coalesces a burst during a slow read into a single trailing read", async () => {
    const finish = startSlowRead();
    for (let i = 0; i < 100; i++) void reloadOpenEditorPaths([path]);
    expect(readFile).toHaveBeenCalledTimes(1);
    finish("first");
    await vi.waitFor(() => expect(editor().docs[0].content).toBe("latest"));
    expect(readFile).toHaveBeenCalledTimes(2);
  });

  it("does not apply queued work to another tab at the same path", async () => {
    const finish = startSlowRead();
    void reloadOpenEditorPaths([path]);
    editor().closeDoc(path);
    editor().openDoc({ path, content: "reopened", language: "typescript" });
    finish("before close");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(editor().docs[0].content).toBe("reopened");
    expect(readFile).toHaveBeenCalledTimes(1);
    await reloadOpenEditorPaths([path]);
    await vi.waitFor(() => expect(editor().docs[0].content).toBe("latest"));
  });
});
