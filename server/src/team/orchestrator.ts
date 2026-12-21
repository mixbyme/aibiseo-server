import type { AiRouter, Family } from '../ai/router.js';
import { familyOf } from '../ai/router.js';
import type { PriceBook } from '../ai/pricing.js';
import type { ChatTurn, ModelSpec, StopReason, Tier, ToolDef, Usage } from '../ai/types.js';
import { ZERO_USAGE } from '../ai/types.js';
import type { Db } from '../db.js';
import { recordUsage } from '../usage.js';
import { checkFiles, isSafePath, type CheckResult } from './checks.js';
import type { Agent, AgentRole, Project, ProjectKind, TeamStore } from './store.js';

/** 한 번 실행(요청 하나)에 쓸 수 있는 한도. 비용 폭주·무한 반복 방지. */
export const LIMITS = {
  maxCallsPerRun: 10,
  maxCostUsdPerRun: 3,
  maxFixRounds: 2,
  maxMinutes: 15,
  maxFiles: 25,
  maxFileChars: 300_000,
  maxTotalChars: 1_000_000,
};

/** 테스트 모드: 한 번 요청에 쓸 수 있는 양을 넉넉하게. 무한 반복(버그) 방지용 최소 안전장치만 남긴다. */
export function relaxRunLimits() {
  LIMITS.maxCallsPerRun = 40;
  LIMITS.maxCostUsdPerRun = 1_000;
  LIMITS.maxMinutes = 30;
}

export interface RunDeps {
  db: Db;
  store: TeamStore;
  prices: PriceBook;
  /** 이 사용자의 AI 라우터(본인 OpenRouter 키가 연결돼 있으면 그 키). */
  routerFor: (userId: string) => Promise<{ router: AiRouter; ownKey: boolean }>;
  log?: (msg: string, err?: unknown) => void;
}

export class StopError extends Error {}
class BudgetError extends Error {}

interface AskResult {
  text: string;
  spec: ModelSpec;
  model: string;
  stopReason: StopReason;
}

const FAMILY_LABEL: Record<Family, string> = { claude: 'Claude', gpt: 'GPT', gemini: 'Gemini', auto: '자동' };

/** 채널 글 공통 말투: 휴대폰 화면에서 한눈에 읽히게. */
export const STYLE = [
  '말투: 한국어 해요체. 휴대폰 채팅창에서 한눈에 읽히게 짧게 쓴다.',
  '- 핵심부터 바로 말한다. 인사말, 자기소개, 맞장구, "무엇을 도와드릴까요?" 같은 덧붙임, 같은 말 반복을 하지 않는다.',
  '- 기본은 1~3문장. 여러 항목이 필요할 때만 "- " 목록 3~5개, 항목마다 한 줄.',
  '- # 제목, 굵은 글씨 남발, 이모지, 표는 쓰지 않는다.',
  '- 사용자가 자세히 설명해 달라고 할 때만 길게 쓴다.',
].join('\n');

const KIND_LABEL: Record<ProjectKind, string> = { unknown: '작업', answer: '답변', website: '웹사이트', app: '웹앱', document: '문서', code: '코드' };

/** 모델 글에서 첫 JSON 객체를 꺼낸다(```json 블록이나 앞뒤 설명이 있어도). */
export function extractJson<T>(text: string): T | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)?.[1];
  for (const cand of [fenced, text]) {
    if (!cand) continue;
    const start = cand.indexOf('{');
    const end = cand.lastIndexOf('}');
    if (start < 0 || end <= start) continue;
    try {
      return JSON.parse(cand.slice(start, end + 1)) as T;
    } catch {
      /* 다음 후보 */
    }
  }
  return null;
}

interface Plan {
  title?: string;
  kind?: ProjectKind;
  reply?: string;
  answer?: string;
  spec?: string;
  steps?: { agent?: string; task?: string }[];
}

interface Review {
  approved?: boolean;
  summary?: string;
  issues?: { severity?: string; file?: string; problem?: string; fix?: string }[];
}

/**
 * 프로젝트 한 번 실행: 팀장 계획 → (디자이너 기획) → 개발자 제작(실제 파일) → 자동 점검 → 검토자 검토 → 수정 반복 → 팀장 정리.
 * 모든 대화는 채널 메시지로 남는다. 각 AI 호출은 사용량·비용으로 기록되고 한도를 넘으면 멈춘다.
 */
export class ProjectRun {
  private calls = 0;
  private cost = 0;
  private readonly started = Date.now();
  private router!: AiRouter;
  private ownKey = false;
  private agents: Agent[] = [];

  constructor(
    private readonly d: RunDeps,
    private readonly userId: string,
    private readonly project: Project,
    /** 이번에 처리할 사용자 요청(처음 요청 또는 후속 요청). */
    private readonly request: string,
    private readonly signal: AbortSignal,
  ) {}

  private get log() {
    return this.d.log ?? (() => {});
  }

  private say(agent: Agent | null, content: string, extra: { kind?: 'chat' | 'plan' | 'files' | 'review' | 'status' | 'result' | 'error'; model?: string | null; data?: unknown } = {}) {
    return this.d.store.addMessage(this.userId, this.project.id, {
      authorKind: agent ? 'agent' : 'system',
      agent: agent ?? undefined,
      model: extra.model,
      kind: extra.kind ?? 'chat',
      content,
      data: extra.data,
    });
  }

  private pick(role: AgentRole): Agent | null {
    return this.agents.find((a) => a.enabled && a.role === role) ?? null;
  }

  private async phase(phase: string, agent: Agent | null) {
    await this.d.store.update(this.project.id, { phase, activeAgent: agent?.name ?? null });
  }

  private checkStop() {
    if (this.signal.aborted) throw new StopError('중지됨');
    if (Date.now() - this.started > LIMITS.maxMinutes * 60_000) throw new BudgetError(`시간 한도(${LIMITS.maxMinutes}분)를 넘었어요.`);
  }

  /** 팀원 한 명에게 일을 시킨다. 담당 AI 를 먼저 쓰고, 안 되면 다른 AI 가 대신한다. */
  private async ask(agent: Agent, tier: Tier, system: string, messages: ChatTurn[], opts: { maxTokens?: number; tools?: ToolDef[]; fast?: boolean } = {}): Promise<AskResult> {
    this.checkStop();
    if (this.calls >= LIMITS.maxCallsPerRun) throw new BudgetError(`이번 작업의 AI 호출 한도(${LIMITS.maxCallsPerRun}회)를 다 썼어요.`);
    if (this.cost >= LIMITS.maxCostUsdPerRun) throw new BudgetError(`이번 작업의 비용 한도($${LIMITS.maxCostUsdPerRun})에 닿았어요.`);
    this.calls++;
    const router = this.router.prefer(agent.family, { maxTokens: opts.maxTokens });
    const t0 = Date.now();
    let text = '';
    let spec: ModelSpec | undefined;
    let usage: Usage = ZERO_USAGE;
    let model = '';
    let stopReason: StopReason = 'end';
    let reported: number | undefined;
    let status: 'ok' | 'error' | 'cancelled' = 'ok';
    try {
      for await (const { event, spec: s } of router.stream(tier, { system, messages, fast: opts.fast }, this.signal, opts.tools ?? [])) {
        spec = s;
        if (event.type === 'text') text += event.text;
        else if (event.type === 'done') {
          usage = event.usage;
          model = event.model;
          stopReason = event.stopReason;
          reported = event.costUsd;
        }
      }
    } catch (e) {
      status = this.signal.aborted ? 'cancelled' : 'error';
      throw this.signal.aborted ? new StopError('중지됨') : e;
    } finally {
      const used = spec ?? router.candidates(tier)[0];
      const finalModel = model || used?.model || 'unknown';
      const cost = reported ?? this.d.prices.cost(usage, finalModel, used?.model) ?? 0;
      this.cost += cost;
      await this.d.store.addCost(this.project.id, cost).catch((e) => this.log('프로젝트 비용 기록 실패', e));
      await recordUsage(this.d.db, {
        userId: this.userId, conversationId: null, provider: used?.provider ?? 'unknown', model: finalModel, tier, usage,
        costUsd: cost, latencyMs: Date.now() - t0, status,
      }).catch((e) => this.log('사용량 기록 실패', e));
    }
    return { text: text.trim(), spec: spec!, model: model || spec!.model, stopReason };
  }

  /** 담당 AI 대신 다른 AI 가 답했으면 그 사실을 숨기지 않고 표시한다. */
  private modelLabel(agent: Agent, r: AskResult): string {
    const fam = familyOf(r.spec);
    return fam === agent.family || agent.family === 'auto' ? r.model : `${r.model} (${FAMILY_LABEL[agent.family]} 대신)`;
  }

  private teamDescription(): string {
    return this.agents
      .filter((a) => a.enabled)
      .map((a) => `- ${a.name}: 역할=${a.role}, 담당 AI=${FAMILY_LABEL[a.family]}, 전문=${a.specialty || '없음'}`)
      .join('\n');
  }

  private persona(agent: Agent, base: string): string {
    return [
      `너는 AI 팀 채널의 팀원 "${agent.name}"이다. ${base}`,
      `팀원 목록:\n${this.teamDescription()}`,
      STYLE,
      '하지 않은 일을 했다고 말하지 않는다.',
      agent.instructions ? `사용자가 정한 추가 지침: ${agent.instructions}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  async run(): Promise<void> {
    const { store } = this.d;
    try {
      const r = await this.d.routerFor(this.userId);
      this.router = r.router;
      this.ownKey = r.ownKey;
      this.agents = await store.agents(this.userId);
      await store.update(this.project.id, { status: 'running', error: null });

      const leader = this.pick('leader') ?? this.agents.find((a) => a.enabled) ?? null;
      if (!leader) throw new BudgetError('사용할 수 있는 AI 팀원이 없어요. 팀원 설정에서 한 명 이상 켜 주세요.');
      const existing = await store.files(this.userId, this.project.id);

      // 1) 팀장: 요청 분석·분류·작업 나누기
      await this.phase('계획', leader);
      const planRes = await this.ask(
        leader,
        'standard',
        this.persona(
          leader,
          [
            '너는 팀장이다. 사용자의 요청을 분석해서 결과물의 종류를 정하고, 팀원에게 일을 나눈다.',
            '반드시 아래 JSON 하나만 출력한다(설명 금지):',
            '{"title": "채널 제목(20자 이내)", "kind": "answer|website|app|document|code", "reply": "채널에 올릴 팀장의 한 문장(무엇을 누가 만들지)",',
            ' "answer": "kind 가 answer 일 때만: 사용자에게 줄 답. 인사·잡담엔 한 문장, 질문엔 핵심 1~3문장(필요하면 짧은 목록)", "spec": "개발자에게 줄 상세 요구사항(페이지·기능·내용·디자인 방향)",',
            ' "steps": [{"agent": "팀원 이름", "task": "맡길 일"}]}',
            'kind 기준: 질문·설명·짧은 글이면 answer(팀원 호출 없이 바로 답). 홈페이지·쇼핑몰·랜딩페이지는 website, 계산기·게임·도구는 app, 기획서·보고서는 document, 그 밖의 프로그램은 code.',
            '결과물은 서버에 실제 파일로 저장되고 휴대폰 브라우저에서 바로 열린다. 그래서 website·app 은 빌드 도구 없이 바로 열리는 HTML/CSS/JS 로 만든다. 실제 결제·로그인 서버 연동은 하지 않고, 화면과 동작(장바구니 등은 브라우저 저장소)까지 만든다.',
            existing.length ? `이미 만든 파일: ${existing.map((f) => f.path).join(', ')}. 사용자의 후속 요청이면 이 파일들을 고치는 계획을 세운다.` : '',
          ].join('\n'),
        ),
        [{ role: 'user', content: this.request }],
        { maxTokens: 3000, fast: true },
      );
      const plan = extractJson<Plan>(planRes.text) ?? {};
      const kind: ProjectKind = (['answer', 'website', 'app', 'document', 'code'] as const).includes(plan.kind as never)
        ? (plan.kind as ProjectKind)
        : existing.length
          ? this.project.kind === 'unknown' ? 'website' : this.project.kind
          : 'answer';

      if (kind === 'answer') {
        const answer = plan.answer?.trim() || plan.reply?.trim() || planRes.text;
        await this.say(leader, answer, { model: this.modelLabel(leader, planRes) });
        await store.update(this.project.id, { status: 'done', phase: '', activeAgent: null, kind: existing.length ? undefined : 'answer', title: existing.length ? undefined : plan.title?.trim() || undefined });
        return;
      }

      await store.update(this.project.id, { kind, title: existing.length ? undefined : plan.title?.trim() || undefined });
      await this.say(leader, plan.reply?.trim() || `${KIND_LABEL[kind]}를 만들게요. 작업을 나눌게요.`, {
        kind: 'plan',
        model: this.modelLabel(leader, planRes),
        data: { kind, steps: (plan.steps ?? []).slice(0, 8).map((s) => ({ agent: String(s.agent ?? '').slice(0, 30), task: String(s.task ?? '').slice(0, 300) })) },
      });
      const spec = (plan.spec?.trim() || this.request).slice(0, 6000);

      // 2) 디자이너: 화면 구성·색·문구 기획 (웹사이트·앱만)
      let design = '';
      const designer = this.pick('designer');
      if (designer && (kind === 'website' || kind === 'app')) {
        await this.phase('디자인 기획', designer);
        const d = await this.ask(
          designer,
          'standard',
          this.persona(designer, '너는 디자이너다. 첫 줄에 채널용 한 문장 요약(예: "따뜻한 베이지 톤, 메뉴→소개→위치 순서로 갈게요.")을 쓰고, 다음 줄에 --- 를 쓴 뒤, 개발자가 바로 쓸 수 있게 화면 구성(섹션 순서), 색상 코드, 글꼴 크기, 실제로 들어갈 한국어 문구를 짧은 목록으로 정한다. 모바일 화면을 먼저 생각한다. 코드는 쓰지 않는다. 20줄 이내.'),
          [{ role: 'user', content: `요청: ${this.request}\n\n팀장 요구사항:\n${spec}` }],
          { maxTokens: 2000 },
        );
        design = d.text.slice(0, 5000);
        // 채널에는 요약 한 줄만, 자세한 기획은 개발자에게만 넘긴다.
        await this.say(designer, channelSummary(design), { model: this.modelLabel(designer, d) });
      }

      // 3) 개발자: 실제 파일 제작
      const developer = this.pick('developer') ?? leader;
      const reviewer = this.agents.find((a) => a.enabled && a.role === 'reviewer') ?? this.agents.find((a) => a.enabled && a.canReview && a.id !== developer.id) ?? null;
      let issues: string[] = [];
      let lastCheck: CheckResult | null = null;
      for (let round = 0; round <= LIMITS.maxFixRounds; round++) {
        await this.phase(round === 0 ? '제작' : `수정 ${round}차`, developer);
        const files = await store.files(this.userId, this.project.id);
        const written = await this.build(developer, kind, spec, design, files, issues, round);
        const after = await store.files(this.userId, this.project.id);
        await this.say(developer, written.summary, {
          kind: 'files',
          model: written.model,
          data: { files: after.filter((f) => written.paths.includes(f.path)).map((f) => ({ path: f.path, chars: f.content.length, version: f.version })) },
        });
        if (written.paths.length === 0 && after.length === 0) throw new BudgetError('개발자가 파일을 만들지 못했어요. 다시 시도해 주세요.');

        // 4) 자동 점검 (실행하지 않고 구조·문법만)
        await this.phase('자동 점검', null);
        lastCheck = checkFiles(after, kind);
        await this.say(null, lastCheck.ok ? `자동 점검 통과 — ${lastCheck.notes.join(' · ')}` : `자동 점검에서 문제 ${lastCheck.problems.length}개:\n${lastCheck.problems.map((p) => `• ${p}`).join('\n')}`, {
          kind: 'status',
          data: lastCheck,
        });

        // 5) 검토자
        let review: Review = { approved: lastCheck.ok, issues: [] };
        if (reviewer && reviewer.id !== developer.id) {
          await this.phase('검토', reviewer);
          const rv = await this.ask(
            reviewer,
            'standard',
            this.persona(
              reviewer,
              [
                '너는 검토자다. 개발자가 만든 파일을 요구사항과 비교해 실제 문제만 찾는다(취향 차이는 문제로 보지 않는다).',
                '반드시 JSON 하나만 출력한다: {"approved": true|false, "summary": "채널에 올릴 한 문장", "issues": [{"severity": "high|medium|low", "file": "경로", "problem": "무엇이 문제인지", "fix": "어떻게 고칠지"}]}',
                'high: 동작하지 않거나 요구사항 누락. medium: 눈에 띄는 버그·깨진 화면. low: 사소함. high·medium 이 없으면 approved=true.',
              ].join('\n'),
            ),
            [{ role: 'user', content: `요청: ${this.request}\n\n요구사항:\n${spec}\n\n자동 점검 결과:\n${lastCheck.ok ? '통과' : lastCheck.problems.join('\n')}\n\n파일:\n${bundle(after, 60_000)}` }],
            { maxTokens: 3000 },
          );
          review = extractJson<Review>(rv.text) ?? { approved: lastCheck.ok, summary: rv.text.slice(0, 1500), issues: [] };
          const list = (review.issues ?? []).slice(0, 12).map((i) => ({
            severity: ['high', 'medium', 'low'].includes(String(i.severity)) ? String(i.severity) : 'medium',
            file: String(i.file ?? '').slice(0, 120),
            problem: String(i.problem ?? '').slice(0, 400),
            fix: String(i.fix ?? '').slice(0, 400),
          }));
          const blocking = list.filter((i) => i.severity !== 'low');
          review.approved = Boolean(review.approved) && blocking.length === 0;
          await this.say(reviewer, review.summary?.trim() || (review.approved ? '검토 결과 큰 문제는 없어요.' : '고칠 점이 있어요.'), {
            kind: 'review',
            model: this.modelLabel(reviewer, rv),
            data: { approved: review.approved, issues: list },
          });
          issues = blocking.map((i) => `[${i.severity}] ${i.file}: ${i.problem} → ${i.fix}`);
        } else {
          issues = [];
        }
        issues = [...lastCheck.problems.map((p) => `[자동 점검] ${p}`), ...issues];
        if (issues.length === 0) break;
        if (round === LIMITS.maxFixRounds) {
          await this.say(null, `수정 ${LIMITS.maxFixRounds}번 뒤에도 남은 문제가 있어요. 아래 결과를 확인하고 채널에 고칠 점을 말해 주세요.`, { kind: 'status' });
          break;
        }
        await this.say(null, `${developer.name}에게 수정을 요청했어요 (${issues.length}건).`, { kind: 'status' });
      }

      // 6) 팀장 정리 + 결과 카드
      const finalFiles = await store.files(this.userId, this.project.id);
      const entry = finalFiles.find((f) => f.path === 'index.html')?.path ?? finalFiles.find((f) => f.path.endsWith('.html'))?.path ?? null;
      await this.phase('정리', leader);
      let wrap = '';
      try {
        const w = await this.ask(
          leader,
          'light',
          this.persona(leader, '너는 팀장이다. 팀이 만든 결과를 사용자에게 2~3문장으로 정리한다: 무엇을 만들었는지 한 문장, 아래 "열기"로 확인하라는 말, 남은 한계가 있으면 한 문장(예: 결제는 데모예요). 파일 목록은 화면에 따로 나오니 쓰지 않는다. 과장하지 않는다.'),
          [{ role: 'user', content: `요청: ${this.request}\n파일: ${finalFiles.map((f) => f.path).join(', ')}\n자동 점검: ${lastCheck?.ok ? '통과' : (lastCheck?.problems ?? []).join(' / ')}\n남은 검토 의견: ${issues.join(' / ') || '없음'}` }],
          { maxTokens: 1200 },
        );
        wrap = w.text;
      } catch (e) {
        if (e instanceof StopError) throw e;
        wrap = '결과물을 만들었어요. 아래에서 열어 보세요.';
      }
      await this.say(leader, wrap, {
        kind: 'result',
        data: { entry, files: finalFiles.map((f) => ({ path: f.path, chars: f.content.length, version: f.version })), checksPassed: lastCheck?.ok ?? false, openIssues: issues.length },
      });
      await store.update(this.project.id, { status: 'done', phase: '', activeAgent: null });
    } catch (e) {
      if (e instanceof StopError || this.signal.aborted) {
        await this.say(null, '작업을 중지했어요. 지금까지 만든 파일은 남아 있어요.', { kind: 'status' }).catch(() => {});
        await store.update(this.project.id, { status: 'stopped', phase: '', activeAgent: null }).catch(() => {});
        return;
      }
      const msg = e instanceof BudgetError ? e.message : describe(e);
      this.log('팀 작업 실패', e);
      await this.say(null, msg, { kind: 'error' }).catch(() => {});
      await store.update(this.project.id, { status: 'failed', phase: '', activeAgent: null, error: msg }).catch(() => {});
    }
  }

  /** 개발자가 write_files 도구로 실제 파일을 저장한다. */
  private async build(developer: Agent, kind: ProjectKind, spec: string, design: string, files: { path: string; content: string }[], issues: string[], round: number) {
    const paths: string[] = [];
    let total = files.reduce((n, f) => n + f.content.length, 0);
    const known = new Set(files.map((f) => f.path));
    const tool: ToolDef = {
      name: 'write_files',
      description: '결과물 파일을 저장한다(같은 경로면 덮어쓴다). 파일 전체 내용을 넣는다. 한 번에 여러 파일을 넣을 수 있다.',
      inputSchema: {
        type: 'object',
        properties: {
          files: {
            type: 'array',
            description: '저장할 파일들',
            items: {
              type: 'object',
              properties: { path: { type: 'string', description: '상대 경로. 예: index.html, css/style.css' }, content: { type: 'string', description: '파일 전체 내용' } },
              required: ['path', 'content'],
            },
          },
        },
        required: ['files'],
      },
      run: async (input) => {
        const list = (input as { files?: { path?: unknown; content?: unknown }[] } | null)?.files;
        if (!Array.isArray(list) || list.length === 0) return { result: 'files 배열이 비어 있다.', isError: true };
        const saved: string[] = [];
        const rejected: string[] = [];
        for (const f of list) {
          const p = String(f.path ?? '').trim().replace(/^\.\//, '');
          const c = typeof f.content === 'string' ? f.content : '';
          if (!isSafePath(p)) { rejected.push(`${p}(경로 규칙 위반)`); continue; }
          if (c.length > LIMITS.maxFileChars) { rejected.push(`${p}(너무 큼)`); continue; }
          if (!known.has(p) && known.size >= LIMITS.maxFiles) { rejected.push(`${p}(파일 수 한도 ${LIMITS.maxFiles}개)`); continue; }
          if (total + c.length > LIMITS.maxTotalChars) { rejected.push(`${p}(전체 크기 한도)`); continue; }
          await this.d.store.writeFile(this.userId, this.project.id, p, c, developer.name);
          known.add(p);
          total += c.length;
          if (!paths.includes(p)) paths.push(p);
          saved.push(`${p}(${c.length}자)`);
        }
        return { result: `저장함: ${saved.join(', ') || '없음'}${rejected.length ? ` / 거절: ${rejected.join(', ')}` : ''}`, isError: saved.length === 0 };
      },
    };

    const rules = [
      '너는 개발자다. 반드시 write_files 도구로 실제 파일을 저장한다. 코드를 글로만 보여 주지 않는다.',
      kind === 'website' || kind === 'app'
        ? '빌드 도구 없이 휴대폰 브라우저에서 바로 열리는 정적 파일(index.html + 필요하면 css/js 파일)로 만든다. 외부 라이브러리·폰트·이미지 주소를 쓰지 않는다(그림은 CSS·SVG·이모지로). 반응형, 한국어. 장바구니 같은 기능은 localStorage 로 실제로 동작하게 한다. 결제·로그인은 실제로 연결하지 않고 "데모"라고 표시한다.'
        : kind === 'document'
          ? 'document.md(본문)와, 그 내용을 보기 좋게 보여 주는 index.html 을 만든다.'
          : '필요한 소스 파일과 README.md(실행 방법)를 만든다. 휴대폰에서 볼 수 있게 index.html 로 코드 설명 페이지도 만든다.',
      'HTML 파일은 반드시 <html> 로 시작해 </html> 로 끝나야 한다. 한 파일이 너무 길면 css/js 로 나눈다.',
      '저장이 끝나면 채널에 올릴 보고를 1~2문장으로 쓴다(무엇을 만들었는지만). 코드나 파일 내용은 보고에 쓰지 않는다.',
    ].join('\n');
    const user = [
      `요청: ${this.request}`,
      `요구사항:\n${spec}`,
      design ? `디자이너 기획:\n${design}` : '',
      files.length ? `현재 파일:\n${bundle(files, 80_000)}` : '',
      issues.length ? `${round}차 수정 요청(모두 고친다):\n${issues.map((i) => `- ${i}`).join('\n')}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');
    const r = await this.ask(developer, 'heavy', this.persona(developer, rules), [{ role: 'user', content: user }], { maxTokens: 32000, tools: [tool] });
    const summary = paths.length
      ? r.text || `파일 ${paths.length}개를 저장했어요.`
      : r.text
        ? `${r.text}\n\n(파일을 저장하지 못했어요)`
        : '파일을 저장하지 못했어요.';
    return { paths, summary: r.stopReason === 'max_tokens' ? `${summary}\n\n(출력 길이 한도에 닿아 일부가 잘렸을 수 있어요)` : summary, model: this.modelLabel(developer, r) };
  }
}

/** 디자이너 글에서 채널용 요약(--- 위)만 꺼낸다. 없으면 앞 3줄. */
export function channelSummary(text: string): string {
  const [head, rest] = text.split(/\n\s*-{3,}\s*\n/, 2);
  if (rest !== undefined && head!.trim()) return head!.trim().slice(0, 300);
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  return lines.slice(0, 3).join('\n').slice(0, 300) + (lines.length > 3 ? ' …' : '');
}

function bundle(files: { path: string; content: string }[], max: number): string {
  let out = '';
  for (const f of files) {
    const block = `--- ${f.path} ---\n${f.content}\n`;
    if (out.length + block.length > max) {
      out += `--- ${f.path} --- (길어서 생략, ${f.content.length}자)\n`;
      continue;
    }
    out += block;
  }
  return out;
}

function describe(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e);
  if (/high demand|overloaded|503|unavailable|try again later/i.test(text)) return '지금 AI 이용자가 많아서 잠깐 붐벼요. 1~2분 뒤 다시 시도를 눌러 주세요.';
  if (/exceeded your current quota|resource has been exhausted/i.test(text)) return 'AI 무료 사용량을 잠시 다 썼어요. 잠시 뒤 다시 시도해 주세요.';
  if (/credit balance|insufficient|quota|402/i.test(text)) return 'AI 사용 크레딧이 부족해서 팀이 일을 할 수 없어요. 크레딧을 충전하거나 설정 > AI 계정 연결을 해 주세요.';
  if (/사용할 수 있는 AI 공급자가 없습니다/.test(text)) return 'AI 서비스를 사용할 수 없어요. 서버에 AI 키가 없거나 AI 계정이 연결되지 않았어요.';
  if (/401|authentication|api key/i.test(text)) return 'AI 서비스 인증에 실패했어요. 키를 확인해 주세요.';
  if (/429|rate/i.test(text)) return 'AI 서비스 사용량이 몰렸어요. 잠시 뒤 다시 시도해 주세요.';
  return '작업 중 오류가 났어요. 다시 시도해 주세요.';
}
