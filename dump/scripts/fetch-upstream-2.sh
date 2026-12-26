#!/usr/bin/env bash
# Instala o wrapper OpenAPI->MCP "cru" em .bin/raw/, versão pinada.
# Não toca em package.json nem no lockfile do projeto: o wrapper tem o seu próprio.
# Rede: só o registry npm. Sem DNS, use o proxy local (NPM_REGISTRY).
set -euo pipefail

PKG="@ivotoby/openapi-mcp-server"
VERSION="1.18.0"
cd "$(dirname "$0")/../.."

# Sem DNS, o registry público não resolve. O proxy local é detectado, não presumido.
if [ -z "${NPM_REGISTRY:-}" ]; then
  if curl -fsS -m 2 -o /dev/null http://127.0.0.1:4873/ 2>/dev/null; then
    NPM_REGISTRY="http://127.0.0.1:4873/"
  else
    NPM_REGISTRY="https://registry.npmjs.org/"
  fi
fi

DIR=".bin/raw"
BIN="$DIR/node_modules/.bin/openapi-mcp-server"

if [ -x "$BIN" ] && "$BIN" --version 2>/dev/null | grep -qx "$VERSION"; then
  echo "já instalado: $PKG@$VERSION"
else
  mkdir -p "$DIR"
  printf 'registry=%s\n' "$NPM_REGISTRY" > "$DIR/.npmrc"
  printf '{\n  "name": "raw-wrapper",\n  "private": true,\n  "version": "0.0.0"\n}\n' > "$DIR/package.json"
  echo "instalando $PKG@$VERSION de $NPM_REGISTRY"
  (cd "$DIR" && npm install --no-audit --no-fund --no-save "$PKG@$VERSION" >/dev/null)
fi

echo
echo "ok: $PKG@$VERSION"
echo
echo "comando stdio para --upstream:"
echo "  $BIN --transport stdio --openapi-spec dump/specs/github-mini.yaml --disable-abbreviation"
echo
echo "o alvo vem do ambiente, não do argv:"
echo "  API_BASE_URL=http://127.0.0.1:8787   # mock offline (dump/scripts/mock-github-rest.ts)"
echo "  API_BASE_URL=https://api.github.com  # GitHub real (dump/scripts/record-raw.sh)"
