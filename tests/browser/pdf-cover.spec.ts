import { execFileSync } from "node:child_process";
import { expect, type Page, test } from "@playwright/test";

/**
 * Proves the real PDF first-page cover producer against actual PDF.js: a
 * three-page fixture with distinct page colors and no embedded /Thumb image is
 * served to the browser, only physical page one is rendered into a bounded
 * canvas, encoded as WebP, and written through the same injected cache contract
 * the library card uses. Cache hits must not read the source or open a worker.
 */

const HARNESS_BODY =
  '<!doctype html><html><body><script type="module" src="/tests/pdf-cover-harness.tsx"></script></body></html>';

type WriteRecord = {
  id: number;
  contentHash: string;
  mimeType: string;
  size: number;
  bytes: number[];
};

type Summary = {
  mode: string;
  mimeType: string | null;
  bytes: number[] | null;
  width: number | null;
  height: number | null;
  pixel: [number, number, number] | null;
  signature: { riff: string; webp: string } | null;
  events: { cacheReads: number; sourceReads: number; opens: number; writes: WriteRecord[] };
  identityChecks: number;
};

type HarnessWindow = {
  pdfCoverHarness?: { done: boolean; summary: Summary; results?: Summary[] };
};

async function openHarness(page: Page, mode: string): Promise<HarnessWindow["pdfCoverHarness"]> {
  await page.goto(`/pdf-cover-test?mode=${mode}`);
  await page.waitForFunction(
    () => (window as unknown as HarnessWindow).pdfCoverHarness?.done === true,
  );
  return page.evaluate(() => (window as unknown as HarnessWindow).pdfCoverHarness) as Promise<
    HarnessWindow["pdfCoverHarness"]
  >;
}

async function run(page: Page, mode: string): Promise<Summary> {
  const harness = await openHarness(page, mode);
  return harness?.summary as Summary;
}

async function runConcurrent(page: Page): Promise<Summary[]> {
  const harness = await openHarness(page, "concurrent");
  return harness?.results ?? [];
}

test.beforeEach(async ({ page }) => {
  const bytes = execFileSync("python3", ["tests/pdf_fixture.py"]);
  await page.route("**/cover-fixture.pdf*", (route) =>
    route.fulfill({ contentType: "application/pdf", body: bytes }),
  );
  await page.route("**/pdf-cover-test*", (route) =>
    route.fulfill({ contentType: "text/html", body: HARNESS_BODY }),
  );
});

test("renders only the first colored page into a bounded WebP and stores it", async ({ page }) => {
  const summary = await run(page, "produce");

  expect(summary.events).toMatchObject({ cacheReads: 1, sourceReads: 1, opens: 1 });
  expect(summary.events.writes).toHaveLength(1);
  const write = summary.events.writes[0];
  expect(write.id).toBe(7);
  expect(write.contentHash).toBe(
    "7f2c0c2d1f0e9a4b6c8d2e4f6a8b0c1d2e4f6a8b0c1d2e4f6a8b0c1d2e4f6a8b",
  );
  expect(write.mimeType).toBe("image/webp");
  expect(write.size).toBe(summary.bytes?.length);

  expect(summary.mimeType).toBe("image/webp");
  expect(summary.signature).toEqual({ riff: "RIFF", webp: "WEBP" });
  expect(summary.width).toBeGreaterThan(0);
  expect(summary.height).toBeGreaterThan(0);
  expect(Math.max(summary.width ?? 0, summary.height ?? 0)).toBeLessThanOrEqual(256);
  expect(summary.height).toBeGreaterThan(summary.width ?? 0);

  // Physical page one is red; page two is green. Real decoded pixels must match
  // the first page and must not be page two's palette.
  const pixel = summary.pixel ?? [0, 0, 0];
  expect(pixel[0]).toBeGreaterThan(140);
  expect(pixel[0]).toBeGreaterThan(pixel[1] + 40);
  expect(pixel[1]).toBeLessThan(110);
  expect(pixel[2]).toBeLessThan(110);
});

test("serves a cache hit without reading the source or opening the PDF renderer", async ({
  page,
}) => {
  const summary = await run(page, "hit");

  expect(summary.events).toMatchObject({ cacheReads: 1, sourceReads: 0, opens: 0 });
  expect(summary.events.writes).toHaveLength(0);
  expect(summary.mimeType).toBe("image/webp");
  expect(summary.signature).toEqual({ riff: "RIFF", webp: "WEBP" });
  expect(summary.width).toBe(1);
  expect(summary.height).toBe(1);
});

test("returns no cover and writes nothing when the PDF source cannot be read", async ({ page }) => {
  const summary = await run(page, "failure");

  expect(summary.events).toMatchObject({ cacheReads: 1, sourceReads: 1, opens: 0 });
  expect(summary.events.writes).toHaveLength(0);
  expect(summary.mimeType).toBeNull();
  expect(summary.bytes).toBeNull();
});

test("does not read or render when the card identity changed before the source read", async ({
  page,
}) => {
  const summary = await run(page, "stale-before");

  expect(summary.events).toMatchObject({ cacheReads: 1, sourceReads: 0, opens: 0 });
  expect(summary.events.writes).toHaveLength(0);
  expect(summary.mimeType).toBeNull();
});

test("does not render or store when the card identity changed after the source read", async ({
  page,
}) => {
  const summary = await run(page, "stale-before-render");

  expect(summary.events).toMatchObject({ cacheReads: 1, sourceReads: 1, opens: 0 });
  expect(summary.events.writes).toHaveLength(0);
  expect(summary.mimeType).toBeNull();
});

test("renders page one but never stores it after the card identity changed", async ({ page }) => {
  const summary = await run(page, "stale-after-render");

  expect(summary.events).toMatchObject({ cacheReads: 1, sourceReads: 1, opens: 1 });
  expect(summary.events.writes).toHaveLength(0);
  expect(summary.mimeType).toBeNull();
});

test("serializes two card covers so neither steals the shared PDF worker port", async ({
  page,
}) => {
  const results = await runConcurrent(page);

  expect(results).toHaveLength(2);
  for (const result of results) {
    expect(result.mimeType).toBe("image/webp");
    expect(result.signature).toEqual({ riff: "RIFF", webp: "WEBP" });
    expect(Math.max(result.width ?? 0, result.height ?? 0)).toBeLessThanOrEqual(256);
    expect(result.pixel?.[0] ?? 0).toBeGreaterThan(140);
  }
  const events = results[0].events;
  expect(events).toMatchObject({ cacheReads: 2, sourceReads: 2, opens: 2 });
  expect(events.writes).toHaveLength(2);
  expect(events.writes.map((write) => write.id).sort()).toEqual([7, 8]);
});
