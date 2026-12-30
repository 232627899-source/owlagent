import { ui as uiText } from '../i18n/ui.js';
/**
 * PPT · 在线编辑 —— 图表数据编辑（纯函数 · 可离线单测）
 *
 * 「制作 PPT」会产出**原生可编辑图表**（柱状/条形/折线/面积/饼/圆环/雷达），引擎把它反读成
 * `{type,title,cats,series:[[系列名,[值…]]…]}` 随 page.charts / page.chart 下发。过去在线编辑对这类页
 * 「结构锁定」，只能改要点文字、**改不了图表里的一个数字**——要修一格得整份重做，制作能出、编辑改不了，
 * 与「能制作也要能编辑」的对齐要求不符。这个模块把图表数据规整成「类别 × 系列」的可编辑网格，并提供改类型、
 * 增删类别/系列的纯变换，让在线编辑也能像制作时一样改图表；改完原样走 pages_to_markdown 往返回同一套渲染，
 * 制作与编辑口径分毫不差。
 *
 * 设计：全部**不改入参、返回新对象**（纯函数）——便于 Vue 里触发 deep watch 重渲，也便于门禁离线单测断言。
 * 与引擎 `_pages_chart_to_md` / `_parse_chart_spec` 的往返口径对齐，并守住三条**round-trip 不丢/不错位**铁律
 * （引擎那条图表 Markdown 格式对空值/分隔符是有损的，规整时就把这些坑从源头堵死）：
 *   ① 每个数值都规范成**干净数字串**（空 / 非数字 → '0'），绝不留空——否则 `_chart_numbers` 抽数时把空串跳过、
 *      整行数值左移错位（中间空一格会把后面的数顶到前面去）。
 *   ② 每个类别标签**非空、且不含引擎 `_split_cats` 的分隔符**（`,，、|/；;`）——否则重解析时被切成多类、类别轴错乱。
 *   ③ 每个系列名**非空、不含 `:：=`、≤24 字**——否则 `^名[:：]值` 那条解析匹配不上，整条系列被丢。
 * 删类别/删系列都守「至少留 1 类、1 系列」的底线——绝不把一张图删成 0 类/0 系列（那会重渲时凭空丢掉整张图）。
 */

/** 一个数据系列：[系列名, 各类别对应的值(字符串·便于 v-model 编辑；回传后端按数字解析)]。 */
export type ChartSeries = [string, string[]];

/** 规整后的可编辑图表规格（与引擎 {type,title,cats,series} 同形；值统一成字符串供在线编辑）。 */
export interface ChartSpec {
  type: string;
  title: string;
  cats: string[];
  series: ChartSeries[];
}

/** 单个图表类型选项。 */
export interface ChartTypeOption {
  id: string;
  name: string;
}

/**
 * 「换图表类型」下拉分组（与引擎 `_CHART_TYPE_ALIAS` 的标准类型名对齐、原样回传即命中）。分组只为下拉整齐好挑，
 * 不影响数据。**只收「写成 type:<id> 能被引擎原样解析回同一 id」的无损往返类型**——制作 PPT 内置的堆积、柱线组合
 * 等格式，在线编辑里也照样能一键切过去（用户：制作内置的格式，在线编辑里都要有）。
 *
 * ⚠️ 刻意**不放**「百分比堆积（stacked_column_100 / stacked_area_100）」：实测它们经图表 Markdown 往返会被引擎
 * 悄悄解析回普通 column（漂移），放进来用户点了却切不过去、还以为坏了——从源头不提供，绝不让人踩空（§5g）。
 */
export const CHART_TYPE_GROUPS: { name: string; opts: ChartTypeOption[] }[] = [
  {
    get name() { return uiText('基础'); },
    opts: [
      { id: 'column', get name() { return uiText('柱状图'); } },
      { id: 'bar', get name() { return uiText('条形图'); } },
      { id: 'line', get name() { return uiText('折线图'); } },
      { id: 'area', get name() { return uiText('面积图'); } },
      { id: 'pie', get name() { return uiText('饼图'); } },
      { id: 'doughnut', get name() { return uiText('圆环图'); } },
      { id: 'radar', get name() { return uiText('雷达图'); } },
    ],
  },
  {
    get name() { return uiText('堆积'); },
    opts: [
      { id: 'stacked_column', get name() { return uiText('堆积柱状图'); } },
      { id: 'stacked_bar', get name() { return uiText('堆积条形图'); } },
      { id: 'stacked_area', get name() { return uiText('堆积面积图'); } },
    ],
  },
  {
    get name() { return uiText('组合'); },
    opts: [{ id: 'combo', get name() { return uiText('柱线组合图'); } }],
  },
];

/** 展平的常用类型清单（成员判断/兼容旧用法用）——单一真源＝上面的分组，避免两处各写一份而漂移。 */
export const CHART_TYPE_OPTIONS: ChartTypeOption[] = CHART_TYPE_GROUPS.flatMap((g) => g.opts);

/**
 * 下拉分组（含「保底当前项」）：在常用分组基础上，若当前图表是引擎给的、不在清单里的类型（如老图的
 * stacked_column_100 或别的少见类型），末尾补一组「当前」原样带上——绝不因下拉没列它就把它悄悄换掉。
 */
export function chartTypeGroups(cur: string): { name: string; opts: ChartTypeOption[] }[] {
  const groups = CHART_TYPE_GROUPS.map((g) => ({ name: g.name, opts: g.opts.slice() }));
  const c = String(cur ?? '').trim();
  if (c && !groups.some((g) => g.opts.some((o) => o.id === c))) {
    groups.push({ name: '当前', opts: [{ id: c, name: c }] });
  }
  return groups;
}

// 引擎 _split_cats 的类别分隔符：类别标签里出现它们会被切成多类 → 规整时替换成空格，绝不让类别轴错乱。
const CAT_SEP_RE = /[,，、|/；;]+/g;

/**
 * 值 → 干净数字串：能解析成有限数就规范化（12.0→'12'、2.5→'2.5'、-3→'-3'），否则 → '0'。
 * 输出恒满足 /^-?\d+(\.\d+)?$/（连科学计数法这种会被引擎数字正则切碎的写法也铺平），故往返绝不丢值/错位。
 */
export function chartNumStr(x: unknown): string {
  const n = typeof x === 'number' ? x : parseFloat(String(x ?? '').trim());
  if (!Number.isFinite(n)) return '0';
  let s = String(n);
  if (!/^-?\d+(\.\d+)?$/.test(s)) {
    s = n.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
    if (!/^-?\d+(\.\d+)?$/.test(s)) return '0';
  }
  return s;
}

/** 类别标签 → 非空、无分隔符的干净标签：分隔符替空格、去多余空白；空则回落「类别N」（N=idx+1）。 */
export function chartCatStr(x: unknown, idx = 0): string {
  const s = String(x ?? '').replace(CAT_SEP_RE, ' ').replace(/\s+/g, ' ').trim();
  return s || '类别' + (idx + 1);
}

/** 系列名 → 非空、不含 `:：=`、≤24 字的干净名；空则回落「系列N」（N=idx+1）。 */
export function chartSeriesName(x: unknown, idx = 0): string {
  const s = String(x ?? '').replace(/[:：=]+/g, '').replace(/\s+/g, ' ').trim();
  if (!s) return '系列' + (idx + 1);
  return s.length > 24 ? s.slice(0, 24) : s;
}

/**
 * 把任意形状的图表数据规整成可编辑、可安全往返的 ChartSpec：
 *  - type：非空原样保留（连「堆积面积」等少见类型都不改），空才默认 'column'——绝不悄悄换掉引擎给的类型。
 *  - cats：每个经 chartCatStr（非空·无分隔符）；一个都不剩 → ['类别1']。列数 L = cats 长度（至少 1）。
 *  - series：每条经 chartSeriesName 规整名字；值对齐到 L 列（短补 '0'、长截断），每格经 chartNumStr；
 *           一条都不剩 → [['系列1', L 个 '0']]（至少 1 系列，绝不空图）。
 * 幂等：normalizeChart(normalizeChart(x)) 值上等于 normalizeChart(x)。
 */
export function normalizeChart(spec: unknown): ChartSpec {
  const s = spec && typeof spec === 'object' ? (spec as Record<string, unknown>) : {};
  const type = String(s.type ?? '').trim() || 'column';
  const title = String(s.title ?? '');
  const rawCats = Array.isArray(s.cats) ? s.cats : [];
  let cats = rawCats.map((c, i) => chartCatStr(c, i));
  if (!cats.length) cats = ['类别1'];
  const L = cats.length;
  const rawSeries = Array.isArray(s.series) ? s.series : [];
  const series: ChartSeries[] = [];
  for (const it of rawSeries) {
    if (!Array.isArray(it)) continue;
    const name = chartSeriesName(it[0], series.length);
    const rawVals = Array.isArray(it[1]) ? it[1] : [];
    const vals = Array.from({ length: L }, (_, k) => chartNumStr(rawVals[k]));
    series.push([name, vals]);
  }
  if (!series.length) series.push(['系列1', Array.from({ length: L }, () => '0')]);
  return { type, title, cats, series };
}

/** 类别数（规整后 cats 长度；至少 1）。 */
export function chartCatCount(spec: unknown): number {
  return normalizeChart(spec).cats.length;
}

/** 系列数（规整后 series 长度；至少 1）。 */
export function chartSeriesCount(spec: unknown): number {
  return normalizeChart(spec).series.length;
}

/**
 * 在第 at 类**之后**插入一空类别（at 缺省 / 越界 → 追加到末尾）；每个系列在该位补一格 '0'。返回新规格。
 */
export function chartAddCat(spec: unknown, at?: number): ChartSpec {
  const n = normalizeChart(spec);
  const pos = at === undefined ? n.cats.length : Math.max(0, Math.min(n.cats.length, at + 1));
  const cats = n.cats.slice();
  cats.splice(pos, 0, chartCatStr('', n.cats.length)); // 占位「类别N」：非空·无分隔符，用户可改
  const series = n.series.map(([nm, vals]) => {
    const nv = vals.slice();
    nv.splice(pos, 0, '0');
    return [nm, nv] as ChartSeries;
  });
  return { type: n.type, title: n.title, cats, series };
}

/**
 * 删除第 idx 类别；**绝不删到只剩 0 类**（只有 1 类、或 idx 越界 → 原样返回规整副本）。返回新规格。
 */
export function chartDeleteCat(spec: unknown, idx: number): ChartSpec {
  const n = normalizeChart(spec);
  if (n.cats.length <= 1 || idx < 0 || idx >= n.cats.length) return n;
  const cats = n.cats.slice();
  cats.splice(idx, 1);
  const series = n.series.map(([nm, vals]) => {
    const nv = vals.slice();
    nv.splice(idx, 1);
    return [nm, nv] as ChartSeries;
  });
  return { type: n.type, title: n.title, cats, series };
}

/**
 * 在第 at 系列**之后**插入一空系列（at 缺省 / 越界 → 追加到末尾）；值全 '0'、长度对齐类别数。返回新规格。
 */
export function chartAddSeries(spec: unknown, at?: number): ChartSpec {
  const n = normalizeChart(spec);
  const pos = at === undefined ? n.series.length : Math.max(0, Math.min(n.series.length, at + 1));
  const series = n.series.map(([nm, vals]) => [nm, vals.slice()] as ChartSeries);
  series.splice(pos, 0, [chartSeriesName('', n.series.length), Array.from({ length: n.cats.length }, () => '0')]);
  return { type: n.type, title: n.title, cats: n.cats.slice(), series };
}

/**
 * 删除第 idx 系列；**绝不删到只剩 0 系列**（只有 1 系列、或 idx 越界 → 原样返回规整副本）。返回新规格。
 */
export function chartDeleteSeries(spec: unknown, idx: number): ChartSpec {
  const n = normalizeChart(spec);
  if (n.series.length <= 1 || idx < 0 || idx >= n.series.length) return n;
  const series = n.series.map(([nm, vals]) => [nm, vals.slice()] as ChartSeries);
  series.splice(idx, 1);
  return { type: n.type, title: n.title, cats: n.cats.slice(), series };
}

/** 换图表类型（只改 type 一个字段，数据分毫不动）；空类型 → 保持原类型。返回新规格。 */
export function chartSetType(spec: unknown, type: string): ChartSpec {
  const n = normalizeChart(spec);
  const t = String(type ?? '').trim();
  return {
    type: t || n.type,
    title: n.title,
    cats: n.cats.slice(),
    series: n.series.map(([nm, v]) => [nm, v.slice()] as ChartSeries),
  };
}
