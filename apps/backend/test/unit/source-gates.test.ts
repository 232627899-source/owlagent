/**
 * T151 · 源码门禁单测：现场跑 scripts/source-gates.mjs 必须绿；五个违例夹具各自变红。
 *
 * 夹具做法：把门禁真正要看的那几个文件浅拷到临时目录（不拷 node_modules，秒级），
 * 用 `--root <夹具>` 让门禁指向副本注入违例——工作树一个字都不动。
 * 品牌词一律从 docs/brand-words.txt 现读，绝不在测试源码里硬编码第三方产品名。
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyDirSync } from '../../src/core/copy-dir.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const sh = process.platform === 'win32';

/** 门禁真正要读的最小面（其余文件对判定毫无影响，拷了只是拖慢）。 */
const FIXTURE_FILES = [
  'docs/brand-words.txt',
  'README.md',
  'apps/frontend/src/utils/markdown.ts',
  'apps/frontend/src/App.vue',
  'apps/frontend/src/i18n/locales/en.ts',
  'apps/frontend/src/i18n/locales/zh-CN.ts',
  'apps/frontend/src/i18n/locales/zh-TW.ts',
  'apps/backend/src/server/realtime-registry.ts',
  'apps/backend/src/channels/raw-ws.ts', // 同时验证「出站 WS 客户端握手不误伤」
  'docs/three-face-manifest.json',        // 第 ⑧ 项的台账
  'docs/three-face-baseline.json',        // 第 ⑧ 项的棘轮基线
];

/**
 * 整目录拷（P3·随第 ⑧ 项加）：第 ⑧ 项按**目录前缀**认面、按反向覆盖判缺席，要看的是
 * apps/backend/src 全域，不是几份点名的文件。这里刻意拷整棵树而不是逐条列路径——
 * 逐条列就是枚举：新加一份面内文件、新拆一个族，夹具会悄悄跟不上，而夹具跟不上时
 * 第 ⑧ 项在夹具里是「什么都没看见」的绿，最需要它的时候反而不作数。
 * 代价实测是毫秒级（这棵树是几百份小 .ts）——这里有意不写死份数，那种数在写下的当天就开始漂。
 */
const FIXTURE_DIRS = ['apps/backend/src'];

const fixtures: string[] = [];

function makeFixture(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-gates-fx-'));
  fixtures.push(dir);
  for (const rel of FIXTURE_DIRS) {
    const src = path.join(root, rel);
    assert.ok(fs.existsSync(src), `夹具源目录不存在（门禁扫描面已漂移）：${rel}`);
    copyDirSync(src, path.join(dir, rel));
  }
  for (const rel of FIXTURE_FILES) {
    const src = path.join(root, rel);
    assert.ok(fs.existsSync(src), `夹具源文件不存在（门禁锚点已漂移）：${rel}`);
    const dst = path.join(dir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
  return dir;
}

function runGates(fxRoot?: string) {
  const args = ['scripts/source-gates.mjs', ...(fxRoot ? ['--root', fxRoot] : [])];
  return spawnSync('node', args, { cwd: root, encoding: 'utf8', shell: sh });
}

function writeFx(dir: string, rel: string, text: string): void {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text, 'utf8');
}

/** 现读词表：第一条硬禁词（不带 + ~ - 前缀的行）。测试源码里绝不写死产品名。 */
function denyWords(): string[] {
  const txt = fs.readFileSync(path.join(root, 'docs/brand-words.txt'), 'utf8');
  return txt
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+#.*$/, '').trim())
    .filter((l) => l && !l.startsWith('#') && !'+~-'.includes(l[0]));
}

after(() => {
  for (const d of fixtures) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 临时目录清不掉不影响判定 */ }
  }
});

test('T151 门禁 1：当前工作树全项全绿（真跑，不是夹具·项数随门禁增减不写死）', () => {
  const r = runGates();
  assert.equal(r.status, 0, `源码门禁必须在当前工作树全绿：\n${r.stdout}${r.stderr}`);
  assert.match(r.stdout, /源码门禁 (\d+)\/\1 通过/);
});

test('T151 门禁 2：夹具基线绿 + 无 git 环境只跳过提交说明子项（不红）', () => {
  const fx = makeFixture();
  const r = runGates(fx);
  assert.equal(r.status, 0, `干净夹具必须全绿：\n${r.stdout}${r.stderr}`);
  assert.match(r.stdout, /提交说明子项跳过/, '没有 .git 时必须降级跳过而不是失败（无 git 环境照样能跑 verify）');
  assert.match(r.stdout, /源码门禁 (\d+)\/\1 通过/);
});

test('T151 门禁 3：注入品牌词 → ① 红', () => {
  const fx = makeFixture();
  assert.equal(runGates(fx).status, 0, '注入前基线必须绿');
  const word = denyWords()[0];
  assert.ok(word, '词表里必须至少有一条硬禁词，否则门禁空转');
  writeFx(fx, 'apps/frontend/src/utils/_fx.ts', `// 演示：对齐 ${word} 的处理方式\nexport const fx = 1;\n`);
  const r = runGates(fx);
  assert.notEqual(r.status, 0, '源码里出现第三方品牌名必须红');
  assert.match(r.stdout, /①/);
  assert.match(r.stdout, /第三方品牌名/);
});

test('T151 门禁 4：第二处 new MarkdownIt → ② 红', () => {
  const fx = makeFixture();
  assert.equal(runGates(fx).status, 0, '注入前基线必须绿');
  writeFx(fx, 'apps/frontend/src/utils/_fx.ts', "import MarkdownIt from 'markdown-it';\nconst md = new MarkdownIt({});\nexport default md;\n");
  const r = runGates(fx);
  assert.notEqual(r.status, 0, '渲染器多点新建必须红');
  assert.match(r.stdout, /②/);
});

test('T151 门禁 5：未登记的服务端 upgrade → ③ 红；出站 WS 客户端握手不误伤', () => {
  const fx = makeFixture();
  // 反向断言：raw-ws.ts 的 req.on('upgrade'…) 在场时基线必须仍绿（否则「修」它就等于删掉出站 WS 通道）。
  const raw = fs.readFileSync(path.join(fx, 'apps/backend/src/channels/raw-ws.ts'), 'utf8');
  assert.match(raw, /req\.on\(\s*'upgrade'/, '夹具必须真带着出站客户端的 upgrade 监听，反向断言才有意义');
  assert.equal(runGates(fx).status, 0, '出站 WS 客户端握手绝不能被判违例');

  writeFx(fx, 'apps/backend/src/server/_fx-ws.ts', "export function attach(server: any) {\n  server.on('upgrade', (req: any, socket: any, head: any) => { void req; void socket; void head; });\n}\n");
  const r = runGates(fx);
  assert.notEqual(r.status, 0, '绕开注册表的服务端 upgrade 必须红');
  assert.match(r.stdout, /③/);
});

test('T151 门禁 6：zh-TW 少一个键 → ④ 红且报出键名', () => {
  const fx = makeFixture();
  assert.equal(runGates(fx).status, 0, '注入前基线必须绿');
  const p = path.join(fx, 'apps/frontend/src/i18n/locales/zh-TW.ts');
  const before = fs.readFileSync(p, 'utf8');
  const after = before.split(/\r?\n/).filter((l) => !/^\s*send\s*:/.test(l)).join('\n');
  assert.notEqual(after, before, '夹具里必须真删掉一行，否则这条测试是空跑');
  fs.writeFileSync(p, after, 'utf8');
  const r = runGates(fx);
  assert.notEqual(r.status, 0, '三语键集合不一致必须红');
  assert.match(r.stdout, /④/);
  assert.match(r.stdout, /home\.send/);
});

test('T151 门禁 7：删掉 prefers-reduced-motion → ⑤ 红', () => {
  const fx = makeFixture();
  assert.equal(runGates(fx).status, 0, '注入前基线必须绿');
  const p = path.join(fx, 'apps/frontend/src/App.vue');
  const before = fs.readFileSync(p, 'utf8');
  const after = before.replace('@media (prefers-reduced-motion: reduce)', '@media screen');
  assert.notEqual(after, before, 'App.vue 里必须真有这条无障碍规则，否则锚点已漂移');
  fs.writeFileSync(p, after, 'utf8');
  const r = runGates(fx);
  assert.notEqual(r.status, 0, '缺无障碍规则必须红');
  assert.match(r.stdout, /⑤/);
});

test('T151 门禁 8：对话面新加一个未表态的事件分支 → ⑧ 红（三面清单接进门禁这条线本身要有人钉）', () => {
  // 第 ⑧ 项自己的行为面全在 apps/backend/test/unit/three-face-gate.test.ts（83 条）里逐条验；
  // 这一条只钉「它真的接进了 source-gates 的 ITEMS、红了会把整条门禁带红」——
  // 变异表实测：把 gateThreeFaces 里那句 fail('⑧', v) 关掉，其余用例照绿。
  const fx = makeFixture();
  assert.equal(runGates(fx).status, 0, '注入前基线必须绿');
  writeFx(fx, 'apps/backend/src/chat/_fx_evt.ts',
    "export const fxEvt = (ev: { type?: string }): boolean => ev.type === '__gates_probe_evt__';\n");
  const r = runGates(fx);
  assert.notEqual(r.status, 0, '面内新加一个没在清单里表态的事件必须红');
  assert.match(r.stdout, /⑧/);
  assert.match(r.stdout, /__gates_probe_evt__/);
});
