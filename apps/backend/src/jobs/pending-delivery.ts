import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { readJsonSafe, writeJsonAtomic } from '../core/safe-store.js';
import { newId } from '../core/strbits.js';
import { createLogger } from '../core/logger.js';
import type { PendingProductRef } from '../channels/channel-products.js';
import { readReferenceJson, referenceArray, referenceObject, referenceUrl } from '../cleanup/reference-store.js';

const log = createLogger('pending-delivery');

interface DeliveryScope {
  workspaceKey: string;
  platform: string;
}

const deliveryScopeContext = new AsyncLocalStorage<DeliveryScope>();
const attachedDeliveryScope = Symbol('pending-delivery-scope');
type ScopedRefs<T extends { hash?: string } = PendingProductRef> = T[] & { [attachedDeliveryScope]?: DeliveryScope };

/** 旧网关的产物发送回调也能继承本轮工作区与平台；回调里的旧单参 markDelivered 因而仍写入新作用域键。 */
export function runWithDeliveryScope<T>(workspaceKey: string, platform: string, fn: () => T): T {
  return deliveryScopeContext.run({ workspaceKey, platform }, fn);
}

/** 每条网关消息自己的 async 链入口使用：让 await 之后仍走旧单参 API 的直发路径继承同一作用域。 */
export function enterDeliveryScope(workspaceKey: string, platform: string): void {
  deliveryScopeContext.enterWith({ workspaceKey, platform });
}

function explicitDeliveryScope(workspaceKey?: string, platform?: string): DeliveryScope | undefined {
  if (workspaceKey && platform) return { workspaceKey, platform };
  if (workspaceKey === undefined && platform === undefined) return deliveryScopeContext.getStore();
  return undefined;
}

function deliveredRecordKey(scope: DeliveryScope, hash: string): string {
  return `v2:${JSON.stringify([scope.workspaceKey, scope.platform, hash])}`;
}

function deliveredRecordHash(key: string): string | undefined {
  if (!key.startsWith('v2:')) return undefined;
  try {
    const tuple = JSON.parse(key.slice(3)) as unknown;
    return Array.isArray(tuple) && tuple.length === 3 && tuple.every((v) => typeof v === 'string') ? tuple[2] : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 待补发队列（用户每日早报"稳投"）：定时任务到点跑完、要把产出推回触发通道时，若该通道的"主动推送窗口"
 * 恰好关闭（个人微信 ~70min、企微 ~24h），就把产出**排进队列**；待用户下次在该通道里跟机器人说话（窗口随之打开）时，
 * 由对应网关**用那条新消息的会话凭据补发**——绝不丢产出、也不谎称已发。
 *
 * 按「用户::平台」隔离；每队列 capped；**持久化**（产出 8 点生成、用户可能 9 点才说话，重启也不能丢）。
 *
 * ★T141「先发后删」（2026-09-05）：队列不再「取出即清空」——网关逐条 peek → 真发出去了才 ack；发失败 fail
 * （attempts+1、原位保留、下轮重来）。过期 / 超次数 / 超上限 / 被同名折叠 / 被面板清除的件**一律进归档**
 * （`archived` 子树，含正文全文与产物引用），**永不真删**：用户回一句「补发」就能把原文全量取回，面板也能查看/重新补发。
 * 一句话口径：**过期只改变「是否自动刷屏」，绝不改变「原文是否还在」。**
 */
export type PendingKind = 'brief' | 'notify' | 'file' | 'text';

export interface PendingItem {
  /** 待补发的正文（产出全文）。 */
  text: string;
  /** 来源任务名（补发时可带一句"【任务名】"前缀，让用户知道是哪条定时任务的产出）。 */
  name?: string;
  /** 随文本一起补发的**产物引用**（海报/文档/音视频…）：只存已入媒体库的同源 URL（不落 b64 进 JSON），补发时反解回字节再上传。 */
  files?: PendingProductRef[];
  /** 入队时刻（毫秒）。 */
  at: number;
  /** 稳定 id（新件＝newId）。旧盘老件没有这个字段——读出时按 `h:<内容哈希>` 现算一个兼容 id，绝不改盘、绝不丢件。 */
  id?: string;
  /** 件类型：决定默认 TTL 与合并话术。缺省按 'brief' 处理（与旧件同档·最宽松）。 */
  kind?: PendingKind;
  /** 过期时刻（毫秒）：到点后不再自动推原文，改并进一句合并提示并归档；**原文永远留在归档**、回「补发」即可取回。 */
  expiresAt?: number;
  /** 已尝试发送次数（fail 累加；成功 ack 即出队）。 */
  attempts?: number;
  /** 最近一次失败原因（人话·截 200 字）。 */
  lastError?: string;
  /** 来源任务 id：归档/折叠时据此往该 job 补记一条运行历史笔记（noteRun，不计运行次数）。 */
  jobId?: string;
  /** 正文溢出文件名（>MAX_TEXT 时全文落 blob，字一个不丢）。 */
  textFile?: string;
  /** ★T147 去重键（断线兜底＝内容哈希；系统告警＝告警键+指纹·2026-09-24）：只与**队列内现存件**比对，命中即跳过重复入队；旧件无此字段＝不参与去重。 */
  dedupKey?: string;
}

/** 归档件（过期/超次数/超上限/被折叠/被面板清除）：原文与产物引用全在，可查可重发，**无时间 TTL**。 */
export interface PendingArchivedItem extends PendingItem {
  username?: string;
  platform?: string;
  reason?: string;
  archivedAt?: number;
  /** 补发正文已确认送达、但产物可能仍待重试的时刻；重试时不得重复发正文。 */
  recallTextDeliveredAt?: number;
  /** 补发正文与全部产物确认送达的时刻（条目仍**保留**，只打个标，免得一直重复推同一条）。 */
  recalledAt?: number;
  /**
   * 是否已经跟用户交代过「这条没直接发给你、原文在归档里」。
   * 放久了 / 连败放弃 / 队列排满被挪走 这三类**必须交代**（含启动期一次性归档的那批）——用户下次一开口就收一句
   * 合并提示；折叠件（摘要已随最新那份发出去了）与用户自己清除的件不用再交代。
   */
  announced?: boolean;
}

interface PendingFile {
  queues: Record<string, PendingItem[]>;
  /** 已送达产物（v2:[workspaceKey,platform,hash] → 送达时刻 ms）：只在同工作区、同平台去重。
   *  旧裸哈希记录没有可信属主，保留兼容查询但绝不用于阻止新作用域交付。 */
  delivered?: Record<string, number>;
  /** ★T141 归档：过期/超次数/超上限/被折叠/被清除的件全在这里（原文一个字不少），只按条数上限淘汰最旧。 */
  archived?: PendingArchivedItem[];
}

/** 单队列上限（防长期没说话堆积）。T141：5→50 且可配；**超限的旧件不丢**——先归档再挤出。 */
const MAX_PER_QUEUE = Math.max(1, Number(process.env.OWLAGENT_PENDING_MAX) || 50);
/** JSON 内联正文上限；超出部分落 blob 文件（textFile），**字一个不丢**（此前是硬截断＝丢字）。 */
const MAX_TEXT = 8000;
/** 归档条数上限（无时间 TTL·只按条数淘汰最旧，淘汰前 log.warn 报出是谁）。 */
const MAX_ARCHIVE = Math.max(50, Number(process.env.OWLAGENT_PENDING_ARCHIVE_MAX) || 500);
/** 连续失败多少次后改「合并提示 + 归档原文」；**设 0 ＝ 永不放弃**（可完全回退成老行为）。 */
const MAX_ATTEMPTS = Math.max(0, Number(process.env.OWLAGENT_PENDING_MAX_ATTEMPTS ?? 5));
/** 各类默认 TTL（小时）：只决定「是否自动推原文」，绝不决定「原文是否还在」。全部可配、只放宽不收紧。 */
const TTL_H: Record<PendingKind, number> = {
  brief: Number(process.env.OWLAGENT_PENDING_TTL_BRIEF) || 72,
  notify: Number(process.env.OWLAGENT_PENDING_TTL_NOTIFY) || 168,
  file: Number(process.env.OWLAGENT_PENDING_TTL_FILE) || 720,
  text: Number(process.env.OWLAGENT_PENDING_TTL_TEXT) || 168,
};
/** 已送达记忆窗口（覆盖同日/次日重复补发，又不挡两天后合理的再次排队投递）。 */
const DELIVER_TTL_MS = 48 * 3600_000;
const MAX_DELIVERED = 500;

/** 排队件的来历（定时任务执行器 / RPA 通知等投递器透传给 enqueue）：决定 TTL 档、同名折叠判据与归档回写的目标任务。 */
export interface PendingDeliverMeta {
  kind?: PendingKind;
  jobId?: string;
  jobName?: string;
}

/** 同任务名折叠是否开启（默认开；`OWLAGENT_PENDING_COLLAPSE_SAME_JOB=0` 关＝老行为·旧份也各推一份全文）。 */
export function collapseSameJobEnabled(): boolean {
  return process.env.OWLAGENT_PENDING_COLLAPSE_SAME_JOB !== '0';
}

/** 稳定 id：新件用 newId；旧盘件（无 id）按「入队时刻 + 正文前 200 字」现算一个兼容 id（同一条件恒等）。 */
export function pendingItemId(it: PendingItem): string {
  if (it.id) return it.id;
  return 'h:' + createHash('sha256').update(`${it.at}\u0000${(it.text || '').slice(0, 200)}`).digest('hex').slice(0, 16);
}

/** 北京时间「M 月 D 日」。 */
function cstMonthDay(at: number): string {
  const d = new Date(at + 8 * 3600_000);
  return `${d.getUTCMonth() + 1} 月 ${d.getUTCDate()} 日`;
}

/** 迟到标注：`M 月 D 日到点·迟到 N 天`（不足 1 天报小时、不足 1 小时只报到点日期）。绝不假装准时。 */
export function latePrefix(at: number, now: number): string {
  const md = cstMonthDay(at);
  const diff = Math.max(0, now - at);
  const days = Math.floor(diff / 86400_000);
  if (days >= 1) return `${md}到点·迟到 ${days} 天`;
  const hours = Math.floor(diff / 3600_000);
  if (hours >= 1) return `${md}到点·迟到 ${hours} 小时`;
  return `${md}到点`;
}

/** 归档原因 → 一句人话（如实说清为什么没直接发，绝不含糊）。 */
const ARCHIVE_REASON_TEXT: Record<string, string> = {
  expired: '放久了',
  'max-attempts': '多次没发成',
  'queue-overflow': '队列排满被挪走',
};

/**
 * 没直接发出去的归档件 → 一句合并提示：**逐条列出日期 + 任务名 + 为什么**（最多 5 条，其余报「等共 N 条」），
 * 让用户看得见是哪几份、为什么没来，而不是只报个数、更不是悄悄没了。
 * 原文一条没删、全在归档里，回「补发」/「全部补发」即可取回。
 */
export function buildExpiredNotice(items: Array<PendingItem & { reason?: string }>): string {
  const list = items.slice().sort((a, b) => a.at - b.at);
  const lines = list.slice(0, 5).map((it) => {
    const why = ARCHIVE_REASON_TEXT[it.reason || ''];
    return `· ${cstMonthDay(it.at)}「${it.name || '定时产出'}」${why ? `（${why}）` : ''}`;
  });
  const more = list.length > 5 ? `\n· …等共 ${list.length} 条` : '';
  return (
    `早前有 ${list.length} 条产出没直接刷给您（原文一个字都没删，都在归档里）：\n` +
    lines.join('\n') + more +
    '\n回复「补发」取回最早那一条原文，回复「全部补发」一次全给您。'
  );
}

/** 被折叠的旧份 → 一行摘要（日期 + 任务名 + 正文前 60 字），**折叠也不丢内容**：全文都在归档、回「补发」看得到。 */
export function foldedDigest(items: PendingItem[]): string {
  if (!items.length) return '';
  const lines = items
    .slice()
    .sort((a, b) => a.at - b.at)
    .map((it) => {
      const body = (it.text || '').replace(/\s+/g, ' ').trim();
      return `· ${cstMonthDay(it.at)}「${it.name || '定时产出'}」：${body.slice(0, 60)}${body.length > 60 ? '…' : ''}`;
    });
  return `（同一条任务还有 ${items.length} 份早前的产出，这里各留一行摘要，回「补发」看全文）\n${lines.join('\n')}`;
}

/**
 * 同任务名折叠：同一条定时任务的多份产出，**只把最新那份的全文推出去**，旧份各留一行摘要（digest）
 * 并进归档（全文可回「补发」取回）——既不刷屏，也一个字不丢。
 * `name` 为空的件**一律不折叠**（不知道是不是同一条，宁可全推）。
 */
export function collapseSameJob(
  items: PendingItem[],
  _now: number,
): { keep: PendingItem[]; folded: PendingItem[]; digest: string; foldedBy: Record<string, PendingItem[]> } {
  const newestByName = new Map<string, PendingItem>();
  for (const it of items) {
    const n = (it.name || '').trim();
    if (!n) continue;
    const cur = newestByName.get(n);
    if (!cur || it.at >= cur.at) newestByName.set(n, it);
  }
  const keep: PendingItem[] = [];
  const folded: PendingItem[] = [];
  const foldedBy: Record<string, PendingItem[]> = {};
  for (const it of items) {
    const n = (it.name || '').trim();
    if (!n || newestByName.get(n) === it) {
      keep.push(it);
      continue;
    }
    folded.push(it);
    const owner = pendingItemId(newestByName.get(n)!);
    (foldedBy[owner] ||= []).push(it);
  }
  return { keep, folded, digest: foldedDigest(folded), foldedBy };
}

export class PendingDeliveryStore {
  private readonly file: string;
  private readonly blobDir: string;
  constructor(appDataRoot: string) {
    this.file = path.join(appDataRoot, 'pending-delivery.json');
    this.blobDir = path.join(appDataRoot, 'pending-delivery-blobs');
  }
  private load(): PendingFile {
    return readJsonSafe<PendingFile>(this.file, { queues: {} });
  }
  private save(d: PendingFile): void {
    writeJsonAtomic(this.file, d);
  }
  private key(username: string, platform: string): string {
    return `${username}::${platform}`;
  }
  /** 读回正文全文（>MAX_TEXT 的件正文在 blob 里）；读不到就退回 JSON 里那份预览，绝不抛。 */
  private fullText(it: PendingItem): string {
    if (!it.textFile) return it.text;
    try {
      const full = fs.readFileSync(path.join(this.blobDir, it.textFile), 'utf8');
      return full.length >= (it.text || '').length ? full : it.text;
    } catch {
      return it.text; // blob 丢了也还有前 8000 字（绝不因此丢掉整条）
    }
  }
  /** 归一：补上稳定 id + 回填正文全文；队列产物数组携带非持久化作用域，旧 drain 调用也不会退回全局去重。 */
  private hydrate<T extends PendingItem>(it: T, scope?: DeliveryScope): T {
    const out = { ...it, id: pendingItemId(it), text: this.fullText(it) };
    if (scope && it.files?.length) {
      const files = it.files.map((ref) => ({ ...ref })) as ScopedRefs;
      Object.defineProperty(files, attachedDeliveryScope, { value: scope, enumerable: false });
      out.files = files;
    }
    return out;
  }
  /** 条目彻底不再被引用时清掉它的正文 blob（best-effort，失败无害）。 */
  private dropBlob(it: PendingItem): void {
    if (!it.textFile) return;
    try {
      fs.unlinkSync(path.join(this.blobDir, it.textFile));
    } catch {
      /* 文件已不在/占用中都无所谓 */
    }
  }

  /** 入队一条待补发产出（platform 如 'wechat' / 'wecom'）；files＝随文本补发的产物引用（同源 URL，可无正文只发产物）。 */
  enqueue(
    username: string,
    platform: string,
    item: { text?: string; name?: string; files?: PendingProductRef[]; kind?: PendingKind; jobId?: string; expiresAt?: number; dedupKey?: string },
  ): void {
    const raw = (item.text || '').trim();
    const text = raw.slice(0, MAX_TEXT);
    // 只在同一工作区、同一平台内去重；旧裸哈希没有可信属主，绝不能拦其它用户或平台。
    const files = (item.files || []).filter((f) => f && !(f.hash && this.isDeliveredRecently(f.hash, username, platform)));
    // 允许「只有产物、没有正文」也入队（如一张海报没有配文）——正文与产物任一非空即可补发。
    if (!username || !platform || (!text && !files.length)) return;
    const d = this.load();
    const k = this.key(username, platform);
    const q = (d.queues[k] ||= []);
    // ★T147 可选去重：只有显式传 dedupKey 的调用方（断线兜底、系统告警）才查重，且**只与当前还在队列里的件**比——
    //   绝不做全局/历史去重（那会把两天连着内容相同的日报吃掉一条＝丢产出）。不传＝行为逐字节不变。
    if (item.dedupKey && q.some((x) => x.dedupKey === item.dedupKey)) {
      log.info(`补发件按 dedupKey 命中队列中同一件，跳过重复入队：${username}::${platform}`);
      return;
    }
    const id = newId();
    const kind: PendingKind = item.kind || 'brief';
    const now = Date.now();
    // ★超长正文绝不截断（此前 slice(0, 8000) ＝ 8000 字之后的内容永远看不到）：JSON 里留前 8000 字当预览，
    //   全文另落 blob 文件，peek/归档读回时用全文替换——JSON 体积不涨、字一个不丢。
    let textFile: string | undefined;
    if (raw.length > MAX_TEXT) {
      try {
        fs.mkdirSync(this.blobDir, { recursive: true });
        fs.writeFileSync(path.join(this.blobDir, `${id}.txt`), raw, 'utf8');
        textFile = `${id}.txt`;
      } catch (e) {
        log.warn(`补发件正文溢出落盘失败（只保住前 ${MAX_TEXT} 字）：${(e as Error).message}`);
      }
    }
    q.push({
      text,
      name: item.name,
      files: files.length ? files : undefined,
      at: now,
      id,
      kind,
      expiresAt: item.expiresAt ?? now + TTL_H[kind] * 3600_000,
      attempts: 0,
      jobId: item.jobId,
      textFile,
      dedupKey: item.dedupKey,
    });
    // ★超上限不丢：挤出去的最旧件**先进归档**（原文全在、可查可重发），绝不静默丢弃。
    while (q.length > MAX_PER_QUEUE) {
      const old = q.shift()!;
      this.archiveInto(d, username, platform, old, 'queue-overflow');
    }
    this.save(d);
  }

  /** 同一工作区、同一平台内，该产物是否已在窗口内送达；无作用域的兼容查询绝不用于交付拦截。 */
  isDeliveredRecently(hash: string, workspaceKey?: string, platform?: string): boolean {
    if (!hash) return false;
    const delivered = this.load().delivered || {};
    const scope = explicitDeliveryScope(workspaceKey, platform);
    let at = 0;
    if (scope) {
      at = delivered[deliveredRecordKey(scope, hash)] || 0;
    } else {
      for (const [key, value] of Object.entries(delivered)) {
        if (key === hash || deliveredRecordHash(key) === hash) at = Math.max(at, value || 0);
      }
    }
    return at > 0 && Date.now() - at < DELIVER_TTL_MS;
  }

  /** 成功送达后写入 workspaceKey+platform+hash 键；旧单参调用只留兼容记录，新作用域判断不会采纳它。 */
  markDelivered(hash: string, workspaceKey?: string, platform?: string): void {
    if (!hash) return;
    const scope = explicitDeliveryScope(workspaceKey, platform);
    const d = this.load();
    const delivered = (d.delivered ||= {});
    delivered[scope ? deliveredRecordKey(scope, hash) : hash] = Date.now();
    // 裁剪：超上限按最旧淘汰 + 过期清
    const keys = Object.keys(delivered);
    const now = Date.now();
    for (const k of keys) if (now - delivered[k] >= DELIVER_TTL_MS) delete delivered[k];
    const rest = Object.keys(delivered);
    if (rest.length > MAX_DELIVERED) {
      rest.sort((a, b) => delivered[a] - delivered[b]);
      for (const k of rest.slice(0, rest.length - MAX_DELIVERED)) delete delivered[k];
    }
    this.save(d);
  }

  /** 发送前按本队列作用域过滤；拿不到属主的裸 refs 不做全局猜测，交由带作用域的结算层详判。 */
  filterUndelivered<T extends { hash?: string }>(refs: T[], workspaceKey?: string, platform?: string): T[] {
    const scope = (workspaceKey && platform ? { workspaceKey, platform } : undefined)
      ?? (refs as ScopedRefs<T>)[attachedDeliveryScope]
      ?? explicitDeliveryScope();
    if (!scope) return refs;
    return refs.filter((r) => !r.hash || !this.isDeliveredRecently(r.hash, scope.workspaceKey, scope.platform));
  }

  /**
   * 取出并清空该队列（历史 API，四网关与既有单测在用——**逐字节保留**）。
   * T141 起内部实现＝peek + ack（全部 id），外部行为一字不变。新代码请用 peek/ack「先发后删」。
   */
  drain(username: string, platform: string): PendingItem[] {
    const items = this.peek(username, platform);
    if (items.length) this.ack(username, platform, items.map((i) => i.id!));
    return items;
  }

  /** 只读一份队列（补 id + 回填正文全文），**不清空**——发成功再 ack、发失败 fail 原位留着。 */
  peek(username: string, platform: string): PendingItem[] {
    const q = this.load().queues[this.key(username, platform)] || [];
    return q.map((it) => this.hydrate(it, { workspaceKey: username, platform }));
  }

  /** 按 id 把件移出队列（**只在真发出去之后调**）。 */
  ack(username: string, platform: string, ids: string[]): void {
    if (!ids?.length) return;
    const d = this.load();
    const k = this.key(username, platform);
    const q = d.queues[k];
    if (!q?.length) return;
    const set = new Set(ids);
    const gone = q.filter((it) => set.has(pendingItemId(it)));
    if (!gone.length) return;
    const rest = q.filter((it) => !set.has(pendingItemId(it)));
    if (rest.length) d.queues[k] = rest;
    else delete d.queues[k];
    this.save(d);
    for (const it of gone) this.dropBlob(it); // 已送达且不归档 → blob 无人引用，清掉
  }

  /** 发送失败：attempts+1、记原因、**原位保留**；连续失败到上限（可配·0＝永不放弃）才归档原文并出队。 */
  fail(username: string, platform: string, id: string, err: string): void {
    const d = this.load();
    const k = this.key(username, platform);
    const q = d.queues[k];
    const it = q?.find((x) => pendingItemId(x) === id);
    if (!it || !q) return;
    it.attempts = (it.attempts || 0) + 1;
    it.lastError = String(err || '').slice(0, 200);
    if (MAX_ATTEMPTS > 0 && it.attempts >= MAX_ATTEMPTS) {
      q.splice(q.indexOf(it), 1);
      if (!q.length) delete d.queues[k];
      this.archiveInto(d, username, platform, it, 'max-attempts');
      log.warn(`补发件连发 ${it.attempts} 次未成功，已移入归档（原文全在·回「补发」可取回）：${username}/${platform}「${it.name || '定时产出'}」`);
    }
    this.save(d);
  }

  /** 把队列里的一条移进归档（原文与产物引用全带走），返回被归档的件；找不到返回 null。 */
  archive(username: string, platform: string, id: string, reason: string): PendingItem | null {
    const d = this.load();
    const k = this.key(username, platform);
    const q = d.queues[k];
    const it = q?.find((x) => pendingItemId(x) === id);
    if (!it || !q) return null;
    q.splice(q.indexOf(it), 1);
    if (!q.length) delete d.queues[k];
    this.archiveInto(d, username, platform, it, reason);
    this.save(d);
    return this.hydrate(it);
  }

  /** 面板「清除」＝移入归档（**绝不真删**：仍可查看全文、可重新补发）。 */
  remove(username: string, platform: string, id: string): boolean {
    return this.archive(username, platform, id, 'user-cleared') !== null;
  }

  /** 全部队列（面板/启动扫描用）。 */
  listAll(): Array<{ username: string; platform: string; items: PendingItem[] }> {
    const d = this.load();
    const out: Array<{ username: string; platform: string; items: PendingItem[] }> = [];
    for (const [k, q] of Object.entries(d.queues || {})) {
      const i = k.lastIndexOf('::');
      if (i < 0 || !q?.length) continue;
      out.push({ username: k.slice(0, i), platform: k.slice(i + 2), items: q.map((it) => this.hydrate(it)) });
    }
    return out;
  }

  /** 归档列表（**含正文全文**——面板要能读回原文，这是「过期不丢字」的要件）。 */
  listArchived(username?: string, platform?: string): PendingArchivedItem[] {
    const arr = this.load().archived || [];
    return arr
      .filter((it) => (!username || it.username === username) && (!platform || it.platform === platform))
      .map((it) => this.hydrate(it));
  }

  /**
   * 还没跟用户交代过的归档件（放久了 / 多次没发成 / 队列排满被挪走）——含**启动期一次性归档**的那批。
   * 网关下次补发时把它们合成一句提示发出去，发成功再 markAnnounced：绝不会「悄悄归档、用户永远不知道」。
   */
  listUnannounced(username: string, platform: string): PendingArchivedItem[] {
    return (this.load().archived || [])
      .filter((it) => it.username === username && it.platform === platform && !it.announced)
      .map((it) => this.hydrate(it));
  }

  /** 合并提示**真发出去之后**才标记已交代（发不出去就留着，下次说话再说一遍——绝不失声）。 */
  markAnnounced(username: string, platform: string, ids: string[]): void {
    if (!ids?.length) return;
    const d = this.load();
    const set = new Set(ids);
    let changed = false;
    for (const it of d.archived || []) {
      if (it.username === username && it.platform === platform && set.has(pendingItemId(it)) && !it.announced) {
        it.announced = true;
        changed = true;
      }
    }
    if (changed) this.save(d);
  }

  /** 第一阶段：只读取并预留最早那条的 id；正文与产物全部确认送达前，绝不写 recalledAt。 */
  recallOldest(username: string, platform: string): PendingArchivedItem | null {
    const d = this.load();
    const arr = d.archived || [];
    const cands = arr.filter((it) => it.username === username && it.platform === platform && !it.recalledAt);
    if (!cands.length) return null;
    const pick = cands.reduce((a, b) => (a.at <= b.at ? a : b));
    return this.hydrate(pick, { workspaceKey: username, platform });
  }

  /** 第一阶段：读取本轮全部 id（不设条数上限）；发送失败时不确认，下次仍返回同一批。 */
  recallAll(username: string, platform: string): PendingArchivedItem[] {
    const d = this.load();
    const arr = d.archived || [];
    const cands = arr.filter((it) => it.username === username && it.platform === platform && !it.recalledAt);
    if (!cands.length) return [];
    return cands.sort((a, b) => a.at - b.at).map((it) => this.hydrate(it, { workspaceKey: username, platform }));
  }

  /** 正文全部片段确认送达后记录；只省去后续重试的正文，不把整条标成已取回。 */
  markRecalledTextDelivered(username: string, platform: string, ids: string[]): void {
    if (!ids?.length) return;
    const d = this.load();
    const set = new Set(ids);
    const now = Date.now();
    let changed = false;
    for (const it of d.archived || []) {
      if (it.username === username && it.platform === platform && set.has(pendingItemId(it)) && !it.recallTextDeliveredAt) {
        it.recallTextDeliveredAt = now;
        changed = true;
      }
    }
    if (changed) this.save(d);
  }

  /** 第二阶段：调用方确认本轮正文及产物均已送达后，才把预留 id 标成已取回。 */
  markRecalled(username: string, platform: string, ids: string[]): void {
    if (!ids?.length) return;
    const d = this.load();
    const set = new Set(ids);
    const now = Date.now();
    let changed = false;
    for (const it of d.archived || []) {
      if (it.username === username && it.platform === platform && set.has(pendingItemId(it)) && !it.recalledAt) {
        it.recallTextDeliveredAt ||= now;
        it.recalledAt = now;
        changed = true;
      }
    }
    if (changed) this.save(d);
  }

  /** 面板「重新补发」：把归档件塞回队列头（attempts 归零、过期时刻按其类型顺延），下次说话即发。 */
  requeue(username: string, platform: string, id: string): boolean {
    const d = this.load();
    const arr = d.archived || [];
    const i = arr.findIndex((it) => it.username === username && it.platform === platform && pendingItemId(it) === id);
    if (i < 0) return false;
    const [it] = arr.splice(i, 1);
    const kind: PendingKind = it.kind || 'brief';
    const q = (d.queues[this.key(username, platform)] ||= []);
    q.unshift({
      text: it.text,
      name: it.name,
      files: it.files,
      at: it.at,
      id: pendingItemId(it),
      kind,
      expiresAt: Date.now() + TTL_H[kind] * 3600_000,
      attempts: 0,
      jobId: it.jobId,
      textFile: it.textFile,
    });
    // 重新补发的那条刚放在队头（它就是队里最老的）；真要挤，挤它后面那条最旧的——同样进归档、一条不丢。
    while (q.length > MAX_PER_QUEUE) {
      const [old] = q.splice(1, 1);
      this.archiveInto(d, username, platform, old, 'queue-overflow');
    }
    this.save(d);
    return true;
  }

  /**
   * 启动期一次性过期归档：按各件的 expiresAt 把「放太久」的移进归档（原文全在）——
   * 用户下次开口只收一句合并提示，不会被几周前的陈货刷屏；一个字都没删。
   */
  sweepExpired(now = Date.now()): { archived: number; users: number } {
    const d = this.load();
    let archived = 0;
    let users = 0;
    for (const [k, q] of Object.entries(d.queues || {})) {
      if (!q?.length) continue;
      const i = k.lastIndexOf('::');
      if (i < 0) continue;
      const username = k.slice(0, i);
      const platform = k.slice(i + 2);
      // ★Y-03（2026-09-11 审查发现：无 expiresAt 的旧格式件永远扫不走）：缺保质期的按「入队时刻 + 类型默认 TTL」
      //   补算（旧件早就过期 → 本轮即归档，原文一字不少、回「补发」可取回）——绝不真删、只是不再挂在「待补发」里。
      const withExpiry = (it: PendingItem): number | null => {
        if (it.expiresAt) return it.expiresAt;
        if (typeof it.at !== 'number') return null; // 连入队时刻都没有 → 判不了死活，留着（宁留勿丢）
        const kind = it.kind && it.kind in TTL_H ? it.kind : 'brief';
        return it.at + TTL_H[kind] * 3600_000;
      };
      const dead = q.filter((it) => { const e = withExpiry(it); return e !== null && e <= now; });
      if (!dead.length) continue;
      users += 1;
      const rest = q.filter((it) => { const e = withExpiry(it); return e === null || e > now; });
      if (rest.length) d.queues[k] = rest;
      else delete d.queues[k];
      for (const it of dead) {
        this.archiveInto(d, username, platform, it, 'expired');
        archived += 1;
      }
    }
    if (archived) this.save(d);
    return { archived, users };
  }

  /**
   * 队列 **与归档** 里全部待补发产物的 URL（垃圾清理的**引用护栏**用·只读）。
   * 排着队还没发出去的产出绝不能被清理掉；归档件（T141「过期只改变是否自动刷屏、绝不改变原文是否还在」）
   * 同样随时能被用户一句「补发」取回，它引用的产物一并算「仍被引用」。读不出 → 空数组。
   */
  allFileUrls(): string[] {
    try {
      const out: string[] = [];
      const d = this.load();
      for (const q of Object.values(d.queues || {})) {
        for (const it of q || []) for (const f of it?.files || []) if (f?.url) out.push(f.url);
      }
      for (const it of d.archived || []) {
        for (const f of it?.files || []) if (f?.url) out.push(f.url);
      }
      return out;
    } catch {
      return [];
    }
  }

  allFileUrlsForCleanup(): string[] {
    const data = referenceObject(readReferenceJson(this.file, { queues: {}, archived: [] }), '补发队列');
    const out: string[] = [];
    const collect = (raw: unknown, where: string): void => {
      const item = referenceObject(raw, where);
      for (const file of referenceArray(item.files ?? [], `${where}.files`)) {
        const url = referenceObject(file, `${where}.files`).url;
        if (url !== undefined) out.push(referenceUrl(url, where));
      }
    };
    for (const [key, queue] of Object.entries(referenceObject(data.queues, '补发 queues'))) {
      for (const item of referenceArray(queue, `补发 ${key}`)) collect(item, `补发 ${key}`);
    }
    for (const item of referenceArray(data.archived ?? [], '补发归档')) collect(item, '补发归档');
    return out;
  }

  /**
   * 该队列是否「有活要干」（供网关收到消息时快速判断，避免无谓 IO）。
   * T141 起除了队列非空，还包括**有归档件还没跟用户交代过**（启动期一次性归档的那批常常把队列清空了，
   * 若只看队列非空就永远没人去说那一句合并提示＝悄悄没了）。
   */
  has(username: string, platform: string): boolean {
    const d = this.load();
    if ((d.queues[this.key(username, platform)] || []).length > 0) return true;
    return (d.archived || []).some((it) => it.username === username && it.platform === platform && !it.announced);
  }

  /** 内部：把一条塞进归档并按条数裁剪（淘汰前 log.warn 报出是谁被淘汰的，绝不悄悄消失）。 */
  private archiveInto(d: PendingFile, username: string, platform: string, it: PendingItem, reason: string): void {
    const arr = (d.archived ||= []);
    // 折叠件的摘要已随最新那份一起发出去了、用户自己清除的件他本人知道 → 不必再交代；
    // 其余（放久了 / 多次没发成 / 队列排满被挤出）一律等着下次说话时合并成一句如实告诉他。
    const announced = reason === 'collapsed' || reason === 'user-cleared';
    arr.push({ ...it, id: pendingItemId(it), username, platform, reason, archivedAt: Date.now(), announced });
    while (arr.length > MAX_ARCHIVE) {
      const drop = arr.shift()!;
      log.warn(
        `补发归档已满 ${MAX_ARCHIVE} 条，淘汰最旧一条：${drop.username}/${drop.platform}「${drop.name || '定时产出'}」` +
        `（入队于 ${cstMonthDay(drop.at)}·id=${drop.id}）——如需保留更多请调大 OWLAGENT_PENDING_ARCHIVE_MAX`,
      );
      this.dropBlob(drop);
    }
  }
}
