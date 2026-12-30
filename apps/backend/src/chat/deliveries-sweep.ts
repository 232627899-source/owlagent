import fs from 'node:fs';
import { clampInt } from '../core/strbits.js';
import path from 'node:path';
import { resolveAppDataRoot } from '../config/paths.js';
import { createLogger } from '../core/logger.js';

const log = createLogger('deliveries-sweep');

/**
 * 云部署版「交付文件夹」自动清理（用户 2026-06-24 · 超留存期真删·释放磁盘）。
 *
 * 背景：云端多用户共用一台机、长期无人值守，生成的各类文档按「用户/角色」两层堆在
 *   <数据根>/deliveries/<用户>/<角色>/ 里，时间久了越积越满、吃满服务器磁盘。
 *   用户拍板：**超过留存期（默认 60 天）的旧产物直接真删、释放磁盘**。
 *   （先前曾设计「挪进回收夹只挪不删」，但那并不释放磁盘——文件换个夹子仍占着；用户指出其
 *    「多此一举」，故按他的判断改为到期真删。60 天足够长，给用户充分时间先把要的东西下载走。）
 *
 * 安全红线（删除是不可逆高危操作，宁可少删不可误删；照搬 cleanup/store 口径）：
 *   ① 只在 deliveries 根内遍历/删除；账号/记忆/配置/密钥都在该目录**之外**，天然隔离、永不触碰。
 *   ② 绝不跟随符号链接当目录递归（只 isDirectory 入栈、isFile 才作候选；软链/管道/设备一律不删）。
 *   ③ 每一步都再校验路径仍以 deliveries 根**带分隔符前缀**开头（挡 ../ 穿越/越界/软链父路径逃逸）。
 *   ④ 删前最终闸门：resolve 后仍在 deliveries 根内、确属普通文件、**非敏感名**（万一有人误把密钥/
 *      凭据/数据库放进交付夹，即便过期也绝不删）；再 lstat 一次确认仍是普通文件（防 TOCTOU）。
 *   ⑤ 删除全程**写审计日志**（删了哪条相对路径、几天龄期、释放多少字节），有据可查。
 *   ⑥ dryRun 预览模式只算不删。
 *
 * 纯标准库；路径全部运行时以应用数据根锚定、可移植。仅云端有意义（本机版文档落用户真实桌面、
 * 无此交付夹），故启用与否由 bootstrap 按 OWLAGENT_PUBLIC_MODE 把关；本函数保持纯净、可脱机自验。
 */

/** 默认留存天数（用户定 60）。 */
const DEFAULT_RETENTION_DAYS = 60;
const MIN_DAYS = 1;
const MAX_DAYS = 3650;
/** 单次遍历的文件数硬上限（极端目录防失控；正常远不及）。 */
const MAX_WALK = 200_000;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 敏感名兜底（命中即绝不删除）：交付夹本只放成品文档/图片/音视频，理论上永不出现这些；
 * 万一有人误放，也绝不删凭据/密钥/数据库/环境文件。按 basename 测试。
 */
const SENSITIVE: RegExp[] = [
  /\.env$/i,
  /\.env\./i,
  /\.vault-key(?:\.|$)/i, // T108：连 .vault-key.bak / .vault-key.corrupt-* 一起护住（主钥备份丢了＝全部密文报废）
  /\.(db|sqlite|sqlite3)$/i,
  /\.(key|pem|p12|pfx|crt|cer)$/i,
];
function isSensitive(base: string): boolean {
  return SENSITIVE.some((re) => re.test(base));
}

export interface SweepResult {
  /** 实际生效的留存天数（夹紧到 [1,3650]）。 */
  retentionDays: number;
  /** 只算不删（预览）。后台自动维护默认 false（真删）。 */
  dryRun: boolean;
  /** 遍历到的成品文件数。 */
  scanned: number;
  /** 真删的文件数（dryRun 时为"将删"）。 */
  deletedCount: number;
  /** 释放的合计字节（dryRun 时为"将释放"）。 */
  freedBytes: number;
  /** 因安全/异常跳过、绝不删的文件数（含敏感名豁免；透明计数）。 */
  skipped: number;
}

/** 把任意天数输入夹紧到安全范围（默认 60，下限 1 防误删当天产物；钳制本体已归一 core/strbits）。 */
function clampDays(v: unknown): number {
  return clampInt(v, DEFAULT_RETENTION_DAYS, MIN_DAYS, MAX_DAYS);
}

/** 目录的"带分隔符前缀"，用于严格前缀包含校验（防 deliveries-evil 这类同前缀越界）。 */
function withPrefix(p: string): string {
  return p.endsWith(path.sep) ? p : p + path.sep;
}

/**
 * 扫一遍交付夹，把超过留存期的旧产物**真删、释放磁盘**（删除是高危·全程审计+敏感豁免）。
 * @param opts.appDataRoot 应用数据根（缺省＝运行时 resolveAppDataRoot()，测试可指向临时目录）。
 * @param opts.retentionDays 留存天数（夹紧到 [1,3650]，默认 60）。
 * @param opts.dryRun true＝只算不删（预览）；缺省 false（后台自动维护真删）。
 */
export function sweepDeliveries(
  opts: { appDataRoot?: string; retentionDays?: unknown; dryRun?: boolean } = {},
): SweepResult {
  const appRoot = opts.appDataRoot ? path.resolve(opts.appDataRoot) : resolveAppDataRoot();
  const retentionDays = clampDays(opts.retentionDays ?? DEFAULT_RETENTION_DAYS);
  const dryRun = opts.dryRun === true;
  const root = path.resolve(path.join(appRoot, 'deliveries'));
  const rootPrefix = withPrefix(root);
  const cutoff = Date.now() - retentionDays * DAY_MS;

  const result: SweepResult = {
    retentionDays,
    dryRun,
    scanned: 0,
    deletedCount: 0,
    freedBytes: 0,
    skipped: 0,
  };
  if (!fs.existsSync(root)) return result;

  // 先收集候选（超期、非敏感的普通文件），再逐个删——分离更清晰、便于审计。
  const candidates: { abs: string; bytes: number; ageDays: number }[] = [];
  let count = 0;
  const stack: string[] = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue; // 单目录不可读，跳过不致命
    }
    for (const ent of entries) {
      if (count >= MAX_WALK) {
        log.warn(`交付夹遍历达到上限 ${MAX_WALK}，提前停止（目录异常庞大）`);
        stack.length = 0;
        break;
      }
      const abs = path.join(dir, ent.name);
      // 双保险：拼出来的路径必须仍在根内（理论上必然，防御未知边角）。
      if (abs !== root && !path.resolve(abs).startsWith(rootPrefix)) continue;
      if (ent.isDirectory()) {
        stack.push(abs);
        continue;
      }
      if (!ent.isFile()) continue; // 软链/管道/设备等一律不当作可删文件
      count++;
      result.scanned++;
      let st: fs.Stats;
      try {
        st = fs.statSync(abs);
      } catch {
        continue;
      }
      if (!st.isFile()) continue;
      if (isSensitive(ent.name)) {
        result.skipped++; // 敏感名即便过期也绝不删
        continue;
      }
      if (st.mtimeMs >= cutoff) continue; // 未过留存期，留着
      const ageDays = Math.floor((Date.now() - st.mtimeMs) / DAY_MS);
      candidates.push({ abs, bytes: st.size, ageDays });
    }
  }

  for (const c of candidates) {
    const resolved = path.resolve(c.abs);
    // —— 最终安全闸门：仍严格在 deliveries 根内、非敏感名 ——
    if (resolved === root || !resolved.startsWith(rootPrefix)) {
      result.skipped++;
      continue;
    }
    if (isSensitive(path.basename(resolved))) {
      result.skipped++;
      continue;
    }
    const rel = path.relative(root, resolved).split(path.sep).join('/');

    if (dryRun) {
      result.deletedCount++;
      result.freedBytes += c.bytes;
      continue;
    }

    // 真删前再确认仍是存在的普通文件（防 TOCTOU：扫描后被改成目录/软链）。
    try {
      if (!fs.lstatSync(c.abs).isFile()) {
        result.skipped++;
        continue;
      }
    } catch {
      result.skipped++;
      continue;
    }
    try {
      fs.unlinkSync(c.abs);
      result.deletedCount++;
      result.freedBytes += c.bytes;
      log.info(`交付夹清理·已删除：${rel}（${c.ageDays} 天前的旧产物）`); // 审计：删了哪条、几天龄期
    } catch (e) {
      result.skipped++;
      log.warn(`交付夹清理：删除失败已跳过（原件保留）：${(e as Error).message}`);
    }
  }

  if (!dryRun && result.deletedCount) {
    log.info(
      `交付夹清理：删除 ${result.deletedCount} 个超 ${retentionDays} 天旧产物，释放 ${result.freedBytes} 字节`,
    );
  }
  return result;
}
