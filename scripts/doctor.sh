#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT_DIR"

if [[ -f .env ]]; then
  # shellcheck disable=SC2046
  export $(grep -E '^[A-Za-z_][A-Za-z0-9_]*=' .env | xargs)
fi

HOST_VAL="${HOST:-127.0.0.1}"
PORT_VAL="${PORT:-8787}"
ALLOW_ORIGIN_VAL="${ALLOW_ORIGIN:-http://127.0.0.1:8000}"
GATEWAY_URL="${OPENCLAW_GATEWAY_URL:-http://127.0.0.1:18789}"
BACKEND_URL="http://${HOST_VAL}:${PORT_VAL}"
TOKEN_VAL="${OPENCLAW_GATEWAY_TOKEN:-}"

PASS=0
WARN=0
FAIL=0

pass(){ echo "[PASS] $*"; PASS=$((PASS+1)); }
warn(){ echo "[WARN] $*"; WARN=$((WARN+1)); }
fail(){ echo "[FAIL] $*"; FAIL=$((FAIL+1)); }

is_local_host(){
  local h="$1"
  [[ "$h" == "127.0.0.1" || "$h" == "localhost" || "$h" == "::1" ]]
}

echo "== Xian Playable Panel Doctor =="
echo "(privacy-safe checks; token value will not be printed)"
echo

# 1) Privacy baseline
if is_local_host "$HOST_VAL"; then
  pass "HOST is local-only: $HOST_VAL"
else
  fail "HOST is non-local: $HOST_VAL (set HOST=127.0.0.1 to protect privacy)"
fi

if [[ "$ALLOW_ORIGIN_VAL" =~ ^https?://(127\.0\.0\.1|localhost)(:[0-9]+)?$ ]]; then
  pass "ALLOW_ORIGIN is local: $ALLOW_ORIGIN_VAL"
else
  warn "ALLOW_ORIGIN is not local-only: $ALLOW_ORIGIN_VAL"
fi

if [[ -z "$TOKEN_VAL" || "$TOKEN_VAL" == "__PUT_YOUR_LOCAL_TOKEN_HERE__" ]]; then
  fail "OPENCLAW_GATEWAY_TOKEN missing (edit .env)"
else
  pass "OPENCLAW_GATEWAY_TOKEN is set"
fi

# 2) Gateway check
TMP_GW="$(mktemp)"
GW_CODE=$(curl -sS --max-time 35 -o "$TMP_GW" -w "%{http_code}" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer ${TOKEN_VAL}" \
  -d '{"model":"gmn/gpt-5.3-codex","messages":[{"role":"user","content":"/crypto-market-rank top 3"}]}' \
  "${GATEWAY_URL}/v1/chat/completions" || true)

if [[ "$GW_CODE" == "200" ]]; then
  pass "Gateway chat completions is reachable"
else
  fail "Gateway check failed (HTTP ${GW_CODE}) at ${GATEWAY_URL}/v1/chat/completions"
  echo "       Tip: verify OpenClaw gateway is running and token is valid."
fi
rm -f "$TMP_GW"

# 3) Backend health check
TMP_HEALTH="$(mktemp)"
HEALTH_CODE=$(curl -sS --max-time 8 -o "$TMP_HEALTH" -w "%{http_code}" "${BACKEND_URL}/api/market/health" || true)
if [[ "$HEALTH_CODE" == "200" ]]; then
  pass "Backend health endpoint is reachable"
else
  warn "Backend not running yet at ${BACKEND_URL} (start with ./scripts/start-backend.sh)"
fi
rm -f "$TMP_HEALTH"

# 4) Snapshot check (if backend up)
if [[ "$HEALTH_CODE" == "200" ]]; then
  TMP_SNAP="$(mktemp)"
  SNAP_CODE=$(curl -sS --max-time 18 -o "$TMP_SNAP" -w "%{http_code}" "${BACKEND_URL}/api/market/snapshot?noWarm=1" || true)
  if [[ "$SNAP_CODE" == "200" ]]; then
    pass "Market snapshot endpoint works"
    ROUTE=$(python3 - <<'PY' "$TMP_SNAP"
import json,sys
try:
    d=json.load(open(sys.argv[1]))
    print(d.get('route') or '-')
except:
    print('-')
PY
)
    echo "       route=${ROUTE}"
  else
    fail "Snapshot check failed (HTTP ${SNAP_CODE})"
  fi
  rm -f "$TMP_SNAP"
fi

echo
echo "Summary: PASS=${PASS} WARN=${WARN} FAIL=${FAIL}"

if (( FAIL > 0 )); then
  echo "Doctor result: NOT READY"
  exit 1
fi

echo "Doctor result: READY"
