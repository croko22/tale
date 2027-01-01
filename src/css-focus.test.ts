/// <reference types="node" />
import { readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Library search keyboard-focus regression check.
 *
 * The defect was a cascade defect: `input:focus-visible` (base.css, 0-1-1) and
 * `.search-field input` (library.css, 0-1-1) tie on specificity, and library.css is
 * imported later, so the `outline: none` reset cancelled the shared focus ring in every
 * state, while `.search-field input:focus-visible` (0-2-1) restored only the offset. A
 * real Tab keypress matched `:focus-visible` yet painted no outline.
 *
 * jsdom cannot compute the stylesheet cascade for `:focus-visible`, so this check
 * recomputes the cascade from the real stylesheets: rules are collected in
 * `styles/index.css` import order, the element context is the search input (bare `input`
 * inside `.search-field`), and the winning `outline`/`outline-offset` declarations are
 * resolved by specificity and source order. A synthetic fixture reproducing the pre-fix
 * sheets proves the detector catches the original regression.
 *
 * Bounded scope: only rules whose rightmost compound is a bare `input` (optionally with
 * `:focus-visible`) participate; `@media` conditions are ignored (they only size the
 * field). Class/attribute-qualified inputs — none exist today — are out of scope.
 */

const here = dirname(fileURLToPath(import.meta.url));

interface Block {
  selector: string;
  decls: Map<string, string>;
}

/** Innermost block scan over comment-stripped CSS; `@media` wrappers are skipped naturally. */
function parseBlocks(css: string): Block[] {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const blocks: Block[] = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let match = re.exec(clean);
  while (match !== null) {
    const selector = (match[1] ?? "").trim().replace(/\s+/g, " ");
    const decls = new Map<string, string>();
    for (const part of (match[2] ?? "").split(";")) {
      const colon = part.indexOf(":");
      if (colon <= 0) continue;
      decls.set(part.slice(0, colon).trim(), part.slice(colon + 1).trim());
    }
    blocks.push({ selector, decls });
    match = re.exec(clean);
  }
  return blocks;
}

interface Sheet {
  name: string;
  css: string;
}

/** Sheets in the order `styles/index.css` imports them — the cascade's source order. */
function readSheetsInImportOrder(): Sheet[] {
  const entry = readFileSync(resolve(here, "styles/index.css"), "utf8");
  const imports = [...entry.matchAll(/@import\s+url\("([^"]+)"\)/g)].map((m) => m[1] ?? "");
  return imports.map((relative) => ({
    name: basename(relative),
    css: readFileSync(resolve(here, "styles", relative), "utf8"),
  }));
}

interface Declaration {
  property: string;
  value: string;
  specificity: [number, number, number];
  order: number;
  sheet: string;
  selector: string;
}

/** Selectors that can match the search input: bare `input`, or `input:focus-visible`. */
function matchesSearchInput(selector: string): boolean {
  const compound = selector.split(/[\s>+~]+/).pop() ?? "";
  if (!compound.startsWith("input")) return false;
  const rest = compound.slice("input".length);
  if (rest === "") return true;
  const pseudos = rest.match(/:[^:]+/g) ?? [];
  return pseudos.length > 0 && pseudos.every((pseudo) => pseudo === ":focus-visible");
}

/** CSS specificity as (ids, classes+attributes+pseudo-classes, types+pseudo-elements). */
function specificity(selector: string): [number, number, number] {
  const ids = (selector.match(/#[\w-]+/g) ?? []).length;
  const classes = (selector.match(/\.[\w-]+/g) ?? []).length;
  const attributes = (selector.match(/\[[^\]]*\]/g) ?? []).length;
  const pseudoElements = selector.match(/::[\w-]+(?:\([^)]*\))?/g)?.length ?? 0;
  const withoutPseudoElements = selector.replace(/::[\w-]+(?:\([^)]*\))?/g, "");
  const pseudoClasses = (withoutPseudoElements.match(/:[\w-]+(?:\([^)]*\))?/g) ?? []).length;
  const types = (withoutPseudoElements.match(/(?:^|[\s>+~])[a-z][\w-]*/g) ?? []).length;
  return [ids, classes + attributes + pseudoClasses, types + pseudoElements];
}

const OUTLINE_STYLES = new Set([
  "none",
  "hidden",
  "solid",
  "dashed",
  "dotted",
  "double",
  "groove",
  "ridge",
  "inset",
  "outset",
  "auto",
]);

/** `outline` shorthand → longhand pseudo-declarations the winner queries can consume. */
function expandOutline(property: string, value: string): { property: string; value: string }[] {
  if (property !== "outline") return [{ property, value }];
  let width: string | undefined;
  let style: string | undefined;
  let color: string | undefined;
  for (const token of value.split(/\s+/).filter(Boolean)) {
    if (OUTLINE_STYLES.has(token.toLowerCase())) style = token;
    else if (/^[\d.]+(px|em|rem|pt|%)?$/.test(token)) width = token;
    else color = token;
  }
  const expanded: { property: string; value: string }[] = [];
  if (style !== undefined) expanded.push({ property: "outline-style", value: style });
  if (width !== undefined) expanded.push({ property: "outline-width", value: width });
  if (color !== undefined) expanded.push({ property: "outline-color", value: color });
  return expanded;
}

const outranks = (a: Declaration, b: Declaration): number => {
  for (let index = 0; index < 3; index += 1) {
    const diff = (a.specificity[index] ?? 0) - (b.specificity[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return a.order - b.order;
};

function winnerFor(property: string, declarations: Declaration[]): Declaration | undefined {
  const sorted = declarations
    .filter((declaration) => declaration.property === property)
    .sort(outranks);
  return sorted[sorted.length - 1];
}

interface FocusOutline {
  declarations: Declaration[];
  style: Declaration | undefined;
  width: Declaration | undefined;
  color: Declaration | undefined;
  offset: Declaration | undefined;
}

/** Computes the cascade outcome for the search input in its `:focus-visible` state. */
function computeFocusVisibleOutline(sheets: Sheet[]): FocusOutline {
  const declarations: Declaration[] = [];
  let order = 0;
  for (const sheet of sheets) {
    for (const block of parseBlocks(sheet.css)) {
      order += 1;
      const match = block.selector
        .split(",")
        .map((part) => part.trim())
        .find(matchesSearchInput);
      if (match === undefined) continue;
      for (const [property, value] of block.decls) {
        if (!property.startsWith("outline")) continue;
        for (const expanded of expandOutline(property, value)) {
          declarations.push({
            ...expanded,
            specificity: specificity(match),
            order,
            sheet: sheet.name,
            selector: match,
          });
        }
      }
    }
  }
  return {
    declarations,
    style: winnerFor("outline-style", declarations),
    width: winnerFor("outline-width", declarations),
    color: winnerFor("outline-color", declarations),
    offset: winnerFor("outline-offset", declarations),
  };
}

const sheets = readSheetsInImportOrder();
const focus = computeFocusVisibleOutline(sheets);

describe("library search keyboard focus", () => {
  it("keeps a visible focus-visible outline on the search input", () => {
    expect(focus.style, "no outline declaration should win on :focus-visible").toBeDefined();
    expect(focus.style?.value, "the winning outline must be visible").toBe("solid");
    expect(focus.width?.value, "the ring must have real width").toBe("2px");
    const colorValue = focus.color?.value;
    expect(colorValue, "the ring must carry a colour").toBeDefined();
    expect(colorValue, "the ring must use the shared focus token").toBe("var(--focus)");
  });

  it("keeps the designed offset for the search field ring", () => {
    expect(focus.offset?.value).toBe("6px");
  });

  it("recomputes the pre-fix cascade as an invisible outline (detector fixture)", () => {
    const beforeFix: Sheet[] = [
      {
        name: "base.css",
        css: "input:focus-visible { outline: 2px solid #708e58; outline-offset: 4px; }",
      },
      {
        name: "library.css",
        css: ".search-field input { outline: none; } .search-field input:focus-visible { outline-offset: 7px; }",
      },
    ];
    const result = computeFocusVisibleOutline(beforeFix);
    expect(result.style?.value, "equal specificity plus later source order cancels the ring").toBe(
      "none",
    );
    expect(result.offset?.value).toBe("7px");
  });

  it("runs against the input the library view actually renders", () => {
    const markup = readFileSync(resolve(here, "components/library/LibraryView.tsx"), "utf8");
    expect(markup).toContain('class="search-field"');
    expect(markup).toMatch(/<input[\s\S]*?type="search"[\s\S]*?aria-label="Search library"/);
  });
});
