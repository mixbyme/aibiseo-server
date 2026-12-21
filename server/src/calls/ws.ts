import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import type { CallService } from './service.js';
import type { MacPhone } from './macphone.js';

/** Twilio ConversationRelay 가 접속하는 WebSocket: /twilio/relay/<통화 id>/<1회용 토큰> */
export function attachRelay(server: Server, calls: CallService, log: (m: string, e?: unknown) => void = (m, e) => console.warn(m, e ?? ''), macPhone?: MacPhone) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    // Mac 전화 도우미 제어 연결: 같은 Mac(로컬)에서, 키가 맞을 때만
    const u = new URL(req.url ?? '/', 'http://local');
    if (u.pathname === '/macphone/control') {
      const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '') && !req.headers['cf-connecting-ip'];
      if (!macPhone || !local || !macPhone.checkKey(u.searchParams.get('key'))) {
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => macPhone.attach(ws));
      return;
    }
    const m = /^\/twilio\/relay\/([0-9a-f-]{36})\/([A-Za-z0-9_-]{20,64})$/.exec((req.url ?? '').split('?')[0] ?? '');
    if (!m) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const send = (msg: Record<string, unknown>) => {
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
      };
      const pending: string[] = [];
      let session: Awaited<ReturnType<CallService['openRelay']>> | undefined;
      ws.on('message', (data) => {
        const text = data.toString();
        if (session) void session.onMessage(text).catch((e) => log('통화 메시지 처리 실패', e));
        else pending.push(text);
      });
      ws.on('close', () => void session?.onClose());
      calls
        .openRelay(m[1]!, m[2]!, send)
        .then(async (s) => {
          if (!s) {
            ws.close(1008, 'invalid call');
            return;
          }
          session = s;
          for (const t of pending.splice(0)) await s.onMessage(t);
        })
        .catch((e) => {
          log('통화 연결 실패', e);
          ws.close(1011, 'error');
        });
    });
  });
}
