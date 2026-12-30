// 记忆「改口」不再被吞（2026-09-15 优化盘点·第一批）：
//   近义写入闸（#436）只问「像不像」——用户说「报价从 88 改成 98 元」，新旧两句像得很，新值被当成重复吞掉、回执却说「我记住了」，
//   之后照旧按 88 答。现在多问一句「关键事实变没变」：变了就照记；同一件事改值时旧值标「已更正」（留档不删、不再注入）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MemoryStore } from '../../src/memory/store.js';
import { correctionVerdict } from '../../src/memory/correction.js';

/** 桩嵌入：同一话题落同一向量——意思相近的句子余弦=1，模拟真嵌入把「改口」判成近义的那一刻。 */
const embed = async (texts: string[]): Promise<Float32Array[]> =>
  texts.map((t) => {
    if (/报价/.test(t)) return new Float32Array([1, 0, 0, 0, 0]);
    if (/手机号|电话/.test(t)) return new Float32Array([0, 1, 0, 0, 0]);
    if (/开会/.test(t)) return new Float32Array([0, 0, 1, 0, 0]);
    if (/交付/.test(t)) return new Float32Array([0, 0, 0, 1, 0]);
    return new Float32Array([0, 0, 0, 0, 1]);
  });

function mkStore(): { store: MemoryStore; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-correction-'));
  const store = new MemoryStore(dir);
  store.setEmbedder(embed);
  return { store, dir };
}

test('correctionVerdict：同一件事改值＝更正；只是换说法＝重复；带出新事实但不是同一件事＝照记不误标', () => {
  assert.equal(correctionVerdict('客户A的报价是88元', '客户A的报价改成98元'), 'correction');
  assert.equal(correctionVerdict('周五下午开会', '开会改到周一下午'), 'correction');
  assert.equal(correctionVerdict('交付用 Word 格式', '交付改用 PPT 格式'), 'correction');
  assert.equal(correctionVerdict('喜欢简洁的回答', '偏好简短的回复'), 'duplicate', '没有关键事实变化＝换说法（#436 原口径不变）');
  assert.equal(correctionVerdict('公司要用蓝色的 LOGO', '把标志改成蓝调'), 'duplicate');
  assert.equal(correctionVerdict('客户A的报价是98元', '客户A报价98元'), 'duplicate', '值没变＝重复');
  assert.equal(correctionVerdict('我的手机号是13800000000', '我老婆的手机号是13900000000'), 'addition', '骨架对不上＝不是同一件事，绝不误标旧值');
  assert.equal(correctionVerdict('客户下周来访', '客户9月20日来访'), 'addition', '只多不少的补充：照记、旧条不动');
});

test('改口不再被吞：新值照记、旧值标「已更正」留档不删，注入与来源标注只剩新说法', async () => {
  const { store, dir } = mkStore();
  try {
    const ws = 'u-correct';
    assert.equal(await store.addAuto(ws, 'fact', '客户A的报价是88元'), true);
    assert.equal(await store.addAuto(ws, 'fact', '客户A的报价改成98元'), true, '改口是新信息：绝不许被近义闸吞掉');
    const facts = store.get(ws).facts;
    assert.equal(facts.length, 2, '旧值留档不删');
    const oldOne = facts.find((it) => it.text.includes('88'));
    const newOne = facts.find((it) => it.text.includes('98'));
    assert.ok(oldOne && typeof oldOne.supersededAt === 'number', '旧值标上「已更正」');
    assert.ok(newOne && !newOne.supersededAt, '新值有效');
    const block = store.renderBlock(ws, '客户A报价多少');
    assert.ok(block.includes('98'), '注入里有新说法');
    assert.ok(!block.includes('88'), '注入里不再出现旧值');
    const prov = store.collectProvenance(ws, '客户A报价多少');
    assert.ok(!prov.items.some((x) => x.ref.includes('88')), '来源标注与注入同口径（显示的==真注入的）');
    assert.equal(await store.addAuto(ws, 'fact', '客户A的报价是98元'), false, '再说一遍同一个新值＝重复，照旧不堆叠');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('不是同一件事只照记、绝不误标；改回原值不会被已更正的旧条挡掉；手动编辑撤掉「已更正」', async () => {
  const { store, dir } = mkStore();
  try {
    const ws = 'u-correct2';
    assert.equal(await store.addAuto(ws, 'fact', '我的手机号是13800000000'), true);
    assert.equal(await store.addAuto(ws, 'fact', '我老婆的手机号是13900000000'), true, '带出新号码＝新信息，照记');
    assert.ok(store.get(ws).facts.every((it) => !it.supersededAt), '骨架对不上：两条都有效，绝不误标');

    assert.equal(await store.addAuto(ws, 'fact', '周五下午开会'), true);
    assert.equal(await store.addAuto(ws, 'fact', '开会改到周一下午'), true);
    assert.equal(await store.addAuto(ws, 'fact', '开会又改回周五下午'), true, '改回原来的值：已被更正的旧条不参与比对，绝不把它当重复挡掉');
    const live = store
      .get(ws)
      .facts.filter((it) => it.text.includes('开会') && !it.supersededAt)
      .map((it) => it.text);
    assert.deepEqual(live, ['开会又改回周五下午'], '有效的只剩最新说法');

    const oldOne = store.get(ws).facts.find((it) => it.text === '周五下午开会');
    assert.ok(oldOne && oldOne.supersededAt, '最早那条已被更正');
    assert.equal(store.update(ws, 'fact', oldOne.at, '周五下午开会（确认）', oldOne.text), true);
    const edited = store.get(ws).facts.find((it) => it.text === '周五下午开会（确认）');
    assert.ok(edited && !edited.supersededAt, '手动编辑＝重新确认，撤掉「已更正」');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
