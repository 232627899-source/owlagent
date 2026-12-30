import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import { MediaStore } from '../../src/media/store.js';
import {
  preprocessMedia,
  type MediaPreprocessDeps,
  type PreprocessResult,
} from '../../src/media/media-preprocess.js';
import { conversationWorkspaceRoot } from '../../src/core/engine-run.js';
import { wantsMediaEditing, wantsVerbatimTranscript } from '../../src/chat/delivery.js';
import { preprocessMediaRefs } from '../../src/chat/media-prep.js';
import { transcribeMediaRefs } from '../../src/channels/gateway-reply.js';

interface TestFile {
  name: string;
  mime: string;
  mediaUrl?: string;
  text?: string;
}

interface TestMessage {
  role: string;
  content: string;
  files: TestFile[];
}

interface Sandbox {
  root: string;
  media: MediaStore;
  url: string;
  sourcePath: string;
  cacheDir: string;
}

const SOURCE_AUDIO = Buffer.from('P1-20-SOURCE');

// 逐字节核对实际写出的二进制素材与输入夹具，源文件与副本一起被改写也能发现。
async function expectMediaBytes(filename: string, expected: Buffer) {
  const file = await fs.promises.open(filename, 'r');
  try {
    assert.equal((await file.stat()).size, expected.length);
    assert.deepEqual(await buffer(file.readableWebStream()), expected);
  } finally { await file.close(); }
}

async function withSandbox(fn: (s: Sandbox) => Promise<void>): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-p1-20-'));
  try {
    const media = new MediaStore(root);
    const url = media.saveFileB64('alice', SOURCE_AUDIO.toString('base64'), 'mp3', 'audio/mpeg');
    const sourcePath = media.resolveUrlToPath(url)!;
    const cacheDir = media.transcriptCacheDir('alice', media.mediaKeyFromUrl(url));
    await fn({ root, media, url, sourcePath, cacheDir });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function messages(url: string): TestMessage[] {
  return [{ role: 'user', content: '转写这段录音', files: [{ name: '录音.mp3', mime: 'audio/mpeg', mediaUrl: url }] }];
}

function job(): Record<string, unknown> {
  return { id: 'job-p1-20', cancelled: false, username: 'alice', workspaceKey: 'alice', profileDir: 'alice' };
}

function access(): Record<string, unknown> {
  return { username: 'alice', profileDir: 'alice', role: 'user', publicMode: false };
}

function makeDeps(
  calls: number[],
  chunkCount: number,
  transcribe: (index: number) => Promise<{ ok: boolean; text?: string }> | { ok: boolean; text?: string },
  writeTextFile?: MediaPreprocessDeps['writeTextFile'],
): MediaPreprocessDeps {
  return {
    capabilities: async () => ({ packagePresent: true, asrUp: true, canTranscribe: true }),
    segmentAudioToWavs: async (_srcPath, outDir, base) => {
      fs.mkdirSync(outDir, { recursive: true });
      return Array.from({ length: chunkCount }, (_, index) => {
        const chunkPath = path.join(outDir, `${base}_${String(index).padStart(4, '0')}.wav`);
        fs.writeFileSync(chunkPath, `chunk-${index}`);
        return chunkPath;
      });
    },
    transcribeSegment: async (chunkPath) => {
      const index = Number(/_(\d{4})\.wav$/.exec(path.basename(chunkPath))?.[1]);
      calls.push(index);
      return transcribe(index);
    },
    writeTextFile,
  };
}

function injectedPreprocess(
  deps: MediaPreprocessDeps,
  observe: (result: PreprocessResult) => void,
): typeof preprocessMedia {
  return async (srcPath, mime, scratchDir, onProgress, shouldCancel, cacheDir, cloudAsr) => {
    const result = await preprocessMedia(srcPath, mime, scratchDir, onProgress, shouldCancel, cacheDir, cloudAsr, deps);
    observe(result);
    return result;
  };
}

function doneFiles(cacheDir: string): string[] {
  return fs.readdirSync(cacheDir).filter((name) => name.startsWith('done')).sort();
}

function segmentFiles(cacheDir: string): string[] {
  return fs.readdirSync(cacheDir).filter((name) => /^seg_\d{4}\.txt$/.test(name)).sort();
}

test('P1-20 成功—失败—成功：首轮保留源和成功段，第二轮只补失败段并按原序完成', async () => {
  await withSandbox(async (s) => {
    const calls: number[] = [];
    let failMiddle = true;
    let latest: PreprocessResult | undefined;
    const deps = makeDeps(calls, 3, (index) => {
      if (index === 1 && failMiddle) return { ok: false };
      return { ok: true, text: ['第一段', '第二段', '第三段'][index] };
    });
    const run = injectedPreprocess(deps, (result) => { latest = result; });
    const msgs = messages(s.url);
    const depsForChat = {
      media: s.media,
      preprocess: run,
      emit: () => {},
      handleLine: () => {},
    };
    const opts = { payload: { messages: msgs }, mediaAccess: access() };

    await preprocessMediaRefs(depsForChat as never, job() as never, opts as never);
    const firstFile = msgs[0].files[0];
    assert.deepEqual({
      done: latest?.done,
      doneFiles: doneFiles(s.cacheDir),
      segmentFiles: segmentFiles(s.cacheDir),
      sourceExists: fs.existsSync(s.sourcePath),
      mediaUrl: firstFile.mediaUrl ?? null,
      asrCalls: [...calls],
    }, {
      done: false,
      doneFiles: [],
      segmentFiles: ['seg_0000.txt', 'seg_0002.txt'],
      sourceExists: true,
      mediaUrl: s.url,
      asrCalls: [0, 1, 2],
    }, '部分失败不能写完成缓存、清成功段、删源或丢掉可重试引用');
    assert.equal(latest?.subtitle, '第一段\n第三段', '首轮允许保留部分文本');
    assert.deepEqual(latest?.failedSegments, [1], '返回 ok:false 的段必须记入 failedSegments');
    assert.match(latest?.notes.join('；') || '', /第 2 段.*(失败|没成功)/, 'notes 必须点名失败段');
    assert.ok(firstFile.text?.includes('第一段\n第三段'));

    failMiddle = false;
    calls.length = 0;
    await preprocessMediaRefs(depsForChat as never, job() as never, opts as never);
    const secondFile = msgs[0].files[0];
    assert.deepEqual(calls, [1], '已有 text 也不能跳过未完成的 mediaUrl；第二轮只 ASR 失败段');
    assert.equal(latest?.done, true);
    assert.equal(latest?.subtitle, '第一段\n第二段\n第三段', '缓存段与补转段必须按原始顺序拼接');
    assert.equal(fs.readFileSync(path.join(s.cacheDir, 'done.txt'), 'utf8'), '第一段\n第二段\n第三段');
    assert.ok(fs.existsSync(path.join(s.cacheDir, 'done.meta.json')), '新完成缓存必须带版本元数据');
    assert.deepEqual(segmentFiles(s.cacheDir), [], '全部成功并完成缓存后才清段缓存');
    assert.equal(fs.existsSync(s.sourcePath), false, '全部成功后才允许调用层删源');
    assert.equal(secondFile.mediaUrl ?? null, null, 'fullyDone 后才清 mediaUrl');
    assert.ok(secondFile.text?.includes('第一段\n第二段\n第三段'));
  });
});

test('P1-20 完成缓存写失败：done=false 且不删源，下一轮全靠段缓存完成', async () => {
  await withSandbox(async (s) => {
    const calls: number[] = [];
    let failDoneWrite = true;
    let latest: PreprocessResult | undefined;
    const deps = makeDeps(calls, 3, (index) => ({ ok: true, text: `第${index + 1}段` }), (filePath, text) => {
      if (failDoneWrite && path.basename(filePath) === 'done.txt') throw new Error('注入的完成缓存写失败');
      fs.writeFileSync(filePath, text, 'utf8');
    });
    const run = injectedPreprocess(deps, (result) => { latest = result; });
    const msgs = messages(s.url);
    const depsForChat = { media: s.media, preprocess: run, emit: () => {}, handleLine: () => {} };
    const opts = { payload: { messages: msgs }, mediaAccess: access() };

    await preprocessMediaRefs(depsForChat as never, job() as never, opts as never);
    assert.deepEqual({
      done: latest?.done,
      doneFiles: doneFiles(s.cacheDir),
      segmentFiles: segmentFiles(s.cacheDir),
      sourceExists: fs.existsSync(s.sourcePath),
      mediaUrl: msgs[0].files[0].mediaUrl ?? null,
    }, {
      done: false,
      doneFiles: [],
      segmentFiles: ['seg_0000.txt', 'seg_0001.txt', 'seg_0002.txt'],
      sourceExists: true,
      mediaUrl: s.url,
    }, '完成缓存没落盘就不能宣称完成，更不能删源');
    assert.match(latest?.notes.join('；') || '', /完成缓存.*(失败|没成功)/);

    failDoneWrite = false;
    calls.length = 0;
    await preprocessMediaRefs(depsForChat as never, job() as never, opts as never);
    assert.deepEqual(calls, [], '所有段已成功时，重试只补写完成缓存，不重复 ASR');
    assert.equal(latest?.done, true);
    assert.equal(fs.existsSync(s.sourcePath), false);
    assert.equal(msgs[0].files[0].mediaUrl ?? null, null);
    assert.equal(fs.readFileSync(path.join(s.cacheDir, 'done.txt'), 'utf8'), '第1段\n第2段\n第3段');
  });
});

test('P1-20 段异常也记失败；源仍在时旧 done 不可信，源已删时保留旧缓存只读兜底', async () => {
  await withSandbox(async (s) => {
    const donePath = path.join(s.cacheDir, 'done.txt');
    fs.writeFileSync(donePath, '旧代码写下的半截缓存');
    const calls: number[] = [];
    let latest: PreprocessResult | undefined;
    const deps = makeDeps(calls, 2, (index) => {
      if (index === 1) throw new Error('注入的 ASR 段异常');
      return { ok: true, text: '第一段' };
    });
    const run = injectedPreprocess(deps, (result) => { latest = result; });
    const msgs = messages(s.url);
    const depsForChat = { media: s.media, preprocess: run, emit: () => {}, handleLine: () => {} };

    await preprocessMediaRefs(depsForChat as never, job() as never, {
      payload: { messages: msgs }, mediaAccess: access(),
    } as never);
    assert.deepEqual(calls, [0, 1], '源仍存在时不能拿旧 done 跳过真实重转');
    assert.equal(latest?.done, false);
    assert.equal(latest?.subtitle, '第一段');
    assert.deepEqual(latest?.failedSegments, [1], '段异常也必须记入 failedSegments');
    assert.match(latest?.notes.join('；') || '', /第 2 段.*注入的 ASR 段异常/);
    assert.deepEqual(doneFiles(s.cacheDir), [], '不可信的旧完成标记不能继续残留');
    assert.equal(fs.existsSync(s.sourcePath), true);
    assert.equal(msgs[0].files[0].mediaUrl, s.url);

    fs.writeFileSync(donePath, '旧代码留下的完整缓存');
    fs.unlinkSync(s.sourcePath);
    const fallbackMsgs = messages(s.url);
    calls.length = 0;
    await preprocessMediaRefs(depsForChat as never, job() as never, {
      payload: { messages: fallbackMsgs }, mediaAccess: access(),
    } as never);
    assert.deepEqual(calls, [], '源已被旧代码删除时，旧缓存是唯一的只读兜底，不能再 ASR');
    assert.ok(fallbackMsgs[0].files[0].text?.includes('旧代码留下的完整缓存'));
    assert.equal(fallbackMsgs[0].files[0].mediaUrl ?? null, null);
  });
});

test('P1-20 外部通道：部分失败保留 mediaUrl 和源，已有 text 的下一轮仍可完成', async () => {
  await withSandbox(async (s) => {
    let calls = 0;
    const msgs = messages(s.url);
    const stores = {
      media: s.media,
      modelStore: { getConfig: () => ({ providers: [] }) },
      preprocess: async () => {
        calls++;
        return calls === 1
          ? { subtitle: '通道半截', notes: ['第 2 段转写失败'], ok: true, done: false }
          : { subtitle: '通道完整', notes: [], ok: true, done: true };
      },
    };

    await transcribeMediaRefs(stores as never, 'alice', msgs as never, undefined, access() as never);
    assert.equal(calls, 1);
    assert.equal(msgs[0].files[0].mediaUrl, s.url, '外部通道也只能在 fullyDone 后清 mediaUrl');
    assert.equal(fs.existsSync(s.sourcePath), true);
    assert.ok(msgs[0].files[0].text?.includes('通道半截'));

    await transcribeMediaRefs(stores as never, 'alice', msgs as never, undefined, access() as never);
    assert.equal(calls, 2, '已有 text 不得永久跳过未完成的通道媒体');
    assert.equal(msgs[0].files[0].mediaUrl ?? null, null);
    assert.equal(fs.existsSync(s.sourcePath), false);
    assert.ok(msgs[0].files[0].text?.includes('通道完整'));
  });
});

test('通道转写仅对待处理文件解析一次凭据，识别失败仅影响当份录音，命中缓存不再取密钥', async () => {
  await withSandbox(async s => {
    const second = s.media.saveFileB64('alice', Buffer.from('another').toString('base64'), 'mp3', 'audio/mpeg');
    const batch = [...messages(s.url), ...messages(second)];
    let reads = 0;
    let secrets = 0;
    const asr: Array<Parameters<typeof preprocessMedia>[6]> = [];
    const stores = {
      media: s.media,
      modelStore: {
        getConfig(key: string) {
          assert.equal(key, 'alice');
          reads++;
          return {
            providers: [{ id: 'configured', type: 'openai-compatible', baseURL: 'https://asr.invalid/v1', models: ['whisper-1'] }],
            roles: { asr: { providerId: 'configured', model: 'whisper-1' } },
          };
        },
        getApiKey() { secrets++; return 'test-fake-key'; },
      },
      async preprocess(...args: Parameters<typeof preprocessMedia>) {
        asr.push(args[6]);
        const [src, mime, scratch, report, cancelled, cache] = args;
        const deps = makeDeps([], 1, () => ({ ok: true, text: '已完成的录音' }));
        return preprocessMedia(src, mime, scratch, report, cancelled, cache, undefined, deps);
      },
    };
    await transcribeMediaRefs(stores as never, 'alice', batch as never, undefined, access() as never);
    assert.equal(reads, 1);
    assert.equal(secrets, 1);
    assert.equal(asr.length, 2);
    assert.equal(typeof asr[0], 'function');
    assert.equal(typeof asr[1], 'function');
    assert.notEqual(asr[0], asr[1]);
    assert.ok(!JSON.stringify(batch).includes('test-fake-key'));
    assert.equal(fs.existsSync(s.sourcePath), false);
    assert.ok(doneFiles(s.cacheDir).includes('done.meta.json'));
    const repeat = messages(s.url);
    await transcribeMediaRefs(stores as never, 'alice', repeat as never, undefined, access() as never);
    assert.ok(repeat[0]!.files[0]!.text?.includes('已完成的录音'));
    assert.equal(reads, 1);
    assert.equal(secrets, 1);
    assert.equal(asr.length, 2);
  });
});

function editSession(s: Sandbox, prompt: string, url = s.url, name = '录音.mp3', convId = 'test-edit') {
  const childEnv: NodeJS.ProcessEnv = { OWLAGENT_APP_DATA: s.root };
  const folder = conversationWorkspaceRoot(childEnv, convId, 'alice')!;
  childEnv.OWLAGENT_FS_ROOT = folder;
  const inputs = messages(url);
  const file = inputs[0].files[0];
  file.name = name;
  if (/\.glb$/i.test(name)) file.mime = 'model/gltf-binary';
  inputs[0].content = prompt;
  const opts = { payload: { messages: inputs, allow_fs_read: true }, mediaAccess: access(), childEnv };
  const events: { type: string; url?: string; text?: string }[] = [];
  const run = (preprocess: typeof preprocessMedia = async () => { throw new Error('不应进入转写'); }) =>
    preprocessMediaRefs({ media: s.media, emit: (_job, line) => events.push(JSON.parse(line)), handleLine: () => {}, preprocess },
      { ...job(), convId } as never, opts as never);
  return { run, file, opts, events, folder };
}

test('编辑音视频时保留原件，区分同名素材，重试同一上传不再增加副本', async () => {
  await withSandbox(async s => {
    const first = editSession(s, '把纯音乐调整到 8 秒');
    await first.run();
    assert.equal(first.file.mediaUrl, undefined);
    assert.match(first.file.text!, /对话素材.*录音.mp3/);
    assert.equal(first.events.find(event => event.type === 'media')?.url, s.url);
    await expectMediaBytes(s.sourcePath, SOURCE_AUDIO);
    await expectMediaBytes(path.join(first.folder, first.file.name), SOURCE_AUDIO);
    const other = Buffer.from('P2-20-SOURCE');
    const url = s.media.saveFileB64('alice', other.toString('base64'), 'mp3', 'audio/mpeg');
    const second = editSession(s, '给视频配乐，保留音乐原件', url, '../../录音.mp3');
    await second.run();
    assert.match(second.file.name, /^录音-[a-f0-9]{10}\.mp3$/);
    await expectMediaBytes(path.join(first.folder, second.file.name), other);
    const retry = editSession(s, '剪辑配乐', url);
    await retry.run();
    assert.equal(retry.file.name, second.file.name);
    assert.equal(fs.readdirSync(first.folder).length, 2);
    await expectMediaBytes(path.join(first.folder, first.file.name), SOURCE_AUDIO);
    const isolated = editSession(s, '剪辑音乐', url, '录音.mp3', 'another-chat');
    await isolated.run();
    assert.notEqual(first.folder, isolated.folder);
    assert.equal(isolated.file.name, '录音.mp3');
  });
});

test('流式 GLB 验证头和长度。无权限、工作区变化、损坏文件均不得写入对话', async () => {
  await withSandbox(async s => {
    const data = Buffer.alloc(28);
    data.write('glTF');
    data.writeUInt32LE(2, 4);
    data.writeUInt32LE(data.length, 8);
    data.writeUInt32LE(8, 12);
    data.write('JSON{}      ', 16);
    const url = s.media.saveFileB64('alice', data.toString('base64'), 'glb', 'model/gltf-binary');
    const x = editSession(s, '重建四轮底盘', url, '底盘.glb');
    x.opts.payload.allow_fs_read = false;
    await assert.rejects(x.run(), /权限/);
    x.opts.payload.allow_fs_read = true;
    x.opts.childEnv.OWLAGENT_FS_ROOT = s.root;
    await assert.rejects(x.run(), /素材目录/);
    x.opts.childEnv.OWLAGENT_FS_ROOT = x.folder;
    const bad = s.media.saveFileB64('alice', data.subarray(0, 22).toString('base64'), 'glb', 'model/gltf-binary');
    await assert.rejects(editSession(s, '轮胎', bad, '破损.glb').run(), /GLB/);
    assert.equal(fs.existsSync(x.folder), false);
    await x.run();
    await expectMediaBytes(path.join(x.folder, '底盘.glb'), data);
    assert.equal(x.file.mediaUrl, undefined);
    assert.ok(x.events.some(event => event.text?.includes('底盘.glb')));
    const outsider = s.media.saveFileB64('bob', data.toString('base64'), 'glb', 'model/gltf-binary');
    const denied = editSession(s, '装配车辆', outsider, '其他人.glb');
    Object.assign(denied.opts.mediaAccess, { publicMode: true });
    await assert.rejects(denied.run(), /无权/);
    assert.equal(denied.events.length, 0);
    assert.deepEqual(fs.readdirSync(x.folder), ['底盘.glb']);
  });
});

test('剪辑并转写时原件和字幕同时可用，单独逐字稿仍走转写专线', async () => {
  await withSandbox(async s => {
    const x = editSession(s, '剪辑录音，转写成文字并配字幕');
    assert.equal(wantsVerbatimTranscript(x.opts.payload.messages), false);
    const calls: number[] = [];
    await x.run(injectedPreprocess(makeDeps(calls, 1, () => ({ ok: true, text: '车轮转动正常' })), () => {}));
    assert.deepEqual(calls, [0]);
    assert.match(x.file.text!, /对话素材[\s\S]+车轮转动正常/);
    assert.ok(fs.existsSync(path.join(x.folder, '录音.mp3')));
    assert.ok(fs.existsSync(s.sourcePath));
    assert.equal(wantsVerbatimTranscript(editSession(s, '请把录音转写成文字，不用剪辑').opts.payload.messages), true);
  });
});

test('媒体编辑、课程内容、逐字稿的指令应分开识别，附件空白问题不沿用旧意图', () => {
  for (const text of ['剪一段正面镜头', '配乐延长至八秒', '缩短到3.25秒', '换成附件里的音乐', '做成8秒版', 'Loop this track to 8 seconds']) {
    assert.ok(wantsMediaEditing(text), text);
  }
  for (const text of ['总结剪辑课程', '把剪辑课转成文字', '无需剪辑，整理逐字稿', '把这个视频转成文字，不要配乐']) {
    assert.equal(wantsMediaEditing(text), false, text);
  }
  assert.equal(wantsVerbatimTranscript([
    { role: 'user', content: '请逐字转写这段录音' },
    { role: 'user', content: '', files: [{ name: '新的.mp3', mime: 'audio/mpeg', mediaUrl: '/api/media/u/audio/new.mp3' }] },
  ]), false);
});

test('当前编辑缺失原件时不能使用上次同名文件，已取消的历史请求不影响下一轮', async () => {
  await withSandbox(async s => {
    const first = editSession(s, '请把音乐调整为 8 秒');
    await first.run();
    const file = path.join(first.folder, first.file.name);
    await expectMediaBytes(file, SOURCE_AUDIO);
    fs.unlinkSync(s.sourcePath);
    const missing = editSession(s, '请把音乐缩短到 5 秒');
    await assert.rejects(missing.run(), /失效/);
    missing.opts.payload.messages.push({ role: 'user', content: '请给我一份交接清单', files: [] });
    await missing.run();
    assert.equal(missing.events.length, 0);
    await expectMediaBytes(file, SOURCE_AUDIO);
  });
});
