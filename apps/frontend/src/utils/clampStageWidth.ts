/** 按预览区宽度预留边框。实际显示还会根据可用高度和幻灯片比例缩小。 */
export function clampStageWidth(clientWidth: number): number {
  return Math.min(Math.max(240, Math.floor(clientWidth) - 2), 1024);
}
