/**
 * Connection, keypair and transaction plumbing.
 *
 * The keypair is read from a file on the user's machine and only ever used to
 * sign locally. Nothing here prints, logs or sends the secret key — only the
 * public key leaves this module.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { getScaledUiAmountConfig, unpackMint } from "@solana/spl-token";

export const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const TOKEN_2022_PROGRAM = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
export const WSOL_MINT = "So11111111111111111111111111111111111111112";

const DEFAULT_RPC = "https://api.mainnet-beta.solana.com";
const DEFAULT_KEYPAIR = "~/.config/solana/id.json";

export function rpcUrl(opts) {
  return opts.rpc || process.env.SOLANA_RPC_URL || DEFAULT_RPC;
}

export function connect(opts) {
  return new Connection(rpcUrl(opts), { commitment: "confirmed" });
}

const expand = (p) => resolve(p.startsWith("~") ? homedir() + p.slice(1) : p);

/**
 * The signer, from a Solana CLI keypair file (a JSON array of 64 bytes).
 * Resolution: --keypair, then $NOAH_KEYPAIR, then the Solana CLI default.
 */
export function loadKeypair(opts) {
  const path = expand(opts.keypair || process.env.NOAH_KEYPAIR || DEFAULT_KEYPAIR);
  if (!existsSync(path)) {
    throw new Error(
      `No keypair file at ${path}. Pass --keypair <path to a Solana keypair JSON>, ` +
        "or create one with `solana-keygen new` and fund it with SOL.",
    );
  }
  let bytes;
  try {
    bytes = Uint8Array.from(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    throw new Error(`${path} isn't a Solana keypair file (expected a JSON array of 64 numbers).`);
  }
  if (bytes.length !== 64) throw new Error(`${path} isn't a Solana keypair file (expected 64 bytes).`);
  return Keypair.fromSecretKey(bytes);
}

/**
 * Who a command acts as. Sending always needs the keypair. A dry run can
 * instead name any address with --wallet: it's simulated without signatures,
 * so an agent can preview a launch or trade before a keypair is set up.
 */
export function resolveSigner(opts) {
  if (!opts.send && opts.wallet) {
    let publicKey;
    try {
      publicKey = new PublicKey(opts.wallet);
    } catch {
      throw new Error(`--wallet: "${opts.wallet}" isn't a Solana address.`);
    }
    return { publicKey, keypair: null };
  }
  if (opts.send && opts.wallet && !opts.keypair) {
    throw new Error("--wallet only previews. To send, pass --keypair <file> for that wallet.");
  }
  const keypair = loadKeypair(opts);
  return { publicKey: keypair.publicKey, keypair };
}

/** Decimals and owning token program of a mint, read from the account. */
export async function readMint(connection, mint) {
  const info = await connection.getAccountInfo(new PublicKey(mint));
  if (!info) throw new Error(`Mint ${mint} doesn't exist on mainnet.`);
  if (!info.owner.equals(TOKEN_PROGRAM) && !info.owner.equals(TOKEN_2022_PROGRAM)) {
    throw new Error(`${mint} is not an SPL token mint.`);
  }
  // decimals: u8 at offset 44, same in SPL and Token-2022.
  return { program: info.owner, decimals: info.data[44], uiMultiplier: uiMultiplierOf(mint, info) };
}

/**
 * How many displayed tokens one on-chain token is worth (Token-2022 "scaled
 * UI amount"): 1 for most mints, 8 for SNDK, 10 for Anthropic (PreStocks)
 * after their splits. Jupiter prices the DISPLAYED token, the raise is in
 * on-chain units, so pricing multiplies by this. The scheduled new value
 * applies once its timestamp has passed (Anthropic's moved to 10 on 5 Nov 2026).
 */
function uiMultiplierOf(mint, info) {
  if (!info.owner.equals(TOKEN_2022_PROGRAM)) return 1;
  try {
    const cfg = getScaledUiAmountConfig(unpackMint(new PublicKey(mint), info, TOKEN_2022_PROGRAM));
    if (!cfg) return 1;
    const due = cfg.newMultiplierEffectiveTimestamp > 0n && BigInt(Math.floor(Date.now() / 1000)) >= cfg.newMultiplierEffectiveTimestamp;
    const m = due ? cfg.newMultiplier : cfg.multiplier;
    return Number.isFinite(m) && m > 0 ? m : 1;
  } catch {
    return 1;
  }
}

/** Thrown when a transaction was sent but never seen to confirm — it may still land. */
export class UnconfirmedError extends Error {
  constructor(signature) {
    super(`Sent, but not confirmed within 2 minutes: ${signature}. Check it on Solscan before retrying.`);
    this.signature = signature;
  }
}

/**
 * Polls for confirmation by wall clock. `searchTransactionHistory` stops nodes
 * reporting an already-confirmed transaction as unknown.
 */
export async function confirm(connection, signature, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const { value } = await connection.getSignatureStatuses([signature], { searchTransactionHistory: true });
      const s = value[0];
      if (s?.err) throw new Error(`Transaction failed on chain: ${explainError(s.err)} (${signature})`);
      if (s?.confirmationStatus === "confirmed" || s?.confirmationStatus === "finalized") return signature;
    } catch (e) {
      if (e instanceof Error && e.message.startsWith("Transaction failed")) throw e;
      /* transient RPC error — keep polling */
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new UnconfirmedError(signature);
}

/** Sends serialized bytes, then waits for confirmation. */
export async function sendAndConfirm(connection, bytes) {
  const signature = await connection.sendRawTransaction(bytes, { skipPreflight: false, maxRetries: 3 });
  return confirm(connection, signature);
}

/** LaunchLab's custom errors worth naming. */
/** LaunchLab's rejections under Noah's launch rules (enforced on chain since 12 Dec 2026). */
const PROGRAM_ERRORS = {
  6018: "NotEnoughRemainingAccounts (6018): the pair's allow-list entry and curve rule weren't passed",
  6025: "CurveParamNotMatchPlatformRule (6025): supply, sold amount, migrate type, vesting or the SOL raise doesn't match Noah's rule",
  3012: "AccountNotInitialized (3012): the paired token or its global config isn't on Noah's allow list",
};

export function explainError(err) {
  const custom = err?.InstructionError?.[1]?.Custom;
  if (custom != null && PROGRAM_ERRORS[custom]) return PROGRAM_ERRORS[custom];
  return typeof err === "string" ? err : JSON.stringify(err);
}

/** Result of a dry run: ok, or the program's error plus the tail of its logs. */
export function simulationSummary(sim) {
  const { err, logs, unitsConsumed } = sim.value;
  return {
    ok: !err,
    error: err ? explainError(err) : null,
    computeUnits: unitsConsumed ?? null,
    logs: err ? (logs ?? []).slice(-12) : undefined,
  };
}

export const solscanTx = (sig) => `https://solscan.io/tx/${sig}`;
export const solscanToken = (mint) => `https://solscan.io/token/${mint}`;
