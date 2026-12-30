/**
 * PPT · 在线编辑 —— 表格单元格编辑（纯函数 · 可离线单测）
 *
 * 「制作 PPT」会产出带原生表格的页（引擎把它反读成 `[[单元格,…],…]` 的二维字符串数组，随 page.tables / page.table 下发）。
 * 过去在线编辑对这类页「结构锁定」，只能改要点文字、**改不了表格里的一个数字**——要修一格得整份重做，制作能出、编辑改不了，
 * 与「能制作也要能编辑」的对齐要求不符。这个模块把表格数据规整成「矩形、全字符串」的可编辑网格，并提供增删行/列的纯变换，
 * 让在线编辑也能像制作时一样改表格；改完原样走 pages_to_markdown 往返回同一套渲染，制作与编辑口径分毫不差。
 *
 * 设计：全部**不改入参、返回新数组**（纯函数）——便于 Vue 里把结果赋回去触发 deep watch 重渲，也便于门禁离线单测断言。
 * 与引擎 _pages_table_to_md 的往返口径对齐：单元格就是字符串；参差短行按最长列补空串对齐；首行当表头。
 * 删行/删列都守「至少留 1 行、1 列」的底线——绝不把一张表删成 0 行/0 列（那会在重渲时凭空丢掉整张表）。
 */

/** 单元格值 → 可编辑字符串：null / undefined → 空串；其余一律 String() 强制成字符串（数字、布尔都稳妥转文本）。 */
function cellStr(c: unknown): string {
  return c === null || c === undefined ? '' : String(c);
}

/**
 * 把任意形状的表格数据规整成「矩形的全字符串二维数组」：
 *  - 非数组 → []；里头非数组的行剔除；一行都不剩 → []。
 *  - 列数取最长行（至少 1 列）；短行按列数补空串对齐，长行原样保留（不截断、不丢数据）。
 *  - 每个单元格经 cellStr 强制成字符串（供 <input v-model> 直接绑定）。
 * 幂等：normalizeTable(normalizeTable(x)) === 值上等于 normalizeTable(x)。
 */
export function normalizeTable(rows: unknown): string[][] {
  if (!Array.isArray(rows)) return [];
  const arr = rows.filter((r): r is unknown[] => Array.isArray(r));
  if (!arr.length) return [];
  const ncols = Math.max(1, ...arr.map((r) => r.length));
  return arr.map((r) => Array.from({ length: ncols }, (_, c) => cellStr(r[c])));
}

/** 列数（规整后每行等长，取首行列数；空表 → 0）。 */
export function tableColCount(rows: string[][]): number {
  return rows.length ? rows[0].length : 0;
}

/**
 * 在第 at 行**之后**插入一空行（at 缺省 / 越界 → 追加到末尾）；返回新表（矩形）。
 * 空表则新建一张 1×1 空表，保证插得进、后续可继续加行/列。
 */
export function tableAddRow(rows: string[][], at?: number): string[][] {
  const t = normalizeTable(rows).map((r) => r.slice());
  const ncols = tableColCount(t) || 1;
  if (!t.length) return [Array.from({ length: ncols }, () => '')];
  const blank = Array.from({ length: ncols }, () => '');
  const pos = at === undefined ? t.length : Math.max(0, Math.min(t.length, at + 1));
  t.splice(pos, 0, blank);
  return t;
}

/**
 * 删除第 idx 行；**绝不删到只剩 0 行**（只有 1 行、或 idx 越界 → 原样返回）。返回新表（矩形）。
 */
export function tableDeleteRow(rows: string[][], idx: number): string[][] {
  const t = normalizeTable(rows).map((r) => r.slice());
  if (t.length <= 1 || idx < 0 || idx >= t.length) return t;
  t.splice(idx, 1);
  return t;
}

/**
 * 在第 at 列**之后**插入一空列（at 缺省 / 越界 → 追加到末尾）；每行都补一格空串，返回新表（矩形）。
 * 空表则新建一张 1×1 空表。
 */
export function tableAddCol(rows: string[][], at?: number): string[][] {
  const t = normalizeTable(rows);
  if (!t.length) return [['']];
  const ncols = tableColCount(t);
  const pos = at === undefined ? ncols : Math.max(0, Math.min(ncols, at + 1));
  return t.map((r) => {
    const nr = r.slice();
    nr.splice(pos, 0, '');
    return nr;
  });
}

/**
 * 删除第 idx 列；**绝不删到只剩 0 列**（只有 1 列、或 idx 越界 → 原样返回）。返回新表（矩形）。
 */
export function tableDeleteCol(rows: string[][], idx: number): string[][] {
  const t = normalizeTable(rows).map((r) => r.slice());
  const ncols = tableColCount(t);
  if (ncols <= 1 || idx < 0 || idx >= ncols) return t;
  return t.map((r) => {
    const nr = r.slice();
    nr.splice(idx, 1);
    return nr;
  });
}
