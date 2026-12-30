// 中转站多模态「全面参数配置 + 选中即备注功能用法」·真服务端到端自检（rule 7e「build→dist→隔离启动→真打接口」）。
//
// 用户 2026-07-03「把多模态大模型的所有功能都配置进去」：选中某中转站（灵刻）媒体模型 → 前端取回平台完整 schema
//   （备注全部功能与用法 + 渲染参数表单）、把值按 providerId→modelId 存起来，对话/改图/朗读/试听时随该模型下发生效。
//
// 为什么要这一支真服务测：新加的两个端点（POST /api/models/media-schema、POST /api/models/media-params）**只有真 spawn dist
//   才验得到「路由真注册进 dist（破『加了路由只跑 npm test 没 build→旧 dist 没路由→真机 404』陷阱）、401 守卫、参数不全 400、
//   找不到服务商 400、非中转站服务商取不到 schema 时 200{schema:null}（合法·前端退回静态说明绝不编造）、参数存取真往返落盘」。
//   存储层的清洗/清空/不留空壳已由 regression.test.ts 单测钉死；本脚本专攻**真 HTTP 契约 + 端到端往返**。
//   若设了环境变量 OWL_TEST_KEY（中转站 lk888 密钥），额外真连平台验证「灵刻媒体模型能取回非空 schema（params 数组）」。
//
// 跑法：先 `npm run build`，再 `node test/e2e-media-params.mjs`（已封装成 `npm run e2e:mediaparams`，内部会先 build）。
// 退出码：全过 0；有失败 1；起服务/环境异常 2。绝不污染用户真实数据根（全程隔离在系统临时目录）。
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
      const r = await fetch(base + '/api/chat/conversations');
      if (r.status === 401 || r.status === 200) return true;
    } catch { /* 还没起 */ }
    if (Date.now() - t0 > ms) return false;
    await new Promise((r) => setTimeout(r, 300));
  }
}

async function main() {
  const PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  const TOKEN = 'e2e-mp-' + Math.random().toString(16).slice(2) + Math.random().toString(16).slice(2);
  const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };

  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-mp-'));
  const appData = path.join(dataRoot, 'app');
  const agentData = path.join(dataRoot, 'agent');
  mkdirSync(appData, { recursive: true });
  mkdirSync(agentData, { recursive: true });
  writeFileSync(path.join(appData, '.token'), TOKEN, 'utf8'); // 静态令牌（本地模式鉴权链认它）

  const child = spawn(process.execPath, [DIST_ENTRY], {
    cwd: BACKEND_ROOT,
    env: {
      ...process.env,
      OWLAGENT_APP_DATA: appData,
      OWLAGENT_AGENT_DATA: agentData,
      OWLAGENT_PORT: String(PORT),
      OWLAGENT_HOST: '127.0.0.1',
      OWLAGENT_PUBLIC_MODE: '',
      OWLAGENT_AUTOSTART_MM: '0',
    },
    stdio: 'ignore',
  });
  let childExited = false;
  child.on('exit', () => { childExited = true; });
  const teardown = () => new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      try { rmSync(dataRoot, { recursive: true, force: true }); } catch { /* ignore */ }
      resolve();
    };
    if (childExited) { done(); return; }
    child.once('exit', done);
    setTimeout(done, 3000);
    try { child.kill(); } catch { done(); }
  });

  try {
    const ready = await waitReady(BASE);
    if (!ready) { console.error('SERVER_NOT_READY'); await teardown(); process.exit(2); }

    const api = async (m, p, b) => {
      const r = await fetch(BASE + p, { method: m, headers: H, body: b ? JSON.stringify(b) : undefined });
      const ct = r.headers.get('content-type') || '';
      let j = null; if (ct.includes('application/json')) { try { j = await r.json(); } catch { /* 非 JSON */ } }
      return { status: r.status, j, ct };
    };

    console.log('\n【中转站媒体·取回平台功能与参数定义】POST /api/models/media-schema');
    {
      const noTok = await fetch(BASE + '/api/models/media-schema', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ providerId: 'x', modelId: 'y' }) });
      ok(noTok.status === 401, `① 无令牌 → 401（路由已注册进 dist 且守卫·非 404·破"旧 dist 没路由"陷阱·实际 ${noTok.status}）`);

      const miss = await api('POST', '/api/models/media-schema', { providerId: '', modelId: '' });
      ok(miss.status === 400, `② 参数不全 → 400（实际 ${miss.status}）`);

      const nf = await api('POST', '/api/models/media-schema', { providerId: 'no-such-provider', modelId: 'doubao-tts-2.0' });
      ok(nf.status === 400 && nf.j && /服务商/.test(nf.j.error || ''), `③ 服务商不存在 → 400 且说清"找不到该服务商"（实际 ${nf.status} ${JSON.stringify(nf.j)}）`);
    }

    // 先建一个**非中转站**服务商（DeepSeek）——取 schema 必为 null（合法·前端退回静态说明），HTTP 契约照常
    console.log('\n【非中转站服务商：schema 合法地为 null（绝不编造参数）】');
    let dsId = '';
    {
      const created = await api('POST', '/api/models/providers', { type: 'openai-compatible', name: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', models: ['deepseek-chat'], apiKey: 'KEY-DS' });
      ok(created.status === 200 && created.j && created.j.provider && created.j.provider.id, `④ 建 DeepSeek 服务商成功（实际 ${created.status}）`);
      dsId = created.j?.provider?.id || '';

      const sch = await api('POST', '/api/models/media-schema', { providerId: dsId, modelId: 'deepseek-chat' });
      ok(sch.status === 200, `⑤ 取 schema → 200（实际 ${sch.status}）`);
      ok(sch.j && sch.j.schema === null, `⑥ ★非中转站 → schema:null（合法·引擎跑通即返回 null·前端据此退回静态说明·绝不编造参数·实际 schema=${JSON.stringify(sch.j?.schema)}）`);
      ok(sch.j && sch.j.params && Object.keys(sch.j.params).length === 0, `⑦ 还没存过参数 → params:{}（实际 ${JSON.stringify(sch.j?.params)}）`);
    }

    console.log('\n【保存全面参数 + 只留基本类型 + 端到端往返落盘】POST /api/models/media-params');
    {
      const noTok = await fetch(BASE + '/api/models/media-params', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ providerId: dsId, modelId: 'deepseek-chat', params: {} }) });
      ok(noTok.status === 401, `⑧ 无令牌 → 401（路由已注册进 dist 且守卫·非 404·实际 ${noTok.status}）`);

      const miss = await api('POST', '/api/models/media-params', { providerId: '', modelId: '' });
      ok(miss.status === 400, `⑨ 参数不全 → 400（实际 ${miss.status}）`);

      // 混入对象/数组/null → 只应留下字符串/数字/布尔（引擎侧再按 schema 二次校验）
      const save = await api('POST', '/api/models/media-params', { providerId: dsId, modelId: 'deepseek-chat', params: { voice: 'zhixiaobai', speed: 1.2, stream: true, bad_obj: { a: 1 }, bad_arr: [1, 2], bad_null: null } });
      ok(save.status === 200 && save.j && save.j.ok === true, `⑩ 保存 → 200 {ok:true}（实际 ${save.status}）`);
      ok(save.j && JSON.stringify(save.j.params) === JSON.stringify({ voice: 'zhixiaobai', speed: 1.2, stream: true }), `⑪ ★只留基本类型值（对象/数组/null 一律丢）·回执 params=${JSON.stringify(save.j?.params)}`);

      // 端到端往返：再取 schema，params 应带回刚存的值（真写进 models.json、跨请求可读）
      const back = await api('POST', '/api/models/media-schema', { providerId: dsId, modelId: 'deepseek-chat' });
      ok(back.j && JSON.stringify(back.j.params) === JSON.stringify({ voice: 'zhixiaobai', speed: 1.2, stream: true }), `⑫ ★端到端往返：media-schema 带回刚存的 params（真落盘·实际 ${JSON.stringify(back.j?.params)}）`);

      // 空对象＝清除该模型这条
      const clear = await api('POST', '/api/models/media-params', { providerId: dsId, modelId: 'deepseek-chat', params: {} });
      ok(clear.status === 200 && clear.j && clear.j.ok === true && Object.keys(clear.j.params || {}).length === 0, `⑬ 传空对象＝清除 → 200 {ok:true, params:{}}（实际 ${JSON.stringify(clear.j)}）`);

      const gone = await api('POST', '/api/models/media-schema', { providerId: dsId, modelId: 'deepseek-chat' });
      ok(gone.j && Object.keys(gone.j.params || {}).length === 0, `⑭ 清除后 media-schema 的 params 又变回空（实际 ${JSON.stringify(gone.j?.params)}）`);
    }

    // 可选：设了 OWL_TEST_KEY 才真连中转站平台，验证「灵刻媒体模型取回非空 schema（params 数组）」
    const relayKey = process.env.OWL_TEST_KEY;
    if (relayKey) {
      console.log('\n【真连中转站（灵刻 lk888）：取回非空 schema 与参数定义】（OWL_TEST_KEY 已设）');
      const model = process.env.OWL_TEST_MEDIA_MODEL || 'doubao-tts-2.0';
      const created = await api('POST', '/api/models/providers', { type: 'openai-compatible', name: '灵刻', baseURL: 'https://api.lk888.ai/v1', models: [model], apiKey: relayKey });
      const lkId = created.j?.provider?.id || '';
      ok(!!lkId, `⑮ 建灵刻服务商成功`);
      const sch = await api('POST', '/api/models/media-schema', { providerId: lkId, modelId: model });
      ok(sch.status === 200 && sch.j && sch.j.schema && typeof sch.j.schema === 'object', `⑯ ★真连平台取回非空 schema（实际 schema ${sch.j?.schema ? '非空' : 'null'}）`);
      ok(sch.j && sch.j.schema && Array.isArray(sch.j.schema.params), `⑰ schema.params 是数组（含 ${sch.j?.schema?.params?.length ?? 0} 个可配参数·实际备注：${(sch.j?.schema?.description || '').slice(0, 40)}）`);
    } else {
      console.log('\n（未设 OWL_TEST_KEY，跳过真连中转站平台的 schema 取回验证——HTTP 契约与往返已由上面确定性覆盖）');
    }

    console.log(`\n==== 中转站媒体全面参数·真服务E2E：${pass} 通过 / ${fail} 失败 ====`);
    await teardown();
    if (fail) console.log('失败项：\n - ' + fails.join('\n - '));
    process.exitCode = fail ? 1 : 0;
  } catch (e) {
    console.error('HARNESS_ERROR', e);
    await teardown();
    process.exitCode = 2;
  }
}

main();
