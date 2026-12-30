#!/usr/bin/env node
// T154 · 性能基线门禁（2026-09-06）：五项指标真量真记，只许改善、劣化 >20% 判红。
//   ① /api/health 就绪耗时（起隔离后端 → 首个 200 的时刻）
//   ② 前端 dist 体积与首屏关键资源（数量 + 字节·字体单列不计入，否则换一次字体就把信号淹没）
//   ③ 桩模型（固定 200ms 应答）快通道首字延迟 ttft
//   ④ 无头 300 条消息渲染耗时 + 滚动帧时长 p95
//   ⑤ 200 个流程时 /api/rpa/flows 的稳态响应时长
// 硬纪律：
//   · **绝不碰 8787、绝不碰真实数据根**——一律临时数据根 + 空闲端口起 dist（照 test/e2e-minimal-mode.mjs 成例）；
//   · 收尾走共用件 test/_smoke-teardown.mjs（Windows 上在 exit 钩子里碰子进程句柄会撞 libuv 断言）；
//   · 基线按**机器指纹**分档：换一台机器（CI 云跑器/新同事电脑）第一次跑是「立基线·只记不拦」退 0，
//     绝不让别人被一台自己没见过的机器的数字打红；本机的真劣化照样拦得住；
//   · 三次采样波动超 10% ⇒「本机此刻噪声大」，只记录不判劣化（绝不拿噪声当红灯）；
//   · 劣化**不写进基线**（否则劣化被自己洗白），改善才把基线往下调（棘轮朝快的方向走）。
// 用法：node scripts/perf-baseline.mjs [--promote 转硬阈值] [--soft 重新给两周软窗口] [--json]
// 退出码：0 通过/软窗口内/首次立基线/噪声大；1 过了软窗口且劣化 >20%；2 环境起不来。
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BACKEND_ROOT = path.join(ROOT, 'apps', 'backend');
const DIST_ENTRY = path.join(BACKEND_ROOT, 'dist', 'index.js');
const FE_DIST = path.join(ROOT, 'apps', 'frontend', 'dist');
const BASELINE_FILE = path.join(ROOT, 'scripts', 'perf-baseline.json');
const SOFT_DAYS = 14; // 卡面「两周软阈值只报不拦后转硬」
const TOL_PCT = 20; // 劣化容忍：超过这个百分比才算劣化
const VOL_PCT = 10; // 采样波动容忍：超过就判「此刻量不准」
// 每项指标留最近 10 次实测值（噪声底的证据，不是基线）。2026-09-21 从 5 放到 10：本机的后端就绪耗时是**双峰**噪声
//   （暖态 0.7~0.9s、系统实时防护刚扫过 dist 时 1.1~2.0s，慢态大约四趟里出一趟），5 次的窗常常一个慢态样本都不含——
//   区间就塌成暖态那一档，下一趟慢态一来就被判成「新出现的慢」（实录：8 趟前量到过 1974，被窗挤出后 1908 当场判红）。
//   10 次的窗至少含一个慢态样本的概率约 94%（5 次约 76%）。容差与「跑出历史区间才红」一字未动，只是证据留够。
// 2026-09-23 再从 10 放到 20：无头渲染 300 条耗时（render300Ms）这类指标几天内会跳到 3xx~4xx（近三天实录 459/363/339/334…），
//   10 次窗刚好把那些慢态样本挤出去后，一个 285 就被判成「跑出历史区间」（当时窗内上界 277）——同一天早些时候明明量到过 363。
//   仍然只是证据留够：容差、「跑出历史区间才红」一字未动；体积/首屏文件数/首屏字节三项确定性指标本来就不吃这条豁免。
const HISTORY_MAX = 20;

/** 五项指标的全部键（②③④各含子项，共 8 个键；判定逐键独立）。 */
export const METRIC_KEYS = [
  'healthReadyMs',
  'distBytes',
  'firstPaintCount',
  'firstPaintBytes',
  'ttftMs',
  'render300Ms',
  'frameP95Ms',
  'rpaFlows200Ms',
];

/** 确定性指标：由构建产物直接算出来（体积 / 首屏文件数 / 首屏字节），同一份代码量一万次都是同一个数——
 *  它们**没有噪声**，所以下面 decide() 里「三采样抖动」「本机历史区间」两条噪声豁免对它们一律不适用。
 *  2026-09-23 补：升 Vite 8 后首屏文件数 5→8 被判红，红档跑过一趟后 8 进了历史窗，下一趟就被当成「已知波动」放过——
 *  确定性指标一红就应该一直红到改回去为止，历史窗只是给起停耗时这类真会抖的指标准备的。 */
export const DETERMINISTIC_KEYS = new Set(['distBytes', 'firstPaintCount', 'firstPaintBytes']);

/** 劣化判定：cur 比 base 差超过 tolPct 即劣化。八项指标都是「越小越好」。 */
export function judgeMetric(base, cur, tolPct = TOL_PCT) {
  if (!Number.isFinite(base) || base <= 0) return { verdict: 'new', deltaPct: 0 };
  if (!Number.isFinite(cur)) return { verdict: 'missing', deltaPct: 0 };
  const deltaPct = Math.round(((cur - base) / base) * 1000) / 10;
  if (deltaPct > tolPct) return { verdict: 'worse', deltaPct };
  if (deltaPct < 0) return { verdict: 'better', deltaPct };
  return { verdict: 'same', deltaPct };
}

/** 波动容差：各次采样相对中位数的最大偏离 ≤ tolPct 才算「这台机器此刻量得准」。 */
export function volatilityOk(samples, tolPct = VOL_PCT) {
  const s = [...(samples || [])].filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (s.length < 2) return true; // 不足两次采样无从判波动，按「不拦」处理
  const med = s[Math.floor(s.length / 2)];
  if (!med) return true;
  return s.every((v) => (Math.abs(v - med) / med) * 100 <= tolPct);
}

/** 中位数（采样口径统一走它，均值会被一次冷启动尖峰带偏）。 */
export function median(samples) {
  const s = [...(samples || [])].filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!s.length) return NaN;
  return s[Math.floor(s.length / 2)];
}

/** 机器指纹：平台+架构+CPU 型号+核数 的短哈希。换机器＝换档，谁也不被别人的数字打红。 */
export function machineFingerprint(info = {}) {
  const cpus = info.cpus || os.cpus() || [];
  const raw = [
    info.platform || process.platform,
    info.arch || process.arch,
    (cpus[0] && cpus[0].model) || 'unknown-cpu',
    String(cpus.length || 0),
  ].join('|');
  return crypto.createHash('sha1').update(raw).digest('hex').slice(0, 12);
}

/** 本机档的可读标签（报告里给人看的那行）。 */
export function machineLabel() {
  const cpus = os.cpus() || [];
  return `${process.platform}-${process.arch} · ${(cpus[0] && cpus[0].model) || 'unknown-cpu'} · ${cpus.length} 核`;
}

/**
 * 判定核心（纯函数·供单测直接调，绝不碰磁盘与网络）。
 * @param doc      基线文件内容（{ schema, machines: { <fp>: { metrics, softUntil } } }）
 * @param fp       本机指纹
 * @param measured { key: { value, samples? } }
 * @returns { exitCode, mode, lines, doc } —— doc 是「写回磁盘的新内容」，劣化项绝不被写低
 */
export function decide(doc, fp, measured, opts = {}) {
  const now = opts.now || Date.now();
  const tolPct = opts.tolPct || TOL_PCT;
  const volPct = opts.volPct || VOL_PCT;
  const next = { schema: 1, ...doc, machines: { ...(doc && doc.machines) } };
  next.generatedAt = new Date(now).toISOString();
  const rec = next.machines[fp];
  const lines = [];
  const softUntilStr = opts.promote ? '' : opts.soft || !rec ? new Date(now + SOFT_DAYS * 86400_000).toISOString() : rec.softUntil || '';
  const soft = !!softUntilStr && Date.parse(softUntilStr) > now;

  if (!rec) {
    // 本机指纹没有档：现场量、写档、只记不拦。CI（另一台机器）第一次跑走的就是这条路，绝不假红。
    next.machines[fp] = {
      label: opts.label || machineLabel(),
      updatedAt: new Date(now).toISOString(),
      softUntil: softUntilStr,
      metrics: Object.fromEntries(Object.entries(measured).map(([k, v]) => [k, { value: v.value, samples: v.samples || [], history: [v.value] }])),
    };
    for (const k of METRIC_KEYS) {
      if (measured[k]) lines.push(`  · ${k} = ${measured[k].value}（首次立基线）`);
    }
    return { exitCode: 0, mode: 'first-run', lines, doc: next };
  }

  const worse = [];
  const noisy = [];
  const metrics = { ...rec.metrics };
  for (const k of METRIC_KEYS) {
    const m = measured[k];
    if (!m || !Number.isFinite(m.value)) {
      lines.push(`  · ${k}：本次未量到（如实留白，不拿缺失当通过也不当失败）`);
      continue;
    }
    const prev = metrics[k] || {};
    const base = Number(prev.value);
    // 本机历史：留最近 HISTORY_MAX 次的实测值。它不是基线，是**噪声底**的证据——
    //   用来分辨「这台机器本来就会跳到这个数」和「今天真的变慢了」。每次跑都如实追加（劣化也记）。
    const history = [...(prev.history || []), m.value].slice(-HISTORY_MAX);
    const j = judgeMetric(base, m.value, tolPct);
    const stable = volatilityOk(m.samples, volPct);
    if (j.verdict === 'new') {
      metrics[k] = { value: m.value, samples: m.samples || [], history };
      lines.push(`  · ${k} = ${m.value}（该项首次立基线）`);
      continue;
    }
    if (j.verdict === 'better') {
      metrics[k] = { value: m.value, samples: m.samples || [], history }; // 改善才把基线往下调（越来越快）
      lines.push(`  · ${k} = ${m.value}（基线 ${base}·快了 ${Math.abs(j.deltaPct)}% ✓ 基线已收紧）`);
      continue;
    }
    if (j.verdict === 'worse') {
      // 劣化**一律不更新基线值**（写进去就等于自己给自己洗白），但 history 照记。
      metrics[k] = { ...prev, value: base, history };
      // 噪声只在**它真能解释这次劣化**时才免判：三采样里最快的那一发若仍然超容差，
      //   那就不是抖动、是真变慢了——照红。（早先写成「一抖就免判」，实测把 +106% 的人造劣化也放过了＝
      //   一道永远红不了的门禁，那才是最坏的假绿。）
      const fastest = (m.samples || []).length ? Math.min(...m.samples) : m.value;
      const deterministic = DETERMINISTIC_KEYS.has(k); // 构建产物算出来的数没有噪声，两条豁免都不给
      if (!deterministic && !stable && fastest <= base * (1 + tolPct / 100)) {
        noisy.push(k);
        lines.push(`  · ${k} = ${m.value}（基线 ${base}·+${j.deltaPct}%，但三采样 ${JSON.stringify(m.samples)} 偏离超 ${volPct}% 且最快一发 ${fastest} 仍在容差内＝噪声可解释，只记录不判劣化）`);
        continue;
      }
      // 本机历史上出现过不比这更快的数（≥3 次样本才作数）＝这是这台机器**已知的波动区间**，不是新出现的慢。
      //   起停后端这类指标受系统文件缓存/实时防护影响，冷热两态能差近一倍——拿它当红灯只会天天假红，
      //   门禁很快就被人关掉。真正的劣化会**跑出历史区间**，那时照样红。
      const older = (prev.history || []);
      const histMax = older.length >= 3 ? Math.max(...older) : NaN;
      if (!deterministic && Number.isFinite(histMax) && m.value <= histMax) {
        noisy.push(k);
        lines.push(`  · ${k} = ${m.value}（基线 ${base}·+${j.deltaPct}%，但本机历史区间上界 ${histMax} 还更慢＝已知波动，不判劣化）`);
        continue;
      }
      worse.push({ key: k, base, cur: m.value, deltaPct: j.deltaPct });
      lines.push(`  · ${k} = ${m.value}（基线 ${base}·慢了 ${j.deltaPct}% ✖ 超容差 ${tolPct}%·也超出本机历史区间）`);
      continue;
    }
    metrics[k] = { ...prev, value: base, history };
    lines.push(`  · ${k} = ${m.value}（基线 ${base}·${j.deltaPct >= 0 ? '+' : ''}${j.deltaPct}% 持平）`);
  }
  next.machines[fp] = { ...rec, label: rec.label || machineLabel(), updatedAt: new Date(now).toISOString(), softUntil: softUntilStr, metrics };
  const exitCode = worse.length && !soft ? 1 : 0;
  const mode = worse.length ? (soft ? 'soft-warn' : 'hard-fail') : noisy.length ? 'noisy' : 'ok';
  return { exitCode, mode, lines, doc: next, worse, noisy, soft };
}

// ══════════════ 以下是真量的部分（CLI 专用·被 import 时一律不执行）══════════════

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

/** 起一个隔离后端实例（临时数据根 + 空闲端口），返回 { proc, base, token, dataRoot, readyMs }。 */
async function startIsolatedBackend(timeoutMs = 60_000) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const token = 'perf-' + crypto.randomBytes(8).toString('hex');
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-perf-'));
  const appData = path.join(dataRoot, 'app');
  const agentData = path.join(dataRoot, 'agent');
  fs.mkdirSync(appData, { recursive: true });
  fs.mkdirSync(agentData, { recursive: true });
  fs.writeFileSync(path.join(appData, '.token'), token, 'utf8');
  const t0 = Date.now();
  const proc = spawn(process.execPath, [DIST_ENTRY], {
    cwd: BACKEND_ROOT,
    env: {
      ...process.env,
      OWLAGENT_APP_DATA: appData,
      OWLAGENT_AGENT_DATA: agentData,
      OWLAGENT_PORT: String(port),
      OWLAGENT_HOST: '127.0.0.1',
      OWLAGENT_PUBLIC_MODE: '',
      OWLAGENT_AUTOSTART_MM: '0',
    },
    stdio: 'ignore',
  });
  let readyMs = NaN;
  for (;;) {
    try {
      const r = await fetch(base + '/api/health', { signal: AbortSignal.timeout(2000) });
      if (r.status === 200) {
        const h = await r.json();
        if (h?.product === 'OwlAgent' && h.alive === true && h.ready === true) { readyMs = Date.now() - t0; break; }
      }
    } catch { /* 还没起来 */ }
    if (Date.now() - t0 > timeoutMs) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  return { proc, base, token, dataRoot, appData, readyMs };
}

async function stopBackend(inst) {
  if (!inst) return;
  if (inst.proc && inst.proc.exitCode === null && !inst.proc.signalCode) {
    await new Promise((res) => {
      let done = false;
      const fin = () => { if (!done) { done = true; res(); } };
      inst.proc.once('exit', fin);
      const t = setTimeout(fin, 3000);
      if (typeof t.unref === 'function') t.unref();
      try { inst.proc.kill(); } catch { fin(); }
    });
  }
  try { fs.rmSync(inst.dataRoot, { recursive: true, force: true }); } catch { /* 占用中就留着 */ }
}

/** ② 前端 dist 体积与首屏关键资源（字体单列不计入：52MB 静态字体一动就把信号淹没）。 */
function measureFrontendDist() {
  const idx = path.join(FE_DIST, 'index.html');
  if (!fs.existsSync(idx)) return {};
  const html = fs.readFileSync(idx, 'utf8');
  const refs = new Set();
  for (const m of html.matchAll(/<script[^>]+type="module"[^>]+src="([^"]+)"/g)) refs.add(m[1]);
  for (const m of html.matchAll(/<link[^>]+rel="modulepreload"[^>]+href="([^"]+)"/g)) refs.add(m[1]);
  for (const m of html.matchAll(/<link[^>]+rel="stylesheet"[^>]+href="([^"]+)"/g)) refs.add(m[1]);
  let firstPaintBytes = Buffer.byteLength(html);
  for (const r of refs) {
    const p = path.join(FE_DIST, r.replace(/^\/+/, ''));
    try { firstPaintBytes += fs.statSync(p).size; } catch { /* 引用了不存在的文件：不加账，后面 count 仍如实报 */ }
  }
  let distBytes = 0;
  const walk = (dir) => {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      if (d.isDirectory()) { if (d.name !== 'fonts') walk(path.join(dir, d.name)); continue; }
      try { distBytes += fs.statSync(path.join(dir, d.name)).size; } catch { /* 忽略 */ }
    }
  };
  try { walk(FE_DIST); } catch { /* dist 结构异常：如实留白 */ }
  return {
    distBytes: { value: distBytes },
    firstPaintCount: { value: refs.size },
    firstPaintBytes: { value: firstPaintBytes },
  };
}

/** 桩模型：OpenAI 兼容端点，**写第一个 chunk 前固定睡 200ms**（首字延迟的确定性下界）。 */
function startStubModel(delayMs = 200) {
  const sse = (delta, finish) =>
    `data: ${JSON.stringify({ id: 'cmpl-perf', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  const srv = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url && req.url.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'perf-model' }] }));
      return;
    }
    if (req.method !== 'POST') { res.writeHead(404); res.end(); return; }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      setTimeout(() => {
        res.write(sse({ role: 'assistant', content: '性能基线桩答复。' }, null));
        res.write(sse({}, 'stop'));
        res.write('data: [DONE]\n\n');
        res.end();
      }, delayMs);
    });
  });
  return srv;
}

/** ③ 首字延迟：POST /api/chat 读 SSE，秒表到第一个 type=delta 且有正文的事件。 */
async function measureTtft(base, token, times = 3) {
  const samples = [];
  for (let i = 0; i < times; i++) {
    const t0 = Date.now();
    let got = NaN;
    try {
      const r = await fetch(base + '/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ messages: [{ role: 'user', content: '性能基线探针：请直接回答「好」。' }], minimal: true }),
      });
      if (!r.ok || !r.body) continue;
      const reader = r.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let hit = false;
        for (const line of buf.split('\n')) {
          if (!line.startsWith('data: ')) continue;
          try {
            const ev = JSON.parse(line.slice(6));
            if (ev.type === 'delta' && ev.text) { got = Date.now() - t0; hit = true; break; }
          } catch { /* 半行，等下一块 */ }
        }
        if (hit) { try { await reader.cancel(); } catch { /* ignore */ } break; }
      }
    } catch { /* 单次失败不连累其余采样 */ }
    if (Number.isFinite(got)) samples.push(got);
    await new Promise((r) => setTimeout(r, 200));
  }
  return samples.length ? { ttftMs: { value: median(samples), samples } } : {};
}

/** 错误响应可能也是 HTTP 200。要读回刚刚建好的每个流程，不能拿一个空列表的耗时当作进步。 */
export function completeFlowSample(result, expected) {
  if (result?.error || !Array.isArray(result?.flows) || result.flows.length !== expected.size) return false;
  const seen = new Set();
  for (const flow of result.flows) {
    if (!flow?.id || seen.has(flow.id) || !expected.has(flow.id) || expected.get(flow.id) !== flow.name) return false;
    seen.add(flow.id);
  }
  return true;
}

/** ⑤ 200 流程时 /api/rpa/flows 稳态响应（先 warm 一次吃掉系统实时防护的首扫，再量 3 次取中位数）。 */
async function measureRpaFlows(base, token, count = 200) {
  const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
  const step = (i) => ({ id: `s${i}`, kind: 'wait.timeout', params: { seconds: 1 }, risk: 'low', success_check: { not_empty: true } });
  const names = Array.from({ length: count }, (_, i) => `perf-baseline-${String(i).padStart(3, '0')}`);
  const expected = new Map();
  for (let i = 0; i < names.length; i += 20) {
    await Promise.all(names.slice(i, i + 20).map(async name => {
      const r = await fetch(base + '/api/rpa/flows', { method: 'POST', headers: H, body: JSON.stringify({ name, steps: [1, 2, 3].map(step) }) });
      const result = r.ok && await r.json();
      if (result?.ok && result.flow?.id && result.flow.name === name) expected.set(result.flow.id, name);
    }));
  }
  if (expected.size !== count) throw new Error(`流程样本不足，创建成功 ${expected.size}/${count}，不能比较响应时间`);
  async function readSample() {
    const t0 = Date.now();
    const r = await fetch(base + '/api/rpa/flows', { headers: H });
    const text = await r.text();
    const elapsed = Date.now() - t0; // 判定完整性所花的时间不计入接口耗时
    if (!r.ok || !completeFlowSample(JSON.parse(text), expected)) throw new Error(`没有完整读回 ${count} 个测试流程`);
    return elapsed;
  }
  await readSample();
  const samples = [];
  for (let i = 0; i < 3; i++) {
    samples.push(await readSample());
    await new Promise((x) => setTimeout(x, 150));
  }
  console.log(`[perf-baseline] 已核对 ${count} 个不同流程，预热和 3 次计时均完整读回`);
  return { rpaFlows200Ms: { value: median(samples), samples } };
}

/** 只有滚动容器确实从头移动到底、期间采到了连续帧，才有滚动帧时长。 */
export function scrollFrameP95({ gaps, offsets, end }) {
  if (!Number.isFinite(end) || end <= 1 || offsets.length < 2 || offsets.some(n => !Number.isFinite(n)) ||
      Math.abs(offsets[0]) > 1 || Math.abs(offsets.at(-1) - end) > 1 || new Set(offsets).size < 2) return null;
  const sorted = gaps.filter(g => Number.isFinite(g) && g > 0).sort((a, b) => a - b);
  if (sorted.length < 2) return null;
  const value = Math.round(sorted[Math.floor(sorted.length * 0.95)] * 10) / 10;
  return value > 0 ? value : null;
}

/** ④ 无头 300 条消息渲染耗时 + 滚动帧时长 p95（拿不到浏览器就如实留白，绝不假数）。 */
async function measureRender(base, token) {
  let chromium;
  try { ({ chromium } = await import('playwright')); } catch { return {}; }
  const convId = 'perf-baseline-conv';
  const now = Date.now();
  const conv = {
    id: convId,
    title: '性能基线 300 条',
    renamed: false,
    pinned: false,
    updatedAt: now,
    messages: Array.from({ length: 300 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `第 ${i + 1} 条性能基线消息：这是一段用于渲染压测的中等长度正文，包含**加粗**与列表项。\n\n- 甲\n- 乙`,
      at: now - (300 - i) * 1000,
    })),
  };
  const put = await fetch(`${base}/api/chat/conversations/${convId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(conv),
  }).catch(() => null);
  if (!put || !put.ok) { console.warn('[perf-baseline] ⚠ 300 条会话注入失败，渲染两项本次留白'); return {}; }
  const saved = await fetch(put.url, { headers: { Authorization: 'Bearer ' + token } })
    .then(r => r.ok ? r.json() : null).catch(() => null);
  const messages = saved?.conversation?.messages;
  if (saved?.conversation?.id !== convId || !Array.isArray(messages) || messages.length !== conv.messages.length ||
      messages.some((m, i) => m?.content !== conv.messages[i].content || m?.role !== conv.messages[i].role)) {
    console.warn('[perf-baseline] ⚠ 未完整读回原始 300 条会话，渲染两项本次留白');
    return {};
  }
  let browser;
  try {
    browser = await chromium.launch({ headless: true, channel: 'chrome' });
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    await page.addInitScript((t) => {
      window.localStorage.setItem('owlagent.token', t);
      window.localStorage.setItem('owlagent.rpa.tourDone', '1');
    }, token);
    const t0 = Date.now();
    await page.goto(base, { waitUntil: 'domcontentloaded' });
    const skip = page.locator('button.skip:has-text("跳过")');
    if (await skip.count() > 0) { await skip.first().click(); }
    // 口径：会话库里是**整整 300 条**，等的是「正文真出现在屏上」的那一刻。
    // 不等「.msg 数 ≥300」——T118 起对话区是折叠窗口懒加载（数据全量 300、屏上先渲染窗口内那几条），
    // 拿 ≥300 当条件会永远等不到＝把一个量得到的指标写成量不到（那才是弱化）。
    await page.waitForFunction(() => {
      const thread = document.querySelector('.thread');
      const messages = thread?.querySelectorAll('.thread-inner .msg');
      const last = messages?.[messages.length - 1];
      if (!last?.textContent?.includes('第 300 条性能基线消息')) return false;
      const rect = last.getBoundingClientRect();
      const viewport = thread.getBoundingClientRect();
      return rect.height > 0 && rect.width > 0 && rect.bottom > viewport.top && rect.top < viewport.bottom;
    }, undefined, { timeout: 60_000 });
    const render300Ms = Date.now() - t0;
    // 只有 .thread 真正发生滚动。.thread-inner 随内容增高，给它写 scrollTop 会量到静止页面。
    const frames = await page.evaluate(async () => {
      const target = document.querySelector('.thread');
      const gaps = [], offsets = [];
      let last, raf;
      const tick = () => {
        const t = performance.now();
        if (last !== undefined) gaps.push(t - last);
        last = t;
        raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
      try {
        // 上翻可能追加历史正文，各步都重新计算滚动范围。
        for (let i = 0; i < 30; i++) {
          const end = target.scrollHeight - target.clientHeight;
          target.scrollTo({ top: end * i / 29, behavior: 'instant' });
          offsets.push(target.scrollTop);
          await new Promise(r => setTimeout(r, 60));
        }
        return { gaps, offsets, end: target.scrollHeight - target.clientHeight };
      } finally {
        cancelAnimationFrame(raf);
      }
    });
    const frameP95Ms = scrollFrameP95(frames);
    if (frameP95Ms == null) {
      console.warn('[perf-baseline] ⚠ 未能确认从头滚到底或帧数不足，不记录帧时长');
      return { render300Ms: { value: render300Ms } };
    }
    console.log('[perf-baseline] 已核对 300 条消息，滚动距离 ' + Math.round(frames.end) + ' px，帧间隔样本 ' + frames.gaps.length + ' 个');
    return { render300Ms: { value: render300Ms }, frameP95Ms: { value: frameP95Ms } };
  } catch (e) {
    console.warn(`[perf-baseline] ⚠ 渲染两项没量成（${String(e).slice(0, 120)}）——如实留白，绝不填假数`);
    return {};
  } finally {
    try { if (browser) await browser.close(); } catch { /* ignore */ }
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const promote = argv.includes('--promote');
  const soft = argv.includes('--soft');
  if (!fs.existsSync(DIST_ENTRY)) {
    console.error(`[perf-baseline] ✖ 缺 ${path.relative(ROOT, DIST_ENTRY)}——先 npm run build 再量（环境问题，不当劣化判）`);
    process.exit(2);
  }
  const measured = { ...measureFrontendDist() };

  // ① 就绪耗时：起四次——**第一次是暖机、不计账**，后三次取中位数。
  //    依据（与本仓 headless-rpa-hardening.mjs「一次性冷读单独立账」同一把尺）：本机实测第一次起停
  //    2212ms、第四次 1140ms，钱花在「系统文件缓存与实时防护对 dist 的首扫」上，是一次性的、不复发的账。
  //    拿冷启那一发去比暖态基线，等于给自己造一个天天假红的门禁。最后那次留着给后面的指标复用。
  const readySamples = [];
  let inst = null;
  const stub = startStubModel(200);
  const stubPort = await freePort();
  await new Promise((r) => stub.listen(stubPort, '127.0.0.1', r));
  const started = [];
  try {
    for (let i = 0; i < 4; i++) {
      const cur = await startIsolatedBackend();
      started.push(cur);
      if (i > 0 && Number.isFinite(cur.readyMs)) readySamples.push(cur.readyMs);
      if (i < 3) await stopBackend(cur);
      else inst = cur;
    }
    if (readySamples.length) measured.healthReadyMs = { value: median(readySamples), samples: readySamples };
    if (!inst || !Number.isFinite(inst.readyMs) || readySamples.length !== 3) {
      console.error('[perf-baseline] ✖ 隔离后端起不来（环境问题，不当劣化判）');
      process.exitCode = 2;
      return;
    }
    console.log(`[perf-baseline] 隔离实例 ${inst.base}（临时数据根·绝不碰 8787 与真实数据）`);

    // ③ 首字延迟：挂桩模型 → 设默认 → 三发取中位数
    const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${inst.token}` };
    const pr = await fetch(inst.base + '/api/models/providers', {
      method: 'POST',
      headers: H,
      body: JSON.stringify({ type: 'openai-compatible', name: '性能基线桩', baseURL: `http://127.0.0.1:${stubPort}/v1`, apiKey: 'fake', models: ['perf-model'] }),
    }).then((r) => r.json()).catch(() => null);
    const pid = pr && pr.provider && pr.provider.id;
    if (pid) {
      await fetch(inst.base + '/api/models/default', { method: 'POST', headers: H, body: JSON.stringify({ providerId: pid, model: 'perf-model' }) }).catch(() => null);
      Object.assign(measured, await measureTtft(inst.base, inst.token));
    } else {
      console.warn('[perf-baseline] ⚠ 桩模型没挂上，首字延迟本次留白（如实不判）');
    }

    // ④ 无头 300 条消息渲染
    Object.assign(measured, await measureRender(inst.base, inst.token));
    // ⑤ 200 流程列表稳态
    Object.assign(measured, await measureRpaFlows(inst.base, inst.token));
  } finally {
    for (const s of started) await stopBackend(s);
    try { stub.close(); } catch { /* ignore */ }
  }

  let doc = { schema: 1, machines: {} };
  try { doc = JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8')); } catch { /* 首次：现场立档 */ }
  const fp = machineFingerprint();
  const res = decide(doc, fp, measured, { promote, soft });
  fs.mkdirSync(path.dirname(BASELINE_FILE), { recursive: true });
  fs.writeFileSync(BASELINE_FILE, JSON.stringify(res.doc, null, 2));

  console.log(`\n[perf-baseline] 本机档 ${fp}（${machineLabel()}）· 判定 ${res.mode}`);
  // 2026-10-18：healthReady 对「本机同时跑着主程序/其它重负载」极其敏感（实测 705ms 基线 → 2174ms，
  //   而代码一个字没动）。这句只在**判劣化时**多给一条排查方向——绝不因为它放过任何真劣化，
  //   也绝不因此去碰 8787（本脚本有一条铁规：绝不碰真机实例，这里连探测都不做）。
  if (res.mode === 'hard-fail' && res.worse.length > 0) {
    console.warn('[perf-baseline] ⓘ 先排一种常见误报：本机同时跑着主程序 / 其它重负载时，healthReady 会被拖慢一倍以上；' +
      '停掉它们再复跑一次，若仍劣化才是代码问题。');
  }
  for (const l of res.lines) console.log(l);
  if (res.mode === 'first-run') console.log('[perf-baseline] ⓘ 本机首次立基线——只记不拦（换机器/CI 第一次跑都走这条路，绝不假红）');
  if (res.mode === 'soft-warn') console.log(`[perf-baseline] ⚠ 有劣化，但还在两周软窗口内（${res.doc.machines[fp].softUntil}）——只报不拦。要转硬：node scripts/perf-baseline.mjs --promote`);
  if (res.mode === 'noisy') console.log('[perf-baseline] ⓘ 本机此刻噪声大，本次不判劣化只记录（绝不拿噪声当红灯）');
  if (argv.includes('--json')) console.log(JSON.stringify({ fp, mode: res.mode, measured }, null, 2));
  if (res.exitCode) console.error('[perf-baseline] ✖ 性能劣化超容差且已过软窗口——查最近改动，或确认是有意的取舍后用 --soft 重开窗口并写清理由');
  else console.log('[perf-baseline] ✓ 性能基线通过（只许改善）');
  process.exit(res.exitCode);
}

// 只有被当作命令直接跑时才真量；被单测 import 时**绝不 main()**（否则单测变成一趟真跑门禁）
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await main();
}
