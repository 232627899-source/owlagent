/**
 * 运行日志 store 离线测试（05 篇模块 13 / 权限 logs）。
 * 跑法：cd apps/backend && npx tsx _logs_store_test.ts
 *
 * 覆盖：列文件、读取、级别 / 关键字过滤、尾部行数限制、路径穿越被拒、禁用边界、白名单排除敏感文件。
 * 纯标准库、不连后端、不动真实数据：在系统临时目录里建一份假 logs 目录，跑完即删。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LogsStore } from './src/logs/store.js';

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

// —— 准备一个临时 logs 目录 ——
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-logs-test-'));
const logDir = path.join(tmpRoot, 'logs');
fs.mkdirSync(logDir, { recursive: true });

function line(iso: string, level: string, scope: string, msg: string): string {
  return `${iso} [${level}] (${scope}) ${msg}\n`;
}

// 两个合法日志文件（不同日期）
const fileNew = 'app-2026-06-12.log';
const fileOld = 'app-2026-06-11.log';
fs.writeFileSync(
  path.join(logDir, fileNew),
  [
    line('2026-06-12T08:00:00.000Z', 'INFO', 'server', '后端已监听 http://127.0.0.1:8787'),
    line('2026-06-12T08:00:01.000Z', 'DEBUG', 'chat', '收到对话请求 hello'),
    line('2026-06-12T08:00:02.000Z', 'WARN', 'chat', '模型响应较慢'),
    line('2026-06-12T08:00:03.000Z', 'ERROR', 'gateway', '连接引擎失败 timeout'),
    line('2026-06-12T08:00:04.000Z', 'INFO', 'chat', '对话完成 keyword-MARKER 在此'),
  ].join(''),
  'utf-8',
);
fs.writeFileSync(
  path.join(logDir, fileOld),
  line('2026-06-11T09:00:00.000Z', 'INFO', 'server', '昨天的日志一行'),
  'utf-8',
);

// 故意放一个敏感文件 + 一个非法命名文件，验证不会被列出 / 读到
fs.writeFileSync(path.join(tmpRoot, '.token'), 'super-secret-token-123', 'utf-8');
fs.writeFileSync(path.join(logDir, '.env'), 'API_KEY=sk-shouldNeverLeak', 'utf-8');
fs.writeFileSync(path.join(logDir, 'notes.txt'), 'not a log', 'utf-8');

const store = new LogsStore(logDir);

console.log('\n[1] 启用状态');
eq(store.enabled, true, 'logDir 非空时 enabled=true');

console.log('\n[2] 列文件');
const listed = store.list();
eq(listed.enabled, true, 'list().enabled=true');
eq(listed.files.length, 2, '只列出 2 个合法日志文件（敏感 / 杂项被白名单排除）');
const names = listed.files.map((f) => f.name);
ok(names.includes(fileNew) && names.includes(fileOld), '两个 app-*.log 都在列表里');
ok(!names.includes('.env') && !names.includes('notes.txt'), '.env / notes.txt 不在列表里');
eq(listed.files[0].name, fileNew, '按文件名倒序：最新的在最前');
ok(listed.files[0].size > 0 && listed.files[0].mtime > 0, '文件含 size / mtime 元信息');

console.log('\n[3] 读取全部行');
const all = store.read(fileNew);
ok(all !== null, '读取合法文件返回非 null');
eq(all!.lines.length, 5, '不过滤时返回全部 5 行');
eq(all!.name, fileNew, '回显文件名');
eq(all!.lines[0].level, 'info', '首行级别解析为 info');
eq(all!.lines[3].level, 'error', '第 4 行级别解析为 error');
eq(all!.truncated, false, '未超限 truncated=false');

console.log('\n[4] 级别过滤（warn 及以上）');
const warnUp = store.read(fileNew, { minLevel: 'warn' });
eq(warnUp!.lines.length, 2, 'warn+ 命中 2 行（warn + error）');
ok(
  warnUp!.lines.every((l) => l.level === 'warn' || l.level === 'error'),
  '过滤后只剩 warn / error',
);

console.log('\n[5] 级别过滤（error）');
const errOnly = store.read(fileNew, { minLevel: 'error' });
eq(errOnly!.lines.length, 1, 'error 命中 1 行');
eq(errOnly!.lines[0].level, 'error', '该行确为 error');

console.log('\n[6] 关键字过滤（大小写不敏感）');
const kw = store.read(fileNew, { keyword: 'keyword-marker' });
eq(kw!.lines.length, 1, '关键字命中 1 行（小写查大写命中）');
ok(kw!.lines[0].text.includes('keyword-MARKER'), '命中行确含关键字');
const kwNone = store.read(fileNew, { keyword: '不存在的词xyz' });
eq(kwNone!.lines.length, 0, '无匹配关键字时返回 0 行');

console.log('\n[7] 级别 + 关键字组合');
const combo = store.read(fileNew, { minLevel: 'info', keyword: 'chat' });
ok(combo!.lines.length >= 1, '组合过滤至少命中 1 行');
ok(
  combo!.lines.every((l) => l.text.toLowerCase().includes('chat')),
  '组合结果每行都含关键字 chat',
);

console.log('\n[8] 尾部行数限制 limit');
const lim = store.read(fileNew, { limit: 2 });
eq(lim!.lines.length, 2, 'limit=2 只回 2 行');
eq(lim!.lines[1].text.includes('keyword-MARKER'), true, '回的是最后 2 行（含末行）');
eq(lim!.truncated, true, '因 limit 截断 truncated=true');

console.log('\n[9] 路径穿越 / 非法文件名一律拒绝（核心安全红线）');
const attacks: unknown[] = [
  '../.token',
  '..\\.token',
  '../../.token',
  '.token',
  '.env',
  'notes.txt',
  'app-2026-06-12.log/../.env',
  'app-2026-06-12.log\0.env',
  '/etc/passwd',
  'C:\\Windows\\win.ini',
  'app-2026-06-12.log ', // 末尾空格在 trim 后仍是合法名 → 这条应当能读，单独验证
  'app-XXXX-06-12.log',
  'foo.log',
  '',
  '   ',
  123,
  null,
  undefined,
  {},
];
for (const a of attacks) {
  if (a === 'app-2026-06-12.log ') continue; // trim 后合法，移到下条单独测
  const r = store.read(a);
  ok(r === null, `拒绝越界 / 非法读取：${JSON.stringify(a)} → null`);
}
// 末尾带空格：trim 后是合法文件名，应当能正常读到（验证 trim 行为而非误判穿越）
const trimmed = store.read('app-2026-06-12.log ');
ok(trimmed !== null && trimmed!.name === fileNew, '文件名首尾空格被 trim 后仍可正常读取');

console.log('\n[10] 读不存在的合法命名 → null');
const missing = store.read('app-2099-01-01.log');
ok(missing === null, '命名合法但文件不存在 → null（404）');

console.log('\n[11] 禁用边界：未启用文件日志（logDir=null）');
const off = new LogsStore(null);
eq(off.enabled, false, 'logDir=null 时 enabled=false');
eq(off.list().enabled, false, '未启用时 list().enabled=false');
eq(off.list().files.length, 0, '未启用时无文件');
eq(off.read(fileNew), null, '未启用时任何读取都 null');

console.log('\n[12] 敏感内容确实读不到（穿越被挡的实证）');
// 通过任何攻击向量都拿不到 .token / .env 的内容
const leakAttempts = ['../.token', '.env', '..\\..\\.token'];
let leaked = false;
for (const a of leakAttempts) {
  const r = store.read(a);
  if (r && r.lines.some((l) => /secret|sk-|API_KEY/i.test(l.text))) leaked = true;
}
ok(!leaked, '任何穿越向量都读不到 .token / .env 的机密内容');

// —— 清理 ——
try {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
} catch {
  /* 临时目录清理失败无妨 */
}

console.log(`\n========== 断言 ${passed + failed} 条：${passed} PASS / ${failed} FAIL ==========`);
if (failed > 0) {
  console.error('存在失败断言 ❌');
  process.exit(1);
} else {
  console.log('ALL PASS ✅');
  process.exit(0);
}
