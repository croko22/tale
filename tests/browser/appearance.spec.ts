import { execFileSync } from "node:child_process";
import { expect, type Page, test } from "@playwright/test";

/**
 * The whole application over a mocked desktop: what the theme, the saved choices, and
 * full screen do to the real page.
 */

interface Desktop {
  saved: { theme: string; scale: number | null; readerFont: number; originalPages: boolean }[];
  fullscreen: boolean;
}

const whitePdf = () => execFileSync("python3", ["tests/pdf_fixture.py", "--wide"]);

/** Three full-bleed pages: red, white, and blue. */
function coloredPdf(): Buffer {
  const source = execFileSync("python3", ["tests/pdf_fixture.py"]).toString("latin1");
  return Buffer.from(source.replace("0.15 0.70 0.20 rg", "1.00 1.00 1.00 rg"), "latin1");
}

async function openApp(page: Page, document = whitePdf()) {
  const pdf = [...document];
  await page.addInitScript((pdf) => {
    const book = {
      id: 1,
      contentHash: "fixture",
      format: "pdf",
      path: "/fixture.pdf",
      title: "Fixture",
      author: "Author",
      coverPath: null,
      favorite: false,
      status: "reading",
      addedAt: 1,
      updatedAt: 1,
      deletedAt: null,
      available: true,
      progress: null,
    };
    const desktop: Desktop = { saved: [], fullscreen: false };
    const answers: Record<string, (args: Record<string, unknown>) => unknown> = {
      "plugin:event|listen": () => 1,
      "plugin:window|is_fullscreen": () => desktop.fullscreen,
      "plugin:window|set_fullscreen": ({ value }) => {
        desktop.fullscreen = value as boolean;
        return null;
      },
      appearance: () => ({ theme: "dark", scale: null, readerFont: 18, originalPages: false }),
      set_appearance: ({ appearance }) => {
        desktop.saved.push(appearance as Desktop["saved"][number]);
        return null;
      },
      annotations: () => [],
      interface_scale: () => 100,
      list_books: () => [book],
      narration_providers: () => [],
      read_pdf_source: () => pdf,
      set_book_progress: () => book,
      voice_settings: () => ({
        voice: null,
        rate: null,
        volume: 1,
        volume_limit: 1,
        enhancement: "on",
      }),
      narration_set_volume: () => null,
      narration_set_volume_limit: () => null,
    };
    let callbacks = 0;
    Object.assign(window, {
      desktop,
      isTauri: true,
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => undefined },
      __TAURI_INTERNALS__: {
        metadata: {
          currentWindow: { label: "main" },
          currentWebview: { label: "main", windowLabel: "main" },
        },
        transformCallback: () => ++callbacks,
        invoke: async (command: string, args: Record<string, unknown>) =>
          answers[command]?.(args) ?? null,
      },
    });
  }, pdf);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Your library" })).toBeVisible();
}

const desktop = (page: Page) =>
  page.evaluate(() => (window as unknown as { desktop: Desktop }).desktop);

/** Colour shown at a fraction of the page, after any filter: sampled from a screenshot. */
async function shown(page: Page, left: number, top: number): Promise<number[]> {
  const box = await page.locator(".pdf-canvas").boundingBox();
  if (!box) throw new Error("No PDF page");
  const clip = { x: box.x + box.width * left, y: box.y + box.height * top, width: 4, height: 4 };
  const png = (await page.screenshot({ clip })).toString("base64");
  return page.evaluate(async (data) => {
    const image = new Image();
    image.src = `data:image/png;base64,${data}`;
    await image.decode();
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!context) throw new Error("No canvas");
    context.drawImage(image, 0, 0);
    return [...context.getImageData(1, 1, 1, 1).data.slice(0, 3)];
  }, png);
}

/** Colour of the page's paper as shown. */
const paper = (page: Page) => shown(page, 0.01, 0.01);

/** Largest difference between two colours in one channel. */
const distance = (one: number[], two: number[]) =>
  Math.max(...one.map((value, index) => Math.abs(value - two[index])));

test("opens dark, and a PDF page follows the theme until its own colors are kept", async ({
  page,
}) => {
  await openApp(page);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.getByRole("button", { name: "Open Fixture" }).click();
  await expect(page.locator(".pdf-canvas")).toBeVisible();
  await expect.poll(async () => Math.max(...(await paper(page)))).toBeLessThan(60);

  await page.getByRole("button", { name: "Appearance" }).click();
  await page.getByRole("checkbox", { name: "Keep the PDF's own page colors" }).check();
  await expect.poll(() => paper(page)).toEqual([255, 255, 255]);
  await page.getByRole("checkbox", { name: "Keep the PDF's own page colors" }).uncheck();
  await page.getByRole("button", { name: "Light theme" }).click();
  await expect.poll(() => paper(page)).toEqual([255, 255, 255]);
  expect((await desktop(page)).saved.at(-1)).toEqual({
    theme: "light",
    scale: null,
    readerFont: 18,
    originalPages: false,
  });
});

test("a dark page inverts white paper but leaves colored pages in their own color", async ({
  page,
}) => {
  // Tall enough that turning pages never scrolls the paper out of view.
  await page.setViewportSize({ width: 1280, height: 1800 });
  await openApp(page, coloredPdf());
  await page.getByRole("button", { name: "Open Fixture" }).click();
  const next = page.getByRole("button", { name: "Next page" });
  // Red paper stays red, a little dimmer than the document's own 217, 38, 38.
  const red = [195, 34, 34];
  const near = (color: number[]) => async () => distance(await paper(page), color);
  await expect.poll(near(red)).toBeLessThan(6);
  await next.click();
  await expect.poll(async () => Math.max(...(await paper(page)))).toBeLessThan(60);
  await next.click();
  await expect.poll(near([34, 46, 207])).toBeLessThan(6);
  await page.getByRole("button", { name: "Previous page" }).click();
  await expect.poll(async () => Math.max(...(await paper(page)))).toBeLessThan(60);

  await page.getByRole("button", { name: "Previous page" }).click();
  await page.getByRole("button", { name: "Appearance" }).click();
  await page.getByRole("checkbox", { name: "Keep the PDF's own page colors" }).check();
  await expect.poll(near([217, 38, 38])).toBeLessThan(3);
});

test("photos on a dark page keep their colors while paper and scans turn dark", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 1800 });
  await openApp(page, execFileSync("python3", ["tests/pdf_fixture.py", "--photos"]));
  await page.getByRole("button", { name: "Open Fixture" }).click();
  // The page is 600 x 800 points with its origin at the bottom left.
  const at = (x: number, y: number) => shown(page, x / 600, 1 - y / 800);
  const red = [180, 36, 36];
  await expect.poll(async () => distance(await at(110, 650), red)).toBeLessThan(8);
  expect(distance(await at(210, 650), [36, 54, 162])).toBeLessThan(8);
  expect(distance(await at(110, 550), [221, 207, 135])).toBeLessThan(8);
  expect(distance(await at(110, 410), red), "in a transparency group").toBeLessThan(8);
  expect(distance(await at(390, 410), red), "cropped").toBeLessThan(8);

  // An inverted red is bright in green and blue; no such line may frame the photo.
  for (let x = 57; x <= 63; x += 0.5) {
    expect(Math.max(...(await at(x, 650)).slice(1)), `edge at ${x}`).toBeLessThan(60);
  }
  // This crop ends between two pixels, where the page mixes photo and paper.
  for (let x = 437; x <= 443; x += 0.5) {
    expect(Math.max(...(await at(x, 410)).slice(1)), `crop edge at ${x}`).toBeLessThan(50);
  }

  expect(Math.max(...(await paper(page))), "paper").toBeLessThan(60);
  expect(Math.max(...(await at(500, 310))), "outside the crop").toBeLessThan(60);
  expect(Math.max(...(await at(440, 612))), "scan").toBeLessThan(60);

  for (const [kind, left] of [
    ["framed", 60],
    ["transparent", 340],
  ] as const) {
    expect(distance(await at(left + 60, 160), red), kind).toBeLessThan(8);
    // From the corner to the red just inside the circle, nothing is lit up.
    for (let step = 2; step <= 34; step += 1) {
      const color = await at(left + step, 220 - step);
      expect(Math.max(...color.slice(1)), `${kind} corner at ${step}`).toBeLessThan(75);
    }
  }

  await page.getByRole("button", { name: "Appearance" }).click();
  await page.getByRole("button", { name: "Light theme" }).click();
  await expect.poll(() => paper(page)).toEqual([255, 255, 255]);
  expect(distance(await at(110, 650), [200, 40, 40])).toBeLessThan(3);
});

test("the settings let the volume go to 200%, without leaving the book", async ({ page }) => {
  await openApp(page);
  await page.getByRole("button", { name: "Open Fixture" }).click();
  await expect(page.locator(".pdf-canvas")).toBeVisible();
  const volume = page.getByRole("slider", { name: "Volume" });
  const player = page.getByRole("button", { name: "Playback settings" });

  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.getByRole("radio", { name: "100%" }).focus();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await expect(dialog.getByRole("radio", { name: "200%" })).toBeChecked();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("button", { name: "Settings", exact: true })).toBeFocused();
  await expect(page.locator(".pdf-canvas")).toBeVisible();

  await player.click();
  await volume.press("End");
  await expect(page.getByText("200%")).toBeVisible();

  // Lowering the limit takes the volume with it.
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await dialog.getByRole("radio", { name: "150%" }).check();
  await page.keyboard.press("Escape");
  if (!(await volume.isVisible())) await player.click();
  await expect(volume).toHaveValue("150");
});

test("full screen leaves only the book and its player", async ({ page }) => {
  await openApp(page);
  const sidebar = page.getByRole("complementary", { name: "Library navigation" });
  await page.keyboard.press("F11");
  await expect(page.getByRole("button", { name: "Leave full screen" })).toBeVisible();
  await expect(sidebar).toBeVisible();

  await page.getByRole("button", { name: "Open Fixture" }).click();
  await expect(page.locator(".pdf-canvas")).toBeVisible();
  await expect(sidebar).toBeHidden();
  const player = page.getByRole("navigation", { name: "Narration", exact: true });
  await expect.poll(async () => (await player.boundingBox())?.x).toBe(0);

  await page.keyboard.press("Escape");
  await expect(sidebar).toBeVisible();
  expect((await desktop(page)).fullscreen).toBe(false);
});

for (const canvas of ["with", "without"]) {
  test(`soft masks shape what they cover ${canvas} canvas filters`, async ({ page }) => {
    // WebKitGTK, which runs the Linux app, has no canvas filters.
    if (canvas === "without") {
      await page.addInitScript(() => {
        Reflect.deleteProperty(CanvasRenderingContext2D.prototype, "filter");
      });
    }
    await page.setViewportSize({ width: 1280, height: 1800 });
    await openApp(page, execFileSync("python3", ["tests/pdf_fixture.py", "--masks"]));
    await page.getByRole("button", { name: "Appearance" }).click();
    await page.getByRole("button", { name: "Light theme" }).click();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Open Fixture" }).click();
    const at = async (x: number, y: number) => (await shown(page, x / 600, 1 - y / 800))[0];
    await expect.poll(() => at(160, 660), "half light").toBeGreaterThan(120);
    expect(await at(160, 660), "half light").toBeLessThan(136);
    expect(await at(80, 580), "outside the light").toBe(255);
    expect(await at(360, 580), "inverted white").toBe(255);
    expect(Math.abs((await at(440, 660)) - 64), "inverted dark gray").toBeLessThan(6);
    expect(await at(80, 280), "inverted, unpainted").toBe(0);
    expect(await at(160, 360), "inverted, painted").toBe(255);
    expect(await at(360, 280), "white backdrop").toBe(0);
    expect(await at(440, 360), "black on a white backdrop").toBe(255);
  });
}
