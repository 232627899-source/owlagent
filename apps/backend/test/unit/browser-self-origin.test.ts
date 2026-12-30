/**
 * 2026-09-24 自检 T05：AI（内部令牌）驱动内置浏览器时，OwlAgent 自己的管理界面只许看、不许动手；本机接口地址不给 AI 打开 / 读。
 * 病根：本机版前端没登录会自动领管理员会话——内置浏览器打开本机界面就是管理员；网页里若藏着恶意指令，
 *   AI 可能被诱导去点「删除 / 保存设置」、执行脚本、或把本机接口返回的登录凭证读进上下文。
 * 进程内起真 express + 真路由 + 假浏览器（不开真浏览器、不联网）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import express from 'express';
import {
  createBrowserRouter,
  isSelfOrigin,
  isSelfApi,
  selfOriginVerdict,
  SELF_ACT_DENIED,
  SELF_API_DENIED,
} from '../../src/browser/routes.js';

const TOKEN = 'tok-self-origin';
test.beforeEach(() => {
  process.env.OWLAGENT_INTERNAL_TOKEN = TOKEN;
});

test('认得出「本产品自己」：本机回环地址 + 本后端端口；别的本地端口、外站、本地文件都不算', () => {
  assert.equal(isSelfOrigin('http://127.0.0.1:8787/#/', 8787), true);
  assert.equal(isSelfOrigin('http://localhost:8787/', 8787), true);
  assert.equal(isSelfOrigin('http://[::1]:8787/', 8787), true);
  assert.equal(isSelfOrigin('http://127.0.0.1:5173/', 8787), false, '编程时开的本地开发服务器不是本产品');
  assert.equal(isSelfOrigin('https://example.com/', 8787), false);
  assert.equal(isSelfOrigin('file:///C:/a.html', 8787), false);
  assert.equal(isSelfOrigin('不是网址', 8787), false);
  assert.equal(isSelfApi('http://127.0.0.1:8787/api/auth/bootstrap-token', 8787), true);
  assert.equal(isSelfApi('http://127.0.0.1:8787/#/settings', 8787), false);
});

test('判定：本产品界面上 AI 只许看、不许动手；本机接口返回的内容不给读；外站与本地开发服务器一律不管', () => {
  const ui = 'http://127.0.0.1:8787/#/';
  for (const p of ['/click', '/clicktext', '/type', '/choose', '/key', '/insert', '/eval', '/mouse', '/capture', '/dycrawl']) {
    assert.equal(selfOriginVerdict(p, ui, 8787), SELF_ACT_DENIED, `${p} 必须拦`);
  }
  for (const p of ['/text', '/links', '/fields', '/selects', '/screenshot', '/scroll', '/wheel', '/nav']) {
    assert.equal(selfOriginVerdict(p, ui, 8787), null, `${p}：看界面照旧可以（能力不降）`);
  }
  assert.equal(selfOriginVerdict('/text', 'http://127.0.0.1:8787/api/auth/bootstrap-token', 8787), SELF_API_DENIED);
  assert.equal(selfOriginVerdict('/click', 'https://example.com/', 8787), null, '外站照旧能点');
  assert.equal(selfOriginVerdict('/click', 'http://127.0.0.1:5173/', 8787), null, '编程验收开本地开发服务器照旧能点');
});

interface Up { base: string; navs: string[]; close: () => Promise<void> }
async function up(cur: { url: string }, redirectTo?: string): Promise<Up> {
  const navs: string[] = [];
  const manager = {
    currentUrl: () => cur.url,
    navigate: async (u: string) => {
      navs.push(u);
      cur.url = u === 'about:blank' ? u : redirectTo ?? u;
      return { url: cur.url, title: '' };
    },
    click: async () => ({ ok: true }),
    status: async () => ({ up: true, url: cur.url, title: '' }),
  };
  const app = express();
  app.use(express.json());
  app.use('/api/browser', createBrowserRouter(manager as never, {} as never, { selfPort: 8787 }));
  const srv = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => srv.once('listening', () => r()));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/browser`;
  return { base, navs, close: () => new Promise<void>((r) => srv.close(() => r())) };
}

async function post(base: string, p: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const r = await fetch(base + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-OwlAgent-Internal': TOKEN },
    body: JSON.stringify(body),
  });
  let json: Record<string, unknown> = {};
  try {
    json = (await r.json()) as Record<string, unknown>;
  } catch {
    /* 非 JSON */
  }
  return { status: r.status, json };
}

test('接线：AI 在本产品界面上点按钮 → 403；换成外站照常往下走', async () => {
  const cur = { url: 'http://127.0.0.1:8787/#/settings' };
  const t = await up(cur);
  try {
    const r = await post(t.base, '/click', { x: 1, y: 2 });
    assert.equal(r.status, 403);
    assert.equal(r.json.error, SELF_ACT_DENIED);
    cur.url = 'https://example.com/';
    const r2 = await post(t.base, '/click', { x: 1, y: 2 });
    assert.notEqual(r2.status, 403, '外站不受这道闸影响');
  } finally {
    await t.close();
  }
});

test('接线：AI 直接开本机接口地址 → 403、一次都没真打开；外站一跳落到本机接口地址 → 当场退回空白页、内容不给', async () => {
  const t = await up({ url: '' });
  try {
    const r = await post(t.base, '/navigate', { url: 'http://127.0.0.1:8787/api/auth/bootstrap-token' });
    assert.equal(r.status, 403);
    assert.equal(r.json.error, SELF_API_DENIED);
    assert.equal(t.navs.length, 0, '请求地址就是本机接口：一次都没真打开');
  } finally {
    await t.close();
  }
  const t2 = await up({ url: '' }, 'http://127.0.0.1:8787/api/auth/bootstrap-token');
  try {
    const r = await post(t2.base, '/navigate', { url: 'https://evil.example/redirect' });
    assert.equal(r.status, 403, '跳转落到本机接口地址：结果不给 AI');
    assert.deepEqual(t2.navs, ['https://evil.example/redirect', 'about:blank'], '当场退回空白页');
    assert.ok(!JSON.stringify(r.json).includes('bootstrap'), '回执里不带那个地址');
  } finally {
    await t2.close();
  }
  const t3 = await up({ url: '' });
  try {
    const r = await post(t3.base, '/navigate', { url: 'http://127.0.0.1:8787/#/' });
    assert.equal(r.status, 200, '打开本产品界面本身照旧可以（只看不动手）');
  } finally {
    await t3.close();
  }
});
