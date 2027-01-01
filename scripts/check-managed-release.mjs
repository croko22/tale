import { readFileSync } from "node:fs";

// Alpha narration is packaged and verified through the Linux-only release route.
// This also protects workflow_dispatch, which is not covered by tag exclusions.
try {
  const config = process.argv[2] ?? new URL("../src-tauri/tauri.conf.json", import.meta.url);
  const { version } = JSON.parse(readFileSync(config, "utf8"));
  if (typeof version !== "string" || !version.trim()) {
    throw new Error("The app version is missing.");
  }
  if (version.startsWith("0.1.0-alpha.")) {
    throw new Error("Linux alphas must use the verified manual release route.");
  }
} catch (cause) {
  console.error(cause instanceof Error ? cause.message : "Release routing could not be verified.");
  process.exitCode = 1;
}
