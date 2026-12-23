#!/usr/bin/env bash
set -euo pipefail

IMAGE="${EVENTOPS_BACKEND_IMAGE:-eventops-backend:ci}"
NAME="eventops-backend-smoke-${GITHUB_RUN_ID:-local}"
HOST_PORT="${EVENTOPS_SMOKE_PORT:-18787}"
HEADERS_FILE="$(mktemp)"
BODY_FILE="$(mktemp)"

cleanup() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  rm -f "$HEADERS_FILE" "$BODY_FILE"
}
trap cleanup EXIT

docker run -d \
  --name "$NAME" \
  -p "127.0.0.1:${HOST_PORT}:8787" \
  -e NODE_ENV=development \
  -e PORT=8787 \
  -e SUPABASE_URL=https://eventops-smoke.supabase.co \
  -e SUPABASE_ANON_KEY=smoke-anon-key-not-a-real-credential \
  -e SUPABASE_SERVICE_ROLE_KEY=smoke-service-role-key-not-a-real-credential \
  -e RATE_LIMIT_HASH_SECRET=0123456789abcdef0123456789abcdef \
  "$IMAGE" >/dev/null

ready=0
for attempt in $(seq 1 20); do
  if curl --silent --show-error --fail \
      --dump-header "$HEADERS_FILE" \
      "http://127.0.0.1:${HOST_PORT}/health/live" \
      --output "$BODY_FILE"; then
    ready=1
    break
  fi
  sleep 1
done

if [[ "$ready" != "1" ]]; then
  echo "ERROR: backend container did not become live." >&2
  docker logs "$NAME" >&2 || true
  exit 1
fi

grep -q '"status":"ok"' "$BODY_FILE" || {
  echo "ERROR: unexpected liveness response." >&2
  cat "$BODY_FILE" >&2
  exit 1
}

grep -qi '^x-request-id:' "$HEADERS_FILE" || {
  echo "ERROR: missing X-Request-Id response header." >&2
  cat "$HEADERS_FILE" >&2
  exit 1
}

if grep -qi '^x-powered-by:' "$HEADERS_FILE"; then
  echo "ERROR: Express x-powered-by header is exposed." >&2
  exit 1
fi

echo "[backend-smoke] container starts, /health/live answers and request correlation header is present."
