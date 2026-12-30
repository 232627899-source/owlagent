import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
// 语音与翻译运行封装族已拆到 ./engine-voice.ts（2026-08-23）；这里再导出全家（消费方 import 路径不变）。
export {
  runEngineTts, runEngineTranslate, runEngineAsr, runEngineTtsVoices, runEngineTtsClone, runEngineMd2Docx,
} from './engine-voice.js';
export type { StudioResult, EngineImage } from './engine-voice.js';
import type { StudioResult, EngineImage } from './engine-voice.js';

import fs from 'node:fs';
import { swallow } from './swallow.js';
import path from 'node:path';
import { PROGRAM_ROOT, resolveAppDataRoot, resolveDataRoots, residentWorkerIdleTtlMs } from '../config/paths.js';
import { componentsDir } from './platform/components-dir.js';
import { getSystemProxy, engineEnv } from './proxy.js';
import { acquireEngineSlot, withCreativeSlot, type CreativeClient } from './fair-gate.js'; // 创作台重活过全后端同一道公平名额池（2026-09-16 用户拍板「只给重活排队」）
import type { ModelStore } from '../models/store.js';
import { codingProfile } from '../models/coding-profile.js';
import { hasRoleModel, pickRoleModel, resolveChatDefault } from '../models/model-kinds.js';
import { reasoningParamsField } from '../models/reasoning.js'; // 输入栏「对话推理档」：按当前模型的原生参数挂（各家各的字段）
import { keyHealthStatus } from '../models/health-state.js'; // 链条目带上最近一次密钥巡检结论（会诊试运行用·2026-09-27 本机自检 F-08）
import { classifyCodingTask } from './coding-intent.js';
import { internalToken } from './internal-token.js';
import { stripThink } from './text-clean.js';
import { conversationScope, hexSafeSeg } from './strbits.js';
import { descendantsOf, killPosixTree, posixProcessTable } from '../runtime/posix-process.js';
import { enterBackground } from '../runtime/inflight.js';
import { ENGINE_WATCHDOG_TICK_MS, startEngineNoProgressWatchdog, type NoProgressWatcher } from './no-progress.js';
import { trackEngineChild, killProcessTree } from '../runtime/engine-pids.js'; // T94：引擎子进程 pid 台账；S-03：超时杀整棵进程树（不杀树会把 ffmpeg 孙进程留成孤儿）
import { UsageAcc, parseUsageEvent, type UsageRecordBits } from '../chat/usage-collect.js'; // T146：模型调用维度台账（六面共用一把尺）
import { localModelName } from '../models/local-deploy.js'; // 取文本型调用顺带收下「拉好的本地模型」名（归一同一处）

/**
 * 共享的「引擎单次对话」调用（一次性、只取正文）。供工作组多 AI 回复等复用——
 * 与微信网关里的 runEngineChat 同款 spawn 写法，但独立成模块、不动既有网关/chat 代码（净室、互不影响）。
 *
 * 纯标准库 child_process；UTF-8 + Windows PATH 大小写修正 + 系统代理透传（与各处一致）。
 */

/** 健康检查只定位程序根下的引擎，不需要解析解释器、查询系统代理或生成子进程环境。 */
export function engineDirectory(root = PROGRAM_ROOT): string {
  return path.join(root, 'engine');
}

/**
 * 引擎解释器解析（单源·2026-09-14）：OWLAGENT_PYTHON 显式指定（打包安装里启动器必设）→
 *   仓库内受控 venv（engine/.venv·开发机/CI 的标准口径，与 scripts/engine-python.mjs 同一优先级）→
 *   PATH 里的 'python'（兜底）。
 *   此前只有「env → PATH」两级：干净环境（CI 干净克隆/同事没建过 venv 的开发机）会落到**裸**全局 python，
 *   引擎相关调用成片失败（2026-09-14 远端 CI 实证：常驻进程路/超时参数/_env/多轮监听四条全红在裸 python）。
 */
/** 校验虚拟环境是否属于当前机器（直接拷贝目录到同事电脑时，pyvenv.cfg 里的 home/executable 指向原电脑路径，启动即报 106 秒退）。 */
function isLocalVenvUsable(venvDir: string, venvPy: string): boolean {
  try {
    if (!fs.existsSync(venvPy)) return false;
    const cfgFile = path.join(venvDir, 'pyvenv.cfg');
    if (!fs.existsSync(cfgFile)) return true;
    const cfg = fs.readFileSync(cfgFile, 'utf-8');
    const home = /^\s*home\s*=\s*(.+?)\s*$/m.exec(cfg)?.[1];
    if (home && !fs.existsSync(home)) return false;
    const exe = /^\s*executable\s*=\s*(.+?)\s*$/m.exec(cfg)?.[1];
    if (exe && !fs.existsSync(exe)) return false;
    return true;
  } catch {
    return false;
  }
}

type EnginePythonCacheEntry = {
  py: string;
  /** 常驻后端的热路径不重复触碰磁盘。到期后再做一次完整有效性检查。 */
  validatedAt: number;
  /** 虚拟环境配置的快照。用依赖路径和配置文件时间戳校验，避免把失效的 venv 留在常驻后端里。 */
  venvDir?: string;
  cfgPath?: string;
  cfgExists?: boolean;
  cfgMtimeMs?: number;
  cfgSize?: number;
  dependencies?: string[];
};

const enginePythonCache = new Map<string, EnginePythonCacheEntry>();

type EngineDataRootsCacheEntry = {
  key: string;
  roots: { appDataRoot: string; agentDataRoot: string };
  resolvedAt: number;
};

let engineDataRootsCache: EngineDataRootsCacheEntry | null = null;

function engineDataRootsForSpawn(): { appDataRoot: string; agentDataRoot: string } {
  const key = [
    PROGRAM_ROOT,
    process.platform,
    process.env.OWLAGENT_APP_DATA || '',
    process.env.OWLAGENT_AGENT_DATA || '',
  ].join('\0');
  const now = Date.now();
  // The portable marker is a process-layout marker. Reuse the paired roots for
  // the short spawn burst while still invalidating immediately when either data
  // env changes. Public path resolvers keep their dynamic semantics.
  if (engineDataRootsCache && engineDataRootsCache.key === key && now - engineDataRootsCache.resolvedAt < 5_000) {
    return engineDataRootsCache.roots;
  }
  const roots = resolveDataRoots({ ensure: false });
  const value = { appDataRoot: roots.appDataRoot, agentDataRoot: roots.agentDataRoot };
  engineDataRootsCache = { key, roots: value, resolvedAt: now };
  return value;
}

function enginePythonCacheKey(baseRoot: string): string {
  return `${process.platform}\0${baseRoot}\0${(process.env.OWLAGENT_PYTHON || '').trim()}`;
}

function readVenvCacheEntry(venvDir: string, venvPy: string): EnginePythonCacheEntry | null {
  if (!isLocalVenvUsable(venvDir, venvPy)) return null;
  const cfgPath = path.join(venvDir, 'pyvenv.cfg');
  let cfgExists = false;
  let cfgMtimeMs: number | undefined;
  let cfgSize: number | undefined;
  const dependencies: string[] = [];
  try {
    const stat = fs.statSync(cfgPath);
    cfgExists = true;
    cfgMtimeMs = stat.mtimeMs;
    cfgSize = stat.size;
    const cfg = fs.readFileSync(cfgPath, 'utf-8');
    for (const value of [
      /^\s*home\s*=\s*(.+?)\s*$/m.exec(cfg)?.[1],
      /^\s*executable\s*=\s*(.+?)\s*$/m.exec(cfg)?.[1],
    ]) {
      if (value) dependencies.push(value);
    }
  } catch {
    // pyvenv.cfg is optional for a usable environment. Keep the absence in the snapshot.
  }
  return { py: venvPy, validatedAt: Date.now(), venvDir, cfgPath, cfgExists, cfgMtimeMs, cfgSize, dependencies };
}

function isCachedEnginePythonUsable(entry: EnginePythonCacheEntry): boolean {
  if (Date.now() - entry.validatedAt < 30_000) return true;
  try {
    if (!fs.existsSync(entry.py)) return false;
    if (entry.cfgPath) {
      const cfgExists = fs.existsSync(entry.cfgPath);
      if (cfgExists !== Boolean(entry.cfgExists)) return false;
      if (cfgExists) {
        const stat = fs.statSync(entry.cfgPath);
        if (stat.mtimeMs !== entry.cfgMtimeMs || stat.size !== entry.cfgSize) return false;
      }
    }
    const usable = (entry.dependencies || []).every((dependency) => fs.existsSync(dependency));
    if (usable) entry.validatedAt = Date.now();
    return usable;
  } catch {
    return false;
  }
}

export function resolveEnginePython(rootOverride?: string): string {
  const envPy = (process.env.OWLAGENT_PYTHON || '').trim();
  if (envPy) return envPy;
  const baseRoot = rootOverride || PROGRAM_ROOT;
  const cacheKey = enginePythonCacheKey(baseRoot);
  const cached = enginePythonCache.get(cacheKey);
  if (cached && isCachedEnginePythonUsable(cached)) return cached.py;
  if (cached) enginePythonCache.delete(cacheKey);
  const venvDir = path.join(engineDirectory(baseRoot), '.venv');
  const venvPy = process.platform === 'win32'
    ? path.join(venvDir, 'Scripts', 'python.exe')
    : path.join(venvDir, 'bin', 'python');
  const venvEntry = readVenvCacheEntry(venvDir, venvPy);
  if (venvEntry) {
    venvEntry.validatedAt = Date.now();
    enginePythonCache.set(cacheKey, venvEntry);
    return venvEntry.py;
  }
  const relBundled = process.platform === 'win32'
    ? path.join('runtime', 'python', 'python.exe')
    : path.join('runtime', 'python', 'bin', 'python3');
  const bundledCandidates = [path.join(baseRoot, relBundled)];
  if (path.basename(baseRoot).toLowerCase() === 'app') {
    bundledCandidates.push(path.join(path.dirname(baseRoot), relBundled));
  }
  for (const c of bundledCandidates) {
    try {
      if (fs.existsSync(c)) {
        enginePythonCache.set(cacheKey, { py: c, validatedAt: Date.now() });
        return c;
      }
    } catch { /* 查不到就看下一个 */ }
  }
  // macOS / 多数 Linux 只有 python3 这个名字（与 scripts/engine-python.mjs 的 GLOBAL_PYTHON 同口径）。
  return process.platform === 'win32' ? 'python' : 'python3';
}

/** 把引擎启动报错转成用户看得懂的中文说明（重点覆盖跨电脑直接拷贝后缺 Python 的情况）。 */
export function formatEngineStartError(err: Error): string {
  const code = (err as NodeJS.ErrnoException)?.code;
  if (code === 'ENOENT') {
    return `未找到可用的 Python 运行环境（${err.message}）。如果是从别的电脑直接拷贝过来的文件夹，请一并拷入 runtime/python 目录，或在本机安装 Python（版本要求见说明文档的「环境要求」）后再试。`;
  }
  return '引擎启动失败：' + err.message;
}

/** 退出码 106（Windows 虚拟环境壳找不到原电脑 Python）/ 9009（命令不存在）给出明确修复办法，其余走原有提示。 */
export function formatEngineExitNotice(code: number | null, fallback: string): string {
  if (code === 106 || code === 9009) {
    return `Python 运行环境未能正常启动（退出码 ${code}）。如果是从别的电脑直接拷贝过来的目录，原电脑的 engine/.venv 虚拟环境不能跨电脑共用；请放入随包的 runtime/python 目录，或在本机安装 Python（版本要求见说明文档的「环境要求」）后再试。`;
  }
  return fallback;
}

export function engineSpawnConfig(): { engineDir: string; py: string; childEnv: NodeJS.ProcessEnv } {
  const engineDir = engineDirectory();
  const py = resolveEnginePython();
  const childEnv: NodeJS.ProcessEnv = { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' };
  if (!childEnv.PATH && childEnv.Path) childEnv.PATH = childEnv.Path;
  // Python 在 engine 目录中启动，显式给出的相对路径应按后端的工作目录解释。
  if (childEnv.OWLAGENT_COMPONENTS_DIR?.trim()) childEnv.OWLAGENT_COMPONENTS_DIR = componentsDir();
  const localMM = childEnv.OWLAGENT_LOCAL_MM_DIR?.trim();
  if (localMM) childEnv.OWLAGENT_LOCAL_MM_DIR = path.resolve(localMM);
  const sysProxy = getSystemProxy();
  if (sysProxy) childEnv.OWLAGENT_PROXY = sysProxy;
  const token = internalToken(); // 内部令牌不在 process.env 里（免得别的子进程也带上），只在这里交给引擎
  if (token) childEnv.OWLAGENT_INTERNAL_TOKEN = token;
  // 引擎自己不读「用户目录」里给同版本 Python 装的第三方库（2026-09-27）：随包精简版 Python 默认先读 %APPDATA%\Python\Python3XX 里的库、
  //   还执行那里 .pth 里的启动代码——同事电脑上另装过同版本 Python、往用户目录装过库，就可能把引擎自己的库顶掉（开发环境的虚拟环境本来就不读）。
  //   只管引擎自己：AI 跑的命令、第三方插件拿到的环境，由引擎 procutil.public_env 认这个标记摘掉，照旧读得到用户自己装的库；用户自己设过这个开关的原样不动。
  if (!childEnv.PYTHONNOUSERSITE) Object.assign(childEnv, { PYTHONNOUSERSITE: '1', OWLAGENT_ENGINE_NOUSERSITE: '1' });
  // macOS / Linux：让引擎自成一个进程组，超时或停止时才能连它拉起的 ffmpeg、命令一起结束（见引擎 procutil.own_process_group）。
  if (process.platform !== 'win32') childEnv.OWLAGENT_ENGINE_PGROUP = '1';
  // macOS / Linux 安装包里的字节码打包时就编好了：不往程序目录写新的（应用程序包签过名，多一个文件签名就失效）。
  if (process.platform !== 'win32' && PROGRAM_ROOT && fs.existsSync(path.join(path.dirname(PROGRAM_ROOT), 'runtime', 'python'))) childEnv.PYTHONDONTWRITEBYTECODE = '1';
  // T102：把**两个数据根的真值**显式下发（便携 / 云端 / 自定义 OWLAGENT_APP_DATA 三种布局都准）——
  //   引擎 fsafety._data_roots 据此判「数据根里的账号 / 会话 / 凭据库文件」，绝不写死绝对路径、绝不靠猜。
  //   ★ 只新增 OWLAGENT_DATA_ROOTS，**绝不改写 OWLAGENT_APP_DATA**（那会挪走会话工作区落点）。
  // Both roots share the same portable-mode probe. Resolve them together so every
  // child spawn performs one marker check instead of one check per root. The
  // no-ensure form preserves the old spawn-time side-effect profile.
  const roots = engineDataRootsForSpawn();
  childEnv.OWLAGENT_DATA_ROOTS = [roots.appDataRoot, roots.agentDataRoot].join(path.delimiter);
  return { engineDir, py, childEnv };
}

/** onChildLines 返回的监听器：本体即绑到流的 data 回调（可 off 解绑）；takeRest 取走残行（close 收尾 flush 用）。 */
export type ChildLineReader = ((chunk: string) => void) & { takeRest(): string };

/** 统一的子进程 stdout 分帧器。只在新块内找换行，大图或文件跨块的单行只拼接一次。 */
function attachChildLines(
  out: NodeJS.ReadableStream,
  onLine: (line: string) => void,
  onChunk: (() => boolean | void) | undefined,
  trimLines: boolean,
): ChildLineReader {
  const parts: string[] = [];
  const finish = (end = ''): string => {
    if (!parts.length) return end;
    if (end) parts.push(end);
    const line = parts.length === 1 ? parts[0] : parts.join('');
    parts.length = 0;
    return line;
  };
  const onData = ((chunk: string): void => {
    if (onChunk && onChunk() === false) return;
    let start = 0;
    let idx: number;
    while ((idx = chunk.indexOf('\n', start)) >= 0) {
      const rawLine = finish(chunk.slice(start, idx));
      const line = trimLines ? rawLine.trim() : rawLine;
      if (!trimLines || line) onLine(line);
      start = idx + 1;
    }
    if (start < chunk.length) parts.push(chunk.slice(start));
  }) as ChildLineReader;
  onData.takeRest = () => finish();
  out.setEncoding('utf-8');
  out.on('data', onData);
  return onData;
}

/** ★原始行版分帧（不 trim·不跳空行）：apiservice / engine-chat / jobs-executor / media/task-scanner 四处的
 *  「按 \n 切行后原样字节透传给回调、close 时残行 flush」用法。 */
export function onChildRawLines(
  out: NodeJS.ReadableStream,
  onLine: (line: string) => void,
  onChunk?: () => boolean | void,
): ChildLineReader {
  return attachChildLines(out, onLine, onChunk, false);
}

export function onChildLines(
  out: NodeJS.ReadableStream,
  onLine: (line: string) => void,
  onChunk?: () => boolean | void,
): ChildLineReader {
  return attachChildLines(out, onLine, onChunk, true);
}

/** 引擎工作区基目录：<数据根>/workspace（对话 / 定时任务 / 接口服务各自的私有目录都挂在它下面·同一逻辑只留一处）。 */
export function engineWorkspaceBase(childEnv: NodeJS.ProcessEnv): string {
  const appData = (childEnv.OWLAGENT_APP_DATA || '').trim();
  return appData ? path.join(path.resolve(appData), 'workspace') : path.join(resolveAppDataRoot(), 'workspace');
}

/** 会话级工作区根（对话隔离的引擎 FS 根·与微信网关/对话窗口同一逻辑只留一处）：安全化会话号 → workspace/conv-<id>。 */
export function conversationWorkspaceRoot(childEnv: NodeJS.ProcessEnv, convId: string, workspaceKey?: string): string | null {
  const safe = conversationScope(workspaceKey, convId) || String(convId || '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);
  if (!safe) return null; // 没会话号（极少见）→ 不隔离，回落引擎默认（仍有引擎侧轮次护栏兜底）
  return path.join(engineWorkspaceBase(childEnv), 'conv-' + safe);
}

/**
 * 定时任务级工作区根（2026-09-16）：workspace/job-<工作区键>/<任务号>（两段都走不撞车编码）。
 * 此前定时任务启动引擎不设 OWLAGENT_FS_ROOT，所有人的定时任务共用 workspace 根——甲的未收尾步骤计划、草稿续写点、抓取台账会被乙的下一次运行读到。
 * 同一任务下一次运行照旧回到自己这份（断点续做不丢）。缺工作区键或缺任务号返回 null（调用方不设＝回落引擎默认，与旧行为一致）。
 */
export function jobWorkspaceRoot(childEnv: NodeJS.ProcessEnv, workspaceKey: string, jobId: string): string | null {
  if (!String(workspaceKey || '').trim() || !String(jobId || '').trim()) return null;
  return path.join(engineWorkspaceBase(childEnv), 'job-' + hexSafeSeg(workspaceKey), hexSafeSeg(jobId));
}

/** 接口服务级工作区根（2026-09-16）：workspace/api-<工作区键>——按接口密钥绑定的用户各一份（口径与定时任务相同）。 */
export function apiWorkspaceRoot(childEnv: NodeJS.ProcessEnv, workspaceKey: string): string | null {
  if (!String(workspaceKey || '').trim()) return null;
  return path.join(engineWorkspaceBase(childEnv), 'api-' + hexSafeSeg(workspaceKey));
}

/**
 * 群聊房间级工作区根（2026-09-18）：workspace/group-<账号>/<房间号>（两段都走不撞车编码）。
 * 此前群聊成员回复走全机共用的常驻文字工位、用的是 workspace 根——云端多用户时，甲在群聊里留下的步骤计划、
 * 草稿续写点、上下文转存、抓取台账，会被乙的群聊读到（与 2026-09-16 定时任务 / 接口服务修掉的是同一个口子）。
 * 同一房间下一轮照旧回到自己这份；删房间 / 清空记录时连目录一起清。缺任一段返回 null（调用方不设＝回落引擎默认）。
 */
export function groupchatWorkspaceRoot(childEnv: NodeJS.ProcessEnv, username: string, roomId: string): string | null {
  if (!String(username || '').trim() || !String(roomId || '').trim()) return null;
  return path.join(engineWorkspaceBase(childEnv), 'group-' + hexSafeSeg(username), hexSafeSeg(roomId));
}

/**
 * 给链条目带上这家最近一次密钥巡检的结论（没巡检过＝不加这个键）：多模型会诊试运行据此如实说「这家巡检说密钥失效，真做时会答不上」。
 * 顺序原样不动。网页对话 / 定时任务 / 通道与内部判定（buildProviders）/ 编程链四处共用这一个。
 */
export function liveFirst<T extends { id: string; type: string }>(
  _modelStore: ModelStore,
  username: string,
  list: T[],
): Array<T & { keyCheck?: KeyCheckMark }> {
  const kh = keyHealthStatus().filter((h) => h.username === username);
  return list.map((p) => {
    const h = kh.find((x) => x.providerId === p.id);
    return h ? { ...p, keyCheck: { ok: h.ok, keyInvalid: h.keyInvalid, at: h.at } } : p;
  });
}

/** 最近一次密钥巡检的结论（与媒体连接的 keyCheck 同形）。 */
export interface KeyCheckMark {
  ok: boolean;
  keyInvalid: boolean;
  at: number;
}

/** 链条目上的巡检结论（没巡检过＝一个键都不加，发给引擎的内容逐字节不变）。 */
export function deadMark(p: { keyCheck?: KeyCheckMark }): { keyCheck?: KeyCheckMark } {
  return { ...(p.keyCheck ? { keyCheck: p.keyCheck } : {}) };
}

/**
 * 从用户模型配置构造引擎 providers 回退链：默认服务商排首位、其余作回退，各自带解密后的 Key。
 */
export function buildProviders(
  modelStore: ModelStore,
  username: string,
  opts: { reasoning?: boolean; minimal?: boolean; translation?: { target: string; text: string } } = {},
): unknown[] {
  const cfg = modelStore.getConfig(username);
  // 只有明确指定了翻译用途才改走专用模型。未分配时，引文翻译仍跟随对话选择器。
  const target = opts.translation && cfg.roles?.translate;
  const owner = target && cfg.providers.find(p => p.id === target.providerId);
  const translation = owner && target && hasRoleModel(owner, target.model, 'translate')
    ? { provider: owner, model: target.model } : undefined;
  // 已明确分配的翻译通道不可用时，不能把引文悄悄交给不同的服务商。
  if (target && !translation) return [];
  const head = translation ?? resolveChatDefault(cfg);
  if (!head) return [];
  const list = translation ? [head.provider] : [head.provider, ...cfg.providers.filter(p => p.id !== head.provider.id)];
  const level = opts.reasoning && !opts.minimal ? modelStore.getChatReasoning(username) : undefined;
  const out: unknown[] = [];
  for (const p of liveFirst(modelStore, username, list)) {
    const model = p.id === head.provider.id ? head.model : pickRoleModel(p, 'chat');
    if (!model) continue;
    out.push({
      type: p.type, baseURL: p.baseURL, apiKey: modelStore.getApiKey(username, p.id), model,
      contextWindow: p.contextWindow, maxOutputTokens: p.maxOutputTokens, ...deadMark(p),
      ...(opts.reasoning ? { providerId: p.id } : {}),
      ...(translation && !hasRoleModel(p, model, 'chat') ? { translation: opts.translation } : {}),
      ...(opts.minimal ? { effort: 'low' } : level ? reasoningParamsField(p, model, level) : {}),
    });
  }
  return out;
}

/**
 * 取火山方舟「套餐专属密钥」——套餐（Agent/Coding Plan）里所有模型与工具（豆包搜索 / 专业数据集等）共用**同一把 Key**，
 * 它的 Base URL 形如 `https://ark.cn-beijing.volces.com/api/plan/v3`（含 `/api/plan/` 段）。故按 baseURL 认出那家服务商、
 * 取其解密后的 Key。没配套餐 / 没填 Key → 返回 undefined（上层据此**如实不启用**专业数据集，绝不假装能用）。
 * 与前端 ModelManager 的 planProvider 判据 `/\/api\/plan\b/` 完全一致。
 */
export function resolvePlanKey(modelStore: ModelStore, username: string): string | undefined {
  const cfg = modelStore.getConfig(username);
  const p = cfg.providers.find((pr) => /\/api\/plan\b/.test(pr.baseURL || ''));
  if (!p) return undefined;
  const key = modelStore.getApiKey(username, p.id);
  return key && key.trim() ? key : undefined;
}

/**
 * 构造这一轮对话的「火山方舟套餐 Harness 上下文」下发给引擎（payload.harness）：{doubaoSearch, proDataset, planKey?}。
 * 引擎据此决定把哪些套餐工具暴露给模型——专业数据集工具 search_pro_dataset **仅当 proDataset 开 且 拿到 planKey** 才暴露
 * （见引擎 tools._gate_ok 'pro_dataset'）；没配套餐密钥就如实不给、绝不假装能用。
 *
 * 两个开关都关 → 返回 undefined（这一轮什么都不必带，对普通对话**零影响**）。纯函数（除读模型配置外无副作用），可门禁。
 */
export function buildHarnessContext(
  modelStore: ModelStore,
  username: string,
): { doubaoSearch: boolean; proDataset: boolean; planKey?: string } | undefined {
  const h = modelStore.getHarness(username);
  if (!h.doubaoSearch && !h.proDataset) return undefined; // 都关＝零下发、零影响
  const ctx: { doubaoSearch: boolean; proDataset: boolean; planKey?: string } = {
    doubaoSearch: h.doubaoSearch,
    proDataset: h.proDataset,
  };
  const planKey = resolvePlanKey(modelStore, username);
  if (planKey) ctx.planKey = planKey; // 拿不到就不带这个字段——引擎侧 gate 拿不到 planKey 便如实不暴露专业数据集
  return ctx;
}

/**
 * 构造「编程」回退链——与对话链 buildProviders 同机理（首位优先、其余自动降级），但两点不同：
 *  ① 排序按用户的「编程主力档 → 备用档」策略：在「编程」用途**显式指定**的模型排最前；
 *     其次**常见强编程模型**（DeepSeek / 智谱 GLM / 火山方舟·豆包 / Kimi / MiniMax / Anthropic API）；最后其它已配服务商兜底。
 *  ② 每条带上**编程参数**（codingProfile：思考 / 温度按各家官方规矩套对），而非照搬对话参数。
 * 引擎据此「主力先上、连不上 / 没额度自动切下一个」。
 * 纯函数、无副作用；无显式指定时纯按策略排（强编程模型优先）。供「编程」入口下发引擎用。
 */
export function buildCodingProviders(
  modelStore: ModelStore,
  username: string,
  /** opts.reasoning（2026-10-17）：把用户在输入栏选的对话推理档一并挂到链条目上（网页对话走它）。
   *  缺省 **false**——编程自测（coding-preflight）等「只要连得上」的探针绝不该因为用户设了 Max 而多等半分钟。 */
  opts: { reasoning?: boolean } = {},
): unknown[] {
  const cfg = modelStore.getConfig(username);
  const chosen = cfg.roles?.coding;
  const level = opts.reasoning ? modelStore.getChatReasoning(username) : undefined;
  const coding = chosen && cfg.providers.some(p => p.id === chosen.providerId &&
    hasRoleModel(p, chosen.model, 'coding')) ? chosen : undefined;
  // 编程优先级分（越小越靠前）；同分用 V8 稳定排序＝保持原录入顺序。
  const rank = (p: (typeof cfg.providers)[number]): number => {
    if (coding && p.id === coding.providerId) return 0; // 用户显式指定，最前
    const u = (p.baseURL || '').toLowerCase();
    if (/deepseek|bigmodel|zhipu|z\.ai|moonshot|kimi|volces|doubao|minimax/.test(u)) return 2; // 强编程模型（含火山方舟 volces）
    if (p.type === 'anthropic') return 2; // Anthropic API 也属强编程
    return 3; // 其它兜底
  };
  const list = [...cfg.providers].filter((p) => p.models.length);
  list.sort((a, b) => rank(a) - rank(b));
  const out: unknown[] = [];
  const seen = new Set<string>();
  for (const p of liveFirst(modelStore, username, list)) {
    // 该服务商用哪个模型：正是「编程」显式指定的那家 → 用指定模型；否则取其首个模型。
    const model = coding && p.id === coding.providerId ? coding.model : pickRoleModel(p, 'coding'); // 其余各家只挑能写代码的对话模型（纯生图 / 视频服务商不进对话链·2026-09-24 自检 v2·N7）
    if (!model) continue;
    const key = `${p.id}:${model}`;
    if (seen.has(key)) continue; // 去重，绝不让同一(服务商,模型)重复进链
    seen.add(key);
    const prof = codingProfile({ type: p.type, baseURL: p.baseURL, model });
    out.push({
      type: p.type,
      baseURL: p.baseURL,
      apiKey: modelStore.getApiKey(username, p.id),
      ...deadMark(p),
      model,
      contextWindow: p.contextWindow, // T113：编程链是最容易跑满上下文的一条，不带等于新能力对编程任务失效
      maxOutputTokens: p.maxOutputTokens, // T112：编程要出长文件，配了上限就得随链带上（undefined 键序列化时自动消失＝零回归）
      // —— 编程参数（与对话参数不同；引擎下发时据此决定下不下发温度、用哪个值、要不要开思考）——
      codingTemperature: prof.temperature, // null＝绝不下发温度（推理模型）
      codingPreferThinking: prof.preferThinking,
      codingReasoning: prof.reasoning,
      codingFamily: prof.family,
      ...(level ? { providerId: p.id, ...reasoningParamsField(p, model, level) } : {}),
    });
  }
  return out;
}

/**
 * 「这一轮对话该下发哪条模型链」——把用户 2026-06-20「不另设入口·让系统自己认出编程任务、自动进编程模式」
 * 落成一处**单一决策**：纯函数（除读模型配置外无副作用），供对话网关调用、并钉成门禁。
 *
 *  · turnText 被识别为编程任务（写代码/调试/报错栈/语言+动作…，见 classifyCodingTask）→ 用**编程链**
 *    buildCodingProviders（强编程模型排前：GLM/DeepSeek/火山方舟等；各家带编程参数）。
 *  · 否则、或编程链为空（没配出可用强编程模型）→ 退回传入的**对话链** chatProviders。
 *    —— 绝不因「识别成编程」反而没模型可用；文档活（写报告/PPT/邮件）已在 classifier 挡住、不会被切走。
 *
 * 返回 codingMode（是否真切了编程链）+ signal（命中信号，供日志/汇报）；providers 即本轮该下发的链。
 */
export function chooseProvidersForTurn(
  modelStore: ModelStore,
  username: string,
  turnText: string | null | undefined,
  chatProviders: unknown[] | (() => unknown[]),
): { providers: unknown[]; codingMode: boolean; signal: string } {
  const intent = classifyCodingTask(turnText);
  if (intent.coding) {
    const codingChain = buildCodingProviders(modelStore, username, { reasoning: true }); // 网页对话自动切编程链时，用户选的推理档照样生效
    if (codingChain.length) return { providers: codingChain, codingMode: true, signal: intent.signal };
  }
  return { providers: typeof chatProviders === 'function' ? chatProviders() : chatProviders, codingMode: false, signal: intent.signal };
}

/**
 * 「该拿哪段文字去判这轮是不是编程任务」——必须是**用户真正打的那句话**，绝不能是技能/系统注入进来的提示词。
 *
 * 真坑（用户 2026-06-25「为什么会启动编程模式·这技能只是品牌定位」）：前端在用户开了技能时，会把技能的整段
 * 提示词**拼在用户消息正文前面**一起发（气泡里看不到）。若拿这段合并后的正文去判编程，技能提示词里只要出现
 * 「重构 / 脚本 / 接口 / 实现需求」等词（如"品牌和产品定位"技能里反复出现"品牌**重构**"），就会被 classifyCodingTask
 * 误判成编程任务、切去编程链——可用户其实只是要做个 Word 文档。修法＝判定只看「用户这一轮真正打的话」。
 *
 * 故：前端把"用户原话"（去技能前缀的那段）单独传来作 routingText；没传/为空时退回消息里最后一条用户内容（旧客户端
 * 兼容、行为与从前逐字节一致）。纯函数、可门禁。
 */
export function pickCodingRoutingText(
  routingText: string | null | undefined,
  fallback: string | null | undefined,
): string {
  // 只用 trim 判「有没有真内容」，命中就**原样**返回（不改用户那句话）；空/纯空白/缺省才退回 lastUserText。
  if (routingText && routingText.trim()) return routingText;
  return fallback || '';
}

/**
 * 引擎子进程「异常退出」是否要诚实补报（绝不静默）。纯判定、可离线门禁。放在 engine-run（leaf 模块）作**全 spawn 入口共用的单一真相**：
 * 网页对话（chat/jobs 的 spawnEngine）、官方网关 / 个人微信（channels/wechat-gateway 的 runEngineChat）、
 * 对外接口（apiservice 的 spawnEngineChat）、群聊 / 知识库 / 技能匹配（本文件 runEngineChatText）——四套 spawn 收尾同口径。
 *
 * 背景：引擎 cmd_chat 只 try/finally 不 except、CLI main 无顶层兜底 → run_agent 抛未捕获异常，
 * 或进程被系统杀掉（内存爆了 OOM-kill / 原生库 PyMuPDF·onnxruntime 崩溃 / 段错误）时，进程直接以
 * **非 0 退出码**或**被信号杀死**收场，stdout 上**没有** {type:'error'} 行。收尾若只补一个干净的结束，
 * 上层就把「半截 / 空回复」当成正常收尾——正是「出错却装没事」。故凡异常退出、且非用户主动停止、引擎也没自报错误，就补一条诚实错误。
 *
 * 判定（Node child 'close' 的 code/signal）：正常完成必是退出码 0（cmd_chat 正常返回→main 返回→退出 0）；
 * 引擎自报错误后也是正常返回（退出 0）。故「非 0 退出码」或「被信号杀死（code 为 null 且有 signal）」＝没能善终。
 * 用户主动停止会 kill 子进程（收到信号）——那是用户要的，绝不当失败；引擎已自吐 error 则不重复报。
 */
export function shouldReportEngineCrash(opts: {
  code: number | null;
  signal: NodeJS.Signals | string | null;
  cancelled: boolean;
  sawError: boolean;
}): boolean {
  const { code, signal, cancelled, sawError } = opts;
  if (cancelled) return false; // 用户主动「停止」→ 收到信号也不是失败，绝不补错
  if (sawError) return false; // 引擎已自吐 error → 不重复报（一次故障别两条错误）
  if (code === 0) return false; // 退出码 0 = 善终（正常完成，或自报错后正常返回）
  const abnormal = (code != null && code !== 0) || (code == null && signal != null);
  return abnormal; // 非 0 退出码 / 被信号杀死（OOM-kill·原生库崩溃·段错误）= 没能善终 → 诚实补错
}

/**
 * 网页对话作业判定「引擎异常退出」后补给用户的那条错误（chat/jobs.ts 一次性进程与常驻工作进程两条收尾共用这一句）：
 * 说清楚没做完、让人把要求再发一次，而不是干等。
 */
export const CHAT_ENGINE_CRASH_NOTICE =
  '这条生成没能正常完成（处理程序中途退出了）。上面如果只有半截或没有内容，请把刚才的要求再发一次试试；若总是这样，多半是这次处理太耗资源、或模型配置需要检查。';

/**
 * 「取文本型」spawn 收尾（runEngineChatText / apiservice spawnEngineChat / wechat-gateway runEngineChat）用的诚实补错：
 * 进程异常退出、且**这一轮什么可交付的都没产出**（没正文，也没文件/图片/视频）、引擎也没自报错时，返回一句非技术、
 * 不带任何内部细节的收尾话（可安全展示给机器人账号对面的人；个人微信另有更温和的致歉、这句只进日志）。
 *  · existingError 已有 → 原样保留（引擎自报的错、超时错等优先，绝不覆盖）。
 *  · hasOutput（有正文/文件/图片/视频，哪怕半截）→ 返回 undefined，绝不覆盖已产出的交付物、绝不改动成功/半成功路径（零回归）。
 * 只填「崩了且一无所获」这一个静默窟窿。
 */
export function engineCrashError(opts: {
  code: number | null;
  signal: NodeJS.Signals | string | null;
  hasOutput: boolean;
  existingError?: string;
}): string | undefined {
  if (opts.existingError) return opts.existingError; // 引擎自报的错、超时错等优先，原样保留、绝不覆盖
  if (opts.hasOutput) return undefined; // 有正文/文件/图片/视频（哪怕半截）→ 绝不打扰成功/半成功路径（零回归）
  // 无任何可交付产物、也没自报错：只有「真异常退出」才补——退出码 0（干净退出但没说话）绝不臆造崩溃错。
  //   复用同一颗判定内核（cancelled 恒 false：这几套取文本型 spawn 没有用户「停止」路径，超时杀进程会先落 existingError）。
  if (!shouldReportEngineCrash({ code: opts.code, signal: opts.signal, cancelled: false, sawError: false })) return undefined;
  return '这条没能正常生成完（处理程序中途退出了）；可以把刚才的要求再发一次，若总是这样，多半是这次处理太耗资源、或模型配置需要检查。';
}

interface GuardedChild {
  pid?: number;
  kill?: (signal?: NodeJS.Signals | number) => unknown;
  stderr?: {
    on?: (ev: 'data', cb: (d: Buffer) => void) => unknown;
    off?: (ev: 'data', cb: (d: Buffer) => void) => unknown;
  } | null;
}

/** Windows 的 taskkill /T 要先找到父进程。先杀父进程会让 FFmpeg 等孙进程留在后台。 */
export async function stopEngineChild(child: GuardedChild): Promise<void> {
  if (child.pid && child.pid !== process.pid) {
    try { await killProcessTree(child.pid); } catch (err) { swallow('engine:killTree', err); }
  }
  try { child.kill?.(); } catch (err) { swallow('engine:kill', err); }
}

/** macOS / Linux 上从「请你退出」到「强行结束」之间留给引擎的时间。 */
const TERM_GRACE_MS = 1_500;

/**
 * 用户点「停止」、看门狗收掉卡死的引擎：连它拉起的视频处理、用户命令一起停（2026-12-23）。
 * 原先这些入口只结束 Python 进程本身，它拉起的程序留在后台继续占着 CPU 和文件、继续改动文件，界面却显示已停止。
 *  · Windows：整棵树强制结束（结束进程在 Windows 上本来就拦不住、来不及收尾，与原先的 kill 一样）；
 *  · macOS / Linux：先整棵树发 SIGTERM——引擎要借这一下松开替用户按着的键；到点还在的再强行结束。
 *    只结束「动手前就在这棵树上、现在命令行也没变」的那几个，绝不碰期间顶上来的同号进程。
 */
export function stopEngineTree(child: GuardedChild): void {
  const { pid } = child;
  if (process.platform === 'win32' || !pid || pid === process.pid) {
    // 先探一下、不真结束：这会当场把它记成「已停」，常驻工位才不会把下一句话派给一个正在退出的进程（taskkill 要等几百毫秒）
    if (pid) try { child.kill?.(0); } catch (err) { swallow('engine:kill', err); }
    void stopEngineChild(child);
    return;
  }
  const rows = posixProcessTable() ?? [];
  const members = new Set(descendantsOf(rows, pid));
  const before = new Map(rows.filter((r) => r.pid !== process.pid && (members.has(r.pid) || r.pgid === pid)).map((r) => [r.pid, r.command]));
  // 每个进程只发一次：引擎收到第一下就开始收尾，紧跟着再来一下会把收尾打断。它自己走 child.kill，当场记成「已停」
  try { child.kill?.('SIGTERM'); } catch (err) { swallow('engine:kill', err); }
  for (const target of before.keys()) {
    if (target === pid) continue;
    try { process.kill(target, 'SIGTERM'); } catch { /* 已经退出 */ }
  }
  setTimeout(() => {
    for (const r of posixProcessTable() ?? []) {
      if (before.get(r.pid) === r.command) killPosixTree(r.pid);
    }
  }, TERM_GRACE_MS).unref();
}

/** 换引擎时最多等旧引擎多久。要比 TERM_GRACE_MS 长：到那一刻才强行结束，还得留一点时间让它真的退出。 */
const HANDOFF_MAX_MS = 2_000;

/**
 * 停掉旧引擎，等它真的退出再返回。自动续做要重开引擎的地方（对话、资料整理、整理成知识库）都走这一处：
 * 新旧两个引擎同时活着，会同时写同一份断点、同一个文件夹。
 * 返回 false＝等到上限还没退：已经再强行结束一次，调用方照常往下走。那个旧进程的输出和 close / error 之后还可能到，
 * 所以调用方收到事件时必须先核对「这个进程还是不是当前这一轮的」，不能指望它一定先走。
 */
export function stopEngineAndWait(child: ChildProcess, maxMs = HANDOFF_MAX_MS): Promise<boolean> {
  if (!child.pid) stopEngineTree(child); // 没起来过：没有进程可等
  if (!child.pid || (child.exitCode ?? null) !== null || (child.signalCode ?? null) !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const onClose = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      child.removeListener('close', onClose);
      try { child.kill('SIGKILL'); } catch (err) { swallow('engine:kill', err); }
      resolve(false);
    }, maxMs);
    timer.unref();
    child.once('close', onClose);
    stopEngineTree(child);
  });
}

/** 一次性子命令的 stderr 只写入脱敏日志，避免把本机路径、请求参数直接回传给网页。 */
export function guardEngineChild(
  child: GuardedChild,
  opts: {
    label: string;
    timeoutMs: number;
    onTimeout: (msg: string) => void;
    log?: (line: string) => void;
  },
): () => void {
  const onErr = (d: Buffer) => {
    try { opts.log?.(opts.label + ' 引擎 stderr：' + d.toString('utf-8', 0, 800).slice(0, 200).trim()); }
    catch { /* 日志失败不影响执行 */ }
  };
  child.stderr?.on?.('data', onErr);
  const dispose = () => {
    if (timer) clearTimeout(timer);
    child.stderr?.off?.('data', onErr);
  };
  const timer = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
    ? setTimeout(() => {
        dispose();
        void stopEngineChild(child);
        try { opts.onTimeout('引擎 ' + opts.label + ' 超时（>' + Math.round(opts.timeoutMs / 1000) + 's），已中止'); }
        catch { /* 防止回调影响其他请求 */ }
      }, opts.timeoutMs)
    : null;
  return dispose;
}

/** 输入体量，按大小放宽超时用。 */
export function jsonSize(p: unknown): number {
  try {
    return JSON.stringify(p)?.length ?? 0;
  } catch {
    return 0;
  }
}

/**
 * 一次性转换/生成的超时按输入大小**线性放宽**（用户 2026-08-15「跑得久也不丢」铁律：大文件被固定超时误杀）。
 * 每 200KB 输入加 10 秒、最多加 30 分钟；**只做加法、绝不收紧**——小输入（<200KB）结果与基础值完全相同，
 * 显式传了 opts.timeoutMs 的调用方不受影响（调用处 override 优先）。导出供门禁真跑断言。
 */
export function scaleTimeout(baseMs: number, inputBytes: number): number {
  const extra = Math.min(Math.ceil((Math.max(0, inputBytes) / (200 * 1024)) * 10_000), 30 * 60_000);
  return baseMs + extra;
}

/**
 * 跑一次引擎 chat，只累积 delta 正文（忽略 file/image/status/tool 等）。失败不抛——把错误塞进 {error} 返回，
 * 调用方据此决定是否回退/跳过。stdin 喂 payload，stdout 按行收事件。
 *
 * opts.timeoutMs（可选·纯增量）：到点仍没收完就**杀掉子进程**并如实回报超时——否则引擎会"值守重试"数分钟、
 *   留下僵尸进程（编程自测对不可达服务商时尤甚）。不传＝不设超时，与原行为逐字节一致（工作组/知识库照旧）。
 */
/**
 * 「取文本型」常驻工作进程池（首响加速⑪·2026-08-24）：技能匹配(llm 档·出厂默认即它)/摘要/整理类引擎调用原先
 *   **每次都新建进程 + 新建连接**（~0.5s 冷启动 + ~0.5s 握手，技能匹配还是每轮对话热路径上的并行瓶颈）。
 *   接上 chat-serve 常驻进程后两项全免（引擎侧连接池⑩同池生效）。双工位轮转；池忙/起不来/写失败一律回一次性 spawn（零回归）；
 *   超时杀进程即弃池重拉；复用 OWLAGENT_NO_CHAT_WORKER 同一回退开关。
 */
interface ChatTextWorker {
  configKey: string;
  child: ChildProcessWithoutNullStreams;
  busy: boolean;
  /** 最近一次转回空闲的时刻（ms）——T114 空闲回收据此计时；忙的时候不刷新。 */
  idleSince: number;
}
/**
 * 工位分道（2026-09-16·优化盘点「常驻工位被批量任务占满→对话退回冷启动」）：
 *   0、1 号＝通用工位，谁都能用——批量整理（lane:'batch'）只用这两个，跟以前一样有两个热工位，一点不慢；
 *   2 号＝交互专用，批量整理永远不碰——技能匹配 / 群聊 / 编程预检这类有人在等的调用，批量整理把 0、1 号跑满时照样有热工位，
 *   不再退回一次性冷启动（约多等 1 秒）。用户 9/16 定的口径：只给重活排队、交互操作永远立刻跑。
 * 交互调用先挑已经热着的空闲工位（哪个号都行），都没有才在空位上新拉（优先拉 2 号）；三个工位都在飞才回一次性 spawn（并发零降级）。
 */
export type TextLane = 'interactive' | 'batch';
const INTERACTIVE_SLOT = 2;
const textWorkers: Array<ChatTextWorker | undefined> = [undefined, undefined, undefined];

/**
 * 按分道挑工位（纯函数·单测直驱）：slots 里每个位置给「在不在、忙不忙」；
 * 返回 {reuse} 复用那个空闲热工位、{spawn} 在那个空位上新拉、null＝本道没有可用工位（调用方回一次性 spawn）。
 */
export function pickTextWorkerSlot(
  slots: ReadonlyArray<{ alive: boolean; busy: boolean } | undefined>,
  lane: TextLane,
): { reuse: number } | { spawn: number } | null {
  const order = lane === 'batch' ? [0, 1] : [INTERACTIVE_SLOT, 0, 1];
  for (const i of order) {
    const s = slots[i];
    if (s && s.alive && !s.busy) return { reuse: i };
  }
  for (const i of order) {
    const s = slots[i];
    if (!s || !s.alive) return { spawn: i };
  }
  return null;
}
const TEXT_WORKER_ENABLED = process.env.OWLAGENT_NO_CHAT_WORKER !== '1';
/** 取文本常驻工位的空闲回收 TTL（与对话池同一把尺·真源 config/paths.residentWorkerIdleTtlMs）：缺省本机 2 小时 / 云端 15 分钟；设 0＝**永不回收**。 */
const TEXT_WORKER_IDLE_TTL_MS = residentWorkerIdleTtlMs();

/** 空闲回收一拍（**仅供单测直接驱动**，免真等 15 分钟；生产由下方 setInterval 每分钟跑一拍）。返回回收了几个。 */
export function reapIdleTextWorkers(now = Date.now()): number {
  if (TEXT_WORKER_IDLE_TTL_MS <= 0) return 0;
  let n = 0;
  for (let i = 0; i < textWorkers.length; i++) {
    const w = textWorkers[i];
    if (!w) continue;
    if (w.child.killed || w.child.exitCode !== null) {
      textWorkers[i] = undefined;
      continue;
    }
    if (w.busy || now - w.idleSince < TEXT_WORKER_IDLE_TTL_MS) continue; // 在飞的活绝不被回收打断
    try {
      w.child.kill();
    } catch {
      /* 已退出 */
    }
    textWorkers[i] = undefined;
    n += 1;
  }
  return n;
}

if (TEXT_WORKER_ENABLED && TEXT_WORKER_IDLE_TTL_MS > 0) {
  // 空闲回收：常驻工位一直挂着就一直占内存；下一次调用由 getTextWorker 立刻重拉（能力不丢，只是那一次多 ~0.5s 冷启动）。
  const t = setInterval(() => reapIdleTextWorkers(), 60_000);
  t.unref?.(); // 绝不拖住宿主退出
}

/** 测试专用工位访问器（**生产零调用**）：单测据它断言「两轮之后 close/error 监听器归零」。 */
export function __textWorkersForTest(): Array<ChatTextWorker | undefined> {
  return textWorkers;
}

function getTextWorker(lane: TextLane): ChatTextWorker | null {
  if (!TEXT_WORKER_ENABLED) return null;
  // 复用时只核对与进程绑定的配置，避免逐轮复制完整环境。代理由每轮的 _env 单独下发。
  const roots = engineDataRootsForSpawn();
  const configKey = [resolveEnginePython(), roots.appDataRoot, roots.agentDataRoot,
    process.env.PYTHONHOME, process.env.PYTHONPATH, process.env.PYTHONNOUSERSITE,
    process.env.OWLAGENT_PUBLIC_MODE, internalToken()].join('\0');
  for (let i = 0; i < textWorkers.length; i++) {
    const w = textWorkers[i];
    if (!w) continue;
    if (w.child.killed || w.child.exitCode !== null || w.child.signalCode !== null) {
      textWorkers[i] = undefined;
    } else if (!w.busy && (w.configKey !== configKey || !w.child.stdin.writable)) {
      // 不打断正在进行的调用。空闲工位退出后，旧 close 回调也不会清掉后来补的工位。
      textWorkers[i] = undefined;
      w.child.stdin.end();
    }
  }
  const pick = pickTextWorkerSlot(textWorkers.map((w) => (w ? { alive: true, busy: w.busy } : undefined)), lane);
  if (!pick) return null; // 本道工位都在飞 → 调用方回一次性 spawn（并发零降级）
  if ('reuse' in pick) return textWorkers[pick.reuse]!;
  const slot = pick.spawn;
  try {
    const { engineDir, py, childEnv } = engineSpawnConfig();
    delete childEnv.OWLAGENT_FS_ROOT; // 共享文本池不可继承启动环境中的私人工作区
    const child = spawn(py, ['-m', 'owlagent_engine.cli', 'chat-serve'], { cwd: engineDir, env: childEnv, windowsHide: true });
    trackEngineChild(child); // T94：pid 台账登记（主进程被强杀后，下次启动核对无误再回收）
    // unref 全家：常驻进程绝不拖住宿主退出（测试进程能自然退出；生产关停由 supervisor taskkill /T 收树）。
    child.unref();
    for (const st of [child.stdout, child.stderr, child.stdin]) (st as unknown as { unref?: () => void }).unref?.();
    const w: ChatTextWorker = { configKey, child, busy: false, idleSince: Date.now() };
    child.stdin.on('error', () => {});
    child.on('error', () => {
      if (textWorkers[slot] === w) textWorkers[slot] = undefined;
    });
    child.once('close', () => {
      if (!w.busy && textWorkers[slot] === w) textWorkers[slot] = undefined;
    });
    child.stderr.on('data', () => {});
    if (!child.pid) return null;
    textWorkers[slot] = w;
    return w;
  } catch {
    return null;
  }
}

/**
 * 取文本型调用顺带收下的产物（2026-09-18·群聊成员回复要把文件交到人手里）：文档 / 图片 / 拉好的本地模型名。
 * 只收不落盘——落不落、落到谁名下由调用方定（群聊落到房主名下、挂到那条回复上）；没有任何产物＝结果里不带这个字段。
 */
export interface TextRunProducts {
  files: Array<{ name?: string; mime?: string; ext?: string; b64: string }>;
  images: Array<{ b64: string; mime?: string }>;
  localModels: string[];
}

/** 这一条事件是产物就收进 acc 并返回 true（文件带字节才收；图只收带字节的；本地模型名归一后才收）。 */
function takeProductEvent(ev: { type?: string; b64?: unknown; name?: unknown; mime?: unknown; ext?: unknown; images?: unknown; model?: unknown }, acc: TextRunProducts): boolean {
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
  if (ev.type === 'file') {
    if (typeof ev.b64 === 'string' && ev.b64) acc.files.push({ name: str(ev.name), mime: str(ev.mime), ext: str(ev.ext), b64: ev.b64 });
    return true;
  }
  if (ev.type === 'image') {
    for (const im of Array.isArray(ev.images) ? ev.images : []) {
      const b64 = (im as { b64?: unknown } | null)?.b64;
      if (typeof b64 === 'string' && b64) acc.images.push({ b64, mime: str((im as { mime?: unknown }).mime) });
    }
    return true;
  }
  if (ev.type === 'local_model_deploy') {
    const m = localModelName(ev.model);
    if (m) acc.localModels.push(m);
    return true;
  }
  return false;
}

/** 收到过产物才把它带出去（没有＝不带这个字段·老调用方零变化）。 */
function productsField(acc: TextRunProducts): { products?: TextRunProducts } {
  return acc.files.length || acc.images.length || acc.localModels.length ? { products: acc } : {};
}

/** 常驻进程路跑一次取文本调用；返回 null＝本路不可用（调用方回一次性 spawn）。已开始产出后失败则如实返回错误（绝不重复跑模型）。 */
function runChatTextViaWorker(
  payload: unknown,
  opts: { timeoutMs?: number; lane?: TextLane },
): Promise<{ text: string; error?: string; toolCalled?: boolean; usage?: UsageRecordBits; products?: TextRunProducts } | null> {
  return new Promise((resolve) => {
    const w = getTextWorker(opts.lane === 'batch' ? 'batch' : 'interactive');
    if (!w) {
      resolve(null);
      return;
    }
    w.busy = true;
    const child = w.child;
    let text = '';
    let error: string | undefined;
    let toolCalled = false;
    const usageAcc = new UsageAcc();  // T146：这一轮每次模型调用的 token/首字逐条累加（群聊/精炼也真烧钱，得进台账）
    const products: TextRunProducts = { files: [], images: [], localModels: [] }; // 顺带收下的产物（见 TextRunProducts）
    let settled = false;
    let sawAny = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (r: { text: string; error?: string }): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      child.stdout.off('data', onData);
      child.removeListener('close', onDown).removeListener('error', onDown); // 常驻进程跨轮不死：once 不自摘、逐轮叠一对，撞 MaxListeners 还扣住整轮闭包
      w.busy = false;
      w.idleSince = Date.now();
      // T146：不管成功、崩了还是超时，这一轮真烧掉的 token 都带出去；引擎没吐 usage → 压根没有 usage 键＝老行为一致。
      resolve({ ...r, toolCalled, ...(usageAcc.any ? { usage: usageAcc.toRecord() } : {}), ...productsField(products) });
    };
    const onData = onChildLines(child.stdout, (line) => {
      try {
        const ev = JSON.parse(line) as { type?: string; text?: string; error?: string };
        if (ev.type === 'delta' && typeof ev.text === 'string') text += ev.text;
        else if (ev.type === 'turn_reset') text = ''; // 快通道升级重跑（2026-09-18·群聊成员回复接快通道）：本轮已收的半截作废，只留重跑后的完整答复
        else if (ev.type === 'usage') usageAcc.add(parseUsageEvent(ev)); // T146 记账事件：只累进账本，不参与正文/工具/错误判定
        else if (ev.type === 'tool') toolCalled = true;
        else if (ev.type === 'error') error = ev.error || '生成失败';
        else if (takeProductEvent(ev, products)) { /* 产物已收下（文档 / 图片 / 本地模型） */ }
        else if (ev.type === 'job_done') {
          finish({ text, error });
          return;
        }
      } catch {
        /* 非 JSON 行忽略 */
      }
    }, () => { sawAny = true; });
    const drop = (): void => {
      const i = textWorkers.indexOf(w);
      if (i >= 0) textWorkers[i] = undefined;
    };
    const onDown = (): void => {
      drop();
      if (settled) return;
      if (!sawAny) {
        // 还没开始就死 → 回一次性 spawn（没开始跑、绝不会重复模型调用）
        settled = true;
        if (timer) clearTimeout(timer);
        child.stdout.off('data', onData);
        child.removeListener('close', onDown).removeListener('error', onDown); // 同款解绑（这条路也要一次改净）
        w.busy = false;
        w.idleSince = Date.now();
        resolve(null);
        return;
      }
      finish({ text, error: engineCrashError({ code: null, signal: null, hasOutput: !!text.trim(), existingError: error }) });
    };
    child.once('close', onDown);
    child.once('error', onDown);
    if (opts.timeoutMs && opts.timeoutMs > 0) {
      timer = setTimeout(() => {
        try {
          void killProcessTree(child.pid); // 超时杀整棵树（S-03：引擎拉起的 ffmpeg 孙进程一起收，不留孤儿锁临时目录）即弃池（下轮重拉）
        } catch {
          /* ignore */
        }
        drop();
        finish({ text, error: error || `引擎调用超时（>${Math.round(opts.timeoutMs! / 1000)}s）` });
      }, opts.timeoutMs);
    }
    try {
      // T114 代理逐轮跟随：常驻工位 spawn 时的 env 起来就冻住了，用户改了代理不重启后端永远用旧的。
      // ⚠️ 这几个工位（含交互专用位）都是**全局共用、跨用户轮转**（无 per-user 键）——_env 只许带全机唯一的代理，
      //    **永远不带 OWLAGENT_FS_ROOT 等按用户/按对话的键**（那就是把 A 的工作区根设进 B 马上要用的同一个进程＝越界）。
      const withEnv = { ...(payload as Record<string, unknown>), _env: engineEnv() };
      child.stdin.write(JSON.stringify(withEnv) + '\n');
    } catch {
      if (timer) clearTimeout(timer);
      child.stdout.off('data', onData);
      child.removeListener('close', onDown).removeListener('error', onDown);
      w.busy = false;
      w.idleSince = Date.now();
      resolve(null); // 写失败（没开始跑）→ 回一次性 spawn
    }
  });
}

export function runEngineChatText(
  payload: unknown,
  /** lane：'batch'＝批量整理这类后台重活（只用通用工位、永不占交互专用位）；不传＝交互调用（有人在等）。
   *  fsRoot：这次调用的私有工作区根（群聊成员回复·groupchatWorkspaceRoot）——给了就不走常驻工位，一次性 spawn 设好根。
   *  idleMs：连续这么久一行输出都没有，就当它卡死、结束掉，结果带 stalled（见 no-progress.ts）。同样只走一次性 spawn。 */
  opts: { timeoutMs?: number; idleMs?: number; lane?: TextLane; fsRoot?: string } = {},
): Promise<{ text: string; error?: string; stalled?: boolean; toolCalled?: boolean; usage?: UsageRecordBits; products?: TextRunProducts }> {
  // 带私有工作区根的调用不走常驻工位（2026-09-18）：那几个工位全机共用、跨用户轮转，绝不许带按用户 / 按房间的键
  //   （见 runChatTextViaWorker 里的⚠️）——一次性 spawn、设好自己的根，甲留下的计划 / 草稿绝不串到乙。代价是冷启动一两秒。
  if (opts.fsRoot || opts.idleMs) return runEngineChatTextSpawn(payload, opts);
  // 常驻工作进程优先（首响加速⑪·免冷启动+免握手）；不可用（池忙/起不来/写失败/没开始跑就死）→ 下面一次性 spawn 兜底（零回归）。
  return runChatTextViaWorker(payload, opts).then((r) => {
    if (r) return { ...r, text: stripThink(r.text), toolCalled: r.toolCalled };
    return runEngineChatTextSpawn(payload, opts);
  });
}

/** 一次性 spawn 路（原实现·常驻池不可用时兜底，行为与改造前逐字节一致）。 */
function runEngineChatTextSpawn(
  payload: unknown,
  opts: { timeoutMs?: number; idleMs?: number; fsRoot?: string } = {},
): Promise<{ text: string; error?: string; stalled?: boolean; toolCalled?: boolean; usage?: UsageRecordBits; products?: TextRunProducts }> {
  return new Promise((resolve) => {
    const { engineDir, py, childEnv } = engineSpawnConfig();
    if (opts.fsRoot) childEnv.OWLAGENT_FS_ROOT = opts.fsRoot; // 私有工作区根只作用于这一次 spawn（env 是本次的副本）
    let child;
    try {
      child = spawn(py, ['-m', 'owlagent_engine.cli', 'chat'], { cwd: engineDir, env: childEnv, windowsHide: true });
      trackEngineChild(child); // T94：pid 台账登记（主进程被强杀后，下次启动核对无误再回收）
    } catch (e) {
      resolve({ text: '', error: (e as Error).message });
      return;
    }
    let text = '';
    let error: string | undefined;
    const usageAcc = new UsageAcc();  // T146：这一轮每次模型调用的 token/首字逐条累加（群聊/精炼也真烧钱，得进台账）
    let toolCalled = false; // 本次对话里是否观察到模型真的发起了工具调用（引擎按行回吐 {type:"tool"} 事件）——供「编程自测」判定模型会不会调工具用
    const products: TextRunProducts = { files: [], images: [], localModels: [] }; // 顺带收下的产物（见 TextRunProducts）
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    // 只 resolve 一次：超时杀进程后 close 还会再来一遍，这里挡住重复 resolve（Promise 本就忽略二次，这里顺手收紧）。
    const finish = (r: { text: string; error?: string; stalled?: boolean }) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      watchdog?.stop();
      // 剥离思考过程：本函数的成品都是给真人看的交付物（群聊回复 / 摘要 / 知识库正文 / 编程自测答复），
      // 推理模型把 <think> 内联进正文时不该混进交付物。在唯一出口统一剥。
      // T146：这一轮真烧掉的 token 一并带出（失败轮同样花了钱）；引擎没吐 usage → 压根没有 usage 键＝老行为一致。
      resolve({ ...r, text: stripThink(r.text), toolCalled, ...(usageAcc.any ? { usage: usageAcc.toRecord() } : {}), ...productsField(products) }); // 附带「是否调过工具」与产物一并带出（既有调用方只解构 text/error，多带可选字段零影响）
    };
    if (opts.timeoutMs && opts.timeoutMs > 0) {
      timer = setTimeout(() => {
        try {
          void killProcessTree(child.pid); // 杀整棵树（S-03：孙进程 ffmpeg 一并收），绝不留孤儿在后台空转重试
        } catch {
          /* ignore */
        }
        finish({ text, error: error || `引擎调用超时（>${Math.round(opts.timeoutMs! / 1000)}s）` });
      }, opts.timeoutMs);
    }
    const watchdog: NoProgressWatcher | undefined = opts.idleMs ? startEngineNoProgressWatchdog(() => {
      void killProcessTree(child.pid);
      finish({ text, error: error || '引擎长时间没有任何输出，已中止', stalled: true });
    }, { idleMs: opts.idleMs, tickMs: Math.min(ENGINE_WATCHDOG_TICK_MS, opts.idleMs) }) : undefined;
    onChildLines(child.stdout, (line) => {
    watchdog?.touch();
    try {
      const ev = JSON.parse(line) as { type?: string; text?: string; error?: string };
      if (ev.type === 'delta' && typeof ev.text === 'string') text += ev.text;
      else if (ev.type === 'turn_reset') text = ''; // 快通道升级重跑：本轮已收的半截作废（与常驻工位那条路同一口径）
      else if (ev.type === 'usage') usageAcc.add(parseUsageEvent(ev)); // T146 记账事件：只累进账本，不参与正文/工具/错误判定
      else if (ev.type === 'tool') toolCalled = true; // 模型发起了一次工具调用（cli 把引擎的 {type:"tool"} 原样透传过来）
      else if (ev.type === 'error') error = ev.error || '生成失败';
      else takeProductEvent(ev, products); // 文档 / 图片 / 拉好的本地模型：只收不落盘（见 TextRunProducts）
    } catch {
      /* 非 JSON 行忽略 */
    }
    });
    child.stderr.on('data', () => {});
    // 异常退出绝不静默（#588·与网页对话 #587 同口径）：进程崩了/被系统杀了、又一无所获、也没自报错时补一句诚实收尾；
    //   有半截正文 / 已有错一律不动（engineCrashError 内部把关）。read (code, signal) 才判得出「非 0 退出 / 被信号杀死」。
    child.on('close', (code, signal) => finish({ text, error: engineCrashError({ code, signal, hasOutput: !!text.trim(), existingError: error }) }));
    child.on('error', (e) => finish({ text: '', error: e.message }));
    try {
      child.stdin.write(JSON.stringify(payload));
      child.stdin.end();
    } catch (e) {
      finish({ text: '', error: (e as Error).message });
    }
  });
}

/**
 * 跑一次引擎 pptx2pdf：把**已有 .pptx 字节**真转成「幻灯版 PDF」（随包自足、纯 PIL+stdlib，**不依赖 LibreOffice**——
 * 契合"打包给同事零安装"红线）。stdin 喂 {pptx_b64,name}，stdout 收 {type:file,b64}。失败不抛、返回 {error}。
 */
export function runEnginePptx2Pdf(pptxBuf: Buffer, name?: string): Promise<{ pdf?: Buffer; error?: string }> {
  return new Promise((resolve) => {
    const { engineDir, py, childEnv } = engineSpawnConfig();
    let child;
    try {
      child = spawn(py, ['-m', 'owlagent_engine.cli', 'pptx2pdf'], { cwd: engineDir, env: childEnv, windowsHide: true });
      trackEngineChild(child); // T94：pid 台账登记（主进程被强杀后，下次启动核对无误再回收）
    } catch (e) {
      resolve({ error: (e as Error).message });
      return;
    }
    let pdf: Buffer | undefined;
    let error: string | undefined;
    const timer = setTimeout(() => {
      try {
        void killProcessTree(child.pid); // S-03：杀整棵树，ffmpeg 孙进程不成孤儿
      } catch {
        /* ignore */
      }
      resolve({ error: '转换 PDF 超时' });
    }, scaleTimeout(60000, pptxBuf.length)); // 超大 PPTX 按体量线性放宽（每200KB+10s），别被固定 60s 误杀
    onChildLines(child.stdout, (line) => {
    try {
      const ev = JSON.parse(line) as { type?: string; b64?: string; error?: string };
      if (ev.type === 'file' && typeof ev.b64 === 'string') pdf = Buffer.from(ev.b64, 'base64');
      else if (ev.type === 'error') error = ev.error || '转换失败';
    } catch {
      /* 非 JSON 行忽略 */
    }
    });
    child.stderr.on('data', () => {});
    child.on('close', () => {
      clearTimeout(timer);
      resolve({ pdf, error: pdf ? undefined : error || '转换没产出 PDF' });
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ error: e.message });
    });
    try {
      child.stdin.write(JSON.stringify({ pptx_b64: pptxBuf.toString('base64'), name: name || '演示文稿' }));
      child.stdin.end();
    } catch (e) {
      clearTimeout(timer);
      resolve({ error: (e as Error).message });
    }
  });
}

/**
 * 跑一次引擎 brand-analyze：看用户上传的 LOGO，用所选对话模型的「看图」能力自动生成品牌风格建议
 * （配色/字体/设计守则/禁用项），供前端填回、可人工再编辑（模块 E·PRD §4.3）。
 * stdin 喂 {providers, logo:{b64,mime}}，stdout 收 {type:'result', data:{...}}。识别/解析失败不抛、返回 {error}。
 * 守在所选模型上限流重试由引擎内部负责（digest._vision_describe·绝不偷换别家计费），故默认给较长超时。
 */
export function runEngineBrandAnalyze(
  payload: unknown,
  opts: { timeoutMs?: number } = {},
): Promise<{ data?: Record<string, unknown>; error?: string }> {
  return new Promise((resolve) => {
    const { engineDir, py, childEnv } = engineSpawnConfig();
    let child;
    try {
      child = spawn(py, ['-m', 'owlagent_engine.cli', 'brand-analyze'], { cwd: engineDir, env: childEnv, windowsHide: true });
      trackEngineChild(child); // T94：pid 台账登记（主进程被强杀后，下次启动核对无误再回收）
    } catch (e) {
      resolve({ error: (e as Error).message });
      return;
    }
    let data: Record<string, unknown> | undefined;
    let error: string | undefined;
    let settled = false;
    const finish = (r: { data?: Record<string, unknown>; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(
      () => {
        try {
          void killProcessTree(child.pid); // 杀整棵树（S-03），绝不留孤儿子进程在后台空转重试
        } catch {
          /* ignore */
        }
        finish({ error: error || 'AI 生成超时，请稍后重试' });
      },
      opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : scaleTimeout(120000, jsonSize(payload)), // 大图按体量放宽
    );
    onChildLines(child.stdout, (line) => {
    try {
      const ev = JSON.parse(line) as { type?: string; data?: Record<string, unknown>; error?: string };
      if (ev.type === 'result' && ev.data) data = ev.data;
      else if (ev.type === 'error') error = ev.error || 'AI 生成失败';
    } catch {
      /* 非 JSON 行（如 status 播报）忽略 */
    }
    });
    child.stderr.on('data', () => {});
    child.on('close', () => finish({ data, error: data ? undefined : error || 'AI 没产出建议' }));
    child.on('error', (e) => finish({ error: e.message }));
    try {
      child.stdin.write(JSON.stringify(payload));
      child.stdin.end();
    } catch (e) {
      finish({ error: (e as Error).message });
    }
  });
}

/**
 * 跑一次引擎 media-schema：取某中转站（灵刻统一媒体端点）媒体模型的**完整功能与参数定义**
 * （生图/视频/语音/音乐都从 /v1/skills/models/{model} 取），供前端「选中该模型即渲染参数配置面板 + 备注其所有功能与用法」。
 * stdin 喂 {gen:{baseURL,apiKey,model}}，stdout 收 {type:'result', data:{name,display_name,description,tags,input_hint,params:[...]}}；
 * 取不到 / 非中转站 → data:null（这是**合法结果**、不是错误——前端据此退回一句静态说明，绝不编造参数）。轻量取数，默认给较短超时。
 */
export function runEngineMediaSchema(
  gen: { baseURL?: string; apiKey?: string; model?: string },
  opts: { timeoutMs?: number } = {},
): Promise<{ data?: Record<string, unknown> | null; error?: string }> {
  return new Promise((resolve) => {
    const { engineDir, py, childEnv } = engineSpawnConfig();
    let child;
    try {
      child = spawn(py, ['-m', 'owlagent_engine.cli', 'media-schema'], { cwd: engineDir, env: childEnv, windowsHide: true });
      trackEngineChild(child); // T94：pid 台账登记（主进程被强杀后，下次启动核对无误再回收）
    } catch (e) {
      resolve({ error: (e as Error).message });
      return;
    }
    let data: Record<string, unknown> | null | undefined;
    let gotResult = false; // data 可**合法地**为 null（非中转站/取不到），故用独立标记区分「有结果」与「出错」，绝不把 null 误判成失败
    let error: string | undefined;
    let settled = false;
    const finish = (r: { data?: Record<string, unknown> | null; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(
      () => {
        try {
          void killProcessTree(child.pid); // 杀整棵树（S-03），绝不留孤儿子进程
        } catch {
          /* ignore */
        }
        finish({ error: error || '取参数定义超时' });
      },
      opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : 25000,
    );
    onChildLines(child.stdout, (line) => {
    try {
      const ev = JSON.parse(line) as { type?: string; data?: Record<string, unknown> | null; error?: string };
      if (ev.type === 'result') {
        gotResult = true;
        data = ev.data ?? null;
      } else if (ev.type === 'error') {
        error = ev.error || '取参数定义失败';
      }
    } catch {
      /* 非 JSON 行忽略 */
    }
    });
    child.stderr.on('data', () => {});
    child.on('close', () => finish(gotResult ? { data: data ?? null } : { error: error || '未取到参数定义' }));
    child.on('error', (e) => finish({ error: e.message }));
    try {
      child.stdin.write(JSON.stringify({ gen }));
      child.stdin.end();
    } catch (e) {
      finish({ error: (e as Error).message });
    }
  });
}

/**
 * 跑一次引擎 tts：把一条 AI 回复用**配置的语音合成大模型**（speechGen）念成 mp3。
 * 前端「朗读」按钮默认走它；没配语音模型时后端根本不会调本函数（直接给前端"退回浏览器嗓音"信号）。
 * stdin 喂 {speechGen:{baseURL,apiKey,model,voiceId?,groupId?}, text, voiceId?, speed?}，
 * stdout 收 {type:'result', data:{b64,mime,ext}}。合成失败不抛、返回 {error}（前端据此退回浏览器内置嗓音）。
 * 长文分段合成较慢，默认给较长超时（引擎内部对 429/5xx 值守重试·绝不偷偷截断丢字）。
 */

/** 先按账号和工作类型分配名额，再进入共享引擎。排队不计入执行超时。 */
export async function runEngineStudio(
  subcmd: 'studio-cover' | 'studio-poster' | 'studio-illustrate' | 'studio-image-to-video' | 'studio-subtitle' | 'studio-analyze' | 'studio-edit' | 'studio-pick-highlights' | 'studio-textvideo' | 'studio-autocut' | 'studio-timeline-export' | 'studio-timeline-export-multi' | 'studio-timeline-export-composite' | 'studio-oneclick' | 'studio-transcode' | 'studio-gif' | 'studio-trim' | 'studio-frame' | 'studio-compress' | 'studio-storyboard' | 'studio-vertical' | 'studio-burn' | 'studio-autosub' | 'video-format',
  payload: unknown,
  opts: { timeoutMs?: number; onStatus?: (text: string) => void; fairKey?: string; client?: CreativeClient } = {},
): Promise<StudioResult> {
  const kind = ['studio-cover', 'studio-poster', 'studio-illustrate', 'studio-image-to-video'].includes(subcmd)
    ? 'image' : ['studio-frame', 'studio-analyze', 'studio-edit', 'studio-pick-highlights', 'studio-subtitle'].includes(subcmd)
      ? 'preview' : 'video';
  const leave = enterBackground(); // 排队的也算：封面、海报、图生视频这些不经过 studioTmp，靠这里登记
  try {
    return await withCreativeSlot(kind, opts.fairKey || '创作台', async () => {
      const release = await acquireEngineSlot(opts.fairKey || '创作台');
      try {
        if (opts.client?.destroyed) return { error: '排队等待已取消' };
        return await runEngineStudioNow(subcmd, payload, opts);
      } finally {
        release();
      }
    }, opts.client, opts.onStatus);
  } catch (e) {
    return { error: (e as Error).message || '创作任务未能启动' };
  } finally {
    leave();
  }
}

/** 真正跑那一次创作台子命令（名额已在上面取到手；这一层永远 resolve，绝不抛）。子命令的合法取值由上面那层的联合类型把关。 */
function runEngineStudioNow(
  subcmd: string,
  payload: unknown,
  opts: { timeoutMs?: number; onStatus?: (text: string) => void } = {},
): Promise<StudioResult> {
  return new Promise((resolve) => {
    const { engineDir, py, childEnv } = engineSpawnConfig();
    let child;
    try {
      child = spawn(py, ['-m', 'owlagent_engine.cli', subcmd], { cwd: engineDir, env: childEnv, windowsHide: true });
      trackEngineChild(child); // T94：pid 台账登记（主进程被强杀后，下次启动核对无误再回收）
    } catch (e) {
      resolve({ error: (e as Error).message });
      return;
    }
    const out: StudioResult = {};
    let settled = false;
    const finish = (r: StudioResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(
      () => {
        try {
          void killProcessTree(child.pid); // 杀整棵树（S-03），绝不留孤儿子进程在后台空转重试
        } catch {
          /* ignore */
        }
        finish({ error: out.error || 'AI 处理超时，请稍后重试' });
      },
      opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : 180000,
    );
    onChildLines(child.stdout, (line) => {
      try {
        const ev = JSON.parse(line) as {
          type?: string;
          images?: EngineImage[];
          data?: Record<string, unknown>;
          text?: string;
          error?: string;
          reason?: string;
          transcript?: string;
          title?: string;
        };
        if (ev.type === 'image' && ev.images?.length) {
          out.images = ev.images;
          if (typeof ev.title === 'string') out.title = ev.title; // 海报：把 AI 通读全片凝练的主标题一并接住（封面不带此字段·无害）
        }
        else if (ev.type === 'result' && ev.data) out.data = ev.data;
        else if (ev.type === 'status' && ev.text) {
          out.status = ev.text; // 海报设计说明 / 自动剪辑进度（取最后一条，随结果一起返回）
          try {
            opts.onStatus?.(ev.text); // 自动剪辑：把每一段进度实时转发出去（边剪边报，别等到 close 才给最后一条）
          } catch {
            /* 转发失败绝不影响主流程 */
          }
        } else if (ev.type === 'error') {
          out.error = ev.error || 'AI 处理失败';
          // 录屏一键字幕：no_timing 等机器可判原因 + 识别到的整段文字如实带回，供路由分流处置、别把文字丢了
          if (typeof ev.reason === 'string') out.reason = ev.reason;
          if (typeof ev.transcript === 'string') out.transcript = ev.transcript;
        }
      } catch {
        /* 非 JSON 行忽略 */
      }
    });
    // 引擎 stderr 留尾（用户的「画中画合成导出失败，请稍后重试」没头没尾——引擎/ffmpeg 崩了却只报通用话）：
    //   失败时把引擎真实报错尾巴带给用户（如 ffmpeg 滤镜报错/磁盘满/字体缺），别再让真实死因埋在子进程里。
    let stderrTail = '';
    child.stderr.setEncoding('utf-8');
    child.stderr.on('data', (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-2000);
    });
    child.on('close', () => {
      const baseErr = out.error || 'AI 没产出结果';
      const tail = stderrTail.trim().replace(/\s+/g, ' ').slice(-240);
      finish(
        out.images || out.data
          ? { images: out.images, data: out.data, status: out.status, title: out.title }
          : { error: tail ? `${baseErr}（引擎：${tail}）` : baseErr, reason: out.reason, transcript: out.transcript },
      );
    });
    child.on('error', (e) => finish({ error: e.message }));
    try {
      child.stdin.write(JSON.stringify(payload));
      child.stdin.end();
    } catch (e) {
      finish({ error: (e as Error).message });
    }
  });
}
