import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

// Stub the xterm-backed view; we only test the panel's tab/session logic.
vi.mock("./TerminalView", () => ({
  TerminalView: ({ id }: { id: string }) => <div data-testid={`view-${id}`} />,
}));

import { TerminalPanel } from "./TerminalPanel";
import { initialTerminalData, useTerminalStore } from "../state/terminalStore";
import {
  initialWorkspaceData,
  useWorkspaceStore,
} from "../state/workspaceStore";

beforeEach(() => {
  useTerminalStore.setState(initialTerminalData, false);
  useWorkspaceStore.setState(initialWorkspaceData, false);
});

describe("TerminalPanel", () => {
  it("adopts the previous shell without creating a second one after reload", async () => {
    const invoke = vi.fn(async (_cmd: string) => ["native-id"]);
    vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
    try {
      render(<TerminalPanel />);
      expect(getTerminalCount()).toBe(0);
      expect(await screen.findByRole("tab", { name: "Recovered terminal 1" })).toBeInTheDocument();
      expect(getTerminalCount()).toBe(1);
      expect(useTerminalStore.getState().terminals[0].resumeId).toBe("native-id");
      expect(invoke.mock.calls[0]?.[0]).toBe("terminal_sessions");
    } finally {
      vi.unstubAllGlobals();
    }
    function getTerminalCount() {
      return useTerminalStore.getState().terminals.length;
    }
  });

  it("auto-creates a terminal on mount", () => {
    render(<TerminalPanel />);
    expect(useTerminalStore.getState().terminals).toHaveLength(1);
    expect(screen.getByRole("tab", { name: "Terminal 1" })).toBeInTheDocument();
  });

  it("creates additional terminals with the New Terminal button", async () => {
    const user = userEvent.setup();
    render(<TerminalPanel />);
    await user.click(screen.getByRole("button", { name: "New Terminal" }));
    expect(useTerminalStore.getState().terminals).toHaveLength(2);
    expect(screen.getByRole("tab", { name: "Terminal 2" })).toBeInTheDocument();
  });

  it("closes a terminal with its close button", async () => {
    const user = userEvent.setup();
    render(<TerminalPanel />);
    await user.click(screen.getByRole("button", { name: "New Terminal" }));
    expect(useTerminalStore.getState().terminals).toHaveLength(2);
    await user.click(screen.getByRole("button", { name: "Close Terminal 2" }));
    expect(useTerminalStore.getState().terminals).toHaveLength(1);
  });

  it("auto-creates a fresh terminal when the last one is closed", async () => {
    const user = userEvent.setup();
    render(<TerminalPanel />);
    expect(useTerminalStore.getState().terminals).toHaveLength(1);

    await user.click(screen.getByRole("button", { name: "Close Terminal 1" }));

    // The panel never sits empty: a replacement terminal is created.
    expect(useTerminalStore.getState().terminals).toHaveLength(1);
    expect(screen.getByRole("tab", { name: "Terminal 2" })).toBeInTheDocument();
  });
});
