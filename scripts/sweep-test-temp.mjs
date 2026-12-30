#!/usr/bin/env node
// 过期测试残留清扫（2026-09-20·已知问题第 11 条的根治）：
//   测试每跑一轮都会在系统临时目录里建数据根 / 隔离实例 / 临时包，跑崩或被杀的那些收不了尾——一天天攒下来。
//   真机实测：%TEMP% 攒到 44766 个条目（其中 38200 个是测试残留、最早 2026-09-11）后，
//   Windows 上每建一个临时文件都明显变慢，于是「机器越跑越慢 → 时序敏感的用例连片红 → 整趟套件被拖垮」：
//   后端全量连着四趟在不同位置无声中断、引擎全量从 785s 拖到超 1500s 被判卡死。清掉之后一切恢复正常。
//
// 口径（三条同时满足才删，缺一不删）：
//   ① 名字命中本项目测试专用前缀（见 TEST_PREFIXES）——别人的文件、系统自己的临时件一律不碰；
//   ② 就在系统临时目录**这一层**（绝不递归进别人的目录去找；删的时候才连同它自己的子树一起删）；
//   ③ 修改时间超过保留期（默认 6 小时）——正在跑的那趟、刚跑完还要看现场的那些一律留着。
// 另：失败现场目录（owl-test-artifacts）永远不碰——那是排障要看的东西。
// 删不掉（正被占用）只计数、不报错：清扫是顺手的事，绝不因此挡住测试。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 本项目测试专用的临时件前缀（各跑批器 / 隔离启动器 / 打包临时件都在这几族里）。 */
export const TEST_PREFIXES = ['owl-', 'owlagent-', 'oa-backup-', 'sup-x02-'];
/** 失败现场：留着给人看，永不清。 */
export const KEEP_NAMES = new Set(['owl-test-artifacts']);
/** 默认保留期：6 小时（正在跑的、刚跑完的都在这条线内）。 */
export const DEFAULT_KEEP_MS = 6 * 3600_000;

/** 这个名字是不是「本项目测试建的、可以清的」。 */
export function sweepable(name) {
  if (typeof name !== 'string' || !name) return false;
  if (KEEP_NAMES.has(name)) return false;
  return TEST_PREFIXES.some((p) => name.startsWith(p));
}

/**
 * 清一遍过期残留。返回 { scanned, removed, busy, freedBytes }（freedBytes 只统计直接量得到的文件，目录不递归统计）。
 * @param {{ dir?: string, keepMs?: number, now?: number, dryRun?: boolean }} opts
 *   dir 默认系统临时目录（测试里传沙盒目录，**绝不碰真临时目录**）；dryRun 只数不删。
 */
export function sweepTestTemp(opts = {}) {
  const dir = opts.dir || os.tmpdir();
  const keepMs = Number.isFinite(opts.keepMs) ? opts.keepMs : DEFAULT_KEEP_MS;
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const out = { scanned: 0, removed: 0, busy: 0, freedBytes: 0 };
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return out; // 临时目录读不了：清扫是顺手的事，不影响测试
  }
  for (const name of names) {
    out.scanned += 1;
    if (!sweepable(name)) continue;
    const full = path.join(dir, name);
    let st;
    try {
      st = fs.lstatSync(full); // lstat：符号链接按它自己算，绝不跟着链接跑到别处去删
    } catch {
      continue;
    }
    if (now - st.mtimeMs < keepMs) continue;
    if (opts.dryRun) {
      out.removed += 1;
      continue;
    }
    try {
      if (st.isDirectory()) fs.rmSync(full, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 });
      else fs.rmSync(full, { force: true });
      out.removed += 1;
      if (st.isFile()) out.freedBytes += st.size;
    } catch {
      out.busy += 1; // 正被别的进程占着：留着，下一趟再说
    }
  }
  return out;
}

/** 跑批器开跑前调它：清一遍并在有动作时打一行（一个都没清就一声不吭，免得刷屏）。 */
export function sweepBeforeTests(label) {
  const r = sweepTestTemp();
  if (r.removed) {
    console.log(`[${label}] 顺手清掉 ${r.removed} 个过期测试残留（临时目录共 ${r.scanned} 项${r.busy ? `·${r.busy} 个占用中留着` : ''}）`);
  }
  return r;
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  const dry = process.argv.includes('--dry-run');
  const r = sweepTestTemp({ dryRun: dry });
  console.log(`[sweep-test-temp] 临时目录 ${os.tmpdir()}：共 ${r.scanned} 项，${dry ? '可清' : '已清'} ${r.removed} 个${r.busy ? `，${r.busy} 个占用中` : ''}`);
}
