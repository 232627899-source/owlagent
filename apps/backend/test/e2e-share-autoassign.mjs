// 共享模型·被共享方「自动选中各用途模型」——真服务端到端自检（rule 7e「build→dist→隔离启动→真打接口」）。
//
// 用户 2026-07-01：「共享成功后，被共享的角色或者用户要自动选择已经共享好的各类模型（对话/编程/生图/音乐/视频等），
//   要不然只是共享过去、被共享方没选中模型，还是用不了……用户有时候会忘记选中，导致对话窗口用不了大模型，
//   会以为没有共享成功。」本脚本在**真正的 dist/index.js** 上把这条端到端钉死。
//
// 为什么非真服务不可（regression.test.ts 直调 store.xxx() 绕过了 HTTP 路由层）：
//   · /api/models/share 是否真注册进 dist、401 守卫、共享后**真的调了** autoAssignSharedRoles；
//   · GET /api/models/providers 把 defaultProvider/defaultModel/roles/sharedWithMe 装进同一响应的 JSON 形状；
//   · 「角色＝独立工作区」：同一静态令牌下切换 persona，workspaceKey 随之切换、各角色配置互不串味；
//   这些只有真 spawn dist 才验得到（血泪：加了路由只跑 npm test 没 build→旧 dist 没路由→真机 404「检测请求没成功」）。
//
// 跑法：先 `npm run build`，再 `node test/e2e-share-autoassign.mjs`（已封装成 `npm run e2e:share`，内部先 build）。
// 退出码：全过 0；有失败 1；起服务/环境异常 2。全程隔离在系统临时目录，绝不污染用户真实数据根。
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
  const TOKEN = 'e2e-share-' + Math.random().toString(16).slice(2) + Math.random().toString(16).slice(2);
  const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };

  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-share-'));
  const appData = path.join(dataRoot, 'app');
  const agentData = path.join(dataRoot, 'agent');
  mkdirSync(appData, { recursive: true });
  mkdirSync(agentData, { recursive: true });
  // 写静态令牌（本地模式鉴权链认它＝内置管理员）——必须在 spawn 之前落到 <appData>/.token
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
    // 角色断言小工具：某用途分配是否＝指定服务商 id + 模型。
    const roleEq = (roles, role, pid, model) => !!roles?.[role] && roles[role].providerId === pid && roles[role].model === model;
    // sharedWithMe 里是否有哪条来源的 providers 含某 id（被共享方能在「他人共享给我」里解析出该服务商→选中项真能用）。
    const sharedHas = (shared, pid) => (shared || []).some((s) => (s.providers || []).some((p) => p.id === pid));

    // ===== 第一组：鉴权 + 路由真注册 =====
    console.log('\n【一】鉴权 / 路由真注册进 dist');
    {
      const noTok = await fetch(BASE + '/api/models/providers');
      ok(noTok.status === 401, `(1) 无令牌 GET /api/models/providers → 401（路由已注册且守卫·非 404）`);
      const a = await api('GET', '/api/models/providers');
      ok(a.status === 200 && Array.isArray(a.j.providers), `(2) 带令牌 → 200 且有 providers 数组`);
      const noTokShare = await fetch(BASE + '/api/models/share', { method: 'POST' });
      ok(noTokShare.status === 401, `(3) 无令牌 POST /api/models/share → 401（共享路由已注册·非 404）`);
    }

    // ===== 第二组：建「授权方」服务商（覆盖六大用途：对话/编程/生图/视频/语音/音乐）=====
    console.log('\n【二】授权方（管理员·默认工作区）建一个覆盖六用途的服务商');
    const PA = await api('POST', '/api/models/providers', {
      type: 'openai-compatible', name: '授权方·全能服务商', baseURL: 'https://api.example-share.com/v1', apiKey: 'sk-e2e-share-key',
      models: ['deepseek-chat', 'seedream-3', 'seedance-1', 'cosyvoice-v2', 'suno-v3'],
    });
    ok(PA.status === 200 && PA.j.provider?.id, `(4) 建授权方服务商 → 200`);
    const pAdmin = PA.j.provider?.id;
    ok((PA.j.provider?.models || []).length === 5, `   服务商含 5 个模型（覆盖对话/编程/生图/视频/语音/音乐）`);

    // ===== 第三组：建两个被共享角色（persona＝管理员自己的其他工作区）=====
    //   R1＝纯空白接收方；R2＝已有自己的对话默认+编程用途（用来验「绝不覆盖对方已选」）。
    console.log('\n【三】建两个被共享角色（R1 纯空白 / R2 已自选对话+编程）');
    const R1 = await api('POST', '/api/personas', { name: '生图专员R1', prompt: '你是生图专员。' });
    ok(R1.status === 200 && R1.j.persona?.workspaceKey?.startsWith('r:'), `(5) 建角色 R1 → 200 且工作区键 r:<id>`);
    const r1Key = R1.j.persona?.workspaceKey;
    const R2 = await api('POST', '/api/personas', { name: '老用户R2', prompt: '你是老用户。' });
    ok(R2.status === 200 && R2.j.persona?.workspaceKey?.startsWith('r:'), `(6) 建角色 R2 → 200 且工作区键 r:<id>`);
    const r2Key = R2.j.persona?.workspaceKey;
    ok(r1Key && r2Key && r1Key !== r2Key, `   R1/R2 工作区键互不相同`);

    // R2：切到 R2 工作区，给它配自己的对话模型 + 显式选定「编程」用途（稍后验这两项绝不被共享覆盖）。
    {
      const act = await api('POST', `/api/personas/${R2.j.persona.id}/activate`);
      ok(act.status === 200, `(7) 切到 R2 工作区 → 200`);
      const own = await api('POST', '/api/models/providers', {
        type: 'openai-compatible', name: 'R2自有·对话', baseURL: 'https://api.r2-own.com/v1', apiKey: 'sk-r2-own',
        models: ['glm-4-chat'], // 仅对话/编程，不具备生图/视频/语音/音乐
      });
      ok(own.status === 200 && own.j.provider?.id, `(8) R2 建自有对话服务商 → 200`);
      const pOwnR2 = own.j.provider?.id;
      // 显式把「编程」用途指给自己的模型（建第一个服务商时对话默认已自动设为它）。
      const setCoding = await api('POST', '/api/models/roles', { role: 'coding', providerId: pOwnR2, model: 'glm-4-chat' });
      ok(setCoding.status === 200, `(9) R2 显式选定「编程」用途＝自有 glm-4-chat → 200`);
      const pre = await api('GET', '/api/models/providers');
      ok(pre.j.defaultProvider === pOwnR2 && pre.j.defaultModel === 'glm-4-chat', `(10) R2 共享前：对话默认＝自有 glm-4-chat`);
      ok(roleEq(pre.j.roles, 'coding', pOwnR2, 'glm-4-chat'), `   R2 共享前：编程＝自有 glm-4-chat`);
      ok(!pre.j.roles?.image && !pre.j.roles?.video && !pre.j.roles?.voice && !pre.j.roles?.music, `   R2 共享前：生图/视频/语音/音乐 全空缺`);
      // 记录 R2 自有 provider id 供后续断言
      R2.ownPid = pOwnR2;
    }

    // R1：切到 R1 工作区，确认纯空白（无默认、无用途、无共享）。
    {
      const act = await api('POST', `/api/personas/${R1.j.persona.id}/activate`);
      ok(act.status === 200, `(11) 切到 R1 工作区 → 200`);
      const pre = await api('GET', '/api/models/providers');
      ok(!pre.j.defaultProvider && !pre.j.defaultModel, `(12) R1 共享前：无对话默认`);
      ok(Object.keys(pre.j.roles || {}).length === 0, `   R1 共享前：无任何用途分配`);
      ok((pre.j.providers || []).length === 0 && (pre.j.sharedWithMe || []).length === 0, `   R1 共享前：无自有服务商、无人共享`);
    }

    // ===== 第四组：发起共享（管理员→R1、R2），核心断言「自动选中」=====
    console.log('\n【四】管理员发起共享 → 被共享方各用途「自动选中」（本功能核心）');
    {
      // 回到管理员默认工作区再共享（共享必须从授权方自己的工作区发起）。
      const deact = await api('POST', '/api/personas/deactivate');
      ok(deact.status === 200, `(13) 切回管理员默认工作区 → 200`);
      // 共享给 R1、R2（不传 providerIds＝共享全部自有服务商）。
      const sh = await api('POST', '/api/models/share', { roleKeys: [r1Key, r2Key] });
      ok(sh.status === 200 && sh.j.ok === true, `(14) POST /share 给 R1+R2 → 200`);
      ok(Array.isArray(sh.j.sharedTo) && sh.j.sharedTo.includes(r1Key) && sh.j.sharedTo.includes(r2Key), `   回执 sharedTo 含 R1、R2`);
    }

    // R1（纯空白接收方）：六用途应被全部自动填满，且都指向共享进来的授权方服务商。
    {
      const act = await api('POST', `/api/personas/${R1.j.persona.id}/activate`);
      ok(act.status === 200, `   切到 R1 工作区`);
      const g = await api('GET', '/api/models/providers');
      ok(g.j.defaultProvider === pAdmin && g.j.defaultModel === 'deepseek-chat', `(15) ★R1 对话：自动选中 共享服务商·deepseek-chat`);
      ok(roleEq(g.j.roles, 'coding', pAdmin, 'deepseek-chat'), `(16) ★R1 编程：自动选中 deepseek-chat`);
      ok(roleEq(g.j.roles, 'image', pAdmin, 'seedream-3'), `(17) ★R1 生图：自动选中 seedream-3`);
      ok(roleEq(g.j.roles, 'video', pAdmin, 'seedance-1'), `(18) ★R1 视频：自动选中 seedance-1`);
      ok(roleEq(g.j.roles, 'voice', pAdmin, 'cosyvoice-v2'), `(19) ★R1 语音：自动选中 cosyvoice-v2`);
      ok(roleEq(g.j.roles, 'music', pAdmin, 'suno-v3'), `(20) ★R1 音乐：自动选中 suno-v3`);
      ok(sharedHas(g.j.sharedWithMe, pAdmin), `(21) R1 sharedWithMe 含授权方服务商（选中项可解析·对话窗口真能用）`);
      ok((g.j.providers || []).length === 0, `   R1 自有服务商仍为空（共享是只读叠加，不混进可编辑区）`);
    }

    // R2（已自选对话+编程）：对话默认、编程绝不被覆盖；空缺的生图/视频/语音/音乐才从共享填上。
    {
      const act = await api('POST', `/api/personas/${R2.j.persona.id}/activate`);
      ok(act.status === 200, `   切到 R2 工作区`);
      const g = await api('GET', '/api/models/providers');
      ok(g.j.defaultProvider === R2.ownPid && g.j.defaultModel === 'glm-4-chat', `(22) ★R2 对话默认：仍是自有 glm-4-chat（绝不覆盖对方已选）`);
      ok(roleEq(g.j.roles, 'coding', R2.ownPid, 'glm-4-chat'), `(23) ★R2 编程：仍是自有 glm-4-chat（绝不覆盖对方已选）`);
      ok(roleEq(g.j.roles, 'image', pAdmin, 'seedream-3'), `(24) ★R2 生图：空缺→从共享自动填 seedream-3`);
      ok(roleEq(g.j.roles, 'video', pAdmin, 'seedance-1'), `(25) ★R2 视频：空缺→从共享自动填 seedance-1`);
      ok(roleEq(g.j.roles, 'voice', pAdmin, 'cosyvoice-v2'), `(26) ★R2 语音：空缺→从共享自动填 cosyvoice-v2`);
      ok(roleEq(g.j.roles, 'music', pAdmin, 'suno-v3'), `(27) ★R2 音乐：空缺→从共享自动填 suno-v3`);
      ok((g.j.providers || []).length === 1 && g.j.providers[0].id === R2.ownPid, `   R2 自有服务商仍只有自己那一个`);
    }

    // ===== 第五组：共享生命周期·取消共享（不属本功能但顺手钉死整链）=====
    console.log('\n【五】取消共享：被共享方 sharedWithMe 即时清空（共享生命周期真打）');
    {
      await api('POST', '/api/personas/deactivate'); // 回管理员
      const rv = await api('POST', '/api/models/share/revoke', { all: true });
      ok(rv.status === 200 && rv.j.ok === true, `(28) 管理员撤回全部共享 → 200`);
      await api('POST', `/api/personas/${R1.j.persona.id}/activate`);
      const g = await api('GET', '/api/models/providers');
      ok((g.j.sharedWithMe || []).length === 0, `(29) R1 sharedWithMe 已清空（撤回即时生效·悬空引用按既定优雅降级，不再赘验）`);
    }

    console.log(`\n==== 共享自动选中·真服务E2E：${pass} 通过 / ${fail} 失败 ====`);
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
