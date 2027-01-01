/// <reference types="node" />
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Contrast check for the whole interface, in every theme.
 *
 * The stylesheets only use colour roles, so the pairs below are the combinations the
 * components paint: each text role over each surface it appears on. Translucent marks
 * are composited over their surface first. It is a bounded check over these pairs, not
 * a claim of full WCAG conformance.
 */

const here = dirname(fileURLToPath(import.meta.url));
const tokensCss = readFileSync(resolve(here, "styles/tokens.css"), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);

const THEMES = ["dark", "light", "sepia"] as const;

function rolesOf(theme: (typeof THEMES)[number]): Map<string, string> {
  const body = tokensCss.split(`[data-theme="${theme}"] {`)[1]?.split("}")[0] ?? "";
  return new Map(
    [...body.matchAll(/--([\w-]+)\s*:\s*([^;]+);/g)].map((match) => [
      match[1] ?? "",
      (match[2] ?? "").trim(),
    ]),
  );
}

interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

function parseColor(value: string): Rgba | null {
  const input = value.trim().toLowerCase();
  if (input === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
  const eight = /^#([0-9a-f]{8})$/.exec(input);
  if (eight !== null) {
    const digits = eight[1] ?? "";
    return {
      r: parseInt(digits.slice(0, 2), 16),
      g: parseInt(digits.slice(2, 4), 16),
      b: parseInt(digits.slice(4, 6), 16),
      a: parseInt(digits.slice(6, 8), 16) / 255,
    };
  }
  const six = /^#([0-9a-f]{6})$/.exec(input);
  if (six !== null) {
    const digits = six[1] ?? "";
    return {
      r: parseInt(digits.slice(0, 2), 16),
      g: parseInt(digits.slice(2, 4), 16),
      b: parseInt(digits.slice(4, 6), 16),
      a: 1,
    };
  }
  const three = /^#([0-9a-f]{3})$/.exec(input);
  if (three !== null) {
    const digits = three[1] ?? "";
    return {
      r: parseInt((digits[0] ?? "0").repeat(2), 16),
      g: parseInt((digits[1] ?? "0").repeat(2), 16),
      b: parseInt((digits[2] ?? "0").repeat(2), 16),
      a: 1,
    };
  }
  return null;
}

/** Source-over composition of `fg` atop an opaque `bg`. */
function over(fg: Rgba, bg: Rgba): Rgba {
  return {
    r: fg.r * fg.a + bg.r * (1 - fg.a),
    g: fg.g * fg.a + bg.g * (1 - fg.a),
    b: fg.b * fg.a + bg.b * (1 - fg.a),
    a: 1,
  };
}

function srgbToLinear(channel: number): number {
  const value = channel / 255;
  return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(color: Rgba): number {
  return (
    0.2126 * srgbToLinear(color.r) + 0.7152 * srgbToLinear(color.g) + 0.0722 * srgbToLinear(color.b)
  );
}

function contrastRatio(foreground: Rgba, background: Rgba): number {
  const values = [relativeLuminance(foreground), relativeLuminance(background)].sort(
    (a, b) => b - a,
  );
  const higher = values[0] ?? 0;
  const lower = values[1] ?? 0;
  return (higher + 0.05) / (lower + 0.05);
}

function hexOf(color: Rgba): string {
  const channel = (value: number) => Math.round(value).toString(16).padStart(2, "0");
  return `#${channel(color.r)}${channel(color.g)}${channel(color.b)}`;
}

function mustColor(value: string): Rgba {
  const color = parseColor(value);
  if (color === null) throw new Error(`test fixture is not a colour: ${value}`);
  return color;
}

const TEXT = 4.5;
/** Focus rings, control fills and other meaningful shapes. */
const SHAPE = 3;

/** Foreground role, the surfaces it is painted on (back to front), required ratio. */
const PAIRS: readonly (readonly [string, readonly string[], number])[] = [
  ...["canvas", "sidebar", "raised", "hover", "selected"].flatMap((surface) => [
    ["ink", [surface], TEXT] as const,
    ["ink-soft", [surface], TEXT] as const,
  ]),
  ["ink-faint", ["canvas"], TEXT],
  ["ink-faint", ["sidebar"], TEXT],
  ["ink-faint", ["raised"], TEXT],
  ["ink-faint", ["hover"], TEXT],
  ["ink-faint", ["selected"], TEXT],
  ["prose", ["canvas"], 7],
  ["prose", ["canvas", "lamp-soft"], TEXT],
  ["prose", ["canvas", "lamp-faint"], TEXT],
  ["prose", ["canvas", "mark-yellow"], TEXT],
  ["prose", ["canvas", "mark-green"], TEXT],
  ["prose", ["canvas", "mark-blue"], TEXT],
  ["prose", ["canvas", "mark-pink"], TEXT],
  ["prose", ["canvas", "mark-purple"], TEXT],
  ["ink", ["canvas", "lamp-soft"], TEXT],
  ["ink", ["raised", "lamp-soft"], TEXT],
  ["accent-ink", ["canvas"], TEXT],
  ["accent-ink", ["raised"], TEXT],
  ["accent-ink", ["selected"], TEXT],
  ["accent-ink", ["accent-soft"], TEXT],
  ["ink", ["accent-soft"], TEXT],
  ["ink-soft", ["accent-soft"], TEXT],
  ["on-accent", ["accent"], TEXT],
  ["on-accent", ["accent-hover"], TEXT],
  ["lamp", ["raised"], TEXT],
  ["danger", ["canvas"], TEXT],
  ["danger", ["danger-soft"], TEXT],
  ["notice", ["notice-soft"], TEXT],
  ["accent", ["canvas"], SHAPE],
  ["accent", ["sidebar"], SHAPE],
  ["lamp", ["sidebar", "line"], SHAPE],
  ["focus", ["canvas"], SHAPE],
  ["focus", ["raised"], SHAPE],
  ["focus", ["sidebar"], SHAPE],
];

describe("interface contrast", () => {
  it.each(THEMES)("keeps every text and shape pair readable in %s", (theme) => {
    const roles = rolesOf(theme);
    const colorOf = (role: string) => {
      const color = parseColor(roles.get(role) ?? "");
      if (color === null) throw new Error(`${theme}: --${role} is not a plain colour`);
      return color;
    };
    const problems: string[] = [];
    for (const [foreground, surfaces, required] of PAIRS) {
      const background = surfaces.map(colorOf).reduce((below, layer) => over(layer, below));
      const ratio = contrastRatio(colorOf(foreground), background);
      if (ratio < required) {
        problems.push(
          `${foreground} on ${surfaces.join("+")}: ${ratio.toFixed(2)} < ${required} (${hexOf(background)})`,
        );
      }
    }
    expect(problems).toEqual([]);
  });

  it("opens dark: the page starts in the dark theme before any script runs", () => {
    const page = readFileSync(resolve(here, "../index.html"), "utf8");
    expect(page).toContain('data-theme="dark"');
    // The native window paints this colour until the page is ready.
    const config = JSON.parse(
      readFileSync(resolve(here, "../src-tauri/tauri.conf.json"), "utf8"),
    ) as { app: { windows: { backgroundColor: string }[] } };
    expect(config.app.windows[0]?.backgroundColor).toBe(rolesOf("dark").get("canvas"));
  });

  describe("calculator", () => {
    it("matches known passing and failing reference pairs", () => {
      expect(contrastRatio(mustColor("#000000"), mustColor("#ffffff"))).toBeCloseTo(21, 5);
      // Classic reference pairs from the WCAG/WebAIM docs: #777777 on white fails at 4.48:1,
      // #767676 on white passes at 4.54:1.
      expect(contrastRatio(mustColor("#777777"), mustColor("#ffffff"))).toBeCloseTo(4.4781, 4);
      expect(contrastRatio(mustColor("#767676"), mustColor("#ffffff"))).toBeCloseTo(4.5422, 4);
    });

    it("composites a translucent layer over the colour below it", () => {
      const composed = over(mustColor("#00000080"), mustColor("#ffffff"));
      expect(hexOf(composed)).toBe("#7f7f7f");
    });
  });
});
