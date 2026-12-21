import { createHash, randomBytes } from 'node:crypto';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createApp } from '../src/app.js';
import { jwtVerifier } from '../src/auth.js';
import { PriceBook } from '../src/ai/pricing.js';
import { AiRouter, defaultRoutes } from '../src/ai/router.js';
import { makeTestDb } from './helpers.js';

const ISSUER = 'https://test.supabase.co/auth/v1';
const BASE = 'https://aiteam.example';
let privateKey: CryptoKey;
let verify: ReturnType<typeof jwtVerifier>;
beforeAll(async () => {
  const pair = await generateKeyPair('ES256');
  privateKey = pair.privateKey;
  verify = jwtVerifier({ issuer: ISSUER, keys: createLocalJWKSet({ keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'ES256' }] }) });
});
const appToken = (sub: string) =>
  new SignJWT({ role: 'authenticated' }).setProtectedHeader({ alg: 'ES256', kid: 'k1' }).setSubject(sub).setIssuer(ISSUER).setAudience('authenticated').setIssuedAt().setExpirationTime('1h').sign(privateKey);

const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';

describe('Claude 앱 커넥터(MCP)', () => {
  let t: Awaited<ReturnType<typeof makeTestDb>>;
  let app: ReturnType<typeof createApp>;
  let a: string;
  let b: string;

  beforeEach(async () => {
    t = await makeTestDb();
    a = await t.addUser();
    b = await t.addUser();
    app = createApp({ db: t.db, verify, router: new AiRouter({}, defaultRoutes('g', 'm')), prices: new PriceBook(), publicBaseUrl: BASE, log: () => {} });
  });

  const req = (path: string, init?: RequestInit) => app.request(`${BASE}${path}`, init);

  /** Claude 앱이 하는 일 전체: 등록 → (사용자) 연결 코드 입력 → 토큰 */
  async function connect(userId: string, clientName = 'Claude') {
    const reg = await req('/mcp-oauth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: clientName, redirect_uris: [REDIRECT] }) });
    expect(reg.status).toBe(201);
    const { client_id } = (await reg.json()) as { client_id: string };

    const pairRes = await req('/v1/mcp/pair-code', { method: 'POST', headers: { authorization: `Bearer ${await appToken(userId)}` } });
    const { code: pair } = (await pairRes.json()) as { code: string };
    expect(pair).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);

    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const q = new URLSearchParams({ client_id, redirect_uri: REDIRECT, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 'st1' });
    const pageRes = await req(`/mcp-oauth/authorize?${q}`);
    expect(pageRes.status).toBe(200);
    expect(await pageRes.text()).toContain(`${clientName} 앱을 AI 팀에 연결`);

    const form = new URLSearchParams({ clientId: client_id, redirectUri: REDIRECT, codeChallenge: challenge, method: 'S256', state: 'st1', responseType: 'code', pair: pair.toLowerCase() });
    const post = await req('/mcp-oauth/authorize', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString() });
    expect(post.status).toBe(302);
    const loc = new URL(post.headers.get('location')!);
    expect(loc.origin + loc.pathname).toBe(REDIRECT);
    expect(loc.searchParams.get('state')).toBe('st1');

    const tok = await req('/mcp-oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: loc.searchParams.get('code')!, code_verifier: verifier, client_id, redirect_uri: REDIRECT }).toString(),
    });
    expect(tok.status).toBe(200);
    return { client_id, ...((await tok.json()) as { access_token: string; refresh_token: string }) };
  }

  let rpcId = 0;
  async function rpc(token: string, method: string, params?: unknown) {
    const r = await req('/mcp', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }) });
    expect(r.status).toBe(200);
    return (await r.json()) as { result?: any; error?: any };
  }
  const call = async (token: string, name: string, args: unknown) => (await rpc(token, 'tools/call', { name, arguments: args })).result as { content: { text: string }[]; structuredContent?: any; isError?: boolean };

  it('연결 전에는 401 + 표준 안내, 메타데이터가 있다', async () => {
    const r = await req('/mcp', { method: 'POST', body: '{}' });
    expect(r.status).toBe(401);
    expect(r.headers.get('www-authenticate')).toContain(`${BASE}/.well-known/oauth-protected-resource`);
    const prm = (await (await req('/.well-known/oauth-protected-resource')).json()) as any;
    expect(prm.resource).toBe(`${BASE}/mcp`);
    const as = (await (await req('/.well-known/oauth-authorization-server')).json()) as any;
    expect(as.registration_endpoint).toBe(`${BASE}/mcp-oauth/register`);
    expect(as.code_challenge_methods_supported).toEqual(['S256']);
  });

  it('Claude 앱이 만든 프로젝트·파일이 우리 앱 채널에 그대로 나타난다', async () => {
    const { access_token } = await connect(a);
    const init = await rpc(access_token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-ai', version: '1' } });
    expect(init.result.serverInfo.name).toBe('ai-team');
    const tools = await rpc(access_token, 'tools/list');
    expect(tools.result.tools.map((x: any) => x.name)).toEqual(['list_projects', 'create_project', 'get_project', 'read_files', 'write_files', 'post_message']);

    const created = await call(access_token, 'create_project', { title: '쇼핑몰', request: '쇼핑몰 만들어 줘', kind: 'website' });
    const pid = created.structuredContent.project_id as string;

    const bad = await call(access_token, 'write_files', { project_id: pid, summary: 'x', files: [{ path: '../evil', content: 'x' }] });
    expect(bad.isError).toBe(true);

    const w = await call(access_token, 'write_files', { project_id: pid, summary: '첫 화면을 만들었어요', files: [{ path: 'index.html', content: '<!doctype html><html><body><script src="app.js"></script></body></html>' }] });
    expect(w.structuredContent.checksPassed).toBe(false); // app.js 없음 → 자동 점검이 잡는다
    const w2 = await call(access_token, 'write_files', { project_id: pid, summary: 'app.js 추가', files: [{ path: 'app.js', content: 'const x = 1;' }] });
    expect(w2.structuredContent.checksPassed).toBe(true);
    expect(w2.structuredContent.preview).toMatch(new RegExp(`^${BASE}/p/[A-Za-z0-9_-]+/index.html$`));

    // 우리 iPhone 앱(같은 사용자)에서 보이는 채널
    const auth = { authorization: `Bearer ${await appToken(a)}` };
    const msgs = (await (await req(`/v1/projects/${pid}/messages`, { headers: auth })).json()) as any;
    const list = (msgs.messages ?? msgs) as any[];
    const claudeMsgs = list.filter((m) => m.authorName === 'Claude');
    expect(claudeMsgs.map((m) => m.kind)).toEqual(['files', 'files']);
    expect(claudeMsgs[0].model).toBe('사용자의 Claude 앱');
    const files = (await (await req(`/v1/projects/${pid}/files`, { headers: auth })).json()) as any;
    expect((files.files ?? files).map((f: any) => f.path).sort()).toEqual(['app.js', 'index.html']);

    // 다른 사용자(b)의 Claude 는 a 의 프로젝트를 못 본다
    const other = await connect(b);
    const peek = await call(other.access_token, 'get_project', { project_id: pid });
    expect(peek.isError).toBe(true);
    const list2 = await call(other.access_token, 'list_projects', {});
    expect(list2.structuredContent.projects).toEqual([]);
  });

  it('ChatGPT 앱이 Claude 가 쓴 파일을 읽고 검토를 남긴다', async () => {
    const c = await connect(a, 'Claude');
    const g = await connect(a, 'ChatGPT');
    const pid = (await call(c.access_token, 'create_project', { title: '메모', request: '메모 앱' })).structuredContent.project_id;
    await call(c.access_token, 'write_files', { project_id: pid, summary: '메모 코드', files: [{ path: 'memo.js', content: 'export const memo = [];' }] });
    const read = await call(g.access_token, 'read_files', { project_id: pid });
    expect(read.content[0]!.text).toContain('export const memo');
    await call(g.access_token, 'post_message', { project_id: pid, kind: 'review', content: '좋아요', approved: true, issues: [{ problem: '저장 기능 없음', severity: 'low' }] });
    const ctx = await call(c.access_token, 'get_project', { project_id: pid });
    expect(ctx.content[0]!.text).toContain('[ChatGPT/review] 좋아요');

    const status = (await (await req('/v1/mcp/status', { headers: { authorization: `Bearer ${await appToken(a)}` } })).json()) as any;
    expect(status.url).toBe(`${BASE}/mcp`);
    expect(status.connectedApps.sort()).toEqual(['ChatGPT', 'Claude']);
  });

  it('연결 코드·토큰 보안: 한 번만, 틀린 PKCE 거절, 갱신 교체, 연결 끊기', async () => {
    const reg = (await (await req('/mcp-oauth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude', redirect_uris: ['http://evil.example/cb'] }) })).json()) as any;
    expect(reg.error).toBe('invalid_redirect_uri');

    const { client_id, refresh_token, access_token } = await connect(a);
    // 갱신: 새 토큰, 옛 갱신 토큰은 다시 못 씀
    const refresh = (body: Record<string, string>) => req('/mcp-oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body).toString() });
    const r1 = await refresh({ grant_type: 'refresh_token', refresh_token, client_id });
    expect(r1.status).toBe(200);
    expect((await refresh({ grant_type: 'refresh_token', refresh_token, client_id })).status).toBe(400);

    // 틀린 연결 코드
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const form = new URLSearchParams({ clientId: client_id, redirectUri: REDIRECT, codeChallenge: challenge, method: 'S256', state: '', responseType: 'code', pair: 'AAAA-AAAA' });
    const wrong = await req('/mcp-oauth/authorize', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString() });
    expect(wrong.status).toBe(400);
    expect(await wrong.text()).toContain('연결 코드가 맞지 않거나');

    // 연결 끊기 → 접근 토큰 무효
    await req('/v1/mcp/connections', { method: 'DELETE', headers: { authorization: `Bearer ${await appToken(a)}` } });
    const after = await req('/mcp', { method: 'POST', headers: { authorization: `Bearer ${access_token}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) });
    expect(after.status).toBe(401);
  });

  it('PKCE 가 틀리면 토큰을 주지 않는다', async () => {
    const reg = (await (await req('/mcp-oauth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude', redirect_uris: [REDIRECT] }) })).json()) as any;
    const pair = ((await (await req('/v1/mcp/pair-code', { method: 'POST', headers: { authorization: `Bearer ${await appToken(a)}` } })).json()) as any).code;
    const challenge = createHash('sha256').update('right-verifier-right-verifier-right-verifier').digest('base64url');
    const form = new URLSearchParams({ clientId: reg.client_id, redirectUri: REDIRECT, codeChallenge: challenge, method: 'S256', state: '', responseType: 'code', pair });
    const post = await req('/mcp-oauth/authorize', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString() });
    const code = new URL(post.headers.get('location')!).searchParams.get('code')!;
    const tok = await req('/mcp-oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: 'wrong-verifier-wrong-verifier-wrong-verifier', client_id: reg.client_id }).toString() });
    expect(tok.status).toBe(400);
    // 같은 코드는 한 번만
    const again = await req('/mcp-oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: 'right-verifier-right-verifier-right-verifier', client_id: reg.client_id }).toString() });
    expect(again.status).toBe(400);
  });
});
