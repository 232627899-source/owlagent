<script setup lang="ts">
import { computed, inject, onBeforeUnmount, ref, shallowRef, useId, watch } from 'vue';
import { apiGet } from '../../api/client';
import { ui as uiText } from '../../i18n/ui';
import { useAuthStore } from '../../stores/auth';
import { formatFullTimeMin } from '../../utils/datetime';
import { localAccess } from '../../utils/deviceAccess';
import { dockServerOrigin, readDockServer, type DockHtmlPage, type ServiceState } from '../../utils/dockServers';
import { ICONS } from '../../utils/icons';
import { hostOs } from '../../utils/platform';
import { WORKBENCH_DOCK_CTX } from './ctx';
import DockSection from './DockSection.vue';

const { currentId, workbenchOpen, backendDown, supervisorMissing, mediaUnavailable,
  availablePanels, onMenuSelect, dockPages, previewDockPage } = inject(WORKBENCH_DOCK_CTX)!;
const auth = useAuthStore();
const id = useId();
const address = typeof location === 'undefined' ? '' : dockServerOrigin(location.origin);
const host = address ? new URL(address).host : '';
const expanded = ref(false);
const request = shallowRef<AbortController>();
const connection = ref<ServiceState | 'offline' | 'idle'>(backendDown.value ? 'offline' : 'idle');
const snapshot = ref<{ version: string; at: number }>();
const access = computed(() => localAccess ? uiText('本机访问') : uiText('远程访问'));
const system = computed(() => hostOs.value && ({ win32: 'Windows', darwin: 'macOS', linux: 'Linux' })[hostOs.value]);
const status = computed(() => {
  if (request.value) return uiText('检查中…');
  if (host && !expanded.value && (connection.value === 'idle' || connection.value === 'connected')) return host;
  switch (connection.value) {
    case 'connected': return uiText('已连接');
    case 'degraded': return uiText('服务异常');
    case 'offline': return uiText('已断开');
    case 'unknown': return uiText('状态未知');
    default: return access.value;
  }
});
const canOpen = (key: string) => availablePanels.value.some(panel => panel.key === key);

const pageSize = 5;
const pageLimit = ref(pageSize);
const pagesOpen = ref(false);
const opening = shallowRef<DockHtmlPage>();
function resetPages() {
  pagesOpen.value = false;
  pageLimit.value = pageSize;
  opening.value = undefined;
}
async function preview(page: DockHtmlPage) {
  if (!pagesOpen.value || opening.value) return;
  opening.value = page;
  try {
    await previewDockPage(page);
  } finally {
    if (opening.value === page) opening.value = undefined;
  }
}

async function refresh() {
  if (request.value) return;
  expanded.value = true;
  const current = new AbortController();
  request.value = current;
  const timeout = window.setTimeout(() => current.abort(), 4000);
  try {
    const result = await readDockServer(apiGet, current.signal);
    if (request.value !== current) return;
    connection.value = result.state === 'unknown' && backendDown.value ? 'offline' : result.state;
    snapshot.value = { version: result.version, at: Date.now() };
  } finally {
    window.clearTimeout(timeout);
    if (request.value === current) request.value = undefined;
  }
}

function close() {
  expanded.value = false;
  request.value?.abort();
  request.value = undefined;
}

// 复用对话页的失联和恢复信号。仅在用户打开或刷新详情时取版本和健康快照。
watch(backendDown, down => { connection.value = down ? 'offline' : 'connected'; });
watch([currentId, () => auth.token], () => {
  close();
  resetPages();
  snapshot.value = undefined;
  connection.value = backendDown.value ? 'offline' : 'idle';
}, { flush: 'sync' });
watch(() => dockPages.value.length, count => { if (!count) resetPages(); });
watch(workbenchOpen, open => { if (!open) close(); });
onBeforeUnmount(close);
</script>

<template>
  <DockSection :title="uiText('服务器')">
    <template #actions="{ open }">
      <button v-if="open" type="button" class="dock-tool" :aria-label="uiText('刷新服务器状态')"
        :title="uiText('刷新服务器状态')" :aria-disabled="!!request" :aria-controls="id" @click="refresh"
        v-html="ICONS.refresh"></button>
    </template>
    <button class="dock-row" type="button" :aria-expanded="expanded" :aria-controls="id"
      data-testid="dock-server" @click="expanded ? close() : refresh()">
      <span class="dock-icon" aria-hidden="true" v-html="ICONS.gateway"></span>
      <span class="dock-name">OwlAgent</span>
      <span class="dock-meta server-state" :data-state="request ? 'checking' : connection" aria-live="polite">{{ status }}</span>
    </button>
    <div v-show="expanded" :id="id" class="dock-detail server-detail" :aria-busy="!!request">
      <dl>
        <template v-if="address">
          <dt>{{ uiText('服务器地址') }}</dt>
          <dd dir="ltr">{{ address }}</dd>
        </template>
        <dt>{{ uiText('运行环境') }}</dt>
        <dd>{{ access }}<template v-if="system"> · {{ system }}</template></dd>
        <template v-if="snapshot">
          <dt>{{ uiText('服务版本') }}</dt>
          <dd>{{ snapshot.version ? 'v' + snapshot.version : uiText('版本信息暂不可用') }}</dd>
          <dt>{{ uiText('上次检查') }}</dt>
          <dd>{{ formatFullTimeMin(snapshot.at) }}</dd>
        </template>
      </dl>
      <p v-if="!request && (connection === 'unknown' || connection === 'offline')" role="alert">
        {{ uiText('无法确认服务器状态，请刷新重试。') }}
      </p>
      <p v-if="mediaUnavailable" role="status">{{ uiText('媒体存储不可用') }}</p>
      <p v-if="auth.user?.role === 'admin' && supervisorMissing" role="status">{{ uiText('看护进程已断开') }}</p>
      <div v-if="canOpen('settings') || canOpen('logs')" class="server-links">
        <button v-if="canOpen('settings')" type="button" @click="onMenuSelect('settings')">{{ uiText('设置') }}</button>
        <button v-if="canOpen('logs')" type="button" @click="onMenuSelect('logs')">{{ uiText('运行日志') }}</button>
      </div>
    </div>
    <template v-if="dockPages.length">
      <button class="dock-row" type="button" :aria-expanded="pagesOpen" :aria-controls="id + '-pages'"
              data-testid="dock-page-list" @click="pagesOpen = !pagesOpen">
        <span class="dock-icon" aria-hidden="true" v-html="ICONS.browser"></span>
        <span class="dock-name">{{ uiText('网页预览') }}</span>
        <span class="dock-meta">{{ dockPages.length }}</span>
      </button>
      <div v-show="pagesOpen" :id="id + '-pages'" class="dock-detail" :aria-busy="!!opening">
        <div v-for="page in dockPages.slice(0, pageLimit)" :key="page.path" class="page-entry">
          <span dir="auto">{{ page.name }}</span>
          <button class="dock-action" type="button" :disabled="!!opening"
                  :title="uiText('在内置浏览器里打开这个网页')" :aria-label="uiText('预览') + ' ' + page.path"
                  @click="preview(page)">{{ opening?.path === page.path ? uiText('打开中…') : uiText('预览') }}</button>
          <code dir="ltr">{{ page.path }}</code>
        </div>
        <button v-if="pageLimit < dockPages.length" class="dock-action" type="button"
                @click="pageLimit += pageSize">{{ uiText('显示更多') }}</button>
      </div>
    </template>
  </DockSection>
</template>

<style scoped>
.server-state { display: inline-flex; align-items: center; gap: 5px; }
.server-state:is([data-state=connected], [data-state=degraded], [data-state=offline], [data-state=unknown])::before {
  content: ''; flex: none; width: 6px; height: 6px; border-radius: 50%; background: var(--danger);
}
.server-state[data-state=connected]::before { background: var(--ok); }
.server-state[data-state=degraded]::before { background: var(--warn); }
.server-detail dl { display: grid; grid-template-columns: minmax(0, auto) minmax(0, 1fr); gap: 5px 10px; margin: 0; }
.server-detail dt { color: var(--fg-faint); }
.server-detail dd { margin: 0; text-align: end; color: var(--fg); user-select: text; overflow-wrap: anywhere; }
.server-detail p { margin: 6px 0 0; color: var(--warn); }
.server-links { display: flex; flex-wrap: wrap; gap: 4px 14px; margin-top: 5px; }
.server-links button { min-height: 30px; color: var(--accent-text); font: inherit; }
.server-links button:is(:hover, :focus-visible) { text-decoration: underline; }
.page-entry { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; column-gap: 8px; }
.page-entry + .page-entry { margin-top: 6px; }
.page-entry span { color: var(--fg); overflow-wrap: anywhere; }
.page-entry code { grid-column: 1 / -1; font-family: var(--ui-mono); overflow-wrap: anywhere; user-select: text; }
@media (max-width: 1279px) { .server-links button { min-height: 40px; } }
</style>
