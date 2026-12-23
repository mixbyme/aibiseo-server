import { lookup } from 'node:dns';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';

/** 웹 페이지를 확인하지 못한 이유(사용자에게 그대로 보여 준다) */
export class PageError extends Error {}

/** 자동 확인임을 숨기지 않는 이름. robots.txt 도 이 이름과 * 규칙을 따른다. */
export const AGENT = 'TodokWatch';
const UA = `${AGENT}/1.0`;
const MAX_BYTES = 3_000_000;
const TIMEOUT_MS = 12_000;

// 서버 안쪽 주소로는 절대 접속하지 않는다(사용자가 준 주소로 내부망을 들여다보는 것을 막음)
const PRIVATE = new BlockList();
for (const [a, n] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]] as const) PRIVATE.addSubnet(a, n, 'ipv4');
export function isPublicAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) return !PRIVATE.check(ip, 'ipv4');
  // IPv6 는 전 세계에서 쓰는 주소(2000::/3)만, 그중 IPv4 를 감싸는 대역은 뺀다
  return v === 6 && /^[23][0-9a-f]{3}:/i.test(ip) && !/^(2002|2001:0{0,4}):/i.test(ip);
}

export function safeUrl(raw: string, base?: string): URL {
  let u: URL;
  try {
    u = new URL(raw, base);
  } catch {
    throw new PageError('주소를 이해하지 못했어요');
  }
  if (u.protocol !== 'https:' || u.port || u.username || u.password) throw new PageError('https 로 시작하는 웹 주소만 볼 수 있어요');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if ((isIP(host) && !isPublicAddress(host)) || (!isIP(host) && !host.includes('.'))) throw new PageError('볼 수 없는 주소예요');
  u.hash = '';
  return u;
}

interface Raw { status: number; location?: string; body: string }

function getOnce(u: URL, signal: AbortSignal): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const req = request(
      u,
      {
        signal,
        headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml,text/plain;q=0.9', 'accept-language': 'ko-KR,ko;q=0.9', 'accept-encoding': 'gzip, br, deflate' },
        // 이름을 푼 바로 그 주소를 검사하고 그 주소로만 접속한다
        lookup: (host, opts, cb) =>
          lookup(host, { ...opts, all: true }, (e, list) => {
            if (e) return cb(e, '', 4);
            if (!list.length || !list.every((a) => isPublicAddress(a.address))) return cb(new PageError('볼 수 없는 주소예요'), '', 4);
            if (opts.all) (cb as unknown as (e: null, l: typeof list) => void)(null, list);
            else cb(null, list[0]!.address, list[0]!.family);
          }),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > MAX_BYTES) req.destroy(new PageError('페이지가 너무 커요'));
          else chunks.push(c);
        });
        res.on('error', reject);
        res.on('end', () => {
          try {
            const buf = Buffer.concat(chunks);
            const enc = res.headers['content-encoding'];
            const o = { maxOutputLength: MAX_BYTES * 3 };
            const out = enc === 'gzip' ? gunzipSync(buf, o) : enc === 'br' ? brotliDecompressSync(buf, o) : enc === 'deflate' ? inflateSync(buf, o) : buf;
            const head = out.subarray(0, 2000).toString('latin1');
            const charset = /charset=["']?([\w-]+)/i.exec(`${res.headers['content-type'] ?? ''} ${head}`)?.[1] ?? 'utf-8';
            let dec: TextDecoder;
            try { dec = new TextDecoder(charset); } catch { dec = new TextDecoder(); }
            resolve({ status: res.statusCode ?? 0, ...(res.headers.location ? { location: res.headers.location } : {}), body: dec.decode(out) });
          } catch (e) {
            reject(e as Error);
          }
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

/** robots.txt 가 이 경로의 자동 접속을 허용하는지(가장 길게 맞는 규칙, 같으면 허용) */
export function robotsAllow(txt: string, path: string): boolean {
  const groups: { agents: string[]; rules: { allow: boolean; path: string }[] }[] = [];
  let cur: (typeof groups)[number] | null = null;
  let inAgents = false;
  for (const line of txt.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const m = /^\s*([a-z-]+)\s*:\s*([^#]*)/i.exec(line);
    if (!m) continue;
    const k = m[1]!.toLowerCase();
    const v = m[2]!.trim();
    if (k === 'user-agent') {
      if (!inAgents || !cur) groups.push((cur = { agents: [], rules: [] }));
      cur.agents.push(v.toLowerCase());
      inAgents = true;
    } else if (k === 'allow' || k === 'disallow') {
      inAgents = false;
      if (cur && v) cur.rules.push({ allow: k === 'allow', path: v });
    } else inAgents = false;
  }
  const me = AGENT.toLowerCase();
  const mine = groups.filter((g) => g.agents.includes(me));
  const rules = (mine.length ? mine : groups.filter((g) => g.agents.includes('*'))).flatMap((g) => g.rules);
  let best = { len: -1, allow: true };
  for (const r of rules) {
    const end = r.path.endsWith('$');
    const re = new RegExp('^' + (end ? r.path.slice(0, -1) : r.path).split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + (end ? '$' : ''));
    if (re.test(path) && (r.path.length > best.len || (r.path.length === best.len && r.allow))) best = { len: r.path.length, allow: r.allow };
  }
  return best.allow;
}

export function pageBody(status: number, body: string): string {
  if (status === 404 || status === 410) throw new PageError('페이지가 없어졌어요');
  if ([401, 403, 418, 429].includes(status)) throw new PageError('사이트가 자동 확인을 막고 있어요');
  if (status < 200 || status >= 300) throw new PageError(`사이트가 응답하지 않아요 (${status})`);
  return body;
}

export type PageFetcher = (url: string) => Promise<string>;

/** 사이트가 자동 접속을 허용한 공개 페이지만 읽는다. 로그인·봇 확인은 우회하지 않는다. */
export function pageFetcher(get: (u: URL, s: AbortSignal) => Promise<Raw> = getOnce, now: () => number = Date.now): PageFetcher {
  const robots = new Map<string, { at: number; txt: string | null }>();
  const follow = async (u: URL, signal: AbortSignal, check: boolean): Promise<Raw> => {
    for (let i = 0; i < 5; i++) {
      if (check) await allowed(u, signal);
      const r = await get(u, signal);
      if (r.status < 300 || r.status >= 400 || !r.location) return r;
      u = safeUrl(r.location, u.href);
    }
    throw new PageError('주소가 계속 다른 곳으로 넘어가요');
  };
  const allowed = async (u: URL, signal: AbortSignal) => {
    let c = robots.get(u.origin);
    if (!c || now() - c.at > 6 * 3600_000) {
      const r = await follow(new URL('/robots.txt', u), signal, false);
      if (r.status >= 500 || r.status === 429) throw new PageError('사이트가 잠시 응답하지 않아요');
      // 규칙 파일 대신 웹 페이지가 오면 규칙이 없는 것으로 본다
      c = { at: now(), txt: r.status < 300 && !/^\s*</.test(r.body) ? r.body : null };
      if (robots.size > 300) robots.clear();
      robots.set(u.origin, c);
    }
    if (c.txt !== null && !robotsAllow(c.txt, u.pathname + u.search)) throw new PageError('이 사이트는 자동 확인을 허용하지 않아요. 그 사이트의 알림 기능을 써 주세요');
  };
  return async (raw) => {
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    try {
      const r = await follow(safeUrl(raw), signal, true);
      return pageBody(r.status, r.body);
    } catch (e) {
      if (e instanceof PageError) throw e;
      throw new PageError(signal.aborted ? '사이트 응답이 너무 늦어요' : '사이트에 연결하지 못했어요');
    }
  };
}
