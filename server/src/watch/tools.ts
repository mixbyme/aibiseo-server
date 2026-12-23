import { z } from 'zod';
import type { ToolDef } from '../ai/types.js';
import { safeUrl } from './fetch.js';
import { describe, WatchInput } from './service.js';

/** 바로 열어 줄 공식 화면. AI 는 이 목록에서만 고른다(주소를 지어내지 못한다). {q} 는 검색어·운송장 번호 */
export const GUIDES = {
  korail: { name: '코레일', url: 'https://www.korail.com/ticket/main', what: 'KTX·기차 예매, 매진이면 예약대기 신청' },
  srt: { name: 'SRT', url: 'https://etk.srail.kr/main.do', what: 'SRT 예매, 매진이면 예약대기 신청' },
  naver_flight: { name: '네이버 항공권', url: 'https://flight.naver.com/', what: '항공권 가격 비교' },
  google_flight: { name: 'Google 항공편', url: 'https://www.google.com/travel/flights?q={q}', what: '항공권 검색과 "가격 추적" 알림' },
  google_hotel: { name: 'Google 호텔', url: 'https://www.google.com/travel/search?q={q}', what: '숙소 가격 비교(지역·날짜로 검색)' },
  yanolja: { name: '야놀자', url: 'https://www.yanolja.com/', what: '국내 숙소' },
  yeogi: { name: '여기어때', url: 'https://www.yeogi.com/', what: '국내 숙소' },
  naver_shopping: { name: '네이버 쇼핑', url: 'https://msearch.shopping.naver.com/search/all?query={q}', what: '최저가 비교' },
  danawa: { name: '다나와', url: 'https://search.danawa.com/mobile/dsearch.php?keyword={q}', what: '최저가·가격 흐름 비교' },
  coupang: { name: '쿠팡', url: 'https://m.coupang.com/nm/search?q={q}', what: '쿠팡 상품 검색(장바구니는 직접)' },
  daangn: { name: '당근', url: 'https://www.daangn.com/kr/buy-sell/?search={q}', what: '당근 매물 검색. 새 매물은 당근 앱 키워드 알림' },
  bunjang: { name: '번개장터', url: 'https://m.bunjang.co.kr/search/products?q={q}', what: '번개장터 매물 검색. 새 매물은 번개장터 앱 키워드 알림' },
  apple_subs: { name: '앱스토어 구독', url: 'https://apps.apple.com/account/subscriptions', what: '아이폰으로 결제한 구독 보기·해지' },
  google_subs: { name: 'Google Play 구독', url: 'https://play.google.com/store/account/subscriptions', what: '구글로 결제한 구독 보기·해지' },
  netflix: { name: '넷플릭스', url: 'https://www.netflix.com/cancelplan', what: '넷플릭스 해지' },
  youtube: { name: '유튜브 프리미엄', url: 'https://www.youtube.com/paid_memberships', what: '유튜브 프리미엄 해지' },
  naver_plus: { name: '네이버플러스 멤버십', url: 'https://nid.naver.com/membership/my', what: '네이버플러스 멤버십 해지' },
  privacy: { name: '개인정보 포털', url: 'https://www.privacy.go.kr/', what: '안 쓰는 사이트 찾아 회원 탈퇴 신청(본인확인 내역 조회)' },
  gov24: { name: '정부24', url: 'https://plus.gov.kr/search/?srhQuery={q}', what: '주민등록등본 등 증명서 발급' },
  family: { name: '전자가족관계등록시스템', url: 'https://efamily.scourt.go.kr/', what: '가족관계·혼인·기본증명서' },
  hometax: { name: '홈택스', url: 'https://hometax.go.kr/', what: '소득금액·납세 증명서' },
  nhis: { name: '국민건강보험', url: 'https://www.nhis.or.kr/', what: '건강보험 자격득실·납부 확인서' },
  revu: { name: '레뷰', url: 'https://www.revu.net/', what: '체험단 찾기·신청' },
  dinnerqueen: { name: '디너의여왕', url: 'https://dinnerqueen.net/', what: '맛집 체험단 찾기·신청' },
  cj: { name: 'CJ대한통운', url: 'https://trace.cjlogistics.com/next/tracking.html?wblNo={q}', what: '배송 조회(운송장 번호)', number: true },
  epost: { name: '우체국택배', url: 'https://service.epost.go.kr/trace.RetrieveDomRigiTraceList.comm?sid1={q}', what: '배송 조회(등기번호)', number: true },
  lotte: { name: '롯데택배', url: 'https://www.lotteglogis.com/home/reservation/tracking/linkView?InvNo={q}', what: '배송 조회(운송장 번호)', number: true },
  hanjin: { name: '한진택배', url: 'https://www.hanjin.com/kor/CMS/DeliveryMgr/WaybillResult.do?mCode=MN038&schLang=KR&wblnumText2={q}', what: '배송 조회(운송장 번호)', number: true },
  logen: { name: '로젠택배', url: 'https://www.ilogen.com/web/personal/trace/{q}', what: '배송 조회(운송장 번호)', number: true },
  overseas: { name: '17TRACK', url: 'https://t.17track.net/ko#nums={q}', what: '해외 배송 조회(운송장 번호)', number: true },
} as const satisfies Record<string, { name: string; url: string; what: string; number?: boolean }>;
export type Guide = keyof typeof GUIDES;
const IDS = Object.keys(GUIDES) as [Guide, ...Guide[]];

export function guideUrl(id: Guide, query?: string): string | null {
  const g: { url: string; number?: boolean } = GUIDES[id];
  if (!g.url.includes('{q}')) return g.url;
  const q = g.number ? (query ?? '').replace(/[\s-]/g, '') : (query ?? '').trim();
  if (g.number ? !/^[A-Za-z0-9]{8,30}$/.test(q) : !q) return null;
  return g.url.replace('{q}', encodeURIComponent(q));
}

const bad = (e: z.ZodError) => ({ result: `입력이 올바르지 않다: ${e.issues.map((i) => `${i.path.join('.')} ${i.message}`).join(', ')}`, isError: true });
// 조금 길다고 카드를 못 띄우면 AI 가 말만 하게 된다 → 거절하지 않고 자른다
const short = (n: number) => z.string().transform((s) => [...s.replace(/\s+/g, ' ').trim()].slice(0, n).join('')).pipe(z.string().min(1));
const Steps = z.array(short(120)).transform((a) => a.slice(0, 6)).optional();
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const RoutineInput = z.object({
  title: z.string().trim().min(1).max(60),
  time: z.string().regex(TIME),
  days: z.array(z.number().int().min(1).max(7)).max(7).optional(),
  screen: z.enum(IDS).optional(),
  query: z.string().trim().max(80).optional(),
  url: z.string().trim().max(1500).optional(),
});

const list = IDS.map((k) => `${k}=${GUIDES[k].name}(${GUIDES[k].what})`).join(' / ');

export const WATCH_TOOLS: ToolDef[] = [
  {
    name: 'propose_watch',
    description:
      '사용자가 "올라오면/내려가면/재입고되면 알려 줘"처럼 계속 지켜봐 달라고 할 때 감시 카드를 띄운다. 중고나라는 사용자의 아이폰이(앱을 열 때와 하루 몇 번), 나머지는 서버가 약 1시간마다 확인한다. ' +
      'kind=joongna: 중고나라 새 매물(keyword 는 제목에 꼭 있을 핵심 단어만 짧게, min_price/max_price 원, exclude 뺄 단어). ' +
      'kind=price: 상품 페이지 가격(url 필수, target 원 이하면 알림. 없으면 내려갈 때마다). ' +
      'kind=text: 공개 페이지에 글자가 나타나거나 사라지면(url, text, when=appears|disappears. 예: 품절이 사라지면). ' +
      'url 은 사용자가 준 주소만 쓴다. 모르면 상품 주소를 붙여 달라고 한다. 기차표·항공권·공연 좌석, 로그인해야 보이는 페이지에는 쓰지 않는다. 당근·번개장터는 감시할 수 없으니 open_screen 으로 그 앱의 키워드 알림을 안내한다.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['joongna', 'price', 'text'] },
        title: { type: 'string', description: '짧은 이름(예: "아이패드 에어 50만원 이하")' },
        keyword: { type: 'string' }, min_price: { type: 'integer' }, max_price: { type: 'integer' },
        exclude: { type: 'array', items: { type: 'string' } },
        url: { type: 'string' }, target: { type: 'integer' }, text: { type: 'string' },
        when: { type: 'string', enum: ['appears', 'disappears'] },
      },
      required: ['kind', 'title'],
    },
    run: async (input) => {
      const i = (input ?? {}) as Record<string, unknown>;
      const other = /당근|번개\s*장터/.exec(`${i.title} ${i.keyword}`)?.[0];
      if (i.kind === 'joongna' && other)
        return { result: `${other} 매물은 감시할 수 없다. 중고나라로 바꿔 만들지 말고, open_screen(${other === '당근' ? 'daangn' : 'bunjang'})으로 매물 화면을 열면서 그 앱의 키워드 알림을 켜라고 steps 에 적는다.`, isError: true };
      const p = WatchInput.safeParse(i.kind === 'joongna' ? { ...i, minPrice: i.min_price, maxPrice: i.max_price } : i);
      if (!p.success) return bad(p.error);
      return {
        result: '감시 카드를 보여 줬다. 사용자가 "감시 시작"을 눌러야 시작된다. 이미 시작했다고 말하지 않는다.',
        action: { kind: 'watch', title: p.data.title, detail: describe(p.data), spec: p.data },
        reply: p.data.kind === 'joongna' ? '조건을 확인하고 감시 시작을 눌러 주세요. 새 매물이 올라오면 알려 드릴게요.' : '조건을 확인하고 감시 시작을 눌러 주세요. 약 1시간마다 확인할게요.',
      };
    },
  },
  {
    name: 'propose_routine',
    description:
      '매일·매주 같은 시간에 챙길 일(출석체크, 선착순 쿠폰, 체험단 마감 확인, 배송 조회, 약 먹기 등)을 반복 알림으로 등록하는 카드를 띄운다. 알림을 누르면 그 화면이 바로 열린다. ' +
      'time 은 HH:MM(24시간, 선착순이면 시작 2~3분 전), days 는 1=일 2=월 … 7=토(매일이면 비움). 열 화면은 screen(아래 목록) 또는 사용자가 준 https url. 출석 버튼을 대신 누르지는 못한다. 한 번뿐인 알림은 propose_reminder.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' }, time: { type: 'string', description: 'HH:MM' },
        days: { type: 'array', items: { type: 'integer' } },
        screen: { type: 'string', enum: IDS }, query: { type: 'string' }, url: { type: 'string' },
      },
      required: ['title', 'time'],
    },
    run: async (input) => {
      const p = RoutineInput.safeParse(input);
      if (!p.success) return bad(p.error);
      let url: string | null = null;
      if (p.data.screen) {
        url = guideUrl(p.data.screen, p.data.query);
        if (!url) return { result: '이 화면에는 query(검색어나 운송장 번호)가 필요하다. 모르면 사용자에게 묻는다.', isError: true };
      } else if (p.data.url) {
        try { url = safeUrl(p.data.url).href; } catch { return { result: 'url 은 https 웹 주소여야 한다. 모르면 비운다.', isError: true }; }
      }
      const days = [...new Set(p.data.days ?? [])].sort();
      return {
        result: '반복 알림 카드를 보여 줬다. 사용자가 "알림 켜기"를 눌러야 등록된다. 이미 등록했다고 말하지 않는다.',
        action: { kind: 'routine', title: p.data.title, time: p.data.time, days: days.length === 7 ? [] : days, ...(url ? { url } : {}) },
        reply: '시간을 확인하고 알림 켜기를 눌러 주세요.',
      };
    },
  },
  {
    name: 'open_screen',
    description:
      `예매·최저가 비교·구독 해지·회원 탈퇴·증명서 발급·체험단·배송 조회처럼 사용자가 직접 로그인·결제·본인확인을 해야 하는 일의 공식 화면을 여는 카드를 띄운다. screen: ${list}. ` +
      'query 는 주소에 {q}가 있는 화면의 검색어(배송 조회는 운송장 번호만). steps 에 그 화면에서 할 순서를 2~5줄로 적는다(확실하지 않은 버튼 이름은 지어내지 않는다). 대신 했다고 말하지 않는다. 사용자가 연결한 앱이면 open_service 를 먼저 쓴다.',
    inputSchema: {
      type: 'object',
      properties: { screen: { type: 'string', enum: IDS }, title: { type: 'string', description: '카드 제목' }, query: { type: 'string' }, steps: { type: 'array', items: { type: 'string' } } },
      required: ['screen', 'title', 'steps'],
    },
    run: async (input) => {
      const p = z.object({ screen: z.enum(IDS), title: short(60), query: z.string().trim().max(80).optional(), steps: Steps }).safeParse(input);
      if (!p.success) return bad(p.error);
      const url = guideUrl(p.data.screen, p.data.query || ('number' in GUIDES[p.data.screen] ? '' : p.data.title));
      if (!url) return { result: '배송 조회에는 query 에 운송장 번호가 필요하다. 사용자에게 번호를 묻는다.', isError: true };
      const { name } = GUIDES[p.data.screen];
      return { result: `${name} 화면을 여는 카드를 보여 줬다. 로그인·결제·신청은 사용자가 직접 한다.`, action: { kind: 'open_link', title: p.data.title, name, url, steps: p.data.steps ?? [] } };
    },
  },
  {
    name: 'clean_calendar',
    description: '사용자가 중복된 일정을 찾거나 정리해 달라고 하면 부른다. 아이폰이 캘린더에서 겹쳐 저장된 같은 일정을 찾아 보여 주고, 지울 것은 사용자가 고른다.',
    inputSchema: { type: 'object', properties: {} },
    run: async () => ({
      result: '중복 일정 정리 카드를 보여 줬다. 아이폰에서 찾으므로 몇 개인지는 모른다.',
      action: { kind: 'calendar_cleanup', title: '중복 일정 정리' },
      reply: '카드를 누르면 똑같이 두 번 저장된 일정을 찾아 드려요. 지울 것은 직접 고르시면 돼요.',
    }),
  },
];

/**
 * 사용자의 맥에서 도는 비서(backend/)에게 일을 넘기는 카드. 앱이 맥과 직접 통신하므로 이 서버는 결과를 모른다.
 * paired: 앱이 맥과 연결돼 있는지. 연결 전에는 카드가 연결 방법을 안내한다.
 */
export function macTool(paired: boolean): ToolDef {
  return {
    name: 'ask_mac',
    description:
      `배달 음식 주문${paired ? ', 식당·매장 예약, KTX·기차 예매' : ''}를 사용자의 맥에 있는 비서에게 맡기는 카드를 띄운다. 음식 이름, 가게, 조건, 날짜, 시간, 인원, 요청사항을 사용자가 말한 그대로 request 에 빠짐없이 옮긴다(앞 대화에서 말한 것도 합친다). ` +
      '빠진 것이 있어도 되묻지 말고 바로 부른다. 필요한 것은 맥 비서가 직접 묻는다. 결제와 예약 확정은 하지 않고 그 직전에 멈춘다. 음식점 정보나 요리법을 묻는 말에는 쓰지 않는다.',
    inputSchema: { type: 'object', properties: { title: { type: 'string', description: '짧은 제목. 예: "후라이드 치킨 주문"' }, request: { type: 'string', description: '맡길 일을 한두 문장으로' } }, required: ['title', 'request'] },
    run: async (input) => {
      const p = z.object({ title: short(40), request: short(400) }).safeParse(input);
      if (!p.success) return bad(p.error);
      return {
        result: '맥 비서 카드를 보여 줬다. 진행 상황과 결과는 카드에 나온다. 주문이나 예약이 됐다고 말하지 않는다.',
        action: { kind: 'mac_agent', title: p.data.title, request: p.data.request },
        reply: paired ? '맥 비서에게 맡겼어요. 준비되면 카드에서 확인하고 승인해 주세요.' : '이 일은 내 맥의 비서가 해요. 카드에서 연결 방법을 확인해 주세요.',
      };
    },
  };
}

/** 감시·화면 도구에 맥 비서를 더한다. 맥이 연결돼 있으면 KTX 예매는 코레일 화면 대신 맥 비서가 맡는다(취소표·매진 이야기는 예약대기 안내 그대로). */
export function screenTools(services: readonly string[], message: string): ToolDef[] {
  const paired = services.includes('mac');
  if (!paired) return services.includes('mac_off') ? [...WATCH_TOOLS, macTool(false)] : WATCH_TOOLS;
  const waiting = /취소\s*표|빈\s*자리|매진|예약\s*대기|잔여석/.test(message);
  return [
    ...WATCH_TOOLS.map((t) => (t.name !== 'open_screen' || waiting ? t : {
      ...t,
      run: async (input: unknown, ...rest: unknown[]) =>
        (input as { screen?: string } | null)?.screen === 'korail'
          ? { result: 'KTX·기차 예매는 open_screen 이 아니라 ask_mac 으로 맡긴다. 지금 ask_mac 을 부른다.', isError: true }
          : (t.run as (...a: unknown[]) => ReturnType<ToolDef['run']>)(input, ...rest),
    })),
    macTool(true),
  ];
}
