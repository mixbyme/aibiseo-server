/**
 * 폰 조작 기능 목록(iOS·Android 공통). 실제 지원 여부는 플랫폼별로 따로 적는다.
 * 여기 없는 일은 AI 가 계획에 넣을 수 없고, 'no' 인 기능은 '지원되지 않는 기능'으로 표시된다.
 * 근거: 각 OS 공식 API(URL Scheme/Intent, EventKit/Calendar Provider, Contacts, MessageUI 등)와
 *       카카오맵 공식 URL Scheme·지도 링크, 카카오톡 공유(공유 시트) 범위.
 */
export type Platform = 'ios' | 'android';
export type Support = 'yes' | 'no';
/** 결과를 어떻게 확인하나: system = OS 가 결과를 알려 줌, readback = 저장 후 다시 읽어 확인, opened = 앱/화면이 열린 것까지만, none = 확인 불가 */
export type Verify = 'system' | 'readback' | 'opened' | 'result' | 'none';

export interface PlatformInfo {
  support: Support;
  /** 실제로 쓰는 공식 기술 */
  how: string;
  verify: Verify;
  /** 지원 안 할 때 이유 */
  reason?: string;
}

export interface Capability {
  id: string;
  name: string;
  /** AI 에게 주는 설명(언제 쓰는지) */
  use: string;
  params: Record<string, string>;
  /** 다음 단계가 $N.필드 로 쓸 수 있는 결과 */
  outputs?: string[];
  permissions: string[];
  sdk: string;
  officialApi: boolean;
  /** 실행 전에 사용자 승인이 필요한가(보내기·전화·저장·공유) */
  approval: boolean;
  /** 대체 기능 id(지원 안 될 때 제안) */
  alternative?: string;
  ios: PlatformInfo;
  android: PlatformInfo;
}

export const CAPABILITIES: Capability[] = [
  {
    id: 'contacts.search',
    name: '연락처 찾기',
    use: '이름으로 연락처의 전화번호를 찾는다. 전화·문자 전에 받는 사람이 이름일 때 먼저 쓴다.',
    params: { name: '찾을 이름(예: 엄마, 김민수)' },
    outputs: ['name', 'phone'],
    permissions: ['연락처'],
    sdk: 'iOS Contacts / Android ContactsContract',
    officialApi: true,
    approval: false,
    ios: { support: 'yes', how: 'Contacts 프레임워크(기기 안에서만 검색)', verify: 'result' },
    android: { support: 'yes', how: 'Contacts Provider(READ_CONTACTS)', verify: 'result' },
  },
  {
    id: 'phone.dial',
    name: '전화 걸기',
    use: '전화번호로 전화를 건다(사용자 승인 후 OS 전화 화면).',
    params: { number: '전화번호 또는 $N.phone' , name: '받는 사람 이름(선택)' },
    permissions: [],
    sdk: 'tel: URL / Intent.ACTION_DIAL',
    officialApi: true,
    approval: true,
    ios: { support: 'yes', how: 'tel: URL + CallKit CXCallObserver 로 발신 시작 확인', verify: 'system' },
    android: { support: 'yes', how: 'ACTION_DIAL(번호가 입력된 다이얼 화면, 통화 버튼은 사용자가 누름)', verify: 'opened' },
  },
  {
    id: 'sms.compose',
    name: '문자 보내기',
    use: '문자 작성 화면에 받는 사람과 내용을 채운다. 보내기는 사용자가 누른다.',
    params: { to: '전화번호 또는 $N.phone', name: '받는 사람 이름(선택)', body: '보낼 내용' },
    permissions: [],
    sdk: 'MessageUI / Intent.ACTION_SENDTO(smsto:)',
    officialApi: true,
    approval: true,
    ios: { support: 'yes', how: 'MFMessageComposeViewController(보냄/취소 결과를 OS 가 알려 줌)', verify: 'system' },
    android: { support: 'yes', how: 'ACTION_SENDTO smsto:(문자 앱이 보냄 여부를 알려 주지 않음)', verify: 'opened' },
  },
  {
    id: 'calendar.add',
    name: '캘린더 일정 등록',
    use: '캘린더에 일정을 저장한다.',
    params: { title: '제목', date: 'YYYY-MM-DD', time: 'HH:mm(선택, 없으면 종일)', duration_minutes: '분(선택, 기본 60)', location: '장소(선택)' },
    permissions: ['캘린더'],
    sdk: 'EventKit / CalendarContract',
    officialApi: true,
    approval: true,
    ios: { support: 'yes', how: 'EventKit 저장 후 다시 읽어 확인', verify: 'readback' },
    android: { support: 'yes', how: 'Calendar Provider 저장 후 다시 읽어 확인(WRITE_CALENDAR)', verify: 'readback' },
  },
  {
    id: 'calendar.list',
    name: '일정 확인',
    use: '특정 날짜부터 며칠간의 일정을 읽어 보여준다.',
    params: { date: 'YYYY-MM-DD(선택, 기본 오늘)', days: '일수(선택, 기본 1)' },
    permissions: ['캘린더'],
    sdk: 'EventKit / CalendarContract',
    officialApi: true,
    approval: false,
    ios: { support: 'yes', how: 'EventKit 조회', verify: 'result' },
    android: { support: 'yes', how: 'Calendar Provider 조회(READ_CALENDAR)', verify: 'result' },
  },
  {
    id: 'reminder.add',
    name: '미리알림(할 일) 추가',
    use: '할 일을 미리알림에 추가한다.',
    params: { title: '할 일', date: 'YYYY-MM-DD(선택)', time: 'HH:mm(선택)' },
    permissions: ['미리알림'],
    sdk: 'EventKit',
    officialApi: true,
    approval: true,
    alternative: 'calendar.add',
    ios: { support: 'yes', how: 'EventKit 미리알림 저장 후 다시 읽어 확인', verify: 'readback' },
    android: { support: 'no', how: '-', verify: 'none', reason: 'Android 에는 모든 기기에 공통인 공식 할 일(미리알림) 저장 API 가 없어요. 캘린더 일정으로 대신할 수 있어요.' },
  },
  {
    id: 'note.create',
    name: '메모 작성',
    use: '메모 내용을 메모 앱(또는 고른 앱)으로 보낸다.',
    params: { text: '메모 내용' },
    permissions: [],
    sdk: '공유 시트 / Android Sharesheet',
    officialApi: true,
    approval: true,
    ios: { support: 'yes', how: '공유 시트로 메모 앱에 저장(어느 앱에서 완료했는지 OS 가 알려 줌)', verify: 'system' },
    android: { support: 'yes', how: 'Sharesheet(ACTION_SEND, 저장 여부는 확인 불가)', verify: 'opened' },
  },
  {
    id: 'place.search',
    name: '장소·주소 찾기',
    use: '장소명/주소로 위치(좌표·주소)를 찾는다. 지도 표시·길찾기·위치 공유 전에 먼저 쓴다.',
    params: { query: '장소명 또는 주소(예: 강남역 2번 출구)', near_me: 'true 면 현재 위치 주변 우선(선택)' },
    outputs: ['name', 'address', 'lat', 'lng', 'kakao_id'],
    permissions: ['위치(주변 검색 시)'],
    sdk: '카카오 로컬 API(서버, 키 설정 시) / MapKit / Android Geocoder',
    officialApi: true,
    approval: false,
    ios: { support: 'yes', how: '카카오 로컬 API(서버) → 없으면 MapKit 검색', verify: 'result' },
    android: { support: 'yes', how: '카카오 로컬 API(서버) → 없으면 Geocoder', verify: 'result' },
  },
  {
    id: 'location.current',
    name: '현재 위치',
    use: '지금 내 위치를 구한다(길찾기 출발지, 내 위치 공유).',
    params: {},
    outputs: ['name', 'lat', 'lng', 'address'],
    permissions: ['위치'],
    sdk: 'Core Location / Location Services',
    officialApi: true,
    approval: false,
    ios: { support: 'yes', how: 'Core Location(사용 중에만)', verify: 'result' },
    android: { support: 'yes', how: 'LocationManager(ACCESS_FINE_LOCATION)', verify: 'result' },
  },
  {
    id: 'kakaomap.search',
    name: '카카오맵에서 검색',
    use: '카카오맵 앱을 열어 검색 결과를 보여준다.',
    params: { query: '검색어' },
    permissions: [],
    sdk: '카카오맵 URL Scheme(kakaomap://search)',
    officialApi: true,
    approval: false,
    ios: { support: 'yes', how: 'kakaomap://search?q=…(없으면 설치 안내·웹 지도)', verify: 'opened' },
    android: { support: 'yes', how: 'kakaomap://search?q=…(Intent.ACTION_VIEW)', verify: 'opened' },
  },
  {
    id: 'kakaomap.show',
    name: '카카오맵에 위치 표시',
    use: '찾은 위치를 카카오맵에 표시한다.',
    params: { place: '$N(place.search 또는 location.current 결과)' },
    permissions: [],
    sdk: '카카오맵 URL Scheme(kakaomap://look, kakaomap://place)',
    officialApi: true,
    approval: false,
    ios: { support: 'yes', how: 'kakaomap://place?id=(카카오 장소) 또는 kakaomap://look?p=위도,경도', verify: 'opened' },
    android: { support: 'yes', how: '같은 URL Scheme(Intent.ACTION_VIEW)', verify: 'opened' },
  },
  {
    id: 'kakaomap.route',
    name: '카카오맵 길찾기',
    use: '카카오맵 길찾기 화면을 연다.',
    params: { to: '$N(도착지)', from: '$N(출발지, 선택 — 없으면 현재 위치)', by: 'car | publictransit | foot | bicycle(기본 publictransit)' },
    permissions: [],
    sdk: '카카오맵 URL Scheme(kakaomap://route)',
    officialApi: true,
    approval: false,
    ios: { support: 'yes', how: 'kakaomap://route?sp=&ep=&by=', verify: 'opened' },
    android: { support: 'yes', how: '같은 URL Scheme', verify: 'opened' },
  },
  {
    id: 'share.location',
    name: '위치 공유',
    use: '장소 이름·주소·카카오맵 링크를 공유 시트로 보낸다(카카오톡 등 받는 앱은 사용자가 고름).',
    params: { place: '$N(장소)', message: '함께 보낼 말(선택)' },
    permissions: [],
    sdk: '공유 시트 / Android Sharesheet + 카카오맵 지도 링크(map.kakao.com/link)',
    officialApi: true,
    approval: true,
    ios: { support: 'yes', how: 'UIActivityViewController(완료 여부·고른 앱을 OS 가 알려 줌)', verify: 'system' },
    android: { support: 'yes', how: 'Sharesheet(보냄 여부는 확인 불가)', verify: 'opened' },
  },
  {
    id: 'kakaotalk.open',
    name: '카카오톡 열기',
    use: '카카오톡 앱을 연다.',
    params: {},
    permissions: [],
    sdk: 'kakaotalk:// URL Scheme / 패키지 실행',
    officialApi: true,
    approval: false,
    ios: { support: 'yes', how: 'kakaotalk://', verify: 'opened' },
    android: { support: 'yes', how: 'com.kakao.talk 실행 Intent', verify: 'opened' },
  },
  {
    id: 'kakaotalk.share',
    name: '카카오톡으로 메시지 공유',
    use: '메시지를 카카오톡 공유 화면으로 넘긴다. 받을 채팅방 선택과 보내기는 사용자가 카카오톡에서 한다.',
    params: { text: '보낼 내용', to_hint: '받을 사람(안내용, 선택)' },
    permissions: [],
    sdk: '카카오톡 공유 확장(iOS 공유 시트) / ACTION_SEND + com.kakao.talk',
    officialApi: true,
    approval: true,
    ios: { support: 'yes', how: '공유 시트에서 카카오톡 선택 → 카카오톡이 완료를 알려 줌', verify: 'system' },
    android: { support: 'yes', how: 'ACTION_SEND 를 카카오톡으로 바로 넘김(보냄 여부는 확인 불가)', verify: 'opened' },
  },
  {
    id: 'kakaotalk.send_auto',
    name: '카카오톡 바로 보내기',
    use: 'AI 가 카카오톡 채팅방에 메시지를 바로 보낸다(사용자가 승인 한 번). to 는 카카오톡 친구 이름 또는 채팅방 이름 그대로.',
    params: { to: '카카오톡 친구·채팅방 이름', text: '보낼 내용' },
    permissions: [],
    sdk: '카카오톡이 iOS 에 제공하는 공식 메시지 보내기 동작(SiriKit INSendMessageIntent) — 단축어 "AI비서 보내기"로 실행',
    officialApi: true,
    approval: true,
    alternative: 'kakaotalk.share',
    ios: { support: 'yes', how: '단축어 앱의 "카카오톡으로 메시지 보내기"(실행 시 보기 끔). 단축어가 없으면 공유 화면으로 대신함', verify: 'system' },
    android: { support: 'no', how: '-', verify: 'none', reason: '카카오톡이 안드로이드에는 다른 앱이 대신 보내는 공식 기능을 열어 두지 않았어요. 공유 화면에서 보내요.' },
  },
  {
    id: 'sms.send_auto',
    name: '문자 바로 보내기',
    use: 'AI 가 문자(아이메시지)를 바로 보낸다(사용자가 승인 한 번).',
    params: { to: '전화번호 또는 $N.phone', name: '받는 사람 이름(선택)', body: '보낼 내용' },
    permissions: [],
    sdk: 'iOS 메시지 보내기 동작 — 단축어 "AI비서 보내기"로 실행',
    officialApi: true,
    approval: true,
    alternative: 'sms.compose',
    ios: { support: 'yes', how: '단축어 앱의 "메시지 보내기"(실행 시 보기 끔). 단축어가 없으면 문자 작성 화면으로 대신함', verify: 'system' },
    android: { support: 'no', how: '-', verify: 'none', reason: '문자 직접 발송(SEND_SMS)은 Google Play 정책상 기본 문자 앱만 쓸 수 있어요. 작성 화면에서 보내요.' },
  },
  {
    id: 'app.open',
    name: '앱 실행',
    use: '설치된 앱을 연다. app 은 앱 id(아래 목록) 중 하나.',
    params: { app: '앱 id' },
    permissions: [],
    sdk: 'URL Scheme·Universal Link / Intent(패키지)',
    officialApi: true,
    approval: false,
    ios: { support: 'yes', how: '앱의 공식 URL Scheme(없으면 App Store 설치 안내)', verify: 'opened' },
    android: { support: 'yes', how: 'PackageManager 실행 Intent(없으면 Play 스토어 설치 안내)', verify: 'opened' },
  },
  {
    id: 'web.open',
    name: '웹사이트 열기',
    use: 'https 주소를 브라우저로 연다.',
    params: { url: 'https://…' },
    permissions: [],
    sdk: 'UIApplication.open / Intent.ACTION_VIEW',
    officialApi: true,
    approval: false,
    ios: { support: 'yes', how: 'Safari 로 열기', verify: 'opened' },
    android: { support: 'yes', how: '기본 브라우저로 열기', verify: 'opened' },
  },
  {
    id: 'photo.pick',
    name: '사진 고르기',
    use: '사진 보관함에서 사진을 고르게 한다(다음 단계에서 공유할 때).',
    params: {},
    outputs: ['count'],
    permissions: ['사진(선택한 것만)'],
    sdk: 'PhotosPicker / Photo Picker(ACTION_PICK_IMAGES)',
    officialApi: true,
    approval: false,
    ios: { support: 'yes', how: 'PhotosPicker(고른 사진만 앱에 전달)', verify: 'result' },
    android: { support: 'yes', how: 'Photo Picker', verify: 'result' },
  },
  {
    id: 'file.pick',
    name: '파일 고르기',
    use: '파일 앱에서 파일을 고르게 한다(다음 단계에서 공유할 때).',
    params: {},
    outputs: ['count'],
    permissions: [],
    sdk: 'fileImporter / ACTION_OPEN_DOCUMENT',
    officialApi: true,
    approval: false,
    ios: { support: 'yes', how: '파일 앱 선택기', verify: 'result' },
    android: { support: 'yes', how: '문서 선택기(SAF)', verify: 'result' },
  },
  {
    id: 'share.content',
    name: '글·사진·파일 공유',
    use: '글 또는 앞에서 고른 사진/파일을 공유 시트로 보낸다.',
    params: { text: '함께 보낼 글(선택)', attach: '$N(photo.pick/file.pick 결과, 선택)' },
    permissions: [],
    sdk: '공유 시트 / Android Sharesheet',
    officialApi: true,
    approval: true,
    ios: { support: 'yes', how: 'UIActivityViewController(완료 여부를 OS 가 알려 줌)', verify: 'system' },
    android: { support: 'yes', how: 'Sharesheet(보냄 여부 확인 불가)', verify: 'opened' },
  },
  {
    id: 'notifications.read',
    name: '다른 앱 알림 읽기',
    use: '다른 앱의 알림을 읽는 기능. 지원 안 됨 — 일정 확인은 calendar.list 를 쓴다.',
    params: {},
    permissions: [],
    sdk: '없음',
    officialApi: false,
    approval: false,
    alternative: 'calendar.list',
    ios: { support: 'no', how: '-', verify: 'none', reason: 'iOS 는 다른 앱의 알림을 읽는 API 를 제공하지 않아요.' },
    android: { support: 'no', how: '-', verify: 'none', reason: '알림 접근 권한(NotificationListener)은 민감 권한이라 이 앱의 핵심 기능이 아니면 Play 심사에서 거절돼요. 일정은 캘린더로 확인할 수 있어요.' },
  },
  {
    id: 'screen.control',
    name: '다른 앱 화면 자동 조작',
    use: '다른 앱의 화면을 읽고 대신 누르는 기능. 지원 안 됨 — 해당 앱의 공식 기능(위 목록)을 쓴다.',
    params: {},
    permissions: [],
    sdk: '없음',
    officialApi: false,
    approval: true,
    ios: { support: 'no', how: '-', verify: 'none', reason: 'iOS 는 앱이 다른 앱 화면을 읽거나 터치하는 것을 허용하지 않아요.' },
    android: { support: 'no', how: '-', verify: 'none', reason: 'AI 가 접근성 서비스로 다른 앱을 조작하는 것은 Google Play 접근성 API 정책에 어긋나요.' },
  },
];

/** app.open 에서 쓸 수 있는 앱(공식 URL Scheme·패키지·스토어 주소) */
export interface KnownApp {
  id: string;
  name: string;
  iosScheme?: string;
  iosStore?: string;
  androidPackage?: string;
}
export const KNOWN_APPS: KnownApp[] = [
  { id: 'kakaotalk', name: '카카오톡', iosScheme: 'kakaotalk://', iosStore: 'https://apps.apple.com/kr/app/id362057947', androidPackage: 'com.kakao.talk' },
  { id: 'kakaomap', name: '카카오맵', iosScheme: 'kakaomap://', iosStore: 'https://apps.apple.com/kr/app/id304608425', androidPackage: 'net.daum.android.map' },
  { id: 'kakaot', name: '카카오 T', iosScheme: 'kakaot://', iosStore: 'https://apps.apple.com/kr/app/id981110422', androidPackage: 'com.kakao.taxi' },
  { id: 'navermap', name: '네이버 지도', iosScheme: 'nmap://', iosStore: 'https://apps.apple.com/kr/app/id311867728', androidPackage: 'com.nhn.android.nmap' },
  { id: 'naver', name: '네이버', iosScheme: 'naversearchapp://', iosStore: 'https://apps.apple.com/kr/app/id393499958', androidPackage: 'com.nhn.android.search' },
  { id: 'youtube', name: '유튜브', iosScheme: 'youtube://', iosStore: 'https://apps.apple.com/kr/app/id544007664', androidPackage: 'com.google.android.youtube' },
  { id: 'coupang', name: '쿠팡', iosScheme: 'coupang://', iosStore: 'https://apps.apple.com/kr/app/id454434967', androidPackage: 'com.coupang.mobile' },
  { id: 'baemin', name: '배달의민족', iosScheme: 'baemin://', iosStore: 'https://apps.apple.com/kr/app/id378084485', androidPackage: 'com.sampleapp' },
  { id: 'toss', name: '토스', iosScheme: 'supertoss://', iosStore: 'https://apps.apple.com/kr/app/id839333328', androidPackage: 'viva.republica.toss' },
  { id: 'instagram', name: '인스타그램', iosScheme: 'instagram://', iosStore: 'https://apps.apple.com/kr/app/id389801252', androidPackage: 'com.instagram.android' },
  { id: 'settings', name: '설정', iosScheme: 'app-settings:', androidPackage: 'com.android.settings' },
  { id: 'photos', name: '사진', iosScheme: 'photos-redirect://' },
  { id: 'messages', name: '메시지', iosScheme: 'sms:', androidPackage: 'com.google.android.apps.messaging' },
  { id: 'phone', name: '전화', iosScheme: 'tel:', androidPackage: 'com.google.android.dialer' },
  { id: 'mail', name: '메일', iosScheme: 'message://' },
  { id: 'calendar', name: '캘린더', iosScheme: 'calshow:', androidPackage: 'com.google.android.calendar' },
];

export function capability(id: string): Capability | undefined {
  return CAPABILITIES.find((c) => c.id === id);
}

export function supportFor(c: Capability, p: Platform): PlatformInfo {
  return p === 'ios' ? c.ios : c.android;
}
