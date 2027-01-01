import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { isGalleryRequest } from "./gallery-gate";

const here = dirname(fileURLToPath(import.meta.url));

describe("isGalleryRequest", () => {
  it("accepts the gallery query flag", () => {
    expect(isGalleryRequest("?gallery")).toBe(true);
    expect(isGalleryRequest("?x=1&gallery")).toBe(true);
    expect(isGalleryRequest("?gallery=1")).toBe(true);
  });

  it("ignores unrelated query parameters", () => {
    expect(isGalleryRequest("")).toBe(false);
    expect(isGalleryRequest("?gal=1")).toBe(false);
    expect(isGalleryRequest("?view=gallery")).toBe(false);
  });
});

describe("gallery entry guard", () => {
  it("keeps the dynamic import behind the static DEV operand", () => {
    const entry = readFileSync(resolve(here, "..", "index.tsx"), "utf8");

    // Production builds fold the branch away only while import.meta.env.DEV is
    // the first operand and the gate is a plain call; the build check greps
    // dist for the fixture markers after any change to this line.
    expect(entry).toMatch(/import\.meta\.env\.DEV && isGalleryRequest\(window\.location\.search\)/);
    expect(entry).toContain('import("./dev/gallery")');
  });
});
