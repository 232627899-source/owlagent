// C25-E · kbtask/reduce-checkpoint.ts 补测（此前零测试）。
// 这是「十万字长任务中途停了还能接着汇总」的存档件。它的非回归保证是：存档缺失/损坏/源已变，
// 一律当作没有存档回到从头汇总——**只会省重复轮次，绝不会丢内容或把不相干的源混在一起**。
// 这几条正是本支要钉的：签名认不认得出源变了、坏档会不会被当成好档用。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { reduceSig, saveReduceCkpt, loadReduceCkpt } from '../../src/kbtask/reduce-checkpoint.js';

const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-ckpt-'));

test('C25·汇总断点①签名：同入同出、异入异出（段数/字数/内容任一变化都必须换签名）', () => {
  const parts = ['第一段内容', '第二段内容', '第三段内容'];
  assert.equal(reduceSig(parts), reduceSig(['第一段内容', '第二段内容', '第三段内容']), '同一批源两次算出同一个签名');
  assert.notEqual(reduceSig(parts), reduceSig(['第一段内容', '第二段内容']), '段数变了 → 签名变');
  assert.notEqual(reduceSig(parts), reduceSig(['第一段内容', '第二段内容', '第三段内容改']), '内容变了 → 签名变');
  assert.notEqual(reduceSig(parts), reduceSig(['第二段内容', '第一段内容', '第三段内容']), '顺序变了 → 签名变（顺序影响汇总结果）');
  assert.equal(reduceSig([]), reduceSig([]), '空源也有稳定签名');
  assert.match(reduceSig(parts), /^\d+:\d+:[0-9a-f]{16}$/, '签名形如 段数:总字数:内容哈希前16位');
});

test('C25·汇总断点②签名：拼接歧义不许把两批不同的源算成同一个签名（用 \\0 分隔的意义）', () => {
  // 若签名只是 parts.join('') 的哈希，下面两批会撞：['ab','c'] 与 ['a','bc']。段数与总字数也相同，
  // 唯一能区分它们的就是分隔符——撞了就意味着「换了一批源却复用了上一批的中间结果」＝把不相干的内容汇总到一起。
  assert.notEqual(reduceSig(['ab', 'c']), reduceSig(['a', 'bc']), '★分段边界不同的两批源，签名必须不同');
});

test('C25·汇总断点③往返：save → load 拿回同一轮次与同一批段（省掉的正是这些重复轮次）', () => {
  const dir = tmp();
  try {
    const parts = ['一', '二', '三', '四'];
    const sig = reduceSig(parts);
    saveReduceCkpt(dir, sig, 2, ['合并后的甲', '合并后的乙']);
    const back = loadReduceCkpt(dir, sig);
    assert.ok(back, '存了就该读得回来');
    assert.equal(back!.round, 2, '轮次原样带回');
    assert.deepEqual(back!.segments, ['合并后的甲', '合并后的乙'], '该轮完成后剩余的段一字不差');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('C25·汇总断点④源变了就作废：签名不符一律返回 null（宁可从头汇总，绝不把不相干的源混一起）', () => {
  const dir = tmp();
  try {
    saveReduceCkpt(dir, reduceSig(['旧源一', '旧源二']), 3, ['旧的中间结果']);
    assert.equal(loadReduceCkpt(dir, reduceSig(['新源一', '新源二'])), null, '★换了一批源 → 存档作废，回到从头汇总');
    assert.ok(loadReduceCkpt(dir, reduceSig(['旧源一', '旧源二'])), '原来那批源仍能命中');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('C25·汇总断点⑤缺文件 / 坏 JSON / 缺字段 / 轮次非法：一律 null 且不抛（半损坏的存档不许把任务打挂）', () => {
  const dir = tmp();
  const sig = reduceSig(['x']);
  try {
    assert.equal(loadReduceCkpt(dir, sig), null, '目录里没有存档 → null');

    const f = path.join(dir, 'reduce_state.json');
    fs.writeFileSync(f, '{这不是 JSON', 'utf8');
    let r: unknown;
    assert.doesNotThrow(() => { r = loadReduceCkpt(dir, sig); }, '坏 JSON 不抛');
    assert.equal(r, null, '坏 JSON → null（回到从头汇总）');

    fs.writeFileSync(f, JSON.stringify({ sig, round: 2 }), 'utf8');
    assert.equal(loadReduceCkpt(dir, sig), null, '缺 segments → null');

    fs.writeFileSync(f, JSON.stringify({ sig, round: 2, segments: [] }), 'utf8');
    assert.equal(loadReduceCkpt(dir, sig), null, 'segments 是空数组 → null（空存档等于没存档）');

    fs.writeFileSync(f, JSON.stringify({ sig, round: 0, segments: ['a'] }), 'utf8');
    assert.equal(loadReduceCkpt(dir, sig), null, '轮次 0 → null（第 0 轮＝还没开始，没什么可续）');

    fs.writeFileSync(f, JSON.stringify({ sig, round: 'two', segments: ['a'] }), 'utf8');
    assert.equal(loadReduceCkpt(dir, sig), null, '轮次不是数字 → null');

    fs.writeFileSync(f, JSON.stringify({ sig, round: Number.POSITIVE_INFINITY, segments: ['a'] }), 'utf8');
    assert.equal(loadReduceCkpt(dir, sig), null, '轮次是 Infinity（JSON 里会变成 null）→ null');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('C25·汇总断点⑥落盘失败不致命：目录不存在时 save 不抛（大不了下次从头汇总，绝不打断主流程）', () => {
  const dir = path.join(tmp(), 'never', 'created', 'deep');
  assert.doesNotThrow(() => saveReduceCkpt(dir, reduceSig(['a']), 1, ['a']), '深层不存在的目录：save 要么自建要么静默失败，绝不抛');
});

test('C25·汇总断点⑦段内容原样带回：中文/换行/超长段都不被截断或转义（存档链路也适用「绝不丢字」）', () => {
  const dir = tmp();
  try {
    const seg = ['第一段\n带换行\r\n带回车', '“中文引号”与 emoji 🐱', 'x'.repeat(200_000)];
    const sig = reduceSig(seg);
    saveReduceCkpt(dir, sig, 1, seg);
    const back = loadReduceCkpt(dir, sig);
    assert.deepEqual(back!.segments, seg, '存档里的段一个字符都不许变（含换行、引号、emoji、20 万字长段）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
