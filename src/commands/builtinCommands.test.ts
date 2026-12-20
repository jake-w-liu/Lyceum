import { beforeEach, describe, expect, it, vi } from "vitest";
import { registerBuiltinCommands } from "./builtinCommands";
import { setActiveEditor } from "../lib/editorBridge";
import { commandRegistry } from "./commandRegistry";
import { DEFAULT_KEYMAP } from "../keybindings/keybindingRegistry";
import { initialTerminalData, useTerminalStore } from "../state/terminalStore";
import { initialLayoutData, useLayoutStore } from "../state/layoutStore";
import { initialThemeData, useThemeStore } from "../state/themeStore";
import { initialEditorData, useEditorStore } from "../state/editorStore";
import { initialPreviewData, usePreviewStore } from "../state/previewStore";
import { initialSettingsData, useSettingsStore } from "../state/settingsStore";
import { initialTreeData, useTreeStore } from "../state/treeStore";
import {
  initialWorkspaceData,
  useWorkspaceStore,
} from "../state/workspaceStore";

const runLatexBuildMock = vi.hoisted(() => vi.fn());
const runActiveCodeMock = vi.hoisted(() => vi.fn());
const writePtyMock = vi.hoisted(() => vi.fn());
const persistenceMock = vi.hoisted(() => ({
  flushSettingsPersistence: vi.fn(async (): Promise<void> => undefined),
  saveSettings: vi.fn(async (): Promise<void> => undefined),
  settingsFilePath: vi.fn(async (): Promise<string> => "/config/settings.json"),
}));
const invokeMock = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]) => undefined),
);
const askMock = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => true));
const writeClipboardTextMock = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]) => undefined),
);
vi.mock("../lib/latexBuild", () => ({
  runLatexBuild: (...args: unknown[]) => runLatexBuildMock(...args),
}));
vi.mock("../lib/codeRun", () => ({
  runActiveCode: (...args: unknown[]) => runActiveCodeMock(...args),
}));
vi.mock("../lib/terminal", () => ({
  writePty: (...args: unknown[]) => writePtyMock(...args),
}));
vi.mock("../lib/settingsPersistence", () => ({
  flushSettingsPersistence: () => persistenceMock.flushSettingsPersistence(),
  saveSettings: () => persistenceMock.saveSettings(),
  settingsFilePath: () => persistenceMock.settingsFilePath(),
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({
  ask: (...args: unknown[]) => askMock(...args),
  open: vi.fn(),
}));
vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({
  writeText: (...args: unknown[]) => writeClipboardTextMock(...args),
}));

beforeEach(() => {
  registerBuiltinCommands(); // idempotent; ensures the registry is populated
  useTerminalStore.setState(initialTerminalData, false);
  useLayoutStore.setState(initialLayoutData, false);
  useThemeStore.setState(initialThemeData, false);
  useEditorStore.setState(initialEditorData, false);
  usePreviewStore.setState(initialPreviewData, false);
  useSettingsStore.setState(initialSettingsData, false);
  useTreeStore.setState(initialTreeData, false);
  useWorkspaceStore.setState(initialWorkspaceData, false);
  runLatexBuildMock.mockClear();
  runActiveCodeMock.mockClear();
  writePtyMock.mockClear();
  persistenceMock.flushSettingsPersistence.mockClear();
  persistenceMock.flushSettingsPersistence.mockResolvedValue(undefined);
  persistenceMock.saveSettings.mockClear();
  persistenceMock.saveSettings.mockResolvedValue(undefined);
  persistenceMock.settingsFilePath.mockClear();
  persistenceMock.settingsFilePath.mockResolvedValue("/config/settings.json");
  invokeMock.mockClear();
  askMock.mockReset().mockResolvedValue(true);
  writeClipboardTextMock.mockClear();
});

describe("builtinCommands", () => {
  it("routes window cycling through the native window manager", async () => {
    await commandRegistry.execute("window.next");
    expect(invokeMock).toHaveBeenCalledWith("focus_window_relative", {
      direction: 1,
    });

    invokeMock.mockClear();
    await commandRegistry.execute("window.previous");
    expect(invokeMock).toHaveBeenCalledWith("focus_window_relative", {
      direction: -1,
    });
  });

  it("terminal.new creates a terminal and reveals the terminal panel", async () => {
    expect(useTerminalStore.getState().terminals).toHaveLength(0);
    await commandRegistry.execute("terminal.new");
    expect(useTerminalStore.getState().terminals).toHaveLength(1);
    expect(useLayoutStore.getState().bottomPanelVisible).toBe(true);
    expect(useLayoutStore.getState().activeBottomTab).toBe("terminal");
  });

  it("workbench.toggleSidebar toggles the sidebar", async () => {
    const before = useLayoutStore.getState().sidebarVisible;
    await commandRegistry.execute("workbench.toggleSidebar");
    expect(useLayoutStore.getState().sidebarVisible).toBe(!before);
  });

  it("workbench.cycleTheme advances the active theme", async () => {
    expect(useThemeStore.getState().theme).toBe("dark");
    await commandRegistry.execute("workbench.cycleTheme");
    expect(useThemeStore.getState().theme).toBe("light");
  });

  it("preview.open toggles inline preview for HTML documents", async () => {
    useEditorStore.getState().openDoc({
      path: "/w/index.html",
      content: "<h1>hi</h1>",
      language: "html",
    });

    await commandRegistry.execute("preview.open");

    expect(useLayoutStore.getState().editorPreview).toBe(true);
    expect(useLayoutStore.getState().pdfPanelVisible).toBe(false);
    expect(usePreviewStore.getState().pdfPath).toBeNull();
    expect(usePreviewStore.getState().imagePath).toBeNull();
  });

  it("preview.open keeps PDF/image viewer tabs in the editor area", async () => {
    useLayoutStore.getState().setPdfPanelVisible(true);
    usePreviewStore.getState().openPdf("/old/side-panel.pdf");
    useEditorStore.getState().openDoc({
      path: "/w/paper.pdf",
      content: "",
      language: "pdf",
      kind: "pdf",
    });

    await commandRegistry.execute("preview.open");

    expect(useEditorStore.getState().activePath).toBe("/w/paper.pdf");
    expect(useLayoutStore.getState().pdfPanelVisible).toBe(false);
    expect(usePreviewStore.getState().pdfPath).toBeNull();
  });

  it("preview.open builds the active LaTeX file", async () => {
    useEditorStore.getState().openDoc({
      path: "/w/paper.tex",
      content: "\\documentclass{article}",
      language: "latex",
    });

    await commandRegistry.execute("preview.open");

    expect(runLatexBuildMock).toHaveBeenCalledWith({
      targetPath: "/w/paper.tex",
    });
    expect(useLayoutStore.getState().pdfPanelVisible).toBe(false);
  });

  it("editor.run dispatches the generic code runner", async () => {
    await commandRegistry.execute("editor.run");
    expect(runActiveCodeMock).toHaveBeenCalledOnce();
  });

  it("julia.repl opens a Julia terminal profile", async () => {
    await commandRegistry.execute("julia.repl");
    expect(useTerminalStore.getState().terminals).toMatchObject([
      { title: "Julia REPL", startupCommand: "julia\r" },
    ]);
    expect(useLayoutStore.getState().activeBottomTab).toBe("terminal");
  });

  it("python.repl opens a Python terminal profile", async () => {
    await commandRegistry.execute("python.repl");
    expect(useTerminalStore.getState().terminals).toMatchObject([
      { title: "Python REPL", startupCommand: "python3\r" },
    ]);
    expect(useLayoutStore.getState().activeBottomTab).toBe("terminal");
  });

  it("node.repl opens a Node terminal profile", async () => {
    await commandRegistry.execute("node.repl");
    expect(useTerminalStore.getState().terminals).toMatchObject([
      { title: "Node REPL", startupCommand: "node\r" },
    ]);
    expect(useLayoutStore.getState().activeBottomTab).toBe("terminal");
  });

  it("python.repl uses PowerShell call syntax for a Windows path with spaces", async () => {
    const current = useSettingsStore.getState().settings;
    useSettingsStore.getState().replaceAll({
      ...current,
      shellPath: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      runtimePaths: {
        ...current.runtimePaths,
        python: "C:\\Program Files\\Python312\\python.exe",
      },
    });

    await commandRegistry.execute("python.repl");

    expect(useTerminalStore.getState().terminals).toMatchObject([
      {
        title: "Python REPL",
        startupCommand: "& 'C:\\Program Files\\Python312\\python.exe'\r",
      },
    ]);
  });

  it("python.repl keeps cmd-compatible quoting when the shell is cmd.exe", async () => {
    const current = useSettingsStore.getState().settings;
    useSettingsStore.getState().replaceAll({
      ...current,
      shellPath: "C:\\Windows\\System32\\cmd.exe",
      runtimePaths: {
        ...current.runtimePaths,
        python: "C:\\Program Files\\Python312\\python.exe",
      },
    });

    await commandRegistry.execute("python.repl");

    expect(useTerminalStore.getState().terminals).toMatchObject([
      {
        title: "Python REPL",
        startupCommand: "\"C:\\Program Files\\Python312\\python.exe\"\r",
      },
    ]);
  });

  it("terminal.runSelection writes to the live backend PTY id", async () => {
    const id = useTerminalStore.getState().createTerminal();
    useTerminalStore.getState().setBackendPtyId(id, "term-1_9");
    useEditorStore.getState().setSelection("x = 1");

    await commandRegistry.execute("terminal.runSelection");

    expect(writePtyMock).toHaveBeenCalledWith("term-1_9", "x = 1\n");
  });

  it("terminal.runSelection no-ops while the terminal PTY is not mounted", async () => {
    useTerminalStore.getState().createTerminal();
    useEditorStore.getState().setSelection("x = 1");

    await commandRegistry.execute("terminal.runSelection");

    expect(writePtyMock).not.toHaveBeenCalled();
  });

  it("preview.open is a no-op for unsupported active files", async () => {
    useEditorStore.getState().openDoc({
      path: "/w/main.ts",
      content: "console.log(1)",
      language: "typescript",
    });

    await commandRegistry.execute("preview.open");

    expect(useLayoutStore.getState().editorPreview).toBe(false);
    expect(useLayoutStore.getState().pdfPanelVisible).toBe(false);
    expect(usePreviewStore.getState().pdfPath).toBeNull();
    expect(usePreviewStore.getState().imagePath).toBeNull();
  });

  it("file.copyPath writes the Explorer selection through the native clipboard", async () => {
    useTreeStore.getState().setSelection(["/workspace/src/a.ts"]);

    await commandRegistry.execute("file.copyPath");

    expect(writeClipboardTextMock).toHaveBeenCalledOnce();
    expect(writeClipboardTextMock).toHaveBeenCalledWith("/workspace/src/a.ts");
  });

  it("file.copyRelativePath writes a path relative to the current workspace", async () => {
    useWorkspaceStore.getState().openWorkspace("/workspace");
    useTreeStore.getState().setSelection(["/workspace/src/a.ts"]);

    await commandRegistry.execute("file.copyRelativePath");

    expect(writeClipboardTextMock).toHaveBeenCalledOnce();
    expect(writeClipboardTextMock).toHaveBeenCalledWith("src/a.ts");
  });

  describe("quit", () => {
    it("flushes settings before invoking quit_app when no docs are dirty", async () => {
      await commandRegistry.execute("quit");
      expect(persistenceMock.flushSettingsPersistence).toHaveBeenCalledTimes(1);
      expect(askMock).not.toHaveBeenCalled();
      expect(invokeMock).toHaveBeenCalledWith("quit_app");
    });

    it("awaits settings flush before invoking quit_app", async () => {
      let resolveFlush: (() => void) | undefined;
      persistenceMock.flushSettingsPersistence.mockReturnValueOnce(
        new Promise<void>((resolve) => {
          resolveFlush = resolve;
        }),
      );

      const quit = commandRegistry.execute("quit");
      await Promise.resolve();

      expect(persistenceMock.flushSettingsPersistence).toHaveBeenCalledTimes(1);
      expect(invokeMock).not.toHaveBeenCalledWith("quit_app");

      resolveFlush?.();
      await quit;

      expect(invokeMock).toHaveBeenCalledWith("quit_app");
    });

    it("does not quit over an edit that arrived after the discard prompt", async () => {
      const editor = useEditorStore.getState();
      editor.openDoc({ path: "/a", content: "", language: "plaintext" });
      editor.updateContent("/a", "dirty");
      askMock.mockResolvedValue(true);
      persistenceMock.flushSettingsPersistence.mockImplementationOnce(async () => {
        editor.updateContent("/a", "unreviewed");
      });
      await commandRegistry.execute("quit");
      expect(askMock).toHaveBeenCalledOnce();
      expect(invokeMock).not.toHaveBeenCalledWith("quit_app");
    });

    it("asks before quitting with dirty docs and aborts when declined", async () => {
      useEditorStore.getState().openDoc({
        path: "/w/a.ts",
        content: "a",
        language: "typescript",
      });
      useEditorStore.getState().updateContent("/w/a.ts", "dirty");
      askMock.mockResolvedValue(false);

      await commandRegistry.execute("quit");

      expect(askMock).toHaveBeenCalledWith(
        "Discard unsaved changes and quit?",
        expect.anything(),
      );
      expect(persistenceMock.flushSettingsPersistence).not.toHaveBeenCalled();
      expect(invokeMock).not.toHaveBeenCalledWith("quit_app");
    });

    it("quits when discarding dirty docs is confirmed", async () => {
      useEditorStore.getState().openDoc({
        path: "/w/a.ts",
        content: "a",
        language: "typescript",
      });
      useEditorStore.getState().updateContent("/w/a.ts", "dirty");
      askMock.mockResolvedValue(true);

      await commandRegistry.execute("quit");

      expect(persistenceMock.flushSettingsPersistence).toHaveBeenCalledTimes(1);
      expect(invokeMock).toHaveBeenCalledWith("quit_app");
    });
  });

  it("every default keybinding resolves to a registered command", () => {
    for (const binding of DEFAULT_KEYMAP) {
      expect(
        commandRegistry.get(binding.command),
        `keymap references an unregistered command: ${binding.command}`,
      ).toBeDefined();
    }
  });
});

it("routes documented editor keybinding commands to Monaco", async () => {
  const editor = { focus: vi.fn(), trigger: vi.fn() };
  setActiveEditor(editor as unknown as Parameters<typeof setActiveEditor>[0]);
  try {
    for (const id of [
      "find", "goToDefinition", "findReferences", "toggleLineComment",
      "moveLineUp", "moveLineDown", "duplicateLineUp", "duplicateLineDown",
    ]) {
      await commandRegistry.execute("editor." + id);
    }
    expect(editor.trigger.mock.calls.map(([, id]) => id)).toEqual([
      "actions.find", "editor.action.revealDefinition", "editor.action.goToReferences",
      "editor.action.commentLine", "editor.action.moveLinesUpAction",
      "editor.action.moveLinesDownAction", "editor.action.copyLinesUpAction",
      "editor.action.copyLinesDownAction",
    ]);
  } finally {
    setActiveEditor(null);
  }
});

it.each([
  ["/", "/src", "/src/file.rs"],
  ["C:\\repo", "C:\\repo\\src", "C:\\repo\\src\\file.rs"],
])("reveals the active file, expanding its ancestors under %s", async (root, dir, path) => {
  useWorkspaceStore.getState().openWorkspace(root);
  useEditorStore.getState().openDoc({ path, content: "", language: "rust" });
  await commandRegistry.execute("explorer.revealActiveFile");
  const tree = useTreeStore.getState();
  expect(tree.expanded[dir]).toBe(true);
  expect(tree.selectedPaths).toEqual([path]);
  expect(tree.revealPath).toBe(path);
});
