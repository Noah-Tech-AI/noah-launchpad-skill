#!/usr/bin/env node
/**
 * noah-launch — entry point.
 *
 *   node scripts/noah.mjs setup        install dependencies (once, into this folder)
 *   node scripts/noah.mjs <command>    see --help
 *
 * Dependencies (Raydium SDK, Solana web3.js…) install into scripts/node_modules
 * — inside the skill, never the user's project. This file only uses Node
 * built-ins, so it can run `setup` and explain what's missing before any of
 * them exist. The CLI itself is in lib/.
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const installCommand = `npm install --prefix "${here}" --omit=dev --no-audit --no-fund`;

const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 18 || (major === 18 && minor < 17)) {
  console.error(`✗ noah-launch needs Node.js 18.17 or newer (found ${process.version}).`);
  process.exit(1);
}

// `setup`: install dependencies next to this file.
if (process.argv[2] === "setup") {
  console.log(`Installing dependencies into ${join(here, "node_modules")} …`);
  const result = spawnSync(installCommand, { shell: true, stdio: "inherit" });
  if (result.status !== 0) {
    console.error("✗ npm install failed — check your network and that npm is installed, then retry.");
    process.exit(result.status ?? 1);
  }
  console.log("✓ Ready. Try: node scripts/noah.mjs check --quote SOL");
  process.exit(0);
}

// Two dependencies print harmless notices on every run; keep the output about the launch.
//   - bigint-buffer: "Failed to load bindings, pure JS will be used" (the JS path is fine)
//   - Node's `punycode` deprecation, triggered by an old fetch polyfill
const warn = console.warn;
console.warn = (...args) => (String(args[0]).startsWith("bigint: Failed to load bindings") ? undefined : warn(...args));
const emitWarning = process.emitWarning;
process.emitWarning = (warning, ...rest) =>
  String(warning).includes("punycode") ? undefined : emitWarning.call(process, warning, ...rest);

try {
  await import("./lib/cli.mjs");
} catch (e) {
  // Dependencies not installed yet (a fresh skill install): say how, precisely.
  const missing = e?.code === "ERR_MODULE_NOT_FOUND" && !existsSync(join(here, "node_modules"));
  if (!missing) throw e;
  console.error(
    [
      "✗ noah-launch's dependencies aren't installed yet. Run once:",
      "",
      `    node "${join(here, "noah.mjs")}" setup`,
      "",
      "It installs into the skill's own folder, not your project.",
    ].join("\n"),
  );
  process.exit(3);
}
