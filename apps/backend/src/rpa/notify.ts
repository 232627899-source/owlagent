/**
 * RPA 运行结果通知（2026-08-18）：流程跑完把结果一句话推到用户选的通知渠道。
 *
 * 复用既有送达链路，绝不另造一套：
 * - 发送＝server/bootstrap.ts 的 channelDeliver（定时任务「产出去向=外部通道」同一条投递器：微信/企微/钉钉/飞书），
 *   由 bootstrap 注入本模块的消费方（rpa/routes.ts run 收尾）。
 * - 设置持久化＝<数据根>/rpa/notify-settings.json（按工作区隔离·与引擎 FlowStore 同一目录体系）。
 *
 * 安静铁律：默认关；开了以后失败必通知、成功只在勾选「成功也通知」时发；
 * 发送失败绝不影响运行结果（try/catch 全吞·只记日志）。
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import path from 'node:path';

/** 可选通知渠道＝既有外部通道（与定时任务产出去向同一份名单·同一逻辑只留一处）。 */
export const NOTIFY_CHANNELS = ['个人微信', '企业微信', '钉钉', '飞书'] as const;
export type NotifyChannel = (typeof NOTIFY_CHANNELS)[number];

export interface RpaNotifySettings {
  /** 总开关（默认关——安静极简，绝不骚扰）。 */
  enabled: boolean;
  /** 通知渠道（个人微信/企业微信/钉钉/飞书）。 */
  channel: string;
  /** 成功也通知（默认不勾：成功静默、失败必达）。 */
  onSuccess: boolean;
}

/** 与定时任务投递器同形（server/bootstrap.channelDeliver）——同一逻辑只留一处。 */
export type RpaDeliver = (
  output: string,
  username: string,
  text: string,
  products?: import('../channels/channel-products.js').ChannelProducts,
  profileDir?: string,
  /** ★T141：排队件来历——RPA 运行通知一律 kind='notify'（放得比早报久，7 天内说话都还能补发到）。 */
  meta?: import('../jobs/pending-delivery.js').PendingDeliverMeta,
) => Promise<{ ok: boolean; error?: string }>;

export const DEFAULT_NOTIFY_SETTINGS: RpaNotifySettings = { enabled: false, channel: '', onSuccess: false };

/** 运行记录里通知环节要用到的最小形状（引擎 run 账与后端 stopped 补账都满足）。 */
export interface NotifyRunLike {
  status?: string;
  error?: string;
  started_at?: number;
  finished_at?: number;
  steps?: Array<{ status?: string; detail?: string; index?: number }>;
}

function settingsPath(dataRoot: string): string {
  return path.join(dataRoot, 'rpa', 'notify-settings.json');
}

function readFileJson(file: string): Record<string, unknown> {
  try {
    const j = JSON.parse(readFileSync(file, 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? (j as Record<string, unknown>) : {};
  } catch {
    return {}; // 没建过/损坏 → 当没设置（默认关·零骚扰）
  }
}

/** 读某工作区的通知设置（文件级缓存不做：读写频率极低）。 */
export function loadNotifySettings(dataRoot: string, workspaceKey: string): RpaNotifySettings {
  const raw = readFileJson(settingsPath(dataRoot))[workspaceKey || '_'];
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_NOTIFY_SETTINGS };
  const s = raw as Partial<RpaNotifySettings>;
  return {
    enabled: !!s.enabled,
    channel: typeof s.channel === 'string' && (NOTIFY_CHANNELS as readonly string[]).includes(s.channel) ? s.channel : '',
    onSuccess: !!s.onSuccess,
  };
}

/** 写某工作区的通知设置（原子性要求低·低频小 JSON·直接覆写）。 */
export function saveNotifySettings(dataRoot: string, workspaceKey: string, s: RpaNotifySettings): void {
  const file = settingsPath(dataRoot);
  const all = readFileJson(file);
  all[workspaceKey || '_'] = {
    enabled: !!s.enabled,
    channel: (NOTIFY_CHANNELS as readonly string[]).includes(s.channel) ? s.channel : '',
    onSuccess: !!s.onSuccess,
  };
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(all, null, 2), 'utf8');
}

/** 该不该发：失败必发（stopped / timeout 也当失败口径——跑一半被停、或长时间无进展被中断，都值得知道）；成功只在勾选时发。 */
export function shouldNotifyRpaRun(s: RpaNotifySettings, status: string | undefined): boolean {
  if (!s.enabled || !s.channel) return false;
  const st = status || '';
  // T130：timeout 是新的终态（连续无进展被中断）。漏了它就会掉到最后 return false ＝ 超时反而不通知，比原先还差。
  if (st === 'failed' || st === 'stopped' || st === 'timeout') return true;
  if (st === 'succeeded') return !!s.onSuccess;
  return false; // paused 等中间态绝不发（等人回来接着点，发通知反而是骚扰）
}

function fmtMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}秒`;
  const m = Math.floor(ms / 60_000);
  const sec = Math.round((ms % 60_000) / 1000);
  return `${m}分${sec}秒`;
}

/** 一句中文通知文本：流程名·成/败·步数·耗时·失败在第几步+原因摘要。 */
export function buildRpaNotifyText(flowName: string, run: NotifyRunLike): string {
  const steps = run.steps || [];
  const ok = run.status === 'succeeded';
  const started = typeof run.started_at === 'number' ? run.started_at : Date.now();
  const dur = fmtMs((typeof run.finished_at === 'number' ? run.finished_at : Date.now()) - started);
  // T130：timeout 单列一句「长时间无进展被中断」——播报成「运行失败」是误导（它没失败，是被看门狗中断的）。
  const endText = ok ? '运行成功'
    : run.status === 'stopped' ? '被手动停止'
      : run.status === 'timeout' ? '长时间无进展被中断' : '运行失败';
  const head = `【RPA】流程「${flowName || '未命名'}」${endText}`;
  const bits = [`${steps.length} 步`];
  if (!ok) {
    // 失败在第几步：找第一枚 failed 步（引擎按执行顺序记账）；整条没跑起来（如引擎报错）就没有步。
    const fi = steps.findIndex((st) => st?.status === 'failed');
    if (fi >= 0) {
      const n = typeof steps[fi].index === 'number' ? (steps[fi].index as number) + 1 : fi + 1;
      const reason = String(steps[fi].detail || run.error || '').trim().slice(0, 60);
      bits.push(`失败在第 ${n} 步${reason ? `（${reason}）` : ''}`);
    } else if (run.error) {
      bits.push(`原因：${String(run.error).trim().slice(0, 60)}`);
    }
  }
  bits.push(`耗时 ${dur}`);
  return `${head}：${bits.join(' · ')}`;
}

/** 通知结果（回执里如实带上——绝不影响运行本身的成败；发送失败只记日志）。 */
export interface RpaNotifyOutcome { sent: boolean; text: string; error?: string }

/**
 * run 收尾通知（**保证绝不抛**）：设置没开/不该发 → {sent:false}；该发 → 调注入的投递器，
 * 成败如实返回。投递器抛异常也吞成 {sent:false, error}——通知绝不连累运行结果。
 */
export async function maybeNotifyRpaRun(
  s: RpaNotifySettings,
  deliver: RpaDeliver | undefined,
  flowName: string,
  run: NotifyRunLike,
  username: string,
  profileDir?: string,
): Promise<RpaNotifyOutcome> {
  const text = buildRpaNotifyText(flowName, run);
  if (!shouldNotifyRpaRun(s, run.status) || !deliver) return { sent: false, text };
  try {
    const r = await deliver(s.channel, username, text, undefined, profileDir, { kind: 'notify', jobName: flowName });
    return r.ok ? { sent: true, text } : { sent: false, text, error: r.error || '发送失败' };
  } catch (e) {
    return { sent: false, text, error: (e as Error).message };
  }
}

/** 通知设置文件是否已存在（测试里用来清理）。 */
export function notifySettingsExist(dataRoot: string): boolean {
  return existsSync(settingsPath(dataRoot));
}
