import { Router } from 'express';
import { requireAuth, denyWhenImpersonating, requireAdmin } from '../auth/middleware.js';
import { PERMISSION_KEYS, effectivePermissions, type PermissionMap } from '../auth/permissions.js';
import { toPublicAccount, isAccountUsable, type Account, type AccountStore } from '../auth/accounts.js';
import { listFactoryRoles, type RestoreSummary } from '../seed/seeder.js';
import type { ToolSettingsStore } from '../tools/store.js';
import type { LoginLock } from '../auth/login-lock.js';
import { createLogger } from '../core/logger.js';
import { renameAccountData, scanResiduals } from './rename.js';

/**
 * 账号改名的接线（2026-09-21）：数据根 + 改完之后的热加载钩子。
 * afterRename 返回「没刷成的部件」原话列表（空＝全部热加载生效）；抛错也按一条没刷成记，绝不假报成功。
 */
export interface RenameSupport {
  appDataRoot: string;
  /** 引擎放 RPA 流程、版本和运行记录的根（rpa/data-root.ts）。便携模式直接启动后端时，它和 appDataRoot 不是同一个目录。 */
  rpaRoot?: string;
  /** 改名前的拦截：TA 名下还有活在跑（对话在流式输出等）→ 返回一句原因、改名拒绝；空/undefined＝放行。 */
  busyReason?: (username: string) => string | undefined;
  /**
   * 搬数据**前一刻**调（与搬数据同一个同步段里，中间插不进别的请求）：把持内存态的库先冲刷落盘再清空缓存——
   * 对话库是「内存先行、落盘防抖」的，不冲刷就会把 ≤2s 内的改动丢在旧名下；不清缓存则改完后又按旧键写回一个旧目录。
   */
  beforeRename?: (from: string) => void;
  afterRename?: (from: string, to: string) => Promise<string[]>;
}

const log = createLogger('users');

/**
 * 批量授权·权限合并（纯函数·可测·#438）：把「只改这几项」的偏移补丁合并到用户**当前生效权限**上。
 * 只认权威清单 PERMISSION_KEYS 里的布尔键（未知键 / 非布尔一律忽略），其余键原样保留——故批量只动被勾的那几项，
 * 绝不把没提到的权限重置成默认。**必须**先在此合出完整 18 键再交 accounts.updateUser 落盘：updateUser 内部
 * normalizePermissions 以默认值为底，若只喂偏移补丁，没提到的键会被打回默认（那就成了「批量把别的权限也改了」的隐蔽回归）。
 */
export function mergePermissionPatch(current: PermissionMap, patch: Record<string, unknown> | undefined): PermissionMap {
  const out: PermissionMap = { ...current };
  if (patch) {
    for (const k of PERMISSION_KEYS) {
      if (typeof patch[k] === 'boolean') out[k] = patch[k] as boolean;
    }
  }
  return out;
}

/**
 * 多用户后台（04 篇）：管理员新建/编辑/停用/删除同事账号，配权限 + 模型白名单。
 * 一人一角色校验、内置 admin 保护、密码强度等由 AccountStore 兜底；本层只做路由与脱敏。
 *
 * #6e 新建用户即按勾选配备内置角色：seedRolesForAccount 由 bootstrap 注入（绑出厂播种器）。建用户成功后按
 *   勾选的内置角色即刻播种（默认全 8 个 / 含首席）；不传则保持「全 8 个」向后兼容。播种 best-effort，绝不连累建用户。
 *
 * #6d 恢复出厂配置：restoreRolesForAccount 同由 bootstrap 注入（绑出厂播种器）。管理员可把某账号已安装角色的
 *   知识库/记忆/技能刷回出厂种子（先备份、保留用户自建）；roleIds 省略＝该账号已安装角色全恢复、给了就只恢复其中几个。
 */
export function createUsersRouter(
  accounts: AccountStore,
  seedRolesForAccount?: (username: string, roleIds?: string[]) => void,
  restoreRolesForAccount?: (username: string, roleIds?: string[]) => RestoreSummary | undefined,
  toolSettings?: ToolSettingsStore, // #438 批量插件授权：把工具开关写到目标用户的每个工作区；没传→只改功能权限、不动插件（零回归）
  listWorkspaceKeys?: (username: string) => string[], // #438 枚举某用户全部工作区键（PersonaStore.allWorkspaceKeys）——批量插件要写到每个角色工作区
  // ★T106 级联吊销：停用/设为已过期/删除账号时，连它的会话与对外接口密钥一起断（缺省→不级联·零回归）。
  //   刻意接在路由层而非 accounts.updateUser：批量授权（下面 /bulk-permissions）也走 updateUser，
  //   级联挂在 store 里等于「管理员批量改权限 → 把被改的人全踢下线」，那是能力弱化事故。
  revokeSessionsOf?: (username: string) => number,
  disableApiKeysOf?: (username: string) => number,
  // ★security-14（2026-09-12）：登录锁清单/解锁入口——原先 LoginLock.unlock 没有任何调用方，
  //   管理员自己被锁只能干等 15 分钟或手改 login-locks.json。缺省→列表不带锁定态、解锁路由 503（零回归）。
  loginLock?: LoginLock,
  // 账号改名（2026-09-21）：数据根 + 热加载钩子。缺省→改名路由 503（零回归）。
  renameSupport?: RenameSupport,
): Router {
  const r = Router();
  // 代登红线（模块F §8.3）：账户管理 / 改密码整条路由在代登态一律拒绝（denyWhenImpersonating 先于 requireAdmin，
  //   给出更明确的「代登态禁止」而非「仅管理员可用」）。即便目标恰好有管理员视角，也绝不能借代登身份动账户安全。
  r.use(requireAuth, denyWhenImpersonating, requireAdmin);

  /**
   * ★T106 级联吊销的唯一执行处：真把凭据断掉，不是只把界面按钮灰掉。
   * · touched：本次 patch 是否真的动了「能不能用」那两项（disabled / expiresAt）；删号传 true。
   * · account：改完之后的账号（删号传 undefined＝人已不在，无条件级联）。
   * 两个条件都成立才级联：**动了这两项** 且 **改完人已不可用**——把人从停用改回启用、把过期日往后延，
   * 都不会误把刚恢复的同事踢下线；改权限/改密码/批量授权更是一次都不碰。
   * 如实说明定位：attachAuth 每请求都过 isUsable，停用后旧令牌本就当场 401；这里是**清账 + 二道保险**，
   * 再加上对外接口密钥（/api/v1 那条通道）——那条才是原先真漏的。
   */
  function cascadeRevoke(username: string, touched: boolean, account?: Account): void {
    if (!touched) return;
    if (account && isAccountUsable(account)) return;
    const sessions = revokeSessionsOf?.(username) ?? 0;
    const keys = disableApiKeysOf?.(username) ?? 0;
    if (sessions || keys) {
      log.info(`账号 ${username} 已不可用：吊销会话 ${sessions} 条、停用对外接口密钥 ${keys} 把`);
    }
  }

  r.get('/', (_req, res) => {
    // ★security-14：把当前在锁状态并进用户列表（这条路由本就管理员专属，无越权泄露面）——
    //   面板据此显示「已锁定·约剩 N 分钟」+ 解锁按钮；没接 loginLock 时不带该字段（零回归）。
    const lockedMap = loginLock ? loginLock.lockedMap() : {};
    res.json({
      users: accounts.list().map((a) => {
        const pub = toPublicAccount(a);
        const until = lockedMap[pub.username];
        return until ? { ...pub, lockedUntil: until } : pub;
      }),
      permissionKeys: PERMISSION_KEYS,
      builtinRoles: listFactoryRoles(), // #6e 供「新建用户」表单勾选内置角色（默认全勾的 8 个品牌角色 + 日后其他内置角色）
    });
  });

  // ★security-14：管理员手动解锁（登录连续失败 8 次锁 15 分钟的出口）。解锁是安全动作，记日志留痕。
  r.post('/:username/unlock', (req, res) => {
    if (!loginLock) {
      res.status(503).json({ error: '本实例未接登录锁，无法解锁' });
      return;
    }
    const username = String(req.params.username ?? '').trim();
    if (!username || !accounts.findByUsername(username)) {
      res.status(404).json({ error: '没有这个账号' });
      return;
    }
    const wasLocked = loginLock.isLocked(username);
    loginLock.unlock(username); // 幂等：没在锁也只是清掉失败计数
    log.info(`管理员手动解锁账号 ${username}（解锁前${wasLocked ? '在锁' : '未在锁·仅清失败计数'}）`);
    res.json({ ok: true, wasLocked });
  });

  r.post('/', (req, res) => {
    try {
      const body = (req.body ?? {}) as { roleIds?: unknown };
      const a = accounts.createUser(body as never);
      // #6e 建用户即按勾选播种内置角色：roleIds 是字符串数组才认（含空数组＝一个都不配）；缺省/非法 → undefined＝默认全 8 个。
      const roleIds = Array.isArray(body.roleIds)
        ? body.roleIds.filter((x): x is string => typeof x === 'string')
        : undefined;
      seedRolesForAccount?.(a.username, roleIds);
      log.info(`管理员新建用户 ${a.username}${roleIds ? `（配备内置角色 ${roleIds.length} 个）` : '（默认全部内置角色）'}`);
      res.json({ user: toPublicAccount(a) });
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });

  r.patch('/:username', (req, res) => {
    try {
      const patch = (req.body ?? {}) as { disabled?: unknown; expiresAt?: unknown };
      const a = accounts.updateUser(req.params.username, patch as never);
      // ★T106 级联吊销：只在**本次改动真的动了「能不能用」这两项、且改完人已不可用**时才级联——
      //   改权限/改密码/改模型白名单/批量授权一律不触发，绝不误把在岗同事全踢下线。
      cascadeRevoke(req.params.username, patch.disabled !== undefined || patch.expiresAt !== undefined, a);
      res.json({ user: toPublicAccount(a) });
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });

  // 批量授权（用户 2026-07-05·#438）：管理员一次性对「所选多个用户」改功能权限 + 插件（工具）开关。
  //   · 功能权限＝偏移补丁：只改 permissions 里给出的那几个键（mergePermissionPatch 合到各自当前权限上），其余原样保留；
  //     内置 admin / 管理员恒全开，如实跳过其权限改动（计入 skippedAdmin），普通用户各自合并后落盘。
  //   · 插件权限＝按「全部开启（清空减法名单）/ 自定义（给定要关掉的能力单元）」写到该用户的**每个工作区**
  //     （listWorkspaceKeys 枚举其所有角色工作区；否则用户切到非默认角色就看不到批量设置）。
  //   安全红线不变：插件仍只是**减法名单**（关掉哪些能力单元），净化在 setDisabledUnits 内，绝不放开任何被授权门/媒体配置关着的高危工具。
  //   同 04 篇红线：整条路由 requireAuth + denyWhenImpersonating + requireAdmin（普通用户 / 代登态一律拒）。
  r.post('/batch-permissions', (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        usernames?: unknown;
        permissions?: unknown;
        plugins?: { mode?: unknown; disabledUnits?: unknown };
      };
      const wanted = Array.isArray(body.usernames)
        ? [...new Set(body.usernames.filter((x): x is string => typeof x === 'string' && !!x))]
        : [];
      if (!wanted.length) {
        res.status(400).json({ error: '请至少选择一个用户' });
        return;
      }
      const permPatch =
        body.permissions && typeof body.permissions === 'object' ? (body.permissions as Record<string, unknown>) : undefined;
      const hasPermChange = !!permPatch && PERMISSION_KEYS.some((k) => typeof permPatch[k] === 'boolean');
      const plugins = body.plugins;
      const pluginMode = plugins?.mode === 'all' ? 'all' : plugins?.mode === 'custom' ? 'custom' : undefined;
      if (!hasPermChange && !pluginMode) {
        res.status(400).json({ error: '没有要应用的改动（功能权限与插件都未变更）' });
        return;
      }

      const skippedAdmin: string[] = [];
      const notFound: string[] = [];
      let permissionUsers = 0;
      let pluginUsers = 0;

      for (const username of wanted) {
        const acc = accounts.findByUsername(username);
        if (!acc) {
          notFound.push(username);
          continue;
        }
        if (hasPermChange) {
          if (acc.role === 'admin') {
            skippedAdmin.push(username); // 管理员恒全开，不改其权限（如实告知，不静默）
          } else {
            const current = effectivePermissions(acc.role, acc.permissions);
            accounts.updateUser(username, { permissions: mergePermissionPatch(current, permPatch) });
            permissionUsers += 1;
          }
        }
        if (pluginMode && toolSettings) {
          const keys = listWorkspaceKeys?.(username) ?? [username];
          for (const wsKey of keys.length ? keys : [username]) {
            if (pluginMode === 'all') toolSettings.restoreFactory(wsKey);
            else toolSettings.setDisabledUnits(wsKey, plugins?.disabledUnits);
          }
          pluginUsers += 1;
        }
      }

      log.info(
        `管理员批量授权：目标 ${wanted.length} 人；改功能权限 ${permissionUsers} 人${skippedAdmin.length ? `（跳过管理员 ${skippedAdmin.length}）` : ''}；改插件 ${pluginUsers} 人${pluginMode ? `（${pluginMode === 'all' ? '全部开启' : '自定义'}）` : ''}`,
      );
      res.json({ ok: true, permissionUsers, pluginUsers, skippedAdmin, notFound });
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });

  r.delete('/:username', (req, res) => {
    try {
      accounts.deleteUser(req.params.username);
      // ★T106：删号同样级联——先删账号成功、再清会话与密钥（删号失败就什么都不动）。
      //   人已不在，无条件断（account 传 undefined）。
      cascadeRevoke(req.params.username, true);
      res.json({ ok: true });
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });

  // #6d 恢复出厂配置：把该账号「已安装且白名单允许」的角色的知识库/记忆/技能刷回出厂种子（先备份、保留用户自建、不动人设）。
  //   roleIds 是字符串数组才认（省略＝该账号已安装角色全恢复）；用户必须存在（否则 404）。同 04 篇红线：仅管理员、代登态禁止。
  r.post('/:username/restore-factory', (req, res) => {
    try {
      const username = req.params.username;
      if (!accounts.findByUsername(username)) {
        res.status(404).json({ error: '用户不存在' });
        return;
      }
      if (!restoreRolesForAccount) {
        res.status(503).json({ error: '出厂种子未就绪，暂不能恢复出厂配置' });
        return;
      }
      const body = (req.body ?? {}) as { roleIds?: unknown };
      const roleIds = Array.isArray(body.roleIds) ? body.roleIds.filter((x): x is string => typeof x === 'string') : undefined;
      const summary = restoreRolesForAccount(username, roleIds);
      if (!summary) {
        res.status(500).json({ error: '恢复出厂配置失败，请稍后重试' });
        return;
      }
      log.info(`管理员为 ${username} 恢复出厂配置：${summary.roles.length} 个角色${roleIds ? `（指定 ${roleIds.length} 个）` : '（全部已安装角色）'}`);
      res.json({ summary });
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });

  // 账号改名（2026-09-21·用户「用户名软翼改名为示例」）：账号 + 名下全部数据一起改到新名字下。
  //   仅管理员、代登态禁止（整条路由的 r.use 已挡）；内置 admin 不可改名；新名不许与现有账号重名；
  //   目标名下任一处已有数据 → 409 拒绝（绝不合并，哪怕只是早已删号的同名旧数据）。body.dryRun=true 只算不改。
  //   顺序＝先吊销 TA 的登录会话 → 搬数据（先空跑核对、再快照、再改、扫残留）→ 改账号记录 → 热加载。
  //   数据半路失败：账号仍是旧名、按快照拷回即可重试；数据搬完账号没改成（极少·写盘失败）→ 再点一次即接着把账号改掉
  //   （搬数据那步认「旧名下已空＝无事可做」，不会当成冲突）。
  r.post('/:username/rename', async (req, res) => {
    const from = req.params.username;
    const body = (req.body ?? {}) as { newUsername?: unknown; dryRun?: unknown };
    const to = typeof body.newUsername === 'string' ? body.newUsername.trim() : '';
    try {
      if (!renameSupport) {
        res.status(503).json({ error: '账号改名未就绪（数据根未接入）' });
        return;
      }
      if (!accounts.findByUsername(from)) {
        res.status(404).json({ error: '用户不存在' });
        return;
      }
      accounts.assertRenamable(from, to);
      const { appDataRoot, rpaRoot } = renameSupport;
      const plan = renameAccountData(appDataRoot, from, to, { dryRun: true, rpaRoot });
      if (!plan.ok) {
        res.status(409).json({ error: `「${to}」名下已有数据，改名拒绝（绝不合并）：${plan.conflicts.join('；')}`, report: plan });
        return;
      }
      if (body.dryRun === true) {
        res.json({ ok: true, dryRun: true, from, to, report: plan });
        return;
      }
      const busy = renameSupport.busyReason?.(from);
      if (busy) {
        res.status(409).json({ error: `「${from}」${busy}，等这轮结束再改名`, report: plan });
        return;
      }
      const sessionsRevoked = revokeSessionsOf?.(from) ?? 0;
      renameSupport.beforeRename?.(from); // 与下一行同一个同步段：冲刷 + 清缓存之后立刻搬，中间插不进别的请求
      const report = renameAccountData(appDataRoot, from, to, { dryRun: false, rpaRoot });
      if (!report.ok) {
        res.status(409).json({ error: `改名中止：${report.conflicts.join('；')}`, report });
        return;
      }
      try {
        accounts.renameUser(from, to);
      } catch (e) {
        log.error(`账号改名 ${from} → ${to}：数据已搬完但账号记录改名失败：${(e as Error).message}`);
        res.status(500).json({
          error: `数据已搬到「${to}」名下，但账号记录改名失败：${(e as Error).message}。再点一次「确认改名」会接着把账号改掉；改前快照在 ${report.snapshotDir || '（无）'}`,
          report,
        });
        return;
      }
      // 账号记录也改完了再扫一遍残留（搬数据那步扫的时候 users.json 里还是旧名——那是应有的顺序，不是漏网）。
      report.residuals = scanResiduals(appDataRoot, from, rpaRoot);
      let notReloaded: string[] = [];
      try {
        notReloaded = (await renameSupport.afterRename?.(from, to)) ?? [];
      } catch (e) {
        notReloaded = [(e as Error).message || String(e)];
      }
      const moved = report.steps.filter((s) => s.changed > 0).length;
      log.info(
        `管理员把账号 ${from} 改名为 ${to}：搬了 ${moved} 处数据，旧名残留 ${report.residuals.length} 处，吊销会话 ${sessionsRevoked} 条，${notReloaded.length ? `未热加载：${notReloaded.join('；')}` : '已全部热加载'}；快照 ${report.snapshotDir || '（无）'}`,
      );
      res.json({ ok: true, from, to, report, sessionsRevoked, hotLoaded: notReloaded.length === 0, notReloaded });
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });

  return r;
}
