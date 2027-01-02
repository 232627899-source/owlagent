import fs from 'node:fs';
import path from 'node:path';
import { closePlanSnapshot } from './plan-closure.js';
import type { ChatJob } from './jobs.js'; // 仅类型（编译期擦除·无运行时环）

/**
 * 对话作业「盘上记录」解析与恢复族（T115·2026-09-05 从 chat/jobs.ts 拆出）。
 *
 * 一份 <作业 id>.ndjson 长这样：首行是「作业头」(__meta__：归属/对话/模型等非敏感元信息)，可选的第二行 __lead__ 只供历史恢复。后续每行是一条
 * 「发给前端的事件 JSON」。这里只做**纯解析**（不碰磁盘、不抛异常）：把行数组还原成「归属 + 事件流 +
 * 是否已送达 + 被打断该补哪几行收尾」，供两个调用方共用同一把尺：
 *   · 启动时的整目录恢复（restorePersistedJobs）；
 *   · 内存被 TTL 释放后按 id 的**懒恢复**（restoreOne）——「刷新晚了结果就没了」的洞靠它堵死。
 */

/** 盘上「已送达」标记行（T115）：只落盘、**绝不进 job.lines**——恢复时被过滤掉，绝不重放给前端。 */
export const ACK_MARK_LINE = JSON.stringify({ __ack__: 1 });

/** 作业头里的非敏感元信息（与 persistInit 写的一一对应）。 */
export interface PersistedJobMeta {
  id: string;
  username: string;
  workspaceKey: string;
  profileDir: string;
  convId: string;
  model: string;
  assistantAt?: number;
  replyModel?: ChatJob['restoredReplyModel'];
}

export interface ParsedPersistedJob {
  meta: PersistedJobMeta;
  leadUser?: ChatJob['leadUser'];
  /** 事件流（已滤掉 __ack__ 标记行）。 */
  lines: string[];
  /** 用户那端是否已经收到过这轮的 end（＝结果真送达了）。 */
  acked: boolean;
  /**
   * 被重启打断（事件流里没有 end）时要补的收尾行：计划落定终态（若有）+ 一句诚实说明 + end。
   * 空数组＝当时本就完整收尾过，什么都不用补。调用方负责把它同时追加到内存与盘上。
   */
  tail: string[];
}

const DAY_MS = 24 * 60 * 60 * 1000;
const EXPIRED_UNREAD_MS = 7 * DAY_MS;
const BROKEN_EVENT = JSON.stringify({ type: 'status', text: '部分记录未写完，正在恢复其余内容…' });

/**
 * 解析一份作业记录的行数组。
 * 返回 null＝坏文件/没有合法作业头（调用方按既有口径就地清掉或直接放弃）。绝不抛。
 */
export function parsePersistedRows(rows: string[], now: number): ParsedPersistedJob | null {
  try {
    if (!rows.length) return null;
    const meta = (JSON.parse(rows[0]) as { __meta__?: Record<string, unknown> }).__meta__;
    if (!meta || typeof meta.id !== 'string' || typeof meta.username !== 'string') return null;
    const m = meta as {
      id: string;
      username: string;
      workspaceKey?: unknown;
      profileDir?: unknown;
      convId?: unknown;
      model?: unknown;
      assistantAt?: unknown;
    };
    const lines: string[] = [];
    let acked = false;
    let hasEnd = false;
    let replyModel: ChatJob['restoredReplyModel'];
    let leadUser: ChatJob['leadUser'];
    for (let i = 1; i < rows.length; i++) {
      const raw = rows[i].trim();
      if (!raw) continue;
      let ev: Record<string, unknown> | undefined;
      try { ev = JSON.parse(raw); } catch { /* 断电可能只写完一部分 */ }
      if (i === 1 && ev && '__lead__' in ev && Object.keys(ev).length === 1) {
        const user = ev.__lead__ as { id?: unknown; content?: unknown; at?: unknown } | null;
        if (typeof user?.content === 'string' && user.content.trim() &&
            typeof user.at === 'number' && Number.isFinite(user.at) && user.at >= 0) {
          leadUser = {
            role: 'user',
            id: typeof user.id === 'string' && user.id.length <= 256 ? user.id : undefined,
            content: user.content,
            at: user.at,
          };
        }
        continue;
      }
      if (ev?.__ack__ === 1 && Object.keys(ev).length === 1) {
        if (hasEnd) acked = true;
        continue;
      }
      if (hasEnd) continue;
      // 损坏的一行也占一个序号。原样重放会使客户端永远重连到同一行，直接删掉又会跳过下一帧。
      if (!ev || typeof ev.type !== 'string') {
        lines.push(BROKEN_EVENT);
        continue;
      }
      if (ev.type !== 'end') {
        lines.push(raw);
        continue;
      }
      hasEnd = true;
      const model = ev.replyModel as Partial<NonNullable<typeof replyModel>> | undefined;
      if (typeof model?.model === 'string' && typeof model.provider === 'string') {
        replyModel = { provider: model.provider, model: model.model, ...(model.fallback === true ? { fallback: true } : {}) };
      }
      lines.push(JSON.stringify({ type: 'end', replyModel }));
    }
    const tail: string[] = [];
    if (!hasEnd) {
      // 被重启打断、没有 end → 补诚实收尾 + end，让前端把"已生成部分"完整呈现、并知道该怎么继续。
      // 指路「回复继续」而不是「重发整个要求」：已生成的部分都在对话上下文里，说继续即可接着做完（少打一遍字）。
      // 黑盒 OA-20260819-01：重启打断的作业若挂过计划，末步会永远 doing 转圈——补 end 前先把计划落定终态
      //   （仍 doing/pending 的一律 unchecked「未完成·需核对」+ 落 ended_at，与在线收尾同一口径）。
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].includes('"coding_plan"')) continue;
        try {
          const pev = JSON.parse(lines[i]) as Record<string, unknown>;
          const closed = pev.type === 'coding_plan' ? closePlanSnapshot(pev, now / 1000) : null;
          if (closed) tail.push(JSON.stringify(closed));
        } catch {
          /* 坏行当没有 */
        }
        break; // 只看最后一条计划快照
      }
      tail.push(
        JSON.stringify({
          type: 'delta',
          text: '\n\n（说明：刚才这条生成因程序重启被中断了，上面是已经生成好的部分。直接回复「继续」我就接着把它做完，不必重发整个要求。）',
        }),
      );
      tail.push(JSON.stringify({ type: 'end' }));
    }
    return {
      meta: {
        id: m.id,
        username: m.username,
        workspaceKey: (typeof m.workspaceKey === 'string' && m.workspaceKey) || m.username,
        profileDir: (typeof m.profileDir === 'string' && m.profileDir) || 'default',
        convId: typeof m.convId === 'string' ? m.convId : '',
        model: typeof m.model === 'string' ? m.model : '(未知)',
        assistantAt: typeof m.assistantAt === 'number' && Number.isFinite(m.assistantAt) && m.assistantAt > 0 ? m.assistantAt : undefined,
        replyModel,
      },
      ...(leadUser ? { leadUser } : {}),
      lines,
      acked,
      tail,
    };
  } catch {
    return null; // 坏文件：调用方决定是清掉还是放弃
  }
}

/**
 * 把解析好的盘上记录变成内存里的作业对象；被打断的那些顺手把收尾行补回盘上（内存与盘口径一致）。
 * 恢复进来的一律按「已收尾」对待——子进程早随上次进程消亡，不可能再续流。
 */
function materialize(parsed: ParsedPersistedJob, file: string): ChatJob {
  const lines = [...parsed.lines];
  if (parsed.tail.length) {
    lines.push(...parsed.tail);
    try {
      fs.appendFileSync(file, '\n' + parsed.tail.join('\n') + '\n');
    } catch {
      /* 补写失败不影响内存里这份已补好的 */
    }
  }
  return {
    id: parsed.meta.id,
    username: parsed.meta.username,
    workspaceKey: parsed.meta.workspaceKey,
    profileDir: parsed.meta.profileDir,
    convId: parsed.meta.convId,
    model: parsed.meta.model,
    assistantAt: parsed.meta.assistantAt,
    leadUser: parsed.leadUser,
    convTitle: parsed.leadUser?.content.trim().slice(0, 24) || undefined,
    restoredReplyModel: parsed.meta.replyModel,
    lines,
    done: true,
    subs: new Set(),
    finishedAt: Date.now(),
    ackedEnd: parsed.acked,
  };
}

/** 按文件路径恢复单个作业（内存未命中时的懒恢复）。文件不在/坏了→null，绝不抛。 */
export function restoreJobFromFile(file: string): ChatJob | null {
  try {
    if (!fs.existsSync(file)) return null;
    const parsed = parsePersistedRows(fs.readFileSync(file, 'utf8').split('\n').filter(Boolean), Date.now());
    return parsed ? materialize(parsed, file) : null;
  } catch {
    return null;
  }
}

/**
 * 启动时整目录恢复：新的优先、过期就地清、坏文件就地清；恢复进内存的封顶 maxJobs（内存有界），
 * 超出的**只登记元信息**（indexed）——listForUser 仍列得出、subscribe 仍能懒恢复，结果一个不丢。
 * 保留期分档（T115）：已送达（用户那端收到过 end）1 天照旧；**没人接走的留 7 天**——
 * 绝不因为「晚刷新了几分钟 / 关机过了一夜」就把用户的成品清掉。
 */
function quarantinePersistedFile(file: string): void {
  try {
    fs.renameSync(file, `${file}.corrupt-${Date.now()}`);
  } catch {
    // 隔离失败也保留原文件，不删除唯一副本。
  }
}

export function scanPersistedDir(
  dir: string,
  maxJobs: number,
  reconcile: (job: ChatJob) => boolean = () => true,
): { jobs: ChatJob[]; indexed: PersistedJobMeta[]; interrupted: number } {
  const out: { jobs: ChatJob[]; indexed: PersistedJobMeta[]; interrupted: number } = { jobs: [], indexed: [], interrupted: 0 };
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((f) => f.endsWith('.ndjson'));
  } catch {
    return out;
  }
  const entries = names
    .map((f) => {
      try {
        const p = path.join(dir, f);
        return { p, mtime: fs.statSync(p).mtimeMs };
      } catch {
        return null;
      }
    })
    .filter((x): x is { p: string; mtime: number } => !!x)
    .sort((a, b) => b.mtime - a.mtime); // 新的优先恢复
  for (const { p, mtime } of entries) {
    let text: string;
    try {
      text = fs.readFileSync(p, 'utf8');
    } catch {
      continue; // 读不动就下次再说，绝不拖垮启动
    }
    const parsed = parsePersistedRows(text.split('\n').filter(Boolean), Date.now());
    if (!parsed) {
      quarantinePersistedFile(p);
      continue;
    }
    const job = materialize(parsed, p);
    if (!reconcile(job)) {
      out.indexed.push(parsed.meta);
      continue;
    }
    if (Date.now() - mtime > (parsed.acked ? DAY_MS : EXPIRED_UNREAD_MS)) {
      try {
        fs.unlinkSync(p);
      } catch {
        /* 清不掉就算了 */
      }
      continue;
    }
    if (out.jobs.length >= maxJobs) {
      out.indexed.push(parsed.meta);
      continue;
    }
    out.jobs.push(job);
    if (parsed.tail.length) out.interrupted += 1;
  }
  return out;
}

/**
 * 运行期清理盘上留档（2026-10-18 审查 P1-5）：启动时 scanPersistedDir 会用「已送达 1 天 / 没人接走 7 天」清理，
 * 但 24/7 常驻进程里**再也没有第二次扫描**——关页/断网留下的作业只进 persistedIndex、永不出盘也不出内存。
 * 这里用同一把尺（同一份 mtime 判据、同一条坏文件就地清规则），只做清理、不恢复进内存；每小时巡一次。
 * 返回被清掉的作业 id（调用方据此从 persistedIndex 里撤掉，listForUser 绝不列出捞不回来的作业）。
 */
export function sweepPersistedDir(
  dir: string, now = Date.now(), reconcile: (job: ChatJob) => boolean = () => true,
  protectedJob?: (id: string) => boolean,
): { removed: string[] } {
  const removed: string[] = [];
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((f) => f.endsWith('.ndjson'));
  } catch {
    return { removed };
  }
  for (const f of names) {
    const full = path.join(dir, f);
    const id = f.slice(0, -'.ndjson'.length);
    try {
      if (protectedJob?.(id)) continue;
      const { mtimeMs: mtime, size } = fs.statSync(full);
      // 两档都还没到期的大任务无需每小时整份读入解析。启动和按需恢复仍会核对内容。
      if (now - mtime <= DAY_MS && size > 64 * 1024) continue;
      let text = '';
      try {
        text = fs.readFileSync(full, 'utf8');
      } catch {
        continue; // 读不动就下次再说（与启动扫描同口径）
      }
      const parsed = parsePersistedRows(text.split('\n').filter(Boolean), now);
      if (!parsed) {
        quarantinePersistedFile(full);
        continue;
      }
      const expired = now - mtime > (parsed.acked ? DAY_MS : EXPIRED_UNREAD_MS);
      if (!expired || !reconcile(materialize(parsed, full))) continue;
      fs.unlinkSync(full);
      removed.push(id);
    } catch {
      /* 单个文件清不掉不拖垮整轮（下次再试） */
    }
  }
  return { removed };
}

/**
 * 每小时清一次盘上留档（2026-10-18 审查 P1-5；判据与启动扫描同一把尺，实现在上面 sweepPersistedDir）。
 * 返回定时器句柄（调用方一般不持有：定时器已 unref，进程退出不被它吊住）。
 */
export function startPersistedSweep(
  dir: string,
  onRemoved: (ids: string[]) => void,
  opts: { everyMs?: number; protectedJob?: (id: string) => boolean; onError?: (e: Error) => void; reconcile?: (job: ChatJob) => boolean } = {},
): NodeJS.Timeout {
  const timer = setInterval(() => {
    try {
      const { removed } = sweepPersistedDir(dir, Date.now(), opts.reconcile, opts.protectedJob);
      if (removed.length) onRemoved(removed);
    } catch (e) {
      opts.onError?.(e as Error);
    }
  }, opts.everyMs ?? 60 * 60_000);
  timer.unref?.();
  return timer;
}