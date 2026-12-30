/**
 * ★T11 · 「上次异常退出」从落盘记录一路走到用户眼前（2026-09-10）。
 *
 * 为什么要这条：崩溃取证这条链此前**写了没人读**——监督器早就把「上次为什么退出」落了盘，
 * 后端也从 /api/health 透了出来，但对话首屏一个字都不提示，用户只知道「刚才怎么没了」。
 * 所以这里两头都真跑一遍，谁断了都当场红：
 *
 *  ① 后端这半：在**隔离的数据根**里真起一遍最小应用、真发 HTTP——
 *     盘上有记录 → /api/health 回体里真的带 lastAbnormalExit；
 *     真发一次「知道了」→ 回体里不再带、seenAt 真落了盘；
 *     再起一遍（模拟刷新/重开）→ 还是不带（确认过就不该重复打扰）。
 *     刻意起子进程：数据根靠环境变量在**模块加载前**定死（否则会读到真机数据根），
 *     且最小应用会拉起调度器/向量线程等常驻句柄，跑完得整个进程收走。
 *
 *  ② 前端这半：真造一份 /api/health 回体喂给后端守望（chatDeliveries 的 backendWatchTick），
 *     真看它有没有把记录接住，再真调横幅的显隐判定与文案——不是读源码找字符串。
 *
 * 隔离纪律：数据根是临时目录（绝不碰真机 data/）、端口取 0（绝不碰 8787）、OWLAGENT_WER_DUMPS=0
 * （绝不往这台机器的注册表写一个字）。
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  createDeliveries,
  shouldShowLastExitBanner,
  lastExitBannerText,
  lastExitDetail,
  lastExitKey,
  type LastExitInfo,
} from '../../../frontend/src/utils/chatDeliveries.js';
import { ref } from 'vue';
import type { ViewMessage, Conversation } from '../../../frontend/src/utils/conversation.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

// ——————————————————— ① 后端这半：真起最小应用、真发 HTTP ———————————————————

/** 子进程里跑的活：起一遍最小应用 → 探 /api/health → （按需）真发一次「知道了」→ 再探一遍。
 *  写成 .mjs 是因为它只负责跑，不需要类型；导入的 .ts 由 --import tsx 现编。 */
const HARNESS = [
  "import fs from 'node:fs';",
  "import path from 'node:path';",
  "import http from 'node:http';",
  "import { pathToFileURL } from 'node:url';",
  'const REPO = process.env.OWL_T11_REPO;',
  'const APP = process.env.OWLAGENT_APP_DATA;',
  'const imp = (rel) => import(pathToFileURL(path.join(REPO, rel)).href);',
  'const out = {};',
  "const boot = await imp('apps/backend/src/server/bootstrap.ts');",
  "const paths = await imp('apps/backend/src/config/paths.ts');",
  "const svc = await imp('apps/backend/src/auth/service.ts');",
  'const roots = paths.resolveDataRoots();',
  'const auth = new svc.AuthService(roots.appDataRoot, { publicMode: false });',
  'auth.init();',
  'const token = auth.tokens.getStaticToken();',
  'const { app, loadRoutes } = boot.createMinimalApp(roots, auth);',
  'await loadRoutes();',
  'const server = http.createServer(app);',
  "await new Promise((r) => server.listen(0, '127.0.0.1', () => r()));",
  'const port = server.address().port;',
  'const health = async () => (await fetch(`http://127.0.0.1:${port}/api/health`)).json();',
  'out.before = (await health()).lastAbnormalExit ?? null;',
  "if (process.env.OWL_T11_ACK === '1') {",
  '  const r = await fetch(`http://127.0.0.1:${port}/api/chat/system/last-exit/ack`, {',
  "    method: 'POST',",
  "    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },",
  "    body: '{}',",
  '  });',
  '  out.ackStatus = r.status;',
  '  out.after = (await health()).lastAbnormalExit ?? null;',
  "  try { out.seenAt = JSON.parse(fs.readFileSync(path.join(APP, 'diagnostics', 'last-exit.json'), 'utf8')).seenAt ?? null; } catch { out.seenAt = null; }",
  '}',
  "console.log('__T11__' + JSON.stringify(out));",
  'process.exit(0);',
].join('\n');

const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-t11-banner-'));
after(() => {
  try {
    fs.rmSync(workRoot, { recursive: true, force: true });
  } catch {
    /* 还被占用就留着——临时目录由系统回收，绝不因为清理失败把绿的判成红的 */
  }
});

interface HarnessOut {
  before: LastExitInfo | null;
  ackStatus?: number;
  after?: LastExitInfo | null;
  seenAt?: number | null;
}

function runHarness(appData: string, agentData: string, ack: boolean): HarnessOut {
  const harness = path.join(workRoot, 'harness.mjs');
  fs.writeFileSync(harness, HARNESS, 'utf8');
  const r = spawnSync(process.execPath, ['--import', 'tsx', harness], {
    cwd: REPO, // 'tsx' 从仓库 node_modules 解析
    encoding: 'utf8',
    timeout: 180_000,
    windowsHide: true,
    env: {
      ...process.env,
      OWL_T11_REPO: REPO,
      OWL_T11_ACK: ack ? '1' : '0',
      // 数据根必须在**模块加载前**定死：paths.ts 读的就是这两个环境变量，晚一步就会落到真机数据根上
      OWLAGENT_APP_DATA: appData,
      OWLAGENT_AGENT_DATA: agentData,
      OWLAGENT_HOME: REPO,
      OWLAGENT_PUBLIC_MODE: '0',
      OWLAGENT_WER_DUMPS: '0', // 门禁绝不往这台机器的注册表写一个字
    },
  });
  const line = String(r.stdout || '').split('\n').find((l) => l.includes('__T11__'));
  assert.ok(
    line,
    `子进程没给出结果（code=${r.status}）\nstdout 尾部：${String(r.stdout || '').slice(-800)}\nstderr 尾部：${String(r.stderr || '').slice(-800)}`,
  );
  return JSON.parse(line.slice(line.indexOf('__T11__') + '__T11__'.length)) as HarnessOut;
}

test('T11 后端：盘上有「上次异常退出」→ /api/health 回体里真的带上它；点过「知道了」之后不再带，重开也不带', () => {
  const appData = path.join(workRoot, 'case1', 'app');
  const agentData = path.join(workRoot, 'case1', 'agent');
  fs.mkdirSync(path.join(appData, 'diagnostics'), { recursive: true });
  fs.mkdirSync(agentData, { recursive: true });
  const at = Date.now() - 60_000;
  const dir = path.join(appData, 'diagnostics', 'exit-70-fatal-2026-09-10T00-00-00-000Z');
  fs.mkdirSync(dir, { recursive: true });
  // 监督器落的那份记录（刻意不写 seenAt＝还没人确认过）
  fs.writeFileSync(
    path.join(appData, 'diagnostics', 'last-exit.json'),
    JSON.stringify({ code: 70, at, ranSec: 42, dir, kind: 'fatal', label: '致命异常' }),
    'utf8',
  );

  const first = runHarness(appData, agentData, true);
  assert.ok(first.before, '盘上有一条没人确认过的记录时，/api/health 必须把它带出来（否则界面无从知道上次崩过）');
  assert.equal(first.before.code, 70);
  assert.equal(first.before.at, at);
  assert.equal(first.before.kind, 'fatal');
  assert.equal(first.before.label, '致命异常');
  // 本机回环探的，取证目录与存活秒数该给（这两项走 memDetail 闸，公开探针拿不到）
  assert.equal(first.before.dir, dir, '本机回环必须拿得到取证目录——用户要靠它找到现场');
  assert.equal(first.before.ranSec, 42);

  assert.equal(first.ackStatus, 200, '「知道了」必须真受理');
  assert.equal(first.after, null, '确认之后同一个接口不该再带这条记录');
  assert.ok(typeof first.seenAt === 'number' && first.seenAt > 0, 'seenAt 必须真落到盘上，否则换台设备/刷新还会再弹');

  // 重开一次（等价于刷新页面、重启程序）：确认过的记录不该再冒出来
  const second = runHarness(appData, agentData, false);
  assert.equal(second.before, null, '确认过的记录重开后不许重复弹');
});

// ——————————————————— ② 前端这半：真喂回体、真跑守望、真判横幅 ———————————————————

/** 造一个只够 backendWatchTick 跑起来的壳：它只碰 backendDown/supervisorMissing/diskLow/lastExit 这几格。 */
function makeDeliveries(healthBody: Record<string, unknown>) {
  const lastExit = ref<LastExitInfo | null>(null);
  const backendDown = ref(false);
  const supervisorMissing = ref(false);
  const diskLow = ref<{ tier: string; freeBytes?: number; totalBytes?: number } | null>(null);
  const systemAlerts = ref<Array<{ key: string; text: string; at: number }>>([]);
  const issueUnread = ref(0);
  // 浏览器里 backendWatchTick 用 window 上的定时器给探活加 4 秒上限；node 里没有 window，给一个最小替身。
  Object.assign(globalThis, { window: { setTimeout, clearTimeout } });
  globalThis.fetch = async (): Promise<Response> =>
    new Response(JSON.stringify(healthBody), { status: 200, headers: { 'content-type': 'application/json' } });
  const d = createDeliveries({
    messages: ref<ViewMessage[]>([]),
    conversations: ref<Conversation[]>([]),
    currentId: ref(''),
    showToast: () => {},
    scrollToBottom: () => {},
    saveConversations: async () => {},
    MAX_CONVERSATIONS: 300,
    backendDown,
    supervisorMissing,
    mediaUnavailable: ref(false),
    persistConv: () => {},
    scheduledPreviews: {},
    ensureConvLoaded: async () => null,
    systemAlerts,
    diskLow,
    lastExit,
    issueUnread,
  });
  return { d, lastExit, systemAlerts, backendDown, issueUnread };
}

test('T11 前端：/api/health 报了上次异常退出 → 后端守望真把它接住，横幅该亮就亮', async () => {
  const at = Date.now() - 30_000;
  const rec = { code: 70, at, kind: 'fatal', label: '致命异常', dir: 'D:\\某处\\diagnostics\\exit-70-fatal', ranSec: 42 };
  const { d, lastExit, systemAlerts, backendDown } = makeDeliveries({ ok: true, lastAbnormalExit: rec });

  await d.backendWatchTick();
  assert.equal(backendDown.value, false, '探通了就不该报失联');
  assert.deepEqual(lastExit.value, rec, '回体里带了记录，守望必须原样接住（前端不做任何过滤）');
  assert.equal(shouldShowLastExitBanner(lastExit.value, '', systemAlerts.value), true, '没人确认过就该亮横幅');

  // 文案是给人看的：说清「不是正常关的」和「现场在哪个文件夹」，退出码这类编号不进正文
  const text = lastExitBannerText(lastExit.value!);
  assert.ok(text.includes('不是正常关闭'), '得先把「上次是意外没的」说清楚');
  assert.match(text, /隐藏个人信息和密钥.*只分享必要的片段/);
  assert.doesNotMatch(text, /把那个文件夹发给/);
  assert.ok(text.includes(rec.dir), '得告诉用户现场记录在哪个文件夹');
  // 「退出码 70」这种编号只该在悬停细节里；正文里不出现（取证目录名本身带 70 是路径，不算黑话）
  assert.ok(!text.includes('exit=') && !text.includes('退出码'), '正文里不许出现退出码这类黑话');
  assert.ok(lastExitDetail(lastExit.value!).includes('退出码 70'), '编号该给技术支持看得到（悬停细节里）');

  // 点过「知道了」（本地按这一次的身份记下）→ 收起；再崩一次换了身份 → 照样提醒
  const dismissed = lastExitKey(lastExit.value!);
  assert.equal(shouldShowLastExitBanner(lastExit.value, dismissed, []), false, '关掉的就是这一次，不该再亮');
  assert.equal(
    shouldShowLastExitBanner({ ...rec, at: at + 5_000 }, dismissed, []),
    true,
    '再崩一次是另一回事——绝不因为关过一次就从此闭嘴',
  );
});

test('T11 前端：一键重启不冒充「意外退出」；同一次崩溃已有系统告警在页面上时不弹第二条', async () => {
  // ① 用户自己按的一键重启（kind=restart）：监督器照样留了取证目录，但它不是「意外没的」，不许提示
  const restart = { code: 71, at: Date.now(), kind: 'restart', label: '一键重启', dir: 'D:\\某处\\exit-71-restart' };
  const a = makeDeliveries({ ok: true, lastAbnormalExit: restart });
  await a.d.backendWatchTick();
  assert.deepEqual(a.lastExit.value, restart, '记录照样接住（要查随时查得到）');
  assert.equal(shouldShowLastExitBanner(a.lastExit.value, '', []), false, '一键重启绝不许被说成「意外退出」');

  // ② 同一次崩溃的系统告警已经渲染成横幅了：这条让位，绝不让一次崩溃弹两条
  const crash = { code: 70, at: Date.now(), kind: 'fatal', label: '致命异常', dir: 'D:\\某处\\exit-70-fatal' };
  assert.equal(
    shouldShowLastExitBanner(crash, '', [{ key: 'crash' }]),
    false,
    '告警横幅已经在说同一件事了，这条该让位',
  );
  assert.equal(
    shouldShowLastExitBanner(crash, '', [{ key: 'vpn:node' }, { key: 'disk:low' }]),
    true,
    '别的告警与这次崩溃无关，不该把这条压掉',
  );

  // ③ 后端不带这个字段（上次是干净退出，或刚被确认）→ 守望要把它清掉，横幅当场收起
  const b = makeDeliveries({ ok: true });
  await b.d.backendWatchTick();
  assert.equal(b.lastExit.value, null, '接口不带＝没什么可提醒的');
  assert.equal(shouldShowLastExitBanner(b.lastExit.value, '', []), false);
});
