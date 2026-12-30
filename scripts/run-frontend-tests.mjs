#!/usr/bin/env node
// RWR-B00 · 前端测试运行器：跑 apps/frontend/test/*.test.ts（RWR-B00 把根目录 _command_test.ts 迁入并接线）。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { testConcurrencyArgs } from './test-concurrency.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.join(root, 'apps', 'frontend', 'test');
const files = process.argv.slice(2);
// Windows 上 npx 转发所有绝对路径会超过 cmd 的命令行上限。直接使用本地 tsx 注册器，
// 让 Node 在测试目录解析匹配式。点名的路径仍按调用方的工作目录解释。
const targets = files.length ? files.map((f) => path.resolve(f)) : ['apps/frontend/test/*.test.ts'];
if (!files.length && (!fs.existsSync(dir) || !fs.readdirSync(dir).some((f) => /\.test\.ts$/.test(f)))) {
  console.error('[frontend-tests] 没有发现前端测试文件（apps/frontend/test/*.test.ts）');
  process.exit(1);
}
// T92 计数旁路：spec 照旧进 stdout（stdio:'inherit' 一个字没动·实时进度一字不少），
//   另挂一支只写文件不吐字的 reporter，把这一趟的通过数/总数落到 qa_reports/_counts-frontend.json。
const reporters = [
  '--test-reporter=spec', '--test-reporter-destination=stdout',
  // 必须传 file:// URL：node 的 reporter 解析走 ESM 规范，Windows 的 D:\… 盘符路径会被当成协议名报错。
  `--test-reporter=${pathToFileURL(path.join(root, 'scripts', 'test-count-reporter.mjs')).href}`, '--test-reporter-destination=stdout',
];
const r = spawnSync(process.execPath, [
  '--import', 'tsx', '--test', ...testConcurrencyArgs().slice(1), ...reporters, ...targets,
], {
  cwd: root, stdio: 'inherit', shell: false, timeout: 300_000,
  env: { ...process.env, OWL_COUNTS_FACE: 'frontend' },
});
if (r.error || r.signal) {
  console.error(`[frontend-tests] ✖ 子进程异常终止${r.signal ? `（信号 ${r.signal}）` : ''}——疑似超墙钟被杀（按失败处理，绝不假绿）`);
  process.exit(1);
}
process.exit(r.status ?? 1);
