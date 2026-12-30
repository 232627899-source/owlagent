// 团队模板可见性·后端全链门禁（2026-08-19「一键存为团队模板（管理员可设可见性）」兑现轮）。
// 隔离数据根起真服务（tsx 跑 src·绝不碰 ~/.owlagent 真实数据·绝不碰 8787），钉住：
// ① 管理员列表见 admin 模板·普通用户列表整条不见（不是灰掉·是不出现）；
// ② 普通用户猜 ID 实例化/看详情 admin 模板 → 403 中文如实拒（防猜 ID）；
// ③ 普通用户改可见性 403·普通用户存模板传 visibility=admin → 400 中文指路；
// ④ 管理员 PUT visibility 全员↔仅管理员真落盘·审计落「可见性改为…」账；
// ⑤ 热度榜对普通用户隐藏 admin 模板行（管理员看全量）。
import { test } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address();
      srv.close(() => {
        if (!address || typeof address === 'string') reject(new Error('未分配 TCP 端口'));
        else resolve(address.port);
      });
    });
  });
}
async function waitReady(base: string, ms = 30000): Promise<boolean> {
  const t0 = Date.now();
  for (;;) {
    try { const r = await fetch(base + '/api/rpa/flows'); if (r.status === 401 || r.status === 200) return true; } catch { /* 未起 */ }
    if (Date.now() - t0 > ms) return false;
    await new Promise((r) => setTimeout(r, 300));
  }
}

test('团队模板可见性：列表/猜 ID/改可见性/热度榜/审计 全链真跑', { timeout: 120_000 }, async (t) => {
  const PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  const TOKEN = 'unit-rpa-tplvis-' + Math.random().toString(16).slice(2);
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-unit-rpa-tplvis-'));
  const appData = path.join(dataRoot, 'app');
  const agentData = path.join(dataRoot, 'agent');
  mkdirSync(appData, { recursive: true });
  mkdirSync(agentData, { recursive: true });
  writeFileSync(path.join(appData, '.token'), TOKEN, 'utf8');

  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: BACKEND_ROOT,
    env: { ...process.env, OWLAGENT_APP_DATA: appData, OWLAGENT_AGENT_DATA: agentData,
      OWLAGENT_PORT: String(PORT), OWLAGENT_HOST: '127.0.0.1', OWLAGENT_PUBLIC_MODE: '' },
    stdio: 'ignore',
  });
  t.after(() => {
    try { child.kill(); } catch { /* ignore */ }
    rmSync(dataRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); // 后端收尾时还在写文件，等它写完
  });
  assert.ok(await waitReady(BASE), '隔离服务必须起得来');

  const api = async (m: string, p: string, b?: unknown, tok = TOKEN) => {
    const r = await fetch(BASE + p, { method: m, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` }, body: b ? JSON.stringify(b) : undefined });
    let j: unknown = null; try { j = await r.json(); } catch { /* 非 JSON */ }
    return { status: r.status, j: j as Record<string, any> | null };
  };
  await api('POST', '/api/models/providers', { type: 'ollama', name: '单测本地模型', baseURL: 'http://127.0.0.1:11434/v1', models: ['m'] });

  // 造流程 + 存两张模板（一张 admin·一张 all）
  const steps = [{ id: 's1', kind: 'wait.timeout', risk: 'low', params: { seconds: 0.1 }, success_check: { not_empty: true } }];
  const SFX = String(Date.now()).slice(-6);
  const c = await api('POST', '/api/rpa/flows', { name: '可见性单测' + SFX, risk_level: 'low', steps });
  assert.equal(c.status, 200, '管理员造流程成功');
  const fid = c.j!.flow.id;
  const sAll = await api('POST', `/api/rpa/flows/${fid}/save-template`, { visibility: 'all' });
  assert.equal(sAll.status, 200, '管理员存全员模板成功');
  assert.equal(sAll.j!.template.visibility, 'all');
  // 热度榜/列表按模板名聚合——三张模板各用不同名的流程存，避免同名互扰
  const cM = await api('POST', '/api/rpa/flows', { name: '可见性管理' + SFX, risk_level: 'low', steps });
  const sAdm = await api('POST', `/api/rpa/flows/${cM.j!.flow.id}/save-template`, { visibility: 'admin' });
  assert.equal(sAdm.status, 200, '管理员存仅管理员模板成功');
  assert.equal(sAdm.j!.template.visibility, 'admin');
  const c2 = await api('POST', '/api/rpa/flows', { name: '可见性全员' + SFX, risk_level: 'low', steps });
  const sAll2 = await api('POST', `/api/rpa/flows/${c2.j!.flow.id}/save-template`, { visibility: 'all' });
  assert.equal(sAll2.status, 200, '管理员存第二张全员模板成功');
  const NAME_ALL2 = sAll2.j!.template.name;
  const TID_ALL = sAll.j!.template.id, TID_ADM = sAdm.j!.template.id;

  // 建普通用户并登录
  assert.equal((await api('POST', '/api/users', { username: 'vis_bob', password: 'pw123456' })).status, 200, '建普通用户成功');
  const bobTok = (await api('POST', '/api/auth/login', { username: 'vis_bob', password: 'pw123456' }, '')).j!.token as string;
  assert.ok(bobTok, '普通用户真登录拿到令牌');

  // ① 列表：管理员见 admin 模板·普通用户整条不见
  const admList = (await api('GET', '/api/rpa/templates')).j!.templates as any[];
  const bobList = (await api('GET', '/api/rpa/templates', undefined, bobTok)).j!.templates as any[];
  assert.ok(admList.some((x) => x.id === TID_ADM), '管理员列表见 admin 模板');
  assert.ok(!bobList.some((x) => x.id === TID_ADM), '普通用户列表里 admin 模板整条不出现');
  assert.ok(bobList.some((x) => x.id === TID_ALL), '全员模板普通用户照常见（团队库共用）');

  // ② 猜 ID：实例化/详情都被拒
  const g1 = await api('POST', `/api/rpa/templates/${TID_ADM}/instantiate`, {}, bobTok);
  assert.equal(g1.status, 403, `普通用户猜 ID 实例化 admin 模板 → 403（实际 ${g1.status}）`);
  assert.ok(String(g1.j!.error).includes('仅管理员可见'), '错误中文如实告知');
  const g2 = await api('GET', `/api/rpa/templates/${TID_ADM}`, undefined, bobTok);
  assert.equal(g2.status, 403, '普通用户拿 ID 看详情同样拦');
  // 普通用户实例化全员模板成功·流程落自己工作区
  const g3 = await api('POST', `/api/rpa/templates/${TID_ALL}/instantiate`, {}, bobTok);
  assert.equal(g3.status, 200, '普通用户实例化全员模板成功');
  const bobFlows = (await api('GET', '/api/rpa/flows', undefined, bobTok)).j!.flows as any[];
  assert.ok(bobFlows.some((f) => f.id === g3.j!.flow.id), '实例化出的流程落在普通用户自己工作区');

  // ③ 改可见性口与存模板传 admin
  const v1 = await api('PUT', `/api/rpa/templates/${TID_ALL}/visibility`, { visibility: 'admin' }, bobTok);
  assert.equal(v1.status, 403, '普通用户改可见性 → 403');
  const v2 = await api('POST', `/api/rpa/flows/${fid}/save-template`, { visibility: 'admin' }, bobTok);
  assert.equal(v2.status, 400, '普通用户存模板传 admin → 400 指路');
  assert.ok(String(v2.j!.error).includes('仅管理员可设'), '400 错误中文指路');

  // ④ 热度榜（趁 admin 模板还是 admin 可见性时验）：三张模板各真用一次（热度=真实例化审计账），普通用户隐藏 admin 模板行
  const iAdm = await api('POST', `/api/rpa/templates/${TID_ADM}/instantiate`, {});
  assert.equal(iAdm.status, 200, '管理员实例化 admin 模板成功');
  const iAll2 = await api('POST', `/api/rpa/templates/${sAll2.j!.template.id}/instantiate`, {});
  assert.equal(iAll2.status, 200, '管理员实例化全员模板成功');
  const heatAdm = (await api('GET', '/api/rpa/template-stats')).j!.top as any[];
  const heatBob = (await api('GET', '/api/rpa/template-stats', undefined, bobTok)).j!.top as any[];
  const NAME = sAdm.j!.template.name;
  assert.ok(heatAdm.some((h) => h.name === NAME), '管理员热度榜看全量');
  assert.ok(!heatBob.some((h) => h.name === NAME), '普通用户热度榜不见 admin 模板行');
  assert.ok(heatBob.some((h) => h.name === NAME_ALL2), '全员模板的热度行普通用户照常见');

  // ⑤ 管理员切换 + 审计
  const v3 = await api('PUT', `/api/rpa/templates/${TID_ADM}/visibility`, { visibility: 'all' });
  assert.equal(v3.status, 200, '管理员切回全员成功');
  const bobList2 = (await api('GET', '/api/rpa/templates', undefined, bobTok)).j!.templates as any[];
  assert.ok(bobList2.some((x) => x.id === TID_ADM), '切回全员后普通用户立刻可见');
  const heatBob2 = (await api('GET', '/api/rpa/template-stats', undefined, bobTok)).j!.top as any[];
  assert.ok(heatBob2.some((h) => h.name === NAME), '切回全员后热度行普通用户也照常见');
  const auditFile = path.join(appData, 'rpa', 'audit.log');
  const auditText = readFileSync(auditFile, 'utf8');
  assert.ok(auditText.includes('可见性改为全员可见'), '改可见性落审计账');
  assert.ok(auditText.includes('存为团队模板'), '存模板落审计账');
});
