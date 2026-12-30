// 部署本地模型的登记（2026-09-18）：AI 用 Ollama 把模型拉到本机后发 local_model_deploy，后端把它登记进
//   **发起这一轮的那个工作区**的模型列表。此前只有网页对话在「转发给页面」那一步顺手登记——页面关了就不登记、
//   登记进账号默认角色；外部通道 / 定时任务 / 对外接口根本不登记，工具却回「正在登记进模型列表」（假回执）。钉死：
//   ① 登记进给定工作区、重复不重复加；没登记上（模型配置不可用 / 写入失败）如实返回一句带补救办法的说明；
//   ② 定时任务：每一轮拉好的都登记（失败轮也登——模型已真下到本机），没登记上的在运行记录里如实补一句。
//   （网页对话「在作业里登记、不转发页面、按角色登记、坏行照转、没登记上接说明」由 unit/usage-keys.test.ts 的 T131 ② 驱动真作业管理器验。）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Vault } from '../../src/core/vault.js';
import { ModelStore } from '../../src/models/store.js';
import { MemoryStore } from '../../src/memory/store.js';
import { localModelName, registerLocalModel, registerLocalModels, type LocalModelRegistrar } from '../../src/models/local-deploy.js';
import { createJobExecutor } from '../../src/jobs/executor.js';
import type { Job } from '../../src/jobs/store.js';

const tmpRoot = (tag: string): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `owl-local-model-${tag}-`)));
const localModelsOf = (models: ModelStore, key: string): string[] =>
  models.getOwnConfig(key).providers.find((p) => p.id === 'ollama-local')?.models ?? [];
/** 写不进模型配置的替身（磁盘满 / 权限被收等）。 */
const brokenStore: LocalModelRegistrar = {
  ensureLocalOllama: () => {
    throw new Error('磁盘写不进去');
  },
};

test('本地模型登记①：进给定工作区、重复不重复加；没登记上如实返回一句带补救办法的说明', () => {
  const root = tmpRoot('reg');
  try {
    const models = new ModelStore(root, new Vault(root));
    assert.equal(registerLocalModel(models, 'r:a', 'qwen2.5:7b'), null, '登记成功不回任何说明');
    assert.equal(registerLocalModels(models, 'r:a', ['qwen2.5:7b', 'llama3.1:8b']), '', '一批全登记上＝空串');
    assert.deepEqual(localModelsOf(models, 'r:a'), ['qwen2.5:7b', 'llama3.1:8b'], '进的是给定工作区，重复的不重复加');
    assert.equal(models.getOwnConfig('u1').providers.length, 0, '别的工作区一个都不碰');

    const miss = registerLocalModel(brokenStore, 'r:a', 'qwen2.5:7b');
    assert.ok(miss && miss.includes('qwen2.5:7b') && miss.includes('磁盘写不进去') && miss.includes('模型配置'), `写入失败如实说明原因与补救办法：${miss}`);
    assert.ok(registerLocalModel(undefined, 'r:a', 'qwen2.5:7b')?.includes('没能自动登记'), '模型配置不可用也如实说，绝不装作登记好了');
    const notes = registerLocalModels(brokenStore, 'r:a', ['m1', 'm2']);
    assert.equal(notes.split('\n\n').filter(Boolean).length, 2, '一批里没登记上的逐个说明、每句前空一行');

    assert.equal(localModelName('  qwen2.5:7b  '), 'qwen2.5:7b', '模型名去空白');
    assert.equal(localModelName(''), null, '空名字不登记');
    assert.equal(localModelName(42), null, '不是字符串不登记');
    assert.equal(localModelName('x'.repeat(500))?.length, 200, '超长名字截到 200 字');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function job(): Job {
  const now = Date.now();
  return { id: 'job-local-1', name: '每周更新本地模型', schedule: '', prompt: '把 qwen2.5:7b 更新到最新', enabled: true, createdAt: now, updatedAt: now, runCount: 0, history: [] };
}

test('本地模型登记②：定时任务每一轮拉好的都登记（失败轮也登——模型已真下到本机），没登记上的在运行记录里如实补一句', async () => {
  const root = tmpRoot('job');
  const prevAppData = process.env.OWLAGENT_APP_DATA;
  process.env.OWLAGENT_APP_DATA = root;
  try {
    const models = new ModelStore(root, new Vault(root));
    models.upsertProvider('wang', { type: 'openai-compatible', name: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', models: ['deepseek-chat'], apiKey: 'KEY-DS' });
    let reply: { summary?: string; fullText?: string; error?: string; localModels?: string[] } = {};
    const exec = createJobExecutor(models, new MemoryStore(root), { runEngine: async () => reply });

    reply = { summary: '已更新', fullText: '已更新', localModels: ['qwen2.5:7b'] };
    const ok = await exec('wang', job(), undefined);
    assert.equal(ok.error, undefined, ok.error);
    assert.deepEqual(localModelsOf(models, 'wang'), ['qwen2.5:7b'], '成功那一轮拉好的登记进本工作区');
    assert.ok(!String(ok.summary).includes('没能自动登记'), '登记上了不补说明');

    reply = { error: '模型服务鉴权失败（非瞬时）', localModels: ['llama3.1:8b'] };
    const bad = await exec('wang', job(), undefined);
    assert.ok(bad.error, '这一轮如实报错');
    assert.deepEqual(localModelsOf(models, 'wang'), ['qwen2.5:7b', 'llama3.1:8b'], '失败轮里已经拉好的也登记（模型真在本机上）');

    class BrokenModels extends ModelStore {
      override ensureLocalOllama(): { providerId: string; added: boolean } {
        throw new Error('磁盘写不进去');
      }
    }
    const broken = new BrokenModels(root, new Vault(root));
    const exec2 = createJobExecutor(broken, new MemoryStore(root), { runEngine: async () => reply });
    reply = { summary: '已更新', fullText: '已更新', localModels: ['deepseek-r1:7b'] };
    const partial = await exec2('wang', job(), undefined);
    assert.equal(partial.error, undefined, partial.error);
    assert.match(String(partial.summary), /deepseek-r1:7b[\s\S]*没能自动登记/, '没登记上的在运行记录里如实补一句（绝不让「正在登记」那句话独自留着）');
  } finally {
    if (prevAppData === undefined) delete process.env.OWLAGENT_APP_DATA;
    else process.env.OWLAGENT_APP_DATA = prevAppData;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
