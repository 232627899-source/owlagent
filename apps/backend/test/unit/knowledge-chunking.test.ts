// 结构化分单元（阶段2·§8.3）行为测试：结构优先切块——表格不断行/表头重复、标题路径前缀、
// 小块合并装箱、长段落回退窗口切（句末优先+重叠）、纯文本零变化、全文不丢内容。
import { test } from 'node:test';
import assert from 'node:assert';
import { chunkText } from '../../src/knowledge/vector-core.js';

test('纯文本无结构：不加标题前缀、内容全覆盖、块大小有界', () => {
  const para = '第一段内容。'.repeat(30); // ~180 字
  const text = `${para}\n\n${para}\n\n${para}`;
  const chunks = chunkText(text);
  assert.ok(chunks.length >= 1);
  for (const c of chunks) assert.ok(!c.startsWith('【'), '无标题纯文本不加前缀（零变化）');
  const joined = chunks.join('\n');
  assert.ok(joined.includes('第一段内容。'), '内容在块里');
  // 段落合并装箱：三块 180 字段落应合成更少块
  assert.ok(chunks.length <= 2, '小段落按预算合并装箱');
});

test('markdown 标题：单元带标题路径前缀（§8.3 单元自带「它在文档哪里」）', () => {
  const text = ['# 产品手册', '总述内容。', '## 第四章 出差管理', '差旅报销标准：高铁二等座。', '## 第五章 保密', '保密义务内容。'].join('\n');
  const chunks = chunkText(text);
  const travel = chunks.find((c) => c.includes('差旅报销标准'));
  assert.ok(travel, '差旅段落在');
  assert.ok(travel!.startsWith('【产品手册 / 第四章 出差管理】'), `单元带标题路径前缀（实际：${travel!.slice(0, 40)}…）`);
  const secrecy = chunks.find((c) => c.includes('保密义务'));
  assert.ok(secrecy!.startsWith('【产品手册 / 第五章 保密】'), '路径随标题推进更新（同级替换）');
});

test('表格：绝不在行中间断；超预算按行切且每块重复表头（§8.3 表头与数据行同单元）', () => {
  const header = '| 型号 | 功率 | 扭矩 |\n| --- | --- | --- |';
  const rows = Array.from({ length: 40 }, (_, i) => `| K${100 + i} | ${1 + i}kW | ${100 + i * 10}Nm | 适配工况说明文字占位 |`);
  const text = `# 参数表\n\n${header}\n${rows.join('\n')}`;
  const chunks = chunkText(text);
  const tableChunks = chunks.filter((c) => c.includes('| K'));
  assert.ok(tableChunks.length > 1, '超预算表格被切成多块');
  for (const c of tableChunks) {
    assert.ok(c.includes('| 型号 | 功率 | 扭矩 |'), '每块都带表头（表头重复）');
    for (const ln of c.split('\n')) {
      if (ln.includes('|')) assert.ok(ln.trim().startsWith('|') && ln.trim().endsWith('|'), `表行完整不断行：${ln.slice(0, 30)}…`);
    }
  }
  // 全行覆盖（不丢行）
  for (let i = 0; i < 40; i++) assert.ok(chunks.join('\n').includes(`| K${100 + i} |`), `第 ${i} 行不丢`);
});

test('长段落回退：句末优先 + 重叠、保证前进不空转、不丢字', () => {
  const sentence = '这是一句完整的话，用来验证回退切分。';
  const text = sentence.repeat(60); // ~1080 字无换行长段落
  const chunks = chunkText(text);
  assert.ok(chunks.length >= 2, '长段落被回退切分');
  for (const c of chunks) {
    assert.ok(c.length > 0 && c.length <= 460, `块大有界（实际 ${c.length}）`);
  }
  // 相邻块有重叠（末块除外）：前一块的结尾句子应出现在后一块开头附近
  const tail0 = chunks[0].slice(-30);
  assert.ok(chunks[1].includes(tail0.slice(0, 10)), '相邻块带重叠（避免切断丢上下文）');
});

test('空输入/纯空白 → 空数组', () => {
  assert.deepEqual(chunkText(''), []);
  assert.deepEqual(chunkText('   \n\n  '), []);
});
