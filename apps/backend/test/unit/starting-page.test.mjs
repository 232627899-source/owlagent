// 启动页（starting.html）用哪个端口：把页面里的脚本放进假的浏览器环境里真跑，时间用假的往前拨。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const html = fs.readFileSync(new URL('../../../../starting.html', import.meta.url), 'utf8');
const script = /<script>([\s\S]*)<\/script>/.exec(html)[1];

/** note：launch-port.js 里写的端口，null 表示没有这份文件；notice：同一份文件里写的「这次为什么没启动」。tick 往前走一轮探测，返回这一轮探的地址。 */
function open({ search = '', language = 'zh-CN', note = null, notice, image, onEnter } = {}) {
  const state = { note, probes: [], entered: '', status: {}, dots: { style: {} } };
  const timers = [];
  let now = 0;
  const element = () => ({ remove() {}, appendChild() {}, set src(url) {
    if (!url.startsWith('launch-port.js')) { this.onerror(); return; }
    if (state.note === null && !notice) { this.onerror(); return; }
    if (state.note !== undefined && state.note !== null) window.__owlPort = state.note;
    if (notice) window.__owlNotice = notice;
    this.onload();
  } });
  const window = {
    navigator: { language },
    location: { search, replace: (url) => { state.entered = url; onEnter?.(url); } },
    document: { createElement: element, head: { appendChild() {} }, getElementById: () => state.status, querySelector: (q) => q === '.dots' ? state.dots : { appendChild() {} } },
    performance: { now: () => now },
    setTimeout: (fn, ms) => { const timer = { fn, at: now + ms }; timers.push(timer); return timer; },
    clearTimeout: (timer) => { if (timer) timer.fn = () => {}; },
    Image: class {
      removeAttribute() {}
      set src(url) {
        const target = new URL(url);
        state.probes.push(target.port);
        const size = image?.(target);
        if (!size) return this.onerror();
        [this.naturalWidth, this.naturalHeight] = size;
        this.onload();
      }
    },
    URLSearchParams, Date, Number,
  };
  window.window = window;
  vm.runInNewContext(script, window);
  const later = () => { timers.sort((a, b) => a.at - b.at); for (const t of timers.splice(0)) { now = t.at; t.fn(); } };
  const tick = () => {
    const before = state.probes.length;
    while (state.probes.length === before) { timers.sort((a, b) => a.at - b.at); const next = timers.shift(); now = next.at; next.fn(); }
    return state.probes.at(-1);
  };
  return { state, tick, later };
}

test('本机入口探测独立于图标文件，兼容仍在运行的旧版，不因任意图片返回成功就跳转', () => {
  const navigations = [];
  const onEnter = url => navigations.push(url);
  const requests = [];
  open({ note: 8812, onEnter, image(url) {
    requests.push([url.pathname, url.searchParams.get('owlagent'), url.searchParams.has('_')]);
    return url.pathname === '/favicon.svg' ? [64, 64] : null;
  } });
  assert.deepEqual(requests, [['/favicon.svg', 'start', true]]);
  const first = ['http://127.0.0.1:8812/'];
  const both = [...first, 'http://127.0.0.1:8813/'];
  const history = [navigations.slice()];
  const legacy = open({ search: '?port=8813', onEnter, image: u => u.pathname === '/favicon.png' ? [64, 64] : null });
  history.push(navigations.slice());
  legacy.tick();
  history.push(navigations.slice());
  const foreign = open({ note: 8814, onEnter, image: () => [32, 32] });
  foreign.tick();
  assert.deepEqual([...history, navigations], [first, first, both, both]);
});

test('先读到上一次留下的旧端口、文件随后被删：页面要回到 8787，不能一直探旧端口', () => {
  const page = open({ note: 8801 });
  const oldPort = page.tick();
  page.state.note = null; // 监督器按缺省端口起来，把那份文件删了
  page.tick();
  assert.deepEqual([oldPort, page.tick()], ['8801', '8787']);
});

test('改过端口的照着文件走；网址里指定的端口优先，文件有没有都不影响', () => {
  for (const [options, expected] of [
    [{ note: 8790 }, '8790'],
    [{ search: '?port=9100', note: null }, '9100'],
    [{ search: '?port=9100', note: 8801 }, '9100'],
    [{}, '8787'],
  ]) {
    const page = open(options);
    assert.deepEqual([page.tick(), page.tick()], [expected, expected], JSON.stringify(options));
  }
});

test('这次没能启动：只说明原因，不再探测，也不会跳进占着端口的别的程序或正在停止的后台', () => {
  for (const [notice, expected, options = {}] of [
    [{ kind: 'busy', port: 8787, pid: 77, name: 'foo.exe' }, [
      /端口 8787 正被别的程序占用：foo\.exe（进程号 77）[\s\S]*先关闭那个程序[\s\S]*改成没人用的数字，例如 8788/,
      /\$env:OWLAGENT_PORT = "8788"/, /& "\.\\启动 OwlAgent\.cmd"/, /\.\\双击看首屏\.cmd/,
    ]],
    [{ kind: 'busy', port: 8788, pid: 77, name: '' }, [/占用：进程号 77。[\s\S]*例如 8789/]],
    [{ kind: 'other', port: 8787, pid: 77 }, [/另一份 OwlAgent 正在运行[\s\S]*「停止 OwlAgent\.cmd」/, /停止\.cmd/]],
    [{ kind: 'stopping', port: 8787, pid: 77 }, [/正在停止[\s\S]*过一会儿再双击/, /双击看首屏\.cmd/]],
    [{ kind: 'stuck', port: 8787, pid: 77 }, [/没有响应（进程号 77）[\s\S]*先双击「停止 OwlAgent\.cmd」/, /停止\.cmd/]],
    [{ kind: 'check', port: 8787 }, [/没能检查运行状态[\s\S]*杀毒软件[\s\S]*升级包/]],
    [{ kind: 'build' }, [/源码还没有编译完整/, /npm\.cmd ci[\s\S]*npm\.cmd run build/]],
    [{ kind: 'upgrade' }, [/升级或换回尚未完成/, /同一份升级包[\s\S]*一键升级\.cmd[\s\S]*换回上一版\.cmd[\s\S]*原安装目录/]],
    [{ kind: 'incomplete' }, [/保留 data/]],
    // 繁體提示仍需顯示安裝包內的實際檔名，不能把檔名也翻譯了。
    ...['zh-TW', 'zh-HK', 'zh-Hant-TW'].flatMap(language => [
      [{ kind: 'busy', port: 8787, name: '程序甲', pid: 8 }, [
        /連接埠 8787/, /程序甲/, /處理程序編號 8/, /启动 OwlAgent\.cmd/, /双击看首屏\.cmd/, /\$env:OWLAGENT_PORT = "8788"/,
      ], { language }],
      [{ kind: 'build' }, [/原始碼.*編譯/, /换机开发说明\.md/, /npm\.cmd run build/], { language }],
    ]),
    [{ kind: 'upgrade' }, [/升級/, /一键升级\.cmd/, /换回上一版\.cmd/], { language: 'zh-CN', search: '?lang=zh-TW' }],
  ]) {
    const page = open({ note: notice.port, notice, ...options });
    const { status, probes, dots } = page.state;
    const initial = status.textContent;
    for (const pattern of expected) assert.match(initial, pattern, notice.kind);
    page.later(); // 5秒、60秒、3分钟的提示都不能再把原因盖掉
    assert.deepEqual({
      probes, entered: page.state.entered, dots: dots.style.display,
      message: status.textContent, invalid: /undefined|记事本/.test(initial),
    }, { probes: [], entered: '', dots: 'none', message: initial, invalid: false }, notice.kind);
  }
});

test('端口参数必须完整且有效，错误参数不能把启动页带到另一个服务', () => {
  for (const value of ['8787oops', '878712', '99999', '-1', '00', '12.5', '8765%20', '7888']) {
    const page = open({ search: '?port=' + value, note: 8950 });
    assert.deepEqual(page.state.probes, [value === '7888' ? '7888' : '8950'], value);
  }
  for (const note of [1234.5, -1, 65536, '12x', '不是端口']) {
    const page = open({ note });
    page.later();
    const { entered, probes, status } = page.state;
    assert.deepEqual({ entered, probes, explainsPort: /端口/.test(status.textContent) },
      { entered: '', probes: [], explainsPort: true }, String(note));
  }
});

test('超过等待时间后，显示源码和安装包的排查入口与日志位置', () => {
  const page = open();
  page.later();
  for (const part of ['停止 OwlAgent.cmd', '启动 OwlAgent.cmd', '停止.cmd', '双击看首屏.cmd',
    'data\\app', '%USERPROFILE%\\.owlagent\\app', 'OWLAGENT_APP_DATA', 'supervisor.log', 'backend-boot.out']) {
    assert.ok(page.state.status.textContent.includes(part), part);
  }
});

test('读取端口时恰好遇到空文件，重新读取期间不访问上次的地址', () => {
  const page = open({ note: 8991 });
  const before = page.state.probes.slice();
  page.state.note = undefined;
  page.later();
  const waiting = page.state.probes.slice();
  page.state.note = 8992;
  const nextPort = page.tick();
  const broken = open({ note: 8993 });
  broken.state.note = undefined;
  for (let i = 0; i < 5; i++) broken.later();
  assert.deepEqual({
    before, waiting, nextPort, recovered: page.state.probes, failed: broken.state.probes,
    explained: /没能检查运行状态/.test(broken.state.status.textContent),
  }, {
    before: ['8991'], waiting: ['8991'], nextPort: '8992', recovered: ['8991', '8992'],
    failed: ['8993'], explained: true,
  });
});
