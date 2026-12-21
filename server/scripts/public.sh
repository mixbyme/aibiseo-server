#!/usr/bin/env bash
# 로컬 서버 + 무료 공개 주소(Cloudflare 임시 터널)를 함께 실행한다.
# - 계정 없이 https://<랜덤>.trycloudflare.com 주소가 생긴다. LTE 등 어디서나 접속 가능.
# - 실행할 때마다 주소가 바뀐다. 바뀌면 앱 설정 > 서버 주소에 새 주소를 넣는다.
# - 이 Mac 이 켜져 있고 이 창이 열려 있는 동안만 동작한다.
set -euo pipefail
cd "$(dirname "$0")/.."

PORT="${PORT:-8787}"
mkdir -p .local
LOG=.local/tunnel.log

# 로컬 DB(PGlite)는 한 프로세스만 열어야 한다.
if pgrep -f "local/main.ts" >/dev/null; then
  echo "로컬 서버가 이미 실행 중이에요. 그 창을 먼저 끄고(Ctrl+C) 다시 실행하세요." >&2
  exit 1
fi

if ! command -v cloudflared >/dev/null; then
  echo "cloudflared 가 없어요. 먼저 설치하세요:  brew install cloudflared" >&2
  exit 1
fi

# Mac 이 잠자기에 들어가면 터널이 끊기고 주소가 사라진다. 이 스크립트가 도는 동안 잠자기를 막는다.
# (덮개를 닫으면 전원 연결 상태가 아닌 한 잠자기에 들어갈 수 있다)
caffeinate -i -s -w $$ &

# QUIC(UDP) 는 일부 네트워크에서 자주 끊겨서 TCP(http2) 를 쓴다.
cloudflared tunnel --no-autoupdate --protocol http2 --url "http://localhost:${PORT}" >"$LOG" 2>&1 &
TUNNEL_PID=$!
trap 'kill $TUNNEL_PID 2>/dev/null || true' EXIT INT TERM

URL=""
for _ in $(seq 1 60); do
  URL=$(grep -Eo 'https://[a-z0-9-]+\.trycloudflare\.com' "$LOG" | head -1 || true)
  [ -n "$URL" ] && break
  if ! kill -0 "$TUNNEL_PID" 2>/dev/null; then
    echo "터널 시작 실패. 로그: server/$LOG" >&2
    exit 1
  fi
  sleep 0.5
done
if [ -z "$URL" ]; then
  echo "30초 안에 공개 주소를 받지 못했어요. 로그: server/$LOG" >&2
  exit 1
fi

echo "$URL" > .local/public-url
echo ""
echo "  ┌──────────────────────────────────────────────────────────────"
echo "  │ 공개 서버 주소: $URL"
echo "  │ 앱 설정 > 서버에 이 주소를 넣으세요 (API·인증 둘 다 같은 주소)"
echo "  └──────────────────────────────────────────────────────────────"
echo ""

# AI 대신 전화(Twilio)는 https 공개 주소가 필요해서 그대로 넘겨준다.
# 서버만 멈췄다 다시 떠도(코드 수정 반영 등) 터널과 주소는 그대로 유지된다. 끝내려면 Ctrl+C.
trap 'kill $TUNNEL_PID 2>/dev/null || true; exit 0' INT TERM
while true; do
  PUBLIC_BASE_URL="$URL" PORT="$PORT" npm run --silent local || true
  echo "서버가 멈췄어요. 2초 뒤 같은 주소로 다시 켭니다. (끝내려면 Ctrl+C)"
  sleep 2
done
