/* 知识库中途查阅两处（2026-09-27 两份自检）：
   ① 按小节读只读到本节结束（云端 F-13：从「第一通电话的基本原则」读进去，一口气跨了七八个小节才停在字数上限）——
      下一个同级或更高一级的小节标题处截住，写明本节多少字、下一节叫什么；本节比一段长照旧按段翻；不按小节读的一个字不变；
   ② 「电话呢」这类短追问带上本轮上一次查的话一起查（本机 F-15·与轮前预取同一把尺）；完整的问题原样查。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { KnowledgeStore } from '../../src/knowledge/store.js';
import { createKnowledgeInternalRouter } from '../../src/knowledge/internal-routes.js';
import { issueKnowledgeGrant, _resetKnowledgeGrantsForTest } from '../../src/knowledge/search-grants.js';

const filler = (tag: string, n: number): string => `${tag}的正文内容。`.repeat(n);
const DOC = [
  '# 05 首电与邀约话术.docx', '## 开场白', filler('开场白', 100), '## 异议处理', filler('异议处理', 100),
  '# 08 签约流程.docx', filler('签约流程', 100),
].join('\n');

const TOKEN = 'unit-internal-token-' + Math.random().toString(16).slice(2);
interface Ctx { base: string; close: () => Promise<void>; kb: KnowledgeStore }
async function up(): Promise<Ctx> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-kb-secend-'));
  const kb = new KnowledgeStore(dir);
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use('/api/knowledge-internal', createKnowledgeInternalRouter({ knowledge: kb }));
  const srv = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => srv.once('listening', () => r()));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/knowledge-internal`;
  return { base, kb, close: async () => { await new Promise<void>((r) => srv.close(() => r())); fs.rmSync(dir, { recursive: true, force: true }); } };
}
async function post(base: string, p: string, body: unknown): Promise<Record<string, unknown>> {
  const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-OwlAgent-Internal': TOKEN }, body: JSON.stringify(body) });
  assert.equal(r.status, 200);
  return (await r.json()) as Record<string, unknown>;
}
test.beforeEach(() => { process.env.OWLAGENT_INTERNAL_TOKEN = TOKEN; _resetKnowledgeGrantsForTest(); });

test('按小节读：读到下一个同级小节前停住，写明本节多少字、下一节叫什么；接着读从下一节开始', async () => {
  const c = await up();
  try {
    const e = c.kb.create('ws-a', { title: '话术库', content: DOC } as never)!;
    const grant = issueKnowledgeGrant({ account: 'wang', workspaceKey: 'ws-a', channel: 'web' });
    const r = await post(c.base, '/read', { grant, entryId: e.id, heading: '开场白' });
    const start = DOC.indexOf('## 开场白');
    const end = DOC.indexOf('## 异议处理');
    assert.equal(r.offset, start);
    assert.equal(r.text, DOC.slice(start, end), '只读到本节结束，一个字不改');
    assert.deepEqual(r.section, { chars: end - start, ended: true, nextTitle: '异议处理' });
    assert.equal(r.next, end, '接着读从下一节开始');
    const top = await post(c.base, '/read', { grant, entryId: e.id, heading: '首电与邀约话术' });
    assert.equal(top.text, DOC.slice(0, DOC.indexOf('# 08 签约流程.docx')), '一级小节读到下一个一级为止（二级小节算它里面的）');
    const last = await post(c.base, '/read', { grant, entryId: e.id, heading: '签约流程' });
    assert.deepEqual(last.section, { chars: DOC.length - DOC.indexOf('# 08 签约流程.docx'), ended: true }, '最后一节读到资料末尾');
    assert.equal(last.next, undefined);
  } finally {
    await c.close();
  }
});

test('本节比一段长：照旧按段翻、写明本节多少字；不按小节读的一个字不变（没有 section 这一项）', async () => {
  const c = await up();
  try {
    const e = c.kb.create('ws-a', { title: '话术库', content: DOC } as never)!;
    const grant = issueKnowledgeGrant({ account: 'wang', workspaceKey: 'ws-a', channel: 'web' });
    const r = await post(c.base, '/read', { grant, entryId: e.id, heading: '异议处理', length: 300 });
    const start = DOC.indexOf('## 异议处理');
    assert.equal(r.text, DOC.slice(start, start + 300));
    assert.equal(r.next, start + 300);
    assert.deepEqual(r.section, { chars: DOC.indexOf('# 08 签约流程.docx') - start, ended: false, nextTitle: '08 签约流程.docx' });
    const plain = await post(c.base, '/read', { grant, entryId: e.id, offset: 5, length: 300 });
    assert.equal(plain.text, DOC.slice(5, 305));
    assert.equal(plain.next, 305);
    assert.equal('section' in plain, false);
  } finally {
    await c.close();
  }
});

test('短追问带上本轮上一次查的话；完整问题原样查（不带 expanded）', async () => {
  const c = await up();
  try {
    c.kb.create('ws-a', { title: '星槐集团知识库', content: '星槐集团总部在广州。联系电话 020-12345678。' } as never);
    const grant = issueKnowledgeGrant({ account: 'wang', workspaceKey: 'ws-a', channel: 'web' });
    const r = await post(c.base, '/search', { grant, query: '电话呢', prev: '星槐集团总部在哪' });
    assert.equal(r.expanded, '星槐集团总部在哪 电话呢');
    const full = await post(c.base, '/search', { grant, query: '星槐集团的联系电话是多少', prev: '星槐集团总部在哪' });
    assert.equal('expanded' in full, false);
    const none = await post(c.base, '/search', { grant, query: '电话呢' });
    assert.equal('expanded' in none, false, '没有上一句：原样查');
  } finally {
    await c.close();
  }
});
