import test from 'node:test';
import assert from 'node:assert/strict';
import { hlLine, langOf, numberUnified, pairHunks } from '../src/utils/diffhl';
import { toolTargetHint } from '../src/utils/toolChips';
import {
  applyMentionInsertion,
  collectUserPromptHistory,
  detectComposerTrigger,
  matchSlashItems,
  mergeMentionFiles,
  stepPromptHistory,
} from '../src/utils/composerAssist';
import { cloneMessages, serializeConv, type Conversation } from '../src/utils/conversation';

test('diffhl：字符串内的 URL、CSS 变量与色值绝不误判为注释，真注释正常识别', () => {
  const tsTokens = hlLine('const api = "https://example.com/a//b"; // real comment', 'clike');
  assert.ok(tsTokens.some((t) => t.c === 'str' && t.t === '"https://example.com/a//b"'));
  assert.ok(tsTokens.some((t) => t.c === 'com' && t.t === '// real comment'));

  const cssTokens = hlLine('  color: var(--fg-dim, #7aa2ff); /* theme token */', langOf('src/styles/app.css'));
  assert.ok(!cssTokens.some((t) => t.c === 'com' && t.t.includes('--fg-dim')), 'CSS 自定义属性不是 SQL 注释');
  assert.ok(!cssTokens.some((t) => t.c === 'com' && t.t.includes('#7aa2ff')), '十六进制色值不是 # 注释');
  assert.ok(cssTokens.some((t) => t.c === 'com' && t.t === '/* theme token */'));

  const pyTokens = hlLine('tag = "#not-a-comment"  # python comment', langOf('engine/agent.py'));
  assert.ok(pyTokens.some((t) => t.c === 'str' && t.t === '"#not-a-comment"'));
  assert.ok(pyTokens.some((t) => t.c === 'com' && t.t === '# python comment'));
});

test('diffhl：统一与并排视图均支持按块点击展开未改动段，并排视图保留左右真实行号', () => {
  const sameBlock = Array.from({ length: 8 }, (_, i) => `same-${i + 1}`);
  const hunks = [
    { type: 'del' as const, lines: ['old-1'] },
    { type: 'add' as const, lines: ['new-1', 'new-2'] },
    { type: 'same' as const, lines: sameBlock },
    { type: 'add' as const, lines: ['tail-new'] },
  ];

  const uniCollapsed = numberUnified(hunks);
  const collapsedRow = uniCollapsed.find((r) => r.collapsed);
  assert.ok(collapsedRow && collapsedRow.collapsed === 8 && collapsedRow.hunkIdx === 2);
  const lastUni = uniCollapsed[uniCollapsed.length - 1];
  assert.equal(lastUni.newNo, 11, '折叠后后续行号仍精确累加');

  const uniExpanded = numberUnified(hunks, new Set([2]));
  assert.ok(!uniExpanded.some((r) => r.collapsed), '加入 expanded 后该块完整展开');
  assert.equal(uniExpanded.length, 1 + 2 + 8 + 1);

  const sideCollapsed = pairHunks(hunks);
  assert.equal(sideCollapsed[0].left?.no, 1);
  assert.equal(sideCollapsed[0].right?.no, 1);
  assert.equal(sideCollapsed[1].left, null);
  assert.equal(sideCollapsed[1].right?.no, 2);
  assert.equal(sideCollapsed[2].collapsed, 8);
  assert.equal(sideCollapsed[3].right?.no, 11);

  const sideExpanded = pairHunks(hunks, new Set([2]));
  assert.ok(!sideExpanded.some((r) => r.collapsed));
  assert.equal(sideExpanded[2].left?.no, 2);
  assert.equal(sideExpanded[2].right?.no, 3);
});

test('toolTargetHint：从工具 JSON 参数提取简洁可读的文件路径、行号与命令预览', () => {
  assert.equal(
    toolTargetHint('read_file', JSON.stringify({ path: 'apps/backend/src/chat/jobs.ts', start_line: 40, end_line: 90 })),
    'chat/jobs.ts:40-90',
  );
  assert.equal(
    toolTargetHint('copy_file', JSON.stringify({ src: 'a/one.ts', dst: 'b/two.ts' })),
    'a/one.ts → b/two.ts',
  );
  assert.equal(
    toolTargetHint('search_files', JSON.stringify({ query: 'computeLineDiff', file_pattern: '*.ts' })),
    'computeLineDiff · *.ts',
  );
  assert.equal(
    toolTargetHint('run_command', JSON.stringify({ command: 'node   scripts/verify.mjs --suite types' })),
    'node scripts/verify.mjs --suite types',
  );
  assert.equal(toolTargetHint('read_file', '{broken json'), '');
});

test('补全只列出匹配的文件，允许匹配目录名和缩写', () => {
  const recent = ['旧材料/汇报表.csv'];
  const files = ['新计划/日程.md', 'src/ProjectSchedule.ts'];
  assert.deepEqual(mergeMentionFiles('无此文件', recent, files), []);
  assert.deepEqual(mergeMentionFiles('计划', recent, files), [{ path: '新计划/日程.md', recent: false }]);
  assert.deepEqual(mergeMentionFiles('psch', recent, files), [{ path: 'src/ProjectSchedule.ts', recent: false }]);
  assert.equal(mergeMentionFiles('', recent, files)[0]?.path, recent[0]);
});

test('编辑多段路径时，光标移回首词也不执行同名指令', () => {
  for (const cursor of [1, 3, 4, 5, 10]) assert.equal(detectComposerTrigger('/new/notes', cursor), null);
  assert.equal(detectComposerTrigger('/new 记录', 4)?.mode, 'slash');
});

test('composerAssist：`/` 斜杠菜单、`@` 文件提及插入与 `↑↓` 提问历史回溯', () => {
  assert.deepEqual(detectComposerTrigger('/wo', 3), { mode: 'slash', query: 'wo', start: 0, end: 3 });
  assert.equal(detectComposerTrigger('/api/chat/jobs', 14), null, '含多段斜杠的路径不当成快捷指令');
  assert.equal(detectComposerTrigger('联系 user@example.com', 21), null, '邮箱地址不误触 @ 文件提及');
  assert.deepEqual(detectComposerTrigger('请检查 @chat/jo 里的逻辑', 12), {
    mode: 'mention',
    query: 'chat/jo',
    start: 4,
    end: 12,
  });

  const slashHits = matchSlashItems('wb', [
    { id: 's1', name: '代码审查', prompt: '严格审查', enabled: true, pinned: true },
  ]);
  assert.equal(slashHits[0]?.key, 'workbench', '子序列 wb 命中 /workbench');

  const merged = mergeMentionFiles('jobs', ['apps/backend/src/chat/jobs.ts'], ['apps/backend/src/chat/jobs.ts', 'apps/frontend/src/components/JobsPanel.vue']);
  assert.equal(merged.length, 2, '自动去重');
  assert.equal(merged[0]?.recent, true, '本次对话改过的文件排在最前');

  const inserted = applyMentionInsertion('请看 @chat/jo 这里', 3, 11, 'apps\\backend\\src\\chat\\jobs.ts');
  assert.equal(inserted.text, '请看 @apps/backend/src/chat/jobs.ts 这里');

  const hist = collectUserPromptHistory([
    { role: 'user', content: '第一句' },
    { role: 'assistant', content: '回答一' },
    { role: 'user', content: '第二句' },
  ]);
  const s1 = stepPromptHistory(hist, -1, 'up', '草稿半句', '');
  assert.deepEqual(s1, { index: 1, text: '第二句', savedDraft: '草稿半句' });
  const s2 = stepPromptHistory(hist, s1!.index, 'up', s1!.text, s1!.savedDraft);
  assert.deepEqual(s2, { index: 0, text: '第一句', savedDraft: '草稿半句' });
  const s3 = stepPromptHistory(hist, s2!.index, 'down', s2!.text, s2!.savedDraft);
  assert.deepEqual(s3, { index: 1, text: '第二句', savedDraft: '草稿半句' });
  const s4 = stepPromptHistory(hist, s3!.index, 'down', s3!.text, s3!.savedDraft);
  assert.deepEqual(s4, { index: -1, text: '草稿半句', savedDraft: '' });
});

test('conversation：serializeConv 与 cloneMessages 完整保留 firstDeltaMs 与 filesChanged[].at', () => {
  const conv: Conversation = {
    id: 'c-persist',
    title: '持久化核验',
    updatedAt: 1000,
    messages: [
      { role: 'user', content: '改一下文件', at: 900 },
      {
        role: 'assistant',
        content: '改好了',
        at: 950,
        firstDeltaMs: 1280,
        filesChanged: [{ path: 'src/index.ts', op: 'edit', backup: 'bak/1', at: 1700000123 }],
      },
    ],
  };
  const ser = serializeConv(conv);
  assert.equal(ser.messages[1].firstDeltaMs, 1280);
  assert.equal(ser.messages[1].filesChanged?.[0]?.at, 1700000123);

  const cloned = cloneMessages(conv.messages!);
  assert.equal(cloned[1].firstDeltaMs, 1280);
  assert.equal(cloned[1].filesChanged?.[0]?.at, 1700000123);
});
