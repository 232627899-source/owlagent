<script setup lang="ts">
import { ui as uiText } from '../i18n/ui';
import { onEnter } from '../utils/panelStack';
import { ref, computed, onMounted } from 'vue';
import {
  getGatewayAccess,
  setGatewayAccessMode,
  allowGatewaySender,
  disallowGatewaySender,
  clearGatewaySeen,
  type GatewayAccessState,
  type GatewayAccessMode,
} from '../api/channels';
import { ICONS } from '../utils/icons';

/**
 * 网关访问闸（06 篇 §五「配对/审批」）：决定「某平台上谁能驱动本角色机器人」，防陌生人白嫖你的模型额度。
 * 默认「全放行」＝和从前一模一样、一个字都不拦；只有主动切到「仅授权联系人」时才开始按白名单拦，
 * 被拦下的陌生人进「求聊清单」供你一键放行。全部按你的角色隔离，只在你自己这里可见可改。
 */
const props = defineProps<{ platform: string; platformLabel: string; channelName: string }>();
const emit = defineEmits<{ (e: 'close'): void }>();

const state = ref<GatewayAccessState>({ mode: 'all', allowed: [], seen: [] });
const loading = ref(true);
const error = ref('');
const busy = ref(false);
const note = ref('');
const manualId = ref('');

const isAllowlist = computed(() => state.value.mode === 'allowlist');

function fmtTime(ms: number): string {
  if (!ms) return '';
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

async function load() {
  loading.value = true;
  try {
    state.value = await getGatewayAccess(props.platform);
    error.value = '';
  } catch (e) {
    error.value = (e as Error).message || uiText('加载失败');
  }
  loading.value = false;
}
onMounted(load);

async function changeMode(mode: GatewayAccessMode) {
  if (busy.value || state.value.mode === mode) return;
  busy.value = true;
  try {
    state.value = await setGatewayAccessMode(props.platform, mode);
    note.value =
      mode === 'allowlist'
        ? uiText('已切到「仅授权联系人」。名单外的人来消息会被挡下、登记进下方「求聊清单」，你确认后再放行。')
        : uiText('已切回「全放行」——所有人都能和机器人对话（与从前一致）。');
  } catch (e) {
    note.value = uiText('切换失败：') + (e as Error).message;
  }
  busy.value = false;
}

async function allow(id: string) {
  if (busy.value || !id) return;
  busy.value = true;
  try {
    const r = await allowGatewaySender(props.platform, id);
    state.value = { mode: r.mode, allowed: r.allowed, seen: r.seen };
    note.value = r.added ? uiText('已放行，这位联系人现在可以和机器人对话了。') : uiText('这位联系人已在名单里。');
  } catch (e) {
    note.value = uiText('放行失败：') + (e as Error).message;
  }
  busy.value = false;
}

async function addManual() {
  const id = manualId.value.trim();
  if (!id) return;
  await allow(id);
  manualId.value = '';
}

async function disallow(id: string) {
  if (busy.value) return;
  busy.value = true;
  try {
    const r = await disallowGatewaySender(props.platform, id);
    state.value = { mode: r.mode, allowed: r.allowed, seen: r.seen };
    note.value = uiText('已移出名单，这位联系人不再能驱动机器人。');
  } catch (e) {
    note.value = uiText('移出失败：') + (e as Error).message;
  }
  busy.value = false;
}

async function clearOne(id: string) {
  if (busy.value) return;
  busy.value = true;
  try {
    state.value = await clearGatewaySeen(props.platform, id);
    note.value = uiText('已从求聊清单移除。');
  } catch (e) {
    note.value = uiText('操作失败：') + (e as Error).message;
  }
  busy.value = false;
}

async function clearAll() {
  if (busy.value) return;
  busy.value = true;
  try {
    state.value = await clearGatewaySeen(props.platform);
    note.value = uiText('已清空求聊清单。');
  } catch (e) {
    note.value = uiText('操作失败：') + (e as Error).message;
  }
  busy.value = false;
}
</script>

<template>
  <div class="overlay" v-backdrop-close="() => emit('close')">
    <div data-sheet="gateway-access" role="dialog" aria-modal="true" :aria-label="'谁能聊 · ' + platformLabel" class="panel">
      <header class="ph">
        <strong>谁能聊 · {{ platformLabel }}</strong>
        <button class="x" @click="emit('close')" aria-label="关闭" v-html="ICONS.close"></button>
      </header>
      <div class="hint">
        决定「{{ channelName }}」这个通道上谁能驱动机器人对话，防陌生人白嫖你的模型额度。默认全放行、和从前一样；
        切到「仅授权联系人」后，名单外的人来消息会被礼貌挡下并登记进「求聊清单」，你确认后一键放行。只在你这里可见可改。
      </div>
      <p v-if="error" class="err">{{ error }}</p>

      <div v-if="loading" class="empty">加载中…</div>
      <template v-else>
        <!-- 模式切换 -->
        <div class="seg">
          <button class="segbtn" :class="{ on: !isAllowlist }" :disabled="busy" @click="changeMode('all')">全放行</button>
          <button class="segbtn" :class="{ on: isAllowlist }" :disabled="busy" @click="changeMode('allowlist')">仅授权联系人</button>
        </div>
        <p v-if="isAllowlist && !state.allowed.length" class="warn">
          当前名单为空——此刻所有人都会被挡下。请在下方「求聊清单」里放行你想对话的人，或直接添加其 ID。
        </p>
        <p v-if="note" class="note">{{ note }}</p>

        <!-- 仅名单模式下才显示白名单与手动添加 -->
        <template v-if="isAllowlist">
          <div class="sec">
            <div class="sech">白名单 · 可对话的联系人（{{ state.allowed.length }}）</div>
            <ul v-if="state.allowed.length" class="list">
              <li v-for="id in state.allowed" :key="id" class="row">
                <span class="rid" :title="id">{{ id }}</span>
                <button class="mini danger" :disabled="busy" @click="disallow(id)">移出</button>
              </li>
            </ul>
            <p v-else class="sub">还没有放行任何人。</p>
            <div class="addrow">
              <input v-model="manualId" class="in" placeholder="手动添加联系人 ID" @keydown.enter="onEnter($event, addManual)" />
              <button class="mini ok" :disabled="busy || !manualId.trim()" @click="addManual">添加</button>
            </div>
            <!-- 原来接在占位文字里，手机上放不下会被截掉半句，挪到输入框下面。 -->
            <p class="sub addtip">一般用下方求聊清单放行更省事。</p>
          </div>
        </template>

        <!-- 求聊清单：被挡下的陌生人，供审阅放行 -->
        <div class="sec">
          <div class="sech">
            求聊清单 · 被挡下的陌生人（{{ state.seen.length }}）
            <button v-if="state.seen.length" class="mini" :disabled="busy" @click="clearAll">清空</button>
          </div>
          <ul v-if="state.seen.length" class="list">
            <li v-for="s in state.seen" :key="s.id" class="seen">
              <div class="shead">
                <span class="sname">{{ s.name || '未留名' }}</span>
                <span class="sid" :title="s.id">{{ s.id }}</span>
                <span class="scnt">{{ s.count }} 条 · {{ fmtTime(s.lastAt) }}</span>
              </div>
              <div v-if="s.lastText" class="sprev">「{{ s.lastText }}」</div>
              <div class="sops">
                <button class="mini" :disabled="busy" @click="clearOne(s.id)">忽略</button>
                <button class="mini ok" :disabled="busy" @click="allow(s.id)">放行</button>
              </div>
            </li>
          </ul>
          <p v-else class="sub">暂时没有被挡下的陌生人。</p>
        </div>
      </template>
    </div>
  </div>
</template>

<style scoped>
.overlay {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: var(--overlay-bg);
}
.panel { width: min(654px, 100%); }
.mini:disabled { opacity: .5; }

/* 分段选择 */
.seg { display: inline-flex; max-width: 100%; gap: 2px; margin-bottom: 14px; padding: 2px; border-radius: 10px; background: var(--chip-bg); }
.segbtn {
  min-height: 30px;
  padding: 5px 18px;
  border: 0;
  border-radius: 8px;
  background: none;
  color: var(--fg);
  font-size: var(--font-caption);
  font-weight: 500;
  cursor: pointer;
}
.segbtn:not(:disabled, .on):hover { background: color-mix(in srgb, var(--fg) 5%, transparent); }
.segbtn.on { background: var(--segment-on); box-shadow: var(--segment-shadow); font-weight: 600; }
.segbtn:disabled { opacity: .6; cursor: default; }

.warn, .note { margin: 0 0 14px; padding: 11px 14px; border-radius: var(--ui-radius); font-size: var(--font-caption); line-height: 1.65; }
.warn { color: var(--text-amber); background: color-mix(in srgb, var(--text-amber) 9%, transparent); }
.note { color: var(--fg-dim); background: var(--tile-bg); overflow-wrap: anywhere; }

.sec { margin-top: 20px; }
.sech { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 32px; margin-bottom: 8px; color: var(--fg); font-size: 15px; font-weight: 600; }
.sub { margin: 0 0 8px; color: var(--fg-dim); font-size: var(--font-caption); }

/* 名单：一张卡片，行与行之间一条细线 */
.panel .list { gap: 0; padding: 0 16px; border-radius: var(--ui-radius); background: var(--tile-bg); }
.row, .seen { padding: 11px 0; }
.list > li + li { border-top: 1px solid var(--line-soft); }
.row { display: flex; align-items: center; gap: 10px; }
.rid { flex: 1 1 auto; min-width: 0; color: var(--fg); font-size: var(--font-control); overflow-wrap: anywhere; }
.addrow { display: flex; align-items: center; gap: 8px; margin-top: 10px; }
.in { flex: 1 1 auto; }
.addtip { margin: 6px 0 0; }
.shead { display: flex; align-items: baseline; flex-wrap: wrap; gap: 2px 9px; }
.sname { min-width: 0; color: var(--fg); font-size: var(--font-control); font-weight: 600; overflow-wrap: anywhere; }
.sid { min-width: 0; color: var(--fg-dim); font-size: 12px; overflow-wrap: anywhere; }
.scnt { margin-left: auto; color: var(--fg-dim); font-size: 12px; font-variant-numeric: tabular-nums; }
.sprev { margin-top: 4px; color: var(--fg-dim); font-size: var(--font-caption); line-height: 1.6; overflow-wrap: anywhere; }
/* 「放行」在最右，「忽略」在它左边。 */
.sops { display: flex; justify-content: flex-end; gap: 8px; margin-top: 9px; }
@media (hover: none) {
  .panel .mini, .segbtn { min-height: 40px; }
}
</style>
