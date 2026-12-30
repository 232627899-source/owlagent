/**
 * P4（2026-09-07；2026-09-08 返工）· `GET /api/chat/system/health` 的**行为**断言
 * （真起路由、真跑处理链、真读回体，不是读源码文本）。
 *
 * 这条接口是「自启 / 监督器 / 锁心跳 / 探针 / 备份 / 磁盘」六域一页读数的服务端。要钉死的：
 *   ① 权限：未登录 401、普通用户 403、管理员 200（机器级读数，不是谁都能看的）；
 *   ② **默认拒绝的双向覆盖**：回体里出现的每个域都得在 scripts/health-domains.mjs 那张注册表里，
 *      注册表里的每一项也都得出现在回体里；**回体的顶层键**同样过一遍白名单
 *      （auditResponseKeys——第 3 轮补的：往顶层塞 `memTier:'ok'` 上一轮 44/44 全绿）；
 *   ③ **按形态判的隐私闸**：回体里的每一个字符串（含键名、含嵌套）都不许出现绝对路径形态
 *      （双分隔符 UNC / Windows 盘符 / 多段 / **单段**），而不是「不许出现 targetDir 这个词」。
 *      下面 PATH_CORPUS 那张表是这条闸的反例语料，这一轮从
 *      apps/backend/src/admin/backup-scheduler.ts 会写进 lastError 的每个分支倒推（d 组），
 *      并把第 2 轮复核逐字给出的三条绕过样本原样抄进来（e 组）；
 *      NEG_CORPUS 是对照组（不含路径的真实产出一个字都不许被替换），
 *      OVER_REDACT_CORPUS 记着**已知会多替换**的那一条；
 *   ④ 注册表这条依赖的三种坏法：加载不上（打包版漏拷）/ 形状不对 / **加载成功但是空表**，
 *      三条都要 ok:false，而且 error 里不许带绝对路径；
 *   ⑤ 半写事故（文件在、0 字节）必须落 unverified，且这个**只读**接口一个留证件都不许写；
 *   ⑥ 「读数采集自己炸了」（backupStatus / diskSnapshot 抛错）必须落 unverified——坏了绝不报健康；
 *   ⑦ 查计划任务超时被掐断 ⇒ unverified（「没查成」与「查了没有」的读数分得开）。
 *
 * 每条都配了反向自检（把被测的东西改坏 → 当场红），逐条记在本卡的交付报告里。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  createSystemRouter,
  __resetHealthRegistryForTest,
  __setSchtasksExecForTest,
  __setDiskSnapshotForTest,
  backupFacts,
  diskFacts,
} from '../../src/chat/system-routes.js';
import { __resetDiskMonitorForTest, buildDiskSample, unknownDiskSample, type DiskSample } from '../../src/core/disk-monitor.js';
import { mockRes, runRouteChain } from '../regression-helpers.js';

type Domain = { id: string; label: string; verdict: string; reading: string; source: string; why: string; at: number };
type Body = { ok: boolean; at: number; registry: { ok: boolean; count?: number; error?: string }; domains: Domain[] };

const ADMIN = { username: 'admin', role: 'admin', workspaceKey: 'admin', permissions: {} };
const USER = { username: 'bob', role: 'user', workspaceKey: 'bob', permissions: {} };

/** 跑完整条链（含 requireAuth）并**等异步 handler 真跑完**——不等的话 res.body 还是 undefined。 */
async function callHealth(auth: unknown): Promise<ReturnType<typeof mockRes>> {
  const router = createSystemRouter();
  const res = mockRes(auth);
  runRouteChain(router, 'get', '/system/health', { body: {} }, res);
  // handler 是 async：等真实回体，而不是押注固定的调度次数足够完成冷加载。
  const deadline = Date.now() + 5000;
  while (res.body === undefined && Date.now() < deadline) await new Promise((r) => setImmediate(r));
  return res;
}

/** 造一个隔离数据根，并把进程的数据根/自启隔离旁路指过去；返回还原函数。 */
function withRoot(): { dir: string; restore: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-syshealth-'));
  const saved = {
    app: process.env.OWLAGENT_APP_DATA,
    agent: process.env.OWLAGENT_AGENT_DATA,
    dry: process.env.OWLAGENT_AUTOSTART_DRYRUN,
  };
  process.env.OWLAGENT_APP_DATA = dir;
  process.env.OWLAGENT_AGENT_DATA = path.join(dir, 'agent');
  process.env.OWLAGENT_AUTOSTART_DRYRUN = '1'; // 隔离验收旁路：读 autostart-task.json，绝不碰真机计划任务
  __resetDiskMonitorForTest();
  __resetHealthRegistryForTest();
  return {
    dir,
    restore: () => {
      if (saved.app === undefined) delete process.env.OWLAGENT_APP_DATA; else process.env.OWLAGENT_APP_DATA = saved.app;
      if (saved.agent === undefined) delete process.env.OWLAGENT_AGENT_DATA; else process.env.OWLAGENT_AGENT_DATA = saved.agent;
      if (saved.dry === undefined) delete process.env.OWLAGENT_AUTOSTART_DRYRUN; else process.env.OWLAGENT_AUTOSTART_DRYRUN = saved.dry;
      __resetDiskMonitorForTest();
      __resetHealthRegistryForTest();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

const byId = (b: Body, id: string): Domain | undefined => b.domains.find((d) => d.id === id);

/**
 * 起一个真活着、且 **pid 不等于本进程** 的陪跑子进程当「监督器」。
 * 为什么不能图省事写 process.pid：lockVerdict 有一条「锁本来就是自己的 → 接管」的分支，
 * 拿本进程的 pid 当锁主，无论心跳新不新鲜都会判 take=true——那样的样本**分辨不了**心跳这件事，
 * 测试会因为不相干的原因绿/红（第一版就踩到了，靠「新鲜心跳应当 pass」那条当场炸出来）。
 */
function spawnSleeper(): { pid: number; kill: () => void } {
  const child: ChildProcess = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' });
  return { pid: child.pid as number, kill: () => { try { child.kill(); } catch { /* 已经退了就算了 */ } } };
}

test('P4 /system/health 权限闸：未登录 401、普通用户 403、管理员 200（机器级读数不是谁都能看）', async () => {
  const env = withRoot();
  try {
    const anon = await callHealth(null);
    assert.equal(anon.statusCode, 401, '未登录必须 401');
    const user = await callHealth(USER);
    assert.equal(user.statusCode, 403, '普通用户必须 403');
    const admin = await callHealth(ADMIN);
    assert.equal(admin.statusCode, 200, '管理员必须 200');
    assert.equal((admin.body as Body).ok, true);
  } finally {
    env.restore();
  }
});

test('P4 /system/health 默认拒绝·双向覆盖：回体的每个域都在注册表里，注册表的每一项也都在回体里', async () => {
  const env = withRoot();
  try {
    const { auditPanelIds, HEALTH_DOMAINS } = await import(
      new URL('../../../../scripts/health-domains.mjs', import.meta.url).href
    ) as { auditPanelIds: (ids: string[]) => { unknown: string[]; missing: string[] }; HEALTH_DOMAINS: { id: string }[] };
    const res = await callHealth(ADMIN);
    const body = res.body as Body;
    assert.equal(body.registry.ok, true, `注册表必须加载得上（实测：${JSON.stringify(body.registry)}）`);
    const ids = body.domains.map((d) => d.id);
    const audit = auditPanelIds(ids);
    assert.deepEqual(audit.unknown, [], '回体里出现了注册表没登记的域——新加读数必须先在注册表表态');
    assert.deepEqual(audit.missing, [], '注册表里有域没出现在回体里——断言面被摘掉了');
    assert.equal(ids.length, HEALTH_DOMAINS.length);
    // 每一行都得说清「这条读数是从哪来的、几时测的、为什么这么判」——面板不显示任何推断
    for (const d of body.domains) {
      assert.ok(['pass', 'soft', 'hard', 'unverified'].includes(d.verdict), `${d.id} 的判定必须是四值之一，实测 ${d.verdict}`);
      assert.ok(d.reading.length > 0, `${d.id} 必须给出实测读数`);
      assert.ok(d.source.length > 0, `${d.id} 必须写清数据来源`);
      assert.ok(d.why.length > 0, `${d.id} 必须写清为什么这么判`);
      assert.ok(Number.isFinite(d.at) && d.at > 0, `${d.id} 必须带采样时刻`);
    }
  } finally {
    env.restore();
  }
});

/**
 * 隐私闸的探测器：**默认拒绝**的四条形态，和 system-routes.ts 的 scrubPaths 同一套判据。
 * 刻意不是「home|Users|root 白名单」——那正是第 1 轮被 /srv、/app、/data、/Volumes 逐条打穿的写法。
 *
 * 2026-09-08 第 3 轮返工：探测器**跟着实现一起放宽**（不放宽的话，语料再多也只是在量实现自己的射程）。
 * 第 2 轮的第三条要求「至少两段」，于是这三种形态在探测器眼里也是干净的：
 *   · 单段绝对路径 `/backups`（validateTargetDir 的原话，backup-scheduler.ts 会原样写进 lastError）；
 *   · 正斜杠 UNC `//NAS-P4/owl备份/2026.zip`；
 *   · 单反斜杠盘根 `\owlagent\data\backup.tmp`。
 * 现在四条覆盖它们。**差集检查**（旧判据 vs 新判据跑同一份语料）记在下面 DIFF_CHECK 那条用例里。
 */
const STOP_CLASS = String.raw`\s"'（）【】《》，。：；！？、`;
const LEAK_DETECTORS = [
  // ① 双分隔符起头：\\NAS\share、\\?\C:\…、//NAS/share。前面是冒号的不算——那是 http:// 这类协议头
  [new RegExp(String.raw`(?<!:)[\\/]{2}[^${STOP_CLASS}]`), 'UNC / 双分隔符路径（含正斜杠 UNC）'],
  [/(?<![A-Za-z])[A-Za-z]:[\\/]/, 'Windows 盘符绝对路径'],
  // ②' 第 4 轮补的：**反斜杠多段路径**，前置无排除（`dir\NAS\share`、`目标目录:\NAS\备份` 这类拼串）
  [new RegExp(String.raw`[\\]+[^${STOP_CLASS}\\/]+[\\/]`), '反斜杠多段路径（紧贴前一个词也算）'],
  [new RegExp(String.raw`(?<![A-Za-z0-9:._\\/-])[\\/][^${STOP_CLASS}\\/]+[\\/]`), '多段绝对路径（POSIX 或单反斜杠盘根）'],
  [new RegExp(String.raw`(?<![^${STOP_CLASS}])[\\/][^${STOP_CLASS}\\/]+`), '单段绝对路径（/backups 这种）'],
] as const;

/** 第 2 轮那三条旧判据，原样留着——只给下面的差集检查用（铁律 0：换闸必须对得出「旧红新绿」）。 */
const OLD_LEAK_DETECTORS = [
  [/\\\\[^\s"']+/, 'UNC / 反斜杠路径残渣'],
  [/(?<![A-Za-z])[A-Za-z]:[\\/]/, 'Windows 盘符绝对路径'],
  [/(?<![A-Za-z0-9:._\\/-])\/[^/\s"'（）【】《》，。：；！？、]+\//, 'POSIX 绝对路径（两段式）'],
] as const;

/** 把回体里的**每一个字符串**（含键名、含嵌套）摊平——不靠 JSON.stringify，免得被转义符搅混。 */
function collectStrings(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) for (const x of v) collectStrings(x, out);
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v as Record<string, unknown>)) { out.push(k); collectStrings(x, out); }
  return out;
}

function assertNoAbsolutePath(body: unknown, where: string): void {
  for (const s of collectStrings(body)) {
    for (const [re, what] of LEAK_DETECTORS) {
      const at = s.search(re);
      assert.ok(at < 0, `${where}出现了${what}——绝对路径绝不许进这个接口（实测片段：${s.slice(Math.max(0, at - 50), at + 70)}）`);
    }
  }
}

/**
 * 反例语料：这条隐私闸**必须认得出**的写法。
 * 这一轮**从「产品真会产出什么」倒推**，不从正则倒推：d 组逐条抄自
 * apps/backend/src/admin/backup-scheduler.ts 里所有会写进 lastError 的分支
 * （validateTargetDir 的每一支 / fs 各类 errno 的 message / 打包失败原文 / 仓库快照提示 / 外层 catch）。
 * a=第 1 轮复核给的绕过样本；b=本仓 grep 到的现存 POSIX 形态；c=邻居形态；
 * e=第 2 轮复核逐字给出的三条绕过样本（**照抄，不许换**）。
 * 每条都写进 backup-state.json 的 lastError，真跑路由、真读回体。
 */
const PATH_CORPUS: [string, string, string][] = [
  ['a1', 'POSIX·云端包', `ENOENT: no such file or directory, open '/srv/owlagent/data/backup.tmp'`],
  ['a2', 'POSIX·别的盘', `EACCES: permission denied, open '/data/owl/backup-2026.zip'`],
  ['a3', 'POSIX·容器挂载点', `ENOSPC: no space left on device, write '/app/data/owlagent/pack.tmp'`],
  ['a4', 'POSIX·外置盘', `ENOENT: no such file or directory, open '/Volumes/BackupHD/owl/2026.zip'`],
  ['a5', 'Windows·路径含空格', `EPERM: operation not permitted, open C:\\Program Files\\OwlAgent\\data\\backup.tmp`],
  ['b1', 'POSIX·/usr/local', `打包失败：/usr/local/owlagent/backup.zip 写不进去`],
  ['b2', 'POSIX·/storage/emulated', `目标目录 /storage/emulated/0/OwlAgent备份 不可写`],
  ['b3', 'POSIX·/data/user', `EROFS: read-only file system, open '/data/user/0/owl/pack.tmp'`],
  ['b4', 'POSIX·/System/Library', `无法写入 /System/Library/OwlAgent/backup.zip`],
  ['c1', 'POSIX·目录名含空格', `ENOENT, open '/Library/Application Support/OwlAgent/backup.zip'`],
  ['c2', 'POSIX·/nix/store', `打不开 /nix/store/abc123-owl/backup.zip`],
  ['c3', 'POSIX·/snap', `打不开 /snap/owlagent/current/data/backup.zip`],
  ['c4', 'POSIX·/proc', `读不到 /proc/self/cwd/backup.zip`],
  ['c5', 'UNC·含空格', `EPERM: open \\\\NAS 备份\\owl\\2026.zip`],
  ['c6', 'Windows·扩展长度前缀', `open \\\\?\\C:\\Users\\OwlDemo\\OwlAgent备份\\x.zip`],
  ['c7', 'Windows·全角括号收尾', `备份目录（C:\\OwlAgent备份\\data\\pack.tmp）打不开：磁盘满`],
  ['c8', 'POSIX·紧贴中文', `目录/srv/owl/backup.zip 打不开`],
  // —— e 组：第 2 轮复核逐字给出的三条绕过样本，**照抄进来**（换一个更好抓的样本比不修更坏）——
  ['e1', '单段绝对路径·validateTargetDir 原话', `这个目录写不进去：EACCES: permission denied, mkdir '/backups'`],
  ['e2', '正斜杠 UNC', `EPERM: open //NAS-P4/owl备份/2026.zip`],
  ['e3', '单反斜杠盘根', `EPERM: open \\owlagent\\data\\backup.tmp`],
  ['e4', '单段·容器挂载点本身', `这个目录写不进去：EACCES: permission denied, mkdir '/data'`],
  ['e5', '单段·外置盘挂载点本身', `这个目录写不进去：EACCES: permission denied, mkdir '/Volumes'`],
  ['e6', '对照组·两段（第 2 轮就认得）', `这个目录写不进去：EACCES: permission denied, mkdir '/backups/owl'`],
  // —— d 组：从 backup-scheduler.ts 的真实产出倒推（每条注明出处行为）——
  ['d1', 'validateTargetDir·相对路径提示（含盘符范例）', `请填完整路径（如 D:\\OwlAgent备份），相对路径认不准是哪儿`],
  ['d2', 'validateTargetDir·mkdir EPERM（含空格目录）', `这个目录写不进去：EPERM: operation not permitted, mkdir 'C:\\Program Files\\OwlAgent备份'`],
  ['d3', 'validateTargetDir·探针写盘 EROFS', `这个目录写不进去：EROFS: read-only file system, open '/mnt/backup/.backup-probe-1234'`],
  ['d4', 'validateTargetDir·网络盘 ENOENT', `这个目录写不进去：ENOENT: no such file or directory, mkdir '\\\\NAS\\备份'`],
  ['d5', '打包失败·目标包全路径', `EPERM: operation not permitted, open 'D:\\OwlAgent备份\\OwlAgent自动备份-20260908-0300.zip'`],
  ['d6', '仓库快照未完成·git 原文带路径', `仓库快照未完成：error: unable to write file /srv/owl/repo-20260908.bundle（数据包正常）`],
  ['d7', '外层 catch·EISDIR 带路径', `EISDIR: illegal operation on a directory, read '/var/lib/owlagent/backup-state.json'`],
  // —— f/g 组：第 4 轮复核**逐字给出**的六条 + 正文点名的冒号拼串，单反斜杠与双反斜杠两种写法都进语料
  //    （复核给的是单反斜杠形态；双反斜杠是同一形态的 UNC 写法，一并钉住，只加不换）。
  //    第 3 轮的 UNC/多段规则共用 `(?<![A-Za-z0-9:._\/-])` 这个前置排除，于是这些「紧贴前一个词」的
  //    路径**原文原样出接口**（真跑路由逐条实测过）——覆盖面比第 2 轮小，违铁律 0。
  ['f1', 'UNC·紧贴字母（单反斜杠）', `备份目录abc\\NAS\\owl\\x.zip`],
  ['f2', 'UNC·紧贴字母（单反斜杠·短）', `dir\\NAS\\share`],
  ['f3', 'UNC·紧贴数字（单反斜杠）', `3\\NAS\\share`],
  ['f4', 'UNC·紧贴点（单反斜杠）', `v1.\\NAS\\share`],
  ['f5', 'UNC·紧贴连字符（单反斜杠）', `-\\NAS\\share`],
  ['f6', 'UNC·紧贴下划线（单反斜杠）', `_\\NAS\\share`],
  ['f7', 'UNC·紧贴 ASCII 冒号（正文点名的拼串）', `目标目录:\\NAS\\备份`],
  ['g1', 'UNC·紧贴字母（双反斜杠）', `备份目录abc\\\\NAS\\owl\\x.zip`],
  ['g2', 'UNC·紧贴字母（双反斜杠·短）', `dir\\\\NAS\\share`],
  ['g3', 'UNC·紧贴数字（双反斜杠）', `3\\\\NAS\\share`],
  ['g4', 'UNC·紧贴点（双反斜杠）', `v1.\\\\NAS\\share`],
  ['g5', 'UNC·紧贴连字符（双反斜杠）', `-\\\\NAS\\share`],
  ['g6', 'UNC·紧贴下划线（双反斜杠）', `_\\\\NAS\\share`],
  ['g7', 'UNC·紧贴 ASCII 冒号（双反斜杠）', `目标目录:\\\\NAS\\备份`],
  // 对照：同样的路径**不**紧贴任何字符时，第 3 轮本来就替换得掉（证明 f/g 组红的是「紧贴」这件事）
  ['g8', '对照·前面是空白的 UNC', `EPERM: open \\\\NAS\\share`],
];

/** 对照组：**不含路径**的真实产出，一个字都不许被替换掉（脱敏不是「见 / 就砍」）。 */
const NEG_CORPUS: [string, string][] = [
  ['n1', `这是密钥/凭据类敏感文件，按安全红线不能写`], // path-guard.ts checkWrite 的原话
  ['n3', `这是系统目录/程序安装目录，按安全红线不能写`], // 同上
  ['n4', `这是 OwlAgent 产品自身目录，按安全红线不能写`], // 同上
  ['n5', `目标目录可用空间不足（需约 1.2GB，只剩 0.3GB）——请换个目录或先清理`], // backup-scheduler 磁盘预检
  ['n6', `请先填一个备份目录`], // validateTargetDir 空目录分支
  ['n7', `读/写权限不足，本轮没落成包`], // 单段那条规则如果不收紧门槛，这句会被拦腰替换
  ['n8', `打包用了 3/4 的可用空间，本轮没落成包`],
  ['n9', `ENOSPC: no space left on device, write`], // errno 不带路径的那种
  ['n10', `这个目录写不进去：EACCES: permission denied, mkdir '/'`], // 光秃秃的根：不含任何路径信息
];

/**
 * **已知会多替换**（这一轮真跑路由测出来的代价，写在这儿而不是藏起来）：
 * 中文后面跟「两段及以上」的斜杠词组，跟 `目录/srv/owl/backup.zip`（语料 c8，必须认出来）
 * 在形态上一模一样，判据分不开，于是人话也会被替换。
 * 这条**不是**这一轮引入的：第 2 轮的两段式 POSIX 判据同样会替换它。
 * 记在这里是为了「换了判据之后行为有没有变」这件事一直有账可对。
 */
const OVER_REDACT_CORPUS: [string, string][] = [
  ['o1', `这是本产品的账号/会话/凭据库文件，按安全红线不能写`], // path-guard.ts checkWrite 的原话，两段
];

/** 把一条 lastError 写进夹具、跑一次路由，返回回体。 */
async function withLastError(dir: string, lastError: string): Promise<Body> {
  fs.writeFileSync(path.join(dir, 'backup-settings.json'), JSON.stringify({ enabled: true, overdueDays: 7 }), 'utf8');
  const now = Date.now();
  fs.writeFileSync(path.join(dir, 'backup-state.json'), JSON.stringify({ lastAt: now, lastPackedAt: now, lastError }), 'utf8');
  return (await callHealth(ADMIN)).body as Body;
}

test('P4 /system/health 隐私闸（默认拒绝）：反例语料 45 条逐条真跑，回体里一条绝对路径都不许留', async () => {
  const env = withRoot();
  try {
    assert.equal(PATH_CORPUS.length, 45, '语料条数变了就改这句——别让这个数字自己漂了');
    // 先证明这份语料**真是反例**：每一条的原文都至少被一条探测器认出来（否则「回体干净」毫无意义），
    // 而且五条探测器**各自**都在语料里真命中过一次（少一条 firedBy 就少一个，当场红）。
    const firedBy = new Set<string>();
    for (const [tag, what, raw] of PATH_CORPUS) {
      const hits = LEAK_DETECTORS.filter(([re]) => re.test(raw));
      assert.ok(hits.length > 0, `语料 ${tag}（${what}）的原文一条探测器都认不出来——它根本不是反例`);
      for (const [, d] of hits) firedBy.add(d);
    }
    assert.equal(firedBy.size, LEAK_DETECTORS.length,
      `五条探测器每一条都得在语料里真命中过一次，实测只命中了：${[...firedBy].join('、')}`);
    for (const [tag, what, lastError] of PATH_CORPUS) {
      const body = await withLastError(env.dir, lastError);
      // 先确认「摊平回体」这一步真摊到了**值**（不是只摊到键名）——摊不到的话下面那句永远绿
      const flat = collectStrings(body);
      assert.ok(flat.length > 20, `回体摊平之后只有 ${flat.length} 个字符串，闸在空数组上空转`);
      assert.ok(flat.some((s) => s.includes('<路径已隐去>')),
        `摊平结果里必须有那条被替换过的读数——只摊到键名的话，这道闸等于没在看回体（实测 ${flat.length} 条）`);
      assertNoAbsolutePath(body, `语料 ${tag}（${what}）的回体里`);
      const backup = byId(body, 'backup')!;
      assert.ok(backup.reading.includes('<路径已隐去>'), `语料 ${tag}（${what}）的路径没被替换，实测读数：${backup.reading}`);
      // 一条路径只该被替换成**一个**标记。两个标记＝这条路径被两条规则接力吃掉了半截，
      // 说明四条规则的**先后顺序**排错了（长的必须先吃）。
      assert.equal((backup.reading.match(/<路径已隐去>/g) || []).length, 1,
        `语料 ${tag}（${what}）里只有一条路径，却出现了多个替换标记——规则顺序排错了。实测读数：${backup.reading}`);
    }
  } finally {
    env.restore();
  }
});

/**
 * 铁律 0 的**差集检查**：把第 2 轮那三条旧判据原样跑在这一轮的新语料上，逐条对「旧红新绿」。
 * 一条都不许有——有就是覆盖面变小了。
 * 反过来的「新红旧绿」是这一轮真正补上的射程，用例把它逐条列出来（数量必须 > 0，
 * 否则说明这一轮的语料根本没触到新加的那几条规则）。
 */
test('P4 /system/health 隐私闸·差集检查：旧三条判据在新语料上一条「旧红新绿」都没有', async () => {
  const env = withRoot();
  try {
    const oldOnly: string[] = [];
    const newOnly: string[] = [];
    for (const [tag, what, lastError] of PATH_CORPUS) {
      const body = await withLastError(env.dir, lastError);
      const strings = collectStrings(body);
      const hitOld = strings.some((s) => OLD_LEAK_DETECTORS.some(([re]) => re.test(s)));
      const hitNew = strings.some((s) => LEAK_DETECTORS.some(([re]) => re.test(s)));
      // 回体已经脱敏过了，所以两组探测器**都该不命中**；命中＝那条判据抓到了残渣。
      if (hitOld && !hitNew) oldOnly.push(`${tag}（${what}）`);
      if (hitNew && !hitOld) newOnly.push(`${tag}（${what}）`);
      assert.equal(hitNew, false, `语料 ${tag} 在新判据下仍有残渣`);
      assert.equal(hitOld, false, `语料 ${tag} 在旧判据下仍有残渣——旧闸抓得到、新闸放过了，覆盖面变小`);
    }
    assert.deepEqual(oldOnly, [], `旧闸能抓、新闸放过的语料：${oldOnly.join('、')}`);
    // 反向：脱敏**关掉**时（拿原文当回体），新判据必须比旧判据抓得多——证明这一轮确实加了射程。
    const gained = PATH_CORPUS.filter(([, , raw]) =>
      LEAK_DETECTORS.some(([re]) => re.test(raw)) && !OLD_LEAK_DETECTORS.some(([re]) => re.test(raw)));
    assert.ok(gained.length >= 3, `新判据比旧判据多抓的语料应至少 3 条（单段 / 正斜杠 UNC / 单反斜杠盘根），实测 ${gained.length} 条：${gained.map((g) => g[0]).join('、')}`);
    // 逐条点名：第 2 轮复核给的那三条绕过样本（以及另外两条单段挂载点），
    // **旧判据一条都认不出、新判据一条都不许放过**——这才是这一轮真补上的射程。
    for (const tag of ['e1', 'e2', 'e3', 'e4', 'e5', 'f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7']) {
      const raw = PATH_CORPUS.find((c) => c[0] === tag)![2];
      assert.ok(LEAK_DETECTORS.some(([re]) => re.test(raw)), `${tag} 的原文必须被新判据认出来：${raw}`);
      assert.ok(!OLD_LEAK_DETECTORS.some(([re]) => re.test(raw)), `${tag} 的原文旧判据本来就认不出（这才是新补的射程）：${raw}`);
    }
    // g 组（双反斜杠写法）反过来：**旧判据本来就认得**（`\\` 两个反斜杠），
    // 而第 3 轮的实现把它们放过了 ⇒ 那是覆盖面变小。这里钉住「新判据同样认得」。
    for (const tag of ['g1', 'g2', 'g3', 'g4', 'g5', 'g6', 'g7']) {
      const raw = PATH_CORPUS.find((c) => c[0] === tag)![2];
      assert.ok(OLD_LEAK_DETECTORS.some(([re]) => re.test(raw)), `${tag} 的原文旧判据本来就认得：${raw}`);
      assert.ok(LEAK_DETECTORS.some(([re]) => re.test(raw)), `${tag} 的原文新判据也必须认得（认不得就是覆盖面变小）：${raw}`);
    }
    const lost = PATH_CORPUS.filter(([, , raw]) =>
      OLD_LEAK_DETECTORS.some(([re]) => re.test(raw)) && !LEAK_DETECTORS.some(([re]) => re.test(raw)));
    assert.deepEqual(lost.map((l) => l[0]), [], `原文上「旧判据认得、新判据认不得」的语料：${lost.map((l) => l[0]).join('、')}`);
    assert.equal(newOnly.length, 0);
  } finally {
    env.restore();
  }
});

/**
 * 铁律 0 的另一半：脱敏**绝不能变成「见斜杠就砍」**。
 * 单段绝对路径这条规则的门槛（前面必须是行首或停止符）就是为它设的——
 * `读/写权限不足`、`3/4`、`密钥/凭据` 这些真实产出必须原样报出来。
 */
test('P4 /system/health 隐私闸·对照组：不含路径的真实产出一个字都不许被替换（脱敏≠见斜杠就砍）', async () => {
  const env = withRoot();
  try {
    for (const [tag, lastError] of NEG_CORPUS) {
      const body = await withLastError(env.dir, lastError);
      const backup = byId(body, 'backup')!;
      assert.ok(!backup.reading.includes('<路径已隐去>'), `对照组 ${tag} 不含路径，不该出现替换标记，实测读数：${backup.reading}`);
      assert.ok(backup.reading.includes(lastError.slice(0, 40)),
        `对照组 ${tag} 的原文要原样报出来，实测读数：${backup.reading}`);
    }
    // 已知会多替换的那一条：如实钉住**当前行为**（不是「应该这样」，是「今天就是这样」），
    // 判据日后一变，这条当场红，账对得上。
    for (const [tag, lastError] of OVER_REDACT_CORPUS) {
      const backup = byId(await withLastError(env.dir, lastError), 'backup')!;
      assert.ok(backup.reading.includes('<路径已隐去>'),
        `${tag} 是已知会多替换的一条：判据分不开它和 c8 那种真路径，今天它就是会被替换。实测读数：${backup.reading}`);
      assert.ok(backup.reading.includes(lastError.slice(0, 8)),
        `${tag} 前半截人话仍要留着（多替换≠整段吞掉），实测读数：${backup.reading}`);
    }
  } finally {
    env.restore();
  }
});

test('P4 /system/health 隐私闸：目标目录/文件名不出接口，但失败这件事仍报得出来（脱敏≠不说）', async () => {
  const env = withRoot();
  try {
    // 故意把「最会漏路径」的三样都摆上：网络盘目标目录、上次备份文件名、带完整路径的失败原文
    const target = path.join('\\\\NAS-P4', 'owl备份目录');
    fs.writeFileSync(path.join(env.dir, 'backup-settings.json'), JSON.stringify({ enabled: true, targetDir: target, overdueDays: 7 }), 'utf8');
    fs.writeFileSync(path.join(env.dir, 'backup-state.json'), JSON.stringify({
      lastAt: Date.now(),
      lastPackedAt: Date.now() - 86_400_000,
      lastFile: path.join(target, 'owlagent-2026-09-07.zip'),
      lastError: `ENOENT: no such file or directory, open 'C:\\Users\\OwlDemo\\.owlagent\\app\\backup.tmp'`,
    }), 'utf8');
    const res = await callHealth(ADMIN);
    const raw = JSON.stringify(res.body);
    assertNoAbsolutePath(res.body, "回体里");
    assert.ok(!raw.includes('NAS-P4'), '备份目标目录不许出现在回体里（面板要看目录走管理端的备份状态接口）');
    assert.ok(!raw.includes('owlagent-2026-09-07.zip'), '上次备份的文件名不许出现在回体里');
    // 能力没被砍：失败这件事仍然报得出来，只是原文经过路径脱敏
    const backup = byId(res.body as Body, 'backup')!;
    assert.ok(backup.reading.includes('ENOENT'), `失败原因仍要看得见（脱敏≠不说），实测读数：${backup.reading}`);
    assert.ok(backup.reading.includes('<路径已隐去>'), `路径必须被替换掉，实测读数：${backup.reading}`);
    // 反向自检：把语料换成一条**本来就不含路径**的错误文案 → 读数里既没有 <路径已隐去> 也照样报得出原文，
    // 证明上面那条绿不是「凡是错误文案都被整段吞掉」换来的。
    fs.writeFileSync(path.join(env.dir, 'backup-state.json'), JSON.stringify({
      lastAt: Date.now(), lastPackedAt: Date.now() - 86_400_000, lastError: '磁盘配额已满，本轮没落成包',
    }), 'utf8');
    const plain = byId((await callHealth(ADMIN)).body as Body, 'backup')!;
    assert.ok(plain.reading.includes('磁盘配额已满'), `不含路径的错误文案要原样报出来，实测：${plain.reading}`);
    assert.ok(!plain.reading.includes('<路径已隐去>'), `不含路径就不该出现替换标记，实测：${plain.reading}`);
  } finally {
    env.restore();
  }
});

/**
 * 必修 1 · 半写事故（文件在、0 字节）。
 * 2026-09-08 实测：backup-settings.json 写成 0 字节 → 本接口 verdict=pass、读数「已开启·0 天前落过包」，
 * 而同目录同时刻 `node scripts/startup-check.mjs --dry` 给的是 unverified——两份实现对同一事实给出相反结论。
 * 病因：core/safe-store.ts 的 readJsonSafe 对空文件是「留证 + 回退默认值、不抛」，
 * 而 backupFacts 的 readable:false 只在 catch 里落，于是 unverified 档在空文件这一真实故障态下不可达。
 * 顺带钉住必修 10：这是个**只读**接口，读一次不许往数据根丢留证件（原先每请求 2 个）。
 */
test('P4 /system/health 备份域四态：缺文件/空文件（半写事故）/坏文件/好文件分得开，且只读接口零副作用', async () => {
  const env = withRoot();
  try {
    const now = Date.now();
    const settings = path.join(env.dir, 'backup-settings.json');
    const state = path.join(env.dir, 'backup-state.json');
    const strays = (): string[] => fs.readdirSync(env.dir).filter((f) => f.includes('.empty-') || f.includes('.corrupt-'));

    // ① 好文件：pass（基准——证明后面几条红不是「这条路永远 unverified」）
    fs.writeFileSync(settings, JSON.stringify({ enabled: true, overdueDays: 7 }), 'utf8');
    fs.writeFileSync(state, JSON.stringify({ lastAt: now, lastPackedAt: now, lastError: '' }), 'utf8');
    assert.equal(byId((await callHealth(ADMIN)).body as Body, 'backup')!.verdict, 'pass');

    // ② 设置写成 0 字节 ⇒ unverified（绝不当成「已开启·刚落过包」）
    fs.writeFileSync(settings, '', 'utf8');
    let d = byId((await callHealth(ADMIN)).body as Body, 'backup')!;
    assert.equal(d.verdict, 'unverified', '半写事故绝不许判成健康');
    assert.ok(d.reading.includes('空文件'), `读数要说清是半写事故，实测：${d.reading}`);

    // ③ 状态写成 0 字节 ⇒ 同样 unverified（上一版这里落的是 soft「从没真落过包」，把事故读成了配置）
    fs.writeFileSync(settings, JSON.stringify({ enabled: true, overdueDays: 7 }), 'utf8');
    fs.writeFileSync(state, '', 'utf8');
    d = byId((await callHealth(ADMIN)).body as Body, 'backup')!;
    assert.equal(d.verdict, 'unverified');
    assert.ok(d.reading.includes('空文件'), `读数要说清是半写事故，实测：${d.reading}`);
    // 全空白（不只是 0 字节）同样算半写
    fs.writeFileSync(state, '   \n\t ', 'utf8');
    assert.equal(byId((await callHealth(ADMIN)).body as Body, 'backup')!.verdict, 'unverified');

    // ④ 坏 JSON ⇒ unverified，且读数说的是「读不懂」而不是「空文件」（两种事故分得开）
    fs.writeFileSync(state, '{这不是 json', 'utf8');
    d = byId((await callHealth(ADMIN)).body as Body, 'backup')!;
    assert.equal(d.verdict, 'unverified');
    assert.ok(d.reading.includes('读不懂'), `坏文件与空文件要分得开，实测：${d.reading}`);

    // ⑤ 两个文件都不在 ⇒ 那是「没配过」，按 backup-scheduler 的缺省口径算（2026-09-19 起关着 + 从没落过包 ⇒ soft），
    //    绝不跟「读不出」混为一谈——不然「还没配过备份」会被报成故障。
    fs.rmSync(settings, { force: true });
    fs.rmSync(state, { force: true });
    d = byId((await callHealth(ADMIN)).body as Body, 'backup')!;
    assert.equal(d.verdict, 'soft', '缺文件＝没配过，不是读不出');
    assert.ok(d.reading.includes('从没真落过包'), `实测：${d.reading}`);

    // ⑥ 只读接口零副作用：上面这些请求一个 .empty-/.corrupt- 留证件都不许留下
    assert.deepEqual(strays(), [], '这是只读接口，读一次不许往数据根丢留证件（原先备份设置半写时每请求丢 2 个）');
    // 再连打三次，仍然一个都不许多（副作用是累积的，一次调用看不出来）
    fs.writeFileSync(settings, '', 'utf8');
    for (let i = 0; i < 3; i += 1) await callHealth(ADMIN);
    assert.deepEqual(strays(), [], '连打三次也不许留下任何留证件');
  } finally {
    env.restore();
  }
});

test('P4 /system/health 备份域按事实判：上一轮没落成包＝hard，落成了包只是附带提示＝soft（改坏当场变色）', async () => {
  const env = withRoot();
  try {
    const now = Date.now();
    // ① 上一轮真跑失败：lastAt 更了、lastPackedAt 没更 ⇒ 没落成包 ⇒ hard
    fs.writeFileSync(path.join(env.dir, 'backup-settings.json'), JSON.stringify({ enabled: true, overdueDays: 7 }), 'utf8');
    fs.writeFileSync(path.join(env.dir, 'backup-state.json'), JSON.stringify({ lastAt: now, lastPackedAt: now - 3600_000, lastError: '磁盘写入失败' }), 'utf8');
    assert.equal(byId((await callHealth(ADMIN)).body as Body, 'backup')!.verdict, 'hard', '开着备份却没落成包＝机器自己坏了，判红');

    // ② 同一条错误文案，但 lastPackedAt === lastAt ⇒ 包落成了、只是附带的仓库快照没做完 ⇒ soft
    fs.writeFileSync(path.join(env.dir, 'backup-state.json'), JSON.stringify({ lastAt: now, lastPackedAt: now, lastError: '磁盘写入失败' }), 'utf8');
    assert.equal(byId((await callHealth(ADMIN)).body as Body, 'backup')!.verdict, 'soft', '包落成了就不判红（判据看事实，不看错误文案）');

    // ③ 没错、刚备过 ⇒ pass；把它改成 30 天前 ⇒ soft（超期）。同一把尺，两个方向都动得了
    fs.writeFileSync(path.join(env.dir, 'backup-state.json'), JSON.stringify({ lastAt: now, lastPackedAt: now, lastError: '' }), 'utf8');
    assert.equal(byId((await callHealth(ADMIN)).body as Body, 'backup')!.verdict, 'pass');
    fs.writeFileSync(path.join(env.dir, 'backup-state.json'), JSON.stringify({ lastAt: now, lastPackedAt: now - 30 * 86_400_000, lastError: '' }), 'utf8');
    assert.equal(byId((await callHealth(ADMIN)).body as Body, 'backup')!.verdict, 'soft', '超期是配置/口味类，软报不判红');
  } finally {
    env.restore();
  }
});

test('P4 /system/health 自启域走隔离旁路（不碰真机计划任务）：装上＝pass、没装＝unverified，绝不用绿色冒充', async () => {
  const env = withRoot();
  try {
    const before = byId((await callHealth(ADMIN)).body as Body, 'autostart')!;
    assert.equal(before.verdict, 'unverified', '没装计划任务＝未安装态，如实标未验（既不算绿也不判红）');

    fs.writeFileSync(path.join(env.dir, 'autostart-task.json'), JSON.stringify({ task: 'OwlAgentWatchdog' }), 'utf8');
    const after = byId((await callHealth(ADMIN)).body as Body, 'autostart')!;
    assert.equal(after.verdict, 'pass', '隔离旁路里任务在册＝过');
    assert.ok(after.reading.includes('在册'), `读数要说清事实，实测：${after.reading}`);
  } finally {
    env.restore();
  }
});

/**
 * 必修 8 · 自启域的跨平台口径。
 * 注册表里 supported 分支排在 registered 之前：classifyDomain('autostart', {registered:true, supported:false})
 * 判 unverified。而路由原先写死 `supported: process.platform === 'win32'`，
 * OWLAGENT_AUTOSTART_DRYRUN=1 也不改它 → 上面那条 `after.verdict === 'pass'` 在 Linux/macOS 上必红，
 * 可它放在 test/unit/ 而不是 test/windows/。同一件事 scripts/startup-check.mjs 写的是
 * `DRY ? true : win32`（隔离态认 supported）——两个消费方口径不一致。
 * 这条用例**真把 process.platform 改成 linux** 跑一遍，直接验路由侧已经与脚本逐字对齐。
 */
test('P4 /system/health 自启域跨平台：隔离验收态下把 platform 换成 linux，任务在册照样 pass（与启动链脚本同口径）', async () => {
  const env = withRoot();
  const savedPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  try {
    fs.writeFileSync(path.join(env.dir, 'autostart-task.json'), JSON.stringify({ task: 'OwlAgentWatchdog' }), 'utf8');
    // 先确认注册表那条分支确实存在（不然这条用例根本没在验什么）
    const { classifyDomain } = await import(new URL('../../../../scripts/health-domains.mjs', import.meta.url).href) as {
      classifyDomain: (id: string, fact: unknown) => string;
    };
    assert.equal(classifyDomain('autostart', { registered: true, supported: false }), 'unverified',
      'supported 分支排在 registered 之前——所以路由侧的 supported 取法是**能决定颜色**的');

    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    __resetDiskMonitorForTest();
    const d = byId((await callHealth(ADMIN)).body as Body, 'autostart')!;
    assert.equal(d.verdict, 'pass',
      `隔离验收态（OWLAGENT_AUTOSTART_DRYRUN=1）下路由必须跟 startup-check 一样把 supported 记成 true，实测 ${d.verdict}／读数「${d.reading}」`);

    // 反向自检：关掉隔离旁路，同一个 linux 平台上 supported 回落成 false ⇒ unverified。
    // 证明上面那条 pass 是「隔离态认 supported」换来的，不是「supported 恒 true」。
    delete process.env.OWLAGENT_AUTOSTART_DRYRUN;
    __resetHealthRegistryForTest();
    const off = byId((await callHealth(ADMIN)).body as Body, 'autostart')!;
    assert.equal(off.verdict, 'unverified', '非隔离态的非 Windows 上，计划任务形态不适用＝未验');
  } finally {
    Object.defineProperty(process, 'platform', savedPlatform);
    env.restore();
  }
});

/**
 * 必修 7 · 探针这一行。
 * 本请求就是后端自己应答的＝同进程自证，按本卡自己立的口径（没验到就落 unverified）它只能是 unverified。
 * 上一版写死 {status:200}，verdict 恒 pass——面板上永远有一行绿的「后端探针」，
 * 而 `assert.ok(['pass','soft','hard','unverified'].includes(d.verdict))` 对它永真＝写了也白写。
 */
test('P4 /system/health 探针域：同进程自证不算探活，恒落 unverified（读数如实说明谁在应答）', async () => {
  const env = withRoot();
  try {
    const d = byId((await callHealth(ADMIN)).body as Body, 'probe')!;
    assert.equal(d.verdict, 'unverified', '同进程自证不是独立探活——绝不摆一行永远绿的「后端探针」');
    assert.ok(d.reading.includes('同进程自证'), `读数要说清谁在应答，实测：${d.reading}`);
    // 分辨力自检：注册表那条判据本身是活的——真给一个 200 它会判 pass，给 500 判 hard。
    // 所以上面那条 unverified 是**路由没交出状态码**换来的，不是判据坏了。
    const { classifyDomain } = await import(new URL('../../../../scripts/health-domains.mjs', import.meta.url).href) as {
      classifyDomain: (id: string, fact: unknown) => string;
    };
    assert.equal(classifyDomain('probe', { status: 200 }), 'pass');
    assert.equal(classifyDomain('probe', { status: 500 }), 'hard');
    assert.equal(classifyDomain('probe', { status: null, selfEvidence: true }), 'unverified');
  } finally {
    env.restore();
  }
});

/**
 * 必修 3 · 注册表加载不上这条分支（打包版漏拷 scripts/health-domains.mjs 的真实形态）。
 * 2026-09-08 实测：把程序根指到一个空目录 → 回体是
 *   {"ok":true,"registry":{"ok":false,"error":"读不到健康域注册表（C:\…\scripts\health-domains.mjs）：
 *    Cannot find module … imported from D:\…\system-routes.ts"},"domains":[]}
 * ——两条完整绝对路径进了回体，而且 ok 还是 true（调用方读到的是「问过了、没毛病」）。
 * 这条分支**上一轮一个用例都没走到**。
 */
test('P4 /system/health 注册表加载不上：ok 置 false、域表为空、错误里只留相对路径（绝对路径一个字都不许出）', async () => {
  const env = withRoot();
  const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-emptyhome-'));
  const savedHome = process.env.OWLAGENT_HOME;
  try {
    process.env.OWLAGENT_HOME = emptyHome; // 程序根指到一个没有 scripts 的目录
    __resetHealthRegistryForTest();
    const res = await callHealth(ADMIN);
    const body = res.body as Body;
    assert.equal(res.statusCode, 200, '注册表读不到也不许把接口打崩');
    assert.equal(body.ok, false, '一张空表配 ok:true ＝ 拿「没毛病」冒充「没验到」');
    assert.equal(body.registry.ok, false);
    assert.equal(body.domains.length, 0);
    assert.ok(String(body.registry.error).includes('scripts/health-domains.mjs'),
      `错误里要说清是哪个文件（相对路径），实测：${body.registry.error}`);
    assertNoAbsolutePath(res.body, "注册表加载失败的回体里");
    assert.ok(String(body.registry.error).includes('<路径已隐去>'),
      `异常原文里的绝对路径必须被替换掉，实测：${body.registry.error}`);

    // 反向自检：把程序根还回去 → 六域回来、ok 变 true。证明上面那条 false 是「注册表真读不到」换来的。
    if (savedHome === undefined) delete process.env.OWLAGENT_HOME; else process.env.OWLAGENT_HOME = savedHome;
    __resetHealthRegistryForTest();
    const good = (await callHealth(ADMIN)).body as Body;
    assert.equal(good.ok, true);
    assert.equal(good.registry.ok, true);
    assert.equal(good.domains.length, 6);
  } finally {
    if (savedHome === undefined) delete process.env.OWLAGENT_HOME; else process.env.OWLAGENT_HOME = savedHome;
    fs.rmSync(emptyHome, { recursive: true, force: true });
    env.restore();
  }
});

test('P4 /system/health 监督器与心跳：锁不在＝unverified（没部署≠失联）；pid 活但心跳停了 8074 秒＝hard', async () => {
  const env = withRoot();
  const sleeper = spawnSleeper();
  try {
    const none = (await callHealth(ADMIN)).body as Body;
    assert.equal(byId(none, 'supervisor')!.verdict, 'unverified', '没有 supervisor.lock ＝ 没部署监督器，绝不当失联去吓人');
    assert.equal(byId(none, 'heartbeat')!.verdict, 'unverified');

    // 2026-09-07 真机事故的原始形状：pid 真活着（陪跑子进程），心跳停了 134 分钟
    fs.writeFileSync(path.join(env.dir, 'supervisor.lock'),
      JSON.stringify({ pid: sleeper.pid, startedAt: 1, heartbeatAt: Date.now() - 8_074_000 }), 'utf8');
    const stale = (await callHealth(ADMIN)).body as Body;
    assert.equal(byId(stale, 'supervisor')!.verdict, 'hard', 'PID 活着不等于持锁者还在服务——这正是那次卡两个多小时的真凶');
    assert.equal(byId(stale, 'heartbeat')!.verdict, 'hard');
    assert.ok(byId(stale, 'heartbeat')!.reading.includes('8074s 前'), `心跳这一行要如实报秒数，实测：${byId(stale, 'heartbeat')!.reading}`);

    // 同一个活 pid、只把心跳改成刚写过 ⇒ 两项都绿：证明上面那条红是**心跳**判出来的，不是别的原因
    fs.writeFileSync(path.join(env.dir, 'supervisor.lock'),
      JSON.stringify({ pid: sleeper.pid, startedAt: 1, heartbeatAt: Date.now() }), 'utf8');
    const fresh = (await callHealth(ADMIN)).body as Body;
    assert.equal(byId(fresh, 'supervisor')!.verdict, 'pass');
    assert.equal(byId(fresh, 'heartbeat')!.verdict, 'pass');

    // pid 换成一个不存在的号 ⇒ 监督器那一行又红（另一条独立的判据也真在起作用）
    fs.writeFileSync(path.join(env.dir, 'supervisor.lock'),
      JSON.stringify({ pid: 99999999, startedAt: 1, heartbeatAt: Date.now() }), 'utf8');
    const deadPid = (await callHealth(ADMIN)).body as Body;
    assert.equal(byId(deadPid, 'supervisor')!.verdict, 'hard');
    // 必修 6：**同一份锁**，心跳是刚写过的 ⇒ 心跳那一行必须判 pass。
    // 上一版这里判 hard，读数却是「0s 前」——面板上会出现「监督器 hard」「锁心跳 hard · 0s 前」两行
    // 说同一件事，其中一行的判定跟自己的读数打架。两行各报各的事实：
    //   · 「持锁者在不在」只在 supervisor 那一行报（这里照旧红）；
    //   · 「心跳新不新鲜」只在 heartbeat 那一行报（这里是新鲜的，就得是绿）。
    const hb = byId(deadPid, 'heartbeat')!;
    assert.equal(hb.verdict, 'pass', 'pid 死没死是隔壁那一行的事——心跳刚写过就不许判红');
    assert.ok(/^0s 前$/.test(hb.reading), `心跳读数要如实报秒数，实测：${hb.reading}`);
    // 反向自检：同一个死 pid，只把心跳推到 61 秒前 ⇒ 心跳这一行才红。
    // 证明上面那条 pass 不是「心跳这一行永远绿」。
    fs.writeFileSync(path.join(env.dir, 'supervisor.lock'),
      JSON.stringify({ pid: 99999999, startedAt: 1, heartbeatAt: Date.now() - 61_000 }), 'utf8');
    const staleHb = (await callHealth(ADMIN)).body as Body;
    assert.equal(byId(staleHb, 'heartbeat')!.verdict, 'hard');
    assert.equal(byId(staleHb, 'supervisor')!.verdict, 'hard');
  } finally {
    sleeper.kill();
    env.restore();
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// 必修 4 · 上一轮「关掉它三份门禁照样全绿」的分支，逐条补真跑用例（2026-09-08 第 3 轮返工）
// ═══════════════════════════════════════════════════════════════════════════

/** 造一个假的程序根（<tmp>/scripts/health-domains.mjs），内容自己给，返回还原函数。 */
function withFakeRegistry(source: string): { restore: () => void } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-fakereg-'));
  fs.mkdirSync(path.join(home, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(home, 'scripts', 'health-domains.mjs'), source, 'utf8');
  const saved = process.env.OWLAGENT_HOME;
  process.env.OWLAGENT_HOME = home;
  __resetHealthRegistryForTest();
  return {
    restore: () => {
      if (saved === undefined) delete process.env.OWLAGENT_HOME; else process.env.OWLAGENT_HOME = saved;
      __resetHealthRegistryForTest();
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

/**
 * 必修 4-2 · `registryOk` 里的 `&& domains.length > 0`。
 * 上一轮唯一的夹具是「注册表压根加载不上」（reg.error 非空），于是「表加载成功、但是**空表**」
 * 这条路没人走过——把 `&& domains.length > 0` 删掉，三份门禁 44/44 全绿。
 * 真机形态：注册表文件在、能 import、导出的 HEALTH_DOMAINS 是个空数组（被裁过 / 改坏了）。
 * 一张空表配 ok:true，调用方读到的就是「问过了、没毛病」。
 */
test('P4 /system/health 注册表加载成功但是空表：ok 必须是 false（一张空表配 ok:true ＝ 拿没毛病冒充没验到）', async () => {
  const env = withRoot();
  const reg = withFakeRegistry([
    'export const HEALTH_DOMAINS = [];',
    'export function classifyDomain() { return "pass"; }',
    'export function lockVerdict() { return { take: false, why: "夹具" }; }',
  ].join('\n'));
  try {
    const body = (await callHealth(ADMIN)).body as Body;
    assert.equal(body.domains.length, 0, '夹具就是要给一张空表');
    assert.equal(body.registry.ok, false, '空表＝这一整块读数没验到');
    assert.equal(body.ok, false, '空表配 ok:true 就是假绿');
    assert.ok(String(body.registry.error).includes('一个域都没有'), `原因要说清，实测：${body.registry.error}`);
    assertNoAbsolutePath(body, '空表回体里');
  } finally {
    reg.restore();
    env.restore();
  }
});

/**
 * 必修 4-3 · `loadHealthRegistry` 的「形状不对」分支（HEALTH_DOMAINS 不是数组 / classifyDomain 不是函数）。
 * 上一轮一个用例都没走到。真机形态：注册表被裁成半截、或换了导出名。
 */
test('P4 /system/health 注册表形状不对：如实报「形状不对」，ok 置 false、错误里只留相对路径', async () => {
  const env = withRoot();
  try {
    for (const [what, source] of [
      ['HEALTH_DOMAINS 不是数组', 'export const HEALTH_DOMAINS = "不是数组";\nexport function classifyDomain() { return "pass"; }'],
      ['压根没导出 HEALTH_DOMAINS', 'export function classifyDomain() { return "pass"; }'],
      ['classifyDomain 不是函数', 'export const HEALTH_DOMAINS = [];\nexport const classifyDomain = 42;'],
    ] as [string, string][]) {
      const reg = withFakeRegistry(source);
      try {
        const body = (await callHealth(ADMIN)).body as Body;
        assert.equal(body.ok, false, `${what}：ok 必须是 false`);
        assert.equal(body.registry.ok, false);
        assert.equal(body.domains.length, 0);
        assert.ok(String(body.registry.error).includes('形状不对'),
          `${what}：要报「形状不对」而不是别的原因，实测：${body.registry.error}`);
        assert.ok(String(body.registry.error).includes('scripts/health-domains.mjs'), `${what}：要说清是哪个文件`);
        assertNoAbsolutePath(body, `${what} 的回体里`);
      } finally {
        reg.restore();
      }
    }
  } finally {
    env.restore();
  }
});

/**
 * 必修 4-7 · `lockTakeover` 的 `if (!reg.lockVerdict) return null`。
 * 上一轮把它改成 `return false` → 44/44 全绿。真机形态：注册表转出的 lockVerdict 丢了
 * （scripts/supervisor-policy.mjs 没跟着拷过去，打包版最容易发生）。
 * 夹具的 classifyDomain 把 takeover 原样折成判定，好让「到底传进去的是 null 还是 false」看得见。
 */
test('P4 /system/health 判据模块没转出 lockVerdict：takeover 落 null＝没判成，绝不默认成「在服务」', async () => {
  const env = withRoot();
  const reg = withFakeRegistry([
    '// 刻意不导出 lockVerdict —— 这正是 lockTakeover 那条 `if (!reg.lockVerdict) return null` 的现场',
    'export const HEALTH_DOMAINS = [{ id: "supervisor", label: "监督器单例锁", segment: "chain", source: "夹具", why: "夹具：把 takeover 原样折成判定" }];',
    'export function classifyDomain(id, fact) {',
    '  if (id !== "supervisor") return "unverified";',
    '  if (!fact || typeof fact !== "object") return "unverified";',
    '  return fact.takeover === null ? "unverified" : "pass";',
    '}',
  ].join('\n'));
  try {
    // 摆一把「pid 活着、心跳刚写过」的锁：真有 lockVerdict 的话 takeover 会是 false（→ 夹具判 pass）
    fs.writeFileSync(path.join(env.dir, 'supervisor.lock'),
      JSON.stringify({ pid: process.pid, startedAt: 1, heartbeatAt: Date.now() }), 'utf8');
    const body = (await callHealth(ADMIN)).body as Body;
    assert.equal(body.registry.ok, true, `夹具注册表要加载得上（实测 ${JSON.stringify(body.registry)}）`);
    const sup = byId(body, 'supervisor')!;
    assert.equal(sup.verdict, 'unverified',
      `没有 lockVerdict 就是没判成——takeover 必须是 null（实测 ${sup.verdict}，读数「${sup.reading}」）`);
  } finally {
    reg.restore();
    env.restore();
  }
});

/**
 * 必修 4-4 / 4-5 · backupFacts / diskFacts 的 **catch**。
 * 上一轮把它们分别改成 `readable:true, overdue:false` 与 `known:true, tier:'ok'` → 44/44 全绿，
 * 也就是「坏了 → 报健康」这条路当时完全没人管。
 * 两个函数这一轮把依赖做成了可注入参数（默认仍是真的 backupStatus / diskSnapshot，生产路径没变），
 * 夹具直接让依赖抛错，把 catch 真跑一遍，再把结果交给注册表判——必须落 unverified。
 */
test('P4 /system/health 读数采集炸了 → 落 unverified（坏了绝不报健康），且原因经过路径脱敏', async () => {
  const env = withRoot();
  try {
    const { classifyDomain } = await import(new URL('../../../../scripts/health-domains.mjs', import.meta.url).href) as {
      classifyDomain: (id: string, fact: unknown) => string;
    };
    // ① 备份：backupStatus 抛错（真机形态：settings 里塞了非字符串 targetDir，path.* 当场 TypeError）
    fs.writeFileSync(path.join(env.dir, 'backup-settings.json'), JSON.stringify({ enabled: true, overdueDays: 7 }), 'utf8');
    const now = Date.now();
    fs.writeFileSync(path.join(env.dir, 'backup-state.json'), JSON.stringify({ lastAt: now, lastPackedAt: now, lastError: '' }), 'utf8');
    const boom = backupFacts(env.dir, () => {
      throw new Error(`EISDIR: illegal operation on a directory, read '/var/lib/owl/backup-settings.json'`);
    });
    assert.equal(boom.readable, false, '读备份状态炸了＝没读到，绝不 readable:true');
    assert.equal(classifyDomain('backup', boom), 'unverified', '炸了必须落未验，绝不落 pass/soft');
    assert.ok(String(boom.reason).includes('<路径已隐去>'), `异常原文里的路径要脱敏，实测：${String(boom.reason)}`);
    assert.ok(String(boom.reason).includes('EISDIR'), `失败原因仍要看得见，实测：${String(boom.reason)}`);
    // 反向自检：同一个函数、真的 backupStatus → pass。证明上面那条 unverified 是 catch 换来的
    assert.equal(classifyDomain('backup', backupFacts(env.dir)), 'pass');

    // ② 磁盘：diskSnapshot 抛错（真机形态：网络盘 / 容器挂载 / 老内核）
    const bad = diskFacts(() => { throw new Error(`statfs 失败：EACCES, statfs '/mnt/nas/owl'`); });
    assert.equal(bad.known, false, '探磁盘炸了＝不知道，绝不 known:true');
    assert.equal(bad.tier, null);
    assert.equal(classifyDomain('disk', bad), 'unverified');
    assert.ok(String(bad.reason).includes('<路径已隐去>'), `异常原文里的路径要脱敏，实测：${String(bad.reason)}`);
    // 反向自检：真的 diskSnapshot 采得到档位（证明上面那条 unverified 不是「这条路永远未验」）
    const okDisk = diskFacts();
    assert.equal(okDisk.known, true, '开发机上真的 diskSnapshot 应该采得到——采不到的话这条反证就没意义了');
    assert.notEqual(classifyDomain('disk', okDisk), 'unverified');
  } finally {
    env.restore();
  }
});

/**
 * 必修 4-6 · `jsonFileState` 的**非 ENOENT** 分支（读文件报了别的错 ⇒ 'bad'）。
 * 上一轮把它改成 'miss' → 44/44 全绿。真机形态：备份状态文件的位置被一个**同名目录**占了
 * （安全软件 / 同步盘干的），readFileSync 抛 EISDIR。
 * 「读不出来」必须落 unverified 且读数说「读不懂」——折成 'miss'（还没配过）就是把事故读成了配置。
 */
test('P4 /system/health 备份状态文件的位置被同名目录占了：落 unverified 且读数说「读不懂」，不是「还没配过」', async () => {
  const env = withRoot();
  try {
    fs.writeFileSync(path.join(env.dir, 'backup-settings.json'), JSON.stringify({ enabled: true, overdueDays: 7 }), 'utf8');
    fs.mkdirSync(path.join(env.dir, 'backup-state.json'), { recursive: true }); // ← 同名目录
    const d = byId((await callHealth(ADMIN)).body as Body, 'backup')!;
    assert.equal(d.verdict, 'unverified', '读不出来绝不当成健康，也绝不当成「还没配过」');
    assert.ok(d.reading.includes('读不懂'), `要说清是「读不懂」而不是「还没配过」，实测：${d.reading}`);
    assert.ok(!d.reading.includes('从没真落过包'), `「还没配过」的说法绝不许出现在这条路上，实测：${d.reading}`);
    // 反向自检：把目录换成一份好文件 → 回 pass。证明上面那条不是「这条路永远 unverified」
    fs.rmSync(path.join(env.dir, 'backup-state.json'), { recursive: true, force: true });
    const now = Date.now();
    fs.writeFileSync(path.join(env.dir, 'backup-state.json'), JSON.stringify({ lastAt: now, lastPackedAt: now, lastError: '' }), 'utf8');
    assert.equal(byId((await callHealth(ADMIN)).body as Body, 'backup')!.verdict, 'pass');
  } finally {
    env.restore();
  }
});

/**
 * 必修 4-1 · `taskStateAsync` 里的 `resolve(null)`（5 秒超时被掐断 ⇒ 没查成）。
 * 上一轮把它改成 `resolve(false)`（＝「查了，没有」）→ 44/44 全绿：
 * 「超时 → 未验、绝不冒充『没装』」这句回执当时只靠读代码，没有任何行为证据。
 * 这一轮 schtasks 的子进程调用做成了可注入接缝，三种回调形态逐个真跑。
 */
test('P4 /system/health 查计划任务超时被掐断 → unverified 且读数说「5 秒内没回」；非零退出才是「查不到」', async () => {
  const env = withRoot();
  const savedPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  try {
    delete process.env.OWLAGENT_AUTOSTART_DRYRUN; // 关掉隔离旁路，真走 schtasks 那条路
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    __resetHealthRegistryForTest();

    /** [这次让 execFile 回调收到什么, 期望判定, 读数里必须有的字样] */
    const table: [string, unknown, string, string][] = [
      ['超时被掐断（killed）', Object.assign(new Error('spawn timeout'), { killed: true }), 'unverified', '5 秒内没回'],
      ['被信号杀掉', Object.assign(new Error('killed'), { signal: 'SIGTERM' }), 'unverified', '5 秒内没回'],
      ['ETIMEDOUT', Object.assign(new Error('etimedout'), { code: 'ETIMEDOUT' }), 'unverified', '5 秒内没回'],
      ['非零退出（查不到这个任务）', Object.assign(new Error('ERROR: 找不到指定的任务'), { code: 1 }), 'unverified', '未安装态'],
      ['退 0（任务在册）', null, 'pass', '在册'],
    ];
    for (const [what, err, wantVerdict, wantReading] of table) {
      __setSchtasksExecForTest((_cmd, _args, _opts, cb) => { setImmediate(() => cb(err)); });
      const d = byId((await callHealth(ADMIN)).body as Body, 'autostart')!;
      assert.equal(d.verdict, wantVerdict, `${what} 应判 ${wantVerdict}，实测 ${d.verdict}／读数「${d.reading}」`);
      assert.ok(d.reading.includes(wantReading), `${what} 的读数里要有「${wantReading}」，实测：${d.reading}`);
    }
    // 「没查成」与「查了没有」必须是**两条不同的读数**——不然面板上分不出「查询卡住」和「真没装」
    __setSchtasksExecForTest((_c, _a, _o, cb) => { setImmediate(() => cb(Object.assign(new Error('t'), { killed: true }))); });
    const timedOut = byId((await callHealth(ADMIN)).body as Body, 'autostart')!.reading;
    __setSchtasksExecForTest((_c, _a, _o, cb) => { setImmediate(() => cb(Object.assign(new Error('x'), { code: 1 }))); });
    const notFound = byId((await callHealth(ADMIN)).body as Body, 'autostart')!.reading;
    assert.notEqual(timedOut, notFound, '「没查成」和「查了没有」的读数不许长一样');
  } finally {
    __setSchtasksExecForTest(null);
    Object.defineProperty(process, 'platform', savedPlatform);
    env.restore();
  }
});

/**
 * 第 4 轮变异清点补的三处零覆盖（都在 autostart 那一行，实测「条件恒 true」原先三份门禁全绿）：
 *   · `supported: isDryRun() ? true : process.platform === 'win32'`（system-routes.ts:650）——
 *     夹具一直在 Windows 上跑、或开着隔离旁路，于是 then/else 两侧取值相同，恒 true 看不出来；
 *   · `${isDryRun() ? '（隔离验收态：读 autostart-task.json）' : ''}`（:664）——
 *     原先那条只断言读数里**含**「在册」，多出来的括号后缀照样含；
 *   · `process.platform === 'win32' ? '查不到…（未安装态）' : '这台不是 Windows…'`（:665）——
 *     同上，只在 win32 夹具上跑过。
 * 这里把这三支各配一个能分辨的样本。2026-12-23 起 macOS / Linux 有自己的开机自启，
 * 面板说的是自启开没开，不能说「未安装态」（那会让运维去装一个只有 Windows 才有的计划任务）。
 */
test('P4 /system/health 自启域：Linux 没开自启＝未验，不提 Windows 的计划任务；隔离旁路的后缀只在旁路开着时出现', async () => {
  const env = withRoot();
  const savedPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  try {
    // ① Linux + 关掉隔离旁路：没开自启 ⇒ 未验；读数说的是开机自启本身，不许冒出 Windows 才有的计划任务
    delete process.env.OWLAGENT_AUTOSTART_DRYRUN;
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    __resetHealthRegistryForTest();
    // 就算 schtasks 那条接缝报「任务在册」，非 Windows 也不许据此判 pass
    __setSchtasksExecForTest((_c, _a, _o, cb) => { setImmediate(() => cb(null)); });
    const nonWin = byId((await callHealth(ADMIN)).body as Body, 'autostart')!;
    assert.equal(nonWin.verdict, 'unverified', `Linux 上没开自启＝未验，实测 ${nonWin.verdict}／读数「${nonWin.reading}」`);
    assert.equal(nonWin.reading, '开机自启没有开启', `实测：${nonWin.reading}`);

    // ② Windows + 关掉隔离旁路 + 任务在册：读数**一个字的后缀都不许多**
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const winReal = byId((await callHealth(ADMIN)).body as Body, 'autostart')!;
    assert.equal(winReal.verdict, 'pass');
    assert.ok(!winReal.reading.includes('隔离验收态'),
      `旁路没开就不许写「隔离验收态」（那是在告诉运维这台读的是假数据），实测：${winReal.reading}`);
    assert.ok(winReal.reading.endsWith('在册'), `实测读数：${winReal.reading}`);

    // ③ 开着隔离旁路 + 摆上 autostart-task.json：读数必须**如实注明**这次读的是旁路文件
    process.env.OWLAGENT_AUTOSTART_DRYRUN = '1';
    fs.writeFileSync(path.join(env.dir, 'autostart-task.json'), JSON.stringify({ task: 'x' }), 'utf8');
    const dry = byId((await callHealth(ADMIN)).body as Body, 'autostart')!;
    assert.equal(dry.verdict, 'pass');
    assert.ok(dry.reading.includes('（隔离验收态：读 autostart-task.json）'),
      `旁路开着就必须注明读的是旁路文件，实测：${dry.reading}`);
  } finally {
    __setSchtasksExecForTest(null);
    Object.defineProperty(process, 'platform', savedPlatform);
    env.restore();
  }
});

/**
 * 第 4 轮变异清点补的另一处零覆盖：`const err = String(s.lastError || '')`（system-routes.ts:269）。
 * 把 `|| ''` 摘掉 → 状态文件里**没写 lastError** 时 err 变成字符串 `"undefined"`（真值），
 * 于是面板会凭空多出一句「上轮落成了包但有附带提示：undefined」。
 * 启动链脚本那边早有这条样本（startup-check.test.ts 的「没有 lastError 时一个字都不许多」），
 * 路由这一侧原先没有——同一件事两个消费方，只钉了一半。
 */
test('P4 /system/health 备份域：状态文件没写 lastError 时，读数一个字都不许多（别把 undefined 印成附带提示）', async () => {
  const env = withRoot();
  try {
    const now = Date.now();
    fs.writeFileSync(path.join(env.dir, 'backup-settings.json'), JSON.stringify({ enabled: true, overdueDays: 7 }), 'utf8');
    fs.writeFileSync(path.join(env.dir, 'backup-state.json'), JSON.stringify({ lastAt: now, lastPackedAt: now }), 'utf8');
    const d = byId((await callHealth(ADMIN)).body as Body, 'backup')!;
    assert.equal(d.verdict, 'pass');
    assert.equal(d.reading, '已开启·0 天前落过包·超期线 7 天', `没有 lastError 就不许出现「上轮…」，实测：${d.reading}`);
    // 半写/被别的写手改坏的状态文件里，lastError 可能是 null／数字 0／false——
    // readBackupState 的 `{...EMPTY_STATE, ...json}` 会让这些值**盖掉**默认的空串，
    // 于是 `String(s.lastError || '')` 里那个 `|| ''` 是真在干活：摘掉它，面板上会凭空多出
    // 「上轮落成了包但有附带提示：null」这种话。三种非字符串取值各钉一条。
    for (const junk of [null, 0, false] as unknown[]) {
      fs.writeFileSync(path.join(env.dir, 'backup-state.json'), JSON.stringify({ lastAt: now, lastPackedAt: now, lastError: junk }), 'utf8');
      const j = byId((await callHealth(ADMIN)).body as Body, 'backup')!;
      assert.equal(j.reading, '已开启·0 天前落过包·超期线 7 天',
        `lastError=${JSON.stringify(junk)} 不是「有错」，读数一个字都不许多，实测：${j.reading}`);
    }
    // 反向：真写了 lastError 才该多出那一段（证明上面那条不是「永远不报」）
    fs.writeFileSync(path.join(env.dir, 'backup-state.json'), JSON.stringify({ lastAt: now, lastPackedAt: now, lastError: '仓库快照未完成' }), 'utf8');
    const withErr = byId((await callHealth(ADMIN)).body as Body, 'backup')!;
    assert.equal(withErr.reading, '已开启·0 天前落过包·超期线 7 天·上轮落成了包但有附带提示：仓库快照未完成');
  } finally {
    env.restore();
  }
});

/**
 * 必修 3 的另一半 · 回体的**顶层键**也要过一遍白名单。
 * 2026-09-08 复核实测：把 `memTier:'ok'` 加进 res.json 的顶层 → 三份门禁 44/44 全绿。
 * 闸当时只审 domains[].id；而 startup-check 那行 JSON 的顶层键是有 auditCheckKeys 管的，两边不对称。
 */
test('P4 /system/health 默认拒绝·回体顶层键：白名单之外的键一律当场红（memTier 那条真实绕过样本）', async () => {
  const env = withRoot();
  try {
    const { auditResponseKeys, auditEntryKeys, DOMAIN_ENTRY_KEYS, REGISTRY_KEYS, REGISTRY_OPTIONAL_KEYS } = await import(
      new URL('../../../../scripts/health-domains.mjs', import.meta.url).href
    ) as {
      auditResponseKeys: (keys: string[]) => { unknown: string[]; missing: string[] };
      auditEntryKeys: (e: unknown, req: readonly string[], opt?: readonly string[]) => { unknown: string[]; missing: string[] };
      DOMAIN_ENTRY_KEYS: readonly string[]; REGISTRY_KEYS: readonly string[]; REGISTRY_OPTIONAL_KEYS: readonly string[];
    };
    const raw = (await callHealth(ADMIN)).body as Record<string, unknown>;
    const keys = Object.keys(raw);
    const audit = auditResponseKeys(keys);
    assert.deepEqual(audit.unknown, [], `回体顶层出现了没登记的键：${audit.unknown.join('、')}——新加读数必须先在注册表表态`);
    assert.deepEqual(audit.missing, [], `回体顶层少了登记过的键：${audit.missing.join('、')}`);
    // 反向自检：把那条真实绕过样本原样塞进去 → 闸必须捞出来
    assert.deepEqual(auditResponseKeys([...keys, 'memTier']).unknown, ['memTier']);

    // ★ 必修 2（第 4 轮）· 只审顶层是不够的：复核把同一条样本往**下一层**挪，两处全穿——
    //   `memTier:'ok'` 加进 `domains.map(d => ({…}))` 每一项、加进 `registry:{ok,count}` 子对象，
    //   都是三份门禁 59/59 全绿。现在这两层各自做**双向**键集比对。
    const domains = raw.domains as Record<string, unknown>[];
    assert.ok(domains.length === 6, `这条用例要六个域都在，实测 ${domains.length} 个`);
    assert.deepEqual(auditEntryKeys(domains, DOMAIN_ENTRY_KEYS), { unknown: [], missing: [] },
      `domains[] 每一项只准 ${DOMAIN_ENTRY_KEYS.join('/')}：${JSON.stringify(domains[0])}`);
    assert.deepEqual(auditEntryKeys([raw.registry], REGISTRY_KEYS, REGISTRY_OPTIONAL_KEYS), { unknown: [], missing: [] },
      `registry 子对象的键集不对：${JSON.stringify(raw.registry)}`);
    // 反向自检①：注入进**每一项** → 当场红
    assert.deepEqual(auditEntryKeys(domains.map((d) => ({ ...d, memTier: 'ok' })), DOMAIN_ENTRY_KEYS).unknown, ['memTier']);
    // 反向自检②：注入进 registry 子对象 → 当场红
    assert.deepEqual(auditEntryKeys([{ ...(raw.registry as object), memTier: 'ok' }], REGISTRY_KEYS, REGISTRY_OPTIONAL_KEYS).unknown, ['memTier']);
    // 反向自检③：摘掉面板行里「为什么这么判」那一栏 → missing 捞得出来
    assert.deepEqual(auditEntryKeys(domains.map(({ why: _w, ...rest }) => rest), DOMAIN_ENTRY_KEYS).missing, ['why']);
  } finally {
    env.restore();
  }
});

/**
 * 必修 4-1（第 4 轮）· `diskReading` 里那条 `if (f.known !== true) return '本机取不到磁盘余量…'`。
 * 复核实测把它关成 `if (false)` → 三份门禁 59/59 全绿：路由这条路上开发机的盘永远采得到，
 * 「探不到时面板说什么」当时没有任何行为证据。现在拿 __setDiskSnapshotForTest 这个接缝
 * 喂一份 `known:false` 的快照，把那条路真跑一遍。
 *
 * 必修 4-2 · 最紧张那块盘的挑选方向（`if (!worst || s.freeBytes < worst.freeBytes)`）。
 * 复核实测把 `<` 改成 `>` → 59/59 全绿：面板会拿**最宽裕**那块盘的数字冒充最紧张那块。
 * 这里摆两根盘（一满一空），断言读数报的是**满的那根**。
 */
test('P4 /system/health 磁盘域：探不到时如实说「取不到磁盘余量」＝unverified；两根盘时报最紧张那根的数字', async () => {
  const env = withRoot();
  try {
    const sample = (root: string, volume: string, freeBytes: number, totalBytes: number): DiskSample =>
      buildDiskSample(root, volume, freeBytes, totalBytes);
    // ① 探不到：known=false ⇒ 读数走「本机取不到磁盘余量」那一支，判定落 unverified
    __setDiskSnapshotForTest(() => ({ known: false, low: false, tier: 'ok', samples: [unknownDiskSample('/x', 'X')] }));
    const none = byId((await callHealth(ADMIN)).body as Body, 'disk')!;
    assert.equal(none.verdict, 'unverified', '探不到＝不知道，绝不拿 0 冒充盘满、也绝不当成安稳');
    assert.ok(none.reading.includes('取不到磁盘余量'), `读数要说清「取不到」，实测：${none.reading}`);
    assert.ok(!/剩 /.test(none.reading), `探不到就不该报余量数字，实测：${none.reading}`);

    // ② 两根盘：C 盘快满（剩 1GB / 共 200GB），D 盘很空（剩 900GB / 共 1000GB）。
    //    面板要报**最紧张那根**（1GB），报成 900GB 就是拿最宽裕的冒充最紧张的。
    const tight = sample('/c', 'C', 1e9, 200e9);
    const roomy = sample('/d', 'D', 900e9, 1000e9);
    for (const order of [[tight, roomy], [roomy, tight]]) {
      __setDiskSnapshotForTest(() => ({ known: true, low: true, tier: 'critical', samples: order }));
      const d = byId((await callHealth(ADMIN)).body as Body, 'disk')!;
      assert.equal(d.verdict, 'hard', 'critical＝再写就可能丢东西，判红');
      assert.ok(d.reading.includes('剩 1.0GB / 200.0GB'),
        `要报最紧张那根盘（剩 1.0GB / 200.0GB），实测：${d.reading}（样本顺序 ${order.map((s) => s.volume).join('→')}）`);
      assert.ok(!d.reading.includes('900.0GB'), `绝不能拿最宽裕那根的数字冒充，实测：${d.reading}`);
    }
    // ③ 反向自检：只留那根很空的盘 → 读数就该变成 900GB。
    //    证明上面那条不是「读数写死了 1.0GB」，而是真按可用量挑出来的。
    __setDiskSnapshotForTest(() => ({ known: true, low: false, tier: 'ok', samples: [roomy] }));
    const only = byId((await callHealth(ADMIN)).body as Body, 'disk')!;
    assert.ok(only.reading.includes('剩 900.0GB / 1000.0GB'), `实测：${only.reading}`);
    assert.equal(only.verdict, 'pass');
    // ④ 探不到的样本混在里面时不许参与挑选（unknownDiskSample 的 freeBytes 是 0，选中就会报「剩 0.0GB」）
    __setDiskSnapshotForTest(() => ({ known: true, low: false, tier: 'ok', samples: [unknownDiskSample('/e', ''), roomy] }));
    const mixed = byId((await callHealth(ADMIN)).body as Body, 'disk')!;
    assert.ok(mixed.reading.includes('剩 900.0GB'), `探不到的那根不许被当成「剩 0」挑出来，实测：${mixed.reading}`);
    // ⑤ **还原接缝**这一支（`fn ?? diskSnapshot`）：传 null 之后必须换回真的 diskSnapshot，
    //    而不是把槽位置空。第 4 轮变异实测：把 `?? diskSnapshot` 摘掉 → 三份门禁全绿，
    //    因为夹具全都在还原之后就收摊了，没人再真量一次。这里真量一次本机的盘。
    __setDiskSnapshotForTest(null);
    const real = diskFacts();
    assert.equal(real.known, true,
      `还原之后 diskFacts() 必须真量得到本机的盘（槽位被置空的话这里会走 catch 落 known:false），实测：${JSON.stringify(real)}`);
    assert.ok(typeof real.tier === 'string' && ['ok', 'tight', 'low', 'critical'].includes(real.tier as string),
      `还原之后要给出真档位，实测 tier=${JSON.stringify(real.tier)}`);
  } finally {
    __setDiskSnapshotForTest(null);
    env.restore();
  }
});

/**
 * 必修 4（第 4 轮）· **面板读数文案本身**的覆盖。
 * 变异实测暴露的整片盲区：`backupReading` / `diskReading` / `readings` 里几乎每一条三元单独关掉，
 * 三份门禁都 61/61 全绿（`f.enabled ? '已开启' : '开关关着'`、`f.packFailed ? '没落成包' : '落成了包但有附带提示'`、
 * `lock.alive ? ' 存活' : ' 已不在'`、`lock.pid ?? '?'`、`f.reason ? （原因）: （网络盘 / 容器挂载 / 老内核）` …）。
 * 上一轮的断言只看 verdict 与「包含某几个字」，读数说反了照样绿——而这一行字就是管理员面板上唯一会被读的东西。
 * 这条用例按事实矩阵**逐字钉住**每一支。
 */
test('P4 /system/health 面板读数文案逐字钉住（每一支三元都要有样本，说反了当场红）', async () => {
  const env = withRoot();
  const sleeper = spawnSleeper();
  try {
    const now = Date.now();
    const S = path.join(env.dir, 'backup-settings.json');
    const T = path.join(env.dir, 'backup-state.json');
    const lockFile = path.join(env.dir, 'supervisor.lock');
    const read = async (id: string): Promise<string> => byId((await callHealth(ADMIN)).body as Body, id)!.reading;

    // —— autostart：隔离验收态的「在册」要带上那句括号说明（不带的话，看的人会以为真查过计划任务）——
    fs.writeFileSync(path.join(env.dir, 'autostart-task.json'), JSON.stringify({ task: 'OwlAgentWatchdog' }), 'utf8');
    assert.equal(await read('autostart'), '看护计划任务 OwlAgentWatchdog 在册（隔离验收态：读 autostart-task.json）');
    fs.rmSync(path.join(env.dir, 'autostart-task.json'), { force: true });
    // 计划任务只有 Windows 才有；macOS / Linux 说的是开机自启本身
    assert.equal(await read('autostart'), process.platform === 'win32' ? '查不到看护计划任务 OwlAgentWatchdog（未安装态）' : '开机自启没有开启');

    // —— supervisor / heartbeat：pid 有无、活死、老格式锁、无锁，逐支钉住 ——
    assert.equal(await read('supervisor'), '数据根里没有 supervisor.lock（没部署监督器，不等于失联）');
    assert.equal(await read('heartbeat'), '数据根里没有 supervisor.lock');
    fs.writeFileSync(lockFile, JSON.stringify({ pid: sleeper.pid, startedAt: 1, heartbeatAt: now }), 'utf8');
    assert.equal(await read('supervisor'), `pid=${sleeper.pid} 存活`);
    fs.writeFileSync(lockFile, JSON.stringify({ pid: 99999999, startedAt: 1, heartbeatAt: now }), 'utf8');
    assert.equal(await read('supervisor'), 'pid=99999999 已不在',
      '死 pid 写成「存活」就会让人以为监督器还在跑');
    fs.writeFileSync(lockFile, JSON.stringify({ startedAt: 1, heartbeatAt: now }), 'utf8');
    assert.equal(await read('supervisor'), 'pid=? 已不在', '锁里没有 pid 要如实写 pid=?');
    fs.writeFileSync(lockFile, JSON.stringify({ pid: sleeper.pid, startedAt: 1 }), 'utf8');
    assert.equal(await read('heartbeat'), '旧格式锁·不报心跳（这一项实际未验）');
    fs.writeFileSync(lockFile, JSON.stringify({ pid: sleeper.pid, startedAt: 1, heartbeatAt: now - 42_000 }), 'utf8');
    assert.match(await read('heartbeat'), /^4[12]s 前$/, '有心跳就要报秒数，不许说成「旧格式锁」');

    // —— backup：开关 / 落包时间 / 上轮结果，三支各自的文案 ——
    fs.writeFileSync(S, JSON.stringify({ enabled: true, overdueDays: 7 }), 'utf8');
    fs.writeFileSync(T, JSON.stringify({ lastAt: now, lastPackedAt: now - 3 * 86_400_000, lastError: '' }), 'utf8');
    assert.equal(await read('backup'), '已开启·3 天前落过包·超期线 7 天');
    fs.writeFileSync(S, JSON.stringify({ enabled: false, overdueDays: 7 }), 'utf8');
    assert.equal(await read('backup'), '开关关着·3 天前落过包·超期线 7 天');
    fs.writeFileSync(S, JSON.stringify({ enabled: true, overdueDays: 7 }), 'utf8');
    fs.writeFileSync(T, JSON.stringify({ lastAt: now, lastError: '' }), 'utf8');
    assert.equal(await read('backup'), '已开启·从没真落过包·超期线 7 天');
    // 同一句错误文案，只翻 lastPackedAt 这个事实 ⇒ 文案与判定一起翻
    fs.writeFileSync(T, JSON.stringify({ lastAt: now, lastPackedAt: now - 3600_000, lastError: '写盘失败' }), 'utf8');
    assert.equal(await read('backup'), '已开启·0 天前落过包·超期线 7 天·上轮没落成包：写盘失败');
    fs.writeFileSync(T, JSON.stringify({ lastAt: now, lastPackedAt: now, lastError: '写盘失败' }), 'utf8');
    assert.equal(await read('backup'), '已开启·0 天前落过包·超期线 7 天·上轮落成了包但有附带提示：写盘失败');
    // 没有 lastError 时**一个字都不许多**（`s.lastError || ''` 那条守卫松掉就会印出「上轮…：undefined」）
    fs.writeFileSync(T, JSON.stringify({ lastAt: now, lastPackedAt: now }), 'utf8');
    assert.equal(await read('backup'), '已开启·0 天前落过包·超期线 7 天');

    // —— disk：探不到时有没有原因，两种说法要分得开；采到了就必须报出余量数字 ——
    __setDiskSnapshotForTest(() => ({ known: false, low: false, tier: 'ok', samples: [unknownDiskSample('/x', 'X')] }));
    assert.equal(await read('disk'), '本机取不到磁盘余量（网络盘 / 容器挂载 / 老内核）', '没有原因时给那句通用说明');
    __setDiskSnapshotForTest(() => { throw new Error(`statfs 失败：EACCES, statfs '/mnt/nas/owl'`); });
    assert.equal(await read('disk'), `本机取不到磁盘余量（statfs 失败：EACCES, statfs '<路径已隐去>'）`,
      '探磁盘炸了时要把（脱敏过的）原因带出来，不能退回那句通用说明');
    // 采到了、但一根盘都没 known ⇒ 只报档位、不许硬造一个「剩 NaNGB」
    __setDiskSnapshotForTest(() => ({ known: true, low: false, tier: 'ok', samples: [unknownDiskSample('/x', 'X')] }));
    assert.equal(await read('disk'), '档位 ok');
    __setDiskSnapshotForTest(() => ({ known: true, low: false, tier: 'tight', samples: [buildDiskSample('/c', 'C', 30e9, 1000e9)] }));
    assert.equal(await read('disk'), '剩 30.0GB / 1000.0GB（3%）·档位 tight');
  } finally {
    __setDiskSnapshotForTest(null);
    sleeper.kill();
    env.restore();
  }
});

/**
 * 必修 4（第 4 轮）· `loadHealthRegistry` 的 `typeof mod.lockVerdict === 'function' ? … : null`
 * 与 `readings[d.id] ?? '（注册表里新加了域，这里还没补读数）'`。
 * 变异实测：前者取真支（不管是不是函数都收下）、后者只留左（拿不到读数就给 undefined）→ 61/61 全绿。
 * 真机形态：注册表被裁过 / 换了导出形状（`export const lockVerdict = 42`），
 * 以及**注册表里新加了域但路由这边还没补读数**——那正是本卡「默认拒绝」要防的事。
 */
test('P4 /system/health 注册表形状怪但能 import：lockVerdict 不是函数按没转出算；域没有读数时如实说「还没补」', async () => {
  const env = withRoot();
  const reg = withFakeRegistry([
    '// 夹具：lockVerdict 导出成了一个数字（被裁过 / 换了形状），另外多一个路由这边没有读数的域。',
    'export const lockVerdict = 42;',
    'export const HEALTH_DOMAINS = [',
    '  { id: "supervisor", label: "监督器单例锁", segment: "chain", source: "夹具", why: "夹具：把 takeover 原样折成判定" },',
    '  { id: "memTier", label: "内存档位", segment: "data", source: "夹具", why: "夹具：路由这边没有它的读数" },',
    '];',
    'export function classifyDomain(id, fact) {',
    '  if (id === "supervisor") return (fact && fact.takeover === null) ? "unverified" : "pass";',
    '  return "unverified";',
    '}',
  ].join('\n'));
  try {
    fs.writeFileSync(path.join(env.dir, 'supervisor.lock'),
      JSON.stringify({ pid: process.pid, startedAt: 1, heartbeatAt: Date.now() }), 'utf8');
    const body = (await callHealth(ADMIN)).body as Body;
    assert.equal(body.registry.ok, true, `夹具注册表要加载得上（实测 ${JSON.stringify(body.registry)}）`);
    // ① lockVerdict 不是函数 ⇒ 按「没转出」算，takeover 落 null，绝不拿一个数字去当判据调用（那会当场 TypeError 打崩接口）
    assert.equal(byId(body, 'supervisor')!.verdict, 'unverified',
      `lockVerdict 不是函数就是没判成（实测 ${byId(body, 'supervisor')!.verdict}）`);
    // ② 注册表里有、路由这边没读数的域：如实说「还没补读数」，绝不给一个空的/undefined 的读数
    assert.equal(byId(body, 'memTier')!.reading, '（注册表里新加了域，这里还没补读数）');
    assert.equal(byId(body, 'memTier')!.verdict, 'unverified');
  } finally {
    reg.restore();
    env.restore();
  }
});
