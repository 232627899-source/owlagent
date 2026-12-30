// 模型判定没赶上时，向量回落的弱命中只列名字（2026-09-27 本机自检 F-11：一轮系统自检注入了 5 条毫不相干的业务技能全文——
//   模型判定超时、回落向量又没有一条过强命中线，这批弱命中照「前 3 条中档全量」整段塞了进去）。钉死：
//   ① 弱命中只列名字、原因写明「模型判定没赶上」；全文照旧随返回值带走（要用时取得到、一个字不少）；
//   ② 置顶的照旧全量；模型真判出来的（没有记号的）照旧按原规则全量——日常对话一个字不变；
//   ③ 记号只加在原因后面，原表不动；没有表（交给关键词）原样。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SkillsStore } from '../../src/skills/store.js';
import { markWeakFallback, splitOnDemand, WEAK_FALLBACK_MARK } from '../../src/skills/match-core.js';

test('分拨：弱命中一律只列名字；置顶照旧全量；没有记号的照旧按原规则', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-skill-split-'));
  try {
    const store = new SkillsStore(dir);
    const sk = (name: string, pinned = false) => {
      const s = store.create('ws', { name, description: name, prompt: name })!;
      return pinned ? store.setPinned('ws', s.id, true)! : s;
    };
    const weak = `语义相关（向量相似度 0.62）（${WEAK_FALLBACK_MARK}）`;
    const { full, onDemand } = splitOnDemand(
      [
        { s: sk('置顶', true), score: 0, reason: weak },
        { s: sk('弱高'), score: 9, reason: weak },
        { s: sk('弱中'), score: 4, reason: weak },
        { s: sk('模型判的'), score: 4, reason: '对话模型判定相关（中）' },
      ],
      3,
    );
    assert.deepEqual(full.map((e) => e.s.name), ['置顶', '模型判的']);
    assert.deepEqual(onDemand.map((e) => e.s.name), ['弱高', '弱中']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('记号只加在原因后面、原表不动；没有表原样', () => {
  const m = new Map([['a', { score: 7, reason: '语义相关（向量相似度 0.62）' }]]);
  const out = markWeakFallback(m)!;
  assert.equal(out.get('a')!.reason, `语义相关（向量相似度 0.62）（${WEAK_FALLBACK_MARK}）`);
  assert.equal(out.get('a')!.score, 7);
  assert.equal(m.get('a')!.reason, '语义相关（向量相似度 0.62）', '原表不动');
  assert.equal(markWeakFallback(null), null);
});

test('真 store：模型出错→向量只有弱命中→网页对话只列名字、全文随返回值带走；置顶照旧全量', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-skill-weak-'));
  try {
    const store = new SkillsStore(dir);
    const vec = (s: string): Float32Array => {
      const m = /#v:(-?[0-9.]+),(-?[0-9.]+),(-?[0-9.]+)#/.exec(s);
      const v = m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 1];
      const n = Math.hypot(v[0], v[1], v[2]) || 1;
      return Float32Array.from(v.map((x) => x / n));
    };
    store.setMatchDeps({
      resolveEmbed: () => ({ sig: 'test', embed: async (texts) => texts.map(vec) }),
      llmComplete: async () => ({ text: '', error: '引擎调用超时（>20s）' }),
    });
    store.setAutoTriggerPolicy('ws', { method: 'llm', minScore: 3 });
    store.create('ws', { name: '世昌产品研发', description: '配方研发 #v:0.62,0.7846,0#', prompt: '研发全文指令' });
    store.create('ws', { name: '求助袁珍虎', description: '找人帮忙 #v:0.57,0.8216,0#', prompt: '求助全文指令' });
    const pin = store.create('ws', { name: '常驻规范', description: '总是生效 #v:0,0,1#', prompt: '常驻全文指令' });
    store.setPinned('ws', pin!.id, true);

    const r = await store.autoInject('ws', '把系统整体自检一遍 #v:1,0,0#', { onDemand: true });
    assert.match(r.block, /常驻全文指令/, '置顶照旧全量');
    assert.doesNotMatch(r.block, /研发全文指令|求助全文指令/, '弱命中不再整段塞进来');
    assert.match(r.block, /技能「世昌产品研发」.*本轮只列了名字/);
    assert.match(r.block, /技能「求助袁珍虎」.*本轮只列了名字/);
    const od = new Map((r.onDemand || []).map((x) => [x.name, x.text]));
    assert.match(od.get('世昌产品研发') || '', /研发全文指令/, '全文随返回值带走、要用时取得到');
    const lab = r.applied.find((x) => x.name === '世昌产品研发');
    assert.ok(lab && lab.reason.includes(WEAK_FALLBACK_MARK) && (lab as { nameOnly?: boolean }).nameOnly, JSON.stringify(lab));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
