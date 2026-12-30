/**
 * 模型配置里「旧版本留下、本版已不支持的接法」的记录怎么处理（升级后老用户的配置文件里可能还留着）：
 *  ① 读入时整条略过：列表里没有、取不到它的密钥；
 *  ② 只在内存里略过——配置文件一个字节都不动（升级绝不悄悄改用户的文件）；
 *  ③ 默认模型 / 各用途 / 会诊设置若指着被略过的记录，回落到剩下的（默认取第一家有模型的），其余指派原样；
 *  ④ 共享给别人的也跟着略过，对方借不到；
 *  ⑤ 等用户自己改了一次设置，才随新内容写回——那时旧记录连同它带的凭据一起从文件里消失，别家的密钥原样；
 *  ⑥ 名下全是旧记录的账号：读出来是空的，不报错。
 * 认哪些接法以服务商类型白名单为准；这里的「旧接法」用一个白名单里没有的类型名代表。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ModelStore } from '../../src/models/store.js';

const enc = (value: string): string => Buffer.from(value, 'utf8').toString('base64');
function vault(): never {
  return { encrypt: enc, decrypt: (value: string) => Buffer.from(value, 'base64').toString('utf8') } as never;
}
const sha = (file: string): string => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

const RETIRED = 'retired-kind'; // 白名单里没有的类型
function seed(root: string): string {
  const file = path.join(root, 'models.json');
  const data = {
    users: {
      owner: {
        providers: [
          { id: 'old-1', type: RETIRED, name: '旧接法甲', baseURL: 'https://old.example/a', models: ['old-a1', 'old-a2'], apiKeyEncrypted: enc('OLD-SECRET-A'), someOldField: 'x' },
          { id: 'keep-0', type: 'openai-compatible', name: '还没填模型的', baseURL: 'https://k0.example/v1', models: [], apiKeyEncrypted: enc('KEEP-SECRET-0') },
          { id: 'keep-1', type: 'openai-compatible', name: '国产甲', baseURL: 'https://k1.example/v1', models: ['k1-m1', 'k1-m2'], apiKeyEncrypted: enc('KEEP-SECRET-1') },
          { id: 'old-2', type: RETIRED, name: '旧接法乙', baseURL: 'https://old.example/b', models: ['old-b1'], apiKeyEncrypted: enc('OLD-SECRET-B') },
          { id: 'keep-2', type: 'anthropic', name: '海外乙', baseURL: 'https://k2.example', models: ['k2-m1'], apiKeyEncrypted: enc('KEEP-SECRET-2') },
        ],
        defaultProvider: 'old-1',
        defaultModel: 'old-a1',
        roles: {
          chat: { providerId: 'old-1', model: 'old-a2' },
          coding: { providerId: 'old-2', model: 'old-b1' },
          embedding: { providerId: 'keep-1', model: 'k1-m2' },
        },
        expert: {
          moaOn: true,
          moaModels: [{ providerId: 'old-1', model: 'old-a1' }, { providerId: 'keep-2', model: 'k2-m1' }],
          synthModel: { providerId: 'old-2', model: 'old-b1' },
        },
      },
      onlyold: {
        providers: [{ id: 'old-9', type: RETIRED, name: '旧接法丙', baseURL: 'https://old.example/c', models: ['old-c1'], apiKeyEncrypted: enc('OLD-SECRET-C') }],
        defaultProvider: 'old-9',
        defaultModel: 'old-c1',
        roles: { chat: { providerId: 'old-9', model: 'old-c1' } },
      },
      guest: { providers: [] },
    },
    shares: [{ from: 'owner', to: 'guest', createdAt: 1, providerIds: ['old-1', 'keep-1'] }],
  };
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\r\n', 'utf8');
  return file;
}

test('旧接法的记录：读入时略过、文件原样不动；默认、用途、会诊、共享都回落到剩下的', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-models-retired-'));
  try {
    const file = seed(root);
    const before = sha(file);
    const store = new ModelStore(root, vault());
    assert.doesNotThrow(() => store.assertReadable(), '有旧记录不算文件坏了，照常启动');

    // ① 列表与密钥
    assert.deepEqual(store.listProviders('owner').map((p) => p.id), ['keep-0', 'keep-1', 'keep-2'], '旧记录不出现，其余顺序不变');
    assert.equal(store.getApiKey('owner', 'old-1'), undefined, '旧记录的凭据取不到');
    assert.equal(store.getApiKey('owner', 'keep-1'), 'KEEP-SECRET-1', '别家的密钥照常');
    assert.equal(store.getApiKey('owner', 'keep-2'), 'KEEP-SECRET-2');

    // ③ 默认、用途、会诊
    const cfg = store.getConfig('owner');
    assert.equal(cfg.defaultProvider, 'keep-1', '默认回落到第一家**有模型的**（跳过还没填模型的那家）');
    assert.equal(cfg.defaultModel, 'k1-m1');
    assert.deepEqual(store.getRoles('owner'), { embedding: { providerId: 'keep-1', model: 'k1-m2' } }, '指着旧记录的用途清掉，其余指派原样');
    assert.deepEqual(cfg.expert?.moaModels, [{ providerId: 'keep-2', model: 'k2-m1' }], '会诊名单里只去掉旧记录那一个');
    assert.equal(cfg.expert?.synthModel, undefined, '汇总模型指着旧记录 → 清掉（回到默认）');
    assert.equal(cfg.expert?.moaOn, true, '会诊开关原样');

    // ④ 共享
    assert.deepEqual(store.getConfig('guest').providers.map((p) => p.id), ['keep-1'], '共享里的旧记录对方借不到，其余照借');

    // ⑥ 名下全是旧记录
    assert.deepEqual(store.listProviders('onlyold'), []);
    const empty = store.getConfig('onlyold');
    assert.equal(empty.defaultProvider, undefined);
    assert.equal(empty.defaultModel, undefined);
    assert.deepEqual(store.getRoles('onlyold'), {});

    // ② 读了这么多遍，文件一个字节没变
    assert.equal(sha(file), before, '只读不写：升级后不悄悄改用户的配置文件');
    assert.equal(fs.readdirSync(root).filter((n) => n !== 'models.json').length, 0, '也不留备份、隔离之类的旁支文件');

    // 换一个新实例（相当于重启）结果一致，文件仍然不动
    const again = new ModelStore(root, vault());
    assert.deepEqual(again.listProviders('owner').map((p) => p.id), ['keep-0', 'keep-1', 'keep-2']);
    assert.equal(sha(file), before);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('旧接法的记录：用户自己改了一次设置才写回——旧记录连同凭据从文件里消失，别家的原样', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-models-retired-'));
  try {
    const file = seed(root);
    const store = new ModelStore(root, vault());
    store.setDefault('owner', 'keep-2', 'k2-m1'); // 用户主动改设置

    const raw = fs.readFileSync(file, 'utf8');
    const disk = JSON.parse(raw) as { users: Record<string, { providers: Array<{ id: string; apiKeyEncrypted?: string }>; defaultProvider?: string; defaultModel?: string }> };
    assert.deepEqual(disk.users.owner.providers.map((p) => p.id), ['keep-0', 'keep-1', 'keep-2'], '写回的是略过旧记录之后的内容');
    assert.equal(disk.users.owner.defaultProvider, 'keep-2');
    assert.equal(disk.users.owner.defaultModel, 'k2-m1');
    assert.deepEqual(disk.users.onlyold.providers, [], '同一份文件里别的账号的旧记录也一并不再写回');
    for (const secret of ['OLD-SECRET-A', 'OLD-SECRET-B', 'OLD-SECRET-C']) {
      assert.ok(!raw.includes(enc(secret)), '旧记录带的凭据不再留在文件里');
    }
    assert.equal(disk.users.owner.providers.find((p) => p.id === 'keep-1')?.apiKeyEncrypted, enc('KEEP-SECRET-1'), '别家的密钥一个字不变');
    assert.equal(disk.users.owner.providers.find((p) => p.id === 'keep-0')?.apiKeyEncrypted, enc('KEEP-SECRET-0'));

    const again = new ModelStore(root, vault());
    assert.equal(again.getConfig('owner').defaultProvider, 'keep-2', '重启后读到的就是用户刚设的');
    assert.equal(again.getApiKey('owner', 'keep-2'), 'KEEP-SECRET-2');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
