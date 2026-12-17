# Noah Launch — launch tokens on Noah from your coding agent

Launch and trade tokens on [Noah Launchpad](https://launch.trynoah.ai) from Claude Code, Codex, Cursor, Gemini CLI, GitHub Copilot — or a plain terminal.

Tell your agent *"launch a token called Zipay with ./logo.png, paired with SOL, with a 0.1 SOL dev buy"* and it prices the curve, simulates the launch, shows you the summary, and — once you say yes — signs and sends it from your own wallet.

- **No API key, no account, no signup.** A token launched with Noah's platform config is listed on launch.trynoah.ai automatically, with its chart, trades and holders.
- **Non-custodial.** Your keypair file stays on your machine and signs locally. Nothing asks for, prints or sends a private key.
- **Dry run by default.** Every launch and trade is simulated against mainnet first; nothing moves without `--send`.
- **The same launch the website builds** — Noah's on-chain launch rules, fixed raises per pair, Token-2022 quote handling and dev buys, ported from launch.trynoah.ai.

Using this skill means you accept the [Noah Launchpad Terms](https://trynoah.ai/launchpad-terms). Launches and trades are real, on Solana mainnet, and can't be undone; tokens can lose all their value. Only use funds you can afford to lose.

## What it can do

| Ask your agent… | Command |
|---|---|
| "What can I pair a token with?" | `quotes` |
| "Can I launch against USDC? What would it cost?" | `check --quote USDC` |
| "Launch a token called …" | `launch --name … --symbol … --image … --quote SOL [--dev-buy 0.1]` |
| "How's my token doing?" | `token --mint <address>` |
| "What's in my wallet?" | `wallet` |
| "Buy 0.1 SOL of …" / "Sell half my …" | `buy` / `sell --mint <token> --amount 0.1 \| 50% \| all` |

## Install

**One command, every agent** (Claude Code, Codex, Cursor, Gemini CLI):

```bash
curl -fsSL https://raw.githubusercontent.com/Noah-Tech-AI/noah-launchpad-skill/main/install.sh | bash -s -- all
```

Or pick agents: `bash -s -- claude codex`. From a clone: `./install.sh all`.

### Claude Code

As a plugin (updates with `/plugin update`):

```
/plugin marketplace add Noah-Tech-AI/noah-launchpad-skill
/plugin install noah-launch@noah-launchpad
```

Or as a personal skill: `./install.sh claude` (copies to `~/.claude/skills/noah-launch`).

### Codex

`./install.sh codex` copies the skill to `~/.agents/skills/noah-launch`, the shared Agent Skills directory Codex reads. Start a new Codex session and ask it to launch a token.

### Cursor

`./install.sh cursor` → `~/.cursor/skills/noah-launch`. For a single project instead, copy `skills/noah-launch` into that project's `.cursor/skills/`.

### Gemini CLI

`./install.sh gemini` → `~/.gemini/skills/noah-launch`.

### GitHub Copilot (VS Code, CLI)

Copy `skills/noah-launch` into your repository at `.github/skills/noah-launch`.

### Any other agent

Every agent that reads `SKILL.md` (the open Agent Skills format) works: copy `skills/noah-launch` into its skills directory. For agents that only read an `AGENTS.md`, add:

```md
To launch or trade tokens on Noah Launchpad, follow ~/.agents/skills/noah-launch/SKILL.md
and use its CLI: node ~/.agents/skills/noah-launch/scripts/noah.mjs --help
```

### No agent — just the script

```bash
git clone https://github.com/Noah-Tech-AI/noah-launchpad-skill && cd noah-launchpad-skill
node skills/noah-launch/scripts/noah.mjs setup          # once
node skills/noah-launch/scripts/noah.mjs check --quote SOL
```

Or without cloning: `npx -y github:Noah-Tech-AI/noah-launchpad-skill check --quote SOL`.

It needs **Node.js 18.17+**. On first use, `node skills/noah-launch/scripts/noah.mjs setup` installs its dependencies (the Raydium and Solana SDKs) into the skill's own `scripts/` folder — never your project. Agents run this themselves when a command asks for it.

## Before your first launch

1. **A Solana keypair file with some SOL.** Any Solana CLI keypair works:
   ```bash
   solana-keygen new --outfile ~/.config/solana/noah.json   # or use one you already have
   ```
   Pass it with `--keypair`, or set `NOAH_KEYPAIR`. The default is `~/.config/solana/id.json`.
   A launch costs about **0.05 SOL** in fees and rent, plus any dev buy.
2. **An RPC (recommended).** The public mainnet endpoint rate-limits quickly. Set `SOLANA_RPC_URL` to a Helius, Triton or QuickNode URL, or pass `--rpc`.
3. **Artwork:** a square `.png`, `.jpg` or `.webp`, **under 100 KB** — a 512×512 WebP or JPEG is usually 20–60 KB. It's stored on Arweave for free.

Want to see a launch before setting up a key? Any dry run takes `--wallet <address>` instead of a keypair.

## Example

```bash
$ noah-launch launch --name "Zipay" --symbol ZPAY --image ./logo.png --quote USDC --dev-buy 0.1
DRY RUN — nothing was uploaded or sent.
  Wallet               9WzD…AWWM (0.84 SOL)
  Token                Zipay ($ZPAY)
  Paired with          USDC · EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v
  Type                 Standard
  Raise to graduate    10,183.75 USDC ($10,183)
  Market cap           opens $3,350 → graduates $49,219
  Dev buy              0.1 SOL → swapped to ≥ 11.62 USDC first (separate transaction)
  Dev-buy swap         ✓ simulates
  Launch               ✓ simulates (88327 CU) — dev buy excluded until the swap lands

Looks good. Re-run the same command with --send --accept-terms to launch.

$ noah-launch launch … --send --accept-terms
By sending, you accept the Noah Launchpad Terms: https://trynoah.ai/launchpad-terms
✓ Launched Zipay ($ZPAY).
  Mint                 7xKX…
  Noah Launchpad       https://launch.trynoah.ai/token/7xKX…
  Transaction          https://solscan.io/tx/…
```

## How it works

Noah Launchpad lists every Raydium LaunchLab pool created under Noah's platform config (`CB5x…4frV`; tokens from the config before it, `6LPF…2hMk`, stay listed). Noah's rules reject any transfer tax, so there are no holder-tax launches. The CLI builds exactly that create instruction:

- **Launch rules** — Noah's platform enforces its rules on chain: only its 11 pairs (SOL, USDC, WBTC, WETH, HYPE, ZEC, MU, USDV, NVDA, NEAR, BP), the standard curve (1B supply, 79.31% sold, CPMM), zero vesting, and each pair's exact raise (85 SOL, 5,000 USDC or 7.95 ZEC), with the pair's allow-list entry and curve rule passed as the last two accounts. The CLI builds exactly that, and checks it before signing.
- **Metadata** — the image and the metadata JSON are stored on Arweave through ArDrive Turbo, signed locally by your keypair and free (Turbo's free tier: files under 105 KiB, 10 MiB per wallet). The metadata becomes the token's on-chain `uri`, which is where Raydium, wallets and explorers get the name and icon. Bring your own with `--metadata-uri`.
- **Dev buy** — bought on the curve in the launch transaction itself, before anyone else can trade. On a non-SOL pair, a SOL → quote swap runs first.
- **Trades** — a token still on its curve, traded against its own pair token, goes straight to LaunchLab: the CLI builds the program's `buy_exact_in` / `sell_exact_in` itself, with the fee vaults Raydium requires from 21 Dec 2026. Until a token graduates it trades only in its own pair token, as on the website: `--with` / `--to` anything else is refused with a sentence naming the right one, and a curve that can't be read is an error, never a reason to route the trade another way. A graduated token goes through Raydium's router. The dry run shows which route a trade takes.
- **Platform config** — `skills/noah-launch/noah.config.json`, refreshed at run time from `launch.trynoah.ai/noah-launch.json` when available.

Full details — fees, tax tiers, endpoints, JSON output — are in [`skills/noah-launch/reference.md`](skills/noah-launch/reference.md).

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `NOAH_KEYPAIR` | `~/.config/solana/id.json` | Keypair file to sign with |
| `SOLANA_RPC_URL` | public mainnet | RPC for reads, simulation and sending |
| `NOAH_OFFLINE` | unset | `1` = don't fetch the live platform config |
| `NOAH_CONFIG_PATH` | bundled | Use another config file (e.g. a staging platform) |
| `TURBO_UPLOAD_URL` | ArDrive Turbo | Another Turbo-compatible upload service for artwork and metadata |

## Terms and license

- **Terms.** The [Noah Launchpad Terms](https://trynoah.ai/launchpad-terms) cover this skill as well as the website. The first `--send` needs `--accept-terms`, the CLI's version of the website's tick-box; it's recorded in `~/.config/noah-launch/terms-accepted.json`, on your machine only (nothing is sent to Noah), and asked again when Noah publishes a new version. Every send prints a one-line reminder. Dry runs never ask.
- **License.** MIT, see [LICENSE](LICENSE). The software comes with no warranty.

## Development

The code is plain ES modules — no build step. Edit the files in `skills/noah-launch/scripts/lib/` and run them directly:

```bash
npm install                          # dependencies at the repo root, for development
npm run noah -- check --quote SOL    # = node skills/noah-launch/scripts/noah.mjs …
npm run check-syntax
```

Keep the `dependencies` in the root `package.json` and in `skills/noah-launch/scripts/package.json` the same: the root one serves development and `npx`, the other is what `setup` installs for users.

```
.claude-plugin/              Claude Code plugin + marketplace manifests
skills/noah-launch/
  SKILL.md                   instructions every agent loads
  reference.md               detail the agent reads on demand
  noah.config.json           Noah's public platform config
  scripts/
    noah.mjs                 entry point (Node built-ins only; runs `setup`)
    package.json             the CLI's dependencies, installed by `setup`
    lib/cli.mjs              commands and output
    lib/launch.mjs           launch pipeline: check, pricing, metadata, build, send
    lib/trade.mjs            buy/sell through Raydium's router
    lib/solana.mjs           connection, keypair, confirmation
    lib/config.mjs           platform config (live, with the bundled fallback)
    lib/terms.mjs            Launchpad Terms acceptance before the first send
install.sh                   copies the skill into each agent's skills directory
LICENSE                      MIT
```
