/**
 * 2026-09-28 两份云端自检（中转站模型 + 另一家模型）——后端这一侧，全部真跑：
 *  ① 短问题开头的那个名字（「蒙牛 的产品价格」「蒙牛的产品价格」）库里一处都没有：资料开头明说库里没有它，主题不带「的」；
 *     疑问词、代词、时间词、泛称开头的不算，长消息不认，库里有就不说；
 *  ② 每轮开头预取知识库：这一句是在检查 / 测试系统本身就不预取（与技能按需装配同一把尺），其余照旧（短追问带上上一句）；
 *  ③ 技能检查认出「工具 / 插件」后面紧跟的陌生英文名，格式名、语言名、这里有的工具不算（与引擎同一份语料）；
 *  ④ 体检的会话日志：每项写明其中这次启动之后几处（这次启动跑的一定是现在这一版）；
 *  ⑤ 没登记的实时升级请求：本系统自己的前缀下记警告（多半是新通道忘了登记），外面来敲门的记普通信息。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { kbEntityNote, kbMissingEntities, turnKbQuery } from '../../src/knowledge/fusion.js';
import { skillForeignRefs } from '../../src/selfcheck/skill-refs.js';
import { summarizeJournals } from '../../src/selfcheck/journal-summary.js';
import { unregisteredUpgradeLevel } from '../../src/server/realtime-registry.js';

const PRODUCT_MANUAL = [{ title: '世昌产品手册', text: '育肥料的产品价格按季度调整，大客户另有返点。' }];

test('① 开头那个名字库里没有：明说；有、泛称、疑问词、时间词、长消息都不说', () => {
  assert.deepEqual(kbMissingEntities('蒙牛 的产品价格', PRODUCT_MANUAL), ['蒙牛']);
  assert.deepEqual(kbMissingEntities('蒙牛的产品价格', PRODUCT_MANUAL), ['蒙牛']);
  assert.deepEqual(kbMissingEntities('请问蒙牛的产品价格', PRODUCT_MANUAL), ['蒙牛'], '「请问」这类开头先去掉');
  const note = kbEntityNote('蒙牛 的产品价格', PRODUCT_MANUAL);
  assert.match(note, /库里没找到「蒙牛」本身——下面只是和「产品价格」相关的通用资料/);
  assert.deepEqual(kbMissingEntities('世昌的产品价格', PRODUCT_MANUAL), [], '库里有就不说');
  for (const q of ['我们的产品价格', '什么的价格最高', '上个月的产品价格', '2024年的产品价格', '公司的产品价格', '产品价格怎么定'])
    assert.deepEqual(kbMissingEntities(q, PRODUCT_MANUAL), [], `「${q}」开头不是具体的名字`);
  assert.deepEqual(kbMissingEntities('蒙牛 的产品价格和返点政策，还有去年各季度的调价记录与每次调价的原因说明', PRODUCT_MANUAL), [], '超过 30 字不认开头的名字');
});

test('② 每轮开头预取：检查系统本身不预取，其余照旧', () => {
  assert.equal(turnKbQuery('帮我自检一下系统，每个工具都试运行一遍', ''), '');
  assert.equal(turnKbQuery('客户嫌贵怎么回应', ''), '客户嫌贵怎么回应');
  assert.equal(turnKbQuery('电话呢', '星槐集团地址'), '星槐集团地址 电话呢', '短追问照旧带上上一句');
});

test('③ 技能检查：「工具 / 插件」后面紧跟的陌生英文名点出来；格式名、这里有的工具不算', () => {
  const refs = skillForeignRefs('写文案时调用第三方工具ChatGPT与Claude 各写一版。');
  assert.deepEqual(refs.find((r) => r.kind === 'unknown')?.items, ['ChatGPT', 'Claude']);
  assert.deepEqual(skillForeignRefs('先用工具 make_image 出图，再用插件 Excel 导出表格，最后用工具 Python 算一下。'), []);
});

test('④ 会话日志：每项写明其中这次启动之后几处', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-g1-journals-'));
  try {
    const started = Date.now() - 30 * 60_000;
    const ev = (ts: number, i: number, kind: string, data: Record<string, unknown>) => JSON.stringify({ ts, seq: i, jobId: 'J1', kind, data });
    const leak = '<think>先想一想这份文档怎么写，用户要的是这周的销售周报，要分三节来写</think>正文';
    fs.writeFileSync(path.join(dir, 'conv-a.ndjson'), [
      ev(started - 3 * 3_600_000, 0, 'turn.started', { model: 'm1' }),
      ev(started - 3 * 3_600_000 + 1000, 1, 'turn.completed', { text: leak }), // 启动之前：旧版本留下的
      ev(started + 60_000, 2, 'turn.started', { model: 'm1' }),
      ev(started + 120_000, 3, 'turn.completed', { text: leak }), // 这次启动之后
    ].join('\n') + '\n');
    const j = summarizeJournals(dir, 3, Date.now(), '', started);
    assert.equal(j.counts.thinkLeaks, 2);
    assert.equal(j.countsSince?.thinkLeaks, 1, '只有一处在这次启动之后');
    assert.equal(summarizeJournals(dir, 3, Date.now(), '').countsSince, undefined, '不给启动时刻就不算');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('⑤ 没登记的实时升级请求：自己的前缀记警告，外面来敲门的记普通信息', () => {
  assert.equal(unregisteredUpgradeLevel('/'), 'info');
  assert.equal(unregisteredUpgradeLevel('/wp-admin'), 'info');
  assert.equal(unregisteredUpgradeLevel('/ws'), 'warn');
  assert.equal(unregisteredUpgradeLevel('/ws/chat'), 'warn');
  assert.equal(unregisteredUpgradeLevel('/api/stream'), 'warn');
  assert.equal(unregisteredUpgradeLevel('/wsx'), 'info');
});
