/// <reference types="node" />
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Guards the webview Content Security Policy in `src-tauri/tauri.conf.json`.
 *
 * Book text is untrusted input. A missing or loosened production policy would let
 * injected markup run script or reach the network with full IPC access, and no
 * other test would notice.
 */
type Csp = Record<string, string>;

const configPath = resolve(dirname(fileURLToPath(import.meta.url)), "../src-tauri/tauri.conf.json");
const security = JSON.parse(readFileSync(configPath, "utf8")).app.security as {
  csp: Csp | string | null;
  devCsp?: Csp | string | null;
};

const directives = (policy: Csp | string | null | undefined): Csp =>
  policy !== null && typeof policy === "object" ? policy : {};

const sources = (policy: Csp, directive: string) => (policy[directive] ?? "").split(/\s+/);

describe("production CSP", () => {
  const csp = directives(security.csp);

  it("is declared as a directive map", () => {
    expect(security.csp).toBeTypeOf("object");
    expect(security.csp).not.toBeNull();
  });

  it("defaults every fetch to the app origin", () => {
    expect(sources(csp, "default-src")).toEqual(["'self'"]);
  });

  it("never allows inline or evaluated script", () => {
    for (const directive of ["script-src"]) {
      const allowed = sources(csp, directive);
      expect(allowed, directive).toContain("'self'");
      expect(allowed, directive).not.toContain("'unsafe-inline'");
      expect(allowed, directive).not.toContain("'unsafe-eval'");
    }
  });

  it("allows book styles/assets only inside scriptless blob frames without external hosts", () => {
    expect(sources(csp, "frame-src")).toEqual(["blob:"]);
    expect(sources(csp, "style-src")).toEqual(["'self'", "'unsafe-inline'", "blob:"]);
    expect(sources(csp, "img-src")).toEqual(["'self'", "blob:", "data:"]);
    expect(sources(csp, "font-src")).toEqual(["'self'", "blob:", "data:"]);
  });

  it("blocks plugins, base rewrites, and form posts", () => {
    expect(sources(csp, "object-src")).toEqual(["'none'"]);
    expect(sources(csp, "base-uri")).toEqual(["'none'"]);
    expect(sources(csp, "form-action")).toEqual(["'none'"]);
  });

  it("only connects to the app origin and Tauri IPC", () => {
    expect(sources(csp, "connect-src")).toEqual(["'self'", "ipc:", "http://ipc.localhost"]);
  });
});

describe("development CSP", () => {
  const devCsp = directives(security.devCsp);

  it("relaxes only what the Vite dev server needs", () => {
    expect(sources(devCsp, "script-src")).not.toContain("'unsafe-eval'");
    expect(sources(devCsp, "connect-src")).toEqual([
      "'self'",
      "ipc:",
      "http://ipc.localhost",
      "ws://localhost:1420",
      "ws://localhost:1421",
    ]);
  });
});
