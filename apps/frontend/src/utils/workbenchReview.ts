import { ui as uiText } from '../i18n/ui.js';
import { changedPaths } from './changeLedger';
/**
 * 编程工作台的「改动总览 / 交付说明 / 验证失败」三条纯规则（2026-10-19 从 ChatHome 抽出·可单测）。
 *
 * 这些规则原来埋在 3,000 行视图里：跨消息去重的合并语义、交付说明的取舍、验证失败的三种情形，
 * 都容易在"顺手改一下措辞"时被改坏而没人发现。
 */

export interface ChangedFile {
  path: string;
  op: string;
  backup?: string;
  backup2?: string;
  at?: number;
}

/**
 * 本次对话改过的全部文件（跨消息去重，**最新一次操作为准**）：
 *   · 同一路径出现多次 → 保留最后一条的 op/at（时间线读得对）；
 *   · backup/backup2 优先用最新事件的值，缺失时沿用已有备份；
 *   · 结果按改动时刻升序（改动时间线）。
 */
type FileEvent = Partial<ChangedFile> & { path: string };
type FileSource = { filesChanged?: FileEvent[]; codingSummary?: { files?: FileEvent[] } };

export function collectChangedFiles(messages: FileSource[]): ChangedFile[] {
  const byPath = new Map<string, ChangedFile>();
  for (const m of messages || []) {
    // 汇总中额外列出的产物只供查看，不能把旧任务中的备份配给它。
    const events = m.filesChanged ?? [];
    const recorded = new Set(events.map((f) => f.path));
    for (const f of m.codingSummary?.files ?? []) {
      if (f.path && !recorded.has(f.path)) byPath.set(f.path, { path: f.path, op: f.op || 'write' });
    }
    for (const f of events) {
      if (!f?.path) continue;
      const prev = byPath.get(f.path);
      byPath.set(f.path, {
        path: f.path,
        op: f.op || 'edit',
        backup: f.backup || prev?.backup,
        backup2: f.backup2 || prev?.backup2,
        at: f.at || prev?.at,
      });
    }
  }
  return [...byPath.values()].sort((a, b) => (a.at || 0) - (b.at || 0));
}

export function firstHtmlChange(message: FileSource): string {
  const isPage = (file: FileEvent) => file.op !== 'delete' && /\.html?$/i.test(file.path);
  const events = message.filesChanged ?? [];
  const match = events.find(isPage);
  if (match) return match.path;
  return message.codingSummary?.files?.find((file) =>
    isPage(file) && !events.some((item) => item.path === file.path))?.path ?? '';
}

export function hasOwlSelfChange(message: FileSource): boolean {
  return [...changedPaths(message)].some((path) => /(?:^|[\\/])owlagent[\\/](engine|apps)[\\/]/i.test(path));
}

export function previewFileUrl(filePath: string): string {
  const path = filePath.replace(/\\/g, '/');
  if (!/^(?:[a-z]:\/|\/(?!\/))/i.test(path)) throw new Error(uiText('预览需要本机文件的绝对路径。'));
  const parts = path.replace(/^\//, '').split('/');
  return 'file:///' + parts.map((part, i) => i === 0 && /^[a-z]:$/i.test(part) ? part : encodeURIComponent(part)).join('/');
}

export interface VerifyLike {
  cmd?: string;
  ok?: boolean;
}
export interface SummaryLike {
  done: number;
  total: number;
  failed?: number;
  media?: number;
  files?: ChangedFile[];
  checkup?: { ok: boolean; issues: Array<{ file: string; problem: string }> };
}

/** 交付说明（一段人话 Markdown，一键复制发给老板/同事）。空内容返回空串（调用方据此不显示按钮）。 */
export interface TaskReview {
  codingSummary?: SummaryLike;
  codingVerify?: VerifyLike;
  filesChanged?: ChangedFile[];
  error?: boolean;
  codingPlanKind?: string;
  codingPlan?: Array<{ status: string }>;
}

export function stepProgress(m: TaskReview): string {
  const plan = m.codingPlan;
  if (plan?.length) return plan.filter((step) => step.status === 'done').length + '/' + plan.length;
  return (m.codingSummary?.done ?? 0) + '/' + (m.codingSummary?.total ?? 0);
}

export function reviewStatus(m: TaskReview) {
  const sm = m.codingSummary;
  const check = m.codingVerify;
  if (m.error) return { label: uiText('执行出错'), tone: 'bad' };
  if (sm?.failed || m.codingPlan?.some((step) => step.status === 'failed')) return { label: uiText('有步骤失败'), tone: 'bad' };
  if (check?.ok === false) return { label: uiText('验证未通过'), tone: 'bad' };
  if (sm?.checkup && (!sm.checkup.ok || sm.checkup.issues?.length)) return { label: uiText('体检发现问题'), tone: 'bad' };
  if (m.codingPlan?.some((step) => step.status !== 'done')) return { label: uiText('步骤待核对'), tone: 'pending' };
  if (!sm || (m.codingPlan?.length && m.codingPlan.length !== sm.total) || !Number.isSafeInteger(sm.total) || sm.total < 1 || sm.done !== sm.total) {
    return { label: uiText('步骤待核对'), tone: 'pending' };
  }
  if (check?.ok !== true || !check.cmd?.trim()) return { label: uiText('缺少验证记录'), tone: 'pending' };
  return { label: uiText('验证通过'), tone: 'ok' };
}

export function buildDeliveryNote(m: TaskReview): string {
  const lines: string[] = [];
  const sm = m.codingSummary;
  if (sm) {
    const name = m.codingPlanKind === 'office' ? '办公任务' : '编程任务';
    lines.push(`${name} · ${reviewStatus(m).label}（${stepProgress(m)} 步${sm.failed ? `，${sm.failed} 步失败` : ''}）。`);
  }
  const paths = changedPaths(m);
  if (paths.size) {
    lines.push('', '改动文件');
    for (const path of paths) lines.push(`- ${path}`);
  }
  if (sm?.media) lines.push('', `生成多媒体素材 ${sm.media} 个。`);
  const check = m.codingVerify;
  if (check?.cmd?.trim()) {
    const status = check.ok === true ? '通过' : check.ok === false ? '未通过' : '未记录结果';
    lines.push('', `验证命令 ${check.cmd}（${status}）`);
  }
  if (sm?.checkup) {
    const n = sm.checkup.issues?.length;
    lines.push(n ? `体检：${n} 处问题` : sm.checkup.ok ? '体检通过' : '体检未通过');
  }
  return lines.join('\n');
}

export function isVerifyFailed(m: TaskReview): boolean {
  return !!(m.codingSummary || m.codingVerify?.ok === false) && reviewStatus(m).tone !== 'ok';
}
