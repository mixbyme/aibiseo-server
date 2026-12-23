export interface Listing { seq: number; title: string; price: number; place: string; onSale: boolean }

/** 글자 안의 따옴표·괄호를 구분하며 [ 부터 짝이 맞는 ] 까지 자른다 */
function sliceArray(s: string, from: number): string | null {
  let depth = 0;
  let str = false;
  for (let i = from; i < s.length; i++) {
    const c = s[i];
    if (str) {
      if (c === '\\') i++;
      else if (c === '"') str = false;
    } else if (c === '"') str = true;
    else if (c === '[' || c === '{') depth++;
    else if ((c === ']' || c === '}') && --depth === 0) return s.slice(from, i + 1);
  }
  return null;
}

/** 중고나라 검색 페이지에 들어 있는 매물 목록. 페이지 모양이 바뀌어 못 읽으면 null */
export function parseJoongna(html: string): Listing[] | null {
  let data = '';
  for (const m of html.matchAll(/self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g)) {
    try { data += JSON.parse(m[1]!) as string; } catch { /* 깨진 조각은 건너뛴다 */ }
  }
  const at = data.search(/"items":\[\{[^[\]{}]{0,400}?"seq":\d/);
  if (at < 0) return /"totalSize":0\b/.test(data) ? [] : null;
  const raw = sliceArray(data, data.indexOf('[', at));
  if (!raw) return null;
  try {
    return (JSON.parse(raw) as { seq?: unknown; title?: unknown; price?: unknown; state?: unknown; mainLocationName?: unknown }[]).flatMap((x) =>
      typeof x.seq === 'number' && typeof x.title === 'string' && typeof x.price === 'number'
        ? [{ seq: x.seq, title: x.title, price: x.price, place: typeof x.mainLocationName === 'string' ? x.mainLocationName : '', onSale: x.state === 0 }]
        : [],
    );
  } catch {
    return null;
  }
}

const num = (v: unknown): number | null => {
  const s = typeof v === 'number' ? String(v) : typeof v === 'string' ? v.replace(/[,\s원₩]/g, '') : '';
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  return n > 0 && n < 1e10 ? n : null;
};

/** 상품 페이지가 검색 엔진용으로 적어 둔 가격(JSON-LD → 메타 태그 순). 짐작하지 않고, 없으면 null */
export function parsePrice(html: string): number | null {
  const found: number[] = [];
  const offers = (o: unknown, d = 0): void => {
    if (d > 4 || !o || typeof o !== 'object') return;
    if (Array.isArray(o)) return o.forEach((x) => offers(x, d + 1));
    const r = o as Record<string, unknown>;
    const n = num(r.lowPrice) ?? num(r.price) ?? num((r.priceSpecification as Record<string, unknown> | undefined)?.price);
    if (n) found.push(n);
    else if (r.offers) offers(r.offers, d + 1);
  };
  const products = (o: unknown, d = 0): void => {
    if (d > 6 || !o || typeof o !== 'object' || found.length) return;
    if (Array.isArray(o)) return o.forEach((x) => products(x, d + 1));
    const r = o as Record<string, unknown>;
    if (([] as unknown[]).concat(r['@type']).some((t) => t === 'Product' || t === 'ProductGroup')) {
      offers(r.offers);
      if (!found.length) products(r.hasVariant, d + 1);
    } else {
      products(r['@graph'], d + 1);
      products(r.mainEntity, d + 1);
    }
  };
  for (const m of html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try { products(JSON.parse(m[1]!)); } catch { /* 잘못된 JSON-LD */ }
    if (found.length) return Math.min(...found);
  }
  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    if (!/(?:property|name|itemprop)=["'](?:product:sale_price:amount|product:price:amount|og:price:amount|price)["']/i.test(m[0])) continue;
    const n = num(/content=["']([^"']*)["']/i.exec(m[0])?.[1]);
    if (n) found.push(n);
  }
  return found.length ? Math.min(...found) : null;
}

const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
/** 화면에 보이는 글자만 */
export function visibleText(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->|<(script|style|noscript|template)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(#x?[0-9a-f]+|\w+);/gi, (all, e: string) => {
      if (e[0] !== '#') return ENT[e.toLowerCase()] ?? all;
      const n = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ' ';
    })
    .replace(/\s+/g, ' ')
    .trim();
}
export const squash = (s: string) => s.toLowerCase().replace(/\s+/g, '');
