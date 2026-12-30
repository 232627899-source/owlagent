#!/usr/bin/env node
// 打 Windows 包之前核对：课件生成程序（tools/training-deck）装着的依赖，是不是锁里的版本。
// 那份 node_modules 直接进包。锁升了版本、打包机没有重装的话，旧依赖就会悄悄打进去。
// 用法：node scripts/check-deck-deps.mjs [课件生成程序的目录]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** package.json 里的直接依赖，装着的版本和锁里不一样的都列出来；空数组表示一致。 */
export function staleDeps(dir) {
  const read = (...rel) => { try { return JSON.parse(fs.readFileSync(path.join(dir, ...rel), 'utf8')); } catch { return null; } };
  const names = Object.keys(read('package.json')?.dependencies || {});
  if (!names.length) return [`${dir} 里没有课件生成程序的 package.json`];
  const locked = read('package-lock.json')?.packages || {};
  return names.flatMap((name) => {
    const want = locked[`node_modules/${name}`]?.version;
    const have = read('node_modules', name, 'package.json')?.version;
    return want && want === have ? [] : [`${name}：锁里是 ${want || '（没有）'}，装着的是 ${have || '（没装）'}`];
  });
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  const dir = path.resolve(process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'training-deck'));
  const bad = staleDeps(dir);
  for (const line of bad) console.error(line);
  console.log(bad.length ? `课件生成程序的依赖和锁不一致，请在 ${dir} 里运行 npm ci 再打包` : '课件生成程序的依赖与锁一致');
  process.exitCode = bad.length ? 1 : 0;
}
