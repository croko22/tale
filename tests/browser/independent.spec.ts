import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";

async function prepare(page: Page, kind: string) {
  const bytes = execFileSync("python3", ["tests/independent_fixture.py", kind]);
  const policy = JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8")).app.security.devCsp;
  await page.route("**/fixture.epub", (route) =>
    route.fulfill({ contentType: "application/epub+zip", body: bytes }),
  );
  await page.route("**/epub-test", (route) =>
    route.fulfill({
      contentType: "text/html",
      headers: {
        "Content-Security-Policy": Object.entries(policy)
          .map(([key, value]) => `${key} ${value}`)
          .join("; "),
      },
      body: '<!doctype html><html><body><script type="module" src="/tests/epub-harness.tsx"></script></body></html>',
    }),
  );
  await page.goto("/epub-test");
  await page.waitForFunction(() => Boolean(window.epubHarness));
}

test("S6 appearance overrides publisher important selectors and emphasized text sizes", async ({
  page,
}) => {
  await prepare(page, "appearance");
  await page.evaluate(() => window.epubHarness.open());
  const actual = await page
    .frameLocator("iframe.active")
    .locator("p")
    .evaluate((paragraph) => {
      const emphasis = paragraph.querySelector("em");
      const view = paragraph.ownerDocument.defaultView;
      if (!emphasis || !view) throw new Error("Fixture content missing");
      return {
        paragraphSize: view.getComputedStyle(paragraph).fontSize,
        paragraphColor: view.getComputedStyle(paragraph).color,
        emSize: view.getComputedStyle(emphasis).fontSize,
        emColor: view.getComputedStyle(emphasis).color,
      };
    });
  expect(actual).toEqual({
    paragraphSize: "18px",
    paragraphColor: "rgb(41, 39, 33)",
    emSize: "18px",
    emColor: "rgb(41, 39, 33)",
  });
  await page.evaluate(() => window.epubHarness.reflow(26));
  const changed = await page
    .frameLocator("iframe.active")
    .locator("p")
    .evaluate((paragraph) => {
      const emphasis = paragraph.querySelector("em");
      const view = paragraph.ownerDocument.defaultView;
      if (!emphasis || !view) throw new Error("Fixture content missing");
      return {
        size: view.getComputedStyle(paragraph).fontSize,
        color: view.getComputedStyle(paragraph).color,
        emphasis: view.getComputedStyle(emphasis).fontSize,
        italic: view.getComputedStyle(emphasis).fontStyle,
      };
    });
  expect(changed).toEqual({
    size: "26px",
    color: "rgb(222, 222, 213)",
    emphasis: "26px",
    italic: "italic",
  });
});

for (const kind of ["svg-cover", "svg-spine"]) {
  test(`S2 S3 image-only SVG cover is readable and traversable (${kind})`, async ({ page }) => {
    await prepare(page, kind);
    const result = await page.evaluate(async () => {
      try {
        return { state: await window.epubHarness.open() };
      } catch (error) {
        return { error: String(error) };
      }
    });
    expect(result).toHaveProperty("state");
    const restored = await page.evaluate(async () => {
      const h = window.epubHarness,
        saved = h.saves.at(-1);
      if (!saved) throw new Error("No SVG checkpoint");
      const next = await h.turn(1);
      await h.close();
      const cover = await h.open({
        locator: saved[1],
        locatorVersion: saved[2],
        sentenceIndex: saved[3],
        updatedAt: 1,
      });
      return {
        nextChapter: next.chapter,
        restoredChapter: cover.chapter,
        image: cover.anchor.image,
      };
    });
    expect(restored).toEqual({ nextChapter: 1, restoredChapter: 0, image: 0 });
  });
}

for (const kind of ["fixed", "section-fixed"]) {
  test(`S2 explicitly rejects ${kind} layout without saves`, async ({ page }) => {
    await prepare(page, kind);
    const result = await page.evaluate(async () => {
      try {
        await window.epubHarness.open();
        return { error: null, saves: window.epubHarness.saves.length };
      } catch (error) {
        await window.epubHarness.close();
        return { error: String(error), saves: window.epubHarness.saves.length };
      }
    });
    expect(result).toEqual({ error: "Error: Fixed-layout EPUBs are not supported yet.", saves: 0 });
  });
}

test("S4 S5 malformed exact restores remain unchanged including close", async ({ page }) => {
  await prepare(page, "plain");
  const result = await page.evaluate(async () => {
    const results = [];
    for (const locator of [
      "{",
      JSON.stringify({
        kind: "epub-text",
        hash: "fixture-hash",
        section: "one.xhtml",
        offset: 999999,
        quote: "no",
      }),
      JSON.stringify({
        kind: "epub-text",
        hash: "other-hash",
        section: "one.xhtml",
        offset: 0,
        quote: "Original heading",
      }),
    ]) {
      try {
        await window.epubHarness.open({
          locator,
          locatorVersion: 2,
          sentenceIndex: 0,
          updatedAt: 1,
        });
        results.push("ACCEPTED");
      } catch (error) {
        results.push(String(error));
      }
      await window.epubHarness.close();
    }
    return { results, saves: window.epubHarness.saves.length };
  });
  expect(result).toEqual({
    results: Array(3).fill(
      "Error: The exact saved reading position could not be restored. Your saved place has been preserved.",
    ),
    saves: 0,
  });
});

test("security invariant: no book scripts, IPC, external CSS/image/font/frame escapes", async ({
  page,
}) => {
  await prepare(page, "security");
  const escaped: string[] = [],
    denied: string[] = [];
  await page.route("https://escape.invalid/**", (route) => {
    escaped.push(route.request().url());
    return route.abort();
  });
  page.on("requestfailed", (request) => {
    if (request.url().includes("escape.invalid")) denied.push(request.failure()?.errorText ?? "");
  });
  await page.evaluate(() => {
    Object.assign(window, {
      __TAURI_INTERNALS__: {
        invoke: () => {
          Object.assign(window, { bookScriptRan: true });
        },
      },
    });
    return window.epubHarness.open();
  });
  const actual = await page.evaluate(() => {
    const frame = document.querySelector<HTMLIFrameElement>("iframe.active");
    if (!frame?.contentDocument) throw new Error("Missing source document");
    return {
      ran: "bookScriptRan" in window,
      forbidden: frame.contentDocument.querySelectorAll("script,iframe,form,button,[onerror]")
        .length,
    };
  });
  expect(actual).toEqual({ ran: false, forbidden: 0 });
  expect(escaped).toEqual([]);
  expect(denied.length).toBeGreaterThan(0);
  expect(denied.every((reason) => /csp/i.test(reason))).toBe(true);
});

test("S4 last displayed source wins delayed saves, resize and close", async ({ page }) => {
  await prepare(page, "plain");
  const result = await page.evaluate(async () => {
    const { EpubSession } = await import("/src/epub/session.ts");
    const { EpubLayout } = await import("/src/epub/layout.ts");
    const bytes = Array.from(new Uint8Array(await (await fetch("/fixture.epub")).arrayBuffer()));
    const stage = document.createElement("div");
    stage.style.cssText = "width:600px;height:500px";
    document.body.append(stage);
    const saved: string[] = [],
      events: string[] = [];
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let hold = false;
    const session = new EpubSession(
      {
        read: async () => bytes,
        save: async (_id: number, locator: string) => {
          if (hold) {
            hold = false;
            await gate;
          }
          saved.push(locator);
          events.push("save");
        },
        flush: async () => {
          events.push("flush");
        },
      },
      () => new EpubLayout(stage),
    );
    await session.open(
      {
        id: 1,
        contentHash: "own",
        format: "epub",
        path: "fixture.epub",
        title: "Own",
        author: null,
        coverPath: null,
        favorite: false,
        status: "reading",
        addedAt: 1,
        updatedAt: 1,
        available: true,
        progress: null,
      },
      "light",
      18,
    );
    hold = true;
    const first = session.turn(1);
    await Promise.resolve();
    await Promise.resolve();
    stage.style.width = "470px";
    await session.reflow("dark", 24);
    const second = session.turn(1),
      anchor = session.snapshot()?.anchor;
    const closing = session.close();
    release();
    await Promise.all([first, second, closing]);
    const last = saved.at(-1);
    if (!last) throw new Error("No saved checkpoint");
    return { anchor, last: JSON.parse(last), events };
  });
  expect(result.last).toMatchObject(result.anchor);
  expect(result.events.at(-1)).toBe("flush");
});

test("S2 S3 S4 source structure, whole-book traversal, and visible exact resume after reflow", async ({
  page,
}) => {
  await prepare(page, "plain");
  const initial = await page.evaluate(() => window.epubHarness.open());
  const frame = page.frameLocator("iframe.active");
  await expect(frame.locator("h1")).toHaveText("Original heading");
  await expect(frame.locator("p")).toHaveCount(1);
  await expect(frame.locator("em")).toHaveText("Emphasized text.");
  expect(await frame.locator("img").evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(
    120,
  );
  const before = await page.evaluate(() => window.epubHarness.turn(1));
  const changed = await page.evaluate(() => window.epubHarness.reflow(26));
  expect(changed.anchor).toEqual(before.anchor);
  expect(changed.total).toBeGreaterThan(initial.total);
  const restored = await page.evaluate(async () => {
    const h = window.epubHarness,
      saved = h.saves.at(-1);
    if (!saved) throw new Error("No checkpoint");
    await h.close();
    return h.open({
      locator: saved[1],
      locatorVersion: saved[2],
      sentenceIndex: saved[3],
      updatedAt: 1,
    });
  });
  expect(restored.anchor).toEqual(before.anchor);
  const visible = await page.evaluate(() => {
    const anchor = window.epubHarness.current().anchor,
      element = document.querySelector<HTMLIFrameElement>("iframe.active"),
      doc = element?.contentDocument;
    if (!doc || !element) throw new Error("Missing source document");
    const walker = doc.createTreeWalker(doc.body, 4);
    let node = walker.nextNode(),
      offset = 0;
    while (node) {
      if (!node.parentElement?.closest("style,script,noscript")) {
        if (anchor.offset < offset + (node.textContent?.length ?? 0)) {
          const range = doc.createRange();
          range.setStart(node, anchor.offset - offset);
          range.setEnd(node, anchor.offset - offset + 1);
          const box = range.getBoundingClientRect();
          return (
            box.left >= 0 &&
            box.left < element.clientWidth &&
            box.top >= 0 &&
            box.top < element.clientHeight
          );
        }
        offset += node.textContent?.length ?? 0;
      }
      node = walker.nextNode();
    }
    return false;
  });
  expect(visible).toBe(true);
  const final = await page.evaluate(async () => {
    const h = window.epubHarness;
    let state = h.current(),
      count = 0;
    while (state.page < state.total) {
      const previous = state.page;
      state = await h.turn(1);
      if (state.page !== previous + 1) throw new Error("Noncontiguous pages");
      count++;
    }
    return { chapter: state.chapter, page: state.page, total: state.total, count };
  });
  expect(final.chapter).toBe(1);
  expect(final.page).toBe(final.total);
});
