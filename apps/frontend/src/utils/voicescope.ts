/**
 * 语音偏好「分用户 ＋ 分角色」作用域工具（纯函数·零 DOM/pinia·可离线自验）。
 *
 * 用户 2026-07-03：自动朗读等开关要按「登录用户 ＋ 当前角色」各记各的——
 * 换个用户、换个角色都各自独立，改一个绝不影响另一个（先前是一个全局键，全局串台）。
 *
 * 设计：给每个语音偏好的 localStorage 基础键接上「作用域后缀」＝用户名|角色id。
 * 切用户 / 切角色本就整页刷新（各身份分区数据重载），故作用域在一次页面生命周期内稳定。
 */

/** 作用域键：用户名 + 角色 id（角色 id 空＝默认助手）。用它给各语音偏好的 localStorage 键分区。 */
export function makeVoiceScope(username: string, roleId: string): string {
  const user = (username || '').trim() || 'default';
  const rid = (roleId || '').trim();
  return user + '|' + (rid || 'default');
}

/** 把基础键接上作用域；scope 为空时退回基础键本身（向后兼容升级前的全局键）。 */
export function scopedKey(base: string, scope: string): string {
  return scope ? base + '::' + scope : base;
}

/**
 * 决定某作用域下「自动朗读」的初值（纯函数）：
 *  - 该(用户+角色)单独存过（'1'/'0'）→ **一律以它自己的为准**（真隔离：本作用域的开关只由自己决定）；
 *  - 从没单独存过 → **默认助手（roleId 空）首次沿用历史全局值做迁移**（老用户在默认助手上的习惯不丢），
 *    其余角色一律按出厂默认「关闭」（新角色不莫名其妙自动朗读）。
 * 之后任何开/关都只写入本作用域的键、绝不回写全局，所以改一个用户/角色永远不会串到另一个。
 */
export function pickAutoSpeak(scopedRaw: string | null, legacyRaw: string | null, roleId: string): boolean {
  if (scopedRaw !== null) return scopedRaw === '1';
  const rid = (roleId || '').trim();
  return rid ? false : legacyRaw === '1';
}

/**
 * 用户级作用域：**只按登录用户名**分区（与角色无关）。
 *
 * 用户 2026-07-06：「使用体验页面，语音输入按钮，没有做到用户隔离，不同用户用的是一个开关」。
 * 「要不要用麦克风说话」是这个人自己的输入习惯、天然跨他的所有角色（不像「自动朗读」那样按角色各异），
 * 所以按**用户**分区就够——不同用户各记各的，同一个用户在哪个角色下都保持自己的选择。
 * 空用户名兜底 'default'，绝不产出会串台的空作用域。
 */
export function makeUserScope(username: string): string {
  return (username || '').trim() || 'default';
}

/**
 * 决定某用户作用域下「麦克风语音输入」的初值（纯函数）：
 *  - 该用户单独存过（'1'/'0'）→ **一律以它自己的为准**（真隔离：本用户的开关只由自己决定，绝不被别人或全局覆盖）；
 *  - 从没单独存过 → **首次沿用历史全局值做迁移**（升级前老用户在全局开关上的习惯不丢），全局也没有则出厂默认「关闭」。
 * 之后任何开/关都只写入本用户作用域的键、绝不回写全局，故改一个用户永远不会串到另一个。
 */
export function pickVoiceInput(scopedRaw: string | null, legacyRaw: string | null): boolean {
  if (scopedRaw !== null) return scopedRaw === '1';
  return legacyRaw === '1';
}
