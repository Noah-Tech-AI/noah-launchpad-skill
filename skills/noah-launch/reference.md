# Noah Launchpad — reference

Details behind `SKILL.md`, for when the user asks how things work or a launch needs debugging.

## How a launch reaches Noah

Noah Launchpad has no token database of its own: it lists what Raydium LaunchLab reports for Noah's platform config. So what matters is the platform id baked into the pool at creation. Standard and reward launches use the same one:

| Mode | Platform config | Curve fee | Creator |
|---|---|---|---|
| standard | `CB5xeZSFZEz3u2BaHVhbH9PyfwnfmckxRx5dqUzX4frV` | 1.25% to the platform | 0.5% of curve trades, claimable by the creator; after graduation 0.75% of trading volume, claimed from Noah's fee-distributor (`Av8cLY…P11x`, on the site: this CLI doesn't claim it) |

Raydium's own 0.25% LaunchLab fee applies on top. `check` reads the current rates from chain, so trust its output over this table.

Program: Raydium LaunchLab `LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj`.

## Curve shape (every Noah launch)

- Token-2022 base mint, 6 decimals, **1,000,000,000** supply
- **793,100,000** sold along a constant-product curve (79.31%); the rest seeds the pool at graduation
- Graduates into a Raydium **CPMM** pool
- **No vesting, ever**: locked amount, cliff and unlock period are all 0
- Raise (`totalFundRaisingB`) is **fixed per pair and checked on chain** (`quotes[].raise` in `noah.config.json`, raw units): for example **85 SOL**, **5,000 USDC** or **7.5 ZEC**

The raise is a *raw* amount in the quote token's decimals. Raydium's SDK default (85 SOL in lamports) would mean 850 units on an 8-decimal token or 85,000 on a 6-decimal stablecoin. The CLI never computes it: it sends the pair's value from the config. Live prices only give the dollar figures.

## Launch rules (enforced on chain since 12 Dec 2026)

Noah's platform config checks every launch itself (`restrictGlobalConfig = 1`, `restrictCurveParam = 1`):

- **Only the 11 pairs in `quotes`**, each against its own `globalConfig`. Any other paired token, or a pair's other global config, fails with `AccountNotInitialized` (3012). Noah closed the other 77 of its original 80 pairs on 15 Dec 2026.
- **The curve above, zero vesting, a Token-2022 token, no transfer fee, the pool creator fee in the pair token only, and the pair's exact raise** (85 SOL, 5,000 USDC, 7.5 ZEC and so on; anything else, even one base unit off, is rejected). Otherwise `CurveParamNotMatchPlatformRule` (6025).
- **Two extra read-only accounts after the create instruction's own**: the pair's allow-list entry (`["platform_allow_config", platformId, globalConfig]`) and curve rule (`["platform_curve_rule", platformId, globalConfig]`), both under the LaunchLab program. Missing either: `NotEnoughRemainingAccounts` (6018).

**Fee vaults moved on 7 Dec 2026.** LaunchLab's platform and creator fee vaults are now derived with prefixed seeds (`"platform_fee_vault_seed"`, `"creator_fee_vault_seed"`). The CLI uses Raydium SDK 0.2.88-alpha, which derives the new ones, for the dev buy. Each pair's allow-list, rule and platform fee vault addresses are listed in `quotes`.

The CLI checks all of this before simulating (`check` shows the two accounts) and reads the encoded instruction back before signing. Buys, sells, the dev buy and graduation are unchanged. Two pairs are called OPENAI (PreStocks and Tessera): pass the mint.

## Reward (holder-tax) launches

Not available. Noah's on-chain rules reject any transfer tax, so the CLI only builds standard launches and refuses `--mode reward` and `--tax`.

## Launchpad Terms

The first `--send` needs `--accept-terms`, given only after the user accepts the [Noah Launchpad Terms](https://trynoah.ai/launchpad-terms). The acceptance is saved in `~/.config/noah-launch/terms-accepted.json` (or under `$XDG_CONFIG_HOME`) with the terms version and the time, and asked again when Noah publishes a new version. It stays on the user's machine: nothing is sent to Noah, which keeps no record of it (the website's record is the wallet-signed login). If the version can't be read, a saved acceptance still counts, and one saved without a version is checked against the published version's date the next time it can.

## Metadata

The token's on-chain `uri` points at a metadata JSON; Raydium's indexer, wallets and explorers read its `name`, `symbol` and `image` from there. So both must be on a host that actually serves them — Raydium's own uploader hands out ipfs.io links, which no longer load, and tokens launched with them show no icon anywhere.

On `--send`, the skill stores two files on **Arweave through ArDrive Turbo**, each signed locally by the keypair (a data signature — it moves nothing):

1. the image (`.png` / `.jpg` / `.webp`, **under 100 KB**) → `https://turbo-gateway.com/<id>`
2. the metadata JSON → `https://turbo-gateway.com/<id>`, used as the `uri`:
   ```json
   { "name": "…", "symbol": "…", "description": "…", "image": "https://turbo-gateway.com/<image id>",
     "website": "…", "twitter": "…", "telegram": "…", "createdOn": "https://launch.trynoah.ai" }
   ```

**Cost:** free. Turbo stores items up to 105 KiB for free, out of a 10 MiB lifetime allowance per wallet *and* per network — roughly 100 launches. The dry run shows what's left. The skill never buys Turbo credits: once the allowance is gone it says so, and you can host the JSON yourself with `--metadata-uri <url>` (then `--image` is optional), or launch from launch.trynoah.ai.

`turbo-gateway.com` serves an upload immediately; `arweave.net` serves the same data once Turbo has posted it on chain (minutes to hours). `TURBO_UPLOAD_URL` points uploads at another Turbo-compatible service.

## Where each call goes

| What | Endpoint |
|---|---|
| Chain reads, simulation, sending | `--rpc` / `$SOLANA_RPC_URL` (your RPC) |
| Prices (dollar figures) | `api.jup.ag/price/v3` |
| Dev-buy swap (non-SOL pairs) | `api.jup.ag/swap/v1` |
| Artwork + metadata (Arweave) | `upload.ardrive.io` (Turbo), served from `turbo-gateway.com`; free-allowance check on `payment.ardrive.io` |
| Trades on a curve | your RPC only (built locally against LaunchLab); priority fee from `api-v3.raydium.io/main/auto-fee` |
| Trades after graduation | `transaction-v1.raydium.io` (a curve token trades only in its pair token, never here) |
| Token lookups | `launch-mint-v1.raydium.io/get/by/mints` |
| Live platform config | `launch.trynoah.ai/noah-launch.json` (falls back to `noah.config.json` bundled here) |
| Launchpad Terms version (sends only) | `relay.trynoah.ai/core/user/legal/launchpad-terms`, public, no login; the request names the tool (`noah-launch`) in its User-Agent |

Apart from reading the published terms version, nothing goes to a Noah API, and no key or wallet address leaves the machine for Noah.

## JSON output

Every command accepts `--json`: `{ "ok": true, ... }` on success, `{ "ok": false, "error": "..." }` with exit code 1 on failure. Useful fields:

- `check`: `launchable`, `reason`, `pricing.raiseUnits`, `pricing.startMarketCapUsd`, `pricing.graduationMarketCapUsd`, `fees`, `taxTiersBps`
- `launch` (dry run): `dryRun: true`, `wouldSucceed`, `summary`, `simulation.launch` / `simulation.funding` (`ok`, `error`, `logs`)
- `launch --send`: `mint`, `pool`, `signature`, `fundingSignature`, `metadataUri`, `url`
- `buy` / `sell`: `input`, `output.expected`, `output.minimum`, `priceImpactPct`, and `signature` when sent
- `token`: `found`, `onNoah`, `url`, `token` (Raydium's record)

## Environment variables

| Variable | Meaning |
|---|---|
| `NOAH_KEYPAIR` | Default keypair path |
| `SOLANA_RPC_URL` | Default RPC |
| `NOAH_OFFLINE=1` | Don't fetch the live platform config |
| `NOAH_CONFIG_PATH` | Use a different config file (e.g. a staging platform) |
