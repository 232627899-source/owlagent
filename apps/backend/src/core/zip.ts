/**
 * 极简 ZIP 打包器（净室·纯 Node 标准库，零依赖）：把一个目录流式打成 zip。
 *
 * 用途：「一键备份全部数据」（用户 2026-08-15）——把 appDataRoot 打成一份可下载的 zip，
 * 换电脑/重装/误删都有救。只做写入、绝不改用户数据（纯读零风险）。
 *
 * 格式要点（PKZIP APPNOTE）：
 *  · 小文件（≤16MB）deflate 压缩（zlib.deflateRawSync + zlib.crc32）；大文件（音视频等本就压不动）STORED 直存；
 *  · 大文件两遍法：第一遍流式算 CRC32+大小（不占内存），第二遍原样写字节——内存占用恒定、几百 MB 媒体也不怕；
 *  · ZIP64 已支持（T134·2026-09-05）：单文件 ≥4GB / 条目偏移 ≥4GB / 条目数 ≥65535 时自动按 zip64 写
 *    （本地头与中央目录写 0xffffffff 哨兵 + 0x0001 扩展字段，末尾补 EOCD64 与 locator），读端同样认；
 *    没越过任一门槛的包**与旧版逐字节一致**（零回归），再也没有「4GB 就报错」这道能力天花板。
 *  · 排除：logs/ 目录与 *.tmp-* 崩溃残留（都可再生，备份它们纯属浪费空间）。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createLogger } from './logger.js';
import { retryBusySync } from './safe-store.js';

const log = createLogger('core-zip');

const U32MAX = 0xffffffff; // zip32 的 32 位字段能表达的最大值；越过它就必须走 zip64
const U16MAX = 0xffff; // zip32 的 16 位条目数上限；越过它 EOCD 写哨兵、真数放 EOCD64
const DEFLATE_MAX = 16 * 1024 * 1024; // 超过此大小的文件走 STORED（媒体压不动，省 CPU）

/** 强制走完整 zip64 写路径的开关（测试与冒烟用）：否则那条路径只有真 4GB 的包才跑得到＝平时全是假绿。
 *  正常打包不受影响（默认 false），小包照旧逐字节与旧版一致。 */
function zip64Forced(opts?: { forceZip64?: boolean }): boolean {
  return opts?.forceZip64 === true || process.env.OWLAGENT_ZIP64_FORCE === '1';
}

/** 8 字节小端（zip64 的 size/offset 字段都是它）。 */
function u64(n: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(Math.max(0, Math.floor(n))), 0);
  return b;
}

/** 上传归档（备份恢复包/交接包）允许的最大体积。
 *  ★T134（2026-09-05）：zip64 落地后**缺省不再有 4GB 天花板**——格式本身能表达多大就允许多大
 *  （读写两端同步放开，绝不出现「导得出、导不回」的单向缺口）。
 *  `OWLAGENT_MAX_ARCHIVE`（字节数）保留为**主动收窄**口：磁盘紧张的部署自己设一个更小的上限；
 *  配错值（非数字/非正数）回落缺省，绝不把上限意外清零。
 *  这里绝不写死不可调的天花板（铁律 0：原本写死的硬顶只准变得更可放开，不许新增不可调的限制）。 */
export function maxArchiveBytes(): number {
  const raw = Number(process.env.OWLAGENT_MAX_ARCHIVE);
  return Number.isFinite(raw) && raw > 0 ? raw : Number.MAX_SAFE_INTEGER;
}

interface Entry {
  name: string;
  crc: number;
  compSize: number;
  uncompSize: number;
  method: number; // 8=deflate 0=stored
  offset: number;
  mtime: Date;
  /** 该条目的本地头已按 zip64 写（size 字段写了哨兵 + 0x0001 扩展）——中央目录必须跟着一致。 */
  need64: boolean;
}

function dosDateTime(d: Date): { time: number; date: number } {
  const time = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((Math.floor(d.getSeconds() / 2)) & 0x1f);
  const date = (((d.getFullYear() - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f);
  return { time, date };
}

/** 该文件/目录要不要排除。真机实测（用户机器）：files/=54GB 媒体库、workspace/=4GB 项目素材——全打进
 *  一个 zip 既超 4GB 上限、也绝大多数是可另行整目录拷贝的大件。browser-profile 是**在用的 Chromium 活动
 *  库**（IndexedDB 随时在写，打包瞬间文件会变→CRC 撕裂，真机实测踩过），热备不可靠、恢复时重新登录即可，
 *  整个排除。logs 与 .tmp-* 残留是纯可再生垃圾，排除。_restore-snapshots 是「一键恢复」自己留的恢复前
 *  快照（见 applyZipToDirectory），不进常规备份、防套娃。
 *  故默认做「**核心数据备份**」：对话/配置/密钥/记忆/知识库/各类小体积记录全打包（对话↔媒体的链接
 *  chat-outputs.json 也在，同机恢复无缝；媒体与项目原件没丢，要迁移时把 files/、workspace/ 两个文件夹
 *  整目录拷过去即可——文案如实说明）。 */
export function backupExcluded(rel: string): boolean {
  const parts = rel.split(/[\\/]/);
  // _restore-staging-<pid>-<ts> 是「一键恢复」两段式落位用的暂存目录（见 applyZipToDirectory），
  // 与 _restore-snapshots 同口径：不进常规备份、恢复时也跳过，防套娃（名字带时间戳，故用前缀匹配）。
  if (parts.some((p) => p === 'logs' || p === 'files' || p === 'workspace' || p === 'browser-profile' || p === '_restore-snapshots' || p.startsWith('_restore-staging'))) return true;
  // ★跑命令用的 Python 用户库（2026-09-27·跑命令默认用本系统自带的 Python）：AI 用 pip 装的第三方库落在数据根/python-env，
  //   可能几百 MB、成千上万个小文件，换台电脑也得按那台的 Python 重装——与 logs 同一口径：不进备份、不进交接包、恢复时跳过
  //   （恢复只覆盖包里有的文件，盘上这个目录原样留着）。只认数据根下那一层，用户别处同名的文件夹照常进包。
  if (parts[0] === 'python-env') return true;
  // ★系统代理的还原存档（2026-12-23）：记的是「这台电脑接管前的系统代理」，只在这台电脑、这一次接管期间有意义，不进备份、不随恢复换走。
  if (parts.length === 1 && parts[0] === 'vpn-sysproxy.json') return true;
  // ★文档抽字结果的磁盘缓存（2026-09-30·搜文件提速）：数据根/doc-text-cache 存的是从用户文档里抽出的文字，
  //   纯派生数据、删了下次重抽即可，且可能上百 MB——与 python-env 同口径：不进备份、不进交接包、恢复时跳过。
  if (parts[0] === 'doc-text-cache') return true;
  // 文档转换的临时配置和各种排队用的锁文件：都能随时重建。Windows 上别的程序锁着的文件读不了，会让整份备份失败。
  if (parts[0] === 'office-cache' || parts[0] === 'engine-slots') return true;
  // ★X-04 对话库按会话分片（2026-09-16）的过程件与留底件：迁移临时目录 / 没做完被挪开的半截目录 / 内联图迁移前的整目录备份 /
  //   一键恢复时挪开、落位成功就删的旧对话目录——都是一次性死重，与下面 conversations.json.bak 同一口径：不进备份、恢复时跳过。
  //   知识库按工作区分片（X-04 后半）的迁移临时目录 / 半截目录同一口径。
  if (parts.some((p) => p.startsWith('conversations.migrating-') || p.startsWith('conversations.incomplete-') || p.startsWith('conversations.bak-') || p.startsWith('_restore-prev-'))) return true;
  if (parts.some((p) => p.startsWith('knowledge.migrating-') || p.startsWith('knowledge.incomplete-'))) return true;
  // ★图片 / 录屏的旧副本（2026-09-19·真机：9/12 迁移时整个挪开「留观」的 files-留观-20260912 有 72GB、3 万多个文件，
  //   每份备份都把它打进去——核心数据本来只有 0.14GB，一份包却成了 77GB、一轮跑近一小时，一键备份把后端卡住 20 分钟）：
  //   它和 files 同类（图片视频本体，同一台电脑上本来就在），同一口径：不进备份、恢复时也跳过。
  if (parts.some((p) => p.startsWith('files-留观'))) return true;
  const base = parts[parts.length - 1] || '';
  // ★T11 崩溃取证里**可能含机密**的两类，绝不出本机：
  //   ①.dmp 小转储＝进程内存快照（可能含解密后的密钥）；②Node 致命错误报告 report.*.json 默认带整段环境变量。
  //   机器上一个不删（本机排障能力一点不减），只是不进备份包、也不进交接包。
  //   现场.md / netstat.txt / last-exit.json 照常进包——取证材料该给的一份不少。
  if (base.endsWith('.dmp')) return true;
  if (parts.includes('diagnostics') && /^report\..*\.json$/.test(base)) return true;
  // ★过渡期迁移备份死重（2026-08-30 真机数据根体检：conversations.json.bak-* 三份共 233MB＝核心备份体积的四成）：
  //   这些是历史迁移（图片搬离账本/清档）时留的一次性快照，当前状态本体 conversations.json 已在包里——
  //   旧快照纯属死重，打进每份备份白费流量与空间。恢复时也一并跳过（口径同一处）。
  if (/^conversations\.json\.bak/.test(base)) return true;
  // 迁成分片后原单文件的留底件（.migrated-）/ 旧版程序写出又被并进分片的那份（.merged-），同属一次性死重；删到一半的会话分片（.trash）
  if (/^(conversations|knowledge)\.json\.(migrated|merged)-\d+$/.test(base)) return true;
  if (parts[0] === 'conversations' && base.endsWith('.trash')) return true;
  // 「一键恢复」写盘中断可能残留的 tmp（tmp- 已有，这里补 restore- 同款形态）。
  if (/\.restore-\d+-\d+$/.test(base)) return true;
  return /\.tmp-\d+-\d+$/.test(base);
}

/** 递归收集要打包的文件（相对根的 POSIX 风格路径，排除项跳过）。 */
export function collectFiles(root: string, dir = '', out: string[] = []): string[] {
  const abs = dir ? path.join(root, dir) : root;
  let items: fs.Dirent[] = [];
  try {
    items = fs.readdirSync(abs, { withFileTypes: true });
  } catch {
    return out; // 读不了的目录跳过（备份绝不因个别目录出错而整体失败）
  }
  for (const it of items) {
    const rel = dir ? `${dir}/${it.name}` : it.name;
    if (backupExcluded(rel)) continue;
    if (it.isDirectory()) collectFiles(root, rel, out);
    else if (it.isFile()) out.push(rel);
  }
  return out;
}

export interface ZipFileInput {
  /** 条目名（zip 里的路径·POSIX 风格·调用方保证安全）；重复名由调用方避免（同名会互相覆盖 central 记录）。 */
  name: string;
  /** 源文件绝对路径。 */
  abs: string;
}

/**
 * 把**一份明确的文件清单**流式打成 zip（逐块回调·不落盘不占内存·大文件单句柄两遍读）。
 * 2026-08-30 从 zipDirectoryToChunks 抽出共用真源：备份（目录版）与「批量图片打包 zip」（清单版·storedOnly）
 * 同一套写包逻辑。opts.storedOnly＝全部直存不 deflate（jpg/png 本就压不动，省 CPU）；默认与旧版完全一致
 * （小文件 deflate / >16MB STORED）。
 * ★T134：①总量再无 4GB 硬顶——越界自动切 zip64 写法（详见文件头）；②onChunk 可以返回 Promise，
 *   返回了就 await（导出路由据此做背压 + 让出事件循环）；同步回调（一键备份/定时备份/图片打包）
 *   走纯同步分支，一次微任务都不多加、输出字节与旧版一模一样。
 *   ③opts.tick：大文件算 CRC 那一遍（一个字节都不往外吐）每读 1MB 调一次，给调用方让出事件循环的机会。
 */
export async function zipFileListToChunks(
  entries: ZipFileInput[],
  onChunk: (buf: Buffer) => void | Promise<void>,
  opts?: { storedOnly?: boolean; forceZip64?: boolean; tick?: () => void | Promise<void> },
): Promise<{ fileCount: number; totalBytes: number }> {
  const storedOnly = opts?.storedOnly === true;
  const force64 = zip64Forced(opts);
  const central: Entry[] = [];
  let offset = 0;
  let totalBytes = 0;

  // 同步消费者：onChunk 返回 undefined → 这里也返回 undefined，调用点的 `if (p) await p` 一格微任务都不加。
  const push = (b: Buffer): void | Promise<void> => {
    offset += b.length;
    return onChunk(b);
  };

  for (const entry of entries) {
    const rel = entry.name;
    const abs = entry.abs;
    const nameBuf = Buffer.from(rel, 'utf8');
    let st: fs.Stats;
    try {
      st = fs.statSync(abs);
    } catch {
      continue; // 收集后又被删/改名：跳过（备份做快照，不追个别文件）
    }
    // ★T134：这里原有一道「总量逼近 4GB 就抛错」的中途硬闸，它存在的唯一理由是 zip32 字段表达不了 4GB。
    //   zip64 落地后它就是纯粹的能力封顶（铁律 0），整段删除——超了自动切 zip64 写法，照打不误。
    totalBytes += st.size;
    const mtime = st.mtime;
    const { time, date } = dosDateTime(mtime);

    if (st.size <= DEFLATE_MAX && !storedOnly) {
      // 小文件：整读 + deflate（JSON/配置等文本压得动，备份包小很多）
      const raw = fs.readFileSync(abs);
      const crc = zlib.crc32(raw) >>> 0;
      const comp = zlib.deflateRawSync(raw, { level: 6 });
      const useDeflate = comp.length < raw.length;
      const data = useDeflate ? comp : raw;
      const method = useDeflate ? 8 : 0;
      // zip64 本地头：两个 size 写哨兵，真值放 0x0001 扩展（顺序固定：先未压、后压缩，各 8 字节）
      const need64 = force64 || raw.length > U32MAX || data.length > U32MAX;
      const lhExtra = need64
        ? Buffer.concat([Buffer.from([0x01, 0x00, 0x10, 0x00]), u64(raw.length), u64(data.length)])
        : Buffer.alloc(0);
      const head = Buffer.alloc(30);
      head.writeUInt32LE(0x04034b50, 0);
      head.writeUInt16LE(need64 ? 45 : 20, 4); // version needed（zip64 要 4.5）
      head.writeUInt16LE(0x0800, 6); // flags：UTF-8 文件名
      head.writeUInt16LE(method, 8);
      head.writeUInt16LE(time, 10);
      head.writeUInt16LE(date, 12);
      head.writeUInt32LE(crc, 14);
      head.writeUInt32LE(need64 ? U32MAX : data.length, 18);
      head.writeUInt32LE(need64 ? U32MAX : raw.length, 22);
      head.writeUInt16LE(nameBuf.length, 26);
      head.writeUInt16LE(lhExtra.length, 28);
      central.push({ name: rel, crc, compSize: data.length, uncompSize: raw.length, method, offset, mtime, need64 });
      { const p = push(head); if (p) await p; }
      { const p = push(nameBuf); if (p) await p; }
      if (lhExtra.length) { const p = push(lhExtra); if (p) await p; }
      { const p = push(data); if (p) await p; }
    } else {
      // 大文件：**单句柄两遍读**（第一遍算 CRC+大小，回卷后第二遍原样写出）——内存占用恒定。
      //   绝不能两遍各开一次句柄：真机实测踩过——写原子保存会在中途 rename 替换大文件（如 200MB 的
      //   conversations.json），第二次打开已是新内容、CRC 必撕裂；同一句柄始终指向同一份（旧）数据，rename 不影响。
      let crc = 0;
      const fh = fs.openSync(abs, 'r');
      try {
        const buf = Buffer.alloc(1024 * 1024);
        let n: number;
        while ((n = fs.readSync(fh, buf, 0, buf.length, null)) > 0) {
          crc = zlib.crc32(buf.subarray(0, n), crc) >>> 0;
          // ★T134：这一遍一个字节都不往外吐（靠 push 让出救不了它）——2.6GB 的单个媒体文件在这里
          //   就能把事件循环焊住十几秒。给调用方一个让出点，健康探针才不会被饿死。
          if (opts?.tick) { const t = opts.tick(); if (t) await t; }
        }
        const need64 = force64 || st.size > U32MAX;
        const lhExtra = need64
          ? Buffer.concat([Buffer.from([0x01, 0x00, 0x10, 0x00]), u64(st.size), u64(st.size)])
          : Buffer.alloc(0);
        const head = Buffer.alloc(30);
        head.writeUInt32LE(0x04034b50, 0);
        head.writeUInt16LE(need64 ? 45 : 20, 4);
        head.writeUInt16LE(0x0800, 6);
        head.writeUInt16LE(0, 8); // stored
        head.writeUInt16LE(time, 10);
        head.writeUInt16LE(date, 12);
        head.writeUInt32LE(crc, 14);
        head.writeUInt32LE(need64 ? U32MAX : st.size, 18);
        head.writeUInt32LE(need64 ? U32MAX : st.size, 22);
        head.writeUInt16LE(nameBuf.length, 26);
        head.writeUInt16LE(lhExtra.length, 28);
        central.push({ name: rel, crc, compSize: st.size, uncompSize: st.size, method: 0, offset, mtime, need64 });
        { const p = push(head); if (p) await p; }
        { const p = push(nameBuf); if (p) await p; }
        if (lhExtra.length) { const p = push(lhExtra); if (p) await p; }
        // 回卷到文件头，从同一句柄再读一遍写进 zip（显式 position 读，不依赖文件内部游标）。
        // ⚠️ 每轮**新分配**缓冲区：绝不能复用一块大缓冲再交 subarray——调用方（res.write/数组收集）只留
        //    引用不立即拷贝，下一轮读入会把已交出去的字节改写掉（真机实测：20MB 文件五段全变成最后一段）。
        let pos = 0;
        while (pos < st.size) {
          const want = Math.min(4 * 1024 * 1024, st.size - pos);
          const chunk = Buffer.allocUnsafe(want);
          const got = fs.readSync(fh, chunk, 0, want, pos);
          if (got <= 0) break;
          { const p = push(got === want ? chunk : chunk.subarray(0, got)); if (p) await p; }
          pos += got;
        }
      } finally {
        fs.closeSync(fh);
      }
    }
  }

  return finishZip(central, offset, totalBytes, push, force64);
}

/** 把 root 目录流式打成 zip（备份用）：收集 + 体积提示 + 转调清单版（同一套写包逻辑·一处真源）。 */
/**
 * 备份要打的文件清单（排除项已剔·2026-09-20 抽出共用真源）：
 * 目录版打包（zipDirectoryToChunks）与「先出清单、再把压缩整段交给工作线程」（一键备份下载 / 恢复前快照）共用同一把尺——
 * 两条路要是各算各的，「哪些进包、哪些不进」就会悄悄分叉。纯元数据遍历：只 readdir + stat，不读文件内容。
 */
export function collectBackupEntries(
  root: string,
  /** 备份口令（2026-09-16）：可选条目过滤（设了口令时剔掉明文主钥家族）；不传＝全收，与原来逐字节一致。 */
  opts?: { filter?: (rel: string) => boolean },
): ZipFileInput[] {
  const files = opts?.filter ? collectFiles(root).filter(opts.filter) : collectFiles(root);
  // ★打包前先只读 stat 一趟总账（纯元数据、毫秒级），超 4GB 时把体积与最大的几个文件先说清楚——
  //   用户一眼知道这份包会有多大、该不该先「清理」瘦身。（T134 之前这里还是「逼近 4GB 就警告要报错」。）
  let preTotal = 0;
  const sizes: Array<{ name: string; size: number }> = [];
  for (const rel of files) {
    let st: fs.Stats;
    try {
      st = fs.statSync(path.join(root, rel));
    } catch {
      continue;
    }
    preTotal += st.size;
    sizes.push({ name: rel, size: st.size });
  }
  // ★T134：这里再没有「超限」一说——zip64 落地后 4GB 不再是天花板，本段纯粹是**信息提示**，
  //   既不拦截也不预警失败（铁律 0：压得动的库、压不动的大库，一律照打）。保留「点名最大的三个文件」
  //   那段——那是用户能用上的排障信息。
  if (preTotal > U32MAX) {
    const top = sizes.sort((a, b) => b.size - a.size).slice(0, 3)
      .map((s) => `${s.name}（${(s.size / 1024 / 1024).toFixed(0)} MB）`).join('、');
    log.info(`备份未压总量 ${(preTotal / 1024 / 1024 / 1024).toFixed(1)} GB 超过 4GB——将以 zip64 格式写出（资源管理器 / 7-Zip / python zipfile 都能打开；极老的解压工具可能不认）。最大文件：${top}（想瘦身可先「清理」）`);
  }
  return files.map((rel) => ({ name: rel, abs: path.join(root, rel) }));
}

export async function zipDirectoryToChunks(
  root: string,
  onChunk: (buf: Buffer) => void | Promise<void>,
  opts?: { filter?: (rel: string) => boolean },
): Promise<{ fileCount: number; totalBytes: number }> {
  return zipFileListToChunks(collectBackupEntries(root, opts), onChunk);
}

/** Central directory + EOCD 收尾（清单版与目录版共用）。
 *  ★T134：越过任一 zip32 门槛（size/offset ≥4GB、条目数 ≥65535）时补 zip64 扩展字段与 EOCD64+locator；
 *  没越过的包一个字节都不多写，与旧版逐字节一致。 */
async function finishZip(
  central: Entry[],
  offset: number,
  totalBytes: number,
  push: (b: Buffer) => void | Promise<void>,
  force64 = false,
): Promise<{ fileCount: number; totalBytes: number }> {
  const cdStart = offset;
  let pos = offset; // 目录条目边写边累进——EOCD 的 cdsize 要用真实目录字节数
  for (const e of central) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const { time, date } = dosDateTime(e.mtime);
    // zip64 扩展字段：只写被 0xffffffff 掩掉的那几格，顺序固定＝未压 → 压缩 → 本地头偏移
    const bigSize = e.need64 || e.uncompSize > U32MAX || e.compSize > U32MAX;
    const bigOff = e.offset > U32MAX;
    const parts: Buffer[] = [];
    if (bigSize) parts.push(u64(e.uncompSize), u64(e.compSize));
    if (bigOff) parts.push(u64(e.offset));
    const cdExtra = parts.length
      ? Buffer.concat([Buffer.from([0x01, 0x00, parts.length * 8, 0x00]), ...parts])
      : Buffer.alloc(0);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(cdExtra.length ? 45 : 20, 4); // version made by
    cd.writeUInt16LE(cdExtra.length ? 45 : 20, 6); // version needed
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(e.method, 10);
    cd.writeUInt16LE(time, 12);
    cd.writeUInt16LE(date, 14);
    cd.writeUInt32LE(e.crc, 16);
    cd.writeUInt32LE(bigSize ? U32MAX : e.compSize, 20);
    cd.writeUInt32LE(bigSize ? U32MAX : e.uncompSize, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(cdExtra.length, 30);
    cd.writeUInt32LE(bigOff ? U32MAX : e.offset, 42);
    { const p = push(cd); if (p) await p; }
    { const p = push(nameBuf); if (p) await p; }
    if (cdExtra.length) { const p = push(cdExtra); if (p) await p; }
    pos += 46 + nameBuf.length + cdExtra.length;
  }
  const count = central.length;
  const cdSize = pos - cdStart;
  // 需要 EOCD64 的三种情形：条目数越 16 位、目录字节数/起始偏移越 32 位，或包里有任一 zip64 条目。
  const need64End = force64 || count > U16MAX || cdSize > U32MAX || cdStart > U32MAX || central.some((e) => e.need64 || e.offset > U32MAX);
  if (need64End) {
    const eocd64Pos = pos;
    const e64 = Buffer.alloc(56);
    e64.writeUInt32LE(0x06064b50, 0);
    e64.writeBigUInt64LE(BigInt(44), 4); // 本记录剩余长度（56-12）
    e64.writeUInt16LE(45, 12); // version made by
    e64.writeUInt16LE(45, 14); // version needed
    e64.writeUInt32LE(0, 16); // 本盘号
    e64.writeUInt32LE(0, 20); // 中央目录起始盘号
    e64.writeBigUInt64LE(BigInt(count), 24); // 本盘条目数
    e64.writeBigUInt64LE(BigInt(count), 32); // 总条目数
    e64.writeBigUInt64LE(BigInt(cdSize), 40);
    e64.writeBigUInt64LE(BigInt(cdStart), 48);
    { const p = push(e64); if (p) await p; }
    pos += 56;
    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(0x07064b50, 0);
    loc.writeUInt32LE(0, 4); // EOCD64 所在盘号
    loc.writeBigUInt64LE(BigInt(eocd64Pos), 8);
    loc.writeUInt32LE(1, 16); // 总盘数
    { const p = push(loc); if (p) await p; }
    pos += 20;
  }
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  // ★T134：越界写 0xffff/0xffffffff **哨兵**（真值在 EOCD64 里）。原来写的是 `& 0xffff`——
  //   65536 个条目会被截成 0（外部工具当成空包），那是个真缺陷，一并修掉。
  eocd.writeUInt16LE(Math.min(count, U16MAX), 8);
  eocd.writeUInt16LE(Math.min(count, U16MAX), 10);
  // ★2026-09-04 T82 实证修复：cdsize 原写 offset-cdStart 恒为 0（offset 未随目录条目累进）——
  //   自家恢复器顺扫 PK\x01\x02 不读该字段所以从未暴露；外部解压工具（资源管理器/python zipfile）
  //   按 EOCD 的 cdsize/cdoff 定位中央目录，0 字节目录＝空包。历史备份 zip 全中此招。
  eocd.writeUInt32LE(cdSize > U32MAX ? U32MAX : cdSize, 12);
  eocd.writeUInt32LE(cdStart > U32MAX ? U32MAX : cdStart, 16);
  { const p = push(eocd); if (p) await p; }
  return { fileCount: central.length, totalBytes };
}

// ══════════════════════ 解包侧：一键恢复（用户 2026-08-15「备份后的文件怎么一键导入」）══════════════════════

export interface ZipEntry {
  name: string;
  method: number; // 8=deflate 0=stored
  crc: number;
  compSize: number;
  uncompSize: number;
  dataStart: number;
}

/** 字节读取器抽象：Buffer 版直接切片、文件版按句柄定位读——中央目录解析逻辑只留一处真源。 */
interface ByteSource {
  size: number;
  read(pos: number, len: number): Buffer;
}

/** EOCD（目录结尾记录）读数：中央目录解析、旧缺陷包探测、就地修复三处共用一处真源。 */
export interface ZipEocd {
  /** EOCD 记录在文件里的绝对偏移。 */
  eocdPos: number;
  /** 中央目录条目数（EOCD 偏移 10）。 */
  count: number;
  /** EOCD 里**自报**的中央目录字节数（偏移 12）——2026-09-04 T82 之前本产品一律写成 0。 */
  cdSize: number;
  /** 中央目录起始偏移（EOCD 偏移 16）。 */
  cdOff: number;
  /** 按位置算出来的**真实**中央目录字节数（目录结尾段的起点 - cdOff；zip64 包里要减掉夹在中间的
   *  EOCD64+locator 共 76 字节，否则会把它们算进目录长度）。 */
  realCdSize: number;
  /** 这个包的目录结尾是 zip64 形态（读到了 EOCD64 + locator）。 */
  zip64: boolean;
}

/** 把 zip64 的 8 字节字段安全转成 JS number（超安全整数如实抛，绝不静默算错）。 */
function num64(buf: Buffer, off: number, what: string): number {
  const v = buf.readBigUInt64LE(off);
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`压缩包的${what}超出可处理范围`);
  return Number(v);
}

/** 从尾部找 EOCD 并读四个字段（不解条目）。找不到即如实抛（话术与旧版一字不变）。
 *  ★T134：任一格是哨兵（0xffff/0xffffffff）时回退读 EOCD64 locator → EOCD64，取 64 位真值。 */
function findEocd(src: ByteSource): ZipEocd {
  // 从尾部找 EOCD（后面最多跟 22+65535 字节注释；我们自己的包与 Windows 打包都没有注释，从尾扫一小段足够）
  const scan = Math.min(src.size, 22 + 1024);
  const tail = src.read(src.size - scan, scan);
  let p = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === 0x06054b50) {
      p = src.size - scan + i;
      break;
    }
  }
  if (p < 0) throw new Error('这不是有效的备份压缩包（找不到目录结尾）');
  const eocd = src.read(p, 22);
  let count = eocd.readUInt16LE(10);
  let cdSize = eocd.readUInt32LE(12);
  let cdOff = eocd.readUInt32LE(16);
  // 任一格是哨兵 ⇒ 真值只在 EOCD64 里，拿不到就必须如实抛（绝不静默按 32 位读出错数）。
  const mustBe64 = count === U16MAX || cdSize === U32MAX || cdOff === U32MAX;
  // EOCD64 定位器紧挨在 EOCD 前面 20 字节。没有哨兵时它也可能在场（如条目自身是 zip64 但目录尚小），
  // 那时 32 位三格仍然有效，只是**真实目录长度**要按定位器位置算——否则会把 EOCD64+locator 的 76 字节
  // 误算进目录长度（旧缺陷包探测/就地修复都吃这个数）。
  const badTail = new Error('这个压缩包声明了 zip64 但目录结尾不完整（包可能没传完整或已损坏）');
  let eocd64Pos = -1;
  if (p >= 20) {
    const loc = src.read(p - 20, 20);
    if (loc.length === 20 && loc.readUInt32LE(0) === 0x07064b50) {
      const at = num64(loc, 8, '目录结尾位置');
      if (at + 56 <= src.size) {
        const e64 = src.read(at, 56);
        if (e64.length === 56 && e64.readUInt32LE(0) === 0x06064b50) {
          eocd64Pos = at;
          if (mustBe64) {
            count = num64(e64, 32, '条目数');
            cdSize = num64(e64, 40, '目录长度');
            cdOff = num64(e64, 48, '目录起始位置');
          }
        }
      }
    }
  }
  if (mustBe64 && eocd64Pos < 0) throw badTail;
  // 真实目录长度按「目录结尾段的起点」算：zip64 形态用 EOCD64 位置，否则用 EOCD 位置。
  const tailStart = eocd64Pos >= 0 ? eocd64Pos : p;
  return { eocdPos: p, count, cdSize, cdOff, realCdSize: tailStart - cdOff, zip64: eocd64Pos >= 0 };
}

/** 读条目的 zip64 扩展字段（id=0x0001）：按「未压 → 压缩 → 本地头偏移」顺序，只取被哨兵掩掉的那几个。 */
function readZip64Extra(extra: Buffer, wantSize: boolean, wantOff: boolean): { uncompSize?: number; compSize?: number; offset?: number } {
  let q = 0;
  while (q + 4 <= extra.length) {
    const id = extra.readUInt16LE(q);
    const len = extra.readUInt16LE(q + 2);
    if (q + 4 + len > extra.length) break;
    if (id === 0x0001) {
      const body = extra.subarray(q + 4, q + 4 + len);
      const out: { uncompSize?: number; compSize?: number; offset?: number } = {};
      let o = 0;
      if (wantSize) {
        if (o + 8 <= body.length) { out.uncompSize = num64(body, o, '条目原始长度'); o += 8; }
        if (o + 8 <= body.length) { out.compSize = num64(body, o, '条目压缩长度'); o += 8; }
      }
      if (wantOff && o + 8 <= body.length) out.offset = num64(body, o, '条目位置');
      return out;
    }
    q += 4 + len;
  }
  return {};
}

/** 中央目录解析核（Buffer 版与文件句柄版共用，错误话术一字不变）。 */
function parseCentralDirectory(src: ByteSource): ZipEntry[] {
  const { count, cdOff } = findEocd(src);
  const out: ZipEntry[] = [];
  let q = cdOff;
  for (let i = 0; i < count; i++) {
    if (q + 46 > src.size) throw new Error('备份包目录损坏');
    const cd = src.read(q, 46);
    if (cd.length < 46 || cd.readUInt32LE(0) !== 0x02014b50) throw new Error('备份包目录损坏');
    const method = cd.readUInt16LE(10);
    const crc = cd.readUInt32LE(16) >>> 0;
    let compSize = cd.readUInt32LE(20);
    let uncompSize = cd.readUInt32LE(24);
    const nlen = cd.readUInt16LE(28);
    const elen = cd.readUInt16LE(30);
    const clen = cd.readUInt16LE(32);
    let lho = cd.readUInt32LE(42);
    const name = src.read(q + 46, nlen).toString('utf8');
    // ★T134：哨兵字段的真值在 0x0001 扩展里（顺序＝未压 → 压缩 → 本地头偏移），真读出来。
    //   声明了 zip64 却拿不到扩展 → 如实抛错，绝不静默按 32 位读出错数。
    if (compSize === U32MAX || uncompSize === U32MAX || lho === U32MAX) {
      const wantSize = compSize === U32MAX || uncompSize === U32MAX;
      const z = readZip64Extra(src.read(q + 46 + nlen, elen), wantSize, lho === U32MAX);
      if (z.uncompSize !== undefined) uncompSize = z.uncompSize;
      if (z.compSize !== undefined) compSize = z.compSize;
      if (z.offset !== undefined) lho = z.offset;
      if (compSize === U32MAX || uncompSize === U32MAX || lho === U32MAX) {
        throw new Error(`备份包条目「${name}」缺 zip64 扩展字段（包可能没传完整或已损坏）`);
      }
    }
    if (lho + 30 > src.size) throw new Error(`备份包条目「${name}」损坏`);
    const lh = src.read(lho, 30);
    if (lh.length < 30 || lh.readUInt32LE(0) !== 0x04034b50) throw new Error(`备份包条目「${name}」损坏`);
    out.push({ name, method, crc, compSize, uncompSize, dataStart: lho + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28) });
    q += 46 + nlen + elen + clen;
  }
  return out;
}

/** 解析 zip 的 central directory → 条目清单（不解数据）。zip64 包照读（T134），坏包如实抛错。 */
export function readZipEntries(zip: Buffer): ZipEntry[] {
  return parseCentralDirectory({ size: zip.length, read: (pos, len) => zip.subarray(pos, pos + len) });
}

/** 文件句柄版：只读 EOCD + 中央目录，**整包绝不驻内存**（3GB 包也只读几十 KB 元数据）。 */
export function readZipEntriesFromFile(zipPath: string): ZipEntry[] {
  const fd = fs.openSync(zipPath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    return parseCentralDirectory({ size, read: (pos, len) => readAt(fd, pos, len) });
  } finally {
    fs.closeSync(fd);
  }
}

/** 只读 EOCD（文件版·几十字节 I/O，3GB 包也只读包尾一小段）：给「旧缺陷包」探测与修复用。 */
export function readZipEocdFromFile(zipPath: string): ZipEocd {
  const fd = fs.openSync(zipPath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    return findEocd({ size, read: (pos, len) => readAt(fd, pos, len) });
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 只读 EOCD（Buffer 版）：只需要包尾几十 KB 就能判——绝不为读 22 个字节把几 GB 的包整份搬进内存。
 * `tail`＝文件末尾若干字节，`totalSize`＝文件真实总长（偏移换算靠它）。
 */
export function readZipEocdFromTail(tail: Buffer, totalSize: number): ZipEocd {
  const base = totalSize - tail.length;
  // ★越界一律返回空片（绝不让 subarray 的负下标从尾巴上取回一段「看着像数据」的垃圾——那会把
  //   zip64 的目录结尾读成随机数）。zip64 形态的包尾段要够到 EOCD64+locator（末尾 98 字节起）。
  return findEocd({
    size: totalSize,
    read: (pos, len) => (pos < base || len <= 0 ? Buffer.alloc(0) : tail.subarray(pos - base, pos - base + len)),
  });
}

/**
 * 旧缺陷包判据（T82 之前本产品打的包）：条目数 > 0，但 EOCD 自报的中央目录长度是 0。
 * 这类包**内容完好**——自家恢复器顺扫不读该字段，历来能正常恢复；只是外部解压工具按 cdsize
 * 定位中央目录时会把它看成空包。所以绝不判「坏包」，只判「外部工具打不开、可就地修」。
 */
export function isLegacyBrokenZip(e: ZipEocd): boolean {
  return e.count > 0 && e.cdSize === 0 && e.realCdSize > 0;
}

/**
 * 就地修复旧缺陷包：**只改 EOCD 偏移 12 处的 4 个字节**（cdsize ← eocdPos - cdOff），包内数据一字节不动。
 * 落笔之前先完整走一遍中央目录（每条都要能定位到自己的 local header 签名），走得通才写——
 * 走不通就抛错、原文件零改动，绝不把一个真坏的包越修越烂。
 * 铁律 0：本函数存在的意义就是「旧包救得回来」，绝不许退化成「旧包没救了、拿今天的数据重打一份顶上」。
 * 幂等：已经是好包（或修过了）直接返回 repaired:false，不动文件。
 */
export function repairZipEocdSize(zipPath: string): { repaired: boolean; before: number; after: number; entries: number } {
  const before = readZipEocdFromFile(zipPath);
  if (!isLegacyBrokenZip(before)) {
    return { repaired: false, before: before.cdSize, after: before.cdSize, entries: before.count };
  }
  const entries = readZipEntriesFromFile(zipPath); // 全条目校验：任何一条定位不到 local header 就抛，文件零改动
  if (entries.length !== before.count) throw new Error('备份包目录损坏');
  const fd = fs.openSync(zipPath, 'r+');
  try {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(before.realCdSize, 0);
    fs.writeSync(fd, b, 0, 4, before.eocdPos + 12);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  const after = readZipEocdFromFile(zipPath);
  log.info(
    `旧备份包已就地修复：${path.basename(zipPath)}（目录长度 ${before.cdSize} → ${after.cdSize} 字节，` +
      `${entries.length} 个条目，包内数据一字节未改动）`,
  );
  return { repaired: true, before: before.cdSize, after: after.cdSize, entries: entries.length };
}

/** 从句柄的绝对位置读满 len 字节（读到 EOF 就返回已读到的部分，由调用方按长度判损坏）。 */
function readAt(fd: number, pos: number, len: number): Buffer {
  if (len <= 0) return Buffer.alloc(0);
  const b = Buffer.allocUnsafe(len);
  let got = 0;
  while (got < len) {
    const n = fs.readSync(fd, b, got, len - got, pos + got);
    if (n <= 0) break;
    got += n;
  }
  return got === len ? b : b.subarray(0, got);
}

/** 解出一个条目的原始字节（deflate 解压 / stored 直取），并校验 CRC——校验不过绝不落盘。
 *  ★解压炸弹闸（T104）：inflate 的输出上限＝**条目自己声明的 uncompSize**——声明多大就允许多大、
 *  不加任何固定天花板（铁律 0：如实声明 1GB 的条目照旧能解出）；只有「声明 1KB 实际吐 1GB」这种
 *  谎报包会在膨胀到声明值的瞬间被 zlib 掐断（实测 0ms、内存零增长），转成人话错误。 */
export function extractZipEntry(zip: Buffer, e: ZipEntry): Buffer {
  const raw = zip.subarray(e.dataStart, e.dataStart + e.compSize);
  let data: Buffer;
  try {
    data = e.method === 8 ? zlib.inflateRawSync(raw, { maxOutputLength: Math.max(1, e.uncompSize) }) : Buffer.from(raw);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ERR_BUFFER_TOO_LARGE' || err instanceof RangeError) {
      throw new Error(`包里「${e.name}」条目声明长度与实际不符（疑似炸弹包）——已中止，未改动任何数据`);
    }
    throw err;
  }
  if (data.length !== e.uncompSize || (zlib.crc32(data) >>> 0) !== e.crc) {
    throw new Error(`备份包里「${e.name}」的内容校验不过（包可能没传完整或已损坏）——已中止，未改动任何数据`);
  }
  return data;
}

/**
 * 把 zip 里一个条目**流式**解到 destTmp（createReadStream 定位 dataStart → createInflateRaw 边解边写盘）：
 *  · 边写边 zlib.crc32(chunk, crc) 累计、并计输出字节；
 *  · 输出字节一超过声明的 uncompSize 立刻掐断上游（谎报的炸弹包最多多吐一个块就停）；
 *  · 收尾比对 CRC 与总字节，不过就删掉半截文件并抛错——绝不留半成品。
 * 内存占用恒定（一个块），3GB 条目也一样。
 */
export async function extractZipEntryToFile(zipPath: string, e: ZipEntry, destTmp: string): Promise<void> {
  fs.mkdirSync(path.dirname(destTmp), { recursive: true });
  let crc = 0;
  let written = 0;
  let tooLarge = false;
  if (e.compSize === 0) {
    // 空条目（备份里常见）：createReadStream 的 end<start 会直接报错，短路处理（仍走同一套字节数/CRC 校验）
    fs.writeFileSync(destTmp, Buffer.alloc(0), { mode: 0o600 });
    if (e.uncompSize !== 0 || (zlib.crc32(Buffer.alloc(0)) >>> 0) !== e.crc) {
      try { fs.rmSync(destTmp, { force: true }); } catch { /* 尽力清理 */ }
      throw new Error(`备份包里「${e.name}」的内容校验不过（包可能没传完整或已损坏）——已中止，未改动任何数据`);
    }
    return;
  }
  const src = fs.createReadStream(zipPath, { start: e.dataStart, end: e.dataStart + e.compSize - 1 });
  const tally = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      written += chunk.length;
      if (written > e.uncompSize) {
        tooLarge = true;
        cb(new Error('解压输出超过条目声明长度'));
        return;
      }
      crc = zlib.crc32(chunk, crc) >>> 0;
      cb(null, chunk);
    },
  });
  const out = fs.createWriteStream(destTmp, { mode: 0o600 }); // 包里有主密钥、账号库：解出来也只许本人读
  try {
    if (e.method === 8) await pipeline(src, zlib.createInflateRaw(), tally, out);
    else await pipeline(src, tally, out);
  } catch (err) {
    try { fs.rmSync(destTmp, { force: true }); } catch { /* 尽力清理 */ }
    if (tooLarge) throw new Error(`包里「${e.name}」条目声明长度与实际不符（疑似炸弹包）——已中止，未改动任何数据`);
    throw err;
  }
  if (written !== e.uncompSize || crc !== e.crc) {
    try { fs.rmSync(destTmp, { force: true }); } catch { /* 尽力清理 */ }
    throw new Error(`备份包里「${e.name}」的内容校验不过（包可能没传完整或已损坏）——已中止，未改动任何数据`);
  }
}

/** zip 来源抽象：Buffer（小包/既有调用方）与磁盘路径（大包·流式）同一套调用面，
 *  上层（applyZipToDirectory / applyHandoff）只写一遍逻辑，两种入参能力对等。 */
export interface ZipSource {
  entries: ZipEntry[];
  /** 把条目读进内存（JSON 清单等小条目用）——走 extractZipEntry 的同一套膨胀闸与 CRC 校验。 */
  readEntry(e: ZipEntry): Promise<Buffer>;
  /** 把条目流式解到目标文件（媒体/大文件用）——内存恒定。 */
  extractTo(e: ZipEntry, dest: string): Promise<void>;
}

/** 打开一个 zip 来源：传 Buffer 走内存（既有调用方零回归），传路径走流式（整包不驻内存）。 */
export function openZipSource(src: Buffer | string): ZipSource {
  if (typeof src === 'string') {
    return {
      entries: readZipEntriesFromFile(src),
      readEntry: async (e) => {
        const fd = fs.openSync(src, 'r');
        try {
          // 只把这一个条目的压缩字节读进内存（整包仍不驻留），再复用 Buffer 版的膨胀闸 + CRC 校验
          const raw = readAt(fd, e.dataStart, e.compSize);
          return extractZipEntry(raw, { ...e, dataStart: 0 });
        } finally {
          fs.closeSync(fd);
        }
      },
      extractTo: (e, dest) => extractZipEntryToFile(src, e, dest),
    };
  }
  return {
    entries: readZipEntries(src),
    readEntry: async (e) => extractZipEntry(src, e),
    extractTo: async (e, dest) => {
      const data = extractZipEntry(src, e);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, data, { mode: 0o600 });
    },
  };
}

/** 条目名是否安全可落盘：必须相对路径、无 ..、无盘符/绝对前缀、无空段。 */
export function safeEntryName(name: string): boolean {
  if (!name || name.length > 512) return false;
  if (/[\\/]/.test(name.slice(0, 1)) || /^[a-zA-Z]:/.test(name) || name.includes('\\')) return false;
  const parts = name.split('/');
  return parts.length > 0 && parts.every((s) => s && s !== '.' && s !== '..');
}

/**
 * 按「一个库一个目录」分片存的数据（X-04·2026-09-16）：分片目录名 + 分片前的老单文件名。
 * 一键恢复时，备份里带着这个库（任一种形态）就把盘上这个库的两种形态都整个挪开再落位——以这张表为准，加库只加这里。
 */
const DIR_STORES: ReadonlyArray<{ dir: string; legacy: string }> = [
  { dir: 'conversations', legacy: 'conversations.json' },
  { dir: 'knowledge', legacy: 'knowledge.json' },
];

/** 「像不像我们自己的备份包」的白名单锚点：包里至少要有这些核心文件之一，防止拿任意 zip 误当备份恢复。 */
const CORE_ANCHORS = ['models.json', 'conversations.json', 'conversations', 'chat-outputs.json', 'channels.json', 'memory', 'personas', 'knowledge', 'skills', 'jobs', 'users']; // 'conversations'＝对话库按会话分片后的目录（X-04·2026-09-16）

/**
 * 把备份 zip 应用（恢复）到 destRoot：安全闸全开——
 * ①条目名安全（防路径穿越/绝对路径/盘符）；②CRC 逐个校验，任何一个不过**整体中止、零改动**；
 * ③只恢复核心数据（排除 files/workspace/browser-profile/logs/_restore-snapshots，与备份口径一致）；
 * ④必须是「像我们备份」的包（含核心锚点文件）；⑤**两段式落位**：先逐条解到 destRoot 下的
 *   `_restore-staging-<pid>-<ts>/`（每条边解边校验 CRC），全部通过后再逐个 rename 落位——
 *   暂存段任何失败＝destRoot 一个字节都没动、暂存目录清干净（比旧版「先全解进内存再写」更强：
 *   既不整包驻内存，失败时也真·零改动）。
 * ★T104：src 可以是 Buffer（既有调用方零回归），也可以是 zip 文件路径（大包流式、内存恒定）。
 * 返回 {applied, skipped, names}。只覆盖包里有的文件，绝不删盘上已有的其它文件。
 */
export async function applyZipToDirectory(
  src: Buffer | string,
  destRoot: string,
  /** ★T110 落位段钩子（可选·既有两参调用逐字节零回归）：onCommitStart 在**第二段 rename 落位**开始前、
   *  onCommitEnd 在落位结束后（成功或失败都调）。恢复期旗标只罩这一小段——接包/快照/解包三段（可达二十分钟）
   *  期间照常允许写入，绝不把一次恢复变成二十分钟的只读。第一段 staging 失败时 onCommitStart 压根不触发，
   *  destRoot 一字未动、也一次写入都没被拒。 */
  hooks?: { onCommitStart?: () => void; onCommitEnd?: () => void; inject?: Array<{ name: string; data: Buffer }> },
): Promise<{ applied: number; skipped: string[]; names: string[] }> {
  const zs = openZipSource(src);
  const entries = zs.entries;
  if (!entries.length) throw new Error('备份包是空的');
  const usable = entries.filter((e) => safeEntryName(e.name) && !backupExcluded(e.name));
  if (!usable.some((e) => CORE_ANCHORS.some((a) => e.name === a || e.name.startsWith(a + '/')))) {
    throw new Error('这个压缩包看起来不是 OwlAgent 的备份（缺少核心数据文件）——请选择用「一键备份」下载的压缩包');
  }
  // 暂存目录放在 destRoot 里面（同盘才能 rename 落位·原子）——峰值需与包内容等量的临时空间。
  const staging = path.join(destRoot, `_restore-staging-${process.pid}-${Date.now()}`);
  const skipped: string[] = [];
  const staged: Array<{ name: string; tmp: string }> = [];
  let appliedCount = 0;
  log.info(`一键恢复：暂存到 ${staging}（需与包内容等量的临时空间，落位后自动清理）`);
  try {
    fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
    // —— 第一段：逐条解到暂存目录（每条 CRC 校验）。任一失败 → destRoot 零改动 ——
    for (const e of entries) {
      if (!safeEntryName(e.name)) throw new Error(`备份包里有不安全的路径「${e.name}”——已中止，未改动任何数据`);
      if (backupExcluded(e.name)) {
        skipped.push(e.name);
        continue;
      }
      const tmp = path.join(staging, ...e.name.split('/'));
      await zs.extractTo(e, tmp);
      staged.push({ name: e.name, tmp });
    }
    // 备份口令恢复（2026-09-16·hooks.inject）：口令解开的主钥随包内其余文件一起在暂存区就位、同一批 rename 落位——
    //   绝不先于其余文件单独写进数据根；名字不安全整体中止（此时数据根一字未动）；与包内同名以注入件为准、只落位一次。
    for (const x of hooks?.inject || []) {
      if (!safeEntryName(x.name) || backupExcluded(x.name)) throw new Error(`要随恢复一起落位的「${x.name}」路径不安全——已中止，未改动任何数据`);
      const tmp = path.join(staging, ...x.name.split('/'));
      fs.mkdirSync(path.dirname(tmp), { recursive: true });
      fs.writeFileSync(tmp, x.data, { mode: 0o600 });
      const dup = staged.findIndex((s) => s.name === x.name);
      if (dup >= 0) staged.splice(dup, 1);
      staged.push({ name: x.name, tmp });
    }
    // —— 第二段：逐个 rename 落位（同盘 rename·原子）。只有这一段中途失败才可能出现「改了一半」——
    // ★X-04（2026-09-16）对话库按会话分片、知识库按工作区分片后各是一个目录（见 DIR_STORES）：备份里只要带着这个库（分片目录或老单文件任一种），
    //   落位前就把盘上这个库的**两种形态**（分片目录 + 老单文件）都整个改名挪开——恢复＝回到备份那一刻（与单文件时代逐字一致的语义）。
    //   否则「只覆盖包里有的文件」会把备份之后新建的对话 / 知识留下来；盘上留着的老单文件也会被当成「旧版程序写的」并进去——恢复悄悄变成合并。
    //   挪开的全部落位成功才删；落位中途失败就挪回原样（挪不回就原地留着并在日志里说清在哪）。
    const asides: Array<{ from: string; to: string }> = [];
    let committed = false;
    try {
      hooks?.onCommitStart?.(); // ★T110：恢复期旗标只在这一小段内置位（前面接包/快照/解包全程照常允许写入）
      //   刻意放在 try 里：钩子自身万一出岔子，finally 的 onCommitEnd 照样把旗标清干净——绝不把系统卡在只读态
      for (const st of DIR_STORES) {
        if (!staged.some((s) => s.name === st.legacy || s.name.startsWith(st.dir + '/'))) continue;
        for (const name of [st.dir, st.legacy]) {
          const from = path.join(destRoot, name);
          if (!fs.existsSync(from)) continue;
          const to = path.join(destRoot, `_restore-prev-${name}-${process.pid}-${Date.now()}`);
          retryBusySync(() => fs.renameSync(from, to)); // T93 口径：目录里任一文件正被杀软/索引扫着，Windows 就拒绝整目录改名——退避重试
          asides.push({ from, to });
        }
      }
      for (const s of staged) {
        const dest = path.join(destRoot, ...s.name.split('/'));
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        retryBusySync(() => fs.renameSync(s.tmp, dest)); // 刚解出来的文件正是杀软要扫的：撞占用退避重试，别让恢复停在「改了一半」
        appliedCount++;
      }
      committed = true;
    } finally {
      for (const a of asides.slice().reverse()) {
        if (committed) {
          try { fs.rmSync(a.to, { recursive: true, force: true }); } catch { /* 删不掉只占点地方，下次备份也不会带它 */ }
        } else {
          try {
            if (fs.existsSync(a.from)) retryBusySync(() => fs.renameSync(a.from, `${a.to}-partial`));
            retryBusySync(() => fs.renameSync(a.to, a.from));
          } catch (e2) {
            log.error(`一键恢复落位失败后，没能把原来的「${path.basename(a.from)}」挪回去——它完整地留在 ${a.to}（手动改名回 ${path.basename(a.from)} 即可）：${(e2 as Error).message}`);
          }
        }
      }
      hooks?.onCommitEnd?.(); // 成功/失败都清旗标，绝不把系统卡在只读态
    }
  } catch (e) {
    // 黑盒报告 BUG-05：写一半失败绝不能谎称「未改动任何数据」——把已写入数挂到错误上，调用方如实说。
    //   （暂存段失败时 appliedCount 恒为 0＝destRoot 真的一字未动，回执照旧走「未改动任何数据」分支）
    (e as Error & { appliedCount?: number }).appliedCount = appliedCount;
    throw e;
  } finally {
    try { fs.rmSync(staging, { recursive: true, force: true }); } catch { /* 尽力清理 */ }
  }
  return { applied: staged.length, skipped, names: staged.map((s) => s.name) };
}
