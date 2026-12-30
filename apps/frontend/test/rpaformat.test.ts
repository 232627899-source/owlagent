/* 离线回归测试：utils/rpaformat.ts（2026-08-23 从 RpaPanel.vue 拆出的纯逻辑）——
   流程分组/筛选数学（组折叠·chip 计数·中文排序·未分组殿后）、版本对比 diff 核心（按新版顺序对齐·删除步挂旧邻居后）、
   字段格式化、回放节奏标签。 */
import {
  UNGROUPED, groupKeyOf, filterFlows, buildGroupChips, buildFlowGroups, existingGroupsOf,
  pacingLabelFor, VER_FIELD_KEYS, fmtVerField, stepChanged, buildVerDiff,
  groupColor, GROUP_PALETTE, UNGROUPED_DOT,
} from '../src/utils/rpaformat';

let pass = 0, fail = 0;
function check(name: string, cond: boolean): void {
  if (cond) { pass++; } else { fail++; }
  console.log((cond ? 'PASS ' : 'FAIL ') + name);
}
type F = { id: string; name: string; status?: string; group?: string };
const f = (id: string, name: string, group = '', status = 'idle'): F => ({ id, name, group, status });

// —— 分组键 ——
check('分组键：空/纯空白→未分组', groupKeyOf({ group: '' }) === UNGROUPED && groupKeyOf({ group: '  ' }) === UNGROUPED);
check('分组键：具名原样（保首尾空格去掉）', groupKeyOf({ group: ' 营销 ' }) === '营销');

// —— 过滤 ——
const fs = [f('a1', '发朋友圈', '营销'), f('b2', '整理线索', ''), f('c3', '发视频号', '营销', 'waiting'), f('d4', '回邮件')];
check('过滤：无条件全过', filterFlows(fs, '', '', '').length === 4);
check('过滤：关键词不区分大小写命中名或 id', filterFlows(fs, 'B2', '', '')[0].id === 'b2' && filterFlows(fs, '线索', '', '').length === 1);
check('过滤：状态', filterFlows(fs, '', 'waiting', '')[0].id === 'c3');
check('过滤：组（未分组）', filterFlows(fs, '', '', UNGROUPED).length === 2);
check('过滤：组+关键词叠加', filterFlows(fs, '视频', '', '营销').length === 1);

// —— 组 chip ——
{
  const chips = buildGroupChips(fs);
  check('chip：第一个恒是「全部」带总数', chips[0].key === '' && chips[0].label === '全部' && chips[0].count === 4);
  check('chip：未分组计数', chips.find((c) => c.key === UNGROUPED)?.count === 2);
  check('chip：具名组计数', chips.find((c) => c.key === '营销')?.count === 2);
  check('chip：无未分组时不出现', buildGroupChips([f('x', 'X', '组')]).some((c) => c.key === UNGROUPED) === false);
}
// —— 归拢：具名组中文排序在前、未分组殿后、组内保序 ——
{
  const gs = buildFlowGroups(filterFlows(fs, '', '', ''));
  check('归拢：未分组殿后', gs[gs.length - 1].key === UNGROUPED && gs[gs.length - 1].label === '未分组');
  check('归拢：组内保序', gs.find((g) => g.key === '营销')?.flows.map((x) => x.id).join(',') === 'a1,c3');
  check('归拢：标签换中文', gs[gs.length - 1].label === '未分组' && gs[0].label === '营销');
  check('归拢：过滤后空组不出现', buildFlowGroups(filterFlows(fs, '', '', '组不存在')).length === 0);
}
// —— 具名组清单 ——
check('组清单：去空去重排序', JSON.stringify(existingGroupsOf(fs)) === JSON.stringify(['营销']));

// —— 节奏标签 ——
const opts = [{ ms: 300, label: '快' }, { ms: 1000, label: '稳' }];
check('节奏：认得出用档名', pacingLabelFor(300, opts) === '快' && pacingLabelFor(undefined, opts) === '快');
check('节奏：认不出如实回显毫秒', pacingLabelFor(777, opts) === '777ms');

// —— 字段格式化/改动判定 ——
check('格式化：空值显（空）', fmtVerField(undefined) === '（空）' && fmtVerField(null) === '（空）' && fmtVerField('') === '（空）');
check('格式化：对象缩进 JSON', fmtVerField({ a: 1 }) === '{\n "a": 1\n}');
check('改动判定：盯四字段', stepChanged({ kind: 'a' }, { kind: 'a' }) === false && stepChanged({ kind: 'a' }, { kind: 'b' }) === true && stepChanged({ risk: 1 }, { risk: 2 }) === true);
check('改动判定：字段清单四项', VER_FIELD_KEYS.length === 4);

// —— 版本对比 diff 核心 ——
{
  const a = [
    { id: '1', kind: 'open' }, { id: '2', kind: 'click', params: { x: 1 } }, { id: '3', kind: 'wait' },
  ];
  const b = [
    { id: '2', kind: 'click', params: { x: 2 } }, { id: '4', kind: 'type' },
  ];
  const d = buildVerDiff(a, b);
  check('diff：行序按新版（改→增→删挂尾）', d.rows.map((r) => r.t).join(',') === 'mod,add,del,del');
  check('diff：计数 add1/mod1/del2', d.add === 1 && d.mod === 1 && d.del === 2);
  check('diff：改动步带逐字段旧新值', d.rows[0].fields.length === 1 && d.rows[0].fields[0].label === '参数' && d.rows[0].fields[0].av.includes('1') && d.rows[0].fields[0].bv.includes('2'));
  check('diff：新增步 ai=-1、旧引用保留', d.rows[1].ai === -1 && d.rows[1].bi === 1);
  // 完全一致 → same 行
  const s = buildVerDiff(a, a);
  check('diff：完全一致全 same', s.add === 0 && s.mod === 0 && s.del === 0 && s.rows.every((r) => r.t === 'same'));
  // 删除步挂在旧邻居之后：新版只有 id=1 → 2/3 都删，行序 same(1),del(2),del(3)
  const d2 = buildVerDiff(a, [{ id: '1', kind: 'open' }]);
  check('diff：删除步挂旧邻居后', d2.rows.map((r) => r.t).join(',') === 'same,del,del' && d2.del === 2);
}

// —— 组色圆点（2026-09-06）——
// 原实现把 '__未分组__' 也丢进同一套哈希，它正好落在调色板第 0 色上，于是约六分之一的真实组名
// 会跟「未分组」显示成同一种颜色——圆点的全部意义就是「同色＝同组」，撞上那一下它就在说谎。
check('组色：同组恒同色', groupColor('销售组') === groupColor('销售组'));
check('组色：未分组用中性灰（空组名等同未分组）', groupColor(UNGROUPED) === UNGROUPED_DOT && groupColor('') === UNGROUPED_DOT);
check('组色：中性灰绝不在调色板里（在里面就又会跟真实分组撞上）', !GROUP_PALETTE.includes(UNGROUPED_DOT));
{
  let clash = 0;
  for (let i = 0; i < 500; i++) {
    const g = '图组' + i.toString(36) + '-' + (i * 7919).toString(16);
    if (groupColor(g) === UNGROUPED_DOT) clash += 1;
  }
  check('组色：500 个真实组名一个都没跟未分组撞色（修前约 17% 会撞）', clash === 0);
}

console.log(fail === 0 ? `\n全部通过（${pass}）` : `\n有失败项（通过 ${pass} · 失败 ${fail}）`);
process.exit(fail === 0 ? 0 : 1);
