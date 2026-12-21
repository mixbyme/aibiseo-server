import { describe, expect, it } from 'vitest';
import { AnthropicProvider } from '../src/ai/anthropic.js';
import { ASSISTANT_TOOLS, SHOP_TOOL } from '../src/ai/tools.js';
import { buildHistory, describeActions } from '../src/repo.js';
import type { StreamEvent } from '../src/ai/types.js';

const tool = (name: string) => ASSISTANT_TOOLS.find((t) => t.name === name)!;

describe('도구 입력 검증', () => {
  it('정상 입력은 확인 카드(action)를 만들고, 실행했다고 하지 않는다', async () => {
    const out = await tool('propose_message').run({ contact: '엄마', body: '엄마, 나 지금 출발해!' });
    expect(out.action).toEqual({ kind: 'message', contact: '엄마', body: '엄마, 나 지금 출발해!' });
    expect(out.result).toContain('아직 실행되지 않았다');
  });
  it('잘못된 입력은 오류로 돌려주고 카드를 만들지 않는다', async () => {
    expect((await tool('propose_call').run({ contact: '' })).isError).toBe(true);
    expect((await tool('propose_call').run({ contact: '엄마', phone_number: '010-1234; rm' })).action).toBeUndefined();
    expect((await tool('propose_event').run({ title: '회의', start: '내일 3시' })).isError).toBe(true);
    expect((await tool('propose_message').run({ contact: '엄마', body: '가'.repeat(501) })).isError).toBe(true);
  });
  it('일정은 날짜 또는 날짜+시각 형식만 받는다', async () => {
    expect((await tool('propose_event').run({ title: '송년회', start: '2026-12-25T19:00' })).action).toMatchObject({ kind: 'event' });
    expect((await tool('propose_reminder').run({ title: '약 먹기', due: '2026-12-20' })).action).toMatchObject({ kind: 'reminder' });
  });
});

describe('쿠팡 장보기 카드', () => {
  it('살 물건 목록으로 카드를 만들고, 주문했다고 하지 않는다', async () => {
    const out = await SHOP_TOOL.run({ items: [{ name: '생수', query: '삼다수 2L 12개', quantity: 1 }] });
    expect(out.action).toEqual({ kind: 'shop', store: 'coupang', items: [{ name: '생수', query: '삼다수 2L 12개', quantity: 1 }] });
    expect(out.result).toContain('아직 주문되지 않았다');
    expect(describeActions([out.action!])).toBe('[쿠팡 장보기 카드: 생수]');
  });
  it('물건이 없거나 너무 많으면 거절', async () => {
    expect((await SHOP_TOOL.run({ items: [] })).isError).toBe(true);
    expect((await SHOP_TOOL.run({ items: Array.from({ length: 6 }, (_, i) => ({ name: `a${i}`, query: 'q' })) })).isError).toBe(true);
  });
});

describe('대화 기록에 카드 메모 포함', () => {
  it('글 없이 카드만 있던 답변도 AI 가 기억한다', () => {
    const h = buildHistory([
      { id: '', role: 'user', content: '엄마한테 전화', model: null, actions: null, created_at: '' },
      { id: '', role: 'assistant', content: '', model: null, actions: [{ kind: 'call', contact: '엄마' }], created_at: '' },
    ]);
    expect(h[1]).toEqual({ role: 'assistant', content: '[전화 연결: 엄마]' });
    expect(describeActions(null)).toBe('');
  });
});

describe('Claude 도구 호출 반복', () => {
  function sse(events: object[]) {
    const body = events.map((e: any) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  }
  const start = (usage: object) => ({ type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', content: [], stop_reason: null, stop_sequence: null, usage } });
  const text = (i: number, t: string) => [
    { type: 'content_block_start', index: i, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: i, delta: { type: 'text_delta', text: t } },
    { type: 'content_block_stop', index: i },
  ];

  it('도구 호출 → 결과 전달 → 이어서 답하기, 사용량은 합산', async () => {
    const bodies: any[] = [];
    const responses = [
      () => sse([
        start({ input_tokens: 100, output_tokens: 1 }),
        ...text(0, '엄마를 찾아볼게요.'),
        { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'propose_call', input: {} } },
        { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"contact":"엄마"}' } },
        { type: 'content_block_stop', index: 1 },
        { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 20 } },
        { type: 'message_stop' },
      ]),
      () => sse([
        start({ input_tokens: 150, output_tokens: 1 }),
        ...text(0, '카드에서 확인하고 눌러 주세요.'),
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 } },
        { type: 'message_stop' },
      ]),
    ];
    const f = (async (_: any, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return responses[bodies.length - 1]!();
    }) as typeof fetch;

    const events: StreamEvent[] = [];
    const p = new AnthropicProvider('k', f);
    for await (const e of p.stream({ provider: 'anthropic', model: 'claude-sonnet-5-5', maxTokens: 500 }, { system: 's', messages: [{ role: 'user', content: '엄마한테 전화해줘' }] }, new AbortController().signal, ASSISTANT_TOOLS)) events.push(e);

    expect(bodies).toHaveLength(2);
    expect(bodies[0].tools.map((t: any) => t.name)).toContain('propose_call');
    // 두 번째 요청: 앞선 응답 전체 + tool_result
    expect(bodies[1].messages[1].role).toBe('assistant');
    expect(bodies[1].messages[1].content.find((b: any) => b.type === 'tool_use').id).toBe('toolu_1');
    expect(bodies[1].messages[2].content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'toolu_1' });

    expect(events.filter((e) => e.type === 'action')).toEqual([{ type: 'action', action: { kind: 'call', contact: '엄마' } }]);
    const all = events.filter((e) => e.type === 'text').map((e: any) => e.text).join('');
    expect(all).toBe('엄마를 찾아볼게요.\n\n카드에서 확인하고 눌러 주세요.');
    expect(events.at(-1)).toMatchObject({ type: 'done', usage: { inputTokens: 250, outputTokens: 30 } });
  });
});

describe('전화 도구: 가게 검색·AI 대신 전화', () => {
  it('연락처에 없는 곳은 지도 검색어로, AI 대신 전화는 목적과 함께 카드로', async () => {
    const call = await tool('propose_call').run({ contact: '스타벅스 강남점', place_query: '강남역 스타벅스' });
    expect(call.action).toEqual({ kind: 'call', contact: '스타벅스 강남점', place: '강남역 스타벅스' });
    const ai = await tool('propose_ai_call').run({ contact: '한식당', goal: '내일 저녁 7시 4명 예약', phone_number: '02-123-4567' });
    expect(ai.action).toEqual({ kind: 'ai_call', contact: '한식당', goal: '내일 저녁 7시 4명 예약', phone: '02-123-4567' });
    expect((await tool('propose_ai_call').run({ contact: '한식당' })).isError).toBe(true);
  });
});
