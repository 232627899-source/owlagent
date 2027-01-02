<script setup lang="ts">
import { ui as uiText, uiLocale } from '../i18n/ui';
import { ref, computed, onMounted } from 'vue';
import {
  listGateways,
  checkGatewayHealth,
  restartGateway,
  restartAllGateways,
  type Gateway,
  type GatewayDisplayStatus,
} from '../api/gateways';
import { ICONS } from '../utils/icons';

/**
 * 网关管理（05 篇模块 18 / 权限 gateways）：各外部通道的网关运行状态总览。
 * ★ OA-20260819-03 状态失真修复：徽标只认「真在线」（本进程有运行中的收发循环/心跳才算已连接）——
 *   库存里存过 connected 但当前无循环的通道如实显示「已配置待接入」，绝不挂绿；
 *   按钮按后端能力布尔开闸（不支持的禁用 + 悬浮说明原因）；健康检查结果注明来源（实时探针/库存状态）+ 时间戳。
 *   页面说明、状态徽标、可用操作三者一致。按账号隔离。
 */
const emit = defineEmits<{ (e: 'close'): void }>();

const gateways = ref<Gateway[]>([]);
const loading = ref(true);
const error = ref('');
const busy = ref(false);
// 各网关的健康检查/重启即时反馈（按 id 存一句结果文案）。
const note = ref<Record<string, string>>({});

/** 如实六档徽标（与后端 DISPLAY_STATUS_TEXT 同一口径；degraded＝Y-06① 假绿降档：循环在跑但动静久不刷新）。 */
const STATUS: Record<GatewayDisplayStatus, { text: string; cls: string }> = {
  unconfigured: { get text() { return uiText('未配置'); }, cls: 'gray' },
  configured: { get text() { return uiText('已配置待接入'); }, cls: 'blue' },
  connecting: { get text() { return uiText('连接中'); }, cls: 'amber' },
  connected: { get text() { return uiText('已连接'); }, cls: 'green' },
  disconnected: { get text() { return uiText('已断开'); }, cls: 'red' },
  degraded: { get text() { return uiText('连接异常'); }, cls: 'amber' },
};
function statusOf(s: GatewayDisplayStatus | string) {
  return STATUS[s as GatewayDisplayStatus] || { text: s, cls: 'gray' };
}
/** 徽标悬浮说明：把「为什么这么显示」讲清（库存与真在线的区别）。 */
function statusTitle(g: Gateway): string {
  if (g.displayStatus === 'connected') return uiText('真在线：本后端有该通道运行中的收发循环（实时探针确认）');
  if (g.displayStatus === 'degraded')
    return uiText('收发循环还在跑，但最近动静超过 10 分钟没刷新——通道可能已失效（微信请重新扫码），建议点「健康检查」或重启收发循环');
  if (g.displayStatus === 'configured' && g.status === 'connected')
    return uiText('库存记录是「已连接」，但本后端当前没有它在跑的收发循环——按「已配置待接入」如实展示，绝不冒充在线');
  if (g.displayStatus === 'configured') return uiText('已存好配置，等待网关接入/连接（尚未真在线）');
  if (g.displayStatus === 'disconnected') return uiText('最近一次连接出过错或已断开（详见下方错误信息）');
  if (g.displayStatus === 'connecting') return uiText('收发循环正在连接中');
  return uiText('还没有填配置');
}
function fmtTime(ts?: number): string {
  if (!ts) return '';
  return new Date(ts).toLocaleString(uiLocale.value, { hour12: false });
}
/** 「重启全部」只汇总可重启（supportsRestart=true）的；一个没有就如实禁用。 */
const restartableCount = computed(() => gateways.value.filter((g) => g.supportsRestart).length);
const restartAllTitle = computed(() =>
  restartableCount.value
    ? uiText('逐个停→起 {0} 个可重启通道的收发循环（只含真可重启的）', [restartableCount.value])
    : uiText('当前没有可重启的通道（要「有常驻网关的平台 + 已启用 + 已连接/在连」才可重启）'),
);

async function load() {
  loading.value = true;
  try {
    gateways.value = (await listGateways()).gateways;
    error.value = '';
  } catch (e) {
    error.value = (e as Error).message || uiText('加载失败');
  }
  loading.value = false;
}
onMounted(load);

async function health(g: Gateway) {
  busy.value = true;
  try {
    const h = await checkGatewayHealth(g.id);
    const src = h.probe === 'live' ? uiText('实时探针') : uiText('库存状态（非实时探针）');
    const st = statusOf(h.displayStatus).text;
    const tail = h.lastError ? `（${h.lastError}）` : '';
    note.value = {
      ...note.value,
      [g.id]: uiText('健康检查（{0} · {1}）：{2}', [src, fmtTime(h.checkedAt), h.note || `当前「${st}」${tail}`]),
    };
    // 顺带刷新该条状态（其它通道可能也已变化，整体重拉最稳）。
    gateways.value = (await listGateways()).gateways;
  } catch (e) {
    note.value = { ...note.value, [g.id]: uiText('健康检查失败：') + (e as Error).message };
  }
  busy.value = false;
}
async function restart(g: Gateway) {
  busy.value = true;
  try {
    const r = await restartGateway(g.id);
    note.value = {
      ...note.value,
      [g.id]: r.ok ? uiText('已重启该通道的收发循环（停旧→拉新）。') : r.reason || uiText('暂不可重启。'),
    };
    // 重启后顺带刷新状态（连接态可能随之变化）。
    if (r.ok) gateways.value = (await listGateways()).gateways;
  } catch (e) {
    note.value = { ...note.value, [g.id]: uiText('重启失败：') + (e as Error).message };
  }
  busy.value = false;
}
async function restartAll() {
  busy.value = true;
  try {
    const r = await restartAllGateways();
    error.value = '';
    note.value = {
      __all__: r.ok
        ? uiText('已重启 {0} 个网关的收发循环（只含真可重启的）。', [r.restarted ?? 0])
        : r.reason || uiText('暂不可重启。'),
    };
    if (r.ok) gateways.value = (await listGateways()).gateways;
  } catch (e) {
    error.value = (e as Error).message;
  }
  busy.value = false;
}
</script>

<template>
  <div class="overlay" v-backdrop-close="() => emit('close')">
    <div data-sheet="gateways" role="dialog" aria-modal="true" aria-label="网关管理" class="panel">
      <header class="ph">
        <strong>网关管理</strong>
        <button class="x" @click="emit('close')" aria-label="关闭" v-html="ICONS.close"></button>
      </header>
      <div class="hint">仅有心跳的通道显示为「已连接」。「最近动静」是上次收到服务端消息的时间。可用操作因平台而异。</div>
      <p v-if="error" class="err">{{ error }}</p>

      <div v-if="loading" class="empty">加载中…</div>
      <template v-else>
        <div v-if="gateways.length" class="bar">
          <button class="mini" :disabled="busy" @click="load">刷新</button>
          <button class="mini" :disabled="busy || !restartableCount" :title="restartAllTitle" data-testid="gw-restart-all" @click="restartAll">重启全部{{ restartableCount ? `（${restartableCount}）` : '' }}</button>
        </div>
        <p v-if="note.__all__" class="allnote">{{ note.__all__ }}</p>

        <div v-if="!gateways.length" class="empty rich">
          <p class="rt">还没有接入外部通道</p>
          <p class="rs">先到「外部通道」接入微信、企业微信等平台，这里就会列出对应网关的运行状态。</p>
        </div>

        <ul v-if="gateways.length" class="list">
          <li v-for="g in gateways" :key="g.id" class="item" :class="{ off: !g.enabled }" :data-testid="'gw-item-' + g.platform">
            <div class="ihead">
              <span class="iname">{{ g.name }}</span>
              <span class="plat">{{ g.platformLabel }}</span>
              <span class="badge" :class="statusOf(g.displayStatus).cls" :title="statusTitle(g)" :data-testid="'gw-badge-' + g.platform">{{ statusOf(g.displayStatus).text }}</span>
              <span v-if="!g.enabled" class="badge gray">已停用</span>
            </div>
            <div v-if="g.live && (g.connectedAt || g.lastHeartbeat)" class="ilive">
              <span v-if="g.connectedAt">连接于 {{ fmtTime(g.connectedAt) }}</span>
              <span v-if="g.lastHeartbeat" :title="'最近一次收到服务端消息的时刻（各平台的心跳节奏不同：微信每轮拉取、企微逐条帧、钉钉/飞书按帧与事件）'"> · 最近动静 {{ fmtTime(g.lastHeartbeat) }}</span>
            </div>
            <div v-if="g.lastError" class="ierr">{{ g.lastError }}</div>
            <div v-if="note[g.id]" class="inote">{{ note[g.id] }}</div>
            <div class="iops">
              <button class="mini ok" :disabled="busy || !g.supportsHealth"
                      :title="g.supportsHealth ? '实时探针：看本后端该通道的收发循环是否真在跑' : '该平台暂无常驻网关，没有实时健康探针——徽标所示即库存记录'"
                      :data-testid="'gw-health-' + g.platform" @click="health(g)">健康检查</button>
              <button class="mini" :disabled="busy || !g.supportsRestart" :title="g.supportsRestart ? '停掉旧收发循环再拉起新的（卡住时可一键复活）' : g.restartReason"
                      :data-testid="'gw-restart-' + g.platform" @click="restart(g)">重启</button>
            </div>
          </li>
        </ul>
      </template>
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
.bar { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 14px; }
.allnote { margin: 0 0 14px; padding: 11px 14px; border-radius: var(--ui-radius); background: var(--tile-bg); color: var(--fg-dim); font-size: var(--font-caption); line-height: 1.6; overflow-wrap: anywhere; }

/* 一张卡片，行与行之间一条细线，状态的写法和「外部通道」一样。 */
.panel .list { gap: 0; padding: 0 16px; border-radius: var(--ui-radius); background: var(--tile-bg); }
.panel .list .item { padding: 14px 0; border-radius: 0; background: none; }
.panel .list .item + .item { border-top: 1px solid var(--line-soft); }
.ihead { display: flex; align-items: center; gap: 6px 10px; margin-bottom: 4px; }
.iname { min-width: 0; color: var(--fg); font-size: 15px; font-weight: 600; overflow-wrap: anywhere; }
.item.off .iname { color: var(--fg-dim); }
.plat { margin-right: auto; padding: 1px 9px; border-radius: 999px; background: var(--chip-bg); color: var(--fg-dim); font-size: 12px; }
.badge { display: inline-flex; align-items: center; flex: none; gap: 6px; font-size: var(--font-caption); }
.badge::before { content: ''; width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
.badge.gray { color: var(--fg-dim); }
.badge.blue { color: var(--text-blue); }
.badge.amber { color: var(--warn); }
.badge.green { color: var(--ok); }
.badge.red, .ierr { color: var(--danger); }
.ierr, .ilive, .inote { margin-bottom: 4px; font-size: var(--font-caption); line-height: 1.6; overflow-wrap: anywhere; }
.ilive, .inote { color: var(--fg-dim); }
.iops { display: flex; align-items: center; gap: 8px; margin-top: 10px; }
@media (hover: none) {
  .panel .mini { min-height: 40px; }
}
</style>
