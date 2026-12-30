import { scrypt, scryptSync, randomBytes, timingSafeEqual } from 'node:crypto';

const KEYLEN = 64;
const SALT_BYTES = 16;

export const MIN_PASSWORD_LENGTH = 6;

/** 强口令哈希：scrypt + 每用户随机盐（09 篇 1.1，绝不明文存储）。 */
export function hashPassword(password: string): { hash: string; salt: string } {
  const salt = randomBytes(SALT_BYTES).toString('hex');
  const hash = scryptSync(password, salt, KEYLEN).toString('hex');
  return { hash, salt };
}

/** 校验口令，用恒定时间比较防时序攻击（09 篇 1.1）。 */
export function verifyPassword(password: string, hash: string, salt: string): boolean {
  let candidate: Buffer;
  try {
    candidate = scryptSync(password, salt, KEYLEN);
  } catch {
    return false;
  }
  return matches(candidate, hash);
}

/** 多人同时登录时，将耗时计算交给线程池，口令格式和比较方式与已有账号一致。 */
export async function verifyPasswordAsync(password: string, hash: string, salt: string): Promise<boolean> {
  try {
    const candidate = await new Promise<Buffer>((resolve, reject) => {
      scrypt(password, salt, KEYLEN, (err, key) => err ? reject(err) : resolve(key));
    });
    return matches(candidate, hash);
  } catch {
    return false;
  }
}

function matches(candidate: Buffer, hash: string): boolean {
  const known = Buffer.from(hash, 'hex');
  if (candidate.length !== known.length) return false;
  return timingSafeEqual(candidate, known);
}
