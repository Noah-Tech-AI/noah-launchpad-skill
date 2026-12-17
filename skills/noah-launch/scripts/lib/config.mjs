/**
 * Noah's public launch configuration: platform ids, curve shape, tax tiers and
 * the paired tokens Noah's launch rules allow (11 of them), each with its global config
 * and fixed raise (`quotes`).
 *
 * A copy ships with the skill (`noah.config.json`) so it works offline, but the
 * live one published at `configUrl` wins when it can be fetched: platform
 * settings can change after someone installed the skill, and a launch built
 * against stale ids would land on a platform Noah doesn't list.
 */

import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** At the skill's root: skills/noah-launch/noah.config.json, two levels up from scripts/lib/. */
function bundledConfigPath() {
  if (process.env.NOAH_CONFIG_PATH) return process.env.NOAH_CONFIG_PATH;
  const path = fileURLToPath(new URL("../../noah.config.json", import.meta.url));
  if (!existsSync(path)) throw new Error("noah.config.json is missing from the skill folder. Reinstall the skill.");
  return path;
}

let loaded;

/** The config, preferring the live copy. `source` says which one is in use. */
export async function loadConfig({ offline = false } = {}) {
  if (loaded) return loaded;
  const bundled = JSON.parse(readFileSync(bundledConfigPath(), "utf8"));
  let config = { ...bundled, source: "bundled" };

  if (!offline && !process.env.NOAH_OFFLINE && bundled.configUrl) {
    try {
      const res = await fetch(bundled.configUrl, { signal: AbortSignal.timeout(4000) });
      if (res.ok) {
        const live = await res.json();
        // Only a config this script understands replaces the bundled one: since
        // Noah's launch rules, every pair must carry its global config and raise.
        const pairsOk = Array.isArray(live?.quotes) && live.quotes.length > 0 && live.quotes.every((q) => q.globalConfig && q.raise);
        if (live?.version === bundled.version && live.platforms?.standard?.id && live.curve && pairsOk) {
          config = { ...bundled, ...live, source: "live" };
        }
      }
    } catch {
      /* offline or not published yet — the bundled copy is authoritative */
    }
  }
  loaded = config;
  return config;
}

/**
 * A quote token by symbol (case-insensitive) or mint. Symbols shared by two
 * tokens (e.g. OPENAI) must be given by mint. Any other mint is accepted here
 * (trading can use it); `checkLaunchable` refuses to launch against it.
 */
export function resolveQuote(config, input) {
  if (!input) throw new Error("Pass --quote: a symbol from `quotes` (SOL, USDC, WBTC, …), or a mint address.");
  const byMint = config.quotes.find((q) => q.mint === input);
  if (byMint) return byMint;
  const matches = config.quotes.filter((q) => q.symbol.toLowerCase() === input.toLowerCase());
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new Error(
      `"${input}" matches ${matches.length} tokens — pass the mint instead: ` +
        matches.map((q) => `${q.mint} (${q.category})`).join(", "),
    );
  }
  // Not one of Noah's pairs: fine for trading, refused by checkLaunchable.
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(input)) return { symbol: input.slice(0, 4) + "…", mint: input, name: "Custom", category: "Custom" };
  throw new Error(`Unknown quote "${input}". Run \`quotes\` to list Noah's pairs, or pass a mint address.`);
}
