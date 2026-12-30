/* 技能带东西（优化清单第 7 条·2026-09-21）：关联流程 + 附带文件——全部行为级：
   ① 归一：只认形状对的、去重封顶；② 注入：两行在预算内追加、放不下静默跳过；③ 真库：建 / 改随字段走、renderSkillLines 真带出两行；
   ④ 真路由：上传经真 MediaStore 落盘 → 技能记下名字与磁盘路径（文件真在盘上）、解除挂接只摘链接不删文件、404/503 如实；
   ⑤ 技能包：导出带 flows 与 assets 元数据，导入只认 flows（文件本体不进包）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sanitizeFlowLinks, sanitizeAssets, renderAssetLines, MAX_FLOW_LINKS } from '../../src/skills/assets.js';
import { SkillsStore, renderSkillLines } from '../../src/skills/store.js';
import { createSkillsRouter } from '../../src/skills/routes.js';
import { MediaStore } from '../../src/media/store.js';
import { lastHandlerFor, mockRes, callHandler } from '../regression-helpers.js';

test('归一：关联流程只认 {id,name}（id 字母数字_-、去重、封顶 20）；附带文件三件齐全才认、按名去重', () => {
  assert.equal(sanitizeFlowLinks('x'), undefined);
  assert.deepEqual(sanitizeFlowLinks([{ id: 'rpa_1', name: ' 周报 ' }, { id: 'rpa_1', name: '重复' }, { id: 'bad id', name: 'x' }, { id: 'rpa_2' }]), [{ id: 'rpa_1', name: '周报' }, { id: 'rpa_2', name: 'rpa_2' }]);
  assert.equal(sanitizeFlowLinks(Array.from({ length: 30 }, (_, i) => ({ id: 'f' + i, name: 'n' + i })))!.length, MAX_FLOW_LINKS);
  assert.equal(sanitizeAssets([{ name: 'a.docx', url: '/api/media/u/files/a.docx' }]), undefined, '缺 path 不认');
  assert.deepEqual(sanitizeAssets([{ name: 'a.docx', url: '/u/a', path: 'D:/x/a.docx', mime: 'application/x', size: 12 }, { name: 'a.docx', url: '/u/b', path: 'D:/x/b' }]), [{ name: 'a.docx', url: '/u/a', path: 'D:/x/a.docx', mime: 'application/x', size: 12 }]);
});

test('注入：关联流程 / 附带文件各一行、在预算内追加；预算不够就静默跳过（指令本体不受影响）', () => {
  const lines: string[] = [];
  const t = renderAssetLines({ flows: [{ id: 'f1', name: '周报流程' }], assets: [{ name: '范本.docx', url: '/u', path: 'D:/a/范本.docx' }] }, lines, 0, 10_000);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /关联流程：「周报流程」.*rpa_run_flow/);
  assert.match(lines[1], /附带文件：范本\.docx → D:\/a\/范本\.docx.*read_file/);
  assert.equal(t, lines[0].length + 1 + lines[1].length + 1);
  const tight: string[] = [];
  assert.equal(renderAssetLines({ flows: [{ id: 'f1', name: 'x' }] }, tight, 0, 10), 0);
  assert.deepEqual(tight, []);
});

test('真库：建 / 改随 flows、assets 走（形状不对丢弃、传空就删）；renderSkillLines 真带出两行', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-skas-'));
  try {
    const store = new SkillsStore(dir);
    const s = store.create('ws', { name: '周报', prompt: '按模板写周报', flows: [{ id: 'rpa_1', name: '周报流程' }], assets: 'junk' })!;
    assert.deepEqual(s.flows, [{ id: 'rpa_1', name: '周报流程' }]);
    assert.equal(s.assets, undefined);
    const r = renderSkillLines(s, 0);
    assert.ok(r.lines.some((l) => l.includes('关联流程：「周报流程」')), '注入行带关联流程');
    const s2 = store.update('ws', s.id, { assets: [{ name: 'a.docx', url: '/u/a', path: 'D:/a.docx' }] })!;
    assert.equal(s2.assets!.length, 1);
    assert.ok(renderSkillLines(s2, 0).lines.some((l) => l.includes('附带文件：a.docx → D:/a.docx')));
    const s3 = store.update('ws', s.id, { flows: [] })!;
    assert.equal(s3.flows, undefined, '传空＝删掉关联');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('真路由：上传经真 MediaStore 落盘（文件真在盘上、技能记下磁盘路径）；同名再传替换；解除只摘链接文件还在；没接媒体库 503；技能不存在 404', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-skas-r-'));
  try {
    const store = new SkillsStore(dir);
    const media = new MediaStore(dir);
    const ws = 'ws1';
    const s = store.create(ws, { name: '范本技能', prompt: '照范本写' })!;
    const auth = { username: 'u', workspaceKey: ws, role: 'user', profileDir: 'u-prof', permissions: { skills: true } };
    const bare = createSkillsRouter(store);
    const r503 = mockRes(auth);
    await callHandler(lastHandlerFor(bare, 'post', '/:id/assets'), { params: { id: s.id }, body: { name: 'a.txt', dataUrl: 'data:text/plain;base64,' + Buffer.from('hello').toString('base64') } }, r503);
    assert.equal(r503.statusCode, 503);
    const router = createSkillsRouter(store, undefined, undefined, undefined, { media });
    const nf = mockRes(auth);
    await callHandler(lastHandlerFor(router, 'post', '/:id/assets'), { params: { id: 'nope' }, body: { name: 'a.txt', dataUrl: 'data:text/plain;base64,aGVsbG8=' } }, nf);
    assert.equal(nf.statusCode, 404);
    const up = mockRes(auth);
    await callHandler(lastHandlerFor(router, 'post', '/:id/assets'), { params: { id: s.id }, body: { name: '范本.txt', dataUrl: 'data:text/plain;base64,' + Buffer.from('第一版').toString('base64') } }, up);
    assert.equal(up.statusCode, 200, JSON.stringify(up.body));
    const asset = (up.body as { asset: { name: string; url: string; path: string } }).asset;
    assert.equal(asset.name, '范本.txt');
    assert.ok(fs.existsSync(asset.path), '文件真在盘上：' + asset.path);
    assert.equal(fs.statSync(asset.path).size, Buffer.byteLength('第一版'), '落盘字节数＝上传内容（9 字节）');
    assert.ok(asset.path.startsWith(path.join(dir, 'files')), '落在本人媒体目录下');
    assert.deepEqual(store.list(ws).skills[0].assets!.map((a) => a.name), ['范本.txt']);
    assert.ok(renderSkillLines(store.list(ws).skills[0], 0).lines.some((l) => l.includes(asset.path)), '注入行带磁盘路径');
    // 同名再传 → 替换（仍一条）
    const up2 = mockRes(auth);
    await callHandler(lastHandlerFor(router, 'post', '/:id/assets'), { params: { id: s.id }, body: { name: '范本.txt', b64: Buffer.from('第二版本').toString('base64'), mime: 'text/plain' } }, up2);
    assert.equal(up2.statusCode, 200);
    assert.equal(store.list(ws).skills[0].assets!.length, 1);
    const p2 = store.list(ws).skills[0].assets![0].path;
    assert.equal(fs.statSync(p2).size, Buffer.byteLength('第二版本'), '同名再传＝换成新内容（12 字节）');
    // 解除：只摘链接，文件还在
    const del404 = mockRes(auth);
    await callHandler(lastHandlerFor(router, 'delete', '/:id/assets/:name'), { params: { id: s.id, name: '没这个' } }, del404);
    assert.equal(del404.statusCode, 404);
    const del = mockRes(auth);
    await callHandler(lastHandlerFor(router, 'delete', '/:id/assets/:name'), { params: { id: s.id, name: '范本.txt' } }, del);
    assert.equal(del.statusCode, 200);
    assert.equal(store.list(ws).skills[0].assets, undefined);
    assert.ok(fs.existsSync(p2), '文件本身还在媒体库');
    // 太大 → 413
    const big = mockRes(auth);
    await callHandler(lastHandlerFor(router, 'post', '/:id/assets'), { params: { id: s.id }, body: { name: 'big.bin', b64: 'A'.repeat(28 * 1024 * 1024 + 1) } }, big);
    assert.equal(big.statusCode, 413);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('技能包：导出带 flows 与 assets 元数据；导入只认 flows（文件本体不进包，assets 不导入）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-skas-p-'));
  try {
    const store = new SkillsStore(dir);
    store.create('a', { name: '周报', prompt: '写周报', flows: [{ id: 'rpa_1', name: '周报流程' }], assets: [{ name: 'x.docx', url: '/u/x', path: 'D:/x.docx' }] });
    const pkg = store.exportAll('a');
    const it = pkg.items[0] as { flows?: unknown; assets?: unknown };
    assert.deepEqual(it.flows, [{ id: 'rpa_1', name: '周报流程' }]);
    assert.deepEqual(it.assets, [{ name: 'x.docx', url: '/u/x', path: 'D:/x.docx' }]);
    store.importWithResolution('b', pkg.items, { default: 'keep' });
    const got = store.list('b').skills[0];
    assert.deepEqual(got.flows, [{ id: 'rpa_1', name: '周报流程' }]);
    assert.equal(got.assets, undefined, '文件本体不在包里，导入端不认元数据');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
