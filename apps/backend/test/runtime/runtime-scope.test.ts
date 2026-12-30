// RWR-O · 运行作用域登记表（第二份方案 7.1 落地）：登记/释放/排空全链行为 + 关停接线闸。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerScope, drainAllScopes, scopeReport } from '../../src/core/runtime-scope.js';

test('运行作用域：scopedInterval 返回原生定时器（行为零变化）、close 后不再跳、逆序排空、关闭后登记立即释放并告警', async () => {
  // ① scopedInterval 就是原生定时器：会真跳
  const s1 = registerScope('t-甲');
  let ticks = 0;
  s1.scopedInterval(() => ticks++, 15);
  await new Promise((r) => setTimeout(r, 60));
  assert.ok(ticks >= 1, '登记的定时器必须真跳（行为零变化）');
  assert.ok(scopeReport().some((x) => x.name === 't-甲' && x.size === 1), '作用域资源计数在场');

  // ② 关闭后不再跳（可验证释放）
  await s1.close();
  const at = ticks;
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(ticks, at, 'close 后定时器必须不再跳（对称释放）');
  assert.equal(s1.size, 0, '释放后资源计数归零（回到基线）');

  // ③ 逆序排空（后登记的先释放）+ 单项失败不连累 + 幂等
  const order: string[] = [];
  const s2 = registerScope('t-乙');
  const s3 = registerScope('t-丙');
  s2.track(() => { order.push('乙-1'); });
  s2.track(() => {
    order.push('乙-2');
    throw new Error('模拟释放失败');
  });
  s3.track(() => { order.push('丙'); });
  const rep = await drainAllScopes();
  assert.ok(rep.length >= 2, '排空报告逐作用域在列');
  assert.ok(order.indexOf('丙') < order.indexOf('乙-2'), '作用域按登记逆序排空（丙后登记先释放）');
  assert.ok(order.indexOf('乙-2') < order.indexOf('乙-1'), '作用域内逆序释放');
  assert.ok(order.includes('乙-1'), '单项释放失败不连累同域其余');
  const again = await drainAllScopes();
  assert.ok(again.every((x) => x.released === 0), '排空幂等（第二次无资源可放）');

  // ④ 关闭后再登记 → 立即释放（绝不静默漏掉）
  let freed = false;
  s3.track(() => {
    freed = true;
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(freed, '已关闭作用域再登记新资源必须立即释放');
});

test('运行作用域·关停接线源码闸：bootstrap 七处具名进程级定时器走 coreScope.scopedInterval、调度器/扫描器停止句柄登记、index 关停先排空再收连接', () => {
  const boot = fs.readFileSync(new URL('../../src/server/bootstrap.ts', import.meta.url), 'utf8');
  const scopedCount = (boot.match(/coreScope\.scopedInterval\(/g) || []).length;
  // 闸只增不减：进程级定时器逐个具名钉死（后续新增不会误伤这条闸，漏登记任何一个照样红）。
  // 2026-11-23：原先具名的四个里有一个随它所属的接入路径一起撤掉了；现存的七处 scopedInterval 全部点名（比原来多钉四个）。
  assert.ok(scopedCount >= 7, `bootstrap 的进程级定时器必须全部登记进作用域（现 ${scopedCount} 个 scopedInterval）`);
  for (const timer of ['updateTimer', 'channelTimer', 'supervisorWatchTimer', 'autostartNudgeTimer', 'backupTimer', 'sweepTimer', 'stagingSweepTimer']) {
    assert.ok(new RegExp(`${timer}\\s*=\\s*coreScope\\.scopedInterval\\(`).test(boot), `${timer} 必须走 coreScope.scopedInterval`);
  }
  assert.ok(/coreScope\.track\(\(\) => jobScheduler\.stop\(\)\)/.test(boot), '调度器停止句柄必须登记');
  assert.ok(/coreScope\.track\(\(\) => mediaTaskScanner\.stop\(\)\)/.test(boot), '媒体扫描器停止句柄必须登记');

  // T94：会话冲刷必须**最先登记**＝逆序排空时**最后执行**（调度器/扫描器都停跳后再落最终一版，绝不丢最后一笔）。
  const iFlushReg = boot.indexOf('conversationStore.registerFlush(coreScope)');
  const iSchedReg = boot.indexOf('coreScope.track(() => jobScheduler.stop())');
  assert.ok(iFlushReg > 0, 'bootstrap 必须把会话库冲刷登记进核心作用域');
  assert.ok(iFlushReg < iSchedReg, '会话冲刷要先登记（逆序排空时最后跑）');
  assert.ok(boot.includes('registerJobsProbe('), 'bootstrap 必须登记作业面探针（关停判据的一半）');

  const idx = fs.readFileSync(new URL('../../src/index.ts', import.meta.url), 'utf8');
  const iDrain = idx.indexOf('drainAllScopes()');
  const iClose = idx.indexOf('server.close(');
  assert.ok(iDrain > 0 && iClose > iDrain, '关停必须先 drainAllScopes 排空、再 server.close 收连接（先停止接单→排空→释放）');
  // T94：抢先退出的 SIGINT/SIGTERM 钩子已删——留着它排空/冲刷/收连接一律来不及跑。
  assert.ok(!/process\.once\('SIGINT', releaseAndExit\)/.test(idx), '抢先 process.exit 的 SIGINT 钩子必须已删');
  assert.ok(!/process\.once\('SIGTERM', releaseAndExit\)/.test(idx), '抢先 process.exit 的 SIGTERM 钩子必须已删');
  // 但守卫兜底释放绝不许弄丢：删了它，process.exit 路径不清守卫档案 → 下次启动误判「活实例在跑」而让位＝起不来。
  assert.ok(idx.includes("process.once('exit', () => guard.release())"), '守卫档案的 exit 兜底释放必须保留');
  // 先排空 → 再冲刷会话 → 后收连接。
  const iFlush = idx.indexOf('flushAllConversations();', iDrain);
  assert.ok(iFlush > iDrain && iClose > iFlush, '关停顺序必须是「排空 → 冲刷会话 → 收连接」');
  assert.ok(idx.includes('registerShutdownHandler('), 'index 必须登记唯一的关停实现（关停接口/一键重启共用它）');
});
