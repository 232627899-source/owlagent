// X-19（2026-09-12 审查发现）：云端嵌入失效的告警文案写「已自动回落本机内置向量」，
//   实际实现是退回**关键词匹配**（语义召回层在失效期缺席）——文案把效果说大了，用户会以为语义搜索还在。
// 修复＝文案改实（关键词顶班 + 语义暂时缺席 + 换模型名恢复）。
// 源级闸的正当理由：probeEmbedding 不导出，唯一行为入口是 patrolKeys（要整套 ModelStore 角色配置 +
// 假嵌入 HTTP 服务 + 告警总线初始化才跑得起来，隔离壳不值）；钉的是「话术与实现对齐」这一处文案接线。
import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../../src/models/health.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

test('X-19：嵌入失效告警文案说实——关键词匹配顶班、语义召回暂时缺席、恢复路径照旧', () => {
  assert.ok(src.includes('关键词匹配顶班'), '告警必须如实说顶班的是关键词匹配');
  assert.ok(src.includes('语义召回暂时缺席'), '必须说清语义召回在失效期缺席（不许让用户以为语义搜索还在）');
  assert.ok(!src.includes('回落本机内置向量'), '旧的夸大文案「回落本机内置向量」必须整体撤掉');
});
