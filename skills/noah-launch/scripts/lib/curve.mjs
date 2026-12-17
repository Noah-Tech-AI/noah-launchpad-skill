/**
 * Buys and sells straight against a token's LaunchLab bonding curve.
 *
 * The first choice for a token still on its curve. Raydium's trade router
 * builds curve trades that pay LaunchLab's old fee vaults, which Raydium
 * rejects from 21 Dec 2026, 13:00 UTC; this builds the program's own
 * `buy_exact_in` / `sell_exact_in` with the new vaults (the same instruction
 * raydium.io itself sends), quoting with the SDK's curve math. It also works
 * the moment a token launches: the router only knows a pool once Raydium has
 * indexed it.
 *
 * Only for a pool still trading on its curve (status 0), and only against the
 * pool's own pair token: until it graduates, a token trades in nothing else
 * (`curvePairOf`, and the rule in trade.mjs). A pool that has left its curve
 * answers null, and trade.mjs sends that to the router: a graduated token
 * trades in its Raydium pool, which the vault change doesn't touch.
 */

import BN from "bn.js";
import { ComputeBudgetProgram, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  createSyncNativeInstruction,
} from "@solana/spl-token";
import {
  buyExactInInstruction,
  Curve,
  getATAAddress,
  getPdaCreatorVault,
  getPdaLaunchpadAuth,
  getPdaLaunchpadPoolId,
  getPdaPlatformVault,
  LaunchpadConfig,
  LaunchpadPool,
  PlatformConfig,
  sellExactInInstruction,
} from "@raydium-io/raydium-sdk-v2";
import { TOKEN_2022_PROGRAM, TOKEN_PROGRAM, WSOL_MINT } from "./solana.mjs";

/** A curve buy or sell is ~60–90k CU; opening accounts and wrapping SOL adds the rest. */
const CURVE_TRADE_COMPUTE_UNITS = 250_000;

export const AMOUNT_TOO_SMALL = "Amount is too small to trade.";

/**
 * The pair token of `tokenMint`'s LaunchLab pool while that pool is still on
 * its curve, or null when the token has no live curve against any of
 * `pairMints` (graduated, migrating, or not launched on these pairs). A token
 * has one pool, so the first one found settles it.
 *
 * Read from the chain, not from Raydium's listing: a token launched a minute
 * ago isn't listed yet, and it is exactly then that the rule matters. A failed
 * read throws; the caller must not guess and route the trade elsewhere.
 */
export async function curvePairOf(connection, program, tokenMint, pairMints) {
  const base = new PublicKey(tokenMint);
  const mints = [...new Set(pairMints)].filter((m) => m && m !== tokenMint);
  const ids = mints.map((m) => getPdaLaunchpadPoolId(program, base, new PublicKey(m)).publicKey);
  // Public RPCs cap one read at 10 accounts.
  for (let i = 0; i < ids.length; i += 10) {
    const accounts = await connection.getMultipleAccountsInfo(ids.slice(i, i + 10), "confirmed");
    for (let j = 0; j < accounts.length; j++) {
      const account = accounts[j];
      if (account && account.owner.equals(program)) return LaunchpadPool.decode(account.data).status === 0 ? mints[i + j] : null;
    }
  }
  return null;
}

/**
 * A quote for trading `amountRaw` of `inputMint` into `outputMint` on the
 * LaunchLab curve that pairs them, or null when there is no such live curve.
 * Shaped like the router's answer (`data.outputAmount`, …) plus `curve`, which
 * `buildCurveSwap` reads.
 */
export async function quoteCurveSwap(connection, program, { inputMint, outputMint, amountRaw, slippageBps }) {
  const input = new PublicKey(inputMint);
  const output = new PublicKey(outputMint);
  // A pool is keyed (base, quote): a buy pays the quote for the base, a sell the reverse.
  const buyPool = getPdaLaunchpadPoolId(program, output, input).publicKey;
  const sellPool = getPdaLaunchpadPoolId(program, input, output).publicKey;

  const pools = await connection.getMultipleAccountsInfo([buyPool, sellPool], "confirmed");
  const side = pools[0] ? "buy" : pools[1] ? "sell" : null;
  const account = side === "buy" ? pools[0] : pools[1];
  if (!side || !account || !account.owner.equals(program)) return null;

  const pool = LaunchpadPool.decode(account.data);
  if (pool.status !== 0) return null; // migrating or graduated: the router's pool route applies

  const [config, platform, quoteMint] = await connection.getMultipleAccountsInfo([pool.configId, pool.platformId, pool.mintB], "confirmed");
  if (!config || !platform || !quoteMint) return null;
  const cfg = LaunchpadConfig.decode(config.data);
  const plat = PlatformConfig.decode(platform.data);

  const fees = {
    protocolFeeRate: cfg.tradeFeeRate,
    platformFeeRate: plat.feeRate,
    creatorFeeRate: plat.creatorFeeRate,
    shareFeeRate: new BN(0),
    curveType: cfg.curveType,
    // Noah launches carry no transfer fee; the slippage floor covers any other.
    transferFeeConfigA: undefined,
    slot: 0,
  };
  const amountIn = new BN(String(amountRaw));
  let amountOut;
  if (side === "buy") {
    const r = Curve.buyExactIn({ poolInfo: pool, amountB: amountIn, ...fees });
    amountOut = r.amountA.amount.sub(r.amountA.fee ?? new BN(0));
  } else {
    amountOut = Curve.sellExactIn({ poolInfo: pool, amountA: amountIn, ...fees }).amountB;
  }
  if (amountOut.lten(0)) throw new Error(AMOUNT_TOO_SMALL);

  const minOut = amountOut.muln(10_000 - slippageBps).divn(10_000);

  // Impact against the curve's spot price before the trade (constant product:
  // base per quote = (virtualA − realA) / (virtualB + realB)), net of fees.
  const feeRate = (Number(cfg.tradeFeeRate) + Number(plat.feeRate) + Number(plat.creatorFeeRate)) / 1_000_000;
  const baseLeft = Number(pool.virtualA.sub(pool.realA));
  const quoteIn = Number(pool.virtualB.add(pool.realB));
  const ideal = side === "buy" ? (Number(amountIn) * (1 - feeRate) * baseLeft) / quoteIn : (Number(amountIn) * quoteIn * (1 - feeRate)) / baseLeft;
  const priceImpactPct = ideal > 0 ? Math.max(0, (1 - Number(amountOut) / ideal) * 100) : 0;

  return {
    id: "launchlab-curve",
    success: true,
    data: {
      inputMint,
      inputAmount: String(amountRaw),
      outputMint,
      outputAmount: amountOut.toString(),
      otherAmountThreshold: minOut.toString(),
      slippageBps,
      priceImpactPct,
    },
    curve: {
      side,
      program,
      poolId: side === "buy" ? buyPool : sellPool,
      configId: pool.configId,
      platformId: pool.platformId,
      creator: pool.creator,
      mintA: pool.mintA,
      mintB: pool.mintB,
      vaultA: pool.vaultA,
      vaultB: pool.vaultB,
      // `mintProgramFlag` is two bits, not a yes/no: bit 0 is the launched token,
      // bit 1 the pair token, each set for Token-2022. A Noah token on a
      // Token-2022 pair (MU, NVDA, USDV) has flag 3; testing for exactly 1 read
      // it as an SPL token and the trade failed with "incorrect program id".
      programA: (pool.mintProgramFlag & 1) === 1 ? TOKEN_2022_PROGRAM : TOKEN_PROGRAM,
      programB: quoteMint.owner,
    },
  };
}

/**
 * The quote as one unsigned transaction for `owner`. SOL is wrapped into a
 * wSOL account for a buy and unwrapped after a sale, so the wallet only ever
 * sees native SOL.
 */
export async function buildCurveSwap(connection, quote, owner, microLamports) {
  const r = quote.curve;
  if (!r) throw new Error("Not a curve quote.");
  const ataA = getATAAddress(owner, r.mintA, r.programA).publicKey;
  const ataB = getATAAddress(owner, r.mintB, r.programB).publicKey;
  const solPair = r.mintB.toBase58() === WSOL_MINT;

  const [wsolAccount, { blockhash }] = await Promise.all([
    connection.getAccountInfo(ataB, "confirmed"),
    connection.getLatestBlockhash("confirmed"),
  ]);
  const hadWsol = Boolean(wsolAccount);

  const ixs = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: CURVE_TRADE_COMPUTE_UNITS }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports }),
    createAssociatedTokenAccountIdempotentInstruction(owner, ataA, owner, r.mintA, r.programA),
    createAssociatedTokenAccountIdempotentInstruction(owner, ataB, owner, r.mintB, r.programB),
  ];

  const amountIn = new BN(quote.data.inputAmount);
  const minOut = new BN(quote.data.otherAmountThreshold);
  const accounts = [
    r.program,
    owner,
    getPdaLaunchpadAuth(r.program).publicKey,
    r.configId,
    r.platformId,
    r.poolId,
    ataA,
    ataB,
    r.vaultA,
    r.vaultB,
    r.mintA,
    r.mintB,
    r.programA,
    r.programB,
    // The new fee vaults. Keyed by the pool's own platform, and by the token's
    // creator rather than the trader: the creator fee accrues to them.
    getPdaPlatformVault(r.program, r.platformId, r.mintB).publicKey,
    getPdaCreatorVault(r.program, r.creator, r.mintB).publicKey,
  ];

  if (r.side === "buy") {
    if (solPair) {
      ixs.push(
        SystemProgram.transfer({ fromPubkey: owner, toPubkey: ataB, lamports: BigInt(quote.data.inputAmount) }),
        createSyncNativeInstruction(ataB, r.programB),
      );
    }
    ixs.push(buyExactInInstruction(...accounts, amountIn, minOut));
  } else {
    ixs.push(sellExactInInstruction(...accounts, amountIn, minOut));
  }
  // Unwrap. A sale always closes the wrapped-SOL account, so the proceeds
  // arrive as SOL even for a seller who already had one (which also turns any
  // wSOL they held into SOL). A buy closes only an account it opened itself.
  if (solPair && (r.side === "sell" || !hadWsol)) {
    ixs.push(createCloseAccountInstruction(ataB, owner, owner, [], r.programB));
  }

  const message = new TransactionMessage({ payerKey: owner, recentBlockhash: blockhash, instructions: ixs }).compileToV0Message();
  return [new VersionedTransaction(message)];
}
