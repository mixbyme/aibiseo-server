#!/usr/bin/env bash
# 클립보드에 복사해 둔 AI 키를 server/.env 에 저장한다. 키는 화면에 출력하지 않는다.
#   npm run key:gemini   (Google AI Studio 키, AIza 또는 새 형식 AQ. 로 시작)
#   npm run key:claude   (Claude Console 키, sk-ant- 로 시작)
#   npm run key:openai   (OpenAI 키, sk- 로 시작)
set -euo pipefail
cd "$(dirname "$0")/.."

case "${1:-}" in
  gemini) VAR=GEMINI_API_KEY; PREFIX='AIza'; PREFIX2='AQ.'; NAME='Gemini' ;;
  claude) VAR=ANTHROPIC_API_KEY; PREFIX='sk-ant-'; NAME='Claude' ;;
  openai) VAR=OPENAI_API_KEY; PREFIX='sk-'; NAME='OpenAI' ;;
  *) echo "사용법: npm run key:gemini | key:claude | key:openai" >&2; exit 1 ;;
esac

KEY="$(pbpaste | tr -d '[:space:]')"
if { [[ "$KEY" != "$PREFIX"* ]] && { [[ -z "${PREFIX2:-}" ]] || [[ "$KEY" != "$PREFIX2"* ]]; }; } || [[ ! "$KEY" =~ ^[A-Za-z0-9._-]+$ ]]; then
  echo "❌ 복사된 내용이 $NAME 키가 아니에요($PREFIX${PREFIX2:+ 또는 $PREFIX2} 로 시작해야 해요). 키를 다시 복사한 뒤 실행하세요." >&2
  exit 1
fi

touch .env
chmod 600 .env
if grep -q "^${VAR}=" .env; then
  sed -i '' "s|^${VAR}=.*|${VAR}=${KEY}|" .env
else
  printf '%s=%s\n' "$VAR" "$KEY" >> .env
fi
printf '' | pbcopy   # 클립보드에 키가 남지 않게 비운다
echo "✅ $NAME 키를 server/.env 에 저장했어요. 서버(npm run public)가 켜져 있으면 몇 초 안에 다시 시작해 반영됩니다."

# npm run public 이 켜져 있으면 서버만 다시 띄운다(공개 주소는 그대로).
pkill -f "local/main.ts" 2>/dev/null || true
