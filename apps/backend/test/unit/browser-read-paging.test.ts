// rpa-browse-03（2026-09-12 审查发现）：内置浏览器「读网页」硬截断 10 万字、后半段 AI 够不着——分页化修复闸。
// ① /text 接 offset/max、带回 total/next_offset；② 不带参数时响应形状与旧版逐字节一致（{ok,text}·零回归）；
// ③ 引擎 read 接 offset、没读完注明怎么续（引擎侧行为真验在 engine/tests/test_browser_action_safety.py）。
import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';

test('rpa-browse-03：/text 分页接线三件套在（offset/max/next_offset），缺省形状不变', () => {
  const routes = readFileSync(new URL('../../src/browser/routes.ts', import.meta.url), 'utf8');
  const tIdx = routes.indexOf("r.get('/text'");
  assert.ok(tIdx > 0, '/text 路由必须在');
  const zone = routes.slice(tIdx, tIdx + 1600);
  assert.ok(zone.includes('offset') && zone.includes('max'), '路由必须接 offset/max');
  assert.ok(zone.includes('next_offset') && zone.includes('total'), '分页响应必须带 total 与 next_offset');
  assert.ok(zone.includes('hasPaging'), '必须区分带不带参数（不带时 {ok,text} 逐字节零回归）');
});

test('rpa-browse-03：manager.getText 分页签名与引擎续读注脚', () => {
  const mgr = readFileSync(new URL('../../src/browser/manager.ts', import.meta.url), 'utf8');
  assert.ok(/getText\(offset = 0, maxChars = 100000\)/.test(mgr), 'getText 必须带分页参数（缺省=旧口径）');
  const eng = readFileSync(new URL('../../../../engine/owlagent_engine/browser.py', import.meta.url), 'utf8');
  assert.ok(eng.includes('没读——要续读') || eng.includes('还有 %d 字没读'), '引擎 read 必须在没读完时注明续读方式');
});
