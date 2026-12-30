#!/usr/bin/env node
// 给安装包写一份构建记录 <安装包>.build.json，发布时和安装包一起上传。
// 程序里的「检查更新」（apps/backend/src/admin/update-check.ts）拿里面的构建时间和本机的比，来判断有没有新版。
// 没有这份记录时它只能按标签日期和上传时间猜：打完包过一阵才上传的话，刚装的最新版也会一直提示有新版。
//
// 用法：node scripts/build-record.mjs <安装包> <包里那份 dist/build-info.json>
//   构建时间一定要取包里的：装好以后程序报的就是它。打包时刻总比它晚，用了就永远显示有新版。
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { sha256File } from './package-manifest.mjs';

export function writeBuildRecord(file, { commit = '', builtAt }, sha256 = sha256File(file)) {
  if (!Number.isFinite(Date.parse(builtAt || ''))) throw new Error(`构建信息里没有构建时间，${file} 的构建记录写不了。请重新编译后端再打包。`);
  const out = `${file}.build.json`;
  fs.writeFileSync(out, `${JSON.stringify({ commit, builtAt, sha256 }, null, 2)}\n`);
  return out;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  const [file, info] = process.argv.slice(2);
  if (!file || !info) { console.error('用法：node scripts/build-record.mjs <安装包> <build-info.json>'); process.exit(2); }
  try { console.log(`构建记录：${writeBuildRecord(file, JSON.parse(fs.readFileSync(info, 'utf8')))}`); }
  catch (e) { console.error(e.message); process.exit(1); }
}
