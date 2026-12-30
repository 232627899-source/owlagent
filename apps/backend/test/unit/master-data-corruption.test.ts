import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ModelStore } from '../../src/models/store.js';
import { ChannelsStore } from '../../src/channels/store.js';
import { DataCorruptionError } from '../../src/core/safe-store.js';

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'oa-p0-master-data-'));
}

function vault(): never {
  return {
    encrypt: (value: string) => Buffer.from(value, 'utf8').toString('base64'),
    decrypt: (value: string) => Buffer.from(value, 'base64').toString('utf8'),
  } as never;
}

const fixtures = [
  { name: '非法 JSON', raw: '{"users":\r\n{', marker: '.corrupt-' },
  { name: '空文件', raw: ' \r\n\t', marker: '.empty-' },
] as const;

for (const fixture of fixtures) {
  test(`P0-DATA-01：模型库${fixture.name}不得降级后继续写入或启动模型迁移`, () => {
    const root = tmp();
    try {
      const file = path.join(root, 'models.json');
      fs.writeFileSync(file, fixture.raw);
      const store = new ModelStore(root, vault());
      assert.throws(() => store.ensureLocalOllama('u', 'fake-local'), (e: Error) => e instanceof DataCorruptionError);
      assert.equal(fs.readFileSync(file, 'utf8'), fixture.raw);
      assert.ok(fs.readdirSync(root).some((name) => name.startsWith(`models.json${fixture.marker}`)));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test(`P0-DATA-01：通道库${fixture.name}不得降级后启动网关或覆盖配置`, () => {
    const root = tmp();
    try {
      const file = path.join(root, 'channels.json');
      fs.writeFileSync(file, fixture.raw);
      const store = new ChannelsStore(root, vault());
      assert.throws(() => store.allKeys(), (e: Error) => e instanceof DataCorruptionError);
      assert.throws(() => store.create('u', { platform: 'wechat', name: '测试通道' }), (e: Error) => e instanceof DataCorruptionError);
      assert.equal(fs.readFileSync(file, 'utf8'), fixture.raw);
      assert.ok(fs.readdirSync(root).some((name) => name.startsWith(`channels.json${fixture.marker}`)));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

test('P0-DATA-01：模型和通道库真正 ENOENT 时保留健康首启能力', () => {
  const root = tmp();
  try {
    const models = new ModelStore(root, vault());
    assert.equal(models.ensureLocalOllama('u', 'fake-local').added, true);
    assert.equal(models.listProviders('u')[0]?.models[0], 'fake-local');
    const channels = new ChannelsStore(root, vault());
    assert.ok(channels.create('u', { platform: 'wechat', name: '测试通道' }));
    assert.deepEqual(channels.allKeys(), ['u']);
    assert.equal(channels.list('u').channels[0]?.name, '测试通道');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P0-DATA-01：从事故副本恢复后，模型迁移和通道读取照常', () => {
  const root = tmp();
  try {
    const modelFile = path.join(root, 'models.json');
    fs.writeFileSync(modelFile, '{"users":{');
    assert.throws(() => new ModelStore(root, vault()).listProviders('u'));
    const modelBackup = fs.readdirSync(root).find((name) => name.startsWith('models.json.corrupt-'));
    assert.ok(modelBackup);
    fs.writeFileSync(modelFile, JSON.stringify({ users: { u: { providers: [{ id: 'p', type: 'openai-compatible', name: '测试', baseURL: 'https://example.invalid/v1', models: ['m1'] }] } } }));
    assert.equal(new ModelStore(root, vault()).listProviders('u')[0]!.models.length, 1);
    assert.equal(fs.readFileSync(path.join(root, modelBackup), 'utf8'), '{"users":{');

    const channelFile = path.join(root, 'channels.json');
    fs.writeFileSync(channelFile, ' \n');
    assert.throws(() => new ChannelsStore(root, vault()).list('u'));
    const channelBackup = fs.readdirSync(root).find((name) => name.startsWith('channels.json.empty-'));
    assert.ok(channelBackup);
    fs.writeFileSync(channelFile, JSON.stringify({ users: { u: { list: [{ id: 'c', platform: 'wechat', name: '原通道', status: 'configured', enabled: true, createdAt: 1, updatedAt: 1 }] } } }));
    assert.equal(new ChannelsStore(root, vault()).list('u').channels[0]?.name, '原通道');
    assert.equal(fs.readFileSync(path.join(root, channelBackup), 'utf8'), ' \n');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
