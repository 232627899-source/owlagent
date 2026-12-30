/**
 * T11 · 监督器崩溃取证层（scripts/supervisor-forensics.mjs）单测。
 * 目录名 / 现场首行 / 小转储注册 / 致命报告搬移 / 启动页静态记录——五件逐条钉死。
 * IO 全从参数进，这里喂桩：门禁绝不往真机注册表写一个字，也绝不碰真实数据根。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error 监督器是随包自带的纯 .mjs（无类型声明，刻意零依赖）
import { archiveDirName, sceneHeadline, exitLabel, registerLocalDumps, collectFatalReports, moveFatalReports, lastExitJs } from '../../../../scripts/supervisor-forensics.mjs';

const T = Date.parse('2026-09-05T01:02:03.456Z');

test('T11 archiveDirName：五档退出码各有各的目录名，且时间戳不含 Windows 目录非法字符', () => {
  assert.ok(archiveDirName(70, 'fatal', T).startsWith('exit-70-fatal-'), '致命异常');
  assert.ok(archiveDirName(71, 'restart', T).startsWith('exit-71-restart-'), '一键重启');
  assert.ok(archiveDirName(78, 'fatal-config', T).startsWith('exit-78-fatal-config-'), '配置错');
  assert.ok(archiveDirName(3221226505, 'fail-fast', T).startsWith('exit-3221226505-fail-fast-'), '快速失败');
  // 事件循环卡死：Windows 上强杀退出码恒为 1（认旗不认码），两种码都要能自报家门
  assert.ok(archiveDirName(1, 'loop-stall', T).includes('loop-stall'), '卡死（强杀码 1）');
  assert.ok(archiveDirName(86, 'loop-stall', T).includes('loop-stall'), '卡死（专属码 86）');
  // 被信号杀掉拿不到码：写 signal，绝不写成让人看不懂的 exit-null
  assert.ok(archiveDirName(null, 'abnormal-exit', T).startsWith('exit-signal-'), '被信号杀掉');
  for (const n of [archiveDirName(70, 'fatal', T), archiveDirName(null, null, T)]) {
    assert.ok(!n.includes(':') && !n.includes('.'), `目录名不许含 : 或 .（Windows 建不出来）：${n}`);
  }
});

test('T11 sceneHeadline：现场首行一眼看出这次是哪一档', () => {
  const cases: Array<[number | null, string, string]> = [
    [70, 'fatal', '致命异常'],
    [71, 'restart', '一键重启'],
    [78, 'fatal-config', '配置错误'],
    [86, 'loop-stall', '看门狗停滞'],
    [3221226505, 'fail-fast', '快速失败'],
  ];
  for (const [code, kind, label] of cases) {
    const h = sceneHeadline(code, kind);
    assert.ok(h.startsWith('# 后端异常退出取证（exit='), `首行形状变了：${h}`);
    assert.ok(h.includes(label), `${code} 必须标注「${label}」`);
    assert.ok(h.includes(kind), `${code} 必须带档位 ${kind}`);
  }
  assert.equal(exitLabel(null), '被信号杀掉');
  assert.equal(exitLabel(4), '异常退出', '没登记过的码也得有人话，绝不空着');
});

test('T11 registerLocalDumps：三次 reg add 带 /f；非 Windows 与开关关闭时一个字都不写注册表', () => {
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const spy = (cmd: string, args: string[]): void => { calls.push({ cmd, args }); };

  // ① 非 Windows：直接跳过，execFile 一次都不许被调
  let r = registerLocalDumps({ dumpDir: 'D:/x', platform: 'linux', env: {}, execFile: spy });
  assert.equal(r.ok, false);
  assert.equal(r.skipped, true);
  assert.equal(calls.length, 0, '非 Windows 绝不许去碰注册表');

  // ② OWLAGENT_WER_DUMPS=0：整条关掉（门禁/持续集成/别人的机器上的保命闸）
  r = registerLocalDumps({ dumpDir: 'D:/x', platform: 'win32', env: { OWLAGENT_WER_DUMPS: '0' }, execFile: spy });
  assert.equal(r.skipped, true);
  assert.ok(String(r.reason).includes('环境变量'));
  assert.equal(calls.length, 0, '开关关闭时绝不许写注册表——这是门禁不污染真机的保命闸');

  // 默认不写当前用户所有 Node 进程共用的设置，拼写错误也不能意外开启。
  for (const env of [{}, { OWLAGENT_WER_DUMPS: '' }, { OWLAGENT_WER_DUMPS: 'true' }]) {
    r = registerLocalDumps({ dumpDir: 'D:/x', platform: 'win32', env, execFile: spy });
    assert.equal(r.skipped, true);
    assert.equal(calls.length, 0);
  }

  // ③ 显式启用：三个值各一次，键一致、每次都带 /f（幂等）
  r = registerLocalDumps({ dumpDir: 'D:/data/diagnostics/dumps', platform: 'win32', env: { OWLAGENT_WER_DUMPS: '1' }, execFile: spy });
  assert.equal(r.ok, true);
  assert.equal(calls.length, 3, 'DumpFolder / DumpCount / DumpType 各一次');
  for (const c of calls) {
    assert.equal(c.cmd, 'reg');
    assert.equal(c.args[0], 'add');
    assert.ok(c.args[1].includes('LocalDumps') && c.args[1].includes('node.exe'), `键不对：${c.args[1]}`);
    assert.ok(c.args[1].startsWith('HKCU'), '只许动当前用户，绝不碰机器级设置');
    assert.ok(c.args.includes('/f'), 'reg add 必须带 /f 才幂等');
  }
  assert.deepEqual(calls[0].args.slice(2), ['/v', 'DumpFolder', '/t', 'REG_EXPAND_SZ', '/d', 'D:/data/diagnostics/dumps', '/f']);
  assert.deepEqual(calls[1].args.slice(2), ['/v', 'DumpCount', '/t', 'REG_DWORD', '/d', '5', '/f']);
  assert.deepEqual(calls[2].args.slice(2), ['/v', 'DumpType', '/t', 'REG_DWORD', '/d', '1', '/f'], 'DumpType=1＝小转储（不是全内存）');

  // ④ reg 抛错：只回原因，**绝不抛**（注册失败不许阻断启动）
  const boom = (): never => { throw new Error('拒绝访问'); };
  r = registerLocalDumps({ dumpDir: 'D:/x', platform: 'win32', env: { OWLAGENT_WER_DUMPS: '1' }, execFile: boom });
  assert.equal(r.ok, false);
  assert.ok(String(r.reason).includes('拒绝访问'), '失败要如实带上原因');
});

test('T11 collectFatalReports/moveFatalReports：只收本轮报告、搬完源目录干净、日志一个字没动', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-t11-'));
  try {
    const logs = path.join(root, 'logs');
    const dest = path.join(root, 'exit-70-fatal-x');
    fs.mkdirSync(logs, { recursive: true });
    fs.mkdirSync(dest, { recursive: true });
    const old = path.join(logs, 'report.a.json');
    const fresh = path.join(logs, 'report.b.json');
    const applog = path.join(logs, 'app-2026-09-05.log');
    fs.writeFileSync(old, '{"old":1}');
    fs.writeFileSync(fresh, '{"fresh":1}');
    fs.writeFileSync(applog, 'hello');
    const t0 = Date.now() - 100000;
    fs.utimesSync(old, new Date(t0 - 60000), new Date(t0 - 60000)); // 上一轮的旧报告
    const since = t0 - 30000;

    const found = collectFatalReports({ fs, logsDir: logs, sinceMs: since });
    assert.equal(found.length, 1, '只许收这一轮产出的报告');
    assert.ok(found[0].endsWith('report.b.json'));

    const moved = moveFatalReports({ fs, path, files: found, destDir: dest });
    assert.equal(moved, 1);
    assert.ok(fs.existsSync(path.join(dest, 'report.b.json')), '报告必须进现场目录');
    assert.ok(!fs.existsSync(fresh), '搬完源目录不留副本');
    assert.ok(fs.existsSync(old), '旧报告不归本轮，一个字都别动');
    assert.equal(fs.readFileSync(applog, 'utf8'), 'hello', '应用日志绝不许被误搬');

    // 目标不可写（拿一个文件当目录）：返回 0 且**不抛**——搬不动绝不连累归档主流程
    const bad = path.join(root, 'not-a-dir');
    fs.writeFileSync(bad, 'x');
    assert.equal(moveFatalReports({ fs, path, files: [old], destDir: bad }), 0);
    // 目录读不到时也不抛
    assert.deepEqual(collectFatalReports({ fs, logsDir: path.join(root, '不存在'), sinceMs: 0 }), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('T11 lastExitJs：file:// 启动页读得到的经典脚本，中文档位不乱码', () => {
  const js = lastExitJs({ code: 71, at: T, kind: 'restart', label: '一键重启' });
  assert.ok(js.startsWith('window.__owlLastExit='), '必须是经典脚本赋值形态（file:// 下 fetch 读不到 json）');
  assert.ok(js.trimEnd().endsWith(';'), '语句要收口');
  const rec = JSON.parse(js.slice('window.__owlLastExit='.length, js.lastIndexOf(';')));
  assert.equal(rec.code, 71);
  assert.equal(rec.at, T);
  assert.equal(rec.kind, 'restart');
  assert.equal(rec.label, '一键重启');
  assert.ok(js.includes('一键重启'), '中文原样写出，绝不转义成看不懂的码');
});

// 两端对齐闸（2026-09-06 补）：上面那条只考了「写出来的形状对不对」，没人考「有没有人读」。
//   实测发现监督器早就在往 starting/ 写 last-exit.js，而启动页读它的那段代码**一直没进仓库**——
//   写的人写了、读的人不存在，整条崩溃取证在用户那一侧等于不存在，而所有测试都是绿的。
//   这条把两端钉在一起：谁哪天删掉任一端，当场红。
test('T11 两端对齐：监督器写 starting/last-exit.js，启动页必须用经典 <script src> 把它读进来', () => {
  const root = path.resolve(import.meta.dirname, '../../../..');
  const sup = fs.readFileSync(path.join(root, 'scripts', 'supervisor.mjs'), 'utf8');
  const page = fs.readFileSync(path.join(root, 'starting.html'), 'utf8');

  assert.match(sup, /last-exit\.js/, '监督器必须把上次退出记录写成 starting/last-exit.js');
  assert.match(sup, /lastExitJs\(/, '写出来的内容必须走同一把尺 lastExitJs（别再各写一份）');

  assert.match(page, /last-exit\.js/, '启动页必须去读 last-exit.js——不读＝崩溃取证在用户那侧不存在');
  assert.match(page, /createElement\(['"]script['"]\)/,
    'file:// 打开的页面 fetch 不到本地文件，只有经典 <script src> 读得到（换成 fetch 当场失效且悄无声息）');
  assert.match(page, /__owlLastExit/, '读进来的全局名必须与 lastExitJs 写出来的一致');
  assert.ok(/onerror\s*=/.test(page), '读不到要静默跳过：干净退出时本就没有这份文件，绝不能因此卡住或报错');
  assert.ok(!/showLastExit\(\);\s*\n\s*function poll/.test(page),
    '别一进页面就说上次崩过——正常冷启动一两秒就进去了，应等真的起不来再说');
});
