// T56 e2e 并框架（2026-09-03）：把无头验收脚本从「手工串行」升级为「一道并行门禁」。
//   · 清单=test/ 下全部 e2e-*/headless-* 脚本（**一支不漏**·排除表 EXCLUDE 默认空且每条必须写 reason）；
//     T154：发现规则下沉 _iso-guard.mjs 的 isParallelCandidate（清单脚本共用同一把尺），并收进自足的 .test.ts 件；
//   · 自足脚本（自起后端/自建本地站·源码不读外部 UI 基址）直跑，其余经 _run-rpa-isolated.mjs 包装（临时数据根+空闲端口·互不相扰）；
//   · 并发默认按核数（≥8 核 2 路、否则 1 路；传参 / OWL_E2E_CONCURRENCY 可覆盖。Chrome+双进程重，错峰 2.5s 起；3 路会让重链选择器等待饿死），并发档单件超时 480s、串行档 900s；
//     汇总逐件结果，任一失败退出码 1。
//   · T152：原「依赖真实 8787」而被排除的 8 支（e2e-browser-* 7 支 + e2e-harvest）经逐支核实**不依赖 8787**，已收编进串行档。
// 用法：node test/e2e-parallel.mjs [并发数] [脚本名过滤子串]
//       node test/e2e-parallel.mjs --list          只列清单与件数、不跑（干跑核对件数用）
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeFailedExit } from './_exit-note.mjs'; // 失败时如实带上退出码 / 信号（没有任何输出就红的那种只剩这条线索）
import { needsUiBase, isParallelCandidate } from './_iso-guard.mjs'; // 「要不要外部 UI 基址」「归不归本门禁跑」两把尺的唯一真源（守卫/编排器/清单共用）
import { runQueue, markMissed } from './_e2e-queue.mjs'; // 排班（发号）与「没跑到按失败点名」的唯一真源
import { e2eCommand, npmCommand, runE2eProcess } from './_e2e-runner.mjs';
import { sweepBeforeTests } from '../../../scripts/sweep-test-temp.mjs'; // 开跑前顺手清过期测试残留（已知问题第 11 条根治）

sweepBeforeTests('e2e'); // 这一门禁每支脚本一个隔离数据根，跑崩的那些收不了尾——开跑前先清过期的（真机：攒到 3.8 万个把整机拖垮）
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ARGS = process.argv.slice(2).filter((a) => a !== '--list');
const LIST_ONLY = process.argv.includes('--list');
// 并发数（2026-09-15 优化盘点）：显式传参 > OWL_E2E_CONCURRENCY > 按核数（≥8 核 2 路——开发机 24 核照旧 2 路；核数少就 1 路）。
//   远端托管机 2 核跑 2 路实证：并发阶段红 41/35 件、串行复验又转绿 34/33 件，每路白耗两小时——放行口径本来就是「串行跑绿」，判据一字不变。
//   3 路并发下重 RPA 链的 8s 选择器等待会饿死（首跑实证），所以按核数也最多给 2 路。
const cores = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
const AUTO_CONCURRENCY = cores >= 8 ? 2 : 1;
const CONCURRENCY = Math.max(1, parseInt(ARGS[0] || process.env.OWL_E2E_CONCURRENCY || String(AUTO_CONCURRENCY), 10) || AUTO_CONCURRENCY);
const FILTER = ARGS[1] || '';
const TIMEOUT_MS = 480_000;
const SERIAL_TIMEOUT_MS = 900_000; // 串行档单跑（机器安静但件件是重链：浏览器族要独占真 Chrome），超时给足 15 分钟

// e2e 打的是 dist（不构建就是拿旧 dist 自欺）。缺 dist 直接先构建，免得 70 支挨个报「缺 dist」。
const BACKEND_ROOT = path.resolve(HERE, '..');
if (!LIST_ONLY && !existsSync(path.join(BACKEND_ROOT, 'dist', 'index.js'))) {
  console.log('[e2e-parallel] dist/index.js 缺失 → 先 npm run build（前端+后端）');
  const build = npmCommand(['run', 'build']);
  const b = spawnSync(build.command, build.args, { cwd: path.resolve(BACKEND_ROOT, '..', '..'), stdio: 'inherit', shell: false });
  if (b.status !== 0) { console.error('[e2e-parallel] ✖ 构建失败，门禁无法开跑'); process.exit(2); }
}

// 串行档（并发下时序敏感·并发阶段后单并发收尾跑）：组色判定/导览计时这类断言在双 Chrome 并发时会偶发漂。
const SERIAL = new Set([
  'headless-rpa-chaingraph-narrow.mjs', // 组色稳定断言对渲染时机敏感
  'headless-rpa-tour-tplheat.mjs',      // 导览+模板热区计时敏感
  // 桌面录制轮询的是全机鼠标键盘，隔离数据根挡不住另一支测试的动作混入；数量与类型断言原样保留。
  'headless-rpa-ime-window.mjs', 'headless-rpa-reccompare.mjs', 'headless-rpa-recsave.mjs', 'headless-rpa-url-upgrade.mjs',
  // T152 收编：浏览器工具族 + 采集仓。旧注释说它们「依赖真实 8787」——逐支核实**不成立**：
  // 全都直接 import dist/browser/*.js，起本机 127.0.0.1 临时站或用 data: 页，profile 落系统临时目录，
  // 既不碰 8787 也不碰真实数据根、不联网。只是各自要独占一个真 Chrome，故进串行档单跑。
  'e2e-browser-capture.mjs', 'e2e-browser-click.mjs', 'e2e-browser-key.mjs', 'e2e-browser-scroll.mjs',
  'e2e-browser-select.mjs', 'e2e-browser-stealth.mjs', 'e2e-browser-type.mjs', 'e2e-harvest.mjs',
  // T154 新收编：它也走 BrowserManager 独占真 Chrome（与上面八支同因），故同样进串行档单跑。
  'e2e-videocrawl.test.ts',
  // 2026-09-27 新增：读正文标出看不见的文字（F-05）——同样独占真 Chrome。
  'e2e-browser-hidden.mjs',
]);

// 排除表：对象表，**每条必须写清 reason**（空表＝一支不漏全进门禁）。
// 排除是「少跑一道真验」的减法，必须有名有姓的理由才准加——加了就得在这里写给下一个人看。
const EXCLUDE = {
  // 'xxx.mjs': { reason: '为什么它不能进门禁（写清楚，否则不准排除）' },
};
const EXCLUDED = new Set(Object.keys(EXCLUDE));

// T154：发现规则收进 _iso-guard.mjs 的 isParallelCandidate（排己也在里头），并把自足的 .test.ts 件一起收进来
//   （e2e-videocrawl.test.ts 此前登记在册却零运行器）。清单脚本 scripts/test-manifest.mjs 用的是同一把尺。
const all = readdirSync(HERE).filter((f) => isParallelCandidate(f) && !EXCLUDED.has(f)).sort();
// 自足＝源码不读外部 UI 基址（自起后端/自建本地站）。与隔离守卫同一把尺（needsUiBase），改一处两边同步。
const classify = (f, serial = false) => ({
  file: f,
  selfContained: !needsUiBase(readFileSync(path.join(HERE, f), 'utf8')),
  timeoutMs: serial ? SERIAL_TIMEOUT_MS : TIMEOUT_MS,
});
const manifest = all
  .filter((f) => (!FILTER || f.includes(FILTER)) && !SERIAL.has(f)) // 串行档件不在并发阶段跑（时序敏感·并发会漂）
  .map((f) => classify(f));

const serialFiles = () => all.filter((f) => SERIAL.has(f) && (!FILTER || f.includes(FILTER)));

console.log(`并行 e2e ${manifest.length + serialFiles().length} 件 · 并发 ${CONCURRENCY} · 并发档 ${manifest.length} 件 · 串行档 ${serialFiles().length} 件${FILTER ? ` · 过滤「${FILTER}」` : ''}\n`);

if (LIST_ONLY) {
  // 干跑：只列清单不跑（核对件数/自足判定用），绝不起任何进程
  for (const m of manifest) console.log(`  并发 ${m.file}${m.selfContained ? '' : ' (iso)'}`);
  for (const f of serialFiles()) { const m = classify(f, true); console.log(`  串行 ${m.file}${m.selfContained ? '' : ' (iso)'}`); }
  const ex = Object.entries(EXCLUDE);
  console.log(`\n排除 ${ex.length} 件${ex.length ? '：' + ex.map(([k, v]) => `${k}（${v.reason}）`).join('、') : '（空表＝一支不漏）'}`);
  process.exit(0);
}

/** 跑一件（并发档与串行复验共用同一处实现——运行方式只许这一份真源）。 */
async function runOne({ file, selfContained, timeoutMs }) {
  const budget = timeoutMs || TIMEOUT_MS;
  const t0 = Date.now();
  const command = e2eCommand(file, selfContained);
  const res = await runE2eProcess({ ...command, cwd: BACKEND_ROOT, timeoutMs: budget });
  const out = res.output;
  const tail = out.split('\n').filter(Boolean).slice(-3).join(' | ').slice(0, 220);
  // 已知良性退出崩溃：Node on Windows 的 libuv 清理断言（UV_HANDLE_CLOSING）——测试本体已全过
  // （输出含「N 通过 / 0 失败」）却在事件循环收尾时崩。按内容判定为过，注明带崩退出。
  const benignCrash = !res.timedOut && res.code !== 0 && out.includes('UV_HANDLE_CLOSING') && (/\d+\s*通过\s*\/\s*0\s*失败/.test(out) || /\d+\s*过\s*\/\s*0\s*败/.test(out) || /\d+\s*通过\s*·\s*0\s*失败/.test(out));
  const ok = !res.timedOut && !res.cleanupError && !res.error && (res.code === 0 || benignCrash);
  let detail = res.timedOut
    ? '⏱ 超时 ' + budget + 'ms'
    : res.error
      ? String(res.error).slice(0, 200)
      : benignCrash
        ? '（本体全过·Node libuv 退出断言已知良性） ' + tail
        : ok ? tail : `${describeFailedExit({ code: res.code, signal: res.signal, output: out })} ${tail}`.trim();
  if (res.cleanupError) detail = `${detail} · 进程树清理失败：${res.cleanupError.slice(0, 220)}`;
  return { ok, ms: Date.now() - t0, tail: detail };
}

// 串行档：时序敏感件排在并发档后面、单并发收尾（机器安静·断言不漂）。
const serialItems = serialFiles().map((f) => classify(f, true)); // 修既存 bug：串行档也要按真源判自足（收编的浏览器族本就自足，不能白套 iso 包装）
const parallelItems = manifest.slice();
manifest.push(...serialItems); // 串行复验与汇总按同一个下标找件：清单与结果逐位对齐

const t0 = Date.now();
const results = await runQueue({
  parallel: parallelItems,
  serial: serialItems,
  concurrency: CONCURRENCY,
  runItem: async (item, _i, wid) => {
    const { file, selfContained } = item;
    const res = await runOne(item);
    console.log(`${res.ok ? '✔' : '✖'} [w${wid}] ${file} ${selfContained ? '' : '(iso)'} · ${(res.ms / 1000).toFixed(1)}s${res.ok ? '' : '\n    └ ' + res.tail}`);
    await new Promise((r) => setTimeout(r, 2500)); // 错峰：Chrome 冷启与端口探测错开
    return { file, ok: res.ok, ms: res.ms, tail: res.tail };
  },
});
if (serialItems.length) console.log('（串行档收尾完成）');

// 串行复验（2026-09-13·并发负载间歇族收口）：并发阶段的红先别急着判死——
// 「撞上 → 单跑复验」本是台账里的人肉纪律（recsave/ime-window/rpa-hardening 三连单跑全绿），
// 现在由门禁自己执行：每件红的原样串行再跑一次。**真回归串行照样红**（防线一分不松）；
// 负载间歇串行即绿——复验绿的逐条**点名**报「并发负载间歇」（这类事件本身就是负载水位的信号，绝不悄悄算过）。
const firstFailIdx = results.map((r, i) => (r && !r.ok ? i : -1)).filter((i) => i >= 0);
const recovered = [];
for (const i of firstFailIdx) {
  const item = manifest[i];
  console.log(`[serial-recheck] ${results[i].file} 并发阶段红，串行复验中…`);
  const res = await runOne({ ...item, timeoutMs: Math.max(item.timeoutMs || 0, 900_000) }); // 串行档 900s 口径
  if (res.ok) {
    recovered.push(results[i].file);
    results[i] = { ...results[i], ok: true, ms: results[i].ms + res.ms, tail: '（并发红·串行复验绿＝负载间歇）' + results[i].tail };
    console.log(`  ✔ 串行复验绿（${(res.ms / 1000).toFixed(1)}s）——记为并发负载间歇`);
  } else {
    console.log(`  ✖ 串行复验仍红——是真失败：${res.tail}`);
  }
}
if (recovered.length) console.log(`[serial-recheck] ${recovered.length} 件并发红·串行复验绿（负载间歇·如实点名）：${recovered.join(' · ')}`);

// 一支都不许悄悄没跑（2026-09-26·排班漏跑实录见 _e2e-queue.mjs）：清单里登记了却没有结果的按失败算、逐支点名。
const missed = markMissed(manifest, results);
if (missed.length) console.log(`[missed] ${missed.length} 件一次都没跑到（排班漏跑）：${missed.join(' · ')}`);

const pass = results.filter((r) => r && r.ok).length;
const fail = results.filter((r) => r && !r.ok);
const slow = results.filter((r) => r && r.ms > 120_000).sort((a, b) => b.ms - a.ms).slice(0, 3);
console.log(`\n════ e2e 并行门禁汇总：PASS ${pass} / FAIL ${fail.length} · 总耗时 ${((Date.now() - t0) / 1000).toFixed(0)}s · 并发 ${CONCURRENCY}`);
if (slow.length) console.log('最慢三件：' + slow.map((s) => `${s.file} ${(s.ms / 1000).toFixed(0)}s`).join(' · '));
if (fail.length) {
  console.log('失败清单：');
  for (const f of fail) console.log(`  ✗ ${f.file}\n    └ ${f.tail}`);
  process.exit(1);
}
process.exit(0);
