/**
 * C26（2026-09-06）· 登录节流「挂在哪几条路由上」——由源码文本闸转成的**行为断言**。
 *
 * 换掉的是 regression-security.test.ts 里这三条读源码正则：
 *     assert.match(authSrc, /r\.post\('\/login',\s*ipRateLimit,/, 'POST /login 必须挂 IP 节流');
 *     assert.match(authSrc, /r\.get\('\/bootstrap-token',\s*ipRateLimit,/, 'GET /bootstrap-token 必须挂 IP 节流');
 *     assert.ok(!/r\.post\('\/logout',\s*ipRateLimit/.test(authSrc) && …, '已登录路由绝不经过 IP 限速');
 *
 * 它们钉了三件事：①中间件真挂上了 ②挂在对的那两条路由上 ③没多挂到另外三条上。
 * 文本闸的毛病是「把断言条件在脑子里取反，源码照样含那串字」——比如有人把 ipRateLimit 改成一个
 * 空壳函数、或者把它挂上去却在里面 return next()，那三条正则一条都不会红。
 *
 * 这里三件全部改成真跑：真起一个挂了真路由的 HTTP 服务，真打请求，看谁被 429 挡下。
 * 「没多挂」那一条尤其要讲究证法——**先把令牌桶打空**，再去打那三条已登录路由：
 * 桶已经空了，凡是挂了这个中间件的路由此刻必然 429；它们没 429，就证明它们真的没挂。
 * （若只是「桶是满的时候打几下没 429」，那什么也证明不了——满桶本来就不拦。）
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import type { Server } from 'node:http';
import { AuthService } from '../../src/auth/service.js';
import { createAuthRouter } from '../../src/auth/routes.js';
import { resetIpRateLimit } from '../../src/auth/ip-rate-limit.js';
import { freePort } from '../_iso-guard.mjs'; // 端口唯一真源（类型见同目录 _iso-guard.d.mts）

const RATE = 3; // 小阈值，几下就打空

type Started = { base: string; stop: () => Promise<void>; dataRoot: string };

async function startAuthApp(): Promise<Started> {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-authrate-'));
  const auth = new AuthService(dataRoot);
  auth.init();
  const app = express();
  app.use(express.json());
  app.use('/api/auth', createAuthRouter(auth));
  const port = await freePort();
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(port, '127.0.0.1', () => resolve(s));
  });
  return {
    base: `http://127.0.0.1:${port}`,
    dataRoot,
    stop: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(dataRoot, { recursive: true, force: true });
    },
  };
}

/** 打空令牌桶：拿一条**确定挂了节流**的路由连打，直到 429。返回打了几下。 */
async function drain(base: string): Promise<number> {
  for (let i = 1; i <= RATE + 5; i++) {
    const r = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'nobody-c26', password: 'wrong' }),
    });
    if (r.status === 429) return i;
  }
  return -1;
}

test('登录节流·真挂上了：POST /login 超阈值 429 + Retry-After（不是「源码里写了 ipRateLimit」）', async () => {
  const saved = process.env.OWLAGENT_LOGIN_RATE;
  process.env.OWLAGENT_LOGIN_RATE = String(RATE);
  resetIpRateLimit();
  const app = await startAuthApp();
  try {
    // 前 RATE 次：凭据错 → 401（放行到了处理函数，说明中间件没有误拦）
    for (let i = 0; i < RATE; i++) {
      const r = await fetch(`${app.base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'nobody-c26', password: 'wrong' }),
      });
      assert.equal(r.status, 401, `第 ${i + 1} 次应当放行到处理函数（凭据错 401），而不是被节流挡下`);
    }
    // 第 RATE+1 次：被节流挡下
    const blocked = await fetch(`${app.base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'nobody-c26', password: 'wrong' }),
    });
    assert.equal(blocked.status, 429, 'POST /login 超阈值必须 429——中间件没真挂上时这里会继续 401');
    const retryAfter = Number(blocked.headers.get('retry-after'));
    assert.ok(Number.isFinite(retryAfter) && retryAfter >= 1, `429 必须带 Retry-After 秒数，实测 ${blocked.headers.get('retry-after')}`);
  } finally {
    await app.stop();
    if (saved === undefined) delete process.env.OWLAGENT_LOGIN_RATE; else process.env.OWLAGENT_LOGIN_RATE = saved;
    resetIpRateLimit();
  }
});

test('登录节流·真挂上了：GET /bootstrap-token 同样被节流（未登录入口两条都要挡）', async () => {
  const saved = process.env.OWLAGENT_LOGIN_RATE;
  process.env.OWLAGENT_LOGIN_RATE = String(RATE);
  resetIpRateLimit();
  const app = await startAuthApp();
  try {
    let sawThrottle = false;
    for (let i = 0; i < RATE + 3; i++) {
      const r = await fetch(`${app.base}/api/auth/bootstrap-token`);
      if (r.status === 429) { sawThrottle = true; break; }
    }
    assert.ok(sawThrottle, 'GET /bootstrap-token 连打超阈值后必须出现 429——它是未登录可达的发令牌入口，不挡就是暴力破解的口子');
  } finally {
    await app.stop();
    if (saved === undefined) delete process.env.OWLAGENT_LOGIN_RATE; else process.env.OWLAGENT_LOGIN_RATE = saved;
    resetIpRateLimit();
  }
});

test('★登录节流·没多挂：桶打空之后，/logout /me /onboarded 一律不是 429（挂了就必然 429）', async () => {
  const saved = process.env.OWLAGENT_LOGIN_RATE;
  process.env.OWLAGENT_LOGIN_RATE = String(RATE);
  resetIpRateLimit();
  const app = await startAuthApp();
  try {
    // ① 先把这个 IP 的桶打空——这是本条断言成立的前提，打不空就什么也证明不了。
    const hits = await drain(app.base);
    assert.ok(hits > 0, '没能把令牌桶打空，后面的「没多挂」就无从证起（前提没满足＝这条断言作废）');
    // ② 再确认桶确实是空的：同一个 IP 上，挂了节流的路由此刻必然 429。
    const stillBlocked = await fetch(`${app.base}/api/auth/bootstrap-token`);
    assert.equal(stillBlocked.status, 429, '桶应当是空的（挂了节流的路由此刻必须 429），否则下面的反证不成立');
    // ③ 现在打那三条已登录路由：它们要是也挂了节流，此刻必然 429。不是 429 ＝ 真的没挂。
    const logout = await fetch(`${app.base}/api/auth/logout`, { method: 'POST' });
    assert.notEqual(logout.status, 429, 'POST /logout 绝不该经过 IP 节流（桶空时它却 429 ＝ 被多挂了）');
    const me = await fetch(`${app.base}/api/auth/me`);
    assert.notEqual(me.status, 429, 'GET /me 绝不该经过 IP 节流');
    const onboarded = await fetch(`${app.base}/api/auth/onboarded`, { method: 'POST' });
    assert.notEqual(onboarded.status, 429, 'POST /onboarded 绝不该经过 IP 节流');
    // 顺带确认它们确实走到了各自的处理链（未登录 → 401），而不是撞在别的什么东西上。
    assert.equal(me.status, 401, 'GET /me 未登录应当 401（走到了 requireAuth，说明请求真到了这条路由）');
    assert.equal(onboarded.status, 401, 'POST /onboarded 未登录应当 401');
  } finally {
    await app.stop();
    if (saved === undefined) delete process.env.OWLAGENT_LOGIN_RATE; else process.env.OWLAGENT_LOGIN_RATE = saved;
    resetIpRateLimit();
  }
});

test('登录节流·总开关：OWLAGENT_LOGIN_RATE=0 时 /login 怎么打都不 429（本地单机不该被自己挡住）', async () => {
  const saved = process.env.OWLAGENT_LOGIN_RATE;
  process.env.OWLAGENT_LOGIN_RATE = '0';
  resetIpRateLimit();
  const app = await startAuthApp();
  try {
    for (let i = 0; i < 12; i++) {
      const r = await fetch(`${app.base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'nobody-c26', password: 'wrong' }),
      });
      assert.notEqual(r.status, 429, `关掉节流后第 ${i + 1} 次仍被挡下＝总开关失效`);
    }
  } finally {
    await app.stop();
    if (saved === undefined) delete process.env.OWLAGENT_LOGIN_RATE; else process.env.OWLAGENT_LOGIN_RATE = saved;
    resetIpRateLimit();
  }
});
