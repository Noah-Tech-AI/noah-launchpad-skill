---
name: noah-launch
description: "Launch and trade tokens on Noah Launchpad (launch.trynoah.ai) — Raydium LaunchLab bonding curves on Solana — from the user's own wallet. Use when the user wants to create or launch a token or memecoin on Noah, check which quote tokens a launch can pair with and what it costs, look up a Noah token, or buy or sell one. Non-custodial: signs locally with the user's Solana keypair file; nothing is sent without an explicit --send."
compatibility: "Needs Node.js 18.17+ and network access to Solana mainnet, Raydium and Jupiter. Sending needs a funded Solana keypair file on this machine."
metadata:
  version: "0.1.0"
  homepage: https://launch.trynoah.ai/developers
---

# Noah Launchpad

Noah Launchpad lists tokens launched on Raydium LaunchLab under **Noah's platform config**. A token created with Noah's platform id appears on launch.trynoah.ai automatically (after Raydium indexes it, ~1–2 min) with its chart, trades and holders — there is no API, account or registration step. This skill builds those launches, and buys/sells, from the user's own keypair.

## The CLI

Everything goes through one script next to this file:

```bash
node <this skill's directory>/scripts/noah.mjs <command> [options]
```

In Claude Code the directory is `${CLAUDE_SKILL_DIR}`. Run `--help` for every option. Add `--json` when you need to parse output. The code is readable ES modules in `scripts/lib/`.

**First use:** if a command answers *"dependencies aren't installed yet"*, tell the user you're installing the skill's dependencies (the Raydium and Solana SDKs — into the skill's own folder, not their project; about 250 MB, under a minute), then run:

```bash
node <this skill's directory>/scripts/noah.mjs setup
```

| Command | Does |
|---|---|
| `setup` | Install dependencies into the skill folder (once) |
| `quotes` | Quote tokens a launch can pair with |
| `check --quote <SYM\|mint>` | Can it launch? Raise, opening/graduation market cap, live fees |
| `launch --name --symbol --image --quote [...]` | Launch a token — dry run unless `--send` |
| `token --mint <addr>` | A launched token: market cap, curve progress, links |
| `wallet` | The keypair's address and balances |
| `buy --mint <token> --amount <n\|n%\|all> [--with SOL\|USDC\|<mint>]` | Buy — dry run unless `--send` |
| `sell --mint <token> --amount <n\|n%\|all> [--to SOL\|USDC\|<mint>]` | Sell — dry run unless `--send` |

Common options: `--keypair <path>` (default `$NOAH_KEYPAIR`, then `~/.config/solana/id.json`), `--rpc <url>` (default `$SOLANA_RPC_URL`, then public mainnet), `--slippage <percent>` (trades, default 1), `--wallet <address>` (dry runs only: preview as that address, no keypair needed).

## Rules — follow every one

1. **Never read, print, copy or ask for a private key or seed phrase.** Only ever pass the keypair's *path* with `--keypair`. Don't `cat` the file, don't paste its contents anywhere, don't put a key in a command line or env var. If the user offers a key or seed phrase in chat, tell them not to share it and to use a keypair file.
2. **Dry run first, every time.** Run the command without `--send`, show the user the summary (token, pair, raise, market caps, dev buy or trade amounts, price impact), and get an explicit yes.
3. **One `--send` per confirmation.** Re-run the *same* command with `--send` only after the user confirms. Never loop, batch or retry sends on your own.
4. **Never retry a launch after "Sent, but not confirmed".** It may have landed; a retry mints a second token. Give the user the Solscan link and the mint, and let them check.
5. **Don't create or fund wallets** unless the user asks. If there's no keypair, explain the options (below) and let them choose.
6. **No holder-tax launches.** Noah's on-chain rules reject any transfer tax, so every launch is standard. If a user asks for a tax, say it isn't possible on Noah.
7. Launches and trades are real, on Solana mainnet, and irreversible. Say so before the first `--send`.
8. **The Launchpad Terms are the user's to accept, never yours.** Using this skill means accepting the [Noah Launchpad Terms](https://trynoah.ai/launchpad-terms). Before the first `--send` (and whenever the CLI says the terms changed), give the user that link and ask whether they've read and accept them. Add `--accept-terms` only after they say yes; never add it on your own or to get past the error.

## Launching a token

1. **Gather** — ask only for what's missing:
   - name (≤32 chars) and symbol (≤10, no spaces)
   - image: a local `.png`, `.jpg` or `.webp`, **under 100 KB** (square works best — a 512×512 WebP or JPEG is usually 20–60 KB). If theirs is bigger, ask them to export a smaller one; don't resize or re-encode their file yourself unless they ask.
   - quote token to pair with — default **SOL**; `quotes` lists the 11 options (SOL, USDC and nine more)
   - optional: description, website, twitter (x.com), telegram (t.me) links
   - optional: dev buy in SOL — bought on the curve in the same transaction, before anyone else can trade
2. **Check** the pair: `check --quote <SYM>`. Only the 11 pairs `quotes` lists are open; for anything else, say so and suggest one of them.
3. **Dry run** the launch:
   ```bash
   node scripts/noah.mjs launch --name "Zipay" --symbol ZPAY --image ./logo.png --quote SOL \
     --description "…" --website https://… --dev-buy 0.1 --keypair ~/.config/solana/id.json
   ```
   It uses the pair's fixed raise, builds the transaction with Noah's rule accounts and simulates it. Nothing is uploaded or sent.
4. **Confirm** — show the summary, mention it costs ~0.05 SOL in fees and rent plus any dev buy, and ask to proceed.
5. **Send** — the same command plus `--send`. This stores the artwork and the metadata JSON on Arweave (through Turbo, free, signed locally by the keypair — data signatures, not transactions), then signs and sends the launch with that metadata as the token's `uri`. One transaction to approve, plus the dev-buy swap on non-SOL pairs.
6. **Report** the mint, the Noah Launchpad link (`https://launch.trynoah.ai/token/<mint>`) and the Solscan link. Tell the user the token shows up on the launchpad within a minute or two.

A dev buy on a pair that isn't SOL-quoted is funded by a SOL → quote swap first (a separate transaction the dry run shows); the buy then spends the swap's guaranteed minimum.

## Buying and selling

```bash
node scripts/noah.mjs buy  --mint <token> --amount 0.1            # 0.1 SOL of the token
node scripts/noah.mjs buy  --mint <token> --amount 50% --with USDC   # a USDC-paired token: half the wallet's USDC
node scripts/noah.mjs sell --mint <token> --amount all            # everything, to SOL
node scripts/noah.mjs sell --mint <token> --amount 25% --to USDC     # a USDC-paired token
```

A token still on its curve, traded against its own pair token, is bought and sold straight on LaunchLab; the dry run says `Route  LaunchLab curve (direct)`. **Until a token graduates, it trades only in its own pair token** (the website's rule, and the Launchpad Terms'): a USDC-paired token is bought with `--with USDC` and sold with `--to USDC`. `--with` and `--to` default to SOL, so for any other pair pass it; `token --mint` shows the pair. The CLI refuses anything else and names the right token: tell the user, and never swap into the pair token for them unasked. A graduated token goes through Raydium's router, against SOL or any pair token. Show the dry run's price impact and minimum received; warn when impact is above 5%. Sells only work for tokens the wallet holds.

## No keypair yet?

Offer, and let the user pick:
- **Use an existing one** — any Solana CLI keypair JSON; pass its path with `--keypair`.
- **Create one** — `solana-keygen new --outfile ~/.config/solana/noah.json` (Solana CLI), then send it some SOL. Never generate or store keys yourself without being asked.
- **Just preview** — any dry run works with `--wallet <their address>` and no keypair at all.

## When something fails

| Message | What to do |
|---|---|
| `insufficient lamports` / simulation fails with no program error | Not enough SOL. A launch needs ~0.05 SOL plus the dev buy. |
| `can't launch against …` | The pair has no LaunchLab config or Noah hasn't enabled it. Try SOL or USDC. |
| `6018` / `6025` | The launch shape doesn't match Noah's platform rule — a curve, raise or tax that isn't Noah's (the CLI checks these before sending, so this means the config is out of date). |
| `can only be traded in its own pair token` | The token is still on its curve. Re-run with the `--with` / `--to` the message names (and an amount in that token); if the wallet doesn't hold it, say so and let the user decide. |
| `Couldn't read this token's bonding curve` | The RPC didn't answer. Nothing was sent. Try again, or pass `--rpc`. |
| `No route for this pair` | A graduated token the router can't reach with that input right now; try SOL or the token's pair token. |
| `Sent, but not confirmed` | See rule 4. |
| Rate limits / timeouts | Pass a dedicated RPC with `--rpc` (Helius, Triton, QuickNode…). |

More detail — how attribution, pricing and fees work, and the JSON output — is in [reference.md](reference.md).
