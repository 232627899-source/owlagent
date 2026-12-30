// 新手引导（五步向导）·真服务端到端自检（rule 7e「build→dist→隔离启动→真打接口」）。
//
// 为什么单独有这一支：用户 2026-07-20「新建用户的配置引导流程怎么不见了」——病根是引导裁决三处入口各读各的
// regression.test.ts 只钉了源码接线与 AccountStore 落账语义；/api/models/state 的 needsOnboarding 真实返回、
// /api/auth/onboarded 真实落账、共享模型场景下「hasModel=true 且 needsOnboarding=false」这条 2026-07-22 新口径
// （用户拍板：配置过大模型的账号/角色绝不弹引导——共享下发的模型也算配置过；没配置过的才引导）。
// 只有真起 dist 服务真打接口才能证明。
//
// 跑法：先 `npm run build`，再 `node test/e2e-onboarding.mjs`（已封装成 `npm run e2e:onboarding`）。
// 退出码：全过 0；有失败 1；起服务/环境异常 2。绝不污染用户真实数据根（全程隔离在系统临时目录）。
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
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
      const r = await fetch(base + '/api/models/state');
      if (r.status === 401 || r.status === 200) return true;
    } catch { /* 还没起 */ }
    if (Date.now() - t0 > ms) return false;
    await new Promise((r) => setTimeout(r, 300));
  }
}

async function main() {
  const PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  const TOKEN = 'e2e-onboarding-' + Math.random().toString(16).slice(2) + Math.random().toString(16).slice(2);

  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-onboarding-'));
  const appData = path.join(dataRoot, 'app');
  const agentData = path.join(dataRoot, 'agent');
  const fs = await import('node:fs');
  fs.mkdirSync(appData, { recursive: true });
  fs.mkdirSync(agentData, { recursive: true });
  // 写静态令牌（本地模式鉴权链认它，主体=内置管理员）——必须在 spawn 之前落到 <appData>/.token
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
      OWLAGENT_AUTOSTART_MM: '0',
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

    // 以任意 Bearer 令牌打接口（静态令牌 / 会话令牌都走这同一个 helper）
    const api = async (m, p, b, tok = TOKEN) => {
      const r = await fetch(BASE + p, {
        method: m,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
        body: b ? JSON.stringify(b) : undefined,
      });
      let j = null; try { j = await r.json(); } catch { /* 非 JSON */ }
      return { status: r.status, j };
    };
    // 用户名密码真登录（登录端点与部署模式无关，本地模式同样可用）
    const login = async (username, password) => {
      const r = await api('POST', '/api/auth/login', { username, password }, '');
      return r.j?.token || null;
    };

    console.log('\n【一】全新数据根·管理员（静态令牌）：无自有模型 → needsOnboarding=true');
    {
      const r = await fetch(BASE + '/api/models/state');
      ok(r.status === 401, `无令牌访问 /api/models/state → 401（实际 ${r.status}，路由在且鉴权在）`);
      const s = await api('GET', '/api/models/state');
      ok(s.status === 200 && s.j.hasModel === false, `管理员无模型 → hasModel=false（实际 ${JSON.stringify(s.j)}）`);
      ok(s.j.needsOnboarding === true, `管理员无自有模型且无落账 → needsOnboarding=true`);
    }

    console.log('\n【二】落账端点：POST /api/auth/onboarded 照常记录（2026-07-22 起不再参与裁决·裁决只看有无模型）');
    {
      const bad = await fetch(BASE + '/api/auth/onboarded', { method: 'POST' });
      ok(bad.status === 401, `无令牌 POST /api/auth/onboarded → 401（实际 ${bad.status}，落账端点在且需登录）`);
      const m1 = await api('POST', '/api/auth/onboarded', {});
      ok(m1.status === 200 && m1.j.ok === true, `管理员落账 → 200 ok（仍照常记录）`);
      const s = await api('GET', '/api/models/state');
      ok(s.j.needsOnboarding === true, `落账后无模型仍 needsOnboarding=true（新口径：裁决只看当前工作区有无可用模型·落账不再遮蔽空工作区的引导）`);
      const m2 = await api('POST', '/api/auth/onboarded', {});
      ok(m2.status === 200, `重复落账幂等 → 200`);
    }

    console.log('\n【三】新用户 bob：真登录 → needsOnboarding=true；配上自有模型 → false（存量回退口径）');
    const bobTok = await (async () => {
      const c = await api('POST', '/api/users', { username: 'bob', password: 'pw123456' });
      ok(c.status === 200 && c.j.user?.username === 'bob', `管理员建用户 bob → 200`);
      const tok = await login('bob', 'pw123456');
      ok(!!tok, `bob 用户名密码真登录 → 拿到会话令牌`);
      const s1 = await api('GET', '/api/models/state', undefined, tok);
      ok(s1.j.hasModel === false && s1.j.needsOnboarding === true, `bob 无任何模型 → hasModel=false、needsOnboarding=true（新用户该被引导）`);
      const p = await api('POST', '/api/models/providers', {
        type: 'openai-compatible', name: '测试商', baseURL: 'https://example.com/v1', apiKey: 'sk-x', models: ['m1'],
      }, tok);
      ok(p.status === 200 && p.j.provider?.id, `bob 配上自有服务商 → 200`);
      const s2 = await api('GET', '/api/models/state', undefined, tok);
      ok(s2.j.hasModel === true && s2.j.needsOnboarding === false, `bob 有自有模型 → needsOnboarding=false（有＝已趟过引导·存量零回归）`);
      return tok;
    })();

    console.log('\n【四】★2026-07-22 新口径：bob 把模型共享给 carol —— carol hasModel=true、needsOnboarding=false（共享下发也算「配置过」，绝不弹向导）');
    {
      const c = await api('POST', '/api/users', { username: 'carol', password: 'pw123456' });
      ok(c.status === 200, `管理员建用户 carol → 200`);
      const carolTok = await login('carol', 'pw123456');
      ok(!!carolTok, `carol 真登录 → 拿到会话令牌`);
      const s1 = await api('GET', '/api/models/state', undefined, carolTok);
      ok(s1.j.hasModel === false && s1.j.needsOnboarding === true, `共享前 carol → hasModel=false、needsOnboarding=true（空账号该被引导）`);
      const sh = await api('POST', '/api/models/share', { usernames: ['carol'] }, bobTok);
      ok(sh.status === 200 && sh.j.ok === true, `bob 共享全部服务商给 carol → 200`);
      const s2 = await api('GET', '/api/models/state', undefined, carolTok);
      ok(s2.j.hasModel === true, `共享后 carol → hasModel=true（共享生效·对话能用）`);
      ok(s2.j.needsOnboarding === false, `★ 共享后 carol → needsOnboarding=false（共享下发也算配置过——用户 2026-07-22 拍板，绝不再弹向导）`);
      const m = await api('POST', '/api/auth/onboarded', {}, carolTok);
      ok(m.status === 200, `carol 跳过/完成引导落账 → 200`);
      const s3 = await api('GET', '/api/models/state', undefined, carolTok);
      ok(s3.j.needsOnboarding === false, `carol 有共享模型 → needsOnboarding=false（与落账无关·纯按有无模型裁决）`);
    }

    console.log('\n【五】★角色同款（用户 2026-07-22）：切到没模型的角色 → 弹引导；切回有模型的 → 不弹');
    {
      // carol 已有共享模型（当前工作区 hasModel=true）。给她建个空角色激活 → 空工作区该弹引导；切回默认 → 不弹。
      const carolTok = await login('carol', 'pw123456');
      const pc = await api('POST', '/api/personas', { name: '空角色', prompt: '测试空角色人设' }, carolTok);
      ok(pc.status === 200 && pc.j.ok === true, `carol 建空角色 → 200`);
      const pid = pc.j.persona.id;
      const act = await api('POST', `/api/personas/${pid}/activate`, {}, carolTok);
      ok(act.status === 200, `激活空角色 → 200`);
      const s1 = await api('GET', '/api/models/state', undefined, carolTok);
      ok(s1.j.hasModel === false && s1.j.needsOnboarding === true, `切到没模型的角色 → hasModel=false、needsOnboarding=true（该弹引导）`);
      const de = await api('POST', '/api/personas/deactivate', {}, carolTok);
      ok(de.status === 200, `切回默认工作区 → 200`);
      const s2 = await api('GET', '/api/models/state', undefined, carolTok);
      ok(s2.j.hasModel === true && s2.j.needsOnboarding === false, `切回有模型的角色 → needsOnboarding=false（绝不弹引导）`);
    }
  } finally {
    teardown();
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  if (fail > 0) { console.error('失败项：\n - ' + fails.join('\n - ')); process.exit(1); }
}

main().catch((e) => { console.error('E2E 异常：', e); process.exit(2); });
