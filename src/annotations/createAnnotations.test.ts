import { describe, expect, it } from "vitest";
import type { Annotation } from "../bindings";
import { type AnnotationGateway, createAnnotations } from "./createAnnotations";

const saved: Annotation = {
  id: 7,
  bookId: 1,
  section: "one",
  start: 0,
  end: 4,
  quote: "Word",
  color: "blue",
  note: "Kept",
  createdAt: 1,
  updatedAt: 1,
};
const passage = { section: "one", start: 5, end: 9, quote: "more" };
const settled = () => new Promise((resolve) => setTimeout(resolve));

function gateway(change: Partial<AnnotationGateway> = {}): AnnotationGateway {
  return {
    list: async () => [saved],
    add: async (bookId, made) => ({ ...saved, ...made, id: 8, bookId }),
    update: async (id, color, note) => ({ ...saved, id, color, note }),
    remove: async () => null,
    ...change,
  };
}

describe("highlights of the open book", () => {
  it("loads, adds, changes and removes through the library", async () => {
    const book = createAnnotations(1, gateway());
    await settled();
    expect(book.items()).toEqual([saved]);

    expect(await book.add(passage, "pink", "New")).toBe(true);
    expect(book.items()[1]).toMatchObject({ id: 8, color: "pink", note: "New", start: 5 });
    expect(book.lastColor()).toBe("pink");

    expect(await book.update(saved, { color: "green" })).toBe(true);
    expect(book.items()[0]).toMatchObject({ id: 7, color: "green", note: "Kept" });
    expect(await book.update(saved, { note: "Edited" })).toBe(true);
    expect(book.items()[0]).toMatchObject({ id: 7, color: "blue", note: "Edited" });

    expect(await book.remove(saved)).toBe(true);
    expect(book.items().map(({ id }) => id)).toEqual([8]);
    expect(book.error()).toBeUndefined();
  });

  it("keeps a highlight made before the saved ones arrive", async () => {
    let arrive: (items: Annotation[]) => void = () => undefined;
    const list = () => new Promise<Annotation[]>((resolve) => (arrive = resolve));
    const book = createAnnotations(1, gateway({ list }));
    await book.add(passage, "yellow");
    arrive([saved]);
    await settled();
    expect(book.items().map(({ id }) => id)).toEqual([7, 8]);
  });

  it("changes nothing on the page when the library refuses, and says why", async () => {
    const refuse = async () => {
      throw { kind: "database", message: "disk full" };
    };
    const book = createAnnotations(1, gateway({ add: refuse, update: refuse, remove: refuse }));
    await settled();
    expect(await book.add(passage, "pink")).toBe(false);
    expect(await book.update(saved, { note: "" })).toBe(false);
    expect(await book.remove(saved)).toBe(false);
    expect(book.items()).toEqual([saved]);
    expect(book.error()).toBe("disk full");
    expect(book.lastColor()).toBe("yellow");
  });
});
