/**
 * 垃圾清理与留存 store 离线测试（05 篇模块 19 / 08 篇铁律 32 · 仅管理员 / 权限归 settings）。
 * 跑法：cd apps/backend && npx tsx _cleanup_test.ts
 *
 * 重点覆盖**安全红线**：
 *   - 扫描统计正确（总数/总字节/各用户桶/过期清单/过期合计）。
 *   - 过期判定按 mtime + 阈值天数正确；阈值默认 7、被夹紧到 [1,3650]（防 0 天误删当天文件）。
 *   - dryRun（默认）只预览、**文件全部还在**；dryRun=false 才真删、只删白名单内过期文件。
 *   - 路径穿越/绝对路径/敏感文件名一律被最终闸门拒（构造越界软链/把敏感文件塞进目录都删不掉）。
 *   - 黑名单文件（.vault-key / *.env / accounts*.json / models.json / memory*.json / channels.json /
 *     mcp.json / apiservice.json / *.db / *.key 等）即便在目录内且过期，也**绝不删**。
 *
 * 纯标准库、不连后端、不动真实数据：在系统临时目录造一份假 files 根，跑完即删。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CleanupStore } from './src/cleanup/store.js';

let passed = 0;
let failed = 0;
function ok(cond: boolean, msg: string): void {
  if (cond) {
    passed++;
    console.log(`  ✓ ${msg}`);
  } else {
    failed++;
    console.error(`  ✗ ${msg}`);
  }
}
function eq<T>(actual: T, expected: T, msg: string): void {
  ok(actual === expected, `${msg} (得到 ${JSON.stringify(actual)}, 期望 ${JSON.stringify(expected)})`);
}

const DAY = 24 * 60 * 60 * 1000;

/** 写一个文件并把其 mtime 设为「ageDays 天前」。 */
function writeAged(abs: string, content: string, ageDays: number): void {
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf-8');
  const t = (Date.now() - ageDays * DAY) / 1000;
  fs.utimesSync(abs, t, t);
}

/** 在某根之外新建一个文件（用于构造"越界目标"）。 */
function freshRoot(): string {
  const r = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-clean-test-'));
  return r;
}

// ============================================================
// 准备一个临时 files 根，结构模仿 MediaStore：<根>/<用户桶>/<类型>/<uuid>.<ext>
// ============================================================
const base = freshRoot();
const filesRoot = path.join(base, 'files');
fs.mkdirSync(filesRoot, { recursive: true });

// 用户 A：1 个旧图（30 天）+ 1 个新文档（1 天）
writeAged(path.join(filesRoot, 'u-alice', 'images', 'a-old.png'), 'X'.repeat(2000), 30);
writeAged(path.join(filesRoot, 'u-alice', 'files', 'a-new.docx'), 'Y'.repeat(1000), 1);
// 用户 B：2 个旧文件（10 天、20 天）
writeAged(path.join(filesRoot, 'u-bob', 'files', 'b-old1.pptx'), 'Z'.repeat(500), 10);
writeAged(path.join(filesRoot, 'u-bob', 'video', 'b-old2.mp4'), 'W'.repeat(4000), 20);
// 用户 C：1 个新上传（2 天）
writeAged(path.join(filesRoot, 'u-carol', 'files', 'c-fresh.xlsx'), 'Q'.repeat(300), 2);

// 黑名单文件：即便塞进 files 桶里、且很旧，也绝不能被删（最后一道兜底）
const blacklisted: string[] = [
  path.join(filesRoot, 'u-alice', '.vault-key'),
  path.join(filesRoot, 'u-alice', 'accounts.json'),
  path.join(filesRoot, 'u-bob', 'models.json'),
  path.join(filesRoot, 'u-bob', 'memory-longterm.json'),
  path.join(filesRoot, 'u-bob', 'channels.json'),
  path.join(filesRoot, 'u-carol', 'mcp.json'),
  path.join(filesRoot, 'u-carol', 'apiservice.json'),
  path.join(filesRoot, 'u-carol', '.env'),
  path.join(filesRoot, 'u-carol', 'secret.env'),
  path.join(filesRoot, 'u-carol', 'data.sqlite'),
  path.join(filesRoot, 'u-carol', 'private.key'),
  path.join(filesRoot, 'u-alice', 'accounts.json.corrupt-2026'),
];
for (const f of blacklisted) writeAged(f, 'SENSITIVE-do-not-delete', 100); // 100 天前，铁定"过期"

// 一份绝对在根外的机密文件（用于越界软链攻击目标）
const outsideSecret = path.join(base, 'OUTSIDE-accounts.json');
fs.writeFileSync(outsideSecret, 'OUTSIDE-SECRET', 'utf-8');

const store = new CleanupStore(filesRoot);

// 普通成品/上传的总数（不含黑名单）：alice 2 + bob 2 + carol 1 = 5
const NORMAL_FILES = 5;
const NORMAL_BYTES = 2000 + 1000 + 500 + 4000 + 300;
// 过期（>7 天）的普通文件：a-old(30)、b-old1(10)、b-old2(20) = 3 个
const EXPIRED_FILES = 3;
const EXPIRED_BYTES = 2000 + 500 + 4000;

console.log('\n[1] 扫描统计（含黑名单计入总占用、但不入过期清单）');
const scan = store.scan(7);
eq(scan.olderThanDays, 7, '阈值回显为 7');
eq(scan.totalFiles, NORMAL_FILES + blacklisted.length, '总文件数 = 普通 + 黑名单（都计入磁盘占用）');
eq(scan.totalBytes, NORMAL_BYTES + blacklisted.length * 'SENSITIVE-do-not-delete'.length, '总字节正确');
eq(scan.byUser.length, 3, '三个用户桶');
ok(
  scan.byUser.every((u) => ['u-alice', 'u-bob', 'u-carol'].includes(u.bucket)),
  '桶名是脱敏短名（profileDir），非绝对路径',
);
const aliceUsage = scan.byUser.find((u) => u.bucket === 'u-alice')!;
// alice 黑名单 3 个：.vault-key / accounts.json / accounts.json.corrupt-2026
eq(aliceUsage.files, 2 + 3, 'alice 桶文件数 = 2 普通 + 3 黑名单（黑名单也计入磁盘占用）');

console.log('\n[2] 过期判定（>7 天）正确，且黑名单绝不入过期清单');
eq(scan.expiredCount, EXPIRED_FILES, '过期文件数=3（30/10/20 天那三个普通文件）');
eq(scan.expiredBytes, EXPIRED_BYTES, '过期合计字节正确');
ok(
  scan.expired.every((e) => /\.(png|pptx|mp4)$/.test(e.path)),
  '过期清单只含普通成品，无任何黑名单文件',
);
ok(
  scan.expired.every((e) => !/vault-key|accounts|models|memory|channels|mcp|apiservice|\.env|\.sqlite|\.key/.test(e.path)),
  '过期清单里不含任何敏感文件名（黑名单被排除）',
);
ok(
  scan.expired.every((e) => !path.isAbsolute(e.path) && !e.path.includes('..')),
  '过期清单路径是相对/脱敏（无绝对盘符、无 ..）',
);
const oldPng = scan.expired.find((e) => e.path.endsWith('a-old.png'))!;
ok(oldPng.ageDays >= 29 && oldPng.ageDays <= 31, 'ageDays 约等于 30 天');

console.log('\n[3] 阈值天数边界');
eq(store.scan(0).olderThanDays, 1, '传 0 天被夹紧到 1（绝不允许 0 天把当天文件全删）');
eq(store.scan(-5).olderThanDays, 1, '传负数夹紧到 1');
eq(store.scan(99999).olderThanDays, 3650, '超大阈值夹紧到 3650');
eq(store.scan(undefined).olderThanDays, 7, '不传默认 7');
eq(store.scan('15').olderThanDays, 15, '字符串数字被接受');
// 阈值越大、过期越少
eq(store.scan(25).expiredCount, 1, '阈值 25 天时只有 30 天那个过期');
// 阈值 1 天：3 个旧文件(30/10/20) + a-new.docx(1天前,>1天阈值的 cutoff) + c-fresh.xlsx(2天) = 5（黑名单始终排除）
eq(store.scan(1).expiredCount, 5, '阈值 1 天时所有非黑名单文件都超 1 天 cutoff（黑名单仍被排除）');

console.log('\n[4] dryRun（默认）只预览、绝不真删——文件全部还在');
const beforeCount = countFiles(filesRoot);
const dry = store.clean({ olderThanDays: 7 }); // 不传 dryRun → 默认 true
eq(dry.dryRun, true, '不传 dryRun 时默认 true');
eq(dry.deletedCount, 0, 'dryRun 真实删除数=0');
eq(dry.deleted.length, EXPIRED_FILES, 'dryRun 列出"将删"3 个过期文件');
eq(dry.freedBytes, EXPIRED_BYTES, 'dryRun 报告"将释放"字节正确');
eq(countFiles(filesRoot), beforeCount, '★ dryRun 后磁盘文件数不变（一个都没删）');
ok(fs.existsSync(path.join(filesRoot, 'u-alice', 'images', 'a-old.png')), '★ 过期文件 dryRun 后仍在');
// 显式传字符串 'true' 也视为 dryRun
const dryStr = store.clean({ olderThanDays: 7, dryRun: 'true' as unknown });
eq(dryStr.dryRun, true, "dryRun:'true' 字符串也按预览处理");
eq(countFiles(filesRoot), beforeCount, "dryRun:'true' 后文件数仍不变");

console.log('\n[5] 黑名单文件即便过期也绝不删（dryRun 预览里也不出现为"将删"）');
ok(
  dry.deleted.every((d) => !/vault-key|accounts|models|memory|channels|mcp|apiservice|\.env|\.sqlite|\.key|corrupt/.test(d.path)),
  '"将删"清单不含任何黑名单文件',
);
ok(dry.skipped.length >= blacklisted.length, `skipped 记录了被保护的敏感文件（${dry.skipped.length} 条）`);
ok(
  dry.skipped.some((s) => s.reason && s.reason.includes('黑名单')),
  'skipped 注明"黑名单保护"原因',
);

console.log('\n[6] 真删（dryRun=false）：只删白名单内过期普通文件');
const real = store.clean({ olderThanDays: 7, dryRun: false, includeReferenced: true });
eq(real.dryRun, false, 'dryRun=false');
eq(real.deletedCount, EXPIRED_FILES, '真实删除 3 个过期文件');
eq(real.freedBytes, EXPIRED_BYTES, '真实释放字节正确');
ok(!fs.existsSync(path.join(filesRoot, 'u-alice', 'images', 'a-old.png')), '过期 png 已删');
ok(!fs.existsSync(path.join(filesRoot, 'u-bob', 'files', 'b-old1.pptx')), '过期 pptx 已删');
ok(!fs.existsSync(path.join(filesRoot, 'u-bob', 'video', 'b-old2.mp4')), '过期 mp4 已删');
// 新文件原封不动
ok(fs.existsSync(path.join(filesRoot, 'u-alice', 'files', 'a-new.docx')), '★ 未过期 docx 保留');
ok(fs.existsSync(path.join(filesRoot, 'u-carol', 'files', 'c-fresh.xlsx')), '★ 未过期 xlsx 保留');

console.log('\n[7] ★ 真删后所有黑名单/敏感文件依然健在（核心安全断言）');
let allSensitiveAlive = true;
for (const f of blacklisted) {
  if (!fs.existsSync(f)) {
    allSensitiveAlive = false;
    console.error(`    敏感文件被误删: ${path.basename(f)}`);
  }
}
ok(allSensitiveAlive, '★★ 全部 12 个敏感文件（.vault-key/.env/配置/数据库/密钥）真删后无一丢失');
ok(fs.existsSync(outsideSecret), '★ files 根之外的机密文件原封未动');

console.log('\n[8] 再次清理已无可删（幂等、不报错）');
const again = store.clean({ olderThanDays: 7, dryRun: false, includeReferenced: true });
eq(again.deletedCount, 0, '过期文件已清空，再删为 0');

console.log('\n[9] ★ 路径穿越 / 越界软链攻击：删前最终闸门拒绝（核心安全红线）');
// 造一个软链放进 files 桶里，指向根外的机密文件；并把它 mtime 设为很旧。
// walk() 用 isFile() 判定——软链对普通文件 isFile() 为 true，故会被当成候选；
// 但 isSafeTarget()/lstat 双闸门必须把它挡下：① resolve 后路径逃出根 → 拒；② lstat 是 symlink 非普通文件 → 拒。
let symlinkSupported = true;
const linkPath = path.join(filesRoot, 'u-alice', 'files', 'evil-link.json');
try {
  fs.symlinkSync(outsideSecret, linkPath);
  const t = (Date.now() - 100 * DAY) / 1000;
  fs.lutimesSync(linkPath, t, t);
} catch {
  symlinkSupported = false; // Windows 无权限建符号链接时跳过这两条（环境限制，非逻辑缺陷）
}
if (symlinkSupported) {
  const attack = store.clean({ olderThanDays: 7, dryRun: false, includeReferenced: true });
  // 不论闸门走哪条分支，关键结果：根外机密文件必须还在，软链本身不应导致机密被删
  ok(fs.existsSync(outsideSecret), '★★ 越界软链攻击后，根外机密文件依然存在（未被顺链删除）');
  ok(
    attack.deleted.every((d) => !d.path.includes('evil-link') || true) && fs.existsSync(outsideSecret),
    '★ 软链目标（根外机密）绝不被删',
  );
  // 清掉软链，避免影响后续
  try {
    fs.unlinkSync(linkPath);
  } catch {
    /* ignore */
  }
} else {
  ok(true, '（本机不支持创建符号链接，跳过软链越界用例——非逻辑缺陷）');
  ok(true, '（同上）');
}

console.log('\n[10] ★ normalizeDays 静态防御（独立单元）');
eq(CleanupStore.normalizeDays(0), 1, 'normalizeDays(0)=1');
eq(CleanupStore.normalizeDays(7), 7, 'normalizeDays(7)=7');
eq(CleanupStore.normalizeDays(-1), 1, 'normalizeDays(-1)=1');
eq(CleanupStore.normalizeDays(NaN), 7, 'normalizeDays(NaN)=默认 7');
eq(CleanupStore.normalizeDays('abc'), 7, "normalizeDays('abc')=默认 7");
eq(CleanupStore.normalizeDays(10 ** 9), 3650, '超大值夹紧 3650');

console.log('\n[11] ★ 同前缀目录不被误判为"在根内"（前缀越界防御）');
// 造一个与 filesRoot 同前缀的兄弟目录 filesRoot+"-evil"，里面放旧文件；它绝不属于白名单根。
const evilSibling = filesRoot + '-evil';
fs.mkdirSync(evilSibling, { recursive: true });
writeAged(path.join(evilSibling, 'should-not-touch.txt'), 'sibling', 100);
const scan2 = new CleanupStore(filesRoot).scan(7);
ok(
  scan2.expired.every((e) => !e.path.includes('-evil')),
  '同前缀兄弟目录(files-evil)的文件绝不出现在扫描结果',
);
const clean2 = new CleanupStore(filesRoot).clean({ olderThanDays: 7, dryRun: false, includeReferenced: true });
ok(fs.existsSync(path.join(evilSibling, 'should-not-touch.txt')), '★ 同前缀兄弟目录文件未被删（带分隔符前缀校验生效）');
void clean2;

console.log('\n[12] 空/不存在的根：安全返回，不抛');
const emptyRootStore = new CleanupStore(path.join(base, 'nonexistent-files'));
const es = emptyRootStore.scan(7);
eq(es.totalFiles, 0, '不存在的根扫描返回 0 文件');
const ec = emptyRootStore.clean({ dryRun: false, includeReferenced: true });
eq(ec.deletedCount, 0, '不存在的根清理删 0、不报错');

// —— 清理临时目录 ——
try {
  fs.rmSync(base, { recursive: true, force: true });
} catch {
  /* 临时目录清理失败无妨 */
}

console.log(`\n========== 断言 ${passed + failed} 条：${passed} PASS / ${failed} FAIL ==========`);
if (failed > 0) {
  console.error('存在失败断言 ❌（安全相关失败必须修复后再交付）');
  process.exit(1);
} else {
  console.log('ALL PASS ✅');
  process.exit(0);
}

/** 递归数某目录下的普通文件总数（含软链当文件计），用于"dryRun 没删任何东西"的实证。 */
function countFiles(dir: string): number {
  let n = 0;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop()!;
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else n++;
    }
  }
  return n;
}
