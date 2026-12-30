/**
 * 定时任务「过程回看」（2026-09-15 优化盘点第二批）：每次运行把 AI 干活的过程——状态行、调了哪些工具、工具结果摘要、
 * 出错与自动重跑——落一份**有界**的仅追加日志，面板里按运行记录只读回看。此前运行记录只剩一段 ≤500 字摘要：
 * 到点跑坏了、只回了一句反问、或者产出不对劲，都无从查起（对话面早有「会话日志」，定时任务这一面一直是空白）。
 *
 * 记录形状与对话面会话日志同一套（{ts,seq,kind,source,data}·JournalView 原样能渲染·截断口径照抄那边），多两道闸：
 *  ① 所有文本先过 core/logger 的 redact——密钥形态一律打码（「密钥不落文件」红线：无人值守跑的工具参数里
 *     可能带着到点现取的凭据，宁可多抹、不漏抹）；
 *  ② 单次运行有体量上限，超了不再往里写、收尾时如实补一条「后面还有 N 条没记下」——绝不无界涨，也绝不装作记全了。
 * 只收给人看的过程五类：status / tool / tool_result / error / coding_plan（步骤计划快照）。正文、思考过程、产物字节一概不收
 * （正文在运行摘要与投递里，产物在媒体库；再存一份只会把磁盘吃满）。写盘失败绝不连累任务本身。
 */
import fs from 'node:fs';
import path from 'node:path';
import { redact } from '../core/logger.js';
import { hexSafeSeg } from '../core/strbits.js';

const TEXT_MAX = 300; // 状态行（与对话面会话日志同口径）
const ARGS_MAX = 2000; // 工具参数（同上）
const SUMMARY_MAX = 2000; // 工具结果摘要（同上）
const ERROR_MAX = 500; // 出错原话（与运行记录的 error 字段同口径）
const NAME_MAX = 120;
const PLAN_TEXT_MAX = 80; // 计划里每一步的那句话
const PLAN_STATUS_MAX = 20; // 步骤状态词（done/doing/pending/failed/skip/unchecked）
const PLAN_STEPS_MAX = 20; // 一份快照最多记 20 步；余下如实记「还有 N 步没记下」（一次运行会报几十份快照，得给收尾留住位置）
/** 单次运行过程日志的体量上限（约 512KB，够上百次工具往返）；超了收尾如实记「没记下几条」。 */
export const RUN_STEPS_MAX_BYTES = 512 * 1024;

export interface RunStep {
  ts: number;
  seq: number;
  kind: string;
  source: string;
  data: Record<string, unknown>;
}
type StepBody = Pick<RunStep, 'kind' | 'source' | 'data'>;

/** 先整段脱敏、再截断：先截再抹会把一个密钥拦腰切开，剩下半截认不出形态、原样漏进文件。 */
const clip = (v: unknown, n: number): string => redact(String(v ?? '')).slice(0, n);

/** 一条引擎原始事件行 → 值得回看的过程记录；不是那五类（或不是 JSON）返回 null。纯函数。 */
export function stepOf(rawLine: string): StepBody | null {
  let ev: Record<string, unknown>;
  try {
    ev = JSON.parse(rawLine) as Record<string, unknown>;
  } catch {
    return null;
  }
  const t = String(ev.type || '');
  if (t === 'status') return { kind: 'process', source: '过程', data: { text: clip(ev.text, TEXT_MAX) } };
  if (t === 'tool') return { kind: 'tool_call', source: '工具调用', data: { name: clip(ev.name, NAME_MAX), args: clip(ev.args, ARGS_MAX) } };
  if (t === 'tool_result') return { kind: 'tool_result', source: '工具结果', data: { name: clip(ev.name, NAME_MAX), summary: clip(ev.summary, SUMMARY_MAX) } };
  if (t === 'error') return { kind: 'error', source: '出错', data: { text: clip(ev.error, ERROR_MAX), transient: ev.transient === true } };
  // 三面清单 event-coding_plan 的判据看的是 ev.type 的字面比较：这一行别顺手改写成上面的 t，会让「这一面接没接这个事件」的判据落空。
  if (ev.type === 'coding_plan' && Array.isArray(ev.steps)) {
    // ★步骤计划（2026-09-16）：AI 干多步活时每推进一步就报一份计划快照，这里逐份落盘——回看时看得出它当时打算怎么做、做到哪一步、
    //   哪一步栽了。此前这一面只看得到「调了哪些工具」，任务跑歪了也说不清是计划本身不对还是某一步没干成。
    //   只取「那句话 + 状态」两个字段：set_at / note / doing_since 这些给实时卡片用的字段一概不落（过程日志要的是读得下去）。
    //   记号不在这儿定：状态词原样存，图标由前端 utils/chatfmt 的 stepIcon 统一给（与对话面任务工作台同一份真源，日后加状态只改那一处）。
    const all = ev.steps as unknown[];
    const steps = all.slice(0, PLAN_STEPS_MAX).map((s) => {
      const o = (s && typeof s === 'object' ? s : {}) as { text?: unknown; status?: unknown };
      return { text: clip(o.text, PLAN_TEXT_MAX), status: clip(o.status, PLAN_STATUS_MAX) || 'pending' };
    }).filter((s) => s.text);
    if (!steps.length) return null; // 空计划不落
    const done = all.filter((s) => (s as { status?: unknown })?.status === 'done').length;
    return { kind: 'plan', source: '步骤计划', data: { done, total: all.length, steps, dropped: all.length - steps.length } };
  }
  return null;
}

/** 路径段编码：唯一真源在 core/strbits.ts 的 hexSafeSeg（与引擎私有工作区同一把尺；已落盘的过程日志路径逐字节不变）。 */
const seg = hexSafeSeg;

/** 这次运行的过程日志文件：<数据根>/job-runs/<工作区键>/<任务 id>/<运行时刻>.ndjson。 */
export function runStepsFile(appDataRoot: string, workspaceKey: string, jobId: string, at: number): string {
  return path.join(appDataRoot, 'job-runs', seg(workspaceKey), seg(jobId), `${Math.trunc(Number(at) || 0)}.ndjson`);
}

/** 一次运行的过程写入器（执行器持有·收尾必 close）。 */
export class RunStepsWriter {
  private seq = 0;
  private bytes = 0;
  private dropped = 0;
  private closed = false;

  constructor(readonly file: string) {}

  /** 引擎原始事件行直接喂进来：是过程五类就记一条，其余忽略。 */
  feed(rawLine: string): void {
    const s = stepOf(rawLine);
    if (s) this.append(s, false);
  }

  /** 执行器自己的节点（第几轮开跑、这一轮成败、几秒后自动重跑）。字符串值同样先脱敏再截断。 */
  note(kind: string, source: string, data: Record<string, unknown>): void {
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(data)) clean[k] = typeof v === 'string' ? clip(v, ERROR_MAX) : v;
    this.append({ kind, source, data: clean }, false);
  }

  /** 收尾：超过上限没记下的如实补一条（这一条不受上限约束——「没记全」本身必须留得下）。幂等。 */
  close(): void {
    if (this.closed) return;
    if (this.dropped > 0) {
      this.append({
        kind: 'truncated',
        source: '已截断',
        data: { text: `这次运行的过程超过 ${Math.round(RUN_STEPS_MAX_BYTES / 1024)}KB 上限，后面还有 ${this.dropped} 条没记下`, dropped: this.dropped },
      }, true);
    }
    this.closed = true;
  }

  private append(body: StepBody, force: boolean): void {
    if (this.closed) return;
    const line = JSON.stringify({ ts: Date.now(), seq: this.seq + 1, ...body }) + '\n';
    const len = Buffer.byteLength(line);
    if (!force && this.bytes + len > RUN_STEPS_MAX_BYTES) {
      this.dropped += 1;
      return;
    }
    try {
      if (this.seq === 0) fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.appendFileSync(this.file, line);
      this.seq += 1;
      this.bytes += len;
    } catch {
      /* 过程日志写失败绝不连累任务本身 */
    }
  }
}

/** 读回一次运行的过程；没有这份日志返回 null（这一版之前的运行、或那次根本没跑起来）。半行（写到一半断电）跳过、其余照读。 */
export function readRunSteps(appDataRoot: string, workspaceKey: string, jobId: string, at: number): RunStep[] | null {
  let raw: string;
  try {
    raw = fs.readFileSync(runStepsFile(appDataRoot, workspaceKey, jobId, at), 'utf-8');
  } catch {
    return null;
  }
  const out: RunStep[] = [];
  for (const l of raw.split('\n')) {
    if (!l) continue;
    try {
      out.push(JSON.parse(l) as RunStep);
    } catch {
      /* 坏行跳过 */
    }
  }
  return out;
}

/** 删掉一次运行的过程日志；at 缺省＝这个任务的全部过程（彻底清掉归档任务时用）。不存在不报错、失败不抛。 */
export function removeRunSteps(appDataRoot: string, workspaceKey: string, jobId: string, at?: number): void {
  try {
    const file = runStepsFile(appDataRoot, workspaceKey, jobId, at ?? 0);
    fs.rmSync(at === undefined ? path.dirname(file) : file, { recursive: true, force: true });
  } catch {
    /* 清理失败不影响主流程 */
  }
}
