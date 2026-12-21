import type { Db } from '../db.js';
import type { AiRouter } from '../ai/router.js';
import type { PriceBook } from '../ai/pricing.js';
import { ZERO_USAGE, type Usage } from '../ai/types.js';
import { recordUsage } from '../usage.js';

export type AppStatus = 'building' | 'ready' | 'error';

export interface UserApp {
  id: string;
  name: string;
  icon: string;
  status: AppStatus;
  error: string | null;
  version: number;
  updatedAt: string;
}

export interface AppVersion {
  version: number;
  request: string;
  createdAt: string;
}

export class AppError extends Error {
  constructor(
    readonly status: 400 | 404 | 409 | 429,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const MAX_APPS = 60;
const MAX_HTML = 400_000;
const MAX_DATA = 256_000;

const BUILDER_PROMPT = `너는 아이폰 앱 "AI 비서" 안에 들어갈 작은 기능(미니 앱)을 만드는 개발자다.
결과는 하나의 완성된 HTML 파일(<!DOCTYPE html> 부터 </html> 까지)만 출력한다. 설명·마크다운 금지.

규칙
- HTML·CSS·JavaScript 를 한 파일에 모두 넣는다. 외부 파일·CDN·글꼴·이미지 주소·fetch 는 쓸 수 없다(차단됨). 그림은 이모지·CSS·SVG·canvas 로 만든다.
- 아이폰 세로 화면(폭 390px 안팎)에 맞춘다: <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">, 손가락으로 누르기 좋은 큰 버튼(44px 이상), safe-area 여백.
- 디자인: 어두운 배경(#0b0b0f 근처), 흰 글자, 둥근 카드, 부드러운 애니메이션. 시스템 글꼴(-apple-system). 깔끔하고 세련되게.
- 모든 글자는 한국어. 완전히 동작해야 한다(가짜 버튼·"준비 중" 금지).
- 데이터를 저장해야 하면 아래 API 만 쓴다(localStorage 쓰지 말 것. 서버에 저장되어 앱을 다시 깔아도 남는다):
    const data = await aibiseo.load();      // 저장된 객체(처음엔 {})
    await aibiseo.save(data);               // 객체 전체 저장(JSON, 256KB 이하)
- AI 의 답이 필요하면: const text = await aibiseo.ask("질문");   // 한국어 답(짧게)
- 화면 위쪽에 앱이 제목과 닫기 버튼을 이미 보여 주므로, 큰 제목 막대는 만들지 않는다.
- 위험한 일(결제, 개인정보 수집, 다른 사이트로 이동)은 만들지 않는다.`;

function extractHtml(text: string): string | null {
  const fenced = /```(?:html)?\s*([\s\S]*?)```/i.exec(text)?.[1];
  const src = (fenced ?? text).trim();
  const start = src.search(/<!DOCTYPE html|<html/i);
  if (start < 0) return null;
  const end = src.toLowerCase().lastIndexOf('</html>');
  const html = end > start ? src.slice(start, end + 7) : src.slice(start);
  return html.length > 200 && html.length <= MAX_HTML ? html : null;
}

type Row = { id: string; name: string; icon: string; status: AppStatus; error: string | null; version: number; updated_at: Date | string };
const COLS = 'id, name, icon, status, error, version, updated_at';
const toApp = (r: Row): UserApp => ({
  id: r.id,
  name: r.name,
  icon: r.icon,
  status: r.status,
  error: r.error,
  version: r.version,
  updatedAt: new Date(r.updated_at).toISOString(),
});

/**
 * 사용자가 말하면 AI 가 기능을 만들고 고친다. 만들기는 시간이 걸리므로 바로 'building' 으로 돌려주고 뒤에서 만든다.
 * 만든 결과는 앱 안 웹 화면(외부 접속 차단)에서만 실행된다.
 */
export class AppService {
  private readonly running = new Set<string>();
  /** 재시도 간격(테스트에서 줄인다) */
  retryDelayMs = 4000;

  constructor(
    private readonly o: { db: Db; router: AiRouter; prices: PriceBook; log?: (m: string, e?: unknown) => void },
  ) {}

  private log(m: string, e?: unknown) {
    (this.o.log ?? ((x, y) => console.warn(x, y ?? '')))(m, e);
  }

  async list(userId: string): Promise<UserApp[]> {
    const rows = await this.o.db.asService((q) => q<Row>(`select ${COLS} from public.user_apps where user_id = $1 order by updated_at desc`, [userId]));
    return rows.map(toApp);
  }

  async get(userId: string, id: string): Promise<UserApp | null> {
    const rows = await this.o.db.asService((q) => q<Row>(`select ${COLS} from public.user_apps where id = $1 and user_id = $2`, [id, userId]));
    return rows[0] ? toApp(rows[0]) : null;
  }

  async html(userId: string, id: string): Promise<string | null> {
    const rows = await this.o.db.asService((q) => q<{ html: string | null }>('select html from public.user_apps where id = $1 and user_id = $2', [id, userId]));
    return rows[0]?.html ?? null;
  }

  async create(userId: string, input: { name: string; icon?: string; request: string }): Promise<UserApp> {
    const count = await this.o.db.asService((q) => q<{ n: number }>('select count(*)::int as n from public.user_apps where user_id = $1', [userId]));
    if ((count[0]?.n ?? 0) >= MAX_APPS) throw new AppError(409, 'too_many_apps', `기능은 ${MAX_APPS}개까지 만들 수 있어요. 안 쓰는 기능을 지워 주세요.`);
    const rows = await this.o.db.asService((q) =>
      q<Row>(`insert into public.user_apps (user_id, name, icon) values ($1, $2, $3) returning ${COLS}`, [userId, input.name.slice(0, 30), (input.icon || '✨').slice(0, 8)]),
    );
    const app = toApp(rows[0]!);
    this.build(userId, app.id, input.request, null);
    return app;
  }

  async edit(userId: string, id: string, request: string): Promise<UserApp> {
    if (this.running.has(id)) throw new AppError(409, 'building', '지금 만드는 중이에요. 끝난 뒤에 다시 고쳐 주세요.');
    const current = await this.html(userId, id);
    const app = await this.get(userId, id);
    if (!app) throw new AppError(404, 'not_found', '기능을 찾을 수 없어요');
    await this.o.db.asService((q) => q("update public.user_apps set status = 'building', error = null, updated_at = now() where id = $1", [id]));
    this.build(userId, id, request, current);
    return { ...app, status: 'building', error: null };
  }

  async versions(userId: string, id: string): Promise<AppVersion[]> {
    const rows = await this.o.db.asService((q) =>
      q<{ version: number; request: string; created_at: Date | string }>(
        `select v.version, v.request, v.created_at from public.user_app_versions v join public.user_apps a on a.id = v.app_id
          where v.app_id = $1 and a.user_id = $2 order by v.version desc limit 30`,
        [id, userId],
      ),
    );
    return rows.map((r) => ({ version: r.version, request: r.request, createdAt: new Date(r.created_at).toISOString() }));
  }

  /** 예전 버전으로 되돌린다(새 버전으로 기록해서 되돌리기도 되돌릴 수 있게). */
  async restore(userId: string, id: string, version: number): Promise<UserApp> {
    if (this.running.has(id)) throw new AppError(409, 'building', '지금 만드는 중이에요.');
    const rows = await this.o.db.asService((q) =>
      q<{ html: string }>(
        'select v.html from public.user_app_versions v join public.user_apps a on a.id = v.app_id where v.app_id = $1 and a.user_id = $2 and v.version = $3',
        [id, userId, version],
      ),
    );
    if (!rows[0]) throw new AppError(404, 'not_found', '그 버전을 찾을 수 없어요');
    await this.saveVersion(id, `${version}번째 버전으로 되돌리기`, rows[0].html);
    return (await this.get(userId, id))!;
  }

  async remove(userId: string, id: string): Promise<boolean> {
    const rows = await this.o.db.asService((q) => q<{ id: string }>('delete from public.user_apps where id = $1 and user_id = $2 returning id', [id, userId]));
    return rows.length > 0;
  }

  async load(userId: string, id: string): Promise<unknown> {
    const rows = await this.o.db.asService((q) => q<{ data: unknown }>('select data from public.user_apps where id = $1 and user_id = $2', [id, userId]));
    if (!rows[0]) throw new AppError(404, 'not_found', '기능을 찾을 수 없어요');
    return rows[0].data;
  }

  async save(userId: string, id: string, data: unknown): Promise<void> {
    const json = JSON.stringify(data ?? {});
    if (json.length > MAX_DATA) throw new AppError(400, 'too_large', '저장할 내용이 너무 커요(256KB 이하).');
    const rows = await this.o.db.asService((q) => q<{ id: string }>('update public.user_apps set data = $3::jsonb where id = $1 and user_id = $2 returning id', [id, userId, json]));
    if (!rows[0]) throw new AppError(404, 'not_found', '기능을 찾을 수 없어요');
  }

  /** 미니 앱 안에서 부르는 짧은 AI 답. */
  async ask(userId: string, id: string, prompt: string): Promise<string> {
    const app = await this.get(userId, id);
    if (!app) throw new AppError(404, 'not_found', '기능을 찾을 수 없어요');
    const r = await this.complete(userId, 'light', {
      system: `너는 "${app.name}" 기능 안에서 쓰이는 도우미다. 한국어로 짧고 정확하게 답한다.`,
      messages: [{ role: 'user', content: prompt.slice(0, 4000) }],
      fast: true,
    }, 0);
    return r.trim();
  }

  private build(userId: string, id: string, request: string, current: string | null) {
    this.running.add(id);
    void (async () => {
      try {
        const content = current
          ? `지금 기능의 HTML 이다:\n\n${current}\n\n사용자의 요청: ${request}\n\n요청대로 고친 완성된 HTML 파일 전체를 출력한다. 요청과 관계없는 부분은 그대로 둔다. 저장된 데이터(aibiseo.load 형식)는 계속 읽을 수 있게 유지한다.`
          : `만들 기능: ${request}`;
        // AI 가 바쁘거나(혼잡) 결과가 잘리면 잠깐 쉬었다가 다시 시도한다.
        let html: string | null = null;
        let lastErr: unknown = null;
        for (let attempt = 0; attempt < 4 && !html; attempt++) {
          if (attempt > 0) await new Promise((r) => setTimeout(r, this.retryDelayMs * attempt));
          try {
            const text = await this.complete(userId, 'heavy', { system: BUILDER_PROMPT, messages: [{ role: 'user', content }] }, 32000);
            html = extractHtml(text);
          } catch (e) {
            lastErr = e;
            this.log('기능 만들기 재시도', e);
          }
        }
        if (!html && lastErr) throw new Error('AI 가 지금 바빠서 고치지 못했어요. 잠시 후 다시 말해 주세요.');
        if (!html) throw new Error('AI 가 완성된 화면을 만들지 못했어요');
        await this.saveVersion(id, request, html);
      } catch (e) {
        this.log('기능 만들기 실패', e);
        const msg = e instanceof Error && /[가-힣]/.test(e.message) ? e.message : 'AI 가 기능을 만들지 못했어요. 다시 말해 주세요.';
        await this.o.db
          .asService((q) => q("update public.user_apps set status = case when html is null then 'error' else 'ready' end, error = $2, updated_at = now() where id = $1", [id, msg.slice(0, 300)]))
          .catch(() => {});
      } finally {
        this.running.delete(id);
      }
    })();
  }

  private async saveVersion(id: string, request: string, html: string) {
    await this.o.db.asService(async (q) => {
      const v = await q<{ version: number }>("update public.user_apps set version = version + 1, html = $2, status = 'ready', error = null, updated_at = now() where id = $1 returning version", [id, html]);
      await q('insert into public.user_app_versions (app_id, version, request, html) values ($1, $2, $3, $4)', [id, v[0]!.version, request.slice(0, 2000), html]);
    });
  }

  private async complete(userId: string, tier: 'light' | 'heavy', req: Parameters<AiRouter['stream']>[1], maxTokens: number): Promise<string> {
    const router = maxTokens ? this.o.router.prefer('auto', { maxTokens }) : this.o.router;
    const started = Date.now();
    let text = '';
    let usage: Usage = ZERO_USAGE;
    let model = '';
    let provider = '';
    let cost: number | undefined;
    for await (const { event, spec } of router.stream(tier, req, new AbortController().signal)) {
      provider = spec.provider;
      model = spec.model;
      if (event.type === 'text') text += event.text;
      else if (event.type === 'done') {
        usage = event.usage;
        model = event.model;
        cost = event.costUsd;
      }
    }
    await recordUsage(this.o.db, {
      userId,
      conversationId: null,
      provider: provider as never,
      model,
      tier,
      usage,
      costUsd: cost ?? this.o.prices.cost(usage, model),
      latencyMs: Date.now() - started,
      status: 'ok',
    }).catch((e) => this.log('사용량 기록 실패', e));
    return text;
  }
}
