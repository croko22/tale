import { execFileSync } from "node:child_process";
import { expect, test } from "@playwright/test";
import type { sectionText } from "../../src/epub/document";
import type { EpubLayout } from "../../src/epub/layout";
import type { EpubSession, PageState } from "../../src/epub/session";

declare global {
  interface Window {
    readerReflow: {
      layout: EpubLayout;
      session: EpubSession;
      stage: HTMLDivElement;
      claimStage: HTMLDivElement;
      sectionText: typeof sectionText;
      /** Opens the book at a section, counted from the end when negative, and nothing more. */
      openPartly(section: number): Promise<{ layout: EpubLayout; first: PageState }>;
    };
    readerUi: {
      start(): Promise<void>;
      state(): { status: string; index: number; voice: string };
    };
  }
}

test("reflows preserve middle, image, and section-boundary source anchors", async ({ page }) => {
  await page.route("**/reader-reflow-test", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: '<script type="module" src="/tests/reader-reflow-harness.ts"></script>',
    }),
  );
  await page.goto("/reader-reflow-test");
  await page.waitForFunction(() => Boolean(window.readerReflow));
  const result = await page.evaluate(async () => {
    const { layout, stage, sectionText } = window.readerReflow;
    const sources = JSON.stringify(layout.sources());
    const chunks = JSON.stringify(layout.chunks());
    const records = [];
    for (const source of layout.sources()) {
      const chunk = layout.chunks().filter((item) => item.section === source.id)[70];
      layout.showChunk(chunk);
      const anchor = {
        section: source.id,
        offset: chunk.start + 3,
        quote: source.text.slice(chunk.start + 3, chunk.start + 67),
      };
      for (const [width, height, font, theme] of [
        [430, 340, 32, "dark"],
        [740, 500, 12, "light"],
        [510, 380, 22, "sepia"],
        [510, 380, 22, "dark"],
      ] as const) {
        stage.style.width = `${width}px`;
        stage.style.height = `${height}px`;
        const state = await layout.reflow(theme, font, anchor);
        const doc = stage.querySelector<HTMLIFrameElement>("iframe.active")?.contentDocument;
        if (!doc) throw new Error("The active EPUB section is missing");
        records.push({
          anchor: state.anchor,
          expected: anchor,
          marked: "",
          spoken: source.text.slice(chunk.start, chunk.end),
          sameText: sectionText(doc) === source.text,
          valid: state.page >= 1 && state.page <= state.total,
        });
      }
      for (const boundary of [
        { section: source.id, offset: 0, quote: "", image: 0 },
        { section: source.id, offset: source.text.length - 1, quote: source.text.slice(-1) },
      ]) {
        const state = await layout.reflow("light", 18, boundary);
        const doc = stage.querySelector<HTMLIFrameElement>("iframe.active")?.contentDocument;
        if (!doc) throw new Error("The active boundary section is missing");
        records.push({
          anchor: state.anchor,
          expected: boundary,
          sameText: sectionText(doc) === source.text,
          valid: state.page >= 1 && state.page <= state.total,
        });
      }
    }
    return {
      records,
      sourcesStable: JSON.stringify(layout.sources()) === sources,
      chunksStable: JSON.stringify(layout.chunks()) === chunks,
    };
  });
  expect(result.sourcesStable).toBe(true);
  expect(result.chunksStable).toBe(true);
  for (const record of result.records) {
    expect(record.anchor).toEqual(record.expected);
    expect(record.valid).toBe(true);
    expect(record.sameText).toBe(true);
  }
});

test("the narration claim survives session repagination", async ({ page }) => {
  await page.route("**/reader-reflow-test", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: '<script type="module" src="/tests/reader-reflow-harness.ts"></script>',
    }),
  );
  await page.goto("/reader-reflow-test");
  await page.waitForFunction(() => Boolean(window.readerReflow));
  const result = await page.evaluate(async () => {
    const { session, claimStage, sectionText } = window.readerReflow;
    const source = session.chunks()[0]?.section;
    const chunk = session.chunks().filter((item) => item.section === source)[70];
    const records = [];
    await session.followNarration(chunk);
    for (const [width, height, font, theme] of [
      [430, 340, 32, "dark"],
      [740, 500, 12, "light"],
      [510, 380, 22, "sepia"],
    ] as const) {
      claimStage.style.width = `${width}px`;
      claimStage.style.height = `${height}px`;
      await session.requestReflow(() => ({ theme, font }));
      const doc = claimStage.querySelector<HTMLIFrameElement>("iframe.active")?.contentDocument;
      if (!doc) throw new Error("The active claimed section is missing");
      const state = session.snapshot();
      records.push({
        anchor: state?.anchor,
        expected: { section: chunk.section, offset: chunk.start },
        marked: Array.from(doc.querySelectorAll("mark.tale-speaking"))
          .map((mark) => mark.textContent)
          .join(""),
        spoken: chunk.text,
        text: sectionText(doc),
      });
    }
    return records;
  });
  for (const record of result) {
    expect(record.marked).toBe(record.spoken);
    expect(record.text).toContain(record.spoken);
    expect(record.anchor).toMatchObject(record.expected);
  }
});

test("the spoken sentence looks different from the saved selection", async ({ page }) => {
  await page.route("**/reader-reflow-test", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: '<script type="module" src="/tests/reader-reflow-harness.ts"></script>',
    }),
  );
  await page.goto("/reader-reflow-test");
  await page.waitForFunction(() => Boolean(window.readerReflow));
  const marks = await page.evaluate(() => {
    const { layout, stage } = window.readerReflow;
    const [first, second] = layout.chunks();
    layout.restore({ section: first.section, offset: first.start, quote: "", selected: true });
    layout.showChunk(second);
    const doc = stage.querySelector<HTMLIFrameElement>("iframe.active")?.contentDocument;
    if (!doc) throw new Error("The active EPUB section is missing");
    const read = (selector: string) => {
      const mark = doc.querySelector(selector);
      if (!mark) throw new Error(`Missing ${selector}`);
      const style = getComputedStyle(mark);
      return { fill: style.backgroundColor, line: style.textDecorationLine };
    };
    return { speaking: read("mark.tale-speaking"), selected: read("mark.tale-selected") };
  });
  expect(marks.speaking.fill).not.toBe("rgba(0, 0, 0, 0)");
  expect(marks.speaking.line).toBe("none");
  expect(marks.selected).toEqual({ fill: "rgba(0, 0, 0, 0)", line: "underline" });
});

test("turning past either end answers at once while the rest of the book loads", async ({
  page,
}) => {
  await page.route("**/reader-reflow-test", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: '<script type="module" src="/tests/reader-reflow-harness.ts"></script>',
    }),
  );
  await page.goto("/reader-reflow-test");
  await page.waitForFunction(() => Boolean(window.readerReflow));
  const ends = await page.evaluate(async () => {
    const { openPartly } = window.readerReflow;
    const results = [];
    for (const [at, delta] of [
      [0, -1],
      [-1, 1],
    ]) {
      const { layout, first } = await openPartly(at);
      const rest = layout.finish();
      let state = first;
      // Walk to the end of the one loaded section first.
      for (let step = 0; step < first.total; step += 1) {
        const turned = layout.turn(delta);
        if (turned instanceof Promise) {
          results.push("waits");
          break;
        }
        state = turned;
      }
      results.push(delta < 0 ? state.page === 1 : state.page === state.total);
      await rest;
      await layout.destroy();
    }
    return results;
  });
  expect(ends).toEqual([true, true]);
});

test.beforeEach(async ({ page }) => {
  const bytes = execFileSync("python3", ["tests/epub_fixture.py"]);
  await page.route("**/fixture.epub", (route) =>
    route.fulfill({ contentType: "application/epub+zip", body: bytes }),
  );
  await page.route("**/reader-ui-test", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: '<!doctype html><html><body><script type="module" src="/tests/reader-ui-harness.tsx"></script></body></html>',
    }),
  );
  await page.goto("/reader-ui-test");
  await expect(page.locator("iframe.active")).toBeVisible();
  await expect(page.getByText("Opening and paginating the EPUB…")).toBeHidden();
  // Narration takes the book over once every section behind the first page loaded.
  await expect(page.getByRole("button", { name: "Play narration" })).toBeEnabled();
});

for (const theme of ["Light", "Sepia", "Dark"]) {
  test(`${theme} reader page and text share the surrounding theme palette`, async ({ page }) => {
    await page.getByRole("button", { name: "Appearance" }).click();
    await page.getByRole("button", { name: `${theme} theme` }).click();
    await expect(page.getByText("Updating pages…")).toBeHidden();
    const palette = await page.locator(".workspace").evaluate((workspace) => {
      const probe = document.createElement("span");
      probe.style.backgroundColor = "var(--canvas)";
      probe.style.color = "var(--prose)";
      workspace.append(probe);
      const style = getComputedStyle(probe);
      const values = { background: style.backgroundColor, text: style.color };
      probe.remove();
      return values;
    });
    await expect
      .poll(() =>
        page
          .frameLocator("iframe.active")
          .locator("body")
          .evaluate((body) => {
            const view = body.ownerDocument.defaultView;
            if (!view) throw new Error("The reader frame is unavailable");
            return {
              background: view.getComputedStyle(body.ownerDocument.documentElement).backgroundColor,
              text: view.getComputedStyle(body.querySelector("p") ?? body).color,
            };
          }),
      )
      .toEqual(palette);
    expect(
      await page
        .locator(".epub-reader")
        .evaluate((reader) => getComputedStyle(reader).backgroundColor),
    ).toBe(palette.background);
    await page.screenshot({ path: `/tmp/opencode/reader-theme-${theme.toLowerCase()}.png` });
  });
}

test("book-frame interaction dismisses the appearance popover", async ({ page }) => {
  await page.getByRole("button", { name: "Appearance" }).click();
  const panel = page.getByRole("dialog", { name: "Appearance" });
  await expect(panel).toBeVisible();
  await page.frameLocator("iframe.active").locator("p").first().click();
  await expect(panel).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Appearance" })).toHaveAttribute(
    "aria-expanded",
    "false",
  );
});

test("wide reader margins turn pages without widening the book", async ({ page }) => {
  const counter = page.getByLabel("Page number");
  await expect(counter).toHaveText(/^1 \/ \d+$/);
  const narrow = (await counter.textContent()) ?? "";
  await page.setViewportSize({ width: 1440, height: 900 });
  const stage = page.locator(".epub-stage");
  await expect(stage).toHaveCSS("width", "760px");
  // The stage resizes before the reader observes it, so only the new total
  // proves that the repagination ran and its controls are settled.
  await expect(counter).not.toHaveText(narrow);
  await expect(page.getByText("Updating pages…")).toBeHidden();
  const bounds = await stage.boundingBox();
  if (!bounds) throw new Error("The EPUB stage is not visible");

  await expect(counter).toHaveText(/^1 \/ \d+$/);
  await page.mouse.click(bounds.x + bounds.width + 64, bounds.y + bounds.height / 2);
  await expect(counter).toHaveText(/^2 \/ \d+$/);
  await page.mouse.click(bounds.x - 64, bounds.y + bounds.height / 2);
  await expect(counter).toHaveText(/^1 \/ \d+$/);

  await page.getByRole("button", { name: "Appearance" }).click();
  await expect(page.getByRole("dialog", { name: "Appearance" })).toBeVisible();
  await expect(counter).toHaveText(/^1 \/ \d+$/);
});

test("a margin turn taken before repagination is saved and stays visible", async ({ page }) => {
  // Holds resize notifications to put the click deterministically between the
  // viewport resize and the repagination it causes.
  await page.addInitScript(() => {
    const Native = window.ResizeObserver;
    const gate = { hold: false, held: [] as (() => void)[] };
    Object.assign(window, { resizeGate: gate });
    window.ResizeObserver = class extends Native {
      constructor(callback: ResizeObserverCallback) {
        super((entries, observer) => {
          if (gate.hold) gate.held.push(() => callback(entries, observer));
          else callback(entries, observer);
        });
      }
    };
  });
  await page.reload();
  // The number shows once the whole book is open and its first place is saved.
  const counter = page.getByLabel("Page number");
  await expect(counter).toHaveText(/^1 \/ \d+$/);
  await page.evaluate(() => {
    const host = window as unknown as {
      __TAURI_INTERNALS__: { invoke(command: string, args?: unknown): Promise<unknown> };
      saved: string[];
    };
    const invoke = host.__TAURI_INTERNALS__.invoke;
    host.saved = [];
    host.__TAURI_INTERNALS__.invoke = (command, args) => {
      if (command === "set_book_progress") host.saved.push((args as { locator: string }).locator);
      return invoke(command, args);
    };
  });
  const saved = () =>
    page.evaluate(() =>
      (window as unknown as { saved: string[] }).saved.map(
        (locator) => JSON.parse(locator) as { offset: number },
      ),
    );
  // Go deep enough that the place cannot fall on the first repaginated page.
  for (const number of [2, 3, 4, 5]) {
    await page.getByRole("button", { name: "Turn page from right margin" }).click();
    await expect(counter).toHaveText(new RegExp(`^${number} /`));
  }

  await page.evaluate(() => {
    (window as unknown as { resizeGate: { hold: boolean } }).resizeGate.hold = true;
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as unknown as { resizeGate: { held: unknown[] } }).resizeGate.held.length,
      ),
    )
    .toBeGreaterThan(0);
  const bounds = await page.locator(".epub-stage").boundingBox();
  if (!bounds) throw new Error("The EPUB stage is not visible");
  await page.mouse.click(bounds.x + bounds.width + 64, bounds.y + bounds.height / 2);
  await expect(counter).toHaveText(/^6 \/ \d+$/);
  const turned = (await counter.textContent()) ?? "";
  await expect.poll(async () => (await saved()).length).toBe(5);
  const writes = await saved();
  const place = writes[4];

  await page.evaluate(() => {
    const gate = (window as unknown as { resizeGate: { hold: boolean; held: (() => void)[] } })
      .resizeGate;
    gate.hold = false;
    for (const deliver of gate.held.splice(0)) deliver();
  });
  await expect(counter).not.toHaveText(turned);
  await expect(page.getByText("Updating pages…")).toBeHidden();
  // Repagination renumbers the pages but keeps the saved anchor on screen.
  await expect(counter).not.toHaveText(/^1 \//);
  expect(await saved()).toEqual(writes);
  const visible = await page
    .frameLocator("iframe.active")
    .locator("body")
    .evaluate((body, offset) => {
      const doc = body.ownerDocument;
      const walker = doc.createTreeWalker(body, NodeFilter.SHOW_TEXT);
      let start = 0;
      for (let node = walker.nextNode() as Text | null; node; ) {
        if (offset < start + node.length) {
          const range = doc.createRange();
          range.setStart(node, offset - start);
          range.setEnd(node, offset - start + 1);
          const { left, right } = range.getBoundingClientRect();
          return left >= 0 && right <= (doc.defaultView?.innerWidth ?? 0);
        }
        start += node.length;
        node = walker.nextNode() as Text | null;
      }
      return false;
    }, place.offset);
  expect(visible).toBe(true);
});

test("sidebar reflows preserve narration and align the dock with the workspace", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.evaluate(() => window.readerUi.start());
  await expect(page.getByText("Playing", { exact: true })).toBeVisible();
  const before = await page.evaluate(() => window.readerUi.state());
  const speaking = page.frameLocator("iframe.active").locator("mark.tale-speaking");
  await expect(speaking.first()).toBeVisible();
  const spokenText = await speaking.allTextContents();
  await page.getByRole("button", { name: "Collapse sidebar" }).click();
  await expect(page.locator(".sidebar")).toHaveAttribute("data-collapsed", "true");
  await expect
    .poll(async () => {
      const sidebar = await page.locator(".sidebar").boundingBox();
      return Math.round(sidebar?.width ?? 0);
    })
    .toBe(64);
  const workspace = await page.locator(".workspace").boundingBox();
  const dock = await page.getByRole("navigation", { name: "Narration", exact: true }).boundingBox();
  const viewport = await page.locator(".epub-stage").boundingBox();
  const controls = await page.getByRole("group", { name: "Playback controls" }).boundingBox();
  expect(workspace).not.toBeNull();
  expect(dock).not.toBeNull();
  expect(viewport).not.toBeNull();
  expect(controls).not.toBeNull();
  if (!workspace || !dock || !viewport || !controls) throw new Error("Missing reader layout");
  expect(Math.abs(dock.x - workspace.x)).toBeLessThan(2);
  expect(Math.abs(controls.x + controls.width / 2 - (dock.x + dock.width / 2))).toBeLessThan(2);
  expect(viewport.y + viewport.height).toBeLessThanOrEqual(dock.y);
  expect(await page.evaluate(() => window.readerUi.state())).toEqual(before);
  expect(await speaking.allTextContents()).toEqual(spokenText);
  await page.getByRole("button", { name: "Expand sidebar" }).click();
  await expect(page.locator(".sidebar")).toHaveAttribute("data-collapsed", "false");
  for (const width of [600, 900, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
      .toBe(true);
    const button = page.getByRole("button", { name: "Pause narration" });
    const box = await button.boundingBox();
    expect(box?.width).toBeGreaterThanOrEqual(44);
    expect(box?.height).toBeGreaterThanOrEqual(44);
    const stage = await page.locator(".epub-stage").boundingBox();
    const player = await page.locator(".narration-bar").boundingBox();
    if (!stage || !player) throw new Error("Missing resized reader");
    expect(stage.y + stage.height).toBeLessThanOrEqual(player.y);
  }
  await expect(page.getByText("Made for listening.")).toHaveCount(0);
  await expect(page.getByText("Audio engines coming next")).toHaveCount(0);
});

test("appearance and voices work with dark theme and contain modal focus", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 800 });
  await expect(page.getByRole("slider", { name: "Text size" })).toHaveCount(0);
  await page.getByRole("button", { name: "Appearance" }).click();
  await page.getByRole("button", { name: "Dark theme" }).click();
  await expect(page.locator(".workspace")).toHaveCSS("background-color", "rgb(21, 23, 21)");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Appearance" })).toBeFocused();
  const voices = page.getByRole("button", { name: "Voices", exact: true });
  await voices.click();
  const dialog = page.getByRole("dialog", { name: "Listening voices" });
  await expect(dialog).toBeVisible();
  await expect(page.getByRole("button", { name: "Close voice settings" })).toBeFocused();
  const modalBox = await dialog.boundingBox();
  const closeBox = await page.getByRole("button", { name: "Close voice settings" }).boundingBox();
  if (!modalBox || !closeBox) throw new Error("Missing voice dialog chrome");
  expect(modalBox.x + modalBox.width - closeBox.x - closeBox.width).toBeLessThan(24);
  expect(await dialog.evaluate((element) => getComputedStyle(element).backgroundColor)).not.toBe(
    "rgb(250, 249, 246)",
  );
  for (let index = 0; index < 10; index++) {
    await page.keyboard.press("Tab");
    expect(await dialog.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  }
  await page.getByRole("button", { name: "Use Spanish" }).click();
  await expect(page.getByRole("button", { name: "Use Spanish" })).toBeDisabled();
  // The voice in use leads the list, then favorites, then the rest.
  await page.getByRole("button", { name: "Add Ben to favorites" }).click();
  await expect(page.getByRole("button", { name: "Remove Ben from favorites" })).toBeFocused();
  await expect(dialog.getByRole("heading", { level: 3 })).toHaveText([
    /Spanish/,
    /Many voices/,
    /English/,
  ]);
  await page.screenshot({ path: "/tmp/opencode/reader-ui-dark.png" });
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(voices).toBeFocused();
  await page.getByRole("button", { name: "Collapse sidebar" }).click();
  await page.setViewportSize({ width: 600, height: 800 });
  await expect
    .poll(async () => Math.round((await page.locator(".sidebar").boundingBox())?.width ?? 0))
    .toBe(64);
  await expect(page.getByText("Updating pages…")).toBeHidden();
  await page.screenshot({ path: "/tmp/opencode/reader-ui-narrow.png" });
});
