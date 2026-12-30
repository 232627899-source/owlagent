/**
 * 2026-09-24 自检 R01：关机不再报「后端异常退出」。
 *   真机 diagnostics：0x40010004 六次全部与系统日志「开始关机」同一秒；其中四次紧跟一次 0xC0000142（关机途中重拉、会话已在拆除）。
 *   每次关机都给用户发 1~2 条「后端异常退出」——这不是后端的毛病。改法只在判定规则里加两档：照旧取证、不告警、晚点再拉。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { shouldShowLastExitBanner } from '../../../frontend/src/utils/chatDeliveries.js';

// 监督器是随包自带的纯 .mjs（刻意零依赖、无类型声明）：按项目惯例动态加载 + 接口约定，不加类型检查抑制
type Decision = { archive: boolean; archiveKind: string | null; notify: boolean; respawn: boolean; delaySec: number; note: string };
const { decideRespawn } = (await import(new URL('../../../../scripts/supervisor-policy.mjs', import.meta.url).href)) as {
  decideRespawn: (a: { code: number | null; ran: number; stall?: boolean; prevBackoff?: number; prevImmediateCrash?: number }) => Decision;
};
const { exitLabel } = (await import(new URL('../../../../scripts/supervisor-forensics.mjs', import.meta.url).href)) as {
  exitLabel: (code: number | null) => string;
};

test('界面：这两档和一键重启一样不弹「上次异常退出」横幅（记录照留、运行日志里照样查得到）；真异常照旧弹', () => {
  assert.equal(shouldShowLastExitBanner({ code: 1073807364, at: 1, kind: 'system-shutdown' }, '', []), false);
  assert.equal(shouldShowLastExitBanner({ code: 3221225794, at: 2, kind: 'env-unavailable' }, '', []), false);
  assert.equal(shouldShowLastExitBanner({ code: 1, at: 3, kind: 'abnormal-exit' }, '', []), true, '真异常照旧弹');
});

test('系统关机结束（0x40010004）→ 照旧取证、不告警、15 秒后再拉（真在关机的话监督器自己也会被收走）', () => {
  const d = decideRespawn({ code: 1073807364, ran: 22844, prevBackoff: 2 });
  assert.equal(d.archive, true, '取证照留');
  assert.equal(d.archiveKind, 'system-shutdown');
  assert.equal(d.notify, false, '不当「异常退出」告警');
  assert.equal(d.respawn, true, '自愈能力一点不少：只是关了个窗口之类的，照样拉起');
  assert.equal(d.delaySec, 15);
  assert.equal(exitLabel(1073807364), '被系统关机结束(0x40010004)');
});

test('关机途中重拉没起来（0xC0000142·活不到 5 秒）→ 照旧取证、不告警、退避 30 秒起逐次翻倍、封顶 5 分钟', () => {
  const d1 = decideRespawn({ code: 3221225794, ran: 0, prevBackoff: 2 });
  assert.equal(d1.archiveKind, 'env-unavailable');
  assert.equal(d1.notify, false);
  assert.equal(d1.respawn, true);
  assert.equal(d1.delaySec, 30);
  assert.equal(decideRespawn({ code: 3221225794, ran: 1, prevBackoff: 30 }).delaySec, 60, '真是环境坏了：退避翻倍，不每几秒刷一个现场目录');
  assert.equal(decideRespawn({ code: 3221225794, ran: 1, prevBackoff: 240 }).delaySec, 300, '封顶 5 分钟');
  assert.equal(exitLabel(3221225794), '启动环境不可用(0xC0000142)');
});

test('零回归：同一个码活过 5 秒、以及其余异常退出，照旧按「异常退出」取证 + 告警 + 原退避公式', () => {
  const d = decideRespawn({ code: 3221225794, ran: 120, prevBackoff: 2 });
  assert.equal(d.archiveKind, 'abnormal-exit', '活过 5 秒才崩的 0xC0000142 不是关机途中重拉：照旧当异常');
  assert.equal(d.notify, true);
  assert.equal(d.delaySec, 2);
  const e = decideRespawn({ code: 1, ran: 10, prevBackoff: 4 });
  assert.equal(e.archiveKind, 'abnormal-exit');
  assert.equal(e.notify, true);
  assert.equal(e.delaySec, 8, '短命快崩退避翻倍：公式一字不改');
});
