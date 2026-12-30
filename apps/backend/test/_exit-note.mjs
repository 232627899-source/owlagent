// e2e 并行门禁失败时的「退出方式」说明（2026-09-16）：当天三次「1 秒级、没有任何输出就红」
//   （e2e-customers-t83 / headless-rpa-dryrun-compare / headless-rpa-varsug-badge），串行复验都绿——
//   现场只剩一个空的「└」，分不清是脚本自己判了失败、还是 node 进程一起来就崩了。
// 这里把退出码 / 信号如实带上：Windows 上进程崩溃的退出码是 NTSTATUS（形如 3221226505＝0xC0000409），一眼可辨。
// 只做辨认、不做判定——是不是负载间歇，仍由串行复验说了算（判据一个字不改）。

/** NTSTATUS 里常见的几种进程崩溃（Windows 上 node 进程崩溃时的退出码）。 */
const NTSTATUS_NAMES = new Map([
  [0xc0000005, '访问越界'],
  [0xc00000fd, '栈溢出'],
  [0xc0000374, '堆损坏'],
  [0xc0000409, '栈缓冲区溢出检测'],
  [0xc000013a, '被 Ctrl+C 终止'],
]);

/**
 * 成功（退出码 0）返回空串；否则返回形如「［退出码 3221226505＝0xC0000409·进程崩溃（栈缓冲区溢出检测）·没有任何输出］」的一句。
 * @param {{ code: number | null, signal?: string | null, output?: string }} r
 * @returns {string}
 */
export function describeFailedExit({ code, signal = null, output = '' }) {
  if (code === 0) return '';
  const parts = [];
  if (code === null || code === undefined) {
    parts.push('退出码 无');
  } else if (code >= 0xc0000000 && code <= 0xffffffff) {
    const name = NTSTATUS_NAMES.get(code);
    parts.push(`退出码 ${code}＝0x${code.toString(16).toUpperCase()}·进程崩溃${name ? `（${name}）` : ''}`);
  } else {
    parts.push(`退出码 ${code}`);
  }
  if (signal) parts.push(`信号 ${signal}`);
  if (!String(output ?? '').trim()) parts.push('没有任何输出');
  return `［${parts.join('·')}］`;
}
