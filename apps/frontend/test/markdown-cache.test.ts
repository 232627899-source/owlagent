/* 2026-10-18 审查（P2-7）：Markdown 渲染缓存原来只按**条数**限流（300 条）——
   长文流式时每帧一个新 key，300 条≈300 份接近定稿的全文副本＋HTML，单标签页能吃几十 MB。
   本闸钉：①按字符预算挤旧条目；②单条就超预算的不进缓存（渲染照常）；③输出永远与 renderMarkdown 一致。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { stripMarkdownToText, renderMarkdownCached, renderMarkdown, renderMarkdownPlain, __renderCacheStats } from '../src/utils/markdown';

test('表格各自滚动，复制内容不含界面容器，表格外的正文不被包裹', () => {
  const text = '|型号|数量|\n|---|---|\n|<img src=x>|2|\n\n备注\n\n|仓库|容量|\n|---|---|\n|甲|3|';
  const html = renderMarkdownCached(text);
  assert.equal(html.match(/<div class="table-scroll"><table>/g)?.length, 2);
  assert.match(html, /<\/table><\/div>\s*<p>备注<\/p>/);
  assert.doesNotMatch(html, /<img/);
  assert.equal(html.replaceAll('<div class="table-scroll">', '').replaceAll('</div>', ''), renderMarkdownPlain(text));
});

test('超长单条不进缓存，但输出与直渲完全一致', () => {
  const huge = '# 大文档\n' + '正文一句。'.repeat(700_000); // ~2.8M 字符，单条超过 8M？（不到）——用重复再放大
  const text = huge + huge + huge + huge;
  const before = __renderCacheStats().size;
  const out = renderMarkdownCached(text);
  assert.equal(out, renderMarkdown(text), '输出必须与直渲一致');
  const after = __renderCacheStats().size;
  assert.equal(after, before, '单条超预算就不该新增缓存条目');
});

test('字符预算：很多中等长文也把总量压在上限内', () => {
  for (let i = 0; i < 40; i++) renderMarkdownCached('# 标题' + i + '\n' + '段落'.repeat(30_000) + i);
  const st = __renderCacheStats();
  assert.ok(st.chars <= 8 * 1024 * 1024 + 4 * 1024 * 1024, `缓存字符数应受控（实测 ${st.chars}）`);
  assert.ok(st.size <= 300, '条数上限照旧');
});

test('同一个 key 命中缓存：反复渲染内容不变的长文不新增条目', () => {
  const text = '# 缓存命中\n' + '一句。'.repeat(1000);
  renderMarkdownCached(text);
  const s1 = __renderCacheStats();
  for (let i = 0; i < 5; i++) assert.equal(renderMarkdownCached(text), renderMarkdown(text));
  const s2 = __renderCacheStats();
  assert.equal(s2.size, s1.size);
  assert.equal(s2.chars, s1.chars);
});

test('工作台预览清理表格和链接格式，保留型号、井号与数量', () => {
  const table = '交接记录\n\n| 项目 | 核对内容 |\n|---|---|\n| 编号 | **设备#3** |\n| 软件 | [C#](https://example.test) |';
  assert.equal(stripMarkdownToText(table), '交接记录 项目 · 核对内容 编号 · 设备#3 软件 · C#');
  assert.match(renderMarkdownPlain(table), /<table>/);
});
