/// <reference types="node" />
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let scratch: string;
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "tale-release-routing-"));
});
afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function check(version?: string) {
  const config = join(scratch, "config.json");
  writeFileSync(config, JSON.stringify(version === undefined ? {} : { version }));
  return spawnSync(process.execPath, [join(root, "scripts/check-managed-release.mjs"), config], {
    encoding: "utf8",
  });
}

describe("release routing", () => {
  it("rejects manually packaged Linux alphas before a managed release can publish assets", () => {
    for (const version of ["0.1.0-alpha.4", "0.1.0-alpha.5"]) {
      const result = check(version);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Linux alphas must use the verified manual release route.");
    }
  });

  it("preserves managed release builds for stable versions", () => {
    const result = check("0.1.0");
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
  });

  it("fails closed when the app version is missing", () => {
    const result = check();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("The app version is missing.");
  });

  it("excludes Linux alpha tags and checks manual dispatch before building or uploading", () => {
    const workflow = readFileSync(join(root, ".github/workflows/release.yml"), "utf8");
    expect(workflow).toContain('tags: ["v*.*.*", "!v0.1.0-alpha.*"]');
    const guard = workflow.indexOf("bun scripts/check-managed-release.mjs");
    expect(guard).toBeGreaterThan(workflow.indexOf("actions/checkout@"));
    expect(guard).toBeLessThan(workflow.indexOf("rustup toolchain install"));
    expect(guard).toBeLessThan(workflow.indexOf("tauri-apps/tauri-action@"));
  });
});
