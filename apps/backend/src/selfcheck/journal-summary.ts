/**
 * 系统体检·会话日志异常与各模型快慢（2026-09-27·自检提示词第二版）：扫最近几天的会话日志（journals/*.ndjson），
 * 找这几类「AI 在里面干活不顺」的迹象，每类给次数与一两条打码摘录：
 *   · 原地打转：同一轮里同一工具、同样参数调了 3 次以上；
 *   · 工具崩了：回执以「工具执行出错：」开头（程序原始异常，基本就是缺陷）；
 *   · 回执漏出程序原文：Traceback / KeyError / invalid literal / [object Object] / NaN / undefined 这类（读文件、搜索、跑命令这些
 *     本来就会带回别人原文的工具不算——以前的自检把它们误报成缺陷）；
 *   · 思考过程漏进正文或交付物：回答里有 <think>，写文件 / 出文档的参数里有 <think>；
 *   · 用户说中文、回答却以英文过程话收尾；
 *   · 最慢的几轮、最慢的几次工具、失败最多的几件工具；
 *   · 各模型：调用次数、首字 / 整次耗时（中位 / 九成）、每步固定前缀多长、提示缓存读了多少。
 * 只读、不改任何文件；最多扫 400 份、每份最多 30MB。
 */
import fs from 'node:fs';
import path from 'node:path';
import { maskForCheckup } from './redact.js';

interface Ev {
  ts: number;
  jobId?: string;
  kind?: string;
  data?: Record<string, unknown>;
}

export interface JournalFinding {
  file: string;
  at: string;
  what: string;
}

export interface ModelStat {
  model: string;
  calls: number;
  ttftP50: number;
  ttftP90: number;
  totalP50: number;
  totalP90: number;
  prefixP50: number;
  cacheShare: number;
}

export interface JournalSummary {
  files: number;
  turns: number;
  toolCalls: number;
  loops: JournalFinding[];
  crashes: JournalFinding[];
  rawLeaks: JournalFinding[];
  thinkLeaks: JournalFinding[];
  englishTails: JournalFinding[];
  /** after：是不是这次启动之后（给了 since 才有·2026-09-28 本机自检 F-14：最慢的几项分不清是不是新版之后的）。 */
  slowTurns: Array<JournalFinding & { seconds: number; tools: number; after?: boolean }>;
  slowTools: Array<JournalFinding & { seconds: number; after?: boolean }>;
  /** failsSince / callsSince：其中这次启动之后的失败 / 调用次数（给了 since 才有）。 */
  failingTools: Array<{ tool: string; fails: number; calls: number; example: string; failsSince?: number; callsSince?: number }>;
  models: ModelStat[];
  counts: Record<'loops' | 'crashes' | 'rawLeaks' | 'thinkLeaks' | 'englishTails', number>;
  /** 其中某个时刻（这次启动）之后的几处——跑的一定是现在这一版（2026-09-28 云端自检：只报总数，分不清是不是新版之后的）。给了 since 才有。 */
  countsSince?: Record<'loops' | 'crashes' | 'rawLeaks' | 'thinkLeaks' | 'englishTails', number>;
  currentFile?: string;
}

/** 本来就会带回别人原文的工具：它们的回执里出现 Traceback / KeyError 多半是读到的内容，不算系统漏原文。 */
const PASS_THROUGH_TOOLS = new Set([
  'read_file', 'read_folder', 'search_files', 'list_dir', 'run_command', 'web_fetch', 'web_search', 'browser', 'search_knowledge',
  'read_knowledge_entry', 'load_rules', 'read_chat', 'doubao_search', 'search_pro_dataset', 'delegate_task',
]);
const RAW_ERR_RE = /Traceback \(most recent call last\)|\bKeyError\b|invalid literal for|\[object Object\]|(?<![A-Za-z])NaN(?![A-Za-z])|(?<![A-Za-z_])undefined(?![A-Za-z_])|\bTypeError\b|\bAttributeError\b|\bValueError\b|\bIndexError\b/;
const FAIL_HEAD_RE = /没找到|找不到|不支持|失败|出错|没能|无法|错误|拒绝|不存在|不可用|用不了/;
/** 思考过程漏出来：成对的 <think>…</think> 里真有内容，或正文一开头就是 <think>——报告里写着「<think>」这几个字不算。 */
const THINK_RE = /<think>[\s\S]{20,}?<\/think>|^\s*<think>/i;
/** 看当前状态的操作：同样参数连调几次是正常的（页面 / 屏幕 / 进度变了），不算原地打转。 */
const STATEFUL_READ = /"action"\s*:\s*"(?:screenshot|read|text|snapshot|extract|wait|status|elements)"/;
const POLL_TOOLS = new Set(['observe_screen', 'list_windows', 'list_elements', 'rpa_run_status', 'fetch_media_task', 'coding_plan']);
const WRITE_TOOLS = new Set(['write_file', 'edit_file', 'make_document', 'edit_document', 'transform_document', 'create_skill']);
const CJK = /[一-鿿]/;

/** 回答最后一句是不是英文过程话（用户说中文时）：最后一行至少 5 个英文词、没有汉字。 */
export function endsWithEnglishNarration(text: string): boolean {
  const lines = String(text || '').trim().split(/\n+/).map((s) => s.trim()).filter(Boolean);
  const last = lines[lines.length - 1] || '';
  if (!last || CJK.test(last)) return false;
  return (last.match(/[A-Za-z]{2,}/g) || []).length >= 5;
}

function pct(xs: number[], p: number): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
}

const iso = (ts: number): string => (Number.isFinite(ts) ? new Date(ts).toISOString().slice(0, 16).replace('T', ' ') : '');
const str = (v: unknown): string => (typeof v === 'string' ? v : v == null ? '' : JSON.stringify(v));
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

export function summarizeJournals(journalDir: string, days = 3, now = Date.now(), currentJobId = '', sinceTs = 0): JournalSummary {
  const out: JournalSummary = {
    files: 0, turns: 0, toolCalls: 0, loops: [], crashes: [], rawLeaks: [], thinkLeaks: [], englishTails: [], slowTurns: [], slowTools: [], failingTools: [], models: [],
    counts: { loops: 0, crashes: 0, rawLeaks: 0, thinkLeaks: 0, englishTails: 0 },
  };
  const since = now - Math.max(1, Math.min(days, 14)) * 86_400_000;
  let names: string[] = [];
  try {
    names = fs.readdirSync(journalDir).filter((n) => n.endsWith('.ndjson'));
  } catch {
    return out;
  }
  const recent = names
    .map((n) => {
      try {
        const st = fs.statSync(path.join(journalDir, n));
        return { n, mt: st.mtimeMs, size: st.size };
      } catch {
        return { n, mt: 0, size: 0 };
      }
    })
    .filter((x) => x.mt >= since && x.size <= 30 * 1024 * 1024)
    .sort((a, b) => b.mt - a.mt)
    .slice(0, 400);
  const toolStat = new Map<string, { fails: number; calls: number; example: string; failsSince?: number; callsSince?: number }>();
  const after = (ts: number): { after?: boolean } => (sinceTs > 0 ? { after: ts >= sinceTs } : {});
  const perModel = new Map<string, { ttft: number[]; total: number[]; prefix: number[]; cached: number; input: number }>();
  for (const { n } of recent) {
    let raw = '';
    try {
      raw = fs.readFileSync(path.join(journalDir, n), 'utf8');
    } catch {
      continue;
    }
    out.files += 1;
    const turnStart = new Map<string, number>();
    const turnTools = new Map<string, number>();
    const argCount = new Map<string, number>();
    const lastCall = new Map<string, { name: string; ts: number }>();
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let e: Ev;
      try {
        e = JSON.parse(line) as Ev;
      } catch {
        continue;
      }
      if (!e || typeof e.ts !== 'number' || e.ts < since) continue;
      const job = str(e.jobId);
      const d = (e.data && typeof e.data === 'object' ? e.data : {}) as Record<string, unknown>;
      if (currentJobId && job === currentJobId) out.currentFile = n;
      switch (e.kind) {
        case 'turn.started':
          out.turns += 1;
          turnStart.set(job, e.ts);
          break;
        case 'tool_call': {
          out.toolCalls += 1;
          const name = str(d.name);
          const args = str(d.args);
          turnTools.set(job, (turnTools.get(job) || 0) + 1);
          lastCall.set(job, { name, ts: e.ts });
          const k = `${job}|${name}|${args}`;
          const c = POLL_TOOLS.has(name) || STATEFUL_READ.test(args) ? 0 : (argCount.get(k) || 0) + 1;
          argCount.set(k, c);
          if (c === 3) out.loops.push({ file: n, at: iso(e.ts), what: `${name} 同样参数调了 3 次以上：${maskForCheckup(args, 120)}` });
          if (WRITE_TOOLS.has(name) && THINK_RE.test(args)) out.thinkLeaks.push({ file: n, at: iso(e.ts), what: `${name} 的参数里带着 <think>` });
          break;
        }
        case 'tool_result': {
          const name = str(d.name);
          const sum = str(d.summary);
          const t = toolStat.get(name) || { fails: 0, calls: 0, example: '', ...(sinceTs > 0 ? { failsSince: 0, callsSince: 0 } : {}) };
          const now = sinceTs > 0 && e.ts >= sinceTs;
          t.calls += 1;
          if (now) t.callsSince = (t.callsSince || 0) + 1;
          if (FAIL_HEAD_RE.test(sum.slice(0, 40))) {
            t.fails += 1;
            if (now) t.failsSince = (t.failsSince || 0) + 1;
            if (!t.example) t.example = maskForCheckup(sum, 140);
          }
          toolStat.set(name, t);
          if (sum.startsWith('工具执行出错')) out.crashes.push({ file: n, at: iso(e.ts), what: `${name}：${maskForCheckup(sum, 160)}` });
          else if (!PASS_THROUGH_TOOLS.has(name) && RAW_ERR_RE.test(sum)) out.rawLeaks.push({ file: n, at: iso(e.ts), what: `${name}：${maskForCheckup(sum, 160)}` });
          const lc = lastCall.get(job);
          if (lc && lc.name === name && e.ts - lc.ts >= 60_000) out.slowTools.push({ file: n, at: iso(lc.ts), what: name, seconds: Math.round((e.ts - lc.ts) / 1000), ...after(lc.ts) });
          break;
        }
        case 'model_call': {
          const model = str(d.model) || '（没记型号）';
          const m = perModel.get(model) || { ttft: [], total: [], prefix: [], cached: 0, input: 0 };
          if (num(d.ttftMs) > 0) m.ttft.push(num(d.ttftMs));
          if (num(d.totalMs) > 0) m.total.push(num(d.totalMs));
          if (num(d.sysChars) + num(d.toolChars) > 0) m.prefix.push(num(d.sysChars) + num(d.toolChars));
          m.cached += num(d.cachedTok);
          m.input += num(d.inTok) + num(d.cachedTok) + num(d.cacheWriteTok);
          perModel.set(model, m);
          break;
        }
        case 'turn.completed': {
          const text = str(d.text);
          if (THINK_RE.test(text)) out.thinkLeaks.push({ file: n, at: iso(e.ts), what: '回答正文里带着 <think>' });
          if (CJK.test(text) && endsWithEnglishNarration(text)) {
            const last = text.trim().split(/\n+/).pop() || '';
            out.englishTails.push({ file: n, at: iso(e.ts), what: maskForCheckup(last, 120) });
          }
          const st = turnStart.get(job);
          if (st) out.slowTurns.push({ file: n, at: iso(st), what: '一轮', seconds: Math.round((e.ts - st) / 1000), tools: turnTools.get(job) || 0, ...after(st) });
          break;
        }
        default:
          break;
      }
    }
  }
  out.slowTurns = out.slowTurns.sort((a, b) => b.seconds - a.seconds).slice(0, 5);
  out.slowTools = out.slowTools.sort((a, b) => b.seconds - a.seconds).slice(0, 5);
  out.failingTools = [...toolStat.entries()]
    .filter(([, t]) => t.fails > 0)
    .map(([tool, t]) => ({ tool, ...t }))
    .sort((a, b) => b.fails - a.fails || b.fails / b.calls - a.fails / a.calls)
    .slice(0, 8);
  out.models = [...perModel.entries()]
    .map(([model, m]) => ({
      model,
      calls: Math.max(m.total.length, m.ttft.length),
      ttftP50: pct(m.ttft, 50), ttftP90: pct(m.ttft, 90), totalP50: pct(m.total, 50), totalP90: pct(m.total, 90),
      prefixP50: pct(m.prefix, 50), cacheShare: m.input ? Math.round((m.cached / m.input) * 100) : 0,
    }))
    .sort((a, b) => b.calls - a.calls)
    .slice(0, 10);
  const minute = Math.floor(sinceTs / 60_000) * 60_000; // 摘录里的时刻记到分钟（UTC），按分钟比
  if (sinceTs > 0) out.countsSince = { loops: 0, crashes: 0, rawLeaks: 0, thinkLeaks: 0, englishTails: 0 };
  for (const k of ['loops', 'crashes', 'rawLeaks', 'thinkLeaks', 'englishTails'] as const) {
    if (out.countsSince) out.countsSince[k] = out[k].filter((f) => Date.parse(f.at.replace(' ', 'T') + ':00Z') >= minute).length;
    out.counts[k] = out[k].length; // 次数照全数报，摘录只留最新的 20 条（最新的会话日志排在前面）
    out[k] = out[k].slice(0, 20);
  }
  return out;
}
