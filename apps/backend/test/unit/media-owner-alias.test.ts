// 云端属主闸认「本人别名目录」（2026-09-17）：外部通道（个人微信 / 企业微信 / 钉钉 / 飞书）收发的图与文件按「工作区键」落盘
//   （默认角色＝用户名、自建角色＝r:<id>），而属主闸只认账号专属目录（u-<名>-<摘要>）——普通用户在「外部通道记录」里看自己的图一律 403，
//   管理员放行一切（所以代登看得见）。现在本人工作区键净化后的目录也认作本人的，但只在不和任何其他账号撞名时才认。
//   ① 纯判据：本人的认；别人的、撞名的（含「叫 default 的普通用户 vs 管理员 default 目录」）一律不认；
//   ② 真鉴权服务 + 真媒体闸 + 真静态托管：本人用户名目录 / 自建角色目录 200，别人 403，管理员 200；不接名录时与改前逐字节一致（仍 403）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { AuthService } from '../../src/auth/service.js';
import { attachAuth } from '../../src/auth/middleware.js';
import { MEDIA_SESSION_COOKIE } from '../../src/auth/media-cookie.js';
import { MediaStore } from '../../src/media/store.js';
import { createMediaGuard, isOwnAliasSeg, type MediaOwnerDirectory } from '../../src/media/guard.js';

const PASS = 'Owl#Alias2026guard';
const mk = (prefix: string): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
const same = (k: string): string => k;

test('别名目录判据：本人工作区键目录才认；别人的、与任何其他账号撞名的一律不认', () => {
  const keys: Record<string, string[]> = { alice: ['alice', 'r:a1'], bob: ['bob', 'r:b1'], default: ['default'], carol: ['carol', 'shared'], dave: ['dave', 'shared'] };
  const dir: MediaOwnerDirectory = {
    accounts: () => [
      { username: 'admin', profileDir: 'default' },
      { username: 'alice', profileDir: 'u-alice-11111111' },
      { username: 'bob', profileDir: 'u-bob-22222222' },
      { username: 'default', profileDir: 'u-default-33333333' },
      { username: 'carol', profileDir: 'u-carol-44444444' },
      { username: 'dave', profileDir: 'u-dave-55555555' },
    ],
    workspaceKeysOf: (u) => keys[u] ?? [u],
  };
  assert.equal(isOwnAliasSeg('alice', 'alice', dir, same), true, '本人用户名目录（默认角色的通道图）→ 认');
  assert.equal(isOwnAliasSeg('r:a1', 'alice', dir, same), true, '本人自建角色目录 → 认');
  assert.equal(isOwnAliasSeg('bob', 'alice', dir, same), false, '别人的用户名目录 → 不认');
  assert.equal(isOwnAliasSeg('r:b1', 'alice', dir, same), false, '别人的角色目录 → 不认');
  assert.equal(isOwnAliasSeg('default', 'default', dir, same), false, '叫 default 的普通用户 vs 管理员 default 专属目录 → 撞名，绝不认');
  assert.equal(isOwnAliasSeg('shared', 'carol', dir, same), false, '两个账号的工作区键撞在一起 → 两边都不认');
  assert.equal(isOwnAliasSeg('shared', 'dave', dir, same), false, '同上（另一边）');
  assert.equal(isOwnAliasSeg('u-bob-22222222', 'alice', dir, same), false, '别人的专属目录 → 不认');
  assert.equal(isOwnAliasSeg('whatever', 'alice', dir, same), false, '与本人毫无关系的目录 → 不认');
});

test('真跑：普通用户在外部通道记录里看自己的通道图——本人用户名 / 自建角色目录 200，别人 403，管理员 200；不接名录时仍 403（与改前一致）', async () => {
  const root = mk('owl-mediaalias-');
  const auth = new AuthService(root, { publicMode: true });
  if (!auth.accounts.findByUsername('admin')) auth.accounts.createUser({ username: 'admin', password: PASS, role: 'admin' });
  auth.accounts.createUser({ username: 'alice', password: PASS, role: 'user' });
  auth.accounts.createUser({ username: 'bob', password: PASS, role: 'user' });
  const media = new MediaStore(root);
  const png = Buffer.alloc(2048, 5).toString('base64');
  // 外部通道落盘就是这样：按工作区键存（默认角色＝用户名、自建角色＝r:<id>），不是专属目录
  const byUsername = media.save('alice', png, 'image/png');
  const byRole = media.save('r:alice-role', png, 'image/png');
  const owners: MediaOwnerDirectory = {
    accounts: () => auth.accounts.list().map((a) => ({ username: a.username, profileDir: a.profileDir })),
    workspaceKeysOf: (u) => (u === 'alice' ? ['alice', 'r:alice-role'] : [u]),
  };
  const serve = async (withOwners: boolean) => {
    const app = express();
    app.use(attachAuth(auth));
    app.use('/api/media', withOwners ? createMediaGuard(auth, media, owners) : createMediaGuard(auth, media), express.static(media.directory));
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  };
  const tA = auth.tokens.issueSession('alice');
  const tB = auth.tokens.issueSession('bob');
  const tAdmin = auth.tokens.issueSession('admin');
  const get = (base: string, url: string, token: string) => fetch(base + url, { headers: { Cookie: `${MEDIA_SESSION_COOKIE}=${token}` } });

  const before = await serve(false);
  try {
    assert.equal((await get(before.base, byUsername, tA)).status, 403, '复现（不接名录＝改前）：alice 看自己的通道图被当越权');
  } finally {
    await new Promise<void>((resolve) => before.server.close(() => resolve()));
  }
  const after = await serve(true);
  try {
    assert.equal((await get(after.base, byUsername, tA)).status, 200, 'alice 看自己用户名目录下的通道图 → 200');
    assert.equal((await get(after.base, byRole, tA)).status, 200, 'alice 看自己自建角色目录下的通道图 → 200');
    assert.equal((await get(after.base, byUsername, tB)).status, 403, 'bob 看 alice 的通道图 → 仍 403（越权规则不放松）');
    assert.equal((await get(after.base, byRole, tB)).status, 403, 'bob 看 alice 角色目录 → 仍 403');
    assert.equal((await get(after.base, byUsername, tAdmin)).status, 200, '管理员照旧都看得见');
    assert.equal((await fetch(after.base + byUsername)).status, 401, '没登录 → 401 照旧');
  } finally {
    await new Promise<void>((resolve) => after.server.close(() => resolve()));
  }
});
