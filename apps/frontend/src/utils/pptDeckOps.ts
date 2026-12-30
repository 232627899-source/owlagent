/**
 * PPT 在线编辑「整页重排」的纯逻辑（零 DOM/pinia·可离线自验）。
 *
 * 用户「继续优化 PPT·在线编辑」：可视化逐页模式此前已能改文字 / 换版式 / 改图表 / 单页重绘背景，唯独**挪页**要退回
 * 「直接改大纲」去剪贴文字——很别扭。这里给可视化模式补上「新增一页 / 上移 / 下移 / 复制此页 / 删除此页」五个整页动作，
 * 外加「拖拽重排」（reorderContentPage·用户续「继续优化」：上下移一格一格挪太慢，拖着缩略图直接拉到想要的位置一步到位；
 * 上移/下移正是它「落到相邻页」的特例、故 moveContentPage 直接委托它，这套「在可见序列上挪位」的逻辑只留一处）。
 *
 * 单一真源约定：「哪些源页会真正渲出一张幻灯片」由面板的 survivingIdx（基于 hasContent）说了算——本模块**不重判内容**，
 * 只做纯粹的下标算术（在 survivingIdx 这条「可见页序列」上挪位、在 pages 数组上增删），把新的整份 pages 与「操作后该回选
 * 哪一源页下标」一起返回。原 pages 绝不就地改（move 用 slice 换位、增删用 slice 拼接、复制深克隆），便于面板做撤销快照。
 *
 * 铁律（都由门禁真跑钉死）：
 *   ① 绝不把整份删成 0 张内容页——只剩 1 张内容页时删页 = 原样返回、changed=false（守住「一份 PPT 至少一页内容」）。
 *   ② 到顶再上移 / 到底再下移 = 原样返回、changed=false（不越界、不静默错位）。
 *   ③ 复制 = 深克隆那一页整体（含表格 / 图表 / 版式选择），改副本绝不牵连原页。
 *   ④ selectPageIdx 恒指向**新** pages 里那一页的下标（删后下标左移也算准），让面板重渲后精确回选、视觉不跳页。
 */
import type { PptPage } from '../api/chat.js';

export interface DeckOpResult {
  /** 操作后的整份源页（新数组；原 pages 不动）。 */
  pages: PptPage[];
  /** 操作后应回选的「源页下标」（进 pages 的下标）；面板据此在重渲后回选到映射它的首张幻灯片。-1＝没有可选内容页。 */
  selectPageIdx: number;
  /** 是否真的动了：越界 / 独苗禁删 / 目标不在可见序列 → false，pages 原样浅拷贝返回（面板据此可不触发重渲）。 */
  changed: boolean;
}

/** 深克隆一页（PptPage 全是可 JSON 化的普通数据：标题 / 要点 / 表格 / 图表 / 版式标记）。structuredClone 优先，退回 JSON 往返。 */
function clonePage(p: PptPage): PptPage {
  try {
    if (typeof structuredClone === 'function') return structuredClone(p);
  } catch {
    /* 落到 JSON 往返 */
  }
  return JSON.parse(JSON.stringify(p)) as PptPage;
}

/** 现在还能不能删内容页：只剩 1 张（或 0 张）内容页时不许删（守住至少 1 页·铁律①）。 */
export function canDeleteContentPage(survivingIdx: readonly number[]): boolean {
  return survivingIdx.length > 1;
}

/**
 * 上移 / 下移选中的这一内容页：在 survivingIdx 这条「可见页序列」上与相邻的**上一张 / 下一张可见页**对调位置
 * （中间夹着的空页不参与、视觉上就是跨过它挪一位）。到顶再上移 / 到底再下移 = 原样返回（铁律②）。
 * @param targetPageIdx 选中内容页在 pages 里的下标（必是 survivingIdx 的成员）。
 */
export function moveContentPage(
  pages: readonly PptPage[],
  survivingIdx: readonly number[],
  targetPageIdx: number,
  dir: 'up' | 'down',
): DeckOpResult {
  const pos = survivingIdx.indexOf(targetPageIdx);
  const swapPos = dir === 'up' ? pos - 1 : pos + 1;
  if (pos < 0 || swapPos < 0 || swapPos >= survivingIdx.length) {
    return { pages: pages.slice(), selectPageIdx: targetPageIdx, changed: false };
  }
  // 上移 / 下移＝把这页「拖」到相邻的上一张 / 下一张可见页所在位置：委托 reorderContentPage——
  // 「在可见序列上挪位」这套逻辑只留一处（拖拽重排与上下移共用它·门禁真跑的也是它），上下移只多一层「到顶/到底不动」的边界守卫。
  return reorderContentPage(pages, survivingIdx, targetPageIdx, survivingIdx[swapPos]);
}

/**
 * 拖拽重排：把「被拖的这张内容页」一步挪到「落点内容页」所在的可见位置（用户「继续优化」：上移/下移一格一格挪太慢，
 * 拖着缩略图直接拉到想要的位置一步到位·上移/下移正是它「落到相邻页」的特例）。只在 survivingIdx 这条「可见页序列」上重排——
 * 被拖页与落点页都必须是可见内容页（都在 survivingIdx 里）；不渲的空页（不在 survivingIdx）留在各自的绝对下标不动。
 * 语义＝标准「从 from 取出、插到 to 位置」的列表挪位（其余可见页顺次让位）。回选恒指向被拖那页的新下标（视觉不跳页·铁律④）；
 * from==to 或任一不在可见序列 → 原样返回、changed=false（拖到自己头上、或拖到/拖起了封面·目录·结尾这类非内容页都不动）。
 * @param fromPageIdx 被拖内容页在 pages 里的下标（必是 survivingIdx 成员）。
 * @param toPageIdx   落点内容页在 pages 里的下标（必是 survivingIdx 成员）。
 */
export function reorderContentPage(
  pages: readonly PptPage[],
  survivingIdx: readonly number[],
  fromPageIdx: number,
  toPageIdx: number,
): DeckOpResult {
  const fromPos = survivingIdx.indexOf(fromPageIdx);
  const toPos = survivingIdx.indexOf(toPageIdx);
  if (fromPos < 0 || toPos < 0 || fromPos === toPos) {
    return { pages: pages.slice(), selectPageIdx: fromPageIdx, changed: false };
  }
  // 在「可见页」这条子序列上做标准 array-move（取出被拖页、插到落点位），空页保持各自绝对下标不动：
  const visible = survivingIdx.map((idx) => pages[idx]); // 可见页当前顺序
  const [moved] = visible.splice(fromPos, 1);
  visible.splice(toPos, 0, moved); // 落到 toPos，其余可见页顺次让位
  const np = pages.slice();
  survivingIdx.forEach((slot, k) => {
    np[slot] = visible[k];
  }); // 可见页占回同一批可见槽位、只是内容按新顺序；空页槽位纹丝不动
  return { pages: np, selectPageIdx: survivingIdx[toPos], changed: true }; // 被拖页现落在可见位 toPos → 槽位 survivingIdx[toPos]
}

/**
 * 在选中的这一内容页**后面**插入一份一模一样的（深克隆·铁律③），回选到新复制出来的那页（铁律④）。
 * @param targetPageIdx 选中内容页在 pages 里的下标。
 */
export function duplicateContentPage(pages: readonly PptPage[], targetPageIdx: number): DeckOpResult {
  if (targetPageIdx < 0 || targetPageIdx >= pages.length) {
    return { pages: pages.slice(), selectPageIdx: targetPageIdx, changed: false };
  }
  const copy = clonePage(pages[targetPageIdx]);
  const np = pages.slice(0, targetPageIdx + 1);
  np.push(copy);
  for (let i = targetPageIdx + 1; i < pages.length; i++) np.push(pages[i]);
  return { pages: np, selectPageIdx: targetPageIdx + 1, changed: true };
}

/**
 * 一张「新的空白内容页」的种子：**必须自带能渲出一张幻灯片的最小内容**（一个标题＋一条要点占位）。
 * 若给空标题空要点，hasContent 会判它为空、survivingIdx 直接把它滤掉——用户点了「新增一页」却什么都不出现（那才是真 bug）。
 * 占位文字既显示在新幻灯片上、也落进可编辑要点框，用户随手改成自己的即可。
 */
export function newContentPage(): PptPage {
  return { title: '新页面', bullets: [{ text: '在此输入要点' }] };
}

/**
 * 新增一张空白内容页（自带占位标题＋一条要点·必渲出一张幻灯片），回选到新页（铁律④）。落点：
 *   · 选中的是内容页（targetPageIdx≥0）→ 插在它**后面**；
 *   · 选中的是封面/目录/结尾（targetPageIdx<0）→ 落在**最后一张内容页后面**（body 末尾、不插到封面前）；
 *   · 一张内容页都没有（理论到不了·survivingIdx 有兜底）→ 追加到整份末尾。
 * @param targetPageIdx 选中内容页在 pages 里的下标；<0＝当前选的不是内容页。
 */
export function insertContentPage(
  pages: readonly PptPage[],
  survivingIdx: readonly number[],
  targetPageIdx: number,
): DeckOpResult {
  let at: number; // 新页在**新** pages 里的落点下标
  if (targetPageIdx >= 0 && targetPageIdx < pages.length) {
    at = targetPageIdx + 1;
  } else if (survivingIdx.length) {
    at = survivingIdx[survivingIdx.length - 1] + 1;
  } else {
    at = pages.length;
  }
  const np = pages.slice(0, at);
  np.push(newContentPage());
  for (let i = at; i < pages.length; i++) np.push(pages[i]);
  return { pages: np, selectPageIdx: at, changed: true };
}

/**
 * 删除选中的这一内容页；删后回选到「原位置那张（现在顶上来的下一页）」，没有下一页就回选上一页（铁律④）。
 * 只剩 1 张内容页时不删（铁律①）。
 * @param targetPageIdx 选中内容页在 pages 里的下标（必是 survivingIdx 的成员）。
 */
export function deleteContentPage(
  pages: readonly PptPage[],
  survivingIdx: readonly number[],
  targetPageIdx: number,
): DeckOpResult {
  const pos = survivingIdx.indexOf(targetPageIdx);
  if (pos < 0 || !canDeleteContentPage(survivingIdx)) {
    return { pages: pages.slice(), selectPageIdx: targetPageIdx, changed: false };
  }
  const np = pages.slice(0, targetPageIdx).concat(pages.slice(targetPageIdx + 1));
  // 新的可见页序列：去掉被删的那一位、其后（下标 > targetPageIdx）的每一位左移 1。
  const newSurv = survivingIdx.filter((_, i) => i !== pos).map((idx) => (idx > targetPageIdx ? idx - 1 : idx));
  if (!newSurv.length) return { pages: np, selectPageIdx: -1, changed: true }; // 理论到不了（独苗已挡），保底不崩
  const nextPos = Math.min(pos, newSurv.length - 1); // 原位置那张顶上来；删的是末张则回选新的末张
  return { pages: np, selectPageIdx: newSurv[nextPos], changed: true };
}
