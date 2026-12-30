// 无头脚本隔离守卫（T152·2026-09-05）：给「默认回落真机 8787 + 真实数据根」的验收脚本装一道闸——
//   没给隔离环境就**零写盘拦下并指路**，绝不让一支验收脚本悄悄往 ~/.owlagent 真实数据里写东西。
//   放行三条（能力一条不减）：① --live / OWL_ALLOW_LIVE=1 明示打真机；② 已设外部 UI 基址环境变量；③ 已设 OWLAGENT_APP_DATA。
//   自足脚本（自起后端/自建本地站、从不读外部基址）不受影响：needsUiBase 判否 → 直接放行。
// 另供：artifactsDir(名) —— 验收截图/工件统一落临时目录，绝不脏仓库工作树（OWL_TEST_ARTIFACTS 可换根）。
// 本文件是工具件不是测试（清单里 level=tool）。
import fs from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

/**
 * 唯一真源：一支验收脚本是否需要「外部 UI 基址」。
 * 判据＝源码里读那个基址环境变量（读了就意味着不给就回落 8787 打真机）。
 * 正则里的变量名**写成转义形式**：判据是字面量扫描，写成明文就会把「只是提了一嘴这个变量名」的文件误判成要基址。
 * 同理，编排器 e2e-parallel.mjs 只许 import 本函数、源码里绝不许出现这串字面量（否则它自己会被自己的尺子量成要基址）。
 */
export function needsUiBase(src) {
  return /OWL_UI\u005FBASE/.test(String(src || ''));
}

/**
 * 唯一真源（T154）：一个文件名是否属于「e2e 并行门禁」的发现范围。
 * 编排器 e2e-parallel.mjs 与测试资产清单 scripts/test-manifest.mjs 共用这一把尺——
 * 改一处两边同步，绝不各写一份正则（各写一份＝清单说「有人跑」而实际没人跑，正是 T152 反复批的假绿）。
 * 收 .test.ts（用 npx tsx --test 跑）：e2e-videocrawl.test.ts 此前登记在册，却任何运行器都不跑它。
 * 排己：e2e-parallel.mjs 自己不进清单，否则递归自跑。
 */
export function isParallelCandidate(name) {
  const n = String(name || '');
  return /^(e2e|headless)-.+\.(mjs|test\.ts)$/.test(n) && n !== 'e2e-parallel.mjs';
}

// ── 端口：唯一真源 + 登记册 ────────────────────────────────────────────────────
// 全仓三十多支验收脚本各自抄了一份一模一样的 freePort()，这里下沉成一处（本卡只让
// e2e-security-p0.mjs 改用，其余脚本原样不动——一次改三十支的风险比收益大）。
//
// 顺带把「端口从哪来」做成可查的：每发出去一个端口就登记。设 OWL_PORT_AUDIT=1 时，
// 本进程里任何 **没经过 freePort** 的 listen 一律当场抛错。
// 为什么不写成「源码里不许出现 const PORT = <数字>」那种闸：那是列举今天想得到的写法，
// `let PORT` / 改名 / `8000+894` / 端口常量放到另一个模块 / 直接写进 spawn 的 env 全能绕过；
// 而「凡是登记册里没有的端口一律拒」是默认拒绝——写法怎么变都得先过 freePort。
const issuedPorts = new Set();

/** 要一个空闲端口（listen 0 让内核分配，拿到号就关掉）。发出去的号都进登记册。 */
export function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const p = addr && typeof addr === 'object' ? addr.port : 0;
      issuedPorts.add(p);
      srv.close(() => resolve(p));
    });
  });
}

/** 这个端口是不是本进程从 freePort 领的。给「传给子进程的 OWLAGENT_PORT 必须领过」这类断言用。 */
export function isIssuedPort(port) {
  return issuedPorts.has(Number(port));
}

/** 已发出的端口快照（只读副本）。 */
export function issuedPortList() {
  return [...issuedPorts];
}

/**
 * 打开端口审计：此后本进程里 listen 一个**没领过**的具体端口就当场抛错。
 * listen(0) / listen(undefined)（让内核挑）与 unix socket 照放——freePort 自己就是靠 listen(0) 拿号的。
 * 幂等：重复调用只装一次。
 */
let auditInstalled = false;
export function installPortAudit() {
  if (auditInstalled) return;
  auditInstalled = true;
  const orig = net.Server.prototype.listen;
  net.Server.prototype.listen = function patchedListen(...args) {
    const first = args[0];
    const port = typeof first === 'object' && first !== null ? first.port : first;
    const n = Number(port);
    if (Number.isInteger(n) && n > 0 && !issuedPorts.has(n)) {
      throw new Error(`[iso-guard] 端口审计：${n} 不是从 freePort() 领的。验收脚本一律 await freePort()，别写死端口（残留实例占住就假红/假绿）。`);
    }
    return orig.apply(this, args);
  };
}
if (process.env.OWL_PORT_AUDIT === '1') installPortAudit();

/** 工件目录：<tmp>/owl-test-artifacts/<脚本名>/（OWL_TEST_ARTIFACTS 可换根）。自动建目录，返回绝对路径。 */
export function artifactsDir(scriptName) {
  const base = process.env.OWL_TEST_ARTIFACTS || path.join(tmpdir(), 'owl-test-artifacts');
  const dir = path.join(base, String(scriptName || 'misc').replace(/\.mjs$/, ''));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// ── 副作用：守卫本体（被 import 即生效，必须是被守脚本的第一条 import）─────────────
const entry = process.argv[1] ? path.resolve(process.argv[1]) : '';
const entryName = path.basename(entry);
// 只管「验收脚本入口」：编排器 e2e-parallel.mjs、启动器 _run-rpa-isolated.mjs、单测 runner 都不受管。
const isVerifyScript = /^(headless|e2e)-/.test(entryName) && entryName !== 'e2e-parallel.mjs';
let entrySrc = '';
try { entrySrc = fs.readFileSync(entry, 'utf8'); } catch { /* 读不到就不拦：守卫绝不因自身失灵挡住跑测 */ }
const live = process.argv.slice(2).includes('--live') || process.env.OWL_ALLOW_LIVE === '1';
const hasEnv = !!process.env.OWL_UI_BASE || !!process.env.OWLAGENT_APP_DATA;

if (isVerifyScript && entrySrc && needsUiBase(entrySrc) && !live && !hasEnv) {
  // 同步写 2 号句柄：紧接着 process.exit 也保证这段指路不会被截断（Windows 管道下 console.error 会丢）
  fs.writeSync(2, [
    `✖ 隔离守卫：${entryName} 默认会打真机 8787 + 真实数据根（~/.owlagent/app），已拦下（零写盘）。`,
    `  · 隔离跑（推荐）：node test/_run-rpa-isolated.mjs ${entryName}`,
    `  · 真机跑（明示自担）：node test/${entryName} --live`,
    '  · 自带环境：设好外部 UI 基址环境变量（可另设 OWLAGENT_APP_DATA=<数据根>）后再跑',
    '',
  ].join('\n'));
  process.exit(2);
}
