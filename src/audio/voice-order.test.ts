import { describe, expect, it } from "vitest";
import { orderSpeakers, orderVoices } from "./voice-order";

const speaker = (id: string, name: string) => ({ id, name, language: "en-US" });
const offer = (id: string, name: string, speakers: ReturnType<typeof speaker>[] = []) => ({
  id,
  name,
  language: "en-US",
  download_size: 0,
  installed: true,
  license: "Test",
  license_url: "https://example.invalid",
  speakers,
});

const names = (items: { name: string }[]) => items.map((item) => item.name);

describe("voice order", () => {
  const offers = [
    offer("english", "English"),
    offer("bundle", "Bundle", [
      speaker("bundle:one", "One"),
      speaker("bundle:two", "Two"),
      speaker("bundle:three", "Three"),
    ]),
    offer("spanish", "Spanish"),
    offer("french", "French"),
  ];

  it("puts the offer with the active voice first and keeps catalog order for the rest", () => {
    const ordered = orderVoices(offers, "spanish", []);
    expect(names(ordered)).toEqual(["Spanish", "English", "Bundle", "French"]);
  });

  it("puts an offer containing the active speaker first", () => {
    const ordered = orderVoices(offers, "bundle:two", []);
    expect(names(ordered)).toEqual(["Bundle", "English", "Spanish", "French"]);
  });

  it("puts favorite offers and offers with favorite speakers next in catalog order", () => {
    const ordered = orderVoices(offers, undefined, ["french", "bundle:three"]);
    expect(names(ordered)).toEqual(["Bundle", "French", "English", "Spanish"]);
  });

  it("orders active first, then favorites, then the rest", () => {
    const ordered = orderVoices(offers, "spanish", ["french", "english"]);
    expect(names(ordered)).toEqual(["Spanish", "English", "French", "Bundle"]);
  });

  it("sorts the same offer objects without copying or mutating the catalog", () => {
    const before = [...offers];
    const ordered = orderVoices(offers, "spanish", ["french"]);
    expect(ordered[0]).toBe(offers[2]);
    expect(ordered[1]).toBe(offers[3]);
    expect(ordered.every((entry) => offers.includes(entry))).toBe(true);
    expect(offers).toEqual(before);
  });

  it("orders bundle speakers active first, then favorites, then the rest", () => {
    const speakers = offers[1].speakers;
    const ordered = orderSpeakers(speakers, "bundle:three", ["bundle:one"]);
    expect(names(ordered)).toEqual(["Three", "One", "Two"]);
    expect(ordered[0]).toBe(speakers[2]);
    expect(ordered[1]).toBe(speakers[0]);
  });

  it("orders favorite speakers ahead of the rest when no speaker is active", () => {
    const speakers = offers[1].speakers;
    expect(names(orderSpeakers(speakers, undefined, ["bundle:two"]))).toEqual([
      "Two",
      "One",
      "Three",
    ]);
  });
});
