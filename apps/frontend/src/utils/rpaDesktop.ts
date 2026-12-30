// RPA 面板·本机桌面能力（2026-12-23）：缺哪项系统授权、当前会话录不录得了，以及编排器快捷键在 Mac 键盘上的叫法。
// 状态由引擎查好（GET /api/rpa/desktop-status），这里只管「挑出要给用户看的那几句」，纯函数、可单测。

import { appleKeys, hotkeyLabel } from './platform';

export interface DesktopReady { ok: boolean; reason: string }
export interface DesktopPermission { id: string; label: string; affects: string; granted: boolean }
export interface DesktopStatus {
  platform: string;
  session?: string;
  authorize_app?: string;
  permissions?: DesktopPermission[];
  ready?: Partial<Record<'see' | 'act' | 'elements' | 'record' | 'panic', DesktopReady>>;
  problems?: string[];
}
export interface DesktopCard { title: string; lines: string[]; missing: DesktopPermission[]; ready: boolean }

/** 状态 → 提示卡内容：录制和回放都没问题时 ready=true；缺授权时列出缺的那几项，其余原因原样念给用户。 */
export function desktopCard(st: DesktopStatus | null | undefined): DesktopCard {
  const missing = (st?.permissions || []).filter((p) => !p.granted);
  const rec = st?.ready?.record;
  const act = st?.ready?.act;
  const ready = !!rec?.ok && !!act?.ok;
  if (ready) return { title: '可以录制和执行桌面流程了', lines: [], missing, ready };
  const reasons = [rec, act].filter((r): r is DesktopReady => !!r && !r.ok).map((r) => r.reason);
  // 缺授权的说明已经按项列在下面了，这里只留别的原因（锁屏、Wayland、没有桌面），免得同一件事念两遍
  const lines = [...new Set(reasons)].filter((r) => !missing.length || !/权限/.test(r));
  return { title: missing.length ? '还差系统授权，桌面操作现在录不了、也执行不了' : '这台电脑现在还不能录制桌面操作', lines, missing, ready };
}

/** 快捷键的显示写法：'Ctrl+Shift+Z' 在 Mac 上显示成 '⇧⌘Z'，其余系统原样。规则在 platform.ts，这里只多管一个删除键的画法。 */
export function keyLabel(combo: string, mac = appleKeys): string {
  return mac ? hotkeyLabel(combo.replace('Ctrl', 'Mod'), true).replace(/Delete$/, '⌫') : combo;
}

/** 是不是「删除」键：Mac 键盘上那个 delete 键报的是 Backspace。 */
export function isDeleteKey(key: string, mac = appleKeys): boolean {
  return key === 'Delete' || (mac && key === 'Backspace');
}
