/// <reference types="node" />
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Guard the corresponding-source bundle required by narration releases.
 *
 * Downloading every archive needs the network, so these stay structural. They
 * pin the pieces whose absence previously left the bundle incomplete: the
 * ONNX Runtime source archive (not only its prebuilt library), the exact Tale
 * source snapshot, and the native rebuild instructions.
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const script = readFileSync(resolve(root, "scripts/alpha-source.sh"), "utf8");
const guide = readFileSync(resolve(root, "docs/rebuild-native-runtime.md"), "utf8");

describe("narration source bundle", () => {
  it("records the ONNX Runtime source archive, not only its prebuilt library", () => {
    expect(script).toContain("onnxruntime-1.28.2-source.tar.gz");
    expect(script).toContain("archive/refs/tags/v1.28.2.tar.gz");
    expect(script).toContain("a5003dfd85d66a4d45bd2757c7f813f9e835142e9a936ac04877c788d6afe938");
    expect(script).toContain("onnxruntime-linux-x64-static_lib");
  });

  it("includes the exact Tale source snapshot", () => {
    expect(script).toContain("git archive");
    expect(script).toContain("TALE_SOURCE_REF");
    expect(script).toContain("Tale-source-");
  });

  it("ships and hashes the native rebuild instructions", () => {
    expect(script).toContain("docs/rebuild-native-runtime.md");
    expect(script).toContain("SHA256SUMS");
    for (const expected of [
      "sherpa-onnx-1.13.8",
      "espeak-ng",
      "piper-phonemize",
      "onnxruntime",
      "--features neural-tts",
    ]) {
      expect(guide).toContain(expected);
    }
  });
});
