// T95 · 启动器判定树自检（双击看首屏.cmd --dry-run）：只打印判定、不动进程、不开页面、不写日志，
//   所以可以在门禁里反复跑，绝不会碰真机的后端/监督器。
//   判定树（与 cmd 里一一对应）：
//     0) 有意停止旗标 backend.stop 在场            → 一律 COLD（点过「停止」再双击必须真能重开）
//     1) /api/health 回体带 alive                  → HOT（ready:false 也算活，绝不重启正在就绪的后端）
//     2) backend-guard.json / supervisor.lock 的 pid 还活着且映像是 node.exe → STARTING（只开首屏，绝不杀）
//     3) 其余                                       → COLD
//   仅 Windows（cmd 形态），别的平台如实跳过。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const WIN = process.platform === 'win32';
const LAUNCHER = fileURLToPath(new URL('../../../../双击看首屏.cmd', import.meta.url));
const PS1 = fileURLToPath(new URL('../../../../_start.ps1', import.meta.url));

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'oa-t95-'));
}

/**
 * 借一个当下确实空着的端口号：先真占一下（listen 0 让内核挑一个）再立刻放开。
 * ★ 绝不写死端口号——真踩过：某个漏在机器上的健康桩正蹲在写死的那个号上，启动器如实探到
 *   「有人答 alive:true」判了 HOT，看着像判定树坏了，其实是测试自己选错了号。内核不会把
 *   已被占用的号发给我们，这一手把这类假红彻底掐掉。
 */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}

/**
 * 跑一次 --dry-run，返回判定字符串（HOT/STARTING/COLD）。
 * 走 `cmd /d /s /c ""<路径>" --dry-run"` 的逐字形态：安装目录里带空格（"Program Files"、"OwlAgent 副本"）
 * 也照跑——这正是卡片验收「含中文与空格的安装路径」那一条。
 */
function judge(dir: string, port: number, launcher = LAUNCHER): string {
  const r = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `""${launcher}" --dry-run"`], {
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
    windowsVerbatimArguments: true,
    env: { ...process.env, OWLAGENT_APP_DATA: dir, OWLAGENT_PORT: String(port) },
  });
  const m = String(r.stdout || '').match(/LAUNCH-JUDGE=(\w+)/);
  return m ? m[1] : `<无判定:${(r.stdout || '').trim()}|${(r.stderr || '').trim()}>`;
}

test('T95 判定树：guard/lock 都没有、端口没人答 → COLD', { skip: !WIN }, async () => {
  const dir = tmpRoot();
  try {
    assert.strictEqual(judge(dir, await freePort()), 'COLD');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('启动器放在带括号和 & 的文件夹里照样能判定（重复下载解压出来的「OwlAgent (1)」）', { skip: !WIN }, async () => {
  const dir = tmpRoot();
  try {
    const home = path.join(dir, '甲 (1) & 乙');
    fs.mkdirSync(path.join(home, 'scripts'), { recursive: true });
    fs.copyFileSync(LAUNCHER, path.join(home, 'start.cmd'));
    fs.copyFileSync(path.join(path.dirname(LAUNCHER), 'scripts', 'launcher-state.mjs'), path.join(home, 'scripts', 'launcher-state.mjs'));
    assert.strictEqual(judge(dir, await freePort(), path.join(home, 'start.cmd')), 'COLD');
    // 随包 node 也在这种路径里时同样成立
    fs.mkdirSync(path.join(home, 'runtime', 'node'), { recursive: true });
    fs.copyFileSync(process.execPath, path.join(home, 'runtime', 'node', 'node.exe'));
    assert.strictEqual(judge(dir, await freePort(), path.join(home, 'start.cmd')), 'COLD');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('安装版启动和停止指向同一份数据，两个目录分别遵从用户设置', { skip: !WIN }, () => {
  const dir = tmpRoot();
  try {
    const home = path.join(dir, '便携版 (1) & 测试');
    const scripts = path.join(home, 'app', 'scripts');
    fs.mkdirSync(scripts, { recursive: true });
    const launcher = path.join(home, '启动 OwlAgent.cmd');
    fs.copyFileSync(LAUNCHER, launcher);
    fs.writeFileSync(path.join(scripts, 'supervisor.mjs'), '');
    fs.writeFileSync(path.join(scripts, 'launcher-state.mjs'), [
      'const e = process.env;',
      "if (e.OWLAGENT_APP_DATA !== e.EXPECTED_APP) console.log('BAD_APP 0 0');",
      "else if (e.OWLAGENT_AGENT_DATA !== e.EXPECTED_AGENT) console.log('BAD_AGENT 0 0');",
      "else console.log('COLD 0 0');",
    ].join('\n'));
    for (const app of ['', path.join(dir, '账号数据 (2) & 备份')]) {
      for (const agent of ['', path.join(dir, '智能体数据')]) {
        const env = { ...process.env };
        delete env.OWLAGENT_APP_DATA;
        delete env.OWLAGENT_AGENT_DATA;
        if (app) env.OWLAGENT_APP_DATA = app;
        if (agent) env.OWLAGENT_AGENT_DATA = agent;
        env.EXPECTED_APP = app || path.join(home, 'data', 'app');
        env.EXPECTED_AGENT = agent || path.join(home, 'data', 'agent');
        const result = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `""${launcher}" --dry-run"`], {
          env, encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true, timeout: 60_000,
        });
        assert.strictEqual(result.status, 0, result.stderr || result.error?.message);
        assert.match(result.stdout, /^LAUNCH-JUDGE=COLD\s*$/m, JSON.stringify({ app, agent, output: result.stdout }));
        assert.ok(!fs.existsSync(env.EXPECTED_APP) && !fs.existsSync(env.EXPECTED_AGENT));
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('T95 判定树：backend-guard.json 的 pid 还活着（映像 node.exe）→ STARTING（绝不杀正在启动的后端）', { skip: !WIN }, async () => {
  const dir = tmpRoot();
  try {
    // 与 process-guard.ts 写盘形态一致：JSON.stringify(rec, null, 1)（缩进一格的多行）
    fs.writeFileSync(path.join(dir, 'backend-guard.json'), JSON.stringify({
      pid: process.pid, token: 'x'.repeat(24), image: process.execPath, startedAt: Date.now(), heartbeatAt: Date.now(),
    }, null, 1), 'utf8');
    assert.strictEqual(judge(dir, await freePort()), 'STARTING');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T95 判定树：只有 supervisor.lock 的 pid 活着 → 一样判 STARTING（监督器已经在拉了）', { skip: !WIN }, async () => {
  const dir = tmpRoot();
  try {
    // 与 scripts/supervisor.mjs 写盘形态一致：紧凑单行 JSON
    fs.writeFileSync(path.join(dir, 'supervisor.lock'), JSON.stringify({
      pid: process.pid, startedAt: Date.now(), heartbeatAt: Date.now(), launcher: 'script', ppid: process.ppid,
    }), 'utf8');
    assert.strictEqual(judge(dir, await freePort()), 'STARTING');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T95 判定树：guard/lock 的 pid 已死 → COLD（残留档案不许把冷启动卡住）', { skip: !WIN }, async () => {
  const dir = tmpRoot();
  try {
    fs.writeFileSync(path.join(dir, 'backend-guard.json'), JSON.stringify({ pid: 99_999_999, token: 'x', image: 'node.exe', startedAt: 1, heartbeatAt: 1 }, null, 1), 'utf8');
    fs.writeFileSync(path.join(dir, 'supervisor.lock'), JSON.stringify({ pid: 99_999_998, startedAt: 1, heartbeatAt: 1 }), 'utf8');
    assert.strictEqual(judge(dir, await freePort()), 'COLD');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * 起一个回报 OwlAgent 正在就绪的健康桩，**必须另起进程**：
 * judge() 用的是 spawnSync，它把本进程的事件循环整个堵住——桩若跑在本进程里就永远答不上话，
 * 探测超时后判成 COLD，看着像「热复用坏了」，其实是测试自己把自己饿死了（真踩过一次）。
 */
function startHealthStub(status = 200, body: object = { product: 'OwlAgent', ok: true, alive: true, ready: false }): Promise<{ port: number; close: () => void }> {
  const code =
    "const http=require('http');" +
    `const s=http.createServer((q,r)=>{r.writeHead(${status},{'Content-Type':'application/json'});` +
    `r.end(JSON.stringify(${JSON.stringify(body)}));});` +
    "s.listen(0,'127.0.0.1',()=>console.log('PORT='+s.address().port));";
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    let buf = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('健康桩 8 秒没起来')); }, 8_000);
    timer.unref?.();
    child.stdout.on('data', (d) => {
      buf += String(d);
      const m = buf.match(/PORT=(\d+)/);
      if (m) { clearTimeout(timer); resolve({ port: Number(m[1]), close: () => { try { child.kill(); } catch { /* 已退出 */ } } }); }
    });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

test('T95 判定树：/api/health 回 alive:true（ready:false 也算活）→ HOT，一次都不重启', { skip: !WIN }, async () => {
  const dir = tmpRoot();
  const stub = await startHealthStub();
  try {
    assert.strictEqual(judge(dir, stub.port), 'HOT', 'alive:true + ready:false 必须判 HOT——「正在就绪」绝不能被当成死的杀掉');
  } finally {
    stub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('启动器只复用 HTTP 200 且明确自报 OwlAgent、顶层 alive 为真的服务', { skip: !WIN }, async () => {
  const dir = tmpRoot();
  try {
    for (const [status, body] of [
      [503, { product: 'OwlAgent', alive: true }],
      [200, { product: 'OwlAgent', child: { alive: true } }],
      [200, { alive: true }],
      [200, { product: 'Unrelated', alive: true }],
    ] as const) {
      const stub = await startHealthStub(status, body);
      try {
        assert.equal(judge(dir, stub.port), 'COLD');
      } finally {
        stub.close();
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T95 判定树：有意停止旗标 backend.stop 在场 → 一律 COLD（点过停止再双击必须真能重开）', { skip: !WIN }, async () => {
  const dir = tmpRoot();
  try {
    fs.writeFileSync(path.join(dir, 'backend.stop'), 'stop', 'utf8');
    fs.writeFileSync(path.join(dir, 'supervisor.lock'), JSON.stringify({ pid: process.pid, startedAt: 1, heartbeatAt: Date.now() }), 'utf8');
    assert.strictEqual(judge(dir, await freePort()), 'COLD');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T95 --dry-run 是只读的：不创建日志、不删旗标、不起任何进程', { skip: !WIN }, async () => {
  const dir = tmpRoot();
  try {
    fs.writeFileSync(path.join(dir, 'backend.stop'), 'stop', 'utf8');
    judge(dir, await freePort());
    assert.ok(fs.existsSync(path.join(dir, 'backend.stop')), '--dry-run 绝不许删停止旗标');
    const logs = path.join(dir, 'logs', 'launcher.log');
    assert.ok(!fs.existsSync(logs) || fs.readFileSync(logs, 'utf8').trim() === '', '--dry-run 绝不许写 launcher.log');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * 摆一份能真跑的临时安装：判定、看护和浏览器是替身。
 * 「浏览器」只读那一页旁边的 launch-port.js，再报这一页是不是安装文件夹里的。
 */
function layOut(dir: string, verdict: string, note: string | null): void {
  const home = path.join(dir, '甲 (1) & 乙');
  fs.mkdirSync(path.join(home, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'temp (2)'));
  const launcher = fs.readFileSync(LAUNCHER, 'latin1').replaceAll('start "" ', '"%OWLA_NODE%" "%~dp0browser.mjs" ');
  fs.writeFileSync(path.join(home, 'start.cmd'), launcher, 'latin1');
  fs.writeFileSync(path.join(home, 'browser.mjs'), `import fs from 'node:fs'; import path from 'node:path'; import vm from 'node:vm';
const at = path.dirname(process.argv[2]); const window = {}; fs.accessSync(process.argv[2]);
vm.runInNewContext(fs.readFileSync(path.join(at, 'launch-port.js'), 'utf8'), { window });
console.log('PAGE ' + JSON.stringify({ home: fs.existsSync(path.join(at, 'browser.mjs')), port: window.__owlPort, notice: window.__owlNotice?.kind }));`);
  fs.writeFileSync(path.join(home, 'starting.html'), '');
  fs.writeFileSync(path.join(home, 'scripts', 'supervisor.mjs'), '');
  fs.writeFileSync(path.join(home, 'scripts', 'launcher-state.mjs'), `import fs from 'node:fs';
if (process.argv[2] === '--explain') fs.writeFileSync(process.argv[4], 'window.__owlNotice={"kind":"busy"};'); else console.log(${JSON.stringify(verdict)});`);
  // 同名的文件夹占着位置，说明就写不进去，和文件夹只读一样。
  if (note === null) fs.mkdirSync(path.join(home, 'launch-port.js')); else fs.writeFileSync(path.join(home, 'launch-port.js'), note);
}
/** 双击一次，返回打开的每一页读到了什么。 */
function openedPages(dir: string, port = '8788'): object[] {
  const launcher = path.join(dir, '甲 (1) & 乙', 'start.cmd');
  const r = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `""${launcher}""`], {
    encoding: 'utf8', timeout: 90_000, windowsHide: true, windowsVerbatimArguments: true,
    env: { ...process.env, TEMP: path.join(dir, 'temp (2)'), OWLAGENT_APP_DATA: path.join(dir, 'data'), OWLAGENT_PORT: port },
  });
  return [...String(r.stdout || '').matchAll(/^PAGE (.*?)\r?$/gm)].map((m) => JSON.parse(m[1]) as object);
}

test('启动页读到的端口和原因：正在启动时留着看护写的端口；写不进安装文件夹时改开临时文件夹里的那一页', { skip: !WIN }, () => {
  const old = 'window.__owlPort=8787;';
  for (const [verdict, note, page] of [
    ['STARTING 0 0', old, { home: true, port: 8787 }], // 启动脚本里的端口刚改过，不能盖掉正在用的
    ['STARTING 0 0 8989', null, { home: false, port: 8989 }],
    ['STARTING 0 0 8989', old, { home: true, port: 8989 }],
    ['STARTING 0 0', null, { home: false, port: 8788 }],
    ['BUILD 0 0', old, { home: true, notice: 'build' }],
    ['INCOMPLETE 0 0', null, { home: false, notice: 'incomplete' }],
    ['STARTING 0 0', `${old}window.__owlNotice={"kind":"busy"};`, { home: true, port: 8788 }],
    ['HOT 5 0', old, { home: true, port: 8788 }],
    ['COLD 0 0', old, { home: true, port: 8788 }],
    ['COLD 0 0', null, { home: false, port: 8788 }],
    ['COLD 77 0', null, { home: false, notice: 'busy' }],
    ['', null, { home: false, notice: 'check' }],
  ] as const) {
    const dir = tmpRoot();
    try {
      layOut(dir, verdict, note);
      assert.deepEqual(openedPages(dir), [page], `判定「${verdict}」，原来的说明：${note}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  }
});

/** 用同一个浏览器替身重新加载，模拟打开较早的页面在第二次启动后才读取地址。 */
function reloadPage(dir: string, folder: string): object {
  const browser = path.join(dir, '甲 (1) & 乙', 'browser.mjs');
  const page = spawnSync(process.execPath, [browser, path.join(folder, 'starting.html')], {
    encoding: 'utf8', timeout: 15000, windowsHide: true,
  });
  assert.equal(page.status, 0, page.stderr);
  return JSON.parse(page.stdout.trim().replace(/^PAGE /, '')) as object;
}

test('只读安装的两个端口分别保存启动页，后一份不会把先打开的页面带到另一个账号', { skip: !WIN }, () => {
  const dir = tmpRoot();
  try {
    layOut(dir, 'HOT 5 0', null);
    const temp = path.join(dir, 'temp (2)');
    for (const port of [8788, 8889, 8788]) {
      assert.deepEqual(openedPages(dir, String(port)), [{ home: false, port }]);
    }
    const pages = fs.readdirSync(temp, { recursive: true, encoding: 'utf8' })
      .filter((name) => path.basename(name) === 'starting.html').sort()
      .map((name) => reloadPage(dir, path.dirname(path.join(temp, name))));
    assert.deepEqual(pages, [{ home: false, port: 8788 }, { home: false, port: 8889 }]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('安装目录和临时目录都不能更新说明时不打开旧端口，也不在后台启动', { skip: !WIN }, () => {
  for (const verdict of ['HOT 12 0', 'STARTING 0 0 8989', 'COLD 0 0']) {
    const dir = tmpRoot();
    try {
      layOut(dir, verdict, 'window.__owlPort=12345;');
      const home = path.join(dir, '甲 (1) & 乙');
      const note = path.join(home, 'launch-port.js');
      fs.chmodSync(note, 0o444);
      fs.writeFileSync(path.join(dir, 'temp (2)', 'OwlAgent-start'), 'blocked');
      const marker = path.join(dir, 'spawned');
      fs.writeFileSync(path.join(home, 'scripts', 'supervisor.mjs'),
        `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, '1');`);
      assert.deepEqual(openedPages(dir), [], verdict);
      assert.deepEqual(reloadPage(dir, home), { home: true, port: 12345 });
      assert.equal(fs.existsSync(marker), false, verdict);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  }
});

test('T95 单一模板：_start.ps1 -DryRun 透传到同一份 cmd，判定与直调完全一致', { skip: !WIN }, async () => {
  const dir = tmpRoot();
  try {
    const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PS1, '-DryRun'], {
      encoding: 'utf8',
      timeout: 90_000,
      windowsHide: true,
      env: { ...process.env, OWLAGENT_APP_DATA: dir, OWLAGENT_PORT: String(await freePort()) },
    });
    assert.match(String(r.stdout || ''), /LAUNCH-JUDGE=COLD/, '薄壳必须原样透传判定（两份模板漂开就是本卡要根治的病）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('启动器不会把程序目录里的百分号和感叹号当成第二轮变量展开', { skip: !WIN }, async () => {
  const dir = tmpRoot();
  try {
    const home = path.join(dir, '[便携版] !extra! %OWL_LITERAL_FOLDER%');
    const scripts = path.join(home, 'app', 'scripts');
    fs.mkdirSync(scripts, { recursive: true });
    fs.copyFileSync(LAUNCHER, path.join(home, 'start.cmd'));
    fs.copyFileSync(path.join(path.dirname(LAUNCHER), 'scripts', 'launcher-state.mjs'), path.join(scripts, 'launcher-state.mjs'));
    fs.writeFileSync(path.join(scripts, 'supervisor.mjs'), '');
    fs.mkdirSync(path.join(home, 'runtime', 'node'), { recursive: true });
    fs.copyFileSync(process.execPath, path.join(home, 'runtime', 'node', 'node.exe'));
    const port = String(await freePort());
    for (const mode of ['/v:on', '/v:off']) {
      const result = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', mode, '/c', 'start.cmd', '--dry-run'], {
        cwd: home, encoding: 'utf8', windowsHide: true, timeout: 60_000,
        env: { ...process.env, OWLAGENT_PORT: port, OWLAGENT_APP_DATA: dir, OWL_LITERAL_FOLDER: 'other', extra: 'other' },
      });
      assert.strictEqual(result.status, 0, result.stderr || result.error?.message);
      assert.match(result.stdout, /^LAUNCH-JUDGE=COLD\s*$/m);
    }
    const wrapper = path.join(home, '_start.ps1');
    fs.copyFileSync(PS1, wrapper);
    fs.copyFileSync(LAUNCHER, path.join(home, '双击看首屏.cmd'));
    const shell = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', wrapper, '-DryRun'], {
      cwd: dir, encoding: 'utf8', windowsHide: true, timeout: 60_000,
      env: { ...process.env, OWLAGENT_PORT: port, OWLAGENT_APP_DATA: dir, OWL_LITERAL_FOLDER: 'other', extra: 'other' },
    });
    assert.strictEqual(shell.status, 0, shell.stderr || shell.error?.message);
    assert.match(shell.stdout, /^LAUNCH-JUDGE=COLD\s*$/m);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('本安装的升级或换回尚未完成时，双击只能提示，不能清除停止标记或启动程序', { skip: !WIN }, () => {
  for (const phase of ['before', 'during']) {
    const dir = tmpRoot();
    try {
      const old = 'window.__owlPort=12345;';
      layOut(dir, 'COLD 0 0', old);
      const home = path.join(dir, '甲 (1) & 乙');
      const scripts = path.join(home, 'app', 'scripts');
      const pending = path.join(home, '_upgrade-prev', 'upgrade-in-progress.txt');
      const flag = path.join(dir, 'data', 'backend.stop');
      const spawned = path.join(dir, 'spawned');
      const probed = path.join(dir, 'probed');
      for (const d of [scripts, path.dirname(pending), path.dirname(flag)]) fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(flag, 'stop');
      fs.writeFileSync(path.join(scripts, 'supervisor.mjs'), "import fs from 'node:fs'; fs.writeFileSync(" + JSON.stringify(spawned) + ", '1');");
      fs.writeFileSync(path.join(scripts, 'launcher-state.mjs'), [
        "import fs from 'node:fs';", "fs.writeFileSync(" + JSON.stringify(probed) + ", '1');",
        "fs.writeFileSync(" + JSON.stringify(pending) + ", 'stopFlag=0');", "console.log('COLD 0 0');",
      ].join('\n'));
      if (phase === 'before') {
        fs.writeFileSync(pending, 'stopFlag=0');
        const probe = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'start.cmd', '--dry-run'], {
          cwd: home, windowsHide: true, encoding: 'utf8', timeout: 15_000,
          env: { ...process.env, TEMP: path.join(dir, 'temp (2)'), OWLAGENT_APP_DATA: path.dirname(flag) },
        });
        assert.equal(probe.status, 1, probe.stderr || probe.error?.message);
        assert.match(probe.stdout, /update or rollback/);
        assert.deepEqual(fs.readdirSync(path.join(dir, 'temp (2)')), []);
      }
      const pages = openedPages(dir);
      assert.deepEqual([fs.existsSync(flag), fs.existsSync(spawned), fs.existsSync(probed)], [true, false, phase === 'during'], phase);
      assert.deepEqual(pages, [{ home: false, notice: 'upgrade' }], phase);
      assert.deepEqual(reloadPage(dir, home), { home: true, port: 12345 }, '不能写入正在更新的程序目录');
      assert.ok(fs.existsSync(pending));
      // 只剩备份或其他安装有同名标记时，本安装应恢复正常。
      const other = path.join(dir, '其它安装', '_upgrade-prev');
      fs.mkdirSync(other, { recursive: true });
      fs.renameSync(pending, path.join(other, 'upgrade-in-progress.txt'));
      fs.writeFileSync(path.join(scripts, 'launcher-state.mjs'), "console.log('COLD 0 0');");
      assert.deepEqual(openedPages(dir), [{ home: true, port: 8788 }]);
      assert.deepEqual([fs.existsSync(flag), fs.existsSync(spawned)], [false, true]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  }
});
