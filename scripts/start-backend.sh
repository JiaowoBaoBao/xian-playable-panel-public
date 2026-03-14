#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT_DIR"

if [[ -f .env ]]; then
  # shellcheck disable=SC2046
  export $(grep -E '^[A-Za-z_][A-Za-z0-9_]*=' .env | xargs)
fi

if [[ -z "${OPENCLAW_GATEWAY_TOKEN:-}" || "${OPENCLAW_GATEWAY_TOKEN}" == "__PUT_YOUR_LOCAL_TOKEN_HERE__" ]]; then
  echo "[ERROR] OPENCLAW_GATEWAY_TOKEN is missing. Please edit .env first."
  exit 1
fi

BIND_HOST="${HOST:-127.0.0.1}"
if [[ "${ALLOW_NON_LOCAL_BIND:-0}" != "1" ]]; then
  if [[ "$BIND_HOST" != "127.0.0.1" && "$BIND_HOST" != "localhost" && "$BIND_HOST" != "::1" ]]; then
    echo "[ERROR] Refuse to bind non-local host: $BIND_HOST"
    echo "        For privacy safety, use HOST=127.0.0.1 (recommended)."
    echo "        If you fully understand the risk, set ALLOW_NON_LOCAL_BIND=1 to override."
    exit 1
  fi
fi

echo "[xian] starting backend on http://${BIND_HOST}:${PORT:-8787}"
node xian-market-backend.mjs
