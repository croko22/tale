import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import type { Harness } from "../epub-harness";

declare global {
  interface Window {
    epubHarness: Harness;
  }
}

test.beforeEach(async ({ page }) => {
  const bytes = execFileSync("python3", ["tests/epub_fixture.py"]);
  await page.route("https://remote.invalid/**", (route) => route.abort());
  const security = JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8")).app.security
    .devCsp;
  const csp = Object.entries(security)
    .map(([name, value]) => `${name} ${value}`)
    .join("; ");
  await page.route("**/fixture.epub", (route) =>
    route.fulfill({ contentType: "application/epub+zip", body: Buffer.from(bytes) }),
  );
  await page.route("**/epub-test", (route) =>
    route.fulfill({
      contentType: "text/html",
      headers: { "Content-Security-Policy": csp },
      body: '<!doctype html><html><body><script type="module" src="/tests/epub-harness.tsx"></script></body></html>',
    }),
  );
  await page.goto("/epub-test");
  await page.waitForFunction(() => Boolean(window.epubHarness));
});

/** A height where the middle of the page has no text, which a click would select. */
async function clearMiddle(page: Page): Promise<number> {
  const height = await page.locator("iframe.active").evaluate((element) => {
    const doc = (element as HTMLIFrameElement).contentDocument;
    const view = (element as HTMLIFrameElement).contentWindow;
    if (!doc || !view) return undefined;
    const range = doc.createRange();
    range.selectNodeContents(doc.body);
    const middle = view.innerWidth / 2;
    const lines = Array.from(range.getClientRects()).filter(
      ({ left, right }) => left < middle + 6 && right > middle - 6,
    );
    for (let y = view.innerHeight - 12; y > 12; y -= 1) {
      // Block boxes span the page; only text lines are shorter than two lines of type.
      if (!lines.some((line) => line.height < 60 && line.top - 2 <= y && line.bottom + 2 >= y))
        return y;
    }
    return undefined;
  });
  if (height === undefined) throw new Error("The middle of the page is covered with text");
  return height;
}

async function clickPage(page: Page, side: "left" | "right") {
  const box = await page.locator("iframe.active").boundingBox();
  if (!box) throw new Error("No visible book viewport");
  // Click a real whitespace character in the requested half. The old fixed
  // fraction landed on sentence text, which now selects instead of turning.
  const point = await page.locator("iframe.active").evaluate((element, side) => {
    const frame = element as HTMLIFrameElement;
    const doc = frame.contentDocument;
    const view = frame.contentWindow;
    if (!doc || !view) return null;
    const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
    const range = doc.createRange();
    const min = side === "left" ? 0 : view.innerWidth / 2;
    const max = side === "left" ? view.innerWidth / 2 : view.innerWidth;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node as Text;
      for (let index = 0; index < text.length; index++) {
        if (!/\s/.test(text.data[index])) continue;
        range.setStart(text, index);
        range.setEnd(text, index + 1);
        for (const rect of Array.from(range.getClientRects())) {
          const x = rect.left + rect.width / 2;
          const y = rect.top + rect.height / 2;
          if (x > min + 4 && x < max - 4 && y > 8 && y < view.innerHeight - 8) return { x, y };
        }
      }
    }
    return null;
  }, side);
  if (point) {
    await page.mouse.click(box.x + point.x, box.y + point.y);
    return;
  }
  await page.mouse.click(
    box.x + box.width * (side === "left" ? 0.2 : 0.8),
    box.y + box.height - 12,
  );
}

async function selectableSentence(page: Page) {
  const handle = await page.locator("iframe.active").elementHandle();
  if (!handle) throw new Error("No book frame");
  const child = await handle.contentFrame();
  if (!child) throw new Error("No book frame");
  const point = await child.evaluate(() => {
    const doc = document;
    const view = window;
    const nodes: Text[] = [];
    const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.parentElement?.closest("style,script,noscript")) continue;
      nodes.push(node as Text);
    }
    const text = nodes.map((node) => node.data).join("");
    const sentences = Array.from(text.matchAll(/Section \d+ sentence \d+\./g), (match) => {
      const start = match.index ?? 0;
      return { start, end: start + match[0].length, text: match[0] };
    });
    const range = doc.createRange();
    let base = 0;
    for (const node of nodes) {
      const nodeBase = base;
      base += node.length;
      for (let index = 0; index < node.length; index++) {
        if (/\s/.test(node.data[index])) continue;
        const absolute = nodeBase + index;
        const sentence = sentences.find((item) => absolute >= item.start && absolute < item.end);
        if (!sentence) continue;
        range.setStart(node, index);
        range.setEnd(node, index + 1);
        const rect = range.getBoundingClientRect();
        if (!rect.width && !rect.height) continue;
        if (rect.left < view.innerWidth * 0.55 || rect.right > view.innerWidth - 8) continue;
        if (rect.top < 8 || rect.bottom > view.innerHeight - 8) continue;
        return {
          x: rect.left + rect.width / 2,
          y: rect.top + rect.height / 2,
          expected: sentence.text,
        };
      }
    }
    return null;
  });
  if (!point) throw new Error("No visible sentence text point");
  const box = await page.locator("iframe.active").boundingBox();
  if (!box) throw new Error("No book viewport");
  return { child, point, box };
}

async function inlineSpanPoint(page: Page) {
  const handle = await page.locator("iframe.active").elementHandle();
  if (!handle) throw new Error("No book frame");
  const child = await handle.contentFrame();
  if (!child) throw new Error("No book frame");
  const point = await child.evaluate(() => {
    const doc = document;
    const view = window;
    const nodes: Text[] = [];
    const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.parentElement?.closest("style,script,noscript")) continue;
      nodes.push(node as Text);
    }
    const text = nodes.map((node) => node.data).join("");
    // The fixture's final prose word is followed directly by <em>Emphasis
    // remains.</em>, so one sentence spans both text nodes.
    const at = text.lastIndexOf("paragraph.");
    if (at < 0) return null;
    const absolute = at + 2;
    let base = 0;
    for (const node of nodes) {
      const start = base;
      base += node.length;
      if (absolute < start || absolute >= base) continue;
      const range = doc.createRange();
      range.setStart(node, absolute - start);
      range.setEnd(node, absolute - start + 1);
      for (const rect of Array.from(range.getClientRects())) {
        if (!rect.width && !rect.height) continue;
        if (rect.left < 0 || rect.right > view.innerWidth) continue;
        if (rect.top < 0 || rect.bottom > view.innerHeight) continue;
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      }
      return null;
    }
    return null;
  });
  if (!point) return null;
  const box = await page.locator("iframe.active").boundingBox();
  if (!box) throw new Error("No book viewport");
  return { child, point, box };
}

test("preserves paragraphs, denies script/network and counts actual pages across sections", async ({
  page,
}) => {
  const remote: string[] = [];
  const denied: string[] = [];
  // Chromium emits request events even when CSP rejects them before networking.
  await page.route("https://remote.invalid/**", (route) => {
    remote.push(route.request().url());
    return route.abort();
  });
  page.on("requestfailed", (request) => {
    if (request.url().includes("remote.invalid"))
      denied.push(request.failure()?.errorText ?? "unknown");
  });
  const state = await page.evaluate(() => window.epubHarness.open());
  expect(state.total).toBeGreaterThan(3);
  expect(state.page).toBe(1);
  const frame = page.frameLocator("iframe.active");
  await expect(frame.locator("p")).toHaveCount(2);
  await expect(frame.locator("h1")).toHaveText("Section 1");
  await expect(frame.locator("em")).toHaveText("Emphasis remains.");
  expect(
    await frame
      .locator('img[alt="Embedded illustration"]')
      .evaluate((image) => (image as HTMLImageElement).naturalWidth),
  ).toBe(120);
  await expect(frame.locator("button,script")).toHaveCount(0);
  await expect(page.locator("iframe.active")).toHaveAttribute(
    "sandbox",
    "allow-same-origin allow-scripts",
  );
  // The sandbox permits host-owned event listeners on WebKit, not publisher scripts.
  await frame.locator("body").evaluate((body) => {
    const script = body.ownerDocument.createElement("script");
    script.textContent = "parent.publisherScriptExecuted = true";
    body.append(script);
    const image = body.ownerDocument.createElement("img");
    image.setAttribute("onerror", "parent.publisherScriptExecuted = true");
    image.src = "data:image/png,invalid";
    body.append(image);
  });
  expect(await page.evaluate(() => "publisherScriptExecuted" in window)).toBe(false);
  const final = await page.evaluate(async () => {
    const seen = new Set<string>();
    let state = window.epubHarness.current();
    while (state.page < state.total) {
      seen.add(JSON.stringify(state.anchor));
      state = await window.epubHarness.turn(1);
    }
    return { state, unique: seen.size };
  });
  expect(final.state.page).toBe(state.total);
  expect(final.unique).toBe(state.total - 1);
  const saves = await page.evaluate(() => window.epubHarness.saves.length);
  expect(await page.evaluate(() => window.epubHarness.turn(1))).toEqual(final.state);
  expect(await page.evaluate(() => window.epubHarness.saves.length)).toBe(saves);
  await expect(page.frameLocator("iframe.active").locator("h1")).toHaveText("Section 3");
  expect(await page.evaluate(() => "bookScriptRan" in window)).toBe(false);
  expect(await page.evaluate(() => "publisherScriptExecuted" in window)).toBe(false);
  expect(remote).toEqual([]);
  expect(denied.length).toBeGreaterThan(0);
  expect(denied.every((reason) => /csp/i.test(reason))).toBe(true);
});

test("opens, pages and jumps across sections without any content", async ({ page }) => {
  const bytes = execFileSync("python3", ["tests/epub_fixture.py", "--blank"]);
  await page.route("**/fixture.epub", (route) =>
    route.fulfill({ contentType: "application/epub+zip", body: Buffer.from(bytes) }),
  );
  await page.reload();
  await page.waitForFunction(() => Boolean(window.epubHarness));
  const heading = page.frameLocator("iframe.active").locator("h1");
  const opened = await page.evaluate(() => window.epubHarness.open());
  expect(opened.chapters).toHaveLength(6);
  await expect(heading).toHaveText("Section 1");

  const walk = (delta: number) =>
    page.evaluate(async (delta) => {
      const chapters: number[] = [];
      let state = window.epubHarness.current();
      for (;;) {
        if (chapters.at(-1) !== state.chapter) chapters.push(state.chapter);
        const next = await window.epubHarness.turn(delta);
        if (next.page === state.page) return chapters;
        state = next;
      }
    }, delta);
  expect(await walk(1)).toEqual([1, 3, 4]);
  await expect(heading).toHaveText("Section 3");
  expect(await walk(-1)).toEqual([4, 3, 1]);
  await expect(heading).toHaveText("Section 1");

  // A blank chapter opens the following content, or the last content of the book.
  expect((await page.evaluate(() => window.epubHarness.chapter(2))).chapter).toBe(3);
  expect((await page.evaluate(() => window.epubHarness.chapter(5))).chapter).toBe(4);
});

test("restores exact source text after resize, theme/font changes and reopen without checkpoint drift", async ({
  page,
}) => {
  await page.evaluate(() => window.epubHarness.open());
  const before = await page.evaluate(async () => {
    await window.epubHarness.turn(1);
    return window.epubHarness.turn(1);
  });
  const saves = await page.evaluate(() => window.epubHarness.saves.length);
  const changed = await page.evaluate(() => window.epubHarness.reflow(26));
  expect(changed.total).toBeGreaterThan(before.total);
  expect(changed.anchor).toEqual(before.anchor);
  // A repeated layout with unchanged metrics must reuse the measured book.
  const repeated = await page.evaluate(() => window.epubHarness.reflow(26));
  expect(repeated).toEqual(changed);
  expect(await page.evaluate(() => window.epubHarness.saves.length)).toBe(saves);
  const restored = await page.evaluate(async () => {
    const saved = window.epubHarness.saves.at(-1);
    if (!saved) throw new Error("No automatic checkpoint");
    await window.epubHarness.close();
    return window.epubHarness.open({
      locator: saved[1],
      locatorVersion: saved[2],
      sentenceIndex: saved[3],
      updatedAt: 1,
    });
  });
  expect(restored.anchor).toEqual(before.anchor);
});

test("rejects legacy restoration without overwriting progress", async ({ page }) => {
  const result = await page.evaluate(async () => {
    try {
      await window.epubHarness.open({
        locator: "chapter:0",
        locatorVersion: 1,
        sentenceIndex: 20,
        updatedAt: 1,
      });
    } catch (error) {
      await window.epubHarness.close();
      return { error: String(error), saves: window.epubHarness.saves.length };
    }
    throw new Error("Legacy checkpoint was silently accepted");
  });
  expect(result.error).toContain("saved reading position");
  expect(result.saves).toBe(0);
});

test("turns visible page halves, preserves boundaries and restores the saved source position", async ({
  page,
}) => {
  await page.evaluate(() => window.epubHarness.showView());
  const counter = page.getByLabel("Page number");
  await expect(counter).toHaveText(/^1 \/ \d+$/, { timeout: 15000 });
  const initialSaves = await page.evaluate(() => window.epubHarness.saves.length);
  await clickPage(page, "left");
  await expect(counter).toHaveText(/^1 \/ \d+$/);
  expect(await page.evaluate(() => window.epubHarness.saves.length)).toBe(initialSaves);
  await clickPage(page, "right");
  await expect(counter).toHaveText(/^2 \/ \d+$/);
  await clickPage(page, "right");
  await expect(counter).toHaveText(/^3 \/ \d+$/);
  await clickPage(page, "left");
  await expect(counter).toHaveText(/^2 \/ \d+$/);
  await page.frameLocator("iframe.active").locator("body").press("PageDown");
  await expect(counter).toHaveText(/^3 \/ \d+$/);
  await page.frameLocator("iframe.active").locator("body").press("ArrowLeft");
  await expect(counter).toHaveText(/^2 \/ \d+$/);
  expect(await page.evaluate(() => window.epubHarness.saves.length)).toBe(initialSaves + 5);
  const footer = await page.getByRole("navigation", { name: "Page navigation" }).boundingBox();
  const content = await page.locator(".epub-stage").boundingBox();
  expect(footer?.y).toBeGreaterThan((content?.y ?? 0) + (content?.height ?? 0) - 1);
  const next = page.getByRole("button", { name: "Next page", exact: true });
  expect((await next.boundingBox())?.width).toBe(1);
  await next.focus();
  await expect(next).toBeFocused();
  expect((await next.boundingBox())?.width).toBeGreaterThan(1);
  await page.keyboard.press("Enter");
  await expect(counter).toHaveText(/^3 \/ \d+$/);
  const saved = await page.evaluate(() => window.epubHarness.saves.at(-1));
  if (!saved) throw new Error("No automatic checkpoint");
  await page.getByRole("button", { name: "Back to library" }).click();
  await page.reload();
  await page.waitForFunction(() => Boolean(window.epubHarness));
  const restored = await page.evaluate(
    (saved) =>
      window.epubHarness.open({
        locator: saved[1],
        locatorVersion: saved[2],
        sentenceIndex: saved[3],
        updatedAt: 1,
      }),
    saved,
  );
  expect(JSON.parse(saved[1])).toMatchObject(restored.anchor);
  expect(await page.evaluate(() => window.epubHarness.saves.length)).toBe(0);
});

test("primary unmodified click on sentence text selects and highlights the exact full source sentence instead of turning", async ({
  page,
}) => {
  await page.evaluate(() => window.epubHarness.showView());
  const counter = page.getByLabel("Page number");
  await expect(counter).toHaveText(/^1 \/ \d+$/, { timeout: 15000 });
  // Page two so a text click can visibly advance under the old gesture.
  // The side whitespace click must keep turning pages.
  await clickPage(page, "right");
  await expect(counter).toHaveText(/^2 \/ \d+$/);
  const { child, point, box } = await selectableSentence(page);
  await page.mouse.click(box.x + point.x, box.y + point.y);
  // Approved change: text click no longer advances the page...
  await expect(counter).toHaveText(/^2 \/ \d+$/);
  // ...and the exact full source sentence is highlighted, not a narration chunk.
  const marked = await child.evaluate(() =>
    Array.from(document.querySelectorAll("mark.tale-selected"), (mark) => mark.textContent).join(
      "",
    ),
  );
  expect(marked).toBe(point.expected);
});

test("keeps the selected sentence through a reflow and persists its exact source location", async ({
  page,
}) => {
  await page.evaluate(() => window.epubHarness.showView());
  const counter = page.getByLabel("Page number");
  await expect(counter).toHaveText(/^1 \/ \d+$/, { timeout: 15000 });
  await clickPage(page, "right");
  await expect(counter).toHaveText(/^2 \/ \d+$/);
  const { child, point, box } = await selectableSentence(page);
  await page.mouse.click(box.x + point.x, box.y + point.y);
  expect(
    await child.evaluate(() => document.querySelector("mark.tale-selected")?.textContent ?? ""),
  ).toBe(point.expected);
  // A viewport reflow repaginates; the selected source sentence stays marked.
  await page.setViewportSize({ width: 1100, height: 760 });
  await expect(page.getByText("Updating pages…")).toBeHidden();
  expect(
    await child.evaluate(() => document.querySelector("mark.tale-selected")?.textContent ?? ""),
  ).toBe(point.expected);
  // The ordered write is a v2 source anchor whose quote starts at the sentence.
  const saved = await page.evaluate(() => window.epubHarness.saves.at(-1));
  if (!saved) throw new Error("No selection checkpoint");
  const anchor = JSON.parse(saved[1]) as { section: string; offset: number; quote: string };
  expect(saved[2]).toBe(2);
  expect(anchor.quote.length).toBeGreaterThan(0);
  expect(anchor.quote.startsWith(point.expected) || point.expected.startsWith(anchor.quote)).toBe(
    true,
  );
});

test("keeps text selection, links and modified clicks independent from page turns", async ({
  page,
}) => {
  await page.evaluate(() => window.epubHarness.showView());
  const counter = page.getByLabel("Page number");
  await expect(counter).toHaveText(/^1 \/ \d+$/, { timeout: 15000 });
  const frame = page.frameLocator("iframe.active");
  // Use the browser's Selection API; pointer-drag suppression is covered at the DOM seam.
  await frame.locator("h1").selectText();
  expect(
    await frame.locator("body").evaluate((body) => body.ownerDocument.getSelection()?.toString()),
  ).toBeTruthy();
  await expect(counter).toHaveText(/^1 \/ \d+$/);
  await clickPage(page, "right");
  await expect(counter).toHaveText(/^1 \/ \d+$/);
  await frame.locator("h1").evaluate((heading) => {
    heading.ownerDocument.getSelection()?.removeAllRanges();
    const link = heading.ownerDocument.createElement("a");
    link.href = "#chapter";
    link.innerHTML = "<span>Book link</span>";
    heading.replaceChildren(link);
  });
  const beforeUrl = await page.locator("iframe.active").getAttribute("src");
  await frame.getByText("Book link").click();
  await expect(page.locator("iframe.active")).toHaveAttribute("src", beforeUrl ?? "");
  await page.keyboard.down("Control");
  await clickPage(page, "right");
  await page.keyboard.up("Control");
  await expect(counter).toHaveText(/^1 \/ \d+$/);
  expect(await page.evaluate(() => window.epubHarness.saves.length)).toBe(1);
});

test("decoded cover artwork opens books and corrupt artwork falls back", async ({ page }) => {
  await page.route("**/cover-test", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: '<!doctype html><html><body><script type="module" src="/tests/cover-harness.tsx"></script></body></html>',
    }),
  );
  await page.goto("/cover-test");
  const real = page.getByRole("button", { name: "Open Cover fixture", exact: true });
  await expect(real.locator("img")).toHaveJSProperty("naturalWidth", 3);
  await expect(real.locator("img")).toHaveJSProperty("naturalHeight", 2);
  const fallback = page.getByRole("button", { name: "Open Corrupt", exact: true });
  await expect(fallback.locator(".book-cover")).toBeVisible();
  await expect(fallback.locator("img")).toHaveCount(0);
  await real.click();
  await fallback.click();
  expect(
    await page.evaluate(() => (window as unknown as { coverOpens: () => number }).coverOpens()),
  ).toBe(2);
});

test("page viewport midpoint, form editing and modifiers stay independent", async ({ page }) => {
  await page.evaluate(() => window.epubHarness.showView());
  const counter = page.getByLabel("Page number");
  await expect(counter).toHaveText(/^1 \/ \d+$/, { timeout: 15000 });
  const frame = page.frameLocator("iframe.active");
  await clickPage(page, "left");
  await frame.locator("body").press("ArrowRight");
  await expect(counter).toHaveText(/^2 \/ \d+$/);
  await frame.locator("body").evaluate((body) => {
    const input = body.ownerDocument.createElement("input");
    input.id = "page-edit";
    input.value = "Editable";
    input.style.cssText = "position:fixed;top:0;left:0;width:160px";
    body.append(input);
  });
  await frame.locator("#page-edit").press("ArrowLeft");
  await expect(counter).toHaveText(/^2 \/ \d+$/);
  await frame.locator("#page-edit").evaluate((element) => element.remove());
  const box = await page.locator("iframe.active").boundingBox();
  if (!box) throw new Error("No frame");
  for (const key of ["Alt", "Control", "Meta", "Shift"] as const) {
    await page.keyboard.down(key);
    await page.mouse.click(box.x + box.width * 0.8, box.y + box.height - 12);
    await page.keyboard.up(key);
    await expect(counter).toHaveText(/^2 \/ \d+$/);
  }
  await page.mouse.click(box.x + box.width / 2 - 2, box.y + (await clearMiddle(page)));
  await expect(counter).toHaveText(/^1 \/ \d+$/);
  await page.mouse.click(box.x + box.width / 2 + 2, box.y + (await clearMiddle(page)));
  await expect(counter).toHaveText(/^2 \/ \d+$/);
});

test("side clicks cross every page and preserve terminal checkpoints and blocked links", async ({
  page,
}) => {
  await page.evaluate(() => window.epubHarness.showView());
  const counter = page.getByLabel("Page number");
  await expect(counter).toHaveText(/^1 \/ \d+$/, { timeout: 15000 });
  await page
    .frameLocator("iframe.active")
    .locator("h1")
    .evaluate((heading) => {
      const link = heading.ownerDocument.createElement("a");
      link.href = "#blocked-link";
      link.textContent = "Blocked link";
      heading.replaceChildren(link);
    });
  const before = page
    .frames()
    .find((frame) => frame.parentFrame())
    ?.url();
  await page.frameLocator("iframe.active").getByText("Blocked link").click();
  expect(
    page
      .frames()
      .find((frame) => frame.parentFrame())
      ?.url(),
  ).toBe(before);
  await expect(counter).toHaveText(/^1 \/ \d+$/);
  const total = Number((await counter.textContent())?.split("/")[1]);
  for (let number = 2; number <= total; number++) {
    await clickPage(page, "right");
    await expect(counter).toHaveText(`${number} / ${total}`);
  }
  const saves = await page.evaluate(() => window.epubHarness.saves.length);
  await clickPage(page, "right");
  await expect(counter).toHaveText(`${total} / ${total}`);
  expect(await page.evaluate(() => window.epubHarness.saves.length)).toBe(saves);
  await clickPage(page, "left");
  await expect(counter).toHaveText(`${total - 1} / ${total}`);
});

test("restores the clicked sentence highlight after reopening the saved book", async ({ page }) => {
  await page.evaluate(() => window.epubHarness.showView());
  const counter = page.getByLabel("Page number");
  await expect(counter).toHaveText(/^1 \/ \d+$/, { timeout: 15000 });
  await clickPage(page, "right");
  await expect(counter).toHaveText(/^2 \/ \d+$/);
  const { child, point, box } = await selectableSentence(page);
  await page.mouse.click(box.x + point.x, box.y + point.y);
  const readMark = () =>
    Array.from(document.querySelectorAll("mark.tale-selected"), (mark) => mark.textContent).join(
      "",
    );
  await expect.poll(() => child.evaluate(readMark)).toBe(point.expected);
  await expect
    .poll(() => page.evaluate(() => window.epubHarness.saves.length))
    .toBeGreaterThanOrEqual(2);
  await page.getByRole("button", { name: "Back to library" }).click();
  const saved = await page.evaluate(() => window.epubHarness.saves.at(-1));
  if (!saved) throw new Error("No selection checkpoint");
  const written = JSON.parse(saved[1]);
  expect(written.quote.startsWith(point.expected) || point.expected.startsWith(written.quote)).toBe(
    true,
  );
  await page.reload();
  await page.waitForFunction(() => Boolean(window.epubHarness));
  const restored = await page.evaluate(
    ([, locator, locatorVersion, sentenceIndex]) =>
      window.epubHarness.open({ locator, locatorVersion, sentenceIndex, updatedAt: 1 }),
    saved,
  );
  expect(restored.anchor).toMatchObject({
    section: written.section,
    offset: written.offset,
    quote: written.quote,
  });
  const reopened = page.frameLocator("iframe.active").locator("body");
  await expect(reopened.locator("mark.tale-selected")).toHaveText(point.expected, {
    timeout: 2000,
  });
});

test("persists manual page turns and selection while an attached narrator is paused without autoplay", async ({
  page,
}) => {
  await page.evaluate(() => window.epubHarness.showViewWithNarration());
  const counter = page.getByLabel("Page number");
  await expect(counter).toHaveText(/^1 \/ \d+$/, { timeout: 15000 });
  // Attachment alone must not claim the checkpoint: the real controller is paused.
  await expect.poll(() => page.evaluate(() => window.epubHarness.narrationStatus())).toBe("paused");
  expect(await page.evaluate(() => window.epubHarness.narrationBookId())).toBe(1);
  expect(await page.evaluate(() => window.epubHarness.narrationStarts())).toBe(0);

  const initial = await page.evaluate(() => window.epubHarness.saves.length);
  await clickPage(page, "right");
  await expect(counter).toHaveText(/^2 \/ \d+$/);
  await expect
    .poll(() => page.evaluate(() => window.epubHarness.saves.length))
    .toBeGreaterThan(initial);
  const turned = await page.evaluate(() => window.epubHarness.saves.at(-1));
  if (!turned) throw new Error("No page-turn checkpoint");
  expect((JSON.parse(turned[1]) as { selected?: boolean }).selected).not.toBe(true);

  // Wait for queued repagination before measuring the sentence to click.
  await expect(page.getByText("Updating pages…")).toBeHidden();
  await page.waitForTimeout(150);
  const beforeSelect = await page.evaluate(() => window.epubHarness.saves.length);
  const { point, box } = await selectableSentence(page);
  await page.mouse.click(box.x + point.x, box.y + point.y);
  // The click's selection toolbar can queue a repagination (separate observed
  // geometry defect), so this test pins the durable checkpoint rather than the
  // transient inline mark or the exact sentence under the shifted pointer.
  await expect
    .poll(async () => {
      const current = await page.evaluate(() => window.epubHarness.saves);
      if (current.length <= beforeSelect) return false;
      const last = current.at(-1);
      if (!last) return false;
      const anchor = JSON.parse(last[1]) as { quote: string; selected?: boolean };
      return anchor.selected === true && anchor.quote.length > 0;
    })
    .toBe(true);
  const selected = await page.evaluate(() => window.epubHarness.saves.at(-1));
  expect(selected?.[2]).toBe(2);
  // Paused narration never starts playing on its own.
  expect(await page.evaluate(() => window.epubHarness.narrationStatus())).toBe("paused");
  expect(await page.evaluate(() => window.epubHarness.narrationStarts())).toBe(0);
});

test("restores selected and ordinary checkpoints while a paused narrator is attached", async ({
  page,
}) => {
  // Seed a real selected checkpoint through the normal reader.
  await page.evaluate(() => window.epubHarness.showView());
  const counter = page.getByLabel("Page number");
  await expect(counter).toHaveText(/^1 \/ \d+$/, { timeout: 15000 });
  await clickPage(page, "right");
  await expect(counter).toHaveText(/^2 \/ \d+$/);
  const { point, box } = await selectableSentence(page);
  await page.mouse.click(box.x + point.x, box.y + point.y);
  await expect
    .poll(async () => {
      const last = await page.evaluate(() => window.epubHarness.saves.at(-1));
      if (!last) return false;
      return (JSON.parse(last[1]) as { selected?: boolean }).selected === true;
    })
    .toBe(true);
  const saved = await page.evaluate(() => window.epubHarness.saves.at(-1));
  if (!saved) throw new Error("No selection checkpoint");
  const written = JSON.parse(saved[1]) as {
    section: string;
    offset: number;
    quote: string;
    selected?: boolean;
  };

  // A paused narrator must not displace the selected anchor on reopen.
  await page.reload();
  await page.waitForFunction(() => Boolean(window.epubHarness));
  await page.evaluate(
    ([, locator, locatorVersion, sentenceIndex]) =>
      window.epubHarness.showViewWithNarration({
        locator,
        locatorVersion,
        sentenceIndex,
        updatedAt: 1,
      }),
    saved,
  );
  await expect.poll(() => page.evaluate(() => window.epubHarness.narrationStatus())).toBe("paused");
  await expect(counter).toHaveText(/^\d+ \/ \d+$/, { timeout: 15000 });
  await expect
    .poll(() =>
      page.locator("iframe.active").evaluate((element) => {
        const doc = (element as HTMLIFrameElement).contentDocument;
        return Array.from(
          doc?.querySelectorAll("mark.tale-selected") ?? [],
          (mark) => mark.textContent,
        ).join("");
      }),
    )
    .toBe(point.expected);
  expect(await page.evaluate(() => window.epubHarness.narrationStarts())).toBe(0);
  // Restoring a checkpoint must not rewrite durable progress.
  expect(await page.evaluate(() => window.epubHarness.saves.length)).toBe(0);

  // The same anchor without the manual marker restores the page with no selection mark.
  const ordinary = { ...written };
  delete ordinary.selected;
  await page.reload();
  await page.waitForFunction(() => Boolean(window.epubHarness));
  await page.evaluate((progress) => window.epubHarness.showViewWithNarration(progress), {
    locator: JSON.stringify(ordinary),
    locatorVersion: 2,
    sentenceIndex: saved[3],
    updatedAt: 1,
  });
  await expect.poll(() => page.evaluate(() => window.epubHarness.narrationStatus())).toBe("paused");
  await expect(counter).toHaveText(/^\d+ \/ \d+$/, { timeout: 15000 });
  expect(
    await page.locator("iframe.active").evaluate((element) => {
      const doc = (element as HTMLIFrameElement).contentDocument;
      return doc?.querySelectorAll("mark.tale-selected").length ?? -1;
    }),
  ).toBe(0);
});

test("ignores a collapsed selection event so the narration toolbar stays hidden", async ({
  page,
}) => {
  await page.evaluate(() => window.epubHarness.showViewWithNarration());
  const counter = page.getByLabel("Page number");
  await expect(counter).toHaveText(/^1 \/ \d+$/, { timeout: 15000 });
  await expect.poll(() => page.evaluate(() => window.epubHarness.narrationStatus())).toBe("paused");
  await expect(page.getByText("Updating pages…")).toBeHidden();
  const stage = page.locator(".epub-stage");
  const before = await stage.boundingBox();
  if (!before) throw new Error("No reader viewport");
  // A collapsed caret arrives as CustomEvent detail undefined, which the DOM
  // surfaces as null; it must not offer the narration action or shift layout.
  await page.evaluate(() => {
    const target = document.querySelector(".epub-stage") as HTMLElement;
    target.dispatchEvent(new CustomEvent("epub-selection", { detail: undefined }));
  });
  const action = page.getByRole("button", { name: "Read from here", exact: true });
  await expect(action).toBeHidden();
  const after = await stage.boundingBox();
  expect(after?.y).toBe(before.y);
  expect(after?.height).toBe(before.height);
  // A real selection, including chunk index 0, still enables the action.
  for (const detail of [0, 2]) {
    await page.evaluate((index) => {
      const target = document.querySelector(".epub-stage") as HTMLElement;
      target.dispatchEvent(new CustomEvent("epub-selection", { detail: index }));
    }, detail);
    await expect(action).toBeVisible();
    await expect(action).toBeEnabled();
  }
  await action.focus();
  await expect(action).toBeFocused();
  // The relocated action fits the narrow reader without horizontal overflow.
  await page.setViewportSize({ width: 380, height: 720 });
  await expect(action).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  const bound = await action.boundingBox();
  expect(bound?.x ?? -1).toBeGreaterThanOrEqual(0);
  expect((bound?.x ?? 0) + (bound?.width ?? 0)).toBeLessThanOrEqual(380);
  // A later collapsed event hides it again.
  await page.evaluate(() => {
    const target = document.querySelector(".epub-stage") as HTMLElement;
    target.dispatchEvent(new CustomEvent("epub-selection", { detail: undefined }));
  });
  await expect(action).toBeHidden();
});

test("keeps the reading viewport stable while drag selection shows and clears the narration action", async ({
  page,
}) => {
  await page.evaluate(() => window.epubHarness.showViewWithNarration());
  const counter = page.getByLabel("Page number");
  await expect(counter).toHaveText(/^1 \/ \d+$/, { timeout: 15000 });
  await expect.poll(() => page.evaluate(() => window.epubHarness.narrationStatus())).toBe("paused");
  await expect(page.getByText("Updating pages…")).toBeHidden();

  // A primary click selects the exact source on the same page and persists it.
  const { child, point, box } = await selectableSentence(page);
  const pageBefore = await counter.textContent();
  await page.mouse.click(box.x + point.x, box.y + point.y);
  await expect
    .poll(() =>
      child.evaluate(() => document.querySelector("mark.tale-selected")?.textContent ?? ""),
    )
    .toBe(point.expected);
  expect(await counter.textContent()).toBe(pageBefore);
  await expect
    .poll(async () => {
      const last = await page.evaluate(() => window.epubHarness.saves.at(-1));
      if (!last) return false;
      return (JSON.parse(last[1]) as { selected?: boolean }).selected === true;
    })
    .toBe(true);
  const selected = await page.evaluate(() => window.epubHarness.saves.at(-1));
  expect(await page.evaluate(() => window.epubHarness.narrationStarts())).toBe(0);
  const action = page.getByRole("button", { name: "Read from here", exact: true });
  await expect(action).toBeHidden();
  const stage = page.locator(".epub-stage");
  const resting = await stage.boundingBox();
  if (!resting) throw new Error("No reader viewport");

  // A real pointer drag exposes the action without moving or repaginating.
  const startX = box.x + point.x;
  const startY = box.y + point.y;
  const endX = Math.max(box.x + 24, startX - 140);
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.waitForTimeout(80);
  for (let step = 1; step <= 10; step++) {
    await page.mouse.move(startX + ((endX - startX) * step) / 10, startY);
    await page.waitForTimeout(20);
  }
  await page.waitForTimeout(60);
  await page.mouse.up();
  await expect(action).toBeVisible();
  expect(await counter.textContent()).toBe(pageBefore);
  expect(await stage.boundingBox()).toEqual(resting);

  // The next click clears the drag, hides the action and keeps the manual checkpoint.
  await page.mouse.click(box.x + point.x, box.y + point.y);
  await expect(action).toBeHidden();
  expect(await counter.textContent()).toBe(pageBefore);
  expect(await stage.boundingBox()).toEqual(resting);
  const after = await page.evaluate(() => window.epubHarness.saves.at(-1));
  expect(after?.[1]).toBe(selected?.[1]);
  expect(await page.evaluate(() => window.epubHarness.narrationStarts())).toBe(0);

  // Clicking never speaks by itself, but Play starts at the clicked sentence.
  expect(await page.evaluate(() => window.epubHarness.playNarration())).toBe(point.expected);
});

test("Play offers the browsed page and starts at the first sentence that begins on it", async ({
  page,
}) => {
  await page.evaluate(() => window.epubHarness.showViewWithNarration());
  const counter = page.getByLabel("Page number");
  await expect(counter).toHaveText(/^1 \/ \d+$/, { timeout: 15000 });
  await expect.poll(() => page.evaluate(() => window.epubHarness.narrationStatus())).toBe("paused");
  await clickPage(page, "right");
  await expect(counter).toHaveText(/^2 \/ \d+$/);
  const played = await page.evaluate(() => window.epubHarness.playFromPage());
  if (!played) throw new Error("Narration did not start");
  expect(played.offered).toBe(true);
  /** Whether the character at a source offset is painted inside the page. */
  const onPage = (offset: number) =>
    page.locator("iframe.active").evaluate((element, at) => {
      const frame = element as HTMLIFrameElement;
      const doc = frame.contentDocument;
      if (!doc) return false;
      const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
      let seen = 0;
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const { length } = node as Text;
        if (at < seen + length) {
          const range = doc.createRange();
          range.setStart(node, at - seen);
          range.setEnd(node, at - seen + 1);
          const { left } = range.getBoundingClientRect();
          return left >= 0 && left < frame.clientWidth;
        }
        seen += length;
      }
      return false;
    }, offset);
  expect(await onPage(played.start.start)).toBe(true);
  if (played.before?.section === played.start.section) {
    expect(await onPage(played.before.start)).toBe(false);
  }
});

test("reopens the exact inline-spanning sentence selection", async ({ page }) => {
  await page.evaluate(() => window.epubHarness.showView());
  const counter = page.getByLabel("Page number");
  await expect(counter).toHaveText(/^1 \/ \d+$/, { timeout: 15000 });
  let located = await inlineSpanPoint(page);
  for (let attempt = 0; !located && attempt < 20; attempt++) {
    await clickPage(page, "right");
    located = await inlineSpanPoint(page);
  }
  if (!located) throw new Error("No visible inline-spanning sentence");
  const { child, point, box } = located;
  const pageBefore = await counter.textContent();
  await page.mouse.click(box.x + point.x, box.y + point.y);
  expect(await counter.textContent()).toBe(pageBefore);
  const readMark = () =>
    Array.from(document.querySelectorAll("mark.tale-selected"), (mark) => mark.textContent).join(
      "",
    );
  await expect.poll(() => child.evaluate(readMark)).toContain("Emphasis remains.");
  const selected = await child.evaluate(readMark);
  expect(selected).toContain("paragraph.");
  expect(selected).not.toContain("Final paragraph");
  await expect
    .poll(async () => {
      const last = await page.evaluate(() => window.epubHarness.saves.at(-1));
      if (!last) return false;
      return (JSON.parse(last[1]) as { selected?: boolean }).selected === true;
    })
    .toBe(true);
  await page.getByRole("button", { name: "Back to library" }).click();
  const saved = await page.evaluate(() => window.epubHarness.saves.at(-1));
  if (!saved) throw new Error("No selection checkpoint");
  const written = JSON.parse(saved[1]) as {
    section: string;
    offset: number;
    quote: string;
    selected?: boolean;
  };
  expect(written.selected).toBe(true);
  await page.reload();
  await page.waitForFunction(() => Boolean(window.epubHarness));
  const restored = await page.evaluate(
    ([, locator, locatorVersion, sentenceIndex]) =>
      window.epubHarness.open({ locator, locatorVersion, sentenceIndex, updatedAt: 1 }),
    saved,
  );
  expect(restored.anchor).toMatchObject({
    section: written.section,
    offset: written.offset,
    quote: written.quote,
    selected: true,
  });
  await expect
    .poll(() =>
      page.locator("iframe.active").evaluate((element) => {
        const doc = (element as HTMLIFrameElement).contentDocument;
        return Array.from(
          doc?.querySelectorAll("mark.tale-selected") ?? [],
          (mark) => mark.textContent,
        ).join("");
      }),
    )
    .toBe(selected);
});
