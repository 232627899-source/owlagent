/**
 * 备份口令（2026-09-16 用户拍板·可选）：用口令把保险库主钥加密成一份「封存件」，设了口令的备份包里只带封存件、不带明文主钥。
 * 没设口令＝照旧（备份照带明文主钥 + 设置页常驻提醒）——换电脑恢复后密钥照常能用，能力一分不减。
 *
 * 封存件（JSON·v1）：{ format, v, kdf: { name: 'scrypt', N, r, p, salt }, iv, tag, ct, kcv, createdAt }
 *  · 口令 → scrypt 派生 32 字节钥 → AES-256-GCM 加密主钥（64 位十六进制串）；头部参数整段作 AAD 绑定（改任何参数都解不开）。
 *  · kcv＝HMAC-SHA256(主钥, 固定标签) 的前 8 字节：不输口令也能判断「封存件里是不是本机这把钥」——同一台机器恢复不必再问口令；
 *    单向且只有 8 字节，不泄露主钥。
 *  · 解封先卡参数上限（恶意包用超大 N 能把机器内存拖垮），GCM 校验不过＝口令错或包被改过，一律如实报错、绝不写盘。
 * 口令本身绝不落盘、不进日志、不进 URL（红线）；本模块只做纯计算，不碰文件。
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

export const SEALED_KEY_FILE = '.vault-key.sealed.json';
export const SEALED_FORMAT = 'owlagent-sealed-vault-key';
/** 口令最短长度（离线暴力破解的第一道门槛；中文字也按一个字算）。 */
export const PASSPHRASE_MIN_LEN = 10;

const KDF = { N: 1 << 17, r: 8, p: 1 } as const; // 约 128MB 内存、单次数百毫秒：设口令与恢复各算一次，离线猜一个口令同样要这么久
const MAX_KDF = { N: 1 << 20, r: 16, p: 4 } as const; // 解封时接受的参数上限（防恶意包拖垮机器）
const KCV_LABEL = 'owlagent-vault-kcv-v1';
const KEY_HEX = /^[0-9a-f]{64}$/;

export interface SealedKey {
  format: typeof SEALED_FORMAT;
  v: 1;
  kdf: { name: 'scrypt'; N: number; r: number; p: number; salt: string };
  iv: string;
  tag: string;
  ct: string;
  kcv: string;
  createdAt: number;
}

/** 解封失败的分类：bad-format＝不是合法封存件；wrong-passphrase＝口令不对（或封存件被改过）。 */
export class SealError extends Error {
  constructor(readonly code: 'bad-format' | 'wrong-passphrase', message: string) {
    super(message);
  }
}

function derive(passphrase: string, salt: Buffer, kdf: { N: number; r: number; p: number }): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    // maxmem 按参数现算（128·N·r 再留一倍余量）：Node 默认 32MB 会把合法参数也拒掉
    scrypt(passphrase.normalize('NFC'), salt, 32, { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: 256 * kdf.N * kdf.r }, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}

/** 头部（除密文三件外的全部字段）按固定次序序列化，作 GCM 的 AAD。 */
function aad(s: Pick<SealedKey, 'format' | 'v' | 'kdf' | 'kcv' | 'createdAt'>): Buffer {
  return Buffer.from(JSON.stringify([s.format, s.v, s.kdf.name, s.kdf.N, s.kdf.r, s.kdf.p, s.kdf.salt, s.kcv, s.createdAt]), 'utf-8');
}

/** 主钥校验值（不需要口令）：两份封存件 / 本机主钥是不是同一把，比它就知道。 */
export function keyCheckValue(keyHex: string): string {
  return createHmac('sha256', Buffer.from(keyHex.toLowerCase(), 'hex')).update(KCV_LABEL).digest('hex').slice(0, 16);
}

/** 用口令封存主钥。口令太短直接拒（人话），主钥格式不对也拒。 */
export async function sealKeyHex(keyHex: string, passphrase: string, now: number = Date.now()): Promise<SealedKey> {
  const k = String(keyHex || '').toLowerCase();
  if (!KEY_HEX.test(k)) throw new Error('主密钥格式不对，没法封存');
  if ([...String(passphrase || '')].length < PASSPHRASE_MIN_LEN) throw new Error(`备份口令至少 ${PASSPHRASE_MIN_LEN} 个字`);
  const salt = randomBytes(16);
  const head: Pick<SealedKey, 'format' | 'v' | 'kdf' | 'kcv' | 'createdAt'> = {
    format: SEALED_FORMAT,
    v: 1,
    kdf: { name: 'scrypt', N: KDF.N, r: KDF.r, p: KDF.p, salt: salt.toString('hex') },
    kcv: keyCheckValue(k),
    createdAt: now,
  };
  const dk = await derive(passphrase, salt, KDF);
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', dk, iv);
  c.setAAD(aad(head));
  const ct = Buffer.concat([c.update(k, 'utf-8'), c.final()]);
  return { ...head, iv: iv.toString('hex'), tag: c.getAuthTag().toString('hex'), ct: ct.toString('hex') };
}

/** 读封存件（JSON 文本）→ 结构校验过了才返回，否则 null。不需要口令。 */
export function parseSealedKey(raw: string): SealedKey | null {
  let o: unknown;
  try {
    o = JSON.parse(raw);
  } catch {
    return null;
  }
  const s = o as Partial<SealedKey> | null;
  const hex = (v: unknown, len?: number): boolean => typeof v === 'string' && /^[0-9a-f]+$/.test(v) && (len === undefined || v.length === len);
  if (!s || s.format !== SEALED_FORMAT || s.v !== 1 || !s.kdf || s.kdf.name !== 'scrypt') return null;
  const { N, r, p } = s.kdf;
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) return null;
  if (N < 1024 || N > MAX_KDF.N || (N & (N - 1)) !== 0 || r < 1 || r > MAX_KDF.r || p < 1 || p > MAX_KDF.p) return null;
  if (!hex(s.kdf.salt, 32) || !hex(s.iv, 24) || !hex(s.tag, 32) || !hex(s.ct) || !hex(s.kcv, 16) || typeof s.createdAt !== 'number') return null;
  return s as SealedKey;
}

/** 用口令解封，回主钥（64 位十六进制）。口令不对 / 被改过 → SealError('wrong-passphrase')；格式不对 → SealError('bad-format')。 */
export async function unsealKeyHex(sealed: SealedKey | string, passphrase: string): Promise<string> {
  const s = typeof sealed === 'string' ? parseSealedKey(sealed) : parseSealedKey(JSON.stringify(sealed));
  if (!s) throw new SealError('bad-format', '备份里的钥匙封存件格式不对（不是本产品生成的，或文件已损坏）');
  let k: string;
  try {
    const dk = await derive(String(passphrase || ''), Buffer.from(s.kdf.salt, 'hex'), s.kdf);
    const d = createDecipheriv('aes-256-gcm', dk, Buffer.from(s.iv, 'hex'));
    d.setAAD(aad(s));
    d.setAuthTag(Buffer.from(s.tag, 'hex'));
    k = Buffer.concat([d.update(Buffer.from(s.ct, 'hex')), d.final()]).toString('utf-8');
  } catch {
    throw new SealError('wrong-passphrase', '备份口令不对（或封存件被改动过）——没有改动任何数据');
  }
  const a = Buffer.from(keyCheckValue(k), 'hex');
  const b = Buffer.from(s.kcv, 'hex');
  if (!KEY_HEX.test(k) || a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new SealError('wrong-passphrase', '备份口令不对（或封存件被改动过）——没有改动任何数据');
  }
  return k;
}
