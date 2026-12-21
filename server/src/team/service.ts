import type { Db } from '../db.js';
import type { PriceBook } from '../ai/pricing.js';
import type { AiRouter } from '../ai/router.js';
import { checkQuota, planStatus } from '../usage.js';
import { ProjectRun } from './orchestrator.js';
import { TeamStore, type Project } from './store.js';

export class TeamError extends Error {
  constructor(readonly code: string, message: string, readonly status: 400 | 404 | 409 | 429 | 503 = 400) {
    super(message);
  }
}

/**
 * AI 팀 채널 작업 관리. 작업은 서버 메모리에서 비동기로 돌고, 진행 상황은 채널 메시지로 DB 에 남는다(앱은 주기적으로 읽는다).
 * 사용자당 동시에 하나의 작업만 돈다.
 */
export class TeamService {
  readonly store: TeamStore;
  private readonly running = new Map<string, { projectId: string; abort: AbortController; done: Promise<void> }>();

  constructor(
    private readonly o: {
      db: Db;
      prices: PriceBook;
      routerFor: (userId: string) => Promise<{ router: AiRouter; ownKey: boolean }>;
      log?: (msg: string, err?: unknown) => void;
    },
  ) {
    this.store = new TeamStore(o.db);
  }

  isRunning(projectId: string): boolean {
    return [...this.running.values()].some((r) => r.projectId === projectId);
  }

  /** 테스트용: 작업이 끝날 때까지 기다린다. */
  async idle(userId: string) {
    await this.running.get(userId)?.done;
  }

  private async guard(userId: string) {
    if (this.running.has(userId)) throw new TeamError('busy', '팀이 다른 작업을 하고 있어요. 끝나거나 중지한 뒤 다시 요청해 주세요.', 409);
    const { ownKey, router } = await this.o.routerFor(userId);
    if (router.candidates('standard').length === 0) {
      if (router.creditBlocked()) throw new TeamError('no_credit', 'AI 사용 크레딧이 부족해서 지금은 답할 수 없어요. 운영자가 크레딧을 충전하거나 다른 AI 키를 넣으면 바로 쓸 수 있어요.', 503);
      throw new TeamError('no_provider', 'AI 서비스를 사용할 수 없어요. 서버에 AI 키가 없거나 AI 계정이 연결되지 않았어요.', 503);
    }
    if (!ownKey) {
      const q = checkQuota(await planStatus(this.o.db, userId));
      if (!q.ok) throw new TeamError(q.code, q.message, 429);
    }
  }

  private launch(userId: string, project: Project, request: string) {
    const abort = new AbortController();
    const run = new ProjectRun({ db: this.o.db, store: this.store, prices: this.o.prices, routerFor: this.o.routerFor, log: this.o.log }, userId, project, request, abort.signal);
    const done = run
      .run()
      .catch((e) => this.o.log?.('팀 작업 예외', e))
      .finally(() => this.running.delete(userId));
    this.running.set(userId, { projectId: project.id, abort, done });
  }

  async start(userId: string, text: string): Promise<Project> {
    await this.guard(userId);
    const title = text.replace(/\s+/g, ' ').trim().slice(0, 30) || '새 프로젝트';
    const project = await this.store.createProject(userId, title, text);
    await this.store.addMessage(userId, project.id, { authorKind: 'user', content: text });
    await this.store.update(project.id, { status: 'queued', phase: '준비' });
    this.launch(userId, project, text);
    return (await this.store.project(userId, project.id))!;
  }

  async followUp(userId: string, projectId: string, text: string): Promise<void> {
    const project = await this.store.project(userId, projectId);
    if (!project) throw new TeamError('not_found', '프로젝트를 찾을 수 없어요', 404);
    await this.guard(userId);
    await this.store.addMessage(userId, projectId, { authorKind: 'user', content: text });
    await this.store.update(projectId, { status: 'queued', phase: '준비', error: null });
    const context = project.kind === 'answer' ? `이전 요청: ${project.request}\n\n새 요청: ${text}` : `처음 요청: ${project.request}\n\n이번 후속 요청: ${text}`;
    this.launch(userId, project, context);
  }

  async retry(userId: string, projectId: string): Promise<void> {
    const project = await this.store.project(userId, projectId);
    if (!project) throw new TeamError('not_found', '프로젝트를 찾을 수 없어요', 404);
    if (project.status === 'running' || project.status === 'queued') throw new TeamError('busy', '이미 작업 중이에요.', 409);
    await this.guard(userId);
    const msgs = await this.store.messages(userId, projectId);
    const lastUser = [...msgs].reverse().find((m) => m.authorKind === 'user')?.content ?? project.request;
    await this.store.addMessage(userId, projectId, { authorKind: 'system', kind: 'status', content: '다시 시도할게요.' });
    await this.store.update(projectId, { status: 'queued', phase: '준비', error: null });
    this.launch(userId, project, lastUser === project.request ? lastUser : `처음 요청: ${project.request}\n\n이번 후속 요청: ${lastUser}`);
  }

  async stop(userId: string, projectId: string): Promise<boolean> {
    const r = this.running.get(userId);
    if (!r || r.projectId !== projectId) return false;
    r.abort.abort();
    await r.done;
    return true;
  }

  async remove(userId: string, projectId: string): Promise<boolean> {
    await this.stop(userId, projectId);
    return this.store.deleteProject(userId, projectId);
  }
}
