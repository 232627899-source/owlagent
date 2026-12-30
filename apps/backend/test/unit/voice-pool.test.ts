import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import express from 'express';
import { commandLab } from './fixtures/command-lab.js';

const cli = `import time,os
def emit(value):
    print(json.dumps(value), flush=True)
if sys.argv[1]=="translate-serve":
    previous=None
    for line in sys.stdin:
        packet=json.loads(line)
        msg=packet['text']
        note({"text":msg,"pid":os.getpid(),"model":(packet.get("providers") or [{}])[0].get("model")})
        tag={"_request_id":packet["_request_id"]}
        if msg=="exit":
            sys.exit(13)
        if previous:
            emit(dict(previous,type="delta",text="late"))
            emit(dict(previous,type="result",data={"text":"stale"}))
        print("startup diagnostics",flush=True)
        emit(dict(tag,type="delta",text=msg))
        if msg.startswith("slow"):
            time.sleep(10)
        if msg=="fail":
            emit(dict(tag,type="error",error="翻译被拒绝"))
        else:
            emit(dict(tag,type="result",data={"text":msg+"!"}))
        previous=tag
else:
    body=json.load(sys.stdin)
    note(body)
    if sys.argv[1]=="tts-clone" and not body.get("audioB64"):
        emit(dict(type="error",error="缺少录音"))
    else:
        outputs={"tts":{"b64":"QUJD"},"tts-voices":{"voices":[{"id":"v"}]},"tts-clone":{"voiceId":"custom"},
                 "asr":{"text":"识别正文"},"translate-savedoc":{"b64":"QUJD","ext":"docx"}}
        sys.stdout.write(json.dumps(dict(type="result",data=outputs[sys.argv[1]])))
`;

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { resolve, promise };
}

class Client extends EventEmitter {
  destroyed = false;
  close() { this.destroyed = true; this.emit('close'); }
}

test('真实子进程并发翻译隔离、超时与断线回收，旧回执不能落到下一位用户', { timeout: 30000 }, async t => {
  const {calls, appData} = await commandLab(t, cli);
  process.env.OWLAGENT_TRANSLATE_CONCURRENCY = '2';
  const voice = await import('../../src/core/engine-voice.js');
  const translate = voice.runEngineTranslate;
  try {
    const started = signal();
    const slow = translate({ text: 'slow-1' }, { owner: 'A', timeoutMs: 3000, onDelta: () => started.resolve() });
    await started.promise;
    const received: string[] = [];
    const next = await translate({ text: '及时处理' }, { owner: 'B', onDelta: value => received.push(value) });
    assert.equal(next.data?.text, '及时处理!');
    assert.deepEqual(received, ['及时处理']);
    assert.notEqual(calls[0]![1].pid, calls[1]![1].pid);
    const other = await translate({ text: '后续请求' }, { owner: 'C', onDelta: value => received.push(value) });
    assert.equal(other.data?.text, '后续请求!');
    assert.deepEqual(received, ['及时处理', '后续请求']);
    assert.equal(calls[1]![1].pid, calls[2]![1].pid);
    assert.match((await slow).error || '', /超时/);
    const a = new Client(), b = new Client(), c = new Client();
    const startA = signal(), startB = signal();
    const first = translate({ text: 'slow-a' }, { owner: 'A', client: a, onDelta: () => startA.resolve() });
    const second = translate({ text: 'slow-b' }, { owner: 'B', client: b, onDelta: () => startB.resolve() });
    await Promise.all([startA.promise, startB.promise]);
    const cancelled = translate({ text: 'never sent' }, { owner: 'C', client: c });
    const waiting = translate({ text: '正常排队' }, { owner: 'D' });
    c.close();
    assert.ok((await cancelled).error);
    a.close();
    assert.match((await first).error || '', /取消/);
    assert.equal((await waiting).data?.text, '正常排队!');
    b.close();
    assert.match((await second).error || '', /取消/);
    assert.equal(calls.some(([,v]) => v.text === 'never sent'), false);
    for (const client of [a, b, c]) assert.equal(client.listenerCount('close'), 0);
    assert.match((await translate({ text: 'exit' })).error || '', /退出/);
    assert.equal((await translate({ text: 'fail' })).error, '翻译被拒绝');
    const many = await Promise.all(Array.from({ length: 24 }, (_, i) => translate({ text: '译文' + i }, {
      owner: '用户' + (i % 12), onDelta(value) { if (value === '译文0') throw new Error('disconnect'); },
    })));
    many.forEach((reply, i) => assert.equal(reply.data?.text, '译文' + i + '!'));
    assert.equal(new Set(calls.filter(([,v]) => String(v.text).startsWith('译文')).map(([, v]) => v.pid)).size, 2);
    assert.equal((await voice.runEngineTts({})).data?.b64, 'QUJD');
    assert.equal((await voice.runEngineAsr({})).data?.text, '识别正文');
    assert.equal((await voice.runEngineTtsVoices({})).data?.voices?.[0]?.id, 'v');
    assert.equal((await voice.runEngineTtsClone({})).error, '缺少录音');
    assert.equal((await voice.runEngineTtsClone({audioB64:'QUJD'})).data?.voiceId, 'custom');
    assert.equal((await voice.runEngineMd2Docx({markdown: '内容'})).data?.ext, 'docx');
    await t.test('工作区选模、并行实时翻译、导出表格和 Word 文档生命周期', async () => {
      const { ModelStore } = await import('../../src/models/store.js');
      const { Vault } = await import('../../src/core/vault.js');
      const { createTranslateRouter } = await import('../../src/chat/translate-routes.js');
      const models = new ModelStore(appData, new Vault(appData));
      const account = 'tester';
      const ws = 'r:editor';
      for (const [user, chat] of [[ws, 'gpt-4.1-mini'], [account, 'other-text-mini']] as const) {
        models.upsertProvider(user, {
          name: '模拟', type: 'openai-compatible', baseURL: 'https://example.invalid/v1',
          models: ['gpt-image-1-mini', 'seed-translation-lite', 'whisper-mini', 'text-embedding-mini', chat],
          apiKey: 'test-only',
        });
      }
      const app = express();
      app.use(express.json());
      app.use((req, res, next) => {
        res.locals.auth = { username: account, workspaceKey: req.header('workspace') || ws, role: 'admin' };
        next();
      });
      app.use(createTranslateRouter(models));
      const server = app.listen(0, '127.0.0.1');
      try {
        await once(server, 'listening');
        const addr = server.address();
        assert.ok(addr && typeof addr === 'object');
        const request = (route: string, body?: object, workspace = ws, method = body ? 'POST' : 'GET') =>
          fetch('http://127.0.0.1:' + addr.port + '/translate' + route, {
            method, headers: {'Content-Type': 'application/json', workspace}, body: JSON.stringify(body),
            signal: AbortSignal.timeout(10000),
          });
        assert.equal((await request('', {text: '文本', target: 22})).status, 400);
        const texts = ['=2+1', '设备交付', '客户, "反馈"', '并行1', '并行2'];
        const bodies = await Promise.all(texts.map(async text => (await request('', {text})).text()));
        bodies.forEach((stream, i) => assert.deepEqual(stream.trim().split('\n').map(line => JSON.parse(line)),
          [{delta: texts[i]}, {result: texts[i] + '!'}]));
        assert.ok(calls.slice(-texts.length).every(([, v]) => v.model === 'gpt-4.1-mini'));
        const recent = await (await request('/history?limit=2')).json() as { items: object[]; total: number };
        assert.equal(recent.total, texts.length);
        assert.equal(recent.items.length, 2);
        assert.deepEqual(await (await request('/history', undefined, account)).json(), {items: [], total: 0});
        const csv = await (await request('/history/download')).text();
        assert.ok(csv.includes('"客户, ""反馈"""'));
        assert.ok(csv.includes("\"'=2+1\""));
        const doc = {title:'试运行.docx', count: 2, markdown: '中英文记录'};
        assert.equal((await request('/docs', {markdown: '  '})).status, 400);
        const created = await (await request('/docs', doc)).json() as { id: string; ok: boolean };
        assert.ok(created.ok && created.id);
        const list = await (await request('/docs')).json() as {items: {id: string}[]};
        assert.deepEqual(list.items.map(d => d.id), [created.id]);
        const route = '/docs/' + created.id;
        assert.equal((await request(route + '/content', undefined, account)).status, 404);
        assert.equal((await request(route + '/download', undefined, account)).status, 404);
        assert.equal((await request(route + '.', undefined, ws, 'DELETE')).status, 400);
        const back = await (await request(route + '/content')).json() as {markdown: string};
        assert.equal(back.markdown, doc.markdown);
        const download = await request(route + '/download');
        assert.equal(download.status, 200);
        assert.equal(await download.text(), 'ABC');
        assert.ok(!download.headers.get('content-disposition')?.includes('.docx.docx'));
        for (const removed of [true, false]) {
          assert.deepEqual(await (await request(route, undefined, ws, 'DELETE')).json(), {ok: true, removed});
        }
        assert.equal((await request(route + '/content')).status, 404);
        assert.equal((await request(route + '/download')).status, 404);
        assert.deepEqual(await (await request('/docs')).json(), {items: []});
      } finally {
        server.closeAllConnections();
        server.close();
      }
    });
  } finally {
    await voice.stopTranslateWorkers();
  }
});
