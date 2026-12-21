import { timingSafeEqual } from 'node:crypto';
import type { Db } from '../db.js';

/**
 * 앱 자체 업데이트(SideStore 방식, 무료).
 * 1) 사용자가 요청하면 GitHub 의 "AI 앱 업데이트" 작업을 실행한다(AI 가 코드를 고치고 빌드가 통과할 때만 올림).
 * 2) 작업이 만든 IPA 릴리스를 SideStore 소스(JSON)로 알려 주면, 아이폰의 SideStore 가 받아서 서명·설치한다.
 * 앱 코드는 모든 사용자에게 공통이므로, 요청은 운영자(APP_UPDATE_OWNERS)만 할 수 있다.
 */
export type UpdateStatus = 'queued' | 'running' | 'success' | 'failed';

export interface UpdateRequest {
  id: string;
  request: string;
  status: UpdateStatus;
  runUrl: string | null;
  version: string | null;
  summary: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export class UpdateError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 503,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface UpdatesConfig {
  db: Db;
  /** owner/name */
  repo: string;
  token: () => string | null;
  /** SideStore 소스 주소에 넣는 비밀 키 */
  sourceKey: string;
  /** 앱 주인 사용자 id (앱 코드를 바꿀 수 있는 사람) */
  owners: string[];
  bundleId: string;
  /** 클라우드 작업의 AI 연결(GitHub 비밀 값)까지 끝나 실제로 쓸 수 있을 때만 켠다 */
  enabled?: boolean;
  /** 업데이트가 끝나면 대화에 보고를 남긴다 */
  report?: (userId: string, conversationId: string | null, text: string) => Promise<void>;
  fetch?: typeof fetch;
  log?: (m: string, e?: unknown) => void;
}

type Row = {
  id: string;
  user_id: string;
  conversation_id: string | null;
  project_id?: string | null;
  request: string;
  status: UpdateStatus;
  run_id: string | number | null;
  run_url: string | null;
  version: string | null;
  summary: string | null;
  error: string | null;
  created_at: Date | string;
  updated_at: Date | string;
};
const toReq = (r: Row): UpdateRequest => ({
  id: r.id,
  request: r.request,
  status: r.status,
  runUrl: r.run_url,
  version: r.version,
  summary: r.summary,
  error: r.error,
  createdAt: new Date(r.created_at).toISOString(),
  updatedAt: new Date(r.updated_at).toISOString(),
});

interface GhRun {
  id: number;
  run_number: number;
  display_title: string;
  status: string;
  conclusion: string | null;
  html_url: string;
}
/** 릴리스 노트에서 서버용 표시(<!-- req:… -->)를 지운다 */
export const cleanNotes = (body: string | null): string => (body ?? '').replace(/<!--[\s\S]*?-->/g, '').trim();

interface GhRelease {
  tag_name: string;
  name: string | null;
  body: string | null;
  published_at: string;
  draft: boolean;
  assets: { id: number; name: string; size: number }[];
}

export class AppUpdates {
  private timer: NodeJS.Timeout | null = null;
  private readonly f: typeof fetch;

  constructor(private readonly o: UpdatesConfig) {
    this.f = o.fetch ?? fetch;
  }

  get available(): boolean {
    return Boolean(this.o.enabled && this.o.repo && this.o.token());
  }

  private log(m: string, e?: unknown) {
    (this.o.log ?? ((x, y) => console.warn(x, y ?? '')))(m, e);
  }

  checkSourceKey(key: string): boolean {
    const a = Buffer.from(key);
    const b = Buffer.from(this.o.sourceKey);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  async isOwner(userId: string): Promise<boolean> {
    return this.o.owners.includes(userId);
  }

  private async gh<T>(path: string, init: RequestInit = {}): Promise<T> {
    const token = this.o.token();
    if (!token) throw new UpdateError(503, 'not_configured', '서버에 GitHub 연결이 설정되지 않았어요.');
    const res = await this.f(`https://api.github.com/repos/${this.o.repo}${path}`, {
      ...init,
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28', ...(init.headers ?? {}) },
    });
    if (!res.ok) throw new Error(`GitHub ${res.status} ${path}`);
    return (res.status === 204 ? undefined : await res.json()) as T;
  }

  async list(userId: string): Promise<UpdateRequest[]> {
    const rows = await this.o.db.asService((q) => q<Row>('select * from public.app_update_requests where user_id = $1 order by created_at desc limit 20', [userId]));
    return rows.map(toReq);
  }

  async get(userId: string, id: string): Promise<UpdateRequest | null> {
    const rows = await this.o.db.asService((q) => q<Row>('select * from public.app_update_requests where id = $1 and user_id = $2', [id, userId]));
    return rows[0] ? toReq(rows[0]) : null;
  }

  /** AI 팀 채널에서 시작한 업데이트의 결과를 그 채널에 남긴다(앱이 정해 준다). */
  projectReport?: (userId: string, projectId: string, text: string, ok: boolean, updateId: string) => Promise<void>;

  async start(userId: string, request: string, conversationId: string | null, projectId: string | null = null): Promise<UpdateRequest> {
    if (!this.available) throw new UpdateError(503, 'not_configured', '서버에 GitHub 연결이 설정되지 않았어요.');
    if (!(await this.isOwner(userId))) throw new UpdateError(403, 'not_owner', '앱 자체 업데이트는 앱 주인만 요청할 수 있어요.');
    const busy = await this.o.db.asService((q) => q<{ n: number }>("select count(*)::int as n from public.app_update_requests where status in ('queued','running') and created_at > now() - interval '2 hours'"));
    if ((busy[0]?.n ?? 0) >= 3) throw new UpdateError(409, 'busy', '이미 진행 중인 업데이트가 많아요. 끝난 뒤에 다시 요청해 주세요.');
    const rows = await this.o.db.asService((q) =>
      q<Row>('insert into public.app_update_requests (user_id, conversation_id, project_id, request) values ($1, $2, $3, $4) returning *', [userId, conversationId, projectId, request.slice(0, 4000)]),
    );
    const r = rows[0]!;
    try {
      await this.gh('/actions/workflows/ai-update.yml/dispatches', {
        method: 'POST',
        body: JSON.stringify({ ref: 'main', inputs: { request: r.request, request_id: r.id } }),
      });
    } catch (e) {
      this.log('업데이트 작업 시작 실패', e);
      await this.finish(r.id, { status: 'failed', error: 'GitHub 작업을 시작하지 못했어요.' });
      throw new UpdateError(503, 'dispatch_failed', 'GitHub 작업을 시작하지 못했어요. 잠시 후 다시 해 주세요.');
    }
    this.watch();
    return toReq(r);
  }

  /** 진행 중인 요청이 있으면 30초마다 GitHub 작업 상태를 확인한다. */
  watch() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.poll().catch((e) => this.log('업데이트 상태 확인 실패', e));
    }, 30_000);
    this.timer.unref?.();
  }

  async poll(): Promise<void> {
    const pending = await this.o.db.asService((q) => q<Row>("select * from public.app_update_requests where status in ('queued','running') order by created_at"));
    if (pending.length === 0) {
      if (this.timer) clearInterval(this.timer);
      this.timer = null;
      return;
    }
    const { workflow_runs: runs } = await this.gh<{ workflow_runs: GhRun[] }>('/actions/workflows/ai-update.yml/runs?per_page=30&event=workflow_dispatch');
    for (const p of pending) {
      const run = runs.find((x) => x.display_title.includes(p.id));
      if (!run) {
        if (Date.now() - new Date(p.created_at).getTime() > 15 * 60_000) await this.finish(p.id, { status: 'failed', error: 'GitHub 작업이 시작되지 않았어요.' }, p);
        continue;
      }
      if (run.status !== 'completed') {
        if (p.status !== 'running' || !p.run_id)
          await this.o.db.asService((q) => q("update public.app_update_requests set status = 'running', run_id = $2, run_url = $3, updated_at = now() where id = $1", [p.id, run.id, run.html_url]));
        continue;
      }
      if (run.conclusion === 'success') {
        // 버전 번호는 빌드마다 이어서 매기므로, 릴리스 노트의 요청 표시로 찾는다.
        const rels = await this.gh<GhRelease[]>('/releases?per_page=20').catch(() => [] as GhRelease[]);
        const rel = rels.find((r) => (r.body ?? '').includes(`req:${p.id}`)) ?? null;
        await this.finish(p.id, { status: 'success', runId: run.id, runUrl: run.html_url, version: rel?.name ?? '새 버전', summary: rel ? cleanNotes(rel.body) : null }, p);
      } else {
        const why = await this.failureReason(run.id).catch(() => null);
        await this.finish(p.id, { status: 'failed', runId: run.id, runUrl: run.html_url, error: `${why ?? 'AI 가 코드를 고치거나 빌드하는 데 실패했어요.'} 앱은 그대로예요.` }, p);
      }
    }
  }

  /** 실패한 작업이 남긴 이유(::error:: 주석)를 읽는다. */
  private async failureReason(runId: number): Promise<string | null> {
    const { jobs } = await this.gh<{ jobs: { conclusion: string | null; check_run_url?: string; id: number }[] }>(`/actions/runs/${runId}/jobs`);
    for (const j of jobs.filter((x) => x.conclusion === 'failure')) {
      const notes = await this.gh<{ message: string; annotation_level: string }[]>(`/check-runs/${j.id}/annotations`).catch(() => []);
      const m = notes.find((n) => n.annotation_level === 'failure' && !/exit code|Process completed/i.test(n.message));
      if (m) return m.message.slice(0, 300);
    }
    return null;
  }

  private async finish(
    id: string,
    v: { status: 'success' | 'failed'; runId?: number; runUrl?: string; version?: string; summary?: string | null; error?: string },
    row?: Row,
  ) {
    await this.o.db.asService((q) =>
      q(
        'update public.app_update_requests set status = $2, run_id = coalesce($3, run_id), run_url = coalesce($4, run_url), version = $5, summary = $6, error = $7, updated_at = now() where id = $1',
        [id, v.status, v.runId ?? null, v.runUrl ?? null, v.version ?? null, v.summary?.slice(0, 2000) ?? null, v.error?.slice(0, 500) ?? null],
      ),
    );
    if (row && this.o.report) {
      const text =
        v.status === 'success'
          ? `🛠️ 앱 업데이트가 준비됐어요 (버전 ${v.version}).\n${v.summary ? `${v.summary}\n` : ''}아이폰의 SideStore 에서 AI 비서 업데이트를 눌러 설치해 주세요.`
          : `🛠️ 앱 업데이트를 하지 못했어요: ${v.error}`;
      await this.o.report(row.user_id, row.conversation_id, text).catch((e) => this.log('업데이트 보고 실패', e));
    }
    if (row?.project_id && this.projectReport) {
      const text =
        v.status === 'success'
          ? `새 버전 ${v.version} 이 준비됐어요.${v.summary ? `\n${v.summary}` : ''}\nSideStore 에서 AI 비서를 업데이트하면 적용돼요.`
          : `앱을 업데이트하지 못했어요. ${v.error ?? ''}`;
      await this.projectReport(row.user_id, row.project_id, text, v.status === 'success', id).catch((e) => this.log('업데이트 채널 보고 실패', e));
    }
  }

  // MARK: SideStore 소스

  async source(base: string): Promise<unknown> {
    const releases = (await this.gh<GhRelease[]>('/releases?per_page=10')).filter((r) => !r.draft && r.tag_name.startsWith('build-'));
    const versions = releases
      .map((r) => ({ r, asset: r.assets.find((a) => a.name.endsWith('.ipa')) }))
      .filter((x) => x.asset)
      .map(({ r, asset }) => ({
        version: (r.name ?? '').replace(/^v/, '') || `1.0.${r.tag_name.slice(6)}`,
        buildVersion: r.tag_name.slice(6),
        date: r.published_at,
        localizedDescription: cleanNotes(r.body).slice(0, 1000),
        downloadURL: `${base}/ipa/${asset!.id}`,
        size: asset!.size,
        minOSVersion: '18.0',
      }));
    return {
      name: 'AI 비서',
      identifier: 'com.aibiseo.source',
      subtitle: '내가 말하면 AI 가 고쳐 주는 앱',
      iconURL: `${base}/icon.png`,
      apps: [
        {
          name: 'AI 비서',
          bundleIdentifier: this.o.bundleId,
          developerName: 'AI 비서',
          subtitle: '말하면 AI 가 업데이트해 주는 비서',
          localizedDescription: 'AI 비서 앱. 앱에서 바꿔 달라고 하면 AI 가 앱을 고쳐 새 버전을 만들어요.',
          iconURL: `${base}/icon.png`,
          tintColor: '7C4DFF',
          versions,
          appPermissions: { entitlements: [], privacy: {} },
        },
      ],
      news: [],
    };
  }

  /** GitHub 의 IPA 다운로드 주소(잠깐만 유효한 서명 주소)를 받아 온다. */
  async assetUrl(assetId: string): Promise<string> {
    const token = this.o.token();
    if (!token || !/^\d+$/.test(assetId)) throw new UpdateError(404, 'not_found', '파일을 찾을 수 없어요');
    const res = await this.f(`https://api.github.com/repos/${this.o.repo}/releases/assets/${assetId}`, {
      headers: { accept: 'application/octet-stream', authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28' },
      redirect: 'manual',
    });
    const loc = res.headers.get('location');
    if (!loc) throw new UpdateError(404, 'not_found', '파일을 찾을 수 없어요');
    return loc;
  }
}
