#!/usr/bin/env bash
# Grava as fixtures do wrapper cru contra o GitHub REST real.
# O único comando que precisa de rede e de token. Rode uma vez; depois use replay.
set -euo pipefail
cd "$(dirname "$0")/../.."

# shellcheck disable=SC1091
[ -f .env ] && set -a && . ./.env && set +a

TOKEN="${GITHUB_TOKEN:-${GITHUB_PERSONAL_ACCESS_TOKEN:-}}"
if [ -z "$TOKEN" ]; then
  echo "falta GITHUB_TOKEN (ou GITHUB_PERSONAL_ACCESS_TOKEN) no .env" >&2
  exit 1
fi

# O token vai por env, não por argv: não aparece em `ps`.
export API_BASE_URL="https://api.github.com"
export API_HEADERS="Authorization: Bearer ${TOKEN},Accept: application/vnd.github+json,X-GitHub-Api-Version: 2022-11-28"

UPSTREAM=".bin/raw/node_modules/.bin/openapi-mcp-server --transport stdio --openapi-spec dump/specs/github-mini.yaml --disable-abbreviation"

for scenario in tests/scenarios/raw_github_*.json; do
  name="$(basename "$scenario" .json)"
  echo "== ${name}"
  pnpm lab record --scenario="$scenario" --out="tests/fixtures/raw_github/${name}" --upstream="$UPSTREAM"
done

echo
echo "gravado em tests/fixtures/raw_github/*/"
