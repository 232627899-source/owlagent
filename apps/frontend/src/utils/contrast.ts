// 颜色「印在白纸上会不会太浅看不清」的判断——WCAG 相对亮度 + 对白底对比度。
// 从插件页「编辑工具·Word 标题配色」抽出：本仓约定「纯逻辑归 utils、并真跑校验」（同 datetime / wavenc / streamingText 等），
// 此前这段却单独留在面板里、没有自动体检——万一哪天有人把亮度公式或阈值悄悄改坏，管理员就会收到错误的「太浅」提醒
// （好色被误报 / 浅色漏报），且无人察觉。归拢到这里后即可真跑钉死。纯计算、无副作用、与任何界面无关。

/**
 * WCAG 相对亮度（0＝纯黑，1＝纯白）。入参为 6 位十六进制色（可带 #）；
 * 认不出的脏值 → 返回 0（当作最深色，绝不把非法色误判成「浅」而误报）。
 */
export function relLuminance(hex: string): number {
  const h = hex.replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(h)) return 0;
  const lin = [0, 2, 4].map((i) => {
    const c = parseInt(h.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

/**
 * 该颜色对「白底」的 WCAG 对比度（1～21）。越小＝越接近白、印在白纸上越看不清。
 * 纯黑 → 21（最高），纯白 → 1（最低），脏值 → 21（最高，绝不误报）。
 */
export function contrastOnWhite(hex: string): number {
  return 1.05 / (relLuminance(hex) + 0.05);
}

/**
 * 印在白纸上是否「太浅、标题可能看不清」：对白底对比度低于阈值即判浅。
 * 默认阈值 1.5——仅用于温和提醒、绝不拦截；出厂三色（藏青 / 深蓝 / 暗金）都远高于此、绝不误报，
 * 只有挑到接近白的浅色才会触发。
 */
export function tooLightOnWhite(hex: string, minRatio = 1.5): boolean {
  return contrastOnWhite(hex) < minRatio;
}
