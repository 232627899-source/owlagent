/* 离线回归测试：utils/skillform.ts（2026-08-23 从 SkillsPanel.vue 拆出的纯表单逻辑）——
   触发词/示例小标签拆分（与后端 splitTriggers 同口径）、编排层步骤行拆分（与后端 sanitizeSteps 同口径）、
   技能专属知识库多文档合并（分段标头/空文如实跳过/超限截断如实标注）。 */
import { triggerChips, stepLinesOf, mergeKnowledgeDocs } from '../src/utils/skillform';

let pass = 0, fail = 0;
function check(name: string, cond: boolean): void {
  if (cond) { pass++; } else { fail++; }
  console.log((cond ? 'PASS ' : 'FAIL ') + name);
}

// —— triggerChips：逗号/换行/顿号/分号/竖线全认（与后端 splitTriggers 同口径）——
check('标签拆分：中英文逗号', JSON.stringify(triggerChips('整理,归档，汇报')) === JSON.stringify(['整理', '归档', '汇报']));
check('标签拆分：换行/顿号/分号/竖线', triggerChips('a\nb、c；d|e').length === 5);
check('标签拆分：去空白去空项', triggerChips('  a ,, b \n\n  ').length === 2 && triggerChips('  a ,, b ')[1] === 'b');
check('标签拆分：空/缺省安全', triggerChips().length === 0 && triggerChips('').length === 0);

// —— stepLinesOf：一行一步（与后端 sanitizeSteps 同口径）——
check('步骤拆分：按行拆去空', stepLinesOf('打开文件\n\n 保存 \n导出').length === 3 && stepLinesOf('打开文件\n\n 保存 \n导出')[1] === '保存');
check('步骤拆分：空文本安全', stepLinesOf('').length === 0);

// —— mergeKnowledgeDocs ——
{
  // 单文档：直接追加、无标头
  const r = mergeKnowledgeDocs('', [{ name: 'a.txt', text: '内容A' }], 200000);
  check('合并：单文档无标头直接落', r.next === '内容A' && r.added.length === 1 && r.skipped.length === 0 && !r.truncated);
}
{
  // 多文档：每份「# 文件名」分段标头
  const r = mergeKnowledgeDocs('', [{ name: 'a.txt', text: '甲' }, { name: 'b.txt', text: '乙' }], 200000);
  check('合并：多文档各带标头', r.next === '# a.txt\n\n甲\n\n# b.txt\n\n乙' && r.added.length === 2);
}
{
  // 已有知识：追加不覆盖
  const r = mergeKnowledgeDocs('原有', [{ name: 'a.txt', text: '新增' }], 200000);
  check('合并：已有内容保留追加', r.next === '原有\n\n新增');
}
{
  // 读不进来（null）：如实跳过并带原因；自定义原因优先
  const r = mergeKnowledgeDocs('', [{ name: '加密.pdf', text: null, err: '这个 PDF 有密码/已加密，无法读取，请提供无密码版或直接粘贴正文' }, { name: '坏.bin', text: null }], 200000);
  check('合并：读不进如实跳过（带原因）', r.added.length === 0 && r.skipped[0].includes('有密码') && r.skipped[1].includes('格式不支持'));
}
{
  // 空文本：按「没提取到文字」跳过
  const r = mergeKnowledgeDocs('', [{ name: '扫描件.pdf', text: '   ' }], 200000);
  check('合并：空文本按扫描件跳过', r.skipped.length === 1 && r.skipped[0].includes('没提取到文字'));
}
{
  // 超限：截断保留前段并如实标注
  const r = mergeKnowledgeDocs('', [{ name: 'a.txt', text: 'x'.repeat(50) }], 10);
  check('合并：超限截断+标注', r.next.length === 10 && r.truncated === true);
  const r2 = mergeKnowledgeDocs('', [{ name: 'a.txt', text: 'x'.repeat(10) }], 10);
  check('合并：恰好到限不截断', r2.truncated === false);
}
{
  // 混合：部分读入部分跳过，两边都如实（本批 2 份→成功那份也带标头·与原逐份追加语义一致）
  const r = mergeKnowledgeDocs('底', [{ name: '好.txt', text: '好的' }, { name: '坏.bin', text: null }], 200000);
  check('合并：部分成功如实各报', r.next === '底\n\n# 好.txt\n\n好的' && r.added.length === 1 && r.skipped.length === 1);
}

console.log(fail === 0 ? `\n全部通过（${pass}）` : `\n有失败项（通过 ${pass} · 失败 ${fail}）`);
process.exit(fail === 0 ? 0 : 1);
