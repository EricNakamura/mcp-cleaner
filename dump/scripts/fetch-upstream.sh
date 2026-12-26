#!/usr/bin/env bash
# Baixa o github-mcp-server pinado em .bin/ e confere o sha256.
# Versão e hash são fixos: mudar aqui é uma decisão revisada, não um upgrade.
set -euo pipefail

VERSION="2.4.1"
cd "$(dirname "$0")/../.."

case "$(uname -s)-$(uname -m)" in
  Darwin-arm64)  ASSET="Darwin_arm64";  SHA="1828c3ceeca346ef8c27646b05266bb1a66748660b0c145203d38a7599812f70" ;;
  Darwin-x86_64) ASSET="Darwin_x86_64"; SHA="228ddc256e4f5b7093e194a2926f1980801bc1dc1e87c2f6118b8eaed55335f8" ;;
  Linux-aarch64) ASSET="Linux_arm64";   SHA="dda9898e823dacf2da849406ca33387cf60636a2d93cff1dd85514620daa88dd" ;;
  Linux-x86_64)  ASSET="Linux_x86_64";  SHA="0cfa5ad51b4351c33d4f8ffd81a7216a08dc30833af578d25d5df1bb8c662c17" ;;
  *) echo "plataforma não suportada: $(uname -s)-$(uname -m)" >&2; exit 1 ;;
esac

BIN=".bin/github-mcp-server"
if [ -x "$BIN" ] && "$BIN" --version 2>/dev/null | grep -q "$VERSION"; then
  echo "já instalado: $("$BIN" --version)"
  exit 0
fi

mkdir -p .bin
TMP=".bin/gh-mcp.tar.gz"
URL="https://github.com/github/github-mcp-server/releases/download/v${VERSION}/github-mcp-server_${ASSET}.tar.gz"

echo "baixando $URL"
curl -fsSL -o "$TMP" "$URL"

echo "$SHA  $TMP" | shasum -a 256 -c -

tar xzf "$TMP" -C .bin
rm -f "$TMP"
chmod +x "$BIN"
echo "ok: $("$BIN" --version)"
