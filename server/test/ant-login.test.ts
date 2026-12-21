import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { antSignedInChecker } from '../local/ant-login.js';

describe('ant 로그인 확인', () => {
  it('자격 파일이 없으면 false, 생기면 true (기본 프로필)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ant-'));
    expect(antSignedInChecker({ ANTHROPIC_CONFIG_DIR: dir })()).toBe(false);
    mkdirSync(join(dir, 'credentials'));
    writeFileSync(join(dir, 'credentials', 'default.json'), '{}');
    expect(antSignedInChecker({ ANTHROPIC_CONFIG_DIR: dir })()).toBe(true);
  });

  it('active_config 의 프로필 이름을 따른다', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ant-'));
    mkdirSync(join(dir, 'credentials'));
    writeFileSync(join(dir, 'active_config'), 'work\n');
    writeFileSync(join(dir, 'credentials', 'default.json'), '{}');
    expect(antSignedInChecker({ ANTHROPIC_CONFIG_DIR: dir })()).toBe(false);
    writeFileSync(join(dir, 'credentials', 'work.json'), '{}');
    expect(antSignedInChecker({ ANTHROPIC_CONFIG_DIR: dir })()).toBe(true);
  });
});
