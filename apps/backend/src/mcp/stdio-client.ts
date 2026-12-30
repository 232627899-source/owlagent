import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { MCP_PROTOCOL_VERSION, REJECT_ENV_KEYS, MERGE_ENV_KEYS } from './store.js'; // MCP 协议版本（两客户端同值·2026-08-25 归一）+ T101 env 闸清单（一处真源）
import { killPosixTree } from '../runtime/posix-process.js';
import { killProcessTree } from '../runtime/engine-pids.js';
import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from 'node:child_process';

/**
 * MCP stdio 客户端：以子进程方式启动一个本地 MCP server，按 MCP 协议走
 * **JSON-RPC 2.0 over stdio**（newline-delimited JSON：每条消息一行、`\n` 分隔），
 * 完成最小握手（initialize → notifications/initialized → tools/list）以**探活 + 列工具**。
 *
 * 纯标准库（node:child_process），不引第三方 MCP SDK。无论成功失败都**必杀子进程、
 * 清理监听与定时器，绝不泄漏进程**。返回结构化结果给路由层回写状态。
 */


const REJECT_SET = new Set(REJECT_ENV_KEYS.map((k) => k.toLowerCase()));
const MERGE_SET = new Set(MERGE_ENV_KEYS.map((k) => k.toLowerCase()));

function loadEnvPolicy(): { inherit: string[]; append: string[] } {
  try {
    const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../engine/owlagent_engine/mcp_env_policy.json');
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { inherit?: unknown; append?: unknown };
    if (Array.isArray(parsed.inherit) && Array.isArray(parsed.append)) {
      return {
        inherit: parsed.inherit.filter((x): x is string => typeof x === 'string'),
        append: parsed.append.filter((x): x is string => typeof x === 'string'),
      };
    }
  } catch {
    // 缺策略文件时只保留可执行查找路径，不回退到继承整份环境。
  }
  return { inherit: ['PATH'], append: ['PATH', 'PYTHONPATH'] };
}

const ENV_POLICY = loadEnvPolicy();
const INHERIT_SET = new Set(ENV_POLICY.inherit.map((k) => k.toLowerCase()));

/**
 * Windows 上的 npx / npm 是 .cmd 批处理：直接起会报「找不到文件」，而经命令解释器起又要拼命令行、有注入风险。
 * 它们旁边一定放着真正的脚本，改成「node + 那个脚本」来起。找不到就原样返回，由系统报错。
 * 其余系统、其余命令一律原样（.exe 系统自己会按 PATH 找）。
 */
export function resolveCommand(command: string, args: string[], host = { platform: process.platform as string, path: process.env.PATH || process.env.Path || '', exists: fs.existsSync }): [string, string[]] {
  const tool = /^(npx|npm)(?:\.cmd)?$/i.exec(command.trim());
  if (host.platform !== 'win32' || !tool) return [command, args];
  for (const dir of host.path.split(';').map((d) => d.trim().replace(/^"|"$/g, '')).filter(Boolean)) {
    const node = path.win32.join(dir, 'node.exe');
    const cli = path.win32.join(dir, 'node_modules', 'npm', 'bin', `${tool[1].toLowerCase()}-cli.js`);
    if (host.exists(node) && host.exists(cli)) return [node, [cli, ...args]];
  }
  return [command, args];
}

/**
 * ★T101 spawn 前最后一道 env 闸（第二闸；store 归一是第一闸、引擎 mcp_client 是第三闸）：
 *  · 硬拒清单键 → 直接剥掉（它们只能用来在起进程那一瞬间先执行别的代码）；
 *  · PATH / PYTHONPATH → **追加合并**（进程自身的值在前、用户填的值在后）：
 *    「给 MCP 服务补查找路径」的能力原样保住，「把 node/python 指到恶意二进制」被堵死。
 */
export function sanitizeMcpEnv(base: NodeJS.ProcessEnv, extra: Record<string, string>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (INHERIT_SET.has(k.toLowerCase()) && typeof v === 'string') out[k] = v;
  }
  for (const [k, v] of Object.entries(extra || {})) {
    const lk = k.trim().toLowerCase();
    if (REJECT_SET.has(lk)) continue;
    if (MERGE_SET.has(lk)) {
      const hit = Object.entries(base).find(([bk]) => bk.toLowerCase() === lk);
      const cur = hit?.[1];
      out[hit?.[0] ?? k] = cur ? `${cur}${path.delimiter}${v}` : v;
      continue;
    }
    out[k] = v;
  }
  return out;
}

export interface ProbeResult {
  ok: boolean;
  toolCount?: number;
  tools?: string[];
  serverInfo?: unknown;
  error?: string;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string };
}

/**
 * 探测一个 stdio MCP server。
 * @param command 启动命令（如 `npx`、`node`）
 * @param args    命令参数
 * @param env     额外环境变量（经 sanitizeMcpEnv 合并进 process.env）
 * @param timeoutMs 整个握手的超时上限
 * @param spawnImpl 测试注入点：stub 计数用；生产恒为 node:child_process 的 spawn
 */
export function probeStdioMcp(
  command: string,
  args: string[],
  env: Record<string, string>,
  timeoutMs = 10000,
  spawnImpl?: typeof spawn,
): Promise<ProbeResult> {
  return new Promise<ProbeResult>((resolve) => {
    if (!command || typeof command !== 'string') {
      resolve({ ok: false, error: '缺少启动命令' });
      return;
    }

    let child: ChildProcessWithoutNullStreams | null = null;
    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    let stdoutBuf = '';
    let stderrBuf = '';
    let serverInfo: unknown;
    const ownsGroup = process.platform !== 'win32' && !spawnImpl; // 只对自己真起的进程按组结束（测试替身的进程号不能拿去发信号）

    // —— 统一收尾：杀子进程、清理监听与定时器，确保只 resolve 一次。——
    const finish = (result: ProbeResult): void => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (child) {
        try {
          child.stdout?.removeAllListeners();
          child.stderr?.removeAllListeners();
          child.removeAllListeners();
          child.stdin?.removeAllListeners();
        } catch {
          /* ignore */
        }
        // 防进程泄漏：先 kill，若仍存活再强杀。
        try {
          const pid = child.pid;
          if (ownsGroup && pid) {
            // macOS / Linux：npx / uvx 只是启动器，真正的服务是它拉起的子进程，要整组收（spawn 时已让它自成一组）。
            killPosixTree(pid, 'SIGTERM');
            setTimeout(() => killPosixTree(pid), 500).unref?.();
          } else if (process.platform === 'win32' && !spawnImpl && pid && child.exitCode === null && child.signalCode === null) {
            // Windows 同理，而且要趁启动器还在时整棵收：先结束它，它拉起的服务就找不到归属了。
            const c = child;
            void killProcessTree(pid).then(() => c.kill('SIGKILL')).catch(() => undefined);
          } else if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGTERM');
            const c = child;
            setTimeout(() => {
              try {
                if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
              } catch {
                /* ignore */
              }
            }, 500).unref?.();
          }
        } catch {
          /* ignore */
        }
        child = null;
      }
      resolve(result);
    };

    const fail = (msg: string): void => finish({ ok: false, error: msg });

    const send = (msg: Record<string, unknown>): void => {
      if (settled || !child || !child.stdin.writable) return;
      try {
        child.stdin.write(JSON.stringify(msg) + '\n');
      } catch {
        fail('写入子进程 stdin 失败');
      }
    };

    // —— 处理一条已解析的 JSON-RPC 消息。——
    const handleMessage = (msg: JsonRpcResponse): void => {
      if (msg.id === 1) {
        // initialize 的响应
        if (msg.error) {
          fail('initialize 失败：' + (msg.error.message || '未知错误'));
          return;
        }
        serverInfo = (msg.result as { serverInfo?: unknown } | undefined)?.serverInfo;
        // 通知 initialized（无 id），随后请求工具列表。
        send({ jsonrpc: '2.0', method: 'notifications/initialized' });
        send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
        return;
      }
      if (msg.id === 2) {
        // tools/list 的响应
        if (msg.error) {
          fail('tools/list 失败：' + (msg.error.message || '未知错误'));
          return;
        }
        const rawTools = (msg.result as { tools?: unknown } | undefined)?.tools;
        const tools = Array.isArray(rawTools)
          ? rawTools
              .map((t) => (t && typeof t === 'object' ? (t as { name?: unknown }).name : undefined))
              .filter((n): n is string => typeof n === 'string')
          : [];
        finish({ ok: true, toolCount: tools.length, tools, serverInfo });
        return;
      }
      // 其它通知/请求（如 server→client 的 ping）一律忽略。
    };

    // —— 按 stdout 缓冲拆行解析 newline-delimited JSON。——
    const onStdout = (chunk: Buffer): void => {
      stdoutBuf += chunk.toString('utf8');
      let nl: number;
      while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (!line) continue;
        let parsed: JsonRpcResponse;
        try {
          parsed = JSON.parse(line) as JsonRpcResponse;
        } catch {
          continue; // 非 JSON 行（部分 server 会打印日志），跳过。
        }
        handleMessage(parsed);
        if (settled) return;
      }
    };

    try {
      const [exe, argv] = resolveCommand(command, Array.isArray(args) ? args : []);
      // ★T101：env 经 sanitizeMcpEnv 过闸（注入键剥掉、PATH/PYTHONPATH 追加合并）后才进子进程。
      const opts: SpawnOptionsWithoutStdio = { env: sanitizeMcpEnv(process.env, env), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: ownsGroup };
      child = spawnImpl ? spawnImpl(exe, argv, opts) : spawn(exe, argv, opts); // 注入优先（测试计数），生产走真 spawn——两者必须同一行，运行资源清单按行计数
    } catch (e) {
      fail('启动子进程失败：' + (e instanceof Error ? e.message : String(e)));
      return;
    }

    timer = setTimeout(() => {
      const tail = stderrBuf.trim().slice(-300);
      fail('连接超时（' + timeoutMs + 'ms）' + (tail ? '；stderr：' + tail : ''));
    }, timeoutMs);
    timer.unref?.();

    child.on('error', (e: Error) => {
      fail('子进程错误：' + e.message);
    });
    child.on('exit', (code, signal) => {
      // 已成功拿到结果后子进程退出属正常收尾，不再覆盖结果。
      if (settled) return;
      const tail = stderrBuf.trim().slice(-300);
      fail(
        '子进程提前退出（code=' + code + (signal ? ', signal=' + signal : '') + '）' + (tail ? '；stderr：' + tail : ''),
      );
    });
    child.stdout.on('data', onStdout);
    child.stderr.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
      if (stderrBuf.length > 8192) stderrBuf = stderrBuf.slice(-8192);
    });
    child.stdin.on('error', () => {
      /* EPIPE 等：交给 exit/error 兜底，避免未捕获异常。 */
    });

    // 发起握手：initialize（id:1）。
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'owlagent', version: '1.0' },
      },
    });
  });
}
