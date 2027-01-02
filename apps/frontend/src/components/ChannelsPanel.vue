<script setup lang="ts">
import { ui as uiText } from '../i18n/ui';
import { isImeEvent, onEscape } from '../utils/panelStack';
import { closeFormDialog, createDelWithConfirm } from '../utils/formbits'; // 表单对话框取消原语（四面板同款归一·2026-08-25）
import { ref, computed, onMounted, onBeforeUnmount } from 'vue';
import {
  listChannels,
  listPlatforms,
  createChannel,
  updateChannel,
  setChannelEnabled,
  removeChannel,
  getChannelQrcode,
  getChannelLoginStatus,
  type Channel,
  type PlatformMeta,
} from '../api/channels';
import { runNetCheck, type NetProbe } from '../api/admin'; // 网络自检（2026-09-20·只有管理员能调）
import { NQrCode } from 'naive-ui';
import GatewayAccessPanel from './GatewayAccessPanel.vue';
import { ICONS } from '../utils/icons';

// —— 网络自检（2026-09-20）：通道连不上时最常见的真凶是这台电脑上的加速 / 代理软件，
//    但光看「连不上」分不清是断网、是对方挂了、还是被本机的软件拦了。点一下，用**同一时刻**
//    几个目标的对照把话说死；结果只在界面上显示，不改任何配置、不动任何连接。
const net = ref<{ at: number; probes: NetProbe[]; conclusion: string } | null>(null);
const netBusy = ref(false);
async function doNetCheck(): Promise<void> {
  if (netBusy.value) return;
  netBusy.value = true;
  try {
    net.value = await runNetCheck();
  } catch (e) {
    net.value = { at: Date.now(), probes: [], conclusion: uiText('自检没跑成：{0}', [(e as Error).message]) };
  }
  netBusy.value = false;
}

/**
 * 外部通道（05 篇模块 9 / 权限 channels）：把 AI 接入微信/企业微信/飞书/钉钉等平台。
 * 凭据在后端加密落盘、对外只回指纹（绝不回显明文）；微信类走扫码登录（接 ClawBot 官方 iLink 协议）。
 */
const emit = defineEmits<{ (e: 'close'): void }>();

const channels = ref<Channel[]>([]);
const platforms = ref<PlatformMeta[]>([]);
const loading = ref(true);
const error = ref('');
const busy = ref(false);

const showForm = ref(false);
const editId = ref<string | null>(null);
const fPlatform = ref('');
const fName = ref('');
const fCreds = ref<Record<string, string>>({});
const showCreds = ref(false); // 显示/隐藏所填密钥：核对粘贴的 AppSecret/Token 是否正确（只影响本次输入、不暴露已存凭据）
const fMention = ref(true);
const extraId = ref<string | null>(null);
function toggleExtra(id: string) {
  extraId.value = extraId.value === id ? null : id;
  confirmDel.value = null;
}
const confirmDel = ref<string | null>(null);

const qrFor = ref<Channel | null>(null);
// 访问闸「谁能聊」子面板：为哪条通道打开（06 篇 §五 配对/审批）。
const accessFor = ref<Channel | null>(null);
const qrReason = ref('');
const qrLoading = ref(false);
const qrUrl = ref('');
const qrCodeId = ref('');
const qrPhase = ref('');
// iLink 的状态查询是长轮询（未扫码时挂起约 35s），用递归轮询而非定时器：
// 上一次返回后才发下一次，避免挂起连接堆积打满浏览器同域并发上限。
let qrPolling = false;

// —— 凭据制通道(飞书/钉钉)启用后，网关在后台异步建连(几秒)。轮询刷新状态，让「连接中→已连接/出错」实时反映、
//    免用户手动刷新（体验第一）；落定即停、设上限防无限轮询。——
let statusTimer: ReturnType<typeof setTimeout> | null = null;
let statusTicks = 0;
function stopStatusPoll() {
  if (statusTimer) {
    clearTimeout(statusTimer);
    statusTimer = null;
  }
  statusTicks = 0;
}
/** 是否还有「已启用的凭据制通道」处于未落定（连接中/已配置未连）状态——是则继续轮询。 */
function pendingConnect(): boolean {
  return channels.value.some(
    (c) => c.enabled && c.authMethod !== 'scan' && (c.status === 'connecting' || c.status === 'configured'),
  );
}
/** 启动状态轮询（每 3s，至多 20 次≈60s），落定即停；已在轮询则忽略。 */
function refreshStatusesSoon() {
  if (statusTimer) return;
  statusTicks = 0;
  const tick = async () => {
    statusTimer = null;
    try {
      channels.value = (await listChannels()).channels;
    } catch {
      /* 单次失败忽略，下次再试 */
    }
    statusTicks += 1;
    if (pendingConnect() && statusTicks < 20) statusTimer = setTimeout(tick, 3000);
    else stopStatusPoll();
  };
  statusTimer = setTimeout(tick, 3000);
}

const selectedMeta = computed(() => platforms.value.find((p) => p.platform === fPlatform.value));

/** 「从 几点几分 起一直连不上」：今天的只写时刻，更早的带上几月几日（写起始时刻而不是「已断几分钟」——页面不刷新也不会过时）。 */
function outageClock(ts: number): string {
  const d = new Date(ts);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return d.toDateString() === new Date().toDateString() ? hm : uiText('{0}月{1}日 {2}', [d.getMonth() + 1, d.getDate(), hm]);
}

const STATUS: Record<string, { text: string; cls: string }> = {
  unconfigured: { get text() { return uiText('待配置'); }, cls: 'gray' },
  configured: { get text() { return uiText('已配置'); }, cls: 'blue' },
  connecting: { get text() { return uiText('连接中'); }, cls: 'amber' },
  connected: { get text() { return uiText('已连接'); }, cls: 'green' },
  error: { get text() { return uiText('连接出错'); }, cls: 'red' },
};

/**
 * 分平台「如何获取凭据」分步引导（仅据各平台官方开放平台公开资料整理；净室合规，不依赖任何第三方/旧版文档）。
 * 凭据类平台（飞书/钉钉）首次接入最大的卡点是「不知道去哪拿 App ID/Secret」——把步骤直接放进表单里，别让用户去翻文档。
 */
const PLATFORM_GUIDES: Record<string, { title: string; link: string; linkLabel: string; steps: string[] }> = {
  feishu: {
    title: '如何获取 App ID / App Secret？（约 3 分钟，一次性）',
    link: 'https://open.feishu.cn',
    linkLabel: '打开飞书开放平台 ↗',
    steps: [
      '打开 open.feishu.cn，用飞书扫码登录 →「开发者后台」→「创建企业自建应用」（随便起个名，如 OwlAgent）。',
      '左侧开启「机器人」能力；「事件订阅」里：接收方式选「长连接」，并务必添加事件「接收消息 im.message.receive_v1」——只开长连接不加这个事件，消息推不过来。',
      '「权限管理」添加 im:message（收发单聊 / 群消息）；想用语音再搜索添加「语音识别 / speech_to_text」相关权限（飞书自带语音转文字，不加也能用——会自动用本机识别顶上）。',
      '「凭证与基础信息」里复制 App ID 与 App Secret，填到上方对应输入框。',
      '创建版本并发布应用后，回到这里点「启用」即自动连接。',
    ],
  },
  dingtalk: {
    title: '如何获取 AgentId / AppKey / AppSecret？（约 3 分钟，一次性）',
    link: 'https://open-dev.dingtalk.com',
    linkLabel: '打开钉钉开放平台 ↗',
    steps: [
      '打开 open-dev.dingtalk.com，登录 →「应用开发 / 企业内部应用」→「创建应用」。',
      '进入应用 →「机器人」页开启机器人；消息接收模式选「Stream 模式」（长连接，无需公网回调）。',
      '在「应用信息 / 凭证与基础信息」里复制 AgentId、AppKey（ClientId）、AppSecret（ClientSecret），三个都填到上方。',
      '添加消息相关权限并发布上线应用后，回到这里点「启用」即自动连接。',
    ],
  },
};
const showGuide = ref(false);
const currentGuide = computed(() => (fPlatform.value ? PLATFORM_GUIDES[fPlatform.value] : undefined));

async function load() {
  try {
    const [cl, pl] = await Promise.all([listChannels(), listPlatforms()]);
    channels.value = cl.channels;
    platforms.value = pl.platforms;
  } catch (e) {
    error.value = (e as Error).message || uiText('加载失败');
  }
  loading.value = false;
  if (pendingConnect()) refreshStatusesSoon();
}
onMounted(load);

function openCreate() {
  editId.value = null;
  fPlatform.value = '';
  fName.value = '';
  fCreds.value = {};
  fMention.value = true;
  confirmDel.value = null;
  extraId.value = null;
  showForm.value = true;
}
function pickPlatform(p: PlatformMeta) {
  fPlatform.value = p.platform;
  if (!fName.value.trim()) fName.value = p.label;
  fCreds.value = Object.fromEntries(p.credentialFields.map((f) => [f.key, '']));
  showGuide.value = false;
}
function openEdit(c: Channel) {
  confirmDel.value = null;
  editId.value = c.id;
  fPlatform.value = c.platform;
  fName.value = c.name;
  const meta = platforms.value.find((p) => p.platform === c.platform);
  fCreds.value = meta ? Object.fromEntries(meta.credentialFields.map((f) => [f.key, ''])) : {};
  fMention.value = c.requireMention;
  extraId.value = null;
  showForm.value = true;
}
function cancelForm() {
  closeFormDialog(showForm, editId); // 表单取消收口 formbits（四面板同款归一）
}
async function save() {
  if (!fPlatform.value) {
    error.value = uiText('请先选择平台');
    return;
  }
  if (!fName.value.trim()) {
    error.value = uiText('请填写通道名称');
    return;
  }
  busy.value = true;
  error.value = '';
  const creds: Record<string, string> = {};
  for (const [k, v] of Object.entries(fCreds.value)) if (v && v.trim()) creds[k] = v.trim();
  const payload = {
    platform: fPlatform.value,
    name: fName.value.trim(),
    requireMention: fMention.value,
    ...(Object.keys(creds).length ? { credentials: creds } : {}),
  };
  try {
    if (editId.value) channels.value = (await updateChannel(editId.value, payload)).channels;
    else channels.value = (await createChannel(payload)).channels;
    cancelForm();
    refreshStatusesSoon(); // 凭据通道建/改后，网关后台建连，轮询刷新到「已连接/出错」
  } catch (e) {
    error.value = (e as Error).message;
  }
  busy.value = false;
}
async function toggle(c: Channel) {
  busy.value = true;
  try {
    channels.value = (await setChannelEnabled(c.id, !c.enabled)).channels;
    refreshStatusesSoon(); // 启停后网关随之连/断，轮询刷新状态
  } catch (e) {
    error.value = (e as Error).message;
  }
  busy.value = false;
}
const del = createDelWithConfirm(busy, error, confirmDel, async (id: string) => {
  channels.value = (await removeChannel(id)).channels;
});
/** 扫码所用的手机 App 名（平台相关）：个人微信用「微信」、企业微信用「企业微信」扫。 */
function scanAppName(platform: string): string {
  if (platform === 'wecom') return uiText('企业微信');
  if (platform === 'wechat') return uiText('微信');
  return qrFor.value?.platformLabel ? uiText(qrFor.value.platformLabel) : uiText('对应手机 App');
}
async function openQr(c: Channel) {
  qrFor.value = c;
  qrReason.value = '';
  qrUrl.value = '';
  qrCodeId.value = '';
  qrPhase.value = '';
  qrLoading.value = true;
  try {
    const r = await getChannelQrcode(c.id);
    if (r.ready && r.qrcodeUrl) {
      qrUrl.value = r.qrcodeUrl;
      qrCodeId.value = r.qrcode || '';
      qrReason.value = uiText('请用「{0}」扫描上方二维码，并在手机上确认登录。', [scanAppName(c.platform)]);
      startPolling(c.id);
    } else {
      qrReason.value = r.reason || r.error || uiText('暂不可用');
    }
  } catch (e) {
    qrReason.value = (e as Error).message;
  }
  qrLoading.value = false;
}
function startPolling(channelId: string) {
  qrPolling = true;
  void pollLoop(channelId);
}
function stopPolling() {
  qrPolling = false;
}
async function pollLoop(channelId: string) {
  while (qrPolling) {
    if (!qrCodeId.value) break;
    try {
      // 后端对 iLink 做长轮询：这一句会被 hold 住，返回即表示状态变化或（超时后）仍在等待。
      const s = await getChannelLoginStatus(channelId, qrCodeId.value);
      if (!qrPolling) return; // 等待期间已被 closeQr/卸载停止
      qrPhase.value = s.phase;
      if (s.phase === 'confirmed') {
        stopPolling();
        qrReason.value = uiText('已登录{0}，{1}已接入。', [s.nickname ? '：' + s.nickname : '', uiText(qrFor.value?.platformLabel || '通道')]);
        channels.value = (await listChannels()).channels;
        setTimeout(() => { if (qrPhase.value === 'confirmed') closeQr(); }, 1600);
        return;
      } else if (s.phase === 'expired') {
        stopPolling();
        qrReason.value = uiText('二维码已过期，请关闭后重新点「扫码登录」。');
        return;
      } else if (s.phase === 'scanned') {
        qrReason.value = uiText('已扫描，请在手机上确认登录。');
      }
    } catch {
      /* 单次轮询失败忽略，下次再试 */
    }
    // 仅加很短的间隔，防极端情况下（后端瞬间返回）打满请求。
    await new Promise((r) => setTimeout(r, 800));
  }
}
function closeQr() {
  stopPolling();
  qrFor.value = null;
}

// ESC 关闭扫码弹窗。
// BUG-11 复证（2026-08-20）：原先挂冒泡段——扫码弹层开着时按 Esc，全局关闭链（注册更早）先把整个通道面板关了、
// 这里再关扫码弹层，一键关两层。改挂捕获段 + stopPropagation：消费掉这枚 Esc（只关扫码弹层），全局链与遮罩指令都收不到。
function onEsc(e: KeyboardEvent) {
  if (e.key !== 'Escape' || isImeEvent(e)) return;
  if (qrFor.value) {
    e.stopPropagation();
    closeQr();
  }
}
onMounted(() => window.addEventListener('keydown', onEsc, true));
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onEsc, true);
  stopPolling();
  stopStatusPoll();
});
</script>

<template>
  <div class="overlay" v-backdrop-close="() => emit('close')">
    <div data-sheet="channels" role="dialog" aria-modal="true" aria-label="外部通道" class="panel">
      <header class="ph">
        <strong>{{ showForm ? (editId ? '配置通道' : '接入新通道') : '外部通道' }}</strong>
        <button class="x" @click="emit('close')" aria-label="关闭" v-html="ICONS.close"></button>
      </header>

      <p v-if="error" class="err">{{ error }}</p>

      <div v-if="loading" class="empty">加载中…</div>
      <template v-else>
        <div v-if="showForm" class="form">
          <div class="frow">
            <label>选择平台</label>
            <div class="pgrid">
              <button
                v-for="p in platforms"
                :key="p.platform"
                type="button"
                class="pbtn"
                :class="{ on: fPlatform === p.platform }"
                :disabled="!!editId"
                @click="pickPlatform(p)"
              >
                <span class="pname">{{ $ui(p.label) }}</span>
                <span class="pmeta">{{ p.authMethod === 'scan' ? '扫码' : '凭据' }}</span>
              </button>
            </div>
          </div>

          <template v-if="selectedMeta">
            <div class="frow">
              <label>通道名称</label>
              <input v-model="fName" class="in" maxlength="40" :placeholder="selectedMeta.label" />
            </div>

            <div v-if="selectedMeta.authMethod === 'scan'" class="note">{{ selectedMeta.note }} 创建后点「扫码登录」接入。</div>
            <template v-else>
              <div class="note">{{ selectedMeta.note }}</div>
              <div v-for="f in selectedMeta.credentialFields" :key="f.key" class="frow">
                <label>{{ $ui(f.label) }}</label>
                <input
                  v-model="fCreds[f.key]"
                  class="in"
                  :type="f.secret && !showCreds ? 'password' : 'text'"
                  :placeholder="editId ? '留空＝不修改' : ''"
                  autocomplete="off"
                />
              </div>
              <button
                v-if="selectedMeta.credentialFields.some((f) => f.secret)"
                type="button"
                class="creds-toggle"
                @click="showCreds = !showCreds"
              >
                {{ showCreds ? '隐藏密钥' : '显示密钥' }}
              </button>
              <div v-if="currentGuide" class="guide">
                <button type="button" class="guide-h" :aria-expanded="showGuide" @click="showGuide = !showGuide">
                  <span>{{ currentGuide.title }}</span>
                  <span class="gtoggle">{{ showGuide ? '收起' : '展开' }}</span>
                </button>
                <template v-if="showGuide">
                  <ol class="guide-steps">
                    <li v-for="(s, i) in currentGuide.steps" :key="i">{{ s }}</li>
                  </ol>
                  <a class="guide-link" :href="currentGuide.link" target="_blank" rel="noopener noreferrer">{{ currentGuide.linkLabel }}</a>
                </template>
              </div>
            </template>

            <label class="chk"><input type="checkbox" v-model="fMention" /> 群聊中仅回复 @ 消息，私聊始终回复</label>
          </template>

          <div class="factions">
            <button class="mini ok" :disabled="busy || !fPlatform" @click="save">{{ editId ? '保存修改' : '创建通道' }}</button>
            <button class="mini" @click="cancelForm">取消</button>
          </div>
        </div>
        <div v-else class="channel-head">
          <span>{{ channels.length ? '共 ' + channels.length + ' 个通道' : '接入微信、飞书等平台，在通道内使用助手。' }}</span>
          <button class="add" @click="openCreate">＋ 接入新通道</button>
        </div>

        <div v-if="!channels.length && !showForm" class="empty rich">
          <p class="rt">还没有接入任何通道</p>
          <p class="rs">点上方「接入新通道」，选微信等平台，让 AI 住进你的聊天工具里。</p>
        </div>

        <!-- 网络自检结果（2026-09-20）：同一时刻谁通谁不通，一眼看清是不是这台电脑上的软件在拦。
             只在点过按钮之后才出现；只握手、不发任何数据。 -->
        <div v-if="net" class="netres" data-testid="netcheck-result">
          <div class="netrow" v-for="p in net.probes" :key="p.host">
            <span class="netdot" :class="p.verdict === 'ok' ? 'up' : 'down'"></span>
            <span class="netname">{{ $ui(p.label) }}</span>
            <span class="netsay">{{ p.verdict === 'ok' ? '通' : p.detail || '连不上' }}</span>
            <span class="netip">{{ p.ips[0] || '' }}<em v-if="p.fakeIp"> · 替身地址</em></span>
          </div>
          <p class="netconc">{{ net.conclusion }}</p>
        </div>

        <ul v-if="channels.length && !showForm" class="list">
          <li v-for="c in channels" :key="c.id" class="item" :class="{ off: !c.enabled }">
            <div class="ihead">
              <span class="iname">{{ c.name }}</span>
              <span v-if="!c.enabled" class="badge gray">已停用</span>
              <span v-else-if="c.outage" class="badge red">连接异常</span>
              <span v-else class="badge" :class="STATUS[c.status].cls">{{ STATUS[c.status].text }}</span>
            </div>
            <div class="ifp">{{ $ui(c.platformLabel) }}<template v-if="c.hasCredentials"> · 凭据指纹 {{ c.credentialFingerprint }}</template></div>
            <div v-if="c.outage" class="ierr">
              从 {{ outageClock(c.outage.since) }} 起一直连不上{{ $ui(c.platformLabel) }}的服务器，这段时间收不到消息；连上后会自动恢复。
              <button class="mini" type="button" :disabled="netBusy" data-testid="netcheck-btn" @click="doNetCheck">{{ netBusy ? '自检中…' : '网络自检' }}</button>
            </div>
            <div v-if="c.lastError" class="ierr">{{ c.lastError === '无法连接服务器，请检查网络。' ? $ui('无法连接服务器，请检查网络。') : c.lastError }}</div>
            <div class="iops">
              <button v-if="c.authMethod === 'scan'" class="mini ok" :disabled="busy" @click="openQr(c)">扫码登录</button>
              <button class="mini" @click="openEdit(c)">配置</button>
              <button class="mini" @click="accessFor = c">访问权限</button>
              <button type="button" class="mini extra" :aria-expanded="extraId === c.id"
                :aria-label="c.name + '的更多操作'" @click="toggleExtra(c.id)">更多</button>
            </div>
            <div v-if="extraId === c.id" class="iops extra-row" @keydown.esc="onEscape($event, () => toggleExtra(c.id))">
              <button v-if="confirmDel !== c.id" class="mini" :disabled="busy" @click="toggle(c)">{{ c.enabled ? '停用' : '启用' }}</button>
              <template v-if="confirmDel === c.id">
                <span class="cq">删除“{{ c.name }}”？</span>
                <button class="mini" @click="confirmDel = null">取消</button>
                <button class="mini danger" :disabled="busy" @click="del(c.id)">确认删除</button>
              </template>
              <button v-else class="mini danger" :disabled="busy" @click="confirmDel = c.id">删除</button>
            </div>
          </li>
        </ul>
      </template>

      <!-- 扫码弹窗 Teleport 到 body：逃离 .panel 的 backdrop-filter 定位基准，fixed inset:0 才能铺满真视口、真正居中。 -->
      <Teleport to="body">
        <div v-if="qrFor" class="qr-overlay" v-backdrop-close="closeQr">
          <div class="qr-box" role="dialog" aria-modal="true" aria-label="扫码登录">
            <header class="ph">
              <strong>{{ $ui(qrFor.platformLabel) }} · 扫码登录</strong>
              <button class="x" @click="closeQr" aria-label="关闭" v-html="ICONS.close"></button>
            </header>
            <div v-if="qrLoading" class="empty">获取中…</div>
            <div v-else class="qr-area">
              <div v-if="qrUrl" class="qr-real"><NQrCode :value="qrUrl" :size="208" :padding="0" error-correction-level="M" /></div>
              <div v-else class="qr-ph">⬚</div>
              <p class="qr-reason">{{ qrReason }}</p>
            </div>
          </div>
        </div>
      </Teleport>

      <!-- 访问闸「谁能聊」子面板：Teleport 到 body，逃离 .panel 的 backdrop-filter 定位基准，铺满真视口。 -->
      <Teleport to="body">
        <GatewayAccessPanel
          v-if="accessFor"
          :platform="accessFor.platform"
          :platform-label="$ui(accessFor.platformLabel)"
          :channel-name="accessFor.name"
          @close="accessFor = null"
        />
      </Teleport>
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
.panel { width: min(694px, 100%); }
.mini:disabled { opacity: .5; }

/* —— 接入和配置 —— */
.frow label { display: block; margin-bottom: 6px; }
.in { width: 100%; }
.pgrid { display: grid; grid-template-columns: repeat(auto-fill, minmax(96px, 1fr)); gap: 8px; }
.pbtn {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  min-height: 56px;
  padding: 9px 6px;
  border: 0;
  border-radius: var(--ui-radius);
  background: var(--chip-bg);
  color: var(--fg);
  cursor: pointer;
}
.pbtn:not(:disabled, .on):hover { background: var(--chip-hover); }
.pbtn.on { background: color-mix(in srgb, var(--primary-fill) 10%, transparent); box-shadow: inset 0 0 0 2px var(--primary-fill); }
.pbtn:disabled { cursor: default; }
.pbtn:disabled:not(.on) { opacity: .5; }
/* 行高写死：「QQ」这种纯英文的字体行高不同，会比旁边的中文高出一两像素。 */
.pname { font-size: var(--font-control); font-weight: 550; line-height: 22px; overflow-wrap: anywhere; }
.pmeta { color: var(--fg-dim); font-size: 12px; line-height: 18px; }
.creds-toggle {
  display: block;
  min-height: 30px;
  margin: -6px 0 10px -10px;
  padding: 4px 10px;
  border: 0;
  border-radius: var(--button-radius);
  background: none;
  color: var(--action-ink);
  font-size: var(--font-caption);
  cursor: pointer;
}
.creds-toggle:hover { background: var(--chip-bg); }
.note { margin-bottom: 12px; }
.guide { margin: 2px 0 14px; overflow: hidden; border-radius: 10px; background: var(--input-bg); }
.guide-h {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  width: 100%;
  min-height: 38px;
  padding: 8px 14px;
  border: 0;
  background: none;
  color: var(--action-ink);
  font-size: var(--font-caption);
  font-weight: 550;
  text-align: left;
  cursor: pointer;
}
.guide-h:hover { background: var(--chip-bg); }
.guide-h:focus-visible { outline-offset: -3px; } /* 外框会裁掉边缘，焦点圈画在里面 */
.gtoggle { display: flex; align-items: center; flex: none; gap: 7px; color: var(--fg-dim); font-weight: 450; }
.guide-steps { display: flex; flex-direction: column; gap: 6px; margin: 0; padding: 6px 14px 8px 32px; }
.guide-steps li { color: var(--fg-dim); font-size: var(--font-caption); line-height: 1.65; overflow-wrap: anywhere; }
.guide-link { display: inline-block; margin: 0 0 8px 4px; padding: 5px 10px; border-radius: var(--button-radius); color: var(--action-ink); font-size: var(--font-caption); text-decoration: none; }
.guide-link:hover { background: var(--chip-bg); }
.chk { display: flex; align-items: center; gap: 8px; width: fit-content; min-height: 32px; margin-bottom: 14px; color: var(--fg); font-size: var(--font-control); cursor: pointer; }
.chk input { flex: none; margin: 0; } /* 浏览器自带的外边距会让方框比上面的输入框缩进几像素 */
.panel .form:last-child { margin-bottom: 0; }

/* —— 通道列表：一张卡片，行与行之间一条细线 —— */
.channel-head, .ihead { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.channel-head { margin-bottom: 14px; color: var(--fg-dim); font-size: var(--font-control); }
.channel-head .add { flex: none; margin: 0; }
.panel .list { gap: 0; padding: 0 16px; border-radius: var(--ui-radius); background: var(--tile-bg); }
.panel .list .item { padding: 14px 0; border-radius: 0; background: none; }
.panel .list .item + .item { border-top: 1px solid var(--line-soft); }
.iname { min-width: 0; color: var(--fg); font-size: 15px; font-weight: 600; }
.item.off .iname { color: var(--fg-dim); }
.badge { display: inline-flex; align-items: center; flex: none; gap: 6px; font-size: var(--font-caption); }
.badge::before { content: ''; width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
.badge.gray { color: var(--fg-dim); }
.badge.green { color: var(--ok); }
.badge.amber { color: var(--warn); }
.badge.blue { color: var(--text-blue); }
.badge.red, .ierr { color: var(--danger); }
.ifp, .ierr { margin: 4px 0; font-size: var(--font-caption); line-height: 1.6; }
.ifp { color: var(--fg-dim); }
.ifp, .ierr, .iname { overflow-wrap: anywhere; }
.ierr .mini { margin-left: 6px; }
.iops { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 10px; }
.iops .extra { display: inline-flex; align-items: center; gap: 7px; margin-left: auto; color: var(--fg-dim); background: none; }
.iops .extra:hover, .iops .extra[aria-expanded=true] { background: var(--chip-bg); }
.extra::after, .gtoggle::after { content: ''; width: 6px; height: 6px; border: solid currentColor; border-width: 0 1.5px 1.5px 0; transform: rotate(45deg) translateY(-2px); }
.extra[aria-expanded=true]::after, [aria-expanded=true] > .gtoggle::after { transform: rotate(225deg); }
.extra-row { margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--line-soft); }
.extra-row .mini.danger { margin-left: auto; }
.cq { flex: 1; min-width: 0; color: var(--danger); font-size: var(--font-caption); overflow-wrap: anywhere; }
/* 真正执行删除的那一下是红底白字。 */
.cq ~ .mini.danger, .cq ~ .mini.danger:hover { margin-left: 0; color: #fff; background: var(--danger-fill); }

/* 网络自检结果：一行一个目标 + 一段结论（2026-09-20） */
.netres { margin-bottom: 14px; padding: 12px 16px; border-radius: var(--ui-radius); background: var(--tile-bg); font-size: var(--font-caption); }
.netrow { display: flex; align-items: baseline; flex-wrap: wrap; gap: 2px 8px; padding: 4px 0; }
.netdot { flex: none; align-self: center; width: 8px; height: 8px; border-radius: 50%; background: var(--fg-dim); }
.netdot.up { background: var(--ok); }
.netdot.down { background: var(--danger); }
.netname { flex: none; min-width: 84px; color: var(--fg); }
.netsay { flex: 1 1 120px; min-width: 0; color: var(--fg-dim); overflow-wrap: anywhere; }
.netip { flex: none; max-width: 100%; color: var(--fg-dim); font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.netip em { font-style: normal; color: var(--danger); }
.netconc { margin: 8px 0 0; padding-top: 10px; border-top: 1px solid var(--line-soft); line-height: 1.7; }

/* —— 扫码 —— */
.qr-overlay {
  position: fixed;
  inset: 0; /* 不用 100vw/100vh：vw 把滚动条算在内，居中的盒子会偏向右下 */
  z-index: 60;
  display: grid;
  place-items: center;
  background: var(--overlay-bg);
}
.qr-box { width: min(360px, 92vw); padding: 14px 18px 22px; }
.qr-area { padding: 16px 6px 0; text-align: center; }
/* 二维码要留白边、底色固定为白，深色主题下手机才扫得出来。 */
.qr-real { display: inline-block; margin-bottom: 14px; padding: 12px; border-radius: 14px; background: #fff; line-height: 0; }
/* NQrCode 外层同时写死 208px 尺寸和内边距，画布会往右下溢出，所以模板里传了 :padding="0"；
   这里再改成 block 去掉基线间隙，二维码才上下左右居中（用户 2026-07-02 目视发现）。 */
.qr-real :deep(.n-qr-code) { display: block; }
.qr-ph { display: grid; place-items: center; width: 168px; height: 168px; margin: 0 auto 14px; border-radius: 14px; background: var(--tile-bg); color: var(--fg-dim); font-size: 56px; }
.qr-reason { margin: 0; color: var(--fg-dim); font-size: var(--font-caption); line-height: 1.65; overflow-wrap: anywhere; }

@media (max-width: 700px) {
  .extra-row .cq { flex: 1 0 100%; }
  .cq ~ .mini:not(.danger) { margin-left: auto; }
}
@media (hover: none) {
  .panel .mini, .creds-toggle, .guide-h, .guide-link, .chk { min-height: 40px; }
  .guide-link { padding-block: 10px; }
}
</style>
