// 定时任务「存入知识库」真入库（2026-09-16 用户拍板「和对话窗口一致」）：此前定时任务这一面不接 knowledge 事件——
//   工具回「已提交导入知识库」，实际什么都没存（假回执）。钉死：
//   ① 事件字段 → 待落库条目（缺标题 / 正文不收，标签只留字符串）；
//   ② 成功那一轮收下的条目经统一知识网关真落进本工作区知识库；③ 失败轮一条不落；④ 知识库拒收的在运行记录里如实补一句。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Vault } from '../../src/core/vault.js';
import { ModelStore } from '../../src/models/store.js';
import { MemoryStore } from '../../src/memory/store.js';
import { KnowledgeStore } from '../../src/knowledge/store.js';
import { createJobExecutor, knowledgeWriteOf, type KnowledgeWrite } from '../../src/jobs/executor.js';
import type { Job } from '../../src/jobs/store.js';

function job(): Job {
  const now = Date.now();
  return { id: 'job-kb-1', name: '每日行业简报', schedule: '', prompt: '整理今天的行业新闻并存入知识库', enabled: true, createdAt: now, updatedAt: now, runCount: 0, history: [] };
}

function modelsAt(root: string): ModelStore {
  const models = new ModelStore(root, new Vault(root));
  models.upsertProvider('wang', { type: 'openai-compatible', name: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', models: ['deepseek-chat'], apiKey: 'KEY-DS' });
  return models;
}

test('知识入库①：knowledge 事件字段 → 待落库条目；缺标题或正文不收，标签只留字符串，来源可省', () => {
  assert.deepEqual(knowledgeWriteOf({ title: '光伏装机', content: '三季度新增 52GW', tags: ['行业', 3, '光伏'], source: '定时简报' }), {
    title: '光伏装机',
    content: '三季度新增 52GW',
    tags: ['行业', '光伏'],
    source: '定时简报',
  });
  assert.deepEqual(knowledgeWriteOf({ title: '无来源', content: '正文' }), { title: '无来源', content: '正文', tags: [] });
  assert.equal(knowledgeWriteOf({ title: '', content: '正文' }), null, '缺标题不收');
  assert.equal(knowledgeWriteOf({ title: '缺正文' }), null, '缺正文不收');
  assert.equal(knowledgeWriteOf({ title: 1, content: 2 }), null, '不是字符串不收');
});

test('知识入库②：成功那一轮收下的条目真落进本工作区知识库，失败轮一条不落，知识库拒收的在运行记录里如实补一句', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owl-job-kb-')));
  const prevAppData = process.env.OWLAGENT_APP_DATA;
  process.env.OWLAGENT_APP_DATA = root;
  try {
    const knowledge = new KnowledgeStore(root);
    let reply: { summary?: string; fullText?: string; error?: string; knowledgeWrites?: KnowledgeWrite[] } = {};
    const exec = createJobExecutor(modelsAt(root), new MemoryStore(root), {
      knowledge,
      runEngine: async () => reply,
    });

    reply = {
      summary: '简报已生成',
      fullText: '简报已生成',
      knowledgeWrites: [
        { title: '光伏装机', content: '三季度新增 52GW', tags: ['行业'] },
        { title: '储能招标', content: '十月招标 3.2GWh', tags: [] },
      ],
    };
    const ok = await exec('wang', job(), undefined);
    assert.equal(ok.error, undefined, ok.error);
    assert.deepEqual(knowledge.list('wang').entries.map((e) => e.title).sort(), ['储能招标', '光伏装机'], '两条都真进了本工作区知识库');
    assert.ok(!String(ok.summary).includes('没存成'), '都存成了就不补说明');

    reply = { error: '参数错误（非瞬时）', knowledgeWrites: [{ title: '不该落', content: '失败轮', tags: [] }] };
    const bad = await exec('wang', job(), undefined);
    assert.ok(bad.error, '这一轮如实报错');
    assert.equal(knowledge.list('wang').entries.length, 2, '失败轮收下的条目一条不落');

    reply = { summary: '简报已生成', fullText: '简报已生成', knowledgeWrites: [{ title: '空白正文', content: '   ', tags: [] }] };
    const partial = await exec('wang', job(), undefined);
    assert.equal(partial.error, undefined, partial.error);
    assert.equal(knowledge.list('wang').entries.length, 2, '知识库拒收的（正文为空）没有落');
    assert.match(String(partial.summary), /知识库这条没存成：「空白正文」/, '没存成的在运行记录里如实补一句');
  } finally {
    if (prevAppData === undefined) delete process.env.OWLAGENT_APP_DATA;
    else process.env.OWLAGENT_APP_DATA = prevAppData;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
