import { readFileSync } from 'node:fs';
import type { Context, Hono } from 'hono';
import type { Env } from '../app.js';
import type { TeamStore } from '../team/store.js';
import { appLabel, McpAuth, McpAuthError, type McpCaller } from './auth.js';
import { callTool, SERVER_INSTRUCTIONS, TOOL_DEFS } from './tools.js';

/**
 * "AI 팀" MCP 커넥터. 사용자가 자기 Claude(·ChatGPT) 앱에 이 서버 주소(…/mcp)를 커넥터로 추가하면,
 * 그 앱 안에서 그 앱의 AI 가 직접 코드를 쓰고 결과를 이 프로젝트에 저장한다.
 *
 *  - /.well-known/oauth-protected-resource, /.well-known/oauth-authorization-server : 표준 OAuth 안내
 *  - /mcp-oauth/register, /authorize, /token : 동적 등록 + 연결 코드 로그인 + PKCE
 *  - POST /mcp : MCP(Streamable HTTP, JSON 응답, 상태 없음)
 * 비밀번호·AI 키는 다루지 않는다.
 */

const SUPPORTED_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_BODY = 1_600_000;

export interface McpDeps {
  auth: McpAuth;
  store: TeamStore;
  /** 공개 https 주소. 없으면 요청 주소로 추정한다. */
  publicBaseUrl?: string;
  log?: (m: string, e?: unknown) => void;
}

function baseOf(c: Context, configured?: string) {
  if (configured) return configured.replace(/\/$/, '');
  const proto = c.req.header('x-forwarded-proto') ?? new URL(c.req.url).protocol.replace(':', '');
  const host = c.req.header('x-forwarded-host') ?? c.req.header('host') ?? new URL(c.req.url).host;
  return `${proto}://${host}`;
}

const cors = (c: Context) => {
  c.header('Access-Control-Allow-Origin', '*');
  c.header('Access-Control-Allow-Headers', 'authorization, content-type, mcp-protocol-version, mcp-session-id');
  c.header('Access-Control-Expose-Headers', 'www-authenticate, mcp-session-id');
  c.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
};

/** 연결 코드 틀린 시도 제한(IP 당 10분에 20번). */
const failures = new Map<string, { n: number; reset: number }>();
function tooMany(ip: string) {
  const now = Date.now();
  const f = failures.get(ip);
  if (!f || f.reset < now) return false;
  return f.n >= 20;
}
function fail(ip: string) {
  const now = Date.now();
  const f = failures.get(ip);
  if (!f || f.reset < now) failures.set(ip, { n: 1, reset: now + 10 * 60_000 });
  else f.n++;
  if (failures.size > 5000) failures.clear();
}
const ipOf = (c: Context) => c.req.header('cf-connecting-ip') ?? c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? 'local';

/** 앱 로고(128px). 연결 창에 data: 주소로 넣는다. 파일이 없으면 글자 로고. */
const LOGO = (() => {
  try {
    return `data:image/png;base64,${readFileSync(new URL('../../assets/logo-128.png', import.meta.url)).toString('base64')}`;
  } catch {
    return null;
  }
})();

const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);

function page(c: Context, body: string, status: 200 | 400 = 200) {
  c.header('Content-Security-Policy', "default-src 'none'; img-src data:; style-src 'unsafe-inline'; form-action 'self' https: http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'; base-uri 'none'");
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('Cache-Control', 'no-store');
  return c.html(
    `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AI 팀 연결</title>
<style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0e0e13;color:#f2f2f5;font:16px/1.5 -apple-system,BlinkMacSystemFont,"Apple SD Gothic Neo",sans-serif}
.card{width:min(420px,92vw);background:#1b1b24;border:1px solid #ffffff14;border-radius:20px;padding:28px}
.logo{width:56px;height:56px;border-radius:16px;background:linear-gradient(135deg,#f0a46e,#c4472b);display:flex;align-items:center;justify-content:center;font-size:28px;overflow:hidden}.logo img{width:100%;height:100%}
h1{font-size:22px;margin:16px 0 6px}p{color:#a8a8b8;margin:0 0 14px;font-size:14px}
input{width:100%;box-sizing:border-box;font:600 26px ui-monospace,Menlo,monospace;letter-spacing:4px;text-align:center;text-transform:uppercase;padding:14px;border-radius:14px;border:1px solid #ffffff22;background:#0e0e13;color:#fff}
button{margin-top:14px;width:100%;padding:14px;border:0;border-radius:14px;font-size:17px;font-weight:600;color:#fff;cursor:pointer;background:linear-gradient(135deg,#f0a46e,#c4472b)}
.err{color:#ff6b6b;font-size:14px;margin:10px 0 0}.steps{background:#ffffff08;border-radius:12px;padding:10px 14px;font-size:13px;color:#c8c8d4}
</style></head><body><div class="card">${body}</div></body></html>`,
    status,
  );
}

export function mcpPublicRoutes(app: Hono<Env>, d: McpDeps) {
  const log = d.log ?? (() => {});

  // ── 표준 안내(메타데이터) ──
  const resourceMeta = (c: Context) => {
    cors(c);
    const base = baseOf(c, d.publicBaseUrl);
    return c.json({ resource: `${base}/mcp`, authorization_servers: [base], bearer_methods_supported: ['header'], resource_name: 'AI 팀' });
  };
  app.get('/.well-known/oauth-protected-resource', resourceMeta);
  app.get('/.well-known/oauth-protected-resource/mcp', resourceMeta);
  const asMeta = (c: Context) => {
    cors(c);
    const base = baseOf(c, d.publicBaseUrl);
    return c.json({
      issuer: base,
      authorization_endpoint: `${base}/mcp-oauth/authorize`,
      token_endpoint: `${base}/mcp-oauth/token`,
      registration_endpoint: `${base}/mcp-oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: ['ai-team'],
    });
  };
  app.get('/.well-known/oauth-authorization-server', asMeta);
  app.get('/.well-known/oauth-authorization-server/mcp', asMeta);
  app.get('/.well-known/openid-configuration', asMeta);

  for (const p of ['/mcp', '/mcp-oauth/register', '/mcp-oauth/token']) {
    app.options(p, (c) => {
      cors(c);
      return c.body(null, 204);
    });
  }

  const oauthError = (c: Context, e: unknown) => {
    cors(c);
    if (e instanceof McpAuthError) return c.json({ error: e.code, error_description: e.message }, e.status as 400);
    log('MCP OAuth 오류', e);
    return c.json({ error: 'server_error', error_description: '서버 오류' }, 500);
  };

  // ── 동적 클라이언트 등록 ──
  app.post('/mcp-oauth/register', async (c) => {
    try {
      const body = await c.req.json().catch(() => ({}));
      const out = await d.auth.register(body);
      cors(c);
      return c.json(out, 201);
    } catch (e) {
      return oauthError(c, e);
    }
  });

  // ── 로그인 창: 우리 앱에 뜬 연결 코드 입력 ──
  const authorizeParams = (src: Record<string, string | undefined>) => ({
    clientId: src.client_id ?? '',
    redirectUri: src.redirect_uri ?? '',
    codeChallenge: src.code_challenge ?? '',
    method: src.code_challenge_method ?? '',
    state: src.state ?? '',
    responseType: src.response_type ?? '',
  });

  const form = (p: ReturnType<typeof authorizeParams>, appName: string, error?: string) => `
<div class="logo">${LOGO ? `<img src="${LOGO}" alt="">` : '✦'}</div>
<h1>${esc(appName)} 앱을 AI 팀에 연결</h1>
<p>${esc(appName)} 앱이 사용자님의 AI 팀 프로젝트를 보고, 만든 파일을 저장할 수 있게 돼요. AI 키나 비밀번호는 필요 없어요.</p>
<div class="steps">iPhone의 <b>AI 팀</b> 앱 → 설정 → <b>Claude·ChatGPT 앱 연결</b> → <b>연결 코드 받기</b>에 나온 8자리를 넣어 주세요.</div>
<form method="post" action="/mcp-oauth/authorize" style="margin-top:16px">
${(['clientId', 'redirectUri', 'codeChallenge', 'method', 'state', 'responseType'] as const)
  .map((k) => `<input type="hidden" name="${k}" value="${esc(p[k])}">`)
  .join('')}
<input name="pair" autocomplete="one-time-code" inputmode="text" maxlength="9" placeholder="XXXX-XXXX" required autofocus>
${error ? `<p class="err">${esc(error)}</p>` : ''}
<button type="submit">연결하기</button>
</form>`;

  const checkRequest = async (p: ReturnType<typeof authorizeParams>) => {
    if (p.responseType !== 'code') return { error: 'response_type 은 code 여야 해요' };
    if (p.method !== 'S256') return { error: 'PKCE(S256)가 필요해요' };
    const client = await d.auth.client(p.clientId);
    if (!client || !client.redirectUris.includes(p.redirectUri)) return { error: '알 수 없는 앱이에요. 커넥터를 다시 추가해 주세요.' };
    return { client };
  };

  app.get('/mcp-oauth/authorize', async (c) => {
    const p = authorizeParams(c.req.query());
    const r = await checkRequest(p);
    if (!r.client) return page(c, `<h1>연결할 수 없어요</h1><p class="err">${esc(r.error!)}</p>`, 400);
    return page(c, form(p, appLabel(r.client.clientName).name));
  });

  app.post('/mcp-oauth/authorize', async (c) => {
    const body = (await c.req.parseBody()) as Record<string, string>;
    const p = authorizeParams({
      client_id: body.clientId, redirect_uri: body.redirectUri, code_challenge: body.codeChallenge,
      code_challenge_method: body.method, state: body.state, response_type: body.responseType,
    });
    const r = await checkRequest(p);
    if (!r.client) return page(c, `<h1>연결할 수 없어요</h1><p class="err">${esc(r.error!)}</p>`, 400);
    const name = appLabel(r.client.clientName).name;
    const ip = ipOf(c);
    if (tooMany(ip)) return page(c, form(p, name, '시도가 너무 많아요. 10분 뒤 다시 해 주세요.'), 400);
    try {
      const code = await d.auth.authorize({ clientId: p.clientId, redirectUri: p.redirectUri, codeChallenge: p.codeChallenge, pairCode: body.pair ?? '' });
      const to = new URL(p.redirectUri);
      to.searchParams.set('code', code);
      if (p.state) to.searchParams.set('state', p.state);
      to.searchParams.set('iss', baseOf(c, d.publicBaseUrl));
      return c.redirect(to.toString(), 302);
    } catch (e) {
      if (e instanceof McpAuthError) {
        fail(ip);
        return page(c, form(p, name, e.message), 400);
      }
      log('MCP 연결 오류', e);
      return page(c, form(p, name, '서버 오류가 났어요. 잠시 후 다시 해 주세요.'), 400);
    }
  });

  app.post('/mcp-oauth/token', async (c) => {
    try {
      const ct = c.req.header('content-type') ?? '';
      const params = (ct.includes('application/json') ? await c.req.json() : await c.req.parseBody()) as Record<string, string>;
      const out = await d.auth.token(params);
      cors(c);
      c.header('Cache-Control', 'no-store');
      return c.json(out);
    } catch (e) {
      return oauthError(c, e);
    }
  });

  // ── MCP 본체 ──
  const unauthorized = (c: Context) => {
    cors(c);
    c.header('WWW-Authenticate', `Bearer resource_metadata="${baseOf(c, d.publicBaseUrl)}/.well-known/oauth-protected-resource"`);
    return c.json({ error: 'invalid_token', error_description: 'AI 팀 연결이 필요해요' }, 401);
  };

  app.get('/mcp', (c) => {
    cors(c);
    return c.text('Method Not Allowed', 405);
  });

  app.post('/mcp', async (c) => {
    const header = c.req.header('authorization') ?? '';
    const caller = await d.auth.verify(header.startsWith('Bearer ') ? header.slice(7).trim() : '');
    if (!caller) return unauthorized(c);
    cors(c);
    const raw = await c.req.text();
    if (raw.length > MAX_BODY) return c.json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: '요청이 너무 커요' } }, 413);
    let msg: unknown;
    try {
      msg = JSON.parse(raw);
    } catch {
      return c.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400);
    }
    const batch = Array.isArray(msg);
    const list = (batch ? msg : [msg]) as JsonRpc[];
    const replies: unknown[] = [];
    for (const m of list) {
      const r = await handle(m, caller, d, c);
      if (r) replies.push(r);
    }
    if (!replies.length) return c.body(null, 202);
    return c.json(batch ? replies : replies[0]);
  });
}

interface JsonRpc {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

async function handle(m: JsonRpc, caller: McpCaller, d: McpDeps, c: Context): Promise<unknown | null> {
  const isRequest = m && typeof m === 'object' && 'id' in m && m.id !== undefined && m.id !== null;
  if (!m || typeof m.method !== 'string') return isRequest ? { jsonrpc: '2.0', id: m.id, error: { code: -32600, message: 'Invalid Request' } } : null;
  if (!isRequest) return null; // 알림(notifications/*)은 답하지 않는다
  const ok = (result: unknown) => ({ jsonrpc: '2.0', id: m.id, result });
  switch (m.method) {
    case 'initialize': {
      const asked = typeof m.params?.protocolVersion === 'string' ? m.params.protocolVersion : '';
      return ok({
        protocolVersion: SUPPORTED_VERSIONS.includes(asked) ? asked : SUPPORTED_VERSIONS[1],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'ai-team', title: 'AI 팀', version: '0.1.0' },
        instructions: SERVER_INSTRUCTIONS,
      });
    }
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({ tools: TOOL_DEFS });
    case 'tools/call': {
      const name = String(m.params?.name ?? '');
      try {
        const result = await callTool(
          { caller, store: d.store, previewUrl: (token) => `${baseOf(c, d.publicBaseUrl)}/p/${token}/index.html` },
          name,
          m.params?.arguments,
        );
        return ok(result);
      } catch (e) {
        d.log?.('MCP 도구 오류', e);
        return ok({ content: [{ type: 'text', text: '서버 오류가 났어요. 잠시 후 다시 시도해 주세요.' }], isError: true });
      }
    }
    case 'resources/list':
      return ok({ resources: [] });
    case 'prompts/list':
      return ok({ prompts: [] });
    default:
      return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `Method not found: ${m.method}` } };
  }
}

/** 로그인한 사용자용(우리 iPhone 앱): 연결 코드 받기, 연결 상태, 연결 끊기. /v1 인증 뒤에 붙인다. */
export function mcpAppRoutes(app: Hono<Env>, d: McpDeps) {
  app.post('/v1/mcp/pair-code', async (c) => c.json(await d.auth.createPairCode(c.get('userId'))));
  app.get('/v1/mcp/status', async (c) =>
    c.json({ url: `${baseOf(c, d.publicBaseUrl)}/mcp`, connectedApps: await d.auth.connectedApps(c.get('userId')) }),
  );
  app.delete('/v1/mcp/connections', async (c) => {
    await d.auth.revokeAll(c.get('userId'));
    return c.json({ ok: true });
  });
}
