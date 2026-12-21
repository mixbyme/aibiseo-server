import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * 이 Mac 에서 `ant auth login` 으로 Claude Console 에 로그인돼 있는지 (로컬 개발 전용).
 * Anthropic SDK 는 키가 없으면 이 로그인 정보를 자동으로 쓴다. 서버를 켠 뒤에 로그인해도 바로 반영되도록
 * 매번(5초 캐시) 파일이 있는지만 본다. 파일 내용(토큰)은 읽지 않는다.
 */
export function antSignedInChecker(env: NodeJS.ProcessEnv = process.env): () => boolean {
  let cached: { at: number; value: boolean } | null = null;
  return () => {
    const now = Date.now();
    if (cached && now - cached.at < 5000) return cached.value;
    const value = check(env);
    cached = { at: now, value };
    return value;
  };
}

function check(env: NodeJS.ProcessEnv): boolean {
  if (env.ANTHROPIC_AUTH_TOKEN) return true;
  const dir = env.ANTHROPIC_CONFIG_DIR || join(homedir(), '.config', 'anthropic');
  let profile = env.ANTHROPIC_PROFILE?.trim();
  if (!profile) {
    try {
      profile = readFileSync(join(dir, 'active_config'), 'utf8').trim();
    } catch {
      profile = '';
    }
  }
  return existsSync(join(dir, 'credentials', `${profile || 'default'}.json`));
}
