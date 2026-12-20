import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.fn();
const listenMock = vi.fn();
const writeFileMock = vi.fn();
const acknowledgeRunOutputMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: (...args: unknown[]) => listenMock(...args),
}));
vi.mock("./ipc", () => ({
  acknowledgeRunOutput: (...args: unknown[]) =>
    acknowledgeRunOutputMock(...args),
  writeFile: (...args: unknown[]) => writeFileMock(...args),
}));

import { runActiveCode, runInvocation } from "./codeRun";
import { missingRuntimeMessage, runProfileForPath } from "./runProfiles";
import type { EditorDoc } from "../state/editorStore";
import { initialEditorData, useEditorStore } from "../state/editorStore";
import {
  flushOutputBuffer,
  initialOutputData,
  useOutputStore,
} from "../state/outputStore";
import { initialLayoutData, useLayoutStore } from "../state/layoutStore";
import {
  DEFAULT_SETTINGS,
  initialSettingsData,
  useSettingsStore,
} from "../state/settingsStore";
import {
  initialWorkspaceData,
  useWorkspaceStore,
} from "../state/workspaceStore";

const doc = (path: string, language = "julia"): EditorDoc => ({
  instanceId: 1,
  path,
  name: path.split("/").pop() ?? path,
  content: "println(1)",
  savedContent: "println(1)",
  language,
  kind: "text",
  reloadVersion: 0,
});

describe("runInvocation", () => {
  it("returns null when no document is active", () => {
    expect(runInvocation(null, "", DEFAULT_SETTINGS)).toBeNull();
  });

  it("runs the selection as code when it is non-empty", () => {
    const invocation = runInvocation(doc("/w/a.jl"), "1 + 1", DEFAULT_SETTINGS);
    expect(invocation?.code).toBe("1 + 1");
    expect(invocation?.file).toBeUndefined();
    expect(invocation?.command.args).toEqual(["-e", "1 + 1"]);
  });

  it("runs the whole file when the selection is empty/whitespace", () => {
    const invocation = runInvocation(doc("/w/a.jl"), "   ", DEFAULT_SETTINGS);
    expect(invocation?.file).toBe("/w/a.jl");
    expect(invocation?.code).toBeUndefined();
    expect(invocation?.command.args).toEqual(["/w/a.jl"]);
  });

  it("does not run viewer tabs", () => {
    expect(
      runInvocation(
        { ...doc("/w/paper.pdf", "pdf"), kind: "pdf" },
        "1 + 1",
        DEFAULT_SETTINGS,
      ),
    ).toBeNull();
  });

  it("selects non-Julia run profiles", () => {
    const invocation = runInvocation(
      doc("/w/app.py", "python"),
      "print(1)",
      DEFAULT_SETTINGS,
    );
    expect(invocation?.command.profile.id).toBe("python");
    expect(invocation?.command.program).toBe("python3");
    expect(invocation?.command.fallbackPrograms).toEqual(["python", "py"]);
    expect(invocation?.command.args).toEqual(["-c", "print(1)"]);
  });
});

describe("runActiveCode", () => {
  beforeEach(() => {
    invokeMock.mockReset().mockResolvedValue(undefined);
    listenMock.mockReset().mockResolvedValue(() => {});
    writeFileMock.mockReset().mockResolvedValue(undefined);
    useEditorStore.setState(initialEditorData, false);
    useOutputStore.setState(initialOutputData, false);
    useLayoutStore.setState(initialLayoutData, false);
    useWorkspaceStore.setState(initialWorkspaceData, false);
    useSettingsStore.setState(initialSettingsData, false);
  });

  it("reports unsupported files without spawning", async () => {
    useEditorStore.getState().openDoc({
      path: "/w/notes.txt",
      content: "hi",
      language: "plaintext",
    });
    await runActiveCode();
    expect(invokeMock).not.toHaveBeenCalled();
    expect(listenMock).not.toHaveBeenCalled();
    expect(
      useOutputStore.getState().lines.some((l) => l.includes("No built-in run profile")),
    ).toBe(true);
    expect(useLayoutStore.getState().activeBottomTab).toBe("output");
  });

  it("enqueues the save before listener setup and cancels a stale workspace run", async () => {
    useWorkspaceStore.getState().openWorkspace("/w");
    useEditorStore.getState().openDoc({ path: "/w/a.jl", content: "old", language: "julia" });
    const run = runActiveCode();
    expect(writeFileMock).toHaveBeenCalledWith("/w/a.jl", "old");
    useWorkspaceStore.getState().openWorkspace("/other");
    await run;
    expect(invokeMock).not.toHaveBeenCalled();
    expect(useOutputStore.getState().running).toBe(false);
  });

  it("saves and runs the whole Julia file when there is no selection", async () => {
    useWorkspaceStore.getState().openWorkspace("/w");
    useEditorStore
      .getState()
      .openDoc({ path: "/w/a.jl", content: "println(1)", language: "julia" });
    await runActiveCode();
    expect(listenMock).toHaveBeenCalledTimes(2);
    expect(writeFileMock).toHaveBeenCalledWith("/w/a.jl", "println(1)");
    expect(invokeMock).toHaveBeenCalledWith(
      "run_process",
      expect.objectContaining({
        request: expect.objectContaining({
          profileId: "julia",
          program: "julia",
          args: ["/w/a.jl"],
          cwd: "/w",
        }),
      }),
    );
  });

  it("appends every line of a batched output event, prefixing stderr", async () => {
    // The backend groups a read's lines into one event (one UI-thread script
    // evaluation) instead of emitting per line, so the listener must unpack the
    // batch rather than read a single `line`.
    const handlers = new Map<string, (event: { payload: unknown }) => void>();
    listenMock.mockImplementation(
      (event: string, handler: (e: { payload: unknown }) => void) => {
        handlers.set(event, handler);
        return Promise.resolve(() => {});
      },
    );
    useWorkspaceStore.getState().openWorkspace("/w");
    useEditorStore
      .getState()
      .openDoc({ path: "/w/a.jl", content: "println(1)", language: "julia" });
    await runActiveCode();

    const outputKey = Array.from(handlers.keys()).find((key) =>
      key.startsWith("run:output:"),
    );
    expect(outputKey).toBeDefined();
    handlers.get(outputKey!)!({
      payload: { stream: "stdout", lines: ["one", "two"] },
    });
    handlers.get(outputKey!)!({ payload: { stream: "stderr", lines: ["boom"] } });
    flushOutputBuffer();

    // The first line is the "$ julia a.jl" banner runActiveCode prints itself.
    expect(useOutputStore.getState().lines.slice(1)).toEqual([
      "one",
      "two",
      "[stderr] boom",
    ]);
    expect(acknowledgeRunOutputMock).toHaveBeenCalledTimes(2);
  });

  it("runs Python selection as code without saving the file", async () => {
    useWorkspaceStore.getState().openWorkspace("/w");
    useEditorStore
      .getState()
      .openDoc({ path: "/w/pkg/app.py", content: "x", language: "python" });
    useEditorStore.getState().setSelection("print(2 + 2)");
    await runActiveCode();
    expect(writeFileMock).not.toHaveBeenCalled();
    expect(invokeMock).toHaveBeenCalledWith(
      "run_process",
      expect.objectContaining({
        request: expect.objectContaining({
          profileId: "python",
          program: "python3",
          fallbackPrograms: ["python", "py"],
          args: ["-c", "print(2 + 2)"],
          cwd: "/w/pkg",
        }),
      }),
    );
  });

  it("runs without a cwd when no workspace is open", async () => {
    useEditorStore
      .getState()
      .openDoc({ path: "/tmp/app.py", content: "print(1)", language: "python" });

    await runActiveCode();

    expect(invokeMock).toHaveBeenCalledWith(
      "run_process",
      expect.objectContaining({
        request: expect.objectContaining({
          profileId: "python",
          cwd: null,
        }),
      }),
    );
  });

  it("does not send an external file directory as cwd", async () => {
    useWorkspaceStore.getState().openWorkspace("/w");
    useEditorStore
      .getState()
      .openDoc({ path: "/other/app.py", content: "print(1)", language: "python" });

    await runActiveCode();

    expect(invokeMock).toHaveBeenCalledWith(
      "run_process",
      expect.objectContaining({
        request: expect.objectContaining({
          profileId: "python",
          cwd: null,
        }),
      }),
    );
  });

  it("uses extension-specific shell interpreters", () => {
    expect(
      runInvocation(doc("/w/script.bash", "shell"), "", DEFAULT_SETTINGS)
        ?.command.program,
    ).toBe("bash");
    expect(
      runInvocation(doc("/w/script.zsh", "shell"), "", DEFAULT_SETTINGS)
        ?.command.program,
    ).toBe("zsh");
    expect(
      runInvocation(doc("/w/script.sh", "shell"), "", DEFAULT_SETTINGS)
        ?.command.program,
    ).toBe("sh");
  });

  it("does not use the interactive shellPath as the shell-script interpreter", () => {
    // shellPath is the TERMINAL shell and may be non-POSIX (fish/nu) which the
    // backend rejects for the shell run profile. With runtimePaths.shell unset,
    // Run on a .sh must fall through to the sh/bash/zsh default, not shellPath.
    const settings = {
      ...DEFAULT_SETTINGS,
      shellPath: "/opt/homebrew/bin/fish",
      runtimePaths: { ...DEFAULT_SETTINGS.runtimePaths, shell: "" },
    };
    const command = runInvocation(
      doc("/w/script.sh", "shell"),
      "",
      settings,
    )?.command;
    expect(command?.program).toBe("sh");
  });

  it("uses configured runtime paths", async () => {
    useSettingsStore.getState().replaceAll({
      ...DEFAULT_SETTINGS,
      runtimePaths: { ...DEFAULT_SETTINGS.runtimePaths, python: "/opt/py/bin/python" },
    });
    useEditorStore
      .getState()
      .openDoc({ path: "/w/app.py", content: "print(1)", language: "python" });

    await runActiveCode();

    expect(invokeMock).toHaveBeenCalledWith(
      "run_process",
      expect.objectContaining({
        request: expect.objectContaining({
          profileId: "python",
          program: "/opt/py/bin/python",
          fallbackPrograms: [],
        }),
      }),
    );
  });

  it("treats whitespace runtime paths as unset", async () => {
    useSettingsStore.getState().replaceAll({
      ...DEFAULT_SETTINGS,
      runtimePaths: { ...DEFAULT_SETTINGS.runtimePaths, python: "   " },
    });
    useEditorStore
      .getState()
      .openDoc({ path: "/w/app.py", content: "print(1)", language: "python" });

    await runActiveCode();

    expect(invokeMock).toHaveBeenCalledWith(
      "run_process",
      expect.objectContaining({
        request: expect.objectContaining({
          program: "python3",
          fallbackPrograms: ["python", "py"],
        }),
      }),
    );
  });

  it("refuses to start a second run while one is in progress", async () => {
    useOutputStore.setState({ lines: [], running: true }, false);
    useEditorStore
      .getState()
      .openDoc({ path: "/w/a.jl", content: "x", language: "julia" });
    await runActiveCode();
    expect(invokeMock).not.toHaveBeenCalled();
    expect(listenMock).not.toHaveBeenCalled();
  });

  it("reports an actionable message when a runtime cannot be started", async () => {
    invokeMock.mockRejectedValueOnce(
      "failed to start python3: No such file or directory (os error 2)",
    );
    useEditorStore
      .getState()
      .openDoc({ path: "/w/app.py", content: "x", language: "python" });

    await runActiveCode();

    expect(
      useOutputStore
        .getState()
        .lines.some((line) => line.includes("runtimePaths.python")),
    ).toBe(true);
  });
});

describe("run profiles", () => {
  it("recognizes missing executable errors", () => {
    const profile = runProfileForPath("/w/app.py");
    expect(profile).toBeDefined();
    expect(missingRuntimeMessage(profile!, "No such file or directory")).toContain(
      "Python runtime was not found",
    );
    expect(missingRuntimeMessage(profile!, "permission denied")).toBeNull();
  });
});
