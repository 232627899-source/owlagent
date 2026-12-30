// 云端看图 cookie 跟上登录会话（2026-09-17·用户真机：普通用户有时看不到自己发的 / 生成的图，管理员代登却看得见）。
//   根因：看图 cookie 只在「输入用户名密码登录」那一刻发、固定 7 天过期，登录会话却边用边续——满 7 天后页面照常能用、
//   图片全部 401；代登看得见是因为那台浏览器带的是管理员自己的 cookie、管理员放行一切。
//   这里全用真的鉴权服务（云端模式·临时数据根）、真的会话 / 代登令牌、真的媒体闸与静态托管：
//   ① 判定矩阵：缺了 / 失效了 / 别人的 → 换成当前会话；管理员的 → 保留（不来回抢）；同账号平时不动、打开网页时续期；
//   ② 端到端：cookie 没了图片当场 401（复现）→ 下一个正常请求就补回来 → 同一张图立刻 200；安全属性（httpOnly / 同站）照旧；本地模式绝不下发。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { AuthService } from '../../src/auth/service.js';
import { attachAuth } from '../../src/auth/middleware.js';
import { decideMediaCookie, mediaCookieOptions, MEDIA_SESSION_COOKIE } from '../../src/auth/media-cookie.js';
import { MediaStore } from '../../src/media/store.js';
import { createMediaGuard } from '../../src/media/guard.js';

const PASS = 'Owl#Media2026cookie';
const mk = (prefix: string): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));

function world(publicMode: boolean) {
  const root = mk('owl-mediacookie-');
  const auth = new AuthService(root, { publicMode });
  if (!auth.accounts.findByUsername('admin')) auth.accounts.createUser({ username: 'admin', password: PASS, role: 'admin' });
  auth.accounts.createUser({ username: 'alice', password: PASS, role: 'user' });
  auth.accounts.createUser({ username: 'bob', password: PASS, role: 'user' });
  const who = (username: string): { username: string; role: 'admin' | 'user'; profileDir: string } => {
    const a = auth.accounts.findByUsername(username);
    if (!a) throw new Error('夹具失效：账号 ' + username + ' 没建出来');
    return { username: a.username, role: a.role, profileDir: a.profileDir };
  };
  return { root, auth, who };
}

test('看图 cookie 判定：缺了 / 失效了 / 别人的就换成当前会话；管理员的留着不抢；同账号平时不动、打开网页时续期', () => {
  const { auth, who } = world(true);
  const alice = who('alice');
  const bob = who('bob');
  const admin = who('admin');
  const tA = auth.tokens.issueSession('alice');
  const tA2 = auth.tokens.issueSession('alice');
  const tB = auth.tokens.issueSession('bob');
  const tAdmin = auth.tokens.issueSession('admin');
  const tImpB = auth.tokens.issueImpersonation('admin', 'bob').token;

  assert.equal(decideMediaCookie(auth, null, tA, alice, false), tA, 'cookie 没了（满 7 天被浏览器丢掉 / 关浏览器被清掉）→ 换成当前会话');
  assert.equal(decideMediaCookie(auth, tA, tA, alice, false), null, '就是当前令牌 → 平时不动（零额外开销）');
  assert.equal(decideMediaCookie(auth, tA, tA, alice, true), tA, '打开网页那一下 → 续期');
  assert.equal(decideMediaCookie(auth, 'not-a-real-token', tA, alice, false), tA, '认不出的 cookie → 换成当前会话');
  const tGone = auth.tokens.issueSession('alice');
  auth.tokens.revokeSession(tGone);
  assert.equal(decideMediaCookie(auth, tGone, tA, alice, false), tA, '已退出 / 已吊销的 cookie → 换成当前会话');
  assert.equal(decideMediaCookie(auth, tAdmin, tImpB, bob, false), null, '管理员 cookie + 当前是代登出来的普通身份 → 保留（管理员看得见全部，两个身份绝不来回抢）');
  assert.equal(decideMediaCookie(auth, tAdmin, tImpB, bob, true), null, '同上，打开网页时也不换');
  assert.equal(decideMediaCookie(auth, tA, tB, bob, false), tB, 'cookie 是另一个普通账号的 → 换成当前（否则 bob 看自己的图被当越权）');
  assert.equal(decideMediaCookie(auth, tA, tAdmin, admin, false), tAdmin, '当前是管理员而 cookie 是普通账号 → 换成管理员');
  assert.equal(decideMediaCookie(auth, tA2, tA, alice, false), null, '同一账号另一枚有效会话 → 平时不动');
  assert.equal(decideMediaCookie(auth, tA2, tA, alice, true), tA, '同一账号另一枚有效会话 → 打开网页时换成当前这枚');
  auth.accounts.updateUser('alice', { disabled: true });
  assert.equal(decideMediaCookie(auth, tA, tB, bob, false), tB, 'cookie 的主人被停用 → 失效 → 换成当前会话');
});

test('端到端：普通用户的看图 cookie 丢了图片当场 401，下一个正常请求就补回来、同一张图立刻能看；本地模式绝不下发', async () => {
  const { root, auth, who } = world(true);
  const media = new MediaStore(root);
  const imgUrl = media.save(who('alice').profileDir, Buffer.alloc(2048, 7).toString('base64'), 'image/png');
  const app = express();
  app.use(attachAuth(auth));
  app.get('/api/ping', (_req, res) => {
    res.json({ ok: true });
  });
  app.get('/api/auth/me', (_req, res) => {
    res.json({ ok: true });
  });
  app.use('/api/media', createMediaGuard(auth, media), express.static(media.directory));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const cookieOf = (r: Response): string => r.headers.getSetCookie().find((c) => c.startsWith(MEDIA_SESSION_COOKIE + '=')) || '';
  try {
    const tA = auth.tokens.issueSession('alice');
    const noCookie = await fetch(base + imgUrl);
    assert.equal(noCookie.status, 401, '复现：cookie 没了 → 自己的图也 401（页面其余照常，这正是「有时候看不到图」）');

    const ping = await fetch(base + '/api/ping', { headers: { Authorization: 'Bearer ' + tA } });
    const set = cookieOf(ping);
    assert.ok(set.startsWith(`${MEDIA_SESSION_COOKIE}=${tA};`), `正常请求顺手把看图 cookie 补回来（实际：${set.slice(0, 40)}…）`);
    assert.match(set, /HttpOnly/i, '补回来的 cookie 仍是 httpOnly（网页脚本读不到·防窃取）');
    assert.match(set, /SameSite=Lax/i, '仍只随同站请求发送');
    assert.match(set, /Max-Age=604800/, '有效期与登录会话一致（7 天）');

    const img = await fetch(base + imgUrl, { headers: { Cookie: `${MEDIA_SESSION_COOKIE}=${tA}` } });
    assert.equal(img.status, 200, '带上补回来的 cookie，同一张图立刻 200');

    const again = await fetch(base + '/api/ping', { headers: { Authorization: 'Bearer ' + tA, Cookie: `${MEDIA_SESSION_COOKIE}=${tA}` } });
    assert.equal(cookieOf(again), '', 'cookie 已是当前会话 → 普通请求不再重复下发');
    const me = await fetch(base + '/api/auth/me', { headers: { Authorization: 'Bearer ' + tA, Cookie: `${MEDIA_SESSION_COOKIE}=${tA}` } });
    assert.ok(cookieOf(me).startsWith(`${MEDIA_SESSION_COOKIE}=${tA};`), '打开网页（/api/auth/me）那一下续期');

    const tB = auth.tokens.issueSession('bob');
    const bobImg = await fetch(base + imgUrl, { headers: { Cookie: `${MEDIA_SESSION_COOKIE}=${tB}` } });
    assert.equal(bobImg.status, 403, '属主闸照旧：别人的 cookie 看不了 alice 的图（安全不放松）');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  // 本地 / 桌面模式：不做属主闸、也从不下发这枚 cookie——同步逻辑绝不碰它
  const local = world(false);
  const localApp = express();
  localApp.use(attachAuth(local.auth));
  localApp.get('/api/ping', (_req, res) => {
    res.json({ ok: true });
  });
  const localServer = localApp.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => localServer.once('listening', () => resolve()));
  try {
    const t = local.auth.tokens.issueSession('alice');
    const r = await fetch(`http://127.0.0.1:${(localServer.address() as AddressInfo).port}/api/ping`, { headers: { Authorization: 'Bearer ' + t } });
    assert.equal(r.status, 200);
    assert.equal(cookieOf(r), '', '本地模式绝不下发看图 cookie');
  } finally {
    await new Promise<void>((resolve) => localServer.close(() => resolve()));
  }
});

test('媒体 Cookie 只在 HTTPS 下加 Secure，HTTP 与代理转发场景不误伤', () => {
  assert.equal(mediaCookieOptions({ secure: true, headers: {} }).secure, true);
  assert.equal(mediaCookieOptions({ secure: false, headers: { 'x-forwarded-proto': 'https,http' } }).secure, true);
  assert.equal(mediaCookieOptions({ secure: false, headers: { 'x-forwarded-proto': 'http' } }).secure, false);
  assert.equal(mediaCookieOptions({ secure: true, headers: { 'x-forwarded-proto': 'http' } }).secure, true,
    '转发头不得把真实 HTTPS 降级成不安全 Cookie');
  const previous = process.env.OWLAGENT_SECURE_COOKIES;
  try {
    process.env.OWLAGENT_SECURE_COOKIES = '1';
    assert.equal(mediaCookieOptions({ secure: false, headers: {} }).secure, true,
      '随包 HTTPS 前端的服务端显式标记也必须生效');
  } finally {
    if (previous === undefined) delete process.env.OWLAGENT_SECURE_COOKIES;
    else process.env.OWLAGENT_SECURE_COOKIES = previous;
  }
});
