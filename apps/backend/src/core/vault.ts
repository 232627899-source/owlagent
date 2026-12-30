import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { writeTextAtomic } from './safe-store.js';
import { createLogger } from './logger.js';
import { keyCheckValue, sealKeyHex, type SealedKey } from './vault-seal.js';

const log = createLogger('vault');
const ALGO = 'aes-256-gcm';

/**
 * macOS / Linux：主密钥文件若能被同机其他用户读到，收成只有本人可读并记一笔。
 * 老版本一键恢复、手工拷贝过来的都可能是 0644。只改权限，内容一个字节不动。
 */
function tightenKeyFile(file: string): void {
  if (process.platform === 'win32') return;
  try {
    if ((fs.statSync(file).mode & 0o077) === 0) return;
    fs.chmodSync(file, 0o600);
    log.warn(`${path.basename(file)} 原来同机的其他用户也能读，已改成只有本人可读`);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log.warn(`${path.basename(file)} 的权限没能收紧（${(e as Error).message}）——请确认它只有本人可读`);
  }
}

/** 自检探针明文（T108）：构造时加密一份留在内存，之后随时解回来核对——主钥被换 / 坏了当场现形。 */
const PROBE = 'owlagent-vault-probe';
/** `.corrupt-<ts>` 时间戳：冒号与点全换连字符（Windows 文件名安全），与 core/safe-store 的口径一致。 */
function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}
/** 合法主钥＝64 位十六进制。只判长度会放过 64 个 z：Buffer.from(…,'hex') 会得到不足 32 字节的钥，
 *  之后每次 createCipheriv 都抛 Invalid key length，且**不会**走生成新钥的分支（旧代码的真 bug）。 */
const KEY_HEX = /^[0-9a-fA-F]{64}$/;

/**
 * 密钥保险库（07 篇 2.5）：对 API Key 等敏感值用 AES-256-GCM 对称加密落盘。
 * 主密钥单独存于应用数据根的 `.vault-key`（严格权限），自动生成，并同步留一份 `.vault-key.bak`。
 * 加密串格式：`iv:authTag:cipherText`（均 hex）。
 *
 * ★T108 铁则：**任何情况下都不覆盖一把还活着的主钥**。旧实现的 catch 把 EACCES（杀软锁文件）/
 * EBUSY（同步盘占用）/ EIO 一并当成「文件不存在」，直接原地写一把新钥盖上去——全用户 models.json 里的
 * API Key、渠道密钥就此一次性全部解不开。现在只有 ENOENT 才准生成新钥。
 */
export class Vault {
  /** 主钥。除构造外只有 reloadFromDisk 会换它（一键恢复把另一台机器的 .vault-key 换进来之后）。 */
  private key: Buffer;
  /** 探针密文（构造时算一次、换钥时随新钥重算，供 selfTest 解回来核对）。 */
  private probe: string;
  /**
   * 主密钥出过问题时的人话说明（正常为 ''）。bootstrap 读它写启动告警。
   * 只描述现象与自救路径，**绝不含任何密钥字节**。
   */
  readonly corruptNotice: string = '';
  /** 主密钥文件绝对路径（自检要回读它比对）。 */
  private readonly keyFile: string;

  constructor(appDataRoot: string) {
    this.keyFile = path.join(appDataRoot, '.vault-key');
    for (const f of [this.keyFile, `${this.keyFile}.bak`]) tightenKeyFile(f);
    const r = this.loadOrCreateKey(this.keyFile);
    this.key = r.key;
    this.corruptNotice = r.notice;
    this.probe = this.encrypt(PROBE);
  }

  /** 读一把合法主钥；读不到 / 不合法按 T108 口径处置，**绝不覆盖一把还活着的主钥**。 */
  private loadOrCreateKey(file: string): { key: Buffer; notice: string } {
    const bak = `${file}.bak`;
    const readKey = (f: string): Buffer | null => {
      const hex = fs.readFileSync(f, 'utf-8').trim(); // 抛错由调用方分辨 ENOENT / 其它 IO
      return KEY_HEX.test(hex) ? Buffer.from(hex, 'hex') : null;
    };
    const tryBak = (): Buffer | null => {
      try {
        return readKey(bak);
      } catch {
        return null;
      }
    };
    const genFresh = (): Buffer => {
      const k = randomBytes(32);
      writeTextAtomic(file, k.toString('hex'), { secret: true });
      // 首次生成即留一份备份：主钥只此一份＝任何一次文件事故都让全部密文永久报废（T108）。
      try {
        writeTextAtomic(bak, k.toString('hex'), { secret: true });
      } catch {
        /* 备份写不成不挡启动，主钥已就位 */
      }
      return k;
    };

    let raw: Buffer | null;
    try {
      raw = readKey(file);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return { key: genFresh(), notice: '' }; // ← 只有真不存在才生成新钥
      // 文件很可能好端端躺着（被占用 / 没权限）：**绝不写盘覆盖**。
      const fromBak = tryBak();
      if (fromBak) {
        return {
          key: fromBak,
          notice: `主密钥暂时读不到（${code ?? 'IO'}），本轮改用备份 .vault-key.bak 启动——已配置的密钥照常可用；请排除文件占用 / 权限问题后重启。原件一字未动。`,
        };
      }
      // 备份也够不着：用一把只在内存里的临时钥启动（不落盘），如实说清后果。
      // 抛异常让后端起不来是更大的弱化（整机不可用），所以照常起、把话说清。
      return {
        key: randomBytes(32),
        notice: `主密钥暂时读不到（${code ?? 'IO'}）且没有可用备份：本轮已用临时密钥启动，已配置的模型密钥 / 渠道密钥这一轮解不开（原件一字未动、没有被覆盖）。请排除占用或权限问题后重启即可恢复。`,
      };
    }
    if (raw) return { key: raw, notice: '' }; // ← 合法：一个字节都不写回（mtime / 内容原样）

    // 读到了但不是 64 位十六进制＝损坏：先把原件原样保留下来，再想办法恢复。
    const kept = `${file}.corrupt-${stamp()}`;
    try {
      fs.renameSync(file, kept);
    } catch {
      /* 改不了名也继续——下面无论如何不会动原件以外的东西 */
    }
    const fromBak = tryBak();
    if (fromBak) {
      // 先试备份：能恢复就恢复——「已有密文还能解开」这条能力被救回来了（直接生成新钥等于一刀砍掉它）。
      try {
        writeTextAtomic(file, fromBak.toString('hex'), { secret: true });
      } catch {
        /* 写不回也能跑完这一轮 */
      }
      return {
        key: fromBak,
        notice: `主密钥损坏：原件已保留为 ${path.basename(kept)}，已自动从备份 .vault-key.bak 恢复——已配置的密钥照常可用。`,
      };
    }
    return {
      key: genFresh(),
      notice: `主密钥损坏：原件已保留为 ${path.basename(kept)}，备份也不可用，已生成新主密钥。此前加密保存的模型密钥 / 渠道密钥都解不开了，请在「模型」等面板重新填一次；若手上有旧备份，把它改名回 .vault-key 后重启即可恢复。`,
    };
  }

  encrypt(plaintext: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv(ALGO, this.key, iv);
    const ct = Buffer.concat([cipher.update(plaintext, 'utf-8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${iv.toString('hex')}:${tag.toString('hex')}:${ct.toString('hex')}`;
  }

  decrypt(encrypted: string): string {
    const [ivh, tagh, cth] = encrypted.split(':');
    if (!ivh || !tagh || !cth) throw new Error('密文格式错误');
    const decipher = createDecipheriv(ALGO, this.key, Buffer.from(ivh, 'hex'));
    decipher.setAuthTag(Buffer.from(tagh, 'hex'));
    const pt = Buffer.concat([decipher.update(Buffer.from(cth, 'hex')), decipher.final()]);
    return pt.toString('utf-8');
  }

  /**
   * 保险库自检（T108）：①探针能否解回来（主钥在内存里是否还自洽）；
   * ②盘上的 .vault-key 是否仍是启动时那一把（被外部换掉＝重启后全部密文解不开，得提前说）。
   * 纯只读、永不抛。
   */
  selfTest(): { ok: boolean; error?: string } {
    try {
      if (this.decrypt(this.probe) !== PROBE) return { ok: false, error: '探针解密结果不符' };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
    try {
      const onDisk = fs.readFileSync(this.keyFile, 'utf-8').trim();
      if (!KEY_HEX.test(onDisk)) return { ok: false, error: '盘上的 .vault-key 已不是合法主密钥（重启后密文将解不开）' };
      if (onDisk !== this.key.toString('hex')) return { ok: false, error: '盘上的 .vault-key 与内存中的不是同一把（重启后密文将解不开）' };
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      return {
        ok: false,
        error:
          code === 'ENOENT'
            ? '.vault-key 已不在盘上（重启后密文将解不开，请从 .vault-key.bak 恢复）'
            : `读不到 .vault-key（${code ?? 'IO'}）`,
      };
    }
    return { ok: true };
  }

  /**
   * 从盘上重读主钥（2026-09-15·一键恢复 / 交接包落位后的热加载）：恢复包来自另一台机器时，盘上换成了那台的 .vault-key
   * 与用它加密的模型库 / 通道凭据，内存里却还是本机旧钥——所有密文静默解不开，回执却说「无需重启」。
   * 口径与 T108 一致：只认 64 位十六进制合法主钥；同一把什么都不做（返回 false）；读不到 / 不合法**绝不替换内存里的好钥、
   * 绝不生成新钥、绝不改盘**，抛人话错误让回执如实说「重启一次」。换上了返回 true，探针随新钥重算、自检照常。
   */
  reloadFromDisk(): boolean {
    let hex: string;
    try {
      hex = fs.readFileSync(this.keyFile, 'utf-8').trim();
    } catch (e) {
      throw new Error(`读不到 .vault-key（${(e as NodeJS.ErrnoException).code ?? 'IO'}），内存里的主钥没有换`);
    }
    if (!KEY_HEX.test(hex)) throw new Error('盘上的 .vault-key 不是合法主密钥，内存里的主钥没有换');
    if (hex.toLowerCase() === this.key.toString('hex')) return false;
    this.key = Buffer.from(hex, 'hex');
    this.probe = this.encrypt(PROBE);
    return true;
  }

  /** 本机主钥的校验值（备份口令：判断封存件是不是本机这把钥；单向、只有 8 字节，不泄露主钥）。 */
  kcv(): string {
    return keyCheckValue(this.key.toString('hex'));
  }

  /** 用备份口令把主钥封存（主钥本身不出这个类；口令只参与这一次计算，绝不落盘、不进日志）。 */
  sealWith(passphrase: string): Promise<SealedKey> {
    return sealKeyHex(this.key.toString('hex'), passphrase);
  }
}

// ★T108 保险库真源（模块级单例）：代理 / VPN 凭据加密与健康自检都要用同一把主钥，
//   而它们的初始化时机分散在 bootstrap 各处——由 bootstrap 建好后注册一次，其余模块只读。
let active: Vault | null = null;
export function setActiveVault(v: Vault): void {
  active = v;
}
/** 当前保险库（bootstrap 未注册时为 null——调用方须自行降级，绝不因此崩）。 */
export function activeVault(): Vault | null {
  return active;
}

/** 一键恢复 / 交接包落位后的热加载登记项：盘上主钥换了就当场换上（登记在最前——后面各件读到的密文都得先有对的钥）。 */
export function vaultInvalidator(v: Vault): { name: string; run: () => boolean } {
  return { name: '密钥保险库', run: () => v.reloadFromDisk() };
}
