#!/usr/bin/env bash
# Nightlines 1.3.0 — Lightweight Oracle AMD Watchdog
# Monitors:
#   1) Test Worker /health endpoint (URL provided via runtime env file mode 0600)
#   2) Local cloudflared metrics readiness endpoints (127.0.0.1:<port>/ready)
#   3) VPS load, memory, and root disk utilization
#
# Security & safety rules:
# - Never prints secrets, tokens, or raw URLs (when REDACT_URL=1) into logs.
# - Never restarts or interferes with AdGuardHome, gost, Sub2API, sing-box, or oci-claimer.
# - Optional Telegram transition alerts use TELEGRAM_BOT_TOKEN & TELEGRAM_CHAT_ID from env only.

set -u

LOG_FILE="${LOG_FILE:-/var/log/nightlines-watchdog/watchdog.log}"
CHECK_INTERVAL_SEC="${CHECK_INTERVAL_SEC:-60}"
CLOUDFLARED_METRICS_PORTS="${CLOUDFLARED_METRICS_PORTS:-20241 20242}"
WORKER_HEALTH_URL="${WORKER_HEALTH_URL:-}"
LOAD_WARN_THRESHOLD="${LOAD_WARN_THRESHOLD:-2.0}"
DISK_WARN_PCT="${DISK_WARN_PCT:-85}"
REDACT_URL="${REDACT_URL:-1}"
ONCE=0

if [[ "${1:-}" == "--once" ]]; then
  ONCE=1
fi

mkdir -p "$(dirname "$LOG_FILE")" 2>/dev/null || true

LAST_STATUS=""

notify_telegram_transition() {
  local new_status="$1"
  local summary="$2"
  local token="${TELEGRAM_BOT_TOKEN:-}"
  local chat_id="${TELEGRAM_CHAT_ID:-}"
  if [[ -z "$token" || -z "$chat_id" ]]; then
    return 0
  fi
  local payload
  payload=$(jq -nc --arg chat_id "$chat_id" --arg text "[Nightlines Watchdog] status=${new_status} | ${summary}" '{chat_id:$chat_id,text:$text,disable_web_page_preview:true}')
  printf 'url = "https://api.telegram.org/bot%s/sendMessage"\n' "$token" \
    | curl -fsS --max-time 8 -H 'content-type: application/json' -d "$payload" -K - >/dev/null 2>&1 || true
}

run_check() {
  local ts
  ts=$(date -u +%Y-%m-%dT%H:%M:%SZ)

  # 1. Worker /health check
  local worker_ok="false"
  local worker_http="0"
  local worker_ver=""
  local worker_colo=""
  local worker_kv="false"
  local worker_ae="false"
  local worker_ms="0"
  local worker_target="unset"

  if [[ -n "$WORKER_HEALTH_URL" ]]; then
    if [[ "$REDACT_URL" == "1" ]]; then
      worker_target="<worker-test>/health"
    else
      worker_target="$WORKER_HEALTH_URL"
    fi
    local raw_resp body meta time_s
    raw_resp=$(printf 'url = "%s"\n' "$WORKER_HEALTH_URL" \
      | curl -sS --max-time 8 -w '\n%{http_code} %{time_total}' -K - 2>/dev/null || printf '\n000 0')
    meta=$(printf '%s\n' "$raw_resp" | tail -n1)
    body=$(printf '%s\n' "$raw_resp" | sed '$d')
    worker_http=$(printf '%s' "$meta" | awk '{print $1}')
    time_s=$(printf '%s' "$meta" | awk '{print $2}')
    worker_ms=$(awk -v t="${time_s:-0}" 'BEGIN{printf "%d", t*1000}')
    if [[ "$worker_http" == "200" ]] && printf '%s' "$body" | jq -e '.ok == true' >/dev/null 2>&1; then
      worker_ok="true"
      worker_ver=$(printf '%s' "$body" | jq -r '.version // ""' 2>/dev/null || true)
      worker_colo=$(printf '%s' "$body" | jq -r '.colo // ""' 2>/dev/null || true)
      worker_kv=$(printf '%s' "$body" | jq -r '.kvBound // false' 2>/dev/null || printf 'false')
      worker_ae=$(printf '%s' "$body" | jq -r '.analyticsBound // false' 2>/dev/null || printf 'false')
    fi
  fi

  # 2. Local cloudflared readiness endpoints
  local tunnels_json="[]"
  local tunnels_all_ok="true"
  local tunnel_total_conns=0
  for port in $CLOUDFLARED_METRICS_PORTS; do
    local t_resp t_status t_conns
    t_resp=$(curl -fsS --max-time 3 "http://127.0.0.1:${port}/ready" 2>/dev/null || true)
    t_status=$(printf '%s' "$t_resp" | jq -r '.status // 0' 2>/dev/null || printf '0')
    t_conns=$(printf '%s' "$t_resp" | jq -r '.readyConnections // 0' 2>/dev/null || printf '0')
    if [[ "$t_status" != "200" || "${t_conns:-0}" -lt 1 ]]; then
      tunnels_all_ok="false"
    fi
    tunnel_total_conns=$((tunnel_total_conns + ${t_conns:-0}))
    tunnels_json=$(jq -nc --argjson arr "$tunnels_json" --arg port "$port" --argjson st "${t_status:-0}" --argjson rc "${t_conns:-0}" '$arr + [{port:($port|tonumber),status:$st,readyConnections:$rc}]')
  done

  # 3. VPS load, memory, and disk
  local load1 load5 load15 mem_avail_mb swap_used_mb disk_pct
  read -r load1 load5 load15 _ < /proc/loadavg
  mem_avail_mb=$(free -m | awk '/^Mem:/ {print $7}')
  swap_used_mb=$(free -m | awk '/^Swap:/ {print $3}')
  disk_pct=$(df -P / | awk 'NR==2 {gsub("%","",$5); print $5}')

  local overall="ok"
  if [[ -n "$WORKER_HEALTH_URL" && "$worker_ok" != "true" ]]; then
    overall="degraded"
  fi
  if [[ "$tunnels_all_ok" != "true" ]]; then
    overall="degraded"
  fi
  if awk -v l="$load1" -v th="$LOAD_WARN_THRESHOLD" 'BEGIN{exit !(l > th)}'; then
    if [[ "$overall" == "ok" ]]; then overall="warn"; fi
  fi
  if [[ "${disk_pct:-0}" -ge "$DISK_WARN_PCT" ]]; then
    if [[ "$overall" == "ok" ]]; then overall="warn"; fi
  fi

  local line
  line=$(jq -nc \
    --arg ts "$ts" \
    --arg status "$overall" \
    --arg worker_target "$worker_target" \
    --argjson worker_ok "$worker_ok" \
    --arg worker_http "$worker_http" \
    --arg worker_ver "$worker_ver" \
    --arg worker_colo "$worker_colo" \
    --argjson worker_kv "$worker_kv" \
    --argjson worker_ae "$worker_ae" \
    --argjson worker_ms "$worker_ms" \
    --argjson tunnels_ok "$tunnels_all_ok" \
    --argjson tunnel_conns "$tunnel_total_conns" \
    --argjson tunnels "$tunnels_json" \
    --arg load1 "$load1" \
    --arg load5 "$load5" \
    --arg load15 "$load15" \
    --argjson mem_avail_mb "${mem_avail_mb:-0}" \
    --argjson swap_used_mb "${swap_used_mb:-0}" \
    --argjson disk_pct "${disk_pct:-0}" \
    '{
      ts:$ts,
      status:$status,
      worker:{target:$worker_target,ok:$worker_ok,http:($worker_http|tonumber),version:$worker_ver,colo:$worker_colo,kvBound:$worker_kv,analyticsBound:$worker_ae,rttMs:$worker_ms},
      tunnels:{allOk:$tunnels_ok,totalReadyConnections:$tunnel_conns,endpoints:$tunnels},
      host:{load1:($load1|tonumber),load5:($load5|tonumber),load15:($load15|tonumber),memAvailMb:$mem_avail_mb,swapUsedMb:$swap_used_mb,diskPct:$disk_pct}
    }')

  printf '%s\n' "$line" >> "$LOG_FILE"

  if [[ -n "$LAST_STATUS" && "$LAST_STATUS" != "$overall" ]]; then
    notify_telegram_transition "$overall" "worker_ok=${worker_ok} tunnels_ok=${tunnels_all_ok} load1=${load1} disk=${disk_pct}%"
  fi
  LAST_STATUS="$overall"
}

if [[ "$ONCE" -eq 1 ]]; then
  run_check
  exit 0
fi

while true; do
  run_check
  sleep "$CHECK_INTERVAL_SEC"
done
