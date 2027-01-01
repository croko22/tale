import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type Server } from "node:http";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { build, createServer as createViteServer } from "vite";
import solid from "vite-plugin-solid";
import { pdfJsAssetsPlugin } from "../../scripts/pdf-assets";

/**
 * Proves the PDF.js auxiliary assets are packaged versioned, same-origin and
 * offline in both the Vite dev server and the production bundle.
 *
 * The browser case opens the fixture through the real `PdfDocumentSession`, so
 * the CMap fetches come from PDF.js itself. The harness is served with the
 * production Tauri CSP and every non-local request is aborted, so a successful
 * run proves real PDF.js consumed the packaged CMap without a network escape.
 */

test.describe.configure({ timeout: 300_000 });

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const PACKAGE_ROOT = join(REPO_ROOT, "node_modules/pdfjs-dist");
const APP_DIST = join(REPO_ROOT, "dist");
const TEMP_ROOT = "/tmp/opencode";

const HARNESS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>PDF.js packaged resources</title>
  </head>
  <body>
    <script type="module" src="/harness.js"></script>
  </body>
</html>`;

// Mirrors the production CSP in src-tauri/tauri.conf.json; the only addition is
// the app's own origin, which is already covered by 'self'.
const PRODUCTION_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' blob:",
  "img-src 'self' blob: data:",
  "font-src 'self' blob: data:",
  "frame-src blob:",
  "connect-src 'self' ipc: http://ipc.localhost",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

type ExpectedAsset = { urlPath: string; sourcePath: string };
type HarnessOutcome =
  | { status: "pending" }
  | {
      status: "ok";
      pageCount: number;
      text: string;
      inked: number;
      renderError: string | null;
    }
  | { status: "error"; error: string };

let workingDirectory: string;
let harnessRoot: string;
let harnessOrigin: string;
let pdfjsVersion: string;
let expectedAssets: ExpectedAsset[];
let fixtureBytes: Buffer;
let server: Server;

async function readPackageVersion(): Promise<string> {
  const manifest = JSON.parse(await readFile(join(PACKAGE_ROOT, "package.json"), "utf8")) as {
    name?: unknown;
    version?: unknown;
  };
  if (manifest.name !== "pdfjs-dist" || typeof manifest.version !== "string") {
    throw new Error("The installed pdfjs-dist package manifest is not usable.");
  }
  return manifest.version;
}

async function namesIn(directory: string, matches: (name: string) => boolean): Promise<string[]> {
  const entries = await readdir(join(PACKAGE_ROOT, directory), { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && matches(entry.name))
    .map((entry) => entry.name)
    .sort();
}

/**
 * Independently derives the expected allowlist from the installed package. It
 * deliberately does not import the plugin's list, so a drift in the publishing
 * code cannot silently redefine the expectation.
 */
async function expectedPdfAssets(): Promise<ExpectedAsset[]> {
  const assets: ExpectedAsset[] = [];
  const add = (directory: string, name: string): void => {
    assets.push({
      urlPath: `${directory}/${name}`,
      sourcePath: join(PACKAGE_ROOT, directory, name),
    });
  };

  for (const name of await namesIn("cmaps", (entry) => entry.endsWith(".bcmap"))) {
    add("cmaps", name);
  }
  add("cmaps", "LICENSE");
  for (const name of await namesIn(
    "standard_fonts",
    (entry) => entry.endsWith(".pfb") || entry.endsWith(".ttf"),
  )) {
    add("standard_fonts", name);
  }
  add("standard_fonts", "LICENSE_FOXIT");
  add("standard_fonts", "LICENSE_LIBERATION");
  for (const name of await namesIn("iccs", (entry) => entry.endsWith(".icc"))) {
    add("iccs", name);
  }
  add("iccs", "LICENSE");
  for (const name of [
    "jbig2.wasm",
    "openjpeg.wasm",
    "qcms_bg.wasm",
    "openjpeg_nowasm_fallback.js",
    "LICENSE_JBIG2",
    "LICENSE_OPENJPEG",
    "LICENSE_PDFJS_JBIG2",
    "LICENSE_PDFJS_OPENJPEG",
    "LICENSE_PDFJS_QCMS",
    "LICENSE_QCMS",
  ]) {
    add("wasm", name);
  }
  assets.push({ urlPath: "LICENSE", sourcePath: join(PACKAGE_ROOT, "LICENSE") });
  return assets;
}

/** Lists every file below `root` as a forward-slash relative path. */
async function listRelativeFiles(root: string, prefix = ""): Promise<string[]> {
  let entries: Awaited<ReturnType<typeof readdir>>;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    const relativePath = prefix.length > 0 ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...(await listRelativeFiles(join(root, entry.name), relativePath)));
    } else {
      files.push(relativePath);
    }
  }
  return files.sort();
}

function contentTypeFor(filePath: string): string {
  if (filePath.endsWith(".html")) return "text/html; charset=utf-8";
  if (filePath.endsWith(".js")) return "text/javascript; charset=utf-8";
  if (filePath.endsWith(".css")) return "text/css; charset=utf-8";
  if (filePath.endsWith(".pdf")) return "application/pdf";
  if (filePath.endsWith(".wasm")) return "application/wasm";
  if (filePath.endsWith(".ttf")) return "font/ttf";
  if (filePath.endsWith(".icc")) return "application/vnd.iccprofile";
  return "application/octet-stream";
}

async function buildHarness(): Promise<void> {
  await build({
    configFile: false,
    root: REPO_ROOT,
    publicDir: false,
    logLevel: "error",
    plugins: [solid(), pdfJsAssetsPlugin({ packageRoot: PACKAGE_ROOT })],
    build: {
      outDir: harnessRoot,
      emptyOutDir: true,
      target: "es2022",
      rollupOptions: {
        input: join(REPO_ROOT, "tests/pdf-resources-harness.tsx"),
        output: {
          format: "es",
          entryFileNames: "harness.js",
          chunkFileNames: "chunks/[name]-[hash].js",
          assetFileNames: "assets/[name]-[hash][extname]",
        },
      },
    },
  });
}

test.beforeAll(async () => {
  await mkdir(TEMP_ROOT, { recursive: true });
  workingDirectory = await mkdtemp(join(TEMP_ROOT, "pdf-resources-"));
  harnessRoot = join(workingDirectory, "dist");
  pdfjsVersion = await readPackageVersion();
  expectedAssets = await expectedPdfAssets();

  await buildHarness();
  await writeFile(join(harnessRoot, "index.html"), HARNESS_HTML);
  fixtureBytes = execFileSync("python3", [join(REPO_ROOT, "tests/pdf-resources-fixture.py")]);
  await writeFile(join(harnessRoot, "fixture.pdf"), fixtureBytes);

  // Build the actual application with its real Vite config.
  execFileSync("bun", ["run", "build"], {
    cwd: REPO_ROOT,
    stdio: "pipe",
    timeout: 240_000,
  });

  server = createHttpServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const pathname = decodeURIComponent(url.pathname);
      const relativePath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
      const filePath = resolve(harnessRoot, relativePath);
      if (filePath !== harnessRoot && !filePath.startsWith(`${harnessRoot}${sep}`)) {
        response.statusCode = 404;
        response.end("Not found");
        return;
      }
      const body = await readFile(filePath);
      response.statusCode = 200;
      response.setHeader("Content-Type", contentTypeFor(filePath));
      response.setHeader("Content-Security-Policy", PRODUCTION_CSP);
      response.setHeader("X-Content-Type-Options", "nosniff");
      response.setHeader("Cache-Control", "no-store");
      response.end(body);
    } catch {
      response.statusCode = 404;
      response.end("Not found");
    }
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("The harness server did not bind.");
  harnessOrigin = `http://127.0.0.1:${address.port}`;
});

test.afterAll(async () => {
  if (server) {
    await new Promise<void>((resolveClose, rejectClose) => {
      server.close((error) => (error ? rejectClose(error) : resolveClose()));
    });
  }
  if (workingDirectory) await rm(workingDirectory, { recursive: true, force: true });
});

test("publishes every allowlisted PDF.js asset byte-for-byte in the production build", async () => {
  const root = join(APP_DIST, "pdfjs-assets", pdfjsVersion);
  const published = await listRelativeFiles(root);
  expect(published).toEqual(expectedAssets.map((asset) => asset.urlPath).sort());

  for (const asset of expectedAssets) {
    const [built, source] = await Promise.all([
      readFile(join(root, asset.urlPath)),
      readFile(asset.sourcePath),
    ]);
    expect(built.equals(source), `${asset.urlPath} must match the installed package`).toBe(true);
  }

  for (const notice of [
    "LICENSE",
    "cmaps/LICENSE",
    "standard_fonts/LICENSE_FOXIT",
    "standard_fonts/LICENSE_LIBERATION",
    "iccs/LICENSE",
    "wasm/LICENSE_JBIG2",
    "wasm/LICENSE_OPENJPEG",
    "wasm/LICENSE_QCMS",
  ]) {
    expect(published).toContain(notice);
  }
});

test("Vite dev serves the allowlisted files and rejects anything else", async () => {
  const devServer = await createViteServer({
    configFile: false,
    root: REPO_ROOT,
    publicDir: false,
    logLevel: "silent",
    plugins: [solid(), pdfJsAssetsPlugin({ packageRoot: PACKAGE_ROOT })],
    server: { host: "127.0.0.1", port: 0, strictPort: false },
  });
  await devServer.listen();
  try {
    const origin = devServer.resolvedUrls?.local[0];
    if (!origin) throw new Error("The Vite dev server did not expose a local URL.");
    const base = `pdfjs-assets/${pdfjsVersion}/`;

    const cmapResponse = await fetch(new URL(`${base}cmaps/UniJIS-UCS2-H.bcmap`, origin));
    expect(cmapResponse.status).toBe(200);
    expect(cmapResponse.headers.get("content-type")).toBe("application/octet-stream");
    const cmapBytes = Buffer.from(await cmapResponse.arrayBuffer());
    expect(cmapBytes.equals(await readFile(join(PACKAGE_ROOT, "cmaps/UniJIS-UCS2-H.bcmap")))).toBe(
      true,
    );

    const fontResponse = await fetch(
      new URL(`${base}standard_fonts/LiberationSans-Regular.ttf`, origin),
    );
    expect(fontResponse.status).toBe(200);
    expect(fontResponse.headers.get("content-type")).toBe("font/ttf");

    const noticeResponse = await fetch(new URL(`${base}cmaps/LICENSE`, origin));
    expect(noticeResponse.status).toBe(200);

    for (const path of [
      `${base}cmaps/NotAReal.bcmap`,
      `${base}package.json`,
      `${base}build/pdf.mjs`,
      `${base}wasm/README.md`,
    ]) {
      const response = await fetch(new URL(path, origin));
      expect(response.status, path).toBe(404);
    }
  } finally {
    await devServer.close();
  }
});

test("real PDF.js consumes the packaged CMaps through the Vite dev server", async ({ page }) => {
  const devServer = await createViteServer({
    configFile: false,
    root: REPO_ROOT,
    publicDir: false,
    logLevel: "silent",
    plugins: [solid(), pdfJsAssetsPlugin({ packageRoot: PACKAGE_ROOT })],
    server: { host: "127.0.0.1", port: 0, strictPort: false },
  });
  await devServer.listen();
  try {
    const origin = devServer.resolvedUrls?.local[0];
    if (!origin) throw new Error("The Vite dev server did not expose a local URL.");
    const assetStatuses = new Map<string, number>();
    page.on("response", (response) => {
      const url = new URL(response.url());
      if (url.pathname.startsWith("/pdfjs-assets/")) {
        assetStatuses.set(url.pathname, response.status());
      }
    });
    await page.route("**/pdf-resources-dev.html", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><html><body><script type="module" src="/tests/pdf-resources-harness.tsx"></script></body></html>`,
      }),
    );
    await page.route("**/fixture.pdf", (route) =>
      route.fulfill({ contentType: "application/pdf", body: fixtureBytes }),
    );

    await page.goto(new URL("pdf-resources-dev.html", origin).toString());
    await page.waitForFunction(
      () =>
        (window as { pdfResourcesHarness?: { status: string } }).pdfResourcesHarness?.status !==
        "pending",
      undefined,
      { timeout: 60_000 },
    );
    const outcome = (await page.evaluate(
      () => (window as { pdfResourcesHarness: unknown }).pdfResourcesHarness,
    )) as HarnessOutcome;

    expect(outcome.status).toBe("ok");
    if (outcome.status !== "ok") {
      throw new Error(
        `The PDF resources harness failed: ${outcome.status === "error" ? outcome.error : outcome.status}`,
      );
    }
    expect(outcome.text.replace(/\s+/g, "")).toContain("日本");
    expect(assetStatuses.get(`/pdfjs-assets/${pdfjsVersion}/cmaps/UniJIS-UCS2-H.bcmap`)).toBe(200);
  } finally {
    await devServer.close();
  }
});

test("real PDF.js consumes the packaged CMaps under the production CSP", async ({ page }) => {
  const externalRequests: string[] = [];
  const cspViolations: string[] = [];
  const pageErrors: string[] = [];
  const workerUrls: string[] = [];
  const assetStatuses = new Map<string, number>();

  await page.route(/^https?:\/\/(?!127\.0\.0\.1)/, async (route) => {
    externalRequests.push(route.request().url());
    await route.abort();
  });
  page.on("worker", (worker) => workerUrls.push(worker.url()));
  page.on("response", (response) => {
    const url = new URL(response.url());
    if (url.origin === harnessOrigin && url.pathname.startsWith("/pdfjs-assets/")) {
      assetStatuses.set(url.pathname, response.status());
    }
  });
  page.on("console", (message) => {
    if (/content security policy/i.test(message.text())) cspViolations.push(message.text());
  });
  page.on("pageerror", (error) => pageErrors.push(error.message));

  const documentResponse = await page.goto(harnessOrigin);
  expect(documentResponse?.headers()["content-security-policy"]).toContain("script-src 'self'");

  await page.waitForFunction(
    () =>
      (window as { pdfResourcesHarness?: { status: string } }).pdfResourcesHarness?.status !==
      "pending",
    undefined,
    { timeout: 60_000 },
  );
  const outcome = (await page.evaluate(
    () => (window as { pdfResourcesHarness: unknown }).pdfResourcesHarness,
  )) as HarnessOutcome;

  expect(outcome.status).toBe("ok");
  if (outcome.status !== "ok") {
    throw new Error(
      `The PDF resources harness failed: ${outcome.status === "error" ? outcome.error : outcome.status}`,
    );
  }
  expect(outcome.pageCount).toBe(1);
  expect(outcome.text.replace(/\s+/g, "")).toContain("日本");
  expect(outcome.renderError).toBeNull();
  expect(outcome.inked).toBeGreaterThan(0);
  expect(assetStatuses.get(`/pdfjs-assets/${pdfjsVersion}/cmaps/UniJIS-UCS2-H.bcmap`)).toBe(200);
  expect(assetStatuses.get(`/pdfjs-assets/${pdfjsVersion}/cmaps/Adobe-Japan1-UCS2.bcmap`)).toBe(
    200,
  );
  expect(externalRequests).toEqual([]);
  expect(cspViolations).toEqual([]);
  expect(pageErrors).toEqual([]);
  expect(workerUrls.length).toBeGreaterThan(0);
  for (const workerUrl of workerUrls) {
    expect(workerUrl.startsWith(harnessOrigin), workerUrl).toBe(true);
  }
});
