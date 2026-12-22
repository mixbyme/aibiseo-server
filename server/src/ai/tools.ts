import { z } from 'zod';
import type { ToolDef } from './types.js';

/**
 * 앱 화면에 띄울 "확인 카드". AI 는 카드를 제안만 하고, 실제 실행(전화 연결, 메시지 앱 열기,
 * 캘린더 저장)은 아이폰에서 사용자가 버튼을 눌러야 일어난다.
 */
export type AssistantAction =
  | { kind: 'call'; contact: string; phone?: string; place?: string }
  | { kind: 'ai_call'; contact: string; goal: string; phone?: string; place?: string }
  | { kind: 'message'; contact: string; body: string; phone?: string }
  | { kind: 'event'; title: string; start: string; end?: string; location?: string }
  | { kind: 'reminder'; title: string; due?: string }
  | { kind: 'shop'; store: 'coupang'; items: ShopItem[] }
  | { kind: 'app'; appId: string; name: string; icon: string; edit: boolean }
  | { kind: 'app_update'; title: string; request: string }
  | { kind: 'email'; to: string; subject: string; body: string; replyToId?: string }
  | { kind: 'gmail_archive'; title: string; ids: string[] }
  | { kind: 'gcal_event'; title: string; start: string; end?: string; location?: string }
  | { kind: 'open_service'; service: LinkService; title: string; query?: string; steps?: string[] }
  | { kind: 'phone_task'; command: string; title: string }
  | { kind: 'document'; title: string; content: string }
  | { kind: 'image'; title: string; prompt: string; url: string };

/** 외부 연결 API 가 없어 "앱·웹 화면 바로 열기"로 연결하는 서비스 */
export const LINK_SERVICES = {
  naver: { name: '네이버', what: '검색·지도·예약·쇼핑(네이버 검색 결과로 연다)', search: true },
  gov24: { name: '정부24', what: '민원·서류 발급·보조금 찾기(정부24 검색으로 연다)', search: true },
  catchtable: { name: '캐치테이블', what: '식당 찾기·예약·웨이팅(캐치테이블 검색으로 연다)', search: true },
  yogiyo: { name: '요기요', what: '배달 주문(요기요를 연다. 주문·결제는 사용자가 직접)', search: false },
  tworld: { name: 'SKT T월드', what: '요금제·부가서비스·사용량 확인(T월드를 연다)', search: false },
  koreanair: { name: '대한항공', what: '항공권 예매·마일리지(대한항공을 연다)', search: false },
  samsungfire: { name: '삼성화재', what: '실비 보험금 청구·보험 관리(삼성화재를 연다)', search: false },
} as const;
export type LinkService = keyof typeof LINK_SERVICES;
export const LINK_SERVICE_IDS = Object.keys(LINK_SERVICES) as LinkService[];

/** 연결한 서비스만 고를 수 있는 "바로 열기" 도구 */
export function openServiceTool(services: LinkService[]): ToolDef {
  return {
    name: 'open_service',
    description:
      `사용자가 연결한 앱(${services.map((s) => `${s}=${LINK_SERVICES[s].name}: ${LINK_SERVICES[s].what}`).join(' / ')})에서 할 일을 부탁하면, ` +
      '그 앱·웹의 해당 화면을 바로 여는 카드를 띄운다. 이 앱들은 외부에서 대신 로그인·주문·결제·신청할 수 있는 방법을 열어 두지 않았다. ' +
      '그래서 query 에 검색어(검색되는 서비스만)를 넣고, steps 에 사용자가 그 앱에서 할 순서를 2~4줄로 적는다. 대신 했다고 말하지 않는다. ' +
      '식당 예약처럼 전화로 할 수 있는 일은 AI 대신 전화(propose_ai_call)도 함께 제안할 수 있다.',
    inputSchema: {
      type: 'object',
      properties: {
        service: { type: 'string', enum: services },
        title: { type: 'string', description: '카드 제목(예: "강남역 스시 오마카세 찾기")' },
        query: { type: 'string', description: '검색어(네이버·정부24·캐치테이블)' },
        steps: { type: 'array', items: { type: 'string' }, description: '그 앱에서 할 순서 2~4줄' },
      },
      required: ['service', 'title'],
    },
    run: async (input) => {
      const p = z
        .object({
          service: z.enum(services as [LinkService, ...LinkService[]]),
          title: z.string().trim().min(1).max(60),
          query: z.string().trim().max(80).optional(),
          steps: z.array(z.string().trim().min(1).max(80)).max(5).optional(),
        })
        .safeParse(input);
      if (!p.success) return invalid(p.error);
      const svc = LINK_SERVICES[p.data.service];
      return {
        result: `${svc.name} 바로 열기 카드를 보여 줬다. 사용자가 카드를 눌러 ${svc.name}에서 직접 마무리한다. 대신 예약·주문·신청했다고 말하지 않는다.`,
        action: {
          kind: 'open_service',
          service: p.data.service,
          title: p.data.title,
          ...(p.data.query && svc.search ? { query: p.data.query } : {}),
          ...(p.data.steps?.length ? { steps: p.data.steps } : {}),
        },
      };
    },
  };
}

export interface ShopItem {
  name: string;
  query: string;
  quantity?: number;
  note?: string;
}

const DATE_OR_DATETIME = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/;
const PHONE = /^[0-9+\-() ]{3,20}$/;

const CallInput = z.object({
  contact: z.string().trim().min(1).max(40),
  phone_number: z.string().trim().regex(PHONE).optional(),
  place_query: z.string().trim().min(1).max(60).optional(),
});
const AiCallInput = z.object({
  contact: z.string().trim().min(1).max(40),
  goal: z.string().trim().min(2).max(800),
  phone_number: z.string().trim().regex(PHONE).optional(),
  place_query: z.string().trim().min(1).max(60).optional(),
});
const MessageInput = z.object({
  contact: z.string().trim().min(1).max(40),
  body: z.string().trim().min(1).max(500),
  phone_number: z.string().trim().regex(PHONE).optional(),
});
const EventInput = z.object({
  title: z.string().trim().min(1).max(100),
  start: z.string().regex(DATE_OR_DATETIME),
  end: z.string().regex(DATE_OR_DATETIME).optional(),
  location: z.string().trim().max(100).optional(),
});
const ReminderInput = z.object({
  title: z.string().trim().min(1).max(100),
  due: z.string().regex(DATE_OR_DATETIME).optional(),
});

const ShopInput = z.object({
  items: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(60),
        query: z.string().trim().min(1).max(80),
        quantity: z.number().int().min(1).max(99).optional(),
        note: z.string().trim().max(120).optional(),
      }),
    )
    .min(1)
    .max(5),
});

const NOT_DONE = '아직 실행되지 않았다. 사용자가 카드에서 확인하고 버튼을 눌러야 실행된다. 이미 했다고 말하지 말고, 카드를 확인해 달라고 짧게 말한다.';

function invalid(err: z.ZodError): { result: string; isError: true } {
  return { result: `입력이 올바르지 않다: ${err.issues.map((i) => `${i.path.join('.')} ${i.message}`).join(', ')}`, isError: true };
}

/** 쿠팡이 연결된 사용자에게만 주는 도구. 쿠팡은 외부 앱의 주문·결제 API 를 열어 두지 않아서,
 *  AI 는 살 물건을 고르고 앱이 쿠팡에서 그 상품 검색을 열어 준다. 결제는 사용자가 쿠팡에서 직접 한다. */
export const SHOP_TOOL: ToolDef = {
  name: 'propose_purchase',
  description:
    '사용자가 물건을 사 달라거나 주문·구매·장보기를 부탁할 때 사용한다(쿠팡). 살 물건마다 name(짧은 이름), query(쿠팡 검색어: 브랜드·용량·개수까지 구체적으로, 예: "삼다수 2L 12개"), ' +
    'quantity(개수), note(고른 이유나 확인할 점 한 줄)를 넣는다. 최대 5개. 무엇을 살지 애매하면(종류·용량·예산) 도구를 부르기 전에 짧게 되묻는다. ' +
    '앱이 쿠팡에서 상품을 열어 주고, 결제는 사용자가 쿠팡에서 직접 한다.',
  inputSchema: {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            query: { type: 'string', description: '쿠팡 검색어(구체적으로)' },
            quantity: { type: 'integer' },
            note: { type: 'string' },
          },
          required: ['name', 'query'],
        },
      },
    },
    required: ['items'],
  },
  run: async (input) => {
    const p = ShopInput.safeParse(input);
    if (!p.success) return invalid(p.error);
    return {
      result: `쿠팡 장보기 카드(${p.data.items.map((i) => i.name).join(', ')})를 보여 줬다. 아직 주문되지 않았다. 사용자가 카드에서 쿠팡을 열어 상품을 고르고 직접 결제한다. 샀다고 말하지 말고, 카드에서 쿠팡으로 열어 결제해 달라고 짧게 말한다.`,
      action: { kind: 'shop', store: 'coupang', items: p.data.items },
    };
  },
};

/** 폰 조작: 여러 단계의 휴대폰 작업을 기기에서 단계별로 승인·실행·확인하는 카드 */
export const PHONE_TASK_TOOL: ToolDef = {
  name: 'phone_task',
  description:
    '사용자가 휴대폰에서 앱을 열거나 조작해 달라고 할 때 쓴다: 카카오톡으로 메시지 보내기, 카카오맵에서 장소 찾기·지도 표시·길찾기·위치 공유, ' +
    '앱 실행(유튜브·쿠팡·토스 등), 웹사이트 열기, 메모 남기기, 사진·파일 골라 공유하기, 여러 단계가 이어지는 폰 작업(예: "강남역 2번 출구 찾아서 위치 공유해 줘"). ' +
    'command 에 사용자가 원하는 일을 한 문장으로 그대로 담는다(필요하면 앞 대화의 받는 사람·내용을 채워서). ' +
    '앱이 그 일을 단계로 나눠 보여 주고, 보내기·공유 같은 단계는 사용자가 승인해야 실행된다. 대신 보냈다·공유했다고 말하지 않는다. ' +
    '단순 전화·문자·일정·미리알림 하나만이면 기존 도구(propose_call, propose_message, propose_event, propose_reminder)를 쓴다.',
  inputSchema: {
    type: 'object',
    properties: {
      command: { type: 'string', description: '폰에서 할 일(예: "카카오톡으로 민수에게 회의 10분 늦는다고 보내기")' },
      title: { type: 'string', description: '카드 제목(짧게)' },
    },
    required: ['command', 'title'],
  },
  run: async (input) => {
    const p = z.object({ command: z.string().trim().min(2).max(500), title: z.string().trim().min(1).max(40) }).safeParse(input);
    if (!p.success) return invalid(p.error);
    return {
      result: '폰 조작 카드를 보여 줬다. 앱이 단계별로 나눠 보여 주고, 보내기·공유는 사용자가 승인해야 실행된다. 아직 실행하지 않았으니 "카드에서 단계를 확인해 주세요" 정도로 짧게 말한다.',
      action: { kind: 'phone_task', command: p.data.command, title: p.data.title },
      reply: '네, 바로 할게요.',
    };
  },
};

export const ASSISTANT_TOOLS: ToolDef[] = [
  {
    name: 'propose_call',
    description:
      '사용자가 "내가 통화할게", "연결해 줘", "전화 앱으로 걸어 줘"처럼 본인이 직접 통화하겠다고 분명히 말할 때만 사용한다(예: "엄마한테 전화 연결해 줘", "내가 얘기할게 010-1234-5678 걸어 줘"). ' +
      '앱이 바로 아이폰 전화를 연결한다. 연락처에 있는 사람이면 contact 에 이름·호칭을, ' +
      '사용자가 번호를 말했으면 phone_number 에, 가게·병원·회사처럼 연락처에 없을 곳이면 place_query 에 지도 검색어(예: "강남역 스타벅스")를 넣는다. ' +
      '그냥 "○○에 전화해 줘/전화해서 ~해 줘"라고 하면 이 도구가 아니라 propose_ai_call 을 쓴다(기본은 AI 가 대신 통화).',
    inputSchema: {
      type: 'object',
      properties: {
        contact: { type: 'string', description: '화면에 보여 줄 상대 이름(연락처 이름, 호칭, 가게 이름)' },
        phone_number: { type: 'string', description: '사용자가 직접 말한 전화번호 (선택)' },
        place_query: { type: 'string', description: '연락처에 없는 가게·기관이면 지도 검색어 (선택)' },
      },
      required: ['contact'],
    },
    run: async (input) => {
      const p = CallInput.safeParse(input);
      if (!p.success) return invalid(p.error);
      return {
        result: `'${p.data.contact}' 전화 연결을 시작했다. 아이폰이 통화 버튼 확인을 띄우고, 번호가 여러 개면 사용자가 고른다. 전화가 이미 연결됐다고 단정하지 말고 짧게 안내한다.`,
        action: {
          kind: 'call',
          contact: p.data.contact,
          ...(p.data.phone_number ? { phone: p.data.phone_number } : {}),
          ...(p.data.place_query ? { place: p.data.place_query } : {}),
        },
      };
    },
  },
  {
    name: 'propose_ai_call',
    description:
      '전화 요청의 기본 도구. AI 가 사용자 대신 전화해서 처리하고 끝나면 결과를 보고한다(예: "식당에 전화해서 내일 7시 4명 예약해 줘", "병원에 전화해서 진료 시간 물어봐 줘", "엄마한테 전화해서 오늘 늦는다고 전해 줘"). ' +
      '서버의 AI 가 실제로 전화를 걸어 상대와 한국어로 대화하고 결과를 보고한다. 사용자가 카드에서 확인 버튼을 눌러야 전화가 걸린다. ' +
      'goal 에는 상대에게 전할 목적과 필요한 조건(날짜·시간·인원·이름 등 사용자가 말한 사실만)을 구체적으로 쓴다. 모르는 조건은 지어내지 말고 먼저 사용자에게 묻는다. ' +
      '번호는 phone_number(사용자가 말한 번호) 또는 place_query(지도 검색어) 또는 contact(연락처 이름)로 찾는다. ' +
      '긴급 신고(112·119 등), 장난·괴롭힘·영업 전화, 다른 사람인 척하기, 결제·인증번호 전달은 하지 않는다.',
    inputSchema: {
      type: 'object',
      properties: {
        contact: { type: 'string', description: '전화할 상대 이름(가게·기관·사람)' },
        goal: { type: 'string', description: '통화 목적과 조건. 예: "내일(12월 20일) 저녁 7시 4명 예약. 예약자 이름 이용호."' },
        phone_number: { type: 'string', description: '사용자가 말한 번호 (선택)' },
        place_query: { type: 'string', description: '지도 검색어 (선택)' },
      },
      required: ['contact', 'goal'],
    },
    run: async (input) => {
      const p = AiCallInput.safeParse(input);
      if (!p.success) return invalid(p.error);
      return {
        result: `'${p.data.contact}' AI 대신 전화 카드를 보여 줬다. ${NOT_DONE} 카드에서 번호와 부탁할 내용을 확인한 뒤 'AI 에게 전화 맡기기'를 누르면 AI 가 전화를 건다.`,
        action: {
          kind: 'ai_call',
          contact: p.data.contact,
          goal: p.data.goal,
          ...(p.data.phone_number ? { phone: p.data.phone_number } : {}),
          ...(p.data.place_query ? { place: p.data.place_query } : {}),
        },
      };
    },
  },
  {
    name: 'propose_message',
    description:
      '사용자가 누군가에게 문자(메시지)를 보내 달라고 하거나 작성해 달라고 할 때 사용한다. 단, "카카오톡"·"카톡"으로 보내라고 하면 이 도구가 아니라 phone_task 를 쓴다. ' +
      'body 는 사용자가 직접 보내는 것처럼 1인칭으로, 상대와의 관계에 맞는 자연스러운 한국어로 짧게 쓴다(예: 엄마에게는 "엄마, 나 지금 출발해!"). ' +
      '앱이 수신자와 본문을 보여 주고, 사용자가 고친 뒤 메시지 앱에서 직접 보낸다.',
    inputSchema: {
      type: 'object',
      properties: {
        contact: { type: 'string', description: '받는 사람 이름 또는 호칭' },
        body: { type: 'string', description: '보낼 문자 내용' },
        phone_number: { type: 'string', description: '사용자가 직접 말한 전화번호 (선택)' },
      },
      required: ['contact', 'body'],
    },
    run: async (input) => {
      const p = MessageInput.safeParse(input);
      if (!p.success) return invalid(p.error);
      return {
        result: `'${p.data.contact}'에게 보낼 문자 "${p.data.body}" 확인 카드를 보여 줬다. ${NOT_DONE}`,
        action: { kind: 'message', contact: p.data.contact, body: p.data.body, ...(p.data.phone_number ? { phone: p.data.phone_number } : {}) },
      };
    },
  },
  {
    name: 'propose_event',
    description:
      '사용자가 일정(약속, 회의 등)을 캘린더에 추가해 달라고 할 때 사용한다. 날짜·시간은 사용자의 현지 시각으로 ' +
      'yyyy-MM-ddTHH:mm (시간을 모르면 yyyy-MM-dd, 종일 일정) 형식으로 넣는다. 상대적인 날짜("내일", "금요일")는 오늘 날짜를 기준으로 계산한다.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        start: { type: 'string', description: 'yyyy-MM-ddTHH:mm 또는 yyyy-MM-dd' },
        end: { type: 'string', description: '끝나는 시각 (선택, 없으면 1시간)' },
        location: { type: 'string' },
      },
      required: ['title', 'start'],
    },
    run: async (input) => {
      const p = EventInput.safeParse(input);
      if (!p.success) return invalid(p.error);
      return { result: `일정 '${p.data.title}' (${p.data.start}) 확인 카드를 보여 줬다. ${NOT_DONE}`, action: { kind: 'event', ...p.data } };
    },
  },
  {
    name: 'propose_reminder',
    description:
      '사용자가 할 일이나 "~하라고 알려줘" 같은 미리 알림을 요청할 때 사용한다. due 는 알릴 시각(yyyy-MM-ddTHH:mm), 모르면 생략한다.',
    inputSchema: {
      type: 'object',
      properties: { title: { type: 'string' }, due: { type: 'string', description: 'yyyy-MM-ddTHH:mm (선택)' } },
      required: ['title'],
    },
    run: async (input) => {
      const p = ReminderInput.safeParse(input);
      if (!p.success) return invalid(p.error);
      return { result: `미리 알림 '${p.data.title}' 확인 카드를 보여 줬다. ${NOT_DONE}`, action: { kind: 'reminder', ...p.data } };
    },
  },
];
