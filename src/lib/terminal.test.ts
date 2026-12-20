import { describe, expect, it, vi } from "vitest";
import { listenScoped } from "./windowEvents";
import { onPtyData } from "./terminal";

vi.mock("./windowEvents", () => ({ listenScoped: vi.fn(async () => vi.fn()) }));

describe("PTY bytes", () => {
  it.each([true, false])(
    "preserves non-text bytes with native decoding available = %s",
    async (native) => {
      const decode = vi.fn((value: string) =>
        Uint8Array.from(atob(value), (c) => c.charCodeAt(0)),
      );
      const descriptor = Object.getOwnPropertyDescriptor(
        Uint8Array,
        "fromBase64",
      );
      Object.defineProperty(Uint8Array, "fromBase64", {
        configurable: true,
        value: native ? decode : undefined,
      });
      try {
        const receive = vi.fn();
        const off = await onPtyData("pty", receive);
        const calls = vi.mocked(listenScoped).mock.calls;
        const [name, handler] = calls[calls.length - 1];
        expect(name).toBe("terminal:data:pty");
        const bytes = Uint8Array.of(0, 255, 240, 159);
        const payload = btoa(String.fromCharCode(...bytes));
        handler({ event: name, id: 1, payload });
        expect(receive).toHaveBeenCalledWith(bytes);
        expect(decode).toHaveBeenCalledTimes(native ? 1 : 0);
        off();
      } finally {
        if (descriptor)
          Object.defineProperty(Uint8Array, "fromBase64", descriptor);
        else Reflect.deleteProperty(Uint8Array, "fromBase64");
      }
    },
  );
});
