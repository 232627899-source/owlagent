// 火山方舟套餐·Harness 工具开关（豆包搜索 / 专业数据集）·真服务端到端自检（rule 7e「build→dist→隔离启动→真打接口」）。
//
// 为什么单独有这一支：regression.test.ts 里的 harness 测试是直调 ModelStore.getHarness/setHarness()——**绕过了 HTTP 路由层**。
//   鉴权中间件、请求体解析、VALID_HARNESS 白名单校验、/providers 回传 harness 的 JSON 形状……这些只被源码门禁(正则)钉着、
//   从没被真正跑起来执行过（tsx 单测＝绿，但≠真能用）。血泪：加了路由只跑 npm test 没 build→旧 dist 没路由→真机 404。
//   本脚本：建临时数据根 + 写静态令牌 → spawn 真正的 dist/index.js → 轮询起活 → fetch 真打 /api/models/harness 断言 → 收摊清场。
//
// 跑法：先 `npm run build`，再 `node test/e2e-harness.mjs`。退出码：全过 0；有失败 1；起服务/环境异常 2。绝不污染用户真实数据根。
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_ENTRY = path.join(BACKEND_ROOT, 'dist', 'index.js');

let pass = 0, fail = 0;
const fails = [];
function ok(cond, label) {
  if (cond) { pass++; console.log('  PASS', label); }
  else { fail++; fails.push(label); console.log('  FAIL', label); }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

async function waitReady(base, ms = 30000) {
  const t0 = Date.now();
  for (;;) {
    try {
      const r = await fetch(base + '/api/models/providers');
      if (r.status === 401 || r.status === 200) return true;
    } catch { /* 还没起 */ }
    if (Date.now() - t0 > ms) return false;
    await new Promise((r) => setTimeout(r, 300));
  }
}

async function main() {
  const PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  const TOKEN = 'e2e-harness-' + Math.random().toString(16).slice(2) + Math.random().toString(16).slice(2);
  const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };

  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-harness-'));
  const appData = path.join(dataRoot, 'app');
  const agentData = path.join(dataRoot, 'agent');
  mkdirSync(appData, { recursive: true });
  mkdirSync(agentData, { recursive: true });
  // 写静态令牌（本地模式鉴权链认它）——必须在 spawn 之前落到 <appData>/.token
  writeFileSync(path.join(appData, '.token'), TOKEN, 'utf8');

  const child = spawn(process.execPath, [DIST_ENTRY], {
    cwd: BACKEND_ROOT,
    env: {
      ...process.env,
      OWLAGENT_APP_DATA: appData,
      OWLAGENT_AGENT_DATA: agentData,
      OWLAGENT_PORT: String(PORT),
      OWLAGENT_HOST: '127.0.0.1',
      OWLAGENT_PUBLIC_MODE: '', // 本地模式：静态令牌生效
    },
    stdio: 'ignore',
  });
  let childExited = false;
  child.on('exit', () => { childExited = true; });

  const teardown = () => {
    try { if (!childExited) child.kill(); } catch { /* ignore */ }
    try { rmSync(dataRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  };

  try {
    const ready = await waitReady(BASE);
    if (!ready) { console.error('SERVER_NOT_READY'); teardown(); process.exit(2); }

    const api = async (m, p, b) => {
      const r = await fetch(BASE + p, { method: m, headers: H, body: b ? JSON.stringify(b) : undefined });
      let j = null; try { j = await r.json(); } catch { /* 非 JSON */ }
      return { status: r.status, j };
    };

    console.log('\n【火山方舟套餐·Harness 工具开关·真 HTTP 端到端】豆包搜索 / 专业数据集 开关往返 + 白名单 + 持久 + /providers 回显');

    // ① 无令牌 → 401：证路由真注册进 dist 且有鉴权守卫（破"旧 dist 没路由→404"陷阱）
    {
      const r = await fetch(BASE + '/api/models/harness', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tool: 'doubaoSearch', on: true }) });
      ok(r.status === 401, `无令牌 POST /api/models/harness → 401（路由已注册且守卫·非 404·实际 ${r.status}）`);
    }

    // ② /providers 默认回传两开关都关
    {
      const r = await api('GET', '/api/models/providers');
      ok(r.status === 200, `带令牌 GET /api/models/providers → 200（实际 ${r.status}）`);
      ok(r.j?.harness && r.j.harness.doubaoSearch === false && r.j.harness.proDataset === false, `默认 harness={doubaoSearch:false,proDataset:false}（进页面即回显·未设过都关）`);
    }

    // ③ 开豆包搜索 → 200 且只它为真
    {
      const r = await api('POST', '/api/models/harness', { tool: 'doubaoSearch', on: true });
      ok(r.status === 200 && r.j?.ok === true, `开豆包搜索 → 200 ok=true（实际 ${r.status}）`);
      ok(r.j?.harness?.doubaoSearch === true && r.j?.harness?.proDataset === false, `回显 doubaoSearch=true、proDataset 仍 false`);
    }

    // ④ 换一次 GET /providers 仍在 → 真落库、跨请求持久
    {
      const r = await api('GET', '/api/models/providers');
      ok(r.j?.harness?.doubaoSearch === true, `★换请求 GET /providers 仍回 doubaoSearch=true（真写进 models.json、非只在内存）`);
    }

    // ⑤ 再开专业数据集 → 两个各自独立、互不干扰
    {
      const r = await api('POST', '/api/models/harness', { tool: 'proDataset', on: true });
      ok(r.j?.harness?.doubaoSearch === true && r.j?.harness?.proDataset === true, `再开专业数据集 → 两开关各自独立都为真`);
    }

    // ⑥ 关豆包搜索 → 只剩专业数据集
    {
      const r = await api('POST', '/api/models/harness', { tool: 'doubaoSearch', on: false });
      ok(r.j?.harness?.doubaoSearch === false && r.j?.harness?.proDataset === true, `关豆包搜索 → 只剩专业数据集为真`);
    }

    // ⑦ 未知工具名 → 400（VALID_HARNESS 白名单挡）
    {
      const r = await api('POST', '/api/models/harness', { tool: 'notARealTool', on: true });
      ok(r.status === 400, `未知工具名 → 400（VALID_HARNESS 白名单校验·实际 ${r.status}）`);
    }

    // ⑧ 缺 tool → 400
    {
      const r = await api('POST', '/api/models/harness', { on: true });
      ok(r.status === 400, `缺 tool 字段 → 400（实际 ${r.status}）`);
    }

    // ⑨ 全关 → 都 false（且不影响未知工具被拒的语义）
    {
      await api('POST', '/api/models/harness', { tool: 'proDataset', on: false });
      const r = await api('GET', '/api/models/providers');
      ok(r.j?.harness?.doubaoSearch === false && r.j?.harness?.proDataset === false, `全关 → GET /providers 回两开关都 false`);
    }

    console.log(`\n==== 火山方舟套餐 Harness 开关·真服务E2E：${pass} 通过 / ${fail} 失败 ====`);
    teardown();
    if (fail) { console.log('失败项：\n - ' + fails.join('\n - ')); process.exit(1); }
    process.exit(0);
  } catch (e) {
    console.error('HARNESS_ERROR', e);
    teardown();
    process.exit(2);
  }
}

main();
