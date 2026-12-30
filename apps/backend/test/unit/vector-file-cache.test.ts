import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { VectorFileCache } from '../../src/core/vector-file-cache.js';
import { SkillsStore, _resetLlmBreakerForTest, _resetOverrideCacheForTest } from '../../src/skills/store.js';
import { MemoryStore } from '../../src/memory/store.js';

/**
 * 首响提速②（2026-09-21）：记忆条目 / 技能签名的向量**落盘**——后端重启后每个工作区的第一句话不再把全部技能签名
 * （125 条实测 3.3 秒）重新嵌入一遍。这里钉死：
 *  ① 换个进程（新实例）照样读得到、逐值一致；不同嵌入源的同一文本互不串；
 *  ② 文件里只有摘要与向量、不存明文；
 *  ③ 读坏了不抛错、从空开始；条数封顶按最近用到淘汰；
 *  ④ 技能：新实例第一次匹配只嵌入当轮问题，签名向量全部来自盘上；结果与上一个进程一致；
 *  ⑤ 记忆：语义召回换进程同理只嵌入当轮问题。
 */

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-veccache-'));
}
function vec(seed: number, dims = 8): Float32Array {
  const v = new Float32Array(dims);
  for (let i = 0; i < dims; i++) v[i] = Math.sin(seed * 7 + i);
  return v;
}
/** 稳定的假嵌入：同一文本永远同一向量（按字符和取种），并数一共嵌入了几条文本。 */
function fakeEmbed(): { embed: (texts: string[]) => Promise<Float32Array[]>; texts: () => number } {
  let n = 0;
  return {
    embed: async (texts) => {
      n += texts.length;
      return texts.map((t) => vec([...t].reduce((s, ch) => s + ch.charCodeAt(0), 0)));
    },
    texts: () => n,
  };
}

test('落盘缓存①：新实例读得到、逐值一致；不同嵌入源的同一文本互不串', () => {
  const dir = tmp();
  try {
    const file = path.join(dir, 'x-vectors.json');
    const a = new VectorFileCache(file);
    a.set('local:bge\n老板姓王', vec(1));
    a.set('remote:cloud#m\n老板姓王', vec(2));
    assert.equal(a.size(), 2);
    a.flush();
    const b = new VectorFileCache(file);
    assert.deepEqual([...(b.get('local:bge\n老板姓王') || [])], [...vec(1)], '同源同文本：向量逐值一致');
    assert.deepEqual([...(b.get('remote:cloud#m\n老板姓王') || [])], [...vec(2)], '另一源是另一条');
    assert.equal(b.get('local:other\n老板姓王'), undefined, '没算过的源拿不到别源的向量');
    assert.equal(b.get('local:bge\n老板姓李'), undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('落盘缓存②：文件里只有摘要与向量，不存明文', () => {
  const dir = tmp();
  try {
    const file = path.join(dir, 'x-vectors.json');
    const a = new VectorFileCache(file);
    a.set('local:bge\n老板姓王·电话 138', vec(3));
    a.flush();
    const raw = fs.readFileSync(file, 'utf8');
    assert.ok(!raw.includes('老板姓王') && !raw.includes('电话 138'), '明文绝不落盘（只落 sha256 摘要与向量；查整段明文——文件里记着时间戳等数字，单查「138」会碰巧撞上·2026-09-24）');
    assert.ok(raw.includes(VectorFileCache.keyOf('local:bge\n老板姓王·电话 138')), '键按摘要落盘');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('落盘缓存③：读坏了从空开始不抛错；封顶按最近用到淘汰', () => {
  const dir = tmp();
  try {
    const file = path.join(dir, 'x-vectors.json');
    fs.writeFileSync(file, '{"v":1,"entries":{"zz":{"v":123}}, broken', 'utf8');
    const a = new VectorFileCache(file, 3);
    assert.equal(a.get('k1'), undefined, '坏文件当空、不抛');
    a.set('k1', vec(1));
    a.set('k2', vec(2));
    a.set('k3', vec(3));
    a.flush();
    const b = new VectorFileCache(file, 3);
    assert.ok(b.get('k1'), '写回后文件恢复可读');
    // 最近用到 k1（get 刷新时刻），再加 k4 超封顶 → 淘汰最老的（k2）
    b.set('k4', vec(4));
    b.flush();
    const c = new VectorFileCache(file, 3);
    assert.equal(c.size(), 3, '封顶 3 条');
    assert.ok(c.get('k1') && c.get('k3') && c.get('k4'), '留下的是最近用到的三条');
    assert.equal(c.get('k2'), undefined, '最老的那条被淘汰');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('技能签名向量落盘④：换个进程第一次匹配只嵌入当轮问题（签名向量全部来自盘上）、结果一致', async () => {
  const dir = tmp();
  _resetLlmBreakerForTest();
  _resetOverrideCacheForTest();
  try {
    const s1 = new SkillsStore(dir);
    const e1 = fakeEmbed();
    s1.setMatchDeps({ resolveEmbed: () => ({ sig: 'local:test', embed: e1.embed }) });
    s1.setAutoTriggerPolicy('ws', { method: 'vector', minScore: 3 });
    s1.create('ws', { name: '周报', description: '写周报', triggers: '周报', prompt: 'a' });
    s1.create('ws', { name: '报价', description: '做报价单', triggers: '报价', prompt: 'b' });
    s1.create('ws', { name: '合同审阅', description: '看合同', triggers: '合同', prompt: 'c' });
    const r1 = await s1.recallAll('ws', '帮我写一份周报', { modelKey: 'ws' });
    assert.equal(e1.texts(), 4, '第一个进程：3 条签名 + 1 条问题');
    s1.flushVectorCache();
    assert.ok(fs.statSync(path.join(dir, 'skills-vectors.json')).size > 0, '签名向量已落盘');

    _resetOverrideCacheForTest();
    const s2 = new SkillsStore(dir);
    const e2 = fakeEmbed();
    s2.setMatchDeps({ resolveEmbed: () => ({ sig: 'local:test', embed: e2.embed }) });
    const r2 = await s2.recallAll('ws', '帮我写一份周报', { modelKey: 'ws' });
    assert.equal(e2.texts(), 1, '换个进程：签名一条都不重算，只嵌入当轮问题');
    assert.deepEqual(r2.matches.map((m) => m.name), r1.matches.map((m) => m.name), '盘上向量算出的结果与上个进程一致');

    // 换嵌入源：键不同 → 必须重算（绝不拿旧源向量和新源查询混算）
    _resetOverrideCacheForTest();
    const s3 = new SkillsStore(dir);
    const e3 = fakeEmbed();
    s3.setMatchDeps({ resolveEmbed: () => ({ sig: 'remote:cloud#m', embed: e3.embed }) });
    await s3.recallAll('ws', '帮我写一份周报', { modelKey: 'ws' });
    assert.equal(e3.texts(), 4, '换源＝重算全部签名');
  } finally {
    _resetLlmBreakerForTest();
    _resetOverrideCacheForTest();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('记忆条目向量落盘⑤：语义召回换进程只嵌入当轮问题', async () => {
  const dir = tmp();
  try {
    const m1 = new MemoryStore(dir);
    const e1 = fakeEmbed();
    m1.setEmbeddingResolver(() => ({ sig: 'local:test', embed: e1.embed }));
    m1.setRecallMode('ws', 'semantic');
    for (let i = 1; i <= 30; i++) m1.add('ws', 'fact', `第 ${i} 号完：客户编号 ${i * 11} 的偏好`);
    const b1 = await m1.renderBlockAuto('ws', '客户偏好是什么');
    assert.equal(e1.texts(), 31, '第一个进程：30 条记忆 + 1 条问题');
    m1.flushVectorCache();
    assert.ok(fs.statSync(path.join(dir, 'memory-vectors.json')).size > 0, '记忆向量已落盘');

    const m2 = new MemoryStore(dir);
    const e2 = fakeEmbed();
    m2.setEmbeddingResolver(() => ({ sig: 'local:test', embed: e2.embed }));
    const b2 = await m2.renderBlockAuto('ws', '客户偏好是什么');
    assert.equal(e2.texts(), 1, '换个进程：记忆条目一条都不重算');
    assert.equal(b2, b1, '注入块逐字节一致');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
