/**
 * 放敏感临时件（备份包、恢复包、交接包）的私有临时目录（2026-12-23 跨平台版）。
 *
 * 这些包里可能带着主密钥。Linux 的 /tmp 是全机共用、人人可读的，直接在里面建一个名字猜得到的文件，
 * 同机的其他用户既能读走，也能抢先放一个同名链接把内容引到别处。所以：
 *  · 每次新建一个只有本人能进的目录（mkdtemp，0700，名字随机），包放在里面；
 *  · 用完整个目录删掉；进程被杀留下的，由 sweepPrivateTmp 过了时限再清。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface PrivateTmp {
  dir: string;
  /** 目录里的一个文件路径。 */
  file(name: string): string;
  /** 删掉整个目录（可重复调；删不掉不抛）。 */
  dispose(): void;
}

/** 建一个私有临时目录：<系统临时目录>/<prefix><进程号>-<随机六位>。 */
export function makePrivateTmp(prefix: string): PrivateTmp {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}${process.pid}-`));
  return {
    dir,
    file: (name) => path.join(dir, name),
    dispose: () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* 正被占用就留给下次清扫 */
      }
    },
  };
}

/** 清掉以前留下的私有临时目录：只认 makePrivateTmp 起的名字、是真目录、且超过 maxAgeMs 没动过。 */
export function sweepPrivateTmp(prefix: string, maxAgeMs: number): void {
  const re = new RegExp(`^${prefix.replace(/[^A-Za-z0-9_-]/g, '\\$&')}\\d+-[A-Za-z0-9]{6}$`);
  let names: string[];
  try {
    names = fs.readdirSync(os.tmpdir());
  } catch {
    return; // 临时目录读不了：不影响正事
  }
  for (const n of names) {
    if (!re.test(n)) continue;
    const p = path.join(os.tmpdir(), n);
    try {
      const st = fs.lstatSync(p); // 不跟随链接：别人放的同名链接绝不碰
      if (st.isDirectory() && Date.now() - st.mtimeMs > maxAgeMs) fs.rmSync(p, { recursive: true, force: true });
    } catch {
      /* 正被占用 / 是别人的：跳过 */
    }
  }
}
