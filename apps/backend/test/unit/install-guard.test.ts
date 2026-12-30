// 后台启动前的核对（runtime/install-guard.ts）：云服务器安装必须是公开模式，不许用管理员身份替别的账号启动。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inContainer, installFacts, rootNotice, rootRefusal, SERVER_MARK, startRefusal, type InstallFacts } from '../../src/runtime/install-guard.js';

const facts = (o: Partial<InstallFacts> = {}): InstallFacts => ({ serverInstall: false, publicMode: false, uid: 501, dataRoot: '/数据', dataUid: 501, allowRoot: false, container: false, ...o });

test('云服务器安装：没有公开模式不启动，管理员身份也不启动，哪个开关都放不开', () => {
  assert.match(startRefusal(facts({ serverInstall: true })), /OWLAGENT_PUBLIC_MODE=1/);
  assert.match(startRefusal(facts({ serverInstall: true, publicMode: true, uid: 0, dataUid: 0, allowRoot: true })), /owlagentctl start/);
  assert.equal(startRefusal(facts({ serverInstall: true, publicMode: true })), '');
});

test('用管理员身份替别的账号启动：拒绝并说明换哪个账号；明确允许、数据本来就归管理员、普通用户都放行', () => {
  assert.match(startRefusal(facts({ uid: 0 })), /编号 501[\s\S]*sudo -u '#501'/);
  assert.equal(startRefusal(facts({ uid: 0, allowRoot: true })), '');
  assert.equal(startRefusal(facts({ uid: 0, dataUid: 0 })), '');
  assert.equal(startRefusal(facts()), '');
  assert.equal(rootRefusal(facts({ serverInstall: true })), '', '装组件只看账号，不看公开模式');
});

test('容器里：管理员身份照旧能启动，只多一句提醒；云服务器安装那一档照样不放行', () => {
  const inside = facts({ uid: 0, container: true });
  assert.equal(startRefusal(inside), '');
  assert.equal(rootRefusal(inside), '', '容器里装组件也一样');
  assert.match(rootNotice(inside), /容器[\s\S]*编号 501[\s\S]*OWLAGENT_ALLOW_ROOT=1/);
  for (const quiet of [facts({ uid: 0 }), facts({ container: true }), facts({ uid: 0, container: true, dataUid: 0 }), facts({ uid: 0, container: true, allowRoot: true })]) {
    assert.equal(rootNotice(quiet), '');
  }
  assert.match(startRefusal(facts({ serverInstall: true, publicMode: true, uid: 0, container: true })), /owlagentctl start/);
  assert.match(startRefusal(facts({ serverInstall: true, container: true })), /OWLAGENT_PUBLIC_MODE=1/);
});

test('认容器：四种标志有一种就算，一种都没有就不是；普通机器上不会误判', () => {
  const none = (): boolean => false;
  assert.equal(inContainer({}, none), false);
  assert.equal(inContainer({}, (file) => file === '/.dockerenv'), true);
  assert.equal(inContainer({}, (file) => file === '/run/.containerenv'), true);
  assert.equal(inContainer({ container: 'containerd' }, none), true);
  assert.equal(inContainer({ KUBERNETES_SERVICE_HOST: '10.0.0.1' }, none), true);
  assert.equal(inContainer({ container: '', KUBERNETES_SERVICE_HOST: '' }, none), false);
});

test('事实收集：标记在安装根目录；数据目录还没建时看上级目录归谁', { skip: process.platform === 'win32' }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-guard-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, 'app');
  const read = (env: NodeJS.ProcessEnv = {}): InstallFacts => installFacts(app, path.join(root, 'data', '还没建', 'app'), env);
  assert.deepEqual([read().serverInstall, read().publicMode, read().dataUid], [false, false, fs.statSync(root).uid]);
  fs.writeFileSync(path.join(root, SERVER_MARK), '');
  assert.equal(read().serverInstall, true);
  assert.equal(read({ OWLAGENT_PUBLIC_MODE: '1' }).publicMode, true);
  assert.equal(read({ container: 'podman' }).container, true);
});
