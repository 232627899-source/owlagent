<script setup lang="ts">
import { ui, uiLocale } from '../i18n/ui';
import { localAccess, serviceHost as hostLabel, microphoneProblem } from '../utils/deviceAccess';
import { computed, onBeforeUnmount, onMounted, onUnmounted, ref, watch } from 'vue';
import { readingSizes, useAppStore } from '../stores/app';
import { useAuthStore } from '../stores/auth';
import { apiGet, apiPut, apiPost } from '../api/client';
import { dataRootLine } from '../utils/diskfmt';
import { sizeText } from '../utils/backupfmt';
import { saveBlob } from '../utils/textfile';
import { releaseSummary, useSystemUpdate } from './useSystemUpdate';
import { useBackupSettings } from './useBackupSettings';
import VoicePanel from './VoicePanel.vue';
import OwlSign from './chat/OwlSign.vue';
import LanguageSwitch from './LanguageSwitch.vue';
import { ICONS } from '../utils/icons';
import { appleKeys, hostOs, hostText, hotkeyAria, hotkeyParts, isNewChatKey, modPressed, newChatKeys } from '../utils/platform';
import { autostartText, canEnableAutostart, canSwitchAutostart, readAutostart, switchedAutostart, type AutostartReply, type AutostartState } from '../utils/autostart';
import { useNativeDialog } from '../utils/nativeDialog';
import { isTypingTarget } from '../utils/panelStack';
import { settingsNavigation, type SettingsItem } from '../utils/settingsNav';
import { loadRecentKeys, pushRecentKey, type Command } from './command';

const serviceHost = computed(() => ui(hostLabel));
const hostInSentence = computed(() => uiLocale.value !== 'en' ? serviceHost.value
  : localAccess ? serviceHost.value.toLowerCase() : 'the ' + serviceHost.value);
const hostSubject = computed(() => uiLocale.value === 'en' && !localAccess ? 'The ' + serviceHost.value : serviceHost.value);
const micProblem = computed(() => microphoneProblem());
const props = defineProps<{ commands: Command[] }>();
const emit = defineEmits<{ close: []; run: [key: string]; logout: [] }>();
const app = useAppStore();
const auth = useAuthStore();
const canConfigure = computed(() => props.commands.some(c => c.key === 'settings'));
const isAdmin = computed(() => canConfigure.value && auth.user?.role === 'admin');

const themes = [{ key: 'light', title: '浅色' }, { key: 'dark', title: '深色' }, { key: 'auto', title: '跟随系统' }] as const;
const dialog = ref<HTMLDialogElement>();
const searchBox = ref<HTMLInputElement>();
const content = ref<HTMLElement>();
const query = ref('');
const selected = ref<SettingsItem['id']>('display');
const recent = computed(() => loadRecentKeys(auth.user?.username));
const active = ref(0);
const viewportHeight = ref<string>();
const pageVisible = ref(!document.hidden);
function visibilityChanged() { pageVisible.value = !document.hidden; }
let disposed = false;
// 仅用固定菜单词条检索，别名仍需通过 searchSettings 的角色过滤。
const aliases: Record<string, string> = {
  夜间模式: '深色', 暗色: '深色', 白天模式: '浅色', 换肤: '主题', 界面主题: '主题',
  字号大小: '字号', 文字大小: '字号', 消息间距: '间距', 减少动效: '动效',
  语音输入: '麦克风', 音色: '嗓音', 开机启动: '开机自启', 自启动: '开机自启',
  恢复数据: '恢复', 备份路径: '备份目录', 更新源: '令牌', 更新源令牌: '令牌', 检查版本: '检查更新',
};
const keyword = computed(() => {
  const text = query.value.trim().normalize('NFKC').replace(/\s*\+\s*/g, '+');
  const alias = aliases[text.replace(/\s+/g, '')];
  return typeof alias === 'string' ? alias : text;
});
const groups = computed(() => settingsNavigation(keyword.value, props.commands, canConfigure.value, isAdmin.value, recent.value));
const pages = computed(() => groups.value.flatMap(g => g.items));
const current = computed(() => pages.value.find(p => p.id === selected.value) ?? pages.value[0]);
const results = computed(() => current.value?.id === 'results' ? current.value.actions : []);
const selectedId = computed(() => results.value[active.value] ? 'cmd-' + results.value[active.value].key : 'nav-' + current.value?.id);
function syncViewport() {
  const viewport = window.visualViewport;
  viewportHeight.value = viewport && viewport.scale === 1 ? viewport.height + 'px' : undefined;
}
// 搜索框有字时先清空，没有字才关设置。
const { show } = useNativeDialog(dialog, () => query.value ? clearSearch() : closeSettings());
onMounted(() => {
  syncViewport();
  document.addEventListener('visibilitychange', visibilityChanged);
  window.visualViewport?.addEventListener('resize', syncViewport);
  show();
  // 触屏设备打开设置时不唤起软键盘。
  if (matchMedia('(pointer: fine)').matches) searchBox.value?.focus();
});
onBeforeUnmount(() => {
  window.visualViewport?.removeEventListener('resize', syncViewport);
  disposed = true;
  document.removeEventListener('visibilitychange', visibilityChanged);
});

function selectPage(id: SettingsItem['id']) {
  selected.value = id;
  active.value = 0;
  if (query.value.trim()) locateSetting();
  else content.value?.scrollTo({ top: 0 });
}
let previous: SettingsItem['id'] = 'display';
watch(query, (text, old) => {
  if (!old.trim()) previous = selected.value;
  if (text.trim()) selected.value = pages.value[0]?.id ?? 'display';
  else selected.value = previous;
  active.value = 0;
}, { flush: 'sync' });
function clearSearch() {
  const keep = current.value;
  query.value = '';
  if (keep?.anchor) selected.value = keep.id;
  searchBox.value?.focus({ preventScroll: true });
}
function run(c: Command) {
  if (!props.commands.some(item => item.key === c.key) || !canLeave()) return;
  if (c.key === 'act:logout') { emit('logout'); return; }
  if (!c.key.startsWith('act:')) pushRecentKey(c.key, auth.user?.username);
  emit('run', c.key);
}
function submitField(e: KeyboardEvent, run: () => unknown) {
  if (e.isComposing || e.keyCode === 229) return;
  e.preventDefault();
  if (!e.repeat && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey) run();
}
function onSettingsKey(e: KeyboardEvent) {
  if (e.isComposing || e.keyCode === 229) return;
  const key = e.key.toLowerCase();
  const mod = modPressed(e, isTypingTarget(e.target as HTMLElement));
  if (e.repeat && e.key === 'Enter' && e.target instanceof HTMLButtonElement) {
    e.preventDefault();
    return;
  }
  if (mod && (key === 'f' || key === 'k')) {
    e.preventDefault();
    searchBox.value?.focus();
    searchBox.value?.select();
  } else if ((mod && (key === 'j' || key === 'b')) || isNewChatKey(e)) {
    e.preventDefault();
  }
}
const pendingFocus = ref(false);

function focusMatch() {
  const hit = content.value?.querySelector<HTMLElement>('[data-match]');
  if (!hit) return;
  const field = 'input:not([type=hidden],[type=file],:disabled), select:enabled, button:enabled';
  // 文件列表只有修复和删除操作，回车定位到标题，防止连按触发操作。
  const name = hit.dataset.entry;
  const vpnField = name === 'vpn' ? hit.querySelector<HTMLInputElement>('input[type=text]:enabled') : null;
  const target = name === 'files' || (name === 'password' && hit.querySelector('[data-testid=backup-pass-clear]'))
    ? hit.querySelector('summary') : vpnField ? vpnField :
    hit.matches(field) ? hit : hit.querySelector<HTMLElement>(field) ?? hit.querySelector('summary');
  const focus = target ?? hit;
  if (!target) hit.tabIndex = -1;
  focus.focus({ preventScroll: true });
  focus.scrollIntoView({ block: 'nearest' });
}

function moveResult(e: KeyboardEvent) {
  if (e.isComposing || e.keyCode === 229 || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || !pages.value.length) return;
  e.preventDefault();
  const step = e.key === 'ArrowDown' ? 1 : -1;
  const next = active.value + step;
  if (results.value[next]) active.value = next;
  else {
    const index = pages.value.findIndex(p => current.value?.id === p.id);
    const length = pages.value.length;
    const page = pages.value[(index + length + step) % length];
    selectPage(page.id);
    if (step < 0 && page.id === 'results') active.value = page.actions.length - 1;
  }
}
watch(selectedId, id => {
  document.getElementById(id)?.scrollIntoView({ block: 'nearest' });
}, { flush: 'post' });

function enterSearch(e: KeyboardEvent) {
  if (e.isComposing || e.keyCode === 229 || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || !current.value) return;
  e.preventDefault();
  if (e.repeat) return;
  if (results.value[active.value]) { run(results.value[active.value]); return; }
  if (!query.value.trim()) { content.value?.focus(); return; }
  if (!current.value.anchor) {
    (content.value?.querySelector<HTMLButtonElement>('.cp-item') ?? content.value)?.focus();
    return;
  }
  if (waitingForField.value) {
    pendingFocus.value = true;
    return;
  }
  focusMatch();
}

function locateSetting() {
  const pane = content.value;
  if (!pane) return;
  pane.scrollTop = 0;
  pane.querySelector('[data-match]')?.removeAttribute('data-match');
  if (!query.value.trim() || !current.value?.anchor) return;
  const anchor = current.value.anchor;
  const hit = pane.querySelector<HTMLElement>('[data-entry="' + anchor + '"]') ??
    (anchor === 'keep' ? pane.querySelector<HTMLElement>('[data-entry="single"]') :
     anchor === 'run' ? pane.querySelector<HTMLElement>('[data-entry="directory"]') :
     anchor === 'token' ? pane.querySelector<HTMLElement>('[data-entry="update"]') :
     current.value.id === 'backup' ? pane.querySelector<HTMLElement>('[data-testid="backup-unavailable"]') : null);
  if (!hit) return;
  if (hit instanceof HTMLDetailsElement) hit.open = true;
  hit.setAttribute('data-match', '');
  hit.scrollIntoView({ block: 'nearest' });
  if (pendingFocus.value && document.activeElement === searchBox.value) focusMatch();
  pendingFocus.value = false;
}
watch([() => current.value?.id, query], () => {
  pendingFocus.value = false;
  locateSetting();
}, { flush: 'post' });

const shortcuts = ([
  ['打开设置并搜索', 'Mod+K'],
  ...(appleKeys ? [['打开设置', 'Mod+,']] as const : []),
  ['展开或收起对话记录', 'Mod+B'],
  ['展开或收起对话工作台', 'Mod+J'],
  ['新建对话', newChatKeys],
  ['发送消息', 'Enter'],
  ['换行', 'Shift+Enter'],
  ['关闭弹窗', 'Esc'],
] as const).map(([label, keys]) => [label, ...hotkeyParts(keys)]);

type LoadState = 'loading' | 'ready' | 'failed';
const autostart = ref<AutostartState>({ on: false, unknown: false, supported: false, task: false });
const autostartInfo = computed(() => autostartText(autostart.value, hostOs.value, hostInSentence.value));
const startupError = ref('');
const autostartBusy = ref(false);
const startupState = ref<LoadState>('loading');
async function loadAutostart(): Promise<void> {
  if (!isAdmin.value) return;
  startupState.value = 'loading';
  try {
    const state = readAutostart(await apiGet<AutostartReply>('/api/chat/system/autostart'));
    if (!state) throw new Error('Invalid startup status');
    autostart.value = state;
    startupState.value = 'ready';
  } catch {
    startupState.value = 'failed';
  }
}
async function setAutostart(on: boolean): Promise<void> {
  if (startupState.value !== 'ready' || autostartBusy.value || !canSwitchAutostart(autostart.value, on)) return;
  autostartBusy.value = true;
  startupError.value = '';
  try {
    const state = switchedAutostart(autostart.value, await apiPut<AutostartReply>('/api/chat/system/autostart', { on }));
    if (!state) throw new Error('Invalid autostart response');
    autostart.value = state;
  } catch (e) {
    // 后端给的原因（没有权限、另一份安装已开启等）要让人看见，只说「请重试」没法处理。
    const reason = e instanceof Error && e.message !== 'Invalid autostart response' ? e.message : '';
    startupError.value = reason ? ui('未能更改启动设置：{0}', [reason]) : ui('未能更改启动设置，请重试。');
  }
  autostartBusy.value = false;
}

const proxyInput = ref('');
const proxyError = ref('');
const proxySaved = ref(false);
const proxyDirty = computed(() => proxyInput.value.trim() !== (proxyStatus.value.ui ?? ''));
watch(proxyInput, () => { proxySaved.value = false; proxyError.value = ''; }, { flush: 'sync' });
function resetProxy() {
  proxyInput.value = proxyStatus.value.ui ?? '';
  proxyError.value = '';
}
const proxySaving = ref(false);
const proxyStatus = ref<{ ui: string | null; effective: string | null; source: string; unsupported?: string }>({ ui: null, effective: null, source: 'none' });
const proxySource = computed(() => {
  const source = proxyStatus.value.source;
  if (source === 'ui') return ui('界面配置');
  if (source === 'env') return ui('环境变量');
  if (source === 'registry') return ui('系统代理');
  return source;
});
const proxyState = ref<LoadState>('loading');
async function loadProxy(preserveDraft = false): Promise<void> {
  if (!isAdmin.value || disposed) return;
  const keep = preserveDraft && proxyDirty.value;
  proxyState.value = 'loading';
  try {
    const r = await apiGet<{ ok?: boolean; ui?: string | null; effective?: string | null; source?: string; unsupported?: string }>('/api/chat/system/proxy');
    if (r.ok !== true || !['ui', 'env', 'registry', 'none'].includes(r.source ?? '') ||
        !(r.ui === null || typeof r.ui === 'string') || !(r.effective === null || typeof r.effective === 'string')) throw new Error('Invalid proxy status');
    if (!keep) proxyInput.value = r.ui || '';
    proxyStatus.value = { ui: r.ui ?? null, effective: r.effective ?? null, source: r.source || 'none', unsupported: r.unsupported };
    proxyState.value = 'ready';
  } catch {
    proxyState.value = 'failed';
  }
}
async function saveProxy(): Promise<void> {
  if (!isAdmin.value || !proxyDirty.value || proxyState.value !== 'ready' || proxySaving.value || vpnBusy.value) return;
  proxyError.value = '';
  proxySaving.value = true;
  try {
    const r = await apiPut<{ ok?: boolean; proxy?: string | null; effective?: string | null; error?: string }>('/api/chat/system/proxy', { proxy: proxyInput.value });
    if (!r?.ok || (r.proxy !== null && typeof r.proxy !== 'string')) throw new Error('Invalid proxy response');
    await loadProxy();
    if (proxyState.value === 'ready' && proxyStatus.value.ui === r.proxy) proxySaved.value = true;
    else proxyError.value = ui('未能确认保存结果，请核对当前代理地址。');
  } catch { proxyError.value = ui('未能保存代理地址，请检查地址后重试。'); }
  proxySaving.value = false;
}

interface VpnState { connected: boolean; name?: string; server?: string; loopback?: string; at?: number; lastError?: string; traffic?: { up: number; down: number }; sysProxy?: boolean; sysProxyNote?: string; sysProxyStuck?: boolean; savedName?: string }
const vpn = ref<VpnState>({ connected: false });
const vpnInput = ref('');
const vpnBusy = ref(false);
const vpnError = ref('');
const qrInput = ref<HTMLInputElement | null>(null);
const vpnState = ref<LoadState>('loading');
let vpnGeneration = 0;
const showNetwork = computed(() => isAdmin.value && current.value?.id === 'network' && pageVisible.value);
async function loadVpn(): Promise<void> {
  if (!showNetwork.value || disposed) return;
  const generation = ++vpnGeneration;
  stopVpnTicker();
  vpnState.value = 'loading';
  try {
    const r = await apiGet<{ ok?: boolean } & VpnState>('/api/chat/system/vpn');
    if (disposed || generation !== vpnGeneration || !showNetwork.value) return;
    if (r.ok !== true || typeof r.connected !== 'boolean') throw new Error('Invalid vpn status');
    vpn.value = { connected: !!r.connected, name: r.name, server: r.server, loopback: r.loopback, at: r.at, lastError: r.lastError, traffic: r.traffic, sysProxy: !!r.sysProxy, sysProxyNote: r.sysProxyNote, sysProxyStuck: r.sysProxyStuck === true, savedName: r.savedName };
    vpnTest.value = '';
    vpnError.value = r.lastError || '';
    if (r.connected) startVpnTicker();
    vpnState.value = 'ready';
  } catch {
    if (generation === vpnGeneration) vpnState.value = 'failed';
  }
}
// 实时流量（2026-09-02·用户「要能看到实时上传和下载字节数」）：连接中每 1.5 秒拉一次计数算速率
const vpnRate = ref('');
let vpnTick: ReturnType<typeof setTimeout> | null = null;
let lastTraffic = { up: 0, down: 0, at: 0 };
function fmtBytes(n: number): string {
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}
function startVpnTicker(): void {
  if (vpnTick || disposed || !showNetwork.value || !vpn.value.connected) return;
  const generation = vpnGeneration;
  vpnTick = setTimeout(async () => {
    vpnTick = null;
    await refreshVpnTraffic(generation);
    if (generation === vpnGeneration) startVpnTicker();
  }, 1500);
}
function stopVpnTicker(): void {
  if (vpnTick) { clearTimeout(vpnTick); vpnTick = null; }
  vpnRate.value = '';
  lastTraffic = { up: 0, down: 0, at: 0 };
}
async function refreshVpnTraffic(generation: number): Promise<void> {
  try {
    const r = await apiGet<{ connected?: boolean; traffic?: { up: number; down: number } }>('/api/chat/system/vpn');
    if (disposed || !showNetwork.value || generation !== vpnGeneration || typeof r?.connected !== 'boolean') return;
    if (!r.connected) { stopVpnTicker(); await loadVpn(); return; }
    const t = r.traffic || { up: 0, down: 0 };
    const now = Date.now();
    if (lastTraffic.at) {
      const dt = Math.max(0.2, (now - lastTraffic.at) / 1000);
      const upS = Math.max(0, (t.up - lastTraffic.up) / dt);
      const downS = Math.max(0, (t.down - lastTraffic.down) / dt);
      vpnRate.value = ui('实时 ↑{0}/秒 ↓{1}/秒 · 累计 ↑{2} ↓{3}', [fmtBytes(upS), fmtBytes(downS), fmtBytes(t.up), fmtBytes(t.down)]);
    } else {
      vpnRate.value = ui('累计 ↑{0} ↓{1}', [fmtBytes(t.up), fmtBytes(t.down)]);
    }
    lastTraffic = { up: t.up, down: t.down, at: now };
    vpn.value.traffic = t;
  } catch { /* 一次拉取失败不影响下次 */ }
}
watch(showNetwork, visible => {
  if (visible && !vpnBusy.value) void loadVpn();
  else { ++vpnGeneration; stopVpnTicker(); }
});
onUnmounted(stopVpnTicker);
async function changeVpn(operation: 'connect' | 'reconnect' | 'disconnect') {
  const disconnect = operation === 'disconnect';
  const uri = operation === 'connect' ? vpnInput.value.trim() : '';
  if (!showNetwork.value || disposed || vpnState.value !== 'ready' || proxySaving.value ||
      vpnBusy.value || vpnTesting.value || (operation === 'connect' && !uri)) return;
  ++vpnGeneration;
  stopVpnTicker();
  vpnBusy.value = true;
  vpnError.value = vpnTest.value = '';
  try {
    const path = disconnect ? '/api/chat/system/vpn/disconnect' : '/api/chat/system/vpn/connect';
    const r = await apiPost<{ ok: boolean; connected: boolean; error?: string }>(path, disconnect ? {} : { vless: uri });
    if (!r?.ok || r.connected !== !disconnect) throw new Error(r?.error || ui('未收到有效的连接状态。'));
    if (operation === 'connect') vpnInput.value = '';
    await Promise.all([loadVpn(), loadProxy(true)]);
  } catch (err) {
    await loadVpn();
    const message = (err as Error).message || ui('请重试。');
    vpnError.value = disconnect ? ui('断开失败，{0}', [message]) : ui('连接失败，{0}', [message]);
  } finally { vpnBusy.value = false; }
}
function connectVpn() { return changeVpn('connect'); }
const vpnTest = ref('');
const vpnTestOk = ref(false);
const vpnTesting = ref(false);
async function testVpn(): Promise<void> {
  if (vpnBusy.value || vpnTesting.value || !showNetwork.value || !vpn.value.connected) return;
  const generation = vpnGeneration;
  vpnTesting.value = true;
  vpnTest.value = vpnError.value = '';
  try {
    const result = await apiPost<{ ok: boolean; exitIp?: string; ms?: number; error?: string }>('/api/chat/system/vpn/test', {});
    if (generation !== vpnGeneration) return;
    if (!result?.ok || !result.exitIp || !Number.isFinite(result.ms)) throw new Error(result?.error || ui('未能确认连接状态。'));
    vpnTestOk.value = true;
    vpnTest.value = ui('已连通，出口 IP {0}，用时 {1} ms', [result.exitIp, result.ms]);
  } catch (err) {
    if (generation === vpnGeneration) {
      vpnTestOk.value = false;
      vpnTest.value = (err as Error).message || ui('测试失败，请重试。');
    }
  } finally { vpnTesting.value = false; }
}
async function onQrFile(e: Event): Promise<void> {
  const file = (e.target as HTMLInputElement).files?.[0];
  (e.target as HTMLInputElement).value = '';
  if (!file || vpnBusy.value || !showNetwork.value) return;
  const generation = vpnGeneration;
  vpnError.value = '';
  try {
    const { default: jsQR } = await import('jsqr');
    const bmp = await createImageBitmap(file);
    const canvas = document.createElement('canvas');
    canvas.width = bmp.width;
    canvas.height = bmp.height;
    const ctx = canvas.getContext('2d')!;
    try { ctx.drawImage(bmp, 0, 0); } finally { bmp.close(); }
    if (disposed || generation !== vpnGeneration || !showNetwork.value) return;
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const qr = jsQR(data.data, data.width, data.height);
    if (!qr || !qr.data) {
      vpnError.value = ui('没认出二维码——请换一张清晰点的二维码图片，或直接粘贴 vless:// 配置');
      return;
    }
    if (!qr.data.startsWith('vless://')) {
      vpnError.value = ui('二维码不含有效的 vless 配置，请检查后重试。');
      return;
    }
    vpnInput.value = qr.data;
    await connectVpn();
  } catch (err) {
    vpnError.value = ui('二维码识别失败：{0}', [(err as Error).message]);
  }
}

const { upd, publicUpdates, releaseUrl, updMsg, updateLoaded, updateUnavailable, updateAction, updBusy, updReading, updMissed,
  updSize, updDownloadText, updDownloadLabel, updPercent, updCopy, copyUpdate, loadUpdate, checkUpdate, downloadUpdate, setAutomatic } = useSystemUpdate(
  computed(() => isAdmin.value && current.value?.id === 'system' && pageVisible.value),
);

interface Build { version?: string; buildAt?: string; commit?: string }
const build = ref<Build>({});
const version = computed(() => typeof build.value.version === 'string' ? build.value.version : '');
const buildInfo = computed(() => {
  const { buildAt, commit } = build.value;
  const bits = [];
  if (typeof buildAt === 'string' && buildAt) bits.push(ui('构建 {0}', [buildAt.slice(0, 16).replace('T', ' ')]));
  if (typeof commit === 'string' && commit) bits.push('commit ' + commit);
  return bits.join(' · ');
});
async function loadVersion() {
  try {
    build.value = await apiGet<Build>('/api/version') || {};
  } catch {
    /* 拿不到版本号不报错（关于页留空） */
  }
}

interface Disk { root?: string; freeBytes?: number; totalBytes?: number }
const disk = ref<Disk>();
const dataRootText = computed(() => typeof disk.value?.root === 'string'
  ? dataRootLine(disk.value.root, disk.value.freeBytes, disk.value.totalBytes) : '');
async function loadDiskUsage() {
  try {
    disk.value = (await apiGet<{ disk?: Disk }>('/api/health'))?.disk;
  } catch {
    /* 拿不到就不显示这一行（关于页照常） */
  }
}

// —— 一键恢复（用户 2026-08-15「备份后的文件怎么一键导入」）：选「一键备份」下载的 zip → 上传恢复。
//    恢复前系统自动把当前数据留一份「恢复前快照」（恢复错了能再换回去）；XHR 带 upload progress。
const restoreInput = ref<HTMLInputElement | null>(null);
const restoreBusy = ref(false);
const restorePct = ref(0);
const restoreMsg = ref('');
const restoreErr = ref('');
// 备份口令（2026-09-16）：包里只有加密后的钥匙、本机钥匙又对不上时，后端回 passphrase-required / passphrase-wrong / sealed-broken——
//   记住刚选的那个文件，就地输口令重发；或明说「钥匙不恢复、其余照常恢复」（多给一条路，不削能力）。
const restoreFile = ref<File | null>(null);
const restoreNeedsPass = ref(false);
const restorePass = ref('');
function pickRestore(): void {
  restoreMsg.value = '';
  restoreErr.value = '';
  restoreInput.value?.click();
}
function onRestoreFile(e: Event): void {
  const f = (e.target as HTMLInputElement).files?.[0];
  (e.target as HTMLInputElement).value = ''; // 同名文件重选也能再触发 change
  if (!f) return;
  if (!/\.zip$/i.test(f.name)) {
    restoreErr.value = ui('请选择「一键备份」下载的 .zip 压缩包');
    return;
  }
  if (!window.confirm(ui('确定用「{0}」恢复吗？\n\n恢复会把备份里的对话、模型配置、记忆、知识库等核心数据覆盖到当前（生成的图片视频等大件不受影响）；恢复前系统会自动留一份「恢复前快照」，随时能换回来。\n恢复完成后立即生效，一般无需重启。', [f.name]))) return;
  restoreFile.value = f;
  restoreNeedsPass.value = false;
  restorePass.value = '';
  sendRestore(f, {});
}
/** 发一次恢复请求（首发与「用口令恢复 / 钥匙不恢复」重发共用这一处·同一逻辑只留一处）。 */
function sendRestore(f: File, extraHeaders: Record<string, string>): void {
  if (restoreBlocked.value) return;
  restoreBusy.value = true;
  restorePct.value = 0;
  restoreMsg.value = '';
  restoreErr.value = '';
  const xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/admin/restore');
  xhr.setRequestHeader('Authorization', `Bearer ${auth.token}`);
  xhr.setRequestHeader('Content-Type', 'application/zip');
  for (const [k, v] of Object.entries(extraHeaders)) xhr.setRequestHeader(k, v);
  xhr.upload.onprogress = (ev) => {
    if (ev.lengthComputable) restorePct.value = Math.round((ev.loaded / ev.total) * 100);
  };
  xhr.onload = () => {
    restoreBusy.value = false;
    try {
      const r = JSON.parse(xhr.responseText) as { ok?: boolean; applied?: number; snapshot?: string; error?: string; hotLoaded?: boolean; note?: string; keyNote?: string; code?: string };
      if (xhr.status === 200 && r.ok) {
        restoreNeedsPass.value = false;
        restorePass.value = '';
        restoreFile.value = null;
        // 恢复可能连钥匙与封存件一起换了：备份口令状态跟着刷新，上一步的口令提示也清掉（不停在恢复前的样子）
        feedback.value = undefined;
        bkPass1.value = bkPass2.value = '';
        resetDir();
        void loadBackup();
        // ★T110：后端已热加载完就别再喊重启；没热成时把后端的原话原样透出（绝不替它打包票）。
        restoreMsg.value = ui('✓ 恢复完成：{0} 个文件已恢复（恢复前快照：{1}）。{2}{3}', [r.applied || 0, r.snapshot || ui('已留'), r.keyNote || '', r.note || (r.hotLoaded ? ui('已热加载·无需重启') : ui('请重启程序（停止再启动）后生效。'))]);
      } else {
        // 备份口令：包里只有加密后的钥匙、本机钥匙又对不上 → 就地输口令重发，或明说「钥匙不恢复、其余照常」
        if (r.code === 'passphrase-required' || r.code === 'passphrase-wrong' || r.code === 'sealed-broken') restoreNeedsPass.value = true;
        restoreErr.value = r.error || ui('无法确认恢复结果（{0}），请先核对数据再重试。', [xhr.status]);
      }
    } catch {
      restoreErr.value = ui('无法确认恢复结果（{0}），请先核对数据再重试。', [xhr.status]);
    }
  };
  xhr.onerror = () => {
    restoreBusy.value = false;
    restoreErr.value = ui('连接中断，无法确认恢复结果。请先核对数据再重试。');
  };
  xhr.send(f);
}
/** 用口令恢复同一个文件（中文口令进不了原生请求头，按 URI 编码传，后端解码）。 */
function restoreWithPass(): void {
  if (!restoreFile.value || !restorePass.value) return;
  sendRestore(restoreFile.value, { 'X-OwlAgent-Backup-Passphrase': encodeURIComponent(restorePass.value) });
}
/** 口令忘了：钥匙不恢复、其余照常恢复（回执如实说密钥要重填）。 */
function restoreSkipKey(): void {
  if (!restoreFile.value) return;
  if (!window.confirm(ui('钥匙不恢复、其余数据照常恢复：恢复后模型、通道等密钥需要重新填一次。确定吗？'))) return;
  sendRestore(restoreFile.value, { 'X-OwlAgent-Restore-Skip-Key': '1' });
}
const {
  bk, bkFiles, bkDir, bkBusy, dirDirty, action, feedback, backupIssue, bkBadge, bkText, bkOverdue, bkTotal,
  bkPass1, bkPass2, loadBackup, saveSchedule, saveDir, resetDir, runNow, savePassphrase, removePassphrase,
  repairFile, deleteFile,
} = useBackupSettings(isAdmin, hostInSentence);
// 只等待当前控件，切换关键词或离开输入框后不再抢焦点。
const waitingForField = computed(() => {
  if (!query.value.trim()) return false;
  const { anchor, id } = current.value ?? {};
  if (id === 'backup') return action.value === 'load';
  if (anchor === 'update' || anchor === 'token') return !updateLoaded.value;
  if (anchor === 'proxy') return proxyState.value === 'loading';
  if (anchor === 'vpn') return vpnState.value === 'loading';
  if (anchor === 'startup') return startupState.value === 'loading';
  return false;
});
watch(waitingForField, (loading, wasLoading) => {
  if (wasLoading && !loading && query.value.trim()) locateSetting();
}, { flush: 'post' });

function canLeave() {
  if (restoreBusy.value) {
    window.alert(ui('正在恢复数据，请等待恢复完成后再离开设置。'));
    return false;
  }
  const drafts = [];
  if (dirDirty.value) drafts.push(ui('备份目录'));
  if (proxyDirty.value) drafts.push(ui('代理地址'));
  if (bkPass1.value || bkPass2.value) drafts.push(ui('备份口令'));
  if (vpnInput.value.trim()) drafts.push(ui('VPN 节点配置'));
  return !drafts.length || window.confirm(ui('{0}的修改尚未保存。要放弃修改并离开设置吗？', [drafts.join(uiLocale.value === 'en' ? ', ' : '、')]));
}
function closeSettings() {
  if (canLeave()) emit('close');
}

const backupBusy = ref(false);
const transferBusy = computed(() => backupBusy.value || restoreBusy.value);
const restoreBlocked = computed(() => transferBusy.value || bkBusy.value || dirDirty.value);
const backupMsg = ref('');
const backupErr = ref('');
// —— 备份与恢复（用户 2026-08-15：换电脑/重装/误删都有救；仅管理员）——
async function runBackup() {
  if (transferBusy.value || bkBusy.value) return;
  backupBusy.value = true;
  backupMsg.value = '';
  backupErr.value = '';
  try {
    const resp = await fetch('/api/admin/backup', { headers: { Authorization: `Bearer ${auth.token}` } });
    if (!resp.ok) {
      // 2026-09-20：打包改在后台线程做、失败时服务端还没开始发 zip，能回一句 JSON 说清原因——把这句原样告诉用户。
      const why = await resp.json().then((j: { error?: string }) => j?.error || '').catch(() => '');
      backupErr.value = why
        ? ui('备份没成功：{0}', [why])
        : ui('备份没成功（{0}）——数据太多时可先用「清理」瘦身，稍后再试', [resp.status]);
      return;
    }
    const blob = await resp.blob();
    const d = new Date();
    const p = (n: number): string => String(n).padStart(2, '0');
    saveBlob(blob, `OwlAgent备份-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.zip`);
    backupMsg.value = ui('已开始下载备份包（{0}）。请妥善保存，恢复时选择“一键恢复”。', [sizeText(blob.size)]);
  } catch (e) {
    backupErr.value = ui('备份没成功（{0}）——稍后再试', [(e as Error).message || ui('网络异常')]);
  } finally {
    backupBusy.value = false;
  }
}

// 首次进入分类时读取表单，保留未保存的输入。VPN 连接状态在每次进入时刷新。
const visited = new Set<SettingsItem['id']>();
watch(() => current.value?.id, page => {
  if (!page || !canConfigure.value) return;
  if (visited.has(page)) return;
  visited.add(page);
  if (page === 'network') void loadProxy();
  if (page === 'backup') void loadBackup();
  if (page === 'system') {
    void loadVersion();
    void loadDiskUsage();
    void loadAutostart();
  }
});
</script>
<template>
  <dialog ref="dialog" class="overlay settings-dialog nav-dialog" :style="{ height: viewportHeight }" role="dialog" aria-label="设置"
          v-backdrop-close="closeSettings" @cancel.self.prevent="closeSettings" @keydown.stop="onSettingsKey">
    <div class="panel cp-panel">
      <header class="ph">
        <strong><span class="nav-icon" aria-hidden="true" v-html="ICONS.gear"></span>设置</strong>
        <span class="result-status" role="status" aria-live="polite" aria-atomic="true">
          <template v-if="query.trim() && current">
            <span v-if="pages.length > 1 || results.length > 1" class="move-hint" aria-hidden="true">↑ ↓ 切换</span>
            {{ current.id === 'results' ? $ui('{0} / {1} 项操作', [active + 1, results.length]) : $ui(current.name) }}
          </template>
        </span>
        <LanguageSwitch v-if="!query.trim()" compact />
        <button type="button" class="x" aria-label="关闭" @click="closeSettings">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="m6 6 12 12M6 18 18 6" stroke="currentColor" stroke-linecap="round" stroke-width="1.8"/></svg>
        </button>
      </header>

      <nav class="settings-nav" aria-label="设置分类">
        <div class="settings-search">
          <span class="nav-icon cp-search-ic" aria-hidden="true" v-html="ICONS.search"></span>
          <input v-model="query" ref="searchBox" class="cp-input" type="text" role="searchbox" :aria-activedescendant="current ? selectedId : undefined"
                 placeholder="搜索" aria-label="搜索设置与工具" autocomplete="off" spellcheck="false"
                 enterkeyhint="search" aria-controls="settings-categories settings-content" :aria-keyshortcuts="hotkeyAria('Mod+F') + ' ' + hotkeyAria('Mod+K')"
                 @keydown.down="moveResult" @keydown.up="moveResult" @keydown.enter="enterSearch" />
          <kbd v-if="!query" class="search-key" aria-hidden="true">{{ hotkeyParts('Mod+F').join(' ') }}</kbd>
          <button v-if="query" class="cp-clear" type="button" aria-label="清空搜索" @click="clearSearch">×</button>
        </div>
        <div class="category-list" id="settings-categories">
          <div v-for="group in groups" :key="group.title" role="group" :aria-label="$ui(group.title || '最近使用')">
            <div v-if="group.title" class="group-name" aria-hidden="true">{{ $ui(group.title) }}</div>
            <button v-for="page in group.items" :key="page.id" class="category" type="button" :data-page="page.id" :id="'nav-' + page.id"
                    :aria-current="page.id === current?.id ? 'page' : undefined" aria-controls="settings-content" @click="selectPage(page.id)">
              <span class="nav-icon" aria-hidden="true" v-html="ICONS[page.icon]"></span>{{ $ui(page.name) }}
            </button>
          </div>
        </div>
        <select class="category-select" aria-label="选择设置分类" :value="current?.id" :disabled="!current"
                @change="selectPage(($event.target as HTMLSelectElement).value as SettingsItem['id'])">
          <optgroup v-for="group in groups.filter(g => g.items.length)" :key="group.title" :label="$ui(group.title || '常用')">
            <option v-for="page in group.items" :key="page.id" :value="page.id">{{ $ui(page.name) }}</option>
          </optgroup>
          <option v-if="!current" value="">无匹配项</option>
        </select>
      </nav>
      <div ref="content" class="settings-body" tabindex="-1" id="settings-content" role="region" :aria-label="$ui(current?.name || '搜索结果')">
        <div v-if="!current" class="search-empty cp-empty" role="status">
          <strong>没有找到相关设置或工具</strong>
          <button type="button" class="seg-b" @click="clearSearch">查看全部设置</button>
        </div>
        <template v-if="canConfigure">
        <div v-show="current?.id === 'display'">
          <LanguageSwitch v-if="keyword && current?.anchor === 'language'" data-entry="language" />
          <section class="sec appearance">
            <h2 class="sec-h">界面主题</h2>
            <div class="group">
              <div class="theme-options" role="group" aria-label="主题" data-entry="theme">
                <button v-for="theme in themes" :key="theme.key" class="theme-choice" type="button"
                        :aria-pressed="app.themeChoice === theme.key" @click="app.setTheme(theme.key)">
                  <span class="sample" :class="theme.key" aria-hidden="true">
                    <span class="sample-rail"><i></i><i></i><i></i></span>
                    <span class="sample-chat"><i></i><i></i><i></i><i></i></span>
                  </span>
                  <span class="theme-name">{{ $ui(theme.title) }}
                    <svg class="chosen" viewBox="0 0 18 18" width="17" height="17" aria-hidden="true">
                      <circle cx="9" cy="9" r="8.5" fill="currentColor"/>
                      <path v-if="app.themeChoice === theme.key" d="m5.5 9 2.5 2.5L13 6.5" stroke="var(--page-bg)" fill="none" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>
                    </svg>
                  </span>
                </button>
              </div>
            </div>
            <div class="group">
              <div class="row" data-entry="motion">
                <div class="row-l">
                  <div class="row-t">动效</div>
                  <div class="row-s">减少动效可关闭装饰动画，简化过渡。</div>
                </div>
                <div class="seg" role="group" aria-label="动效">
                  <button class="seg-b" :aria-pressed="!app.reduceMotion" @click="app.setReduceMotion(false)">标准</button>
                  <button class="seg-b" :aria-pressed="app.reduceMotion" @click="app.setReduceMotion(true)">减少</button>
                </div>
              </div>
              <div class="row" data-entry="size">
                <div class="row-l">
                  <div class="row-t">阅读字号</div>
                  <div class="row-s size-preview">对话正文预览</div>
                </div>
                <div class="seg size-options" role="group" aria-label="阅读字号">
                  <button v-for="size in readingSizes" :key="size.value" class="seg-b" type="button"
                    :aria-pressed="app.readingSize === size.value" @click="app.setReadingSize(size.value)">
                    {{ $ui(size.label) }} {{ size.value }}
                  </button>
                </div>
              </div>
              <div class="row" data-entry="density">
                <div class="row-l">
                  <div class="row-t">消息间距</div>
                  <div class="row-s">紧凑模式每屏显示更多消息。</div>
                </div>
                <div class="seg" role="group" aria-label="消息间距">
                  <button class="seg-b" :aria-pressed="!app.compact" @click="app.setCompact(false)">舒适</button>
                  <button class="seg-b" :aria-pressed="app.compact" @click="app.setCompact(true)">紧凑</button>
                </div>
              </div>
            </div>
          </section>
        </div>

        <div v-if="current?.id === 'voice'">
          <section data-entry="speech" class="sec">
            <h2 class="sec-h">朗读语音</h2>
            <div class="group">
              <div class="row">
                <div class="row-l">
                  <div class="row-t">自动朗读</div>
                  <div class="row-s">边回复边朗读，点击回复下方的“停止”即可结束。</div>
                </div>
                <div class="seg" role="group" aria-label="自动朗读">
                  <button class="seg-b" :aria-pressed="!app.autoSpeak" @click="app.setAutoSpeak(false)">{{ uiLocale === 'en' ? 'Off' : '关闭' }}</button>
                  <button class="seg-b" :aria-pressed="app.autoSpeak" @click="app.setAutoSpeak(true)">{{ uiLocale === 'en' ? 'On' : '开启' }}</button>
                </div>
              </div>
              <VoicePanel embedded />
            </div>
          </section>
          <section data-entry="mic" class="sec">
            <h2 class="sec-h">语音输入</h2>
            <div class="group">
              <div class="row">
                <div class="row-l">
                  <div class="row-t">麦克风语音输入</div>
                  <div class="row-s">{{ $ui('录音会发送到{0}。使用云端识别时，还会发给所选服务商。', [hostInSentence]) }}</div>
                </div>
                <div class="seg" role="group" aria-label="麦克风语音输入">
                  <button class="seg-b" :aria-pressed="!app.voiceInput" @click="app.setVoiceInput(false)">{{ uiLocale === 'en' ? 'Off' : '关闭' }}</button>
                  <button class="seg-b" :aria-pressed="app.voiceInput" @click="app.setVoiceInput(true)">{{ uiLocale === 'en' ? 'On' : '开启' }}</button>
                </div>
              </div>
            </div>
          </section>
        </div>

        <div v-show="current?.id === 'keys'">
          <section data-entry="keys" class="sec">
            <h2 class="sec-h">键盘快捷键</h2>
            <ul class="keys group">
              <li v-for="[label, ...keys] in shortcuts" :key="label">
                <span>{{ $ui(label) }}</span>
                <span class="kd">
                  <template v-for="(key, index) in keys" :key="key">
                    <span v-if="index && !appleKeys" class="plus">+</span><kbd>{{ key }}</kbd>
                  </template>
                </span>
              </li>
            </ul>
          </section>
        </div>

        <div v-show="current?.id === 'network'">
          <section data-entry="proxy" class="sec" v-if="isAdmin">
            <h2 class="sec-h">网络代理</h2>
            <div class="group">
              <div v-if="proxyState !== 'ready'" class="row-s state-line" role="status" data-testid="proxy-status">
                <template v-if="proxyState === 'failed'">
                  暂时无法读取代理设置。<button class="seg-b" type="button" @click="loadProxy(true)">重试</button>
                </template>
                <template v-else>正在读取代理设置…</template>
              </div>
              <template v-else>
                <div class="net-card">
                  <div class="row-t">代理地址</div>
                  <div class="row-s">{{ $ui('{0}访问海外模型和网页时使用此代理。留空并保存可取消手动设置。', [hostSubject]) }}</div>
                  <div class="proxy-box">
                    <input v-model="proxyInput" aria-label="代理地址" :disabled="proxySaving || vpnBusy" class="proxy-input" type="text" placeholder="http://127.0.0.1:7890" @keydown.enter="submitField($event, saveProxy)" />
                    <button class="seg-b on" :disabled="proxySaving || vpnBusy || !proxyDirty" @click="saveProxy">{{ proxySaving ? '保存中…' : '保存' }}</button>
                  </div>
                  <div v-if="proxyDirty && !proxySaving" class="row-s proxy-draft">
                    地址尚未保存 <button type="button" class="seg-b" @click="resetProxy">撤销修改</button>
                  </div>
                  <p v-if="proxySaved" class="backup-msg ok" role="status">代理设置已保存。</p>
                  <p v-if="proxyError" class="backup-msg err" role="alert">{{ proxyError }}</p>
                  <div v-if="proxyStatus.effective" class="row-s">{{ $ui('当前生效：{0}（来源：{1}）', [proxyStatus.effective, proxySource]) }}</div>
                  <div v-else-if="proxyStatus.source !== 'none'" class="row-s">当前生效：（无代理·全部直连）</div>
                  <div class="row-s" v-if="proxyStatus.unsupported">系统里开着的是{{ proxyStatus.unsupported === 'socks' ? ' SOCKS 代理' : '自动配置脚本（PAC）' }}，不能自动套用。要让海外模型走代理，请在上面填写一个 HTTP 代理地址。</div>
                </div>
              </template>
            </div>
          </section>
          <section data-entry="vpn" class="sec" v-if="isAdmin">
            <h2 class="sec-h">VPN 直连</h2>
            <p v-if="vpnError" role="alert" class="backup-msg err">{{ vpnError }}</p>
            <div class="group">
              <div v-if="vpnState !== 'ready'" class="row-s state-line" role="status" data-testid="vpn-status">
                <template v-if="vpnState === 'failed'">
                  暂时无法读取VPN 状态。<button class="seg-b" type="button" @click="loadVpn">重试</button>
                </template>
                <template v-else>正在读取VPN 状态…</template>
              </div>
              <template v-else>
                <template v-if="!vpn.connected">
                  <div class="net-card row" v-if="vpn.sysProxyStuck" data-testid="vpn-proxy-stuck">
                    <div class="row-l">
                      <div class="row-t">系统代理还没还原</div>
                      <div class="row-s">浏览器可能打不开网页，可以在这里再试一次。</div>
                    </div>
                    <button class="seg-b on" :disabled="vpnBusy || proxySaving" @click="changeVpn('disconnect')">{{ vpnBusy ? '处理中…' : '重试还原' }}</button>
                  </div>
                  <div class="net-card row" v-if="vpn.savedName">
                    <div class="row-l">
                      <div class="row-t">已断开 · 上次节点 {{ vpn.savedName }}</div>
                      <div class="row-s">已保存节点配置，可直接重连。</div>
                    </div>
                    <button class="seg-b on" :disabled="vpnBusy || proxySaving" @click="changeVpn('reconnect')">{{ vpnBusy ? '连接中…' : '一键重连' }}</button>
                  </div>
                  <div class="net-card">
                    <div class="row-t">{{ vpn.savedName ? '换节点' : '添加节点' }}</div>
                    <div class="row-s">上传二维码或粘贴 vless:// 配置，支持 TCP 明文和 TLS。</div>
                    <div class="proxy-box">
                      <button class="seg-b" :disabled="vpnBusy || proxySaving" @click="qrInput?.click()">上传二维码</button>
                      <input ref="qrInput" type="file" accept="image/*" style="display:none" @change="onQrFile" />
                      <input v-model="vpnInput" :disabled="vpnBusy || proxySaving" aria-label="VPN 节点配置" class="proxy-input" type="text" placeholder="vless://…" @keydown.enter="submitField($event, connectVpn)" />
                      <button class="seg-b on" :disabled="vpnBusy || proxySaving || !vpnInput.trim()" @click="connectVpn">{{ vpnBusy ? '连接中…' : '连接' }}</button>
                    </div>
                  </div>
                </template>
                <div class="vpn-card" v-if="vpn.connected">
                  <div class="vpn-head">
                    <span class="vpn-dot"></span>
                    <span class="vpn-title">已连接 · {{ vpn.name }}</span>
                    <div class="vpn-ops">
                      <button class="seg-b" :disabled="vpnTesting || vpnBusy" @click="testVpn">{{ vpnTesting ? '测试中…' : '测试连接' }}</button>
                      <button class="seg-b" :disabled="vpnBusy || vpnTesting || proxySaving" @click="changeVpn('disconnect')">{{ vpnBusy ? '断开中…' : '断开' }}</button>
                    </div>
                  </div>
                  <div class="vpn-meta">服务器 {{ vpn.server }} · 本地代理 {{ vpn.loopback }} · 海外模型和网页使用 VPN，国内服务直连</div>
                  <div class="vpn-rate" v-if="vpnRate">{{ vpnRate }}</div>
                  <div class="vpn-test" v-if="vpnTest" :class="{ bad: !vpnTestOk }">{{ vpnTest }}</div>
                  <div class="vpn-meta" v-if="vpn.sysProxy">系统代理已开启。断开 VPN 后将恢复原设置。</div>
                  <div class="vpn-meta" v-else-if="vpn.sysProxyNote">{{ vpn.sysProxyNote }}</div>
                </div>
              </template>
            </div>
          </section>
        </div>

        <div v-show="current?.id === 'backup'" data-entry="backup">
          <section v-if="isAdmin" class="sec">
            <h2 class="sec-h">数据与备份</h2>
            <div class="group">
              <div class="row">
                <div class="row-l">
                  <div class="row-t">下载与恢复</div>
                  <div class="row-s">一键备份会下载 ZIP 文件，包含对话、密钥、记忆、知识库和账号。</div>
                  <details class="migration"><summary>换电脑时还需要复制什么？</summary>
                    图片和视频需另行迁移。请复制数据目录下的 files 和 workspace 文件夹，并重新登录浏览器自动化所用的账号。
                  </details>
                </div>
                <div class="backup-seg">
                  <button class="seg-b backup-btn" :disabled="transferBusy || bkBusy" @click="runBackup">
                    {{ backupBusy ? '正在打包…' : '一键备份' }}
                  </button>
                  <button class="seg-b restore-btn" data-entry="restore" :disabled="restoreBlocked" @click="pickRestore">
                    {{ restoreBusy ? (restorePct < 100 ? `上传中 ${restorePct}%` : '恢复中…') : '一键恢复' }}
                  </button>
                </div>
              </div>
              <input
                ref="restoreInput"
                type="file"
                accept=".zip"
                style="display: none"
                @change="onRestoreFile"
              />
              <p v-if="backupMsg" class="backup-msg ok">{{ backupMsg }}</p>
              <p v-if="backupErr" class="backup-msg err">{{ backupErr }}</p>
              <p v-if="restoreMsg" class="backup-msg ok">{{ restoreMsg }}</p>
              <p v-if="restoreErr" class="backup-msg err">{{ restoreErr }}</p>
              <div v-if="restoreNeedsPass" class="bk-row" data-testid="restore-pass-row">
                <input class="bk-inp bk-pass" type="password" autocomplete="off" data-testid="restore-pass" v-model="restorePass" placeholder="这份备份的备份口令" @keydown.enter="submitField($event, restoreWithPass)" />
                <button class="seg-b" data-testid="restore-with-pass" :disabled="restoreBlocked || !restorePass" @click="restoreWithPass">用口令恢复</button>
                <button class="seg-b" data-testid="restore-skip-key" :disabled="restoreBlocked" @click="restoreSkipKey">钥匙不恢复、其余照常恢复</button>
              </div>
              <p class="row-s restore-hint">恢复时选择一键备份生成的 ZIP 文件。系统会先保存当前数据的快照。</p>
            </div>
            <div class="bk-block">
              <div class="bk-h">
                每日自动备份
                <span v-if="bk" :class="bkBadge" data-testid="backup-badge">{{ bkText }}</span>
              </div>
              <p v-if="bkOverdue" class="bk-hint">{{ bk?.lastPackedAt ? '已超过提醒天数，建议立即备份。' : '可在下方选择目录，开始首次备份。' }}</p>
              <div v-if="backupIssue" role="status" class="backup-msg err" data-testid="backup-unavailable">
                {{ backupIssue }} <button type="button" class="seg-b" @click="loadBackup">重试</button>
              </div>
              <p v-if="action === 'load'" class="bk-hint" role="status">正在读取备份设置…</p>
              <fieldset v-if="bk" class="bk-fields" :disabled="bkBusy || transferBusy" aria-label="自动备份">
                <div class="bk-row schedule-line" data-entry="schedule">
                  <label class="bk-lab">
                    <input
                      type="checkbox"
                      data-testid="backup-auto-toggle"
                      :checked="!!bk?.enabled"
                      @change="saveSchedule('enabled', $event.target)"
                    />
                    每天备份
                  </label>
                </div>
                <div class="bk-row schedule-line" data-entry="time">
                  <span>时间</span>
                  <span class="bk-lab">
                    <input class="bk-inp bk-num" type="number" min="0" max="23" aria-label="备份小时" data-testid="backup-hour"
                      :value="bk?.hour ?? 3" @change="saveSchedule('hour', $event.target)" />
                    :
                    <input class="bk-inp bk-num" type="number" min="0" max="59" data-entry="minute" aria-label="备份分钟" data-testid="backup-minute"
                      :value="bk?.minute ?? 17" @change="saveSchedule('minute', $event.target)" />
                  </span>
                </div>
                <div class="bk-row schedule-line" data-entry="single">
                  <label class="bk-lab" title="每次备份只保留最新的一份：新的一份写好、确认完好之后才删旧的">
                    <input
                      type="checkbox"
                      :disabled="!bk.single && (dirDirty || !!backupIssue)"
                      data-testid="backup-single"
                      :checked="!!bk?.single"
                      @change="saveSchedule('single', $event.target)"
                    />
                    仅留最新一份
                  </label>
                </div>
                <div v-if="!bk?.single" class="bk-row schedule-line" data-entry="keep">
                  <span>保留</span>
                  <span class="bk-lab">
                    <input class="bk-inp bk-num" type="number" min="1" max="999" aria-label="保留份数" data-testid="backup-keep"
                      :value="bk?.keep ?? 4" @change="saveSchedule('keep', $event.target)" />
                    份
                  </span>
                </div>
                <div class="bk-row schedule-line" data-entry="reminder">
                  <label for="backup-reminder">备份提醒</label>
                  <span class="bk-lab">超过
                    <input class="bk-inp bk-num" type="number" min="1" max="90" id="backup-reminder" aria-label="提醒天数" data-testid="backup-overdue"
                      :value="bk?.overdueDays ?? 7" @change="saveSchedule('overdueDays', $event.target)" />
                    天未备份
                  </span>
                </div>
                <p v-if="feedback?.area === 'schedule'" role="status" class="backup-msg" :class="feedback.failed ? 'err' : 'ok'">{{ feedback.text }}</p>
                <div class="dir-group" data-entry="directory">
                  <div class="bk-h">
                    备份目录
                    <span class="dir-status" :class="{ dirty: dirDirty }">{{ dirDirty ? '未保存' : serviceHost }}</span>
                  </div>
                  <div class="bk-row dir-line">
                    <input class="bk-inp bk-dir" type="text" aria-label="备份目录" data-testid="backup-dir" v-model="bkDir" @keydown.enter="submitField($event, saveDir)" :placeholder="'例如 ' + hostText.backup" />
                    <button class="seg-b dir-save" data-testid="backup-dir-save" :disabled="!dirDirty || !bkDir.trim()" @click="saveDir">{{ action === 'directory' ? '保存中…' : '保存目录' }}</button>
                    <button v-if="dirDirty" class="seg-b" data-testid="backup-dir-reset" @click="resetDir">撤销修改</button>
                    <button v-else class="seg-b" data-entry="run" data-testid="backup-run-now" @click="runNow">{{ action === 'run' ? '正在备份…' : '立即备份' }}</button>
                  </div>
                  <p v-if="dirDirty" class="bk-hint" role="status">
                    {{ $ui('{0}仍使用 {1}。保存或撤销修改后可操作备份文件。', [hostSubject, bk.targetDir]) }}
                  </p>
                  <template v-else>
                    <p v-if="bk?.targetDirIsDefault" class="bk-hint">备份目录还没指定，当前使用默认位置。建议把备份存到另一块硬盘。</p>
                  </template>
                  <p v-if="feedback?.area === 'directory' || feedback?.area === 'run'" role="status" class="backup-msg" :class="feedback.failed ? 'err' : 'ok'">{{ feedback.text }}</p>
                  <p v-if="bk.lastError" class="backup-msg err">上次备份失败，{{ bk.lastError }}</p>
                </div>
                <details class="backup-group" data-entry="password">
                  <summary>
                    备份口令
                    <span>{{ bk.keyProtection === 'sealed' ? '已设置' : bk.keyProtection === 'plain' ? '未设置' : bk.keyProtection === 'stale' ? '需重设' : '状态未知' }}</span>
                  </summary>
                  <div class="bk-row key-line" data-testid="backup-key-row">
                    <template v-if="bk?.keyProtection === 'sealed'">
                      <span class="bk-hint" data-testid="backup-key-sealed">已设置，备份包中的密钥已加密。</span>
                      <button class="seg-b" data-testid="backup-pass-clear" @click="removePassphrase">清除口令</button>
                    </template>
                    <template v-else>
                      <input class="bk-inp bk-pass" type="password" autocomplete="new-password" aria-label="设置备份口令" data-testid="backup-pass-1" v-model="bkPass1" placeholder="设置口令" />
                      <input class="bk-inp bk-pass" type="password" autocomplete="new-password" aria-label="确认备份口令" data-testid="backup-pass-2" v-model="bkPass2" placeholder="确认口令" />
                      <button class="seg-b" data-testid="backup-pass-save" :disabled="!bkPass1 || !bkPass2" @click="savePassphrase">{{ action === 'password' ? '正在设置…' : '设置口令' }}</button>
                    </template>
                  </div>
                </details>
                <p v-if="bk.keyProtection === 'plain'" class="bk-hint key-note" data-testid="backup-key-plain">
                  备份包含明文解密密钥。拿到文件的人可以解密模型和通道密钥。建议设置口令并妥善保管。
                </p>
                <p v-if="bk.keyProtection === 'stale'" class="backup-msg err" data-testid="backup-key-stale">
                  主密钥已更换，原口令保护已失效。当前备份包含明文密钥，请重新设置备份口令。
                </p>
                <p v-if="feedback?.area === 'password'" role="status" class="backup-msg" :class="feedback.failed ? 'err' : 'ok'">{{ feedback.text }}</p>
                <details v-if="!backupIssue" class="backup-group" data-entry="files">
                  <summary>
                    备份文件
                    <span data-testid="backup-total">{{ bkTotal.count }} 个 · {{ sizeText(bkTotal.bytes) }}</span>
                  </summary>
                  <p class="bk-hint">{{ serviceHost }} · {{ bk.targetDir }}</p>
                  <p v-if="!bkFiles.length" class="bk-hint">此目录还没有备份文件。</p>
                  <p v-if="feedback?.area === 'files'" role="status" class="backup-msg" :class="feedback.failed ? 'err' : 'ok'">{{ feedback.text }}</p>
                  <ul v-if="bkFiles.length" class="bk-files">
                    <li v-for="f in bkFiles" :key="f.name" class="bk-file">
                      <span class="bk-fname">{{ f.name }}</span>
                      <span class="bk-fmeta">{{ sizeText(f.size) }}</span>
                      <template v-if="f.legacyBroken">
                        <span class="bk-flag">外部解压工具打不开</span>
                        <button class="bk-fixbtn" :disabled="dirDirty" data-testid="backup-repair" @click="repairFile(f)">一键修复</button>
                        <span class="bk-hint">旧版备份内容完好。修复只补齐文件末尾的目录长度，包里的数据一个字节都不动。</span>
                      </template>
                      <button class="bk-fixbtn bk-delbtn" :aria-label="'删除 ' + f.name" :disabled="dirDirty" data-testid="backup-delete" @click="deleteFile(f)">删除</button>
                    </li>
                  </ul>
                </details>
              </fieldset>
            </div>
          </section>
        </div>

        <div v-show="current?.id === 'system'">
          <section data-entry="access" class="sec" data-testid="access-info">
            <h2 class="sec-h">运行环境</h2>
            <div class="group"><div class="row"><div class="row-l">
              <div class="row-t">
                {{ localAccess ? '本机访问' : '远程访问' }}<template v-if="upd.deployment"> · {{ upd.deployment === 'cloud' ? '云端部署' : '桌面部署' }}</template>
              </div>
              <div class="row-s">{{ localAccess ? '本地模型、文件和后台任务在这台电脑上运行。' : '本地模型和后台任务在服务器上运行。代理、开机启动和备份目录也作用于服务器。' }}</div>
              <div v-if="micProblem" role="status" class="row-s">{{ micProblem }}</div>
            </div></div></div>
          </section>
          <section data-entry="startup" v-if="isAdmin" class="sec">
            <h2 class="sec-h">开机自启</h2>
            <div class="group">
              <div v-if="startupState !== 'ready'" class="row-s state-line" role="status" data-testid="startup-status">
                <template v-if="startupState === 'failed'">
                  暂时无法读取启动设置。<button class="seg-b" type="button" @click="loadAutostart">重试</button>
                </template>
                <template v-else>正在读取启动设置…</template>
              </div>
              <template v-else>
                <div class="row">
                  <div class="row-l">
                    <div class="row-t">{{ autostartInfo.title }}</div>
                    <div class="row-s" :title="autostart.taskError || ''">{{ autostartInfo.hint }}</div>
                    <p v-if="startupError" class="backup-msg err" role="alert">{{ startupError }}</p>
                  </div>
                  <div class="seg" role="group" aria-label="开机自启">
                    <button class="seg-b" :aria-pressed="!autostart.on && !autostart.unknown" :disabled="autostartBusy || !autostart.supported" @click="setAutostart(false)">{{ uiLocale === 'en' ? 'Off' : '关闭' }}</button>
                    <button class="seg-b" :aria-pressed="autostart.on && !autostart.unknown" :disabled="autostartBusy || !canEnableAutostart(autostart)" @click="setAutostart(true)">{{ uiLocale === 'en' ? 'On' : '开启' }}</button>
                  </div>
                </div>
              </template>
            </div>
          </section>
          <section data-entry="about" class="sec about">
            <h2 class="brand-tag"><OwlSign />OwlAgent</h2>
            <div class="group">
              <div v-if="version || dataRootText" class="about-lines">
                <div v-if="version" class="brand-ver">{{ buildInfo ? $ui('当前版本 v{0}（{1}）', [version, buildInfo]) : $ui('当前版本 v{0}', [version]) }}</div>
                <div v-if="dataRootText" class="brand-ver" data-testid="about-data-root">{{ dataRootText }}</div>
              </div>
              <div v-if="isAdmin" class="upd" data-entry="update" data-testid="about-update">
                <div v-if="!updateLoaded" class="brand-ver" role="status">正在读取更新状态…</div>
                <div v-else-if="updateUnavailable" class="brand-ver upd-unavailable" data-testid="update-unavailable" role="status">
                  <div>{{ updMissed ? '暂时无法获取最新进度。重试只会刷新状态。' : '暂时无法读取更新状态。' }}</div>
                  <div v-if="updMissed && upd.download.state !== 'idle'">{{ updDownloadText }}</div>
                  <button type="button" class="seg-b" :disabled="updReading" @click="loadUpdate">{{ updReading ? '正在重试…' : '重试' }}</button>
                </div>
                <div v-else-if="!publicUpdates" class="brand-ver" role="status" data-testid="update-legacy">
                  服务端仍为旧版。请先手动升级 OwlAgent，再刷新页面。
                </div>
                <template v-else>
                  <div v-if="upd.last || !updDownloadText" class="brand-ver upd-release" :class="{ 'upd-error': upd.last && !upd.last.ok }" role="status">
                    <template v-if="upd.last">{{ releaseSummary(upd.last, upd.platform) }}</template>
                    <template v-else-if="upd.platform === 'darwin'">请从 GitHub 发布页下载与芯片匹配的 macOS 便携包，按说明手动升级。</template>
                    <template v-else>公开更新无需令牌。</template>
                    <div v-if="updSize && !updDownloadText && !updateAction">{{ $ui('升级包 {0}，将保存到{1}。', [updSize, serviceHost]) }}</div>
                  </div>
                  <div class="upd-row">
                    <button class="seg-b" type="button" :disabled="updBusy" @click="checkUpdate">{{ updateAction === 'check' ? '正在检查…' : '检查更新' }}</button>
                    <button v-if="upd.platform !== 'darwin' && upd.last?.ok && upd.last.newer && upd.last.pick" class="seg-b" :class="{ on: upd.download.state !== 'done' }"
                            type="button" :disabled="updBusy" @click="downloadUpdate">{{ updDownloadLabel }}</button>
                    <a v-if="releaseUrl" :href="releaseUrl" target="_blank" rel="noopener noreferrer" class="upd-link" data-testid="update-releases">GitHub 发布页</a>
                  </div>
                  <div v-if="updDownloadText" class="upd-info">
                    <progress v-if="updPercent != null" :value="updPercent" max="100" aria-label="升级包下载进度" :aria-valuetext="updDownloadText"></progress>
                    <div class="brand-ver" data-testid="about-update-download" :class="{ 'upd-error': upd.download.state === 'error' }"
                         :role="upd.download.state === 'downloading' ? undefined : 'status'">{{ updDownloadText }}</div>
                    <div v-if="updMissed" class="brand-ver" role="status">进度同步中断，正在自动重试。</div>
                    <div v-else-if="updCopy && !localAccess" class="brand-ver">请在运行 OwlAgent 的服务器上安装。</div>
                  </div>
                  <div v-if="updCopy" class="upd-row">
                    <button class="seg-b on" type="button" @click="copyUpdate">{{ $ui('复制{0}', [updCopy.name]) }}</button>
                    <span class="brand-ver" role="status">{{ updMsg }}</span>
                  </div>
                  <details class="update-preferences" data-entry="token" :open="current?.anchor === 'token'">
                    <summary>自动检查更新</summary>
                    <div class="upd-row">
                      <button type="button" class="seg-b" role="switch" :aria-checked="!!upd.automatic" :class="{ on: upd.automatic }"
                              data-testid="update-automatic" aria-label="每日自动检查更新" :disabled="updBusy"
                              @click="setAutomatic">{{ updateAction === 'automatic' ? '保存中…' : upd.automatic ? '已开启' : '已关闭' }}</button>
                      <span class="brand-ver">开启后每天匿名检查一次，不会自动下载或安装。</span>
                    </div>
                  </details>
                  <div v-if="updMsg && !updCopy" class="brand-ver" role="status">{{ updMsg }}</div>
                </template>
              </div>
            </div>
          </section>
        </div>
        </template>
        <section v-if="current?.actions.length" class="action-list" :class="{ related: current.anchor }">
          <h2 class="sec-h cp-group">{{ $ui(current.anchor ? '相关操作' : current.name) }}</h2>
          <div class="group">
            <button v-for="(c, i) in current.actions" :key="c.key" type="button" class="cp-item"
                    :id="'cmd-' + c.key" :data-command="c.key" :class="{ active: results.length && i === active, 'cp-logout': c.key === 'act:logout' }"
                    @click="run(c)">
              <span class="cp-ic nav-icon" aria-hidden="true" v-html="c.icon || ICONS.command"></span>
              <span class="cp-copy">
                <span class="cp-label">{{ c.label }}</span>
                <span v-if="c.hint" class="cp-hint">{{ c.hint }}</span>
              </span>
              <span v-if="c.danger" class="cp-danger-badge">需确认</span>
              <svg v-else width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                <path d="m9 5 7 7-7 7" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8"/>
              </svg>
            </button>
          </div>
        </section>
      </div>
    </div>
  </dialog>
</template>

<style scoped src="../styles/navigation-dialog.css"></style>
<style scoped>
.cp-panel { background: var(--dialog-surface); }
.cp-search-ic { color: var(--fg); }
.cp-input::placeholder { color: var(--fg-dim); opacity: 1; }
.cp-input:placeholder-shown { text-overflow: ellipsis; } /* 320 宽时提示文字放不下 */
/* 一组设置放一张卡片，行与行之间一条细线，左边名称、右边控件。 */
.group { padding: 0 16px; border-radius: var(--ui-radius); background: var(--tile-bg); }
.group + .group { margin-top: 14px; }
.group > * + :is(.row, .net-card, .upd) { border-top: 1px solid var(--line-soft); }
.sec + .sec, .action-list.related { margin-top: 26px; }
.group > .voice-embed { padding-bottom: 16px; }
.cp-group { color: var(--fg); }
.action-list .group { padding: 0; overflow: hidden; }
.cp-item {
  display: flex;
  gap: 12px;
  align-items: center;
  padding: 9px 16px;
  min-height: 56px;
  width: 100%;
  background: transparent;
  color: var(--fg);
  border: 0;
  font: inherit;
  cursor: pointer;
  text-align: left;
}
.cp-item + .cp-item { border-top: 1px solid var(--line-soft); }
.cp-item:hover { background: color-mix(in srgb, var(--fg) 4%, transparent); }
.panel .cp-item:focus-visible { outline-offset: -2px; border-radius: var(--ui-radius); }
.cp-ic { color: var(--fg); width: 32px; height: 32px; background: var(--chip-bg); border-radius: var(--control-radius); }
.cp-ic :deep(svg) { width: 18px; height: 18px; }
.cp-item.active .cp-ic { color: var(--accent); }
.cp-item > svg { flex: none; color: var(--fg-dim); }
.cp-copy { display: grid; gap: 2px; flex: 1; min-width: 0; }
.cp-label { font-size: var(--font-control); font-weight: 500; }
.cp-hint { font-size: var(--font-caption); color: var(--fg-dim); }
.cp-danger-badge {
  flex: none;
  padding: 2px 9px;
  border-radius: 999px;
  color: var(--danger);
  background: color-mix(in srgb, var(--danger) 9%, transparent);
  font-size: 12px;
}
/* 这一行变灰时，红字再叠淡红底看不清，改垫卡片底色。 */
.cp-item:is(:hover, .active) .cp-danger-badge { background: var(--tile-bg); }
.cp-empty { color: var(--fg); font-size: var(--font-control); }
.cp-logout { color: var(--fg); }
.cp-item.active { background: var(--nav-active); }
/* 搜索命中的那一项，左边加一条蓝线。 */
[data-match] { position: relative; }
[data-match]::before {
  content: '';
  position: absolute;
  inset: 6px auto 6px -10px;
  width: 3px;
  border-radius: 2px;
  background: var(--ink);
}
.theme-options { display: grid; grid-template-columns: repeat(3, minmax(0,1fr)); gap: 16px; padding: 16px 0 6px; }
.theme-choice { display: flex; flex-direction: column; color: inherit; background: transparent; border: none; font: inherit; cursor: pointer; padding: 0; border-radius: 12px; }
.sample {
  --preview: #fff;
  --rail-tone: #f5f5f7;
  --stroke: #dededf;
  --text-tone: #b9b9be;
  --mark: #0071e3;
  display: grid;
  grid-template-columns: 26% 1fr;
  height: 112px;
  border: 1px solid var(--glass-border);
  border-radius: 11px;
  background: var(--preview);
  overflow: hidden;
}
.sample.dark {
  --preview: #1c1c1e;
  --rail-tone: #2a2a2c;
  --stroke: #47474a;
  --text-tone: #8e8e93;
  --mark: #0a84ff;
}
/* 跟随系统：左半浅色、右半深色。 */
.sample.auto {
  background: linear-gradient(105deg, #fff 58%, #1c1c1e 58.4%);
}
.theme-choice:hover .sample { border-color: var(--ink); }
.theme-choice[aria-pressed=true] .sample { outline: 2px solid var(--ink); outline-offset: 2px; }
.sample-rail { padding: 14px 14%; border-right: 1px solid var(--stroke); background: var(--rail-tone); }
.sample i { display: block; border-radius: 5px; background: var(--stroke); height: 5px; }
.sample-rail i:first-child { width: 12px; height: 12px; margin-bottom: 16px; background: var(--mark); }
.sample-rail i + i { margin-top: 8px; }
.sample-rail i:last-child { width: 75%; }
.sample-chat { padding: 15px 12% 11px; display: flex; flex-direction: column; }
.sample-chat i:first-child { width: 51%; height: 18px; border-radius: 8px 8px 2px 8px; align-self: flex-end; }
.sample-chat i:nth-child(2) { width: 88%; margin: 12px 0 6px; background: var(--text-tone); }
.sample-chat i:nth-child(3) { width: 62%; background: var(--text-tone); }
.sample-chat i:last-child {
  height: 21px;
  margin-top: auto;
  border-radius: 7px;
  border: 1px solid var(--stroke);
  background: radial-gradient(circle 4px at calc(100% - 10px) center, var(--mark) 96%, transparent);
}
.theme-name { display: flex; align-items: center; justify-content: space-between; padding: 10px 1px 7px; font-weight: 500; }
.chosen { flex: none; color: var(--glass-border); }
.theme-choice[aria-pressed=true] .theme-name, .theme-choice[aria-pressed=true] .chosen { color: var(--ink); font-weight: 600; }
.row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  min-height: 46px;
  padding: 12px 0;
}
.row > .seg-b { flex: none; }
.row-l {
  min-width: 0;
}
.row-t {
  font-weight: 500;
  font-size: var(--font-control);
  color: var(--fg);
}
.row-s {
  font-size: var(--font-caption);
  line-height: 1.55;
  color: var(--fg-dim);
  margin-top: 2px;
}
.state-line { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 46px; margin: 0; padding: 7px 0; }
.seg {
  flex: 0 0 auto;
  display: flex;
  gap: 2px;
  padding: 2px;
  border-radius: 10px;
  background: var(--chip-bg);
}
/* 单独放的按钮是胶囊，装进 .seg 槽里的才是分段选择。 */
.seg-b {
  min-height: 32px;
  padding: 5px 14px;
  border: 0;
  border-radius: var(--button-radius);
  background: var(--chip-bg);
  color: var(--fg);
  font-family: inherit;
  font-weight: 500;
  font-size: var(--font-caption);
  cursor: pointer;
  transition: color 0.15s, background 0.15s;
}
.seg .seg-b { min-height: 28px; padding: 4px 13px; border-radius: 8px; background: transparent; }
.seg-b:disabled { opacity: .55; cursor: default; }
.panel .seg-b:not(:disabled, .on, .backup-btn, .dir-save, [aria-pressed=true]):hover { background: var(--chip-hover); }
.seg .seg-b[aria-pressed=true] {
  color: var(--fg);
  background: var(--segment-on);
  box-shadow: var(--segment-shadow);
  font-weight: 600;
}
.seg-b[aria-pressed] { min-width: 75px; white-space: nowrap; }
/* 蓝底只给眼下点得动的那一个，点不动时退回灰底。 */
.seg-b.backup-btn, .seg-b:is(.on, .dir-save):enabled { color: #fff; background: var(--primary-fill); font-weight: 600; }
.seg-b:is(.on, .backup-btn, .dir-save):enabled:hover { background: var(--primary-hover); }
@media (min-width: 571px) { .appearance .seg { display: grid; grid-template-columns: 1fr 1fr; } }
.panel input::placeholder { color: var(--fg-dim); opacity: 1; }
.proxy-input, .bk-inp {
  min-width: 0;
  min-height: 36px;
  padding: 6px 11px;
  border: 1px solid var(--glass-border);
  border-radius: var(--control-radius);
  background: var(--input-bg);
  color: var(--fg);
  font-family: inherit;
  font-size: var(--font-control);
}
.panel :is(.proxy-input, .bk-inp):focus-visible {
  outline: 2px solid transparent;
  border-color: color-mix(in srgb, var(--primary-fill) 70%, transparent);
  box-shadow: var(--focus-ring);
}
.net-card, .vpn-card { padding: 12px 0; }
.net-card > .row-s ~ .row-s { margin-top: 8px; }
.proxy-box { display: flex; gap: 8px; align-items: center; margin-top: 10px; }
.proxy-box input.proxy-input { flex: 1; }
.proxy-box .seg-b { min-height: 36px; }
.vpn-head { display: flex; flex-wrap: wrap; align-items: center; gap: 9px; }
.vpn-ops { display: flex; flex-wrap: wrap; gap: 8px; margin-left: auto; }
.vpn-dot {
  width: 9px; height: 9px; border-radius: 50%; flex: 0 0 auto;
  background: var(--ok);
}
.vpn-title { font-size: var(--font-control); color: var(--fg); font-weight: 600; }
.vpn-meta, .vpn-rate, .vpn-test { margin-top: 7px; font-size: var(--font-caption); line-height: 1.55; color: var(--fg-dim); }
.vpn-rate { color: var(--action-ink); font-variant-numeric: tabular-nums; }
.vpn-test { color: var(--ok); }
.vpn-test.bad { color: var(--danger); }
.backup-seg {
  display: flex;
  flex-shrink: 0;
  gap: 8px;
}
.backup-msg {
  margin: 6px 0 0;
  font-size: var(--font-caption);
  line-height: 1.6;
}
.backup-msg.ok {
  color: var(--ok);
}
.backup-msg.err {
  color: var(--danger);
}
.sec > .backup-msg { margin: 0 0 10px; }
.group > :is(.backup-msg, .restore-hint), .bk-fields > p { margin: 0; padding-bottom: 12px; }
.bk-block { margin-top: 26px; }
.bk-block > :is(.bk-hint, .backup-msg) { margin: 0 0 10px; }
.bk-h {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  font-weight: 500;
}
.bk-block > .bk-h { margin-bottom: 10px; font-size: 15px; font-weight: 600; }
.bk-fields { min-width: 0; margin: 0; padding: 0 16px; border: 0; border-radius: var(--ui-radius); background: var(--tile-bg); }
.bk-fields > :is(.bk-row, .dir-group, .backup-group):not(:first-child) { border-top: 1px solid var(--line-soft); }
.bk-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin: 0 0 12px;
  font-size: var(--font-caption);
}
.bk-lab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--fg-dim);
}
.schedule-line { justify-content: space-between; min-height: 48px; margin: 0; padding: 5px 0; }
.schedule-line, .schedule-line .bk-lab { font-size: var(--font-control); color: var(--fg); }
/* 开关写在文字前面，读屏先报状态；画面上仍放在最右边。 */
.schedule-line label.bk-lab { flex: 1; flex-direction: row-reverse; justify-content: space-between; gap: 12px; min-height: 38px; cursor: pointer; }
.schedule-line input[type=checkbox] {
  appearance: none;
  flex: none;
  display: grid;
  place-items: center start;
  width: 40px;
  height: 24px;
  border: 0;
  padding: 2px;
  margin: 0;
  background: var(--switch-off);
  border-radius: 999px;
  cursor: inherit;
  transition: background .18s;
}
.schedule-line input[type=checkbox]::before {
  content: '';
  width: 20px;
  height: 20px;
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 1px 3px #0000003d;
  transition: transform .18s;
}
.schedule-line input:checked { background: var(--switch-on); }
.schedule-line input:checked::before { transform: translateX(16px); }
.schedule-line label:has(input:disabled) { color: var(--fg-dim); cursor: default; }
@media (forced-colors: active) {
  .schedule-line input[type=checkbox] { appearance: auto; }
  .schedule-line input[type=checkbox]::before { content: none; }
}
.bk-fields :disabled { cursor: default; }
.bk-num { width: 60px; text-align: center; font-variant-numeric: tabular-nums; }
.bk-pass { width: 150px; }
.bk-dir { flex: 1; min-width: min(220px, 100%); }
.dir-group { padding: 13px 0 12px; }
.dir-line { margin: 10px 0 0; }
.dir-line .seg-b { min-height: 36px; white-space: nowrap; }
.dir-status, .backup-group summary span {
  color: var(--fg-dim);
  font-size: var(--font-caption);
  font-weight: 400;
}
.dir-status.dirty { color: var(--ink); font-weight: 600; }
.backup-group summary {
  display: flex;
  align-items: center;
  gap: 9px;
  min-height: 46px;
  cursor: pointer;
  list-style: none;
  font-weight: 500;
}
.backup-group summary::-webkit-details-marker { display: none; }
.backup-group summary span { margin-left: auto; }
.backup-group summary::after {
  content: '';
  width: 6px;
  height: 6px;
  border-top: 1.5px solid currentColor;
  border-right: 1.5px solid currentColor;
  transform: rotate(45deg);
  margin-right: 4px;
  color: var(--fg-dim);
}
.backup-group[open] summary::after { transform: rotate(135deg); }
.backup-group > .bk-hint { margin: 0 0 8px; }
.key-line { margin-top: 2px; }
.key-line .bk-pass { flex: 1; min-width: 0; }
.key-line .bk-hint { flex: 1; margin: 0; }
.bk-hint, .backup-msg { overflow-wrap: anywhere; }
.bk-hint {
  color: var(--fg-dim);
  font-size: var(--font-caption);
  line-height: 1.6;
  margin: 6px 0 0;
}
/* scoped-style-gate: allow bk-badge red warn off — 徽章类名由 utils/backupfmt.ts 的 badgeClass() 算出来（模板写的是 :class="bkBadge"），判据与配色只留一处真源，字面量不在本 SFC 里 */
.bk-badge {
  font-weight: 500;
  display: inline-block;
  padding: 2px 9px;
  border-radius: 999px;
  font-size: 12px;
}
.bk-badge.ok {
  background: color-mix(in srgb, var(--ok) 13%, transparent);
  color: var(--ok);
}
.bk-badge.warn {
  background: color-mix(in srgb, var(--warn) 14%, transparent);
  color: var(--warn);
}
.bk-badge.red {
  background: color-mix(in srgb, var(--danger) 9%, transparent);
  color: var(--danger);
}
.bk-badge.off {
  background: var(--chip-bg);
  color: var(--fg-dim);
}
.bk-files {
  list-style: none;
  margin: 0;
  padding: 0 0 6px;
}
.bk-file {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 8px 0;
  border-top: 1px solid var(--line-soft);
  font-size: var(--font-caption);
}
.bk-fname {
  flex: 1 1 55%;
  overflow-wrap: anywhere;
}
.bk-fmeta {
  color: var(--fg-dim);
  font-variant-numeric: tabular-nums;
}
/* 文件名、大小、删除排一行；打不开的旧备份，说明和修复按钮排到下面。 */
.bk-delbtn { order: 1; }
.bk-flag { order: 2; flex: 1 1 60%; color: var(--warn); }
.bk-fixbtn:not(.bk-delbtn) { order: 3; }
.bk-file > .bk-hint { order: 4; flex-basis: 100%; margin: 0; }
.bk-fixbtn {
  min-height: 30px;
  padding: 4px 13px;
  border: 0;
  border-radius: var(--button-radius);
  background: var(--chip-bg);
  color: var(--fg);
  cursor: pointer;
  font-family: inherit;
  font-size: var(--font-caption);
  font-weight: 500;
}
.bk-fixbtn:enabled:hover { background: var(--chip-hover); }
.bk-fixbtn:disabled { opacity: .5; cursor: default; }
.bk-delbtn {
  margin-left: auto;
  color: var(--danger);
  background: color-mix(in srgb, var(--danger) 9%, transparent);
}
.bk-delbtn:enabled:hover { background: color-mix(in srgb, var(--danger) 11%, transparent); }
.brand-ver {
  font-size: var(--font-caption);
  line-height: 1.6;
  color: var(--fg-dim);
}
.migration { margin-top: 7px; color: var(--fg-dim); font-size: var(--font-caption); }
.migration summary { cursor: pointer; color: var(--ink); }
.keys { list-style: none; margin: 0; }
.keys li, .kd { display: flex; align-items: center; gap: 7px; }
.keys li { justify-content: space-between; min-height: 44px; padding: 8px 0; }
.keys li + li { border-top: 1px solid var(--line-soft); }
.keys kbd { min-width: 28px; font-family: var(--ui-font); text-align: center; }
.plus { color: var(--fg-dim); font-size: 12px; }
.brand-tag { display: flex; align-items: center; gap: 8px; font-size: 17px; font-weight: 600; margin: 0 0 12px; }
.about-lines { padding: 12px 0; }
.about-lines .brand-ver + .brand-ver { margin-top: 3px; }
.upd { padding: 12px 0; display: flex; flex-direction: column; gap: 9px; overflow-wrap: anywhere; }
.upd-info { display: grid; gap: 5px; font-variant-numeric: tabular-nums; }
.upd .brand-ver { color: var(--fg); }
.upd .brand-ver.upd-error { color: var(--danger); }
.upd-release { text-wrap: balance; }
.upd-info .brand-ver { user-select: text; }
.upd-info progress { display: block; width: 100%; height: 8px; accent-color: var(--primary-fill); }
.upd-unavailable .seg-b { margin-top: 6px; }
.upd-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.upd-link { font-size: var(--font-control); color: var(--fg); text-underline-offset: 3px; }
.upd-link:hover { color: var(--ink); }
.update-preferences { padding-top: 9px; border-top: 1px solid var(--line-soft); }
.update-preferences summary { color: var(--ink); cursor: pointer; font-size: var(--font-control); }
.update-preferences .upd-row { margin-block: 9px; }
.update-preferences .brand-ver { flex: 1; min-width: min(150px, 100%); }
@media (max-width: 730px), (max-height: 450px) {
  .theme-options { gap: 12px; }
  .sample { height: clamp(79px, 23vw, 110px); }
  .sample-chat { padding: 10px 10% 8px; }
  .sample-chat i:first-child { height: 13px; }
  .sample-chat i:nth-child(2) { margin: 9px 0 5px; }
  .sample-chat i:last-child { height: 15px; }
  .sample-rail { padding-top: 9px; }
  .sample-rail i:first-child { width: 9px; height: 9px; margin-bottom: 11px; }
  .seg-b, :is(.seg, .proxy-box, .dir-line) .seg-b { min-height: 40px; padding: 5px 12px; }
  .backup-seg, .seg, .proxy-box { flex-wrap: wrap; max-width: 100%; }
  .bk-inp, .proxy-input { min-height: 40px; }
  .bk-fixbtn { min-height: 40px; }
  .x { width: 44px; height: 44px; }
}
/* 平板比上面的窄屏宽，手指照样要点得准；输入框小于 16px 时，手机浏览器点一下会放大整页。 */
@media (hover: none) {
  .seg-b, :is(.seg, .proxy-box, .dir-line) .seg-b, .bk-inp, .proxy-input, .bk-fixbtn { min-height: 40px; }
  .bk-inp, .proxy-input { font-size: max(16px, var(--font-control)); }
}
@media (max-width: 570px) {
  .group, .bk-fields { padding-inline: 12px; }
  .cp-item { padding-inline: 12px; }
  .theme-options { gap: 8px; }
  .theme-name { font-size: var(--font-caption); }
  .row { align-items: stretch; flex-direction: column; gap: 9px; }
  .row .seg-b, .backup-seg .seg-b { flex: 1; }
  .proxy-box:has([type=file]) { display: grid; grid-template-columns: 1fr 1fr; }
  .proxy-box:has([type=file]) .proxy-input { width: 100%; grid-area: 1 / 1 / 2 / 3; }
  .dir-line { display: grid; grid-template-columns: 1fr 1fr; }
  .dir-line .bk-dir { grid-column: 1 / -1; width: 100%; min-width: 0; }
  .bk-file { padding-block: 10px; }
  .bk-file .bk-fname { flex-basis: 100%; word-break: break-all; line-height: 1.55; }
  .schedule-line label.bk-lab { min-height: 40px; }
  .key-line .bk-pass { flex: 1 1 40%; min-width: 0; }
  .key-line .seg-b { flex-basis: 100%; }
  .bk-inp { max-width: 100%; }
}
/* 小屏一屏要放得下全部外观设置，间距收紧。 */
@media (max-width: 570px) and (max-height: 699px) {
  .appearance .sec-h { margin-bottom: 8px; }
  .appearance .group + .group { margin-top: 8px; }
  .appearance .row { padding-block: 8px; gap: 6px; }
  .theme-options { padding: 10px 0 3px; }
  .theme-name { padding-block: 6px 3px; }
  .sample { height: 64px; }
}
@media (min-width: 480px) and (max-height: 450px) {
  .sample { height: 70px; }
  .appearance .row { display: grid; grid-template-columns: 1fr auto; align-items: center; gap: 14px; }
}
/* 字号选项保持固定宽度，切换时不会因为预览文字变大而挪动。 */
.appearance .size-preview { font-size: var(--font-reading); line-height: 28px; }
.appearance .size-options {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  width: 306px;
  font-variant-numeric: tabular-nums;
}
.appearance .size-options .seg-b { min-width: 0; padding-inline: 4px; font-size: 13px; }
/* 英文按钮按文字宽度分配空间，切换到粗体选中状态也不盖住相邻字号。 */
.appearance .size-options:lang(en) { grid-template-columns: repeat(4, minmax(max-content, 1fr)); }
@media (max-width: 390px) {
  .appearance .size-options:lang(en) { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 570px) {
  .appearance .row[data-entry="size"] { display: flex; flex-direction: column; align-items: stretch; gap: 9px; }
  .appearance .size-options { width: 100%; }
  .appearance .row[data-entry="size"] .row-l { display: flex; justify-content: space-between; align-items: center; }
  .appearance .size-preview { margin-top: 0; }
}
@media (max-width: 355px) {
  .appearance .size-options { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
</style>
