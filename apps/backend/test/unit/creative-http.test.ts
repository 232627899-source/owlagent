import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { commandLab } from './fixtures/command-lab.js';
import { once } from 'node:events';
import express from 'express';

// 真实 HTTP、权限、子进程与文件存储。只有外部作图替成离线命令，记录 argv 和 stdin。
const fixtureCli = `body=json.load(sys.stdin)
note(body)
cmd=sys.argv[1]
if "拒绝" in body.get("prompt",""):
    out={"type":"error","error":"改图被拒绝"}
elif cmd=="ppt-redraw-bg":
    out={"type":"file","b64":"QUJD","applied":[],"failed":[]}
elif cmd=="ppt-source":
    out=dict(body.get("source") or {},type="result",derived=not body.get("source"))
else:
    out={"type":"image","images":[{"b64":"QUJD","mime":"image/webp"}]}
sys.stdout.write(json.dumps(out))
`;

test('画布与 PPT 请求只走已授权命令，保留原图、选择和源大纲', async (t) => {
  const { root, engine, appData, calls } = await commandLab(t, fixtureCli);
  const { ModelStore } = await import('../../src/models/store.js');
  const { Vault } = await import('../../src/core/vault.js');
  const { MediaStore, SOURCE_SIDECAR_SUFFIX } = await import('../../src/media/store.js');
  const { MemoryStore } = await import('../../src/memory/store.js');
  const { createImageRouter } = await import('../../src/chat/image-routes.js');
  const { createPptRouter } = await import('../../src/chat/ppt-routes.js');
  const { engineSpawnConfig } = await import('../../src/core/engine-run.js');
  assert.equal(engineSpawnConfig().engineDir, engine, '必须使用隔离的命令入口');
  const models = new ModelStore(appData, new Vault(appData));
  const provider = models.upsertProvider('admin', {
    type: 'openai-compatible', baseURL: 'https://test.invalid/v1', name: '示例', apiKey: 'fake', models: ['image-model'],
  });
  models.setRole('admin', 'image', provider.id, 'image-model');
  const media = new MediaStore(appData);
  const memory = new MemoryStore(appData);
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    const role = req.header('role');
    if (role) res.locals.auth = { username: 'admin', workspaceKey: 'admin', role, permissions: { chat: false }, profileDir: 'default' };
    next();
  });
  app.use(createImageRouter(models, memory, media));
  app.use(createPptRouter(models, media, memory));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const post = (route: string, body: object, role = 'admin') => fetch('http://127.0.0.1:' + address.port + route, {
    method: 'POST', headers: { 'content-type': 'application/json', role }, body: JSON.stringify(body),
  });
  const input = { image: 'data:image/png;base64,QUJD', note: '改为蓝色 & 保留结构', size: '16:9' };
  for (const route of ['/image', '/image/edit', '/ppt/redraw-bg-inplace', '/ppt/source']) {
    assert.equal((await post(route, input, '')).status, 401);
    assert.equal((await post(route, input, 'user')).status, 403);
  }
  assert.equal((await post('/image/edit', { image: { b64: 'QUJD', mime: 5 } })).status, 400);
  assert.equal((await post('/image/edit', { image: 'data:text/plain;base64,QUJD' })).status, 400);
  assert.equal((await post('/image', { prompt: ' ' })).status, 400);
  assert.equal(calls.length, 0);
  assert.deepEqual(await (await post('/image/edit', input)).json(), { image: 'data:image/webp;base64,QUJD' });
  const [argv, params] = calls[0]!;
  assert.deepEqual(argv, ['image-edit']);
  assert.deepEqual(params.image, { b64: 'QUJD', mime: 'image/png' });
  assert.equal(params.model, 'image-model');
  assert.equal(params.size, '16:9');
  assert.equal(params.type, 'openai-compatible');
  assert.equal(params.providerId, undefined);
  assert.ok(String(params.prompt).includes(input.note));
  const refused = await post('/image/edit', { image: { b64: 'QUJD' }, note: '拒绝' });
  assert.equal(refused.status, 502);
  assert.deepEqual(await refused.json(), { error: '改图被拒绝' });
  assert.deepEqual(calls.map(([argv]) => argv), [['image-edit'], ['image-edit']]);
  assert.equal((await post('/image', { prompt: ' 山景 ' })).status, 200);
  assert.equal(calls[2]![1].size, '');
  assert.equal(calls[2]![1].prompt, '山景');

  const src = path.join(root, '原稿.pptx');
  fs.writeFileSync(src, Buffer.from('ABC'));
  const outline = { title: '交付方案', pages: [{ title: '设备' }], with_images: true, use_logo: false };
  const url = media.saveFileFromPath('default', src, 'pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation', '原稿', JSON.stringify(outline));
  const stored = media.resolveUrlToPath(url);
  assert.ok(stored && fs.existsSync(stored + SOURCE_SIDECAR_SUFFIX));
  const response = await post('/ppt/source', { url });
  assert.equal(response.status, 200);
  const source = await response.json() as Record<string, unknown>;
  assert.equal(source.derived, false);
  assert.equal(source.useLogo, false);
  assert.equal(source.withImages, true);
  assert.deepEqual(source.pages, outline.pages);
  const redraw = (regenIndices: unknown[]) => post('/ppt/redraw-bg-inplace', { baseUrl: url, regenIndices, name: '原稿.pptx' });
  assert.equal((await redraw([null, false, '', ' ', [], -1, 2.5])).status, 400);
  const ok = await redraw([null, '2', 2, '5', '', false]);
  assert.equal(ok.status, 200);
  assert.equal((await ok.json() as { name: string }).name, '原稿.pptx');
  const all = calls;
  assert.deepEqual(all.map(([argv]) => argv), [['image-edit'], ['image-edit'], ['image'], ['ppt-source'], ['ppt-redraw-bg']]);
  assert.deepEqual(all.at(-1)![1].regen_indices, [2, 5]);
  assert.equal(all.at(-1)![1].base_path, stored);
});
