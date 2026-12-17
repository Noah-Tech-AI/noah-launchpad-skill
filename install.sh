#!/usr/bin/env bash
# Installs the noah-launch skill for your coding agents.
#
#   ./install.sh [all|claude|codex|cursor|gemini ...]          from a clone
#   curl -fsSL https://raw.githubusercontent.com/Noah-Tech-AI/noah-launchpad-skill/main/install.sh | bash -s -- all
#
# It only copies the skill folder into each agent's personal skills directory.
# No sudo, no global packages, nothing else touched.
set -euo pipefail

REPO="Noah-Tech-AI/noah-launchpad-skill"
REF="${NOAH_SKILL_REF:-main}"
NAME="noah-launch"

dest_for() {
  case "$1" in
    claude) echo "$HOME/.claude/skills" ;;
    codex)  echo "$HOME/.agents/skills" ;;   # the shared Agent Skills location Codex reads
    cursor) echo "$HOME/.cursor/skills" ;;
    gemini) echo "$HOME/.gemini/skills" ;;
    *) return 1 ;;
  esac
}

targets=("$@")
[ ${#targets[@]} -eq 0 ] && targets=(all)
if [ "${targets[0]}" = "all" ]; then targets=(claude codex cursor gemini); fi

# The CLI needs Node 18.17+; warn now rather than on first use.
if command -v node >/dev/null 2>&1; then
  major="$(node -p 'process.versions.node.split(".")[0]')"
  [ "$major" -lt 18 ] && echo "warning: Node $(node -v) found; the skill needs Node 18.17 or newer." >&2
else
  echo "warning: Node.js isn't installed; the skill needs Node 18.17 or newer to run." >&2
fi

# Use this clone if we're in one, otherwise download the repo.
here="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || true)"
if [ -n "$here" ] && [ -f "$here/skills/$NAME/SKILL.md" ]; then
  src="$here/skills/$NAME"
else
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  curl -fsSL "https://codeload.github.com/$REPO/tar.gz/$REF" | tar -xz -C "$tmp"
  src="$(find "$tmp" -maxdepth 3 -type d -path "*/skills/$NAME" | head -1)"
  [ -n "$src" ] || { echo "error: couldn't find skills/$NAME in the download." >&2; exit 1; }
fi

for agent in "${targets[@]}"; do
  if ! dir="$(dest_for "$agent")"; then
    echo "skipping unknown agent '$agent' (use claude, codex, cursor, gemini or all)" >&2
    continue
  fi
  mkdir -p "$dir"
  rm -rf "${dir:?}/$NAME"
  cp -R "$src" "$dir/$NAME"
  chmod +x "$dir/$NAME/scripts/noah.mjs" 2>/dev/null || true
  echo "✓ $agent  →  $dir/$NAME"
done

echo
echo "Done. Ask your agent: \"Launch a token on Noah called <name> with ./logo.png\""
echo "On first use the skill installs its dependencies into its own folder (the agent runs"
echo "\`noah.mjs setup\`), so only the agents you actually use download them."
