import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRoot } from "solid-js";
import { describe, expect, it } from "vitest";
import { createReader, type Reader, type ReaderGateway } from "../reader";
import {
  GALLERY_FIXTURE_MARKER,
  GALLERY_FIXTURE_TITLE,
  type GalleryFixture,
  type GalleryFixtureState,
  galleryFixtures,
} from "./gallery-fixtures";

function withReader<T>(gateway: ReaderGateway, run: (reader: Reader) => Promise<T>) {
  return createRoot((dispose) => run(createReader(gateway)).finally(() => dispose()));
}

function fixture(state: GalleryFixtureState): GalleryFixture {
  const found = galleryFixtures().find((candidate) => candidate.state === state);
  if (!found) throw new Error(`Missing gallery fixture: ${state}`);
  return found;
}

describe("gallery fixtures", () => {
  it("exposes one deterministic fixture per reader state", () => {
    const fixtures = galleryFixtures();
    expect(fixtures.map((entry) => entry.state)).toEqual([
      "loading",
      "ready",
      "selected",
      "chapter-last",
      "error",
    ]);
    for (const entry of fixtures) {
      expect(entry.book.contentHash).toBe(GALLERY_FIXTURE_MARKER);
      expect(entry.book.title).toBe(GALLERY_FIXTURE_TITLE);
    }
  });

  it("hands out fresh fixture objects on every call", () => {
    const first = galleryFixtures()[0];
    const second = galleryFixtures()[0];
    expect(first).not.toBe(second);
    expect(first?.book).not.toBe(second?.book);
  });

  it("keeps the loading fixture in its loading state", () => {
    const entry = fixture("loading");
    return withReader(entry.gateway, async (reader) => {
      void reader.open(entry.book);
      await Promise.resolve();
      expect(reader.status()).toBe("loading");
      expect(reader.book()?.id).toBe(entry.book.id);
    });
  });

  it("opens the ready fixture at the first sentence", () => {
    const entry = fixture("ready");
    return withReader(entry.gateway, async (reader) => {
      await reader.open(entry.book);
      expect(reader.status()).toBe("ready");
      expect(reader.totalSentences()).toBe(12);
      expect(reader.sentenceIndex()).toBe(0);
      expect(reader.chapterIndex()).toBe(0);
      expect(reader.chapterStart()).toBe(0);
      expect(reader.chapterSentenceOffset()).toBe(0);
    });
  });

  it("opens the selected fixture on a mid-chapter sentence", () => {
    const entry = fixture("selected");
    return withReader(entry.gateway, async (reader) => {
      await reader.open(entry.book);
      expect(reader.status()).toBe("ready");
      expect(reader.sentenceIndex()).toBe(5);
      expect(reader.chapterIndex()).toBe(1);
      expect(reader.chapterStart()).toBe(4);
      expect(reader.chapterSentenceOffset()).toBe(1);
    });
  });

  it("opens the chapter-last fixture on the final sentence", () => {
    const entry = fixture("chapter-last");
    return withReader(entry.gateway, async (reader) => {
      await reader.open(entry.book);
      expect(reader.sentenceIndex()).toBe(11);
      expect(reader.chapterIndex()).toBe(2);
      expect(reader.chapterStart()).toBe(8);
      expect(reader.chapterSentenceOffset()).toBe(3);
    });
  });

  it("surfaces the error fixture without leaving the reader stuck", () => {
    const entry = fixture("error");
    return withReader(entry.gateway, async (reader) => {
      await expect(entry.gateway.readBook(entry.book.id, null)).rejects.toEqual({
        kind: "document",
        message: "The fixture document is unavailable.",
      });
      await reader.open(entry.book);
      expect(reader.status()).toBe("error");
      expect(reader.error()).toContain("fixture document is unavailable");
      expect(reader.book()?.id).toBe(entry.book.id);
      await reader.close();
      expect(reader.status()).toBe("closed");
    });
  });

  it("resets to the fixture state after close and reopen", () => {
    const entry = fixture("selected");
    return withReader(entry.gateway, async (reader) => {
      await reader.open(entry.book);
      reader.selectSentence(0);
      expect(reader.sentenceIndex()).toBe(0);
      await reader.close();
      await reader.open(entry.book);
      expect(reader.sentenceIndex()).toBe(5);
      expect(reader.status()).toBe("ready");
    });
  });

  describe("dev module isolation", () => {
    it("keeps dev modules free of Tauri runtime imports", () => {
      const devDirectory = dirname(fileURLToPath(import.meta.url));
      const sources = readdirSync(devDirectory).filter((name) => /\.(ts|tsx)$/.test(name));
      const tauriPackage = ["@tauri", "apps"].join("-");
      expect(sources.length).toBeGreaterThan(0);

      for (const name of sources) {
        const source = readFileSync(resolve(devDirectory, name), "utf8");
        expect(source.includes(tauriPackage), name).toBe(false);
        for (const line of source.split("\n")) {
          if (/from "(\.\.?\/)+bindings"/.test(line)) {
            expect(line, `${name}: ${line}`).toMatch(/import type/);
          }
        }
      }
    });
  });
});
