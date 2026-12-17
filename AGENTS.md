# AGENTS.md

This repository is the **noah-launch** Agent Skill: it lets coding agents launch and trade tokens on Noah Launchpad (Raydium LaunchLab on Solana) from the user's own keypair.

## Using it (launching or trading a token)

Follow [`skills/noah-launch/SKILL.md`](skills/noah-launch/SKILL.md) — including its safety rules: never read or print a private key, dry-run first, only add `--send` after the user confirms, and only add `--accept-terms` after the user has accepted the [Noah Launchpad Terms](https://trynoah.ai/launchpad-terms). The CLI is:

```bash
node skills/noah-launch/scripts/noah.mjs --help
```

## Working on it

- The CLI is plain ESM JavaScript with no build step: `skills/noah-launch/scripts/noah.mjs` (entry, Node built-ins only) and `scripts/lib/*.mjs`. Run `npm install` at the root for development, then `npm run noah -- <command>`.
- Dependencies are listed twice and must match: root `package.json` (development, `npx`) and `skills/noah-launch/scripts/package.json` (what `noah.mjs setup` installs for users).
- Test with dry runs only (no `--send`). `--wallet <address>` previews as any address without a keypair.
- The launch logic mirrors launch.trynoah.ai's `src/lib/launchpad/`. Keep them in step: platform ids, curve constants, the create instruction's arguments (the quote token program at account 11, the pair's allow-list entry and curve rule appended last, zero vesting, the SDK's `maxinumFee` spelling, Raydium SDK 0.2.88-alpha or later for the new fee-vault seeds) and the pair list with its fixed raises (`quotes` in `noah.config.json`, the same as the site's `public/noah-launch.json`).
- Platform config lives in `skills/noah-launch/noah.config.json`; bump `version` only for incompatible shape changes (the CLI ignores a live config whose version differs).
- After editing `SKILL.md` or the manifests, run `claude plugin validate .` and `claude plugin validate .claude-plugin/plugin.json`. Quote frontmatter values that contain `: `.
