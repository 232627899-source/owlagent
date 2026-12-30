/**
 * 备份口令·备份包里的钥匙怎么放、恢复时钥匙怎么取回（2026-09-16 用户拍板「可选口令·没设照旧带钥匙 + 常驻提醒」）。
 *
 * 三种状态（keyProtectionState）：
 *  · plain  ——没设口令：备份照旧带明文主钥（换电脑恢复密钥照常能用），设置页常驻提醒「拿到备份文件的人能解开你的密钥」；
 *  · sealed ——设了口令且封存件与本机主钥是同一把：备份只带封存件，明文主钥（.vault-key / .bak / .corrupt-*）一律不进包；
 *  · stale  ——设过口令，但本机主钥后来换过（封存件已对不上）：绝不因此让备份失去恢复能力——这一轮照旧带明文主钥，
 *             并如实喊一声「口令保护失效，请重设一次备份口令」。
 *
 * 恢复（planRestoreKey）只看包里有什么，四条路：
 *  · 包里有明文主钥 → 行为与从前逐字节一致（照旧落位）；
 *  · 包里只有封存件、且与本机主钥同一把 → 不用口令（本机钥匙本来就对）；
 *  · 只有封存件、本机钥匙对不上 → 要口令：给了且对 → 把解开的主钥随同其余文件一起落位（同一批 rename）；没给 / 不对 → 拒绝、数据根一字不动；
 *  · 用户明说「口令忘了，钥匙不恢复、其余照常」→ 其余照常恢复，回执如实说模型 / 通道密钥要重填（多给一条路，不削能力）。
 * 口令只经请求体 / 请求头进来，绝不进日志、错误文案、URL 与回执（红线）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { SEALED_KEY_FILE, parseSealedKey, unsealKeyHex, SealError, type SealedKey } from '../core/vault-seal.js';

/** 明文主钥家族（主钥 + 备份 + 损坏留证）：设了口令且封存件有效时，这几份一律不进备份包。 */
export const PLAIN_KEY_FILE_RE = /^\.vault-key(?:\.bak|\.corrupt-[^/]*)?$/;

export type KeyProtection = 'plain' | 'sealed' | 'stale';

/** 读本机数据根里的封存件（没有 / 坏了 → null）。 */
export function readSealedKey(appDataRoot: string): SealedKey | null {
  try {
    return parseSealedKey(fs.readFileSync(path.join(appDataRoot, SEALED_KEY_FILE), 'utf-8'));
  } catch {
    return null;
  }
}

/** 当前的钥匙保护状态。localKcv＝本机主钥的校验值（保险库算，不经手主钥本身）。 */
export function keyProtectionState(appDataRoot: string, localKcv: string | null): KeyProtection {
  const sealed = readSealedKey(appDataRoot);
  if (!sealed) return 'plain';
  return localKcv && sealed.kcv === localKcv ? 'sealed' : 'stale';
}

/** 备份条目过滤器：只有 sealed 才剔掉明文主钥家族；plain / stale 返回 undefined＝全收（绝不让备份失去恢复能力）。手动下载与自动备份共用这一处。 */
export function backupKeyFilter(state: KeyProtection): ((rel: string) => boolean) | undefined {
  return state === 'sealed' ? (rel) => !PLAIN_KEY_FILE_RE.test(rel) : undefined;
}

/** 备份清单按保护状态过滤（口径见 backupKeyFilter）。 */
export function filterBackupRels(rels: string[], state: KeyProtection): string[] {
  const keep = backupKeyFilter(state);
  return keep ? rels.filter(keep) : rels;
}

export type RestoreKeyPlan =
  | { mode: 'plain' } // 包里带着明文主钥：照旧
  | { mode: 'none' } // 包里没有钥匙相关的东西（旧式交接包等）：照旧
  | { mode: 'same-machine' } // 只有封存件、就是本机这把：本机钥匙本来就对，不注入
  | { mode: 'unsealed'; inject: Array<{ name: string; data: Buffer }> } // 口令解开：随同其余文件一起落位
  | { mode: 'skipped'; note: string } // 用户明说不恢复钥匙
  | { mode: 'refuse'; code: 'passphrase-required' | 'passphrase-wrong' | 'sealed-broken'; error: string };

/**
 * 恢复前定下「钥匙怎么办」（此时数据根还一字未动；拒绝就直接回 400）。
 * names＝包里的条目名；readSealed＝把包里的封存件读出来（只在需要时调）；localKcv＝本机主钥校验值。
 */
export async function planRestoreKey(opts: {
  names: string[];
  readSealed: () => Promise<string | null>;
  localKcv: string | null;
  passphrase?: string;
  skipKey?: boolean;
}): Promise<RestoreKeyPlan> {
  if (opts.names.some((n) => n === '.vault-key')) return { mode: 'plain' };
  if (!opts.names.includes(SEALED_KEY_FILE)) return { mode: 'none' };
  const raw = await opts.readSealed();
  const sealed = raw ? parseSealedKey(raw) : null;
  if (!sealed) {
    if (opts.skipKey) return { mode: 'skipped', note: '备份里的钥匙封存件读不出来，按你的选择没恢复钥匙：模型、通道等密钥需要重新填一次。' };
    return { mode: 'refuse', code: 'sealed-broken', error: '备份里的钥匙封存件读不出来（包可能损坏）——没有改动任何数据。可以选「钥匙不恢复、其余照常恢复」。' };
  }
  if (opts.localKcv && sealed.kcv === opts.localKcv) return { mode: 'same-machine' };
  if (opts.skipKey) return { mode: 'skipped', note: '按你的选择没恢复钥匙：模型、通道等密钥需要重新填一次（其余数据已照常恢复）。' };
  if (!opts.passphrase) {
    return { mode: 'refuse', code: 'passphrase-required', error: '这份备份设了备份口令：请输入口令再恢复（口令忘了也可以选「钥匙不恢复、其余照常恢复」）——没有改动任何数据。' };
  }
  try {
    const keyHex = await unsealKeyHex(sealed, opts.passphrase);
    const data = Buffer.from(keyHex, 'utf-8');
    return { mode: 'unsealed', inject: [{ name: '.vault-key', data }, { name: '.vault-key.bak', data }] };
  } catch (e) {
    if (e instanceof SealError && e.code === 'bad-format') {
      return { mode: 'refuse', code: 'sealed-broken', error: e.message };
    }
    return { mode: 'refuse', code: 'passphrase-wrong', error: '备份口令不对——没有改动任何数据。' };
  }
}
