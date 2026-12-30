// 一键恢复后密钥当场可用（2026-09-15 优化盘点第二批）。
//
// 真坑：恢复包来自另一台机器（另一把主钥）时，落位后盘上是旧机器的 .vault-key + 用它加密的 models.json 等，
//   而运行中的进程内存里还是本机那把——模型密钥 / 渠道凭据 / MCP / 大数据密钥全部静默解不开（getApiKey 吞掉异常回 undefined），
//   回执却说「已热加载·无需重启」。本文件钉死：换钥当场生效、坏钥绝不替换好钥也绝不生成新钥、
//   网络代理 / VPN 节点这类「运行中不当场切换」的设置换了就如实说「重启一次生效」。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Vault, setActiveVault, vaultInvalidator } from '../../src/core/vault.js';
import { ModelStore } from '../../src/models/store.js';
import { initProxyConfig, getUiProxy } from '../../src/core/proxy.js';
import { initVpn, networkConfigInvalidator } from '../../src/net/vpn.js';
import { registerInvalidator, invalidateAllStores, _resetInvalidatorsForTest } from '../../src/storage/invalidate.js';

const mk = (): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owl-vault-reload-')));
const rm = (...dirs: string[]): void => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
};

test('恢复换钥①：盘上换成另一把合法主钥 → 当场换上，旧机器的密文可解、自检通过；同一把再刷＝不动', () => {
  const oldRoot = mk();
  const liveRoot = mk();
  try {
    const secretFromOld = new Vault(oldRoot).encrypt('来自旧机器的模型密钥');
    const live = new Vault(liveRoot);
    assert.throws(() => live.decrypt(secretFromOld), Error, '基线：两把主钥互不相通');
    fs.copyFileSync(path.join(oldRoot, '.vault-key'), path.join(liveRoot, '.vault-key'));
    assert.equal(live.selfTest().ok, false, '基线：盘上换了钥、内存没换，自检如实报两把不一致');

    assert.equal(live.reloadFromDisk(), true, '盘上是另一把合法主钥 → 换上并报告「换过」');
    assert.equal(live.decrypt(secretFromOld), '来自旧机器的模型密钥', '换钥后旧机器的密文当场可解');
    assert.equal(live.selfTest().ok, true, '换钥后自检通过（探针随新钥重算、盘上与内存是同一把）');
    assert.equal(live.reloadFromDisk(), false, '同一把钥再刷一次＝什么都不用做');
  } finally {
    rm(oldRoot, liveRoot);
  }
});

test('恢复换钥②：盘上主钥不合法 / 不在 → 如实抛错、内存里的好钥照用，绝不生成新钥、绝不改盘（T108 同口径）', () => {
  const dir = mk();
  try {
    const v = new Vault(dir);
    const enc = v.encrypt('照常可用');
    const file = path.join(dir, '.vault-key');

    fs.writeFileSync(file, 'not-a-key');
    const before = fs.statSync(file);
    assert.throws(() => v.reloadFromDisk(), /不是合法主密钥/);
    assert.equal(v.decrypt(enc), '照常可用', '读到坏钥绝不替换内存里的好钥');
    const after = fs.statSync(file);
    assert.ok(after.size === before.size && after.mtimeMs === before.mtimeMs, '坏钥文件原样不动（证据留着，不覆盖）');

    fs.rmSync(file);
    assert.throws(() => v.reloadFromDisk(), /读不到 \.vault-key/);
    assert.equal(fs.existsSync(file), false, '主钥不在时绝不自作主张生成新钥');
    assert.equal(v.decrypt(enc), '照常可用');
  } finally {
    rm(dir);
  }
});

test('恢复换钥③：旧机器的包落到运行中的实例 → 热加载后 getApiKey 当场取回原值；坏钥时回执如实点名这一件没刷成', async () => {
  const oldRoot = mk();
  const liveRoot = mk();
  try {
    const oldVault = new Vault(oldRoot);
    new ModelStore(oldRoot, oldVault).upsertProvider('wang', {
      type: 'openai-compatible',
      name: 'DeepSeek',
      baseURL: 'https://api.deepseek.com/v1',
      models: ['deepseek-chat'],
      apiKey: 'KEY-OLD-MACHINE',
    });
    const liveVault = new Vault(liveRoot);
    const live = new ModelStore(liveRoot, liveVault);
    // 模拟一键恢复落位：旧机器的主钥（连同备份）与模型库原样换进运行中实例的数据根
    for (const f of ['.vault-key', '.vault-key.bak', 'models.json']) {
      fs.copyFileSync(path.join(oldRoot, f), path.join(liveRoot, f));
    }
    const pid = live.getConfig('wang').providers[0]?.id || '';
    assert.ok(pid, '恢复进来的模型库读得到服务商');
    assert.equal(live.getApiKey('wang', pid), undefined, '基线（修之前的样子）：内存还是本机旧钥，密文静默解不开');

    _resetInvalidatorsForTest();
    registerInvalidator(vaultInvalidator(liveVault));
    const ok = await invalidateAllStores('测试·一键恢复');
    assert.deepEqual(ok.failed, [], '合法主钥：热加载无失败项，回执才敢说「无需重启」');
    assert.equal(live.getApiKey('wang', pid), 'KEY-OLD-MACHINE', '热加载后不必重启，恢复进来的模型密钥当场可用');

    fs.writeFileSync(path.join(liveRoot, '.vault-key'), 'broken');
    const bad = await invalidateAllStores('测试·坏钥');
    assert.equal(bad.failed.length, 1, '坏钥：这一件如实记为没刷成');
    assert.match(bad.failed[0]?.error || '', /不是合法主密钥/, '失败原话带进回执（「重启一次」那句据此出现）');
    assert.equal(live.getApiKey('wang', pid), 'KEY-OLD-MACHINE', '坏钥不顶掉内存里那把能用的钥');
  } finally {
    _resetInvalidatorsForTest();
    rm(oldRoot, liveRoot);
  }
});

test('恢复换钥④：代理 / VPN 节点配置随恢复换了 → 如实报「重启一次生效」，运行中正在用的设置分毫不动', () => {
  const root = mk();
  try {
    const v = new Vault(root);
    setActiveVault(v);
    fs.writeFileSync(path.join(root, 'proxy-config.json'), JSON.stringify({ proxy: 'http://127.0.0.1:7890' }));
    initProxyConfig(root);
    initVpn(root); // 没有存档节点：只记下配置文件位置，不连、不动代理
    const inv = networkConfigInvalidator();
    assert.doesNotThrow(() => inv.run(), '盘上与运行中一致：这一件算刷成');

    // 恢复进来别的机器的代理（用本机已换上的主钥加密——主钥那一件先刷，这里读到的是能解开的密文）
    fs.writeFileSync(path.join(root, 'proxy-config.json'), JSON.stringify({ proxyEncrypted: v.encrypt('http://10.0.0.8:3128') }));
    assert.throws(() => inv.run(), /重启一次/, '代理换了：如实说重启一次生效');
    assert.equal(getUiProxy(), 'http://127.0.0.1:7890', '运行中正在用的代理不被当场切换（免得掐断正在用的出海通道）');

    fs.writeFileSync(path.join(root, 'proxy-config.json'), JSON.stringify({ proxy: 'http://127.0.0.1:7890' }));
    assert.doesNotThrow(() => inv.run(), '换回一致：又算刷成');

    // VPN 存档节点换成了备份里的那个（主钥那一件先刷过，这里读到的是能解开的密文）
    fs.writeFileSync(path.join(root, 'vpn-config.json'), JSON.stringify({ uriEncrypted: v.encrypt('vless://id@1.2.3.4:443#other') }));
    assert.throws(() => inv.run(), /重启一次/, 'VPN 存档节点换了：如实说重启一次生效');
  } finally {
    rm(root);
  }
});
