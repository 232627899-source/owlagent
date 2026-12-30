<script setup lang="ts">
import { ui as uiText } from '../i18n/ui';
import ModelInUse from './models/ModelInUse.vue';
import { useAuthStore } from '../stores/auth';
import { ICONS } from '../utils/icons';
import { useModelUpdates } from './chat/useModelUpdates';
import { useModelPreferences } from './chat/useModelPreferences';
import { modelKey } from './chat/modelCatalog';
import { indexModels, purposeLabels, type CommitChange, type Inventory, type Mode, type ModelRow, type Purpose } from '../utils/modelFilter';
import ModelLibrary from './models/ModelLibrary.vue';
import ProviderList from './models/ProviderList.vue';
import AppendModels from './models/AppendModels.vue';
import { serviceHost } from '../utils/deviceAccess';
import { ref, computed, onMounted, onBeforeUnmount, watch } from 'vue';
import { useMediaCfg, isSelectParam, isBoolParam, isNumberParam, configurableParams, defaultHint } from '../utils/mediacfg'; // 媒体参数配置族（2026-08-25 状态下沉）
import { useVecStatus } from '../utils/vecstatus'; // 向量分页嵌入源状态族（T117 状态下沉：三态判读纯函数 + 轮询状态机）
import { apiGet, apiPost } from '../api/client';
import { resolveTranslationDefault } from '../utils/modelkinds';
import { roleIsLive } from '../utils/modelroles'; // 指定还有效吗（悬空＝正在自动回落·2026-09-25 自检 F-01）
import ModelConfigForm from './ModelConfigForm.vue';
import ExpertPanel from './ExpertPanel.vue';
import { pairedChatModelForImage, imageChipActive } from '../utils/modelPairing';
import { getMediaCapabilities } from '../api/media';

defineEmits<{ (e: 'close'): void }>();

interface PublicProvider {
  id: string;
  type: string;
  name: string;
  baseURL: string;
  hasKey: boolean;
  /** T112 单次最大输出（token）：没配就没有这个键（＝按模型自己的上限）。 */
  maxOutputTokens?: number;
  models: string[];
}
/** 用途选择用：自有 + 他人共享进来的统一视图（共享的带 shared 标记与来源名，只读不可删/改）。 */
interface UiProvider extends PublicProvider {
  shared?: boolean;
  from?: string;
}
/** 模型用途分配（选中即用）：生图/编程/视频/语音/音乐/向量→{providerId,model}。语音、音乐同归「声音」大类；
 *  向量(embedding)不指派＝内置本地 bge-small-zh，指派＝知识库检索用所选云端嵌入模型（用户 2026-07-03 可切换）。 */
type RoleKey = 'image' | 'coding' | 'video' | 'threed' | 'voice' | 'asr' | 'music' | 'embedding' | 'translate';
interface RoleAssignment {
  providerId: string;
  model: string;
}

const providers = ref<PublicProvider[]>([]);
/** ★T143 本人相关的系统告警（密钥失效 key:<user>/<providerId>、嵌入模型用不了 embed:<user>…）：
 *  给对应服务商行亮红徽章；问题恢复后后端 clear 掉，下次拉取自然消失。 */
const issues = ref<Array<{ key: string; level: string; text: string; at: number }>>([]);
function issuesFor(providerId: string): Array<{ key: string; level: string; text: string; at: number }> {
  return issues.value.filter((g) => g.key.endsWith('/' + providerId));
}
/** 哪几家服务商有告警。明细在「服务商管理」里，分类栏上也要标出来，不然打开面板看不出哪里坏了。 */
const troubledProviders = computed(() => allProviders.value.filter((p) => issuesFor(p.id).length).length);

const sharedWithMe = ref<Array<{ from: string; label: string; providers: PublicProvider[] }>>([]);

const inventory = ref<Inventory>();
const activeRoleId = ref('');
const { prefs, setStars, remember, remap } = useModelPreferences(activeRoleId);
const stars = computed(() => new Set(prefs.value.stars));
const writing = ref(false);
const formBusy = ref(false);
const busy = computed(() => writing.value || selecting.value || shareBusy.value || formBusy.value || mediaSaveState.value === 'saving');
const filterProvider = ref('');
const appendTo = ref('');
function guard() {
  if (inventory.value) {
    const { workspace, revision } = inventory.value;
    return { workspace, revision };
  }
}

const blockedChat = ref<import('./chat/useModelPicker').BlockedChatChoice>();
const defaultProvider = ref('');
const defaultModel = ref('');
const roles = ref<Partial<Record<RoleKey, RoleAssignment>>>({});

const harness = ref<{ doubaoSearch?: boolean; proDataset?: boolean }>({});
const adding = ref(false);
const loading = ref(true);
const loadError = ref('');
const selectionError = ref('');
const selecting = ref(false);
const auth = useAuthStore();
const epoch = auth.identityEpoch;
const token = auth.token;
const sameAccount = () => auth.identityEpoch === epoch && auth.token === token;
const library = ref<InstanceType<typeof ModelLibrary>>();
const syncPending = ref(false);
const notifyModelChange = useModelUpdates(() => sameAccount() ? inventory.value?.workspace : undefined, kind => {
  if (kind !== 'reasoning') syncPending.value = true;
});
let loadVersion = 0;

const asrLocalReady = ref<boolean | null>(null);
async function probeAsrLocal() {
  try {
    const caps = await getMediaCapabilities();
    asrLocalReady.value = !!caps.canTranscribe;
  } catch {
    asrLocalReady.value = false; // 探不到就当没有，宁可少给一个选项也不假装能用
  }
}

const ttsLocalReady = ref<boolean | null>(null);
async function probeTtsLocal() {
  try {
    const st = await apiGet<{ modelLoaded?: boolean; startable?: boolean }>('/api/chat/tts/local/status');
    ttsLocalReady.value = !!(st?.modelLoaded || st?.startable);
  } catch {
    ttsLocalReady.value = false; // 探不到就当没有
  }
}

interface CodingProbe { index: number; family: string; label: string; type: string; model: string; ok: boolean; ms: number; reply?: string; error?: string; toolUse?: boolean }
interface CodingPreflightReport { configured: boolean; total: number; okCount: number; results: CodingProbe[] }
const codingTesting = ref(false);
const codingReport = ref<CodingPreflightReport | null>(null);
const codingSummary = ref('');
async function runCodingPreflight() {
  if (codingTesting.value) return;
  codingTesting.value = true;
  codingReport.value = null;
  codingSummary.value = '';
  try {
    const r = await apiPost<{ report: CodingPreflightReport; summary: string }>('/api/models/coding/preflight', {});
    if (r) {
      codingReport.value = r.report;
      codingSummary.value = r.summary;
    } else {
      codingSummary.value = uiText('检测请求没成功，请稍后重试。');
    }
  } catch {
    codingSummary.value = uiText('检测请求没成功，请稍后重试。');
  } finally {
    codingTesting.value = false;
  }
}

const saveErr = ref('');
let saveErrTimer: ReturnType<typeof setTimeout> | null = null;
function flashSaveErr(scope: string) {
  saveErr.value = scope;
  if (saveErrTimer) clearTimeout(saveErrTimer);
  saveErrTimer = setTimeout(() => {
    if (saveErr.value === scope) saveErr.value = '';
  }, 4000);
}

async function reload(show = true, background = false) {
  const previous = inventory.value?.revision;
  const version = ++loadVersion;
  loadError.value = '';
  if (show) loading.value = true;
  try {
    const r = await apiGet<{
      inventory?: Inventory; activeRoleId?: string;
      providers: PublicProvider[];
      defaultProvider?: string;
      blockedChat?: typeof blockedChat.value;
      defaultModel?: string;
      roles?: Partial<Record<RoleKey, RoleAssignment>>;
      harness?: { doubaoSearch?: boolean; proDataset?: boolean };
      sharedWithMe?: Array<{ from: string; label: string; providers: PublicProvider[] }>;
      issues?: Array<{ key: string; level: string; text: string; at: number }>;
    }>('/api/models/providers');
    if (version !== loadVersion || !sameAccount()) return;
    if (background && (syncBlocked.value || previous !== inventory.value?.revision)) {
      syncPending.value = true;
      return;
    }
    if (!Array.isArray(r?.providers)) throw new Error(uiText('模型列表格式异常'));
    if (inventory.value && r.inventory?.workspace !== inventory.value.workspace) {
      loadError.value = uiText('当前角色已切换，请重新打开模型配置。');
      return;
    }
    inventory.value = r.inventory;
    activeRoleId.value = r.activeRoleId || '';
    providers.value = r.providers;
    issues.value = r.issues || []; // T143：本人相关的系统告警（密钥失效/嵌入模型用不了…），恢复后自动消失
    sharedWithMe.value = r.sharedWithMe || [];
    blockedChat.value = r.blockedChat;
    defaultProvider.value = r.defaultProvider || '';
    defaultModel.value = r.defaultModel || '';
    roles.value = r.roles || {};
    harness.value = r.harness || {};
    if (!allProviders.value.some(p => p.id === filterProvider.value)) filterProvider.value = '';
  } catch (e) {
    if (version !== loadVersion) return;
    if (background) selectionError.value = uiText('其他页面已更改模型，暂时无法同步。请重新打开模型配置核对。');
    else loadError.value = (e as Error).message || uiText('暂时无法读取模型列表');
  } finally {
    if (version === loadVersion) loading.value = false;
  }
}
onMounted(() => { void reload(); });

async function saveSelection(write: () => Promise<void>) {
  if (busy.value || !sameAccount()) return false;
  selecting.value = true;
  selectionError.value = '';
  try {
    await write();
    return sameAccount();
  } catch (e) {
    selectionError.value = uiText('未保存。') + ((e as Error).message || uiText('请稍后重试。'));
    if ((e as { status?: number }).status === 409) {
      notifyModelChange();
      await reload();
    }
    return false;
  } finally {
    selecting.value = false;
  }
}
function setDefault(providerId: string, model: string) {
  return saveSelection(async () => {
    const r = await apiPost<{ ok: boolean; inventory?: Inventory }>('/api/models/default', { providerId, model, inventory: guard() });
    if (r?.ok !== true) throw new Error(uiText('未能确认对话模型，请重试。'));
    if (!sameAccount()) return;
    if (r.inventory) inventory.value = r.inventory;
    remember(modelKey(providerId, model));
    blockedChat.value = undefined;
    defaultProvider.value = providerId;
    defaultModel.value = model;
    notifyModelChange('chat');
  });
}
function setRole(role: RoleKey, providerId: string | null, model: string | null) {
  return saveSelection(async () => {
    const r = await apiPost<{ ok: boolean; inventory?: Inventory; roles?: Partial<Record<RoleKey, RoleAssignment>> }>(
      '/api/models/roles', { role, providerId, model, inventory: guard() },
    );
    if (r?.ok !== true || !r.roles) throw new Error(uiText('未能确认模型用途，请重试。'));
    if (!sameAccount()) return;
    if (r.inventory) inventory.value = r.inventory;
    roles.value = r.roles;
    notifyModelChange('roles');
  });
}

async function setHarnessTool(tool: 'doubaoSearch' | 'proDataset', on: boolean) {
  if (busy.value || !sameAccount()) return;
  writing.value = true;
  const prev = { ...harness.value };
  harness.value = { ...harness.value, [tool]: on }; // 乐观更新，点了立刻亮
  const r = await apiPost<{ ok: boolean; harness?: { doubaoSearch?: boolean; proDataset?: boolean } }>(
    '/api/models/harness',
    { tool, on, workspace: inventory.value?.workspace },
  ).catch(() => null);
  writing.value = false;
  if (!r?.ok) {
    harness.value = prev; // 没存上就退回原样
    flashSaveErr('harness');
  } else {
    if (r.harness) harness.value = r.harness; // 以后端权威结果为准
    if (saveErr.value === 'harness') saveErr.value = '';
  }
}

const commit: CommitChange = async action => {
  const expected = guard();
  if (busy.value || !sameAccount() || !expected) throw new Error(uiText('请重新打开模型配置后再操作。'));
  writing.value = true;
  selectionError.value = '';
  try {
    const r = await apiPost<{ ok: boolean; changed: number }>('/api/models/inventory', { ...action, ...expected });
    if (!r?.ok || !Number.isInteger(r.changed)) throw new Error(uiText('未能确认修改结果，请刷新后核对。'));
    if (!sameAccount()) return r.changed;
    const moves = new Map<string, string | null>();
    if (action.action === 'rename') {
      moves.set(modelKey(action.providerId, action.model), modelKey(action.providerId, action.next));
    } else if (action.action === 'remove') {
      for (const group of action.groups) for (const id of group.models) moves.set(modelKey(group.providerId, id), null);
    } else if (action.action === 'delete-provider') {
      for (const row of rows.value) if (row.group.id === action.providerId) moves.set(row.key, null);
    }
    if (moves.size) remap(moves);
    notifyModelChange();
    await reload(false);
    return r.changed;
  } catch (e) {
    if ((e as { status?: number }).status === 409 && sameAccount()) {
      selectionError.value = (e as Error).message || uiText('清单已更新，请重新选择。');
      adding.value = false;
      notifyModelChange();
      if (action.action === 'rename') syncPending.value = true;
      else await reload();
    }
    throw e;
  } finally {
    writing.value = false;
  }
};

function onSaved(warning = '') {
  adding.value = false;
  selectionError.value = warning;
  notifyModelChange();
  void reload();
}

function addModel(id = '') {
  appendTo.value = id;
  adding.value = true;
}
function viewProvider(id: string) {
  filterProvider.value = id;
  section.value = 'all';
  adding.value = false;
}

type TabKey = 'chat' | 'coding' | 'translate' | 'embedding' | 'image' | 'video' | 'voice';
const TABS: { key: TabKey; label: string; hint: string }[] = [
  { key: 'chat', label: '对话', hint: '选择日常对话使用的模型。' },
  { key: 'coding', label: '编程', hint: '未指定编程模型时，使用对话模型。' },
  { key: 'translate', label: '翻译', hint: '用于实时翻译。未指定时自动查找轻量文本模型。' },
  { key: 'embedding', label: '搜索', hint: '向量模型用于检索知识库、匹配技能和召回记忆。搜索引擎和数据集需另行配置。' },
  { key: 'image', label: '生图与三维', hint: '分别选择平面图和三维模型的生成服务。' },
  { key: 'video', label: '视频', hint: '选择用于文字生成视频或图片生成视频的模型。' },
  { key: 'voice', label: '语音与音乐', hint: '分别设置朗读、语音输入和音乐生成。' },
];
type Section = 'all' | 'used' | 'stars' | 'providers' | TabKey;
const section = ref<Section>('all');
function navigate(key: Section) {
  if (key === section.value) return;
  filterProvider.value = '';
  section.value = key;
}
const mobileSection = computed({ get: () => section.value, set: navigate });
const activeTab = computed<TabKey>(() => TABS.find(t => t.key === section.value)?.key ?? 'chat');
const categoryIcons: Record<TabKey, string> = {
  chat: ICONS.chat, translate: ICONS.translate, embedding: ICONS.search, image: ICONS.image, video: ICONS.video, voice: ICONS.audio,
  coding: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m7 7-5 5 5 5m10-10 5 5-5 5M14 4l-4 16"/></svg>',
};
const currentTab = computed(() => TABS.find((t) => t.key === activeTab.value)!);

const soundSub = ref<'voice' | 'asr' | 'music'>('voice');
const SOUND_SUBS: { key: 'voice' | 'asr' | 'music'; label: string }[] = [
  { key: 'voice', get label() { return uiText('语音合成'); } },
  { key: 'asr', get label() { return uiText('语音识别'); } },
  { key: 'music', get label() { return uiText('音乐生成'); } },
];

const imageSub = ref<'image' | 'threed'>('image');
const IMAGE_SUBS: { key: 'image' | 'threed'; label: string }[] = [
  { key: 'image', get label() { return uiText('生图'); } },
  { key: 'threed', get label() { return uiText('三维'); } },
];
/** 当前真正生效的用途类别：声音标签下取小类(语音/识别/音乐)，生图标签下取小类(平面图/3D图)，其余标签即标签本身。 */
const effectiveCat = computed<TabKey | 'asr' | 'music' | 'threed'>(() =>
  activeTab.value === 'voice'
    ? soundSub.value
    : activeTab.value === 'image'
      ? imageSub.value
      : activeTab.value,
);
/** 当前类别的中文名（用于「添加X模型」按钮与提示）。 */
const effectiveLabel = computed(() => {
  if (activeTab.value === 'voice')
    return soundSub.value === 'music' ? uiText('音乐生成') : soundSub.value === 'asr' ? uiText('语音识别') : uiText('语音合成');
  if (activeTab.value === 'image') return imageSub.value === 'threed' ? '3D' : uiText('生图');

  if (activeTab.value === 'embedding') return uiText('向量');
  return uiText(currentTab.value.label);
});

const searchSub = ref<'embedding' | 'engine' | 'dataset'>('embedding');
const SEARCH_SUBS: { key: 'embedding' | 'engine' | 'dataset'; label: string }[] = [
  { key: 'embedding', get label() { return uiText('向量大模型'); } },
  { key: 'engine', get label() { return uiText('搜索引擎'); } },
  { key: 'dataset', get label() { return uiText('数据集'); } },
];
const subChoices = computed(() => {
  if (activeTab.value === 'embedding') {
    return SEARCH_SUBS.map(({ label, key }) => ({
      label, key, selected: key === searchSub.value, choose: () => { searchSub.value = key; },
      missing: key === 'embedding' && !!roles.value.embedding && !roleLive('embedding'),
    }));
  }
  const choices = activeTab.value === 'image' ? IMAGE_SUBS : activeTab.value === 'voice' ? SOUND_SUBS : [];
  return choices.map(({ label, key }) => ({
    label, key, selected: key === effectiveCat.value,
    choose: () => {
      if (key === 'image' || key === 'threed') imageSub.value = key;
      else soundSub.value = key;
    },
    missing: !!roles.value[key] && !roleLive(key),
  }));
});
/** 是否停在「搜索」标签的工具小类（搜索引擎/数据集）——是则整块模型列表机器都不显示，只显示开关卡。 */
const isSearchTool = computed(() => activeTab.value === 'embedding' && searchSub.value !== 'embedding');
/** 已配好的火山方舟套餐服务商（有密钥 + Base URL 命中套餐地址 /api/plan/…）。开关真正生效的前提，没有则如实提示先配密钥。 */
const planProvider = computed(() =>
  providers.value.find((p) => p.hasKey && /\/api\/plan\b/.test(p.baseURL || '')),
);
/** 「搜索」小类是否处于已启用/已配置状态（用于小类按钮上的圆点）：向量看有没有指派云端、搜索引擎/数据集看开关。 */
const allProviders = computed<UiProvider[]>(() => {
  const seen = new Set<string>();
  const out: UiProvider[] = [];
  for (const p of providers.value) {
    seen.add(p.id);
    out.push({ ...p, shared: false });
  }
  for (const s of sharedWithMe.value) {
    for (const p of s.providers) {
      if (seen.has(p.id)) continue; // 自有优先：同 id 不重复列
      seen.add(p.id);
      out.push({ ...p, shared: true, from: s.label });
    }
  }
  return out;
});

const mode = computed<Mode>(() => {
  const key = section.value;
  return key === 'all' || key === 'used' || key === 'stars' ? key : effectiveCat.value;
});
const rows = computed(() => indexModels(allProviders.value, {
  ...roles.value,
  chat: defaultProvider.value ? { providerId: defaultProvider.value, model: defaultModel.value } : undefined,
}, inventory.value));
const sections = computed(() => [
  { key: 'all', label: uiText('全部模型'), count: rows.value.length, icon: ICONS.models },
  { key: 'used', label: uiText('已分配'), count: rows.value.filter(r => r.uses.length).length,
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="3" width="7" height="7" rx="2"/><rect x="14.5" y="14" width="7" height="7" rx="2"/><path d="M9.5 6.5H16a2 2 0 0 1 2 2V14M6 10v5.5a2 2 0 0 0 2 2h6.5"/></svg>' },
  { key: 'stars', label: uiText('我的收藏'), count: rows.value.filter(r => stars.value.has(r.key)).length,
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="m12 3 2.8 5.7 6.3.9-4.55 4.44 1.08 6.26L12 17.33l-5.63 2.97 1.08-6.26L2.9 9.6l6.3-.9Z"/></svg>' },
] as const);
watch(effectiveCat, kind => {
  if (kind === 'voice' && ttsLocalReady.value === null) void probeTtsLocal();
  if (kind === 'asr' && asrLocalReady.value === null) void probeAsrLocal();
});
const roleLive = (k: RoleKey): boolean => {
  const r = roles.value[k];
  if (!r || !roleIsLive(r, providers.value, sharedWithMe.value)) return false;
  if (r.providerId === 'local') return k === 'voice';
  return rows.value.some(row => row.group.id === r.providerId && row.model === r.model && !row.issue && row.purposes.includes(k));
};
const autoTranslate = computed(() => resolveTranslationDefault({ providers: allProviders.value, roles: roles.value }));
const blockedRole = computed(() => {
  const value = danglingRole.value;
  return value && rows.value.find(r => r.group.id === value.providerId && r.model === value.model)?.issue;
});
const TAB_ROLES: Partial<Record<TabKey, RoleKey[]>> = {
  voice: ['voice', 'asr', 'music'], image: ['image', 'threed'], coding: ['coding'], translate: ['translate'], video: ['video'], embedding: ['embedding'],
};
const tabDangling = (key: TabKey) => key === 'chat' ? !!blockedChat.value : TAB_ROLES[key]?.some(k => !!roles.value[k] && !roleLive(k));
const missingRoles = computed(() => (Object.keys(roles.value) as RoleKey[]).filter(k => roles.value[k] && !roleLive(k)));
function repairRole(key: RoleKey) {
  const tab = TABS.find(t => TAB_ROLES[t.key]?.includes(key));
  if (!tab) return;
  if (key === 'image' || key === 'threed') imageSub.value = key;
  if (key === 'voice' || key === 'asr' || key === 'music') soundSub.value = key;
  if (key === 'embedding') searchSub.value = key;
  navigate(tab.key);
}
const danglingRole = computed(() => {
  const key = effectiveCat.value;
  return key !== 'chat' && !roleLive(key) ? roles.value[key] : undefined;
});

const { vecChunks, vecDoneFlash, vecRebuildBusy, vecFailed, vecHealthText, pollVecStatus, startVecPolling, stopVecPolling } = useVecStatus();
watch(activeTab, (t) => {
  if (t === 'embedding') startVecPolling();
  else stopVecPolling();
});
onBeforeUnmount(() => {
  stopVecPolling();

  if (saveErrTimer) clearTimeout(saveErrTimer);
  if (shareOkTimer) clearTimeout(shareOkTimer);
});
/** 「内置本地」卡点击：有云端指派就清掉（回本地），本就本地则无事。 */
async function pickLocalEmbedding() {
  if (!roles.value.embedding) return;
  if (await setRole('embedding', null, null)) void pollVecStatus();
}
/** 语音识别「本机免费识别」卡点击：清掉云端指派＝麦克风改用本机 SenseVoice（和向量切回本地同一条路）。本就本地则无事。 */
async function pickLocalAsr() {
  if (!roles.value.asr) return;
  await setRole('asr', null, null);
}
/** 语音合成「本地语音合成」卡点击（用户 2026-07-08）：钉到「本地」哨兵＝朗读改用本机 Kokoro；
 *  已是本地则再点即取消（回到未指定：朗读退回浏览器嗓音兜底）。与云端语音模型的点选/取消同一手感。
 *  注意：语音的缺省兜底是浏览器嗓音、不是本地，故这里用显式哨兵钉本地，而非像 asr/向量那样"清空即本地"。 */
async function pickLocalVoice() {
  if (roles.value.voice?.providerId === 'local') await setRole('voice', null, null);
  else await setRole('voice', 'local', '本地语音合成');
}
function isActive(providerId: string, model: string, t: Purpose): boolean {
  if (t === 'chat') return defaultProvider.value === providerId && defaultModel.value === model;
  const r = roles.value[t];
  if (t === 'image') return imageChipActive(providerId, model, r);
  return r?.providerId === providerId && r?.model === model;
}
const {
  mediaSchema, mediaSchemaLoading, mediaSchemaError, mediaParamVals, mediaSaveState,
  activeMediaModelFor, isMediaCfgOpen, loadMediaSchema, openMediaCfg, saveMediaCfg, clearMediaCfg,
} = useMediaCfg({
  effectiveCat, roles, expected: guard,
  refreshed: info => {
    if (!sameAccount()) return;
    inventory.value = info;
    notifyModelChange('roles');
  },
  conflict: e => { selectionError.value = e.message; void reload(); },
});

async function pick(row: ModelRow, t: Purpose) {
  const { model, group: { id: providerId } } = row;
  if (t === 'chat') return setDefault(providerId, model);
  const cur = roles.value[t];
  const same = cur?.providerId === providerId && cur?.model === model;
  if (!await setRole(t, same ? null : providerId, same ? null : model)) return false;
  if (t === 'embedding') void pollVecStatus();

  if (t === 'image' && model === 'gpt-image-2' && !same && !defaultProvider.value && !blockedChat.value) {
    const prov = allProviders.value.find((p) => p.id === providerId);
    const chatModel = prov ? pairedChatModelForImage(prov.models) : undefined;
    if (chatModel) void setDefault(providerId, chatModel);
  }
  return true;
}
interface ShareTargets {
  myRoles: Array<{ key: string; label: string; shared: boolean }>;
  otherUsers: Array<{ username: string; shared: boolean }>;
  /** 当前共享的是哪几个服务商 id（回显「共享哪几个模型」勾选态；还没共享时＝全部自有＝默认全选）。 */
  sharedProviderIds: string[];
}
const showShare = ref(false);

const showExpert = ref(false);
const shareBusy = ref(false);
const shareErr = ref('');

const shareOk = ref('');
let shareOkTimer: ReturnType<typeof setTimeout> | null = null;
const shareTargets = ref<ShareTargets | null>(null);

const selRoleKeys = ref<string[]>([]);
const selUserNames = ref<string[]>([]);

const selProviderIds = ref<string[]>([]);
async function loadShareTargets() {
  try {
    const t = await apiGet<ShareTargets>('/api/models/share/targets');
    shareTargets.value = t;

    selRoleKeys.value = t.myRoles.filter((r) => r.shared).map((r) => r.key);
    selUserNames.value = t.otherUsers.filter((u) => u.shared).map((u) => u.username);
    selProviderIds.value = Array.isArray(t.sharedProviderIds) ? [...t.sharedProviderIds] : [];
  } catch {
    shareTargets.value = { myRoles: [], otherUsers: [], sharedProviderIds: [] };
    selRoleKeys.value = [];
    selUserNames.value = [];
    selProviderIds.value = [];
    shareErr.value = uiText('加载共享对象失败，请重试');
  }
}
function openShare() {
  showShare.value = true;
  shareErr.value = '';
  shareOk.value = '';
  shareTargets.value = null;
  selRoleKeys.value = [];
  selUserNames.value = [];
  selProviderIds.value = [];
  void loadShareTargets();
}

function toggleRole(key: string) {
  selRoleKeys.value = selRoleKeys.value.includes(key)
    ? selRoleKeys.value.filter((k) => k !== key)
    : [...selRoleKeys.value, key];
}
function toggleUser(username: string) {
  selUserNames.value = selUserNames.value.includes(username)
    ? selUserNames.value.filter((u) => u !== username)
    : [...selUserNames.value, username];
}

const shareProviderList = computed(() =>
  providers.value.map((p) => ({ id: p.id, label: p.name, count: p.models.length })),
);
function toggleProvider(id: string) {
  selProviderIds.value = selProviderIds.value.includes(id)
    ? selProviderIds.value.filter((x) => x !== id)
    : [...selProviderIds.value, id];
}
const allProvidersSel = computed(
  () => !!providers.value.length && providers.value.every((p) => selProviderIds.value.includes(p.id)),
);
function toggleAllProviders() {
  selProviderIds.value = allProvidersSel.value ? [] : providers.value.map((p) => p.id);
}

const allRolesSel = computed(
  () => !!shareTargets.value?.myRoles.length && shareTargets.value.myRoles.every((r) => selRoleKeys.value.includes(r.key)),
);
const allUsersSel = computed(
  () => !!shareTargets.value?.otherUsers.length && shareTargets.value.otherUsers.every((u) => selUserNames.value.includes(u.username)),
);
function toggleAllRoles() {
  if (!shareTargets.value) return;
  selRoleKeys.value = allRolesSel.value ? [] : shareTargets.value.myRoles.map((r) => r.key);
}
function toggleAllUsers() {
  if (!shareTargets.value) return;
  selUserNames.value = allUsersSel.value ? [] : shareTargets.value.otherUsers.map((u) => u.username);
}

const shareDiff = computed(() => {
  const t = shareTargets.value;
  const empty = { addRoles: [] as string[], delRoles: [] as string[], addUsers: [] as string[], delUsers: [] as string[], providersChanged: false, dirty: false, selCount: 0, provCount: 0 };
  if (!t) return empty;
  const sharedRoles = new Set(t.myRoles.filter((r) => r.shared).map((r) => r.key));
  const sharedUsers = new Set(t.otherUsers.filter((u) => u.shared).map((u) => u.username));
  const selR = new Set(selRoleKeys.value);
  const selU = new Set(selUserNames.value);
  const addRoles = [...selR].filter((k) => !sharedRoles.has(k));
  const delRoles = [...sharedRoles].filter((k) => !selR.has(k));
  const addUsers = [...selU].filter((u) => !sharedUsers.has(u));
  const delUsers = [...sharedUsers].filter((u) => !selU.has(u));

  const sharedProv = new Set(t.sharedProviderIds || []);
  const selP = new Set(selProviderIds.value);
  const providersChanged = sharedProv.size !== selP.size || [...selP].some((id) => !sharedProv.has(id));

  const hasProv = selP.size > 0;
  const wantTarget = selR.size + selU.size > 0;
  const upsertNeeded = wantTarget && hasProv && (addRoles.length > 0 || addUsers.length > 0 || providersChanged);
  const revokeNeeded = delRoles.length > 0 || delUsers.length > 0;
  return {
    addRoles,
    delRoles,
    addUsers,
    delUsers,
    providersChanged,
    dirty: upsertNeeded || revokeNeeded,
    selCount: selR.size + selU.size,
    provCount: selP.size,
  };
});

async function applyShare() {
  const d = shareDiff.value;
  if (shareBusy.value || !d.dirty) return;
  shareBusy.value = true;
  shareErr.value = '';
  shareOk.value = '';
  if (shareOkTimer) { clearTimeout(shareOkTimer); shareOkTimer = null; }
  try {
    const upsertRoles = d.providersChanged ? selRoleKeys.value : d.addRoles;
    const upsertUsers = d.providersChanged ? selUserNames.value : d.addUsers;
    if ((upsertRoles.length || upsertUsers.length) && selProviderIds.value.length) {
      await apiPost('/api/models/share', {
        workspace: inventory.value?.workspace,
        roleKeys: upsertRoles,
        usernames: upsertUsers,
        providerIds: selProviderIds.value,
      });
    }
    if (d.delRoles.length || d.delUsers.length) {
      await apiPost('/api/models/share/revoke', { workspace: inventory.value?.workspace, roleKeys: d.delRoles, usernames: d.delUsers });
    }
    await loadShareTargets();
    notifyModelChange('roles');
    await reload(false);
    if (shareErr.value) return;
    const provN = selProviderIds.value.length;
    const tgtN = selRoleKeys.value.length + selUserNames.value.length;
    shareOk.value = tgtN > 0
      ? (uiText('已将') + ' ') + provN + (' ' + uiText('家服务商共享给') + ' ') + tgtN + (' ' + uiText('个对象'))
      : uiText('已保存 · 已收回全部共享');
    shareOkTimer = setTimeout(() => { shareOk.value = ''; }, 5000);
  } catch (e) {
    await reload(false);
    shareErr.value = (e as Error).message || uiText('操作失败，请重试');
  } finally {
    shareBusy.value = false;
  }
}

// 只有浏览列表时才静默更新。编辑中的 ID、参数和待确认的移除清单仍绑定用户开始操作时的版本。
const syncBlocked = computed(() => busy.value || loading.value || adding.value || showShare.value ||
  showExpert.value || section.value === 'providers' || !!library.value?.hasDraft);
watch([syncPending, syncBlocked], ([pending, blocked]) => {
  if (pending && !blocked && sameAccount()) {
    syncPending.value = false;
    void reload(false, true);
  }
});
</script>

<template>
  <div class="overlay" v-backdrop-close="() => { if (!busy) $emit('close'); }">
    <div data-sheet="model-manager" class="panel model-ui" role="dialog" aria-modal="true" aria-label="模型配置">
      <header class="ph">
        <div class="head-title">
          <span class="purpose" aria-hidden="true" v-html="ICONS.models"></span>
          <strong>{{ adding ? '添加模型' : '模型配置' }}</strong>
        </div>
        <template v-if="!adding && !loading && !loadError">
          <button v-if="providers.length" class="head-btn share-open" type="button" :disabled="busy" aria-label="共享模型" title="共享模型" @click="openShare">
            <span class="purpose" aria-hidden="true" v-html="ICONS.users"></span><span class="head-label">共享模型</span>
          </button>
          <button class="head-btn share-open" type="button" :disabled="busy" aria-label="专家模式" title="专家模式" @click="showExpert = true">
            <span class="purpose" aria-hidden="true" v-html="ICONS.expert"></span><span class="head-label">专家模式</span>
          </button>
          <button class="head-btn add" type="button" :disabled="busy" @click="addModel()" aria-label="添加模型">
            <span class="purpose" aria-hidden="true" v-html="ICONS.new"></span>添加<span class="long">模型</span>
          </button>
        </template>
        <button v-if="adding" class="head-btn back-link" type="button" :disabled="busy" @click="adding = false">← 返回列表</button>
        <button v-if="!adding" class="x" type="button" @click="$emit('close')" aria-label="关闭" :disabled="busy" v-html="ICONS.close"></button>
      </header>
      <div v-if="loading" class="empty" role="status">加载中…</div>
      <div v-else-if="loadError" class="empty" role="alert">
        <p>{{ loadError }}</p>
        <button class="model-retry" type="button" @click="reload()">重新加载</button>
      </div>
      <template v-else>
        <div v-show="!adding" class="catalog-body">
          <nav class="purpose-nav" aria-label="模型分类">
            <button v-for="g in sections" :key="g.key" type="button" :aria-pressed="section === g.key"
              :data-section="g.key" :disabled="busy" @click="navigate(g.key)">
              <span class="purpose" aria-hidden="true" v-html="g.icon"></span>{{ g.label }}<small>{{ g.count }}</small>
            </button>
            <h3>按功能设置</h3>
            <button v-for="t in TABS" :key="t.key" class="mtab" type="button" :disabled="busy" :title="$ui(t.hint)"
              :class="{ on: section === t.key }" :aria-pressed="section === t.key" @click="navigate(t.key)" :data-section="t.key">
              <span class="purpose" aria-hidden="true" v-html="categoryIcons[t.key]"></span>{{ $ui(t.label) }}
              <span v-if="tabDangling(t.key)" class="tab-dot warn" role="img" aria-label="需重新选择" title="模型已不可用，请重新选择">!</span>
            </button>
            <div class="rule"></div>
            <button type="button" :disabled="busy" :aria-pressed="section === 'providers'" data-section="providers" @click="navigate('providers')">
              <span class="purpose" aria-hidden="true" v-html="ICONS.gear"></span>服务商管理<span v-if="troubledProviders" class="tab-dot warn" role="img" data-testid="model-issue-dot"
                :aria-label="troubledProviders + ' 家服务商需要处理'" :title="troubledProviders + ' 家服务商需要处理，点开看原因'">!</span><small>{{ allProviders.length }}</small>
            </button>
          </nav>
          <div class="content">
            <div class="switches">
              <select v-model="mobileSection" aria-label="模型分类" :disabled="busy">
                <option v-for="g in sections" :key="g.key" :value="g.key">{{ g.label }} · {{ g.count }}</option>
                <optgroup label="按功能设置">
                  <option v-for="t in TABS" :key="t.key" :value="t.key">{{ $ui(t.label) }}{{ tabDangling(t.key) ? ' · 需重选' : '' }}</option>
                </optgroup>
                <option value="providers">服务商管理 · {{ allProviders.length }}{{ troubledProviders ? ' · 需处理' : '' }}</option>
              </select>
          <div v-if="subChoices.length" class="sound-subs" role="group" :aria-label="$ui('{0}类别', [$ui(currentTab.label)])">
            <button v-for="s in subChoices" :key="s.key" class="sound-sub" type="button"
              :class="{ on: s.selected }" :aria-pressed="s.selected" :disabled="busy" @click="filterProvider = ''; s.choose()">
              {{ s.label }}<span v-if="s.missing" class="tab-dot warn" role="img" aria-label="需重新选择" title="模型已不可用，请重新选择">!</span>
            </button>
          </div>

            </div>
          <div v-if="syncPending && !busy && library?.hasDraft" class="feedback" role="status">其他页面修改了模型，收起设置或取消当前操作后自动更新。</div>
          <div v-if="selectionError" role="alert" class="selection-error">
            <span>{{ selectionError }}</span>
            <button type="button" aria-label="关闭提示" @click="selectionError = ''" v-html="ICONS.close"></button>
          </div>

            <div v-if="!inventory && allProviders.length" class="feedback">当前服务版本较早，更新并重启 OwlAgent 后可以批量管理型号。</div>
            <ProviderList v-if="section === 'providers'" :providers="allProviders" :issues-for="issuesFor"
              :inventory="inventory" :busy="busy" :commit="commit" @view="viewProvider" @append="addModel" />
            <div v-else-if="isSearchTool" class="tool-page">
            <template v-if="activeTab === 'embedding' && searchSub === 'engine'">
              <div class="harness-card" :class="{ on: !!harness.doubaoSearch }">
                <div class="harness-main">
                  <div class="harness-t">豆包搜索<span class="harness-src">火山方舟套餐</span></div>
                  <div class="harness-s">
                    开启后，AI 可<b>自动去联网搜索</b>最新资料，并在回答下方列出来源。
                    <template v-if="!planProvider">
                      <br />先在「对话」中添加火山方舟套餐专属 API Key。未配置时只保存开关，暂不联网。
                    </template>
                  </div>
                </div>
                <label class="harness-switch">
                  <input
                    type="checkbox" :disabled="busy"
                    :checked="!!harness.doubaoSearch"
                    @change="setHarnessTool('doubaoSearch', ($event.target as HTMLInputElement).checked)"
                  />
                  <span>{{ harness.doubaoSearch ? '已开启' : '已关闭' }}</span>
                </label>
              </div>
              <div v-if="saveErr === 'harness'" class="add-tip">未能保存，请重试。</div>
            </template>

            
            <template v-if="activeTab === 'embedding' && searchSub === 'dataset'">
              <div class="harness-card" :class="{ on: !!harness.proDataset }">
                <div class="harness-main">
                  <div class="harness-t">专业数据集<span class="harness-src">火山方舟套餐</span></div>
                  <div class="harness-s">
                    开启后，AI 可<b>自动到专业数据集检索</b>证券、企业、司法风险和学术资料。
                    <template v-if="!planProvider">
                      <br />先在「对话」中添加火山方舟套餐专属 API Key。未配置时只保存开关，暂不检索。
                    </template>
                  </div>
                </div>
                <label class="harness-switch">
                  <input
                    type="checkbox" :disabled="busy"
                    :checked="!!harness.proDataset"
                    @change="setHarnessTool('proDataset', ($event.target as HTMLInputElement).checked)"
                  />
                  <span>{{ harness.proDataset ? '已开启' : '已关闭' }}</span>
                </label>
              </div>
              <div v-if="saveErr === 'harness'" class="add-tip">未能保存，请重试。</div>
            </template>

            </div>
            <ModelLibrary v-else ref="library" :key="mode" :rows="rows" :providers="allProviders" :mode="mode" :stars="stars" :busy="busy"
              :can-manage="!!inventory" :stale="syncPending" :is-active="isActive" :commit="commit" :provider="filterProvider"
              @source="filterProvider = $event" @favorite="setStars" :pick="pick" @add="addModel">
              <template #intro>
              <div v-if="blockedChat && (mode === 'all' || mode === 'used' || mode === 'chat')" class="item-issue repair" data-testid="chat-retired">
                <span>原对话模型「{{ blockedChat.model }}」已下线，请重新选择。</span>
                <button v-if="blockedChat.suggestion" class="text-btn" type="button" :disabled="busy"
                  @click="setDefault(blockedChat.providerId, blockedChat.suggestion)">改用 {{ blockedChat.suggestion }}</button>
                <button v-if="mode !== 'chat'" type="button" class="text-btn" :disabled="busy" @click="navigate('chat')">选择其他型号</button>
              </div>
              <div v-if="mode === 'used' && missingRoles.length" class="item-issue repair">
                <span>以下分配已失效，未计入列表</span>
                <button type="button" class="text-btn" v-for="key in missingRoles" :key="key" :disabled="busy" @click="repairRole(key)">重新选择{{ purposeLabels[key] }}模型</button>
              </div>
              <div v-if="mode === 'translate' && !roles.translate" class="add-tip"><template v-if="autoTranslate">自动选择 · {{ autoTranslate.provider.name }} · {{ autoTranslate.model }}</template>
                <template v-else>未找到轻量型号，将使用可用的对话模型。</template></div>

              <div v-if="activeTab === 'embedding'" class="add-tip privacy">
                选择云端模型后，知识库原文将发送给服务商重建向量，可能产生费用。重建期间使用关键词检索。
              </div>
              <div v-else-if="effectiveCat === 'threed'" class="add-tip">三维文件可下载为 GLB。部分模型需要先上传图片。</div>
              <div v-else-if="effectiveCat === 'asr'" class="add-tip">云端识别会将录音发送给服务商，失败时不会自动切回本机。</div>
              <button v-if="activeTab === 'embedding'" type="button" class="builtin-box" :disabled="busy || !roles.embedding"
                :class="{ picked: !roles.embedding }" @click="pickLocalEmbedding">
                <b class="model-title">内置 · 本地中文向量模型（bge-small-zh）<ModelInUse v-if="!roles.embedding" /></b>
                <span>由{{ serviceHost }}检索知识库、匹配技能和召回记忆。{{ roles.embedding ? '点击切回本地，并重新构建向量。' : '' }}</span>
              </button>
              <template v-if="effectiveCat === 'asr'">
                <button v-if="asrLocalReady === true" type="button" class="builtin-box" :class="{ picked: !roles.asr }"
                  :disabled="busy || !roles.asr" @click="pickLocalAsr">
                  <b class="model-title">本机免费语音识别（SenseVoice）<ModelInUse v-if="!roles.asr" /></b>
                  <span>由{{ serviceHost }}识别录音。{{ roles.asr ? '点击切回本地。' : '' }}</span>
                </button>
                <div v-else-if="asrLocalReady === false" class="add-tip">未检测到本地语音识别服务，可配置云端模型。</div>
              </template>
              <template v-if="effectiveCat === 'voice'">
                <button v-if="ttsLocalReady === true" type="button" class="builtin-box" :disabled="busy"
                  :class="{ picked: roles.voice?.providerId === 'local' }" @click="pickLocalVoice">
                  <b class="model-title">本机语音合成（Kokoro）<ModelInUse v-if="roles.voice?.providerId === 'local'" /></b>
                  <span>由{{ serviceHost }}生成朗读语音。{{ roles.voice?.providerId === 'local' ? '点击改用浏览器朗读。' : '' }}</span>
                </button>
                <div v-if="ttsLocalReady" class="add-tip">本地模式可将回复念出来。生成可下载的音频文件暂不可用，请选用云端模型。</div>
                <div v-else-if="ttsLocalReady === false" class="add-tip">未检测到本地语音合成服务，可配置云端模型。</div>
              </template>
            <div v-if="activeTab === 'embedding' && searchSub === 'embedding' && vecHealthText" class="add-tip vec-status fail">
              {{ vecHealthText }}
            </div>
            <div v-else-if="activeTab === 'embedding' && searchSub === 'embedding' && vecFailed" class="add-tip vec-status fail">
              云端向量模型不可用，已暂时改用关键词检索。系统约每分钟重试一次，也可切回本地模型。
            </div>
            <div v-else-if="activeTab === 'embedding' && searchSub === 'embedding' && vecRebuildBusy" class="add-tip vec-status">
              正在重建 {{ vecChunks }} 个知识片段的向量。期间使用关键词检索，完成后自动恢复语义检索。
            </div>
            <div v-else-if="activeTab === 'embedding' && searchSub === 'embedding' && vecDoneFlash" class="add-tip vec-status ok">
              ✓ 知识库向量已按所选模型就绪。
            </div>
            <div v-if="danglingRole" class="item-issue repair" data-testid="model-role-dangling">
              <span>「{{ danglingRole.model }}」{{ blockedRole || '已不在可用模型列表，请重新选择' + effectiveLabel + '模型。' }}</span>
              <span v-if="mode === 'translate' && autoTranslate" data-testid="translate-fallback">当前临时使用 {{ autoTranslate.provider.name }} · {{ autoTranslate.model }}</span>
              <button v-if="mode === 'translate' && autoTranslate" type="button" class="text-btn" :disabled="busy" @click="setRole('translate', autoTranslate.provider.id, autoTranslate.model)">使用此型号</button>
              <button v-if="blockedRole && effectiveCat !== 'chat'" type="button" class="text-btn" :disabled="busy" @click="setRole(effectiveCat, null, null)">取消指定</button>
              <button v-if="mode === 'translate'" type="button" class="text-btn" :disabled="busy" @click="setRole('translate', null, null)">恢复自动选择</button>
            </div>
            <div v-if="activeTab === 'coding'" class="preflight">
              <button class="preflight-btn" type="button" :disabled="codingTesting" @click="runCodingPreflight">
                {{ codingTesting ? '正在逐一测试…' : '测试编程模型' }}
              </button>
              <div class="preflight-tip">按优先级向每个服务商发送一次测试请求，可能产生用量费用。</div>
              <div v-if="codingReport && codingReport.configured" class="preflight-result">
                <div class="pf-head">{{ codingReport.okCount }}/{{ codingReport.total }} 家可用</div>
                <div v-for="r in codingReport.results" :key="r.index" class="pf-row" :class="{ bad: !r.ok }">
                  <span class="pf-mark">{{ r.ok ? '✓' : '×' }}</span>
                  <span class="pf-name">{{ r.label }} <small>{{ r.model }}</small></span>
                  <span class="pf-detail">{{ r.ok ? r.ms + 'ms' : (r.error || '不可用') }}</span>
                  
                  <span v-if="r.ok && r.toolUse === true" class="pf-tool ok">✓ 会调用工具</span>
                  <span v-else-if="r.ok && r.toolUse === false" class="pf-tool warn">⚠ 未调用工具</span>
                </div>
                <div v-if="codingReport.results.some((r) => r.ok && r.toolUse === false)" class="pf-toolnote">
                  这些模型能回答问题，但本次测试未调用工具。编程任务建议选用能调用工具的模型。
                </div>
              </div>
              <div v-else-if="codingSummary" class="preflight-empty">{{ codingSummary }}</div>
            </div>

              </template>
              <template #params="{ row }">
                  <template v-if="row.model === activeMediaModelFor(row.account, row.model)">
                    <button
                      class="media-cfg-btn"
                      :class="{ on: isMediaCfgOpen(row.group.id, row.model) }"
                      type="button"
                      :disabled="busy" @click="openMediaCfg(row.group.id, row.model)"
                    >
                      ⚙ 全部功能与参数配置{{ isMediaCfgOpen(row.group.id, row.model) ? ' ▲' : ' ▾' }}
                    </button>
                    <div v-if="isMediaCfgOpen(row.group.id, row.model)" class="media-cfg">
                      <div v-if="mediaSchemaLoading" class="media-cfg-loading">正在载入该模型的全部功能与参数…</div>
                      <template v-else-if="mediaSchema">
                        
                        <div class="media-cfg-note">
                          <div v-if="mediaSchema.display_name" class="mcn-title">{{ mediaSchema.display_name }}</div>
                          <div v-if="mediaSchema.description" class="mcn-desc">{{ mediaSchema.description }}</div>
                          <div v-if="mediaSchema.tags && mediaSchema.tags.length" class="mcn-tags">
                            <span v-for="t in mediaSchema.tags" :key="t" class="mcn-tag">{{ t }}</span>
                          </div>
                          <div v-if="mediaSchema.input_hint" class="mcn-hint">输入要求：{{ mediaSchema.input_hint }}</div>
                        </div>
                        
                        <div v-if="configurableParams(mediaSchema.params).length" class="media-cfg-form">
                          <div v-for="p in configurableParams(mediaSchema.params)" :key="p.name" class="mcf-row">
                            <label class="mcf-label" :for="'mcf-' + row.group.id + '-' + p.name">
                              {{ p.label }}<span v-if="p.required" class="mcf-req" title="必填">*</span>
                              <span class="mcf-key">{{ p.name }}</span>
                            </label>
                            <div class="mcf-ctrl">
                              <template v-if="p.allow_custom">
                                <input :id="'mcf-' + row.group.id + '-' + p.name"
                                  v-model="mediaParamVals[p.name]" type="text"
                                  :list="'choices-' + row.group.id + '-' + p.name"
                                  placeholder="选择预设或直接输入" />
                                <datalist :id="'choices-' + row.group.id + '-' + p.name">
                                  <option v-for="o in p.options" :key="o.value" :value="o.value">{{ o.label }}</option>
                                </datalist>
                              </template>
                              <textarea v-else-if="p.type === 'textarea'"
                                :id="'mcf-' + row.group.id + '-' + p.name"
                                :value="String(mediaParamVals[p.name] ?? '')"
                                @input="mediaParamVals[p.name] = ($event.target as HTMLTextAreaElement).value"
                                rows="4" :placeholder="defaultHint(p)" />
                              <select
                                v-else-if="isSelectParam(p)"
                                :id="'mcf-' + row.group.id + '-' + p.name"
                                v-model="mediaParamVals[p.name]"
                              >
                                <option value="">（用平台默认）</option>
                                <option v-for="o in p.options" :key="o.value" :value="o.value">{{ o.label }}</option>
                              </select>
                              <label v-else-if="isBoolParam(p)" class="mcf-switch">
                                <input
                                  :id="'mcf-' + row.group.id + '-' + p.name"
                                  type="checkbox"
                                  v-model="mediaParamVals[p.name]"
                                />
                                <span>{{ mediaParamVals[p.name] ? '开' : '关' }}</span>
                              </label>
                              <input
                                v-else-if="isNumberParam(p)"
                                :id="'mcf-' + row.group.id + '-' + p.name"
                                type="number"
                                v-model.number="mediaParamVals[p.name]"
                                :min="p.min"
                                :max="p.max"
                                :placeholder="defaultHint(p)"
                              />
                              <input
                                v-else
                                :id="'mcf-' + row.group.id + '-' + p.name"
                                type="text"
                                v-model="mediaParamVals[p.name]"
                                :placeholder="defaultHint(p)"
                              />
                            </div>
                            <div v-if="p.description" class="mcf-desc">{{ p.description }}</div>
                          </div>
                        </div>
                        <div v-else class="media-cfg-empty">该模型没有可手动配置的参数——按默认即可用。</div>
                        <div class="media-cfg-actions">
                          <button class="mcf-save" type="button" :disabled="mediaSaveState === 'saving'" @click="saveMediaCfg">
                            {{ mediaSaveState === 'saving' ? '保存中…' : '保存参数' }}
                          </button>
                          <button class="mcf-clear" type="button" :disabled="mediaSaveState === 'saving'" @click="clearMediaCfg">
                            恢复平台默认
                          </button>
                          <span v-if="mediaSaveState === 'saved'" class="mcf-ok">已保存 ✓</span>
                          <span v-else-if="mediaSaveState === 'err'" class="mcf-err">没保存上，请重试</span>
                        </div>
                      </template>
                      <div v-else class="media-cfg-none">
                        <template v-if="mediaSchemaError === 'request'">
                          <div class="mcn-line">没能取到参数——多半是后端还在跑旧版本（这份「功能与参数」清单是新加的内置配置，随引擎离线自带、无需联网）。更新/重启一次后端，再点「重试」就能填上。</div>
                          <div class="mcn-line mcn-sub">在此之前，按默认参数也能正常出片，不影响使用。</div>
                        </template>
                        <template v-else>
                          <div class="mcn-line">该模型没有可手动配置的参数——按默认参数即可正常使用。</div>
                        </template>
                        <button
                          class="mcf-retry"
                          type="button"
                          :disabled="mediaSchemaLoading"
                          @click="loadMediaSchema(row.group.id, row.model)"
                        >
                          {{ mediaSchemaLoading ? '重试中…' : '重试' }}
                        </button>
                      </div>
                    </div>
                  </template>

              </template>
            </ModelLibrary>
          </div>
        </div>
        <div v-if="adding" class="add-page">
          <div v-if="providers.length && inventory" class="add-switch">
            <button type="button" :aria-pressed="!appendTo" :disabled="busy" @click="appendTo = ''">新服务商</button>
            <button type="button" :aria-pressed="!!appendTo" :disabled="busy" @click="appendTo ||= providers[0].id">已有服务商批量添加</button>
          </div>
          <AppendModels v-if="appendTo" :providers="providers" :id="appendTo" :shared="!!inventory?.shared.includes(appendTo)" :busy="busy" :commit="commit"
            @source="appendTo = $event" @saved="viewProvider" />
          <ModelConfigForm v-else :category="TABS.some(t => t.key === section) ? effectiveCat : undefined" :workspace="inventory?.workspace" :revision="inventory?.revision"
            :configured="!!rows.length" @busy="formBusy = $event" @imported="notifyModelChange(); reload(false)" @saved="onSaved" />
        </div>
      </template>
    </div>
  </div>

  <div v-if="showShare" class="share-overlay" v-backdrop-close="() => { showShare = false; }">
    <div class="share-card" role="dialog" aria-modal="true" aria-label="共享模型">
      <header class="ph">
        <strong>共享模型</strong>
        <button class="x" @click="showShare = false" aria-label="关闭" v-html="ICONS.close"></button>
      </header>
      <p class="share-intro">
        对方可使用所选服务商的<b>全部模型</b>，包括之后新增的型号。用量计入你的账户。取消勾选并保存即可收回。
      </p>

      <div v-if="!shareTargets" class="empty mini">加载中…</div>
      <template v-else>
        
        <div class="share-sec">
          <div class="share-sec-head">
            <div class="share-sec-t">共享哪些服务商</div>
            <label v-if="shareProviderList.length" class="share-all">
              <input type="checkbox" :checked="allProvidersSel" :disabled="shareBusy" @change="toggleAllProviders" />
              全选
            </label>
          </div>
          <div v-if="!shareProviderList.length" class="share-none">还没有自有模型</div>
          <label v-for="p in shareProviderList" :key="p.id" class="share-row">
            <input
              type="checkbox"
              :checked="selProviderIds.includes(p.id)"
              :disabled="shareBusy"
              @change="toggleProvider(p.id)"
            />
            <span class="share-row-name">{{ p.label }}</span>
            <span class="share-cnt">{{ p.count }} 个模型</span>
          </label>
        </div>

        
        <div class="share-sec">
          <div class="share-sec-head">
            <div class="share-sec-t">我的其他角色</div>
            <label v-if="shareTargets.myRoles.length" class="share-all">
              <input type="checkbox" :checked="allRolesSel" :disabled="shareBusy" @change="toggleAllRoles" />
              全选
            </label>
          </div>
          <div v-if="!shareTargets.myRoles.length" class="share-none">没有其他角色</div>
          <label v-for="role in shareTargets.myRoles" :key="role.key" class="share-row">
            <input
              type="checkbox"
              :checked="selRoleKeys.includes(role.key)"
              :disabled="shareBusy"
              @change="toggleRole(role.key)"
            />
            <span class="share-row-name">{{ role.label }}</span>
            <span v-if="role.shared" class="share-cur">已共享</span>
          </label>
        </div>

        
        <div class="share-sec">
          <div class="share-sec-head">
            <div class="share-sec-t">其他用户<span class="share-sec-sub">（含其全部角色）</span></div>
            <label v-if="shareTargets.otherUsers.length" class="share-all">
              <input type="checkbox" :checked="allUsersSel" :disabled="shareBusy" @change="toggleAllUsers" />
              全选
            </label>
          </div>
          <div v-if="!shareTargets.otherUsers.length" class="share-none">没有其他用户</div>
          <label v-for="u in shareTargets.otherUsers" :key="u.username" class="share-row">
            <input
              type="checkbox"
              :checked="selUserNames.includes(u.username)"
              :disabled="shareBusy"
              @change="toggleUser(u.username)"
            />
            <span class="share-row-name">{{ u.username }}</span>
            <span v-if="u.shared" class="share-cur">已共享</span>
          </label>
        </div>

        <div v-if="shareErr" class="share-err">{{ shareErr }}</div>
        <div v-else-if="shareDiff.selCount > 0 && !selProviderIds.length" class="share-hint">请至少选择一家服务商</div>
        <div v-else-if="shareOk && !shareDiff.dirty" class="share-ok">{{ shareOk }}</div>
        
        <div class="share-actions">
          <span class="share-sel-n">已选 {{ shareDiff.provCount }} 个模型 · {{ shareDiff.selCount }} 个对象</span>
          <button
            class="share-apply"
            type="button"
            :disabled="shareBusy || !shareDiff.dirty"
            @click="applyShare"
          >
            {{ shareBusy ? '保存中…' : '保存共享设置' }}
          </button>
        </div>
        
        <div v-if="sharedWithMe.length" class="share-foot">
          你还可使用来自 {{ sharedWithMe.length }} 个共享来源的模型。
        </div>
      </template>
    </div>
  </div>

  
  <ExpertPanel v-if="showExpert" @saved="notifyModelChange('roles')" @close="showExpert = false; reload(false)" />
</template>

<style src="./models/manager.css"></style>
<style scoped>
.overlay {
  container: model-frame / size;
  position: fixed;
  inset: 0;
  z-index: 50;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: var(--overlay-bg);
}
.panel.model-ui {
  --model-pad: clamp(14px, 2.5vw, 24px);
  display: flex; flex-direction: column; width: min(1136px, 100%); height:min(762px, 90dvh, 100%); max-height:100%; padding:0; overflow:hidden;
}
.empty {
  color: var(--fg-dim);
  font-size: var(--font-control);
  padding: 20px 4px;
  text-align: center;
}
.empty.mini {
  padding: 16px 4px;
  font-size: var(--font-caption);
}

/* —— 标题栏 —— */
.model-ui.panel > .ph { position:static; margin:0; gap:4px; padding:11px 16px; }
.head-title,.head-btn { display:flex; align-items:center; white-space:nowrap; }
.head-title { gap:9px; margin-right:auto; }
.purpose,.purpose :deep(svg) { width:18px; height:18px; flex:none; display:block; }
.head-title .purpose,.head-title .purpose :deep(svg) { width:20px; height:20px; color:var(--action-ink); }
.head-btn { min-height:34px; padding:6px 12px; border-radius:var(--button-radius); color:var(--fg); }
.head-btn:hover:not(:disabled) { background:var(--chip-bg); }
.head-btn:disabled { opacity:.5; cursor:default; }
.head-btn .purpose { margin-right:6px; }
.head-btn.add { min-height:34px; padding:6px 16px 6px 12px; margin-left:6px; background:var(--primary-fill); color:#fff; font-weight:600; }
.head-btn.add:hover:not(:disabled) { background:var(--primary-hover); }
/* 返回和关闭一样放在左上角。 */
.back-link { order:-1; margin:0 6px 0 -6px; color:var(--action-ink); font-weight:500; }

/* —— 左侧分类 —— */
.catalog-body { display:flex; flex:1; min-height:0; }
.purpose-nav { flex:0 0 204px; padding:12px; background:var(--rail-bg); border-right:1px solid var(--line-soft); overflow:auto; overscroll-behavior:contain; }
.purpose-nav button {
  display:flex; align-items:center; gap:10px; width:100%; min-height:32px; padding:5px 10px; margin-bottom:2px;
  color:var(--fg); border-radius:var(--control-radius); text-align:left; white-space:nowrap;
}
.purpose-nav button .purpose { color:var(--action-ink); }
.purpose-nav button:hover:not(:disabled) { background:color-mix(in srgb,var(--fg) 5%,transparent); }
.purpose-nav h3 { margin:16px 0 5px 10px; font-size:var(--font-caption); color:var(--fg-dim); font-weight:500; }
.purpose-nav small,.purpose-nav .tab-dot { margin-left:auto; font-size:var(--font-caption); font-variant-numeric:tabular-nums; }
.purpose-nav small { color:var(--fg-dim); }
.purpose-nav .tab-dot + small { margin-left:6px; }
.tab-dot.warn { color:var(--warn); font-size:var(--font-control); font-weight:600; }
.purpose-nav button[aria-pressed=true],.purpose-nav button[aria-pressed=true]:hover { font-weight:500; color:#fff; background:var(--primary-fill); }
.purpose-nav button[aria-pressed=true] :is(.purpose,small,.tab-dot) { color:#fff; }
.rule { height:1px; background:var(--line-soft); margin:10px; }

/* —— 右侧内容 —— */
.content { display:flex; flex:1; flex-direction:column; min-width:0; min-height:0; }
.switches { padding:0 var(--model-pad); }
.switches select { display:none; }
.model-ui .switches .sound-subs { display:flex; margin:14px 0 0; width:fit-content; max-width:100%; }
.model-ui .switches .sound-sub { white-space:nowrap; padding:5px 14px; }
.sound-sub.on .tab-dot.warn { color:inherit; } /* 深色下选中块是中灰色，橙色叹号看不清 */
.add-page,.tool-page { min-height:0; overflow:auto; overscroll-behavior:contain; padding:var(--model-pad); }
.add-page { width:min(100%,800px); margin:0 auto; flex:1; }
.add-switch { display:flex; width:fit-content; max-width:100%; padding:2px; gap:2px; margin:0 auto 20px; border-radius:10px; background:var(--chip-bg); }
.add-switch button { min-height:30px; padding:4px 16px; color:var(--fg); border-radius:8px; }
.add-switch button[aria-pressed=true] { background:var(--segment-on); box-shadow:var(--segment-shadow); font-weight:600; }

/* —— 提示 —— */
.content > .feedback { margin-top:12px; }
.item-issue,.selection-error {
  padding:8px 12px; border-radius:var(--control-radius); overflow-wrap:anywhere;
  font-size:var(--font-caption); line-height:1.5; background:color-mix(in srgb, var(--danger) 9%, transparent);
}
.item-issue { margin:2px 0 8px; color:var(--fg); }
.item-issue.repair { display:flex; align-items:center; flex-wrap:wrap; gap:4px 12px; }
.item-issue.repair > * { min-width:0; overflow-wrap:anywhere; white-space:normal; }
.selection-error { display:flex; align-items:center; justify-content:space-between; gap:8px; margin:10px var(--model-pad) 0; color:var(--danger); }
.selection-error button { flex:none; min-width:32px; min-height:32px; display:grid; place-items:center; padding:0; border:0; border-radius:50%; color:inherit; background:transparent; cursor:pointer; }
.selection-error button:hover { background:color-mix(in srgb, var(--danger) 9%, transparent); }
.model-retry { min-height:32px; padding:5px 16px; border:0; border-radius:var(--button-radius); color:var(--fg); background:var(--chip-bg); font-weight:500; cursor:pointer; }
.model-retry:hover { background:var(--chip-hover); }
.add-tip { margin:4px 0 10px; text-align:left; overflow-wrap:anywhere; }
.builtin-box > span,.harness-s,.harness-src,.add-tip { color:var(--fg-dim); font-size:var(--font-caption); line-height:1.65; }
.add-tip.vec-status.ok { color:var(--ok); }
.add-tip.vec-status.fail { color:var(--warn); }

/* —— 内置模型和搜索工具：各占一张分组卡片 —— */
.builtin-box,.harness-card { display:flex; align-items:center; gap:14px; width:100%; min-width:0; padding:13px 16px; border:0; border-radius:var(--ui-radius); background:var(--tile-bg); }
.builtin-box { margin:10px 0; justify-content:space-between; flex-wrap:wrap; gap:4px 10px; text-align:left; overflow-wrap:anywhere; }
.builtin-box:not(.picked):hover:not(:disabled) { background:color-mix(in srgb,var(--fg) 4%,var(--tile-bg)); }
.builtin-box.picked { background:color-mix(in srgb,var(--ok) 8%,var(--tile-bg)); }
.builtin-box.picked:disabled { opacity:1; }
.builtin-box b,.harness-t { font-weight:600; }
.harness-main { min-width:0; }
.harness-s { margin-top:4px; }
.harness-s b { font-weight:600; color:var(--fg); }
.harness-src { margin-left:10px; font-weight:400; }
.harness-switch,.mcf-switch { display:flex; align-items:center; gap:9px; cursor:pointer; white-space:nowrap; font-size:var(--font-caption); color:var(--fg-dim); }
.harness-switch { flex-direction:row-reverse; margin-left:auto; }
.mcf-switch { width:fit-content; }
.harness-switch input,.mcf-switch input {
  appearance:none; flex:none; display:grid; align-items:center; width:40px; height:24px; margin:0; padding:2px; border:0;
  border-radius:12px; background:var(--switch-off); cursor:inherit; transition:background .2s;
}
.harness-switch input::before,.mcf-switch input::before {
  content:''; width:20px; height:20px; border-radius:50%; background:#fff; box-shadow:0 1px 3px #0000003d; transition:transform .2s;
}
.harness-switch input:checked,.mcf-switch input:checked { background:var(--switch-on); }
.harness-switch input:checked::before,.mcf-switch input:checked::before { transform:translateX(16px); }
.harness-switch input:disabled { opacity:.55; }
.harness-switch input:focus-visible,.mcf-switch input:focus-visible { outline:3px solid color-mix(in srgb, var(--primary-fill) 62%, transparent); outline-offset:1px; }
@media (forced-colors: active) {
  .harness-switch input,.mcf-switch input { appearance:auto; }
  .harness-switch input::before,.mcf-switch input::before { content:none; }
}

/* —— 生图、视频等模型的参数 —— */
.media-cfg-btn,.mcf-retry,.mcf-clear,.preflight-btn {
  min-height:32px; padding:5px 16px; border:0; border-radius:var(--button-radius);
  background:var(--chip-bg); color:var(--fg); font-size:var(--font-caption); font-weight:500; cursor:pointer;
}
.media-cfg-btn { margin-top:8px; }
.mcf-retry { margin-top:10px; }
:is(.media-cfg-btn,.mcf-retry,.mcf-clear,.preflight-btn):hover:not(:disabled),.media-cfg-btn.on { background:var(--chip-hover); }
:is(.media-cfg-btn,.mcf-retry,.mcf-clear):disabled { opacity:.55; cursor:default; }
/* 型号那一行是浅灰底，展开的参数用弹窗底色托出来。 */
.media-cfg { margin-top:10px; padding:14px 16px; border-radius:10px; background:var(--dialog-surface); font-size:var(--font-caption); line-height:1.65; }
.media-cfg-loading,.media-cfg-none,.mcn-sub,.mcn-hint { color:var(--fg-dim); }
.media-cfg-none .mcn-line,.mcn-desc { color:var(--fg); }
.media-cfg-none .mcn-sub { color:var(--fg-dim); margin-top:3px; }
.mcn-title { font-size:var(--font-control); font-weight:600; color:var(--fg); margin-bottom:2px; }
.mcn-tags { margin-top:7px; display:flex; flex-wrap:wrap; gap:5px; }
.mcn-tag { padding:1px 9px; border-radius:999px; color:var(--fg-dim); background:var(--chip-bg); }
.mcn-hint { margin-top:6px; }
.media-cfg-form { margin-top:12px; display:flex; flex-direction:column; }
.mcf-row { display:flex; flex-direction:column; gap:5px; padding:11px 0; border-top:1px solid var(--line-soft); }
.mcf-label { display:flex; flex-wrap:wrap; align-items:baseline; gap:2px 7px; font-weight:600; color:var(--fg); }
.mcf-req { color:var(--danger); }
.mcf-key { font-weight:400; color:var(--fg-dim); font-family:var(--ui-mono); }
.mcf-ctrl { min-width:0; overflow-wrap:anywhere; }
.mcf-ctrl :is(select,input:not([type=checkbox])) { width:100%; max-width:360px; }
.mcf-ctrl textarea { display:block; width:100%; resize:vertical; }
.mcf-desc { color:var(--fg-dim); line-height:1.55; }
.media-cfg-empty { margin-top:10px; color:var(--fg-dim); }
.media-cfg-actions { display:flex; flex-wrap:wrap; align-items:center; justify-content:flex-end; gap:10px; margin-top:12px; }
.mcf-save { order:1; min-height:32px; padding:5px 18px; border:0; border-radius:var(--button-radius); background:var(--primary-fill); color:#fff; font-size:var(--font-caption); font-weight:600; cursor:pointer; }
.mcf-save:hover:not(:disabled) { background:var(--primary-hover); }
.mcf-save:disabled { opacity:.6; cursor:default; }
.mcf-ok,.mcf-err { order:-1; margin-right:auto; }
.mcf-ok { color:var(--ok); }
.mcf-err { color:var(--danger); }

/* —— 编程模型自测 —— */
.preflight { margin:0 0 10px; }
.preflight-btn:disabled { opacity:.6; cursor:progress; }
.preflight-tip { display:inline; margin-left:10px; font-size:var(--font-caption); line-height:1.5; color:var(--fg-dim); }
.preflight-result { margin-top:12px; padding:4px 14px; border-radius:var(--ui-radius); background:var(--tile-bg); font-size:var(--font-caption); }
.pf-head { padding:8px 0; font-weight:600; color:var(--fg); }
.pf-row { display:flex; flex-wrap:wrap; align-items:baseline; gap:4px 8px; padding:8px 0; border-top:1px solid var(--line-soft); color:var(--fg); }
.pf-row.bad { color:var(--fg-dim); }
.pf-mark { flex:none; color:var(--ok); }
.pf-row.bad .pf-mark { color:var(--danger); }
.pf-name { min-width:0; flex:1; overflow-wrap:anywhere; white-space:normal; }
.pf-name small { color:var(--fg-dim); font-size:inherit; }
.pf-detail { flex:none; min-width:0; max-width:55%; color:var(--fg-dim); text-align:right; overflow-wrap:anywhere; }
.pf-tool { flex:none; font-weight:600; white-space:nowrap; }
.pf-tool.ok { color:var(--ok); }
.pf-tool.warn { color:var(--warn); }
.pf-toolnote { padding:8px 0; border-top:1px solid var(--line-soft); line-height:1.6; color:var(--fg-dim); }
.preflight-empty { margin-top:12px; font-size:var(--font-caption); line-height:1.6; color:var(--fg-dim); }

/* —— 共享模型 —— */
.share-overlay {
  position: fixed;
  inset: 0;
  z-index: 60; /* 盖在模型面板(50)之上 */
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: var(--overlay-bg);
}
.share-card {
  width: min(30rem, 100%); box-sizing: border-box; overflow-wrap: anywhere;
  max-height: min(88dvh, 100%);
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 0 clamp(16px, 4vw, 22px) clamp(16px, 4vw, 22px);
  border-radius: var(--ui-panel-radius);
  background: var(--dialog-surface);
  box-shadow: var(--ui-shadow);
  font-size: var(--font-control);
}
.share-card .ph { position:sticky; top:0; z-index:1; display:flex; align-items:center; gap:10px; min-height:58px; margin-bottom:4px; background:var(--dialog-surface); }
.share-card .ph strong { font-size:var(--ui-title); font-weight:600; }
.share-card .x { order:-1; flex:none; display:grid; place-items:center; width:30px; height:30px; margin-left:-4px; padding:0; border:0; border-radius:50%; font-size:14px; color:var(--fg-dim); background:var(--chip-bg); cursor:pointer; }
:is(.share-card .x, .selection-error button) :deep(svg) { width:14px; height:14px; }
.share-card .x:hover { color:var(--fg); background:var(--chip-hover); }
.share-intro { margin:0 0 18px; font-size:var(--font-caption); color:var(--fg-dim); line-height:1.7; }
.share-intro b { font-weight:600; color:var(--fg); }
.share-sec { margin-bottom:18px; }
.share-sec-head { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:4px 12px; margin:0 14px 6px; }
.share-sec-t { font-size:var(--font-caption); font-weight:600; color:var(--fg); }
.share-sec-sub { font-weight:400; color:var(--fg-dim); }
.share-all { flex:0 0 auto; display:inline-flex; align-items:center; gap:7px; font-size:var(--font-caption); color:var(--fg-dim); cursor:pointer; user-select:none; }
.share-all input,.share-row input { flex:0 0 auto; width:16px; height:16px; margin:0; cursor:pointer; }
.share-all input:disabled,.share-row input:disabled { cursor:progress; }
.share-none { padding:11px 14px; border-radius:var(--ui-radius); font-size:var(--font-caption); color:var(--fg-dim); background:var(--tile-bg); }
/* 同一组的几行连成一张卡片。 */
.share-row { display:flex; align-items:center; gap:10px; min-height:42px; padding:8px 14px; background:var(--tile-bg); cursor:pointer; }
.share-row + .share-row { border-top:1px solid var(--line-soft); }
.share-sec-head + .share-row { border-top-left-radius:var(--ui-radius); border-top-right-radius:var(--ui-radius); }
.share-row:last-child { border-bottom-left-radius:var(--ui-radius); border-bottom-right-radius:var(--ui-radius); }
.share-row:hover { background:color-mix(in srgb,var(--fg) 4%,var(--tile-bg)); }
.share-row-name { min-width:0; flex:1 1 auto; overflow-wrap:anywhere; white-space:normal; color:var(--fg); }
.share-cnt,.share-cur { flex:0 0 auto; font-size:var(--font-caption); color:var(--fg-dim); }
.share-cur { padding:1px 9px; border-radius:999px; background:var(--chip-bg); }
.share-err,.share-hint,.share-ok { font-size:var(--font-caption); margin:4px 0 8px; }
.share-err { color:var(--danger); }
.share-hint { color:var(--fg-dim); }
.share-ok { color:var(--ok); }
.share-actions { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:12px; margin-top:4px; }
.share-sel-n { font-size:var(--font-caption); color:var(--fg-dim); }
.share-apply { flex:0 0 auto; min-height:36px; padding:6px 20px; border:0; border-radius:var(--button-radius); background:var(--primary-fill); color:#fff; font-size:var(--font-control); font-weight:600; font-family:inherit; cursor:pointer; }
.share-apply:hover:not(:disabled) { background:var(--primary-hover); }
.share-apply:disabled { opacity:.45; cursor:not-allowed; }
.share-foot { margin-top:16px; padding-top:12px; border-top:1px solid var(--line-soft); font-size:var(--font-caption); color:var(--fg-dim); line-height:1.6; }
@media (max-width: 520px) {
  .share-apply { width: 100%; }
}

@container model-frame (max-width:900px) {
  .purpose-nav { flex-basis:172px; padding-inline:8px; }
  .purpose-nav button { gap:8px; padding-inline:8px; }
}
@media(max-width:800px),(max-height:500px) { .overlay { padding:8px; } }
@media(max-height:500px) { .overlay { padding:0; } }
@container model-frame (max-width:784px) or (max-height:500px) {
  .panel.model-ui { height:100%; max-height:100%; --model-pad:14px; }
  .model-ui.panel > .ph { padding:8px 12px; min-height:50px; }
  .purpose-nav { display:none; }
  .switches { display:flex; gap:8px; align-items:center; flex-wrap:wrap; padding-top:10px; }
  .switches select { display:block; flex:1 1 122px; min-width:0; width:100%; max-width:100%; }
  .model-ui .switches .sound-subs { margin:0; flex:1 1 auto; width:auto; padding:2px; }
  .model-ui .switches .sound-sub { padding:5px 2px; font-size:var(--font-caption); flex:1; gap:3px; }
}
@container model-frame (max-width:650px) {
  .head-label { display:none; }
  .head-btn.share-open { padding:8px; }
  .share-open .purpose { margin:0; }
}
@container model-frame (max-width:480px) {
  .panel.model-ui { --model-pad:12px; }
  /* 分类和小类各占一行，挤在一行时「向量大模型」会贴着选中块的边。 */
  .switches select { flex-basis:100%; }
  .model-ui.panel > .ph { gap:0; }
  .head-btn.add { margin-left:3px; padding-inline:9px 11px; }
  .head-btn .long { display:none; }
  .head-title { gap:6px; }
  .add-switch button { padding:6px 10px; }
  .harness-card { flex-wrap:wrap; }
}
@container model-frame (max-width:365px) {
  .head-title .purpose,.add .purpose { display:none; }
  .head-btn.add { padding-inline:11px; }
  .panel.model-ui { --model-pad:9px; }
}
@container model-frame (max-height:500px) {
  .panel.model-ui { border-radius:0; }
  .model-ui.panel > .ph { min-height:42px; padding-block:2px; }
  .switches { padding-top:5px; }
}
@media(hover:none) {
  .purpose-nav button,.head-btn,.head-btn.add,.add-switch button,.model-retry,.selection-error button,
  .media-cfg-btn,.mcf-retry,.mcf-clear,.mcf-save,.preflight-btn,.share-apply,.share-all,.harness-switch,.mcf-switch { min-height:40px; }
  .share-card .x,.head-btn.share-open,.selection-error button { min-width:40px; height:40px; }
}
</style>
