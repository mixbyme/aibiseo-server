import { extractJson } from '../team/orchestrator.js';
import { CAPABILITIES, KNOWN_APPS, capability, supportFor, type Platform, type Verify } from './capabilities.js';

/** 클라이언트가 실행할 한 단계 */
export interface PlanStep {
  index: number;
  cap: string;
  name: string;
  title: string;
  params: Record<string, string>;
  approval: boolean;
  verify: Verify;
  /** 처음 상태: ready(실행 준비) 또는 unsupported(지원되지 않는 기능) */
  status: 'ready' | 'unsupported';
  reason?: string;
  alternative?: string;
}

export interface PhonePlan {
  title: string;
  reply: string;
  steps: PlanStep[];
}

interface RawPlan {
  title?: unknown;
  reply?: unknown;
  steps?: Array<{ cap?: unknown; title?: unknown; params?: unknown }>;
}

const MAX_STEPS = 8;

export function plannerPrompt(platform: Platform, now: Date): string {
  const tz = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', dateStyle: 'full', timeStyle: 'short' }).format(now);
  const caps = CAPABILITIES.map((c) => {
    const s = supportFor(c, platform);
    const params = Object.entries(c.params).map(([k, v]) => `${k}: ${v}`).join('; ');
    const out = c.outputs?.length ? ` → 결과: ${c.outputs.join(', ')}` : '';
    return `- ${c.id} (${c.name})${s.support === 'no' ? ' [이 기기에서 지원 안 됨]' : ''}: ${c.use} 입력 {${params}}${out}`;
  }).join('\n');
  const apps = KNOWN_APPS.map((a) => `${a.id}(${a.name})`).join(', ');
  return [
    '너는 스마트폰 조작 계획을 세우는 도우미다. 사용자의 명령을 아래 기능만 써서 작은 단계로 나눈다.',
    `기기: ${platform === 'ios' ? 'iPhone(iOS)' : 'Android'} · 지금: ${tz} (한국 시간)`,
    '',
    '쓸 수 있는 기능:',
    caps,
    '',
    `app.open 의 app 값: ${apps}`,
    '',
    '규칙:',
    '- 앞 단계 결과를 쓸 때는 "$번호" 또는 "$번호.필드" (번호는 1부터). 예: contacts.search 다음 sms.compose 의 to 는 "$1.phone".',
    '- 받는 사람이 이름이면 먼저 contacts.search. 장소 이름이면 먼저 place.search. "내 위치"면 location.current.',
    platform === 'ios'
      ? '- 카카오톡으로 보내 달라는 말은 kakaotalk.send_auto 한 단계(to 에 받는 사람·채팅방 이름 그대로, text 에 내용). 전화번호가 필요 없으니 contacts.search 를 하지 않는다. 문자로 보내 달라면 contacts.search 다음 sms.send_auto(to 는 "$1.phone", name 은 "$1.name"). iOS 에서 보내 달라는 문자는 sms.compose 가 아니라 반드시 sms.send_auto 를 쓴다(sms.compose 는 사용자가 직접 고쳐 쓰겠다고 할 때만).'
      : '- 카카오톡으로 보내 달라는 말은 kakaotalk.share(사용자가 카카오톡에서 방을 고르고 보냄). 전화번호가 필요 없으니 contacts.search 를 하지 말고 받는 사람 이름을 to_hint 에 그대로 쓴다. kakaotalk.send_auto·sms.send_auto 는 쓰지 않는다.',
    '- "위치를 공유"는 share.location. 카카오톡으로 공유하라면 share.location 의 message 에 그 뜻을 담고, 사용자가 공유 시트에서 카카오톡을 고른다.',
    '- 날짜는 YYYY-MM-DD, 시간은 HH:mm(24시간). "내일" 같은 말은 위의 지금 시각 기준으로 바꾼다.',
    '- 위 목록으로 할 수 없는 일이면 가장 가까운 지원 안 됨 기능(screen.control, notifications.read 등)을 한 단계로 넣어 이유가 보이게 한다.',
    '- 필요 없는 단계는 넣지 않는다. 최대 8단계.',
    '- title 은 12자 안팎 한국어 요약, reply 는 사용자에게 할 한두 문장(무엇을 할지, 승인이 필요한 단계가 있으면 그 점).',
    '',
    '출력은 JSON 하나만: {"title":"…","reply":"…","steps":[{"cap":"기능 id","title":"이 단계에서 하는 일(한국어, 짧게)","params":{…문자열 값…}}]}',
  ].join('\n');
}

/** 모델 출력 → 검증된 계획. 모르는 기능은 버리고, 플랫폼이 지원 안 하는 기능은 unsupported 로 둔다. */
export function toPlan(text: string, platform: Platform): PhonePlan | null {
  const raw = extractJson<RawPlan>(text);
  if (!raw || !Array.isArray(raw.steps)) return null;
  const steps: PlanStep[] = [];
  for (const s of raw.steps) {
    if (steps.length >= MAX_STEPS) break;
    const c = typeof s.cap === 'string' ? capability(s.cap) : undefined;
    if (!c) continue;
    const params: Record<string, string> = {};
    if (s.params && typeof s.params === 'object') {
      for (const [k, v] of Object.entries(s.params as Record<string, unknown>)) {
        if (v === null || v === undefined || v === '') continue;
        params[k] = String(v).slice(0, 1000);
      }
    }
    const info = supportFor(c, platform);
    const alt = c.alternative ? capability(c.alternative) : undefined;
    steps.push({
      index: steps.length + 1,
      cap: c.id,
      name: c.name,
      title: typeof s.title === 'string' && s.title.trim() ? s.title.trim().slice(0, 80) : c.name,
      params,
      approval: c.approval,
      verify: info.verify,
      status: info.support === 'yes' ? 'ready' : 'unsupported',
      ...(info.reason ? { reason: info.reason } : {}),
      ...(alt ? { alternative: `${alt.name}(${alt.id})` } : {}),
    });
  }
  if (!steps.length) return null;
  return {
    title: typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim().slice(0, 40) : steps[0]!.name,
    reply: typeof raw.reply === 'string' ? raw.reply.trim().slice(0, 400) : '',
    steps,
  };
}
