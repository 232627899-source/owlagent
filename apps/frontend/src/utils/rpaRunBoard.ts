import { ui as uiText } from '../i18n/ui.js';
// RPA 面板·结果栏归谁写。同时可能有两个流程在跑（A 跑着时从横幅继续 B；停完 A 马上再跑一次 A），
// 每次执行各有一条连接在收步骤和结果，结果栏只有一个：各记各的，结果栏只显示最后开始的那次，不然步骤、输入和停止按钮会串到别的流程上。
import { computed, reactive, ref, watch, type ComputedRef, type Ref } from 'vue';
import type { Batch, Flow, RepairDraft, RunRecord, RunResult } from '../components/rpa/types';
import type { ApiError } from '../api/client';
import { oncePerKey, type ScopedPoller } from './asyncScope';
import { latestRanOf } from './rpaRunFmt';

export interface RunBoard {
  /** 结果栏里显示的那次执行。 */
  running: Ref<RunResult | null>;
  /** 忙的时候各流程的「执行」不能点。本页有流程在跑就忙，不管它是不是显示在结果栏里。 */
  busy: Ref<boolean>;
  /** 本页正连着、还没出结果的流程。 */
  here: Ref<Set<string>>;
  /** 后开始的在后，最后一个就是结果栏里显示的。 */
  runs: Array<{ result: RunResult }>;
}

export function createRunBoard(): RunBoard {
  return { running: ref<RunResult | null>(null), busy: ref(false), here: ref<Set<string>>(new Set()), runs: [] };
}

function show(board: RunBoard): void {
  const going = board.runs.filter((r) => r.result.status === 'running');
  board.running.value = board.runs.at(-1)?.result ?? null;
  board.here.value = new Set(going.map((r) => r.result.flow_id || ''));
  board.busy.value = going.length > 0;
}

/** 一次执行的写入口。 */
export interface RunSeat {
  /** 一步开始或落定：按引擎给的步号放，落定的原位替换开始时的占位。 */
  step: (step: RunResult['steps'][number]) => void;
  settle: (run: RunResult) => void;
  /** 没跑成。已经收到的步骤留着。 */
  fail: (error: string, extra?: Partial<RunResult>) => void;
  /** 后台没让跑（它正在执行中）：结果栏还给原来那次，它的步骤、结果都还在，等着填内容的照样能填。 */
  giveBack: () => void;
  /** 连接结束。返回这次自己的结果：批量运行靠它判断成败，不能去读结果栏，那里可能已经是别的流程。 */
  close: () => RunResult;
}

/** 结果栏换成这一次：新开始的执行，或一条停着等人填内容的记录。 */
export function openRun(board: RunBoard, first: RunResult): RunSeat {
  const before = board.runs.at(-1);
  const me = { result: reactive(first) as RunResult };
  board.runs = [...board.runs.filter((r) => r === before || r.result.status === 'running'), me];
  show(board);
  const settle = (run: RunResult): void => {
    me.result = reactive(run) as RunResult;
    show(board);
  };
  const fail: RunSeat['fail'] = (error, extra) => settle({ ...me.result, ...extra, status: 'failed', error });
  return {
    step(step) {
      const { steps } = me.result;
      steps[step.index ?? steps.length] = step;
    },
    settle,
    fail,
    giveBack() {
      board.runs = board.runs.filter((r) => r !== me);
      show(board);
    },
    close() {
      if (me.result.status === 'running') fail(uiText('和后台的连接断了，没有收到结果。流程可能还在跑，请看流程卡上有没有「停止」'), { lost: true });
      return me.result;
    },
  };
}

/**
 * 发起一次执行（ask），跟到它结束，步骤和结果都写进 seat。后台没让跑（它正在执行中）就返回原因，别的情况返回空串。
 * 读到一半连接断了，流程还在后台跑，不能写成失败：什么都不写，留给 seat.close() 说明。
 */
export async function followRun(seat: RunSeat, ask: () => Promise<Response>, flowName: string, onNotice: (text: string) => void): Promise<string> {
  let resp: Response;
  try {
    resp = await ask();
  } catch (e) {
    seat.fail((e as Error).message, { lost: true });
    return '';
  }
  if (!resp.ok || !resp.body) {
    const j = (await resp.json().catch(() => null)) as { error?: string } | null;
    const why = j?.error || uiText('执行失败（{0}）', [resp.status]);
    seat.fail(why);
    return resp.status === 409 ? why : '';
  }
  const reader = resp.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const got = await reader.read().catch(() => null);
    if (!got || got.done) return '';
    buf += dec.decode(got.value, { stream: true });
    let idx: number;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const line = buf.slice(0, idx).split('\n').find((l) => l.startsWith('data: '));
      buf = buf.slice(idx + 2);
      if (!line) continue;
      try {
        const ev = JSON.parse(line.slice(6)) as { type?: string; text?: string; step?: RunResult['steps'][number]; run?: RunResult; error?: string } & Pick<RunResult, 'files' | 'rpa_granted' | 'rpa_missing'>;
        if ((ev.type === 'step_start' || ev.type === 'step') && ev.step) seat.step(ev.step);
        else if (ev.type === 'notice' && ev.text) onNotice(ev.text);
        else if (ev.type === 'done' && ev.run) seat.settle({ ...ev.run, flow_name: ev.run.flow_name || flowName });
        else if (ev.type === 'error') seat.fail(ev.error || uiText('执行失败'), { files: ev.files, rpa_granted: ev.rpa_granted, rpa_missing: ev.rpa_missing });
      } catch { /* 坏帧忽略 */ }
    }
  }
}

/**
 * 点「执行」：先预检，再开跑。预检要一会儿，这期间同一个流程再点不算，不然双击会执行两次。
 * 一开跑就放开（之后由「忙」管），停完才能马上再点。预检有问题要用户先看的，go 由弹出的那张卡来调。
 */
export async function startOnce(starting: Set<string>, flowId: string, precheck: (go: () => void) => Promise<void>, run: () => Promise<unknown>): Promise<void> {
  let going: Promise<unknown> | undefined;
  await oncePerKey(starting, flowId, () => precheck(() => { going = run(); }));
  await going;
}

/**
 * 点了停止：ask 去问后台。真停成了，才把这个流程标成已停止、放开「忙」，返回空串。
 * 没停成就什么都不动（状态还是在跑，停止按钮留着），返回原因。
 */
export async function stopOnBoard(board: RunBoard, flowId: string, ask: () => Promise<{ ok?: boolean; error?: string }>): Promise<string> {
  const asked = board.runs.filter((r) => r.result.flow_id === flowId);
  try {
    const r = await ask();
    if (!r.ok) return r.error || uiText('后台没说原因，请再点一次「停止」');
  } catch (e) {
    return uiText('{0}。流程可能还在跑，请再点一次「停止」', [(e as Error).message]);
  }
  // 等回话的这会儿，可能已经收到最终结果，那就不改；这期间新开始的那次也不在 asked 里
  for (const { result } of asked) if (result.status === 'running') Object.assign(result, { status: 'stopped', error: uiText('已被您手动停止') }); // P1-01：手动停止是「已停止」不是「失败」
  show(board);
  return '';
}

/**
 * 流程列表。没查到就留着原来的，把原因交给 onFail：清成空的，用户会以为流程全丢了。
 * refresh＝悄悄刷新：不显示「加载中」，没查到就抛出原因，由调用的人决定怎么办。
 */
export function useFlowList(ask: () => Promise<{ flows?: Flow[]; error?: string }>, onFail: (why: string) => void): {
  flows: Ref<Flow[]>; loading: Ref<boolean>; failed: Ref<boolean>; load: () => Promise<void>; refresh: () => Promise<Flow[]>;
} {
  const flows = ref<Flow[]>([]);
  const loading = ref(true);
  const failed = ref(false); // 最近一次没查到
  let asked = 0;
  let shown = 0;
  async function refresh(): Promise<Flow[]> {
    const turn = ++asked;
    const r = await ask();
    if (r.error) throw new Error(r.error);
    const got = r.flows || [];
    if (turn > shown) { // 先问的后到，已经比屏幕上的旧了，不要
      shown = turn;
      flows.value = got;
      failed.value = false;
    }
    return got;
  }
  async function load(): Promise<void> {
    loading.value = true;
    try {
      await refresh();
    } catch (e) {
      failed.value = true;
      onFail(uiText('流程列表没查到：{0}', [(e as Error).message]));
    } finally {
      loading.value = false;
    }
  }
  return { flows, loading, failed, load, refresh };
}

/**
 * 有流程在后台跑、本页却没有它的连接（重新打开过面板、在别的窗口点的、连接断了）：它跑完了没人告诉这里，流程卡会一直停在「停止」。
 * 这时让 poller 隔几秒刷新一次列表，都跑完就停。停下来了、结果还没记完的也要接着查，不然卡片会停在更早那次的结果上。
 * 关掉过面板的批量运行也要一直查到它跑完：上一个跑完、下一个刚开始，这里收不到消息，不查的话下一个的流程卡上就没有「停止」。
 * 本页自己连着的不用查，跑完会收到结果。
 */
export function watchElsewhere(flows: Ref<Flow[]>, here: Ref<Set<string>>, batch: Ref<Batch | null>, poller: ScopedPoller): void {
  watch(() => flows.value.some((f) => (f.running || f.finishing) && !here.value.has(f.id)) || (batch.value?.done === false && !here.value.size), (yes) => { if (yes) poller.start(); else poller.stop(); }, { immediate: true });
}

/** 旧记录可能只写了最后一步的种类，没写这一步的状态。 */
function waitingStepOf(steps: RunResult['steps']) {
  const last = steps[steps.length - 1];
  return last?.kind === 'input.request' && !last.status ? last : [...steps].reverse().find((s) => s.status === 'waiting');
}

/**
 * 点「继续」之前：流程停在「请人输入」、这次又没有问过用户，就返回停下的那次，放进结果栏让他填。
 * 直接接着跑的话，后面步骤里的 ${input} 没有值，会把这几个字原样打出去，断点也用掉了。
 * 给过 input 才算问过。必填问题没回答时再展示这一问，不把普通回答当成要补填的密码。
 */
export function inputToAsk(flowId: string, flowName: string, runs: readonly RunRecord[], given: Record<string, unknown>): RunResult | null {
  const last = latestRanOf(runs);
  const steps = (last?.steps || []) as RunResult['steps'];
  if (last?.status !== 'waiting') return null;
  const step = waitingStepOf(steps);
  if (step?.kind !== 'input.request' || ('input' in given && (!step.input_required || String(given.input ?? '').trim()))) return null;
  return { flow_id: flowId, flow_name: flowName, status: 'waiting', steps, error: last.error, files: last.files };
}

/** 回答只属于当前这次运行、当前这一问。同一流程也会连续停下来问几次。 */
export function useWaitingInput(running: Ref<RunResult | null>) {
  const step = computed(() => running.value?.status === 'waiting' ? waitingStepOf(running.value.steps) : undefined);
  const waitingKind = computed(() => running.value?.status === 'waiting' ? step.value?.kind || 'approval.request' : '');
  const humanInput = ref('');
  watch([running, step, () => running.value?.flow_id, () => step.value?.id], () => { humanInput.value = ''; }, { flush: 'sync' });
  const answer = computed(() => {
    const secret = step.value?.input_secret === true;
    const required = step.value?.input_required === true;
    const trimmed = humanInput.value.trim();
    // 全是空白不算回答。密码本身的首尾空格得保留。
    return { secret, required, missing: required && !trimmed, value: trimmed ? (secret ? humanInput.value : trimmed) : undefined };
  });
  return { waitingKind, humanInput, answer };
}

/** 这一批批量运行，和是哪个账号起的。放在面板外面：关掉面板它照样往下跑，再打开要看得见、停得了。 */
const batchNow = ref<Batch | null>(null);
let batchOwner = '';

/** 打开面板时接上还没跑完的那一批。中途换过账号的不接，后面的也不跑了：再往下跑用的就是新账号的身份。 */
export function batchFor(user: string): Ref<Batch | null> {
  if (batchOwner !== user) {
    if (batchNow.value) batchNow.value.quit = true;
    batchNow.value = null;
    batchOwner = user;
  }
  return batchNow;
}

/** 点了进度卡上的 ✕：跑完的收走；没跑完的只折成一个小条，后面的还会接着跑，要能点回来看、点回来停。 */
export function closeBatch(batch: Ref<Batch | null>): void {
  if (batch.value?.done) batch.value = null;
  else if (batch.value) batch.value.folded = true;
}

/**
 * 批量运行：一个跑完才跑下一个。没收到结果（连接断了）的，先等后台说它不在跑了、结果也记完了，不然两个流程会同时动鼠标键盘。
 * 用户点了「后面的不跑了」（quit）：正在跑的这个不停，后面的不再开始；正在等的也不等了。
 */
export async function runBatch(batch: Ref<Batch | null>, picked: readonly Flow[], deps: {
  run: (f: Flow) => Promise<RunResult>;
  /** 去后台查一次流程列表，没查到要抛错。 */
  refresh: () => Promise<Flow[]>;
  stopOnFail: () => boolean;
  /** 两次查之间隔一会儿。 */
  wait: () => Promise<void>;
}): Promise<void> {
  const me = reactive({ k: 0, n: picked.length, current: '', items: [], done: false, startedAt: Date.now(), stoppedByFail: false, note: '', quit: false, folded: false }) as Batch;
  batch.value = me; // 换了账号 batch 会变空，所以下面只认 me
  const look = async (f: Flow): Promise<Flow | undefined> => (await deps.refresh()).find((x) => x.id === f.id);
  for (const f of picked) {
    if (me.quit) break;
    me.k += 1;
    me.current = f.name;
    // 开跑之前的「上次执行」是什么时候。页面上的列表可能是几小时前的，所以现查；没查到就是 null，断线以后不拿历史里的状态当结果
    const before = await look(f).then((now) => ({ at: now?.last_run?.at }), () => null);
    if (me.quit) break; // 查的这一会儿里点的
    const r = await deps.run(f);
    const got = r.lost ? await settled(f, r, before) : r;
    me.note = '';
    me.items.push({ name: f.name, status: got.status, brief: (got.error || '').slice(0, 80) });
    if (got.status === 'failed' && deps.stopOnFail()) { me.stoppedByFail = true; break; }
  }
  me.done = true;
  me.current = '';

  /** 等到这次真的结束，返回后台记下的结果。「上次执行」和开跑之前是同一次，就是这次没留下结果。 */
  async function settled(f: Flow, r: RunResult, before: { at?: number } | null): Promise<{ status: string; error?: string }> {
    for (;;) {
      if (me.quit) return { status: 'lost', error: r.error };
      try {
        const now = await look(f);
        if (!now?.running && !now?.finishing) {
          const last = now?.last_run;
          return before && last?.status && last.at !== before.at ? { status: last.status } : { status: 'failed', error: now?.last_refused || r.error };
        }
        me.note = uiText('和后台的连接断过，正在等「{0}」跑完，再跑下一个。要停它，请点流程卡上的「停止」', [f.name]);
      } catch {
        me.note = uiText('连不上后台，还不知道「{0}」跑完没有。连上以后会接着往下跑', [f.name]);
      }
      await deps.wait();
    }
  }
}

/** 一个流程的 AI 修复：正在问或正在采纳、给出的建议、没成的原因。 */
export interface Repair { busy: boolean; draft: RepairDraft | null; err: string }

/**
 * AI 修复按流程各记各的，repair 是结果栏里这个流程的那份。
 * 等建议要一两分钟，这期间结果栏可能换成别的流程：只记一份的话，A 的建议会显示在 B 下面，用户以为在修 B，改的却是 A。
 * repairing 做一件事（问建议、采纳），同一个流程正忙就不再做一遍。
 */
export function useRepairs(running: Ref<RunResult | null>): { repair: ComputedRef<Repair>; repairing: (flowId: string, work: (me: Repair) => Promise<void>) => Promise<void> } {
  const all = ref<Record<string, Repair>>({});
  const repair = computed<Repair>(() => all.value[running.value?.flow_id || ''] || { busy: false, draft: null, err: '' });
  async function repairing(flowId: string, work: (me: Repair) => Promise<void>): Promise<void> {
    all.value[flowId] ??= { busy: false, draft: null, err: '' };
    const me = all.value[flowId];
    if (me.busy) return;
    me.busy = true;
    me.err = '';
    try {
      await work(me);
    } catch (e) {
      me.err = (e as Error).message;
    } finally {
      me.busy = false;
    }
  }
  return { repair, repairing };
}

/** 一步试跑的结果，显示在这张步骤卡上。 */
export interface StepTrial { busy: boolean; text: string; ok: boolean }

/**
 * 编排器「试跑此步」。浏览器这头不限时（timeoutMs 0）：到点断开的话，后台那一份还在跑、还在花钱，用户照提示重试就成了两份一起跑。
 * 卡住要不要中断由后台判断。
 */
export async function trialStep(
  post: (path: string, body: unknown, opts: { timeoutMs: number }) => Promise<{ result?: { status?: string; detail?: string }; error?: string }>,
  step: unknown,
): Promise<StepTrial> {
  try {
    const { result = {}, error } = await post('/api/rpa/try-step', { step }, { timeoutMs: 0 });
    const ok = result.status === 'succeeded';
    return { busy: false, text: `${ok ? '✓' : '✗'} ${(result.detail || error || '').slice(0, 160)}`, ok };
  } catch (e) {
    const { message, status } = e as ApiError;
    return { busy: false, text: `✗ ${message}${status ? '' : uiText('。这一步可能还在后台跑，请先核对它做到了哪里，再决定要不要重试')}`, ok: false }; // 没有状态码＝连接断了，不是后台说没成
  }
}
