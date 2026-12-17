/**
 * Buying and selling a Noah token.
 *
 * Until it graduates, a token trades only in its own pair token (the same rule
 * as the website and the Launchpad Terms, 7.4), straight on LaunchLab
 * (curve.mjs). `curvePair` finds the pair on chain, and the CLI refuses any
 * other token with a sentence naming the right one. Raydium's trade router
 * could fold a second swap in, but it pays LaunchLab's old fee vaults on curve
 * trades, which Raydium rejects from 21 Dec 2026, 13:00 UTC.
 *
 * A curve trade never falls back to the router. A pool that can't be read is
 * an error to show, not a reason to send the trade another way: the fallback
 * used to hide exactly that, and paid the old vaults (18 Dec 2026).
 *
 * Only a graduated token goes through Raydium's trade router: it trades in
 * its Raydium pool, which the vault change doesn't touch.
 */

import { PublicKey, VersionedTransaction } from "@solana/web3.js";
import { TOKEN_2022_PROGRAM, TOKEN_PROGRAM, WSOL_MINT, readMint, sendAndConfirm, simulationSummary } from "./solana.mjs";
import { priorityFeeMicroLamports } from "./launch.mjs";
import { AMOUNT_TOO_SMALL, buildCurveSwap, curvePairOf, quoteCurveSwap } from "./curve.mjs";

const TRADE_API = "https://transaction-v1.raydium.io";
const LAUNCH_MINT_API = "https://launch-mint-v1.raydium.io";

/** SOL kept back when selling "all" of a SOL balance — fees and any account the swap opens. */
export const SOL_RESERVE_LAMPORTS = 10_000_000n;

/* -------------------------------------------------------------------------- */
/*                                  Balances                                  */
/* -------------------------------------------------------------------------- */

/** Native SOL (under the wSOL mint, as the router names it) plus every SPL / Token-2022 balance. */
export async function fetchHoldings(connection, owner) {
  const [lamports, spl, t22] = await Promise.all([
    connection.getBalance(owner),
    connection.getParsedTokenAccountsByOwner(owner, { programId: TOKEN_PROGRAM }),
    connection.getParsedTokenAccountsByOwner(owner, { programId: TOKEN_2022_PROGRAM }),
  ]);
  const out = new Map([[WSOL_MINT, { mint: WSOL_MINT, account: owner.toBase58(), raw: BigInt(lamports), decimals: 9 }]]);
  for (const { pubkey, account } of [...spl.value, ...t22.value]) {
    const { mint, tokenAmount } = account.data.parsed.info;
    if (mint === WSOL_MINT) continue;
    const raw = BigInt(tokenAmount.amount);
    const prev = out.get(mint);
    if (!prev || raw > prev.raw) out.set(mint, { mint, account: pubkey.toBase58(), raw, decimals: tokenAmount.decimals });
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/*                                   Tokens                                   */
/* -------------------------------------------------------------------------- */

/** A LaunchLab token as Raydium indexes it, or null if it isn't indexed (yet). */
export async function fetchToken(mint) {
  const res = await fetch(`${LAUNCH_MINT_API}/get/by/mints?ids=${mint}`);
  if (!res.ok) throw new Error(`Raydium's token API answered ${res.status}.`);
  const body = await res.json();
  return body?.data?.rows?.[0] ?? null;
}

/* -------------------------------------------------------------------------- */
/*                                  Amounts                                   */
/* -------------------------------------------------------------------------- */

/** "1.5" → raw bigint at `decimals`, without floating-point drift. */
export function toRaw(value, decimals) {
  const s = String(value).trim();
  if (!/^\d*\.?\d*$/.test(s) || s === "" || s === ".") throw new Error(`"${value}" isn't an amount.`);
  const [whole = "0", fraction = ""] = s.split(".");
  return BigInt(`${whole}${(fraction + "0".repeat(decimals)).slice(0, decimals)}`.replace(/^0+(?=\d)/, "") || "0");
}

export const fromRaw = (raw, decimals) => Number(raw) / 10 ** decimals;

/**
 * An amount flag against a balance: a number, "50%", or "all"/"max".
 * SOL keeps a reserve for fees on "all" and percentages.
 */
export function resolveAmount(input, holding, decimals) {
  const s = String(input ?? "").trim().toLowerCase();
  const reserve = holding?.mint === WSOL_MINT ? SOL_RESERVE_LAMPORTS : 0n;
  const spendable = holding ? (holding.raw > reserve ? holding.raw - reserve : 0n) : 0n;
  if (s === "all" || s === "max") return spendable;
  if (s.endsWith("%")) {
    const pct = Number(s.slice(0, -1));
    if (!(pct > 0 && pct <= 100)) throw new Error(`"${input}" isn't a percentage between 0 and 100.`);
    return (spendable * BigInt(Math.round(pct * 100))) / 10_000n;
  }
  return toRaw(s, decimals);
}

/** Decimals for a mint: from the wallet if held, else read from chain. */
export async function decimalsOf(connection, mint, holdings) {
  if (mint === WSOL_MINT) return 9;
  return holdings?.get(mint)?.decimals ?? (await readMint(connection, mint)).decimals;
}

/* -------------------------------------------------------------------------- */
/*                               Quote and swap                               */
/* -------------------------------------------------------------------------- */

const ROUTER_ERRORS = {
  ROUTE_NOT_FOUND: "No route for this pair right now.",
  INSUFFICIENT_LIQUIDITY: "Not enough liquidity for this size — try a smaller amount.",
  AMOUNT_TOO_SMALL,
  REQ_AMOUNT_ERROR: AMOUNT_TOO_SMALL,
};

/** What a failed chain read becomes: a sentence, and the promise that nothing was routed around it. */
const curveReadFailed = (e) =>
  new Error(
    `Couldn't read this token's bonding curve from the Solana RPC (${String(e?.message ?? e).replace(/\s+/g, " ").slice(0, 140)}). ` +
      `Nothing was sent. Try again, or pass --rpc <url> for another endpoint.`,
  );

/**
 * The pair token `tokenMint` trades in while it is on its curve, or null once
 * it has graduated (or was never on one of Noah's pairs). `pairHint` is the
 * pair Raydium's listing names, for a token on a pair Noah no longer offers.
 */
export async function curvePair(connection, config, tokenMint, pairHint) {
  try {
    return await curvePairOf(connection, new PublicKey(config.program), tokenMint, [pairHint, ...config.quotes.map((q) => q.mint), WSOL_MINT]);
  } catch (e) {
    throw curveReadFailed(e);
  }
}

/**
 * Prices the trade: on the token's curve while it has one (`onCurve`, from
 * `curvePair`), else through the router. A curve quote carries `curve`;
 * `buildSwap` reads it. The curve answers null only when the pool left its
 * curve since `curvePair` read it, and only that goes on to the router.
 */
export async function quoteSwap(connection, config, { inputMint, outputMint, amountRaw, slippageBps, onCurve }) {
  if (onCurve) {
    let curve;
    try {
      curve = await quoteCurveSwap(connection, new PublicKey(config.program), { inputMint, outputMint, amountRaw, slippageBps });
    } catch (e) {
      if (e instanceof Error && e.message === AMOUNT_TOO_SMALL) throw e;
      throw curveReadFailed(e);
    }
    if (curve) return curve;
  }
  const url = `${TRADE_API}/compute/swap-base-in?inputMint=${inputMint}&outputMint=${outputMint}&amount=${amountRaw}&slippageBps=${slippageBps}&txVersion=V0`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Raydium's router answered ${res.status}.`);
  const body = await res.json();
  if (!body.success) throw new Error(ROUTER_ERRORS[body.msg] ?? `Couldn't price the trade (${body.msg ?? "unknown error"}).`);
  return body;
}

/** Same rule as launches (see `priorityFeeMicroLamports` in launch.mjs). */
async function priorityFee() {
  return String(await priorityFeeMicroLamports());
}

/** Which path a quote takes, for the summary shown to the user. */
export const routeName = (quote) => (quote.curve ? "LaunchLab curve (direct)" : "Raydium router");

/** The quote turned into transactions for `owner`. SOL is wrapped in and unwrapped out. */
export async function buildSwap(connection, quote, owner, inputAccount) {
  if (quote.curve) return buildCurveSwap(connection, quote, owner, await priorityFeeMicroLamports());
  const solIn = quote.data.inputMint === WSOL_MINT;
  const res = await fetch(`${TRADE_API}/transaction/swap-base-in`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      computeUnitPriceMicroLamports: await priorityFee(),
      swapResponse: quote,
      txVersion: "V0",
      wallet: owner.toBase58(),
      wrapSol: solIn,
      unwrapSol: quote.data.outputMint === WSOL_MINT,
      ...(solIn ? {} : { inputAccount }),
    }),
  });
  const body = await res.json();
  if (!body.success || !body.data?.length) throw new Error(ROUTER_ERRORS[body.msg] ?? `Couldn't build the trade (${body.msg ?? res.status}).`);
  return body.data.map((t) => VersionedTransaction.deserialize(Buffer.from(t.transaction, "base64")));
}

export async function simulateSwap(connection, txs) {
  // Only the first can be simulated meaningfully: later ones depend on it landing.
  const sim = await connection.simulateTransaction(txs[0], { sigVerify: false, replaceRecentBlockhash: true });
  return simulationSummary(sim);
}

/** Signs and sends each transaction in order, confirming each. Returns the last signature. */
export async function sendSwap(connection, txs, keypair) {
  let signature = "";
  for (const tx of txs) {
    tx.sign([keypair]);
    signature = await sendAndConfirm(connection, tx.serialize());
  }
  return signature;
}

export const isMint = (s) => {
  try {
    return Boolean(s) && new PublicKey(s).toBase58() === s;
  } catch {
    return false;
  }
};
