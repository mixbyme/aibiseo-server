import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Db } from '../db.js';
import { KeyBox } from './keybox.js';
import { AiConnections } from './service.js';

/**
 * 사용자 AI 계정 연결 준비.
 * 암호화 비밀: AI_KEY_ENCRYPTION_SECRET(운영) → 없으면 로컬 개발용으로 dataDir/key-secret 을 만들어 쓴다.
 * 운영(dataDir 없음)에서 비밀이 없으면 연결 기능을 끈다.
 */
export function buildConnections(env: NodeJS.ProcessEnv, db: Db, dataDir?: string): AiConnections | undefined {
  const box = loadKeyBox(env, dataDir);
  if (!box) return undefined;
  const publicBaseUrl = env.PUBLIC_BASE_URL?.trim() || undefined;
  return new AiConnections({ db, box, publicBaseUrl });
}

/** 서버 전용 암호화 상자(사용자 키·구글 토큰 저장용). 비밀이 없으면 undefined. */
export function loadKeyBox(env: NodeJS.ProcessEnv, dataDir?: string): KeyBox | undefined {
  let secret = env.AI_KEY_ENCRYPTION_SECRET?.trim() || '';
  if (!secret && dataDir) {
    mkdirSync(dataDir, { recursive: true });
    const p = join(dataDir, 'key-secret');
    if (!existsSync(p)) writeFileSync(p, KeyBox.generateSecret(), { mode: 0o600 });
    chmodSync(p, 0o600);
    secret = readFileSync(p, 'utf8').trim();
  }
  if (!secret) return undefined;
  return new KeyBox(secret);
}
