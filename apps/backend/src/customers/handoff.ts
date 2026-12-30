import path from 'node:path';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, copyFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { readJsonSafe, writeJsonAtomic } from '../core/safe-store.js';
import type { AccountStore } from '../auth/accounts.js';
import type { PersonaStore } from '../personas/store.js';
import type { CustomerStore } from './store.js';
import { resolveDeliveryDir, resolveDeliveryBase } from '../chat/delivery.js';
import { addConversationUsersToDataRoot, readConversationUsersFromDataRoot, type StoredConversation } from '../chat/conversations.js';
import { addKnowledgeUsersToDataRoot, readKnowledgeUsersFromDataRoot } from '../knowledge/store.js';

/**
 * 一键交接·导出（T82·2026-09-04）：把某客户（客户=账号）名下全部数据抽成独立包（暂存目录 → zip 流）。
 * 包结构与各 store 原生 JSON 同形（{users:{[键]:子树}}），新机导入=逐键 merge + 目录拷贝（导入端另行落地）。
 * 绝不动源数据——全程只读源、只写暂存。
 */
export interface HandoffDeps {
  appDataRoot: string;
  accounts: AccountStore;
  personas: PersonaStore;
  customers: CustomerStore;
  /** ★T110 热加载钩子（可选·不注入＝行为与从前完全一致，单测直接调 applyHandoff 时不用给）：
   *  导入落位完成后拿到「本次真正落地的工作区键」，由调用方去刷内存态（知识库缓存 / 向量索引 / 影子事实层）。
   *  抛错＝没热成，applyHandoff 如实把 hotLoaded 记 false 并带上原话，绝不假报成功。 */
  hotReload?: (workspaceKeys: string[]) => void | Promise<void>;
}

export interface HandoffManifest {
  version: 1;
  exportedAt: number;
  username: string;
  profileDir: string;
  workspaceKeys: string[];
  note: string;
}

/** 随包直读源盘的大件（媒体实体 / 交付物）：zip 里的条目名 + 源文件绝对路径 + 字节数。 */
export interface HandoffExtraFile {
  /** zip 条目相对名（如 `files/<profileDir>/img/a.png`）。 */
  name: string;
  /** 源文件绝对路径——打包器直接读源盘，全程只读、一个字节都不拷贝。 */
  abs: string;
  size: number;
}

/** 递归枚举一棵目录下的全部文件 → {zip 条目相对名, 源绝对路径, 字节数}。**纯只读，一个字节都不写**。
 *  （T134 之前这里是 copyDir：先把几十 GB 媒体库整棵拷进暂存目录再打包——白占磁盘、白等几分钟。） */
function listTree(srcRoot: string, prefix: string, out: HandoffExtraFile[]): HandoffExtraFile[] {
  if (!existsSync(srcRoot)) return out;
  const walk = (abs: string, rel: string): void => {
    for (const name of readdirSync(abs)) {
      const s = path.join(abs, name);
      const r = rel ? `${rel}/${name}` : name;
      let st;
      try { st = statSync(s); } catch { continue; } // 枚举中途被删/改名：跳过（做快照，不追个别文件）
      if (st.isDirectory()) walk(s, r);
      else out.push({ name: `${prefix}/${r}`, abs: s, size: st.size });
    }
  };
  walk(srcRoot, '');
  return out;
}

/**
 * 组装交接包到暂存目录。返回暂存目录路径、清单、以及**直读源盘的大件清单**（调用方打包后负责清理暂存）。
 * ★T134：媒体实体与交付物不再拷进暂存（大客户可达几个 GB），改由 extraFiles 把源绝对路径交给打包器
 *   直接读源盘——暂存目录里只剩 JSON 清单与向量索引（几 MB 级）。
 */
export function stageHandoff(username: string, deps: HandoffDeps): { dir: string; manifest: HandoffManifest; extraFiles: HandoffExtraFile[]; extraBytes: number } {
  const { appDataRoot, accounts, personas, customers } = deps;
  const account = accounts.findByUsername(username);
  if (!account) throw new Error(`账号 ${username} 不存在`);
  const workspaceKeys = personas.allWorkspaceKeys(username);
  const dir = mkdtempSync(path.join(tmpdir(), `owl-handoff-${username.replace(/[^\w一-龥-]/g, '_')}-`));

  // ① 账号记录（含 profileDir/customerId——新机重建账号与媒体目录映射的依据）。
  //    T73（2026-09-04）：passwordHash/passwordSalt 绝不随包——导入端建号时自生成新密码，
  //    口令散列出本机＝纯泄漏面（离线爆破/跨机重放），剥离后包里零口令材料。
  const { passwordHash: _ph, passwordSalt: _ps, ...accountSafe } = account;
  writeFileSync(path.join(dir, 'accounts.json'), JSON.stringify({
    note: `单账号交接包（${username}）——不含口令散列；导入端自动建号并返回新初始密码`,
    users: [accountSafe],
  }, null, 2), 'utf8');

  // ② 角色清单（工作区键→用户名的唯一反查源）
  const personasAll = readJsonSafe<{ users: Record<string, unknown> }>(path.join(appDataRoot, 'personas.json'), { users: {} });
  writeFileSync(path.join(dir, 'personas.json'), JSON.stringify({
    users: personasAll.users[username] !== undefined ? { [username]: personasAll.users[username] } : {},
  }, null, 2), 'utf8');

  // ③ 各 workspaceKey 子树（对话/图片产物/知识库/记忆/技能/定时任务/技能审计——全部 {users:{[ws]:子树}} 同形）
  const SUBTREE_FILES = ['conversations.json', 'chat-outputs.json', 'knowledge.json', 'memory.json', 'skills.json', 'jobs.json', 'skill-audit.json'];
  for (const f of SUBTREE_FILES) {
    // X-04（2026-09-16）：对话库按会话分片、知识库按工作区分片，数据根里不再有 conversations.json / knowledge.json——按数据根读、两种格式都认；
    //   交接包里照旧写成 {users:{[ws]:子树}} 单文件（新旧版本导出导入互通）。直接读文件会读到空＝交接包里对话 / 知识悄悄丢光。
    const all = f === 'conversations.json'
      ? { users: readConversationUsersFromDataRoot(appDataRoot) as Record<string, unknown> }
      : f === 'knowledge.json'
        ? { users: readKnowledgeUsersFromDataRoot(appDataRoot) }
        : readJsonSafe<{ users?: Record<string, unknown> }>(path.join(appDataRoot, f), { users: {} });
    const picked: Record<string, unknown> = {};
    for (const ws of workspaceKeys) if (all.users?.[ws] !== undefined) picked[ws] = all.users[ws];
    writeFileSync(path.join(dir, f), JSON.stringify({ users: picked }, null, 2), 'utf8');
  }

  // ④ 知识向量索引（每工作区一文件·base64url(ws) 命名）
  let vecN = 0;
  for (const ws of workspaceKeys) {
    const v = path.join(appDataRoot, 'knowledge-vectors', Buffer.from(ws, 'utf8').toString('base64url') + '.json');
    if (existsSync(v)) {
      mkdirSync(path.join(dir, 'knowledge-vectors'), { recursive: true });
      copyFileSync(v, path.join(dir, 'knowledge-vectors', path.basename(v)));
      vecN++;
    }
  }

  // ⑤ 媒体实体（files/<profileDir>/ 整目录·含去重库与旁车）与交付物（deliveries/<safe(username)>/ 整目录）：
  //    **不再拷进暂存**，只枚举出「源绝对路径清单」交给打包器直读源盘（源全程只读、一个字节不动）。
  //    ★同时修掉一个既有缺陷：暂存版的打包清单走 collectFiles → backupExcluded 把**任何含 files 路径段
  //      的条目**整棵丢掉（那条规矩是给整机备份的 54GB 媒体库定的），于是历来的交接包**根本没有媒体**，
  //      note 里还照报个数。改走 extraFiles 后媒体真进包，个数也不再说谎。
  const extraFiles: HandoffExtraFile[] = [];
  listTree(path.join(appDataRoot, 'files', account.profileDir), `files/${account.profileDir}`, extraFiles);
  const delivBase = path.dirname(resolveDeliveryDir(username, username));
  listTree(delivBase, `deliveries/${path.basename(delivBase)}`, extraFiles);
  const fileN = extraFiles.length; // 真·进包个数
  const extraBytes = extraFiles.reduce((s, f) => s + f.size, 0);

  // ⑥ 客户档案本身（挂了才带）
  const customer = account.customerId ? customers.byId(account.customerId) : undefined;
  if (customer) writeFileSync(path.join(dir, 'customers.json'), JSON.stringify({ customers: [customer] }, null, 2), 'utf8');

  const manifest: HandoffManifest = {
    version: 1,
    exportedAt: Date.now(),
    username,
    profileDir: account.profileDir,
    workspaceKeys,
    note: `OwlAgent 一键交接包：${username} 名下全部数据（对话/图片产物/知识库（含向量）/记忆/技能/定时任务/媒体实体/交付物${customer ? '/客户档案' : ''}）。各 JSON 与本机 store 原生同形，导入端逐键 merge；媒体 URL 段 /api/media/<profileDir>/ 按目标机映射改写。媒体与交付物 ${fileN} 个（共 ${(extraBytes / 1024 / 1024).toFixed(1)} MB）·向量索引 ${vecN} 份。`,
  };
  writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  return { dir, manifest, extraFiles, extraBytes };
}

/** 预检耗时估算用的保守吞吐（MB/秒）：只用于「大概等多久」的提示，绝不参与任何拦截判断。 */
const PRECHECK_MBPS = 80;

/**
 * 交接包预检（只读）：媒体/交付物/向量索引的真实条目数与字节数 + 随包的 JSON 清单份数 + 保守耗时估算。
 * **只 stat 不读内容、不建暂存目录、不写一个字节、连一个空目录都不留**（交付目录走 resolveDeliveryBase
 * 只算路径不 ensureDir）；数字与真正导出时逐项一致。
 * 只用于「点下载之前先告诉管理员这包多大、要等多久」——绝不据此拒绝导出（多大都导得出）。
 */
export function planHandoff(username: string, deps: HandoffDeps): {
  files: number;
  bytes: number;
  docs: number;
  estSeconds: number;
  breakdown: { media: number; deliveries: number; vectors: number };
} {
  const { appDataRoot, accounts, personas, customers } = deps;
  const account = accounts.findByUsername(username);
  if (!account) throw new Error(`账号 ${username} 不存在`);
  const media: HandoffExtraFile[] = [];
  listTree(path.join(appDataRoot, 'files', account.profileDir), `files/${account.profileDir}`, media);
  const deliveries: HandoffExtraFile[] = [];
  const delivBase = resolveDeliveryBase(username); // 只算路径不建目录——预检绝不在盘上留痕
  listTree(delivBase, `deliveries/${path.basename(delivBase)}`, deliveries);
  // 向量索引：每工作区一文件（base64url(ws).json），只 stat 不读内容
  const workspaceKeys = personas.allWorkspaceKeys(username);
  let vectors = 0;
  let vecBytes = 0;
  for (const ws of workspaceKeys) {
    const v = path.join(appDataRoot, 'knowledge-vectors', Buffer.from(ws, 'utf8').toString('base64url') + '.json');
    if (!existsSync(v)) continue;
    try { vecBytes += statSync(v).size; vectors++; } catch { /* 读不到就不计 */ }
  }
  const bytes = media.reduce((s, f) => s + f.size, 0) + deliveries.reduce((s, f) => s + f.size, 0) + vecBytes;
  // 随包的 JSON 清单份数：manifest + accounts + personas + 七类子树（恒定写出）+ 挂了客户档案再 +1。
  // **只报份数不报字节**——子树是导出时现算的，报字节只能瞎猜，宁可少说也不编。
  const docs = 3 + 7 + (account.customerId && customers.byId(account.customerId) ? 1 : 0);
  const estSeconds = Math.max(1, Math.ceil(bytes / (PRECHECK_MBPS * 1024 * 1024)));
  return { files: media.length + deliveries.length + vectors, bytes, docs, estSeconds, breakdown: { media: media.length, deliveries: deliveries.length, vectors } };
}

/** 打完包清理暂存（导出路由 finally 调）。 */
export function cleanupHandoff(dir: string): void {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* 尽力而为 */ }
}

// ══════════════════════ 导入端（新机一键接收交接包）══════════════════════
import { openZipSource, safeEntryName } from '../core/zip.js';
import { randomBytes } from 'node:crypto';
import { ROLE_WS_PREFIX, newRoleWorkspaceKey } from '../roles/workspace.js';

export interface HandoffImportReport {
  ok: true;
  username: string;
  accountCreated: boolean;
  initialPassword?: string; // 新建账号时一次性生成返回（管理员转交客户后由客户改密）
  merged: Record<string, number>; // 文件 → 并入的键数
  /**
   * 跳过计数（绝不覆盖已有数据）：
   *  · `<store>.json` → 目标已有该工作区键、或该键不属于本人而跳过的键数；
   *  · `files` / `deliveries` / `knowledge-vectors`（T103 新增·恒定出现，0 也报）→ 目标同名文件已存在，
   *    或向量文件名解出的工作区键不属于本人而被拒的条目数。
   */
  skippedExisting: Record<string, number>;
  mediaFiles: number;
  vectorFiles: number;
  deliveriesFiles: number;
  urlRewritten: number; // 媒体 URL 段按新 profileDir 改写的次数
  /** ★T110：本次真正落地的工作区键（用户名 + 各 r:<角色id>）——调用方据此逐个热重载向量索引。 */
  workspaceKeys: string[];
  /** ★T110：是否已热加载完成。true＝运行中的进程立刻就能用、无需重启；false＝没热成（原因见 hotLoadNote），重启一次即可。 */
  hotLoaded: boolean;
  /** hotLoaded=false 时的人话原因（如实告知，绝不假报成功）。 */
  hotLoadNote?: string;
}

/**
 * 应用交接包到本机：读 manifest → 建号（不存在则建·随机初始密码返回）→
 * 各 store 子树逐键并入（**目标已有同名键一律跳过、绝不覆盖**）→ 媒体/向量/交付物落位 →
 * 媒体 URL 段按新 profileDir 改写。全程先暂存后落盘，任何一步失败如实抛错。
 *
 * T103（2026-09-04）租户隔离三钉子：①工作区键必须「自证来历」（本人用户名＝默认助手，或包内角色的
 * `r:<角色 id>`），manifest 里出现别的键 → 整包拒绝并指名冲突键；②建号之前先与本机其它账号的全部
 * 工作区键撞库，命中即整包拒绝（拒了也不留空账号）；③包内角色带的「外来 workspaceKey」一律重写为
 * `r:<自己的 id>`，其子树与向量索引随之搬到新键（数据只搬不丢），媒体/交付物/向量三类文件
 * 「目标已存在一律跳过并计数」，绝不覆盖本机既有数据。
 *
 * ★T104：src 既可以是包字节（Buffer·既有调用方与单测零回归），也可以是**磁盘上的 zip 路径**——
 *   传路径时只读中央目录、媒体/向量/交付物流式落盘，几 GB 的交接包也不整份驻内存（两种入参能力对等）。
 */
export async function applyHandoff(src: Buffer | string, deps: HandoffDeps): Promise<HandoffImportReport> {
  const { appDataRoot, accounts, personas, customers } = deps;
  const zs = openZipSource(src);
  const entries = zs.entries.filter((e) => safeEntryName(e.name));
  const pick = async (suffix: string): Promise<Buffer | null> => {
    const hit = entries.find((e) => e.name === suffix || e.name.endsWith('/' + suffix));
    return hit ? await zs.readEntry(hit) : null;
  };
  const manifestBuf = await pick('manifest.json');
  if (!manifestBuf) throw new Error('这不是交接包（找不到 manifest.json）');
  const manifest = JSON.parse(manifestBuf.toString('utf8')) as HandoffManifest;
  if (manifest.version !== 1) throw new Error(`交接包版本不支持（${manifest.version}）`);
  const username = manifest.username;
  // T73 安全钉子（2026-09-04）：manifest 的 username 来自包内数据（可能来自外部机器）——
  // 与账号创建同一把尺校验（字母/数字/中文/_.-@·1-32），防路径字符穿透后续所有落盘路径。
  if (!/^[A-Za-z0-9_.\-@一-龥]{1,32}$/.test(username)) throw new Error(`交接包里的用户名不合法（${username}）`);
  // ══ T103 租户隔离钉子①（2026-09-04）：工作区键必须「自证来历」，不再照单全收 manifest ══
  // 包内 personas 是工作区键的唯一合法来源：username＝默认助手键，r:<角色 id>＝各角色键。
  // 先把包内角色清单读出来（②③④ 都要用），算出「合法键集合 allowedKeys」与「旧键→新键映射 keyMap」。
  const personasPkgBuf = await pick('personas.json');
  type IncomingRole = { id: string; workspaceKey?: string; [k: string]: unknown };
  let incomingRoles: IncomingRole[] = [];
  if (personasPkgBuf) {
    const pkg = JSON.parse(personasPkgBuf.toString('utf8')) as { users?: Record<string, { list?: IncomingRole[] }> };
    incomingRoles = (pkg.users?.[username]?.list || []).filter((p) => !!p && typeof p === 'object');
  }
  // 角色 id 只做「不含路径/控制字符」的最小校验——不收窄既有 id 形态（newId() 是 base36），只挡穿透用的怪字符。
  for (const p of incomingRoles) {
    if (typeof p.id !== 'string' || !p.id || p.id.length > 128 || /[\\/\u0000-\u001f]/.test(p.id)) {
      throw new Error(`交接包里的角色 id 不合法（${String(p.id).slice(0, 40)}）——整包拒绝`);
    }
  }
  const roleKeys = new Set<string>(incomingRoles.map((p) => newRoleWorkspaceKey(p.id)));
  // 合法键 ＝ 用户名（默认助手）+ 包内每个角色的 r:<id>。manifest 声明的键必须落在这里面。
  const allowedKeys = new Set<string>([username, ...roleKeys]);
  // 旧键→新键映射：包里角色若带了「外来 workspaceKey」（不等于 r:<自己的 id>），一律重写为 r:<id>，
  // 并把该旧键下的子树/向量一起搬到新键（数据只搬不丢，绝不因改键而少一条）。
  // ★铁律 0 守则：旧键若等于 username，**绝不入 keyMap**——那是「默认助手」的既有数据，
  //   角色让位、数据留在默认工作区（与 PersonaStore.load() 的迁移口径逐字一致），否则默认工作区会被搬空。
  const keyMap: Record<string, string> = {};
  for (const p of incomingRoles) {
    const expected = newRoleWorkspaceKey(p.id);
    const old = typeof p.workspaceKey === 'string' ? p.workspaceKey : '';
    if (old && old !== expected && old !== username && !roleKeys.has(old)) keyMap[old] = expected;
    p.workspaceKey = expected; // 写进本机 personas 时用重写后的键
  }
  // manifest 声明的每个键逐项验明正身：既非本人默认键、也非包内角色键 → 整包拒绝（明确报错，不再静默丢弃）。
  const declaredKeys = Array.isArray(manifest.workspaceKeys) ? manifest.workspaceKeys : [];
  for (const ws of declaredKeys) {
    if (typeof ws !== 'string' || !ws) throw new Error('交接包 manifest.workspaceKeys 含空项或非字符串项——整包拒绝');
    if (ws === username) continue;
    if (ws.startsWith(ROLE_WS_PREFIX) && roleKeys.has(ws)) continue;
    throw new Error(`交接包声明了非法工作区键（${ws}）——只允许本人用户名或包内角色的 ${ROLE_WS_PREFIX}<角色id>，整包拒绝`);
  }

  // ══ T103 租户隔离钉子②：撞库检查（必须在建号之前，拒了也不留空账号）══
  // 把校验后的 allowedKeys 与本机**其它每个账号**的全部工作区键求交集，命中即整包拒绝——
  // 挡住「包里角色 id 恰好等于本机他人角色 id」这类跨租户占位/覆写。
  for (const other of accounts.list()) {
    if (!other?.username || other.username === username) continue;
    for (const k of personas.allWorkspaceKeys(other.username)) {
      if (allowedKeys.has(k)) throw new Error(`交接包声明了本机其他用户的工作区键，整包拒绝（冲突键：${k}）`);
    }
  }

  // ① 账号：不存在则建（随机初始密码一次性返回；不动既有账号的密码/权限）
  let accountCreated = false;
  let initialPassword: string | undefined;
  let account = accounts.findByUsername(username);
  if (!account) {
    initialPassword = randomBytes(9).toString('base64url');
    accounts.createUser({ username, password: initialPassword, role: 'user' });
    accountCreated = true;
    account = accounts.findByUsername(username)!;
  }
  const oldDir = manifest.profileDir;
  const newDir = account.profileDir;

  // ② personas（该用户的角色清单——目标已有该用户则按 id 并入新角色，不覆盖既有）
  // T103：直接用上方已解析、已把 workspaceKey 统一重写为 r:<自己 id> 的 incomingRoles（外来键一律不落地），
  //       不再二次 pick/JSON.parse 同一份 personas.json。
  const merged: Record<string, number> = {};
  const skipped: Record<string, number> = {};
  if (personasPkgBuf) {
    const file = path.join(appDataRoot, 'personas.json');
    const all = readJsonSafe<{ users: Record<string, { list?: IncomingRole[]; activeId?: string; defaultRole?: unknown }> }>(file, { users: {} });
    const cur = all.users[username] || { list: [], activeId: '', defaultRole: '' };
    if (!cur.list) cur.list = [];
    const have = new Set(cur.list.map((p) => p.id));
    let n = 0;
    for (const p of incomingRoles) {
      if (have.has(p.id)) continue;
      cur.list.push(p);
      n++;
    }
    if (!all.users[username]) all.users[username] = cur;
    writeJson(file, all);
    merged['personas.json'] = n;
    skipped['personas.json'] = incomingRoles.length - n;
  }

  // ③ 七类 store 子树：逐键并入（目标已有该键→跳过并计数·绝不覆盖）
  let urlRewritten = 0; // 媒体 URL 段改写计数（③ 循环里累加·④ 报告用）
  const SUBTREE_FILES = ['conversations.json', 'chat-outputs.json', 'knowledge.json', 'memory.json', 'skills.json', 'jobs.json', 'skill-audit.json'];
  for (const f of SUBTREE_FILES) {
    const buf = await pick(f);
    if (!buf) continue;
    const pkg = JSON.parse(buf.toString('utf8')) as { users: Record<string, unknown> };
    const file = path.join(appDataRoot, f);
    // X-04：对话库 / 知识库按数据根读（两种格式都认）、落盘改走各自库的写法（分片逐工作区写）——绝不在数据根里另写一份单文件
    const isConv = f === 'conversations.json';
    const isKb = f === 'knowledge.json';
    const all = isConv
      ? { users: readConversationUsersFromDataRoot(appDataRoot) as Record<string, unknown> }
      : isKb
        ? { users: readKnowledgeUsersFromDataRoot(appDataRoot) }
        : readJsonSafe<{ users: Record<string, unknown> }>(file, { users: {} });
    all.users = all.users || {};
    const convAdd: Record<string, StoredConversation[]> = {};
    const kbAdd: Record<string, unknown> = {};
    let n = 0;
    let s = 0;
    for (const [ws, subIn] of Object.entries(pkg.users || {})) {
      // T73 安全钉子：只并入本人的工作区键——恶意包塞别人的 workspaceKey/用户名进来一律丢弃，绝不跨租户写入。
      // T103：先按 keyMap 把「包内角色的外来旧键」映射成本机将要落地的新键 r:<角色 id>（数据只搬不丢），再判合法性。
      const target = keyMap[ws] ?? ws;
      if (!allowedKeys.has(target)) { s++; continue; }
      let subtree: unknown = subIn;
      if (all.users[target] !== undefined) { s++; continue; }
      // 媒体 URL 段改写（对话/图片产物里的 /api/media/<旧profileDir>/ → 新）
      if (oldDir !== newDir && (f === 'conversations.json' || f === 'chat-outputs.json')) {
        const cnt = { n: 0 };
        subtree = rewriteMediaUrls(subtree, oldDir, newDir, cnt);
        urlRewritten += cnt.n;
      }
      all.users[target] = subtree;
      if (isConv) convAdd[target] = Array.isArray(subtree) ? (subtree as StoredConversation[]) : [];
      if (isKb) kbAdd[target] = subtree;
      n++;
    }
    if (isConv) {
      if (n) addConversationUsersToDataRoot(appDataRoot, convAdd);
    } else if (isKb) {
      if (n) addKnowledgeUsersToDataRoot(appDataRoot, kbAdd);
    } else if (n || s) writeJson(file, all);
    merged[f] = n;
    skipped[f] = s;
  }

  // ④ 媒体实体/知识向量/交付物：目录落位（向量按归属校验后落；媒体拷到新 profileDir；交付物拷到 safe(username) 段下）。
  // T103 租户隔离钉子③：
  //   · 向量文件名 base64url 解出工作区键 → 必须（按 keyMap 映射后）∈ allowedKeys，且按新键重算文件名落位——
  //     文件名本由包完全控制，不校验就能直接覆写他人的向量索引；
  //   · 三类文件一律「目标已存在则跳过并计数」，绝不覆盖本机既有数据。
  //   计数口径随之变严：mediaFiles/vectorFiles/deliveriesFiles ＝**真正落盘**的条目数，跳过的进 skippedExisting，
  //   两者相加＝包里该类条目总数，账对得上。
  //   （能力不减：跳过的向量索引可由知识条目原文按需重建；媒体/交付物同名同源本就是 no-op，
  //     真要用包里的字节修本机文件，先删本机那份再导即可，回执把跳过数逐类报清楚。）
  let mediaFiles = 0;
  let vectorFiles = 0;
  let deliveriesFiles = 0;
  let skipFiles = 0;
  let skipVectors = 0;
  let skipDeliveries = 0;
  const delivRoot = path.dirname(resolveDeliveryDir(username, username));
  const delivSegOld = path.basename(delivRoot);
  for (const e of entries) {
    const name = e.name.startsWith(`handoff-${username}/`) ? e.name.slice(`handoff-${username}/`.length) : (e.name.includes('/') ? e.name.slice(e.name.indexOf('/') + 1) : e.name);
    if (!name || name === 'manifest.json') continue;
    // 先定落位目标与归类（'skip-*' ＝ 认得出类别但按规则不落），确定要写才解压（顺带省掉被跳条目的解压开销）。
    const plan = ((): { dest: string; kind: 'files' | 'vectors' | 'deliveries' } | 'skip-files' | 'skip-vectors' | 'skip-deliveries' | null => {
      if (name.startsWith(`files/${oldDir}/`)) {
        const dest = path.join(appDataRoot, 'files', newDir, name.slice(`files/${oldDir}/`.length));
        return existsSync(dest) ? 'skip-files' : { dest, kind: 'files' };
      }
      if (name.startsWith('knowledge-vectors/')) {
        // 文件名去 .json → base64url 解码得工作区键；解出来必须能原样编回去（挡伪造/非法命名）。
        const stem = path.basename(name).replace(/\.json$/i, '');
        let ws = '';
        try { ws = Buffer.from(stem, 'base64url').toString('utf8'); } catch { ws = ''; }
        if (!ws || Buffer.from(ws, 'utf8').toString('base64url') !== stem) return 'skip-vectors';
        const target = keyMap[ws] ?? ws;
        if (!allowedKeys.has(target)) return 'skip-vectors'; // 他人工作区的向量索引：绝不落地
        const dest = path.join(appDataRoot, 'knowledge-vectors', Buffer.from(target, 'utf8').toString('base64url') + '.json');
        return existsSync(dest) ? 'skip-vectors' : { dest, kind: 'vectors' };
      }
      if (name.startsWith(`deliveries/${delivSegOld}/`)) {
        const dest = path.join(delivRoot, name.slice(`deliveries/${delivSegOld}/`.length));
        return existsSync(dest) ? 'skip-deliveries' : { dest, kind: 'deliveries' };
      }
      return null; // JSON 清单等已走 ②③；其余（accounts/customers 包内档案）不直接落
    })();
    if (plan === null) continue;
    if (plan === 'skip-files') { skipFiles++; continue; }
    if (plan === 'skip-vectors') { skipVectors++; continue; }
    if (plan === 'skip-deliveries') { skipDeliveries++; continue; }
    // T104：确定要落盘的条目走**流式**解包（内部自建父目录·边解边校 CRC·超声明长度即掐断），
    //       几 GB 的媒体条目也不整份驻内存；Buffer 入参时走内存版，行为与旧实现一致。
    await zs.extractTo(e, plan.dest);
    if (plan.kind === 'files') mediaFiles++;
    else if (plan.kind === 'vectors') vectorFiles++;
    else deliveriesFiles++;
  }
  // 三个新计数键恒定出现在回执里（0 也报），导入端一眼看出「跳了几个、绝没覆盖」。
  skipped['files'] = skipFiles;
  skipped['knowledge-vectors'] = skipVectors;
  skipped['deliveries'] = skipDeliveries;

  // ⑤ 客户档案：包里带了且本机没有同名 → 建（客户台账随人走）
  const custBuf = await pick('customers.json');
  if (custBuf) {
    try {
      const pkg = JSON.parse(custBuf.toString('utf8')) as { customers: Array<{ name: string; industry?: string; contact?: string; note: string | undefined }> };
      for (const c of pkg.customers || []) {
        if (!customers.byName(c.name)) customers.create({ name: c.name, industry: c.industry, contact: c.contact, note: c.note });
      }
    } catch { /* 档案并入失败不拦主流程 */ }
  }

  // ★T110 热加载：把本次落地的工作区键交给调用方去刷内存态（知识库读缓存 / 向量索引 / 影子事实层），
  //   刷完运行中的进程立刻就能用——回执才敢说「无需重启」。钩子没注入（单测直连）或抛错都如实记，绝不假报。
  //   allowedKeys 是 T103 算出来的「本人用户名 + 包内每个角色的 r:<id>」，正是本次可能落地的全部键；
  //   用它比另起一套统计更稳，也绝不改动 T103 的任何判定。
  const landedKeys = [...allowedKeys];
  let hotLoaded = false;
  let hotLoadNote: string | undefined;
  if (deps.hotReload) {
    try {
      await deps.hotReload(landedKeys);
      hotLoaded = true;
    } catch (e) {
      hotLoadNote = (e as Error).message || String(e);
    }
  } else {
    hotLoadNote = '未接热加载钩子（数据已落盘，重启后生效）';
  }
  return { ok: true, username, accountCreated, initialPassword, merged, skippedExisting: skipped, mediaFiles, vectorFiles, deliveriesFiles, urlRewritten, workspaceKeys: landedKeys, hotLoaded, ...(hotLoadNote ? { hotLoadNote } : {}) };
}

function writeJson(file: string, data: unknown): void {
  writeJsonAtomic(file, data);
}

/** 深度遍历改写对象里所有字符串中的媒体 URL 段（仅替换 /api/media/<旧>/ 出现处）。 */
function rewriteMediaUrls(node: unknown, oldDir: string, newDir: string, count = { n: 0 }): unknown {
  if (typeof node === 'string') {
    const seg = `/api/media/${oldDir}/`;
    if (node.includes(seg)) { count.n++; return node.split(seg).join(`/api/media/${newDir}/`); }
    return node;
  }
  if (Array.isArray(node)) return node.map((x) => rewriteMediaUrls(x, oldDir, newDir, count));
  if (node && typeof node === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) out[k] = rewriteMediaUrls(v, oldDir, newDir, count);
    return out;
  }
  return node;
}
