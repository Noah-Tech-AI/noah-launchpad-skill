/**
 * Launching a token on Noah Launchpad: a Raydium LaunchLab bonding curve
 * attributed to Noah's platform config. The same pipeline launch.trynoah.ai
 * runs in the browser, for a local keypair instead of a wallet extension.
 *
 * Order matters and is the same as the site's:
 *   1. checkLaunchable  — is the quote one of Noah's pairs, with its allow-list
 *                         entry and curve rule on chain?
 *   2. priceLaunch      — the pair's fixed raise, and its dollar value
 *   3. metadata         — image + metadata JSON to Arweave through Turbo, signed by
 *                         the user's keypair (or use --metadata-uri)
 *   4. build            — create instruction (+ optional dev buy), in one transaction
 *   5. simulate or send
 *
 * Nothing is sent unless the caller passes `send: true`.
 */

import BN from "bn.js";
import bs58 from "bs58";
import { readFileSync, statSync } from "node:fs";
import { basename, extname } from "node:path";
import { TurboFactory } from "@ardrive/turbo-sdk";
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  VersionedTransaction,
} from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  createSyncNativeInstruction,
} from "@solana/spl-token";
import {
  buyExactInInstruction,
  getATAAddress,
  getPdaCreatorVault,
  getPdaLaunchpadAuth,
  getPdaLaunchpadConfigId,
  getPdaLaunchpadPoolId,
  getPdaLaunchpadVaultId,
  getPdaPlatformAllowConfig,
  getPdaPlatformCurveRule,
  getPdaPlatformVault,
  initializeWithToken2022,
  LaunchpadConfig,
  PlatformConfig,
} from "@raydium-io/raydium-sdk-v2";

/*
 * Noah's launch rules (enforced on chain; platform CB5x…4frV since v2, 6LPF…2hMk before it):
 * only the pairs in config.quotes, each against its own globalConfig, with the
 * standard curve, zero vesting, the pair's raise (SOL: exactly 85 SOL), and the
 * pair's allow-list entry + curve rule as the create instruction's last two
 * accounts. Otherwise LaunchLab rejects the launch (6018 / 6025 / 3012).
 */
const SOL_RAISE_RAW = "85000000000";
const INIT_T22_DISCRIMINATOR = "25be7ede2c9aab11";
import { TOKEN_2022_PROGRAM, TOKEN_PROGRAM, WSOL_MINT, readMint, sendAndConfirm, simulationSummary } from "./solana.mjs";

// api.jup.ag replaced lite-api.jup.ag, which Jupiter is phasing out (same paths, keyless).
const JUP_PRICE = "https://api.jup.ag/price/v3";
const JUP_SWAP = "https://api.jup.ag/swap/v1";
/**
 * Turbo stores data items of up to 105 KiB for free, out of a 10 MiB lifetime
 * allowance per wallet and per network. Images are capped a little below that
 * so the data item's own header still fits.
 */
const FREE_ITEM_MAX_BYTES = 105 * 1024;
export const IMAGE_MAX_BYTES = 100 * 1024;
const DEFAULT_ARWEAVE_GATEWAY = "https://turbo-gateway.com";

/**
 * Compute units: creating a Token-2022 mint + vaults runs past the 200k default.
 * Kept near real use (mainnet launches used 168k, 176k and, with a dev buy on a
 * Token-2022 pair, 206k), because the priority fee is paid on the LIMIT.
 */
const CREATE_CU = 300_000;
const CREATE_WITH_BUY_CU = 400_000;

/**
 * Priority fee, micro-lamports per compute unit: Raydium's suggested "high"
 * tier, never below StonkFun's usual 50,000 nor above its highest seen
 * 3,000,000. ~0.00002 SOL on a launch at the floor. Same rule as the site.
 */
const PRIORITY_FEE_API = "https://api-v3.raydium.io/main/auto-fee";
const PRIORITY_FEE_FLOOR = 50_000;
const PRIORITY_FEE_CAP = 3_000_000;

export async function priorityFeeMicroLamports() {
  try {
    const h = Number((await (await fetch(PRIORITY_FEE_API)).json())?.data?.default?.h);
    if (!Number.isFinite(h) || h <= 0) return PRIORITY_FEE_FLOOR;
    return Math.min(Math.max(Math.round(h), PRIORITY_FEE_FLOOR), PRIORITY_FEE_CAP);
  } catch {
    return PRIORITY_FEE_FLOOR;
  }
}

/** Opening price is this fraction of the graduation price on every LaunchLab constant curve. Preview only. */
const START_TO_GRADUATION = 1 / 14.693827;

/** A dev buy paid in SOL against a non-SOL quote swaps first; the buy spends the swap's guaranteed minimum. */
const FUNDING_SLIPPAGE_BPS = 300;

/* -------------------------------------------------------------------------- */
/*                                   Check                                    */
/* -------------------------------------------------------------------------- */

/**
 * Everything needed to build a create instruction against `quoteMint` in
 * `mode`, or why it can't be launched against.
 */
export async function checkLaunchable(connection, config, quoteMint, mode) {
  const program = new PublicKey(config.program);
  if (mode === "reward") throw new Error("Noah's launch rules reject any transfer tax, so reward (holder-tax) launches aren't available. Launch with --mode standard.");
  const platform = config.platforms[mode];
  if (!platform) throw new Error(`Unknown mode "${mode}" — use standard.`);
  const platformId = new PublicKey(platform.id);

  const pair = config.quotes.find((q) => q.mint === quoteMint);
  if (!pair?.globalConfig || !pair.raise) {
    return { ok: false, reason: "Noah's launch rules only allow its listed pairs. Run `quotes` to see them." };
  }

  let quote;
  try {
    quote = { key: new PublicKey(quoteMint), ...(await readMint(connection, quoteMint)) };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
  // The raise is raw units in these decimals; a mismatch would size it off by powers of ten.
  if (quote.program.toBase58() !== pair.quoteTokenProgram || quote.decimals !== pair.decimals) {
    return { ok: false, reason: `${pair.symbol} has changed on chain since Noah's pair list was written.` };
  }

  const configId = new PublicKey(pair.globalConfig);
  if (!getPdaLaunchpadConfigId(program, quote.key, 0, 0).publicKey.equals(configId)) {
    return { ok: false, reason: `Noah's global config for ${pair.symbol} doesn't match the derived one.` };
  }
  const allowId = getPdaPlatformAllowConfig(program, platformId, configId).publicKey;
  const ruleId = getPdaPlatformCurveRule(program, platformId, configId).publicKey;

  const [platformAcc, configAcc, allowAcc, ruleAcc] = await connection.getMultipleAccountsInfo([platformId, configId, allowId, ruleId]);
  if (!platformAcc) return { ok: false, reason: `Noah's ${mode} platform account wasn't found on chain.` };
  if (!configAcc) return { ok: false, reason: "Raydium hasn't created a LaunchLab config for this quote token." };
  if (!allowAcc || !ruleAcc) return { ok: false, reason: `Noah hasn't enabled launches against ${pair.symbol} yet.` };

  const platformInfo = PlatformConfig.decode(platformAcc.data);
  const cfg = LaunchpadConfig.decode(configAcc.data);
  if (BigInt(pair.raise) < BigInt(cfg.minFundRaisingB.toString())) {
    return { ok: false, reason: `Raydium's minimum raise for ${pair.symbol} is now above Noah's.` };
  }

  return {
    ok: true,
    program,
    quoteMint: quote.key,
    quoteProgram: quote.program,
    quoteDecimals: quote.decimals,
    quoteUiMultiplier: quote.uiMultiplier,
    configId,
    platformId,
    allowConfigId: allowId,
    curveRuleId: ruleId,
    /** The pair's fixed raise, raw units of the quote token. */
    raiseRaw: pair.raise,
    fees: {
      // millionths → percent
      curveTradeFeePct: Number(cfg.tradeFeeRate.toString()) / 1e4,
      platformFeePct: Number(platformInfo.feeRate.toString()) / 1e4,
      creatorFeePct: Number(platformInfo.creatorFeeRate.toString()) / 1e4,
    },
    mode,
  };
}

/* -------------------------------------------------------------------------- */
/*                                   Price                                    */
/* -------------------------------------------------------------------------- */

async function usdPrices(mints) {
  const res = await fetch(`${JUP_PRICE}?ids=${[...new Set(mints)].join(",")}`);
  if (!res.ok) throw new Error(`Couldn't fetch prices from Jupiter (${res.status}).`);
  const json = await res.json();
  return (mint) => (json?.[mint]?.usdPrice > 0 ? json[mint].usdPrice : null);
}

/**
 * The raise, `totalFundRaisingB`, as a RAW amount of the quote token, and what
 * it's worth.
 *
 * The single most dangerous number in a launch: Raydium's default is 85 SOL in
 * lamports, which on an 8-decimal token means 850 units (~$650k). So it's
 * never computed: each pair's raise is fixed in the config (`quotes[].raise`)
 * and checked on chain to the base unit: 85 SOL, 5,000 USDC, 7.5 ZEC and so on. Live
 * prices only give the dollar preview.
 */
export async function priceLaunch(config, launchable) {
  const quoteMint = launchable.quoteMint.toBase58();
  const price = await usdPrices([WSOL_MINT, quoteMint]);
  const solUsd = price(WSOL_MINT);
  const quoteUsd = price(quoteMint);
  if (!solUsd || !quoteUsd) throw new Error("Couldn't price this quote token right now — try again shortly.");

  // One ON-CHAIN unit is worth the displayed price × the mint's multiplier (split stocks: SNDK 8×).
  const quoteUnitUsd = quoteUsd * launchable.quoteUiMultiplier;
  const raw = BigInt(launchable.raiseRaw);

  const raiseUnits = Number(raw) / 10 ** launchable.quoteDecimals;
  const migrateFraction = 1 - Number(config.curve.totalSellA) / Number(config.curve.supply);
  const graduationMarketCapUsd = (raiseUnits * quoteUnitUsd) / migrateFraction;

  return {
    raiseRaw: raw.toString(),
    /** On-chain units (raw ÷ 10^decimals). */
    raiseUnits,
    /** As wallets and Jupiter show it: raiseUnits × the multiplier. */
    raiseDisplayUnits: raiseUnits * launchable.quoteUiMultiplier,
    raiseUsd: raiseUnits * quoteUnitUsd,
    quoteUsd,
    quoteUnitUsd,
    solUsd,
    graduationMarketCapUsd,
    startMarketCapUsd: graduationMarketCapUsd * START_TO_GRADUATION,
  };
}

/* -------------------------------------------------------------------------- */
/*                                  Metadata                                  */
/* -------------------------------------------------------------------------- */

const MIME = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" };

export function readImage(config, path) {
  const type = MIME[extname(path).toLowerCase()];
  if (!type || !config.limits.imageTypes.includes(type)) throw new Error("Image must be a .png, .jpg or .webp file.");
  let size;
  try {
    size = statSync(path).size;
  } catch {
    throw new Error(`Image not found: ${path}`);
  }
  if (size > IMAGE_MAX_BYTES) {
    throw new Error(
      `Image is ${Math.round(size / 1024)} KB; it must be under ${IMAGE_MAX_BYTES / 1024} KB to store on Arweave for free. ` +
        "Export it as a 512×512 WebP or JPEG (usually 20–60 KB) and try again.",
    );
  }
  return { bytes: readFileSync(path), type, name: basename(path) };
}

/** Bytes of Turbo's free upload allowance left for `address` (null if Turbo can't be asked). */
export async function freeUploadAllowance(address) {
  try {
    const { bytesRemaining } = await TurboFactory.unauthenticated({ token: "solana" }).getFreeStatus(address);
    return Number(bytesRemaining);
  } catch {
    return null;
  }
}

/**
 * Stores the image, then the metadata JSON naming it, on Arweave through
 * Turbo — each upload signed locally by the user's keypair (it signs the data,
 * not a transaction, and moves no funds). Returns both URLs; the metadata URL
 * is the create instruction's `uri`, where Raydium, wallets and explorers read
 * the token's name and icon from.
 *
 * Only Turbo's free tier is used: the default funding mode spends existing
 * credits and never tops up from the wallet, so nothing is paid here.
 */
export async function uploadMetadata({ keypair, token, image, config }) {
  const gateway = (config.arweaveGateway || DEFAULT_ARWEAVE_GATEWAY).replace(/\/$/, "");
  const turbo = TurboFactory.authenticated({
    privateKey: bs58.encode(keypair.secretKey),
    token: "solana",
    // Another Turbo-compatible upload service, e.g. a self-hosted one or a local mock in tests.
    ...(process.env.TURBO_UPLOAD_URL && { uploadServiceConfig: { url: process.env.TURBO_UPLOAD_URL } }),
  });

  const put = async (data, contentType, title) => {
    if (data.length > FREE_ITEM_MAX_BYTES) throw new Error(`${title} is too large to store for free (${Math.round(data.length / 1024)} KB).`);
    try {
      const { id } = await turbo.upload({
        data,
        dataItemOpts: {
          tags: [
            { name: "Content-Type", value: contentType }, // gateways serve it with this type
            { name: "App-Name", value: "noah-launch-skill" },
            { name: "Title", value: title },
          ],
        },
      });
      return `${gateway}/${id}`;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/insufficient|402|payment required|balance/i.test(msg)) {
        throw new Error(
          "This wallet has used up Turbo's free upload allowance (10 MiB per wallet and network). " +
            "Host the metadata yourself and pass --metadata-uri <url>, or launch from launch.trynoah.ai.",
        );
      }
      throw new Error(`Couldn't store the ${title.toLowerCase()} on Arweave: ${msg}`);
    }
  };

  const imageUrl = await put(Buffer.from(image.bytes), image.type, `${token.symbol} logo`);

  // The shape Raydium's own uploader writes, so every indexer already understands it.
  const json = Object.fromEntries(
    Object.entries({
      name: token.name,
      symbol: token.symbol,
      description: token.description ?? "",
      image: imageUrl,
      website: token.website,
      twitter: token.twitter,
      telegram: token.telegram,
      createdOn: config.launchpadUrl,
    }).filter(([k, v]) => k === "description" || (v != null && v !== "")),
  );
  const metadataUrl = await put(Buffer.from(JSON.stringify(json)), "application/json", `${token.symbol} metadata`);

  return { imageUrl, metadataUrl };
}

/* -------------------------------------------------------------------------- */
/*                               Dev-buy funding                              */
/* -------------------------------------------------------------------------- */

/**
 * How a dev buy denominated in SOL reaches the curve:
 *   - quote is SOL: the buy wraps native SOL itself (inside the launch tx)
 *   - otherwise:    a Jupiter swap SOL → quote runs first, and the buy spends
 *                   the swap's post-slippage minimum, so it can never come up short
 */
export async function planFunding(launchable, lamports, owner) {
  if (lamports === 0n) return { kind: "none", quoteRaw: 0n };
  if (launchable.quoteMint.toBase58() === WSOL_MINT) return { kind: "wrap", quoteRaw: lamports };

  const url = `${JUP_SWAP}/quote?inputMint=${WSOL_MINT}&outputMint=${launchable.quoteMint.toBase58()}&amount=${lamports}&slippageBps=${FUNDING_SLIPPAGE_BPS}&swapMode=ExactIn`;
  const quote = await (await fetch(url)).json();
  if (!quote?.otherAmountThreshold) throw new Error(`No SOL → quote swap route for the dev buy${quote?.error ? `: ${quote.error}` : ""}.`);

  const res = await fetch(`${JUP_SWAP}/swap`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ quoteResponse: quote, userPublicKey: owner.toBase58(), wrapAndUnwrapSol: true, dynamicComputeUnitLimit: true }),
  });
  const { swapTransaction } = await res.json();
  if (!swapTransaction) throw new Error("Jupiter returned no swap transaction for the dev buy.");

  return {
    kind: "swap",
    quoteRaw: BigInt(quote.otherAmountThreshold),
    expectedRaw: BigInt(quote.outAmount),
    priceImpactPct: Number(quote.priceImpactPct) * 100 || 0,
    transaction: VersionedTransaction.deserialize(Buffer.from(swapTransaction, "base64")),
  };
}

/* -------------------------------------------------------------------------- */
/*                                   Build                                    */
/* -------------------------------------------------------------------------- */

/**
 * The launch transaction: create (+ dev buy). Signed by the creator AND the
 * fresh mint keypair (the mint is initialised by the instruction).
 */
export async function buildLaunch(connection, { config, launchable, pricing, creator, token, uri, devBuy, transferFeeBps }) {
  assertShape(config, launchable, transferFeeBps);

  const { program, quoteMint, platformId, configId } = launchable;
  const mintKeypair = Keypair.generate();
  const mint = mintKeypair.publicKey;
  const pool = getPdaLaunchpadPoolId(program, mint, quoteMint).publicKey;
  const auth = getPdaLaunchpadAuth(program).publicKey;
  const vaultA = getPdaLaunchpadVaultId(program, pool, mint).publicKey;
  const vaultB = getPdaLaunchpadVaultId(program, pool, quoteMint).publicKey;

  const create = initializeWithToken2022(
    program,
    creator, // payer
    creator, // creator — fees are attributed to this wallet
    configId,
    platformId, // Noah's platform: this is what lists the token on launch.trynoah.ai
    auth,
    pool,
    mint,
    quoteMint,
    vaultA,
    vaultB,
    launchable.quoteProgram, // the quote's OWN token program — Token-2022 for every xStock
    config.curve.baseDecimals,
    token.name,
    token.symbol,
    uri,
    {
      type: config.curve.type,
      migrateType: config.curve.migrateType,
      supply: new BN(config.curve.supply),
      totalSellA: new BN(config.curve.totalSellA),
      totalFundRaisingB: new BN(pricing.raiseRaw),
    },
    new BN(0), // vesting: always 0, Noah never locks tokens (the rule rejects it)
    new BN(0),
    new BN(0),
    config.curve.cpmmCreatorFeeOn,
    // `maxinumFee` is the SDK's spelling. A correctly spelled key is silently
    // ignored and yields a zero-rate extension that taxes nobody.
    transferFeeBps != null ? { transferFeeBasePoints: transferFeeBps, maxinumFee: new BN(config.platforms.reward.maxFeeRaw) } : undefined,
    launchable.allowConfigId, // Noah's rules: the pair's allow-list entry…
    launchable.curveRuleId, // …and curve rule, appended last, read-only
  );
  // The SDK once hard-coded classic SPL at index 11; a wrong program there makes a pool that can't trade.
  if (!create.keys[11]?.pubkey.equals(launchable.quoteProgram)) {
    throw new Error("Aborted: the Raydium SDK's create-instruction layout changed (quote program slot). Update the skill.");
  }
  assertNoahShape(create, launchable, pricing);

  const tx = new Transaction();
  const buying = devBuy && devBuy.quoteRaw > 0n;
  tx.add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: buying ? CREATE_WITH_BUY_CU : CREATE_CU }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: await priorityFeeMicroLamports() }),
  );
  tx.add(create);
  if (buying) for (const ix of await devBuyInstructions(connection, launchable, creator, mint, pool, devBuy)) tx.add(ix);

  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;
  tx.lastValidBlockHeight = lastValidBlockHeight;
  tx.feePayer = creator;

  return { transaction: tx, mintKeypair, mint, pool };
}

/**
 * The dev buy, inside the create transaction: nothing can trade ahead of it, so
 * `minAmountA` is 0. The creator's base-token account is opened first (the mint
 * is brand new). A SOL-quoted buy wraps native SOL into a temporary wSOL
 * account and closes it afterwards, returning any remainder as SOL.
 */
async function devBuyInstructions(connection, launchable, creator, mint, pool, devBuy) {
  const { program, quoteMint, quoteProgram, configId, platformId } = launchable;
  const baseAta = getATAAddress(creator, mint, TOKEN_2022_PROGRAM).publicKey;
  const quoteAta = getATAAddress(creator, quoteMint, quoteProgram).publicKey;
  const ixs = [createAssociatedTokenAccountIdempotentInstruction(creator, baseAta, creator, mint, TOKEN_2022_PROGRAM)];

  let closeWsol = false;
  if (devBuy.kind === "wrap") {
    // Only close the wSOL account afterwards if we opened it — never unwrap wSOL the user already held.
    closeWsol = !(await connection.getAccountInfo(quoteAta));
    ixs.push(
      createAssociatedTokenAccountIdempotentInstruction(creator, quoteAta, creator, quoteMint, TOKEN_PROGRAM),
      SystemProgram.transfer({ fromPubkey: creator, toPubkey: quoteAta, lamports: devBuy.quoteRaw }),
      createSyncNativeInstruction(quoteAta),
    );
  }

  ixs.push(
    buyExactInInstruction(
      program,
      creator,
      getPdaLaunchpadAuth(program).publicKey,
      configId,
      platformId,
      pool,
      baseAta,
      quoteAta,
      getPdaLaunchpadVaultId(program, pool, mint).publicKey,
      getPdaLaunchpadVaultId(program, pool, quoteMint).publicKey,
      mint,
      quoteMint,
      TOKEN_2022_PROGRAM, // base mint is always Token-2022
      quoteProgram,
      getPdaPlatformVault(program, platformId, quoteMint).publicKey, // keyed by THIS pool's platform
      getPdaCreatorVault(program, creator, quoteMint).publicKey,
      new BN(devBuy.quoteRaw.toString()),
      new BN(0),
    ),
  );
  if (closeWsol) ixs.push(createCloseAccountInstruction(quoteAta, creator, creator));
  return ixs;
}

/**
 * Standard and reward launches must match their platform, or the program
 * rejects them with an opaque 6025 after signing. Checked up front instead.
 */
function assertShape(config, launchable, transferFeeBps) {
  const reward = config.platforms.reward;
  if (launchable.mode === "reward") {
    if (!reward) throw new Error("Noah's launch rules reject any transfer tax, so reward (holder-tax) launches aren't available. Launch with --mode standard.");
    if (!launchable.platformId.equals(new PublicKey(reward.id))) throw new Error("Reward launch resolved to the wrong platform.");
    if (!reward.taxBps.includes(transferFeeBps)) {
      throw new Error(`Holder tax must be one of: ${reward.taxBps.map((b) => `${b} bps (${b / 100}%)`).join(", ")}.`);
    }
  } else if (transferFeeBps != null) {
    throw new Error("A standard launch has no holder tax — drop --tax, or use --mode reward.");
  }
}

const u64At = (data, offset) => Buffer.from(data).readBigUInt64LE(offset);

/**
 * Reads the encoded create instruction back and checks it against Noah's
 * launch rules, so a launch the program would reject never gets signed. The
 * data ends with the curve (26 bytes: index u8, supply, totalSellA, raise u64s,
 * migrateType u8) and the tail (36 bytes: locked, cliff, unlock u64s, cpmmFeeOn
 * u8, feeOption u8, bps u16, maxFee u64).
 */
function assertNoahShape(ix, launchable, pricing) {
  const fail = (what) => {
    throw new Error(`Aborted before signing: ${what}. Nothing was sent.`);
  };
  const data = ix.data;
  if (Buffer.from(data.subarray(0, 8)).toString("hex") !== INIT_T22_DISCRIMINATOR) fail("unexpected launch instruction");
  if (pricing.raiseRaw !== launchable.raiseRaw) fail("the raise doesn't match Noah's for this pair");
  if (launchable.quoteMint.toBase58() === WSOL_MINT && launchable.raiseRaw !== SOL_RAISE_RAW) fail("a SOL pair must raise exactly 85 SOL");

  const tail = data.length - 36;
  const curve = tail - 26;
  if (data[curve] !== 0) fail("the curve isn't constant-product");
  if (u64At(data, curve + 1) !== 1_000_000_000_000_000n) fail("the supply isn't 1,000,000,000");
  if (u64At(data, curve + 9) !== 793_100_000_000_000n) fail("the curve doesn't sell 79.31% of supply");
  if (u64At(data, curve + 17) !== BigInt(launchable.raiseRaw)) fail("the encoded raise doesn't match Noah's");
  if (data[curve + 25] !== 1) fail("the curve doesn't graduate to a Raydium CPMM pool");
  if (u64At(data, tail) !== 0n || u64At(data, tail + 8) !== 0n || u64At(data, tail + 16) !== 0n) fail("vesting must be zero");
  // Creator fee after graduation in the quote token only (0 = OnlyTokenB), never both tokens (1).
  if (data[tail + 24] !== 0) fail("the creator fee must be paid in the quote token");
  if (launchable.mode === "standard" && data[tail + 25] !== 0) fail("a standard launch can't carry a transfer fee");

  const n = ix.keys.length;
  if (!ix.keys[n - 2]?.pubkey.equals(launchable.allowConfigId) || !ix.keys[n - 1]?.pubkey.equals(launchable.curveRuleId)) {
    fail("Noah's rule accounts are missing");
  }
}

/* -------------------------------------------------------------------------- */
/*                               Simulate / send                              */
/* -------------------------------------------------------------------------- */

/** Simulates the launch. Without the creator's keypair (a --wallet preview), signatures aren't checked. */
export async function simulateLaunch(connection, built, creatorKeypair) {
  if (creatorKeypair) {
    return simulationSummary(await connection.simulateTransaction(built.transaction, [creatorKeypair, built.mintKeypair]));
  }
  const tx = new VersionedTransaction(built.transaction.compileMessage());
  return simulationSummary(await connection.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true }));
}

export async function sendLaunch(connection, built, creatorKeypair) {
  built.transaction.sign(creatorKeypair, built.mintKeypair);
  return sendAndConfirm(connection, built.transaction.serialize());
}

export async function sendFunding(connection, funding, creatorKeypair) {
  funding.transaction.sign([creatorKeypair]);
  return sendAndConfirm(connection, funding.transaction.serialize());
}

export async function simulateFunding(connection, funding) {
  const sim = await connection.simulateTransaction(funding.transaction, { sigVerify: false, replaceRecentBlockhash: true });
  return simulationSummary(sim);
}
