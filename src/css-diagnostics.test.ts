/// <reference types="node" />
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const biomePackage = resolve(root, "node_modules/@biomejs/biome/package.json");
const biomeCli = resolve(root, "node_modules/@biomejs/biome/bin/biome");
const scratch = mkdtempSync(join(tmpdir(), "tale-biome-css-"));
const probeConfig = join(scratch, "biome.json");

interface Diagnostic {
  category?: string;
  severity?: string;
}

interface BiomeReport {
  diagnostics?: Diagnostic[];
}

interface BiomeConfig {
  files?: { includes?: string[] };
  vcs?: { enabled?: boolean };
}

interface ProbeResult {
  exitCode: number | null;
  categories: string[];
  severities: string[];
  stderr: string;
}

function configureTemporaryProbes(): void {
  const config = JSON.parse(readFileSync(resolve(root, "biome.json"), "utf8")) as BiomeConfig;
  config.files = { ...config.files, includes: ["**"] };
  config.vcs = { ...config.vcs, enabled: false };
  writeFileSync(probeConfig, `${JSON.stringify(config, null, 2)}\n`);
}

function runBiome(args: string[]): ProbeResult {
  const result = spawnSync(process.execPath, [biomeCli, ...args], {
    cwd: root,
    encoding: "utf8",
  });
  const report = JSON.parse(result.stdout) as BiomeReport;
  const diagnostics = report.diagnostics ?? [];

  return {
    exitCode: result.status,
    categories: diagnostics.flatMap((diagnostic) =>
      diagnostic.category === undefined ? [] : [diagnostic.category],
    ),
    severities: diagnostics.flatMap((diagnostic) =>
      diagnostic.severity === undefined ? [] : [diagnostic.severity],
    ),
    stderr: result.stderr,
  };
}

function runProbe(name: string, css: string): ProbeResult {
  const file = join(scratch, `${name}.css`);
  writeFileSync(file, css);
  return runBiome([
    "lint",
    "--config-path",
    probeConfig,
    "--vcs-enabled=false",
    "--reporter=json",
    file,
  ]);
}

configureTemporaryProbes();

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

describe("pinned Biome CSS diagnostic contract", () => {
  it("runs the installed toolchain version declared by the repository", () => {
    const packageInfo = JSON.parse(readFileSync(biomePackage, "utf8")) as { version?: string };
    expect(packageInfo.version).toBe("2.6.2");
  });

  it("accepts a valid isolated control fixture", () => {
    const result = runProbe("valid", ".control { color: red; }\n");
    expect(result.exitCode).toBe(0);
    expect(result.categories).toEqual([]);
  });

  it("blocks an unknown CSS property with its expected rule category", () => {
    const result = runProbe("unknown-property", ".control { colro: red; }\n");
    expect(result.exitCode).toBe(1);
    expect(result.categories).toContain("lint/correctness/noUnknownProperty");
    expect(result.severities).toContain("error");
  });

  it("blocks duplicate standard properties with their expected rule category", () => {
    const result = runProbe("duplicate-property", ".control { color: red; color: blue; }\n");
    expect(result.exitCode).toBe(1);
    expect(result.categories).toContain("lint/suspicious/noDuplicateProperties");
    expect(result.severities).toContain("error");
  });

  it("blocks duplicate custom properties with their expected rule category", () => {
    const result = runProbe(
      "duplicate-custom-property",
      ":root { --control: red; --control: blue; }\n",
    );
    expect(result.exitCode).toBe(1);
    expect(result.categories).toContain("lint/suspicious/noDuplicateCustomProperties");
    expect(result.severities).toContain("error");
  });

  it("keeps descending specificity as a non-blocking warning", () => {
    const result = runProbe(
      "descending-specificity",
      "#control .label { color: red; }\n.label { color: blue; }\n",
    );
    expect(result.exitCode).toBe(0);
    expect(result.categories).toContain("lint/style/noDescendingSpecificity");
    expect(result.severities).toContain("warning");
  });

  it("lints the committed stylesheets and import order with the real repository config", () => {
    const result = runBiome(["lint", "--reporter=json", "src/styles", "src/ui"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).not.toContain("Configuration error");

    const indexCss = readFileSync(resolve(root, "src/styles/index.css"), "utf8");
    const imports = [...indexCss.matchAll(/@import url\("([^"]+)"\);/g)].map((match) => match[1]);
    expect(imports).toEqual([
      "./tokens.css",
      "./base.css",
      "./layout.css",
      "./controls.css",
      "./library.css",
      "../ui/reader.css",
      "./player.css",
      "./narration.css",
      "./modals.css",
      "./import.css",
      "./responsive.css",
    ]);
  });
});
