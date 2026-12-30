/**
 * 账号改名·数据迁移（2026-09-21·用户「用户名软翼改名为示例」）。
 *
 * 用户名是这套系统里十几处数据的钥匙：默认角色的工作区键**就是用户名**（roles/workspace.ts），记忆 / 技能 / 知识库分片 /
 * 对话分片 / 定时任务 / 通道绑定 / 用量 / 群聊 / 大数据 / 创作台 / 各类后台任务……都按它分区；另有一批按用户名起名的目录
 * （对话分片目录、知识库分片文件与向量文件、引擎私有工作区、采集仓、交付目录）。此前系统**没有**改用户名的功能——
 * 直接改 users.json 里的名字，等于把这些数据全丢在旧名字下面。
 *
 * 做法：一份清单、一把尺——
 *   · 先「空跑」：算出每一处会动的文件 / 键 / 目录，一个字节不写；目标名在任何一处已有数据 → 整个改名拒绝（绝不合并、绝不覆盖）；
 *   · 真跑前把每个要动的文件 / 目录原样拷进 <数据根>/rename-snapshots/<时刻>-<旧>-<新>/（同相对路径），永远不自动删；
 *   · JSON 文件用「深改写」：按用户名分区的那几张表里键等于旧名的 → 改键；username / workspaceKey / user / space / to / from /
 *     owner / impersonatedBy 这几个字段值等于旧名的 → 改值；`旧名::平台` 这种复合键 → 改前缀；每处都原子写盘；
 *   · 知识库分片文件：先写新名文件（文件里的 user 一并改）→ 读回校验 → 再删旧文件（分片读取时会核对文件名与 user 字段，两处必须一起改）；
 *   · 改完再做一遍「残留扫描」：全数据根里旧名还以键 / 字段值 / 目录名出现在哪里，逐条列出——列表为空才算改干净。
 *   · RPA 的流程、版本、运行记录和通知设置跟着引擎走，不一定在后端的数据根里（rpa/data-root.ts：便携模式直接启动后端时，引擎用的是主目录下那份）。
 *     两处不是同一个目录就都改：下次换一种启动方式，引擎看的又是另一处。
 * 账号本身（users.json）与内存态的刷新在路由层做（AccountStore.renameUser + invalidateAllStores），本文件只管盘上数据。
 * profileDir 刻意**不改**：它只是账号记录上的一个目录名（媒体库 / 创作台 / 上传暂存 / RPA 工作区都挂在它下面），
 * 没有任何代码会用用户名反推它——保留＝这几棵目录树一个字节不用搬、对话里的 /api/media/<目录>/ 链接也一个不用改。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { writeJsonAtomic } from '../core/safe-store.js';
import { hexSafeSeg, safeSeg, shardSeg } from '../core/strbits.js';
import { kbShardName, readKbShard } from '../knowledge/kb-shards.js';
import { createLogger } from '../core/logger.js';
import { copyDirSync } from '../core/copy-dir.js';

const log = createLogger('account-rename');

export interface RenameStep {
  store: string;
  action: 'rename-key' | 'rewrite-field' | 'rename-file' | 'rename-dir' | 'rewrite-lines' | 'rewrite-json' | 'skip';
  changed: number;
  note?: string;
}
export interface RenameReport {
  ok: boolean;
  from: string;
  to: string;
  dryRun: boolean;
  snapshotDir?: string;
  steps: RenameStep[];
  /** 目标名在这些地方已经有数据、而旧名在同一处也有要搬的（改名会拒绝——绝不合并）。 */
  conflicts: string[];
  /** 目标名在这些地方已有旧数据、但旧名在那一处没有东西要搬（不拦：与「新建一个同名账号」看到的一样；如实提醒）。 */
  warnings: string[];
  /** 改完扫一遍，旧名还留在哪（真跑才有；空＝改干净了）。 */
  residuals: string[];
  /** 一句话备注（如「旧名下没有任何数据，无事可做」——改完再跑一遍就是这种）。 */
  note?: string;
}

/** 按用户名分区的表的键名：这些对象下面「键 == 旧名」的才改键（别的对象里恰好叫这个名字的键不动）。 */
const MAP_PARENTS = new Set(['users', 'accounts', 'boxes', 'locks', 'archived', 'sharedOptOut', 'configs', 'members', 'queues']);
/** 字段值 == 旧名就改值的字段名（用户名 / 工作区键的几种叫法）。 */
const ID_FIELDS = new Set(['username', 'workspaceKey', 'user', 'space', 'to', 'from', 'owner', 'impersonatedBy', 'account', 'ws']);
const RPA_NOTIFY = path.join('rpa', 'notify-settings.json');
/** 深改写要跑的 JSON 文件（相对数据根）；不存在的跳过。 */
const JSON_FILES = [
  'memory.json', 'skills.json', 'knowledge.json', 'conversations.json', 'chat-outputs.json', 'jobs.json', 'jobs-attempts.json',
  'channels.json', 'channel-messages.json', 'gateway-access.json', 'pending-delivery.json', 'scheduled-inbox.json', 'mcp.json',
  'plugins.json', 'models.json', 'tool-settings.json', 'skill-audit.json', 'studio-audit.json', RPA_NOTIFY,
  'personas.json', 'seed-state.json', 'login-locks.json', 'usage.json', 'groupchat.json', 'group-chat-messages.json',
  'home-suggestions.json', 'bigdata.json', 'bigdata-cache.json', 'studio-jobs.json', 'media-tasks.json', 'chatlog-tasks.json',
  'kbcompile-tasks.json', 'kbtasks.json', 'materials-tasks.json', 'apiservice.json', 'alerts.json', 'sessions.json',
  path.join('knowledge', '_meta.json'), 'customers.json',
];
/** 残留扫描跳过的顶层目录（快照 / 备份 / 媒体库 / 向量二进制 / 日志 / 纯派生缓存——文件名是散列，键里的旧路径换个账号本来也对不上）。 */
const SCAN_SKIP = new Set(['rename-snapshots', 'seed-backups', '_restore-snapshots', 'files', 'knowledge-vectors', 'logs', 'browser-profile', 'diagnostics', 'compile-cache', 'chat-jobs', 'steers', 'node_modules', 'python-env', 'doc-text-cache']);

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * 深改写（纯函数·返回改了几处）：
 *  · 父键在 MAP_PARENTS 里（或 rootIsMap＝整份文件就是一张按用户名分区的表）且键 == from → 改键；
 *  · `from::…` 复合键 → 改前缀；
 *  · ID_FIELDS 里的字段值 == from → 改值；customers.json 另认 name。
 */
export function deepRename(node: unknown, from: string, to: string, opts: { rootIsMap?: boolean; nameField?: boolean } = {}, parentKey = '', depth = 0): number {
  let n = 0;
  if (Array.isArray(node)) {
    for (const x of node) n += deepRename(x, from, to, opts, parentKey, depth + 1);
    return n;
  }
  if (!isObj(node)) return 0;
  const mapLike = MAP_PARENTS.has(parentKey) || (depth === 0 && !!opts.rootIsMap);
  for (const key of Object.keys(node)) {
    let cur = key;
    if (mapLike && key === from) {
      node[to] = node[key];
      delete node[key];
      cur = to;
      n++;
    } else if (key.startsWith(from + '::')) {
      node[to + key.slice(from.length)] = node[key];
      delete node[key];
      cur = to + key.slice(from.length);
      n++;
    }
    const v = node[cur];
    if (typeof v === 'string') {
      if (v === from && (ID_FIELDS.has(cur) || (opts.nameField && cur === 'name'))) {
        node[cur] = to;
        n++;
      }
    } else if (v && typeof v === 'object') {
      n += deepRename(v, from, to, opts, cur, depth + 1);
    }
  }
  return n;
}

/** 深扫（只读）：target 以「分区表的键 / 复合键前缀 / ID 字段值」出现的位置。 */
export function deepFind(node: unknown, target: string, opts: { rootIsMap?: boolean } = {}, parentKey = '', depth = 0, trail = '', out: string[] = []): string[] {
  if (Array.isArray(node)) {
    node.forEach((x, i) => deepFind(x, target, opts, parentKey, depth + 1, `${trail}[${i}]`, out));
    return out;
  }
  if (!isObj(node)) return out;
  const mapLike = MAP_PARENTS.has(parentKey) || (depth === 0 && !!opts.rootIsMap);
  for (const [key, v] of Object.entries(node)) {
    if ((mapLike && key === target) || key.startsWith(target + '::')) out.push(`${trail}.${key}（键）`);
    if (typeof v === 'string') {
      if (v === target && ID_FIELDS.has(key)) out.push(`${trail}.${key}＝${target}`);
    } else if (v && typeof v === 'object') deepFind(v, target, opts, key, depth + 1, `${trail}.${key}`, out);
    if (out.length > 200) break;
  }
  return out;
}

function readJson(file: string): unknown {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** 一处要改的地方：在哪个根下、相对路径、快照里放哪、回执里怎么称呼。RPA 的根和数据根不同时，后两项要能分清是哪一处。 */
interface Spot {
  dir: string;
  rel: string;
  snap: string;
  label: string;
}

/** 数据根，加上 RPA 自己的根（和数据根是同一个目录时只有一处）。 */
function rpaBases(root: string, rpaRoot: string): Array<(rel: string) => Spot> {
  const inRoot = (rel: string): Spot => ({ dir: root, rel, snap: rel, label: rel });
  if (path.resolve(rpaRoot) === path.resolve(root)) return [inRoot];
  return [inRoot, (rel) => ({ dir: rpaRoot, rel, snap: path.join('rpa-root', rel), label: path.join(rpaRoot, rel) })];
}

function snapshot(root: string, snapDir: string | undefined, rel: string, as = rel): void {
  if (!snapDir) return;
  const src = path.join(root, rel);
  if (!fs.existsSync(src)) return;
  const dst = path.join(snapDir, as);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const st = fs.statSync(src);
  if (st.isDirectory()) copyDirSync(src, dst);
  else fs.copyFileSync(src, dst);
}

const sha1 = (s: string): string => createHash('sha1').update(s).digest('hex');
const vecFileOf = (ws: string): string => Buffer.from(ws, 'utf8').toString('base64url') + '.json';
const harvestSeg = (ws: string): string => 'ws_' + safeSeg(ws, 'ws') + '_' + sha1(ws).slice(0, 8);
/** RPA 流程工作区目录名（与引擎 rpa/store.py FlowStore 同口径：只留字母/数字/-_，截 64；中文按 Unicode 字母算数）。 */
const rpaSeg = (ws: string): string => Array.from(ws || '').filter((c) => /[\p{L}\p{N}_-]/u.test(c)).join('').slice(0, 64);
/** 目录树里的 JSON 逐份深改写（RPA 流程 / 版本 / 运行账里记着 ws＝工作区键）：write=false 只数不写。返回改了几份文件。 */
function rewriteJsonTree(dir: string, from: string, to: string, write: boolean, depth = 0): number {
  if (depth > 6 || !fs.existsSync(dir)) return 0;
  let n = 0;
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    let st: fs.Stats;
    try {
      st = fs.statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      n += rewriteJsonTree(full, from, to, write, depth + 1);
      continue;
    }
    if (!name.endsWith('.json')) continue;
    try {
      const txt = fs.readFileSync(full, 'utf8');
      if (!txt.includes(from)) continue;
      const obj = JSON.parse(txt);
      if (!deepRename(obj, from, to)) continue;
      n += 1;
      if (write) writeJsonAtomic(full, obj);
    } catch {
      /* 非 JSON 或读不出：跳过（残留扫描会如实报出来） */
    }
  }
  return n;
}
const deliverySeg = (s: string, fb: string): string => (s || '').replace(/[^A-Za-z0-9._一-龥-]/g, '_').replace(/^\.+/, '') || fb;

/** 要按名改的目录 / 文件（相对数据根）：[旧, 新, 说明]。 */
function pathPlan(from: string, to: string): Array<[string, string, string]> {
  return [
    [path.join('conversations', shardSeg(from)), path.join('conversations', shardSeg(to)), '对话分片目录'],
    [path.join('knowledge-vectors', vecFileOf(from)), path.join('knowledge-vectors', vecFileOf(to)), '知识库向量文件'],
    [path.join('job-runs', hexSafeSeg(from)), path.join('job-runs', hexSafeSeg(to)), '定时任务过程日志目录'],
    [path.join('workspace', 'job-' + hexSafeSeg(from)), path.join('workspace', 'job-' + hexSafeSeg(to)), '定时任务引擎工作区'],
    [path.join('workspace', 'api-' + hexSafeSeg(from)), path.join('workspace', 'api-' + hexSafeSeg(to)), '接口服务引擎工作区'],
    [path.join('workspace', 'group-' + hexSafeSeg(from)), path.join('workspace', 'group-' + hexSafeSeg(to)), '群聊引擎工作区'],
    [path.join('workspace', 'animation-' + hexSafeSeg(from)), path.join('workspace', 'animation-' + hexSafeSeg(to)), '三维动画工作目录'],
    [path.join('browser-harvest', harvestSeg(from)), path.join('browser-harvest', harvestSeg(to)), '采集仓工作区目录'],
    [path.join('deliveries', deliverySeg(from, 'user')), path.join('deliveries', deliverySeg(to, 'user')), '交付目录（用户层）'],
    [path.join('seed-backups', from), path.join('seed-backups', to), '恢复出厂备份目录'],
  ];
}
/** RPA 的流程、历史版本、运行记录都在这个目录里（相对 RPA 的根）。 */
const rpaWorkspace = (ws: string): string => path.join('rpa', 'workspaces', rpaSeg(ws));

/**
 * 主流程。dryRun＝只算不写（conflicts / steps 照报）；真跑＝先快照再改、改完扫残留。
 * 绝不合并：目标名在任一处已有数据 → conflicts 非空、ok=false，一个字节不写。
 * rpaRoot＝引擎放 RPA 数据的根（rpa/data-root.ts 的 rpaDataRoot()）；不给就当它和数据根是同一个。
 */
export function renameAccountData(appDataRoot: string, from: string, to: string, opts: { dryRun: boolean; now?: number; rpaRoot?: string }): RenameReport {
  const root = appDataRoot;
  const rpaRoot = opts.rpaRoot || root;
  const bases = rpaBases(root, rpaRoot);
  const report: RenameReport = { ok: false, from, to, dryRun: opts.dryRun, steps: [], conflicts: [], warnings: [], residuals: [] };
  if (!from || !to || from === to) {
    report.conflicts.push('新旧名字相同或为空');
    return report;
  }
  // ── 第一遍：只读盘算（真跑也先走这一遍，冲突就拒） ──
  // 「目标名下已有数据」先记在 targetHas（连同旧名在同一处有没有要搬的）；末尾按处裁决：
  //   同一处两边都有 → 冲突（绝不合并）；只有目标名那边有、旧名这边没东西要搬 → 只提醒不拦
  //   （与新建一个同名账号看到的一样；也正是「改完之后又发现一处漏搬」时能接着补搬的口子）；旧名下全空 → 无事可做。
  const targetHas: Array<{ msg: string; srcHas: boolean }> = [];
  const jsonPlans: Array<{ spot: Spot; data: unknown }> = [];
  for (const spot of [...JSON_FILES.map(bases[0]), ...bases.slice(1).map((at) => at(RPA_NOTIFY))]) {
    const { rel, label } = spot;
    const file = path.join(spot.dir, rel);
    if (!fs.existsSync(file)) continue;
    let data: unknown;
    try {
      data = readJson(file);
    } catch (e) {
      report.conflicts.push(`${label} 读不出来（${(e as Error).message}）——先修好这份文件再改名`);
      continue;
    }
    const isRootMap = rel === RPA_NOTIFY;
    const clone = structuredClone(data);
    const changed = deepRename(clone, from, to, { rootIsMap: isRootMap, nameField: rel === 'customers.json' });
    const hits = deepFind(structuredClone(data), to, { rootIsMap: isRootMap });
    if (hits.length) targetHas.push({ msg: `${label} 里「${to}」已有数据：${hits.slice(0, 3).join('；')}${hits.length > 3 ? ` 等 ${hits.length} 处` : ''}`, srcHas: changed > 0 });
    if (changed) jsonPlans.push({ spot, data: clone });
    report.steps.push({ store: label, action: changed ? 'rename-key' : 'skip', changed });
  }
  // 知识库分片：文件名与文件里的 user 一起改
  const kbOld = path.join(root, 'knowledge', kbShardName(from));
  const kbNew = path.join(root, 'knowledge', kbShardName(to));
  const kbExists = fs.existsSync(kbOld);
  if (fs.existsSync(kbNew)) targetHas.push({ msg: `知识库分片 knowledge/${kbShardName(to)} 已存在`, srcHas: kbExists });
  report.steps.push({ store: 'knowledge/' + kbShardName(from), action: kbExists ? 'rename-file' : 'skip', changed: kbExists ? 1 : 0, note: kbExists ? '文件名 + 文件里的 user 一起改，先写新读回再删旧' : undefined });
  // 影子事实层（ndjson）
  const factsFile = path.join(root, 'knowledge-facts', 'events.ndjson');
  let factLines = 0;
  if (fs.existsSync(factsFile)) {
    let factTgt = false;
    for (const line of fs.readFileSync(factsFile, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      if (line.includes(from) && deepFind(JSON.parse(line), from).length) factLines++;
      if (line.includes(to) && deepFind(JSON.parse(line), to).length) factTgt = true;
    }
    if (factTgt) targetHas.push({ msg: 'knowledge-facts/events.ndjson 里已有「' + to + '」的事件', srcHas: factLines > 0 });
    report.steps.push({ store: 'knowledge-facts/events.ndjson', action: factLines ? 'rewrite-lines' : 'skip', changed: factLines });
  }
  // 目录 / 文件按名改
  const dirs = [
    ...pathPlan(from, to).map(([o, n, name]) => ({ old: bases[0](o), new: bases[0](n), name })),
    ...bases.map((at) => ({ old: at(rpaWorkspace(from)), new: at(rpaWorkspace(to)), name: 'RPA 流程工作区目录' })),
  ];
  for (const d of dirs) {
    const o = path.join(d.old.dir, d.old.rel);
    const exists = fs.existsSync(o);
    if (exists && fs.existsSync(path.join(d.new.dir, d.new.rel))) targetHas.push({ msg: `${d.name} ${d.new.label} 已存在`, srcHas: true });
    report.steps.push({ store: d.old.label, action: exists ? (fs.statSync(o).isDirectory() ? 'rename-dir' : 'rename-file') : 'skip', changed: exists ? 1 : 0, note: exists ? `${d.name} → ${d.new.label}` : undefined });
  }
  // 交付目录里的角色层（<用户>/<工作区>）：工作区键 == 旧名的那一层也要改
  const delivInnerOld = path.join(root, 'deliveries', deliverySeg(from, 'user'), deliverySeg(from, deliverySeg(from, 'user')));
  const delivInner = fs.existsSync(delivInnerOld);
  if (delivInner) report.steps.push({ store: path.relative(root, delivInnerOld), action: 'rename-dir', changed: 1, note: '交付目录（角色层）' });
  // RPA 流程工作区目录里每份 JSON 的 ws 字段（流程 / 历史版本 / 运行账）：目录搬走之后逐份改；这里先只数不写
  const rpaMoved: string[] = [];
  for (const at of bases) {
    const old = at(rpaWorkspace(from));
    const n = rewriteJsonTree(path.join(old.dir, old.rel), from, to, false);
    if (!n) continue;
    rpaMoved.push(path.join(old.dir, rpaWorkspace(to)));
    report.steps.push({ store: path.join(old.label, '*.json'), action: 'rewrite-json', changed: n, note: '流程 / 版本 / 运行账里的 ws 字段' });
  }
  // 旧名下有东西要搬时才裁决：同一处两边都有 → 冲突（绝不合并）；只有目标名那边有 → 提醒不拦
  const todo = report.steps.some((s) => s.changed > 0);
  if (todo) {
    report.conflicts.push(...targetHas.filter((t) => t.srcHas).map((t) => t.msg));
    report.warnings.push(...targetHas.filter((t) => !t.srcHas).map((t) => t.msg));
  }
  report.conflicts = [...new Set(report.conflicts)];
  report.warnings = [...new Set(report.warnings)];
  if (report.conflicts.length) return report;
  if (!todo) {
    report.ok = true;
    report.note = `「${from}」名下没有任何数据，无事可做`;
    return report;
  }
  if (opts.dryRun) {
    report.ok = true;
    return report;
  }

  // ── 第二遍：先快照、再改 ──
  const stamp = new Date(opts.now ?? Date.now()).toISOString().replace(/[:.]/g, '-');
  const snapDir = path.join(root, 'rename-snapshots', `${stamp}-${safeSeg(from, 'from')}-${safeSeg(to, 'to')}`);
  fs.mkdirSync(snapDir, { recursive: true });
  report.snapshotDir = snapDir;
  for (const { spot } of jsonPlans) snapshot(spot.dir, snapDir, spot.rel, spot.snap);
  if (kbExists) snapshot(root, snapDir, path.join('knowledge', kbShardName(from)));
  if (factLines) snapshot(root, snapDir, path.join('knowledge-facts', 'events.ndjson'));
  for (const { old } of dirs) snapshot(old.dir, snapDir, old.rel, old.snap);
  fs.writeFileSync(path.join(snapDir, 'README.txt'), `账号改名前的原样快照：${from} → ${to}（${new Date(opts.now ?? Date.now()).toISOString()}）。\n每个文件 / 目录按原相对路径存放，改名出问题按同路径拷回即可恢复。${bases.length > 1 ? `rpa-root 里的要拷回 ${rpaRoot}。` : ''}本目录不会被自动删除。\n`, 'utf8');

  for (const p of jsonPlans) {
    writeJsonAtomic(path.join(p.spot.dir, p.spot.rel), p.data, { secret: true });
  }
  if (kbExists) {
    const parsed = readJson(kbOld) as { user?: unknown; knowledge?: unknown };
    writeJsonAtomic(kbNew, { ...parsed, user: to }, { secret: true });
    const back = readKbShard(kbNew);
    if (!back || back.user !== to) throw new Error('知识库分片新文件读回校验失败，旧文件原样保留');
    fs.rmSync(kbOld, { force: true });
  }
  if (factLines) {
    const lines = fs.readFileSync(factsFile, 'utf8').split('\n');
    const out = lines.map((line) => {
      if (!line.trim() || !line.includes(from)) return line;
      const obj = JSON.parse(line);
      return deepRename(obj, from, to) ? JSON.stringify(obj) : line;
    });
    const tmp = factsFile + '.rename-tmp';
    fs.writeFileSync(tmp, out.join('\n'), 'utf8');
    fs.renameSync(tmp, factsFile);
  }
  if (delivInner) fs.renameSync(delivInnerOld, path.join(path.dirname(delivInnerOld), deliverySeg(to, deliverySeg(from, 'user'))));
  for (const d of dirs) {
    const o = path.join(d.old.dir, d.old.rel);
    if (!fs.existsSync(o)) continue;
    const n = path.join(d.new.dir, d.new.rel);
    fs.mkdirSync(path.dirname(n), { recursive: true });
    fs.renameSync(o, n);
  }
  // RPA 流程工作区目录搬到新名下之后，里面每份 JSON 的 ws 字段逐份改（快照里存的是搬前的整个目录）
  for (const dir of rpaMoved) rewriteJsonTree(dir, from, to, true);
  // 对话分片目录里的顺序表：user 字段一起改（写分片时会按 user 重算目录名，不改就分裂成两个目录）
  const orderFile = path.join(root, 'conversations', shardSeg(to), '_order.json');
  if (fs.existsSync(orderFile)) {
    try {
      const o = readJson(orderFile) as Record<string, unknown>;
      if (o.user === from) {
        o.user = to;
        writeJsonAtomic(orderFile, o);
      }
    } catch (e) {
      log.warn(`对话分片顺序表改 user 失败：${(e as Error).message}`);
    }
  }
  log.info(`账号改名：${from} → ${to}，快照 ${snapDir}`);
  report.residuals = scanResiduals(root, from, rpaRoot);
  report.ok = true;
  return report;
}

/** 残留扫描：数据根下（跳过快照 / 备份 / 媒体 / 向量 / 日志）旧名还以键 / 字段值 / 目录名出现在哪。RPA 的根不同时，也扫它的 rpa 目录。 */
export function scanResiduals(root: string, from: string, rpaRoot = root): string[] {
  const out: string[] = [];
  const segs = new Set([shardSeg(from), hexSafeSeg(from), safeSeg(from, 'user'), from, 'job-' + hexSafeSeg(from), 'api-' + hexSafeSeg(from), 'group-' + hexSafeSeg(from), 'animation-' + hexSafeSeg(from), harvestSeg(from), vecFileOf(from), kbShardName(from), rpaSeg(from)]);
  const walk = (dir: string, rel: string, depth: number): void => {
    if (depth > 6 || out.length > 100) return;
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const relPath = rel ? `${rel}/${name}` : name;
      if (depth === 0 && SCAN_SKIP.has(name)) continue;
      const full = path.join(dir, name);
      let st: fs.Stats;
      try {
        st = fs.statSync(full);
      } catch {
        continue;
      }
      if (segs.has(name)) out.push(`目录/文件名 ${relPath}`);
      if (st.isDirectory()) {
        walk(full, relPath, depth + 1);
      } else if (name.endsWith('.json') && st.size < 64 * 1024 * 1024) {
        try {
          const txt = fs.readFileSync(full, 'utf8');
          if (!txt.includes(from)) continue;
          for (const hit of deepFind(JSON.parse(txt), from, { rootIsMap: relPath === 'rpa/notify-settings.json' })) out.push(`${relPath}${hit}`);
        } catch {
          /* 非 JSON 或读不出：跳过 */
        }
      } else if (name.endsWith('.ndjson') && st.size < 64 * 1024 * 1024) {
        try {
          const txt = fs.readFileSync(full, 'utf8');
          if (!txt.includes(from)) continue;
          let n = 0;
          for (const line of txt.split('\n')) if (line.includes(from) && deepFind(JSON.parse(line), from).length) n++;
          if (n) out.push(`${relPath} 里 ${n} 行`);
        } catch {
          /* 跳过 */
        }
      }
    }
  };
  walk(root, '', 0);
  if (path.resolve(rpaRoot) !== path.resolve(root)) {
    const n = out.length;
    walk(path.join(rpaRoot, 'rpa'), 'rpa', 1);
    for (let i = n; i < out.length; i++) out[i] += `（在 ${rpaRoot} 里）`;
  }
  return out;
}
