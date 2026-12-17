/**
 * noah-launch — launch and trade tokens on Noah Launchpad from a terminal or a
 * coding agent. Non-custodial: the keypair is read from a local file, used to
 * sign locally, and never printed or sent anywhere.
 *
 * Every command that would move funds is a DRY RUN unless `--send` is given.
 */

import { parseArgs } from "node:util";
import { loadConfig, resolveQuote } from "./config.mjs";
import { TERMS_URL, requireTerms, termsAccepted, termsNotice } from "./terms.mjs";
import {
  buildLaunch,
  checkLaunchable,
  freeUploadAllowance,
  planFunding,
  priceLaunch,
  readImage,
  sendFunding,
  sendLaunch,
  simulateFunding,
  simulateLaunch,
  uploadMetadata,
} from "./launch.mjs";
import { UnconfirmedError, WSOL_MINT, connect, resolveSigner, rpcUrl, solscanToken, solscanTx } from "./solana.mjs";
import {
  buildSwap,
  curvePair,
  decimalsOf,
  fetchHoldings,
  fetchToken,
  fromRaw,
  isMint,
  quoteSwap,
  routeName,
  resolveAmount,
  sendSwap,
  simulateSwap,
  toRaw,
} from "./trade.mjs";

const VERSION = "0.1.0";

const HELP = `noah-launch ${VERSION} — launch and trade tokens on Noah Launchpad (Raydium LaunchLab)

Nothing is sent unless you pass --send. Without it, commands price, build and
SIMULATE the transaction and show what would happen.

Using this tool means you accept the Noah Launchpad Terms:
${TERMS_URL}
The first --send also needs --accept-terms (asked once per terms version).
Launches and trades are real, on Solana mainnet, and can't be undone. Tokens
can lose all their value.

First run: \`node noah.mjs setup\` installs dependencies into the skill folder.

Commands
  setup                                          Install dependencies (once)
  quotes                                         Quote tokens a launch can pair with
  check    --quote <SYM|mint>
                                                 Can this pair launch? Raise, graduation cap, fees
  launch   --name <n> --symbol <s> --image <file> --quote <SYM|mint>
           [--description <d>] [--website <url>] [--twitter <url>] [--telegram <url>]
           [--dev-buy <SOL>]
           [--metadata-uri <url>] [--send]        Launch a token (dry run without --send)
  token    --mint <address>                       A launched token: price, progress, links
  wallet                                          The keypair's address and balances
  buy      --mint <token> --amount <n|n%|all> [--with SOL|USDC|<mint>] [--slippage 1] [--send]
  sell     --mint <token> --amount <n|n%|all> [--to SOL|USDC|<mint>] [--slippage 1] [--send]
                                                 Until a token graduates, only its own pair token
                                                 works for --with / --to (default: SOL)

Options for every command
  --keypair <path>   Solana keypair JSON (default: $NOAH_KEYPAIR, then ~/.config/solana/id.json)
  --wallet <address> Dry runs only: preview as this address without its keypair
  --rpc <url>        Solana RPC (default: $SOLANA_RPC_URL, then the public mainnet endpoint)
  --accept-terms     With --send: you have read and accept the Noah Launchpad Terms
  --json             Machine-readable output
  --help             This text

Examples
  noah-launch check --quote SOL
  noah-launch launch --name "Zipay" --symbol ZPAY --image ./logo.png --quote USDC --dev-buy 0.1
  noah-launch launch ... --send
  noah-launch buy --mint <token> --amount 0.05 --send
  noah-launch sell --mint <token> --amount 50% --send
`;

const OPTIONS = {
  quote: { type: "string" },
  mode: { type: "string", default: "standard" },
  tax: { type: "string" },
  name: { type: "string" },
  symbol: { type: "string" },
  image: { type: "string" },
  description: { type: "string" },
  website: { type: "string" },
  twitter: { type: "string" },
  telegram: { type: "string" },
  "dev-buy": { type: "string" },
  "metadata-uri": { type: "string" },
  mint: { type: "string" },
  amount: { type: "string" },
  with: { type: "string", default: "SOL" },
  to: { type: "string", default: "SOL" },
  slippage: { type: "string", default: "1" },
  category: { type: "string" },
  keypair: { type: "string" },
  wallet: { type: "string" },
  rpc: { type: "string" },
  send: { type: "boolean", default: false },
  "accept-terms": { type: "boolean", default: false },
  json: { type: "boolean", default: false },
  offline: { type: "boolean", default: false },
  help: { type: "boolean", short: "h", default: false },
  version: { type: "boolean", short: "v", default: false },
};

/* -------------------------------------------------------------------------- */
/*                                   Output                                   */
/* -------------------------------------------------------------------------- */

let JSON_OUT = false;

function emit(data, lines) {
  if (JSON_OUT) console.log(JSON.stringify({ ok: true, ...data }, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2));
  else console.log(lines.filter((l) => l != null).join("\n"));
}

const usd = (n) =>
  n == null ? "—" : `$${n.toLocaleString("en-US", { maximumFractionDigits: n >= 1000 ? 0 : n >= 1 ? 2 : 6 })}`;
const num = (n, max = 6) => n.toLocaleString("en-US", { maximumFractionDigits: n >= 1000 ? 2 : max });
const row = (k, v) => `  ${k.padEnd(20)} ${v}`;

/* -------------------------------------------------------------------------- */
/*                                  Commands                                  */
/* -------------------------------------------------------------------------- */

async function cmdQuotes(o, config) {
  const list = o.category ? config.quotes.filter((q) => q.category.toLowerCase() === o.category.toLowerCase()) : config.quotes;
  emit({ quotes: list }, [
    `Quote tokens (${list.length}). Pass the symbol, or the mint when a symbol is listed twice.`,
    ...list.map((q) => row(`${q.symbol}`, `${q.mint}  ${q.name} · ${q.category}`)),
    "",
    "Any other mint may work too — `check --quote <mint>` tells you.",
  ]);
}

async function cmdCheck(o, config) {
  const quote = resolveQuote(config, o.quote);
  const connection = connect(o);
  const launchable = await checkLaunchable(connection, config, quote.mint, o.mode);
  if (!launchable.ok) {
    emit({ launchable: false, quote, mode: o.mode, reason: launchable.reason }, [`✗ Can't launch against ${quote.symbol} (${o.mode}): ${launchable.reason}`]);
    return;
  }
  const pricing = await priceLaunch(config, launchable);
  const reward = o.mode === "reward";
  emit(
    { launchable: true, quote, mode: o.mode, platformId: launchable.platformId.toBase58(), configId: launchable.configId.toBase58(), allowConfigId: launchable.allowConfigId.toBase58(), curveRuleId: launchable.curveRuleId.toBase58(), pricing, fees: launchable.fees, taxTiersBps: reward ? config.platforms.reward.taxBps : undefined, configSource: config.source },
    [
      `✓ ${quote.symbol} can be launched against on Noah (${o.mode}).`,
      row("Quote", `${quote.symbol} · ${quote.mint}`),
      row("Raise to graduate", `${num(pricing.raiseDisplayUnits, 4)} ${quote.symbol} (${usd(pricing.raiseUsd)})`),
      row("Opens at", `${usd(pricing.startMarketCapUsd)} market cap`),
      row("Graduates at", `${usd(pricing.graduationMarketCapUsd)} market cap → Raydium CPMM pool`),
      row("Curve fee", `${launchable.fees.platformFeePct}% platform + ${launchable.fees.curveTradeFeePct}% Raydium per trade`),
      reward ? row("Holder tax tiers", config.platforms.reward.taxBps.map((b) => `${b} bps (${b / 100}%)`).join(", ")) : row("Creator fee", `${launchable.fees.creatorFeePct}% of trades, to the creator`),
      row("Platform", launchable.platformId.toBase58()),
    ],
  );
}

function validateToken(o, config) {
  const errors = [];
  const name = (o.name ?? "").trim();
  const symbol = (o.symbol ?? "").trim();
  if (!name) errors.push("--name is required.");
  else if (name.length > config.limits.nameMax) errors.push(`--name: at most ${config.limits.nameMax} characters.`);
  if (!symbol) errors.push("--symbol is required.");
  else if (symbol.length > config.limits.symbolMax) errors.push(`--symbol: at most ${config.limits.symbolMax} characters.`);
  else if (/\s/.test(symbol)) errors.push("--symbol: no spaces.");
  if (!o.image && !o["metadata-uri"]) errors.push("--image <file> is required (or --metadata-uri <url> if you host metadata yourself).");
  // https only, like the site's form: Noah's token page shows only https links,
  // and an http metadata address can be swapped by anyone on the network path.
  for (const [flag, host] of [["website"], ["twitter"], ["telegram", "t.me"], ["metadata-uri"]]) {
    const v = o[flag];
    if (!v) continue;
    try {
      const u = new URL(v);
      if (u.protocol !== "https:") errors.push(`--${flag}: use an https:// link.`);
      else if (host && !u.hostname.endsWith(host)) errors.push(`--${flag}: should be a ${host} link.`);
    } catch {
      errors.push(`--${flag}: enter a full URL, including https://`);
    }
  }
  // Noah's on-chain rules reject any transfer tax (TransferFeeEnabled = 0), so
  // only standard launches exist; the reward platform is gone from the config.
  if (o.mode !== "standard") errors.push("--mode: only standard launches are allowed. Noah's launch rules reject any transfer tax, so reward (holder-tax) launches aren't available.");
  if (o.tax) errors.push("--tax: Noah's launch rules reject any transfer tax. Drop --tax.");
  if (errors.length) throw new Error(errors.join("\n"));
  return { name, symbol, description: o.description?.trim() ?? "", website: o.website, twitter: o.twitter, telegram: o.telegram };
}

async function cmdLaunch(o, config) {
  const token = validateToken(o, config);
  const image = o.image ? readImage(config, o.image) : null;
  const transferFeeBps = o.mode === "reward" ? Number(o.tax) : undefined;
  const quote = resolveQuote(config, o.quote);
  const lamports = o["dev-buy"] ? toRaw(o["dev-buy"], 9) : 0n;

  const connection = connect(o);
  const { keypair, publicKey: creator } = resolveSigner(o);

  const launchable = await checkLaunchable(connection, config, quote.mint, o.mode);
  if (!launchable.ok) throw new Error(`Can't launch against ${quote.symbol}: ${launchable.reason}`);
  const pricing = await priceLaunch(config, launchable);
  const funding = await planFunding(launchable, lamports, creator);
  const solBalance = await connection.getBalance(creator);
  // Image + metadata JSON (~1 KB) come out of Turbo's free allowance, unless the user hosts metadata.
  const uploadBytes = image && !o["metadata-uri"] ? image.bytes.length + 2048 : 0;
  const allowance = uploadBytes ? await freeUploadAllowance(creator.toBase58()) : null;
  const allowanceShort = allowance != null && allowance < uploadBytes;

  const summary = {
    wallet: creator.toBase58(),
    token,
    quote,
    mode: o.mode,
    holderTaxBps: transferFeeBps ?? null,
    raise: { units: pricing.raiseDisplayUnits, onChainUnits: pricing.raiseUnits, symbol: quote.symbol, usd: pricing.raiseUsd },
    startMarketCapUsd: pricing.startMarketCapUsd,
    graduationMarketCapUsd: pricing.graduationMarketCapUsd,
    devBuySol: fromRaw(lamports, 9),
    devBuyFunding: funding.kind,
    metadata: o["metadata-uri"]
      ? { source: "provided", uri: o["metadata-uri"] }
      : { source: "arweave", imageBytes: image.bytes.length, freeAllowanceBytes: allowance },
    walletSol: fromRaw(BigInt(solBalance), 9),
    rpc: rpcUrl(o),
  };
  const summaryLines = [
    row("Wallet", `${summary.wallet} (${num(summary.walletSol, 4)} SOL)`),
    row("Token", `${token.name} ($${token.symbol})`),
    row("Paired with", `${quote.symbol} · ${quote.mint}`),
    row("Type", o.mode === "reward" ? `Reward — ${transferFeeBps / 100}% holder tax on every transfer` : "Standard"),
    row(
      "Metadata",
      o["metadata-uri"]
        ? `your own: ${o["metadata-uri"]}`
        : `${image.name} (${Math.round(image.bytes.length / 1024)} KB) + metadata → Arweave, free` +
            (allowance != null ? ` (${(allowance / 1024 / 1024).toFixed(1)} MiB of free allowance left)` : ""),
    ),
    row("Raise to graduate", `${num(pricing.raiseDisplayUnits, 4)} ${quote.symbol} (${usd(summary.raise.usd)})`),
    row("Market cap", `opens ${usd(pricing.startMarketCapUsd)} → graduates ${usd(pricing.graduationMarketCapUsd)}`),
    row(
      "Dev buy",
      lamports === 0n
        ? "none"
        : funding.kind === "swap"
          ? `${num(summary.devBuySol)} SOL → swapped to ≥ ${num(Number(fromRaw(funding.quoteRaw, launchable.quoteDecimals)) * launchable.quoteUiMultiplier)} ${quote.symbol} first (separate transaction)`
          : `${num(summary.devBuySol)} SOL`,
    ),
  ];

  /* ------------------------------ dry run ------------------------------ */
  if (!o.send) {
    // No upload on a dry run: nothing is stored on Arweave until the user commits.
    const uri = o["metadata-uri"] ?? "https://ipfs.io/ipfs/bafkreidryrunplaceholderxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";
    // With a swap-funded dev buy the quote tokens don't exist yet, so the launch is simulated without the buy.
    const built = await buildLaunch(connection, { config, launchable, pricing, creator, token, uri, devBuy: funding.kind === "swap" ? null : funding, transferFeeBps });
    const launchSim = await simulateLaunch(connection, built, keypair);
    const fundingSim = funding.kind === "swap" ? await simulateFunding(connection, funding) : null;
    const ok = launchSim.ok && (!fundingSim || fundingSim.ok) && !allowanceShort;
    emit(
      { dryRun: true, wouldSucceed: ok, summary, simulation: { launch: launchSim, funding: fundingSim } },
      [
        `DRY RUN — nothing was uploaded or sent.`,
        ...summaryLines,
        fundingSim ? row("Dev-buy swap", fundingSim.ok ? "✓ simulates" : `✗ ${fundingSim.error}`) : null,
        allowanceShort ? row("Metadata upload", "✗ this wallet's free Arweave allowance is used up — pass --metadata-uri <url>") : null,
        row("Launch", launchSim.ok ? `✓ simulates (${launchSim.computeUnits ?? "?"} CU)${funding.kind === "swap" ? " — dev buy excluded until the swap lands" : ""}` : `✗ ${launchSim.error}`),
        ...(launchSim.logs ?? []).map((l) => `      ${l}`),
        "",
        ok
          ? `Looks good. Re-run the same command with --send${(await termsAccepted()) ? "" : " --accept-terms"} to launch. The artwork and metadata are stored on Arweave, and the transaction signed, only then.`
          : allowanceShort
            ? "Host the metadata JSON yourself and pass --metadata-uri, or launch from launch.trynoah.ai."
            : "Fix the error above before sending. The usual cause is too little SOL — a launch needs ~0.05 SOL plus any dev buy.",
      ],
    );
    return;
  }

  /* -------------------------------- send ------------------------------- */
  // Terms first: nothing is uploaded, signed or spent until they're accepted.
  await requireTerms(o["accept-terms"]);
  console.error(termsNotice());
  // Artwork and metadata go to Arweave first: if that fails, nothing has been signed or spent.
  let uri = o["metadata-uri"];
  let imageUrl = null;
  if (!uri) ({ metadataUrl: uri, imageUrl } = await uploadMetadata({ keypair, token, image, config }));

  let fundingSignature = null;
  let devBuy = funding.kind === "none" ? null : funding;
  if (funding.kind === "swap") {
    // Rebuilt now: the swap planned above carries a blockhash from before the
    // Arweave upload, which can outlast its ~30 s life ("Blockhash not found").
    const fresh = await planFunding(launchable, lamports, creator);
    // The swap lands first; the launch is built afterwards on a fresh blockhash and spends the swap's minimum.
    fundingSignature = await sendFunding(connection, fresh, keypair);
    devBuy = fresh;
  }
  const built = await buildLaunch(connection, { config, launchable, pricing, creator, token, uri, devBuy, transferFeeBps });
  const mint = built.mint.toBase58();
  let signature;
  try {
    signature = await sendLaunch(connection, built, keypair);
  } catch (e) {
    if (e instanceof UnconfirmedError) {
      throw new Error(`${e.message}\nMint (if it landed): ${mint}. Don't retry until you've checked — a retry creates a second token.`);
    }
    throw e;
  }

  const url = `${config.launchpadUrl}/token/${mint}`;
  emit(
    { dryRun: false, mint, pool: built.pool.toBase58(), signature, fundingSignature, metadataUri: uri, imageUrl, url, summary },
    [
      `✓ Launched ${token.name} ($${token.symbol}).`,
      row("Mint", mint),
      row("Pool", built.pool.toBase58()),
      row("Noah Launchpad", url),
      row("Transaction", solscanTx(signature)),
      fundingSignature ? row("Dev-buy swap", solscanTx(fundingSignature)) : null,
      row("Metadata", uri),
      imageUrl ? row("Artwork", imageUrl) : null,
      "",
      "It can take a minute or two for the token to appear on the launchpad while Raydium indexes it.",
    ],
  );
}

async function cmdToken(o, config) {
  if (!isMint(o.mint)) throw new Error("--mint <token address> is required.");
  const t = await fetchToken(o.mint);
  if (!t) {
    emit({ found: false, mint: o.mint }, [`${o.mint} isn't indexed by Raydium LaunchLab (yet). New launches take a minute or two.`, row("Solscan", solscanToken(o.mint))]);
    return;
  }
  // The current platform config, or the one before it: its tokens are still Noah's.
  const noah =
    Object.values(config.platforms).some((p) => p.id === t.platformInfo?.pubKey) ||
    (config.previousPlatforms ?? []).includes(t.platformInfo?.pubKey);
  const url = `${config.launchpadUrl}/token/${t.mint}`;
  emit(
    { found: true, onNoah: noah, url, token: t },
    [
      `${t.name} ($${t.symbol})${noah ? "" : "  — not launched on Noah"}`,
      row("Mint", t.mint),
      row("Market cap", usd(t.marketCap)),
      row("Curve progress", t.migrateAmmId ? "graduated — trading on Raydium" : `${num(t.finishingRate ?? 0, 2)}%`),
      row("Paired with", `${t.mintB?.symbol} · ${t.mintB?.address}`),
      row("Pool", t.poolId),
      row("Creator", t.creator),
      noah ? row("Noah Launchpad", url) : null,
      row("Solscan", solscanToken(t.mint)),
    ],
  );
}

async function cmdWallet(o, config) {
  const connection = connect(o);
  const owner = resolveSigner(o).publicKey;
  const holdings = await fetchHoldings(connection, owner);
  const known = new Map(config.quotes.map((q) => [q.mint, q.symbol]));
  const list = [...holdings.values()].filter((h) => h.raw > 0n).map((h) => ({ mint: h.mint, symbol: h.mint === WSOL_MINT ? "SOL" : known.get(h.mint) ?? null, amount: fromRaw(h.raw, h.decimals) }));
  emit({ address: owner.toBase58(), holdings: list }, [
    row("Address", owner.toBase58()),
    ...list.map((h) => row(h.symbol ?? `${h.mint.slice(0, 4)}…${h.mint.slice(-4)}`, `${num(h.amount)}${h.symbol ? "" : `  (${h.mint})`}`)),
  ]);
}

async function cmdTrade(o, config, side) {
  if (!isMint(o.mint)) throw new Error("--mint <token address> is required.");
  if (!o.amount) throw new Error("--amount is required: a number, a percentage like 50%, or all.");
  const slippageBps = Math.round(Number(o.slippage) * 100);
  if (!(slippageBps > 0 && slippageBps <= 5000)) throw new Error("--slippage is a percent between 0.01 and 50.");

  const other = side === "buy" ? o.with : o.to;
  const counter = other.toUpperCase() === "SOL" ? { symbol: "SOL", mint: WSOL_MINT } : resolveQuote(config, other);
  const inputMint = side === "buy" ? counter.mint : o.mint;
  const outputMint = side === "buy" ? o.mint : counter.mint;

  const connection = connect(o);
  const { keypair, publicKey: owner } = resolveSigner(o);

  // Until it graduates, a token trades only in its own pair token: the
  // website's rule, and the Launchpad Terms' (7.4). Checked first, so the
  // answer names the right token before any balance is looked at.
  const token = await fetchToken(o.mint).catch(() => null);
  const pairMint = await curvePair(connection, config, o.mint, token?.mintB?.address);
  if (pairMint && counter.mint !== pairMint) {
    const pair = pairMint === WSOL_MINT ? "SOL" : config.quotes.find((q) => q.mint === pairMint)?.symbol ?? pairMint;
    throw new Error(
      `Until this token graduates, it can only be traded in its own pair token, ${pair}. ` +
        `Re-run with ${side === "buy" ? "--with" : "--to"} ${pair}${side === "buy" ? ", and an --amount in " + pair : ""}.`,
    );
  }
  const onCurve = Boolean(pairMint);

  const holdings = await fetchHoldings(connection, owner);
  const holding = holdings.get(inputMint) ?? null;
  const inDecimals = await decimalsOf(connection, inputMint, holdings);
  const outDecimals = await decimalsOf(connection, outputMint, holdings);

  const amountRaw = resolveAmount(o.amount, holding, inDecimals);
  if (amountRaw <= 0n) throw new Error(side === "sell" ? "You don't hold any of this token." : "Amount must be more than zero.");
  if (!holding || amountRaw > holding.raw) {
    throw new Error(`Not enough ${side === "buy" ? counter.symbol : "tokens"}: you have ${holding ? num(fromRaw(holding.raw, inDecimals)) : 0}, the trade needs ${num(fromRaw(amountRaw, inDecimals))}.`);
  }

  const tokenSymbol = token?.symbol ?? `${o.mint.slice(0, 4)}…`;
  const inSymbol = side === "buy" ? counter.symbol : tokenSymbol;
  const outSymbol = side === "buy" ? tokenSymbol : counter.symbol;

  const quote = await quoteSwap(connection, config, { inputMint, outputMint, amountRaw: amountRaw.toString(), slippageBps, onCurve });
  const q = quote.data;
  const lines = [
    row("Wallet", owner.toBase58()),
    row(side === "buy" ? "Pay" : "Sell", `${num(fromRaw(amountRaw, inDecimals))} ${inSymbol}`),
    row("Receive ≈", `${num(fromRaw(BigInt(q.outputAmount), outDecimals))} ${outSymbol}`),
    row("At least", `${num(fromRaw(BigInt(q.otherAmountThreshold), outDecimals))} ${outSymbol} (${Number(o.slippage)}% slippage)`),
    row("Price impact", `${Number(q.priceImpactPct).toFixed(2)}%${q.priceImpactPct >= 5 ? "  ⚠ high" : ""}`),
    row("Route", routeName(quote)),
  ];
  const data = { side, mint: o.mint, input: { mint: inputMint, amount: fromRaw(amountRaw, inDecimals) }, output: { mint: outputMint, expected: fromRaw(BigInt(q.outputAmount), outDecimals), minimum: fromRaw(BigInt(q.otherAmountThreshold), outDecimals) }, priceImpactPct: q.priceImpactPct, route: quote.curve ? "curve" : "router" };

  const txs = await buildSwap(connection, quote, owner, holding.account);
  if (!o.send) {
    const sim = await simulateSwap(connection, txs);
    emit({ dryRun: true, wouldSucceed: sim.ok, ...data, simulation: sim }, [
      `DRY RUN — nothing was sent.`,
      ...lines,
      row("Simulation", sim.ok ? "✓ would succeed" : `✗ ${sim.error}`),
      "",
      sim.ok
        ? `Re-run with --send${(await termsAccepted()) ? "" : " --accept-terms"} to trade. It's re-priced at that moment.`
        : "Fix the error above before sending.",
    ]);
    return;
  }

  await requireTerms(o["accept-terms"]);
  console.error(termsNotice());
  // Price again right before sending: the one shown may be seconds old.
  const fresh = await quoteSwap(connection, config, { inputMint, outputMint, amountRaw: amountRaw.toString(), slippageBps, onCurve });
  const signature = await sendSwap(connection, await buildSwap(connection, fresh, owner, holding.account), keypair);
  emit({ dryRun: false, signature, ...data }, [`✓ ${side === "buy" ? "Bought" : "Sold"}.`, ...lines, row("Transaction", solscanTx(signature))]);
}

/* -------------------------------------------------------------------------- */
/*                                    Main                                    */
/* -------------------------------------------------------------------------- */

export async function main(argv = process.argv.slice(2)) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (e) {
    console.error(`${e.message}\n\nRun with --help for usage.`);
    process.exit(2);
  }
  const o = parsed.values;
  const [command] = parsed.positionals;
  JSON_OUT = o.json;

  if (o.version) return console.log(VERSION);
  if (o.help || !command) return console.log(HELP);

  try {
    const config = await loadConfig({ offline: o.offline });
    switch (command) {
      case "quotes":
        return await cmdQuotes(o, config);
      case "check":
        return await cmdCheck(o, config);
      case "launch":
        return await cmdLaunch(o, config);
      case "token":
        return await cmdToken(o, config);
      case "wallet":
        return await cmdWallet(o, config);
      case "buy":
      case "sell":
        return await cmdTrade(o, config, command);
      default:
        throw new Error(`Unknown command "${command}". Run with --help.`);
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (JSON_OUT) console.log(JSON.stringify({ ok: false, error: message }, null, 2));
    else console.error(`✗ ${message}`);
    process.exit(1);
  }
}

main();
