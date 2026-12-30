import { isPublicMode } from '../config/paths.js';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { writeJsonAtomic, writeTextAtomic } from '../core/safe-store.js';
import { readJsonStrict } from '../storage/revision-store.js';
import { createLogger } from '../core/logger.js';
import { foldNameKey } from '../core/platform/fs-case.js';
import { hashPassword, verifyPassword } from './password.js';
import { profileDirName } from './profile-dir.js';
import {
  adminPermissions,
  normalizePermissions,
  effectivePermissions,
  type PermissionMap,
} from './permissions.js';

const log = createLogger('accounts');

export interface ModelAccess {
  mode: 'all' | 'allowlist';
  allow?: Array<{ provider: string; model: string }>;
}

export interface Account {
  username: string;
  passwordHash: string;
  passwordSalt: string;
  role: 'admin' | 'user';
  profileDir: string;
  modelAccess: ModelAccess;
  permissions: PermissionMap;
  disabled: boolean;
  customerId?: string; // 客户档案（T81 工作区即客户·2026-09-04）：客户=账号，挂一个字段全链生效；空=未挂
  expiresAt?: number;
  createdAt: number;
  updatedAt: number;
  lastLoginAt?: number;
  /**
   * 新手引导（五步向导：大模型→外部通道→记忆→知识库→技能）完成/跳过的时间戳。
   * 有值＝不再自动进向导；缺省（存量用户/新用户）→ 由 /api/models/state 的 needsOnboarding 按
   * 「有无自有模型」回退裁决（有＝已趟过引导零回归；无＝引导一次，完成/跳过即落账此后不再打扰）。
   */
  onboardedAt?: number;
}

interface AccountsFile {
  users: Account[];
  /** 一次性数据迁移账本：键＝迁移名，值＝已跑过。只跑一次，绝不在每次启动重复改写用户数据（见 runStartupMigrations）。 */
  migrations?: Record<string, boolean>;
}

/** 对外脱敏账户（绝不含密码哈希/盐）。 */
export interface PublicAccount {
  username: string;
  role: 'admin' | 'user';
  profileDir: string;
  modelAccess: ModelAccess;
  permissions: PermissionMap;
  disabled: boolean;
  customerId?: string; // 客户档案（T81 工作区即客户·2026-09-04）：客户=账号，挂一个字段全链生效；空=未挂
  expiresAt?: number;
  createdAt: number;
  updatedAt: number;
  lastLoginAt?: number;
  builtin: boolean; // 内置 admin：不可删/改权/禁用
}

export interface CreateUserInput {
  username: string;
  password: string;
  role?: 'admin' | 'user';
  permissions?: Partial<PermissionMap>;
  modelAccess?: ModelAccess;
  expiresAt?: number;
}

export interface UpdateUserInput {
  password?: string;
  permissions?: Partial<PermissionMap>;
  modelAccess?: ModelAccess;
  disabled?: boolean;
  expiresAt?: number | null;
}

export function toPublicAccount(a: Account): PublicAccount {
  return {
    username: a.username,
    role: a.role,
    profileDir: a.profileDir,
    modelAccess: a.modelAccess,
    // 「管理员恒为全开 / 普通用户补默认滤废弃键」走读时计算的唯一口径 effectivePermissions——
    //   绝不直接回放可能过期的 a.permissions（内置 admin 的存储快照早于 operate_computer / browser 创建、缺新键又残留废弃键，
    //   直接回放就出现「管理员的控制电脑/操作浏览器没勾」，与「管理员恒为全开」自相矛盾，用户 2026-06-23 实机发现）。
    //   登录响应（toPublicUser）、鉴权注入（attachAuth）也共用同一个 effectivePermissions，杜绝某个边界各读各的而口径打架。
    permissions: effectivePermissions(a.role, a.permissions),
    disabled: a.disabled,
    customerId: a.customerId,
    expiresAt: a.expiresAt,
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
    lastLoginAt: a.lastLoginAt,
    builtin: a.username === 'admin',
  };
}

/**
 * 账户当前是否可用（未停用、未过期）——**唯一真源**。
 * ★T106：原先只有 AuthService.isUsable 一处方法，users 路由要判「这次改动是不是把人停掉了」够不着它，
 * 照抄一份就会两处规则漂移。抽成纯函数、AuthService.isUsable 委托到这里，两边永远同一把尺。
 */
export function isAccountUsable(a: Pick<Account, 'disabled' | 'expiresAt'>): boolean {
  if (a.disabled) return false;
  if (a.expiresAt && a.expiresAt < Date.now()) return false;
  return true;
}

/**
 * 账户存储：集中保存于应用数据根的 users.json。
 * 原子写 + 严格权限 + 损坏不自动重建（由 safe-store 保证，血泪第 8 条）。
 */
export class AccountStore {
  private readonly file: string;
  private readonly initialPasswordFile: string;

  constructor(appDataRoot: string) {
    this.file = path.join(appDataRoot, 'users.json');
    this.initialPasswordFile = path.join(appDataRoot, 'initial-admin-password.txt');
  }

  private load(): AccountsFile {
    // 仅真正 ENOENT 可回空库（健康首启）；空文件、坏 JSON 及其他读取错误一律上抛。
    // 账号库状态不明时绝不建 admin、跑迁移或写初始密码，否则会把事故现场覆盖成看似正常的新库。
    return readJsonStrict<AccountsFile>(this.file, { users: [] });
  }

  private save(data: AccountsFile): void {
    writeJsonAtomic(this.file, data, { secret: true });
  }

  /**
   * 启动时确保内置管理员存在（钉死：用户名 admin、绑定 default、全权限、不可删改降权）。
   * 首次创建时生成随机初始密码，写入受保护文件，提示首次登录后修改（04 篇）。
   */
  ensureBuiltinAdmin(): void {
    const data = this.load();
    if (data.users.some((u) => u.username === 'admin')) return;

    const initial = randomBytes(9).toString('base64url');
    const { hash, salt } = hashPassword(initial);
    const now = Date.now();
    data.users.unshift({
      username: 'admin',
      passwordHash: hash,
      passwordSalt: salt,
      role: 'admin',
      profileDir: 'default',
      modelAccess: { mode: 'all' },
      permissions: adminPermissions(),
      disabled: false,
      createdAt: now,
      updatedAt: now,
    });
    this.save(data);
    writeTextAtomic(
      this.initialPasswordFile,
      `内置管理员 admin 的初始密码：${initial}\n首次登录后请尽快修改。\n`,
      { secret: true },
    );
    log.warn(`已创建内置管理员 admin；初始密码写入 ${this.initialPasswordFile}（请首次登录后修改）`);
  }

  /**
   * ★X-16（2026-09-12 审查发现）：初始密码文件的「死口令」清扫。
   * 病根：文件只在首建时写、没有任何环节收——管理员早就改过密码了，那份初始口令还一直躺在盘上（活口令期间它是必需的；
   * 改成死口令那一刻起它就是纯风险面）。
   * 口径：admin 在 + 文件在 → 把文件里的口令与 admin 当前哈希真比一次（scrypt 一次约几十毫秒，启动期可忽略）：
   *   已对不上（他改过密码）→ 删除文件并记一行日志；仍对得上（还没改密码）→ 文件留着照旧提示修改。
   * 全程 best-effort：读不动/比不动一律不动文件、绝不连累启动。
   */
  sweepStaleInitialPassword(): void {
    try {
      if (!fs.existsSync(this.initialPasswordFile)) return;
      const data = this.load();
      const admin = data.users.find((u) => u.username === 'admin');
      if (!admin) return; // admin 都不在（极端情形）→ 文件留着，别在状态不明时动手
      const m = /初始密码：(\S+)/.exec(fs.readFileSync(this.initialPasswordFile, 'utf8'));
      if (!m) return; // 文件形状不是本产品写的那份（用户自己动过）→ 不动
      if (verifyPassword(m[1], admin.passwordHash, admin.passwordSalt)) return; // 仍是活口令：留着继续提示
      fs.unlinkSync(this.initialPasswordFile);
      log.info('初始密码文件已清扫：admin 密码已修改，文件里的初始口令不再有效，按安全卫生删除');
    } catch {
      /* 清扫失败绝不连累启动 */
    }
  }

  /**
   * 启动时一次性数据迁移（每个迁移以 migrations 标记只跑一次，跑过即不再改写用户数据）。
   * 当前唯一项 profilesDefaultOpen（用户 2026-06-30）：把存量普通用户的「角色/人设」权限从旧默认 false 抬到新默认 true——
   *   出厂本就给每个用户播了 8 个专家角色（各带记忆/知识库/技能），旧默认关着会让 GET /api/personas → 403、
   *   顶栏切换角色按钮被 v-if 隐藏，用户看不到本应自带的出厂角色。新建用户已随新默认自带 true，这里补齐改动之前建的老账号。
   *   **只跑一次**：跑过后管理员若再手动关掉某用户的此权限，下次启动绝不会被重新打开（尊重管理员的显式选择）。
   *   只动 false→true、不碰已是 true 的、绝不动管理员（恒全开）。异常吞掉，绝不连累启动主流程。
   */
  runStartupMigrations(): void {
    try {
      const data = this.load();
      if (data.migrations?.profilesDefaultOpen) return; // 已跑过：直接返回，不重复改写
      let changed = 0;
      for (const u of data.users) {
        if (u.role !== 'admin' && u.permissions && u.permissions.profiles === false) {
          u.permissions.profiles = true;
          u.updatedAt = Date.now();
          changed += 1;
        }
      }
      data.migrations = { ...(data.migrations || {}), profilesDefaultOpen: true };
      this.save(data);
      if (changed > 0) {
        log.info(`数据迁移 profilesDefaultOpen：为 ${changed} 个存量用户开启「角色/人设」权限（出厂自带的 8 个角色对其可见）`);
      }
    } catch (e) {
      log.warn('启动数据迁移失败（不影响主服务）：' + (e as Error).message);
    }
  }

  findByUsername(username: string): Account | undefined {
    return this.load().users.find((u) => u.username === username);
  }

  list(): Account[] {
    return this.load().users;
  }

  /** 挂/解客户档案（T81）：不存在账号抛错；customerId=undefined 解链。 */
  setCustomer(username: string, customerId: string | undefined): void {
    const data = this.load();
    const a = data.users.find((u) => u.username === username);
    if (!a) throw new Error(`账号 ${username} 不存在`);
    if (customerId) a.customerId = customerId;
    else delete a.customerId;
    a.updatedAt = Date.now();
    this.save(data);
  }

  updateLastLogin(username: string): void {
    const data = this.load();
    const u = data.users.find((x) => x.username === username);
    if (u) {
      u.lastLoginAt = Date.now();
      this.save(data);
    }
  }

  /**
   * 新手引导完成/跳过落账（幂等）：写下 onboardedAt 后，登录/代登/首启三处入口都不再自动进向导。
   * 代登态允许调用——代登者以目标身份走一遍向导，完成标记本就该记在目标头上。
   */
  markOnboarded(username: string): void {
    const data = this.load();
    const u = data.users.find((x) => x.username === username);
    if (u && !u.onboardedAt) {
      u.onboardedAt = Date.now();
      u.updatedAt = Date.now();
      this.save(data);
    }
  }

  /** 新建用户：校验用户名唯一 + 一人一角色不撞 + 密码强度；按规则生成角色目录（04 篇）。 */
  createUser(input: CreateUserInput): Account {
    const username = (input.username || '').trim();
    if (!/^[A-Za-z0-9_.\-@一-龥]{1,32}$/.test(username)) {
      throw new Error('用户名只能含字母/数字/中文/_.-@，长度 1-32');
    }
    // RWR-O04：公开/云端模式口令门槛 8 位（强身份凭证）；本地单机照旧 6 位（不收紧紧不信环境）。
    const minLen = isPublicMode() ? 8 : 6;
    if (!input.password || input.password.length < minLen) throw new Error(`密码至少 ${minLen} 位`);
    const data = this.load();
    if (data.users.some((u) => u.username === username)) throw new Error('用户名已存在');
    this.assertNoCaseTwin(data.users, username);
    const role: 'admin' | 'user' = input.role === 'admin' ? 'admin' : 'user';
    const profileDir = profileDirName(username, role);
    // 一人一角色：角色目录不可被占用（04 篇强约束）
    if (data.users.some((u) => u.profileDir === profileDir)) {
      throw new Error('该角色目录已被占用，请换个用户名');
    }
    const { hash, salt } = hashPassword(input.password);
    const now = Date.now();
    const acc: Account = {
      username,
      passwordHash: hash,
      passwordSalt: salt,
      role,
      profileDir,
      modelAccess:
        input.modelAccess?.mode === 'allowlist'
          ? { mode: 'allowlist', allow: input.modelAccess.allow ?? [] }
          : { mode: 'all' },
      permissions: role === 'admin' ? adminPermissions() : normalizePermissions(input.permissions),
      disabled: false,
      expiresAt: input.expiresAt,
      createdAt: now,
      updatedAt: now,
    };
    data.users.push(acc);
    this.save(data);
    log.info(`新建用户 ${username}（角色目录 ${profileDir}，role=${role}）`);
    return acc;
  }

  /** T102：内置管理员的初始密码文件是否还在（＝admin 还没改过密码）。供 /api/models/state 的强制改密裁决。 */
  hasInitialPasswordFile(): boolean {
    try {
      return fs.existsSync(this.initialPasswordFile);
    } catch {
      return false;
    }
  }

  /** 编辑用户：权限/模型访问/禁用/过期/重置密码。内置 admin 受保护（仅允许改密码）。 */
  updateUser(username: string, patch: UpdateUserInput): Account {
    // RWR-O04：改密同一条强度闸（公开模式 8 位）。
    if (patch.password !== undefined) {
      const minLen = isPublicMode() ? 8 : 6;
      if (patch.password.length < minLen) throw new Error(`密码至少 ${minLen} 位`);
    }
    const data = this.load();
    const u = data.users.find((x) => x.username === username);
    if (!u) throw new Error('用户不存在');
    const builtin = username === 'admin';
    let clearInitialPassword = false; // T102：admin 改密落盘成功后再清明文初始密码文件（见下）
    if (patch.password) {
      if (patch.password.length < 6) throw new Error('密码至少 6 位');
      const { hash, salt } = hashPassword(patch.password);
      u.passwordHash = hash;
      u.passwordSalt = salt;
      // T102：内置管理员一改密，明文初始密码文件就该消失——它躺在数据根里就是一张长期有效的门卡。
      //   只对 admin、且**必须等落盘成功之后**再删（落盘失败时新密码没生效，那份初始密码还得留着当唯一入口）。
      clearInitialPassword = builtin;
    }
    if (!builtin) {
      if (patch.permissions) u.permissions = normalizePermissions(patch.permissions);
      if (patch.modelAccess) {
        u.modelAccess =
          patch.modelAccess.mode === 'allowlist'
            ? { mode: 'allowlist', allow: patch.modelAccess.allow ?? [] }
            : { mode: 'all' };
      }
      if (typeof patch.disabled === 'boolean') u.disabled = patch.disabled;
      if (patch.expiresAt !== undefined) u.expiresAt = patch.expiresAt ?? undefined;
    }
    u.updatedAt = Date.now();
    this.save(data);
    // 新密码确实落盘之后才清初始密码文件；普通用户改密绝不碰它。删不掉只记 WARN，绝不连累改密本身。
    if (clearInitialPassword) {
      try {
        fs.rmSync(this.initialPasswordFile, { force: true });
        log.info('管理员已修改密码，初始密码文件已清除');
      } catch (e) {
        log.warn('初始密码文件清除失败（请手动删除）：' + (e as Error).message);
      }
    }
    return u;
  }

  /**
   * 账号改名前置核对（2026-09-21·用户「用户名软翼改名为示例」）：不合规就抛错、一个字节不写。
   *  · 新名同 createUser 一条命名规则；与旧名相同 / 内置 admin / 新名已被别的账号占用 → 拒绝。
   *  · 路由先调它、再搬数据、最后调 renameUser——这样数据搬到一半时账号仍是旧名，按快照拷回即可重试。
   */
  assertRenamable(from: string, to: string): void {
    if (from === 'admin') throw new Error('内置管理员不可改名');
    if (!/^[A-Za-z0-9_.\-@一-龥]{1,32}$/.test(to)) throw new Error('用户名只能含字母/数字/中文/_.-@，长度 1-32');
    if (to === from) throw new Error('新名字与原名相同');
    const data = this.load();
    if (!data.users.some((u) => u.username === from)) throw new Error('用户不存在');
    if (data.users.some((u) => u.username === to)) throw new Error('用户名已存在');
    this.assertNoCaseTwin(data.users.filter((u) => u.username !== from), to);
  }

  /**
   * 数据盘不分大小写时（Windows、多数 macOS 磁盘），Alice 和 alice 的工作区是磁盘上同一个目录：
   * 归属判断会把两个人都拦在门外（谁的文件都打不开）。所以建号、改名时就不许只差大小写。分大小写的盘不受影响。
   */
  private assertNoCaseTwin(users: Account[], username: string): void {
    const root = path.dirname(this.file);
    const twin = users.find((u) => foldNameKey(u.username, root) === foldNameKey(username, root));
    if (twin) throw new Error(`已经有用户「${twin.username}」，只差大小写的名字在这台机器上会共用同一个文件夹，请换一个`);
  }

  /**
   * 改账号记录里的用户名（其余字段一律不动：密码、权限、客户档案、到期日都保留；**角色目录 profileDir 刻意沿用**——
   * 媒体库 / 浏览器档案等按目录名落盘的大文件不搬，改名不会让 TA 的图片和文件失联）。
   * 名下按用户名分区的数据由 users/rename.ts 搬，这里只管账号库这一份；调用前必须先过 assertRenamable。
   */
  renameUser(from: string, to: string): Account {
    this.assertRenamable(from, to);
    const data = this.load();
    const u = data.users.find((x) => x.username === from)!;
    u.username = to;
    u.updatedAt = Date.now();
    this.save(data);
    log.info(`账号改名 ${from} → ${to}（角色目录 ${u.profileDir} 沿用）`);
    return u;
  }

  /** 删除用户（内置 admin 不可删）。数据按用户名隔离，删账户不动其历史数据。 */
  deleteUser(username: string): void {
    if (username === 'admin') throw new Error('内置管理员不可删除');
    const data = this.load();
    const before = data.users.length;
    data.users = data.users.filter((u) => u.username !== username);
    if (data.users.length === before) throw new Error('用户不存在');
    this.save(data);
    log.info(`删除用户 ${username}`);
  }
}
