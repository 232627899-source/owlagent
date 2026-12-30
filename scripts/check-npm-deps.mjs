#!/usr/bin/env node
// npm 依赖对账（2026-08-30·诊断+门禁共用）：package.json dependencies × src 实际 import。
// 锚定脚本自身位置（杜绝 cwd 差致读错包）；退出码非 0 = 有幽灵/未用依赖（供测试门禁用）。
// 缘起：iconv-lite 幽灵依赖（用了没声明·靠传递依赖跑着）靠人工对账偶然发现。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function scan(app, srcRel) {
  const pkgPath = path.join(root, app, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const deps = new Set(Object.keys(pkg.dependencies || {}));
  const dev = new Set(Object.keys(pkg.devDependencies || {}));
  const used = new Set();
  const walk = (d) => {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name === 'node_modules' || e.name === 'dist') continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (!/\.(ts|vue|mjs|js)$/.test(e.name)) continue;
      const src = fs.readFileSync(p, 'utf8');
      for (const m of src.matchAll(/(?:import[\s\S]{0,400}?from\s*|import\s*\(\s*|require\(\s*)['"]([^'."][^'"]*)['"]/g)) {
        const s = m[1];
        if (s.startsWith('node:') || s.includes('.vue')) continue;
        if (/[^A-Za-z0-9@/._-]/.test(s)) continue; // 模板串误抓（含空格/等号等）
        used.add(s.startsWith('@') ? s.split('/').slice(0, 2).join('/') : s.split('/')[0]);
      }
    }
  };
  walk(path.join(root, srcRel));
  const ghost = [...used].filter((u) => !deps.has(u) && !dev.has(u));
  const unused = [...deps].filter((d) => !used.has(d)); // 生产依赖没被 import（devDeps 不算·构建工具正常不用 import）
  return { app, ghost, unused };
}

const results = [scan('apps/backend', 'apps/backend/src'), scan('apps/frontend', 'apps/frontend/src')];
let bad = 0;
for (const r of results) {
  console.log(`[${r.app}] 幽灵依赖: ${r.ghost.join(', ') || '无'} · 未用生产依赖: ${r.unused.join(', ') || '无'}`);
  if (r.ghost.length || r.unused.length) bad += 1;
}
process.exit(bad ? 1 : 0);
