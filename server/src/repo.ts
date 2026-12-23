import type { Query } from './db.js';
import type { AssistantAction, ChatTurn } from './ai/types.js';

// 이 파일의 함수는 모두 db.asUser(...) 안에서만 부른다 → RLS 가 사용자 범위를 강제한다.

export interface ConversationRow {
  id: string;
  title: string | null;
  created_at: string;
  updated_at: string;
}

export interface MessageRow {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  model: string | null;
  actions: AssistantAction[] | null;
  created_at: string;
}

export async function listConversations(q: Query, limit = 50): Promise<ConversationRow[]> {
  return q<ConversationRow>(
    'select id, title, created_at, updated_at from public.conversations order by updated_at desc limit $1',
    [limit],
  );
}

export async function conversationExists(q: Query, id: string): Promise<boolean> {
  const rows = await q('select 1 from public.conversations where id = $1', [id]);
  return rows.length > 0;
}

export async function createConversation(q: Query, title: string | null): Promise<string> {
  const rows = await q<{ id: string }>('insert into public.conversations (title) values ($1) returning id', [title]);
  return rows[0]!.id;
}

export async function deleteConversation(q: Query, id: string): Promise<boolean> {
  const rows = await q('delete from public.conversations where id = $1 returning id', [id]);
  return rows.length > 0;
}

export async function touchConversation(q: Query, id: string): Promise<void> {
  await q('update public.conversations set updated_at = now() where id = $1', [id]);
}

export async function listMessages(q: Query, conversationId: string, limit = 200): Promise<MessageRow[]> {
  return q<MessageRow>(
    `select id, role, content, model, actions, created_at from (
       select id, role, content, model, actions, created_at from public.messages
        where conversation_id = $1 order by created_at desc limit $2
     ) m order by created_at asc`,
    [conversationId, limit],
  );
}

/** 되돌리기: 이 메시지와 그 뒤의 대화를 모두 지운다. 없는 메시지면 0. */
export async function rewindTo(q: Query, conversationId: string, messageId: string): Promise<number> {
  const rows = await q(
    `delete from public.messages where conversation_id = $1
        and created_at >= (select created_at from public.messages where id = $2 and conversation_id = $1) returning id`,
    [conversationId, messageId],
  );
  return rows.length;
}

export async function addMessage(
  q: Query,
  conversationId: string,
  role: 'user' | 'assistant',
  content: string,
  model: string | null = null,
  actions: AssistantAction[] | null = null,
): Promise<string> {
  const rows = await q<{ id: string }>(
    'insert into public.messages (conversation_id, role, content, model, actions) values ($1, $2, $3, $4, $5::jsonb) returning id',
    [conversationId, role, content, model, actions && actions.length ? JSON.stringify(actions) : null],
  );
  return rows[0]!.id;
}

/**
 * AI 에게 보낼 최근 대화. 비용을 묶기 위해 글자 수 상한 안에서 최근 것부터 채운다.
 * 첫 메시지는 반드시 user 여야 하므로 앞쪽 assistant 는 버린다.
 */
export function buildHistory(rows: MessageRow[], maxChars = 24_000): ChatTurn[] {
  const picked: ChatTurn[] = [];
  let total = 0;
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i]!;
    if (total + r.content.length > maxChars && picked.length > 0) break;
    const content = [r.content, describeActions(r.actions)].filter((x) => x.trim()).join('\n');
    if (!content) continue;
    total += content.length;
    picked.unshift({ role: r.role, content });
  }
  while (picked.length > 0 && picked[0]!.role !== 'user') picked.shift();
  // 같은 역할이 연달아 오면(중단된 답변 등) 하나로 합친다.
  const merged: ChatTurn[] = [];
  for (const t of picked) {
    const last = merged[merged.length - 1];
    if (last && last.role === t.role) last.content += '\n\n' + t.content;
    else merged.push({ ...t });
  }
  return merged;
}

/** 지난 답변에서 보여 준 카드를 AI 가 기억하도록 짧은 메모로 바꾼다. */
export function describeActions(actions: AssistantAction[] | null): string {
  if (!actions?.length) return '';
  return actions
    // 지금은 없어진 카드(예전 대화의 ai_call 등)는 빈 메모가 된다
    .map((a) => {
      switch (a.kind) {
        case 'call': return `[전화 연결: ${a.contact}]`;
        case 'message': return `[문자 확인 카드: ${a.contact} / "${a.body}"]`;
        case 'event': return `[일정 확인 카드: ${a.title} ${a.start}]`;
        case 'reminder': return `[미리 알림 확인 카드: ${a.title}${a.due ? ' ' + a.due : ''}]`;
        case 'shop': return `[쿠팡 장보기 카드: ${a.items.map((i) => i.name).join(', ')}]`;
        case 'app_update': return `[앱 업데이트 카드: ${a.title}]`;
        case 'email': return `[메일 확인 카드: ${a.to} / ${a.subject}]`;
        case 'gmail_archive': return `[메일 보관 카드: ${a.title}]`;
        case 'gcal_event': return `[구글 캘린더 일정 카드: ${a.title} ${a.start}]`;
        case 'open_service': return `[${a.service} 바로 열기 카드: ${a.title}]`;
        case 'phone_task': return `[폰 조작 카드: ${a.command}]`;
        case 'document': return `[PDF 문서 카드: ${a.title}]`;
        case 'watch': return `[감시 카드: ${a.detail}]`;
        case 'routine': return `[반복 알림 카드: ${a.title} ${a.time}]`;
        case 'open_link': return `[${a.name} 화면 열기 카드: ${a.title}]`;
        case 'mac_agent': return `[맥 비서 카드: ${a.request}]`;
        case 'calendar_cleanup': return '[중복 일정 정리 카드]';
        case 'image': return `[그림 카드: ${a.title}]`;
        case 'app': return `[${a.edit ? '기능 고치기' : '기능 만들기'} 카드: ${a.name}]`;
      }
    })
    .join(' ');
}
