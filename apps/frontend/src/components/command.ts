/** 命令面板 / 动作目录的命令项（14 篇动作描述符的前端形状）。 */
export interface Command {
  key: string;
  label: string;
  /** 给用户看的简短说明。 */
  hint?: string;
  /** 极简线性图标（来自 utils/icons 的 SVG 字符串）。 */
  icon?: string;
  /** 分组名（如"对话""设置""外观"）。 */
  group: string;
  /** 危险动作（删除/对外发送/改配置）：执行前先弹确认卡（14 篇 2.3）。 */
  danger?: boolean;
  /** 危险动作的确认文案：将发生什么 / 影响范围。 */
  confirm?: { title: string; detail: string; okText?: string };
  /** 供模糊搜索的附加关键词（中英文别名）。 */
  keywords?: string;
  /** 需要的权限键（04 篇权限矩阵）：未授予则该命令不显示。空＝人人可用（本地动作/外观）。 */
  perm?: string;
}

// —— 命令面板「最近使用」（02 篇范式二）：记最近触发过的命令，空查询时浮到最前。按设备本地存。——
const RECENT_LS_KEY = 'owlagent.cmd.recent';
const RECENT_MAX = 6;

/** 读最近使用的命令 key 列表（坏数据/无 localStorage 时回空）。 */
function recentStorageKey(account?: string) {
  return account ? RECENT_LS_KEY + '.' + account : RECENT_LS_KEY;
}

export function loadRecentKeys(account?: string): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(recentStorageKey(account)) || '[]');
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/** 记一次使用：该 key 置最前、去重、封顶 RECENT_MAX，持久化。返回新列表。 */
export function pushRecentKey(key: string, account?: string): string[] {
  const arr = [key, ...loadRecentKeys(account).filter((k) => k !== key)].slice(0, RECENT_MAX);
  try {
    localStorage.setItem(recentStorageKey(account), JSON.stringify(arr));
  } catch {
    /* 无 localStorage 忽略 */
  }
  return arr;
}

/** 纯函数（可离线测）：最近使用的命令（仍存在的、按 recentKeys 顺序、去重）。 */
export function recentCommands(commands: Command[], recentKeys: string[]): Command[] {
  const byKey = new Map(commands.map((c) => [c.key, c]));
  const out: Command[] = [];
  const seen = new Set<string>();
  for (const k of recentKeys) {
    const c = byKey.get(k);
    if (c && !seen.has(k)) {
      out.push(c);
      seen.add(k);
    }
  }
  return out;
}

/** 纯函数（可离线测）：命令按"最近使用在前、其余保持原序"重排，**每条只出现一次**（供键盘导航的扁平序）。 */
export function orderByRecent(commands: Command[], recentKeys: string[]): Command[] {
  const recent = recentCommands(commands, recentKeys);
  const seen = new Set(recent.map((c) => c.key));
  return [...recent, ...commands.filter((c) => !seen.has(c.key))];
}

/**
 * 命令面板排序（2026-10-19 审查 P1-2）：关键词**命中在哪**决定先后——
 *   标题完全一致 > 标题开头 > 标题包含（越靠前越优）> 关键词 > 标题子序列 > 说明文字。
 * 起因：原先只做「过滤」不排序，列表顺序＝注册表顺序，于是输「知识库」「记忆」回车打开的都是「新手引导」
 *   （它的说明里提到了这两个词），用户按肌肉记忆操作会点错。
 * 只改排序、不改可见集合：能搜到的命令一条不少（子序列匹配仍在 filtered 里生效）。
 */
const normQ = (s: string): string => s.toLowerCase().replace(/\s+/g, '');

function isSubsequence(q: string, text: string): boolean {
  let i = 0;
  for (let j = 0; j < text.length && i < q.length; j++) if (text[j] === q[i]) i++;
  return i === q.length;
}

/** 单个命令对查询的得分（纯函数·可离线测）。0 表示只能靠「能匹配但不该排前面」的兜底通过。 */
export function commandScore(query: string, c: Command): number {
  const q = normQ(query);
  if (!q) return 0;
  const label = normQ(c.label);
  const kw = normQ(c.keywords ?? '');
  const hint = normQ(c.hint ?? '');
  if (label === q) return 1000;
  if (label.startsWith(q)) return 800;
  const at = label.indexOf(q);
  if (at >= 0) return 700 - Math.min(at, 99);
  if (kw.includes(q)) return 500;
  if (isSubsequence(q, label)) return 450;
  if (isSubsequence(q, kw)) return 400;
  if (hint.includes(q)) return 100;
  return 50;
}

/** 排序（稳定：同分保持原顺序）。空查询原样返回（空查询的「最近使用」由 orderByRecent 负责）。 */
export function rankCommands(query: string, commands: Command[]): Command[] {
  const q = normQ(query);
  if (!q) return commands;
  return commands
    .map((c, i) => ({ c, i, s: commandScore(q, c) }))
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .map((x) => x.c);
}


/** 先匹配完整命令，再全局排序。不同分组的结果不能把完全匹配的标题挤到后面。 */
export function searchCommands(query: string, commands: Command[]): Command[] {
  const q = normQ(query);
  if (!q) return commands;
  return rankCommands(q, commands.filter(c =>
    [c.label, c.keywords, c.hint].some(field => field && isSubsequence(q, normQ(field))),
  ));
}
