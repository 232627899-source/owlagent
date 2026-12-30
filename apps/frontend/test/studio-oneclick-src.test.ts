// ★2026-09-12 审查发现⑨：一键成片把已是媒体库同源（/api/media/…）的素材也 fetch 字节再上传一份——
//   每跑一次媒体库多一整套重复副本（磁盘只增不减）。修复＝同源地址直接透传（后端 resolveByUrl 本就反解得回磁盘）。
// 源级闸的正当理由：这条是「上传循环里的一处跳过分支」接线，行为级要起整页编辑器+真后端素材库；钉的是分支在不在。
import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../src/components/StudioEditor.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

test('⑨ 一键成片同源素材绝不重传（/api/media/ 直接透传，磁盘不再长重复副本）', () => {
  const i = src.indexOf("u0.startsWith('/api/media/')");
  assert.ok(i > 0, '上传循环里必须有同源直通分支');
  const tail = src.slice(i, i + 260);
  assert.ok(/urls\.push\(u0\);\s*continue;/.test(tail.replace(/\n/g, ' ')), '同源素材必须直推 URL 并跳过上传（continue）');
});

test('⑨ 非同源（blob/一次性地址）照旧真上传（零回归）', () => {
  assert.ok(src.includes('studioUploadMaterial(blob'), '非同源素材仍走 studioUploadMaterial 真上传');
});
