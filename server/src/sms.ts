/** 로그인 인증번호 문자 보내기(Twilio). 계정 정보는 서버 환경 변수에만 있다. 문자는 건마다 요금이 든다. */
export type SmsSender = (to: string, text: string) => Promise<void>;

export function buildSms(env: Record<string, string | undefined>, fetchImpl: typeof fetch = fetch): SmsSender | undefined {
  const sid = env.TWILIO_ACCOUNT_SID?.trim();
  const token = env.TWILIO_AUTH_TOKEN?.trim();
  const from = (env.TWILIO_SMS_FROM || env.TWILIO_FROM_NUMBER)?.trim();
  // 요금이 드는 기능이라 운영자가 SMS_LOGIN=1 로 직접 켜야만 쓴다.
  if (env.SMS_LOGIN !== '1' || !sid || !token || !from) return undefined;
  return async (to, text) => {
    const res = await fetchImpl(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
      method: 'POST',
      headers: { authorization: 'Basic ' + Buffer.from(`${sid}:${token}`).toString('base64'), 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ To: to, From: from, Body: text }).toString(),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      const j = (await res.json().catch(() => ({}))) as { code?: number };
      throw new Error(`문자 전송 실패 (${res.status}${j.code ? `, ${j.code}` : ''})`);
    }
  };
}
