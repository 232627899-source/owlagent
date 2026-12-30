/**
 * 这台电脑上没有的盘 → 按系统盘同样的位置办（2026-09-26 用户：用户电脑或云服务器可能只有 C 盘——路径照别的电脑写成了 D 盘时，
 * 「不单单是提示错误并建议其他位置，而是直接写入 C 盘」，并告诉用户改到了哪）。
 * 与引擎 fsafety.remap_missing_drive 同一把尺：只管 Windows 带盘符的绝对路径；这台电脑本就有这个盘 / 相对路径 / 别的系统 → 原样不动。
 * 只给「往哪写」的设置用（删除类绝不替换盘符）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 系统盘（Windows 的 SystemDrive，一般是 C:）。 */
export function systemDrive(): string {
  return (process.env.SystemDrive || 'C:').replace(/[\\/]+$/, '') || 'C:';
}

/** 盘符这台电脑上没有（或没接上）→ 换成系统盘同样的位置并给一句说明；其余原样返回、说明为空。 */
export function remapMissingDrive(p: string): { path: string; note: string } {
  let s = String(p || '').trim();
  // macOS / Linux 上习惯写 ~/Documents/资料：展开成主目录。不展开的话，会在程序目录里建出一个名字就叫「~」的文件夹。
  if (process.platform !== 'win32') s = s.replace(/^~(?=\/|$)/, () => os.homedir());
  const m = /^([a-zA-Z]):(?:[\\/]|$)/.exec(s);
  const sys = systemDrive();
  if (process.platform !== 'win32' || !m || `${m[1].toUpperCase()}:` === sys.slice(0, 2).toUpperCase()) return { path: s, note: '' };
  try {
    if (fs.existsSync(`${m[1]}:\\`)) return { path: s, note: '' };
  } catch {
    return { path: s, note: '' }; // 查不了就当有、照原样走
  }
  const next = sys + (s.slice(2) || '\\');
  return { path: next, note: `这台电脑上没有 ${m[1].toUpperCase()} 盘（或没接上），已直接改用 ${sys.slice(0, 1).toUpperCase()} 盘同样的位置：${next}` };
}

/**
 * 用户手填的位置在这台电脑上能不能用；能用返回空串，不能用返回可以直接给用户看的原因。
 * 必须是完整路径：引擎的工作目录是程序目录，相对路径会把用户的资料写进程序里，升级时一起被换掉。
 */
export function localPathProblem(p: string): string {
  if (!p) return '';
  if (process.platform !== 'win32' && (/^[a-zA-Z]:[\\/]/.test(p) || p.startsWith('\\\\'))) return `「${p}」是 Windows 电脑上的位置，这台电脑上没有。请重新选择文件夹。`;
  return path.isAbsolute(p) ? '' : `「${p}」不是完整的位置。请填写完整路径，或点「浏览」选择文件夹。`;
}
