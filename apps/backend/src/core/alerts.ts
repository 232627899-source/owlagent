import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DataCorruptionError, readJsonSafe, writeJsonAtomic } from './safe-store.js';
import { createLogger } from './logger.js';

const log = createLogger('alerts');

/**
 * ★T143 系统健康事件总线（2026-09-05）：一处收拢「系统出毛病了」的所有事件，**择优触达到人**——
 * 密钥失效 / VPN 节点宕 / 嵌入模型用不了 / RPA 通知没送出去 / 后端崩过一次…
 * 此前这些只落日志（用户完全不知情）或写死推个人微信（微信超窗就没了）。
 *
 * 口径（每条都是「不吵人」与「绝不失声」两头都要）：
 *  · 去重按 key + 指纹 + 级别：同一情况原样重复 24h 内只触达一次；**指纹变了照推、级别抬高（warn→error）一律放行**
 *    ——别把「情况恶化」也压掉。
 *  · notifyAfterMs：抖动型故障（如够不着海外通道）连续存在到这个时长才触达；只记不推，但绝不永远失声。
 *  · 扇出顺序：先落网页收件箱（唯一不受 IM 推送窗口限制的一路，**每次真触达都落**），再按通道择优 IM，
 *    第一个成功即停；全都不可达才**对首选通道排一次队**（补发队列必达）——绝不每条队都排（否则用户收好几遍）。
 *  · raise 同步返回、永不抛：调用点全在巡检主链上，告警绝不拖累正事。
 *  · 恢复即 clear：条目连去重记忆一起删掉，再坏一次照常告警。
 *  · 落盘 alerts.json：重启不失去重记忆，也不会一重启就把老问题重推一遍。
 */
export type AlertLevel = 'info' | 'warn' | 'error';

export interface AlertIssue {
  key: string;
  level: AlertLevel;
  text: string;
  /** 触达指纹：同 key 同指纹同级别 24h 内只触达一次；指纹变了＝情况变了，照常触达。 */
  fp: string;
  /** 触达对象（用户名 / 工作区键）；缺省＝管理员。 */
  to?: string;
  meta?: Record<string, unknown>;
  /** 首次出现时刻（notifyAfterMs 从这里算起）。 */
  firstAt: number;
  /** 最近一次出现时刻。 */
  at: number;
  /** 最近一次触达时刻（没触达过就没有这个字段）。 */
  notifiedAt?: number;
  /** 用户在界面上点「知道了」的时刻（没点过就没有这个字段）。
   *  **已读不等于问题没了**：条目和去重记忆都留着，只是面板与顶栏铃铛不再算它；
   *  情况一变（指纹变了 / 级别抬高）raise 会把这个标记抹掉，该再说一次照样再说。 */
  ackedAt?: number;
}

export interface AlertSinkChannel {
  name: string;
  platform: string;
  /** **纯推送**（绝不自带排队）：排队只由总线在「全通道不可达」时对首选通道做一次。 */
  push(user: string, text: string): Promise<{ ok: boolean; error?: string }>;
}

export interface AlertSink {
  /** 按择优顺序排好的通道（bootstrap 注入）。 */
  channels: AlertSinkChannel[];
  /** 全通道不可达时排队补发（platform ＝ 首选通道的 platform）；dedupKey 见 alertDedupKey（同一情况在队列里只留一份）。 */
  queue(user: string, platform: string, text: string, dedupKey?: string): void;
  /** 往网页收件箱塞一条 kind:'alert'（**每次真触达都调**——网页这一路不受 IM 推送窗口限制，最可靠）。 */
  inbox(workspaceKey: string, issue: AlertIssue): void;
  /** 默认收件人（管理员用户名）；没有则返回 undefined。 */
  admin(): string | undefined;
}

interface AlertFile {
  issues: Record<string, AlertIssue>;
}

/** 同一情况原样重复的静默窗口。 */
const DEDUPE_MS = 24 * 3600_000;

let file = '';
let sink: AlertSink | null = null;
// 只复用损坏文件里仍可读的告警。没有故障时每次都读盘，不能挡住恢复数据或切换账号。
interface HeldLedger {
  data: AlertFile;
  version: string | undefined;
  mode: 'archive' | 'corrupt' | 'unreadable' | 'retry';
  checked: boolean;
  writeFailed?: boolean;
}
let held: HeldLedger | undefined;
let accessing = false;

function ledgerVersion(): string | undefined {
  try {
    const s = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
    return s ? `${s.dev}:${s.ino}:${s.ctimeNs}:${s.mtimeNs}:${s.size}` : '';
  } catch { return undefined; }
}

function reuseThisTurn(state: HeldLedger): AlertFile {
  if (!state.checked) {
    state.checked = true;
    setImmediate(() => { state.checked = false; }).unref();
  }
  return state.data;
}

function hold(data: AlertFile, mode: HeldLedger['mode'], why: string): AlertFile {
  held = { data, version: ledgerVersion(), mode, checked: false };
  log.warn(why);
  return reuseThisTurn(held);
}

/** bootstrap 启动时调用一次（数据根定了、logger 已初始化之后）。 */
export function initAlerts(appDataRoot: string): void {
  file = path.join(appDataRoot, 'alerts.json');
  held = undefined;
}

function load(): AlertFile {
  const empty: AlertFile = { issues: {} };
  if (!file || accessing) return empty;
  accessing = true;
  const previous = held;
  try {
    // 同轮只探一次，后续先看文件有没有换过。临时读失败则要重试，文件本身可能一直没变。
    if (held && (held.checked || (held.mode !== 'unreadable' && held.version === ledgerVersion()))) return reuseThisTurn(held);
    held = undefined;
    const d = readJsonSafe<AlertFile>(file, empty);
    if (d === empty && !fs.existsSync(file)) return empty;
    if (d === empty || !d?.issues || typeof d.issues !== 'object' || Array.isArray(d.issues)) {
      return hold(empty, 'archive', '告警台账格式异常，保留原文件。');
    }
    let skipped = 0;
    for (const [key, issue] of Object.entries(d.issues)) {
      if (issue && typeof issue.key === 'string' && typeof issue.text === 'string' &&
          (issue.to === undefined || typeof issue.to === 'string') &&
          (issue.fp === undefined || typeof issue.fp === 'string') &&
          (issue.at === undefined || Number.isFinite(issue.at))) continue;
      delete d.issues[key];
      skipped++;
    }
    return skipped ? hold(d, 'archive', `告警台账有 ${skipped} 条格式异常，保留原文件，继续处理其余告警。`) : d;
  } catch (e) {
    const mode = e instanceof DataCorruptionError ? 'corrupt' : 'unreadable';
    if (mode === 'unreadable' && previous?.mode === mode) {
      held = previous;
      return reuseThisTurn(previous);
    }
    return hold(empty, mode, `读取告警台账失败，暂停写入：${(e as Error).message}`);
  } finally { accessing = false; }
}
function save(d: AlertFile): void {
  if (!file || accessing || held?.mode === 'corrupt' || held?.mode === 'unreadable' || held?.writeFailed) return;
  accessing = true;
  try {
    if (held) {
      // 外部已经修复的台账不能被旧快照覆盖。原件备份失败时同样不写。
      if (held.data !== d || held.version === undefined || ledgerVersion() !== held.version) return;
      if (held.mode === 'archive') {
        const backup = `${file}.corrupt-${Date.now()}-${crypto.randomUUID()}`;
        fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
        held.mode = 'retry';
        log.warn(`异常告警台账原件已备份到 ${backup}，继续保存可用的告警。`);
      }
    }
    writeJsonAtomic(file, d);
    held = undefined;
  } catch (e) {
    if (!held) hold(d, 'retry', `写告警台账失败，暂存内存：${(e as Error).message}`);
    else if (held.writeFailed === undefined) log.warn(`备份或保存告警台账失败，保留原文件：${(e as Error).message}`);
    const failed = held!;
    failed.writeFailed = true;
    setImmediate(() => { failed.writeFailed = false; }).unref();
  } finally { accessing = false; }
}

/**
 * 接上扇出通道（bootstrap 在四个网关都建好之后调）。
 * 接上的当口会把**启动期已经攒下、还没触达过**的告警补推一遍——否则「网关还没建好时 raise 的那些」全丢了。
 */
export function setAlertSink(s: AlertSink | null): void {
  sink = s;
  if (!s) return;
  const d = load();
  const pending = Object.values(d.issues).filter((i) => !i.notifiedAt);
  if (!pending.length) return;
  const now = Date.now();
  for (const issue of pending) issue.notifiedAt = now;
  save(d);
  for (const issue of pending) void fanout(issue);
}

/** 当前还挂着的问题（面板/探针用）。
 *  缺省**一条不漏**（含用户点过「知道了」的）——外部监控读的「还有几条没解决」不因为有人点了已读就变小；
 *  界面列表传 unackedOnly:true 只要没读过的那些。 */
export function issues(filter?: { to?: string; unackedOnly?: boolean }): AlertIssue[] {
  const all = Object.values(load().issues);
  const byTo = filter?.to ? all.filter((i) => i.to === filter.to) : all;
  const byAck = filter?.unackedOnly ? byTo.filter((i) => !i.ackedAt) : byTo;
  const sorted = byAck.sort((a, b) => b.at - a.at);
  return held ? structuredClone(sorted) : sorted;
}

/**
 * 用户点了「知道了」：**只标已读**，条目与去重记忆原样留着。
 * 绝不用 clear 代替——clear 是「问题没了」，删掉去重记忆后同一个毛病下一轮就会重新推一遍 IM，
 * 于是「点一次知道了＝换来一条新推送」。永不抛（点已读绝不该打断用户）。
 */
export function ack(key: string): void {
  try {
    if (!key) return;
    const d = load();
    const it = d.issues[key];
    if (!it || it.ackedAt) return;
    it.ackedAt = Date.now();
    save(d);
  } catch {
    /* 标已读出岔无所谓：下次打开还列着，绝不因此报错 */
  }
}

/**
 * 报一个问题。同步返回、**永不抛**（调用点全在巡检主链上）。
 * @param opts.to 触达对象（缺省＝管理员）；opts.fp 指纹（缺省＝级别+正文前 120 字）；
 *        opts.notifyAfterMs 连续存在多久才允许触达（抖动型故障用：不吵人，但绝不永远失声）。
 */
export function raise(
  key: string,
  level: AlertLevel,
  text: string,
  opts?: { to?: string; fp?: string; meta?: Record<string, unknown>; notifyAfterMs?: number },
): void {
  try {
    if (accessing || !key || !text) return;
    const now = Date.now();
    const fp = opts?.fp ?? `${level}|${text.slice(0, 120)}`;
    const d = load();
    const prev = d.issues[key];
    // 「还是同一件事」＝指纹与级别都没变。情况一变（原因变了 / 级别抬高）就当新情况：
    //   既照常触达，也把「已读」抹掉——用户点过知道了的是上一种情况，这一种得让他重新看见。
    const stillSame = !!prev && prev.fp === fp && prev.level === level;
    const issue: AlertIssue = {
      key,
      level,
      text,
      fp,
      to: opts?.to ?? prev?.to,
      meta: opts?.meta ?? prev?.meta,
      firstAt: prev?.firstAt ?? now,
      at: now,
      notifiedAt: prev?.notifiedAt,
      ...(stillSame && prev?.ackedAt ? { ackedAt: prev.ackedAt } : {}),
    };
    d.issues[key] = issue;
    // 同一情况原样重复 → 只更新时间戳，不再打扰。
    //   指纹变了（原因变了）或级别抬高（warn→error）＝新情况，一律放行触达，绝不把「恶化」压掉。
    const sameSituation = stillSame;
    const worse = !!prev && LEVEL_RANK[level] > LEVEL_RANK[prev.level];
    const inWindow = !!issue.notifiedAt && now - issue.notifiedAt < DEDUPE_MS;
    // 抖动型：连续存在还不够久 → 只记不推（下一轮 raise 到点了再推，不会失声）。
    const tooYoung = !!opts?.notifyAfterMs && now - issue.firstAt < opts.notifyAfterMs;
    if ((sameSituation && inWindow && !worse) || tooYoung) {
      save(d);
      return;
    }
    // 有通道才算「这一轮已经尽力了」（发失败也算：排队件由补发队列负责必达，不在这里轰炸重试）；
    // 还没接通道（启动期网关未建）就先不标，setAlertSink 接上时会把这些补推一遍——绝不丢。
    if (sink) issue.notifiedAt = now;
    save(d);
    void fanout(issue);
  } catch (e) {
    log.warn(`报告警出岔（绝不连累主流程）：${(e as Error).message}`);
  }
}

const LEVEL_RANK: Record<AlertLevel, number> = { info: 0, warn: 1, error: 2 };

/** 问题没了 → 删条目（连去重记忆一起），恢复后再复发照常触达。clear 不存在的 key 无害。 */
export function clear(key: string): void {
  try {
    if (!key) return;
    const d = load();
    if (!d.issues[key]) return;
    delete d.issues[key];
    save(d);
  } catch {
    /* 清告警出岔无所谓（下轮巡检还会再清一次） */
  }
}

/**
 * 排队去重键：同一条告警（key）的同一种情况（指纹）在补发队列里只留一份。
 * 为什么要：IM 连着几天都送不到时，24 小时去重窗一过就再扇出一次、又排一份——2026-09-24 自检 v2·N4 实测飞书队列里
 * 同一句「密钥已失效」叠了 6 份，用户一开口就连收 6 遍。情况变了（指纹变了）照排；前一份送达出队后再发作也照排。
 */
export function alertDedupKey(issue: Pick<AlertIssue, 'key' | 'fp'>): string {
  return 'alert:' + crypto.createHash('sha1').update(`${issue.key}\n${issue.fp}`).digest('hex').slice(0, 16);
}

/** 扇出：网页收件箱先落（最可靠的一路），IM 按择优顺序第一个成功即停，全不可达才对首选通道排一次队。 */
async function fanout(issue: AlertIssue): Promise<void> {
  const s = sink;
  if (!s) {
    log.warn(`告警暂无触达通道（先记在台账里，通道接上即补推）：${issue.key} ${issue.text.slice(0, 60)}`);
    return;
  }
  const to = issue.to || s.admin();
  if (!to) {
    log.warn(`告警没有收件人（无管理员账号），只记台账：${issue.key} ${issue.text.slice(0, 60)}`);
    return;
  }
  try {
    s.inbox(to, issue); // 网页当场可见——不受 IM 推送窗口限制，这一路永远走
  } catch (e) {
    log.warn(`告警落网页收件箱失败：${(e as Error).message}`);
  }
  // 逐条通道试，没送成的原因攒起来：送到了就一行「已送达（前面哪几条没成）」，全没送到就一行把每条的原因写全
  //   （2026-09-27 自检深挖：原先每条通道没成各打一行 WARN、再加一行排队，每次开机每条提醒三四行，把别的日志挤掉）。
  const misses: string[] = [];
  for (const ch of s.channels) {
    try {
      const r = await ch.push(to, issue.text);
      if (r?.ok) {
        log.info(`告警已送达（${ch.name}）：${issue.key}${misses.length ? `（先试的没成：${misses.join('；')}）` : ''}`);
        return;
      }
      misses.push(`${ch.name}：${r?.error || '失败'}`);
    } catch (e) {
      misses.push(`${ch.name}出错：${(e as Error).message}`);
    }
  }
  // 全都不可达 → 只对**首选**那一条通道排一次队（补发队列必达）；每条都排会让用户在多个 IM 里各收一遍。
  const first = s.channels[0];
  const why = misses.length ? `（${misses.join('；')}）` : '';
  if (first) {
    try {
      s.queue(to, first.platform, issue.text, alertDedupKey(issue));
      log.warn(`告警各通道都不可达，已排进${first.name}的补发队列（下次说话必达）：${issue.key}${why}`);
    } catch (e) {
      log.warn(`告警排队失败（网页收件箱那条仍在）：${(e as Error).message}${why}`);
    }
  } else if (misses.length) {
    log.warn(`告警各通道都没送成（网页收件箱那条仍在）：${issue.key}${why}`);
  }
}

/**
 * 消费监督器写的 `logs/alerts-queue.ndjson`（监督器自己没有通道，只能留条记录、后端启动即上报）。
 * 先原子改名再读，防与监督器追加撞车；坏行跳过、绝不因一行坏掉整个文件放弃。返回成功上报的条数。
 */
export function consumeQueueFile(logsDir: string): number {
  const f = path.join(logsDir, 'alerts-queue.ndjson');
  const tmp = `${f}.consuming`;
  try {
    if (!fs.existsSync(f)) return 0;
    fs.renameSync(f, tmp);
  } catch {
    return 0;
  }
  let n = 0;
  try {
    for (const line of fs.readFileSync(tmp, 'utf8').split('\n')) {
      const s = line.trim();
      if (!s) continue;
      try {
        const j = JSON.parse(s) as { key?: string; level?: AlertLevel; text?: string; fp?: string };
        if (!j.key || !j.text) continue;
        raise(j.key, j.level || 'warn', j.text, { fp: j.fp });
        n += 1;
      } catch {
        log.warn('告警队列有一行读不动，跳过（不影响其余行）');
      }
    }
  } catch (e) {
    log.warn(`读告警队列失败：${(e as Error).message}`);
  }
  try {
    fs.unlinkSync(tmp);
  } catch {
    /* 删不掉无所谓，下次改名会覆盖 */
  }
  return n;
}

/** 仅供单测：重置进程内状态（sink 与落盘路径）。 */
export function _resetAlertsForTest(): void {
  sink = null;
  file = '';
  held = undefined;
}
