/**
 * 2026-09-27 本机自检（第 2.2 版提示词·20 条）——后端这一侧，全部真跑：
 *  ① 试运行现取密钥巡检结论的内部小接口：同机令牌 + 本轮的票才放行；只回本人这几家（角色自己配了模型就只看它的，没配看账号本人的）；
 *     不带服务商回的原始报错、名字和密钥，不含向量那条（F-03）；
 *  ② 能力总览里的向量模型与知识库检索、体检同一处解析：选了云端向量模型、巡检说用不了 → 照实写「现在用不了、正按关键词查」（F-04）；
 *  ③ 「字面一处都对不上」那句按这次实际走的路写：只按字面查的不说「意思上最接近」，给换词再查的路（F-04）；
 *  ④ 知识库摘录不给目录行：目录行上的命中挪到正文同名那一节；标题对上、正文只有两字词时，摘录落在那两字词所在的一节（F-05）；
 *  ⑤ 改口径：新版照常新增入库，旧条目不删、标「已被取代」；检索时旧的注明新版、排在新版后面；删掉新版＝撤销；
 *     说了取代谁却没对上，如实补一句；面板新建 / 导入那条路改不了这层关系；导出不带它（F-15）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { KnowledgeStore } from '../../src/knowledge/store.js';
import { KB_WEAK_NOTE, KB_WEAK_NOTE_LEXICAL, pickKnowledgeForChat } from '../../src/knowledge/assemble.js';
import { gatewayCreateEntry, supersedeMissNote } from '../../src/knowledge/gateway.js';
import { afterLeadingToc, tocLineAt, tocToBody } from '../../src/knowledge/fusion.js';
import { createKnowledgeInternalRouter } from '../../src/knowledge/internal-routes.js';
import { issueKnowledgeGrant } from '../../src/knowledge/search-grants.js';
import { embeddingRoutingFor } from '../../src/chat/mediaresolve.js';
import { keyHealthStatus, setKeyHealth, type KeyHealth } from '../../src/models/health-state.js';
import { ModelStore } from '../../src/models/store.js';
import { Vault } from '../../src/core/vault.js';
import { buildSystemModules } from '../../src/plugins/capability-catalog.js';
import { knowledgeWriteOf } from '../../src/jobs/executor.js';

function tmp(tag: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `owl-f1-${tag}-`));
}

test('① 巡检结论小接口：令牌 + 票才放行；只回本人这几家；不带原始报错、名字，不含向量那条', async () => {
  const TOKEN = 'unit-f1-' + Math.random().toString(16).slice(2);
  const oldTok = process.env.OWLAGENT_INTERNAL_TOKEN;
  const saved = keyHealthStatus();
  process.env.OWLAGENT_INTERNAL_TOKEN = TOKEN;
  const app = express();
  app.use(express.json());
  app.use('/api/knowledge-internal', createKnowledgeInternalRouter({}));
  const srv = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => srv.once('listening', () => r()));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/knowledge-internal/key-check`;
  const post = async (body: unknown, tok: string | null = TOKEN): Promise<{ status: number; json: Record<string, unknown> }> => {
    const r = await fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(tok ? { 'X-OwlAgent-Internal': tok } : {}) }, body: JSON.stringify(body) });
    return { status: r.status, json: (await r.json().catch(() => ({}))) as Record<string, unknown> };
  };
  const row = (username: string, providerId: string, ok: boolean, at: number, extra: Partial<KeyHealth> = {}): KeyHealth =>
    ({ username, providerId, name: `名字-${providerId}`, baseURL: `https://${providerId}.example/v1`, ok, keyInvalid: !ok, at, ...extra });
  try {
    setKeyHealth([
      row('wang', 'p1', false, 1, { error: 'HTTP 401 at https://secret.example/v1?key=abc' }),
      row('wang', 'embedding', false, 2, { error: 'HTTP 404' }),
      row('wang-role', 'p9', true, 3),
      row('li', 'p2', true, 4),
    ]);
    const g = issueKnowledgeGrant({ account: 'wang', workspaceKey: 'wang', channel: 'job' });
    assert.equal((await post({ grant: g }, null)).status, 403, '没带同机令牌');
    assert.equal((await post({ grant: g }, 'wrong')).status, 403, '令牌错');
    assert.equal((await post({ grant: 'nope' })).status, 403, '票错');
    const own = await post({ grant: g });
    assert.equal(own.status, 200);
    assert.deepEqual(own.json, { checks: [{ providerId: 'p1', baseURL: 'https://p1.example/v1', ok: false, keyInvalid: true, at: 1 }] },
      '只回本人的；向量那条不在；别人的不给');
    assert.ok(!JSON.stringify(own.json).includes('secret') && !JSON.stringify(own.json).includes('名字-'), '不带原始报错、不带名字');
    const role = await post({ grant: issueKnowledgeGrant({ account: 'wang', workspaceKey: 'wang-role', channel: 'web' }) });
    assert.deepEqual((role.json.checks as Array<{ providerId: string }>).map((c) => c.providerId), ['p9'], '角色自己配了模型：只看它的');
    const bare = await post({ grant: issueKnowledgeGrant({ account: 'wang', workspaceKey: 'wang-other', channel: 'web' }) });
    assert.deepEqual((bare.json.checks as Array<{ providerId: string }>).map((c) => c.providerId), ['p1'], '角色没配：看账号本人的（与拉起引擎时取模型同一口径）');
  } finally {
    setKeyHealth(saved);
    await new Promise<void>((r) => srv.close(() => r()));
    if (oldTok === undefined) delete process.env.OWLAGENT_INTERNAL_TOKEN;
    else process.env.OWLAGENT_INTERNAL_TOKEN = oldTok;
  }
});

test('② 能力总览的向量模型：与检索、体检同一处解析；巡检说用不了就照实写，且只转状态码', () => {
  const dir = tmp('emb');
  const saved = keyHealthStatus();
  try {
    const models = new ModelStore(dir, new Vault(dir));
    assert.equal(embeddingRoutingFor(models, 'u'), null, '没选云端向量模型：内置本地');
    const local = JSON.stringify(buildSystemModules({ models: { roles: {}, providers: [], embedding: null } }));
    assert.match(local, /当前：内置本地向量模型/);
    const p = models.upsertProvider('u', { type: 'openai-compatible', name: '方舟', baseURL: 'https://ark.example/api/v3', models: ['doubao-embedding-vision'], apiKey: 'K' });
    models.setRole('u', 'embedding', p.id, 'doubao-embedding-vision');
    assert.deepEqual(embeddingRoutingFor(models, 'u'), { model: 'doubao-embedding-vision' }, '巡检没说有事：照常');
    setKeyHealth([{ username: 'u', providerId: 'embedding', name: '向量模型', baseURL: 'https://ark.example/api/v3', ok: false, keyInvalid: false, error: 'HTTP 404', at: Date.now() }]);
    const emb = embeddingRoutingFor(models, 'u');
    assert.deepEqual(emb, { model: 'doubao-embedding-vision', failing: 'HTTP 404' });
    const text = JSON.stringify(buildSystemModules({ models: { roles: { embedding: { providerId: p.id, model: 'doubao-embedding-vision' } }, providers: [{ id: p.id, name: '方舟' }], embedding: emb } }));
    assert.match(text, /选的是 doubao-embedding-vision，现在用不了（HTTP 404），知识库正按关键词查/);
    assert.doesNotMatch(text, /内置本地向量模型（模型页可换成云端向量模型）/, '不再和体检提醒打架');
    setKeyHealth([{ username: 'u', providerId: 'embedding', name: '向量模型', baseURL: 'https://ark.example/api/v3', ok: false, keyInvalid: false, error: 'connect ECONNREFUSED 10.1.2.3:443', at: Date.now() }]);
    assert.equal(embeddingRoutingFor(models, 'u')?.failing, '用不了', '别的原始报错不转（可能带地址）');
  } finally {
    setKeyHealth(saved);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('③ 只按字面查、又一处都对不上：照实说是按字面查的、给换词再查的路，不说「意思上最接近」', async () => {
  const root = tmp('lex');
  try {
    const kb = new KnowledgeStore(root);
    kb.create('u', { title: '8.5 人情账', content: '逢年过节记得走动，别只在要单时出现。', tags: ['客户'] } as never); // 标签对上被召回，正文与问题字面对不上
    const r = await pickKnowledgeForChat(kb, undefined, 'u', '客户嫌贵怎么回应');
    assert.ok(r.block.includes(KB_WEAK_NOTE_LEXICAL), r.block.slice(0, 300));
    assert.ok(!r.block.includes(KB_WEAK_NOTE), '没按意思查，就不说「意思上最接近」');
    assert.ok(r.block.indexOf(KB_WEAK_NOTE_LEXICAL) < r.block.indexOf('人情账'), '先说明，再给资料');
    assert.equal(r.items.length, 1, '资料照给、一条不少');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('④ 摘录不给目录行：目录行命中挪到正文同名那一节；开头整块目录跳过；标题对上、正文只有两字词也落在那一节', () => {
  const toc = '目录\n一、公司简介\t1\n二、联系电话\t2\n三、公司地址\t3\n';
  const body = toc + '说明文字。'.repeat(300) + '\n二、联系电话\n总机 0510-12345678，销售热线 400-000-0000。\n' + '其他内容。'.repeat(200);
  const inToc = body.indexOf('联系电话');
  assert.ok(tocLineAt(body, inToc), '前提：第一次出现在目录行上');
  const at = tocToBody(body, inToc);
  assert.ok(at > toc.length && body.slice(at).startsWith('二、联系电话\n总机'), '挪到正文同名那一节');
  assert.equal(tocToBody('只有一行\n别的\t3\n', 7), 7, '正文里找不到同名标题：原位置不动');
  assert.equal(afterLeadingToc(body), toc.length, '开头整块目录跳过');
  assert.equal(afterLeadingToc('第一段正文。\n第二段。'), 0, '开头不是目录：不动');
  const root = tmp('toc');
  try {
    const kb = new KnowledgeStore(root);
    kb.create('u', { title: '海澜集团介绍', content: body } as never);
    const r = kb.retrieveForChat('u', '海澜集团电话', 4).results;
    assert.equal(r.length, 1);
    assert.match(r[0].snippet, /总机 0510-12345678/, '摘录落在「联系电话」那一节');
    assert.doesNotMatch(r[0].snippet, /\t\d/, '不给「标题 + 页码」目录行');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('⑤ 改口径：新版新增、旧的不删标「已被取代」；检索时新版在前、旧的注明以新版为准；删掉新版＝撤销', async () => {
  const root = tmp('sup');
  try {
    const kb = new KnowledgeStore(root);
    const scope = { account: 'u', workspaceKey: 'u', channel: 'web' as const };
    const old = kb.create('u', { title: '品牌定位', content: '我们的品牌定位是平价走量，主打县城市场。', tags: ['品牌定位'] } as never)!; // 带标签：旧的本来排在前面
    const missIn = { title: '别的资料', content: '正文。', supersedes: 'no-such-id' };
    const miss = gatewayCreateEntry({ knowledge: kb }, scope, missIn);
    assert.ok(miss && miss.supersedes === undefined, '条目号对不上：新条目照常存好、不记取代关系');
    assert.match(supersedeMissNote(missIn, miss), /没找到要取代的那条旧资料.*旧的那条没动/);
    const input = { title: '品牌定位（新）', content: '我们的品牌定位改为高端专业，主打规模养殖场。', supersedes: old.id };
    const neu = gatewayCreateEntry({ knowledge: kb }, scope, input)!;
    assert.equal(neu.supersedes, old.id);
    assert.equal(supersedeMissNote(input, neu), '', '对上了：不补话');
    const oldNow = kb.get('u', old.id)!;
    assert.equal(oldNow.supersededBy, neu.id);
    assert.equal(oldNow.content, '我们的品牌定位是平价走量，主打县城市场。', '旧的正文一字不动');
    assert.equal(oldNow.enabled, true, '旧的不停用、照样找得到');
    for (const extra of [[], ['u2']]) { // 单库与多库聚合同一把尺
      const r = await pickKnowledgeForChat(kb, undefined, 'u', '品牌定位', extra);
      const iNew = r.block.indexOf('品牌定位（新）');
      const iOld = r.block.indexOf('品牌定位（旧版：已被「品牌定位（新）」取代——两处说法不一样时以新版为准）');
      assert.ok(iNew >= 0 && iOld > iNew, `新版排在旧版前面（extra=${extra.join(',')}）：${r.block.slice(0, 500)}`);
      assert.equal(r.items.length, 2, '旧的照样给');
    }
    kb.remove('u', neu.id);
    const undone = await pickKnowledgeForChat(kb, undefined, 'u', '品牌定位');
    assert.doesNotMatch(undone.block, /旧版/, '删掉新版＝撤销：旧的不再标');
    const sneaky = kb.create('u', { title: '夹带', content: '正文。', supersedes: old.id } as never)!;
    assert.equal(sneaky.supersedes, undefined, '面板新建 / 导入那条路改不了取代关系');
    assert.ok(!JSON.stringify(kb.exportAll('u')).includes('supersede'), '导出不带这层关系（实例字段）');
    assert.equal(knowledgeWriteOf({ title: 't', content: 'c', supersedes: old.id })?.supersedes, old.id, '定时任务收事件时带上');
    assert.equal(knowledgeWriteOf({ title: 't', content: 'c' })?.supersedes, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
