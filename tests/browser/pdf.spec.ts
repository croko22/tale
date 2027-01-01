import { execFileSync } from "node:child_process";
import { expect, type Page, test } from "@playwright/test";

/**
 * Exercises the real PDF.js page renderer: a real fixture PDF is served to the
 * browser, rendered to a canvas, given a positioned selectable text layer, and
 * navigated page by page. The extracted-text reader is checked as the fallback
 * when the byte source is rejected.
 */

const HARNESS_BODY =
  '<!doctype html><html><body><script type="module" src="/tests/pdf-harness.tsx"></script></body></html>';

type SavedCall = { id: number; locator: string; version: number; sentenceIndex: number };

/** Reads the harness's in-memory gateway record from the browser page. */
async function readHarness(page: Page): Promise<{ calls: SavedCall[]; events: string[] }> {
  return page.evaluate(() => {
    const api = (
      window as unknown as {
        pdfHarness: { progressCalls: SavedCall[]; events: string[] };
      }
    ).pdfHarness;
    return { calls: [...api.progressCalls], events: [...api.events] };
  });
}

/** Closes the mounted reader exactly as the app does, then reports the writes. */
async function closeHarness(page: Page): Promise<void> {
  await page.evaluate(() =>
    (window as unknown as { pdfHarness: { close: () => Promise<void> } }).pdfHarness.close(),
  );
}

test.beforeEach(async ({ page }) => {
  const bytes = execFileSync("python3", ["tests/pdf_fixture.py"]);
  await page.route("**/fixture.pdf", (route) =>
    route.fulfill({ contentType: "application/pdf", body: bytes }),
  );
  await page.route("**/pdf-test*", (route) =>
    route.fulfill({ contentType: "text/html", body: HARNESS_BODY }),
  );
});

test("keeps text hit targets aligned with the scaled paper and clear of navigation", async ({
  page,
}) => {
  await page.setViewportSize({ width: 500, height: 800 });
  await page.goto("/pdf-test?mode=canvas");
  await expect(page.locator(".textLayer span").first()).toBeVisible();
  const canvas = page.locator(".pdf-canvas");
  const paper = await canvas.boundingBox();
  const layer = await page.locator(".pdf-page .textLayer").boundingBox();
  if (!paper || !layer) throw new Error("Missing PDF page geometry");
  expect(paper.width).toBeLessThan(612);
  expect(Math.abs(layer.width - paper.width)).toBeLessThanOrEqual(1);
  expect(Math.abs(layer.height - paper.height)).toBeLessThanOrEqual(1);
  // The fixture draws the first line at (72, 700) on a 612 × 792 PDF page.
  // Click inside that printed line, not the potentially misaligned DOM span.
  await page.mouse.click(paper.x + (paper.width * 84) / 612, paper.y + (paper.height * 84) / 792);
  await expect(page.locator("mark.pdf-sentence-selection").first()).toContainText(
    "First page selectable text",
  );
  await page.getByRole("button", { name: "Next page" }).click();
  await expect(page.getByLabel("Page number")).toContainText("2");
  await page.getByRole("button", { name: "Previous page" }).click();
  await expect(page.getByLabel("Page number")).toContainText("1");
});

test("keeps rotated pages with a non-default UserUnit aligned and selectable", async ({ page }) => {
  // The rotated fixture keeps text in unrotated default user space and declares
  // /Rotate 90, 180 and 270 with /UserUnit 2. The painted canvas already honours
  // the page viewport, so the selectable text layer must rotate with it.
  const rotated = execFileSync("python3", ["tests/pdf_fixture.py", "--rotated"]);
  await page.unroute("**/fixture.pdf");
  await page.route("**/fixture.pdf", (route) =>
    route.fulfill({ contentType: "application/pdf", body: rotated }),
  );

  const PAGE_WIDTH = 200;
  const PAGE_HEIGHT = 300;
  // Inside the first glyph ("R") of the fixture text, in PDF default user space.
  const GLYPH = { x: 34, y: 246 };

  const cases = [
    { page: 1, rotation: 90, glyph: "Rotated 90 glyphs." },
    { page: 2, rotation: 180, glyph: "Rotated 180 glyphs." },
    { page: 3, rotation: 270, glyph: "Rotated 270 glyphs." },
  ] as const;

  /** Maps a PDF default-user-space point to its painted canvas fraction. */
  function fraction(rotation: number, x: number, y: number): { fx: number; fy: number } {
    switch (rotation) {
      case 90:
        return { fx: y / PAGE_HEIGHT, fy: x / PAGE_WIDTH };
      case 180:
        return { fx: (PAGE_WIDTH - x) / PAGE_WIDTH, fy: y / PAGE_HEIGHT };
      case 270:
        return { fx: (PAGE_HEIGHT - y) / PAGE_HEIGHT, fy: (PAGE_WIDTH - x) / PAGE_WIDTH };
      default:
        return { fx: x / PAGE_WIDTH, fy: (PAGE_HEIGHT - y) / PAGE_HEIGHT };
    }
  }

  /**
   * Clicks a printed glyph inside the painted page, scrolling the document when
   * the glyph sits below the fold. The coordinates come from the canvas box and
   * the page's rotation, never from the transparent span's box.
   */
  async function clickPrintedGlyph(rotation: number): Promise<void> {
    const canvas = page.locator(".pdf-canvas");
    await canvas.scrollIntoViewIfNeeded();
    const viewport = page.viewportSize();
    if (!viewport) throw new Error("The browser viewport has no size");
    const { fx, fy } = fraction(rotation, GLYPH.x, GLYPH.y);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const paper = await canvas.boundingBox();
      if (!paper) throw new Error("Missing rotated page geometry");
      const cx = paper.x + paper.width * fx;
      const cy = paper.y + paper.height * fy;
      const inside = cx >= 4 && cx <= viewport.width - 4 && cy >= 4 && cy <= viewport.height - 4;
      if (inside) {
        await page.mouse.click(cx, cy);
        return;
      }
      await page.evaluate(
        ({ cx, cy }) => window.scrollBy(cx - window.innerWidth / 2, cy - window.innerHeight / 2),
        { cx, cy },
      );
    }
    throw new Error("Could not bring the printed PDF glyph into the viewport");
  }

  for (const width of [420, 900]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/pdf-test?mode=canvas");
    await expect(page.getByLabel("Page number")).toHaveText("1 / 3");

    for (const item of cases) {
      await expect(page.getByLabel("Page number")).toHaveText(`${item.page} / 3`);
      const canvas = page.locator(".pdf-canvas");
      await expect(canvas).toBeVisible();
      await expect(page.locator(".textLayer")).toContainText(item.glyph);

      // The rotated text layer must occupy exactly the painted page.
      const paper = await canvas.boundingBox();
      const layer = await page.locator(".pdf-page .textLayer").boundingBox();
      if (!paper || !layer) throw new Error("Missing rotated page geometry");
      expect(Math.abs(layer.x - paper.x)).toBeLessThanOrEqual(1);
      expect(Math.abs(layer.y - paper.y)).toBeLessThanOrEqual(1);
      expect(Math.abs(layer.width - paper.width)).toBeLessThanOrEqual(1);
      expect(Math.abs(layer.height - paper.height)).toBeLessThanOrEqual(1);

      await clickPrintedGlyph(item.rotation);
      await expect(page.locator("mark.pdf-sentence-selection")).toHaveText(item.glyph);
      const saved = await readHarness(page);
      expect(JSON.parse(saved.calls.at(-1)?.locator ?? "{}")).toMatchObject({
        page: item.page,
        quote: item.glyph,
      });

      // Navigation must stay clickable above the rotated text layer.
      if (item.page < cases.length) {
        await page.getByRole("button", { name: "Next page" }).click();
        await expect(page.getByLabel("Page number")).toHaveText(`${item.page + 1} / 3`);
      }
    }

    await page.getByRole("button", { name: "Previous page" }).click();
    await expect(page.getByLabel("Page number")).toHaveText("2 / 3");
  }
});

test("fits a wide page below the old minimum scale and keeps its glyphs clickable", async ({
  page,
}) => {
  // The wide fixture is a single 3000 x 300 page whose real fit is ~0.12-0.28.
  // Clamping the fit up to the old 0.5 minimum makes the canvas overflow the
  // stage, so the canvas is CSS-shrunk while the text layer keeps the clamped
  // scale; a click on the printed glyph then lands off the real span.
  const wide = execFileSync("python3", ["tests/pdf_fixture.py", "--wide"]);
  await page.unroute("**/fixture.pdf");
  await page.route("**/fixture.pdf", (route) =>
    route.fulfill({ contentType: "application/pdf", body: wide }),
  );

  const PAGE_WIDTH = 3000;
  const PAGE_HEIGHT = 300;
  // Inside the printed "W" near the middle of the page, in default user space.
  const GLYPH = { x: 1495, y: 172 };
  const SENTENCE = "Wide page glyphs.";

  for (const width of [420, 900]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto("/pdf-test?mode=canvas");
    await expect(page.getByLabel("Page number")).toHaveText("1 / 1");
    const canvas = page.locator(".pdf-canvas");
    await expect(canvas).toBeVisible();
    await expect(page.locator(".textLayer")).toContainText(SENTENCE);

    const paper = await canvas.boundingBox();
    if (!paper) throw new Error("Missing wide page geometry");
    // The real fit is below the old 0.5 minimum: a 3000pt page at ~400-852px.
    expect(paper.width).toBeLessThan(PAGE_WIDTH * 0.5);

    // Click the printed glyph position, never the transparent span box.
    const fx = GLYPH.x / PAGE_WIDTH;
    const fy = (PAGE_HEIGHT - GLYPH.y) / PAGE_HEIGHT;
    const clickX = paper.x + paper.width * fx;
    const clickY = paper.y + paper.height * fy;
    await page.mouse.click(clickX, clickY);

    const mark = page.locator("mark.pdf-sentence-selection");
    await expect(mark).toHaveText(SENTENCE);
    // The selected highlight must sit on the printed glyph the click hit, not
    // on a clamped text layer that overflowed and was CSS-shrunk with the canvas.
    const markBox = await mark.boundingBox();
    if (!markBox) throw new Error("Missing wide page sentence mark");
    expect(clickX).toBeGreaterThanOrEqual(markBox.x - 2);
    expect(clickX).toBeLessThanOrEqual(markBox.x + markBox.width + 2);
    expect(clickY).toBeGreaterThanOrEqual(markBox.y - 2);
    expect(clickY).toBeLessThanOrEqual(markBox.y + markBox.height + 2);

    const saved = await readHarness(page);
    expect(JSON.parse(saved.calls.at(-1)?.locator ?? "{}")).toMatchObject({
      page: 1,
      quote: SENTENCE,
    });

    // The fitted page must occupy exactly the painted page, with no CSS shrink.
    const layer = await page.locator(".pdf-page .textLayer").boundingBox();
    if (!layer) throw new Error("Missing wide page text layer");
    expect(Math.abs(layer.x - paper.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(layer.y - paper.y)).toBeLessThanOrEqual(1);
    expect(Math.abs(layer.width - paper.width)).toBeLessThanOrEqual(1);
    expect(Math.abs(layer.height - paper.height)).toBeLessThanOrEqual(1);
    expect(paper.width).toBeLessThanOrEqual(width);
  }
});

test("re-fits the same wide page on shrink and grow without writing or losing the selection", async ({
  page,
}) => {
  // A single 3000 x 300 page fits at ~0.28 scale at 900px and ~0.13 at 420px.
  // Before the resize lifecycle existed the canvas kept its 900px layout while
  // CSS shrank only its width, leaving the text layer ~450px too wide.
  const wide = execFileSync("python3", ["tests/pdf_fixture.py", "--wide"]);
  await page.unroute("**/fixture.pdf");
  await page.route("**/fixture.pdf", (route) =>
    route.fulfill({ contentType: "application/pdf", body: wide }),
  );

  const PAGE_WIDTH = 3000;
  const PAGE_HEIGHT = 300;
  // Inside the printed "W" near the middle of the page, in default user space.
  const GLYPH = { x: 1495, y: 172 };
  const SENTENCE = "Wide page glyphs.";

  const paperBox = async () => {
    const box = await page.locator(".pdf-canvas").boundingBox();
    if (!box) throw new Error("Missing wide page geometry");
    return box;
  };
  const layerBox = async () => {
    const box = await page.locator(".pdf-page .textLayer").boundingBox();
    if (!box) throw new Error("Missing wide page text layer");
    return box;
  };
  const glyphPoint = async () => {
    const paper = await paperBox();
    return {
      x: paper.x + paper.width * (GLYPH.x / PAGE_WIDTH),
      y: paper.y + paper.height * ((PAGE_HEIGHT - GLYPH.y) / PAGE_HEIGHT),
    };
  };
  const clickPrintedGlyph = async () => {
    const point = await glyphPoint();
    await page.mouse.click(point.x, point.y);
  };
  // The wide page always fits below the maximum scale, so a settled page fills
  // the stage exactly. Requiring that makes the poll wait for the re-fit itself,
  // not just for the stale narrow canvas to be narrower than a wider stage.
  const expectAligned = async () => {
    await expect
      .poll(async () => {
        const stage = await page
          .locator(".pdf-stage")
          .evaluate((element) => (element as HTMLElement).clientWidth);
        const paper = await paperBox();
        const layer = await layerBox();
        return Math.max(
          Math.abs(paper.width - stage),
          Math.abs(layer.x - paper.x),
          Math.abs(layer.y - paper.y),
          Math.abs(layer.width - paper.width),
          Math.abs(layer.height - paper.height),
        );
      })
      .toBeLessThanOrEqual(1);
  };
  const mark = page.locator("mark.pdf-sentence-selection");
  const expectMarkOnPrintedGlyph = async () => {
    await expect
      .poll(async () => {
        if ((await mark.count()) === 0) return Number.POSITIVE_INFINITY;
        const box = await mark.boundingBox();
        if (!box) return Number.POSITIVE_INFINITY;
        const point = await glyphPoint();
        const dx = Math.max(box.x - 2 - point.x, point.x - (box.x + box.width + 2));
        const dy = Math.max(box.y - 2 - point.y, point.y - (box.y + box.height + 2));
        return Math.max(dx, dy);
      })
      .toBeLessThanOrEqual(0);
  };

  await page.setViewportSize({ width: 900, height: 800 });
  await page.goto("/pdf-test?mode=canvas");
  await expect(page.getByLabel("Page number")).toHaveText("1 / 1");
  await expect(page.locator(".textLayer")).toContainText(SENTENCE);
  await expectAligned();

  // One explicit selection writes exactly one checkpoint.
  await clickPrintedGlyph();
  await expect(mark).toHaveText(SENTENCE);
  await expectMarkOnPrintedGlyph();
  expect((await readHarness(page)).calls).toHaveLength(1);

  // Shrink to a narrow window: the same page re-fits, the selection survives,
  // and the layout change itself writes nothing.
  await page.setViewportSize({ width: 420, height: 800 });
  await expectAligned();
  await expect(mark).toHaveText(SENTENCE);
  await expectMarkOnPrintedGlyph();
  expect((await paperBox()).width).toBeLessThan(PAGE_WIDTH * 0.5);
  expect((await readHarness(page)).calls).toHaveLength(1);

  // Geometry must settle rather than oscillate (no resize feedback loop).
  const settled = await paperBox();
  const settledLayer = await layerBox();
  await page.waitForTimeout(200);
  expect(Math.abs((await paperBox()).width - settled.width)).toBeLessThanOrEqual(0.5);
  expect(Math.abs((await layerBox()).width - settledLayer.width)).toBeLessThanOrEqual(0.5);

  // A real click at the narrow geometry selects the printed glyph and adds one
  // checkpoint, proving the click target followed the re-fit.
  await clickPrintedGlyph();
  await expect(mark).toHaveText(SENTENCE);
  await expectMarkOnPrintedGlyph();
  expect((await readHarness(page)).calls).toHaveLength(2);

  // Grow back to the wide window: same page, same selection, still no write.
  await page.setViewportSize({ width: 900, height: 900 });
  await expectAligned();
  await expect(mark).toHaveText(SENTENCE);
  await expectMarkOnPrintedGlyph();
  expect((await readHarness(page)).calls).toHaveLength(2);

  // A height-only change must not rebuild the layer or re-render the page.
  const markHandle = await mark.elementHandle();
  await page.setViewportSize({ width: 900, height: 620 });
  await page.waitForTimeout(200);
  expect(await markHandle?.evaluate((node) => node.isConnected)).toBe(true);
  expect((await readHarness(page)).calls).toHaveLength(2);

  // Closing at the fitted size writes nothing.
  await closeHarness(page);
  expect((await readHarness(page)).calls).toHaveLength(2);
});

test("keeps resized pages aligned across navigation and disposal without stale content or writes", async ({
  page,
}) => {
  const failures: string[] = [];
  page.on("pageerror", (error) => failures.push(error.message));

  await page.setViewportSize({ width: 900, height: 900 });
  await page.goto("/pdf-test?mode=canvas");
  await expect(page.getByLabel("Page number")).toHaveText("1 / 3");
  await expect(page.locator(".textLayer")).toContainText("First page selectable text");

  // Selecting on page one writes once.
  await page.locator(".textLayer span").filter({ hasText: "Alpha bravo charlie delta." }).click();
  await expect(page.locator("mark.pdf-sentence-selection")).toHaveText(
    "Alpha bravo charlie delta.",
  );
  expect((await readHarness(page)).calls).toHaveLength(1);

  // Shrink and navigate while the resize re-fit may still be running: the new
  // page must win, with no leftover page-one text or mark and no extra write.
  await page.setViewportSize({ width: 500, height: 700 });
  await page.getByRole("button", { name: "Next page" }).click();
  await expect(page.getByLabel("Page number")).toHaveText("2 / 3");
  await expect
    .poll(async () => (await page.locator(".textLayer span").allTextContents()).join(" "))
    .toContain("Second page selectable text");
  expect((await page.locator(".textLayer span").allTextContents()).join(" ")).not.toContain(
    "First page selectable text",
  );
  await expect(page.locator("mark.pdf-sentence-selection")).toHaveCount(0);
  expect((await readHarness(page)).calls).toHaveLength(1);

  // The navigated page must be aligned at the new width.
  await expect
    .poll(async () => {
      const paper = await page.locator(".pdf-canvas").boundingBox();
      const layer = await page.locator(".pdf-page .textLayer").boundingBox();
      if (!paper || !layer) return 999;
      return Math.max(
        Math.abs(layer.x - paper.x),
        Math.abs(layer.width - paper.width),
        Math.abs(layer.height - paper.height),
      );
    })
    .toBeLessThanOrEqual(1);

  // Dispose while a resize re-fit may be in flight: no write, no page error.
  await page.setViewportSize({ width: 420, height: 700 });
  await closeHarness(page);
  expect((await readHarness(page)).calls).toHaveLength(1);
  expect(failures).toEqual([]);
});

test("re-fits a delayed container width change at a fixed window without writing", async ({
  page,
}) => {
  // The responsive sidebar changes the stage width after the window event. This
  // reproduces the same settled-width change without any window resize: the
  // stage narrows from the full workspace to the expanded-sidebar width.
  const wide = execFileSync("python3", ["tests/pdf_fixture.py", "--wide"]);
  await page.unroute("**/fixture.pdf");
  await page.route("**/fixture.pdf", (route) =>
    route.fulfill({ contentType: "application/pdf", body: wide }),
  );

  const PAGE_WIDTH = 3000;
  const PAGE_HEIGHT = 300;
  const GLYPH = { x: 1495, y: 172 };
  const SENTENCE = "Wide page glyphs.";

  const stageWidth = () =>
    page.locator(".pdf-stage").evaluate((element) => (element as HTMLElement).clientWidth);
  const canvasIntrinsicWidth = () =>
    page
      .locator(".pdf-canvas")
      .evaluate((element) => Number.parseFloat((element as HTMLCanvasElement).style.width));
  const paperBox = async () => {
    const box = await page.locator(".pdf-canvas").boundingBox();
    if (!box) throw new Error("Missing wide page geometry");
    return box;
  };
  const glyphPoint = async () => {
    const paper = await paperBox();
    return {
      x: paper.x + paper.width * (GLYPH.x / PAGE_WIDTH),
      y: paper.y + paper.height * ((PAGE_HEIGHT - GLYPH.y) / PAGE_HEIGHT),
    };
  };
  const expectMarkOnPrintedGlyph = async () => {
    await expect
      .poll(async () => {
        const mark = page.locator("mark.pdf-sentence-selection");
        if ((await mark.count()) === 0) return Number.POSITIVE_INFINITY;
        const box = await mark.boundingBox();
        if (!box) return Number.POSITIVE_INFINITY;
        const point = await glyphPoint();
        const dx = Math.max(box.x - 2 - point.x, point.x - (box.x + box.width + 2));
        const dy = Math.max(box.y - 2 - point.y, point.y - (box.y + box.height + 2));
        return Math.max(dx, dy);
      })
      .toBeLessThanOrEqual(0);
  };

  await page.setViewportSize({ width: 900, height: 800 });
  await page.goto("/pdf-test?mode=canvas");
  await expect(page.getByLabel("Page number")).toHaveText("1 / 1");
  await expect(page.locator(".textLayer")).toContainText(SENTENCE);

  const initialStage = await stageWidth();
  expect(Math.abs((await canvasIntrinsicWidth()) - initialStage)).toBeLessThanOrEqual(1);

  // Establish a visible selection and exactly one checkpoint.
  const point = await glyphPoint();
  await page.mouse.click(point.x, point.y);
  await expect(page.locator("mark.pdf-sentence-selection")).toHaveText(SENTENCE);
  await expectMarkOnPrintedGlyph();
  expect((await readHarness(page)).calls).toHaveLength(1);

  // Delayed container width change at the same window width: no `resize` event.
  const applied = await page.evaluate(() =>
    (
      window as unknown as { pdfHarness: { setWorkspaceWidth: (width: number) => boolean } }
    ).pdfHarness.setWorkspaceWidth(710),
  );
  expect(applied).toBe(true);

  // The canvas intrinsic CSS width must follow the settled stage, not just be
  // clipped by CSS max-width, and the text layer and mark must follow it too.
  await expect
    .poll(async () => Math.abs((await canvasIntrinsicWidth()) - (await stageWidth())))
    .toBeLessThanOrEqual(1);
  const settledStage = await stageWidth();
  expect(initialStage - settledStage).toBeGreaterThan(100);

  await expect
    .poll(async () => {
      const paper = await paperBox();
      const layer = await page.locator(".pdf-page .textLayer").boundingBox();
      if (!layer) return 999;
      return Math.max(
        Math.abs(layer.x - paper.x),
        Math.abs(layer.width - paper.width),
        Math.abs(layer.height - paper.height),
      );
    })
    .toBeLessThanOrEqual(1);
  await expectMarkOnPrintedGlyph();
  expect((await readHarness(page)).calls).toHaveLength(1);

  // Steady width must not rebuild the canvas or text layer repeatedly.
  await page.waitForTimeout(100);
  await page.evaluate(() => {
    const canvas = document.querySelector(".pdf-canvas");
    const layer = document.querySelector(".pdf-page .textLayer");
    if (!canvas || !layer) throw new Error("Missing PDF nodes");
    let count = 0;
    const observer = new MutationObserver((records) => {
      count += records.length;
    });
    observer.observe(canvas, { attributes: true, attributeFilter: ["style"] });
    observer.observe(layer, { childList: true, subtree: true });
    (window as unknown as { __pdfSteadyMutations: () => number }).__pdfSteadyMutations = () =>
      count;
  });
  await page.waitForTimeout(250);
  expect(
    await page.evaluate(() =>
      (window as unknown as { __pdfSteadyMutations: () => number }).__pdfSteadyMutations(),
    ),
  ).toBe(0);
});

test("converges a container width change with in-flight navigation without stale content", async ({
  page,
}) => {
  await page.setViewportSize({ width: 900, height: 900 });
  await page.goto("/pdf-test?mode=canvas");
  await expect(page.getByLabel("Page number")).toHaveText("1 / 3");
  await expect(page.locator(".textLayer")).toContainText("First page selectable text");

  // Select on page one: one checkpoint.
  await page.locator(".textLayer span").filter({ hasText: "Alpha bravo charlie delta." }).click();
  await expect(page.locator("mark.pdf-sentence-selection")).toHaveText(
    "Alpha bravo charlie delta.",
  );
  expect((await readHarness(page)).calls).toHaveLength(1);

  const initialStage = await page
    .locator(".pdf-stage")
    .evaluate((element) => (element as HTMLElement).clientWidth);

  // Navigate, then change the container width while the page-two paint is still
  // in flight. The settled width must win without a stale page or a write.
  await page.evaluate(() => {
    window.setTimeout(
      () =>
        (
          window as unknown as { pdfHarness: { setWorkspaceWidth: (width: number) => boolean } }
        ).pdfHarness.setWorkspaceWidth(710),
      20,
    );
    (document.querySelector('[aria-label="Next page"]') as HTMLButtonElement | null)?.click();
  });

  await expect(page.getByLabel("Page number")).toHaveText("2 / 3");
  await expect
    .poll(async () => (await page.locator(".textLayer span").allTextContents()).join(" "))
    .toContain("Second page selectable text");
  expect((await page.locator(".textLayer span").allTextContents()).join(" ")).not.toContain(
    "First page selectable text",
  );
  await expect(page.locator("mark.pdf-sentence-selection")).toHaveCount(0);

  await expect
    .poll(async () => {
      const stage = await page
        .locator(".pdf-stage")
        .evaluate((element) => (element as HTMLElement).clientWidth);
      const intrinsic = await page
        .locator(".pdf-canvas")
        .evaluate((element) => Number.parseFloat((element as HTMLCanvasElement).style.width));
      return Math.abs(intrinsic - stage);
    })
    .toBeLessThanOrEqual(1);
  expect(
    initialStage -
      (await page
        .locator(".pdf-stage")
        .evaluate((element) => (element as HTMLElement).clientWidth)),
  ).toBeGreaterThan(100);

  await expect
    .poll(async () => {
      const paper = await page.locator(".pdf-canvas").boundingBox();
      const layer = await page.locator(".pdf-page .textLayer").boundingBox();
      if (!paper || !layer) return 999;
      return Math.max(
        Math.abs(layer.x - paper.x),
        Math.abs(layer.width - paper.width),
        Math.abs(layer.height - paper.height),
      );
    })
    .toBeLessThanOrEqual(1);
  expect((await readHarness(page)).calls).toHaveLength(1);

  await closeHarness(page);
  expect((await readHarness(page)).calls).toHaveLength(1);
});

test("renders real PDF page pixels, a positioned text layer, and page navigation", async ({
  page,
}) => {
  const workers: string[] = [];
  page.on("worker", (worker) => workers.push(worker.url()));
  await page.goto("/pdf-test?mode=canvas");
  const canvas = page.locator(".pdf-canvas");
  await expect(canvas).toBeVisible();
  await expect(page.getByText("Rendering PDF…")).toHaveCount(0);
  expect(workers.length).toBeGreaterThan(0);
  expect(workers.some((url) => url.includes("pdf.worker") || url.includes("worker"))).toBe(true);

  const painted = await canvas.evaluate((element) => {
    const target = element as HTMLCanvasElement;
    const context = target.getContext("2d");
    if (!context) throw new Error("The page canvas has no 2D context");
    const { data } = context.getImageData(0, 0, target.width, target.height);
    let inked = 0;
    for (let index = 0; index < data.length; index += 4) {
      if (
        data[index + 3] > 0 &&
        (data[index] < 240 || data[index + 1] < 240 || data[index + 2] < 240)
      ) {
        inked += 1;
      }
    }
    return { inked, width: target.width, height: target.height };
  });
  expect(painted.width).toBeGreaterThan(0);
  expect(painted.height).toBeGreaterThan(0);
  expect(painted.inked).toBeGreaterThan(0);

  const textLayer = page.locator(".textLayer span");
  await expect(textLayer.first()).toBeVisible();
  const firstText = await textLayer.allTextContents();
  expect(firstText.join(" ")).toContain("First page selectable text");

  const geometry = await textLayer.evaluateAll((spans) => {
    const span = spans.find((item) => (item.textContent ?? "").trim().length > 0);
    if (!span) throw new Error("No positioned text span was rendered");
    const rect = span.getBoundingClientRect();
    const style = getComputedStyle(span);
    const range = document.createRange();
    range.selectNodeContents(span);
    const selection = window.getSelection();
    if (!selection) throw new Error("No selection available");
    selection.removeAllRanges();
    selection.addRange(range);
    return {
      width: rect.width,
      height: rect.height,
      position: style.position,
      selected: selection.toString(),
    };
  });
  expect(geometry.width).toBeGreaterThan(1);
  expect(geometry.height).toBeGreaterThan(1);
  expect(geometry.position).toBe("absolute");
  expect(geometry.selected).toContain("First page selectable text");

  await expect(page.getByLabel("Page number")).toHaveText("1 / 3");
  await page.getByRole("button", { name: "Next page" }).click();
  await expect(page.getByLabel("Page number")).toHaveText("2 / 3");
  await expect
    .poll(async () => (await page.locator(".textLayer span").allTextContents()).join(" "))
    .toContain("Second page selectable text");

  await page.getByRole("button", { name: "Next page" }).click();
  await expect(page.getByLabel("Page number")).toHaveText("3 / 3");
  await expect(page.getByText(/no selectable text/i)).toBeVisible();

  await page.getByRole("button", { name: "Previous page" }).click();
  await expect(page.getByLabel("Page number")).toHaveText("2 / 3");

  await page.screenshot({ path: "/tmp/opencode/pdf-canvas.png" });
});

test("PDF.js helper elements add no space below the app", async ({ page }) => {
  await page.goto("/pdf-test?mode=canvas");
  await expect(page.locator(".pdf-page .textLayer span").first()).toBeAttached();
  await expect(page.locator("body > canvas")).not.toHaveCount(0);
  const { shell, whole } = await page.evaluate(() => ({
    shell: Math.ceil(document.querySelector(".app-shell")?.getBoundingClientRect().height ?? 0),
    whole: document.documentElement.scrollHeight,
  }));
  expect(whole).toBeLessThanOrEqual(shell);
});

test("falls back to the extracted-text reader when the byte source is rejected", async ({
  page,
}) => {
  await page.goto("/pdf-test?mode=fallback");
  await expect(page.locator(".pdf-canvas")).toHaveCount(0);
  await expect(page.getByText("Alpha bravo charlie delta.")).toBeVisible();
  await expect(page.getByText("A rendered PDF").first()).toBeVisible();
  await page.screenshot({ path: "/tmp/opencode/pdf-fallback.png" });
});

test("shows the loading state before the first page is painted", async ({ page }) => {
  await page.goto("/pdf-test?mode=slow");
  await expect(page.getByText("Rendering PDF…")).toBeVisible();
  await expect(page.locator(".pdf-canvas")).toBeVisible();
  await expect(page.getByText("Rendering PDF…")).toHaveCount(0);
});

test("selects the clicked PDF sentence, writes one v3 checkpoint, and restores it after reopening", async ({
  page,
}) => {
  await page.goto("/pdf-test?mode=canvas");
  await expect(page.locator(".pdf-canvas")).toBeVisible();
  await expect(page.getByText("Rendering PDF…")).toHaveCount(0);

  const target = page.locator(".textLayer span").filter({ hasText: "Alpha bravo charlie delta." });
  await expect(target).toHaveCount(1);
  await target.click();

  const mark = page.locator("mark.pdf-sentence-selection");
  await expect(mark).toHaveCount(1);
  await expect(mark).toHaveText("Alpha bravo charlie delta.");
  const painted = await mark.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      background: style.backgroundColor,
      width: element.getBoundingClientRect().width,
      color: style.color,
    };
  });
  expect(painted.background).not.toBe("rgba(0, 0, 0, 0)");
  expect(painted.width).toBeGreaterThan(1);

  const saved = await readHarness(page);
  expect(saved.calls).toHaveLength(1);
  expect(saved.calls[0]).toMatchObject({ id: 1, version: 3, sentenceIndex: 1 });
  const anchor = JSON.parse(saved.calls[0].locator) as {
    kind: string;
    page: number;
    start: number;
    end: number;
    quote: string;
  };
  expect(anchor.kind).toBe("pdf-text");
  expect(anchor.page).toBe(1);
  expect(anchor.quote).toBe("Alpha bravo charlie delta.");
  expect(anchor.end - anchor.start).toBe("Alpha bravo charlie delta.".length);
  expect(saved.events.indexOf("save")).toBeLessThan(saved.events.indexOf("flush"));

  await closeHarness(page);
  const afterClose = await readHarness(page);
  expect(afterClose.calls).toHaveLength(1);

  await page.goto(
    `/pdf-test?mode=resume&locator=${encodeURIComponent(saved.calls[0].locator)}&version=3&sentence=1`,
  );
  await expect(page.locator(".pdf-canvas")).toBeVisible();
  await expect(page.getByLabel("Page number")).toHaveText("1 / 3");
  await expect(page.locator("mark.pdf-sentence-selection")).toHaveText(
    "Alpha bravo charlie delta.",
  );
  const restored = await readHarness(page);
  expect(restored.calls).toEqual([]);
});

test("restores the saved physical page and exact mark for a page-two sentence", async ({
  page,
}) => {
  await page.goto("/pdf-test?mode=canvas");
  await expect(page.locator(".pdf-canvas")).toBeVisible();

  await page.getByRole("button", { name: "Next page" }).click();
  await expect(page.getByLabel("Page number")).toHaveText("2 / 3");
  expect((await readHarness(page)).calls).toHaveLength(0);

  const target = page
    .locator(".textLayer span")
    .filter({ hasText: "Second page selectable text" })
    .first();
  await expect(target).toBeVisible();
  await target.click();
  // The two fixture lines form one PDF.js sentence across adjacent text items.
  await expect(page.locator("mark.pdf-sentence-selection")).toHaveCount(2);
  await expect(page.locator("mark.pdf-sentence-selection").first()).toHaveText(
    "Second page selectable text",
  );

  const saved = await readHarness(page);
  expect(saved.calls).toHaveLength(1);
  expect((JSON.parse(saved.calls[0].locator) as { page: number }).page).toBe(2);

  await page.getByRole("button", { name: "Next page" }).click();
  await expect(page.getByLabel("Page number")).toHaveText("3 / 3");
  await expect(page.locator("mark.pdf-sentence-selection")).toHaveCount(0);
  expect((await readHarness(page)).calls).toHaveLength(1);

  await closeHarness(page);
  await page.goto(
    `/pdf-test?mode=resume&locator=${encodeURIComponent(saved.calls[0].locator)}&version=3&sentence=0`,
  );
  await expect(page.locator(".pdf-canvas")).toBeVisible();
  await expect(page.getByLabel("Page number")).toHaveText("2 / 3");
  await expect(page.locator("mark.pdf-sentence-selection")).toHaveCount(2);
  await expect(page.locator("mark.pdf-sentence-selection").first()).toHaveText(
    "Second page selectable text",
  );
  expect((await readHarness(page)).calls).toEqual([]);
});

test("restores an exact v1 sentence mark on its physical page without writing", async ({
  page,
}) => {
  await page.goto(
    `/pdf-test?mode=resume&locator=${encodeURIComponent("chapter:0")}&version=1&sentence=1`,
  );
  await expect(page.locator(".pdf-canvas")).toBeVisible();
  await expect(page.getByLabel("Page number")).toHaveText("1 / 3");
  await expect(page.locator("mark.pdf-sentence-selection")).toHaveText(
    "Alpha bravo charlie delta.",
  );

  await closeHarness(page);
  expect((await readHarness(page)).calls).toEqual([]);
});

test("restores a page-only v1 position without a guessed mark or a write", async ({ page }) => {
  await page.goto(
    `/pdf-test?mode=resume&locator=${encodeURIComponent("chapter:1")}&version=1&sentence=2`,
  );
  await expect(page.locator(".pdf-canvas")).toBeVisible();
  await expect(page.getByLabel("Page number")).toHaveText("2 / 3");
  await expect(page.locator("mark.pdf-sentence-selection")).toHaveCount(0);

  await closeHarness(page);
  expect((await readHarness(page)).calls).toEqual([]);
});

test("keeps an unreadable v3 checkpoint untouched instead of overwriting it", async ({ page }) => {
  await page.goto(
    `/pdf-test?mode=resume&locator=${encodeURIComponent('{"kind":"pdf-text","hash":"broken"}')}&version=3&sentence=4`,
  );
  await expect(page.locator(".pdf-canvas")).toBeVisible();
  await expect(page.getByLabel("Page number")).toHaveText("1 / 3");
  await expect(page.locator(".pdf-position-note")).toContainText(/saved PDF position/i);
  await expect(page.locator("mark.pdf-sentence-selection")).toHaveCount(0);

  await closeHarness(page);
  expect((await readHarness(page)).calls).toEqual([]);
});

test("surfaces a readable error when both the renderer and the text reader fail", async ({
  page,
}) => {
  await page.goto("/pdf-test?mode=unreadable");
  await expect(page.locator(".pdf-canvas")).toHaveCount(0);
  await expect(page.getByRole("alert")).toContainText(/readable text|32 MiB/i);
});

test("a PDF without text offers no speech instead of continuing the previous book", async ({
  page,
}) => {
  const text = execFileSync("python3", ["tests/pdf_fixture.py"]).toString("latin1");
  const scanned = text.replace(/\(([^)]*)\) Tj/g, (_, shown) => `(${" ".repeat(shown.length)}) Tj`);
  await page.unroute("**/fixture.pdf");
  await page.route("**/fixture.pdf", (route) =>
    route.fulfill({ contentType: "application/pdf", body: Buffer.from(scanned, "latin1") }),
  );
  await page.goto("/pdf-test?mode=canvas&narration=previous");
  await expect(page.locator(".pdf-no-text")).toBeVisible();

  const bar = page.getByRole("navigation", { name: "Narration" });
  await expect(bar).toContainText("A rendered PDF");
  await expect(bar).toContainText("No text to read aloud");
  await expect(bar).not.toContainText("The previous book");
  for (const name of ["Play narration", "Previous chunk", "Next chunk"]) {
    await expect(bar.getByRole("button", { name })).toBeDisabled();
  }
});

test("asks to play from the browsed page and starts at its first passage", async ({ page }) => {
  type Harness = {
    narrationStarts: { index: number; chunks: { text: string; section: string }[] }[];
  };
  const started = () =>
    page.evaluate(() =>
      (window as unknown as { pdfHarness: Harness }).pdfHarness.narrationStarts.map(
        ({ index, chunks }) => ({
          index,
          first: chunks.findIndex((chunk) => chunk.section === "2"),
        }),
      ),
    );
  await page.goto("/pdf-test?mode=canvas&narration=1");
  const play = page.getByRole("button", { name: "Play narration" });
  await expect(play).toBeEnabled();
  await page.getByRole("button", { name: "Next page" }).first().click();
  await expect(page.getByLabel("Page number")).toHaveText("2 / 3");
  await play.click();
  const question = page.getByRole("dialog", { name: "Where should narration start?" });
  await expect(question).toBeInViewport({ ratio: 1 });
  expect(await started()).toEqual([]);
  await page.keyboard.press("Escape");
  await expect(question).toBeHidden();
  await expect(play).toBeFocused();
  await play.click();
  await question.getByRole("button", { name: "Play from this page" }).click();
  await expect.poll(async () => (await started()).length).toBe(1);
  const [start] = await started();
  expect(start.index).toBe(start.first);
  await expect(question).toBeHidden();
});

test("listens from the clicked sentence, follows speech onto the next page, and yields when paused", async ({
  page,
}) => {
  type Harness = {
    narrationStarts: { index: number; chunks: { text: string; section: string }[] }[];
    speak(text: string): void;
  };
  const speak = (text: string) =>
    page.evaluate(
      (spoken) => (window as unknown as { pdfHarness: Harness }).pdfHarness.speak(spoken),
      text,
    );
  const started = () =>
    page.evaluate(() =>
      (window as unknown as { pdfHarness: Harness }).pdfHarness.narrationStarts.map(
        ({ index, chunks }) => chunks[index],
      ),
    );
  // A short window keeps the marked lines below the fold until they are followed.
  await page.setViewportSize({ width: 1000, height: 420 });
  await page.goto("/pdf-test?mode=canvas&narration=1");
  const play = page.getByRole("button", { name: "Play narration" });
  await expect(play).toBeEnabled();
  const marks = page.locator("mark.pdf-sentence-selection");
  const counter = page.getByLabel("Page number");

  const spans = page.locator(".textLayer span[data-pdf-item]");
  await spans.nth(1).click();
  await expect(marks.first()).toBeVisible();
  const chosen = (await marks.allTextContents()).join(" ");
  expect(await started()).toEqual([]);
  await play.click();
  const [first] = await started();
  expect(first.section).toBe("1");
  expect(first.text.replace(/\s+/g, " ")).toBe(chosen.replace(/\s+/g, " "));

  const next = await page.evaluate(() => {
    const { chunks } = (window as unknown as { pdfHarness: Harness }).pdfHarness.narrationStarts[0];
    return chunks.find((chunk) => chunk.section === "2")?.text ?? "";
  });
  await speak(next);
  await expect(counter).toHaveText("2 / 3");
  // The counter moves first; the old page and its mark leave once the new one is painted.
  await expect
    .poll(async () => (await marks.allTextContents()).join(" ").replace(/\s+/g, " "))
    .toBe(next);
  await expect(marks.first()).toBeInViewport();
  // The mark sits above the player, not behind it.
  const bar = await page.getByRole("navigation", { name: "Narration" }).boundingBox();
  const mark = await marks.last().boundingBox();
  expect((mark?.y ?? 0) + (mark?.height ?? 0)).toBeLessThanOrEqual(bar?.y ?? 0);

  // Speech owns the position while playing, so a click neither moves nor saves it.
  const writes = (await readHarness(page)).calls.length;
  await page.locator(".textLayer span[data-pdf-item]").last().click();
  expect((await marks.allTextContents()).join(" ").replace(/\s+/g, " ")).toBe(next);
  expect((await readHarness(page)).calls).toHaveLength(writes);

  await page.getByRole("button", { name: "Pause narration" }).click();
  await page.locator(".textLayer span[data-pdf-item]").last().click();
  await expect.poll(async () => (await readHarness(page)).calls.length).toBe(writes + 1);
});
