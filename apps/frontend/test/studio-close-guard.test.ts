// ★S-01（2026-09-12 审查发现）：剪辑器导出中点 ✕，原先只查 dirty 不查导出态——后端照样跑完落媒体库，
//   但结果不再回这个窗口、任何入口都找不到那份成片（用户以为没导成，磁盘却吃了）。
//   修复＝导出/处理在跑时关闭守卫先问一句（忙线形态话术说破「跑完也回不来」），直关/取消照旧可点（能力不减）。
// 源级闸的正当理由：导出中点关闭要起整页编辑器+真导出在跑才行为得起来；钉的是「忙线挡关」这条接线在不在。
import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../src/components/StudioEditor.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

test('S-01：导出/处理在跑时关闭必须先问（requestClose 查 exporting/opBusy）', () => {
  const i = src.indexOf('async function requestClose()');
  assert.ok(i > 0, 'requestClose 必须在');
  const body = src.slice(i, i + 900);
  assert.ok(/exporting\.value\s*\|\|\s*opBusy\.value/.test(body), '关闭出口必须查导出/处理态');
  assert.ok(body.includes('closeBusyAsk'), '必须进「忙线挡关」形态（话术与存盘话术分开）');
});

test('S-01：忙线形态话术说破「跑完也回不来这个窗口」，且直关/取消照旧可点（能力不减）', () => {
  assert.ok(src.includes('后端也会把它跑完'), '话术必须说破后端照样跑完');
  assert.ok(src.includes('结果不再回这个窗口'), '话术必须说破结果回不来');
  assert.ok(src.includes('closeBusyAsk = false'), '取消/直关必须把忙线形态收掉（不粘在确认条上）');
});
