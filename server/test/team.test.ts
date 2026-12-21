import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createApp } from '../src/app.js';
import { jwtVerifier } from '../src/auth.js';
import { PriceBook } from '../src/ai/pricing.js';
import { AiRouter, defaultRoutes } from '../src/ai/router.js';
import type { ChatRequest, ModelSpec, Provider, ProviderName, StreamEvent, ToolDef } from '../src/ai/types.js';
import { checkFiles } from '../src/team/checks.js';
import { extractJson } from '../src/team/orchestrator.js';
import { TeamService } from '../src/team/service.js';
import { makeTestDb } from './helpers.js';

const ISSUER = 'https://test.supabase.co/auth/v1';
let privateKey: CryptoKey;
let verify: ReturnType<typeof jwtVerifier>;
beforeAll(async () => {
  const pair = await generateKeyPair('ES256');
  privateKey = pair.privateKey;
  verify = jwtVerifier({ issuer: ISSUER, keys: createLocalJWKSet({ keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'ES256' }] }) });
});
const token = (sub: string) =>
  new SignJWT({ role: 'authenticated' }).setProtectedHeader({ alg: 'ES256', kid: 'k1' }).setSubject(sub).setIssuer(ISSUER).setAudience('authenticated').setIssuedAt().setExpirationTime('1h').sign(privateKey);

const usage = { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 };
const GOOD_HTML = '<!doctype html><html lang="ko"><head><link rel="stylesheet" href="style.css"></head><body><h1>쇼핑몰</h1><script src="app.js"></script></body></html>';

/** 역할(시스템 프롬프트)에 따라 정해진 답을 하는 가짜 AI. 개발자일 때는 실제로 write_files 도구를 부른다. */
class TeamFake implements Provider {
  log: { role: string; model: string }[] = [];
  devRounds = 0;
  reviews = 0;
  mode: 'website' | 'answer' | 'nofiles' | 'hang' | 'fail' = 'website';
  constructor(readonly name: ProviderName) {}
  async *stream(spec: ModelSpec, req: ChatRequest, signal: AbortSignal, tools: ToolDef[] = []): AsyncIterable<StreamEvent> {
    const sys = req.system;
    const role = sys.includes('너는 팀장이다') ? (sys.includes('정리한다') ? 'wrap' : 'leader') : sys.includes('너는 디자이너다') ? 'designer' : sys.includes('너는 개발자다') ? 'developer' : sys.includes('너는 검토자다') ? 'reviewer' : 'other';
    this.log.push({ role, model: spec.model });
    if (this.mode === 'fail') throw Object.assign(new Error('Your credit balance is too low'), { status: 400 });
    if (this.mode === 'hang') {
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
    }
    let text = '';
    if (role === 'leader') {
      text = this.mode === 'answer'
        ? '{"title":"인사","kind":"answer","answer":"안녕하세요! 팀장이에요."}'
        : '```json\n{"title":"나만의 쇼핑몰","kind":"website","reply":"쇼핑몰을 만들게요. 디자이너→개발자→검토자 순서예요.","spec":"상품 목록과 장바구니","steps":[{"agent":"Claude 개발자","task":"코딩"}]}\n```';
    } else if (role === 'designer') text = '1. 상단 배너 2. 상품 카드 3. 장바구니 · 색상 #ff6b00';
    else if (role === 'developer') {
      this.devRounds++;
      const tool = tools.find((t) => t.name === 'write_files')!;
      if (this.mode !== 'nofiles') {
        const files =
          this.devRounds === 1
            ? [{ path: 'index.html', content: GOOD_HTML }, { path: 'style.css', content: 'h1{color:#ff6b00}' }] // app.js 를 빠뜨림 → 자동 점검 실패
            : [{ path: 'app.js', content: 'const cart = []; function add(x){ cart.push(x); }' }, { path: '../evil.txt', content: 'x' }];
        const r = await tool.run({ files });
        text = `저장 결과: ${r.result}`;
      } else text = '코드는 이렇습니다...';
    } else if (role === 'reviewer') {
      this.reviews++;
      text = this.reviews === 1
        ? '{"approved":false,"summary":"app.js 가 없어요.","issues":[{"severity":"high","file":"index.html","problem":"app.js 없음","fix":"app.js 추가"}]}'
        : '{"approved":true,"summary":"좋아요.","issues":[{"severity":"low","file":"style.css","problem":"색 대비","fix":"선택"}]}';
    } else if (role === 'wrap') text = '쇼핑몰을 만들었어요. 결제는 데모예요.';
    yield { type: 'text', text };
    yield { type: 'done', stopReason: 'end', model: spec.model, usage };
  }
}

describe('AI 팀 채널', () => {
  let t: Awaited<ReturnType<typeof makeTestDb>>;
  let claude: TeamFake;
  let gemini: TeamFake;
  let gpt: TeamFake;
  let team: TeamService;
  let app: ReturnType<typeof createApp>;
  let a: string;
  let b: string;

  const setup = (providers: Partial<Record<ProviderName, Provider>>) => {
    const router = new AiRouter(providers, defaultRoutes('gpt-test', 'gemini-test'));
    const routerFor = async () => ({ router, ownKey: false });
    team = new TeamService({ db: t.db, prices: new PriceBook(), routerFor, log: () => {} });
    app = createApp({ db: t.db, verify, router, prices: new PriceBook(), team, log: () => {} });
  };

  beforeEach(async () => {
    t = await makeTestDb();
    a = await t.addUser();
    b = await t.addUser();
    claude = new TeamFake('anthropic');
    gemini = new TeamFake('gemini');
    gpt = new TeamFake('openai');
    setup({ anthropic: claude, gemini, openai: gpt });
  });

  const call = async (method: string, path: string, user?: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { ...(user ? { authorization: `Bearer ${await token(user)}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  const json = async <T>(res: Response) => (await res.json()) as T;
  type Msg = { authorKind: string; authorName: string; kind: string; content: string; model: string | null; data: Record<string, unknown> | null };

  it('기본 팀 4명이 만들어지고, 사용자마다 따로다', async () => {
    const ag = await json<{ agents: { name: string; family: string; role: string }[] }>(await call('GET', '/v1/team/agents', a));
    expect(ag.agents.map((x) => [x.role, x.family])).toEqual([['leader', 'claude'], ['developer', 'claude'], ['designer', 'gemini'], ['reviewer', 'gpt']]);
    const agB = await json<{ agents: { id: string }[] }>(await call('GET', '/v1/team/agents', b));
    expect((await call('PATCH', `/v1/team/agents/${agB.agents[0]!.id}`, a, { enabled: false })).status).toBe(404);
  });

  it('쇼핑몰 요청: 팀장 계획 → 디자이너 → 개발자 파일 저장 → 자동 점검 실패 → 검토 → 수정 → 통과 → 결과', async () => {
    const res = await call('POST', '/v1/projects', a, { text: '나만의 쇼핑몰을 만들어 줘' });
    expect(res.status).toBe(201);
    const p = await json<{ id: string }>(res);
    await team.idle(a);

    const { messages } = await json<{ messages: Msg[] }>(await call('GET', `/v1/projects/${p.id}/messages`, a));
    const seq = messages.map((m) => `${m.authorName}:${m.kind}`);
    expect(seq).toEqual([
      '나:chat',
      '팀장:plan',
      'Gemini 디자이너:chat',
      'Claude 개발자:files',
      '시스템:status', // 자동 점검: app.js 없음
      'GPT 검토자:review',
      '시스템:status', // 수정 요청
      'Claude 개발자:files',
      '시스템:status', // 점검 통과
      'GPT 검토자:review',
      '팀장:result',
    ]);
    expect(messages[4]!.content).toContain('app.js');
    expect(messages[7]!.content).toContain('경로 규칙 위반'); // ../evil.txt 거절
    // 담당 AI 가 실제로 일했다: 디자이너=Gemini, 검토자=GPT, 개발자=Claude(heavy)
    expect(gemini.log.map((l) => l.role)).toEqual(['designer']);
    expect(gpt.log.map((l) => l.role)).toEqual(['reviewer', 'reviewer']);
    expect(claude.log.map((l) => l.role)).toEqual(['leader', 'developer', 'developer', 'wrap']);
    expect(claude.log.find((l) => l.role === 'developer')!.model).toBe('claude-opus-5-5');
    expect(messages[2]!.model).toBe('gemini-test');

    const proj = await json<{ status: string; kind: string; title: string; aiCalls: number; previewPath: string; fileCount: number }>(await call('GET', `/v1/projects/${p.id}`, a));
    expect(proj).toMatchObject({ status: 'done', kind: 'website', title: '나만의 쇼핑몰', aiCalls: 7, fileCount: 3 });
    const files = await json<{ files: { path: string; version: number }[] }>(await call('GET', `/v1/projects/${p.id}/files`, a));
    expect(files.files.map((f) => f.path)).toEqual(['app.js', 'index.html', 'style.css']);
    const result = messages.at(-1)!;
    expect(result.data).toMatchObject({ entry: 'index.html', checksPassed: true, openIssues: 0 });

    // 사용량 7건 기록
    const used = await t.db.asService((q) => q<{ n: number }>('select count(*)::int as n from public.usage_events where user_id = $1', [a]));
    expect(used[0]!.n).toBe(7);

    // 미리보기: 실제 파일이 열리고, 격리(sandbox) 헤더가 붙는다
    const page = await app.request(proj.previewPath);
    expect(page.status).toBe(200);
    expect(await page.text()).toBe(GOOD_HTML);
    expect(page.headers.get('content-security-policy')).toContain('sandbox allow-scripts');
    expect(page.headers.get('content-security-policy')).not.toContain('allow-same-origin');
    const css = await app.request(proj.previewPath.replace('index.html', 'style.css'));
    expect(css.headers.get('content-type')).toContain('text/css');
    expect(css.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
    expect((await app.request(proj.previewPath.replace('index.html', '..%2Fevil.txt'))).status).toBe(404);
    expect((await app.request('/p/' + 'x'.repeat(32) + '/index.html')).status).toBe(404);

    // 다른 사용자는 볼 수 없다
    expect((await call('GET', `/v1/projects/${p.id}`, b)).status).toBe(404);
    expect((await json<{ messages: unknown[] }>(await call('GET', `/v1/projects/${p.id}/messages`, b))).messages).toEqual([]);
    expect((await json<{ files: unknown[] }>(await call('GET', `/v1/projects/${p.id}/files`, b))).files).toEqual([]);
    expect((await json<{ projects: unknown[] }>(await call('GET', '/v1/projects', b))).projects).toEqual([]);
    // 앱 역할로 미리보기 토큰을 읽을 수 없다
    await expect(t.db.asUser(a, (q) => q('select preview_token from public.projects'))).rejects.toThrow();
  });

  it('간단한 질문은 팀장 한 명만 답한다', async () => {
    claude.mode = 'answer';
    const p = await json<{ id: string }>(await call('POST', '/v1/projects', a, { text: '안녕?' }));
    await team.idle(a);
    const { messages } = await json<{ messages: Msg[] }>(await call('GET', `/v1/projects/${p.id}/messages`, a));
    expect(messages.map((m) => m.authorName)).toEqual(['나', '팀장']);
    expect(messages[1]!.content).toBe('안녕하세요! 팀장이에요.');
    expect(await json<{ status: string; aiCalls: number; kind: string }>(await call('GET', `/v1/projects/${p.id}`, a))).toMatchObject({ status: 'done', aiCalls: 1, kind: 'answer' });
    expect(gpt.log).toHaveLength(0);
  });

  it('담당 AI(GPT)가 없으면 다른 AI 가 대신하고, 그 사실을 표시한다', async () => {
    setup({ anthropic: claude, gemini });
    const p = await json<{ id: string }>(await call('POST', '/v1/projects', a, { text: '쇼핑몰' }));
    await team.idle(a);
    const { messages } = await json<{ messages: Msg[] }>(await call('GET', `/v1/projects/${p.id}/messages`, a));
    const review = messages.find((m) => m.kind === 'review')!;
    expect(review.model).toContain('(GPT 대신)');
  });

  it('팀원을 끄면 그 단계는 건너뛴다(디자이너 끔)', async () => {
    const ag = await json<{ agents: { id: string; role: string }[] }>(await call('GET', '/v1/team/agents', a));
    const designer = ag.agents.find((x) => x.role === 'designer')!;
    expect((await call('PATCH', `/v1/team/agents/${designer.id}`, a, { enabled: false })).status).toBe(200);
    const p = await json<{ id: string }>(await call('POST', '/v1/projects', a, { text: '쇼핑몰' }));
    await team.idle(a);
    const { messages } = await json<{ messages: Msg[] }>(await call('GET', `/v1/projects/${p.id}/messages`, a));
    expect(messages.some((m) => m.authorName === 'Gemini 디자이너')).toBe(false);
    expect(gemini.log).toHaveLength(0);
  });

  it('개발자가 파일을 만들지 못하면 실패로 끝나고 이유를 남긴다', async () => {
    claude.mode = 'nofiles';
    const p = await json<{ id: string }>(await call('POST', '/v1/projects', a, { text: '쇼핑몰' }));
    await team.idle(a);
    const proj = await json<{ status: string; error: string }>(await call('GET', `/v1/projects/${p.id}`, a));
    expect(proj.status).toBe('failed');
    expect(proj.error).toContain('파일을 만들지 못했어요');
  });

  it('AI 크레딧이 없으면 실패 이유를 한국어로 알린다', async () => {
    for (const f of [claude, gemini, gpt]) f.mode = 'fail';
    const p = await json<{ id: string }>(await call('POST', '/v1/projects', a, { text: '쇼핑몰' }));
    await team.idle(a);
    const proj = await json<{ status: string; error: string }>(await call('GET', `/v1/projects/${p.id}`, a));
    expect(proj).toMatchObject({ status: 'failed' });
    expect(proj.error).toContain('크레딧');
  });

  it('작업 중에는 새 요청을 막고, 중지하면 멈춘다. 다시 시도할 수 있다', async () => {
    claude.mode = 'hang';
    const p = await json<{ id: string }>(await call('POST', '/v1/projects', a, { text: '쇼핑몰' }));
    expect((await call('POST', '/v1/projects', a, { text: '또' })).status).toBe(409);
    expect(await json<{ ok: boolean }>(await call('POST', `/v1/projects/${p.id}/stop`, a))).toEqual({ ok: true });
    expect(await json<{ status: string }>(await call('GET', `/v1/projects/${p.id}`, a))).toMatchObject({ status: 'stopped' });
    claude.mode = 'answer';
    expect((await call('POST', `/v1/projects/${p.id}/retry`, a)).status).toBe(202);
    await team.idle(a);
    expect(await json<{ status: string }>(await call('GET', `/v1/projects/${p.id}`, a))).toMatchObject({ status: 'done' });
  });

  it('후속 요청은 기존 파일을 고치는 작업으로 이어진다', async () => {
    const p = await json<{ id: string }>(await call('POST', '/v1/projects', a, { text: '쇼핑몰' }));
    await team.idle(a);
    claude.devRounds = 0;
    gpt.reviews = 0;
    expect((await call('POST', `/v1/projects/${p.id}/messages`, a, { text: '색을 파란색으로 바꿔 줘' })).status).toBe(202);
    await team.idle(a);
    const { messages } = await json<{ messages: Msg[] }>(await call('GET', `/v1/projects/${p.id}/messages`, a));
    expect(messages.filter((m) => m.authorKind === 'user').map((m) => m.content)).toEqual(['쇼핑몰', '색을 파란색으로 바꿔 줘']);
    expect(messages.at(-1)!.kind).toBe('result');
    const files = await json<{ files: { path: string; version: number }[] }>(await call('GET', `/v1/projects/${p.id}/files`, a));
    expect(files.files.find((f) => f.path === 'index.html')!.version).toBe(2);
  });

  it('프로젝트 삭제는 본인만', async () => {
    const p = await json<{ id: string }>(await call('POST', '/v1/projects', a, { text: '안녕' }));
    await team.idle(a);
    expect((await call('DELETE', `/v1/projects/${p.id}`, b)).status).toBe(404);
    expect((await call('DELETE', `/v1/projects/${p.id}`, a)).status).toBe(200);
    expect((await call('GET', `/v1/projects/${p.id}`, a)).status).toBe(404);
  });
});

describe('결과물 자동 점검', () => {
  it('없는 파일 참조, 스크립트 문법 오류, 잘린 HTML 을 잡는다', () => {
    const r = checkFiles(
      [
        { path: 'index.html', content: '<html><body><img src="img/a.png"><a href="about.html">x</a><a href="https://x.com">y</a><script>let a = ;</script></body></html>' },
        { path: 'about.html', content: '<html><body>잘림' },
        { path: 'data.json', content: '{bad' },
      ],
      'website',
    );
    expect(r.ok).toBe(false);
    expect(r.problems.join('\n')).toMatch(/img\/a\.png/);
    expect(r.problems.join('\n')).toMatch(/스크립트 문법 오류/);
    expect(r.problems.join('\n')).toMatch(/about\.html: <html>/);
    expect(r.problems.join('\n')).toMatch(/data\.json/);
    expect(r.problems.join('\n')).not.toMatch(/x\.com/);
  });

  it('정상 결과물은 통과하고, 웹사이트에 index.html 이 없으면 실패', () => {
    expect(checkFiles([{ path: 'index.html', content: GOOD_HTML }, { path: 'style.css', content: 'a{}' }, { path: 'app.js', content: 'let x=1;' }], 'website').ok).toBe(true);
    expect(checkFiles([{ path: 'main.html', content: '<html></html>' }], 'website').problems[0]).toContain('index.html');
  });

  it('JSON 추출: 코드 블록·앞뒤 설명이 있어도 꺼낸다', () => {
    expect(extractJson<{ a: number }>('설명\n```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(extractJson<{ a: number }>('결과: {"a":2} 끝')).toEqual({ a: 2 });
    expect(extractJson('없음')).toBeNull();
  });
});
