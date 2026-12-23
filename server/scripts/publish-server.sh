#!/usr/bin/env bash
# 서버 코드만 공개 저장소(mixbyme/aibiseo-server)에 올리고 Render 배포를 시작한다.
# 앱 코드·비밀 값(.env, .local)은 올리지 않는다(git 에 올라간 server/, supabase/ 만 git archive 로 복사).
#   bash server/scripts/publish-server.sh
set -euo pipefail
cd "$(dirname "$0")/../.."
PUB=mixbyme/aibiseo-server
TMP="$(mktemp -d)"
gh repo view "$PUB" >/dev/null 2>&1 || gh repo create "$PUB" --public --description "AI 비서 서버 (클라우드 배포용 사본, 비밀 값 없음)" >/dev/null
git clone -q "https://github.com/$PUB.git" "$TMP/pub" 2>/dev/null || { mkdir -p "$TMP/pub"; git -C "$TMP/pub" init -q; git -C "$TMP/pub" remote add origin "https://github.com/$PUB.git"; }
cd "$TMP/pub"
git checkout -q -B main
git rm -rq --ignore-unmatch . >/dev/null 2>&1 || true
git -C "$OLDPWD" archive HEAD server supabase .dockerignore | tar -x -C .
mkdir -p .github/workflows && cp server/deploy/wake.yml .github/workflows/wake.yml   # 주기적 감시용 깨우기(공개 저장소는 무료)
git add -A
if git diff --cached --quiet; then echo "바뀐 것 없음"; else
  git -c user.name="AIBiseo Dev" -c user.email="dev@aibiseo.local" commit -qm "서버 $(git -C "$OLDPWD" rev-parse --short HEAD)"
  git push -q origin main
  echo "공개 저장소에 올림: $(git rev-parse --short HEAD)"
fi
rm -rf "$TMP"
