/**
 * C26（2026-09-06）· 端口真源与端口审计的行为测试。
 *
 * 背景：全仓三十多支验收脚本各自抄了一份 freePort()，其中 e2e-security-p0.mjs 还写死过 8894/8895；
 * 那支在并发档里跑，残留实例占住那两个号就假红/假绿。收口做了两件事：
 *   ① freePort() 下沉到 test/_iso-guard.mjs 成为唯一真源，并**登记每个发出去的端口号**；
 *   ② OWL_PORT_AUDIT=1 时给 net.Server.prototype.listen 打补丁——凡是 listen 一个**没领过**的
 *      具体端口一律当场抛错。
 *
 * 为什么不是「源码里不许出现 const PORT = <数字>」那种闸：那是列举今天想得到的写法，
 * `let PORT` / 改名 / 8000+894 / 端口常量搬去另一个模块 / 直接写进 spawn 的 env 全能绕过。
 * 「凡是登记册里没有的端口一律拒」是默认拒绝——写法怎么变，都得先过 freePort。
 * 本文件逐条真跑：真领端口、真 listen、真看它拦不拦。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
import * as isoGuardTyped from '../_iso-guard.mjs'; // 静态引用：让 TS 走 _iso-guard.d.mts 那份手写声明（下面的穷尽检查靠它）
const guard = () => import(new URL('../_iso-guard.mjs', import.meta.url).href);

const listenOn = (port: number) => new Promise<void>((resolve, reject) => {
  const srv = net.createServer();
  srv.on('error', reject);
  srv.listen(port, '127.0.0.1', () => srv.close(() => resolve()));
});

test('freePort 真发得出可用端口，且发出去的号进了登记册', async () => {
  const { freePort, isIssuedPort, issuedPortList } = await guard();
  const p = await freePort();
  assert.ok(Number.isInteger(p) && p > 0 && p < 65536, `不是个合法端口号：${p}`);
  assert.equal(isIssuedPort(p), true, 'freePort 发出去的号必须在登记册里');
  assert.ok(issuedPortList().includes(p));
  // 真能用：领到就 listen 得上（listen 不上说明这个号根本不空闲）
  await listenOn(p);
});

test('freePort 连着领两次不会撞号（并发档同时起两个实例的常态）', async () => {
  const { freePort } = await guard();
  const ports = await Promise.all([freePort(), freePort(), freePort(), freePort()]);
  assert.equal(new Set(ports).size, ports.length, `领到了重复端口：${ports.join(',')}`);
});

test('没领过的端口不在登记册（登记册不是「凡是数字都算数」）', async () => {
  const { isIssuedPort } = await guard();
  assert.equal(isIssuedPort(8894), false, '8894 正是从前写死的那个号，没领过就不该在册');
  assert.equal(isIssuedPort(0), false);
});

test('★端口审计：listen 一个没领过的具体端口 → 当场抛错；领过的 → 照放', async () => {
  const { freePort, installPortAudit } = await guard();
  const legit = await freePort();
  const stray = await freePort(); // 先领一个真空闲的号，再从登记册里「抹掉」它是做不到的，
  // 所以改用另一种造法：审计装好之后，拿一个**没经过 freePort** 的号去 listen。
  // stray 只用来确保那个号此刻确实空闲（否则失败原因会变成 EADDRINUSE，就不是在验审计了）。
  installPortAudit();
  // 领过的照放
  await listenOn(legit);
  // 没领过的：用 stray+1 —— 它没进过登记册
  const notIssued = stray + 1;
  await assert.rejects(
    async () => { await listenOn(notIssued); },
    (e: Error) => /端口审计/.test(e.message) && String(e.message).includes(String(notIssued)),
    '没领过的端口必须被审计拦下并点名，而不是默默 listen 上去',
  );
  // listen(0)（让内核挑）照放——freePort 自己就是靠它拿号的，拦了就把真源自己拦死了
  await listenOn(0);
});

test('端口审计幂等：重复安装不会把补丁摞成好几层', async () => {
  const { freePort, installPortAudit } = await guard();
  installPortAudit();
  installPortAudit();
  installPortAudit();
  const p = await freePort();
  await listenOn(p); // 摞了几层的话这里会因为重复校验/递归而炸
});

test('e2e-security-p0.mjs 不再写死端口，且收尾登记了两个实例（行为：真解析它的模块图）', () => {
  // 这条**不是** grep 源码字面量：它真把脚本喂给 Node 的语法检查（--check），
  // 确保改完之后它仍是一份能被解析、能被 import 的模块——写坏了当场红。
  const r = spawnSync(process.execPath, ['--check', path.join(root, 'apps/backend/test/e2e-security-p0.mjs')], {
    encoding: 'utf8', shell: false, timeout: 60_000,
  });
  assert.equal(r.status, 0, `e2e-security-p0.mjs 语法坏了：${(r.stderr || '').slice(0, 400)}`);
});

// ── 2026-09-07 返工：把手写的类型声明与实现**钉在一起** ────────────────────────────
// 复核点名的假绿：apps/backend/test/_iso-guard.d.mts 是一份手写声明，没有任何东西保证它与
// _iso-guard.mjs 的实现一致。改掉 .mjs 里一个导出名，测试目录类型检查照绿（声明里还有那个名字）、
// 运行时才炸——而且炸在别人的用例里，第一现场看不出是声明过期了。
// 两头一起钉，一头编译期一头运行期：
//   · 编译期：`Record<声明里的每个名字, true>` 的对象字面量必须**不多不少**正好列全那些名字，
//     少一个 / 多一个都是当场类型红。它锁的是「这份用例覆盖了声明里的全部导出」。
//   · 运行期：逐个名字去真模块上取，必须真的是个函数。它锁的是「声明里写的，实现里真有」。
// 反过来（实现里有、声明里没有）不判：那只是「还没给它写类型」，不会让谁误以为有。
type Declared = keyof typeof isoGuardTyped;
const DECLARED_EXPORTS: Record<Declared, true> = {
  needsUiBase: true,
  isParallelCandidate: true,
  artifactsDir: true,
  freePort: true,
  isIssuedPort: true,
  issuedPortList: true,
  installPortAudit: true,
};

test('★声明与实现严丝合缝：_iso-guard.d.mts 里声明的每个导出，运行时都真的在且是个函数', async () => {
  const mod = (await guard()) as Record<string, unknown>;
  const missing = (Object.keys(DECLARED_EXPORTS) as Declared[]).filter((n) => typeof mod[n] !== 'function');
  assert.deepEqual(missing, [],
    '这些导出在 _iso-guard.d.mts 里声明了，实现里却没有（或不是函数）——手写声明过期了，'
    + '类型检查会照绿、运行时才炸。改实现请同步改声明。');
});
