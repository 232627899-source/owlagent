<script setup lang="ts">
import { ui as uiText } from '../i18n/ui';
import { ICONS } from '../utils/icons';
import { ref, computed, onMounted, onBeforeUnmount, watch } from 'vue';
import { useRouter } from 'vue-router';
import {
  listUsers,
  PERM_LABELS,
  isSwitchableUser,
  createUser,
  updateUser,
  deleteUser,
  restoreFactory,
  renameUser,
  batchUpdatePermissions,
  unlockUser,
  type PublicUser,
  type BuiltinRole,
} from '../api/users';
import { onEnter } from '../utils/panelStack';
import { linkAuto, accountLinks, precheckHandoff, type LinkPlanItem } from '../api/customers';
import { authHeaders } from '../api/client';
import type { ToolUnit } from '../api/tools';
import { useBatchCatalog } from './useBatchCatalog';
import { switchUser } from '../utils/switchUser';
import { saveBlob } from '../utils/textfile';
import { useAuthStore } from '../stores/auth';

defineEmits<{ (e: 'close'): void }>();

const auth = useAuthStore();
const router = useRouter();

const users = ref<PublicUser[]>([]);
// T81 客户档案（2026-09-04）：客户=账号——每个账号可挂一个客户档案，用量/交付物将来都按客户归账。
const custNames = ref<Record<string, string>>({}); // username → 客户名（读挂接总览）
const linkPreview = ref<LinkPlanItem[] | null>(null); // 一键补挂预览（null=关）
const linking = ref(false);
const handoffBusy = ref(''); // T82：某账号交接包导出中
const handoffAsk = ref<string | null>(null); // T134：交接包体积预检确认中的账号（行内二次确认，与删除/代登同一范式）
const handoffInfo = ref(''); // T134：预检文案「约 2.6 GB · 4218 个文件 + 11 份数据清单 · 预计约 6 分钟」
const permKeys = ref<string[]>([]);
const builtinRoles = ref<BuiltinRole[]>([]); // #6e 出厂内置角色清单（供新建用户勾选）
const newRoleSel = ref<Record<string, boolean>>({}); // #6e 新建表单里各内置角色的勾选态
const loading = ref(true);
const error = ref('');
const moreUser = ref<string | null>(null);
const editing = ref<string | null>(null);
const editPerms = ref<Record<string, boolean>>({});
const editDisabled = ref(false);
const editPassword = ref('');
const confirmDelUser = ref<string | null>(null); // 删除二次确认：应用内行内确认，替代浏览器原生弹框
const confirmImpUser = ref<string | null>(null); // 切换前确认目标账号。
const confirmRestoreUser = ref<string | null>(null); // #6d 恢复出厂二次确认：刷回出厂前先确认（后端会先自动备份）
const restoring = ref<string | null>(null); // #6d 正在恢复的用户名：防重复点 + 显示「恢复中…」
const impBusy = computed(() => auth.switchingTo);
const restoreNote = ref<Record<string, string>>({}); // #6d 各用户最近一次恢复结果摘要（行内反馈）
// 账号改名（2026-09-21）：行内确认条里填新名字，回车/确认即改；后端把 TA 名下全部数据一起搬到新名字下（先快照、绝不合并）。
const renameAsk = ref<string | null>(null); // 正在填新名字的用户
const renameTo = ref('');
const renaming = ref<string | null>(null); // 在途：防重复点 + 显示「改名中…」
const renameNote = ref<Record<string, string>>({}); // 按**新**用户名记的改名回执（改完列表里就是新名字）
const adding = ref(false);
const creating = ref(false); // 正在建用户＝后端在同步为新用户播种所选角色的知识库/记忆/技能（较慢）：置为等待态，防重复点、给出「创建中…」提醒

// #438 批量授权：管理员一次性对「所选多个用户」改功能权限 + 插件（工具）开关。
type TriState = 'keep' | 'on' | 'off'; // 每个功能权限三态：不改 / 开启 / 关闭（不改的键后端原样保留）
const batching = ref(false);
const batchSel = ref<Record<string, boolean>>({}); // 选中要批量改的用户名
const batchPerm = ref<Record<string, TriState>>({}); // 各功能权限的三态
const batchPluginMode = ref<'keep' | 'all' | 'custom'>('keep'); // 插件：不改 / 全部开启 / 自定义勾选
const batchApplying = ref(false);
const batchNote = ref(''); // 批量结果反馈（行内）
const { token, identityEpoch } = auth;
const owner = auth.user?.username;
const sameAdmin = computed(() => !!token && auth.token === token && auth.identityEpoch === identityEpoch &&
  auth.user?.role === 'admin' && auth.user.username === owner);
const batchActive = computed(() => batching.value && sameAdmin.value);
const { catalog, state: catalogState, retry: retryCatalog, enabled: batchEnabledUnits,
  setAll: batchSetAllUnits, disabledUnits } = useBatchCatalog(batchActive);
const catalogBox = ref<HTMLElement>();
function retryBatchCatalog() {
  catalogBox.value?.focus({ preventScroll: true });
  void retryCatalog();
}
const canApply = computed(() => batchActive.value && !impBusy.value && !batchApplying.value &&
  (batchPluginMode.value !== 'custom' || disabledUnits.value !== null));
watch(sameAdmin, current => { if (!current) batching.value = false; }, { flush: 'sync' });
onBeforeUnmount(() => { batching.value = false; });

// 展开的能力目录按分组排列（与插件页一致的顺序展示）。
const groupedCatalog = computed(() => {
  const groups: { category: string; units: ToolUnit[] }[] = [];
  const idx = new Map<string, number>();
  for (const u of catalog.value) {
    let i = idx.get(u.category);
    if (i === undefined) {
      i = groups.length;
      idx.set(u.category, i);
      groups.push({ category: u.category, units: [] });
    }
    groups[i].units.push(u);
  }
  return groups;
});
const batchSelCount = computed(() => Object.values(batchSel.value).filter(Boolean).length);

function startBatch() {
  if (batching.value || batchApplying.value || !sameAdmin.value || impBusy.value) return;
  error.value = '';
  moreUser.value = null;
  const sel: Record<string, boolean> = {};
  for (const u of users.value) sel[u.username] = false;
  batchSel.value = sel;
  const perm: Record<string, TriState> = {};
  for (const k of permKeys.value) perm[k] = 'keep';
  batchPerm.value = perm;
  batchPluginMode.value = 'keep';
  batchNote.value = '';
  batching.value = true;
}
function batchSelectAll(on: boolean) {
  const sel: Record<string, boolean> = {};
  for (const u of users.value) sel[u.username] = on;
  batchSel.value = sel;
}
function batchSetAllPerms(v: TriState) {
  const perm: Record<string, TriState> = {};
  for (const k of permKeys.value) perm[k] = v;
  batchPerm.value = perm;
}
async function doBatch() {
  if (!canApply.value) return;
  error.value = '';
  batchNote.value = '';
  const usernames = Object.entries(batchSel.value)
    .filter(([, on]) => on)
    .map(([name]) => name);
  if (!usernames.length) {
    error.value = uiText('请先勾选要批量修改的用户');
    return;
  }
  // 功能权限偏移补丁：只把三态里「开/关」的键放进去，「不改」的键不放（后端原样保留）。
  const permissions: Record<string, boolean> = {};
  for (const k of permKeys.value) {
    if (batchPerm.value[k] === 'on') permissions[k] = true;
    else if (batchPerm.value[k] === 'off') permissions[k] = false;
  }
  const hasPerm = Object.keys(permissions).length > 0;
  const pluginChange = batchPluginMode.value !== 'keep';
  if (!hasPerm && !pluginChange) {
    error.value = uiText('没有要应用的改动（功能权限与插件都选了「不改」）');
    return;
  }
  const body: {
    usernames: string[];
    permissions?: Record<string, boolean>;
    plugins?: { mode: 'all' | 'custom'; disabledUnits?: string[] };
  } = { usernames };
  if (hasPerm) body.permissions = permissions;
  if (batchPluginMode.value === 'all') body.plugins = { mode: 'all' };
  else if (batchPluginMode.value === 'custom') {
    // 自定义：没勾的能力单元＝要关掉的（disabledUnits）。
    if (disabledUnits.value === null) return;
    body.plugins = { mode: 'custom', disabledUnits: disabledUnits.value };
  }
  batchApplying.value = true;
  try {
    const r = await batchUpdatePermissions(body);
    if (!batchActive.value) return;
    const parts: string[] = [];
    if (hasPerm) parts.push(uiText('功能权限改了 {0} 人', [r.permissionUsers]));
    if (pluginChange) parts.push(uiText('插件改了 {0} 人', [r.pluginUsers]));
    if (r.skippedAdmin.length) parts.push(uiText('管理员权限不改（跳过 {0} 人）', [r.skippedAdmin.length]));
    if (r.notFound.length) parts.push(uiText('{0} 人未找到', [r.notFound.length]));
    batchNote.value = uiText('已应用：') + (parts.join(' · ') || uiText('无改动'));
    await reload();
  } catch (e) {
    if (batchActive.value) error.value = (e as Error).message;
  } finally {
    batchApplying.value = false;
  }
}
const newU = ref<{ username: string; password: string; role: 'user' | 'admin' }>({
  username: '',
  password: '',
  role: 'user',
});

async function reload() {
  loading.value = true;
  error.value = '';
  try {
    const r = await listUsers();
    users.value = r.users;
    permKeys.value = r.permissionKeys;
    builtinRoles.value = r.builtinRoles ?? [];
    // 客户名一并拉（失败不拦主流程——档案列尽力显示）
    try {
      const links = await accountLinks();
      const m: Record<string, string> = {};
      for (const a of links.accounts) if (a.customerName) m[a.username] = a.customerName;
      custNames.value = m;
    } catch { /* 无档案/无权限时列空白 */ }
  } catch (e) {
    error.value = (e as Error).message;
  }
  loading.value = false;
}
onMounted(reload);

// T134 先预检再下载：只读地报一句「这包多大、大概等多久」，管理员心里有数再点。
// ★只提示、绝不预拒——多大的包都导得出；预检没成功也照样能继续下载。
async function askHandoff(u: { username: string }) {
  if (handoffBusy.value === u.username) return;
  error.value = '';
  handoffAsk.value = u.username;
  handoffInfo.value = uiText('正在核算体积…');
  try {
    const p = await precheckHandoff(u.username);
    const gb = p.bytes / 1024 / 1024 / 1024;
    const size = gb >= 1 ? uiText('约 {0} GB', [gb.toFixed(1)]) : uiText('约 {0} MB', [Math.max(1, Math.round(p.bytes / 1024 / 1024))]);
    const mins = p.estSeconds >= 60 ? uiText('约 {0} 分钟', [Math.ceil(p.estSeconds / 60)]) : uiText('不到 1 分钟');
    if (handoffAsk.value !== u.username) return; // 期间已取消/换了行：别把旧结果盖上去
    handoffInfo.value = uiText('{0} · {1} 个文件 + {2} 份数据清单 · 预计{3}', [size, p.files, p.docs, mins]);
  } catch (e) {
    if (handoffAsk.value !== u.username) return;
    handoffInfo.value = uiText('体积核算没成功（{0}）——仍可继续导出', [(e as Error).message]);
  }
}

// T82 一键交接：把该客户名下全部数据（对话/知识库/记忆/技能/媒体/交付物…）打成 zip 下载——交给客户或搬到新机。
async function downloadHandoff(u: { username: string }) {
  if (handoffBusy.value === u.username) return;
  handoffBusy.value = u.username;
  error.value = '';
  try {
    const r = await fetch(`/api/customers/handoff/${encodeURIComponent(u.username)}`, { headers: authHeaders() });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || uiText('导出失败（{0}）', [r.status]));
    const blob = await r.blob();
    saveBlob(blob, `handoff-${u.username}-${new Date().toISOString().slice(0, 10)}.zip`);
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    handoffBusy.value = '';
    handoffAsk.value = null; // 打完（或失败）收起行内确认，回到常规按钮排
  }
}

// T81 一键补挂：先预览（dryRun）看计划，确认后才落盘（幂等·多候选绝不猜·无匹配建同名档案）。
async function openLinkPreview() {
  if (linking.value) return;
  linking.value = true;
  error.value = '';
  try {
    const r = await linkAuto(true);
    linkPreview.value = r.plan;
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    linking.value = false;
  }
}
async function applyLink() {
  if (linking.value) return;
  linking.value = true;
  try {
    await linkAuto(false);
    linkPreview.value = null;
    await reload();
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    linking.value = false;
  }
}
function linkActionText(a: LinkPlanItem['action'], p: LinkPlanItem): string {
  if (a === 'skip-admin') return uiText('管理员账号·不建客户档案');
  if (a === 'skip-already') return uiText('已挂「{0}」·跳过', [p.linkedCustomerId ? custNames.value[p.username] || '客户' : '']);
  if (a === 'exact') return uiText('同名精确匹配 → 挂「{0}」', [p.customerName]);
  if (a === 'fuzzy-unique') return uiText('名称互含 → 挂「{0}」', [p.customerName]);
  if (a === 'ambiguous') return uiText('多候选（{0}）——不猜，留手动', [(p.candidates || []).map((c) => c.name).join(' / ')]);
  return uiText('无匹配 → 新建同名档案「{0}」', [p.customerName]);
}

// #6e 打开「新建用户」表单：默认勾选品牌角色（defaultSelected）——所有用户出厂自带含首席品牌官的 8 个角色，管理员可改。
function startAdd() {
  moreUser.value = null;
  const sel: Record<string, boolean> = {};
  for (const role of builtinRoles.value) sel[role.id] = role.defaultSelected;
  newRoleSel.value = sel;
  newU.value = { username: '', password: '', role: 'user' };
  adding.value = true;
}

function startEdit(u: PublicUser) {
  editing.value = u.username;
  editPerms.value = { ...u.permissions };
  editDisabled.value = u.disabled;
  editPassword.value = '';
}
async function saveEdit(u: PublicUser) {
  error.value = '';
  try {
    const patch: {
      disabled: boolean;
      permissions?: Record<string, boolean>;
      password?: string;
    } = { disabled: editDisabled.value };
    if (!u.builtin) patch.permissions = editPerms.value;
    if (editPassword.value) patch.password = editPassword.value;
    await updateUser(u.username, patch);
    editing.value = null;
    await reload();
  } catch (e) {
    error.value = (e as Error).message;
  }
}
async function removeUser(u: PublicUser) {
  error.value = '';
  try {
    await deleteUser(u.username);
    confirmDelUser.value = null;
    await reload();
  } catch (e) {
    error.value = (e as Error).message;
  }
}
// ★security-14（2026-09-12）：登录连续失败被锁的账号，管理员在这里一键解锁（原先只能干等 15 分钟或改文件）。
const unlockBusy = ref<string | null>(null);
function lockRemainMin(u: PublicUser): number {
  if (!u.lockedUntil) return 0;
  return Math.max(0, Math.ceil((u.lockedUntil - Date.now()) / 60000));
}
async function doUnlock(u: PublicUser) {
  if (unlockBusy.value) return;
  error.value = '';
  unlockBusy.value = u.username;
  try {
    await unlockUser(u.username);
    await reload(); // 重拉列表，锁定徽标随之消失
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    unlockBusy.value = null;
  }
}
async function doImpersonate(u: PublicUser) {
  if (impBusy.value || !isSwitchableUser(u)) return;
  error.value = '';
  try {
    await switchUser(auth, router, u.username);
  } catch (e) {
    confirmImpUser.value = null;
    error.value = (e as Error).message;
  }
}
function askRename(u: PublicUser) {
  renameTo.value = '';
  renameAsk.value = u.username;
}
// 账号改名：账号 + 名下全部数据一起改到新名字下（后端先空跑核对 → 快照 → 改 → 扫残留；目标名下已有数据一律拒绝）。
//   改完 TA 的登录会话已吊销，要用新名字重新登录；回执按新名字挂在卡片下面。
async function doRename(u: PublicUser) {
  const to = renameTo.value.trim();
  if (!to || to === u.username || renaming.value) return;
  error.value = '';
  renaming.value = u.username;
  try {
    const r = await renameUser(u.username, to);
    renameAsk.value = null;
    const moved = r.report.steps.filter((s) => s.changed > 0).length;
    const parts = [
      uiText('已由「{0}」改名为「{1}」：搬了 {2} 处数据', [r.from, r.to, moved]),
      r.report.residuals.length ? uiText('⚠ 旧名还残留 {0} 处（{1}）', [r.report.residuals.length, r.report.residuals.slice(0, 3).join('；')]) : uiText('旧名一处不留'),
      r.sessionsRevoked ? uiText('TA 的 {0} 条登录已下线，请用新名字重新登录', [r.sessionsRevoked]) : uiText('TA 下次登录请用新名字'),
      r.hotLoaded === false ? uiText('有部件没能热加载（{0}），重启一次程序即完全生效', [(r.notReloaded || []).join('；')]) : uiText('已即时生效'),
      r.report.warnings?.length ? uiText('提醒：「{0}」名下别处本来就有旧数据，新账号会看到它们（{1}）', [r.to, r.report.warnings.slice(0, 3).join('；')]) : '',
      r.report.snapshotDir ? uiText('改前快照：{0}', [r.report.snapshotDir]) : '',
    ].filter(Boolean);
    renameNote.value = { ...renameNote.value, [r.to]: parts.join(' · ') };
    await reload();
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    renaming.value = null;
  }
}
// #6d 恢复出厂配置：把 TA 已配备角色的知识库/记忆/技能刷回出厂种子（后端先自动备份、保留 TA 新增的、不动人设）。
async function doRestore(u: PublicUser) {
  error.value = '';
  restoring.value = u.username;
  try {
    const { summary } = await restoreFactory(u.username);
    confirmRestoreUser.value = null;
    const tot = summary.roles.reduce(
      (a, r) => ({ k: a.k + r.knowledgeRestored, s: a.s + r.skillsRestored, m: a.m + r.memoryRestored }),
      { k: 0, s: 0, m: 0 },
    );
    restoreNote.value = {
      ...restoreNote.value,
      [u.username]: summary.restored
        ? uiText('已恢复 {0} 个角色：知识 {1} 条 · 技能 {2} 个 · 记忆 {3} 条（已自动备份）', [summary.roles.length, tot.k, tot.s, tot.m])
        : uiText('没有可恢复的出厂角色（该账号未配备内置角色）'),
    };
  } catch (e) {
    confirmRestoreUser.value = null;
    error.value = (e as Error).message;
  } finally {
    restoring.value = null;
  }
}
async function doCreate() {
  if (creating.value) return; // 防重复点：建用户较慢（后端在同步播种角色），连点两下会重复建号
  error.value = '';
  creating.value = true; // 进入等待态：按钮转「创建中…」+ 下方给出「正在配备角色…」提醒，让用户明确知道系统在干活、没卡死
  try {
    // #6e 收集勾选的内置角色 id（含首席）一并提交：后端按此即刻为新用户播种这些角色的人设/知识库/记忆/技能。
    // 这一步会同步播种所选每个角色的知识库/记忆/技能，角色越多越慢——所以整个请求可能要等上几秒，务必给等待提醒。
    const roleIds = builtinRoles.value.filter((x) => newRoleSel.value[x.id]).map((x) => x.id);
    await createUser({
      username: newU.value.username,
      password: newU.value.password,
      role: newU.value.role,
      roleIds,
    });
    adding.value = false;
    newU.value = { username: '', password: '', role: 'user' };
    await reload();
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    creating.value = false; // 成败都退出等待态（成功已关表单；失败留在表单、按钮恢复可重试）
  }
}
</script>

<template>
  <div class="overlay" v-backdrop-close="() => $emit('close')">
    <div data-sheet="user-manager" role="dialog" aria-modal="true" aria-label="用户管理" class="panel">
      <header class="ph">
        <strong>用户管理</strong>
        <button class="x" @click="$emit('close')" aria-label="关闭" v-html="ICONS.close"></button>
      </header>

      <p v-if="error" class="err">{{ error }}</p>

      <div v-if="loading" class="empty">加载中…</div>
      <template v-else>
        <div class="hint">在这里管理账号和权限。每个用户的对话、记忆和知识库独立保存。</div>

        <!-- #438 批量授权入口：对多个用户一次性改功能权限 / 插件开关。 -->
        <div v-if="!batching && !adding" class="toolbar">
          <button class="add" @click="startAdd">＋ 新建用户</button>
          <button class="batch-btn" :disabled="linking" @click="openLinkPreview" title="把现有账号按用户名匹配/建档到客户档案（先预览后落盘·幂等）">{{ linking ? '分析中…' : '关联客户' }}</button>
          <button class="batch-btn" @click="startBatch">批量授权</button>
        </div>

        <!-- #438 批量授权表单 -->
        <div v-if="batching" class="batchform">
          <div class="bf-head">
            <strong>批量授权</strong>
            <span class="bf-sub">为所选用户设置功能和插件权限。「不改」保留原设置。管理员始终拥有全部权限。</span>
          </div>

          <div class="bf-sec">
            <div class="bf-sectitle">
              <span>{{ $ui('选择用户（已选 {0} 人）', [batchSelCount]) }}</span>
              <span class="bf-quick">
                <button class="q" @click="batchSelectAll(true)">全选</button>
                <button class="q" @click="batchSelectAll(false)">全不选</button>
              </span>
            </div>
            <div class="usergrid">
              <label v-for="u in users" :key="u.username" class="userchk">
                <input type="checkbox" v-model="batchSel[u.username]" />
                <span class="uname">{{ u.username }}</span>
                <span class="badge" :class="u.role">{{ u.role === 'admin' ? '管理员' : '普通' }}</span>
                <span v-if="custNames[u.username]" class="badge cust" title="所属客户（T81 客户档案）">🏷 {{ custNames[u.username] }}</span>
              </label>
            </div>
          </div>

          <div class="bf-sec">
            <div class="bf-sectitle">
              <span>功能权限（每项：不改 / 开 / 关）</span>
              <span class="bf-quick">
                <button class="q" @click="batchSetAllPerms('keep')">全不改</button>
                <button class="q" @click="batchSetAllPerms('on')">全开</button>
                <button class="q" @click="batchSetAllPerms('off')">全关</button>
              </span>
            </div>
            <div class="permgrid">
              <div v-for="k in permKeys" :key="k" class="permrow">
                <span class="plabel">{{ PERM_LABELS[k] || k }}</span>
                <div class="triseg">
                  <button :class="{ active: batchPerm[k] === 'keep' }" @click="batchPerm[k] = 'keep'">不改</button>
                  <button :class="{ 'active on': batchPerm[k] === 'on' }" @click="batchPerm[k] = 'on'">开</button>
                  <button :class="{ 'active off': batchPerm[k] === 'off' }" @click="batchPerm[k] = 'off'">关</button>
                </div>
              </div>
            </div>
          </div>

          <div class="bf-sec">
            <div class="bf-sectitle"><span>插件（工具）权限</span></div>
            <div class="modeopts">
              <label class="modeopt"><input type="radio" value="keep" v-model="batchPluginMode" />不改</label>
              <label class="modeopt"><input type="radio" value="all" v-model="batchPluginMode" />全部工具开启</label>
              <label class="modeopt"><input type="radio" value="custom" v-model="batchPluginMode" />自定义勾选</label>
            </div>
            <div v-if="batchPluginMode === 'custom'" ref="catalogBox" class="customtools" tabindex="-1"
                 role="group" aria-label="插件（工具）权限" :aria-busy="catalogState === 'loading'">
              <div v-if="catalogState === 'loading'" class="empty" role="status">加载能力清单…</div>
              <div v-else-if="catalogState === 'failed'" class="bf-quick">
                <span role="alert">工具列表加载失败。</span>
                <button type="button" class="q" data-testid="batch-catalog-retry" @click="retryBatchCatalog">重试</button>
              </div>
              <template v-else>
                <div class="bf-quick right">
                  <button class="q" @click="batchSetAllUnits(true)">全选</button>
                  <button class="q" @click="batchSetAllUnits(false)">全不选</button>
                </div>
                <div v-for="g in groupedCatalog" :key="g.category" class="toolgroup">
                  <div class="tgtitle">{{ $ui(g.category) }}</div>
                  <div class="toolgrid">
                    <label v-for="u in g.units" :key="u.id" class="toolchk" :title="$ui(u.desc)">
                      <input type="checkbox" v-model="batchEnabledUnits[u.id]" />
                      <span class="tlabel">{{ $ui(u.label) }}</span>
                      <span v-if="u.risk === 'high'" class="rb high">高危</span>
                      <span v-else-if="u.risk === 'medium'" class="rb med">涉及隐私</span>
                    </label>
                  </div>
                </div>
                <div class="hint2">勾选＝开启该工具；不勾＝关掉。设置会应用到每个所选用户的所有角色。</div>
              </template>
            </div>
          </div>

          <p v-if="batchNote" class="batch-note">{{ batchNote }}</p>
          <div class="editbtns">
            <button class="save" :disabled="!canApply" @click="doBatch">
              <span v-if="batchApplying" class="btn-spin" aria-hidden="true"></span
              >{{ batchApplying ? '应用中…' : `应用到所选 ${batchSelCount} 个用户` }}
            </button>
            <button class="cancel" :disabled="batchApplying" @click="batching = false">取消</button>
          </div>
        </div>

        <div v-if="!batching && !adding" class="list">
          <div v-for="u in users" :key="u.username" class="item">
            <div class="row">
              <div class="who">
                <span class="uname">{{ u.username }}</span>
                <span class="badge" :class="u.role">{{ u.role === 'admin' ? '管理员' : '普通' }}</span>
                <span v-if="custNames[u.username]" class="badge cust" title="所属客户（T81 客户档案）">🏷 {{ custNames[u.username] }}</span>
                <span v-if="u.builtin" class="badge builtin">内置</span>
                <span v-if="u.disabled" class="badge off">已停用</span>
                <span v-if="lockRemainMin(u) > 0" class="badge lock" title="登录连续失败次数太多被暂时锁定，点右侧「更多」里的「解锁」立即放行">已锁定·约剩 {{ lockRemainMin(u) }} 分钟</span>
              </div>
              <div
                class="ops"
                :class="{ expanded: moreUser === u.username, confirming: confirmDelUser === u.username || confirmImpUser === u.username || confirmRestoreUser === u.username || handoffAsk === u.username || renameAsk === u.username }"
              >
                <template v-if="renameAsk === u.username">
                  <span class="cq">改成什么名字？（账号和 TA 名下全部数据一起改，改前自动快照；TA 要用新名字重新登录）</span>
                  <input
                    v-model="renameTo"
                    class="rename-in"
                    type="text"
                    maxlength="32"
                    placeholder="新用户名"
                    :disabled="renaming === u.username"
                    @keydown.enter="onEnter($event, () => doRename(u))"
                  />
                  <button class="op" :disabled="renaming === u.username || !renameTo.trim() || renameTo.trim() === u.username" @click="doRename(u)">
                    {{ renaming === u.username ? '改名中…' : '确认改名' }}
                  </button>
                  <button class="op" :disabled="renaming === u.username" @click="renameAsk = null">取消</button>
                </template>
                <template v-else-if="confirmDelUser === u.username">
                  <span class="cq">删除此账号？</span>
                  <button class="op del" @click="removeUser(u)">确认删除</button>
                  <button class="op" @click="confirmDelUser = null">取消</button>
                </template>
                <template v-else-if="confirmImpUser === u.username">
                  <span class="cq">以 TA 的身份操作？</span>
                  <!-- 确认钮在途禁用（去重的是「两条代登并发签发」那条真竞态）；换目标时说清为什么点不动，别让人对着灰按钮猜 -->
                  <button
                    class="op imp"
                    :disabled="!!impBusy"
                    :title="impBusy && impBusy !== u.username ? '另一个代登正在进行中，完成后再试' : ''"
                    @click="doImpersonate(u)"
                  >{{ impBusy === u.username ? '代登中…' : '确认代登' }}</button>
                  <!-- ★取消钮永不禁用：它只是把确认条收起来，一个请求都不发。跟着一起锁掉的话，
                       网络慢时（默认 120s 超时）管理员要对着一个既点不了确认、也点不掉的确认条干等两分钟。 -->
                  <button class="op" @click="confirmImpUser = null">取消</button>
                </template>
                <template v-else-if="confirmRestoreUser === u.username">
                  <span class="cq">把 TA 角色的知识库/记忆/技能刷回出厂？（会先自动备份、保留 TA 新增的）</span>
                  <button class="op restore" :disabled="restoring === u.username" @click="doRestore(u)">
                    {{ restoring === u.username ? '恢复中…' : '确认恢复' }}
                  </button>
                  <button class="op" :disabled="restoring === u.username" @click="confirmRestoreUser = null">取消</button>
                </template>
                <template v-else-if="handoffAsk === u.username">
                  <span class="cq">{{ handoffInfo }}</span>
                  <button class="op" :disabled="handoffBusy === u.username" @click="downloadHandoff(u)">
                    {{ handoffBusy === u.username ? '打包中…' : '开始下载' }}
                  </button>
                  <button class="op" :disabled="handoffBusy === u.username" @click="handoffAsk = null">取消</button>
                </template>
                <template v-else-if="editing !== u.username">
                  <button
                    v-if="auth.canSwitchUser && isSwitchableUser(u) && editing !== u.username"
                    class="op imp"
                    @click="confirmImpUser = u.username"
                    title="管理员免密切到 TA 的身份运行（仅普通用户）"
                  >代登</button>
                  <button class="op" @click="moreUser = null; startEdit(u)">编辑</button>
                  <button class="op" :aria-expanded="moreUser === u.username" @click="moreUser = moreUser === u.username ? null : u.username">
                    {{ moreUser === u.username ? '收起' : '更多' }}
                  </button>
                  <div v-if="moreUser === u.username" class="extra-actions">
                  <button v-if="editing !== u.username" class="op" :disabled="handoffBusy === u.username" :title="'把 ' + u.username + ' 名下全部数据（对话/知识库/记忆/技能/媒体/交付物）打成 zip 下载——交接给客户或搬到新机'" @click="askHandoff(u)">{{ handoffBusy === u.username ? '打包中…' : '交接包' }}</button>

                  <button
                    v-if="lockRemainMin(u) > 0 && editing !== u.username"
                    class="op"
                    :disabled="unlockBusy === u.username"
                    title="立即解除登录锁定（连续输错密码触发的那道闸）"
                    @click="doUnlock(u)"
                  >{{ unlockBusy === u.username ? '解锁中…' : '解锁' }}</button>
                  <button
                    v-if="editing !== u.username && !auth.isImpersonating"
                    class="op restore"
                    @click="confirmRestoreUser = u.username"
                    title="把 TA 已配备角色的知识库/记忆/技能刷回出厂默认（先自动备份、保留 TA 新增的，不动人设）"
                  >恢复出厂</button>
                  <button
                    v-if="!u.builtin && editing !== u.username && !auth.isImpersonating"
                    class="op"
                    :disabled="!!renaming"
                    title="给账号换个名字：TA 名下全部数据（对话/知识库/记忆/技能/定时任务/通道/交付物…）一起搬到新名字下，改前自动快照"
                    @click="askRename(u)"
                  >改名</button>
                  <button v-if="!u.builtin" class="op del" @click="confirmDelUser = u.username">删除</button>
                  </div>
                </template>
              </div>
            </div>
            <div v-if="restoreNote[u.username]" class="restore-note">{{ restoreNote[u.username] }}</div>
            <div v-if="renameNote[u.username]" class="restore-note">{{ renameNote[u.username] }}</div>

            <div v-if="editing === u.username" class="editor">
              <div class="sub">{{ u.role === 'admin' ? '权限（管理员恒为全开，不可改）' : '权限' }}</div>
              <div class="perms">
                <label
                  v-for="k in permKeys"
                  :key="k"
                  class="perm"
                  :class="{ locked: u.builtin }"
                >
                  <input
                    type="checkbox"
                    v-model="editPerms[k]"
                    :disabled="u.builtin"
                  />
                  {{ PERM_LABELS[k] || k }}
                </label>
              </div>
              <div class="fields">
                <label class="field">
                  <input type="checkbox" v-model="editDisabled" :disabled="u.builtin" />
                  停用此账号（禁止登录）
                </label>
                <label class="field">
                  <span>重置密码（留空则不改）</span>
                  <input
                    v-model="editPassword"
                    type="password"
                    class="inp"
                    placeholder="至少 6 位"
                    autocomplete="new-password"
                  />
                </label>
              </div>
              <div class="editbtns">
                <button class="save" @click="saveEdit(u)">保存</button>
                <button class="cancel" @click="editing = null">取消</button>
              </div>
            </div>
          </div>
        </div>

        <div v-if="adding" class="addform">
          <input v-model="newU.username" class="inp" placeholder="用户名（可中文）" :disabled="creating" />
          <input
            v-model="newU.password"
            class="inp"
            type="password"
            placeholder="初始密码（至少 6 位）"
            autocomplete="new-password"
            :disabled="creating"
          />
          <select v-model="newU.role" class="inp" :disabled="creating">
            <option value="user">普通用户</option>
            <option value="admin">管理员</option>
          </select>
          <div v-if="builtinRoles.length" class="roles">
            <div class="sub">配备的角色（默认全选，可按需取消或勾选）</div>
            <div class="rolegrid">
              <label v-for="role in builtinRoles" :key="role.id" class="rolechk">
                <input type="checkbox" v-model="newRoleSel[role.id]" :disabled="creating" />
                {{ role.name }}
              </label>
            </div>
          </div>
          <div class="editbtns">
            <button class="save" :disabled="creating" @click="doCreate">
              <span v-if="creating" class="btn-spin" aria-hidden="true"></span>{{ creating ? '创建中…' : '创建' }}
            </button>
            <button class="cancel" :disabled="creating" @click="adding = false">取消</button>
          </div>
          <!-- 等待提醒：建用户要同步为所选每个角色播种知识库/记忆/技能，角色多时要等几秒——用呼吸点+说明让用户明确知道系统在干活、没卡死。 -->
          <div v-if="creating" class="creating-hint">
            <span class="pdot" aria-hidden="true"></span>
            <span>正在为新用户配备所选角色的知识库 / 记忆 / 技能，角色较多时需要几秒，请稍候…</span>
          </div>
        </div>

      </template>
    </div>

    <!-- T81 一键补挂预览：先看计划再落盘（多候选绝不猜·无匹配建同名） -->
    <div v-if="linkPreview" class="sub-overlay" v-backdrop-close="() => { linkPreview = null; }">
      <div class="sub-card wide" role="dialog" aria-modal="true" aria-label="一键补挂客户">
        <header class="ph">
          <strong>一键补挂客户 · 计划预览</strong>
          <button class="x" aria-label="关闭" @click="linkPreview = null" v-html="ICONS.close"></button>
        </header>
        <p class="hint">按用户名匹配客户档案：同名精确挂、名称互含挂唯一候选、多候选只列出等你手动指定、无匹配新建同名档案。已挂的跳过（幂等·重复点安全）。</p>
        <ul class="linkplan">
          <li v-for="p in linkPreview" :key="p.username" class="linkrow" :class="p.action">
            <span class="lp-user">{{ p.username }}</span>
            <span class="lp-act">{{ linkActionText(p.action, p) }}</span>
          </li>
        </ul>
        <div class="factions">
          <button class="save" :disabled="linking" @click="applyLink">{{ linking ? '应用中…' : '确认应用' }}</button>
          <button class="cancel" @click="linkPreview = null">取消</button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.overlay {
  position: fixed;
  inset: 0;
  z-index: 55;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: var(--overlay-bg);
}
.panel {
  /* 账号行要把「名字 + 操作按钮」放进同一行，窄了会折到第二行 */
  width: min(714px, 100%);
}

/* —— 工具条 —— */
.toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 16px; }
.toolbar .add { margin: 0; }
.batch-btn {
  min-height: 36px;
  padding: 7px 16px;
  border: 0;
  border-radius: var(--button-radius);
  background: var(--chip-bg);
  color: var(--fg);
  font-size: var(--font-control);
  font-weight: 500;
  cursor: pointer;
}
.batch-btn:hover:not(:disabled) { background: var(--chip-hover); }
.batch-btn:disabled { opacity: .55; cursor: default; }

/* —— 账号清单：所有账号连成一张卡片，行间只用细线 —— */
.panel .list { gap: 0; border-radius: var(--ui-radius); background: var(--tile-bg); }
.panel .list .item { padding: 11px 16px; border-radius: 0; background: none; }
.panel .list .item + .item { border-top: 1px solid var(--line-soft); }
.row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  /* 账号身份与操作按钮**同一行**（用户 2026-10-17：不要分成两行）。
     只有「确认条」（删除/代登/恢复出厂/交接包/改名）才独占一行——长问句 + 按钮，必须给足宽度。 */
  flex-wrap: nowrap;
}
.row:has(.ops.confirming) {
  flex-wrap: wrap;
  row-gap: 10px;
}
.who {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  min-width: 0;
  flex: 0 1 auto;
  max-width: 100%;
}
.uname {
  font-size: 15px;
  font-weight: 600;
  color: var(--fg);
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
  white-space: normal;
  line-break: anywhere;
  text-wrap: balance;
}
.badge, .rb {
  font-size: 12px;
  line-height: 1.5;
  padding: 1px 8px;
  border-radius: 999px;
  color: var(--fg-dim);
  background: var(--chip-bg);
}
.badge { max-width: 100%; overflow-wrap: anywhere; }
.badge.admin { color: var(--action-ink); background: color-mix(in srgb, var(--primary-fill) 12%, transparent); }
.badge.cust { color: var(--text-blue); background: color-mix(in srgb, var(--text-blue) 12%, transparent); }
.badge.builtin { color: var(--fg); }
.badge.off, .rb.high { color: var(--danger); background: color-mix(in srgb, var(--danger) 9%, transparent); }
.badge.lock, .rb.med { color: var(--warn); background: color-mix(in srgb, var(--warn) 12%, transparent); }

/* —— 每行的操作 —— */
.ops {
  display: flex;
  gap: 6px;
  flex-wrap: nowrap;
  align-items: center;
  justify-content: flex-end;
  margin-left: auto;
}
.ops.expanded { flex-wrap: wrap; max-width: 100%; }
@media (min-width: 651px) {
  .row:has(.ops.expanded:not(.confirming)) { flex-wrap: wrap; gap: 10px 6px; }
  .row:has(.ops.expanded:not(.confirming)) .who { flex: 1 1 0; }
  .ops.expanded:not(.confirming) { display: contents; }
}
/* 确认条独占一整行（落在账号身份下方），长问句 + 按钮在行内自由换行，绝不把「确认」挤出卡片。 */
.ops.confirming {
  flex: 1 1 100%;
  flex-wrap: wrap;
}
.extra-actions { display: flex; flex: 1 0 100%; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 6px; }
.cq {
  flex: 1 1 200px;
  min-width: 0;
  font-size: var(--font-caption);
  line-height: 1.5;
  color: var(--fg-dim);
}
.rename-in {
  flex: 1 1 160px;
  min-width: 120px;
  max-width: 260px;
}
.op {
  flex-shrink: 0;
  min-height: 32px;
  padding: 5px 13px;
  border: 0;
  border-radius: var(--button-radius);
  background: var(--chip-bg);
  color: var(--fg);
  font-size: var(--font-caption);
  font-weight: 500;
  cursor: pointer;
}
.op:hover:not(:disabled) { background: var(--chip-hover); }
.op.imp { color: var(--action-ink); }
.op.imp:hover:not(:disabled) { color: var(--fg); }
.op.del { color: var(--danger); background: color-mix(in srgb, var(--danger) 9%, transparent); }
.op.del:hover:not(:disabled) { color: #fff; background: var(--danger-fill); }
.op:disabled {
  opacity: 0.6;
  cursor: default;
}
/* 确认条里取消在左、确认在最右；确认删除用红底，别的确认用蓝字。 */
.ops.confirming > .op { order: 1; }
.ops.confirming > .op:not(:last-child) { order: 2; color: var(--action-ink); background: color-mix(in srgb, var(--primary-fill) 14%, transparent); }
.ops.confirming > .op:not(:last-child):hover:not(:disabled) { color: #fff; background: var(--primary-hover); }
.ops.confirming > .op.del:not(:last-child), .ops.confirming > .op.del:not(:last-child):hover:not(:disabled) { color: #fff; background: var(--danger-fill); }
.restore-note, .batch-note {
  margin: 8px 0 0;
  font-size: var(--font-caption);
  line-height: 1.6;
  color: var(--action-ink);
}
.batch-note { margin: 0; }

/* —— 编辑、新建、批量授权 —— */
.editor {
  margin-top: 12px;
  padding-top: 14px;
  border-top: 1px solid var(--line-soft);
}
.sub, .tgtitle {
  font-size: var(--font-caption);
  font-weight: 600;
  color: var(--fg);
}
.sub { margin-bottom: 8px; }
.perms, .rolegrid, .toolgrid, .usergrid, .permgrid { display: grid; gap: 4px 14px; }
.perms { grid-template-columns: repeat(auto-fill, minmax(110px, 1fr)); margin-bottom: 14px; }
.rolegrid { grid-template-columns: repeat(auto-fill, minmax(130px, 1fr)); }
.toolgrid { grid-template-columns: repeat(auto-fill, minmax(160px, 1fr)); }
.usergrid { grid-template-columns: repeat(auto-fill, minmax(min(100%, 264px), 1fr)); column-gap: 32px; }
.permgrid { grid-template-columns: repeat(auto-fill, minmax(min(100%, 230px), 1fr)); gap: 8px 22px; }
.perm, .rolechk, .toolchk, .modeopt, .userchk {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 30px;
  min-width: 0;
  font-size: var(--font-caption);
  color: var(--fg);
  cursor: pointer;
}
.panel input:is([type='checkbox'], [type='radio']) { flex: none; width: 16px; height: 16px; margin: 0; }
.perm.locked {
  color: var(--fg-dim);
  cursor: default;
}
.fields {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-bottom: 16px;
}
.field {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  font-size: var(--font-caption);
  color: var(--fg);
}
.inp { flex: 1 1 200px; min-width: 0; }
.addform { display: flex; flex-direction: column; gap: 12px; padding: 16px; border-radius: var(--ui-radius); background: var(--tile-bg); }
.addform .inp { flex: none; }
.roles { padding-top: 4px; }
.editbtns { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; }
.save, .cancel {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  min-height: 36px;
  padding: 7px 18px;
  border: 0;
  border-radius: var(--button-radius);
  font-size: var(--font-control);
  cursor: pointer;
}
.save {
  order: 1; /* 确定在最右，取消在它左边 */
  background: var(--primary-fill);
  color: #fff;
  font-weight: 600;
}
.save:hover:not(:disabled) { background: var(--primary-hover); }
.save:disabled {
  cursor: default;
  opacity: 0.82; /* 等待态：略降透明但仍显主色（转圈+「创建中…」已表明在进行），不做成灰死态 */
}
.cancel {
  background: var(--chip-bg);
  color: var(--fg);
  font-weight: 500;
}
.cancel:hover:not(:disabled) { background: var(--chip-hover); }
.cancel:disabled {
  opacity: 0.5;
  cursor: default;
}
/* 建用户等待态·按钮内小转圈：让"点了就有反应"即时可见，第一时间打消"是不是卡死了"的疑虑。 */
.btn-spin {
  width: 13px;
  height: 13px;
  border: 2px solid rgba(255, 255, 255, 0.45);
  border-top-color: #fff;
  border-radius: 50%;
  animation: um-spin 0.7s linear infinite;
  flex-shrink: 0;
}
@keyframes um-spin {
  to {
    transform: rotate(360deg);
  }
}
/* 等待提醒行：告诉用户系统在为新用户配备角色、没卡死。 */
.creating-hint {
  display: flex;
  align-items: center;
  gap: 9px;
  font-size: var(--font-caption);
  line-height: 1.5;
  color: var(--fg-dim);
}
.creating-hint .pdot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--primary-fill);
  animation: um-breathe 1.6s ease-in-out infinite;
  flex-shrink: 0;
}
@keyframes um-breathe {
  0%, 100% { opacity: 1; }
  50% { opacity: .3; }
}

/* —— 批量授权：几段设置各占一张分组卡片 —— */
.batchform { display: flex; flex-direction: column; gap: 14px; }
.bf-head {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.bf-head strong {
  font-size: 15px;
  font-weight: 600;
  color: var(--fg);
}
.bf-sub, .hint2 {
  font-size: var(--font-caption);
  line-height: 1.6;
  color: var(--fg-dim);
}
.bf-sec {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 13px 16px;
  border-radius: var(--ui-radius);
  background: var(--tile-bg);
}
.bf-sectitle {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px 10px;
  flex-wrap: wrap;
  font-size: var(--font-caption);
  font-weight: 600;
  color: var(--fg);
}
.bf-quick {
  display: flex;
  flex-wrap: wrap;
  gap: 2px;
}
.bf-quick.right {
  justify-content: flex-end;
}
.q {
  min-height: 28px;
  padding: 3px 10px;
  border: 0;
  border-radius: var(--button-radius);
  background: transparent;
  color: var(--action-ink);
  font-size: var(--font-caption);
  font-weight: 500;
  cursor: pointer;
}
.q:hover { color: var(--fg); background: var(--chip-bg); }
.userchk {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  min-height: 36px;
}
.userchk .uname {
  font-size: var(--font-caption);
  font-weight: 500;
}
.userchk .badge.cust {
  grid-column: 2 / -1;
  justify-self: start;
}
.permrow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.plabel {
  min-width: 0;
  overflow-wrap: anywhere;
  font-size: var(--font-caption);
  color: var(--fg);
}
.triseg {
  flex: none;
  display: inline-flex;
  gap: 2px;
  padding: 2px;
  border-radius: 10px;
  background: var(--chip-bg);
}
.triseg button {
  min-height: 26px;
  padding: 3px 12px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--fg);
  font-size: var(--font-caption);
  cursor: pointer;
}
.triseg button.active {
  background: var(--segment-on);
  box-shadow: var(--segment-shadow);
  font-weight: 600;
}
/* 一次改很多人的权限，开和关用颜色分开，扫一眼就能核对。 */
.triseg button.active.on {
  color: #fff;
  background: var(--primary-fill);
}
.triseg button.active.off {
  color: #fff;
  background: var(--danger-fill);
}
.modeopts {
  display: flex;
  gap: 4px 18px;
  flex-wrap: wrap;
}
.customtools {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding-top: 12px;
  border-top: 1px solid var(--line-soft);
}
.toolgroup {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.tlabel {
  min-width: 0;
  overflow-wrap: anywhere;
}
.rb { flex-shrink: 0; }

/* —— 关联客户的预览 —— */
.linkplan { list-style: none; margin: 0 0 16px; padding: 0; border-radius: var(--ui-radius); background: var(--tile-bg); }
.linkrow { display: flex; flex-wrap: wrap; gap: 2px 12px; align-items: baseline; font-size: var(--font-caption); line-height: 1.6; padding: 9px 16px; }
.linkrow + .linkrow { border-top: 1px solid var(--line-soft); }
.lp-user { flex: 0 1 130px; min-width: 0; overflow-wrap: anywhere; font-weight: 600; }
.lp-act { flex: 1 1 200px; min-width: 0; overflow-wrap: anywhere; color: var(--fg-dim); }
/* 要人工处理的标橙，会新建档案的标蓝。 */
.linkrow.ambiguous .lp-act { color: var(--warn); }
.linkrow.none .lp-act { color: var(--action-ink); }

@media (max-width: 650px) {
  .toolbar .add, .batch-btn { padding-inline: 13px; }
  .row { flex-wrap: wrap; gap: 8px; }
  .panel .list .item { padding-inline: 13px; }
  .ops { margin-left: 0; justify-content: flex-start; flex-wrap: wrap; }
  .ops.confirming, .extra-actions { justify-content: flex-start; }
}
@media (hover: none), (max-width: 650px) {
  .op, .q, .batch-btn, .toolbar .add, .save, .cancel { min-height: 40px; }
  .triseg button { min-height: 40px; }
  .perm, .rolechk, .toolchk, .modeopt, .userchk, .field { min-height: 40px; }
}
</style>
