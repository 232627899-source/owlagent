import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ModelStore } from '../../src/models/store.js';
import { DataCorruptionError } from '../../src/core/safe-store.js';

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'oa-models-shape-'));
}

function vault(): never {
  return {
    encrypt: (value: string) => Buffer.from(value, 'utf8').toString('base64'),
    decrypt: (value: string) => Buffer.from(value, 'base64').toString('utf8'),
  } as never;
}

function corruption(error: unknown): boolean {
  return error instanceof DataCorruptionError;
}

const fixtures = [
  { name: '顶层数组', raw: '[\r\n  {"users":{}}\r\n]\r\n' },
  { name: 'users 数组', raw: '{\r\n  "users": []\r\n}\r\n' },
  { name: 'shares 对象', raw: '{\r\n  "users": {},\r\n  "shares": {}\r\n}\r\n' },
  { name: '顶层 null', raw: 'null\r\n' },
] as const;

for (const fixture of fixtures) {
  test(`P0-DATA-SHAPE：模型库${fixture.name}留证并拒绝启动、迁移和共享覆盖`, async () => {
    const root = tmp();
    try {
      const file = path.join(root, 'models.json');
      const raw = Buffer.from(fixture.raw, 'utf8');
      fs.writeFileSync(file, raw);
      const store = new ModelStore(root, vault());
      assert.throws(() => store.assertReadable(), corruption);
      assert.throws(() => store.ensureLocalOllama('u', 'fake-local'), corruption);
      assert.throws(() => store.shareModels('u', ['v']), corruption);
      const preserved: Buffer[] = [];
      preserved.push(fs.readFileSync(file));
      assert.deepEqual(preserved, [raw], '所有启动与保存链之后原字节仍不变');
      const backups = fs.readdirSync(root).filter((name) => name.startsWith('models.json.corrupt-'));
      assert.ok(backups.length > 0, '结构损坏也必须留事故副本');
      const evidence: Buffer[] = [];
      for (const name of backups) evidence.push(fs.readFileSync(path.join(root, name)));
      assert.deepEqual(evidence, backups.map(() => raw));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

test('P0-DATA-SHAPE：只有真正 ENOENT 允许健康新库和首次保存', () => {
  const root = tmp();
  try {
    const file = path.join(root, 'models.json');
    const store = new ModelStore(root, vault());
    assert.doesNotThrow(() => store.assertReadable());
    assert.equal(fs.existsSync(file), false, '只读预检本身不需要创建文件');
    assert.equal(store.ensureLocalOllama('u', 'fake-local').added, true);
    assert.equal(store.listProviders('u')[0]?.models[0], 'fake-local');
    assert.equal(fs.readdirSync(root).some((name) => name.startsWith('models.json.corrupt-')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P0-DATA-SHAPE：修复形状后同一 Store 可迁移、续期空跑、同步并保留模型共享', async () => {
  const root = tmp();
  try {
    const file = path.join(root, 'models.json');
    const raw = Buffer.from('{"users":{},"shares":{}}\r\n', 'utf8');
    fs.writeFileSync(file, raw);
    const store = new ModelStore(root, vault());
    assert.throws(() => store.assertReadable(), corruption);
    const backups = fs.readdirSync(root).filter((name) => name.startsWith('models.json.corrupt-'));
    assert.equal(backups.length, 1);

    fs.writeFileSync(file, JSON.stringify({
      users: {
        owner: {
          providers: [{
            id: 'p', type: 'openai-compatible', name: '测试', baseURL: 'https://example.invalid',
            apiKeyEncrypted: Buffer.from('fixture-token', 'utf8').toString('base64'), models: ['fixture-model'],
          }],
        },
        guest: { providers: [] },
      },
      shares: [{ from: 'owner', to: 'guest', createdAt: 1 }],
    }));
    assert.doesNotThrow(() => store.assertReadable());
    assert.deepEqual(store.getOwnConfig('owner').providers[0]?.models, ['fixture-model']);
    assert.equal(store.getConfig('guest').providers[0]?.id, 'p', '既有共享在恢复后仍生效');
    store.shareModels('owner', ['other'], ['p']);
    assert.equal(store.getConfig('other').providers[0]?.id, 'p', '恢复后新增共享工作流仍可用');
    const preserved: Buffer[] = [];
    preserved.push(fs.readFileSync(path.join(root, backups[0])));
    assert.deepEqual(preserved, [raw], '恢复不得改写事故副本');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
