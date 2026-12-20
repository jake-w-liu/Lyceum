import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { initialGitData, useGitStore } from "../state/gitStore";
import { TabBar } from "./TabBar";
import { initialEditorData, useEditorStore } from "../state/editorStore";
import { initialLayoutData, useLayoutStore } from "../state/layoutStore";
import { initialOutputData, useOutputStore } from "../state/outputStore";

const runLatexBuildMock = vi.hoisted(() => vi.fn());
const runActiveCodeMock = vi.hoisted(() => vi.fn());
vi.mock("../lib/latexBuild", () => ({
  runLatexBuild: (...args: unknown[]) => runLatexBuildMock(...args),
}));
vi.mock("../lib/codeRun", () => ({
  runActiveCode: (...args: unknown[]) => runActiveCodeMock(...args),
}));

const get = () => useEditorStore.getState();

const seed = () => {
  get().openDoc({ path: "/w/a.ts", content: "a", language: "typescript" });
  get().openDoc({ path: "/w/b.ts", content: "b", language: "typescript" });
};

beforeEach(() => {
  useEditorStore.setState(initialEditorData, false);
  useGitStore.setState(initialGitData, false);
  useLayoutStore.setState(initialLayoutData, false);
  useOutputStore.setState(initialOutputData, false);
  runLatexBuildMock.mockClear();
  runActiveCodeMock.mockClear();
});

describe("TabBar", () => {
  it("renders both tab names and marks the active tab aria-selected", () => {
    seed();
    render(<TabBar />);

    expect(screen.getByText("a.ts")).toBeInTheDocument();
    expect(screen.getByText("b.ts")).toBeInTheDocument();
    // The most recently opened doc (b.ts) is active.
    expect(screen.getByRole("tab", { name: "b.ts" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getByRole("tab", { name: "a.ts" })).toHaveAttribute(
      "aria-selected",
      "false",
    );
  });

  it("keeps Git colors and status in Explorer while tabs show paths and edits", () => {
    const path = "/w/pkg/main.ts";
    get().openDoc({ path, content: "base", language: "typescript" });
    get().updateContent(path, "changed");
    const { container } = render(<TabBar />);
    act(() =>
      useGitStore.setState({
        isRepo: true,
        rootRepo: "/w",
        repoRoots: ["/w", "/w/pkg"],
        files: { [path]: "modified" },
      }),
    );
    const tab = screen.getByRole("tab", { name: "main.ts" });
    expect(tab).toHaveAttribute("title", path);
    expect(tab.querySelector(".tab-dirty")).toBeInTheDocument();
    expect(
      container.querySelector(
        ".git-badge, .git-repo-marker, [data-repo-color]",
      ),
    ).toBeNull();
  });

  it("activates a tab when its label is clicked", async () => {
    seed();
    render(<TabBar />);

    expect(get().activePath).toBe("/w/b.ts");
    await userEvent.click(screen.getByRole("tab", { name: "a.ts" }));
    expect(get().activePath).toBe("/w/a.ts");
  });

  it("closes a tab when its close button is clicked", async () => {
    seed();
    render(<TabBar />);

    expect(get().docs).toHaveLength(2);
    await userEvent.click(
      screen.getByRole("button", { name: "Close a.ts" }),
    );
    expect(get().docs).toHaveLength(1);
    expect(get().docs.map((d) => d.path)).toEqual(["/w/b.ts"]);
    expect(screen.queryByText("a.ts")).not.toBeInTheDocument();
  });

  it("closes all tabs from the topbar action", async () => {
    seed();
    render(<TabBar />);

    await userEvent.click(
      screen.getByRole("button", { name: "Close All Editors" }),
    );

    expect(get().docs).toEqual([]);
    expect(get().activePath).toBeNull();
    expect(screen.queryByText("a.ts")).not.toBeInTheDocument();
    expect(screen.queryByText("b.ts")).not.toBeInTheDocument();
  });

  it("closes a tab on middle-click", async () => {
    seed();
    render(<TabBar />);

    const tab = screen
      .getByRole("tab", { name: "a.ts" })
      .closest(".tab") as HTMLElement;
    fireEvent(
      tab,
      new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }),
    );

    await waitFor(() => expect(get().docs).toHaveLength(1));
    expect(get().docs.map((d) => d.path)).toEqual(["/w/b.ts"]);
  });

  it("ignores non-middle aux clicks", async () => {
    seed();
    render(<TabBar />);

    const tab = screen
      .getByRole("tab", { name: "a.ts" })
      .closest(".tab") as HTMLElement;
    fireEvent(
      tab,
      new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 2 }),
    );

    // Give any (incorrect) async close a chance to land before asserting.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(get().docs).toHaveLength(2);
  });

  it("shows a dirty indicator on a tab with unsaved changes", () => {
    seed();
    get().updateContent("/w/a.ts", "changed");
    render(<TabBar />);

    const dirtyTab = screen
      .getByRole("tab", { name: "a.ts" })
      .closest(".tab") as HTMLElement;
    const cleanTab = screen
      .getByRole("tab", { name: "b.ts" })
      .closest(".tab") as HTMLElement;

    expect(within(dirtyTab).getByText("●")).toBeInTheDocument();
    expect(within(cleanTab).queryByText("●")).not.toBeInTheDocument();
  });

  it("toggles in-place preview when the Preview action is clicked", async () => {
    get().openDoc({ path: "/w/notes.md", content: "# hi", language: "markdown" });
    render(<TabBar />);

    expect(useLayoutStore.getState().editorPreview).toBe(false);
    await userEvent.click(screen.getByRole("button", { name: "Open Preview" }));
    expect(useLayoutStore.getState().editorPreview).toBe(true);

    // The action flips to "Show Source" and toggles preview back off.
    await userEvent.click(screen.getByRole("button", { name: "Show Source" }));
    expect(useLayoutStore.getState().editorPreview).toBe(false);
  });

  it("shows the Preview action for HTML files", () => {
    get().openDoc({
      path: "/w/index.html",
      content: "<h1>hi</h1>",
      language: "html",
    });
    render(<TabBar />);

    expect(screen.getByRole("button", { name: "Open Preview" })).toBeInTheDocument();
  });

  it("builds and opens the active LaTeX file from the Preview action", async () => {
    get().openDoc({
      path: "/w/paper.tex",
      content: "\\documentclass{article}",
      language: "latex",
    });
    render(<TabBar />);

    await userEvent.click(
      screen.getByRole("button", { name: "Preview LaTeX PDF" }),
    );

    expect(runLatexBuildMock).toHaveBeenCalledWith({
      targetPath: "/w/paper.tex",
    });
  });

  it("runs the active file from the Run action", async () => {
    get().openDoc({
      path: "/w/analysis.jl",
      content: "println(1)",
      language: "julia",
    });
    render(<TabBar />);

    await userEvent.click(
      screen.getByRole("button", { name: "Run File or Selection" }),
    );

    expect(runActiveCodeMock).toHaveBeenCalledOnce();
  });

  it("shows the Run action for other runnable languages", () => {
    get().openDoc({
      path: "/w/app.py",
      content: "print(1)",
      language: "python",
    });
    render(<TabBar />);

    expect(
      screen.getByRole("button", { name: "Run File or Selection" }),
    ).toBeInTheDocument();
  });

  it("keeps the Preview action outside the scrollable tab list", () => {
    for (let i = 0; i < 20; i++) {
      get().openDoc({
        path: `/w/file-${i}.ts`,
        content: "",
        language: "typescript",
      });
    }
    get().openDoc({
      path: "/w/index.html",
      content: "<h1>hi</h1>",
      language: "html",
    });
    const { container } = render(<TabBar />);

    const action = screen.getByRole("button", { name: "Open Preview" });
    const tabList = container.querySelector(".tab-list");
    expect(tabList).not.toContainElement(action);
  });

  function overflowingTabs() {
    seed();
    const view = render(<TabBar />);
    const list = screen.getByRole("tablist");
    Object.defineProperties(list, {
      clientWidth: { configurable: true, value: 200 },
      scrollWidth: { configurable: true, value: 1000 },
    });
    return { ...view, list };
  }

  it("leaves horizontal gestures native and translates only vertical wheel input", () => {
    const { list, unmount } = overflowingTabs();
    // jsdom has no native scrolling. A second scroll here would double the gesture.
    expect(fireEvent.wheel(list, { deltaX: 90, deltaY: 10 })).toBe(true);
    expect(list.scrollLeft).toBe(0);
    expect(fireEvent.wheel(list, { deltaY: 80, deltaX: 5 })).toBe(false);
    expect(list.scrollLeft).toBe(80);
    fireEvent.wheel(list, { deltaY: -2, deltaMode: 1 });
    fireEvent.wheel(list, { deltaY: 1, deltaMode: 2 });
    expect(list.scrollLeft).toBe(248);
    fireEvent.wheel(list, { deltaY: 10, ctrlKey: true });
    expect(list.scrollLeft).toBe(248);
    unmount();
    expect(fireEvent.wheel(list, { deltaY: 70 })).toBe(true);
    expect(list.scrollLeft).toBe(248);
  });

  it("keeps scrolling if the thumb appears under the pointer", () => {
    const { list, container } = overflowingTabs();
    list.scrollLeft = 80;
    fireEvent.scroll(list);
    const thumb = container.querySelector(".tab-scroll-thumb")!;
    fireEvent.wheel(thumb, { deltaX: 40 });
    fireEvent.wheel(thumb, { deltaY: 25 });
    expect(list.scrollLeft).toBe(145);
  });

  it("hides the thumb immediately on native scrollend and cancels its fallback", () => {
    vi.useFakeTimers();
    try {
      const { list, container } = overflowingTabs();
      const thumb = container.querySelector(".tab-scroll-thumb")!;
      const timers = vi.getTimerCount();
      fireEvent.scroll(list);
      expect(thumb).toHaveAttribute("data-scrolling");
      fireEvent(list, new Event("scrollend"));
      expect(thumb).not.toHaveAttribute("data-scrolling");
      expect(vi.getTimerCount()).toBe(timers);
    } finally {
      vi.useRealTimers();
    }
  });

  it("hides the thumb after the last scroll even while hovered, and releases its timer", () => {
    vi.useFakeTimers();
    try {
      const { list, container, unmount } = overflowingTabs();
      const thumb = container.querySelector(".tab-scroll-thumb")!;
      expect(thumb).not.toHaveAttribute("data-scrolling");
      list.scrollLeft = 400;
      fireEvent.scroll(list);
      expect(thumb).toHaveAttribute("data-scrolling");
      expect(thumb).toHaveStyle({
        width: "40px",
        transform: "translateX(80px)",
      });
      fireEvent.mouseEnter(thumb);
      vi.advanceTimersByTime(300);
      list.scrollLeft = 800;
      fireEvent.scroll(list);
      vi.advanceTimersByTime(300);
      expect(thumb).toHaveAttribute("data-scrolling");
      expect(thumb).toHaveStyle({ transform: "translateX(160px)" });
      vi.advanceTimersByTime(700);
      expect(thumb).not.toHaveAttribute("data-scrolling");
      const timers = vi.getTimerCount();
      fireEvent.scroll(list);
      expect(vi.getTimerCount()).toBe(timers + 1);
      unmount();
      expect(vi.getTimerCount()).toBe(timers);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the active tab in view after resize and hides the thumb when tabs fit", () => {
    let resized!: () => void;
    const disconnect = vi.fn();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          resized = callback;
        }
        observe() {}
        disconnect = disconnect;
      },
    );
    try {
      const { list, container, unmount } = overflowingTabs();
      const active = container.querySelector(".tab.active")!;
      active.scrollIntoView = vi.fn();
      fireEvent.scroll(list);
      Object.defineProperty(list, "clientWidth", { value: 1100 });
      resized();
      expect(active.scrollIntoView).toHaveBeenCalledWith({
        inline: "nearest",
        block: "nearest",
      });
      expect(container.querySelector(".tab-scroll-thumb")).not.toHaveAttribute(
        "data-scrolling",
      );
      unmount();
      expect(disconnect).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("hides the Preview action for non-previewable files", () => {
    seed(); // .ts files
    render(<TabBar />);
    expect(screen.queryByRole("button", { name: "Open Preview" })).toBeNull();
  });
});
