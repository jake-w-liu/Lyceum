import { readFileBytes } from "./ipc";

// A native binary read can outlive its component. Serialize transfers within
// each WebView so rapid tab changes and rebuilds cannot materialize several
// full PDF/image buffers at once. Skip superseded work before it reaches IPC.
let active: Promise<void> | null = null;

export async function readPreviewBytes(
  path: string,
  signal: AbortSignal,
): Promise<Uint8Array> {
  while (active) {
    await active;
    signal.throwIfAborted();
  }
  signal.throwIfAborted();
  let release!: () => void;
  active = new Promise<void>((resolve) => { release = resolve; });
  try {
    const bytes = await readFileBytes(path);
    signal.throwIfAborted();
    return bytes;
  } finally {
    active = null;
    release();
  }
}
