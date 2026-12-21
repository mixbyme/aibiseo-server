#!/usr/bin/env bash
# Twilio 연결 정보 3가지를 클립보드에서 하나씩 읽어 server/.env 에 저장한다. 비밀 값(Auth Token)은 화면에 출력하지 않는다.
#   npm run key:twilio
set -euo pipefail
cd "$(dirname "$0")/.."
touch .env
chmod 600 .env

save() {
  if grep -q "^$1=" .env; then sed -i '' "s|^$1=.*|$1=$2|" .env; else printf '%s=%s\n' "$1" "$2" >> .env; fi
}

ask() { # $1 안내, $2 검사 정규식
  while true; do
    read -r -p "$1 복사한 뒤 Enter ▶ " _ </dev/tty
    local v; v="$(pbpaste | tr -d '[:space:]')"
    if [[ "$v" =~ $2 ]]; then printf '%s' "$v"; return; fi
    echo "  ❌ 복사된 내용이 맞지 않아요. 다시 복사해 주세요." >&2
  done
}

echo "Twilio 콘솔(console.twilio.com) 첫 화면의 'Account Info'에서 차례로 복사하세요."
SID="$(ask '1) Account SID(AC 로 시작)를' '^AC[0-9a-f]{32}$')"
echo "  ✅ Account SID"
TOKEN="$(ask '2) Auth Token(눈 모양 눌러 보이게 한 뒤)을' '^[0-9a-f]{32}$')"
printf '' | pbcopy
echo "  ✅ Auth Token (화면에 표시하지 않아요)"
NUM="$(ask '3) Twilio 전화번호(My Twilio phone number, + 로 시작)를' '^\+?[0-9() -]{8,20}$')"
NUM="+${NUM//[^0-9]/}"
echo "  ✅ 발신 번호 $NUM"

# 계정이 맞는지 Twilio 에 확인(통화는 걸지 않는다).
CODE=$(curl -s -o /dev/null -w '%{http_code}' -u "$SID:$TOKEN" "https://api.twilio.com/2010-04-01/Accounts/$SID.json" || true)
if [[ "$CODE" != "200" ]]; then
  echo "❌ Twilio 가 이 SID·Token 을 받지 않았어요(HTTP $CODE). Auth Token 을 다시 복사해 주세요." >&2
  exit 1
fi

save TWILIO_ACCOUNT_SID "$SID"
save TWILIO_AUTH_TOKEN "$TOKEN"
save TWILIO_FROM_NUMBER "$NUM"
printf '' | pbcopy
echo "✅ Twilio 연결 정보를 server/.env 에 저장했어요. 서버가 몇 초 안에 다시 시작해 반영됩니다."
pkill -f "local/main.ts" 2>/dev/null || true
