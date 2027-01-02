// 在静态构建上跑真实页面，所有请求都在本地拦截。授权、设备和录制器都用替身。
import assert from 'node:assert/strict';
import { resolve, sep } from 'node:path';
import { existsSync } from 'node:fs';
import { chromium, webkit } from 'playwright';

const dist = resolve(process.argv[2] || 'apps/frontend/dist');
const origin = 'http://127.0.0.1:52184';
const user = { username: 'test', role: 'admin', permissions: {} };
const replies = {
  '/api/bootstrap/state': { loginRequired: false, ready: true },
  '/api/auth/bootstrap-token': { hasModel: true, token: 'test', user },
  '/api/auth/me': { user },
  '/api/models/state': { hasModel: true },
  '/api/chat/conversations': { conversations: [] },
  '/api/models/chat-picker': { groups: [] },
  '/api/studio/recordings': { recordings: [] },
};

function devices() {
  const state = window.captureTest = { requests: [], tracks: [], starts: 0, recorders: [] };
  class Track {
    readyState = 'live';
    constructor(kind) { this.kind = kind; state.tracks.push(this); }
    getSettings() { return { displaySurface: 'window', width: 800, height: 600, frameRate: 30 }; }
    stop() { this.readyState = 'ended'; }
    end() { this.stop(); this.onended?.(); }
  }
  class Stream {
    constructor(tracks = []) { this.tracks = [...tracks]; }
    getTracks() { return [...this.tracks]; }
    getVideoTracks() { return this.tracks.filter(t => t.kind === 'video'); }
    getAudioTracks() { return this.tracks.filter(t => t.kind === 'audio'); }
    addTrack(t) { this.tracks.push(t); }
  }
  class Recorder {
    static isTypeSupported() { return true; }
    state = 'inactive';
    mimeType = 'video/webm';
    constructor() { state.recorders.push(this); }
    start() {
      if (++state.starts === state.failAt) throw new Error('测试中断');
      this.state = 'recording';
    }
    stop() {
      this.state = 'inactive';
      if (state.deferCam && this === state.recorders[1]) state.endCam = () => this.onstop?.();
      else queueMicrotask(() => this.onstop?.());
    }
  }
  const request = (name, kinds) => new Promise((resolve, reject) => {
    state.requests.push({ name, grant: () => resolve(new Stream(kinds.map(x => new Track(x)))), reject });
  });
  Object.defineProperty(navigator, 'mediaDevices', { value: {
    getDisplayMedia: () => request('screen', ['video']),
    getUserMedia: opt => request(opt.video ? 'camera' : 'mic', [opt.video && 'video', opt.audio && 'audio'].filter(Boolean)),
  } });
  window.MediaStream = Stream;
  window.MediaRecorder = Recorder;
}

async function scenario(browser, kind) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(15000);
  await page.addInitScript(devices);
  await page.routeWebSocket('**/*', socket => socket.onMessage(() => {}));
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.startsWith('/api/')) return route.fulfill({ json: replies[url.pathname] || {} });
    const file = resolve(dist, '.' + (url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname)));
    if (!file.startsWith(dist + sep) || !existsSync(file)) return route.abort();
    return route.fulfill({ path: file });
  });
  const sheet = page.locator('[data-sheet="studio"]');
  const button = sheet.getByRole('button', { name: '开始录制', exact: true });
  const close = () => sheet.locator('.ph .x').click();
  const requested = (i, name) => page.waitForFunction(([index, expected]) =>
    window.captureTest.requests[index]?.name === expected, [i, name]);
  async function grant(i, name) {
    await requested(i, name);
    await page.evaluate(index => window.captureTest.requests[index].grant(), i);
  }
  function snapshot() {
    return page.evaluate(() => {
      const s = window.captureTest;
      return { requests: s.requests.map(q => q.name), live: s.tracks.filter(t => t.readyState === 'live').length,
        starts: s.starts, active: s.recorders.filter(r => r.state !== 'inactive').length };
    });
  }
  try {
    await page.goto(origin + '/?open=studio#/', { waitUntil: 'domcontentloaded' });
    await button.waitFor();
    const cam = kind.startsWith('camera') || kind === 'dual-start-error';
    const mic = kind === 'mic-close' || cam || kind === 'ended';
    const checks = sheet.locator('.field input[type="checkbox"]');
    await checks.nth(0).setChecked(mic);
    await checks.nth(1).setChecked(cam);
    await button.click();
    await requested(0, 'screen');
    if (kind === 'screen-close') {
      await close();
      await sheet.waitFor({ state: 'detached' });
      await grant(0, 'screen');
    } else if (kind === 'database-close') {
      await page.evaluate(() => {
        const s = window.captureTest;
        const open = IDBFactory.prototype.open;
        s.db = { writes: 0, closed: 0 };
        IDBFactory.prototype.open = function (name, ...args) {
          if (name !== 'owlagent-rec-recovery') return open.call(this, name, ...args);
          IDBFactory.prototype.open = open;
          const request = { result: {
            close() { s.db.closed++; },
            transaction() { s.db.writes++; throw new Error('不应写入已取消的录制'); },
          } };
          s.finishDb = () => request.onsuccess();
          return request;
        };
      });
      await grant(0, 'screen');
      await page.waitForFunction(() => !!window.captureTest.finishDb);
      await close();
      await sheet.waitFor({ state: 'detached' });
      assert.equal((await snapshot()).live, 0, '不能等数据库就绪才释放设备');
      await page.evaluate(() => window.captureTest.finishDb());
      assert.deepEqual(await page.evaluate(() => window.captureTest.db), { writes: 0, closed: 1 });
    } else if (kind === 'repeat') {
      await page.evaluate(() => document.querySelector('[data-sheet="studio"] .recrow .primary')?.click());
      assert.equal((await snapshot()).requests.length, 1, '重复点击不应再次索取屏幕授权');
      await sheet.getByRole('button', { name: '取消准备' }).click();
      await button.click();
      await requested(1, 'screen');
      await grant(0, 'screen');
      await grant(1, 'screen');
      await page.locator('.countdown').waitFor();
      assert.equal((await snapshot()).live, 1);
      await page.locator('.countdown button').click();
    } else {
      await grant(0, 'screen');
      if (mic) {
        const device = cam ? 'camera' : 'mic';
        await requested(1, device);
        if (kind.endsWith('-close')) {
          await close();
          await sheet.waitFor({ state: 'detached' });
        } else if (kind === 'ended') {
          await page.evaluate(() => window.captureTest.tracks[0].end());
        } else if (kind === 'camera-tab') {
          await sheet.getByRole('button', { name: '录音转字幕' }).click();
        }
        await grant(1, device);
      }
      if (kind === 'dual-start-error') {
        await page.evaluate(() => { window.captureTest.failAt = 2; });
        await page.waitForFunction(() => window.captureTest.starts === 2);
        await button.waitFor();
      } else if (kind.endsWith('-record')) {
        await sheet.locator('.recrow.recording').waitFor();
        const started = await snapshot();
        assert.equal(started.active, cam ? 2 : 1);
        await close();
        await page.locator('.rec-return-chip').waitFor();
        assert.deepEqual(await snapshot(), started, '收起面板要保留正在进行的录制');
        await page.locator('.rec-return-chip').click();
        if (cam) await page.evaluate(() => { window.captureTest.deferCam = true; });
        await sheet.locator('.stopbtn').click();
        if (cam) {
          await page.waitForFunction(() => !!window.captureTest.endCam);
          assert.equal(await button.count(), 0, '摄像头还未收尾时不能再次开始录制');
          await page.evaluate(() => window.captureTest.endCam());
        }
        await button.waitFor();
      }
    }
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true)))));
    const result = await snapshot();
    assert.equal(result.live, 0, kind + ' 残留设备轨道 ' + JSON.stringify(result));
    assert.equal(result.active, 0);
    assert.equal(result.starts, kind === 'dual-start-error' ? 2 : kind.endsWith('-record') ? (cam ? 2 : 1) : 0);
    assert.equal(result.requests.length, kind === 'repeat' || mic ? 2 : 1);
    assert.equal(await page.locator('.countdown').count(), 0);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

const cases = ['database-close', 'screen-close', 'camera-close', 'mic-close', 'camera-tab', 'ended', 'repeat', 'dual-start-error', 'screen-record', 'camera-record'];
let failed = 0;
const selected = process.argv[3] || 'both';
assert.ok(['chromium', 'webkit', 'both'].includes(selected), 'expected chromium, webkit or both');
for (const type of [chromium, webkit].filter(b => selected === 'both' || selected === b.name())) {
  const browser = await type.launch({ executablePath: type === chromium ? process.env.OWLAGENT_TEST_CHROME || undefined : undefined });
  try {
    for (const kind of cases) {
      try { await scenario(browser, kind); console.log('PASS', type.name(), kind); }
      catch (error) { failed++; console.error('FAIL', type.name(), kind, error); }
    }
  } finally { await browser.close(); }
}
if (failed) process.exitCode = 1;
