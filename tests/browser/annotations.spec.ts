import { execFileSync } from "node:child_process";
import { expect, type Page, test } from "@playwright/test";
import type { Annotation } from "../../src/bindings";

/**
 * Highlights and notes in both real readers: the right-click menu, what it paints,
 * and what reaches the library.
 */

type Store = { saved: Annotation[]; refuse?: string };

const body = (harness: string) =>
  `<!doctype html><html data-theme="light"><body><script type="module" src="/tests/${harness}.tsx"></script></body></html>`;

const store = (page: Page) =>
  page.evaluate(() => {
    const { epubHarness, pdfHarness } = window as unknown as Record<
      string,
      { annotations: Store } | undefined
    >;
    return (epubHarness ?? pdfHarness)?.annotations.saved ?? [];
  });

async function openEpub(page: Page) {
  const bytes = execFileSync("python3", ["tests/epub_fixture.py"]);
  await page.route("https://remote.invalid/**", (route) => route.abort());
  await page.route("**/fixture.epub", (route) =>
    route.fulfill({ contentType: "application/epub+zip", body: bytes }),
  );
  await page.route("**/epub-test", (route) =>
    route.fulfill({ contentType: "text/html", body: body("epub-harness") }),
  );
  await page.goto("/epub-test");
  await page.waitForFunction(() => Boolean(window.epubHarness));
  await page.evaluate(() => window.epubHarness.showViewWithNarration());
  await expect(page.getByLabel("Page number")).toContainText("1 /");
}

async function openPdf(page: Page) {
  const bytes = execFileSync("python3", ["tests/pdf_fixture.py"]);
  await page.route("**/fixture.pdf", (route) =>
    route.fulfill({ contentType: "application/pdf", body: bytes }),
  );
  await page.route("**/pdf-test*", (route) =>
    route.fulfill({ contentType: "text/html", body: body("pdf-harness") }),
  );
  await page.goto("/pdf-test?mode=canvas&narration=1");
  await expect(page.locator(".textLayer span").first()).toBeVisible();
}

/** Window position of the first place `text` is shown on the open EPUB page. */
function epubPoint(page: Page, text: string) {
  return page.locator("iframe.active").evaluate((element, text) => {
    const frame = element as HTMLIFrameElement;
    const doc = frame.contentDocument as Document;
    const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      const at = node.data.indexOf(text);
      if (at < 0) continue;
      const range = doc.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + text.length);
      const box = range.getClientRects()[0];
      const origin = frame.getBoundingClientRect();
      return {
        x: origin.x + box.x + 6,
        y: origin.y + box.y + box.height / 2,
        right: origin.x + box.right,
      };
    }
    throw new Error(`"${text}" is not on the page`);
  }, text);
}

/** Text each highlight covers, by highlight name. */
function painted(page: Page) {
  return page.evaluate(() => {
    const frame = document.querySelector<HTMLIFrameElement>("iframe.active");
    const view = (frame?.contentWindow ?? window) as Window & typeof globalThis;
    return Object.fromEntries(
      Array.from(view.CSS.highlights, ([name, found]) => [
        name,
        Array.from(found as unknown as Iterable<Range>, String).join("|"),
      ]),
    );
  });
}

const SENTENCE = "Section 1 sentence 0.";

test.describe("EPUB", () => {
  test.beforeEach(({ page }) => openEpub(page));

  test("highlights a sentence, recolors it, and removes it", async ({ page }) => {
    const before = await page.getByLabel("Page number").textContent();
    // Opening the book may record where it opened; highlighting must not add to that.
    const saved = () => page.evaluate(() => window.epubHarness.saves);
    const opened = await saved();
    const at = await epubPoint(page, SENTENCE);
    await page.mouse.click(at.x, at.y, { button: "right" });
    await expect(page.getByRole("menu")).toBeVisible();
    expect(await painted(page)).toEqual({ "tale-target": SENTENCE });
    await expect(page.getByRole("menuitem")).toHaveText([/Add note/, /Read from here/, /Copy/]);

    await page.getByRole("menuitemradio", { name: "Highlight green" }).click();
    await expect(page.getByRole("menu")).toBeHidden();
    expect(await painted(page)).toEqual({ "tale-green": SENTENCE });
    expect(await store(page)).toMatchObject([
      { section: expect.any(String), quote: SENTENCE, color: "green", note: "" },
    ]);

    await page.mouse.click(at.x, at.y, { button: "right" });
    await expect(page.getByRole("menuitemradio", { name: "Highlight green" })).toBeChecked();
    await page.getByRole("menuitemradio", { name: "Highlight pink" }).click();
    await expect.poll(() => painted(page)).toEqual({ "tale-pink": SENTENCE });
    expect(await store(page)).toHaveLength(1);

    await page.mouse.click(at.x, at.y, { button: "right" });
    await page.getByRole("menuitem", { name: "Remove highlight" }).click();
    await expect.poll(() => painted(page)).toEqual({});
    expect(await store(page)).toEqual([]);
    expect(await page.getByLabel("Page number").textContent()).toBe(before);
    expect(await saved()).toEqual(opened);
  });

  test("highlights exactly the dragged text and keeps it through a spoken sentence and a new text size", async ({
    page,
  }) => {
    const words = await epubPoint(page, "sentence 1. Mr. Smith");
    await page.mouse.move(words.x - 6, words.y);
    await page.mouse.down();
    await page.mouse.move(words.right, words.y, { steps: 5 });
    await page.mouse.up();
    await page.mouse.click(words.x + 20, words.y, { button: "right" });
    await page.getByRole("menuitemradio", { name: "Highlight blue" }).click();
    const marked = { "tale-blue": "sentence 1. Mr. Smith" };
    await expect.poll(() => painted(page)).toEqual(marked);

    // A click marks the sentence, which splits the very text that is highlighted.
    const sentence = await epubPoint(page, "Section 1 sentence 1.");
    await page.mouse.click(sentence.x, sentence.y);
    await expect(
      page.frameLocator("iframe.active").locator("mark.tale-selected").first(),
    ).toBeVisible();
    expect(await painted(page)).toEqual(marked);

    await page.getByRole("button", { name: "Appearance" }).click();
    await page.getByRole("slider", { name: "Text size" }).fill("24");
    await expect.poll(() => painted(page)).toEqual(marked);
  });

  test("writes, shows, edits and clears a note", async ({ page }) => {
    const at = await epubPoint(page, SENTENCE);
    await page.mouse.click(at.x, at.y, { button: "right" });
    await page.getByRole("menuitem", { name: "Add note" }).click();
    const box = page.getByRole("textbox", { name: "Note" });
    await expect(box).toBeFocused();
    await box.fill("Remember this");
    await page.getByRole("button", { name: "Save" }).click();
    await expect(box).toBeHidden();
    await expect
      .poll(() => painted(page))
      .toEqual({ "tale-yellow": SENTENCE, "tale-note": SENTENCE });
    expect(await store(page)).toMatchObject([{ note: "Remember this", color: "yellow" }]);

    await page.mouse.click(at.x, at.y, { button: "right" });
    await expect(page.getByRole("menu")).toContainText("Remember this");
    await page.getByRole("menuitem", { name: "Edit note" }).click();
    await box.fill("Changed");
    await box.press("Control+Enter");
    await expect.poll(async () => (await store(page))[0].note).toBe("Changed");

    await page.mouse.click(at.x, at.y, { button: "right" });
    await page.getByRole("menuitem", { name: "Edit note" }).click();
    await box.fill("Thrown away");
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(box).toBeHidden();
    expect((await store(page))[0].note).toBe("Changed");

    await page.mouse.click(at.x, at.y, { button: "right" });
    await page.getByRole("menuitem", { name: "Edit note" }).click();
    await box.fill("");
    await page.getByRole("button", { name: "Save" }).click();
    await expect.poll(() => painted(page)).toEqual({ "tale-yellow": SENTENCE });
  });

  test("saves a note when the reader clicks back into the book", async ({ page }) => {
    const at = await epubPoint(page, SENTENCE);
    await page.mouse.click(at.x, at.y, { button: "right" });
    await page.getByRole("menuitem", { name: "Add note" }).click();
    await page.getByRole("textbox", { name: "Note" }).fill("Not lost");
    const frame = await page.locator("iframe.active").boundingBox();
    if (!frame) throw new Error("No book frame");
    await page.mouse.click(frame.x + frame.width - 4, frame.y + 4);
    await expect(page.getByRole("textbox", { name: "Note" })).toBeHidden();
    expect(await store(page)).toMatchObject([{ note: "Not lost" }]);
  });

  test("keeps the note open when the library refuses it", async ({ page }) => {
    await page.evaluate(() => {
      window.epubHarness.annotations.refuse = "disk full";
    });
    const at = await epubPoint(page, SENTENCE);
    await page.mouse.click(at.x, at.y, { button: "right" });
    await page.getByRole("menuitem", { name: "Add note" }).click();
    const box = page.getByRole("textbox", { name: "Note" });
    await box.fill("Still here");
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("alert")).toHaveText("disk full");
    await expect(box).toHaveValue("Still here");
    expect(await painted(page)).toMatchObject({ "tale-target": SENTENCE });
  });

  test("closes with Escape and works from the keyboard", async ({ page }) => {
    const at = await epubPoint(page, SENTENCE);
    await page.mouse.click(at.x, at.y, { button: "right" });
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toBeHidden();
    expect(await painted(page)).toEqual({});
    // The book has the keyboard again.
    await page.keyboard.press("ArrowRight");
    await expect(page.getByLabel("Page number")).toContainText("2 /");
    await page.keyboard.press("ArrowLeft");

    await page.mouse.click(at.x, at.y, { button: "right" });
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect.poll(() => painted(page)).toEqual({ "tale-yellow": SENTENCE });
  });

  test("reads from the clicked sentence", async ({ page }) => {
    await page.evaluate(() => window.epubHarness.loadVoices());
    const at = await epubPoint(page, "Section 1 sentence 2.");
    await page.mouse.click(at.x, at.y, { button: "right" });
    await page.getByRole("menuitem", { name: "Read from here" }).click();
    await expect.poll(() => page.evaluate(() => window.epubHarness.narrationStarts())).toBe(1);
  });
});

test.describe("PDF", () => {
  test.beforeEach(({ page }) => openPdf(page));

  test("highlights, annotates and restores a sentence across page turns", async ({ page }) => {
    const first = page.locator(".textLayer span").first();
    const text = "First page selectable text.";
    await first.click({ button: "right", position: { x: 20, y: 6 } });
    await expect(page.getByRole("menu")).toBeVisible();
    await page.getByRole("menuitemradio", { name: "Highlight purple" }).click();
    await expect.poll(() => painted(page)).toEqual({ "tale-purple": text });

    await first.click({ button: "right", position: { x: 20, y: 6 } });
    await page.getByRole("menuitem", { name: "Add note" }).click();
    await page.getByRole("textbox", { name: "Note" }).fill("On paper");
    await page.getByRole("button", { name: "Save" }).click();
    const marked = { "tale-purple": text, "tale-note": text };
    await expect.poll(() => painted(page)).toEqual(marked);
    expect(await store(page)).toMatchObject([
      { section: "1", quote: text, color: "purple", note: "On paper" },
    ]);

    // Selecting the sentence splits its text; the highlight stays whole.
    await first.click({ position: { x: 20, y: 6 } });
    await expect(page.locator("mark.pdf-sentence-selection").first()).toBeVisible();
    expect(await painted(page)).toEqual(marked);

    await page.getByRole("button", { name: "Next page" }).click();
    await expect(page.getByLabel("Page number")).toContainText("2 /");
    await expect.poll(() => painted(page)).toEqual({});
    await page.getByRole("button", { name: "Previous page" }).click();
    await expect.poll(() => painted(page)).toEqual(marked);
  });
});
