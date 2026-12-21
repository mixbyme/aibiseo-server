import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * 사용자 AI 키 암호화 (AES-256-GCM). 비밀값은 서버 환경 변수(AI_KEY_ENCRYPTION_SECRET)나
 * 로컬 개발이면 server/.local/key-secret 에만 있다. DB 가 새어도 키 본문은 읽을 수 없다.
 * 저장 형식: v1.<iv>.<tag>.<암호문> (모두 base64url)
 */
export class KeyBox {
  private readonly key: Buffer;

  constructor(secret: string) {
    const key = Buffer.from(secret, 'base64url');
    if (key.length !== 32) throw new Error('AI_KEY_ENCRYPTION_SECRET 은 32바이트(base64url)여야 합니다');
    this.key = key;
  }

  static generateSecret(): string {
    return randomBytes(32).toString('base64url');
  }

  seal(plain: string, context: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(context)); // 다른 사용자 행으로 옮겨 붙여도 풀리지 않게 사용자·공급자를 묶는다
    const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), ct.toString('base64url')].join('.');
  }

  open(sealed: string, context: string): string {
    const [v, iv, tag, ct] = sealed.split('.');
    if (v !== 'v1' || !iv || !tag || !ct) throw new Error('알 수 없는 암호문 형식');
    const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(iv, 'base64url'));
    decipher.setAAD(Buffer.from(context));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(ct, 'base64url')), decipher.final()]).toString('utf8');
  }
}
