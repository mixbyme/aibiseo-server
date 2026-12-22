import { Hono } from 'hono';
import { OpenRouterCatalog, OpenRouterProvider } from './ai/openrouter.js';
import type { Provider } from './ai/types.js';
import { AiConnections, ConnectError } from './connections/service.js';
import { previewRoutes, teamRoutes } from './team/routes.js';
import { McpAuth } from './mcp/auth.js';
import { mcpAppRoutes, mcpPublicRoutes } from './mcp/routes.js';
import { TeamService } from './team/service.js';
import { bodyLimit } from 'hono/body-limit';
import { HTTPException } from 'hono/http-exception';
import { secureHeaders } from 'hono/secure-headers';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import { AuthError, type Verifier } from './auth.js';
import type { Db } from './db.js';
import { AiRouter, clampTier, estimateTier } from './ai/router.js';
import type { PriceBook } from './ai/pricing.js';
import { DOCUMENT_TOOL, imageTool, weatherTool } from './ai/extras.js';
import { ASSISTANT_TOOLS, LINK_SERVICE_IDS, openServiceTool, PHONE_TASK_TOOL, SHOP_TOOL, type LinkService } from './ai/tools.js';
import type { GoogleLinks } from './google/service.js';
import { calendarTools, gmailTools, googleRoutes } from './google/routes.js';
import { mailDigestRoutes } from './google/digest.js';
import { AppService } from './apps/service.js';
import { appBuilderTool, appRoutes } from './apps/routes.js';
import type { AppUpdates } from './updates/service.js';
import { phoneRoutes } from './phone/routes.js';
import { APP_UPDATE_TOOL, teamUpdateRoutes, updatePublicRoutes, updateRoutes } from './updates/routes.js';
import { ZERO_USAGE, type AssistantAction, type ChatRequest, type ModelSpec, type StopReason, type Usage } from './ai/types.js';
import { systemPrompt, timeNote } from './prompt.js';
import * as repo from './repo.js';
import { checkQuota, planStatus, recordUsage, testMode } from './usage.js';
import { CallError, type CallService } from './calls/service.js';

export interface AppDeps {
  db: Db;
  verify: Verifier;
  router: AiRouter;
  prices: PriceBook;
  /** AI 대리 통화. 없으면 /v1/calls 는 '설정 안 됨'으로 답한다. */
  calls?: CallService;
  /** 사용자 본인 AI 계정 연결(OpenRouter). 없으면 연결 기능이 꺼진다. */
  connections?: AiConnections;
  openRouterCatalog?: OpenRouterCatalog;
  /** 공개 https 주소(사용자의 Claude 앱 커넥터 안내용). 없으면 요청 주소로 추정. */
  publicBaseUrl?: string;
  /** 앱이 로그인 화면을 그릴 때 필요한 공개 설정(비밀 아님). */
  authConfig?: { googleWebClientId?: string; googleIosClientId?: string; kakao?: boolean; apple?: boolean; phone?: boolean };
  /** "내 기능"(말하면 AI 가 만드는 미니 앱). 없으면 기본으로 만든다. */
  apps?: AppService;
  /** 앱 자체 업데이트(GitHub + SideStore). 없으면 꺼짐. */
  updates?: AppUpdates;
  /** SideStore 소스 경로(/sidestore/<키>/source.json) */
  updateSourcePath?: string;
  /** 지메일·구글 캘린더 연결. 없으면 꺼짐. */
  google?: GoogleLinks;
  /** 카카오 로컬 API REST 키(폰 조작 장소 검색). 없으면 기기 검색 */
  kakaoRestKey?: string;
  /** AI 팀 채널. 없으면 기본으로 만든다(테스트에서 주입 가능). */
  team?: TeamService;
  /** 테스트용: 사용자 키로 OpenRouter 공급자를 만드는 방법. */
  openRouterProvider?: (apiKey: string) => Provider;
  now?: () => Date;
  log?: (msg: string, err?: unknown) => void;
}

export type Env = { Variables: { userId: string } };

const ChatBody = z.object({
  conversationId: z.uuid().optional(),
  message: z.string().trim().min(1).max(4000),
  assistantName: z.string().max(20).optional(),
  persona: z.string().max(500).optional(),
  services: z.array(z.enum(['coupang', 'gmail', 'gcal', ...LINK_SERVICE_IDS])).max(20).optional(),
  /** 날씨용 대략 위치(앱이 소수 둘째 자리까지만 보낸다). 저장하지 않는다. */
  location: z.object({ lat: z.number().min(-90).max(90), lon: z.number().min(-180).max(180), name: z.string().trim().max(40).optional() }).optional(),
  /** 사진·파일(이번 답변에만 쓰고 저장하지 않는다) */
  attachments: z
    .array(
      z.object({
        mime: z.enum(['image/jpeg', 'image/png', 'image/webp', 'application/pdf', 'text/plain']),
        name: z.string().trim().max(120),
        data: z.string().max(7_000_000).regex(/^[A-Za-z0-9+/=]+$/),
      }),
    )
    .max(4)
    .optional(),
});

/** 사진을 붙이면 요청이 커진다. 대화(/v1/chat)만 크게 받고 나머지는 작게 막는다. */
const CHAT_MAX_BYTES = 12 * 1024 * 1024;

const UuidParam = z.uuid();

const CallBody = z.object({
  to: z.string().trim().min(3).max(24),
  targetName: z.string().trim().min(1).max(60),
  goal: z.string().trim().min(2).max(1000),
  callerName: z.string().trim().max(40).optional(),
  conversationId: z.uuid().optional(),
});

/** 한국어는 대략 1~1.5자에 1토큰. 중간에 끊겨 실제 사용량을 못 받으면 넉넉히 추정한다. */
export function estimateUsage(req: ChatRequest, output: string): Usage {
  const inputChars = req.system.length + req.messages.reduce((n, m) => n + m.content.length, 0);
  return { ...ZERO_USAGE, inputTokens: Math.ceil(inputChars / 1.2), outputTokens: Math.ceil(output.length / 1.2) };
}

function jsonError(status: 400 | 401 | 404 | 409 | 429 | 500 | 502 | 503, code: string, message: string) {
  return new HTTPException(status, {
    res: new Response(JSON.stringify({ error: { code, message } }), {
      status,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    }),
  });
}

export function createApp(deps: AppDeps) {
  const { db, verify, router, prices, calls } = deps;
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? ((m, e) => console.error(m, e ?? ''));
  const apps = deps.apps ?? new AppService({ db, router, prices, log });

  /** 사용자당 동시에 하나의 답변만 만든다(비용 폭주 방지). 서버 1대 기준. */
  const activeStreams = new Set<string>();

  /** 이 사용자의 AI 라우터: 본인 AI 계정(OpenRouter)을 연결했으면 그 키, 아니면 운영자 키. */
  const routerFor = async (userId: string): Promise<{ router: AiRouter; ownKey: boolean }> => {
    const ownKey = deps.connections
      ? await deps.connections.keyFor(userId, 'openrouter').catch((e) => {
          log('사용자 키 읽기 실패', e);
          return null;
        })
      : null;
    if (!ownKey) return { router, ownKey: false };
    const provider = (deps.openRouterProvider ?? ((k: string) => new OpenRouterProvider(k)))(ownKey);
    return { router: new AiRouter({ openrouter: provider }, await (deps.openRouterCatalog ?? defaultCatalog).routes(), log), ownKey: true };
  };

  const team = deps.team ?? new TeamService({ db, prices, routerFor, log });
  void team.store.markInterrupted().catch((e) => log('중단된 팀 작업 정리 실패', e));

  const app = new Hono<Env>();
  previewRoutes(app, team);
  // 사용자의 Claude·ChatGPT 앱이 붙는 "AI 팀" 커넥터(MCP). 자체 크기 제한·보안 헤더를 쓰므로 공통 미들웨어 앞에 둔다.
  const mcp = { auth: new McpAuth(db), store: team.store, publicBaseUrl: deps.publicBaseUrl, log };
  mcpPublicRoutes(app, mcp);
  if (deps.updates) updatePublicRoutes(app, deps.updates, deps.publicBaseUrl);
  app.use(secureHeaders());
  const smallLimit = bodyLimit({ maxSize: 64 * 1024, onError: () => { throw jsonError(400, 'too_large', '요청이 너무 큽니다'); } });
  const chatLimit = bodyLimit({ maxSize: CHAT_MAX_BYTES, onError: () => { throw jsonError(400, 'too_large', '사진·파일이 너무 커요 (모두 합쳐 8MB까지)'); } });
  app.use((c, next) => (c.req.path === '/v1/chat' && c.req.method === 'POST' ? chatLimit(c, next) : smallLimit(c, next)));

  app.onError((err, c) => {
    if (err instanceof HTTPException) return err.getResponse();
    log('처리하지 못한 오류', err);
    return c.json({ error: { code: 'internal', message: '서버 오류가 발생했어요. 잠시 후 다시 시도해 주세요.' } }, 500);
  });

  app.get('/health', (c) => c.json({ ok: true }));

  // ───── Twilio 웹훅 (로그인 토큰 대신 Twilio 서명으로 확인) ─────
  const twilioForm = async (c: { req: { parseBody(): Promise<Record<string, unknown>>; header(n: string): string | undefined } }, path: string) => {
    if (!calls) throw jsonError(404, 'not_found', '없음');
    const body = await c.req.parseBody();
    const params: Record<string, string> = {};
    for (const [k, v] of Object.entries(body)) if (typeof v === 'string') params[k] = v;
    if (!calls.verifyWebhook(calls.publicUrl(path), params, c.req.header('x-twilio-signature'))) {
      throw jsonError(401, 'bad_signature', '서명이 올바르지 않습니다');
    }
    return params;
  };
  app.post('/twilio/calls/:id/status', async (c) => {
    const id = UuidParam.safeParse(c.req.param('id'));
    if (!id.success) throw jsonError(404, 'not_found', '없음');
    const params = await twilioForm(c, `/twilio/calls/${id.data}/status`);
    await calls!.onStatus(id.data, params);
    return c.body(null, 204);
  });
  app.post('/twilio/calls/:id/connect-done', async (c) => {
    const id = UuidParam.safeParse(c.req.param('id'));
    if (!id.success) throw jsonError(404, 'not_found', '없음');
    await twilioForm(c, `/twilio/calls/${id.data}/connect-done`);
    return c.body('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>', 200, { 'content-type': 'text/xml' });
  });

  // ── 사용자 AI 계정 연결: OpenRouter 가 로그인 후 이 주소로 돌려보낸다(인증 없음, state 로 사용자 확인) ──
  app.get('/oauth/openrouter/callback', async (c) => {
    const back = (status: 'ok' | 'error', message: string) => {
      const target = `aibiseo://ai-connected?provider=openrouter&status=${status}&message=${encodeURIComponent(message)}`;
      const html = `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AI 계정 연결</title></head>
<body style="font-family:-apple-system,sans-serif;padding:32px;text-align:center"><h2>${status === 'ok' ? '✅ 연결됐어요' : '연결하지 못했어요'}</h2>
<p>${escapeHtml(message)}</p><p><a href="${escapeHtml(target)}">앱으로 돌아가기</a></p></body></html>`;
      return c.html(html, 302, { location: target, 'cache-control': 'no-store' });
    };
    if (!deps.connections) return back('error', '이 서버에서는 계정 연결을 쓸 수 없어요.');
    const code = c.req.query('code') ?? '';
    const state = c.req.query('state') ?? '';
    if (!code) return back('error', '연결을 취소했거나 허용하지 않았어요.');
    try {
      await deps.connections.finishOpenRouter(state, code);
      return back('ok', 'OpenRouter 계정이 연결됐어요. 이제 내 계정으로 Claude·GPT·Gemini 를 써요.');
    } catch (e) {
      if (e instanceof ConnectError) return back('error', e.message);
      log('OpenRouter 연결 실패', e);
      return back('error', '연결 중 오류가 났어요. 앱에서 다시 시도해 주세요.');
    }
  });

  // 로그인 화면용 공개 설정: 구글 iOS 클라이언트 ID 는 앱에 들어가는 공개 값이다(비밀 키 아님).
  app.get('/config/auth', (c) =>
    c.json({ google: deps.authConfig?.googleIosClientId ? { iosClientId: deps.authConfig.googleIosClientId } : null,
      ...(deps.authConfig?.googleWebClientId ? { googleWebClientId: deps.authConfig.googleWebClientId } : {}), ...(deps.authConfig?.kakao ? { kakao: true } : {}), ...(deps.authConfig?.apple ? { apple: true } : {}), ...(deps.authConfig?.phone ? { phone: true } : {}) }),
  );

  app.use('/v1/*', async (c, next) => {
    const header = c.req.header('authorization') ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!token) throw jsonError(401, 'unauthorized', '인증 정보가 필요해요');
    try {
      const { userId } = await verify(token);
      c.set('userId', userId);
    } catch (e) {
      if (e instanceof AuthError) throw jsonError(401, 'unauthorized', '인증이 만료됐어요. 잠시 후 다시 시도해 주세요.');
      throw e;
    }
    await next();
  });

  teamRoutes(app, team);
  appRoutes(app, apps);
  if (deps.google) googleRoutes(app, deps.google);
  if (deps.google) mailDigestRoutes(app, deps.google, { db, prices, routerFor, now, log });
  if (deps.updates) updateRoutes(app, deps.updates, deps.updateSourcePath ?? '', deps.publicBaseUrl);
  if (deps.updates) teamUpdateRoutes(app, deps.updates, team.store);
  phoneRoutes(app, { db, prices, routerFor, kakaoRestKey: deps.kakaoRestKey, now, log });
  mcpAppRoutes(app, mcp);

  app.get('/v1/ai-connections', async (c) => {
    const userId = c.get('userId');
    const list = deps.connections ? await deps.connections.list(userId) : [];
    return c.json({ available: deps.connections?.available ?? false, connections: list });
  });

  app.post('/v1/ai-connections/openrouter/start', async (c) => {
    if (!deps.connections) throw jsonError(503, 'connect_unavailable', '이 서버에서는 계정 연결을 쓸 수 없어요.');
    try {
      return c.json(await deps.connections.startOpenRouter(c.get('userId')));
    } catch (e) {
      if (e instanceof ConnectError) throw jsonError(e.status === 403 || e.status === 502 ? 503 : e.status, e.code, e.message);
      throw e;
    }
  });

  app.delete('/v1/ai-connections/:provider', async (c) => {
    if (!deps.connections) throw jsonError(404, 'not_found', '연결이 없어요');
    const provider = c.req.param('provider');
    if (!['openrouter', 'anthropic', 'openai', 'gemini'].includes(provider)) throw jsonError(404, 'not_found', '연결이 없어요');
    const removed = await deps.connections.disconnect(c.get('userId'), provider);
    if (!removed) throw jsonError(404, 'not_found', '연결이 없어요');
    return c.json({ ok: true });
  });

  app.get('/v1/me', async (c) => {
    const userId = c.get('userId');
    const s = await planStatus(db, userId);
    const profile = await db.asUser(userId, async (q) =>
      (await q<{ display_name: string | null }>('select display_name from public.profiles where id = $1', [userId]))[0],
    );
    return c.json({
      userId,
      displayName: profile?.display_name ?? null,
      usage: {
        todayRequests: s.todayRequests,
        dailyRequestLimit: s.dailyRequestLimit,
        monthUsedPercent: s.monthlyCostLimitUsd > 0 ? Math.min(100, Math.round((s.monthCostUsd / s.monthlyCostLimitUsd) * 100)) : 100,
        unlimited: testMode.unlimited,
      },
      aiCall: { available: Boolean(calls?.available), todayCalls: s.todayAiCalls, dailyLimit: s.dailyAiCallLimit },
    });
  });

  app.get('/v1/conversations', async (c) => {
    const rows = await db.asUser(c.get('userId'), (q) => repo.listConversations(q));
    return c.json({ conversations: rows });
  });

  app.get('/v1/conversations/:id/messages', async (c) => {
    const id = UuidParam.safeParse(c.req.param('id'));
    if (!id.success) throw jsonError(404, 'not_found', '대화를 찾을 수 없어요');
    const result = await db.asUser(c.get('userId'), async (q) =>
      (await repo.conversationExists(q, id.data)) ? repo.listMessages(q, id.data) : null,
    );
    if (!result) throw jsonError(404, 'not_found', '대화를 찾을 수 없어요');
    return c.json({ messages: result });
  });

  app.delete('/v1/conversations', async (c) => {
    const rows = await db.asUser(c.get('userId'), (q) => q('delete from public.conversations returning id'));
    return c.json({ deleted: rows.length });
  });

  app.delete('/v1/conversations/:id', async (c) => {
    const id = UuidParam.safeParse(c.req.param('id'));
    if (!id.success) throw jsonError(404, 'not_found', '대화를 찾을 수 없어요');
    const ok = await db.asUser(c.get('userId'), (q) => repo.deleteConversation(q, id.data));
    if (!ok) throw jsonError(404, 'not_found', '대화를 찾을 수 없어요');
    return c.json({ deleted: true });
  });

  // ───── AI 대리 통화 ─────
  const callErr = (e: unknown): never => {
    if (e instanceof CallError) throw jsonError(e.status, e.code, e.message);
    throw e;
  };
  app.post('/v1/calls', async (c) => {
    const parsed = CallBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw jsonError(400, 'bad_request', '전화번호·상대·부탁할 내용을 확인해 주세요');
    if (!calls) throw jsonError(503, 'ai_call_not_configured', 'AI 대신 전화는 아직 서버에 설정되지 않았어요.');
    const call = await calls.start(c.get('userId'), parsed.data).catch(callErr);
    return c.json({ call }, 201);
  });
  app.get('/v1/calls', async (c) => c.json({ calls: calls ? await calls.list(c.get('userId')) : [] }));
  app.get('/v1/calls/:id', async (c) => {
    const id = UuidParam.safeParse(c.req.param('id'));
    const call = id.success && calls ? await calls.get(c.get('userId'), id.data) : null;
    if (!call) throw jsonError(404, 'not_found', '통화를 찾을 수 없어요');
    return c.json({ call });
  });
  app.post('/v1/calls/:id/hangup', async (c) => {
    const id = UuidParam.safeParse(c.req.param('id'));
    const ok = id.success && calls ? await calls.hangup(c.get('userId'), id.data) : false;
    if (!ok) throw jsonError(404, 'not_found', '통화를 찾을 수 없어요');
    return c.json({ ok: true });
  });

  app.post('/v1/chat', async (c) => {
    const userId = c.get('userId');
    const parsed = ChatBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw jsonError(400, 'bad_request', '메시지를 확인해 주세요 (1~4000자)');
    const body = parsed.data;
    const files = body.attachments ?? [];
    if (files.reduce((n, f) => n + f.data.length, 0) > 11_000_000) throw jsonError(400, 'too_large', '사진·파일이 너무 커요 (모두 합쳐 8MB까지)');
    // 저장되는 글에는 무엇을 붙였는지만 남긴다(사진·파일 자체는 저장하지 않는다)
    const photoCount = files.filter((f) => f.mime.startsWith('image/')).length;
    const fileNames = files.filter((f) => !f.mime.startsWith('image/')).map((f) => f.name);
    const attachNote = [photoCount ? `사진 ${photoCount}장` : '', ...fileNames].filter(Boolean).join(', ');
    const storedMessage = attachNote ? `${body.message}\n📎 ${attachNote}` : body.message;

    if (activeStreams.has(userId)) throw jsonError(409, 'busy', '이전 답변이 끝난 뒤에 다시 보내 주세요');

    // 본인 AI 계정(OpenRouter)을 연결했으면 그 키로 답한다 → 요금은 본인 크레딧, 운영자 일일 한도는 쓰지 않는다.
    // 서로 기다릴 필요 없는 조회는 한꺼번에 해서 첫 글자가 빨리 나오게 한다.
    const services = body.services ?? [];
    const wantsGoogle = services.includes('gmail') || services.includes('gcal');
    const [{ router: chatRouter, ownKey }, status, myAppsAll, canUpdate, g] = await Promise.all([
      routerFor(userId),
      planStatus(db, userId),
      apps.list(userId).catch(() => []),
      deps.updates?.available ? deps.updates.isOwner(userId).catch(() => false) : Promise.resolve(false),
      wantsGoogle && deps.google?.available ? deps.google.status(userId).catch(() => null) : Promise.resolve(null),
    ]);
    const myApps = myAppsAll.slice(0, 30).map((a) => ({ id: a.id, name: a.name }));
    if (!ownKey) {
      const quota = checkQuota(status);
      if (!quota.ok) throw jsonError(429, quota.code, quota.message);
    }

    const tier = ownKey ? estimateTier(body.message) : clampTier(estimateTier(body.message), status.allowedTiers);
    if (chatRouter.candidates(tier).length === 0) throw jsonError(503, 'no_provider', 'AI 서비스를 사용할 수 없어요. 서버에 AI 키나 Claude 로그인이 아직 설정되지 않았어요.');

    const conv = await db.asUser(userId, async (q) => {
      let id = body.conversationId;
      if (id) {
        if (!(await repo.conversationExists(q, id))) return null;
      } else {
        id = await repo.createConversation(q, body.message.slice(0, 40));
      }
      await repo.addMessage(q, id, 'user', storedMessage);
      await repo.touchConversation(q, id);
      return { id, rows: await repo.listMessages(q, id, 60) };
    });
    if (!conv) throw jsonError(404, 'not_found', '대화를 찾을 수 없어요');

    const linkServices = LINK_SERVICE_IDS.filter((s) => services.includes(s));
    const gmailOn = Boolean(g?.gmail && services.includes('gmail'));
    const gcalOn = Boolean(g?.calendar && services.includes('gcal'));
    const tools = [
      PHONE_TASK_TOOL,
      weatherTool(body.location, now),
      DOCUMENT_TOOL,
      imageTool(),
      ...ASSISTANT_TOOLS,
      appBuilderTool(apps, userId),
      ...(canUpdate ? [APP_UPDATE_TOOL] : []),
      ...(services.includes('coupang') ? [SHOP_TOOL] : []),
      ...(linkServices.length ? [openServiceTool(linkServices as LinkService[])] : []),
      ...(gmailOn ? gmailTools(deps.google!, userId) : []),
      ...(gcalOn ? calendarTools(deps.google!, userId) : []),
    ];
    const history = repo.buildHistory(conv.rows);
    const last = history[history.length - 1];
    if (last?.role === 'user') last.content = `${timeNote(now())}\n${last.content}`;
    const req: ChatRequest = {
      system: systemPrompt({ now: now(), assistantName: body.assistantName, persona: body.persona, services: [...services.filter((s) => s !== 'gmail' && s !== 'gcal'), ...(gmailOn ? ['gmail'] : []), ...(gcalOn ? ['gcal'] : [])], apps: myApps, canUpdateApp: canUpdate }),
      messages: history,
      ...(files.length ? { attachments: files } : {}),
      // 보통 질문은 1초 안팎으로 답하는 빠른 모델 먼저. 긴 분석·사진·파일은 큰 모델 먼저.
      fast: tier !== 'heavy' && files.length === 0,
    };

    activeStreams.add(userId);
    return streamSSE(c, async (stream) => {
      const abort = new AbortController();
      stream.onAbort(() => abort.abort());
      const started = Date.now();
      let text = '';
      const actions: AssistantAction[] = [];
      let spec: ModelSpec | undefined;
      let finalModel: string | undefined;
      let usage: Usage | undefined;
      let stopReason: StopReason | undefined;
      let failed = false;
      let reportedCost: number | undefined;

      const send = async (event: string, data: unknown) => {
        if (!abort.signal.aborted) await stream.writeSSE({ event, data: JSON.stringify(data) }).catch(() => abort.abort());
      };

      try {
        await send('start', { conversationId: conv.id, tier });
        for await (const { event, spec: s } of chatRouter.stream(tier, req, abort.signal, tools)) {
          spec = s;
          if (event.type === 'text') {
            text += event.text;
            await send('delta', { text: event.text });
          } else if (event.type === 'action') {
            actions.push(event.action);
            await send('action', event.action);
          } else {
            usage = event.usage;
            stopReason = event.stopReason;
            finalModel = event.model;
            reportedCost = event.costUsd;
          }
        }
      } catch (err) {
        if (!abort.signal.aborted) {
          log('AI 응답 실패', err);
          if (actions.length > 0) {
            // 카드(작업)는 이미 만들어졌다. 뒤따르는 말만 실패했으니 오류 대신 짧은 안내로 마무리한다.
            const note = text.trim() ? '' : '요청한 작업을 시작했어요. 카드에서 진행 상황을 확인해 주세요.';
            if (note) {
              text += note;
              await send('delta', { text: note });
            }
          } else {
            failed = true;
            await send('error', describeAiError(err));
          }
        }
      }

      const cancelled = abort.signal.aborted;
      const status = failed ? 'error' : cancelled ? 'cancelled' : stopReason === 'refusal' ? 'refused' : 'ok';
      const model = finalModel ?? spec?.model ?? chatRouter.candidates(tier)[0]!.model;
      const finalUsage = usage ?? (spec ? estimateUsage(req, text) : ZERO_USAGE);

      try {
        let messageId: string | null = null;
        if (text.trim() || actions.length) {
          messageId = await db.asUser(userId, async (q) => {
            const id = await repo.addMessage(q, conv.id, 'assistant', text, model, actions);
            await repo.touchConversation(q, conv.id);
            return id;
          });
        }
        await recordUsage(db, {
          userId,
          conversationId: conv.id,
          provider: spec?.provider ?? chatRouter.candidates(tier)[0]!.provider,
          model,
          tier,
          usage: finalUsage,
          costUsd: reportedCost ?? prices.cost(finalUsage, model, spec?.model),
          latencyMs: Date.now() - started,
          status,
        });
        if (status === 'ok' || status === 'refused') {
          await send('done', {
            messageId,
            model,
            refused: status === 'refused',
            truncated: stopReason === 'max_tokens',
            ...(status === 'refused' && !text.trim() ? { message: '이 요청에는 답할 수 없어요.' } : {}),
          });
        }
      } catch (err) {
        log(`답변 저장/사용량 기록 실패 (model=${model}, actions=${actions.map((a) => a.kind).join(',')})`, err);
        await send('error', { code: 'save_error', message: '답변을 저장하지 못했어요.' });
      } finally {
        activeStreams.delete(userId);
      }
    });
  });

  return app;
}

/** 공급자 오류를 사용자에게 보여 줄 문구로 바꾼다. 키나 내부 정보는 담지 않는다. */
export function describeAiError(err: unknown): { code: string; message: string } {
  const text = err instanceof Error ? err.message : String(err);
  const status = (err as { status?: number } | null)?.status;
  if (/credit balance is too low/i.test(text)) {
    return { code: 'ai_credit', message: 'AI 사용 크레딧이 부족해요. 서버 운영자가 Claude Console 에서 크레딧을 충전해야 해요.' };
  }
  if (status === 401 || /invalid x-api-key|authentication/i.test(text)) {
    return { code: 'ai_auth', message: '서버의 AI 키가 올바르지 않아요. 서버 운영자가 키를 확인해야 해요.' };
  }
  if (status === 429 || /rate limit/i.test(text)) {
    return { code: 'ai_rate_limit', message: 'AI 요청이 몰렸어요. 잠시 후 다시 시도해 주세요.' };
  }
  if (status === 529 || /overloaded/i.test(text)) {
    return { code: 'ai_overloaded', message: 'AI 서버가 바빠요. 잠시 후 다시 시도해 주세요.' };
  }
  return { code: 'ai_error', message: 'AI 응답을 받지 못했어요. 잠시 후 다시 시도해 주세요.' };
}

const defaultCatalog = new OpenRouterCatalog();

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
}
