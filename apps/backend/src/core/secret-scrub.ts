/**
 * 已经落了盘的密钥，开机后原地抹掉（2026-09-27 自检深挖）：飞书组件的报错曾把应用密钥整段带进启动输出（logs/backend-boot.out，
 * 由看护进程接后端的控制台输出写成），崩溃时又被抄进 diagnostics/…/现场.md、跟着打进备份包。源头已经堵上
 * （组件日志只取报错名字与原因、控制台输出统一脱敏、脱敏认得出转义引号），这里清旧账：
 *   · 只扫这几处：logs 下的 backend-boot.out / supervisor.log / app-*.log，diagnostics 下各次现场的 .md / .txt / .log；
 *   · 用日志同一套规则找密钥值，换成等长（按字节）星号，**原地覆写、文件长度一个字节不变**——看护进程还在往文件末尾追加时，
 *     覆写前面的字节不会挤掉它新写的内容；没有密钥的文件一个字节不碰；
 *   · 幂等（抹过的再扫一遍就没东西可抹了）；任何一个文件出错跳过，绝不连累开机。
 * 返回抹过的文件数与处数（写一行日志；密钥本身绝不进日志）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { maskSecretsSameLength } from './logger.js';

const MAX_BYTES = 64 * 1024 * 1024;

function candidates(appDataRoot: string): string[] {
  const out: string[] = [];
  const logs = path.join(appDataRoot, 'logs');
  try {
    for (const n of fs.readdirSync(logs)) {
      if (n === 'backend-boot.out' || n === 'supervisor.log' || /^app-\d{4}-\d{2}-\d{2}\.log$/.test(n)) out.push(path.join(logs, n));
    }
  } catch {
    /* 没有日志目录 */
  }
  const diag = path.join(appDataRoot, 'diagnostics');
  try {
    for (const d of fs.readdirSync(diag, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const dir = path.join(diag, d.name);
      for (const n of fs.readdirSync(dir)) if (/\.(md|txt|log)$/i.test(n)) out.push(path.join(dir, n));
    }
  } catch {
    /* 没有现场目录 */
  }
  return out;
}

/** 一个文件：有密钥就原地等长覆写。返回抹了几处（0＝没动）。 */
export function scrubFileInPlace(file: string): number {
  const st = fs.statSync(file);
  if (!st.isFile() || st.size === 0 || st.size > MAX_BYTES) return 0;
  const buf = fs.readFileSync(file);
  // 按单字节解码：一个字符就是一个字节，密钥（都是英文字母数字）照样认得出；文件里混着别的编码的乱码字节也不怕，字节一一对得上
  const text = buf.toString('latin1');
  const masked = maskSecretsSameLength(text, 'char');
  if (masked === text) return 0;
  const out = Buffer.from(masked, 'latin1');
  if (out.length !== buf.length) return 0; // 长度对不上绝不写（理论上不会发生）
  let hits = 0;
  for (let i = 0; i < out.length; i++) if (out[i] !== buf[i] && (i === 0 || out[i - 1] === buf[i - 1])) hits += 1;
  const fd = fs.openSync(file, 'r+');
  try {
    if (fs.fstatSync(fd).size < buf.length) return 0; // 读完之后被截短过：这次不写，下次开机再说
    fs.writeSync(fd, out, 0, out.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  return hits;
}

export function scrubLeakedSecrets(appDataRoot: string): { files: number; spots: number } {
  const res = { files: 0, spots: 0 };
  for (const f of candidates(appDataRoot)) {
    try {
      const n = scrubFileInPlace(f);
      if (n) {
        res.files += 1;
        res.spots += n;
      }
    } catch {
      /* 单个文件读写出错：跳过 */
    }
  }
  return res;
}
