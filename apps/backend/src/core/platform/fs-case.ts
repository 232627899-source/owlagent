/**
 * 「这块盘分不分大小写」的唯一真源（2026-12-23 跨平台版）。
 *
 * 归属判断（别人的目录会不会和我的目录其实是同一个）必须和磁盘的真实行为一致：
 *  · 判松了：不分大小写的盘上 Alice 与 alice 是同一个目录，却当成两个，互相看得见文件；
 *  · 判严了反着用也出事：分大小写的盘上把 Alice 当成 alice，会让一个人进到另一个人的目录。
 * 所以按盘实测，不按系统名猜——macOS 默认不分、但可以格式化成分大小写的；Linux 默认分、但挂上来的 exFAT 不分。
 * Windows 恒为不分（行为与改动前逐字相同，不做探测）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

/** 每个设备号只测一次；测不出的不记，下次再测。 */
const byDevice = new Map<number, boolean>();
/** 同一个锚点短时间内反复问（清理时逐个文件比对）不必每次都碰盘；几秒就过期，换盘、重新挂载后很快跟上。 */
const byAnchor = new Map<string, { at: number; folds: boolean }>();
const ANCHOR_TTL_MS = 5_000;
const ANCHOR_MAX = 500;

function swapCase(s: string): string {
  return s.replace(/[A-Za-z]/g, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));
}

/** 把 dir/name 的大小写反过来再看：是同一个文件＝不分；看不到＝分。null＝这个名字说明不了问题。 */
function probeByName(dir: string, name: string, siblings?: ReadonlySet<string>): boolean | null {
  const other = swapCase(name);
  if (other === name) return null;
  if (siblings?.has(other)) return false; // 两种写法并排存在，只有分大小写的盘才做得到
  try {
    const a = fs.lstatSync(path.join(dir, name));
    try {
      const b = fs.lstatSync(path.join(dir, other));
      return a.ino === b.ino && a.dev === b.dev;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'ENOENT' ? false : null;
    }
  } catch {
    return null;
  }
}

function probe(dir: string): boolean | null {
  // ① 只读：目录里现成的名字最说明问题，不写任何东西
  try {
    const names = fs.readdirSync(dir);
    const set = new Set(names);
    for (const name of names.slice(0, 50)) {
      const r = probeByName(dir, name, set);
      if (r !== null) return r;
    }
  } catch {
    /* 没权限列目录：试下一招 */
  }
  // ② 目录自己的名字（只有和上级在同一块盘上才算数，挂载点的名字属于上级那块盘）
  const parent = path.dirname(dir);
  try {
    if (parent !== dir && fs.statSync(parent).dev === fs.statSync(dir).dev) {
      const r = probeByName(parent, path.basename(dir));
      if (r !== null) return r;
    }
  } catch {
    /* 试下一招 */
  }
  // ③ 空目录：放一个探针文件再看，看完就删
  const name = `.owl-case-${randomBytes(6).toString('hex')}`;
  try {
    fs.writeFileSync(path.join(dir, name), '', { flag: 'wx', mode: 0o600 });
    try {
      return probeByName(dir, name);
    } finally {
      fs.unlinkSync(path.join(dir, name));
    }
  } catch {
    return null;
  }
}

/** 离 p 最近的、真实存在的那个目录。 */
function nearestExistingDir(p: string): string | null {
  for (let cur = path.resolve(p); ; ) {
    try {
      if (fs.statSync(cur).isDirectory()) return cur;
    } catch {
      /* 还不存在：往上一级找 */
    }
    const up = path.dirname(cur);
    if (up === cur) return null;
    cur = up;
  }
}

/** anchor 所在的那块盘是不是不分大小写。实在测不出时按该系统的出厂默认算。 */
export function foldsCase(anchor: string): boolean {
  if (process.platform === 'win32') return true;
  const now = Date.now();
  const hit = byAnchor.get(anchor);
  if (hit && now - hit.at < ANCHOR_TTL_MS && now >= hit.at) return hit.folds;
  const folds = measure(anchor);
  if (byAnchor.size >= ANCHOR_MAX) byAnchor.clear();
  byAnchor.set(anchor, { at: now, folds });
  return folds;
}

function measure(anchor: string): boolean {
  const fallback = process.platform === 'darwin';
  const dir = nearestExistingDir(anchor);
  if (!dir) return fallback;
  let dev: number;
  try {
    dev = fs.statSync(dir).dev;
  } catch {
    return fallback;
  }
  const known = byDevice.get(dev);
  if (known !== undefined) return known;
  const measured = probe(dir);
  if (measured === null) return fallback;
  byDevice.set(dev, measured);
  return measured;
}

/**
 * 把一段名字折成「在 anchor 那块盘上是不是同一个」的比较键。
 * 不分大小写的苹果磁盘同时也不分 Unicode 组合形式（é 的两种写法是同一个文件），所以一并归成 NFC。
 */
export function foldNameKey(name: string, anchor: string): string {
  if (process.platform === 'win32') return name.toLowerCase();
  return foldsCase(anchor) ? name.normalize('NFC').toLowerCase() : name;
}

/** 路径比较键（调用方自己先解析好真实路径）。 */
export function foldPathKey(p: string): string {
  return foldNameKey(p, p);
}
