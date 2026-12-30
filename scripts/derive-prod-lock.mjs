#!/usr/bin/env node
// 从 npm 工作区根锁派生「只含后端生产依赖」的独立 package.json 和 package-lock.json。
// 仓库根锁里钉着开发与测试真正跑的版本。拿它派生出后端一家的锁再 npm ci，安装包里的每个依赖就和测过的逐版本一致。
// 遇到看不懂的形态（锁过期、工作区链接、位置冲突）直接报错，由调用方决定怎么办，绝不猜。
//
// Windows 打包（发行工具/_build-package.ps1）和 macOS / Linux 打包（发行工具/build-unix.mjs）共用这一份。
// 用法：node scripts/derive-prod-lock.mjs <根 package-lock.json> <apps/backend/package.json> <输出目录> [工作区路径，缺省 apps/backend]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 依赖声明是否逐项相同（不看顺序）。 */
const same = (a, b) => JSON.stringify(Object.entries(a || {}).sort()) === JSON.stringify(Object.entries(b || {}).sort());

/** 锁文件里一个位置的上一层目录；到根再往上返回 null。 */
const up = (base) => {
  if (!base) return null;
  const m = base.match(/^(.*?)\/?node_modules\/(?:@[^/]+\/[^/]+|[^/]+)$/);
  if (m) return m[1];
  const j = base.lastIndexOf('/');
  return j >= 0 ? base.slice(0, j) : '';
};

/**
 * @param {object} lock 根 package-lock.json
 * @param {object} pkg  工作区自己的 package.json
 * @param {string} [workspace] 工作区路径
 * @returns {{ pkg: object, lock: object, pins: Record<string,string>, count: number, direct: number }}
 */
export function deriveProdLock(lock, pkg, workspace = 'apps/backend') {
  const WS = workspace.replace(/\\/g, '/');
  if (!lock || typeof lock.packages !== 'object' || !(lock.lockfileVersion >= 2)) {
    throw new Error('root lockfile is not v2/v3 (no "packages" section)');
  }
  const P = lock.packages;
  const ws = P[WS];
  if (!ws) throw new Error(`workspace ${WS} not found in root lockfile`);
  const deps = { ...(pkg.dependencies || {}) };
  const optDeps = { ...(pkg.optionalDependencies || {}) };
  // 锁里记的范围必须和 package.json 声明的一字不差，否则锁已过期。
  if (!same(ws.dependencies, deps)) throw new Error(`root lockfile is stale: ${WS} dependencies differ from package.json (run npm install in the repo)`);
  if (!same(ws.optionalDependencies, optDeps)) throw new Error(`root lockfile is stale: ${WS} optionalDependencies differ from package.json`);

  // 与 Node 同样的查找顺序：<目录>/node_modules/<包名>，找不到就往上一层。
  const resolveFrom = (from, name) => {
    for (let base = from; base !== null; base = up(base)) {
      const cand = (base ? base + '/' : '') + 'node_modules/' + name;
      if (P[cand]) return cand;
    }
    return null;
  };

  const keep = new Map();
  const queue = [];
  const add = (from, name, optional, why) => {
    const loc = resolveFrom(from, name);
    if (!loc) {
      if (optional) return;
      throw new Error(`cannot resolve ${name} in root lockfile (${why})`);
    }
    if (P[loc].link) throw new Error(`${name} resolves to a workspace link (${loc}); cannot install standalone`);
    if (!keep.has(loc)) { keep.set(loc, P[loc]); queue.push(loc); }
  };
  for (const n of Object.keys(deps)) add(WS, n, false, `${WS} dependencies`);
  for (const n of Object.keys(optDeps)) add(WS, n, true, `${WS} optionalDependencies`);
  while (queue.length) {
    const loc = queue.shift();
    const e = P[loc];
    for (const n of Object.keys(e.dependencies || {})) add(loc, n, false, `dependency of ${loc}`);
    for (const n of Object.keys(e.optionalDependencies || {})) add(loc, n, true, `optional dependency of ${loc}`);
    const meta = e.peerDependenciesMeta || {};
    for (const n of Object.keys(e.peerDependencies || {})) add(loc, n, !!(meta[n] && meta[n].optional), `peer dependency of ${loc}`);
  }

  // 换根：后端变成项目根。提到根上的 node_modules/* 位置不变，工作区里面的往上提一层，别的位置表达不了。
  const newLoc = (loc) => {
    if (loc.startsWith(WS + '/node_modules/')) return loc.slice(WS.length + 1);
    if (loc.startsWith('node_modules/')) return loc;
    throw new Error(`dependency sits outside the workspace tree (${loc}); cannot re-root`);
  };
  const rootEntry = { name: pkg.name, version: pkg.version, dependencies: deps };
  if (Object.keys(optDeps).length) rootEntry.optionalDependencies = optDeps;
  const outPkgs = { '': rootEntry };
  for (const [loc, e] of keep) {
    const nl = newLoc(loc);
    if (outPkgs[nl]) throw new Error(`location conflict while re-rooting: ${nl}`);
    const c = { ...e };
    // 能从生产依赖走到，就不是开发依赖。devOptional（开发或可选）在这里等于可选。
    if (c.devOptional) { delete c.devOptional; c.optional = true; }
    delete c.dev;
    outPkgs[nl] = c;
  }
  const pins = {};
  for (const n of Object.keys(deps)) pins[n] = P[resolveFrom(WS, n)].version;

  const outPkg = { name: pkg.name, version: pkg.version, private: true, dependencies: deps };
  if (Object.keys(optDeps).length) outPkg.optionalDependencies = optDeps;
  return {
    pkg: outPkg,
    lock: { name: pkg.name, version: pkg.version, lockfileVersion: 3, requires: true, packages: outPkgs },
    pins,
    count: keep.size,
    direct: Object.keys(deps).length,
  };
}

/** 派生并写成 package.json、package-lock.json 和 .lock-pins.json（装完后回读版本用）。 */
export function writeProdLock(rootLockPath, pkgPath, outDir, workspace) {
  const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
  const result = deriveProdLock(read(rootLockPath), read(pkgPath), workspace);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'package.json'), JSON.stringify(result.pkg, null, 2) + '\n');
  fs.writeFileSync(path.join(outDir, 'package-lock.json'), JSON.stringify(result.lock, null, 2) + '\n');
  fs.writeFileSync(path.join(outDir, '.lock-pins.json'), JSON.stringify(result.pins, null, 1) + '\n');
  return result;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  const [rootLockPath, pkgPath, outDir, workspace] = process.argv.slice(2);
  if (!rootLockPath || !pkgPath || !outDir) {
    console.error('usage: derive-prod-lock.mjs <root package-lock.json> <workspace package.json> <out dir> [workspace path]');
    process.exit(2);
  }
  const result = writeProdLock(rootLockPath, pkgPath, outDir, workspace || undefined);
  console.log(`DERIVED packages=${result.count} direct=${result.direct}`);
}
