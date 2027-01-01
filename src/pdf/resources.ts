import pdfjsPackage from "pdfjs-dist/package.json";

/**
 * Same-origin URLs for the PDF.js auxiliary files packaged from the installed
 * `pdfjs-dist` copy.
 *
 * The Vite plugin in `scripts/pdf-assets.ts` publishes the exact allowlisted
 * files under `/<base>/pdfjs-assets/<version>/`, using the version from that
 * same package manifest. Nothing here reaches the network: the renderer only
 * asks PDF.js to fetch CMaps, standard fonts, ICC data and image decoder
 * resources from the app's own origin.
 *
 * Published groups: `cmaps/`, `standard_fonts/`, `iccs/`, and the runtime
 * `wasm/` decoder resources (JBIG2, OpenJPEG, qcms), all with their licence
 * notices. The stale alternate `image_decoders/` JavaScript builds are not
 * published. WASM execution stays disabled in `document.ts` because the
 * production CSP has no `wasm-unsafe-eval`; PDF.js uses its JS JBIG2/CCITT
 * decoders and the packaged no-WASM OpenJPEG fallback, while qcms ICC colour
 * conversion remains unavailable.
 */

/** Root URL segment that holds the versioned PDF.js auxiliary files. */
export const PDFJS_ASSET_PATH = "pdfjs-assets";

/** Version of the installed `pdfjs-dist` package, read from its manifest. */
export const PDFJS_ASSET_VERSION: string = pdfjsPackage.version;

/**
 * Options the renderer spreads into `pdfjs.getDocument`.
 *
 * Every URL ends with a slash because PDF.js appends the requested file name
 * directly. `cMapPacked` selects the binary `.bcmap` files shipped in the
 * package instead of the uncompressed CMap sources.
 */
export type PdfJsResourceOptions = {
  cMapUrl: string;
  cMapPacked: true;
  standardFontDataUrl: string;
  iccUrl: string;
  wasmUrl: string;
};

/** Builds the versioned base URL for the packaged PDF.js assets. */
export function pdfAssetBaseUrl(
  version: string = PDFJS_ASSET_VERSION,
  baseUrl: string = import.meta.env.BASE_URL,
): string {
  if (version.trim().length === 0) {
    throw new Error("The PDF.js asset version must not be empty.");
  }
  const base = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  return `${base}${PDFJS_ASSET_PATH}/${encodeURIComponent(version)}/`;
}

/** Resolves the auxiliary directory URLs PDF.js expects for one asset base. */
export function pdfJsResourceOptions(base: string = pdfAssetBaseUrl()): PdfJsResourceOptions {
  const normalized = base.endsWith("/") ? base : `${base}/`;
  return {
    cMapUrl: `${normalized}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${normalized}standard_fonts/`,
    iccUrl: `${normalized}iccs/`,
    wasmUrl: `${normalized}wasm/`,
  };
}
