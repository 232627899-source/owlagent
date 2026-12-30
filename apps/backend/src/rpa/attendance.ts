/**
 * T109 · RPA 执行口「这一趟有没有人在场」的唯一判定（2026-09-05）。
 *
 * 两条运行路，安全属性截然不同：
 *   · 面板手动点「执行 / 试跑此步」：人就在屏幕前 → 有人在场，危险 shell 照旧发确认卡（行为逐字节不变）。
 *   · 链式自动触发（A 成功后自动跑 B·maybeChainRun）或调用方显式声明 unattended：
 *     没有人在等这张卡 → 向引擎带 unattended:true，引擎 cli_parser 据此 set_attended(False)，
 *     危险但合法的 shell.exec 当场诚实拒绝，而不是挂一张永远等不到人点的确认卡、还被
 *     success_check.not_empty 误判成「成功」（今天的真实毛病：命令根本没跑，步骤却记成功）。
 *
 * 桌面步骤（desktop.click / type / hotkey）**不受影响**：引擎 operate.py 对确定性回放（_RPA_REPLAY）
 * 另有「编排时已由人点过头」的豁免——链式流程的桌面自动化能力一点没减（CLAUDE.md 铁律 0）。
 *
 * 判定宁可判成「有人」也不误伤：只认确凿依据（链深 > 0 ＝确系自动触发；或调用方显式传布尔 true），
 * 字符串 'true'、1、'1' 一律不算——query 串误传绝不能把用户面板上的正常操作变成拒绝。
 *
 * 纯函数、零依赖：判定只此一处，run 端点与 maybeChainRun 都经它，绝不各写一份
 * （单独成文件还因为 rpa/routes.ts 是封顶热点文件，且 buildCapabilityPayload 是闭包、测试 import 不到）。
 */
export function isUnattendedRun(o: { chainDepth?: number; unattended?: unknown }): boolean {
  return Number(o.chainDepth) > 0 || o.unattended === true;
}
