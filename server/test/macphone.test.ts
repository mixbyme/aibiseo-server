import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { MacPhone } from '../src/calls/macphone.js';

class FakeWs extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  sent: any[] = [];
  send(s: string) {
    this.sent.push(JSON.parse(s));
  }
  close() {
    this.readyState = 3;
    this.emit('close');
  }
}

describe('Mac 전화(아이폰 번호)', () => {
  const twiml =
    '<Response><Connect action="https://x.example/twilio/calls/11111111-2222-3333-4444-555555555555/connect-done">' +
    '<ConversationRelay url="wss://x.example/twilio/relay/11111111-2222-3333-4444-555555555555/tok_abcdefghijklmnopqrstuv" language="ko-KR" ' +
    'welcomeGreeting="안녕하세요, AI 비서입니다. &amp; 반가워요" dtmfDetection="true" /></Connect></Response>';
  const params = {
    to: '+821012345678',
    twiml,
    statusCallback: 'https://x.example/twilio/calls/11111111-2222-3333-4444-555555555555/status',
    timeLimitSec: 300,
    ringTimeoutSec: 30,
  };

  it('도우미가 없거나 권한이 없으면 걸지 않고 이유를 알려 준다', async () => {
    const mac = new MacPhone({ key: 'k'.repeat(32), localBase: 'ws://127.0.0.1:8787' });
    expect(mac.ready()).toBe(false);
    await expect(mac.createCall(params)).rejects.toThrow('도우미가 꺼져');
    const ws = new FakeWs();
    mac.attach(ws as any);
    ws.emit('message', Buffer.from(JSON.stringify({ event: 'hello', problems: ['accessibility'] })));
    expect(mac.ready()).toBe(false);
    expect(mac.notReadyReason()).toContain('손쉬운 사용');
    expect(mac.checkKey('wrong')).toBe(false);
    expect(mac.checkKey('k'.repeat(32))).toBe(true);
  });

  it('도우미에 로컬 주소로 걸기를 보내고, 상태를 통화 서비스에 전달한다', async () => {
    const mac = new MacPhone({ key: 'k', localBase: 'ws://127.0.0.1:8787' });
    const statuses: [string, Record<string, string>][] = [];
    mac.bindStatus(async (id, p) => void statuses.push([id, p]));
    const ws = new FakeWs();
    mac.attach(ws as any);
    ws.emit('message', Buffer.from(JSON.stringify({ event: 'hello', problems: [] })));
    const { sid } = await mac.createCall(params);
    expect(ws.sent[0]).toEqual({
      cmd: 'dial',
      sid,
      number: '+821012345678',
      relayUrl: 'ws://127.0.0.1:8787/twilio/relay/11111111-2222-3333-4444-555555555555/tok_abcdefghijklmnopqrstuv',
      greeting: '안녕하세요, AI 비서입니다. & 반가워요',
    });
    ws.emit('message', Buffer.from(JSON.stringify({ event: 'status', sid, status: 'completed', duration: 42 })));
    await new Promise((r) => setTimeout(r, 0));
    expect(statuses).toEqual([['11111111-2222-3333-4444-555555555555', { CallStatus: 'completed', CallDuration: '42' }]]);
    await mac.hangup(sid);
    expect(ws.sent[1]).toEqual({ cmd: 'hangup', sid });
  });
});
