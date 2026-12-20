import { describe, expect, it, vi } from "vitest";
import { readFileBytes } from "./ipc";
import { readPreviewBytes } from "./previewRead";

vi.mock("./ipc", () => ({ readFileBytes: vi.fn() }));

describe("preview transfers", () => {
  it("skips obsolete requests, releases rejected reads and returns the latest bytes", async () => {
    const first = new AbortController();
    const obsolete = new AbortController();
    const current = new AbortController();
    let finish!: (bytes: Uint8Array) => void;
    const bytes = Uint8Array.of(1, 2);
    vi.mocked(readFileBytes)
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
      .mockRejectedValueOnce(new Error("read failure"))
      .mockResolvedValueOnce(bytes);
    const stale = readPreviewBytes("first", first.signal);
    const skipped = readPreviewBytes("obsolete", obsolete.signal);
    const failed = readPreviewBytes("failed", current.signal);
    const latest = readPreviewBytes("latest", current.signal);
    expect(readFileBytes).toHaveBeenCalledTimes(1);
    first.abort();
    obsolete.abort();
    finish(bytes);
    const results = await Promise.allSettled([stale, skipped, failed, latest]);
    expect(results.map(r => r.status)).toEqual(["rejected", "rejected", "rejected", "fulfilled"]);
    expect(results[2]).toMatchObject({ reason: new Error("read failure") });
    expect(await latest).toBe(bytes);
    expect(vi.mocked(readFileBytes).mock.calls.flat()).toEqual(["first", "failed", "latest"]);
  });
});
