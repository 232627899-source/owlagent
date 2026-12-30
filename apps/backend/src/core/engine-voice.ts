import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import os from 'node:os';
import { onChildLines, engineSpawnConfig, jsonSize, scaleTimeout, stopEngineChild } from './engine-run.js';
import { runEngineOnce } from './engine-once.js';
import { engineEnv } from './proxy.js';
import { trackEngineChild } from '../runtime/engine-pids.js';
import { FairGate, withFairSlot, type CreativeClient } from './fair-gate.js';

type Reply<T> = { data?: T; error?: string };
type Text = { text?: string };
type VoiceList = { source?: string; voices?: Array<{ id?: string; label?: string; default?: boolean }> };
type Options = { timeoutMs?: number; owner?: string; client?: CreativeClient };
type TranslateOptions = Options & { onDelta?: (text: string) => void };
type Command = 'tts' | 'translate-savedoc' | 'translate' | 'asr' | 'tts-voices' | 'tts-clone';

function concurrency(env: string): number {
  const explicit = Number(process.env[env]);
  if (Number.isSafeInteger(explicit) && explicit > 0) return Math.min(16, explicit);
  const capacity = Math.min(os.availableParallelism(), os.totalmem() / 2 ** 30);
  return Math.max(1, Math.min(4, Math.floor(capacity / 2)));
}

let voiceGate: FairGate | undefined;
let translationGate: FairGate | undefined;

async function once<T extends object>(
  command: Command, payload: unknown, opts: Options, timeoutMs: number, label: string, fallbackError: string,
): Promise<Reply<T>> {
  let data: T | undefined;
  const execute = () => runEngineOnce<T>({
    args: [command], payload, timeoutMs: opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : timeoutMs,
    label, fallbackError, client: opts.client,
    onEvent(ev) {
      if (ev.type === 'result' && ev.data && typeof ev.data === 'object' && !Array.isArray(ev.data)) data = ev.data as T;
    },
    pick: () => data,
  });
  try {
    // 常驻翻译的退回路径已占有独立名额，不再嵌套获取语音名额。
    if (command === 'translate') return { data: await execute() };
    voiceGate ??= new FairGate(concurrency('OWLAGENT_VOICE_CONCURRENCY'));
    return { data: await withFairSlot(voiceGate, opts.owner || 'local', execute, opts.client) };
  } catch (e) {
    return { error: e instanceof Error ? e.message : fallbackError };
  }
}

export function runEngineTts(payload: unknown, opts: Options = {}) {
  return once<{ b64?: string; mime?: string; ext?: string }>(
    'tts', payload, opts, scaleTimeout(180000, jsonSize(payload)), '语音合成', '语音没产出');
}

export function runEngineMd2Docx(payload: unknown, opts: Options = {}) {
  return once<{ b64?: string; ext?: string }>(
    'translate-savedoc', payload, opts, scaleTimeout(60000, jsonSize(payload)), '保存 Word', '存 Word 没产出');
}

export function runEngineAsr(payload: unknown, opts: Options = {}) {
  return once<Text>('asr', payload, opts, 90000, '语音识别', '语音没识别出文字');
}

export function runEngineTtsVoices(payload: unknown, opts: Options = {}) {
  return once<VoiceList>('tts-voices', payload, opts, 30000, '获取音色列表', '没取到音色列表');
}

export function runEngineTtsClone(payload: unknown, opts: Options = {}) {
  return once<{ voiceId?: string }>('tts-clone', payload, opts, 300000, '声音克隆', '声音克隆没成功');
}

interface Translation {
  id: number;
  onDelta?: (text: string) => void;
  finish: (result: Reply<Text>) => void;
}

interface TranslateWorker {
  child: ChildProcessWithoutNullStreams;
  active?: Translation;
  idle?: NodeJS.Timeout;
}

const workers = new Set<TranslateWorker>();
const stopping = new Set<Promise<void>>();
let sequence = 0;

function retire(worker: TranslateWorker, error: string) {
  if (!workers.delete(worker)) return;
  clearTimeout(worker.idle);
  const child = worker.child;
  const active = worker.active;
  if (child.exitCode != null || child.signalCode != null) {
    active?.finish({ error });
    return;
  }
  // 把清理中的子进程计入当前名额，直到退出才派发下一条，防止连续取消堆积进程。
  const stopped = new Promise<void>(resolve => {
    child.once('close', resolve);
    void stopEngineChild(child).then(() => {
      if (child.exitCode != null || child.signalCode != null || !child.pid) resolve();
      else setTimeout(resolve, 1500).unref();
    }, () => resolve());
  }).finally(() => {
    stopping.delete(stopped);
    active?.finish({ error });
  });
  stopping.add(stopped);
}

export async function stopTranslateWorkers() {
  for (const worker of workers) retire(worker, '翻译服务已停止');
  await Promise.all(stopping);
}

function ensureTranslateWorker(): TranslateWorker | undefined {
  for (const worker of workers) {
    if (worker.active) continue;
    if (worker.child.exitCode != null || worker.child.signalCode != null || !worker.child.stdin.writable) {
      retire(worker, '翻译进程已停止');
      continue;
    }
    clearTimeout(worker.idle);
    return worker;
  }
  const { engineDir, py, childEnv } = engineSpawnConfig();
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(py, ['-m', 'owlagent_engine.cli', 'translate-serve'], { cwd: engineDir, env: childEnv, windowsHide: true });
  } catch {
    return;
  }
  const worker: TranslateWorker = { child };
  workers.add(worker);
  const lost = () => retire(worker, '翻译进程意外退出，请重试');
  child.once('error', lost);
  child.stdin.on('error', lost);
  child.stderr.resume();
  trackEngineChild(child);
  const consume = (line: string) => {
    const active = worker.active;
    if (!active || !line || !workers.has(worker)) return;
    let ev: { type?: string; _request_id?: number; text?: string; data?: Text; error?: string };
    try { ev = JSON.parse(line); } catch { return; } // 非协议输出不消耗正在执行的请求
    if (!ev || ev._request_id !== active.id) return;
    if (ev.type === 'delta' && typeof ev.text === 'string') {
      try { active.onDelta?.(ev.text); } catch { /* 客户端已离开，不能把译文交给下一位 */ }
    } else if (ev.type === 'result') {
      active.finish(typeof ev.data?.text === 'string' ? { data: ev.data } : { error: '翻译没产出' });
    } else if (ev.type === 'error') {
      active.finish({ error: typeof ev.error === 'string' && ev.error || '翻译失败' });
    }
  };
  const reader = onChildLines(child.stdout, consume);
  child.once('close', () => {
    consume(reader.takeRest().trim());
    lost();
  });
  return worker;
}

/** 每个进程一次只发一个请求。排队时不写入 Python 管道，超时或取消只回收该请求的进程。 */
export function runEngineTranslate(payload: unknown, opts: TranslateOptions = {}): Promise<Reply<Text>> {
  translationGate ??= new FairGate(concurrency('OWLAGENT_TRANSLATE_CONCURRENCY'));
  return withFairSlot<Reply<Text>>(translationGate, opts.owner || 'local', async () => {
    const timeoutMs = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : scaleTimeout(60000, jsonSize(payload));
    const id = ++sequence;
    const input = JSON.stringify({ ...(payload as Record<string, unknown>), _env: engineEnv(), _request_id: id }) + '\n';
    const worker = ensureTranslateWorker();
    if (!worker) return once<Text>('translate', payload, opts, timeoutMs, '翻译', '翻译没产出');
    return new Promise<Reply<Text>>((resolve) => {
      const abort = () => retire(worker, '翻译已取消');
      const timer = setTimeout(() => retire(worker, '翻译超时，请稍后重试'), timeoutMs);
      worker.active = {
        id, onDelta: opts.onDelta,
        finish(result) {
          if (worker.active?.id !== id) return;
          worker.active = undefined;
          clearTimeout(timer);
          opts.client?.off('close', abort);
          if (workers.has(worker)) {
            // 没有活跃翻译时退出，避免多名同事同时使用后一直保留全部 Python 进程。
            worker.idle = setTimeout(() => retire(worker, '翻译空闲'), 120_000);
            worker.idle.unref();
          }
          resolve(result);
        },
      };
      opts.client?.once('close', abort);
      try { worker.child.stdin.write(input); }
      catch { retire(worker, '翻译请求写入失败'); }
    });
  }, opts.client).catch(e => ({ error: e instanceof Error ? e.message : '翻译失败' }));
}

/** 引擎产出的图片事件（studio-cover / studio-poster）：b64 为图片字节的 base64（合成 LOGO/水印后可能变 jpeg）。 */
export interface EngineImage {
  b64?: string;
  mime?: string;
  url?: string;
}

/** 一次 studio 子命令的产出：封面/海报走 images，字幕/分析/剪辑走 data，海报另附一条设计说明 status；失败 error。 */
export interface StudioResult {
  images?: EngineImage[];
  data?: Record<string, unknown>;
  status?: string;
  error?: string;
  reason?: string; // 引擎失败的机器可判原因（如 no_timing / extract_failed），供路由分流处置
  transcript?: string; // 只识别出整段文字但没逐句时间轴时，把识别到的文字如实带回（别让用户白录一场）
  title?: string; // 智能海报：随 image 事件带回的「真正印到海报上的主标题」（AI 通读全片总结的那个），前端把它当干净文字显给用户看
}
