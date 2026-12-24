#!/usr/bin/env bash
# Grava todas as fixtures de uma vez. Precisa de rede e de GITHUB_PERSONAL_ACCESS_TOKEN no .env.
set -euo pipefail
cd "$(dirname "$0")/.."

TOOLSETS="${TOOLSETS:-default}"
UPSTREAM=".bin/github-mcp-server --read-only --toolsets=${TOOLSETS} stdio"

for scenario in scenarios/github_*.json; do
  name="$(basename "$scenario" .json)"
  echo "== ${name} (toolsets=${TOOLSETS})"
  pnpm lab record --scenario="$scenario" --out="fixtures/github/${name}" --upstream="$UPSTREAM"
done

echo
echo "gravado em fixtures/github/*/"
