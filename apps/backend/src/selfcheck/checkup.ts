/**
 * 系统体检（2026-09-27·自检提示词第二版）：把「OwlAgent 自己现在怎么样」一次数清，交给跑在里面的 AI 看——
 *   版本（哪次提交、什么时候构建、最近修了什么）· 运行状况与未解决的提醒 · 近几天报错归类 · 会话日志里的异常 ·
 *   各模型快慢 · 数据健康。以前 AI 自检只能自己写脚本翻日志、翻台账，每次口径不一样、云端还读不到 README，
 *   已经修好的毛病一遍遍被重报。这里口径一处定、按用户的约定（网络 / 时区 / 连不上的通道不用管）分开计数、摘录一律打码。
 * 只读：不改任何文件、不调任何模型、不联网；只给管理员（系统级的日志与全体账号的数据只有管理员能看）。
 */
import path from 'node:path';
import type { AlertIssue } from '../core/alerts.js';
import type { KeyHealth } from '../models/health-state.js';
import type { KnowledgeEntry } from '../knowledge/store.js';
import { readBuildInfo } from './build-info.js';
import { ignoredKind, summarizeLogs } from './log-summary.js';
import { summarizeJournals } from './journal-summary.js';
import { dataHealth } from './data-health.js';
import { maskForCheckup } from './redact.js';

export const CHECKUP_PARTS = ['all', 'version', 'health', 'logs', 'sessions', 'models', 'data'] as const;
export type CheckupPart = (typeof CHECKUP_PARTS)[number];

export interface HealthLite {
  ready: boolean;
  memTier: string;
  rssMB?: number;
  diskTier?: string;
  diskLow?: boolean;
  loopHeartbeatAgeMs: number;
  supervisorMissing?: boolean;
  supervisorHeartbeatAgeMs?: number;
  busy: number;
  engine: { active: number; waiting: number; max: number };
  lastExit?: { code: number; at: number; label?: string } | null;
}

export interface CheckupDeps {
  appDataRoot: string;
  distDir: string;
  publicMode: boolean;
  startedAt: number;
  version: () => { version: string; buildAt?: string; commit?: string };
  seedManifest: () => number;
  knowledge?: { snapshotAll(): Record<string, KnowledgeEntry[]> };
  health: () => HealthLite;
  alerts: () => AlertIssue[];
  keyHealth: () => KeyHealth[];
  /** 还在且能用的账号（出厂内容落后时分清「该补没补」与「已停用 / 已删除」）。 */
  usableAccounts?: () => string[];
  now?: () => number;
}

const hm = (ts: number): string => {
  const d = new Date(ts);
  return Number.isFinite(ts) && ts > 0 ? `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` : '（没记）';
};
const secs = (ms: number): string => (ms < 0 ? '（没在看）' : ms < 60_000 ? `${Math.round(ms / 1000)} 秒前` : `${Math.round(ms / 60_000)} 分钟前`);
const s1 = (ms: number): string => (ms > 0 ? `${(ms / 1000).toFixed(1)} 秒` : '—');
/** 用户已拍板、不用再报的提醒（按提醒键名的第一段认）。 */
const DECIDED_ALERTS: Record<string, string> = { 'autostart-off': '按约定这台电脑不开开机自启' };
const clip = (xs: string[], n: number, more = true): string => xs.slice(0, n).join('；') + (more && xs.length > n ? `；…等 ${xs.length} 条` : '');

function versionPart(d: CheckupDeps, days: number, full: boolean): string {
  const v = d.version();
  const bi = readBuildInfo(d.distDir);
  const up = Math.max(0, (d.now?.() ?? Date.now()) - d.startedAt);
  const lines = [
    `【版本】OwlAgent ${v.version}` +
      (bi.builtAt || v.buildAt ? ` · 构建于 ${hm(Date.parse(bi.builtAt || v.buildAt || ''))}` : '') +
      (bi.commit || v.commit ? `（提交 ${bi.commit || v.commit}）` : '（构建时没记下提交号）') +
      ` · 已运行 ${up < 3_600_000 ? Math.round(up / 60_000) + ' 分钟' : (up / 3_600_000).toFixed(1) + ' 小时'}` +
      ` · ${d.publicMode ? '云端版（公开模式）' : '本机版'} · 数据目录 ${d.appDataRoot}`,
  ];
  const notes = bi.notes.slice(0, full ? Math.max(1, days) : 3);
  if (!notes.length) {
    lines.push('最近升级记录：这一版构建时没带（旧版本没有这一项）——要核对「修没修」只能看 README 或问用户。');
  } else {
    lines.push('最近升级记录（构建时 README 里的每日小标题；这里写着修好了、却还能复现的，先核对是不是这一版之后才修的）：');
    for (const n of notes) lines.push(`- ${n.date}「${n.title}」：${clip(n.items, full ? 60 : 8)}`);
  }
  return lines.join('\n');
}

function healthPart(d: CheckupDeps): string {
  const h = d.health();
  const lines = [
    `【运行状况】${h.ready ? '已就绪' : '还在启动'} · 内存档位 ${h.memTier}${h.rssMB ? `（占用约 ${h.rssMB} MB）` : ''} · 磁盘 ${h.diskLow ? '紧张' : h.diskTier || '正常'}` +
      ` · 主线程心跳 ${secs(h.loopHeartbeatAgeMs)} · 看护进程${h.supervisorMissing ? '失联' : h.supervisorHeartbeatAgeMs !== undefined && h.supervisorHeartbeatAgeMs >= 0 ? `心跳 ${secs(h.supervisorHeartbeatAgeMs)}` : '没部署（开发直跑）'}` +
      ` · 在干的活 ${h.busy} 件（引擎名额 ${h.engine.active}/${h.engine.max}，排队 ${h.engine.waiting}）`,
  ];
  if (h.lastExit) lines.push(`上次异常退出：${hm(h.lastExit.at)} ${h.lastExit.label || ''}（退出码 ${h.lastExit.code}）`);
  const iss = d.alerts();
  if (iss.length) {
    const unread = iss.filter((i) => !i.ackedAt).length;
    lines.push(`未解决的提醒 ${iss.length} 条（没点「知道了」的 ${unread} 条）：`);
    const groups = new Map<string, { i: AlertIssue; n: number; at: number }>();
    for (const i of iss) {
      const k = i.level + '|' + i.text.slice(0, 60);
      const g = groups.get(k);
      if (g) {
        g.n += 1;
        g.at = Math.max(g.at, i.at || 0);
      } else groups.set(k, { i, n: 1, at: i.at || 0 });
    }
    for (const { i, n, at } of [...groups.values()].slice(0, 10)) {
      const note = DECIDED_ALERTS[i.key.split(':')[0]] || (ignoredKind(i.key, i.text) ? '网络 / 通道类，按约定不用报' : '');
      // 最近一次什么时候、是不是这次启动之前（2026-09-28 本机自检 F-14：看不出是不是这一版的问题，得另翻诊断目录）
      const when = at > 0 ? `（最近一次 ${hm(at)}·这次启动${at >= d.startedAt ? '之后' : '之前'}）` : '';
      lines.push(`- [${i.level}] ${maskForCheckup(i.text, 110)}${n > 1 ? `（${n} 处）` : ''}${when}${note ? ' ← ' + note : ''}`);
    }
  } else lines.push('未解决的提醒：没有。');
  const checks = d.keyHealth();
  const vault = checks.find(k => k.providerId === '__vault__');
  if (vault) lines.push(`密钥保险库自检：${vault.ok ? '正常' : '未通过'}。`);
  const kh = checks.filter(k => k.providerId !== '__vault__');
  if (kh.length) {
    const ok = kh.filter((k) => k.ok).length;
    const bad = kh.filter((k) => k.keyInvalid);
    const net = kh.filter((k) => !k.ok && !k.keyInvalid).length;
    lines.push(
      `密钥巡检（最近一轮 ${hm(Math.max(...kh.map((k) => k.at)))}）：连通 ${ok} 条` +
        (bad.length ? `、巡检请求被拒${bad.length}条（${[...new Set(bad.map((k) => k.name))].join('、')}）` : '') +
        (net ? `、未能确认连接${net}条` : ''),
    );
  } else if (vault) lines.push('模型巡检：本轮没有可报告的接口结果。');
  else lines.push('密钥巡检：这次开机后还没跑过（开机约一分半后第一轮，之后每 6 小时一轮）。');
  return lines.join('\n');
}

function logsPart(d: CheckupDeps, days: number): string {
  const s = summarizeLogs(path.join(d.appDataRoot, 'logs'), days, new Date(d.now?.() ?? Date.now()));
  const lines = [
    `【运行日志·近 ${s.days.length} 天】扫了 ${s.scanned} 行警告 / 错误（${s.files.join('、') || '没有日志文件'}）；按约定不展开：网络 / 代理 / 证书 ${s.ignored.network} 行、外部通道掉线 ${s.ignored.channel} 行、时区 ${s.ignored.timezone} 行。`,
  ];
  if (!s.signatures.length) lines.push('其余没有警告 / 错误。');
  s.signatures.forEach((g, i) => {
    const per = s.days.filter((day) => g.perDay[day]).map((day) => `${day.slice(5)} ×${g.perDay[day]}`).join('、');
    const la = Date.parse(g.lastAt); // 日志行记的是原始时刻；按天计数与构建时刻都按本地日期写，这里同一口径（免得同一行里日子对不上）
    lines.push(`${i + 1}. [${g.level}] (${g.module}) ${g.sig} —— ${per}；最近 ${Number.isFinite(la) ? hm(la) : g.lastAt.slice(5, 16).replace('T', ' ')}；例：${g.example}`);
  });
  lines.push('（日志文件一天超过约 3MB 会只留最后约 2000 行——报错刷屏的那天，早些时候的记录可能已经不在了。）');
  return lines.join('\n');
}

function sessionsPart(d: CheckupDeps, days: number, jobId: string, withModels: boolean, withSessions: boolean): string {
  const j = summarizeJournals(path.join(d.appDataRoot, 'journals'), days, d.now?.() ?? Date.now(), jobId, d.startedAt);
  const lines: string[] = [];
  const ex = (xs: Array<{ file: string; at: string; what: string }>): string => (xs.length ? '——例：' + xs.slice(0, 2).map((x) => `${x.what}（${x.file} ${x.at}）`).join('；') : '');
  // 有几处就写明其中这次启动之后几处（这次启动跑的一定是现在这一版·2026-09-28 云端自检：只报总数，分不清是不是新版之后的）
  const since = (k: keyof typeof j.counts): string => (j.counts[k] && j.countsSince ? `（其中这次启动之后 ${j.countsSince[k]} 处）` : '');
  if (withSessions) {
    lines.push(`【会话日志·近 ${days} 天】${j.files} 份会话、${j.turns} 轮、${j.toolCalls} 次工具调用`);
    lines.push(`- 原地打转（同一轮同一工具同样参数 3 次以上）：${j.counts.loops} 处${since('loops')}${ex(j.loops)}`);
    lines.push(`- 工具崩了（回执是程序原始异常，基本就是缺陷）：${j.counts.crashes} 处${since('crashes')}${ex(j.crashes)}`);
    lines.push(`- 回执漏出程序原文（读文件 / 搜索 / 跑命令这类本来就带回原文的不算）：${j.counts.rawLeaks} 处${since('rawLeaks')}${ex(j.rawLeaks)}`);
    lines.push(`- 思考过程漏进回答或交付物：${j.counts.thinkLeaks} 处${since('thinkLeaks')}${ex(j.thinkLeaks)}`);
    lines.push(`- 中文提问、回答却以英文过程话收尾：${j.counts.englishTails} 处${since('englishTails')}${ex(j.englishTails)}`);
    // 失败工具 / 最慢的几项也分这次启动前后（2026-09-28 本机自检 F-14）
    const ba = (t: { after?: boolean }): string => (t.after === undefined ? '' : t.after ? '·这次启动之后' : '·这次启动之前');
    if (j.failingTools.length) lines.push('- 失败最多的工具：' + j.failingTools.map((t) => `${t.tool} ${t.fails}/${t.calls}` +
      (t.callsSince !== undefined ? `（其中这次启动之后 ${t.failsSince || 0}/${t.callsSince}）` : '') + `（例：${t.example}）`).join('；'));
    if (j.slowTurns.length) lines.push('- 最慢的几轮：' + j.slowTurns.map((t) => `${t.seconds} 秒、${t.tools} 次工具（${t.file} ${t.at}${ba(t)}）`).join('；'));
    if (j.slowTools.length) lines.push('- 最慢的几次工具：' + j.slowTools.map((t) => `${t.what} ${t.seconds} 秒（${t.file} ${t.at}${ba(t)}）`).join('；'));
    if (jobId) lines.push(j.currentFile ? `本对话这一轮的会话日志：${path.join('journals', j.currentFile)}` : '本对话这一轮的会话日志：还没写进去（轮次结束才落完整）。');
  }
  if (withModels) {
    lines.push(`【各模型·近 ${days} 天会话日志】`);
    if (!j.models.length) lines.push('这几天会话日志里没有模型调用记录。');
    for (const m of j.models)
      lines.push(`- ${m.model}：${m.calls} 次 · 首字中位 ${s1(m.ttftP50)} / 九成 ${s1(m.ttftP90)} · 整次中位 ${s1(m.totalP50)} / 九成 ${s1(m.totalP90)}` +
        (m.prefixP50 ? ` · 每步固定前缀约 ${(m.prefixP50 / 10_000).toFixed(1)} 万字` : '') + ` · 提示缓存命中 ${m.cacheShare}%`);
    lines.push('（会话日志只记成功的调用；调失败的次数与原因看上面的运行日志和提醒。）');
  }
  return lines.join('\n');
}

function dataPart(d: CheckupDeps): string {
  const h = dataHealth(d.appDataRoot, { seedManifest: d.seedManifest(), knowledge: d.knowledge, publicMode: d.publicMode, now: d.now?.(), usableAccounts: d.usableAccounts?.() });
  const lines = ['【数据健康】'];
  lines.push(`- 出厂内容：当前版本 ${h.seed.manifest}；该补没补的账号 ${h.seed.behind.length} 个${h.seed.behind.length ? `（${clip(h.seed.behind, 10)}——开机一分钟后会自动补，重启过还落后＝补播没跑到）` : ''}` +
    (h.seed.inactive.length ? `；另有 ${h.seed.inactive.length} 个已停用 / 已删除的账号落后（不补，等它再登录）` : ''));
  lines.push(`- 技能：启用 ${h.skills.enabled} 个；同一工作区重名 ${h.skills.duplicates.length} 处${h.skills.duplicates.length ? `（${clip(h.skills.duplicates, 5)}）` : ''}；` +
    `正文引用了模型手上没有的东西 ${h.skills.foreignCount} 个` +
    (h.skills.foreignCount ? `（别家工具名 ${h.skills.byKind.tools || 0}、这里没有的工具 ${h.skills.byKind.unknown || 0}、技能编号 ${h.skills.byKind.ordinal || 0}、相对位置 ${h.skills.byKind.place || 0}、找不到的路径 ${h.skills.byKind.path || 0}；例：${clip(h.skills.foreign, 4)}）` : '') +
    (h.skills.inactiveSkipped ? `；已停用 / 已删除账号名下另有 ${h.skills.inactiveSkipped} 个技能没查（等它们再登录会自动补齐）` : ''));
  lines.push(`- 知识库：${h.knowledge.entries} 条；超长单条 ${h.knowledge.huge.length} 条${h.knowledge.huge.length ? `（${h.knowledge.huge.join('；')}——检索只能按整条命中，适合按小节拆开）` : ''}；` +
    `同一工作区标题重复 ${h.knowledge.duplicates} 条${h.knowledge.dupExamples.length ? `（${clip(h.knowledge.dupExamples, 8)}）` : ''}；标了「超长被截断」${h.knowledge.truncated} 条`);
  lines.push(`- 记忆：${h.memory.items} 条，其中有时限且已过期 ${h.memory.expired} 条（注入时本来就不用，面板里可清）`);
  if (h.bigFiles.length) lines.push(`- 最大的数据文件：${h.bigFiles.join('、')}`);
  return lines.join('\n');
}

/** 跑一次体检，回给 AI 看的中文摘要。part＝只看哪一块（缺省全看）；days＝看最近几天（1~14，缺省 3）；jobId＝本轮作业号（找本对话的会话日志）。 */
export function runCheckup(d: CheckupDeps, part: CheckupPart = 'all', days = 3, jobId = ''): string {
  const dd = Math.max(1, Math.min(14, Math.round(Number(days) || 3)));
  const all = part === 'all';
  const out: string[] = [];
  if (all || part === 'version') out.push(versionPart(d, dd, part === 'version'));
  if (all || part === 'health') out.push(healthPart(d));
  if (all || part === 'logs') out.push(logsPart(d, dd));
  if (all || part === 'sessions' || part === 'models') out.push(sessionsPart(d, dd, jobId, all || part === 'models', all || part === 'sessions'));
  if (all || part === 'data') out.push(dataPart(d));
  out.push(
    '（体检只读、没改任何东西。要看某一块的全部细节就带 part 再调一次（version / health / logs / sessions / models / data）；' +
      '原始记录在数据目录的 logs（运行日志）、journals（会话日志）、usage.json（用量台账）里，管理员可以用读文件工具按上面给的文件名去看。）',
  );
  return out.join('\n\n');
}
