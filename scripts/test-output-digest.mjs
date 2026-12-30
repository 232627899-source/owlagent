// 从 node:test（spec 报告器）的完整输出里摘出「失败用例」那一段——给门禁失败时打印用（2026-09-11）。
// 为什么要它：覆盖率门禁跑后端全量时把测试的标准输出整个丢了（stdio 'ignore'），
//   远端 CI 第二次跑两路都红在「后端全量套件」，日志里却只剩一句「测试套件本身未通过」——
//   **红了看不见红在哪，等于没法修**。现在门禁把输出落盘，失败时用本函数摘要打印出来。
// 口径：
//   · 优先取 spec 报告器收尾的「✖ failing tests:」那一段（它把每条失败用例连同报错汇总在一起）；
//   · 没有这段（例如套件在跑到收尾前就崩了），收全文里所有「✖ 」开头的行，再附上输出最后 40 行（崩溃栈多在那里）；
//   · 输出是空的就如实报 kind='empty'——绝不编一段像结论的话；
//   · 总量封顶 maxLines，超出的行数如实放进 omitted，调用方要写明「另有 N 行见日志全文」，不悄悄截断；
//   · 先剥掉颜色控制码再认：环境里设了强制着色（FORCE_COLOR 等）时，报告器写进文件的也是带色的，不剥就认不出汇总段。

/**
 * @param {string} text  测试输出全文
 * @param {{ maxLines?: number }} [opts]
 * @returns {{ kind: 'failing-section' | 'marks-and-tail' | 'empty', lines: string[], omitted: number, summary: string[] }}
 */
export function digestTestFailures(text, opts = {}) {
  const maxLines = opts.maxLines ?? 200;
  const all = String(text ?? '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/\r\n/g, '\n').split('\n');
  const summary = all.filter((l) => /^\s*ℹ (tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b/.test(l)).slice(-8);
  if (!all.some((l) => l.trim())) return { kind: 'empty', lines: [], omitted: 0, summary };
  let start = -1;
  for (let i = all.length - 1; i >= 0; i--) {
    if (/^\s*✖ failing tests:?\s*$/.test(all[i])) { start = i; break; }
  }
  /** @type {string[]} */
  let picked;
  /** @type {'failing-section' | 'marks-and-tail'} */
  let kind;
  if (start >= 0) {
    picked = all.slice(start);
    kind = 'failing-section';
  } else {
    const marks = all.filter((l) => /^\s*✖ /.test(l));
    picked = [...marks, ...(marks.length ? ['…（以上是标了 ✖ 的行；以下是输出末尾 40 行）…'] : []), ...all.slice(-40)];
    kind = 'marks-and-tail';
  }
  while (picked.length && !picked[picked.length - 1].trim()) picked.pop();
  const omitted = Math.max(0, picked.length - maxLines);
  return { kind, lines: picked.slice(0, maxLines), omitted, summary };
}

/**
 * 这一趟的失败是不是「进程崩了」而不是「用例断言没过」（2026-09-23·后端全量关的崩溃复验用）。
 * 本机高负载下 node 子进程退出时偶发 Windows 快速失败 0xC0000409（退出码 3221226505），只认它留下的两种形状：
 *   ① 整个测试文件一条用例都没报出就判「test failed」——失败标题就是那个 .test 文件本身，详情里只有那一句、没有任何报错栈；
 *   ② 失败详情里出现退出码 3221226505 / 0xC0000409（用例断言子进程退出码时撞上了它）。
 * 别的任何失败（断言对不上、类型错、导入报错、超时取消…）一律不算；有取消（cancelled>0）也不算。
 * @param {string} text  测试输出全文
 * @returns {{ items: Array<{ where: string, title: string, crash: boolean, why: string }>, allCrash: boolean }}
 */
export function classifyFailures(text) {
  const all = String(text ?? '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/\r\n/g, '\n').split('\n');
  let start = -1;
  for (let i = all.length - 1; i >= 0; i--) {
    if (/^\s*✖ failing tests:?\s*$/.test(all[i])) { start = i; break; }
  }
  if (start < 0) return { items: [], allCrash: false };
  const cancelled = all.map((l) => /^\s*ℹ cancelled (\d+)/.exec(l)).filter(Boolean).map((m) => Number(m[1])).pop() || 0;
  /** @type {Array<{ where: string, lines: string[] }>} */
  const blocks = [];
  for (const l of all.slice(start + 1)) {
    const m = /^\s*test at (.+?):\d+:\d+\s*$/.exec(l);
    if (m) { blocks.push({ where: m[1], lines: [] }); continue; }
    if (blocks.length) blocks[blocks.length - 1].lines.push(l);
  }
  const items = blocks.map((b) => {
    const body = b.lines.join('\n');
    const head = (b.lines.find((l) => /^\s*✖ /.test(l)) || '').trim();
    const title = head.replace(/^✖\s*/, '').replace(/\s*\([\d.]+m?s\)\s*$/, '');
    const fileLevel = /\.test\.[cm]?[jt]sx?$/.test(title) && /^\s*'test failed'\s*$/m.test(body)
      && b.lines.filter((l) => l.trim() && !/^\s*✖ /.test(l) && !/^\s*'test failed'\s*$/.test(l)).length === 0;
    const crashCode = /\b3221226505\b|0xC0000409/i.test(body);
    const crash = fileLevel || crashCode;
    return {
      where: b.where,
      title,
      crash,
      why: fileLevel ? '整个文件一条用例都没报出就退出（进程崩了）' : crashCode ? '子进程退出码 0xC0000409（Windows 快速失败）' : '用例断言失败',
    };
  });
  return { items, allCrash: items.length > 0 && cancelled === 0 && items.every((x) => x.crash) };
}
