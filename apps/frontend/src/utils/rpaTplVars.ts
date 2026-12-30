import { ui as uiText } from '../i18n/ui.js';
// RPA 面板·模板预览与变量校验（2026-09-10 从 RpaPanel.vue 拆出·延续 utils/rpaformat 的路子）：
// 模块目录里查 kind 的中文名、模板预览顶部那句风险摘要、list 型变量的拆项与网址清单逐项校验
// （语法 / 协议 / 重复 / 疑似内网，错误一律点名第几项）。
//
// 为什么拆：网址清单这一关是**只提醒不拦**的诚实露出（内网地址照样放行，只是如实说可能不通），
// 判据细、边界多（一项都不填不报、非网址型变量不报、重复要指回第几项），留在四千行组件里
// 只能靠真机一条条试。全是纯函数，搬出来后可以拿一串刁钻输入逐条钉死。
// 组件侧照原名 import 回去用，读 ref 的两个（kindLabelOf / tplRiskSummary）仍留在组件里做薄包装。

/** 模块目录里这一族只关心的字段（组件的 RpaModule / ModuleGroup 结构上就满足它）。 */
export interface KindModuleLike { kind: string; label: string; desc: string; tool?: string }
export interface KindGroupLike { modules: readonly KindModuleLike[] }

/** kind → 模块目录中文名/说明（导入预览等「只有 kind」的场景用；查不到如实回退原文）。 */
export function kindLabelIn(groups: readonly KindGroupLike[], kind: string, tool?: string): { label: string; desc: string } {
  for (const g of groups) for (const m of g.modules) {
    if (m.kind === 'plugin.call') {
      if (tool && m.tool === tool) return { label: m.label, desc: m.desc };
    } else if (m.kind === kind) return { label: m.label, desc: m.desc };
  }
  return { label: kind, desc: '' };
}

/** 模板预览（引擎算好的逐步中文名+「这步做什么」+ 风险摘要，单一真源，前端只渲染）。 */
export interface TplPreviewStep { id?: string; kind: string; label: string; desc: string; risk?: string; tool?: string }
export interface TplPreview { steps: TplPreviewStep[]; domains: string[]; artifacts: string[]; uses_model: boolean }

/** 预览顶部风险摘要一行：将访问哪些站点（去重域名）· 会生成哪些产物 · 是否调用模型。 */
export function tplRiskSummaryOf(pv: TplPreview | null | undefined): string {
  if (!pv) return '';
  const parts: string[] = [];
  parts.push(pv.domains.length ? uiText('将访问站点：{0}', [pv.domains.join('、')]) : uiText('不访问外部站点'));
  parts.push(pv.artifacts.length ? uiText('会生成：{0}', [pv.artifacts.join('、')]) : uiText('不生成文件产物'));
  parts.push(pv.uses_model ? uiText('会调用 AI 模型') : uiText('不调用 AI 模型'));
  return parts.join(' · ');
}

/** list 型变量：拆项（每行/逗号分隔一个）。 */
export function tplListItems(v: string): string[] {
  return String(v || '').split(/[,，\n]/).map((x) => x.trim()).filter(Boolean);
}

/** list 变量是否网址清单（变量名/说明含 url/网址/地址/链接/站点 → 逐项按网址校验）。 */
export function tplListIsUrls(k: string, spec?: { desc?: string }): boolean {
  return /url|网址|地址|链接|站点/i.test(k + ' ' + (spec?.desc || ''));
}

/** 疑似内网地址（流程在浏览器里访问可能不通——如实提醒，不拦）。 */
export function isIntranetHost(host: string): boolean {
  const h = host.toLowerCase();
  return h === 'localhost' || h.endsWith('.local') || !h.includes('.')
    || /^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h)
    || /^172\.(1[6-9]|2\d|3[01])\./.test(h) || /^169\.254\./.test(h);
}

/** list 型网址清单逐项校验：语法 / 协议必须 http(s) / 重复项 / 疑似内网——错误点名第 N 项。 */
export function tplListIssues(k: string, v: string, spec?: { desc?: string }): string[] {
  const items = tplListItems(v);
  if (!items.length || !tplListIsUrls(k, spec)) return [];
  const issues: string[] = [];
  const seen = new Map<string, number>();
  items.forEach((raw, i) => {
    const n = i + 1;
    let u: URL | null = null;
    try { u = new URL(raw); } catch { u = null; }
    if (!u) { issues.push(uiText('第 {0} 项不是合法网址（要 http(s):// 开头的完整网址）', [n])); return; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') issues.push(uiText('第 {0} 项协议必须是 http/https（现在是 {1}）', [n, u.protocol.replace(':', '')]));
    const dup = seen.get(raw);
    if (dup !== undefined) issues.push(uiText('第 {0} 项与第 {1} 项重复', [n, dup]));
    else seen.set(raw, n);
    if (isIntranetHost(u.hostname)) issues.push(uiText('第 {0} 项疑似内网地址（{1}）——流程在内置浏览器里访问可能不通', [n, u.hostname]));
  });
  return issues;
}
