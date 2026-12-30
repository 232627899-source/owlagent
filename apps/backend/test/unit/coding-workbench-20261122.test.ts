import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TextEncoder } from 'node:util';
import { staticAdminAuth } from '../../src/auth/service.js';
import { computeLineDiff, decodeDiffText } from '../../src/chat/line-diff.js';
import { queryWorkspaceFiles } from '../../src/chat/workspace-files.js';
import { HarnessLessonStore } from '../../src/harness/lessons.js';
import { injectLessons, recordLessonsFromLines } from '../../src/chat/job-lessons.js';

test('line-diff：万行级大文件线性内存计算 diff 不爆堆，前后相同段准确聚拢', () => {
  const oldLines: string[] = [];
  const newLines: string[] = [];
  for (let i = 0; i < 6000; i++) {
    const line = `export const item_${i} = ${i};`;
    oldLines.push(line);
    if (i === 1200) {
      newLines.push(`export const item_${i} = ${i * 10}; // updated`);
      newLines.push(`export const extra_${i} = true;`);
    } else if (i === 4500) {
      // 删除第 4500 行
    } else {
      newLines.push(line);
    }
  }
  const hunks = computeLineDiff(oldLines.join('\n'), newLines.join('\n'));
  const dels = hunks.filter((h) => h.type === 'del').flatMap((h) => h.lines);
  const adds = hunks.filter((h) => h.type === 'add').flatMap((h) => h.lines);
  assert.deepEqual(dels, ['export const item_1200 = 1200;', 'export const item_4500 = 4500;']);
  assert.deepEqual(adds, ['export const item_1200 = 12000; // updated', 'export const extra_1200 = true;']);
});

test('decodeDiffText：UTF-8 BOM、CRLF 与 GB18030 中文编码都能正确还原且不整篇标红', () => {
  const gbkBytes = Buffer.from([
    0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4, 0x0d, 0x0a,
    0xb5, 0xda, 0xb6, 0xfe, 0xd0, 0xd0,
  ]);
  const decodedGbk = decodeDiffText(gbkBytes);
  assert.equal(decodedGbk, '中文测试\n第二行');

  const utf8Bom = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from(new TextEncoder().encode('中文测试\r\n第二行')),
  ]);
  assert.equal(decodeDiffText(utf8Bom), '中文测试\n第二行');
  assert.deepEqual(computeLineDiff(decodedGbk, decodeDiffText(utf8Bom)), [
    { type: 'same', lines: ['中文测试', '第二行'] },
  ]);
});

test('workspace-files：异步扫描并按文件名与子序列打分，自动跳过敏感密钥与 node_modules', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-wsfiles-'));
  try {
    fs.mkdirSync(path.join(dir, 'src', 'chat'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'chat', 'jobs.ts'), 'export const x = 1;\n');
    fs.writeFileSync(path.join(dir, 'src', 'chat', 'routes.ts'), 'export const y = 2;\n');
    fs.writeFileSync(path.join(dir, '.env'), 'SECRET=1\n');
    fs.writeFileSync(path.join(dir, 'node_modules', 'pkg', 'index.js'), 'module.exports = {};\n');

    const admin = staticAdminAuth();
    const all = await queryWorkspaceFiles(admin, { dir, q: '', limit: 20 });
    const paths = all.files.map((x) => x.path);
    assert.ok(paths.includes('src/chat/jobs.ts'));
    assert.ok(paths.includes('src/chat/routes.ts'));
    assert.ok(!paths.some((p) => p.includes('node_modules')), '跳过 node_modules');
    assert.ok(!paths.some((p) => p.endsWith('.env')), 'checkRead 敏感文件不进自动补全');

    const filtered = await queryWorkspaceFiles(admin, { dir, q: 'jobs', limit: 5 });
    assert.equal(filtered.files[0]?.path, 'src/chat/jobs.ts');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('经验账本：unchecked 步骤、验证未通过与子代理失败均能确定性留痕，且编程轮正常召回注入', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-lessons-20261122-'));
  try {
    const store = new HarnessLessonStore(dir);
    const lines = [
      JSON.stringify({
        type: 'coding_plan',
        steps: [
          { text: '写接口', status: 'done' },
          { text: '跑回归验证', status: 'unchecked' },
        ],
        verify: { cmd: 'npm test', ok: false },
      }),
      JSON.stringify({
        type: 'tool_result',
        name: 'delegate_task',
        summary: '2/3 完成，失败 1 个子任务：数据库迁移脚本报错',
      }),
    ];
    const written = recordLessonsFromLines(store, 'alice', lines, {
      stopped: true,
      convId: 'conv-1',
      task: '重构接口并迁移数据库',
    });
    assert.equal(written, 3, '停止未完步 + 验证未过 + 子代理失败 三类确定性信号全部入账');

    const stored = store.list('alice');
    assert.equal(stored.length, 3);

    const payload: {
      memory?: string;
      messages: Array<{ role: string; content: string }>;
    } = {
      memory: '基础偏好',
      messages: [{ role: 'user', content: '继续重构接口并迁移数据库' }],
    };
    const injected = injectLessons(store, 'alice', payload);
    assert.ok(injected.items.length >= 1, '命中并返回来源透明回执');
    assert.ok((payload.memory || '').includes('基础偏好'));
    assert.ok(injected.block.length > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
