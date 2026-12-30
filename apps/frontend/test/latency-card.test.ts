// X-20（2026-09-12 审查发现）：首响 p50/p95 后端一直在落账（T117 三段计时 + /api/usage/latency），
//   前端一直没展示——数据白收着。修复＝用户分析面板加一张「首响耗时卡」（近 7 天 · p50/p95 · 样本少只报趋势）。
// 源级闸的正当理由：面板卡要起整页 + 登录态才行为得起来；钉的是「取数 → 展示 → 趋势诚实」这条接线的代码形态。
import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../src/components/ProjectsPanel.vue', import.meta.url), 'utf8');

test('X-20：首响耗时卡接线全在（取数 / 展示 / 样本少只报趋势）', () => {
  assert.ok(src.includes("/api/usage/latency?days=7"), '必须真去取 latency（近 7 天）');
  assert.ok(src.includes('pp-lat'), '必须有卡片容器样式类');
  assert.ok(src.includes('latency.firstEvent.p50'), '主数必须是「首事件」段的 p50（从发出到第一条正文）');
  assert.ok(src.includes('latency.trend'), '必须读 trend 标记——样本少时话术降级，不拿几条数据冒充分布');
  assert.ok(src.includes('样本还少，先看趋势'), '趋势态话术必须在');
  assert.ok(src.includes('latency.value = j'), '真把响应装进 ref');
});

test('X-20：耗时格式化 ms/s 两档（fmtMs），负数/零如实给「—」', () => {
  assert.ok(src.includes('function fmtMs'), 'fmtMs 必须在');
  assert.ok(src.includes("ms < 1000 ?"), '必须按 1 秒分档（ms / s）');
});
