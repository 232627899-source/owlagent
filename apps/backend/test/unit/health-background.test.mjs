// /api/health 的 background：有没有长任务在后台跑。关停不等这些任务，换新版前启动器要靠它知道现在不能重启。
// 起一遍最小应用，用替身引擎和替身打包线程把每一种活停在半路，看它算不算数、做完归不归零。
// 数据目录是临时的，应用放在子进程里跑，跑完整个结束。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const BACKEND = fileURLToPath(new URL('../../', import.meta.url));

const APP = `
import cp from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import workers from 'node:worker_threads';
import { EventEmitter, once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
const started = []; // 起过的替身：引擎子命令和打包线程
const fake = (words, more) => { const it = Object.assign(new EventEmitter(), { words, ...more }); started.push(it); return it; };
// 只替换 Python 引擎。转译备份线程时，编译器仍需通过真正的子进程收发数据。
const realSpawn = cp.spawn;
cp.spawn = (...call) => {
  const args = call[1];
  if (!Array.isArray(args) || args[0] !== '-m' || args[1] !== 'owlagent_engine.cli') return realSpawn(...call);
  return fake(args, { stdin: new PassThrough().resume(), stdout: new PassThrough(), stderr: new PassThrough(), pid: 2_000_400_000, kill: () => true, unref() {} });
};
workers.Worker = new Proxy(workers.Worker, { construct: (Real, args) => (/backup-worker/.test(args[0]) ? fake(['打包'], { terminate: async () => 0 }) : Reflect.construct(Real, args)) });
syncBuiltinESMExports();
const load = (rel) => import(new URL(rel, process.env.OWL_TEST_SRC).href);
const { createMinimalApp } = await load('server/bootstrap.ts');
const { AuthService } = await load('auth/service.ts');
const { zipDirectoryToChunks } = await load('core/zip.ts');
const roots = (await load('config/paths.ts')).resolveDataRoots();
const auth = new AuthService(roots.appDataRoot, { publicMode: false });
auth.init();
const { app, loadRoutes } = createMinimalApp(roots, auth);
await loadRoutes();
const server = http.createServer(app).listen(0, '127.0.0.1');
await once(server, 'listening');
const { port } = server.address();
const token = { authorization: 'Bearer ' + auth.tokens.getStaticToken() };
const nap = () => new Promise((r) => setTimeout(r, 40));

const seen = {};
/** 等到「有没有活」变成 want 再记；等不到就把实际的记下来。 */
const look = async (name, want) => {
  for (let i = 0; i < 50; i++) {
    const { busy, background } = await (await fetch('http://127.0.0.1:' + port + '/api/health')).json();
    seen[name] = [busy, background > 0];
    if (busy === 0 && background > 0 === want) return;
    await nap();
  }
};
const post = async (route, body = {}) => (await fetch('http://127.0.0.1:' + port + route, { method: 'POST', headers: { ...token, 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
const open = (method, route, type) => http.request({ host: '127.0.0.1', port, path: route, method, headers: { ...token, 'content-type': type } }).on('error', () => {});
/** 下一个还没领走的替身，等它起来。 */
const next = async (word) => {
  for (let i = 0; i < 250; i++) {
    const at = started.findIndex((it) => it.words.includes(word));
    if (at >= 0) return started.splice(at, 1)[0];
    await nap();
  }
  throw new Error('没有等到「' + word + '」起来');
};
const finish = async (word, event) => {
  const it = await next(word);
  if (event) it.stdout.write(JSON.stringify(event) + '\\n');
  await nap();
  it.emit('close', 0, null);
};
/** 断开连接，再等一会儿让后端知道。 */
const drop = async (req) => { req.destroy(); await nap(); await nap(); };

await look('空闲', false);

const { task } = await post('/api/materials', { dest: path.join(roots.appDataRoot, '资料') });
await look('整理资料', true);
await post('/api/materials/' + task.id + '/cancel');
await look('整理停掉', false);

const film = open('POST', '/api/studio/timeline-export?ext=mp4&segments=' + encodeURIComponent('[[0,1]]'), 'application/octet-stream');
film.write('{"_params":{}}\\n片');
await look('导出成片，素材还在传', true);
film.end('段');
const encoder = await next('studio-timeline-export');
await drop(film);
await look('导出成片，网页关了还在编码', true);
started.push(encoder);
await finish('studio-timeline-export', { type: 'error', error: '测试到此为止' });
await look('导出结束', false);

await post('/api/models/providers', { type: 'openai-compatible', name: '测试', baseURL: 'http://127.0.0.1:9/v1', apiKey: 'test', models: ['test-chat'], assignments: { chat: 'test-chat' } });
const { room } = await post('/api/groupchat', { name: '测试组' });
for (const name of ['甲', '乙']) {
  const { persona } = await post('/api/personas', { name, prompt: '只回一句话' });
  await post('/api/groupchat/' + room.id + '/ai-members', { profileId: persona.id, name });
}
await post('/api/groupchat/' + room.id + '/messages', { text: '大家好' });
await look('工作组等第一位回复', true);
await finish('chat', { type: 'delta', text: '你好' });
const second = await next('chat');
await look('工作组等第二位回复', true);
started.push(second);
await finish('chat', { type: 'delta', text: '你好' });
await look('工作组回复完', false);

// 第一位一个字都不吐：到点停掉他，第二位照常回复。没有动静多久算卡住，由下面的环境变量缩短了
await post('/api/groupchat/' + room.id + '/messages', { text: '还在吗' });
await next('chat');
await finish('chat', { type: 'delta', text: '我在' });
await look('工作组里卡住的那位停掉了', false);
const { messages } = await (await fetch('http://127.0.0.1:' + port + '/api/groupchat/' + room.id + '/messages', { headers: token })).json();
seen.卡住以后群里看到的 = messages.slice(-2).map((m) => [m.sender.name, m.text]);

const recording = post('/api/rpa/recording/start');
await finish('desktop-status', { type: 'result', data: { ready: { record: { ok: true } } } });
await recording;
await look('正在录制流程', true);
await finish('record-loop');
await look('录制结束', false);

// 真的建索引要加载模型，这里只把向量库换成替身，路由用真的
const { createKnowledgeRouter } = await load('knowledge/routes.ts');
let built;
const vec = { embeddingInfo: () => ({ mode: 'remote' }), indexEntry: () => new Promise((r) => { built = r; }), chunkCount: async () => 1 };
const enableSearch = (list) => createKnowledgeRouter({ setVectorEnabled() {}, isVectorEnabled: () => true, list, get: (_ws, id) => list().entries.find((e) => e.id === id) }, vec)
  .stack.find((layer) => layer.route?.path === '/vector/enable').route.stack.at(-1).handle({}, { locals: { auth: { username: 'u', workspaceKey: 'u' } }, json() {} });
enableSearch(() => { throw new Error('知识库文件读不出来'); });
await look('知识库读不出来，索引没建', false);
enableSearch(() => ({ entries: [{ id: 'a', title: '标题', content: '正文' }] }));
await look('正在建检索索引', true);
built();
await look('索引建完', false);

// 整理任务、对话、聊天记录存知识，都从这里入库
const { gatewayCreateEntries } = await load('knowledge/gateway.ts');
const knowledge = { isVectorEnabled: () => true, get: () => undefined, create: (_ws, input, extra) => ({ ...input, id: extra.id }) };
for (const [name, end] of [['存进知识库', (r) => r()], ['存进知识库但索引没建成', (_r, fail) => fail(new Error('向量模型不通'))]]) {
  let settle;
  gatewayCreateEntries({ knowledge, vectorIndex: { indexEntry: () => new Promise((r, fail) => { settle = () => end(r, fail); }) } }, { account: 'u', workspaceKey: 'u', channel: 'kbtask' }, { title: '标题', content: '正文' });
  await look(name + '，后台还在建索引', true);
  settle();
  await look(name + '，建完', false);
}

const src = path.join(roots.appDataRoot, '..', '包');
fs.mkdirSync(src);
fs.writeFileSync(path.join(src, 'models.json'), '{"users":{}}');
const zip = [];
await zipDirectoryToChunks(src, (b) => { zip.push(b); });
const restore = open('POST', '/api/admin/restore', 'application/zip');
restore.write(zip[0]);
await look('恢复数据，包还在传', true);
restore.end(Buffer.concat(zip.slice(1)));
const snapshot = await next('打包');
await drop(restore);
await look('恢复数据，网页关了还在打快照', true);
snapshot.emit('message', { ok: true, fileCount: 1, totalBytes: 1 });
await look('恢复做完', false);

const broken = open('POST', '/api/admin/restore', 'application/zip');
broken.write('PK');
await look('又在恢复数据', true);
await drop(broken);
await look('包没传完就断开', false);

const backup = open('GET', '/api/admin/backup', 'application/json');
backup.end();
await next('打包');
await look('备份打包中', true);
await drop(backup);
await look('备份下载断开', false);

console.log('RESULT ' + JSON.stringify(seen));
process.exit(0);
`;

test('健康接口的 background：长任务在做就大于 0，网页关了还在做的也算，做完归零；busy 一直不变', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-health-bg-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const script = path.join(base, 'app.mjs');
  fs.writeFileSync(script, APP);
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^OWLAGENT_/.test(k)));
  const r = spawnSync(process.execPath, ['--import', 'tsx', script], {
    cwd: BACKEND, encoding: 'utf8', timeout: 80_000, windowsHide: true,
    env: { ...clean, HOME: base, USERPROFILE: base, OWL_TEST_SRC: new URL('../../src/', import.meta.url).href, OWLAGENT_APP_DATA: path.join(base, 'app'), OWLAGENT_AGENT_DATA: path.join(base, 'agent'), OWLAGENT_PUBLIC_MODE: '0', OWLAGENT_AUTOSTART_DRYRUN: '1', OWLAGENT_NO_PROGRESS_MS: '3000' },
  });
  const line = /^RESULT (.*)$/m.exec(r.stdout);
  assert.ok(line, `应用没跑完（${r.status ?? r.signal}）：${r.stdout.slice(-600)}${r.stderr.slice(-600)}`);
  assert.deepEqual(JSON.parse(line[1]), {
    空闲: [0, false],
    整理资料: [0, true], 整理停掉: [0, false],
    '导出成片，素材还在传': [0, true], '导出成片，网页关了还在编码': [0, true], 导出结束: [0, false],
    工作组等第一位回复: [0, true], 工作组等第二位回复: [0, true], 工作组回复完: [0, false],
    工作组里卡住的那位停掉了: [0, false],
    卡住以后群里看到的: [['甲', '（这次没有回复：模型很久没有任何动静，已经停掉。可以再问一次）'], ['乙', '我在']],
    正在录制流程: [0, true], 录制结束: [0, false],
    '知识库读不出来，索引没建': [0, false], 正在建检索索引: [0, true], 索引建完: [0, false],
    '存进知识库，后台还在建索引': [0, true], '存进知识库，建完': [0, false],
    '存进知识库但索引没建成，后台还在建索引': [0, true], '存进知识库但索引没建成，建完': [0, false],
    '恢复数据，包还在传': [0, true], '恢复数据，网页关了还在打快照': [0, true], 恢复做完: [0, false],
    又在恢复数据: [0, true], 包没传完就断开: [0, false],
    备份打包中: [0, true], 备份下载断开: [0, false],
  });
});
