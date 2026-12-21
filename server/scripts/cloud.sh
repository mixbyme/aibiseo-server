#!/usr/bin/env bash
# 클라우드 이전 도우미. 비밀 값은 화면에 출력하지 않는다.
#   npm run cloud:db            클립보드의 Neon 연결 주소(postgresql://…)를 server/.env 의 CLOUD_DATABASE_URL 로 저장
#   npm run cloud:copy          로컬 데이터(대화·계정 등)를 클라우드 DB 로 복사 (로컬 서버를 잠시 끈다)
#   npm run cloud:env -- <주소>  Render 환경 변수 묶음을 클립보드에 복사(Render 의 'Add from .env' 에 붙여 넣기)
set -euo pipefail
cd "$(dirname "$0")/.."
touch .env; chmod 600 .env
val() { grep -E "^$1=" .env | tail -1 | cut -d= -f2- || true; }

case "${1:-}" in
  db)
    U="$(pbpaste | tr -d '[:space:]' | sed -E "s/^psql//; s/^'//; s/'$//")"
    if [[ ! "$U" =~ ^postgres(ql)?://[^[:space:]]+@[^[:space:]]+/[^[:space:]]+$ ]]; then
      echo "❌ 복사된 내용이 연결 주소가 아니에요(postgresql:// 로 시작해야 해요). Neon 의 Connection string 을 다시 복사해 주세요." >&2; exit 1
    fi
    if grep -q "^CLOUD_DATABASE_URL=" .env; then
      python3 - "$U" <<'PY'
import sys,re
p='.env'; s=open(p).read(); u=sys.argv[1]
s=re.sub(r'(?m)^CLOUD_DATABASE_URL=.*$', lambda m: 'CLOUD_DATABASE_URL='+u, s); open(p,'w').write(s)
PY
    else printf 'CLOUD_DATABASE_URL=%s\n' "$U" >> .env; fi
    printf '' | pbcopy
    echo "✅ 클라우드 DB 주소를 저장했어요."
    ;;
  render-key)
    K="$(pbpaste | tr -d '[:space:]')"
    [[ "$K" =~ ^rnd_[A-Za-z0-9]+$ ]] || { echo "❌ 복사된 내용이 Render API 키가 아니에요(rnd_ 로 시작). 다시 복사해 주세요." >&2; exit 1; }
    if grep -q "^RENDER_API_KEY=" .env; then sed -i '' "s|^RENDER_API_KEY=.*|RENDER_API_KEY=${K}|" .env; else printf 'RENDER_API_KEY=%s\n' "$K" >> .env; fi
    printf '' | pbcopy
    echo "✅ Render API 키를 저장했어요."
    ;;
  copy)
    U="$(val CLOUD_DATABASE_URL)"; [[ -n "$U" ]] || { echo "❌ 먼저 npm run cloud:db" >&2; exit 1; }
    echo "로컬 서버를 잠시 멈추고 복사해요…"
    pkill -STOP -f "scripts/public.sh" 2>/dev/null || true
    pkill -f "local/main.ts" 2>/dev/null || true; sleep 3
    DATABASE_URL="$U" npx tsx local/copy-to-cloud.ts || { pkill -CONT -f "scripts/public.sh" 2>/dev/null || true; exit 1; }
    pkill -CONT -f "scripts/public.sh" 2>/dev/null || true
    ;;
  env)
    BASE="${2:-}"; [[ "$BASE" == https://* ]] || { echo "❌ 사용법: npm run cloud:env -- https://<서비스>.onrender.com" >&2; exit 1; }
    U="$(val CLOUD_DATABASE_URL)"; [[ -n "$U" ]] || { echo "❌ 먼저 npm run cloud:db" >&2; exit 1; }
    GH="$(gh auth token 2>/dev/null || true)"
    {
      echo "DATABASE_URL=$U"
      echo "PUBLIC_BASE_URL=${BASE%/}"
      echo "JWT_SECRET=$(cat .local/jwt-secret)"
      echo "SIDESTORE_KEY=$(cat .local/sidestore-key)"
      echo "AI_KEY_ENCRYPTION_SECRET=$(cat .local/key-secret)"
      [[ -n "$GH" ]] && echo "GITHUB_TOKEN=$GH"
      for k in GEMINI_API_KEY OPENAI_API_KEY OPENAI_MODEL GOOGLE_IOS_CLIENT_ID UNLIMITED_TESTING APP_UPDATE_ENABLED APP_UPDATE_OWNERS KAKAO_REST_API_KEY; do
        v="$(val $k)"; [[ -n "$v" ]] && echo "$k=$v"
      done
      echo "LOCAL_DATA_DIR=/tmp/aibiseo"
    } | pbcopy
    echo "✅ Render 환경 변수 묶음을 클립보드에 복사했어요(값은 표시하지 않아요). Render 의 Environment → 'Add from .env' 에 붙여 넣으세요."
    echo "   붙여 넣은 뒤에는 클립보드를 비우려고 아무 글자나 한 번 복사해 두세요."
    ;;
  *) echo "사용법: npm run cloud:db | cloud:copy | cloud:env -- <https 주소>" >&2; exit 1 ;;
esac
