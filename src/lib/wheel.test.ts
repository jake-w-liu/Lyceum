import { describe, expect, it } from "vitest";
import { wheelPixels } from "./wheel";

describe("wheel units", () => {
  it("uses the scroller's actual line height and the requested page axis", () => {
    const el = document.createElement("div");
    el.style.lineHeight = "21.5px";
    expect(wheelPixels(2, WheelEvent.DOM_DELTA_LINE, el, 320)).toBe(43);
    expect(wheelPixels(-1, WheelEvent.DOM_DELTA_PAGE, el, 320)).toBe(-320);
    expect(wheelPixels(0.25, WheelEvent.DOM_DELTA_PIXEL, el, 320)).toBe(0.25);
  });
});
