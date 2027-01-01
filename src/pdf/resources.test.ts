import { describe, expect, it } from "vitest";
import {
  PDFJS_ASSET_PATH,
  PDFJS_ASSET_VERSION,
  pdfAssetBaseUrl,
  pdfJsResourceOptions,
} from "./resources";

describe("packaged PDF.js resource URLs", () => {
  it("reads a populated pdfjs-dist version from the installed package", () => {
    expect(PDFJS_ASSET_VERSION).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("builds a versioned, root-relative asset base", () => {
    expect(PDFJS_ASSET_PATH).toBe("pdfjs-assets");
    expect(pdfAssetBaseUrl("5.6.205", "/")).toBe("/pdfjs-assets/5.6.205/");
  });

  it("rejects an empty asset version instead of serving an unversioned path", () => {
    expect(() => pdfAssetBaseUrl("", "/")).toThrow(/version/i);
  });

  it("points PDF.js at each packaged auxiliary directory with trailing slashes", () => {
    expect(pdfJsResourceOptions("/pdfjs-assets/5.6.205/")).toEqual({
      cMapUrl: "/pdfjs-assets/5.6.205/cmaps/",
      cMapPacked: true,
      standardFontDataUrl: "/pdfjs-assets/5.6.205/standard_fonts/",
      iccUrl: "/pdfjs-assets/5.6.205/iccs/",
      wasmUrl: "/pdfjs-assets/5.6.205/wasm/",
    });
  });

  it("adds the missing trailing slash before the auxiliary directories", () => {
    expect(pdfJsResourceOptions("/pdfjs-assets/5.6.205").cMapUrl).toBe(
      "/pdfjs-assets/5.6.205/cmaps/",
    );
  });
});
