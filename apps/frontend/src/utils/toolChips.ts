import { ui as uiText } from '../i18n/ui.js';
// 相邻同名工具「合并成一条会自我更新的行」的那段呈现逻辑——从对话主视图（ChatHome.vue）抽出。
//
// 本仓约定「纯逻辑归 utils、并真跑校验」（同 wechatTargets / friendlyError / contrast 等）。为什么这段值得单独钉死：
// 抓评论这类「同一动作连续轮询几十上百次」时，若在聊天里堆几百个气泡就是刷屏灾难；这段把**相邻**的同名工具并成
// 一条「×N」的行、计数与最新进度都取最新，既不刷屏又保住真实先后。它身上有三条**很容易被"顺手优化"改坏、
// 却无人察觉**的隐形约定：
//   ① **只并相邻**：绝不把全表所有同名工具一把抓地并到一起——否则「开页 → 抓评论×148 → 关页」这种真实时序
//      会被压成「开页 抓评论 关页」丢掉先后，甚至把本不相邻的两段轮询错并成一段。
//   ② **新一轮刚起步（还没结果、summary 为空）时，保留上一轮已知进度**：绝不把进度数字抹成空白、只剩转圈。
//   ③ **只改呈现、绝不动底层**：返回的是拷贝出来的新对象，传入的工具列表（ChatHome 的 m.tools）原样不动。
// 此前这段单独嵌在视图里、没有任何自动体检——谁哪天把「只并相邻」改成「全表同名都并」、或漏掉②那句 summary 兜底，
// 这个坑就可能无声复发。归拢到这里后即可真跑钉死（后端回归门禁 tsx 直接 import 它）。纯计算、无副作用、与任何界面/状态无关。

/**
 * 工具调用展示项（让用户"看得见"AI 在调什么工具）。结构化最小切片；ChatHome.vue 的 ToolCall（ViewMessage.tools 的元素）
 * 结构一致、可直接传入——2026-08-25 归一到 utils/conversation（那份本就是拆出的纯类型面、不是视图，
 * 直引照样独立可测；两份 ToolCall 各自加字段就静默漂移，正是深拷贝漏字段血泪的同款根）。
 */
import type { ToolCall } from './conversation.js';
export type { ToolCall };

/** 相邻同名合并后的一行：在 ToolCall 之上多一个 count（×N 计数）。 */
export interface ToolChip extends ToolCall {
  count: number;
}

/**
 * 把工具调用列表里**相邻**的同名项合并成一条「×N」的展示行：计数累加，摘要/参数/完成态都取最新
 * （新一轮还没结果时保留上一轮进度、不抹空）。只并相邻、绝不跨段并，好保住真实先后。
 * 返回全新对象数组，传入 list 原样不动。空/未定义 → 空数组。
 */
export function toolChips(list?: ToolCall[]): ToolChip[] {
  const out: ToolChip[] = [];
  for (const t of list || []) {
    const last = out[out.length - 1];
    if (last && last.name === t.name && !!last.dryRun === !!t.dryRun) { // 试运行与真调用不并（一个没花钱、一个花了钱）
      last.count += 1;
      if (t.summary) last.summary = t.summary; // 新一轮轮询刚起步(还没结果)时保留上一轮已知进度，别把进度数字抹成空白、只剩转圈
      last.args = t.args;
      last.done = t.done;
    } else {
      out.push({ ...t, count: 1 });
    }
  }
  return out;
}

/** 长串工具调用的类型汇总（用户 2026-07-31 真机「341 次调用翻不到头」）：>20 步时在展开区顶部
 *  给一行「读文件 134 · 搜文件 85 · 编辑 44…」（按次数降序），明细仍按时间序全列、绝不少一行。
 *  labelOf 可把工具名翻成中文（读文件/搜文件）；未知名原样。纯函数、后端门禁可跨包真跑。 */
export function toolRunSummary(list?: ToolCall[], labelOf?: (name: string) => string): string {
  if (!list || list.length <= 20) return '';
  const cnt = new Map<string, number>();
  for (const t of list) {
    const k = (labelOf ? labelOf(t.name || '') : '') || t.name || uiText('其它');
    cnt.set(k, (cnt.get(k) || 0) + 1);
  }
  return [...cnt.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `${k} ${n}`)
    .join(' · ');
}

function shortPathHint(raw: unknown): string {
  const s = String(raw || '').replace(/[\u0000-\u001f]+/g, ' ').trim();
  if (!s) return '';
  const parts = s.replace(/\\/g, '/').split('/').filter(Boolean);
  if (!parts.length) return '';
  const tail = parts.length >= 2 ? `${parts[parts.length - 2]}/${parts[parts.length - 1]}` : parts[0];
  return tail.length > 44 ? '…' + tail.slice(-43) : tail;
}

function truncInline(raw: unknown, max = 44): string {
  const s = String(raw || '').replace(/[\u0000-\u001f\s]+/g, ' ').trim();
  if (!s) return '';
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

/**
 * 从工具调用 JSON 参数里提取简短可读的目标提示（如 `chat/jobs.ts:40-80`、`npm test`、`query · *.ts`），
 * 让正在执行或刚完成的工具行不用鼠标悬停也能一眼看清在操作哪个文件或哪条命令。
 */
export function toolTargetHint(name: string, args?: string): string {
  if (!args || typeof args !== 'string') return '';
  let obj: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(args);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      obj = parsed as Record<string, unknown>;
    }
  } catch {
    return '';
  }
  if (!obj) return '';

  if (name === 'copy_file') {
    const src = shortPathHint(obj.src || obj.source || obj.path);
    const dst = shortPathHint(obj.dst || obj.dest || obj.target);
    if (src && dst) return `${src} → ${dst}`;
    return dst || src;
  }

  if (
    name === 'read_file' ||
    name === 'write_file' ||
    name === 'edit_file' ||
    name === 'delete_file' ||
    name === 'edit_document' ||
    name === 'inspect_document' ||
    name === 'read_spreadsheet' ||
    name === 'convert_document' ||
    name === 'probe_media'
  ) {
    const p = shortPathHint(obj.path || obj.file_path || obj.file || obj.target);
    if (!p) return '';
    const sLine = typeof obj.start_line === 'number' ? obj.start_line : (typeof obj.offset === 'number' ? obj.offset : null);
    const eLine = typeof obj.end_line === 'number' ? obj.end_line : null;
    if (sLine != null && eLine != null) return `${p}:${sLine}-${eLine}`;
    if (sLine != null) return `${p}:${sLine}`;
    return p;
  }

  if (name === 'list_directory') {
    return shortPathHint(obj.path || obj.dir) || '.';
  }

  if (name === 'search_files') {
    const q = truncInline(obj.query || obj.pattern, 28);
    const fp = truncInline(obj.file_pattern || obj.glob, 20);
    if (q && fp) return `${q} · ${fp}`;
    return q || shortPathHint(obj.path);
  }

  if (name === 'run_command') {
    return truncInline(obj.command || obj.cmd, 48);
  }

  if (name === 'web_search' || name === 'search_knowledge') {
    return truncInline(obj.query || obj.q, 38);
  }

  if (name === 'web_fetch' || name === 'browser_open' || name === 'browser_navigate') {
    const rawUrl = String(obj.url || '').trim();
    if (!rawUrl) return '';
    try {
      const u = new URL(rawUrl);
      return truncInline(u.host + (u.pathname && u.pathname !== '/' ? u.pathname : ''), 42);
    } catch {
      return truncInline(rawUrl, 42);
    }
  }

  if (name === 'coding_plan' && Array.isArray(obj.steps)) {
    return uiText('{0} 步', [obj.steps.length]);
  }

  if (name === 'delegate_task') {
    if (Array.isArray(obj.tasks) && obj.tasks.length) return uiText('{0} 个子任务', [obj.tasks.length]);
    return truncInline(obj.title || obj.prompt || obj.task, 36);
  }

  return shortPathHint(obj.path || obj.file) || truncInline(obj.query || obj.title, 32);
}
