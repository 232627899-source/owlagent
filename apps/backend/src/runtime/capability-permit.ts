/**
 * RWR-S03 · 能力授予（后端侧）：按工具目录声明 + 构造引擎能力边界（payload.capabilityPermit）。
 *
 * 合同（与 engine/owlagent_engine/tooling/policy.py 对齐）：
 *  · permit = { expires_at, fs: {enabled, roots, actions}, net: {enabled, allow_domains}, procs: {enabled, allowed} }；
 *  · **逐段灰度**：段 enabled=false＝该段直通留痕（既有产品语义零回归——用户已放权「除三红线外写哪儿都行」，
 *    不因本卡收缩）；要收紧某一端（如外部通道只准写对话工作区）由调用方显式开段；
 *  · 引擎侧一旦某段 enabled=true 即 fail-closed（逃逸/越界/未声明全拒、去敏审计）。
 */
import path from 'node:path';
import { FILE_PERMIT_WINDOW_MS } from './file-lease.js';
import { TOOL_CATALOG } from '../tools/catalog.js';
import { isPublicMode, resolveAppDataRoot } from '../config/paths.js';
import { safeSeg } from '../core/strbits.js';

export interface CapabilityPermit {
  expires_at: number;
  fs: { enabled: boolean; roots: string[]; actions: string[] };
  net: { enabled: boolean; allow_domains: string[] };
  procs: { enabled: boolean; allowed: string[] };
}

/** 目录里声明了哪些能力段的单元（供插件页/审计展示「这个工具要什么权限」）。 */
export function declaredCapabilities(unitId: string): string[] {
  const u = TOOL_CATALOG.find((x) => x.id === unitId) as ({ caps?: string[] } | undefined);
  return (u?.caps || []).filter((c) => ['fs', 'net', 'proc'].includes(c));
}

/** 构造一份许可（默认各段未启用＝零回归；roots/allow_domains/allowed 由调用方按场景给）。 */
export function buildPermit(input?: {
  ttlMs?: number;
  fs?: { enabled?: boolean; roots?: string[]; actions?: string[] };
  net?: { enabled?: boolean; allow_domains?: string[] };
  procs?: { enabled?: boolean; allowed?: string[] };
}): CapabilityPermit {
  return {
    expires_at: Date.now() + Math.max(60_000, Math.min(input?.ttlMs ?? FILE_PERMIT_WINDOW_MS, 24 * 3600_000)),
    fs: { enabled: !!input?.fs?.enabled, roots: input?.fs?.roots || [], actions: input?.fs?.actions || ['read'] },
    net: { enabled: !!input?.net?.enabled, allow_domains: input?.net?.allow_domains || [] },
    procs: { enabled: !!input?.procs?.enabled, allowed: input?.procs?.allowed || [] },
  };
}

/**
 * T102 · 公开模式（云服务器部署）普通同事的**文件能力卡**。对话与 RPA 共用这一处（同一逻辑只留一处真源）。
 *
 * ★ 零回归第一条：**本地桌面模式与管理员一律原样返回 buildPermit()**（各段未启用＝能力分毫不减，
 *   用户放权的「除三红线外本机文件全权」在单机与管理员那儿一字不变）。
 * 公开模式普通用户：fs 段开，授予根＝本人的四个目录——
 *   ① 本次会话工作区（引擎 FS 根，草稿 / 脚本 cwd / _pending_uploads / 断点都在它底下）；
 *   ② 本人交付文件夹 deliveries/<safe(用户名)>（该用户**全部角色**的产物归档，跨角色也够得着）；
 *   ③ 本人上传暂存区 uploads-staging/<safe(角色目录)>（云端上传的原件与中间产物）；
 *   ④ 本人媒体 / 产出库 <文件根>/<safe(角色目录)>（**跨对话取旧成品靠它**）。
 * actions 给 ['read','write']：写能力**绝不因本卡收窄成只读**（铁律 0），只是把落点收进本人目录——
 *   引擎 policy.check_path 对写路径本来就在跑，开 fs 段会连写一起收；四个根覆盖了全部正常落点，
 *   唯一真正够不到的是「别的对话的临时工作区」，那本就是各对话隔离的暂存区。
 */
export function buildUserScopedPermit(input: {
  role: string;
  profileDir: string;
  username: string;
  convRoot?: string | null;
  filesRoot: string;
  ttlMs?: number;
}): CapabilityPermit {
  if (!isPublicMode() || input.role === 'admin') return buildPermit({ ttlMs: input.ttlMs });
  const appData = resolveAppDataRoot();
  const userSeg = safeSeg(input.profileDir, 'default');
  const roots = [
    input.convRoot || '',
    path.join(appData, 'deliveries', safeSeg(input.username, 'user')),
    path.join(appData, 'uploads-staging', userSeg),
    path.join(input.filesRoot, userSeg),
  ].filter((r) => !!r);
  return buildPermit({ ttlMs: input.ttlMs, fs: { enabled: true, roots, actions: ['read', 'write'] } });
}
