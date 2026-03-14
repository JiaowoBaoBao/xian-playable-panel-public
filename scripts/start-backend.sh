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

echo "[xian] starting backend on http://${HOST:-127.0.0.1}:${PORT:-8787}"
node xian-market-backend.mjs
