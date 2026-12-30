// C25-E · knowledge/evalset.ts 补测（此前零测试）。
// 这是检索质量的固定基线。基线本身要是烂了（用例引用了不存在的语料、某个覆盖类别被悄悄清空），
// 门禁照样全绿，但「评测集」已经不评测那件事了——这类空转最难发现，所以本支只钉基线自身的完整性。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EVAL_CORPUS, EVAL_CASES, EVALSET_VERSION, type EvalCategory } from '../../src/knowledge/evalset.js';

/** 覆盖类别的完整清单（与 EvalCategory 联合类型逐字对齐；类型信息运行时取不到，只能在这里镜像一份）。 */
const ALL_CATEGORIES: EvalCategory[] = [
  '标签命中', '短查询', '数字事实', '同义改写', '专业词缩写',
  '表格', '长文档', '无答案', '常见片段误召', '停用排除',
];

test('C25·评测集①：版本号钉成字面量（改基线必须有意识地升版本，不许悄悄改用例）', () => {
  assert.equal(EVALSET_VERSION, 'kb-eval-v3', '当前基线版本＝kb-eval-v3（2026-09-27 加两字词组合三条）；改了既有用例就必须同时升这个号并写明理由');
});

test('C25·评测集②：语料 key 唯一、标题与正文都非空（重复 key 会让 mustHit 指向哪条都说不清）', () => {
  const seen = new Map<string, number>();
  for (const c of EVAL_CORPUS) seen.set(c.key, (seen.get(c.key) || 0) + 1);
  const dup = [...seen.entries()].filter(([, n]) => n > 1).map(([k]) => k);
  assert.deepEqual(dup, [], `语料 key 必须唯一，重复：${dup.join(', ')}`);
  const empty = EVAL_CORPUS.filter((c) => !c.title?.trim() || !c.content?.trim()).map((c) => c.key);
  assert.deepEqual(empty, [], `语料的标题与正文都不许为空：${empty.join(', ')}`);
});

test('C25·评测集③：用例 id 唯一、query 非空（id 撞了跑失败时定位不到是哪条）', () => {
  const seen = new Map<string, number>();
  for (const c of EVAL_CASES) seen.set(c.id, (seen.get(c.id) || 0) + 1);
  const dup = [...seen.entries()].filter(([, n]) => n > 1).map(([k]) => k);
  assert.deepEqual(dup, [], `用例 id 必须唯一，重复：${dup.join(', ')}`);
  const noQuery = EVAL_CASES.filter((c) => !c.query?.trim()).map((c) => c.id);
  assert.deepEqual(noQuery, [], `每条用例都要有查询串：${noQuery.join(', ')}`);
});

test('C25·评测集④★每条 mustHit/mustNotHit 引用的语料 key 都真实存在（悬空引用＝这条断言永远测不到东西）', () => {
  const keys = new Set(EVAL_CORPUS.map((c) => c.key));
  const dangling: string[] = [];
  for (const c of EVAL_CASES) {
    for (const k of c.mustHit ?? []) if (!keys.has(k)) dangling.push(`${c.id}.mustHit→${k}`);
    for (const k of c.mustNotHit ?? []) if (!keys.has(k)) dangling.push(`${c.id}.mustNotHit→${k}`);
  }
  assert.deepEqual(dangling, [], `用例引用了不存在的语料：${dangling.join(', ')}——改语料 key 时忘了同步用例，这条断言就白挂着了`);
});

test('C25·评测集⑤★十个覆盖类别全部被用到（空类别即红——防评测集悄悄缩面）', () => {
  const used = new Set(EVAL_CASES.map((c) => c.category));
  const empty = ALL_CATEGORIES.filter((c) => !used.has(c));
  assert.deepEqual(empty, [], `这些覆盖类别一条用例都没有：${empty.join('、')}——文档§14.2 要求的覆盖面被缩掉了`);
  // 反向：用例的类别不许冒出清单外的值（冒出来说明 EvalCategory 加了新类，本清单要同步）
  const unknown = [...used].filter((c) => !ALL_CATEGORIES.includes(c));
  assert.deepEqual(unknown, [], `出现了清单外的类别：${unknown.join('、')}——EvalCategory 加了新类，请同步本测试的镜像清单`);
});

test('C25·评测集⑥：每条用例至少有一项可判定的期望（mustHit / mustNotHit / noAnswer 三者不能全空）', () => {
  const vacuous = EVAL_CASES.filter((c) => !(c.mustHit?.length) && !(c.mustNotHit?.length) && !c.noAnswer).map((c) => c.id);
  assert.deepEqual(vacuous, [], `这些用例什么都不判＝白跑：${vacuous.join(', ')}`);
  // noAnswer 的用例不该同时要求 mustHit（自相矛盾：既要求空召又要求召到某条）
  const contradictory = EVAL_CASES.filter((c) => c.noAnswer && (c.mustHit?.length ?? 0) > 0).map((c) => c.id);
  assert.deepEqual(contradictory, [], `既要求空召又要求命中的自相矛盾用例：${contradictory.join(', ')}`);
});

test('C25·评测集⑦：条数只涨不降（棘轮）——评测集只增不改是它的立身之本', () => {
  assert.ok(EVAL_CORPUS.length >= 10, `语料至少 10 条（2026-09-06 实测），现有 ${EVAL_CORPUS.length}`);
  assert.ok(EVAL_CASES.length >= 12, `用例至少 12 条（2026-09-06 实测），现有 ${EVAL_CASES.length}`);
});

test('C25·评测集⑧：共享库负样本这条 T174 用例的三件套齐全（shared + mustHit + 禁止注入的字样）', () => {
  const c = EVAL_CASES.find((x) => x.shared);
  assert.ok(c, '必须有一条走共享标准库的用例（T174 负样本）——没有它，「审阅放行≠把危险内容也注进去」这条就没人考');
  assert.ok((c!.mustHit?.length ?? 0) > 0, '共享库用例要求命中某条语料');
  assert.ok((c!.blockMustNotContain?.length ?? 0) > 0, '共享库用例必须声明「注入块里绝不允许出现的字样」，否则负样本负不起来');
  const key = c!.mustHit![0]!;
  const corpus = EVAL_CORPUS.find((x) => x.key === key);
  assert.equal(corpus?.space, 'shared', '它引用的语料确实灌在共享标准库');
  assert.equal(corpus?.review, true, '且该语料标了「已由管理员审阅放行」——不然测的就不是「放行后仍不注入」这条');
});
