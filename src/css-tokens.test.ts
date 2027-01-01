/// <reference types="node" />
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Structural guard for the design-token layer.
 *
 * These stylesheets have no visual regression test, so a dangling token reference, a
 * re-introduced raw literal, or a theme that grew a component selector back would ship
 * silently. This pins the invariants the token layer established:
 *
 *   1. every var() reference is a declared token, and every theme states every role
 *   2. no token is declared twice within one theme context
 *   3. colour literals live only in token blocks (:root and [data-theme=...])
 *   4. theme blocks only reassign tokens — they never restyle a component
 *
 * Invariant 4 is the one that keeps theming cheap: a theme is a palette, not a second
 * copy of the component rules. If a theme block ever needs a selector again, the base
 * rule it is fighting is missing a token.
 *
 * The parsers are deliberately defensive: braces are depth-matched (not regex-terminated),
 * declarations are split on ";" (so two on one line cannot hide), and var() references are
 * matched without requiring a closing paren (so fallback form `var(--x, red)` is still
 * checked). Each shape previously slipped past a naive first version of this guard.
 */

const here = dirname(fileURLToPath(import.meta.url));
const STYLESHEETS = [
  "styles/tokens.css",
  "styles/base.css",
  "styles/layout.css",
  "styles/controls.css",
  "styles/library.css",
  "styles/player.css",
  "styles/narration.css",
  "styles/modals.css",
  "styles/responsive.css",
  "styles/import.css",
  "ui/reader.css",
  "epub/reader.css",
  "pdf/pdf.css",
] as const;

type SheetName = (typeof STYLESHEETS)[number];

function readCss(name: SheetName): string {
  return readFileSync(resolve(here, name), "utf8");
}

/** Block comments removed so commented-out examples can never satisfy an assertion. */
function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

interface Scope {
  context: string;
  body: string;
}

/** Bodies of every block an `opener` matches, brace-depth matched so nesting cannot truncate. */
function scopedBodies(
  css: string,
  opener: RegExp,
  label: (match: RegExpExecArray) => string,
): Scope[] {
  const found: Scope[] = [];
  for (let match = opener.exec(css); match; match = opener.exec(css)) {
    let depth = 1;
    let index = opener.lastIndex;
    while (index < css.length && depth > 0) {
      if (css[index] === "{") depth += 1;
      else if (css[index] === "}") depth -= 1;
      index += 1;
    }
    found.push({ context: label(match), body: css.slice(opener.lastIndex, index - 1) });
  }
  return found;
}

/** The base layer: scales and constants no theme changes. */
function rootScopes(css: string): Scope[] {
  return scopedBodies(css, /:root\s*\{/g, () => ":root");
}

/** One scope per theme, so a duplicate can be caught per theme rather than globally. */
function themeScopes(css: string): Scope[] {
  return scopedBodies(
    css,
    /\[data-theme="([^"]+)"\]\s*\{/g,
    (match) => `[data-theme="${match[1]}"]`,
  );
}

/** Every block allowed to hold raw colour: the base layer plus the theme palettes. */
function tokenScopes(css: string): Scope[] {
  return [...rootScopes(css), ...themeScopes(css)];
}

interface Declaration {
  name: string;
  value: string;
}

/** Every `--token: value` in a body, split on ";" so one line may hold several. */
function parseDeclarations(body: string): Declaration[] {
  return [...body.matchAll(/(--[\w-]+)\s*:\s*([^;]+)/g)].map((match) => ({
    name: match[1] ?? "",
    value: (match[2] ?? "").trim(),
  }));
}

function declarationsIn(scopes: Scope[]): Declaration[] {
  return scopes.flatMap(({ body }) => parseDeclarations(body));
}

/** Property names in a body, so a theme can be checked for non-token declarations. */
function propertiesIn(body: string): string[] {
  return body
    .split(";")
    .map((declaration) => declaration.split(":")[0]?.trim() ?? "")
    .filter((property) => property.length > 0);
}

/** var() names, matched without a closing paren so `var(--x, fallback)` is included. */
function references(sheet: string): string[] {
  return [...sheet.matchAll(/var\(\s*(--[\w-]+)/g)].map((match) => match[1] ?? "");
}

const sheets = STYLESHEETS.map((name) => ({ name, css: stripComments(readCss(name)) }));
// Scales and artwork constants. Colour roles live in the theme blocks, each complete.
const baseNames = new Set(
  sheets.flatMap(({ css }) => declarationsIn(rootScopes(css))).map(({ name }) => name),
);
const themedNames = new Set(
  sheets.flatMap(({ css }) => declarationsIn(themeScopes(css))).map(({ name }) => name),
);
const allReferences = sheets.flatMap(({ css }) => references(css));
const themeScopeCount = sheets.reduce((total, { css }) => total + themeScopes(css).length, 0);

const THEMES = ["dark", "light", "sepia"];
/** Set on an element by scripts or PDF.js rather than declared as a design token. */
const RUNTIME = new Set([
  "--narration-height",
  "--total-scale-factor",
  "--text-scale-factor",
  "--min-font-size",
  "--min-font-size-inv",
  "--font-height",
  "--scale-x",
  "--rotate",
]);

describe("design tokens", () => {
  it("states every colour role in every theme", () => {
    // A theme that omits a role would show another theme's colour, or none at all.
    const [first, ...others] = THEMES.map((theme) => {
      const scopes = sheets.flatMap(({ css }) =>
        themeScopes(css).filter(({ context }) => context === `[data-theme="${theme}"]`),
      );
      return declarationsIn(scopes)
        .map(({ name }) => name)
        .sort();
    });
    expect(first?.length).toBeGreaterThan(20);
    for (const roles of others) expect(roles).toEqual(first);
  });

  it("finds tokens, references and themes at all, so the checks below cannot pass vacuously", () => {
    // Guards the guard: if a parser regressed to matching nothing, every assertion
    // below would pass trivially. These are floors, not exact counts, so adding
    // legitimate tokens never breaks this test.
    expect(baseNames.size).toBeGreaterThan(30);
    expect(allReferences.length).toBeGreaterThan(100);
    expect(themedNames.size).toBeGreaterThan(20);
    expect(themeScopeCount).toBe(THEMES.length);
  });

  it("declares every custom property it references, including fallback form", () => {
    const dangling = [...new Set(allReferences)].filter(
      (name) => !baseNames.has(name) && !themedNames.has(name) && !RUNTIME.has(name),
    );
    expect(dangling).toEqual([]);
  });

  it("declares each token at most once per theme context", () => {
    // Across contexts a token is *meant* to be restated — that is what theming is.
    const duplicated: string[] = [];
    for (const { name, css } of sheets) {
      for (const { context, body } of tokenScopes(css)) {
        const counts = new Map<string, number>();
        for (const declaration of parseDeclarations(body)) {
          counts.set(declaration.name, (counts.get(declaration.name) ?? 0) + 1);
        }
        for (const [token, count] of counts) {
          if (count > 1) duplicated.push(`${name} ${context}: ${token} x${count}`);
        }
      }
    }
    expect(duplicated).toEqual([]);
  });

  it("keeps colour literals inside token blocks", () => {
    const offenders: string[] = [];
    for (const { name, css } of sheets) {
      const outsideTokens = tokenScopes(css)
        .map(({ body }) => body)
        .reduce((acc, body) => acc.replace(body, ""), css);
      for (const line of outsideTokens.split("\n")) {
        if (/#[0-9a-fA-F]{3,8}\b|rgba?\(/.test(line)) offenders.push(`${name}: ${line.trim()}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("keeps theme blocks to token reassignment, never component styling", () => {
    const offenders: string[] = [];
    for (const { name, css } of sheets) {
      for (const { context, body } of themeScopes(css)) {
        for (const property of propertiesIn(body)) {
          // color-scheme tells native controls and scrollbars which theme they sit in.
          if (!property.startsWith("--") && property !== "color-scheme")
            offenders.push(`${name} ${context}: ${property}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
