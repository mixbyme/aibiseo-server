import { jsonType } from '../local/postgres-db.js';
import { describe, expect, it } from 'vitest';
import { DOCUMENT_TOOL, describeForecast, generateImage, imageTool, weatherTool, knownPlace } from '../src/ai/extras.js';

const forecast = {
  current: { temperature_2m: 0.5, apparent_temperature: -2.4, weather_code: 2, relative_humidity_2m: 77, wind_speed_10m: 7.2 },
  daily: {
    time: ['2026-12-21', '2026-12-22', '2026-12-23'],
    weather_code: [2, 61, 0],
    temperature_2m_max: [2.4, 6.8, 9.5],
    temperature_2m_min: [-4.1, -1, 1.2],
    precipitation_probability_max: [0, 70, 10],
    precipitation_sum: [0, 3.2, 0],
  },
};

describe('날씨', () => {
  it('예보를 오늘·내일 표시와 숫자로 정리한다', () => {
    const t = describeForecast('서울', forecast, '2026-12-21');
    expect(t).toContain('지금: 구름 조금, 1°C (체감 -2°C), 습도 77%, 바람 2.0m/s');
    expect(t).toContain('2026-12-22(화) 내일: 약한 비, 최저 -1°C / 최고 7°C, 강수확률 70%, 강수량 3.2mm');
    expect(t).toContain('2026-12-21(월) 오늘');
  });

  it('장소를 말하지 않으면 앱이 보낸 위치로, 말하면 AI 가 준 좌표로 조회한다', async () => {
    const urls: string[] = [];
    const fake = (async (u: URL | string) => {
      urls.push(String(u));
      return new Response(JSON.stringify(forecast), { status: 200 });
    }) as typeof fetch;
    const now = () => new Date('2026-12-21T03:00:00Z');
    const here = await weatherTool({ lat: 35.18, lon: 129.08, name: '부산 해운대구' }, now, fake).run({});
    expect(here.result).toContain('[부산 해운대구 날씨');
    expect(urls[0]).toContain('latitude=35.180');
    const jeju = await weatherTool(undefined, now, fake).run({ place: '제주', lat: 33.5, lon: 126.53 });
    expect(jeju.result).toContain('[제주 날씨');
    expect(urls[1]).toContain('latitude=33.500');
    const seoul = await weatherTool(undefined, now, fake).run({});
    expect(seoul.result).toContain('서울 기준');
  });

  it('날씨 서비스가 안 되면 지어내지 않고 오류로 알린다', async () => {
    const down = (async () => new Response('x', { status: 500 })) as unknown as typeof fetch;
    const r = await weatherTool(undefined, () => new Date(), down).run({});
    expect(r.isError).toBe(true);
  });
});

describe('문서·그림', () => {
  it('문서 도구는 PDF 카드를 만든다(파일 이름에 못 쓰는 글자는 뺀다)', async () => {
    const r = await DOCUMENT_TOOL.run({ title: '영어/단어장', content: '# 단어\n- apple' });
    expect(r.action).toEqual({ kind: 'document', title: '영어 단어장', content: '# 단어\n- apple' });
  });

  it('그림 서비스가 붐비면 다시 시도하고, 끝내 안 되면 실패를 알린다', async () => {
    let n = 0;
    const flaky = (async () => {
      n++;
      return n < 3 ? new Response('{}', { status: 402, headers: { 'content-type': 'application/json' } }) : new Response(new Uint8Array([1, 2]), { status: 200, headers: { 'content-type': 'image/jpeg' } });
    }) as unknown as typeof fetch;
    const url = await generateImage('green robot', 7, flaky, [0, 0, 0, 0]);
    expect(url).toContain('seed=7');
    expect(n).toBe(3);
    const never = (async () => new Response('{}', { status: 503, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
    const r = await imageTool(never, [0, 0]).run({ prompt: 'green robot', title: '로봇' });
    expect(r.isError).toBe(true);
    expect(r.action).toBeUndefined();
  });
});

describe('예비 날씨(MET Norway)', () => {
  it('Open-Meteo 가 거절하면 MET Norway 시간별 예보를 한국 날짜로 묶어 쓰고, 없는 강수확률은 지어내지 않는다', async () => {
    const hour = (time: string, t: number, symbol: string, rain: number) => ({ time, data: { instant: { details: { air_temperature: t, relative_humidity: 50, wind_speed: 2 } }, next_1_hours: { summary: { symbol_code: symbol }, details: { precipitation_amount: rain } } } });
    const f = (async (u: string | URL) =>
      String(u).includes('open-meteo')
        ? new Response('limit', { status: 429 })
        : Response.json({ properties: { timeseries: [hour('2026-12-22T14:00:00Z', 3, 'cloudy', 0), hour('2026-12-22T15:00:00Z', -2, 'lightrain', 0.6), hour('2026-12-23T03:00:00Z', 6, 'rain', 1.2)] } })) as typeof fetch;
    const r = await weatherTool(undefined, () => new Date('2026-12-22T14:10:00Z'), f).run({});
    expect(r.isError).toBeUndefined();
    expect(r.result).toContain('MET Norway');
    expect(r.result).toContain('2026-12-23(수) 내일');
    expect(r.result).toContain('최저 -2°C / 최고 6°C');
    expect(r.result).toContain('1.8mm');
    expect(r.result).not.toContain('강수확률');
  });
});

describe('장소', () => {
  it('주요 도시는 장소 찾기 서비스 없이 좌표를 안다', async () => {
    expect(knownPlace('서울특별시')).toEqual({ lat: 37.567, lon: 126.978 });
    expect(knownPlace('서울 강남구')!.lat).toBeCloseTo(37.498);
    expect(knownPlace('경기도 광주시')!.lat).toBeCloseTo(37.429);
    expect(knownPlace('파리')).toBeNull();
    const urls: string[] = [];
    const f = (async (u: string | URL) => (urls.push(String(u)), Response.json({ daily: { time: ['2026-12-22'] } }))) as typeof fetch;
    const r = await weatherTool(undefined, undefined, f).run({ place: '부산', lat: null, lon: null, days: '2' });
    expect(r.isError).toBeUndefined();
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain('latitude=35.180');
  });
});

describe('클라우드 DB 의 JSON', () => {
  it('이미 JSON 글자인 값은 다시 감싸지 않는다(카드가 저장되지 않던 문제)', () => {
    expect(jsonType.serialize('[{"a":1}]')).toBe('[{"a":1}]');
    expect(jsonType.serialize([{ a: 1 }])).toBe('[{"a":1}]');
  });
});
