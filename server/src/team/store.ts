import { randomBytes } from 'node:crypto';
import type { Db } from '../db.js';
import type { Family } from '../ai/router.js';

export type AgentRole = 'leader' | 'developer' | 'reviewer' | 'designer' | 'writer' | 'researcher';
export type ProjectKind = 'unknown' | 'answer' | 'website' | 'app' | 'document' | 'code';
export type ProjectStatus = 'queued' | 'running' | 'done' | 'failed' | 'stopped';
export type MessageKind = 'chat' | 'plan' | 'files' | 'review' | 'status' | 'result' | 'error';

export interface Agent {
  id: string;
  name: string;
  family: Family;
  role: AgentRole;
  specialty: string;
  instructions: string;
  color: string;
  priority: number;
  canReview: boolean;
  enabled: boolean;
}

export interface Project {
  id: string;
  title: string;
  request: string;
  kind: ProjectKind;
  status: ProjectStatus;
  phase: string;
  activeAgent: string | null;
  aiCalls: number;
  costUsd: number;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ChannelMessage {
  id: number;
  authorKind: 'user' | 'agent' | 'system';
  agentId: string | null;
  authorName: string;
  authorRole: string | null;
  model: string | null;
  kind: MessageKind;
  content: string;
  data: unknown;
  createdAt: string;
}

export interface ProjectFile {
  path: string;
  content: string;
  version: number;
  authorName: string | null;
}

/** 처음 쓰는 사용자에게 주는 기본 AI 팀. 사용자가 이름·지침·사용 여부를 바꿀 수 있다. */
export const DEFAULT_TEAM: Omit<Agent, 'id'>[] = [
  { name: '팀장', family: 'claude', role: 'leader', specialty: '요청 분석, 작업 나누기, 최종 정리', instructions: '', color: 'purple', priority: 10, canReview: true, enabled: true },
  { name: 'Claude 개발자', family: 'claude', role: 'developer', specialty: '웹사이트·앱·코드 제작', instructions: '', color: 'orange', priority: 20, canReview: false, enabled: true },
  { name: 'Gemini 디자이너', family: 'gemini', role: 'designer', specialty: '화면 구성, 색상, 문구', instructions: '', color: 'blue', priority: 30, canReview: false, enabled: true },
  { name: 'GPT 검토자', family: 'gpt', role: 'reviewer', specialty: '버그·누락 찾기, 품질 검토', instructions: '', color: 'green', priority: 40, canReview: true, enabled: true },
];

const iso = (v: string | Date) => new Date(v).toISOString();

type AgentRow = { id: string; name: string; family: Family; role: AgentRole; specialty: string; instructions: string; color: string; priority: number; can_review: boolean; enabled: boolean };
const toAgent = (r: AgentRow): Agent => ({ id: r.id, name: r.name, family: r.family, role: r.role, specialty: r.specialty, instructions: r.instructions, color: r.color, priority: r.priority, canReview: r.can_review, enabled: r.enabled });

type ProjectRow = { id: string; title: string; request: string; kind: ProjectKind; status: ProjectStatus; phase: string; active_agent: string | null; ai_calls: number; cost_usd: string | number; error: string | null; created_at: string | Date; updated_at: string | Date };
const toProject = (r: ProjectRow): Project => ({
  id: r.id, title: r.title, request: r.request, kind: r.kind, status: r.status, phase: r.phase, activeAgent: r.active_agent,
  aiCalls: r.ai_calls, costUsd: Number(r.cost_usd), error: r.error, createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
});
const PROJECT_COLS = 'id, title, request, kind, status, phase, active_agent, ai_calls, cost_usd, error, created_at, updated_at';

export class TeamStore {
  constructor(private readonly db: Db) {}

  async agents(userId: string): Promise<Agent[]> {
    const rows = await this.db.asService(async (q) => {
      const have = await q<AgentRow>('select * from public.team_agents where user_id = $1 order by priority, created_at', [userId]);
      if (have.length) return have;
      for (const a of DEFAULT_TEAM) {
        await q(
          `insert into public.team_agents (user_id, name, family, role, specialty, instructions, color, priority, can_review, enabled)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [userId, a.name, a.family, a.role, a.specialty, a.instructions, a.color, a.priority, a.canReview, a.enabled],
        );
      }
      return q<AgentRow>('select * from public.team_agents where user_id = $1 order by priority, created_at', [userId]);
    });
    return rows.map(toAgent);
  }

  async updateAgent(userId: string, id: string, patch: Partial<Pick<Agent, 'name' | 'family' | 'specialty' | 'instructions' | 'enabled'>>): Promise<Agent | null> {
    const sets: string[] = [];
    const vals: unknown[] = [id, userId];
    const col = { name: 'name', family: 'family', specialty: 'specialty', instructions: 'instructions', enabled: 'enabled' } as const;
    for (const [k, c] of Object.entries(col)) {
      const v = (patch as Record<string, unknown>)[k];
      if (v !== undefined) {
        vals.push(v);
        sets.push(`${c} = $${vals.length}`);
      }
    }
    if (!sets.length) return (await this.agents(userId)).find((a) => a.id === id) ?? null;
    const rows = await this.db.asService((q) =>
      q<AgentRow>(`update public.team_agents set ${sets.join(', ')}, updated_at = now() where id = $1 and user_id = $2 returning *`, vals),
    );
    return rows[0] ? toAgent(rows[0]) : null;
  }

  async createProject(userId: string, title: string, request: string): Promise<Project> {
    const rows = await this.db.asService((q) =>
      q<ProjectRow>(
        `insert into public.projects (user_id, title, request, preview_token) values ($1, $2, $3, $4) returning ${PROJECT_COLS}`,
        [userId, title, request, randomBytes(24).toString('base64url')],
      ),
    );
    return toProject(rows[0]!);
  }

  async projects(userId: string): Promise<Project[]> {
    const rows = await this.db.asUser(userId, (q) => q<ProjectRow>(`select ${PROJECT_COLS} from public.projects order by updated_at desc limit 100`));
    return rows.map(toProject);
  }

  async project(userId: string, id: string): Promise<Project | null> {
    const rows = await this.db.asUser(userId, (q) => q<ProjectRow>(`select ${PROJECT_COLS} from public.projects where id = $1`, [id]));
    return rows[0] ? toProject(rows[0]) : null;
  }

  /** 서버 전용: 미리보기 토큰. 그 사용자의 프로젝트일 때만. */
  async previewToken(userId: string, id: string): Promise<string | null> {
    const rows = await this.db.asService((q) => q<{ preview_token: string }>('select preview_token from public.projects where id = $1 and user_id = $2', [id, userId]));
    return rows[0]?.preview_token ?? null;
  }

  async update(id: string, patch: { title?: string; kind?: ProjectKind; status?: ProjectStatus; phase?: string; activeAgent?: string | null; error?: string | null }) {
    const map: Record<string, string> = { title: 'title', kind: 'kind', status: 'status', phase: 'phase', activeAgent: 'active_agent', error: 'error' };
    const sets: string[] = [];
    const vals: unknown[] = [id];
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      vals.push(k === 'title' ? String(v).slice(0, 80) : k === 'error' && v ? String(v).slice(0, 500) : v);
      sets.push(`${map[k]} = $${vals.length}`);
    }
    if (sets.length) await this.db.asService((q) => q(`update public.projects set ${sets.join(', ')}, updated_at = now() where id = $1`, vals));
  }

  async addCost(id: string, costUsd: number) {
    await this.db.asService((q) => q('update public.projects set ai_calls = ai_calls + 1, cost_usd = cost_usd + $2, updated_at = now() where id = $1', [id, costUsd]));
  }

  async addMessage(userId: string, projectId: string, m: { authorKind: 'user' | 'agent' | 'system'; agent?: Agent; authorName?: string; authorRole?: string | null; model?: string | null; kind?: MessageKind; content: string; data?: unknown }): Promise<number> {
    const rows = await this.db.asService((q) =>
      q<{ id: number }>(
        `insert into public.project_messages (project_id, user_id, author_kind, agent_id, author_name, author_role, model, kind, content, data)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) returning id`,
        [
          projectId, userId, m.authorKind, m.agent?.id ?? null,
          (m.agent?.name ?? m.authorName ?? (m.authorKind === 'user' ? '나' : '시스템')).slice(0, 40),
          m.agent?.role ?? m.authorRole ?? null, m.model?.slice(0, 120) ?? null, m.kind ?? 'chat', m.content.slice(0, 20000),
          m.data === undefined ? null : JSON.stringify(m.data),
        ],
      ),
    );
    return Number(rows[0]!.id);
  }

  async messages(userId: string, projectId: string, after = 0): Promise<ChannelMessage[]> {
    const rows = await this.db.asUser(userId, (q) =>
      q<{ id: string | number; author_kind: 'user' | 'agent' | 'system'; agent_id: string | null; author_name: string; author_role: string | null; model: string | null; kind: MessageKind; content: string; data: unknown; created_at: string | Date }>(
        'select * from public.project_messages where project_id = $1 and id > $2 order by id limit 500',
        [projectId, after],
      ),
    );
    return rows.map((r) => ({
      id: Number(r.id), authorKind: r.author_kind, agentId: r.agent_id, authorName: r.author_name, authorRole: r.author_role, model: r.model,
      kind: r.kind, content: r.content, data: typeof r.data === 'string' ? JSON.parse(r.data) : r.data, createdAt: iso(r.created_at),
    }));
  }

  async writeFile(userId: string, projectId: string, path: string, content: string, authorName: string) {
    await this.db.asService((q) =>
      q(
        `insert into public.project_files (project_id, user_id, path, content, author_name) values ($1, $2, $3, $4, $5)
         on conflict (project_id, path) do update set content = excluded.content, version = project_files.version + 1,
              author_name = excluded.author_name, updated_at = now()`,
        [projectId, userId, path, content, authorName],
      ),
    );
  }

  async files(userId: string, projectId: string): Promise<ProjectFile[]> {
    const rows = await this.db.asUser(userId, (q) =>
      q<{ path: string; content: string; version: number; author_name: string | null }>('select path, content, version, author_name from public.project_files where project_id = $1 order by path', [projectId]),
    );
    return rows.map((r) => ({ path: r.path, content: r.content, version: r.version, authorName: r.author_name }));
  }

  /** 미리보기(공개 토큰)로 파일 읽기. */
  async fileByToken(token: string, path: string): Promise<string | null> {
    if (!/^[A-Za-z0-9_-]{32,64}$/.test(token)) return null;
    const rows = await this.db.asService((q) =>
      q<{ content: string }>(
        'select f.content from public.project_files f join public.projects p on p.id = f.project_id where p.preview_token = $1 and f.path = $2',
        [token, path],
      ),
    );
    return rows[0]?.content ?? null;
  }

  async deleteProject(userId: string, id: string): Promise<boolean> {
    const rows = await this.db.asService((q) => q('delete from public.projects where id = $1 and user_id = $2 returning id', [id, userId]));
    return rows.length > 0;
  }

  /** 서버가 다시 켜지면, 진행 중이던 작업은 중단된 것으로 표시한다(작업은 메모리에서 돌기 때문). */
  async markInterrupted() {
    await this.db.asService(async (q) => {
      const rows = await q<{ id: string; user_id: string }>(
        "update public.projects set status = 'stopped', phase = '', active_agent = null, error = '서버가 다시 시작돼 작업이 멈췄어요. 다시 시도를 눌러 주세요.', updated_at = now() where status in ('queued', 'running') returning id, user_id",
      );
      for (const r of rows) {
        await q(
          "insert into public.project_messages (project_id, user_id, author_kind, author_name, kind, content) values ($1, $2, 'system', '시스템', 'error', '서버가 다시 시작돼 작업이 멈췄어요. 다시 시도를 눌러 주세요.')",
          [r.id, r.user_id],
        );
      }
    });
  }
}
