import { ui as uiText } from '../i18n/ui.js';
// RPA 面板·「把一条动作讲成人话」（2026-09-10 从 RpaPanel.vue 拆出·延续 utils/rpaformat 的路子）：
// 录制预览行的图标/目标文字/对比徽标文案，以及「生成操作说明」那份给人看的一页手册文本
// （编排器步骤卡 → 一行、录制事件 → 一行、若干行 → Markdown 全文）。
//
// 为什么合成一份：这两拨活干的是同一件事——把「机器认得的一步」翻成「人照着能做的一句」，
// 而且手册那半边本来就在复用录制预览的目标文字（recTargetText/recTargetWindow）。分成两份
// 就得跨模块互引，还容易演化出两套口径。全是纯函数：给同样的事件必吐同样的字，不碰 ref、不发请求。
// 组件侧照原名 import 回去用，模板写法一字未改。
import type { RecCmpBadge } from './rpaRecCompare';

/** 录制预览里的一条事件（后端 preview 回来的形状；target 桌面事件是对象、浏览器事件是字符串）。 */
export interface RecPreviewEvent { type?: string; value?: string; window?: string; shot?: string; shot_url?: string; ime?: boolean; secret?: boolean; secret_len?: number; unsure?: boolean; blind?: boolean; target?: { label?: string; window?: string; x?: number; y?: number; button?: string } | string }

/** 把 AI 认出来的名字填进一条事件的目标：只换名字，落点、按键、窗口都留着——回放时名字找不到，还得靠坐标点。 */
export function withLabel(target: RecPreviewEvent['target'], label: string): NonNullable<RecPreviewEvent['target']> {
  return typeof target === 'object' && target !== null ? { ...target, label } : { label };
}

/** 点击类事件的动作名：左键、右键、中键分开说（双击在生成流程时由相邻两次合并而来）。 */
export function clickVerb(ev: RecPreviewEvent): string {
  const b = typeof ev.target === 'object' ? ev.target?.button : '';
  return b === 'right' ? uiText('右键点击') : b === 'middle' ? uiText('中键点击') : uiText('点击');
}

/** 事件类型 → 一眼懂的图标（click=点 input=打字 hotkey=回车/热键 navigate=切页面）。 */
export function recIcon(t?: string): string {
  if (t === 'click') return '🖱';
  if (t === 'input') return '⌨';
  if (t === 'hotkey') return '↵';
  if (t === 'navigate') return '⇥';
  return '•';
}

/** 预览行目标文本：target 可能是字符串（浏览器事件）或 {label}（桌面事件/AI 认回）。 */
export function recTargetText(ev: RecPreviewEvent): string {
  const t = ev.target;
  if (typeof t === 'string') return t || ev.value || ev.window || '';
  return t?.label || ev.value || t?.window || ev.window || '';
}

/**
 * 按密码处理的那一步挂的标签；不是这种就返回 null。
 * unsure＝录制时没看清是不是密码框，只是先按密码处理：要单独说明并请用户核对，不能说成就是密码。
 */
export function recSecretTag(ev: RecPreviewEvent): { text: string; title: string; unsure: boolean } | null {
  if (ev.type !== 'input' || !ev.secret) return null;
  const len = ev.secret_len ? uiText('·{0} 位', [ev.secret_len]) : '';
  return ev.unsure
    ? {
        unsure: true, text: `🔒 没看清是不是密码框，按密码处理${len}`,
        title: '录制时没看清这里是不是密码框，就按密码处理了，原文一个字都没有落盘。生成草稿后这步会变成凭据变量：是密码的话，回放前在填参卡里填一次；不是的话，在编排器里把这一步的内容改成要打的字。',
      }
    : {
        unsure: false, text: `🔒 密码·未落盘${len}`,
        title: '这一步打的是密码 / 验证码框——原文一个字都没有落盘（录制事件文件、流程、版本快照、模板、导出件里都没有）。生成草稿后这步会变成凭据变量，回放前在填参卡里填一次即可。若这里认错了（其实不是密码框），生成后在编排器里把该步的值改回普通文字就行。',
      };
}

/** 预览行的窗口名（只有桌面事件的对象型 target 才带；浏览器事件没有就空着）。 */
export function recTargetWindow(ev: RecPreviewEvent): string {
  const t = ev.target;
  return (typeof t === 'object' && t?.window) || '';
}

/** 预览顶上的一句说明：录不到的原因；自动去掉了点停止那一下；录得太长时，后面的动作不带截图。 */
export function recNoteOf(r: { preview?: readonly RecPreviewEvent[]; error?: string; stopClickRemoved?: boolean }): string {
  if (r.error) return r.error;
  const bare = (r.preview || []).filter((ev) => ev.shot && !ev.shot_url).length;
  return (r.stopClickRemoved ? uiText('已自动去掉最后点「停止」按钮的那一下。') : '')
    + (bare ? uiText('有 {0} 个动作的截图没有显示，动作都在，不影响生成流程。', [bare]) : '');
}

/** 对比徽标的一眼懂文案（与 utils/rpaRecCompare 里 badge 枚举一一对应）。 */
export function recCmpBadgeText(b: RecCmpBadge): string {
  if (b === 'stable') return uiText('稳定');
  if (b === 'taken') return uiText('已取上次的文字定位（更稳）');
  if (b === 'both-abs') return uiText('两遍都是绝对坐标·建议 AI 认元素');
  if (b === 'diff') return uiText('两版定位不同');
  return uiText('动作对不上');
}

// ── 生成操作说明（2026-08-18）：把流程步骤/录制预览转成一页中文操作手册的**文本**部分 ──
//    （真去调文档生成的那一段留在组件里——那要发请求、要拿 blob，不是纯逻辑。）
/** 手册一行：做什么 · 在哪做 · 注意什么。 */
export interface ManualRow { what: string; where: string; note: string }

/** 编排器步骤卡里手册只关心的字段（组件的 BuilderStep 结构上就满足它）。 */
export interface ManualCardLike {
  kind: string;
  label: string;
  risk: string;
  values: Record<string, string | number>;
  origLocator?: Record<string, unknown>;
}

/** 编排器步骤卡 → 手册一行：label 即「做什么」，定位器即「在哪做」，风险/暂停/禁用即「注意什么」。 */
export function cardToManualRow(c: ManualCardLike): ManualRow {
  const brief = Object.entries(c.values)
    .filter(([k, v]) => k !== '__disabled' && v !== '' && v !== undefined)
    .slice(0, 3).map(([k, v]) => `${k}=${String(v).slice(0, 40)}`).join('；');
  const where = String(c.values['locator.label'] || '')
    || (c.origLocator ? String((c.origLocator as { label?: unknown }).label || '') : '');
  const notes: string[] = [];
  if (c.risk === 'high' || c.risk === 'irreversible') notes.push('高危操作——执行前看清目标');
  if (String(c.values.__disabled) === 'true') notes.push('这步当前是禁用状态，执行时会跳过');
  if (c.kind === 'approval.request') notes.push('跑到这步会暂停，等人审批后才继续');
  if (c.kind === 'input.request') notes.push('跑到这步会暂停，等补输入后才继续');
  if (c.kind === 'subprocess.call') notes.push('这步会去跑另一个子流程');
  return { what: `${c.label}${brief ? '（' + brief + '）' : ''}`, where: where || '（无特定位置，按上一步的现场）', note: notes.join('；') || '按常规执行即可' };
}

/** 录制预览事件 → 手册一行（还没生成流程也能先把这次操作写成给人看的说明）。 */
export function recEventToManualRow(ev: RecPreviewEvent): ManualRow {
  const t = recTargetText(ev);
  const type = ev.type || '';
  const what = type === 'click' ? `${clickVerb(ev)}「${t}」`
    : type === 'input' ? `输入文字：${ev.value || ''}`
    : type === 'hotkey' ? `按键：${ev.value || t}`
    : type === 'navigate' ? `切换到页面：${t}`
    : `${type}${t ? '：' + t : ''}`;
  return {
    what,
    where: ev.window || recTargetWindow(ev) || '（当前窗口）',
    note: type === 'input' ? '录制抓不到打字时的焦点元素——照做时先点一下目标输入框再打字' : '按录制顺序照做即可',
  };
}

/** 若干手册行 → 一页 Markdown（交给既有文档生成通道出 Word；前端绝不另造文档生成）。 */
export function buildManualMarkdown(title: string, rows: readonly ManualRow[], varsLine: string): string {
  const lines: string[] = [
    `# ${title}·操作说明`,
    '',
    '这份说明是**给操作的人看的一页手册**——照着一步步做即可；它不是给机器执行的流程文件（机器跑的还是系统里那条流程）。',
  ];
  if (varsLine) lines.push(varsLine);
  lines.push(`共 ${rows.length} 步。`, '');
  rows.forEach((r, i) => {
    lines.push(`## 第 ${i + 1} 步·${r.what}`, `- 在哪做：${r.where}`, `- 注意什么：${r.note}`, '');
  });
  return lines.join('\n');
}
