import { ui as uiText } from '../i18n/ui.js';
/**
 * 会话日志里「模型调用」那一条的可读写法（2026-09-25 自检 F-22「每轮在哪一层最耗、哪个工具最慢」）：
 * 原先整段 JSON，看不出这一步花在哪——现在一行写明用的哪个模型、首字 / 共多久、token、固定说明字数、
 * 这之前跑了哪些工具各花多久（没成的标出来、最慢的点名）。一轮最后几件工具之后没再调模型的，另成一条「工具耗时」。
 * 纯函数，JournalView 调它。
 */
export interface ToolTime {
  name: string;
  ms: number;
  ok: boolean;
}

/** 毫秒写成人话：不到 1 秒写毫秒，10 秒内留一位小数。 */
export function durText(ms: number): string {
  if (ms < 1000) return uiText('{0} 毫秒', [Math.round(ms)]);
  return uiText('{0} 秒', [(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)]);
}

function toolTimes(v: unknown): ToolTime[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is ToolTime => !!x && typeof x === 'object' && typeof (x as ToolTime).name === 'string'
    && typeof (x as ToolTime).ms === 'number' && typeof (x as ToolTime).ok === 'boolean');
}

export function modelCallText(d: Record<string, unknown>): string {
  const parts: string[] = [String(d.model || uiText('模型'))];
  if (typeof d.ttftMs === 'number') parts.push(uiText('首字 {0}', [durText(d.ttftMs)]));
  if (typeof d.totalMs === 'number') parts.push(uiText('共 {0}', [durText(d.totalMs)]));
  if (typeof d.inTok === 'number') {
    parts.push(uiText('输入 {0} · 输出 {1} token', [d.inTok, typeof d.outTok === 'number' ? d.outTok : 0]) + (typeof d.cachedTok === 'number' && d.cachedTok ? uiText('（缓存命中 {0}）', [d.cachedTok]) : ''));
  } else if (typeof d.tokenNote === 'string') parts.push(d.tokenNote);
  if (typeof d.sysChars === 'number') parts.push(uiText('固定说明 {0} 字', [d.sysChars]) + (typeof d.toolChars === 'number' ? (' ' + uiText('+ 工具说明 {0} 字', [d.toolChars])) : ''));
  if (typeof d.fallbackHop === 'number' && d.fallbackHop > 0) parts.push(uiText('换过 {0} 次备用模型', [d.fallbackHop]));
  const tools = toolListText(d.tools);
  if (tools) parts.push(uiText('这之前跑的工具：') + tools);
  return parts.join(' · ');
}

/** 各工具花了多久（没成的标出来·不止一个时点名最慢的）；一个都没有＝空串。 */
function toolListText(v: unknown): string {
  const tools = toolTimes(v);
  if (!tools.length) return '';
  const slow = tools.reduce((a, b) => (b.ms > a.ms ? b : a));
  return tools.map((t) => `${t.name} ${durText(t.ms)}${t.ok ? '' : uiText('（没成）')}`).join('、')
    + (tools.length > 1 ? uiText('——最慢的是 {0}', [slow.name]) : '');
}

/** 「工具耗时」那一条：这一轮最后几件工具之后没再调模型（问了澄清问题 / 被按停），它们的耗时单独成一条。 */
export function toolTimesText(d: Record<string, unknown>): string {
  return uiText('这一轮最后跑的工具：') + (toolListText(d.tools) || uiText('（没有可读的记录）'));
}

/** 来源计数、筛选和显示必须使用同一个标识。没有 source 的旧记录回退到 kind。 */
export function journalSource(event: { source?: string; kind?: string }): string {
  return event.source || event.kind || '其它';
}

const knownSources = new Set(['任务计划', '编程计划', '交接记录', '工具调用', '工具耗时', '模型调用', '其它']);
export function journalSourceLabel(source: string): string {
  return knownSources.has(source) ? uiText(source) : source;
}

// 只解析后端约定的系统进度格式，模型的回答、用户命令和工具日志不经过这里。
export function taskStatusLabel(text: string): string {
  if (!text.startsWith('计划还有 ') && !text.startsWith('这条任务约 ')) return uiText(text);
  const values: string[] = [];
  const key = text.replace(/\d+(?= 步没做完| (?:秒|分钟)没有进展|\/3 轮)/g, n => {
    values.push(n);
    return '{' + (values.length - 1) + '}';
  });
  if (!values.length || text.includes('{')) return text;
  return uiText(key, values);
}

/** 仅处理长任务的固定系统提示。其余错误保留服务商或工具原文。 */
export function taskErrorLabel(text: string): string {
  return text.startsWith('这条任务约 ') || text.startsWith('长时间未收到模型的新内容，')
    ? taskStatusLabel(text) : text;
}
