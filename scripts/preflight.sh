#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT_DIR"

if [[ -f .env ]]; then
  # shellcheck disable=SC2046
  export $(grep -E '^[A-Za-z_][A-Za-z0-9_]*=' .env | xargs)
fi

GATEWAY_URL="${OPENCLAW_GATEWAY_URL:-http://127.0.0.1:18789}"
BACKEND_URL="http://${HOST:-127.0.0.1}:${PORT:-8787}"

echo "[1/3] Check gateway chat completions..."
if [[ -z "${OPENCLAW_GATEWAY_TOKEN:-}" || "${OPENCLAW_GATEWAY_TOKEN}" == "__PUT_YOUR_LOCAL_TOKEN_HERE__" ]]; then
  echo "[FAIL] OPENCLAW_GATEWAY_TOKEN not set"
  exit 1
fi

GW_CODE=$(curl -s -o /tmp/xian_gw_resp.json -w "%{http_code}" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer ${OPENCLAW_GATEWAY_TOKEN}" \
  -d '{"model":"gmn/gpt-5.3-codex","messages":[{"role":"user","content":"/crypto-market-rank top 3"}]}' \
  "${GATEWAY_URL}/v1/chat/completions" || true)

if [[ "$GW_CODE" != "200" ]]; then
  echo "[FAIL] gateway /v1/chat/completions returned HTTP ${GW_CODE}"
  echo "Response:"
  cat /tmp/xian_gw_resp.json || true
  exit 1
fi

echo "[2/3] Check backend health..."
HEALTH_CODE=$(curl -s -o /tmp/xian_health_resp.json -w "%{http_code}" "${BACKEND_URL}/api/market/health" || true)
if [[ "$HEALTH_CODE" != "200" ]]; then
  echo "[FAIL] backend health not ready at ${BACKEND_URL}"
  echo "Tip: run ./scripts/start-backend.sh in another terminal"
  exit 1
fi

echo "[3/3] Check market snapshot..."
SNAP_CODE=$(curl -s -o /tmp/xian_snap_resp.json -w "%{http_code}" "${BACKEND_URL}/api/market/snapshot?noWarm=1" || true)
if [[ "$SNAP_CODE" != "200" ]]; then
  echo "[FAIL] snapshot endpoint returned HTTP ${SNAP_CODE}"
  cat /tmp/xian_snap_resp.json || true
  exit 1
fi

echo "[OK] preflight passed"
