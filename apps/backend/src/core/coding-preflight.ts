import { buildCodingProviders, runEngineChatText } from './engine-run.js';
import type { ModelStore } from '../models/store.js';

/**
 * 「编程大模型真实可用自测」——用户 2026-06-20：「编程大模型按照官方文档要求配置好后，你都要真实
 * 测试一下是否可用」。不靠"配了就当能用"的假设，而是**真发一次最小请求**逐家拨号：连得上、能回话＝可用；
 * 报错/超时/空回＝不可用，并如实给出原因。
 *
 * 关键设计（为什么这样才算"真实测试"）：
 *  ① 走**真引擎路径** runEngineChatText（spawn `python -m owlagent_engine.cli chat`）——与真正聊天时一模一样，
 *     连"编程参数"（温度/思考/推理强度，见 coding-profile + 引擎消费）都照样下发，测的就是编程链本身。
 *  ② **逐家单独测**：每次只把**一个** provider 放进 providers 链——引擎没有回退可掩盖，这家连不上就如实
 *     报这家挂（整链一起测会被自动降级糊住，第一个挂了你也看不出来）。
 *  ③ runChat **可注入**：默认＝真 runEngineChatText（真连网）；门禁里换成假桩，离线就能把"汇总/单条判定/
 *     超时/空回/报错"全验死，绝不真连模型。
 *
 * 纯装配 + 注入：除"读模型配置 + 发探测请求"外无副作用；任何一家探测异常都被收进该家的 {ok:false,error}，
 * 绝不抛、绝不让一家挂拖垮整次自测。
 */

/** 单家探测结果。 */
export interface CodingProbeResult {
  /** 在编程链里的次序（0＝主力，越小越优先）。 */
  index: number;
  /** 编程家族（anthropic/deepseek/doubao…，见 coding-profile.CodingFamily）。 */
  family: string;
  /** 人话标签（供汇报/前端展示）。 */
  label: string;
  /** 通道类型。 */
  type: string;
  /** 实测用的模型名。 */
  model: string;
  /** 是否可用（连上且有回话）。 */
  ok: boolean;
  /** 本次往返耗时（毫秒）。 */
  ms: number;
  /** 可用时回话的前 60 字（截断，证明真回了话）。 */
  reply?: string;
  /** 不可用时的原因（报错/超时/空回）。 */
  error?: string;
  /**
   * 是否「实测会调用工具」——编程跑代码（写文件 / run_command）全靠模型会发起工具调用。
   * 探测时开了一个**只读**工具（list_dir）并请模型调用它：true＝真观察到它发起了工具调用（可放心做"写→跑→改"）；
   * false＝连得上、能回话、但这次没去调工具（少数推理版如 deepseek-reasoner 天生不支持工具调用，编程时可能"只写不跑"）。
   * 仅在 ok 时有意义；undefined＝没测到（不可用/未拨号）。
   */
  toolUse?: boolean;
}

/** 整次自测报告。 */
export interface CodingPreflightReport {
  /** 是否有编程链可测（配了至少一个可用强编程模型）。false＝压根没配，谈不上测。 */
  configured: boolean;
  /** 测了几家。 */
  total: number;
  /** 其中几家可用。 */
  okCount: number;
  /** 逐家结果（按编程链次序）。 */
  results: CodingProbeResult[];
}

/** 注入点：跑一次引擎 chat、取正文/错误/**是否调过工具**（默认＝真 runEngineChatText）。timeoutMs 透传给真引擎以杀超时子进程。 */
export type RunChatFn = (
  payload: unknown,
  opts?: { timeoutMs?: number },
) => Promise<{ text: string; error?: string; toolCalled?: boolean }>;

/** 家族 → 人话标签。未登记的家族原样显示（绝不丢信息）。 */
const FAMILY_LABEL: Record<string, string> = {
  anthropic: 'Anthropic（API Key）',
  openai: 'OpenAI（API Key）',
  deepseek: 'DeepSeek',
  glm: '智谱 GLM',
  kimi: 'Kimi',
  minimax: 'MiniMax',
  doubao: '火山方舟·豆包',
  ollama: '本地模型',
  generic: '通用兼容',
};

/**
 * 默认探测语：一句话同时验两件事——①「连得上、能回话」（拿到回复即可用）；②「会不会调用工具」（编程跑代码的命门）。
 * 故请模型先真的调用一次**只读**工具（list_dir），再回两个字。能调工具的会发起工具调用、纯聊天/推理版只会用文字答——由此分辨。
 */
export const PROBE_PROMPT =
  '这是一次工具调用能力自测。请先**调用 list_dir 工具**列出当前目录（参数 path 留空即可），' +
  '务必真的发起这一次工具调用、不要仅用文字描述；调用完成后回复两个字：可用。';
/** 单家探测超时（毫秒）：海外通道走 VPN 可能偏慢，给足 30s；超时即判不可用（如实说超时）。 */
export const PROBE_TIMEOUT_MS = 30000;

/**
 * 逐家拨号自测整条编程链。纯装配；runChat 可注入便于离线门禁。
 * 编程链为空（没配出可用强编程模型）→ configured:false，绝不假装测了。
 */
export async function preflightCodingProviders(
  modelStore: ModelStore,
  username: string,
  opts: { runChat?: RunChatFn; prompt?: string; timeoutMs?: number } = {},
): Promise<CodingPreflightReport> {
  const runChat = opts.runChat || runEngineChatText;
  const prompt = opts.prompt || PROBE_PROMPT;
  const timeoutMs = opts.timeoutMs ?? PROBE_TIMEOUT_MS;

  const chain = buildCodingProviders(modelStore, username) as Array<Record<string, unknown>>;
  if (!chain.length) return { configured: false, total: 0, okCount: 0, results: [] };

  // 各家相互独立、并发拨号（每家各 spawn 一个引擎子进程；一般就几家、无碍）。
  const results = await Promise.all(chain.map((p, i) => probeOne(p, i, runChat, prompt, timeoutMs)));
  const okCount = results.filter((r) => r.ok).length;
  return { configured: true, total: results.length, okCount, results };
}

/** 测一家：只把这一个 provider 放进链（无回退可掩盖），发探测语，按"报错/超时/空回/有回话"判定。 */
async function probeOne(
  provider: Record<string, unknown>,
  index: number,
  runChat: RunChatFn,
  prompt: string,
  timeoutMs: number,
): Promise<CodingProbeResult> {
  const family = String(provider.codingFamily || 'generic');
  const label = FAMILY_LABEL[family] || family;
  const type = String(provider.type || '');
  const model = String(provider.model || '');
  const started = Date.now();
  // 单条链：只此一家，引擎没有回退可掩盖——这家连不上就如实报这家挂。
  // 同时开一个**只读**工具（allow_fs_read → list_dir，最小权限、零副作用）给模型可调：是否真去调正是要测的——
  //   不开工具就永远测不出工具能力（今天的自测就是没开工具、只问一句话，故"会不会调工具"一直测不到）。
  const payload = { providers: [provider], messages: [{ role: 'user', content: prompt }], allow_fs_read: true };

  let res: { text: string; error?: string; toolCalled?: boolean };
  try {
    // 双保险：① 把 timeoutMs 透传给 runChat（真引擎据此杀超时子进程，绝不留僵尸）；
    //         ② 外层 withTimeout 兜住"runChat 自己不守时"的情形（如门禁里的假桩），保证报告一定有界。
    res = await withTimeout(runChat(payload, { timeoutMs }), timeoutMs);
  } catch (e) {
    return { index, family, label, type, model, ok: false, ms: Date.now() - started, error: (e as Error).message };
  }
  const ms = Date.now() - started;
  const reply = (res.text || '').trim();
  if (res.error) return { index, family, label, type, model, ok: false, ms, error: res.error, reply: reply || undefined };
  if (!reply) {
    return {
      index, family, label, type, model, ok: false, ms,
      error: '已连接，但没有返回任何内容。若使用推理模型，请先提高输出上限或降低推理强度，再检查型号和额度。',
    };
  }
  // 连上能回话＝可用；再如实记下「这次有没有真去调工具」（编程跑代码必备的能力，绝不把"能聊天"误当"能跑代码"）。
  return { index, family, label, type, model, ok: true, ms, reply: reply.slice(0, 60), toolUse: res.toolCalled === true };
}

/** 给 promise 套超时：超时则 reject（不杀子进程，引擎自己会收尾；探测偶发悬挂不拖死本次自测）。 */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`探测超时（>${Math.round(ms / 1000)}s），未连上`)), ms);
    p.then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e as Error); },
    );
  });
}

/** 把报告渲染成给用户看的人话小结（供接口返回/对话播报/前端展示）。 */
export function summarizeCodingPreflight(report: CodingPreflightReport): string {
  if (!report.configured) {
    return '还没配置可用的「编程大模型」。请先在模型设置里配好 GLM / DeepSeek / 火山方舟 等强编程模型，再来检测可用性。';
  }
  const lines: string[] = [`编程模型可用性检测：${report.okCount}/${report.total} 家可用`];
  let anyNoTool = false;
  for (const r of report.results) {
    const tag = r.ok ? '✅ 可用' : '❌ 不可用';
    const detail = r.ok ? `${r.ms}ms` : r.error || '未知原因';
    // 可用的还要看「会不会调用工具」——编程跑代码必须会调工具；本次没调到的如实标黄（绝不让"能聊天"被误当成"能跑代码"）。
    let toolNote = '';
    if (r.ok && typeof r.toolUse === 'boolean') {
      if (r.toolUse) {
        toolNote = '，✓ 实测会调用工具';
      } else {
        toolNote = '，⚠ 本次未调用工具（编程可能"只写不跑"）';
        anyNoTool = true;
      }
    }
    lines.push(`${r.index + 1}. ${r.label}（${r.model}）— ${tag}：${detail}${toolNote}`);
  }
  if (report.okCount === 0) {
    lines.push('');
    lines.push('全部不可用，通常是：① 海外通道要开 VPN；② 密钥/额度/模型名有误。请逐条核对后重测。');
  }
  if (anyNoTool) {
    lines.push('');
    lines.push(
      '注：「会调用工具」＝模型能真去写文件 / 跑命令（编程"写→跑→改"全靠它）。标⚠ 的这次没调到工具，多为推理版（如 deepseek-reasoner）天生不支持工具调用——编程请改用支持工具调用的模型（如 deepseek-chat）。',
    );
  }
  return lines.join('\n');
}
