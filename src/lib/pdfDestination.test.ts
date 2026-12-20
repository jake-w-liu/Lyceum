import { describe, expect, it } from "vitest";
import { pdfDestination } from "./pdfDestination";

// CropBox [20 30 320 430], UserUnit 2, quarter turn clockwise.
const rotated = {
  width: 800,
  height: 600,
  rotation: 90,
  convertToViewportPoint: (x: number, y: number) => [
    2 * (y - 30),
    2 * (x - 20),
  ],
  convertToPdfPoint: (x: number, y: number) => [20 + y / 2, 30 + x / 2],
};
const target = (name: string, ...args: unknown[]) =>
  pdfDestination(rotated, [0, { name }, ...args], 616, 296);

describe("PDF destinations in displayed coordinates", () => {
  it("fits all four sides of a rotated rectangle regardless of corner order", () => {
    const expected = { left: 290, top: 280, center: "both", zoom: 296 / 400 };
    expect(target("FitR", 60, 140, 260, 210)).toEqual(expected);
    expect(target("FitR", 260, 210, 60, 140)).toEqual(expected);
  });

  it("maps a single coordinate to the right display axis", () => {
    expect(target("XYZ", 80, null, 1.25)).toEqual({
      left: 0,
      top: 120,
      center: "vertical",
      zoom: 1.25,
    });
    for (const name of ["FitH", "FitBH"]) {
      expect(target(name, 190)).toEqual({
        left: 320,
        top: 0,
        center: null,
        zoom: 616 / 800,
      });
    }
    for (const name of ["FitV", "FitBV"]) {
      expect(target(name, 80)).toEqual({
        left: 0,
        top: 120,
        center: "vertical",
        zoom: 296 / 600,
      });
    }
  });

  it("keeps null, out-of-page and malformed values bounded", () => {
    expect(target("XYZ", null, null, 0)).toEqual({
      left: 0,
      top: 0,
      center: null,
      zoom: null,
    });
    expect(target("XYZ", -100, 800, Infinity)).toMatchObject({
      top: 0,
      left: 800,
      zoom: null,
    });
    expect(target("FitR", 20, 30, 20, 400)).toMatchObject({
      center: null,
      zoom: null,
    });
    expect(target("FitR", NaN, 20, 30, 40).zoom).toBeNull();
    expect(target("FitB").zoom).toBe(296 / 600);
    expect(pdfDestination(rotated, [0, { name: "Fit" }], 0, 0).zoom).toBeNull();
  });
});
