"""Render 에 AI 비서 서버(무료, 싱가포르)를 만들거나 환경 변수를 갱신한다. 비밀 값은 출력하지 않는다.
  python3 scripts/render_setup.py          # 서비스 만들기(이미 있으면 환경 변수만 갱신)
"""
import json, os, subprocess, sys, urllib.request, urllib.error
root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
os.chdir(root)
env = {}
for line in open('.env', encoding='utf-8'):
    line = line.rstrip('\n')
    if '=' in line and not line.lstrip().startswith('#'):
        k, v = line.split('=', 1); env[k.strip()] = v
KEY = env.get('RENDER_API_KEY') or sys.exit('RENDER_API_KEY 가 없어요')

def api(method, path, body=None):
    req = urllib.request.Request('https://api.render.com/v1' + path, method=method,
        data=json.dumps(body).encode() if body is not None else None,
        headers={'Authorization': 'Bearer ' + KEY, 'accept': 'application/json', 'content-type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            t = r.read(); return json.loads(t) if t else None
    except urllib.error.HTTPError as e:
        sys.exit(f'Render API 오류 {e.code}: {e.read().decode()[:400]}')

def read(p): return open(p, encoding='utf-8').read().strip()
try: gh = subprocess.run(['gh', 'auth', 'token'], capture_output=True, text=True, timeout=10).stdout.strip()
except Exception: gh = ''
vals = {
    'DATABASE_URL': env.get('CLOUD_DATABASE_URL', ''),
    'JWT_SECRET': read('.local/jwt-secret'),
    'SIDESTORE_KEY': read('.local/sidestore-key'),
    'AI_KEY_ENCRYPTION_SECRET': read('.local/key-secret'),
    'GITHUB_TOKEN': gh,
    'LOCAL_DATA_DIR': '/tmp/aibiseo',
}
for k in ['GEMINI_API_KEY', 'OPENAI_API_KEY', 'OPENAI_MODEL', 'GOOGLE_IOS_CLIENT_ID', 'GOOGLE_WEB_CLIENT_ID', 'UNLIMITED_TESTING', 'APP_UPDATE_ENABLED', 'APP_UPDATE_OWNERS', 'KAKAO_REST_API_KEY',
          'KAKAO_LOGIN', 'KAKAO_CLIENT_SECRET', 'APPLE_CLIENT_IDS', 'SMS_LOGIN', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_SMS_FROM']:
    if env.get(k): vals[k] = env[k]
if len(sys.argv) > 1 and sys.argv[1].startswith('https://'): vals['PUBLIC_BASE_URL'] = sys.argv[1].rstrip('/')
vals = {k: v for k, v in vals.items() if v}
if not vals.get('DATABASE_URL'): sys.exit('CLOUD_DATABASE_URL 이 없어요')

owner = api('GET', '/owners')[0]['owner']['id']
existing = [s['service'] for s in api('GET', '/services?name=aibiseo&limit=20') or []]
if existing:
    svc = existing[0]
    api('PUT', f"/services/{svc['id']}/env-vars", [{'key': k, 'value': v} for k, v in vals.items()])
    print('환경 변수 갱신:', ', '.join(sorted(vals)))
else:
    res = api('POST', '/services', {
        'type': 'web_service', 'name': 'aibiseo', 'ownerId': owner,
        'repo': 'https://github.com/mixbyme/aibiseo-server', 'branch': 'main', 'autoDeploy': 'no',
        'envVars': [{'key': k, 'value': v} for k, v in vals.items()],
        'serviceDetails': {'runtime': 'docker', 'plan': 'free', 'region': 'singapore', 'healthCheckPath': '/health',
                           'envSpecificDetails': {'dockerfilePath': './server/Dockerfile.cloud', 'dockerContext': '.'}},
    })
    svc = res['service']
    print('서비스 만듦:', ', '.join(sorted(vals)))
print('id', svc['id'])
print('url', svc.get('serviceDetails', {}).get('url'))
