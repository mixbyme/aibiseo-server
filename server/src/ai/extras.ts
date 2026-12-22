import { z } from 'zod';
import type { ToolDef } from './types.js';

/**
 * 날씨(Open-Meteo, 무료·키 없음), 문서(PDF 로 만들 글), 그림 만들기 도구.
 * 날씨는 서버가 직접 조회해 AI 에게 숫자를 준다(지어내지 않게).
 */

export interface UserLocation {
  lat: number;
  lon: number;
  name?: string;
}

const WMO: Record<number, string> = {
  0: '맑음', 1: '대체로 맑음', 2: '구름 조금', 3: '흐림', 45: '안개', 48: '짙은 안개',
  51: '약한 이슬비', 53: '이슬비', 55: '강한 이슬비', 56: '어는 이슬비', 57: '강한 어는 이슬비',
  61: '약한 비', 63: '비', 65: '강한 비', 66: '어는 비', 67: '강한 어는 비',
  71: '약한 눈', 73: '눈', 75: '많은 눈', 77: '싸락눈', 80: '약한 소나기', 81: '소나기', 82: '강한 소나기',
  85: '약한 눈보라', 86: '강한 눈보라', 95: '뇌우', 96: '우박을 동반한 뇌우', 99: '강한 우박 뇌우',
};
export const weatherText = (code: number | undefined) => (code === undefined ? '알 수 없음' : (WMO[code] ?? '알 수 없음'));

interface Forecast {
  current?: { temperature_2m?: number; apparent_temperature?: number; weather_code?: number; relative_humidity_2m?: number; wind_speed_10m?: number };
  daily?: {
    time?: string[];
    weather_code?: number[];
    temperature_2m_max?: number[];
    temperature_2m_min?: number[];
    precipitation_probability_max?: number[];
    precipitation_sum?: number[];
  };
}

const WEEK = ['일', '월', '화', '수', '목', '금', '토'];
const r1 = (n: number | undefined) => (n === undefined ? '?' : String(Math.round(n)));

/** 예보를 AI 가 읽을 짧은 글로 */
export function describeForecast(place: string, f: Forecast, today: string, source = 'Open-Meteo'): string {
  const lines = [`[${place} 날씨, ${source} 실시간 예보]`];
  const c = f.current;
  if (c) {
    lines.push(
      `지금: ${weatherText(c.weather_code)}, ${r1(c.temperature_2m)}°C ${c.apparent_temperature === undefined ? '' : `(체감 ${r1(c.apparent_temperature)}°C)`}, 습도 ${r1(c.relative_humidity_2m)}%, 바람 ${(((c.wind_speed_10m ?? 0) / 3.6)).toFixed(1)}m/s`,
    );
  }
  const d = f.daily;
  for (let i = 0; i < (d?.time?.length ?? 0); i++) {
    const date = d!.time![i]!;
    const wd = WEEK[new Date(`${date}T12:00:00+09:00`).getUTCDay()];
    const rel = date === today ? '오늘' : i === 1 && d!.time![0] === today ? '내일' : i === 2 && d!.time![0] === today ? '모레' : '';
    const rain = d!.precipitation_probability_max?.[i];
    const sum = d!.precipitation_sum?.[i];
    lines.push(
      `${date}(${wd})${rel ? ` ${rel}` : ''}: ${weatherText(d!.weather_code?.[i])}, 최저 ${r1(d!.temperature_2m_min?.[i])}°C / 최고 ${r1(d!.temperature_2m_max?.[i])}°C${rain === undefined ? '' : `, 강수확률 ${rain}%`}${sum ? `, 강수량 ${sum.toFixed(1)}mm` : rain === undefined ? ', 비·눈 예보 없음' : ''}`,
    );
  }
  return lines.join('\n');
}

export function kstToday(now: Date): string {
  return new Date(now.getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

export async function fetchForecast(lat: number, lon: number, days: number, fetchImpl: typeof fetch = fetch): Promise<Forecast> {
  const u = new URL('https://api.open-meteo.com/v1/forecast');
  u.searchParams.set('latitude', lat.toFixed(3));
  u.searchParams.set('longitude', lon.toFixed(3));
  u.searchParams.set('current', 'temperature_2m,apparent_temperature,weather_code,relative_humidity_2m,wind_speed_10m');
  u.searchParams.set('daily', 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,precipitation_sum');
  u.searchParams.set('timezone', 'Asia/Seoul');
  u.searchParams.set('forecast_days', String(days));
  const res = await fetchImpl(u, { signal: AbortSignal.timeout(4_000) });
  if (!res.ok) throw new Error(`Open-Meteo 오류 (${res.status})`);
  return (await res.json()) as Forecast;
}

/** 노르웨이 기상청(MET Norway) 기호 → WMO 코드 */
function metCode(symbol: string): number {
  const s = symbol.replace(/_(day|night|polartwilight)$/, '');
  if (s.includes('thunder')) return 95;
  if (s.includes('sleet')) return 66;
  if (s.includes('snow')) return s.startsWith('heavy') ? 75 : s.startsWith('light') ? 71 : 73;
  if (s.includes('rain')) return s.startsWith('heavy') ? 65 : s.startsWith('light') ? 61 : 63;
  return { clearsky: 0, fair: 1, partlycloudy: 2, cloudy: 3, fog: 45 }[s] ?? 3;
}

interface MetHour {
  time: string;
  data: {
    instant: { details: { air_temperature?: number; relative_humidity?: number; wind_speed?: number } };
    next_1_hours?: { summary: { symbol_code: string }; details?: { precipitation_amount?: number } };
    next_6_hours?: { summary: { symbol_code: string }; details?: { precipitation_amount?: number } };
  };
}

/** 예비 예보: MET Norway(무료·키 없음). 시간별 값을 한국 날짜로 묶는다. 강수확률은 주지 않는다. */
export async function fetchMetForecast(lat: number, lon: number, days: number, fetchImpl: typeof fetch = fetch): Promise<Forecast> {
  const u = `https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=${lat.toFixed(2)}&lon=${lon.toFixed(2)}`;
  const res = await fetchImpl(u, { headers: { 'user-agent': 'aibiseo-server/1.0' }, signal: AbortSignal.timeout(6_000) });
  if (!res.ok) throw new Error(`MET Norway 오류 (${res.status})`);
  const hours = ((await res.json()) as { properties?: { timeseries?: MetHour[] } }).properties?.timeseries ?? [];
  if (!hours.length) throw new Error('MET Norway 예보가 비어 있음');
  const byDay = new Map<string, { t: number[]; rain: number; codes: number[] }>();
  for (const h of hours) {
    const date = kstToday(new Date(h.time));
    const d = byDay.get(date) ?? { t: [], rain: 0, codes: [] };
    const t = h.data.instant.details.air_temperature;
    if (t !== undefined) d.t.push(t);
    const next = h.data.next_1_hours ?? h.data.next_6_hours; // 가까운 시간은 1시간, 먼 날은 6시간 간격
    d.rain += next?.details?.precipitation_amount ?? 0;
    if (next) d.codes.push(metCode(next.summary.symbol_code));
    byDay.set(date, d);
  }
  const list = [...byDay].filter(([, d]) => d.t.length).slice(0, days);
  const now = hours[0]!.data;
  const first = now.next_1_hours ?? now.next_6_hours;
  return {
    current: {
      temperature_2m: now.instant.details.air_temperature,
      weather_code: first ? metCode(first.summary.symbol_code) : undefined,
      relative_humidity_2m: now.instant.details.relative_humidity,
      wind_speed_10m: (now.instant.details.wind_speed ?? 0) * 3.6,
    },
    daily: {
      time: list.map(([date]) => date),
      // 그날 가장 자주 나온 날씨. 비·눈이 의미 있게 오면(1mm 이상) 그 날씨를 앞세운다.
      weather_code: list.map(([, d]) => {
        const wet = d.codes.filter((c) => c >= 50);
        const pool = d.rain >= 1 && wet.length ? wet : d.codes;
        return [...pool].sort((a, b) => pool.filter((x) => x === b).length - pool.filter((x) => x === a).length)[0] ?? 3;
      }),
      temperature_2m_max: list.map(([, d]) => Math.max(...d.t)),
      temperature_2m_min: list.map(([, d]) => Math.min(...d.t)),
      precipitation_sum: list.map(([, d]) => d.rain),
    },
  };
}

const forecastCache = new Map<string, { until: number; value: { f: Forecast; source: string } }>();

/** Open-Meteo → 안 되면 MET Norway. 같은 동네는 15분 동안 다시 묻지 않는다. */
export async function getForecast(lat: number, lon: number, days: number, fetchImpl: typeof fetch = fetch): Promise<{ f: Forecast; source: string }> {
  const key = `${lat.toFixed(2)},${lon.toFixed(2)},${days}`;
  const cached = fetchImpl === fetch ? forecastCache.get(key) : undefined;
  if (cached && cached.until > Date.now()) return cached.value;
  const value = await fetchForecast(lat, lon, days, fetchImpl)
    .then((f) => ({ f, source: 'Open-Meteo' }))
    .catch(async (e) => {
      console.warn('날씨: 예비 서비스로 바꿈 —', e instanceof Error ? e.message : '');
      return { f: await fetchMetForecast(lat, lon, days, fetchImpl), source: '노르웨이 기상청(MET Norway)' };
    });
  if (forecastCache.size > 500) forecastCache.clear();
  if (fetchImpl === fetch) forecastCache.set(key, { until: Date.now() + 15 * 60_000, value });
  return value;
}

/** 이름으로 좌표 찾기(AI 가 좌표를 못 줬을 때만). 산·고개보다 도시를 먼저 고른다. */
export async function geocode(name: string, fetchImpl: typeof fetch = fetch): Promise<{ lat: number; lon: number; name: string } | null> {
  const u = new URL('https://geocoding-api.open-meteo.com/v1/search');
  u.searchParams.set('name', name);
  u.searchParams.set('count', '10');
  u.searchParams.set('language', 'ko');
  const res = await fetchImpl(u, { signal: AbortSignal.timeout(8_000) });
  if (!res.ok) return null;
  const body = (await res.json()) as { results?: { name: string; latitude: number; longitude: number; feature_code?: string; population?: number }[] };
  const rs = body.results ?? [];
  const city = rs.filter((r) => r.feature_code?.startsWith('PPL')).sort((a, b) => (b.population ?? 0) - (a.population ?? 0))[0] ?? rs[0];
  return city ? { lat: city.latitude, lon: city.longitude, name: city.name } : null;
}

const SEOUL = { lat: 37.5665, lon: 126.978, name: '서울' };

export function weatherTool(loc: UserLocation | undefined, now: () => Date = () => new Date(), fetchImpl: typeof fetch = fetch): ToolDef {
  return {
    name: 'get_weather',
    description:
      '실제 날씨 예보를 조회한다(지금 날씨와 오늘부터 최대 7일). 날씨·기온·비·눈·우산·옷차림을 물으면 반드시 이 도구로 확인하고 답한다. ' +
      '장소를 말하지 않았으면 place 를 비워 둔다(사용자의 현재 위치를 쓴다). 장소를 말했으면 place 와 그 장소의 위도·경도(대략)를 함께 넣는다.',
    inputSchema: {
      type: 'object',
      properties: {
        place: { type: 'string', description: '장소 이름(예: "부산", "강남역", "제주"). 말하지 않았으면 비운다.' },
        lat: { type: 'number', description: '그 장소의 위도(대략)' },
        lon: { type: 'number', description: '그 장소의 경도(대략)' },
        days: { type: 'number', description: '며칠치(1~7, 기본 3)' },
      },
    },
    run: async (input) => {
      const p = z
        .object({
          place: z.string().trim().max(40).optional(),
          lat: z.number().min(-90).max(90).optional(),
          lon: z.number().min(-180).max(180).optional(),
          days: z.number().int().min(1).max(7).optional(),
        })
        .safeParse(input ?? {});
      if (!p.success) return { result: '입력이 올바르지 않다.', isError: true };
      const { place, lat, lon } = p.data;
      let target = loc ? { lat: loc.lat, lon: loc.lon, name: loc.name ?? '현재 위치' } : SEOUL;
      if (place) {
        if (lat !== undefined && lon !== undefined) target = { lat, lon, name: place };
        else {
          const g = await geocode(place, fetchImpl).catch(() => null);
          if (!g) return { result: `"${place}" 위치를 찾지 못했다. 사용자에게 다른 이름(시·구)으로 물어본다.`, isError: true };
          target = { ...g, name: place };
        }
      }
      try {
        const { f, source } = await getForecast(target.lat, target.lon, Math.max(p.data.days ?? 3, 3), fetchImpl);
        const note = !place && !loc ? '\n(사용자 위치를 몰라 서울 기준이다. 답할 때 "서울 기준"이라고 밝힌다.)' : '';
        return { result: describeForecast(target.name, f, kstToday(now()), source) + note };
      } catch (e) {
        console.warn('날씨 조회 실패 —', e instanceof Error ? e.message : '');
        return { result: '날씨 서비스에 연결하지 못했다. 잠시 후 다시 물어봐 달라고 말한다.', isError: true };
      }
    },
  };
}

export const DOCUMENT_TOOL: ToolDef = {
  name: 'make_document',
  description:
    'PDF 문서를 만든다(보고서·요약·계획표·단어장·편지·이력서 등). 사용자가 문서·PDF·파일·정리본·인쇄용을 만들어 달라고 하면 부른다. ' +
    'content 에 완성된 본문 전체를 마크다운(# 제목, ## 소제목, - 목록, **굵게**, | 표 |)으로 쓴다. 앱이 PDF 로 만들어 보관함에 저장한다. ' +
    '부른 뒤에는 무엇을 담았는지 한두 줄로만 말한다(본문을 다시 쓰지 않는다).',
  inputSchema: {
    type: 'object',
    properties: {
      title: { type: 'string', description: '파일 이름이 될 짧은 제목' },
      content: { type: 'string', description: '문서 본문 전체(마크다운)' },
    },
    required: ['title', 'content'],
  },
  run: async (input) => {
    const p = z.object({ title: z.string().trim().min(1).max(60), content: z.string().trim().min(1).max(30_000) }).safeParse(input);
    if (!p.success) return { result: '제목과 본문이 필요하다.', isError: true };
    const title = p.data.title.replace(/[\\/:*?"<>|]/g, ' ').trim();
    return {
      result: `"${title}" PDF 카드를 보여 줬다. 앱이 PDF 로 만들어 보관함(아티팩트)에 저장한다. 본문을 다시 쓰지 말고 짧게 안내한다.`,
      action: { kind: 'document', title, content: p.data.content },
    };
  },
};

/** 무료 그림 서비스(Pollinations). 붐비면 잠시 기다렸다 다시 해 본다. */
export async function generateImage(prompt: string, seed: number, fetchImpl: typeof fetch = fetch, waits = [0, 6000, 12000, 15000]): Promise<string | null> {
  const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=1024&height=1024&nologo=true&seed=${seed}`;
  for (const w of waits) {
    if (w) await new Promise((r) => setTimeout(r, w));
    try {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(60_000) });
      const type = res.headers.get('content-type') ?? '';
      if (res.ok && type.startsWith('image/')) {
        await res.arrayBuffer(); // 끝까지 받아 두면 같은 주소가 캐시에서 바로 나온다
        return url;
      }
      await res.arrayBuffer().catch(() => undefined);
    } catch {
      /* 다시 시도 */
    }
  }
  return null;
}

export function imageTool(fetchImpl: typeof fetch = fetch, waits?: number[]): ToolDef {
  return {
    name: 'make_image',
    description:
      '그림·사진·일러스트·이미지를 새로 만들어 달라고 하면 부른다. prompt 는 영어로 구체적으로(대상, 스타일, 색, 구도) 쓴다. ' +
      '실존 인물 사진, 유명 캐릭터·로고 복제, 성인·폭력 그림은 만들지 않는다. 만든 그림은 앱 보관함(미디어)에 저장된다.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '영어 그림 설명' },
        title: { type: 'string', description: '한국어 짧은 제목' },
      },
      required: ['prompt', 'title'],
    },
    run: async (input) => {
      const p = z.object({ prompt: z.string().trim().min(3).max(600), title: z.string().trim().min(1).max(40) }).safeParse(input);
      if (!p.success) return { result: '그림 설명이 필요하다.', isError: true };
      const seed = Math.floor(Math.random() * 1_000_000);
      const url = await generateImage(p.data.prompt, seed, fetchImpl, waits);
      if (!url) return { result: '무료 그림 서비스가 지금 붐벼서 그림을 만들지 못했다. 잠시 후 다시 부탁해 달라고 말한다.', isError: true };
      return {
        result: `그림 "${p.data.title}"을 만들어 카드로 보여 줬다(보관함 미디어에 저장됨). 짧게 안내한다.`,
        action: { kind: 'image', title: p.data.title, prompt: p.data.prompt, url },
      };
    },
  };
}
