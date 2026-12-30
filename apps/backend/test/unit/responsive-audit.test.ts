// T154 · 三宽响应式体检的可测部分（2026-09-06）：面板清单解析 + 脚本纪律。
//   体检本体要真拉浏览器，归 e2e 并行门禁跑；这里只钉住**最容易悄悄漂掉的那一处**——
//   「面板清单从注册表现读」的正则。注册表一改格式，正则漂了却没人发现，体检就会静悄悄少查几个面板。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const testDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(testDir, 'headless-responsive-audit.mjs');
const REGISTRY = path.resolve(testDir, '..', '..', 'frontend', 'src', 'panels', 'registry.ts');

test('T154 面板清单从注册表现读：解析出 ≥27 项、键不重复、点名几个必在的面板', async () => {
  const { parsePanels } = await import('../headless-responsive-audit.mjs');
  const panels = parsePanels(fs.readFileSync(REGISTRY, 'utf8'));
  assert.ok(panels.length >= 27, `注册表应解析出 ≥27 个面板（实测 ${panels.length}）——正则漂了体检就会少查面板`);
  const keys = panels.map((p) => p.key);
  assert.equal(new Set(keys).size, keys.length, '解析出的面板键不许重复');
  for (const k of ['conversation', 'settings', 'models', 'rpa', 'knowledge', 'users', 'cleanup']) {
    assert.ok(keys.includes(k), `面板 ${k} 没被解析到`);
  }
  for (const p of panels) assert.ok(p.label && p.label.length > 0, `面板 ${p.key} 没解析出 label（命令面板靠 label 定位）`);
  // 注册表里登记了多少个，就得体检多少个——手抄一份清单必然漏
  const declared = (fs.readFileSync(REGISTRY, 'utf8').match(/^\s*\{ key: '/gm) || []).length;
  assert.ok(panels.length >= Math.min(declared, 27), `注册表里有 ${declared} 项声明，只解析出 ${panels.length} 项`);
});

test('T154 体检脚本纪律：隔离守卫第一条 import、工件落临时目录、只给违规格存图、被 import 时绝不开跑', () => {
  const src = fs.readFileSync(SCRIPT, 'utf8').replace(/\r\n/g, '\n');
  const first = src.search(/^\s*import\b/m);
  const guard = src.search(/^\s*import\s+(?:\{[^}]*\}\s+from\s+)?'\.\/_iso-guard\.mjs'/m);
  assert.ok(guard >= 0 && first === guard, '隔离守卫必须是第一条 import（否则模块体会抢先写盘）');
  assert.ok(src.includes("artifactsDir('responsive')"), '报告与截图必须落 <tmp>/owl-test-artifacts/responsive/（绝不脏工作树）');
  assert.ok(/if \(probe\.overflow\.length\) \{[\s\S]{0,400}screenshot/.test(src),
    '只给**有违规**的 (宽度, 面板) 存图——全绿的那格只记一行 json，常态耗时才压得住');
  assert.ok(/if \(process\.argv\[1\][\s\S]{0,120}import\.meta\.url\) \{/.test(src), '必须用「入口就是本文件」判定包住 main()');
  // 首轮只报数不改：本体永远退 0，只有环境跑不起来才退 2
  assert.ok(/process\.exit\(0\);?\s*\}\s*$/m.test(src) || src.includes('process.exit(0)'), '体检本体必须永远退 0（首轮只报数不改）');
  assert.ok(!/process\.exit\(1\)/.test(src), '首轮不许因为发现违规就把门禁判红（卡面口径：只出报告）');
  for (const w of ['375', '768', '1280']) assert.ok(src.includes(w), `三宽里缺 ${w}`);
  assert.ok(src.includes('scrollWidth') && src.includes('clientWidth'), '断言必须是 scrollWidth <= clientWidth（不横向溢出）');
  assert.ok(src.includes('scrollingElement') && src.includes(".overlay"), '文档与面板根元素两条都要查');
});

test('T154 体检脚本已被并行门禁自动收编（不许靠加 EXCLUDE 把刚建好的闸关掉）', async () => {
  const guard = await import('../_iso-guard.mjs');
  const isParallelCandidate = (guard as unknown as { isParallelCandidate: (n: string) => boolean }).isParallelCandidate;
  assert.ok(isParallelCandidate('headless-responsive-audit.mjs'), '三宽体检必须在并行门禁的发现范围内');
  const par = fs.readFileSync(path.join(testDir, 'e2e-parallel.mjs'), 'utf8');
  assert.ok(!par.includes('headless-responsive-audit'), '不许被点名排除（排一支＝少跑一道刚建好的真验）');
});
