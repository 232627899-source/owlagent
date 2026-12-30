// 定时任务执行器（行为测试·2026-09-15 优化盘点第二批）：用执行器的引擎替身（deps.runEngine）截下真正要发出的 payload
//   与引擎吐出的原始事件行，不读源码文本。
//
// ① 假回执：定时任务这一面不落记忆、不落待办（executor 只收产出类事件，到点只读记忆），可「记住 / 更新画像 / 忘掉 / 管理待办」
//    四件工具此前照样暴露给模型——模型一调，工具回「好的，我记住了」「已记进待办」，实际什么都没存，成品里还可能把这句假话发给用户。
// ② 过程回看：此前运行记录只剩一段 ≤500 字摘要，到点跑坏了无从查起；现在给了这一跳的运行时刻就把过程四类落盘（先脱敏、有上限）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Vault } from '../../src/core/vault.js';
import { ModelStore } from '../../src/models/store.js';
import { MemoryStore } from '../../src/memory/store.js';
import { MediaStore } from '../../src/media/store.js';
import { createJobExecutor, JOB_WRITE_BACK_TOOLS } from '../../src/jobs/executor.js';
import { readRunSteps, runStepsFile } from '../../src/jobs/run-steps.js';
import { ToolSettingsStore } from '../../src/tools/store.js';
import type { Job } from '../../src/jobs/store.js';

const JOB_ID = 'job-payload-1';

function job(prompt: string): Job {
  const now = Date.now();
  return { id: JOB_ID, name: '每日行业简报', schedule: '', prompt, enabled: true, createdAt: now, updatedAt: now, runCount: 0, history: [] };
}

function modelsAt(root: string): ModelStore {
  const models = new ModelStore(root, new Vault(root));
  models.upsertProvider('wang', { type: 'openai-compatible', name: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', models: ['deepseek-chat'], apiKey: 'KEY-DS' });
  return models;
}

/** 这个角色在插件页关掉了「读网页」（真工具设置库，只把角色减法名单换成固定一件，其余出厂口径照旧）。 */
class RoleToolSettings extends ToolSettingsStore {
  override disabledEngineTools(): string[] {
    return ['web_fetch'];
  }
}

test('定时任务 payload：记忆 / 画像 / 遗忘 / 待办四件工具一律关掉（不再对模型谎报「我记住了」），角色关掉的工具照样关，且不带任何高危开关', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owl-job-payload-')));
  try {
    const sent: Array<Record<string, unknown>> = [];
    const exec = createJobExecutor(modelsAt(root), new MemoryStore(root), {
      toolSettings: new RoleToolSettings(root),
      runEngine: async (_py, _dir, _env, payload) => {
        const snapshot: Record<string, unknown> = JSON.parse(JSON.stringify(payload)); // 按发出去那一刻原样留一份
        sent.push(snapshot);
        return { summary: '简报已生成', fullText: '简报已生成' };
      },
    });

    const r = await exec('wang', job('每天早上整理行业新闻，记住客户关心的重点'), undefined);
    assert.equal(r.error, undefined, `执行器照常收尾：${r.error || ''}`);
    assert.equal(sent.length, 1, '引擎只跑一轮（成功不重跑）');
    const p = sent[0]!;

    const disabled = new Set((p.disabled_tools as string[] | undefined) || []);
    for (const t of JOB_WRITE_BACK_TOOLS) assert.ok(disabled.has(t), `定时任务必须关掉「${t}」（这一面不落，留着就是假回执）`);
    assert.deepEqual([...JOB_WRITE_BACK_TOOLS].sort(), ['forget', 'manage_todo', 'remember', 'update_profile'], '恰好这四件——多关一件就是砍了定时任务本来能用的能力');
    assert.ok(disabled.has('web_fetch'), '角色在插件页关掉的工具照样关（叠加，不覆盖）');

    assert.equal(p.unattended, true, '无人值守耐心档照旧');
    assert.equal(p.rpa_ws, 'wang', '到点跑的 RPA 流程按本角色工作区找（面板「定时执行」挂进来的就是这个工作区的流程·2026-09-23）');
    assert.deepEqual(Object.keys(p).filter((k) => k.startsWith('allow_')), [], '无人值守红线不变：payload 不带任何 allow_* 高危开关');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('定时任务·过程回看：给了这一跳的运行时刻就把过程落盘（先脱敏），正文不进；每轮开跑与收尾各记一条；没给运行时刻＝不落（零回归）', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owl-job-steps-')));
  const prevRoot = process.env.OWLAGENT_APP_DATA;
  process.env.OWLAGENT_APP_DATA = root; // 执行器按数据根落过程日志（与 jobs.json 同一个根）
  try {
    const key = 'sk-' + 'Z'.repeat(32);
    const exec = createJobExecutor(modelsAt(root), new MemoryStore(root), {
      runEngine: async (_py, _dir, _env, _payload, _cap, _wantProducts, onLine) => {
        onLine?.(JSON.stringify({ type: 'status', text: '正在搜索今天的行业新闻' }));
        onLine?.(JSON.stringify({ type: 'tool', name: 'web_search', args: JSON.stringify({ q: '光伏 装机', apiKey: key }) }));
        onLine?.(JSON.stringify({ type: 'tool_result', name: 'web_search', summary: '找到 8 条' }));
        onLine?.(JSON.stringify({ type: 'delta', text: '今天的简报正文' }));
        return { summary: '简报已生成', fullText: '今天的简报正文' };
      },
    });

    const at = 1_700_000_000_000;
    const r = await exec('wang', job('每天整理行业新闻'), { runAt: at });
    assert.equal(r.error, undefined, `执行器照常收尾：${r.error || ''}`);
    const steps = readRunSteps(root, 'wang', JOB_ID, at) || [];
    const kinds = steps.map((s) => s.kind);
    assert.deepEqual(kinds.filter((k) => k === 'process' || k === 'tool_call' || k === 'tool_result'), ['process', 'tool_call', 'tool_result'], '过程三类按发生顺序落盘');
    assert.equal(kinds[0], 'attempt', '开跑记一条');
    assert.equal(kinds[kinds.length - 1], 'attempt_end', '收尾记一条（成败如实）');
    const dump = JSON.stringify(steps);
    assert.ok(!dump.includes('今天的简报正文'), '正文不进过程日志（正文在运行摘要与投递里）');
    assert.ok(!dump.includes(key), '工具参数里的密钥形态打码，绝不落文件');

    await exec('wang', job('每天整理行业新闻'), undefined);
    const dir = path.dirname(runStepsFile(root, 'wang', JOB_ID, at));
    assert.deepEqual(fs.readdirSync(dir), [`${at}.ndjson`], '没给运行时刻的那次不落过程日志（老调用方零回归）');
  } finally {
    if (prevRoot === undefined) delete process.env.OWLAGENT_APP_DATA;
    else process.env.OWLAGENT_APP_DATA = prevRoot;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('定时任务 payload：文档/PPT 格式、品牌资源与写作风格同主对话；关闭后不带图像字节且不增加权限', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owl-job-docfmt-')));
  try {
    const memory = new MemoryStore(root);
    const media = new MediaStore(root);
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
    const logoUrl = media.saveFileB64('wang', png.toString('base64'), 'png', 'image/png', '公司 LOGO');
    memory.setBrandStyle('wang', { enabled: true, logos: [{ url: logoUrl, name: '公司 LOGO' }], colors: { brand: '#123456' } });
    memory.setDocFormat('wang', { enabled: true, sizeBody: 13, writing: { style: '用短句，先结论。' } });
    memory.setPptFormat('wang', { enabled: true, theme: 'dark', primary: '123456', dark: { logo: { url: logoUrl } } });
    const sent: Array<Record<string, unknown>> = [];
    const exec = createJobExecutor(modelsAt(root), memory, {
      media,
      runEngine: async (_py, _dir, _env, payload) => {
        sent.push(JSON.parse(JSON.stringify(payload)) as Record<string, unknown>);
        return { summary: '已完成', fullText: '已完成' };
      },
    });
    const first = await exec('wang', job('生成一份 Word 和 PPT 培训材料'), undefined);
    assert.equal(first.error, undefined);
    assert.equal(sent.length, 1);
    const on = sent[0]!;
    const doc = on.docFormat as Record<string, unknown>;
    const ppt = on.pptFormat as Record<string, unknown>;
    assert.equal(doc.enabled, true);
    assert.equal(doc.sizeBody, 13);
    assert.ok(String(doc.backgroundB64).length > 500, '默认背景真实读成字节');
    assert.ok(String(doc.coverB64).length > 100, '默认封面真实读成字节');
    assert.equal(doc.logoB64, png.toString('base64'), '页眉 LOGO 来自本角色品牌资产');
    assert.equal(ppt.theme, 'dark');
    assert.equal(ppt.darkLogoB64, png.toString('base64'));
    assert.match(String(on.system), /【写作风格】[\s\S]*用短句，先结论。/);
    assert.deepEqual(Object.keys(on).filter((k) => k.startsWith('allow_')), [], '不新增无人值守高危权限');

    memory.setDocFormat('wang', { background: { image: null }, cover: { image: null } });
    memory.setPptFormat('wang', { enabled: false });
    await exec('wang', job('继续生成培训材料'), undefined);
    const removed = sent[1]!;
    const removedDoc = removed.docFormat as Record<string, unknown>;
    assert.equal(removedDoc.backgroundB64, undefined, '显式移除背景后不回退默认图');
    assert.equal(removedDoc.coverB64, undefined, '显式移除封面后不回退默认图');
    assert.equal(removedDoc.logoB64, png.toString('base64'), '只移除封面不连带移除页眉 LOGO');
    assert.equal((removed.pptFormat as Record<string, unknown>).darkLogoB64, undefined);
    assert.equal((removed.pptFormat as Record<string, unknown>).enabled, false);

    memory.setDocFormat('wang', { enabled: false });
    await exec('wang', job('继续生成培训材料'), undefined);
    const off = sent[2]!.docFormat as Record<string, unknown>;
    assert.equal(off.enabled, false);
    assert.equal(off.backgroundB64, undefined);
    assert.equal(off.coverB64, undefined);
    assert.equal(off.logoB64, undefined, '文档总开关关闭后也不带页眉 LOGO');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
