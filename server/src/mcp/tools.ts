import { z } from 'zod';
import { checkFiles, isSafePath } from '../team/checks.js';
import type { ProjectKind, TeamStore } from '../team/store.js';
import { appLabel, type McpCaller } from './auth.js';

/**
 * 사용자의 Claude·ChatGPT 앱이 쓰는 "AI 팀" 도구들.
 * 코드를 쓰는 일은 사용자의 앱(사용자 구독의 AI)이 그 앱 화면에서 하고, 여기서는 결과를 같은 프로젝트에 저장·공유한다.
 * 그래서 Claude 가 쓴 파일을 ChatGPT 가 읽어 검토하고, 우리 iPhone 앱 채널에 모두 기록된다.
 */

const LIMITS = { filesPerCall: 25, fileChars: 300_000, projectChars: 1_000_000, readChars: 200_000 };

export interface ToolResult {
  content: { type: 'text'; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

interface Ctx {
  caller: McpCaller;
  store: TeamStore;
  previewUrl: (token: string) => string;
}

const uuid = z.string().uuid('project_id 는 list_projects 로 받은 id 여야 해요');
const Kinds = z.enum(['website', 'app', 'document', 'code']);

const schemas = {
  list_projects: z.object({}).strict(),
  create_project: z.object({ title: z.string().trim().min(1).max(80), request: z.string().trim().min(1).max(4000), kind: Kinds.default('code') }).strict(),
  get_project: z.object({ project_id: uuid }).strict(),
  read_files: z.object({ project_id: uuid, paths: z.array(z.string()).max(50).optional() }).strict(),
  write_files: z
    .object({
      project_id: uuid,
      files: z.array(z.object({ path: z.string(), content: z.string().max(LIMITS.fileChars) }).strict()).min(1).max(LIMITS.filesPerCall),
      summary: z.string().trim().min(1).max(2000),
    })
    .strict(),
  post_message: z
    .object({
      project_id: uuid,
      content: z.string().trim().min(1).max(8000),
      kind: z.enum(['chat', 'review', 'plan']).default('chat'),
      approved: z.boolean().optional(),
      issues: z.array(z.object({ file: z.string().max(120).default(''), problem: z.string().max(500), severity: z.enum(['high', 'medium', 'low']).default('medium') })).max(30).optional(),
    })
    .strict(),
};

type ToolName = keyof typeof schemas;

/** tools/list 에 내보내는 설명. JSON Schema 는 손으로 적는다(설명을 정확히 쓰기 위해). */
export const TOOL_DEFS: { name: ToolName; title: string; description: string; inputSchema: Record<string, unknown>; annotations?: Record<string, unknown> }[] = [
  {
    name: 'list_projects',
    title: 'AI 팀 프로젝트 목록',
    description: '사용자의 "AI 팀" 프로젝트(작업 채널) 목록. 이어서 작업하거나 검토할 프로젝트의 id 를 찾을 때 먼저 부르세요.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'create_project',
    title: '새 AI 팀 프로젝트',
    description: '사용자가 "AI 팀"에서 새로 무언가를 만들어 달라고 할 때 프로젝트(채널)를 만듭니다. 그다음 직접 코드를 작성하고 write_files 로 저장하세요.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '짧은 제목 (예: 나만의 쇼핑몰)' },
        request: { type: 'string', description: '사용자의 요청 원문' },
        kind: { type: 'string', enum: ['website', 'app', 'document', 'code'], description: 'website/app 이면 index.html 이 시작 파일' },
      },
      required: ['title', 'request'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_project',
    title: '프로젝트 상황 보기',
    description: '프로젝트의 요청, 지금까지 다른 AI(Claude·ChatGPT·Gemini·서버 팀)가 남긴 대화·검토, 파일 목록을 봅니다. 이어서 작업하거나 검토하기 전에 꼭 읽으세요.',
    inputSchema: { type: 'object', properties: { project_id: { type: 'string' } }, required: ['project_id'], additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'read_files',
    title: '프로젝트 파일 읽기',
    description: '프로젝트 파일 내용을 읽습니다. paths 를 비우면 전부(최대 20만 자).',
    inputSchema: {
      type: 'object',
      properties: { project_id: { type: 'string' }, paths: { type: 'array', items: { type: 'string' } } },
      required: ['project_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'write_files',
    title: '파일 저장',
    description:
      '작성한 파일을 프로젝트에 저장합니다(같은 경로는 새 버전으로 덮어씀). 웹사이트·앱은 index.html 이 시작 파일이고, 외부 CDN 없이 상대 경로로 연결하세요. 저장 후 자동 점검 결과와 미리보기 주소가 돌아옵니다. 각 파일은 완성된 전체 내용이어야 합니다.',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        files: {
          type: 'array',
          items: {
            type: 'object',
            properties: { path: { type: 'string', description: '예: index.html, css/style.css' }, content: { type: 'string' } },
            required: ['path', 'content'],
            additionalProperties: false,
          },
        },
        summary: { type: 'string', description: '무엇을 만들거나 고쳤는지 한두 문장(채널에 표시)' },
      },
      required: ['project_id', 'files', 'summary'],
      additionalProperties: false,
    },
  },
  {
    name: 'post_message',
    title: '팀 채널에 글 남기기',
    description:
      '프로젝트 채널에 글을 남깁니다. 검토했다면 kind="review" 와 approved, issues 를 넣으세요. 계획을 세웠다면 kind="plan". 다른 AI 가 이어서 읽습니다.',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        content: { type: 'string' },
        kind: { type: 'string', enum: ['chat', 'review', 'plan'] },
        approved: { type: 'boolean', description: '검토 통과 여부(kind=review)' },
        issues: {
          type: 'array',
          items: {
            type: 'object',
            properties: { file: { type: 'string' }, problem: { type: 'string' }, severity: { type: 'string', enum: ['high', 'medium', 'low'] } },
            required: ['problem'],
            additionalProperties: false,
          },
        },
      },
      required: ['project_id', 'content'],
      additionalProperties: false,
    },
  },
];

export const SERVER_INSTRUCTIONS = [
  '"AI 팀"은 사용자의 여러 AI(Claude, ChatGPT, Gemini)가 함께 쓰는 작업 공간입니다. 결과물은 사용자의 iPhone "AI 팀" 앱 채널에 모두 기록됩니다.',
  '만들기 요청: create_project(또는 list_projects 로 기존 프로젝트) → 이 대화에서 직접 코드를 작성 → write_files 로 저장 → 점검 결과를 확인하고 문제가 있으면 고쳐 다시 저장 → 미리보기 주소를 알려 주세요.',
  '검토 요청: get_project 와 read_files 로 읽고 post_message(kind="review", approved, issues)로 의견을 남기세요. 고칠 수 있으면 write_files 로 고친 파일을 저장하세요.',
  '이어서 작업할 때는 먼저 get_project 로 다른 AI 가 남긴 글을 읽으세요.',
].join('\n');

const text = (t: string, structured?: Record<string, unknown>, isError = false): ToolResult => ({
  content: [{ type: 'text', text: t }],
  ...(structured ? { structuredContent: structured } : {}),
  ...(isError ? { isError: true } : {}),
});

export async function callTool(ctx: Ctx, name: string, args: unknown): Promise<ToolResult> {
  if (!(name in schemas)) return text(`알 수 없는 도구: ${name}`, undefined, true);
  const parsed = schemas[name as ToolName].safeParse(args ?? {});
  if (!parsed.success) return text(`입력이 올바르지 않아요: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`, undefined, true);
  const { caller, store } = ctx;
  const who = appLabel(caller.clientName);
  const model = `사용자의 ${who.name} 앱`;
  const input = parsed.data as never;

  const projectOr = async (id: string) => {
    const p = await store.project(caller.userId, id);
    if (!p) throw new ToolFail('프로젝트를 찾을 수 없어요. list_projects 로 id 를 확인하세요.');
    return p;
  };

  try {
    switch (name as ToolName) {
      case 'list_projects': {
        const list = (await store.projects(caller.userId)).slice(0, 30).map((p) => ({ id: p.id, title: p.title, kind: p.kind, status: p.status, updatedAt: p.updatedAt }));
        return text(list.length ? list.map((p) => `- ${p.title} (${p.kind}, ${p.status}) id=${p.id}`).join('\n') : '아직 프로젝트가 없어요. create_project 로 만드세요.', { projects: list });
      }
      case 'create_project': {
        const a = input as z.infer<typeof schemas.create_project>;
        const p = await store.createProject(caller.userId, a.title, a.request);
        await store.update(p.id, { kind: a.kind as ProjectKind, status: 'done', phase: '' });
        await store.addMessage(caller.userId, p.id, { authorKind: 'user', authorName: `나 (${who.name} 앱에서)`, content: a.request });
        await store.addMessage(caller.userId, p.id, { authorKind: 'system', kind: 'status', content: `${who.name} 앱에서 시작한 프로젝트예요. ${who.name}가 사용자의 앱에서 직접 작업해요.` });
        return text(`프로젝트를 만들었어요. id=${p.id}\n이제 코드를 작성하고 write_files 로 저장하세요.`, { project_id: p.id });
      }
      case 'get_project': {
        const a = input as z.infer<typeof schemas.get_project>;
        const p = await projectOr(a.project_id);
        const msgs = (await store.messages(caller.userId, p.id)).slice(-30);
        const files = await store.files(caller.userId, p.id);
        const lines = [
          `제목: ${p.title} (${p.kind}, ${p.status})`,
          `요청: ${p.request}`,
          '',
          '최근 채널 글:',
          ...msgs.map((m) => `[${m.authorName}${m.kind !== 'chat' ? `/${m.kind}` : ''}] ${m.content.slice(0, 1500)}`),
          '',
          `파일 ${files.length}개:`,
          ...files.map((f) => `- ${f.path} (${f.content.length}자, v${f.version}${f.authorName ? `, ${f.authorName}` : ''})`),
        ];
        return text(lines.join('\n'), { project: p, files: files.map((f) => ({ path: f.path, chars: f.content.length, version: f.version, author: f.authorName })) });
      }
      case 'read_files': {
        const a = input as z.infer<typeof schemas.read_files>;
        const p = await projectOr(a.project_id);
        let files = await store.files(caller.userId, p.id);
        if (a.paths?.length) files = files.filter((f) => a.paths!.includes(f.path));
        let out = '';
        for (const f of files) {
          const block = `--- ${f.path} (v${f.version}) ---\n${f.content}\n`;
          if (out.length + block.length > LIMITS.readChars) {
            out += `--- ${f.path} --- (길어서 생략: paths 로 따로 읽으세요)\n`;
            continue;
          }
          out += block;
        }
        return text(out || '파일이 없어요.');
      }
      case 'write_files': {
        const a = input as z.infer<typeof schemas.write_files>;
        const p = await projectOr(a.project_id);
        const bad = a.files.filter((f) => !isSafePath(f.path)).map((f) => f.path);
        if (bad.length) return text(`쓸 수 없는 경로: ${bad.join(', ')} (상대 경로, 영문·숫자·_-./ 만, .. 금지)`, undefined, true);
        const existing = await store.files(caller.userId, p.id);
        const merged = new Map(existing.map((f) => [f.path, f.content]));
        for (const f of a.files) merged.set(f.path, f.content);
        const total = [...merged.values()].reduce((n, c) => n + c.length, 0);
        if (total > LIMITS.projectChars) return text(`프로젝트 전체가 너무 커요(${total}자 > ${LIMITS.projectChars}자).`, undefined, true);

        for (const f of a.files) await store.writeFile(caller.userId, p.id, f.path, f.content, who.name);
        const after = await store.files(caller.userId, p.id);
        const written = after.filter((f) => a.files.some((x) => x.path === f.path));
        const kind = p.kind === 'unknown' || p.kind === 'answer' ? (merged.has('index.html') ? 'website' : 'code') : p.kind;
        if (kind !== p.kind) await store.update(p.id, { kind });
        await store.update(p.id, { status: 'done', phase: '', error: null });
        await store.addMessage(caller.userId, p.id, {
          authorKind: 'agent', authorName: who.name, authorRole: who.role, model, kind: 'files', content: a.summary,
          data: { files: written.map((f) => ({ path: f.path, chars: f.content.length, version: f.version })) },
        });
        const check = checkFiles(after.map((f) => ({ path: f.path, content: f.content })), kind);
        await store.addMessage(caller.userId, p.id, {
          authorKind: 'system', kind: 'status',
          content: check.ok ? `자동 점검 통과 (${after.length}개 파일)` : `자동 점검에서 문제 ${check.problems.length}개: ${check.problems.slice(0, 5).join(' / ')}`,
          data: { ok: check.ok, problems: check.problems },
        });
        const token = await store.previewToken(caller.userId, p.id);
        const preview = token && after.some((f) => f.path === 'index.html') ? ctx.previewUrl(token) : null;
        const lines = [
          `저장했어요: ${written.map((f) => `${f.path}(v${f.version})`).join(', ')}`,
          check.ok ? '자동 점검: 통과' : `자동 점검 문제:\n${check.problems.map((x) => `- ${x}`).join('\n')}`,
          ...(check.notes.length ? [`참고: ${check.notes.join(' / ')}`] : []),
          ...(preview ? [`미리보기: ${preview}`] : []),
          '사용자의 iPhone "AI 팀" 앱 채널에도 기록됐어요.',
        ];
        return text(lines.join('\n'), { saved: written.map((f) => f.path), checksPassed: check.ok, problems: check.problems, preview });
      }
      case 'post_message': {
        const a = input as z.infer<typeof schemas.post_message>;
        const p = await projectOr(a.project_id);
        await store.addMessage(caller.userId, p.id, {
          authorKind: 'agent', authorName: who.name, authorRole: who.role, model, kind: a.kind, content: a.content,
          ...(a.kind === 'review' ? { data: { approved: a.approved ?? false, issues: a.issues ?? [] } } : {}),
        });
        return text('채널에 남겼어요.');
      }
    }
  } catch (e) {
    if (e instanceof ToolFail) return text(e.message, undefined, true);
    throw e;
  }
  return text('처리하지 못했어요', undefined, true);
}

class ToolFail extends Error {}
