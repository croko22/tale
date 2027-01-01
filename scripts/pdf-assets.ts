import { createReadStream, readFileSync, readdirSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import type { Plugin } from "vite";

/**
 * Publishes the PDF.js auxiliary files from the installed `pdfjs-dist` copy.
 *
 * PDF.js needs its CMaps, standard fonts, ICC profiles and image decoder
 * resources at runtime. This plugin exposes an explicit allowlist of those
 * package directories and entries under a versioned, same-origin URL:
 *
 *   /pdfjs-assets/<pdfjs-dist version>/<directory>/<file>
 *
 * `vite dev` serves exactly the allowlisted files through a bounded middleware;
 * `vite build` emits the same bytes into the bundle. It is not a general file
 * server: unknown paths under the versioned prefix return 404, and nothing
 * outside the listed package directories is ever read.
 *
 * The alternate `image_decoders/` JavaScript builds are intentionally not
 * published. The runtime image decoder resources PDF.js fetches are the WASM
 * JBIG2/OpenJPEG modules and the no-WASM OpenJPEG fallback in `wasm/`.
 */

/** URL segment that owns the versioned PDF.js auxiliary assets. */
export const PDFJS_ASSET_URL_SEGMENT = "pdfjs-assets";

/** One allowlisted package directory and the entries published from it. */
type AssetGroup = {
  /** Directory inside `node_modules/pdfjs-dist`. */
  readonly packageDirectory: string;
  /** Directory name used below the versioned URL. */
  readonly urlDirectory: string;
  /** File extensions published from the directory. */
  readonly extensions: readonly string[];
  /** Exact file names published instead of an extension scan. */
  readonly files: readonly string[];
  /** Exact licence notices that must accompany the group. */
  readonly notices: readonly string[];
};

const ASSET_GROUPS: readonly AssetGroup[] = [
  {
    packageDirectory: "cmaps",
    urlDirectory: "cmaps",
    extensions: [".bcmap"],
    files: [],
    notices: ["LICENSE"],
  },
  {
    packageDirectory: "standard_fonts",
    urlDirectory: "standard_fonts",
    extensions: [".pfb", ".ttf"],
    files: [],
    notices: ["LICENSE_FOXIT", "LICENSE_LIBERATION"],
  },
  {
    packageDirectory: "iccs",
    urlDirectory: "iccs",
    extensions: [".icc"],
    files: [],
    notices: ["LICENSE"],
  },
  {
    packageDirectory: "wasm",
    urlDirectory: "wasm",
    extensions: [],
    files: ["jbig2.wasm", "openjpeg.wasm", "qcms_bg.wasm", "openjpeg_nowasm_fallback.js"],
    notices: [
      "LICENSE_JBIG2",
      "LICENSE_OPENJPEG",
      "LICENSE_PDFJS_JBIG2",
      "LICENSE_PDFJS_OPENJPEG",
      "LICENSE_PDFJS_QCMS",
      "LICENSE_QCMS",
    ],
  },
];

/** Package-relative licence files published at the versioned root. */
const ROOT_NOTICES = ["LICENSE"] as const;

/** One published file: its source inside the package and its URL path. */
export type PdfAssetFile = {
  /** Absolute path inside the installed package. */
  readonly sourcePath: string;
  /** URL path relative to the versioned asset root. */
  readonly urlPath: string;
};

type PdfJsPackage = {
  readonly name: string;
  readonly version: string;
};

/** Reads and validates the installed `pdfjs-dist` manifest. */
export function readPdfJsPackage(packageRoot: string): PdfJsPackage {
  const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as {
    name?: unknown;
    version?: unknown;
  };
  if (manifest.name !== "pdfjs-dist") {
    throw new Error(`Expected pdfjs-dist at ${packageRoot}, found ${String(manifest.name)}.`);
  }
  if (typeof manifest.version !== "string" || !/^\d+\.\d+\.\d+(?:[-+].*)?$/.test(manifest.version)) {
    throw new Error(`The pdfjs-dist version is not URL-safe: ${String(manifest.version)}.`);
  }
  return { name: manifest.name, version: manifest.version };
}

/** Lists every allowlisted auxiliary file with its versioned URL path. */
export function listPdfAssetFiles(packageRoot: string): PdfAssetFile[] {
  const files: PdfAssetFile[] = [];
  const seen = new Set<string>();
  const add = (urlPath: string, sourcePath: string): void => {
    if (seen.has(urlPath)) throw new Error(`Duplicate PDF.js asset URL: ${urlPath}.`);
    seen.add(urlPath);
    files.push({ sourcePath, urlPath });
  };

  for (const group of ASSET_GROUPS) {
    const directory = join(packageRoot, group.packageDirectory);
    const entries = readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name);
    const names = new Set<string>();
    for (const name of entries) {
      if (group.extensions.includes(extname(name))) names.add(name);
    }
    for (const name of group.files) {
      if (!entries.includes(name)) {
        throw new Error(`Missing required PDF.js asset: ${group.packageDirectory}/${name}.`);
      }
      names.add(name);
    }
    for (const notice of group.notices) {
      if (!entries.includes(notice)) {
        throw new Error(`Missing PDF.js licence notice: ${group.packageDirectory}/${notice}.`);
      }
      names.add(notice);
    }
    for (const name of [...names].sort()) {
      add(`${group.urlDirectory}/${name}`, join(directory, name));
    }
  }

  for (const notice of ROOT_NOTICES) {
    const sourcePath = join(packageRoot, notice);
    if (!statSync(sourcePath).isFile()) {
      throw new Error(`Missing PDF.js licence notice: ${notice}.`);
    }
    add(notice, sourcePath);
  }

  return files;
}

/** Maps a published file name to the response content type. */
function contentTypeFor(urlPath: string): string {
  const name = urlPath.slice(urlPath.lastIndexOf("/") + 1);
  if (name === "LICENSE" || name.startsWith("LICENSE_")) return "text/plain; charset=utf-8";
  switch (extname(name)) {
    case ".bcmap":
    case ".pfb":
      return "application/octet-stream";
    case ".ttf":
      return "font/ttf";
    case ".icc":
      return "application/vnd.iccprofile";
    case ".wasm":
      return "application/wasm";
    case ".js":
      return "text/javascript; charset=utf-8";
    default:
      return "application/octet-stream";
  }
}

function isVersionedPath(pathname: string, prefix: string): boolean {
  return pathname.startsWith(prefix);
}

export type PdfJsAssetsOptions = {
  /** Overrides the installed package directory; defaults to this project's copy. */
  readonly packageRoot?: string;
};

/**
 * Creates the Vite plugin that serves and publishes the PDF.js auxiliary files.
 */
export function pdfJsAssetsPlugin(options: PdfJsAssetsOptions = {}): Plugin {
  const packageRoot = options.packageRoot ?? resolve(process.cwd(), "node_modules/pdfjs-dist");
  let version = "";
  let files: PdfAssetFile[] = [];
  let isBuild = false;

  const load = (): void => {
    version = readPdfJsPackage(packageRoot).version;
    files = listPdfAssetFiles(packageRoot);
  };

  return {
    name: "tale:pdfjs-assets",
    enforce: "pre",

    config(_config, environment) {
      load();
      isBuild = environment.command === "build";
    },

    configureServer(server) {
      const base = server.config.base.endsWith("/")
        ? server.config.base
        : `${server.config.base}/`;
      const prefix = `${base}${PDFJS_ASSET_URL_SEGMENT}/${version}/`;
      const byUrl = new Map(files.map((file) => [file.urlPath, file.sourcePath]));

      server.middlewares.use((request, response, next) => {
        const method = request.method ?? "GET";
        if (method !== "GET" && method !== "HEAD") {
          next();
          return;
        }
        let pathname: string;
        try {
          pathname = decodeURIComponent((request.url ?? "").split("?")[0] ?? "");
        } catch {
          next();
          return;
        }
        if (!isVersionedPath(pathname, prefix)) {
          next();
          return;
        }

        const sourcePath = byUrl.get(pathname.slice(prefix.length));
        if (!sourcePath) {
          response.statusCode = 404;
          response.end("Not found");
          return;
        }

        const stat = statSync(sourcePath);
        response.setHeader("Content-Type", contentTypeFor(sourcePath));
        response.setHeader("Content-Length", stat.size);
        response.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        response.setHeader("X-Content-Type-Options", "nosniff");
        if (method === "HEAD") {
          response.end();
          return;
        }
        createReadStream(sourcePath).pipe(response);
      });
    },

    buildStart() {
      if (!isBuild) return;
      if (files.length === 0) load();
      for (const file of files) {
        this.emitFile({
          type: "asset",
          fileName: `${PDFJS_ASSET_URL_SEGMENT}/${version}/${file.urlPath}`,
          source: readFileSync(file.sourcePath),
        });
      }
    },
  };
}
