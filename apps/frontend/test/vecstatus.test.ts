// vecstatus 向量分页嵌入源状态族（ModelManager 下沉·T117）行为测试：
// 三态判读（正在重建 / 算不出向量 / 云端源不可用）与那句人话（云端原话 + 已回落关键词 + 多久自动重试）。
import { test } from 'node:test';
import assert from 'node:assert';
import { isVecRebuildBusy, isVecFailed, embedHealthText, type VecEmbInfo } from '../src/utils/vecstatus';

const emb = (p: Partial<VecEmbInfo>): VecEmbInfo => ({
  mode: 'remote',
  model: 'emb-x',
  stale: false,
  rebuilding: false,
  failed: false,
  ...p,
});

test('「正在重建」只在真有望建好时为真：失败冷却态绝不再被当 busy 永远转圈', () => {
  assert.equal(isVecRebuildBusy(emb({ rebuilding: true })), true, '重建在途');
  assert.equal(isVecRebuildBusy(emb({ stale: true })), true, '刚切源、还没失败的短暂待建');
  assert.equal(isVecRebuildBusy(emb({ stale: true, failed: true })), false, '★失败冷却态归到「算不出向量」，绝不显示成永远「正在重建…」');
  assert.equal(isVecRebuildBusy(emb({})), false);
  assert.equal(isVecRebuildBusy(null), false);
  assert.equal(isVecRebuildBusy(undefined), false);
});

test('「算不出向量」＝上次没建成且不在重试中（此刻走关键词回退、等自动重试）', () => {
  assert.equal(isVecFailed(emb({ failed: true })), true);
  assert.equal(isVecFailed(emb({ failed: true, rebuilding: true })), false, '正在重试就不算失败态');
  assert.equal(isVecFailed(emb({})), false);
  assert.equal(isVecFailed(null), false);
});

test('云端源不可用那句人话：带云端原话 + 如实说已回落关键词 + 多久自动重试 + 一条自己能走的路', () => {
  const now = Date.now();
  const s = embedHealthText({ ok: false, reason: 'model not found: emb-typo', cooldownUntil: now + 5 * 60_000 }, now);
  assert.ok(s.includes('model not found: emb-typo'), '必须带云端原话（照着原话就知道是模型名写错还是密钥不对）');
  assert.ok(s.includes('关键词'), '必须如实说已自动回落关键词、功能不受影响');
  assert.ok(s.includes('约 5 分钟后自动重试'), '必须说清多久自动重试');
  assert.ok(s.includes('换一个向量(嵌入)模型名可立刻重试'), '必须给一条用户自己就能做的路');
  // 冷却已过：不说「N 分钟后」，改说马上再试
  const s2 = embedHealthText({ ok: false, reason: 'x', cooldownUntil: now - 1 }, now);
  assert.ok(s2.includes('马上会再试一次'));
  // 没原话也不能编（只是不带那半句）
  assert.ok(!embedHealthText({ ok: false, reason: '', cooldownUntil: now + 1000 }, now).includes('云端返回'));
});

test('健康 / 本地嵌入 → 空串：面板天然不显示，修好即自动消失（不用重启、不用点按钮）', () => {
  assert.equal(embedHealthText(undefined), '');
  assert.equal(embedHealthText(null), '');
  assert.equal(embedHealthText({ ok: true, reason: '', cooldownUntil: 0 }), '');
});
