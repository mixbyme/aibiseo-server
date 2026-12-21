import { z } from 'zod';
import type { Db } from '../db.js';
import type { PriceBook } from '../ai/pricing.js';
import { RouterCallBrain } from './brain.js';
import type { AiRouter } from '../ai/router.js';
import type { MacPhone } from './macphone.js';
import { CallService } from './service.js';
import { TwilioClient } from './twilio.js';

const opt = z.preprocess((v) => (v === '' ? undefined : v), z.string().optional());
const optNum = z.preprocess((v) => (v === '' || v === undefined ? undefined : v), z.coerce.number().positive().optional());

export const CallEnv = z.object({
  ANTHROPIC_API_KEY: opt,
  TWILIO_ACCOUNT_SID: opt,
  TWILIO_AUTH_TOKEN: opt,
  TWILIO_FROM_NUMBER: opt,
  PUBLIC_BASE_URL: z.preprocess((v) => (v === '' ? undefined : v), z.url().startsWith('https://', 'PUBLIC_BASE_URL 은 https 주소여야 합니다').optional()),
  CALL_AGENT_MODEL: opt,
  CALL_EST_USD_PER_MIN: optNum,
  CALL_TIME_LIMIT_SEC: optNum,
});

/** 환경 변수로 AI 대리 통화 서비스를 만든다. 빠진 값이 있으면 '설정 안 됨' 상태로 만든다(서버는 뜬다). */
export function buildCalls(env: NodeJS.ProcessEnv, db: Db, prices: PriceBook, router: AiRouter, macPhone?: MacPhone) {
  const e = CallEnv.parse(env);
  const telephony =
    e.TWILIO_ACCOUNT_SID && e.TWILIO_AUTH_TOKEN && e.TWILIO_FROM_NUMBER
      ? new TwilioClient({ accountSid: e.TWILIO_ACCOUNT_SID, authToken: e.TWILIO_AUTH_TOKEN, fromNumber: e.TWILIO_FROM_NUMBER })
      : macPhone; // Twilio 가 없으면 Mac 의 전화 앱(사용자 아이폰 번호)으로 건다
  return new CallService({
    db,
    prices,
    telephony,
    // 통화 중 대화는 서버의 AI(Claude → 안 되면 Gemini 등)가 맡는다.
    brainFactory: () => new RouterCallBrain(router),
    publicBaseUrl: e.PUBLIC_BASE_URL,
    estUsdPerMinute: e.CALL_EST_USD_PER_MIN,
    timeLimitSec: Math.min(e.CALL_TIME_LIMIT_SEC ?? 300, 900),
  });
}
