import test from 'node:test';
import assert from 'node:assert/strict';
import { ref } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import * as XLSX from 'xlsx';
import { extractFileText } from '../src/utils/docextract';
import { useAttachmentPipeline, type Attachment, MAX_FILE_BYTES } from '../src/utils/attachments';
import type { MediaCapabilities } from '../src/api/media';

function pipeline() {
  const messages: string[] = [];
  const files = ref<Attachment[]>([]);
  const api = useAttachmentPipeline(files, ref({ pipeline: false } as MediaCapabilities), (text) => messages.push(text));
  return { files, messages, ...api };
}

test('真实 Excel 多表解析在知识库与附件间一致，空工作表不冒充正文', async () => {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([]), '空表');
  const file = () => new File([XLSX.write(book, { bookType: 'xlsx', type: 'array' })], '测试.XLSX');
  assert.equal(await extractFileText(file()), '');
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['城市','数量'],['杭州',12]]), '汇总');
  const table = file();
  const text = await extractFileText(table);
  assert.equal(text, '# 汇总\n城市,数量\n杭州,12');
  const { classify } = pipeline();
  assert.equal((await classify(table)).text, text);
});

test('一批附件部分不可读时提示具体文件，保留其他内容和原顺序', async () => {
  const { files, addFiles, messages } = pipeline();
  const large = new File(['1'], 'large.zip');
  Object.defineProperty(large, 'size', { value: MAX_FILE_BYTES + 1 });
  const bad = new File(['x'], 'broken.md');
  bad.arrayBuffer = async () => { throw new Error('busy'); };
  await addFiles([new File(['甲'], 'a.md'), bad, large, new File([], 'empty.txt'), new File(['乙'], 'b.md')]);
  assert.deepEqual(files.value.map(f => f.text), ['甲', '乙']);
  assert.equal(messages.length, 1);
  for (const name of ['large.zip', 'empty.txt', 'broken.md']) assert.ok(messages[0].includes(name));
});

test('只在选择媒体时探测能力，失败重试、同批共用请求，旧服务仍按原文件处理', async t => {
  const stub = (key: string, value: unknown) => {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else Reflect.deleteProperty(globalThis, key);
    });
  };
  stub('localStorage', { getItem: () => null });
  setActivePinia(createPinia());
  const probes: string[] = [];
  const uploads: string[] = [];
  let respond!: (value: Response) => void;
  stub('fetch', async (url: string) => {
    probes.push(url);
    if (probes.length === 1) return new Response('', { status: 404 });
    if (probes.length === 2) throw new Error('临时断网');
    if (probes.length === 3) return Response.json({ pipeline: false, sourceUploads: true });
    if (probes.length > 4) throw new Error('重复探测');
    return new Promise<Response>(resolve => { respond = resolve; });
  });
  stub('FileReader', class {
    result = 'data:audio/wav;base64,eA==';
    onload?: () => void;
    readAsDataURL() { this.onload?.(); }
  });
  stub('XMLHttpRequest', class {
    upload = {};
    status = 200;
    responseText = JSON.stringify({ ok: true, url: '/api/media/uploaded' });
    onload?: () => void;
    open() {}
    setRequestHeader() {}
    send(file: File) { uploads.push(file.name); this.onload?.(); }
  });
  const audio = new File(['x'], '录音.wav', { type: 'audio/wav' });
  const model = new File(['glTF'], '零件.glb');
  const text = new File(['笔记'], '笔记.txt');
  const p = pipeline();
  await p.addFiles([text]);
  assert.equal(p.files.value[0].text, '笔记');
  assert.equal(probes.length, 0);

  for (const attempt of [1, 2, 3]) {
    p.files.value = [];
    await p.addFiles([model, audio]);
    assert.equal(probes.length, attempt);
    assert.deepEqual(uploads, []);
    assert.match(p.files.value[0].error || '', /无法上传三维原件/);
    assert.equal(p.files.value[1].kind, 'file');
    assert.match(p.files.value[1].dataUrl || '', /^data:audio/);
  }

  p.files.value = [];
  const pending = p.addFiles([audio, text, model]);
  assert.deepEqual(probes, Array(4).fill('/api/media/capabilities'));
  assert.equal(p.files.value[0].phase, 'processing');
  p.removeAttachment(2);
  respond(Response.json({ pipeline: true, sourceUploads: true }));
  await pending;
  assert.deepEqual(uploads, [audio.name], '取消的模型不能重新入列或上传');
  assert.equal(p.files.value[0].mediaUrl, '/api/media/uploaded');
  assert.equal(p.files.value[1].text, '笔记');
  const next = pipeline();
  await next.addFiles([model]);
  assert.equal(probes.length, 4, '成功后复用同一份能力结果');
  assert.deepEqual(uploads, [audio.name, model.name]);
  assert.equal(next.files.value[0].mime, 'model/gltf-binary');
  assert.equal(next.files.value[0].mediaUrl, '/api/media/uploaded');
});
