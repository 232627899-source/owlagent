/**
 * T133 · 磁盘低水位守卫（diskTier / diskThresholds / decideDiskWarn / mergeSamples）单测。
 * 全是纯函数，不起服务、不碰真盘——边界一律取等号钉死。
 * 最后一条是「绝不拦」的冻结断言：防后人顺手把「盘紧」改成「拒绝写入」。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  buildDiskSample,
  unknownDiskSample,
  diskThresholds,
  diskWarnCooldownMs,
  diskTier,
  isLow,
  decideDiskWarn,
  mergeSamples,
  type DiskWarnState,
} from '../../src/core/disk-monitor.js';

const GB = 1e9;
const TH = diskThresholds({} as NodeJS.ProcessEnv); // 默认：crit 2GB / low 10GB / 5% / 比率闸 20GB
const S = (freeGB: number, totalGB: number, root = 'C:\\d', vol = 'C:\\') =>
  buildDiskSample(root, vol, freeGB * GB, totalGB * GB);

test('T133 diskTier 四档边界（含等号）：卡片两条验收原样成立', () => {
  assert.equal(diskTier(S(5, 500), TH), 'low', '剩 5GB 必须判 low（卡片验收①）');
  assert.equal(diskTier(S(50, 125), TH), 'ok', '剩 50GB 且 40% 必须 low=false（卡片验收）');
  assert.equal(diskTier(S(2, 500), TH), 'critical', '恰好 2GB 就是 critical（边界含等号）');
  assert.equal(diskTier(buildDiskSample('r', 'v', 2 * GB + 1, 500 * GB), TH), 'low', '2GB 多 1 字节退回 low');
  assert.equal(diskTier(S(10, 500), TH), 'low', '恰好 10GB 就是 low（边界含等号）');
  assert.equal(diskTier(buildDiskSample('r', 'v', 10 * GB + 1, 20 * GB), TH), 'ok', '10GB 多 1 字节且比率 50% ⇒ ok');
});

test('T133 大盘防噪声：4% 但还剩 43GB 只算 tight，绝不弹红横幅', () => {
  const t = diskTier(S(43, 1021.6), TH);
  assert.equal(t, 'tight', '大盘上 4% 但还剩 43GB 绝不许当「磁盘不足」弹红——横幅天天亮＝告警失效');
  assert.equal(isLow(t), false, '大盘上 4% 但还剩 43GB 绝不许当「磁盘不足」弹红——横幅天天亮＝告警失效');
  // 比率规则一点没被砍掉：同样 1.5% 但只剩 15GB（< 20GB 比率闸）照样是 low
  assert.equal(diskTier(S(15, 1000), TH), 'low', '比率信号必须仍然管用：1.5% 且只剩 15GB 就是 low');
});

test('T133 探不到就说不知道：known=false 一律 ok，绝不谎报磁盘不足', () => {
  const u = unknownDiskSample('X');
  assert.equal(u.known, false);
  assert.equal(u.freeBytes, -1);
  assert.equal(u.ratio, 0);
  assert.equal(diskTier(u, TH), 'ok');
  assert.equal(isLow(diskTier(u, TH)), false);
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const s = buildDiskSample('r', 'v', 1 * GB, bad);
    assert.equal(s.known, false, `总量 ${bad} 必须判「探不到」`);
    assert.equal(Number.isNaN(s.ratio), false, 'ratio 绝不许是 NaN');
    assert.equal(diskTier(s, TH), 'ok');
  }
});

test('T133 diskThresholds：环境变量配错一律回落默认，绝不把守卫弄哑', () => {
  for (const bad of ['abc', '-5', '', '   ']) {
    assert.equal(diskThresholds({ OWLAGENT_DISK_LOW_BYTES: bad } as NodeJS.ProcessEnv).lowBytes, 10 * GB, `「${bad}」必须回落默认 10GB`);
  }
  assert.equal(diskThresholds({ OWLAGENT_DISK_LOW_BYTES: '1000000000' } as NodeJS.ProcessEnv).lowBytes, 1 * GB);
  assert.equal(diskThresholds({ OWLAGENT_DISK_LOW_RATIO: '0.9' } as NodeJS.ProcessEnv).lowRatio, 0.5, '比率必须夹到 0.5（否则「没空一半就报警」＝噪声）');
  assert.equal(diskThresholds({ OWLAGENT_DISK_CRIT_BYTES: '3000000000' } as NodeJS.ProcessEnv).critBytes, 3 * GB);
  assert.equal(diskWarnCooldownMs({ OWLAGENT_DISK_WARN_COOLDOWN_MIN: '0' } as NodeJS.ProcessEnv), 60_000, '冷却最短夹到 1 分钟');
  assert.equal(diskWarnCooldownMs({ OWLAGENT_DISK_WARN_COOLDOWN_MIN: '99999' } as NodeJS.ProcessEnv), 1440 * 60_000, '冷却最长夹到一天');
  assert.equal(diskWarnCooldownMs({} as NodeJS.ProcessEnv), 60 * 60_000, '默认冷却 60 分钟');
});

const COOL = 60 * 60_000;
const ST0: DiskWarnState = { lastWarnAtMs: 0, lastTier: 'ok' };

test('T133 decideDiskWarn 冷却：连采两次只 WARN 一次，冷却过了再 WARN（卡片验收③）', () => {
  const t0 = 1_700_000_000_000;
  const a = decideDiskWarn(S(5, 500), TH, ST0, t0, COOL);
  assert.ok(a.warn, '第一次必须报');
  assert.equal(a.level, 'warn');
  assert.equal(a.state.lastWarnAtMs, t0);
  const b = decideDiskWarn(S(5, 500), TH, a.state, t0 + 30 * 60_000, COOL);
  assert.equal(b.warn, undefined, '同档位冷却内绝不重复打扰');
  assert.equal(b.state.lastWarnAtMs, t0, '冷却窗口不许被无声采样刷新');
  const c = decideDiskWarn(S(5, 500), TH, b.state, t0 + 61 * 60_000, COOL);
  assert.ok(c.warn, '冷却过了必须再报一次');
});

test('T133 档位恶化绕过冷却：low → critical 立刻再报且升到 error（铁律 0）', () => {
  const t0 = 1_700_000_000_000;
  const a = decideDiskWarn(S(5, 500), TH, ST0, t0, COOL);
  assert.equal(a.tier, 'low');
  const b = decideDiskWarn(S(1, 500), TH, a.state, t0 + 60_000, COOL);
  assert.ok(b.warn, '档位恶化必须立刻再报一次，绝不因冷却把「情况变糟」压掉');
  assert.equal(b.level, 'error', '档位恶化必须立刻再报一次，绝不因冷却把「情况变糟」压掉');
  assert.equal(b.tier, 'critical');
});

test('T133 恢复后可复发：磁盘一好冷却记忆就清空，下次再坏立刻能报', () => {
  const t0 = 1_700_000_000_000;
  const a = decideDiskWarn(S(5, 500), TH, ST0, t0, COOL);
  assert.ok(a.warn);
  const b = decideDiskWarn(S(500, 1000), TH, a.state, t0 + 2 * 60_000, COOL);
  assert.equal(b.warn, undefined, '恢复了不报警');
  assert.equal(b.state.lastWarnAtMs, 0, '恢复必须清掉冷却记忆');
  const c = decideDiskWarn(S(5, 500), TH, b.state, t0 + 3 * 60_000, COOL);
  assert.ok(c.warn, '恢复之后再坏必须立刻能报（不等冷却）');
});

test('T133 告警文案三要素：说清是哪块盘、剩多少、怎么办（且绝不教人删源目录）', () => {
  const low = decideDiskWarn(S(5, 500), TH, ST0, 1, COOL);
  assert.ok(low.warn!.includes('磁盘空间不足'));
  assert.ok(low.warn!.includes('C:\\d'), '必须说清是哪个数据目录');
  assert.ok(low.warn!.includes('OWLAGENT_APP_DATA'), '必须指路换盘的环境变量');
  assert.ok(low.warn!.includes('先复制旧目录过去，源目录别删'));
  const crit = decideDiskWarn(S(1, 500), TH, ST0, 1, COOL);
  assert.ok(crit.warn!.startsWith('磁盘快满了'));
  assert.equal(crit.level, 'error');
  assert.ok(crit.warn!.includes('OWLAGENT_APP_DATA') && crit.warn!.includes('源目录别删'));
});

test('T133 mergeSamples：同盘去重、异盘全采，tier 取最差（双盘布局哪块满了都看得见）', () => {
  const same = mergeSamples([S(43, 1000, 'C:\\app', 'C:\\'), S(43, 1000, 'C:\\agent', 'C:\\')], TH);
  assert.equal(same.samples.length, 1, '两个数据根同盘只采一条');
  const diff = mergeSamples([S(500, 1000, 'C:\\app', 'C:\\'), S(5, 500, 'D:\\agent', 'D:\\')], TH);
  assert.equal(diff.samples.length, 2, '不同盘两条都要留——否则「智能体数据盘写满」这条会失声');
  assert.equal(diff.low, true, 'low = 任一块盘 low');
  assert.equal(diff.tier, 'low', 'tier 取最差的一档');
  assert.equal(diff.known, true);
  const none = mergeSamples([unknownDiskSample('A'), unknownDiskSample('B')], TH);
  assert.equal(none.known, false);
  assert.equal(none.low, false, '全探不到绝不谎报 low');
  assert.equal(none.samples.length, 2, '探不到的各留各的（volume 空不参与去重）');
});

test('T133 冻结断言：磁盘低水位只观测只告警，源码里绝不许出现拦截/退出', () => {
  const src = fs.readFileSync(new URL('../../src/core/disk-monitor.ts', import.meta.url), 'utf8');
  assert.ok(src.includes('只观测') && src.includes('绝不拦'), '这条口径必须写在模块头，提醒后人别顺手加拦截');
  assert.ok(!/\bthrow\b/.test(src), '磁盘看护绝不许抛异常打断任何调用方');
  assert.ok(!/process\.exit/.test(src), '磁盘看护绝不许结束进程');
  assert.ok(!/unlink|rmSync|rimraf/.test(src), '这卡是「看得见+说得出」，绝不许删用户任何东西');
  assert.ok(/timer\.unref\(\)/.test(src), '定时器必须 unref，绝不因看护拖住进程退出');
});
