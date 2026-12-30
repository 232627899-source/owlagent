/**
 * 编辑用户消息的三条纯规则（2026-10-19 从 ChatHome 抽出）：回车/换行/取消的键盘判定、能否提交、哪些消息可编辑。
 *
 * 这些规则看着小，但错一点就是「把输入法选词的回车当成发送」或「空内容被提交」——用户会直接骂的那种。
 */

import { isImeEvent } from './panelStack';

export type EditKeyAction = 'cancel' | 'submit' | 'none';

/** 编辑框按键语义：Esc＝取消；Enter（无 Shift、非输入法组合中）＝提交；其余（含 Shift+Enter 换行）＝不管。 */
export function editKeyAction(e: {
  key: string;
  shiftKey?: boolean;
  isComposing?: boolean;
  /** 老浏览器兜底：输入法组合中的回车 keyCode 常是 229。 */
  keyCode?: number;
}): EditKeyAction {
  if (isImeEvent(e)) return 'none'; // 拼字时的回车、Esc 归输入法：确认或取消候选词
  if (e.key === 'Escape') return 'cancel';
  if (e.key === 'Enter' && !e.shiftKey) return 'submit';
  return 'none';
}

/** 能不能把这条改后提交：有文字，或者消息本身带图/带文件（只改附件也算有效改动）。 */
export function canSubmitEdited(
  msg: { content?: string; images?: unknown[]; files?: unknown[] } | undefined,
  text: string,
): boolean {
  if (!msg) return false;
  const t = String(text || '').trim();
  return !!t || !!(msg.images && msg.images.length) || !!(msg.files && msg.files.length);
}

/** 只有用户自己说的话能编辑（助手回复不能改成用户的）。 */
export function canEditMessage(msg: { role?: string } | undefined): boolean {
  return !!msg && msg.role === 'user';
}
