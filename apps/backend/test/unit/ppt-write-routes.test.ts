import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createPptRouter } from '../../src/chat/ppt-routes.js';
import { engineSpawnConfig } from '../../src/core/engine-run.js';
import { MediaStore } from '../../src/media/store.js';
import { adminPermissions } from '../../src/auth/permissions.js';
import type { AuthInfo } from '../../src/auth/service.js';
import type { ModelStore } from '../../src/models/store.js';
import type { MemoryStore } from '../../src/memory/store.js';

interface EditResultItem {
  index: number;
  page?: unknown;
  sid?: unknown;
  code?: string;
  error?: string;
}

interface EditResultBody {
  ok?: boolean;
  partial?: boolean;
  url?: string;
  error?: string;
  applied?: EditResultItem[];
  failed?: EditResultItem[];
}

interface MockResponse {
  locals: { auth: AuthInfo };
  statusCode: number;
  body: EditResultBody | undefined;
  status(code: number): MockResponse;
  json(body: EditResultBody): MockResponse;
}

type RouteHandler = (req: { body?: unknown }, res: MockResponse) => void | Promise<void>;
interface RouteLayer {
  route?: {
    path?: string;
    methods?: Record<string, boolean>;
    stack: Array<{ handle: RouteHandler }>;
  };
}

interface Fixture {
  media: MediaStore;
  baseUrl: string;
  originalPath: string;
  originalSha256: string;
  sid: number;
  otherSid: number;
  write(edits: unknown): Promise<{ status: number; body: EditResultBody }>;
  pptxFiles(): string[];
  outputPath(body: EditResultBody): string;
  readTexts(file: string): Record<string, string>;
  sha256(file: string): string;
}

const FIXTURE_PYTHON = `
import io, json
from pptx import Presentation
from pptx.util import Inches
prs = Presentation()
slide = prs.slides.add_slide(prs.slide_layouts[6])
a = slide.shapes.add_textbox(Inches(1), Inches(1), Inches(4), Inches(1))
a.text_frame.text = "Alpha"
b = slide.shapes.add_textbox(Inches(1), Inches(3), Inches(4), Inches(1))
b.text_frame.text = "Beta"
buf = io.BytesIO()
prs.save(buf)
print(json.dumps({"b64": __import__("base64").b64encode(buf.getvalue()).decode("ascii"), "sid": int(a.shape_id), "otherSid": int(b.shape_id)}))
`;

const READBACK_PYTHON = `
import json, sys
from pptx import Presentation
prs = Presentation(sys.argv[1])
out = {}
for shape in prs.slides[0].shapes:
    if getattr(shape, "has_text_frame", False):
        out[str(int(shape.shape_id))] = shape.text_frame.text
print(json.dumps(out, ensure_ascii=False))
`;

const SHA256_PYTHON = `
import hashlib, json, sys
with open(sys.argv[1], "rb") as fh:
    print(json.dumps(hashlib.sha256(fh.read()).hexdigest()))
`;

function pythonJson(script: string, args: string[] = []): unknown {
  const { engineDir, py, childEnv } = engineSpawnConfig();
  const stdout = execFileSync(py, ['-c', script, ...args], {
    cwd: engineDir,
    env: childEnv,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  return JSON.parse(stdout);
}

function handlerFor(router: object, routePath: string): RouteHandler {
  const layers = Reflect.get(router, 'stack') as RouteLayer[];
  const layer = layers.find((entry) => entry.route?.path === routePath && entry.route.methods?.post);
  assert.ok(layer?.route, `找不到生产路由 ${routePath}`);
  const handler = layer.route.stack[layer.route.stack.length - 1]?.handle;
  assert.ok(handler, `生产路由 ${routePath} 没有 handler`);
  return handler;
}

function mockResponse(auth: AuthInfo): MockResponse {
  const res: MockResponse = {
    locals: { auth },
    statusCode: 200,
    body: undefined,
    status(code) {
      res.statusCode = code;
      return res;
    },
    json(body) {
      res.body = body;
      return res;
    },
  };
  return res;
}

async function withFixture(run: (fx: Fixture) => Promise<void>): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-ppt-write-route-'));
  const saved = {
    app: process.env.OWLAGENT_APP_DATA,
    agent: process.env.OWLAGENT_AGENT_DATA,
    files: process.env.OWLAGENT_FILES_ROOT,
  };
  process.env.OWLAGENT_APP_DATA = path.join(root, 'app');
  process.env.OWLAGENT_AGENT_DATA = path.join(root, 'agent');
  process.env.OWLAGENT_FILES_ROOT = path.join(root, 'files');
  try {
    const media = new MediaStore(path.join(root, 'app'));
    const made = pythonJson(FIXTURE_PYTHON) as { b64: string; sid: number; otherSid: number };
    const baseUrl = media.saveFileB64(
      'default',
      made.b64,
      'pptx',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      '合成原件',
    );
    const originalPath = media.resolveUrlToPath(baseUrl);
    assert.ok(originalPath);
    const sha256 = (file: string): string => pythonJson(SHA256_PYTHON, [file]) as string;
    const originalSha256 = sha256(originalPath);
    const auth: AuthInfo = {
      username: 'admin',
      role: 'admin',
      profileDir: 'default',
      permissions: adminPermissions(),
      via: 'session',
      workspaceKey: 'admin',
    };
    const router = createPptRouter({} as ModelStore, media, {} as MemoryStore);
    const handler = handlerFor(router, '/ppt/write');
    const write: Fixture['write'] = async (edits) => {
      const res = mockResponse(auth);
      await handler({ body: { baseUrl, edits, name: '合成写回' } }, res);
      assert.ok(res.body, '生产路由必须返回 JSON body');
      return { status: res.statusCode, body: res.body };
    };
    const outputPath = (body: EditResultBody): string => {
      assert.ok(typeof body.url === 'string', '成功或部分成功必须给媒体 URL');
      const resolved = media.resolveUrlToPath(body.url);
      assert.ok(resolved, '媒体 URL 必须能回解到真实文件');
      assert.ok(fs.existsSync(resolved), '媒体 URL 对应的文件必须真实存在');
      return resolved;
    };
    await run({
      media,
      baseUrl,
      originalPath,
      originalSha256,
      sid: made.sid,
      otherSid: made.otherSid,
      write,
      outputPath,
      sha256,
      pptxFiles: () => fs.readdirSync(path.join(media.directory, 'default', 'files')).filter((name) => name.endsWith('.pptx')),
      readTexts: (file) => pythonJson(READBACK_PYTHON, [file]) as Record<string, string>,
    });
  } finally {
    if (saved.app === undefined) delete process.env.OWLAGENT_APP_DATA; else process.env.OWLAGENT_APP_DATA = saved.app;
    if (saved.agent === undefined) delete process.env.OWLAGENT_AGENT_DATA; else process.env.OWLAGENT_AGENT_DATA = saved.agent;
    if (saved.files === undefined) delete process.env.OWLAGENT_FILES_ROOT; else process.env.OWLAGENT_FILES_ROOT = saved.files;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

test('P2-04 /ppt/write：page:0 合法编辑真实写入并回读，原件不变', async () => {
  await withFixture(async (fx) => {
    const count = fx.pptxFiles().length;
    const result = await fx.write([{ page: 0, sid: fx.sid, text: '合法写入' }]);
    assert.equal(result.status, 200);
    assert.equal(result.body.ok, true);
    assert.equal(result.body.partial, false);
    assert.deepEqual(result.body.failed, []);
    assert.deepEqual(result.body.applied?.map((item) => item.index), [0]);
    const out = fx.outputPath(result.body);
    assert.notEqual(out, fx.originalPath);
    const texts = fx.readTexts(out);
    assert.equal(texts[String(fx.sid)], '合法写入');
    assert.equal(texts[String(fx.otherSid)], 'Beta');
    assert.equal(fx.pptxFiles().length, count + 1);
    assert.equal(fx.sha256(fx.originalPath), fx.originalSha256, '请求不得改写原 PPT');
  });
});

test('P2-04 /ppt/write：非法 page/sid 与缺字段逐项 422，原索引和原值保留且不产文件', async () => {
  await withFixture(async (fx) => {
    const count = fx.pptxFiles().length;
    const result = await fx.write([
      { page: 0, sid: 'not-a-number', text: '非法 sid' },
      { sid: fx.sid, text: '缺 page' },
      { page: 0, text: '缺 sid' },
      { page: 0, sid: fx.sid },
    ]);
    assert.equal(result.status, 422);
    assert.equal(result.body.ok, false);
    assert.equal(result.body.url, undefined);
    assert.deepEqual(result.body.applied, []);
    assert.deepEqual(result.body.failed?.map((item) => item.index), [0, 1, 2, 3]);
    assert.ok(result.body.failed?.every((item) => item.code === 'invalid_edit'));
    assert.equal(result.body.failed?.[0]?.sid, 'not-a-number');
    assert.equal(fx.pptxFiles().length, count);
    assert.equal(fx.sha256(fx.originalPath), fx.originalSha256, '请求不得改写原 PPT');

    const malformed = await fx.write({ page: 0, sid: fx.sid, text: '非数组 edits' });
    assert.equal(malformed.status, 422);
    assert.deepEqual(malformed.body.failed?.map((item) => item.index), [0]);
    assert.equal(fx.pptxFiles().length, count);
  });
});

test('P2-04 /ppt/write：全部页/框未命中 422，不保存假成功文件', async () => {
  await withFixture(async (fx) => {
    const count = fx.pptxFiles().length;
    const result = await fx.write([
      { page: 0, sid: 999999, text: '未知 shape' },
      { page: 99, sid: fx.sid, text: '越界页' },
    ]);
    assert.equal(result.status, 422);
    assert.equal(result.body.ok, false);
    assert.equal(result.body.url, undefined);
    assert.deepEqual(result.body.applied, []);
    assert.deepEqual(result.body.failed?.map((item) => item.code), ['shape_not_found', 'page_out_of_range']);
    assert.deepEqual(result.body.failed?.map((item) => item.index), [0, 1]);
    assert.equal(fx.pptxFiles().length, count);
    assert.equal(fx.sha256(fx.originalPath), fx.originalSha256, '请求不得改写原 PPT');
  });
});

test('P2-04 /ppt/write：混合有效/无效明确 partial，成功项写入且索引不错位', async () => {
  await withFixture(async (fx) => {
    const count = fx.pptxFiles().length;
    const result = await fx.write([
      { page: 0, sid: 'not-a-number', text: '先失败' },
      { page: 0, sid: fx.sid, text: '混合中实际写入' },
      { page: 0, text: '缺 sid' },
    ]);
    assert.equal(result.status, 200);
    assert.equal(result.body.ok, false);
    assert.equal(result.body.partial, true);
    assert.deepEqual(result.body.applied?.map((item) => item.index), [1]);
    assert.deepEqual(result.body.failed?.map((item) => item.index), [0, 2]);
    const texts = fx.readTexts(fx.outputPath(result.body));
    assert.equal(texts[String(fx.sid)], '混合中实际写入');
    assert.equal(texts[String(fx.otherSid)], 'Beta');
    assert.equal(fx.pptxFiles().length, count + 1);
    assert.equal(fx.sha256(fx.originalPath), fx.originalSha256, '请求不得改写原 PPT');
  });
});

test('P2-04 /ppt/write：显式空 edits 的既有复制语义产出相同字节，不与非法项混淆', async () => {
  await withFixture(async (fx) => {
    const count = fx.pptxFiles().length;
    const result = await fx.write([]);
    assert.equal(result.status, 200);
    assert.equal(result.body.ok, true);
    assert.equal(result.body.partial, false);
    assert.deepEqual(result.body.applied, []);
    assert.deepEqual(result.body.failed, []);
    const out = fx.outputPath(result.body);
    assert.notEqual(out, fx.originalPath);
    assert.equal(fx.sha256(out), fx.originalSha256, '无文字修改的显式复制必须与底稿字节一致');
    assert.deepEqual(fx.readTexts(out), fx.readTexts(fx.originalPath));
    assert.equal(fx.pptxFiles().length, count + 1);
    assert.equal(fx.sha256(fx.originalPath), fx.originalSha256, '请求不得改写原 PPT');
  });
});
