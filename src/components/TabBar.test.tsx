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

  it("distinguishes clean parent, nested, sibling and deeper repositories even with identical names", () => {
    const roots = ["/w", "/w/lib", "/w/lib/deeper", "/w/lib2"];
    for (const root of roots) {
      get().openDoc({
        path: root + "/src/main.ts",
        content: "",
        language: "typescript",
      });
    }
    const { container } = render(<TabBar />);
    act(() =>
      useGitStore.setState({
        isRepo: true,
        rootRepo: "/w",
        repoRoots: [...roots].reverse(),
      }),
    );
    const [parent, ...nested] = screen.getAllByRole("tab", { name: "main.ts" });
    expect(parent.querySelector(".git-repo-marker")).toBeNull();
    const colors = nested.map((tab, i) => {
      expect(tab).toHaveAttribute(
        "aria-description",
        expect.stringContaining(roots[i + 1]),
      );
      expect(tab.querySelector(".git-repo-marker")).not.toBeNull();
      return tab.dataset.repoColor;
    });
    expect(new Set(colors).size).toBe(nested.length);
    expect(colors).not.toContain(undefined);
    act(() => useGitStore.setState({ repoRoots: roots }));
    expect(nested.map((tab) => tab.dataset.repoColor)).toEqual(colors);
    act(() => useGitStore.getState().clear());
    expect(container.querySelector(".git-repo-marker")).toBeNull();
  });

  it("shows Git state independently of unsaved edits and active selection", () => {
    const paths = ["/w/main.ts", "/w/pkg/main.ts", "/w/pkg/out/file.pdf"];
    for (const path of paths) {
      get().openDoc({ path, content: "base", language: "typescript" });
    }
    get().updateContent(paths[1], "changed");
    get().setActive(paths[1]);
    useGitStore.setState({
      isRepo: true,
      rootRepo: "/w",
      repoRoots: ["/w", "/w/pkg"],
      files: {
        [paths[0]]: "modified",
        [paths[1]]: "modified",
        "/w/pkg/out": "ignored",
      },
      fileScopes: {
        [paths[0]]: "workspace",
        [paths[1]]: "nested",
        "/w/pkg/out": "nested",
      },
    });
    render(<TabBar />);
    const [parent, nested, ignored] = screen.getAllByRole("tab");
    expect(parent.querySelector(".git-badge")).toHaveTextContent("M");
    expect(nested.querySelector(".git-badge")).toHaveTextContent("m");
    expect(nested.querySelector(".tab-name")).toHaveClass(
      "git-scope-nested",
      "git-modified",
    );
    expect(nested.querySelector(".tab-dirty")).toBeInTheDocument();
    expect(nested).toHaveAttribute("aria-selected", "true");
    expect(ignored.querySelector(".tab-name")).toHaveClass("git-ignored");
    expect(ignored.querySelector(".git-badge")).toBeNull();
    act(() => useGitStore.setState({ files: {}, fileScopes: {} }));
    expect(nested.querySelector(".git-badge")).toBeNull();
    expect(nested.querySelector(".git-repo-marker")).toBeInTheDocument();
    expect(nested.querySelector(".tab-dirty")).toBeInTheDocument();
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

  it("scrolls overflowing tabs horizontally on touchpad wheel", () => {
    for (let i = 0; i < 20; i++) {
      get().openDoc({
        path: `/w/file-${i}.ts`,
        content: "",
        language: "typescript",
      });
    }
    const { container } = render(<TabBar />);
    const tabList = container.querySelector(".tab-list") as HTMLDivElement;
    Object.defineProperty(tabList, "clientWidth", {
      configurable: true,
      value: 200,
    });
    Object.defineProperty(tabList, "scrollWidth", {
      configurable: true,
      value: 1000,
    });

    fireEvent.wheel(tabList, { deltaY: 80 });

    expect(tabList.scrollLeft).toBe(80);
  });

  it("hides the Preview action for non-previewable files", () => {
    seed(); // .ts files
    render(<TabBar />);
    expect(screen.queryByRole("button", { name: "Open Preview" })).toBeNull();
  });
});
