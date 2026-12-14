#!/usr/bin/env bash
# Copy the in-browser agent into the pokerogue client and hook it into src/main.ts (idempotent).
# The agent loads when the page URL has ?ai (e.g. http://localhost:8000/?ai), or always in a build with VITE_PRAI_ALWAYS=1.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$ROOT/pokerogue/src"
DEST="$SRC/pokerogue-ai"
mkdir -p "$DEST"
cp "$ROOT"/env/browser/*.ts "$ROOT"/env/types.ts "$ROOT"/env/policies.ts "$DEST"/
MAIN="$SRC/main.ts"
COND='new URLSearchParams(location.search).has("ai") || import.meta.env.VITE_PRAI_ALWAYS === "1"'
if ! grep -q "pokerogue-ai/agent" "$MAIN"; then
  sed -i "s#^\(\s*\)initGlobalAssetManager(game);#&\n\1if ($COND) {\n\1  import(\"./pokerogue-ai/agent\").then(m => m.installAgent());\n\1}#" "$MAIN"
else
  # Older hook: only ?ai. Upgrade it so a build with VITE_PRAI_ALWAYS=1 always loads the agent.
  sed -i "s#if (new URLSearchParams(location.search).has(\"ai\")) {#if ($COND) {#" "$MAIN"
fi
grep -q "pokerogue-ai/agent" "$MAIN" || { echo "failed to hook main.ts" >&2; exit 1; }
# The game fetches its asset manifest from the site root; under a sub-path (GitHub Pages) that 404s.
sed -i 's#fetch("/manifest.json")#fetch("./manifest.json")#' "$SRC/init/init-manifest.ts"
echo "agent installed into $DEST"
