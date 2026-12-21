import { Script } from 'node:vm';

export interface CheckResult {
  ok: boolean;
  problems: string[];
  notes: string[];
}

/** 파일 경로 규칙(DB 제약과 같음): 상대 경로, .. 금지, 120자 이하. */
export const SAFE_PATH = /^[A-Za-z0-9_][A-Za-z0-9_./-]{0,119}$/;
export const isSafePath = (p: string) => SAFE_PATH.test(p) && !p.includes('..') && !p.endsWith('/');

/**
 * AI 가 만든 결과물을 실제로 점검한다(코드는 실행하지 않는다).
 *  - 웹사이트·앱: index.html 존재, 로컬 파일 참조가 실제로 있는지
 *  - JS: 문법 검사(컴파일만, 실행 안 함)
 *  - JSON: 파싱
 */
export function checkFiles(files: { path: string; content: string }[], kind: string): CheckResult {
  const problems: string[] = [];
  const notes: string[] = [];
  const paths = new Set(files.map((f) => f.path));
  if (files.length === 0) problems.push('만들어진 파일이 하나도 없어요.');

  if ((kind === 'website' || kind === 'app') && !paths.has('index.html')) problems.push('시작 파일 index.html 이 없어요.');

  for (const f of files) {
    if (!f.content.trim()) problems.push(`${f.path}: 내용이 비어 있어요.`);
    if (f.path.endsWith('.html')) {
      if (!/<html[\s>]/i.test(f.content) || !/<\/html>/i.test(f.content)) problems.push(`${f.path}: <html> 시작·끝 태그가 없어요(내용이 잘렸을 수 있어요).`);
      const dir = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/') + 1) : '';
      for (const m of f.content.matchAll(/\b(?:src|href)\s*=\s*["']([^"'#?]+)["']/gi)) {
        const ref = m[1]!.trim();
        if (/^(?:[a-z]+:|\/\/|#|mailto:|tel:|data:|javascript:)/i.test(ref) || ref === '' || ref.startsWith('/')) continue;
        const target = normalize(dir + ref);
        if (target && !paths.has(target) && !paths.has(target.replace(/\/$/, '') + '/index.html')) problems.push(`${f.path}: 연결된 파일 "${ref}" 이(가) 없어요.`);
      }
      for (const m of f.content.matchAll(/<script(?![^>]*\bsrc=)(?![^>]*type=["']module["'])[^>]*>([\s\S]*?)<\/script>/gi)) {
        const err = jsError(m[1]!);
        if (err) problems.push(`${f.path} 안의 스크립트 문법 오류: ${err}`);
      }
    } else if (/\.(js|mjs|cjs)$/.test(f.path)) {
      if (!/^\s*(import|export)\s/m.test(f.content)) {
        const err = jsError(f.content);
        if (err) problems.push(`${f.path}: 자바스크립트 문법 오류: ${err}`);
      } else notes.push(`${f.path}: 모듈 파일이라 문법 검사는 건너뛰었어요.`);
    } else if (f.path.endsWith('.json')) {
      try {
        JSON.parse(f.content);
      } catch (e) {
        problems.push(`${f.path}: JSON 형식 오류 (${(e as Error).message.slice(0, 80)})`);
      }
    }
  }
  notes.push(`파일 ${files.length}개, 총 ${files.reduce((n, f) => n + f.content.length, 0).toLocaleString('ko-KR')}자`);
  return { ok: problems.length === 0, problems: problems.slice(0, 20), notes };
}

function normalize(p: string): string | null {
  const out: string[] = [];
  for (const part of p.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (!out.length) return null;
      out.pop();
    } else out.push(part);
  }
  return out.join('/');
}

function jsError(code: string): string | null {
  if (!code.trim()) return null;
  try {
    new Script(code); // 컴파일만 한다. runIn… 을 부르지 않으므로 실행되지 않는다.
    return null;
  } catch (e) {
    return (e as Error).message.slice(0, 120);
  }
}
