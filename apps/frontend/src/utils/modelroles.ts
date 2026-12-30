/**
 * 模型页「这一路的指定还有效吗」（2026-09-25 自检 F-01）：与后端解析同一口径——本机哨兵，或服务商及型号仍在可用列表中。
 * 指定了却无效＝悬空（服务商删掉了或共享被收回）：后端这一路正在自动回落到别的模型，页面上别再显示「已配置」。
 * 纯函数，从 ModelManager.vue 下沉（那是热点文件，只留接线）。
 */
export function roleIsLive(
  r: { providerId: string; model?: string } | undefined,
  own: ReadonlyArray<{ id: string; models?: readonly string[] }>,
  shared: ReadonlyArray<{ providers: ReadonlyArray<{ id: string; models?: readonly string[] }> }>,
): boolean {
  if (!r) return false;
  const id = r.providerId;
  const matches = (p: (typeof own)[number]) => p.id === id && (!r.model || !p.models || p.models.includes(r.model));
  return id === 'local' || own.some(matches) || shared.some(g => g.providers.some(matches));
}
