/**
 * AI 대리 통화에 쓸 전화번호 검사. 한국 번호만, 긴급·특수 번호와 유료 정보 번호는 막는다.
 * (긴급 신고는 사람이 직접 해야 하고, AI 가 걸면 안 된다.)
 */
export type PhoneCheck = { ok: true; e164: string } | { ok: false; reason: string };

export function normalizeKoreanNumber(input: string): PhoneCheck {
  const raw = input.trim();
  if (!/^[0-9+\-() .]{3,24}$/.test(raw)) return { ok: false, reason: '전화번호 형식이 아니에요.' };
  let digits = raw.replace(/[^0-9+]/g, '');
  if (digits.startsWith('+')) {
    if (!digits.startsWith('+82')) return { ok: false, reason: 'AI 대신 전화는 한국 번호만 걸 수 있어요.' };
    digits = '0' + digits.slice(3).replace(/^0/, '');
  } else if (digits.startsWith('82') && digits.length >= 11) {
    digits = '0' + digits.slice(2).replace(/^0/, '');
  }
  if (digits.includes('+')) return { ok: false, reason: '전화번호 형식이 아니에요.' };

  // 1xx(긴급·공공 특수번호: 112, 119, 114 …)와 짧은 번호는 막는다.
  if (/^1\d{2}$/.test(digits) || digits.length < 8) {
    return { ok: false, reason: '긴급·특수 번호는 AI 가 걸 수 없어요. 직접 걸어 주세요.' };
  }
  // 15xx·16xx·18xx 대표번호(8자리)
  if (/^1[568]\d{6}$/.test(digits)) return { ok: true, e164: `+82${digits}` };
  if (!digits.startsWith('0')) return { ok: false, reason: '지역번호나 010 으로 시작하는 번호를 알려 주세요.' };
  if (/^060/.test(digits)) return { ok: false, reason: '060 유료 정보 서비스 번호는 걸 수 없어요.' };
  if (/^00/.test(digits)) return { ok: false, reason: '국제 전화는 걸 수 없어요.' };
  const national = digits.slice(1);
  if (national.length < 8 || national.length > 10) return { ok: false, reason: '전화번호 자릿수를 확인해 주세요.' };
  return { ok: true, e164: `+82${national}` };
}

/** 화면에 보여 줄 번호: +821012345678 → 010-1234-5678 */
export function displayKoreanNumber(e164: string): string {
  if (!e164.startsWith('+82')) return e164;
  const d = e164.slice(3);
  if (/^1[568]\d{6}$/.test(d)) return `${d.slice(0, 4)}-${d.slice(4)}`;
  const n = '0' + d;
  if (n.startsWith('02')) return n.length === 9 ? `02-${n.slice(2, 5)}-${n.slice(5)}` : `02-${n.slice(2, 6)}-${n.slice(6)}`;
  return n.length === 10 ? `${n.slice(0, 3)}-${n.slice(3, 6)}-${n.slice(6)}` : `${n.slice(0, 3)}-${n.slice(3, 7)}-${n.slice(7)}`;
}
