<script setup lang="ts">
import { ui as uiText } from '../i18n/ui';
import { closeFormDialog, createDelWithConfirm } from '../utils/formbits'; // 表单对话框取消原语（四面板同款归一·2026-08-25）
import { parseMcpArgs, formatMcpArgs, parseMcpPairs } from '../utils/mcpForm';
import { ref, computed, onMounted } from 'vue';
import {
  listMcp,
  listTransports,
  createMcp,
  updateMcp,
  setMcpEnabled,
  testMcp,
  removeMcp,
  adminEnableMcp,
  getMcpAllowlist,
  setMcpAllowlist,
  listMcpPendingAdmin,
  type McpInput,
  type McpPendingItem,
  type McpServer,
  type McpTransportMeta,
  type McpTransport,
} from '../api/mcp';
import { useAuthStore } from '../stores/auth';
import { ICONS } from '../utils/icons';

/**
 * MCP 服务（Model Context Protocol）：连接外部 MCP server 为 AI 引入工具。
 * 三种传输：stdio（本地进程）/ sse / http（远程）。env、headers 的值加密、对外只显示键名。
 */
const emit = defineEmits<{ (e: 'close'): void }>();

const auth = useAuthStore();
const isAdmin = computed(() => auth.user?.role === 'admin');

const servers = ref<McpServer[]>([]);
const transports = ref<McpTransportMeta[]>([]);
const loading = ref(true);
const error = ref('');
const busy = ref(false);

const showForm = ref(false);
const query = ref('');
const filter = ref<'all' | 'attention' | 'off'>('all');
const testing = ref('');
const allowReady = ref(false);
const allowFailed = ref(false);
const editVersion = ref<number>();
const isAttention = (s: McpServer) => s.pendingAdmin || s.status === 'error' || s.status === 'unconfigured';
const attentionCount = computed(() => servers.value.filter(isAttention).length);
const visibleServers = computed(() => {
  const key = query.value.trim().toLowerCase();
  return servers.value.filter((s) => {
    if (filter.value === 'attention' && !isAttention(s)) return false;
    if (filter.value === 'off' && s.enabled) return false;
    return !key || [s.name, s.description, s.transport].some((v) => v?.toLowerCase().includes(key));
  });
});
function resetFilter() {
  query.value = '';
  filter.value = 'all';
  confirmDel.value = null;
}
const editId = ref<string | null>(null);
const fName = ref('');
const fDesc = ref('');
const fTransport = ref<McpTransport>('stdio');
const fCommand = ref('');
const fArgs = ref('');
const fUrl = ref('');
const fEnv = ref('');
const fHeaders = ref('');
const confirmDel = ref<string | null>(null);
const testResult = ref<Record<string, { message: string; ok: boolean; version: number }>>({});
const allowText = ref('');
const allowMsg = ref('');
const pending = ref<McpPendingItem[]>([]);
const pendingError = ref('');

const STATUS: Record<string, { text: string; cls: string }> = {
  unconfigured: { get text() { return uiText('待完善'); }, cls: 'gray' },
  configured: { get text() { return uiText('已配置'); }, cls: 'blue' },
  connecting: { get text() { return uiText('连接中'); }, cls: 'amber' },
  connected: { get text() { return uiText('上次检测通过'); }, cls: 'green' },
  error: { get text() { return uiText('上次检测失败'); }, cls: 'red' },
};
const selMeta = computed(() => transports.value.find((t) => t.transport === fTransport.value));

async function load(silent = false) {
  if (!silent) loading.value = true;
  error.value = '';
  confirmDel.value = null;
  try {
    const [sl, tl] = await Promise.all([listMcp(), listTransports()]);
    servers.value = sl.servers;
    transports.value = Array.isArray(tl?.transports)
      ? tl.transports.filter(t => ['stdio', 'sse', 'http'].includes(t?.transport)) : [];
    if (!transports.value.length) throw new Error(uiText('未获取到可用的传输方式，请刷新列表。'));
    for (const [id, result] of Object.entries(testResult.value)) {
      if (!sl.servers.some((s) => s.id === id && s.updatedAt === result.version)) delete testResult.value[id];
    }
  } catch (e) {
    error.value = (e as Error).message || uiText('加载失败');
  }
  loading.value = false;
}
async function loadAllowlist() {
  if (!isAdmin.value) return;
  try {
    allowFailed.value = false;
    const r = await getMcpAllowlist();
    allowReady.value = true;
    allowText.value = r.allowlist.join(' ');
  } catch {
    allowReady.value = false;
    allowFailed.value = true;
  }
}
async function loadPending() {
  if (!isAdmin.value) {
    pending.value = [];
    pendingError.value = '';
    return;
  }
  try {
    pending.value = (await listMcpPendingAdmin()).pending;
    pendingError.value = '';
  } catch (e) {
    pendingError.value = (e as Error).message || uiText('无法读取待审批清单');
  }
}
async function saveAllowlist() {
  if (!allowReady.value || busy.value) return;
  busy.value = true;
  allowMsg.value = '';
  try {
    const r = await setMcpAllowlist(allowText.value.split(/[\s,，]+/).filter(Boolean));
    allowText.value = r.allowlist.join(' ');
    allowMsg.value = uiText('已保存');
    await load();
  } catch (e) {
    allowMsg.value = (e as Error).message || uiText('保存失败');
  }
  busy.value = false;
}
async function adminEnable(s: McpServer, workspaceKey?: string) {
  busy.value = true;
  try {
    const result = await adminEnableMcp(s.id, workspaceKey, s.updatedAt);
    if (workspaceKey) await load();
    else servers.value = result.servers;
    await loadPending();
  } catch (e) {
    error.value = (e as Error).message || uiText('启用失败');
    await loadPending();
  }
  busy.value = false;
}
onMounted(() => load());
onMounted(loadAllowlist);
onMounted(loadPending);

function openCreate() {
  error.value = '';
  confirmDel.value = null;
  editVersion.value = undefined;
  editId.value = null;
  fName.value = '';
  fDesc.value = '';
  fTransport.value = transports.value.find(t => t.transport === 'stdio')?.transport ?? transports.value[0]?.transport ?? 'stdio';
  fCommand.value = '';
  fArgs.value = '';
  fUrl.value = '';
  fEnv.value = '';
  fHeaders.value = '';
  showForm.value = true;
}
function openEdit(s: McpServer) {
  error.value = '';
  confirmDel.value = null;
  editVersion.value = s.updatedAt;
  editId.value = s.id;
  fName.value = s.name;
  fDesc.value = s.description || '';
  fTransport.value = s.transport;
  fCommand.value = s.command || '';
  fArgs.value = formatMcpArgs(s.args || []);
  fUrl.value = s.url || '';
  fEnv.value = '';
  fHeaders.value = '';
  showForm.value = true;
}
function cancelForm() {
  error.value = fEnv.value = fHeaders.value = '';
  closeFormDialog(showForm, editId); // 表单取消收口 formbits（四面板同款归一）
}
async function save() {
  if (busy.value) return;
  if (!fName.value.trim()) {
    error.value = uiText('请填写服务名称');
    return;
  }
  busy.value = true;
  error.value = '';
  try {
    const input: McpInput = {
      name: fName.value.trim(), description: fDesc.value.trim(), transport: fTransport.value,
      expectedVersion: editVersion.value,
    };
    if (input.transport === 'stdio') {
      input.command = fCommand.value.trim();
      if (!input.command) throw new Error(uiText('请填写启动命令。'));
      input.args = parseMcpArgs(fArgs.value);
      if (fEnv.value.trim()) input.env = parseMcpPairs(fEnv.value);
    } else {
      input.url = fUrl.value.trim();
      const url = URL.canParse(input.url) ? new URL(input.url) : null;
      if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
        throw new Error(uiText('请填写有效的 HTTP 或 HTTPS 地址，认证信息请放入请求头。'));
      }
      if (fHeaders.value.trim()) input.headers = parseMcpPairs(fHeaders.value, true);
      const original = servers.value.find((s) => s.id === editId.value);
      if (original?.hasHeaders && input.url !== original.url && !input.headers) {
        throw new Error(uiText('地址已更改，请重新填写完整请求头，避免将原有密钥发往其他地址。'));
      }
    }
    if (editId.value) servers.value = (await updateMcp(editId.value, input)).servers;
    else servers.value = (await createMcp(input)).servers;
    if (editId.value) delete testResult.value[editId.value];
    resetFilter();
    cancelForm();
    await loadPending();
  } catch (e) {
    error.value = (e as Error).message;
  }
  busy.value = false;
}
async function toggle(s: McpServer) {
  busy.value = true;
  try {
    servers.value = (await setMcpEnabled(s.id, !s.enabled)).servers;
    delete testResult.value[s.id];
    await loadPending();
  } catch (e) {
    error.value = (e as Error).message;
  }
  busy.value = false;
}
const del = createDelWithConfirm(busy, error, confirmDel, async (id: string) => {
  servers.value = (await removeMcp(id)).servers;
  delete testResult.value[id];
  await loadPending();
});
async function test(s: McpServer) {
  if (busy.value || s.pendingAdmin) return;
  busy.value = true;
  testing.value = s.id;
  confirmDel.value = null;
  delete testResult.value[s.id];
  try {
    const r = await testMcp(s.id);
    const names = r.tools || [];
    const preview = names.length ? ' · ' + names.slice(0, 8).join('、') + (names.length > 8 ? (' ' + uiText('等')) : '') : '';
    const message = r.ok ? (uiText('检测通过，发现') + ' ') + (r.toolCount ?? names.length) + (' ' + uiText('个工具')) + preview : r.error || uiText('暂不可用');
    await load(true);
    const latest = servers.value.find((row) => row.id === s.id);
    if (!error.value && latest && latest.status === (r.ok ? 'connected' : 'error') &&
        (r.updatedAt === undefined || latest.updatedAt === r.updatedAt)) {
      testResult.value[s.id] = { message, ok: r.ok, version: latest.updatedAt };
      if (filter.value === 'attention' && !isAttention(latest)) filter.value = 'all';
    }
  } catch (e) {
    await load(true);
    error.value = (e as Error).message || uiText('连接测试失败，请重试。');
  } finally {
    testing.value = '';
    busy.value = false;
  }
}
</script>

<template>
  <div class="overlay" v-backdrop-close="() => emit('close')">
    <div data-sheet="mcp" class="panel" role="dialog" aria-modal="true" aria-label="MCP 服务">
      <header class="ph">
        <strong>MCP 服务</strong>
        <button class="x" @click="emit('close')" aria-label="关闭" v-html="ICONS.close"></button>
      </header>
      <div class="hint">本地进程启用后可向对话提供工具。远程 HTTP 和 SSE 目前仅支持连通测试。密钥只显示键名。</div>
      <p v-if="error && !showForm" class="err" role="alert">{{ error }} <button class="mini" :disabled="busy" @click="load()">刷新列表</button></p>

      <div v-if="loading" class="empty">加载中…</div>
      <template v-else>
        <fieldset v-if="showForm" class="form" :disabled="busy">
          <legend>{{ editId ? '编辑服务' : '添加服务' }}</legend>
          <div class="frow">
            <label>传输方式</label>
            <div class="seg" role="group" aria-label="传输方式">
              <button v-for="t in transports" :key="t.transport" type="button" class="seg-b"
                      :class="{ on: fTransport === t.transport }" :aria-pressed="fTransport === t.transport"
                      @click="fTransport = t.transport">{{ t.label?.trim() || t.transport }}</button>
            </div>
            <div v-if="selMeta" class="note">{{ selMeta.note }}</div>
          </div>
          <div class="frow">
            <label for="mcp-name">服务名称</label>
            <input id="mcp-name" v-model="fName" class="in" maxlength="60" placeholder="如：文件系统" />
          </div>
          <div class="frow">
            <label for="mcp-desc">说明（可选）</label>
            <input id="mcp-desc" v-model="fDesc" class="in" maxlength="300" placeholder="这个 MCP 服务提供什么工具" />
          </div>

          <template v-if="fTransport === 'stdio'">
            <div class="frow">
              <label for="mcp-command">启动命令</label>
              <input id="mcp-command" v-model="fCommand" class="in" maxlength="500" placeholder="如：npx" />
            </div>
            <div class="frow">
              <label for="mcp-args">参数（带空格时加引号，也支持 JSON 数组）</label>
              <input id="mcp-args" v-model="fArgs" class="in" placeholder="-y @modelcontextprotocol/server-filesystem /data" />
            </div>
            <div class="frow">
              <label for="mcp-env">环境变量（每行 KEY=VALUE，可选）</label>
              <textarea id="mcp-env" v-model="fEnv" class="in ta" rows="2" :placeholder="editId ? '留空＝不修改' : 'API_TOKEN=xxx'" />
            </div>
          </template>
          <template v-else>
            <div class="frow">
              <label for="mcp-url">服务地址（URL）</label>
              <input id="mcp-url" v-model="fUrl" class="in" maxlength="500" placeholder="https://mcp.example.com/sse" />
            </div>
            <div class="frow">
              <label for="mcp-headers">请求头（每行 KEY=VALUE，可选）</label>
              <textarea id="mcp-headers" v-model="fHeaders" class="in ta" rows="2" :placeholder="editId ? '留空＝不修改' : 'Authorization=Bearer xxx'" />
            </div>
          </template>

          <p class="note" v-if="editId">留空保留原密钥。填写环境变量或请求头时，请提供完整列表，保存后将替换原列表。</p>
          <p v-if="error" role="alert" class="err">{{ error }}</p>
          <div class="factions">
            <button class="mini ok" :disabled="busy" @click="save">{{ editId ? '保存修改' : '添加服务' }}</button>
            <button class="mini" @click="cancelForm">取消</button>
          </div>
        </fieldset>
        <template v-else>
          <div class="toolbar">
            <div><strong>{{ servers.length }} 项服务</strong><span v-if="attentionCount" class="note"> · {{ attentionCount }} 项待处理</span></div>
            <button class="mini" :disabled="busy" @click="load(); loadPending()">刷新</button>
            <button class="add" :disabled="busy || !transports.length" @click="openCreate">＋ 添加 MCP 服务</button>
          </div>
          <div v-if="servers.length" class="finder">
            <input v-model="query" class="in" type="search" aria-label="搜索 MCP 服务" placeholder="搜索名称、说明或传输方式" @input="confirmDel = null">
            <select v-model="filter" class="in" aria-label="服务状态" @change="confirmDel = null">
              <option value="all">全部状态</option>
              <option value="attention">待处理</option>
              <option value="off">已停用</option>
            </select>
          </div>

          <div v-if="isAdmin && pendingError" class="err">待审批清单加载失败：{{ pendingError }}</div>
          <div v-if="isAdmin && pending.length" class="form" data-testid="mcp-pending-list">
            <div class="frow">
              <label>待审批的启动配置（{{ pending.length }}）</label>
              <div class="note">逐项核对目标工作区和启动内容。只批准当前配置，不会因此放开其他命令。</div>
            </div>
            <ul class="list">
              <li v-for="item in pending" :key="`${item.workspaceKey}/${item.server.id}`" class="item">
                <div class="ihead">
                  <span class="iname">{{ item.server.name }}</span>
                  <span class="plat">{{ item.workspaceKey }}</span>
                </div>
                <div class="tnote">{{ item.server.command }} {{ formatMcpArgs(item.server.args || []) }}</div>
                <div v-if="item.server.envKeys.length" class="tnote">环境变量名 · {{ item.server.envKeys.join('、') }}</div>
                <div class="iops">
                  <button class="mini ok" :disabled="busy" data-testid="mcp-pending-approve" @click="adminEnable(item.server, item.workspaceKey)">批准当前配置</button>
                </div>
              </li>
            </ul>
          </div>

          <div v-if="!servers.length && !error" class="empty rich">
            <p class="rt">还没有 MCP 服务</p>
            <p class="rs">从可信来源添加服务，再测试它能提供哪些工具。</p>
          </div>

          <div v-if="servers.length && !visibleServers.length" class="empty">未找到匹配服务 <button class="mini" @click="resetFilter">清除筛选</button></div>
          <ul v-if="visibleServers.length" class="list">
            <li v-for="s in visibleServers" :key="s.id" class="item" :class="{ off: !s.enabled }">
              <div class="ihead">
                <span class="iname">{{ s.name }}</span>
                <span class="plat">{{ s.transport }}</span>
                <span v-if="testing === s.id" class="badge amber" role="status">检测中…</span>
                <span v-else-if="!s.pendingAdmin" class="badge" :class="STATUS[s.status]?.cls">{{ STATUS[s.status]?.text || '待检测' }}</span>
                <span v-if="s.transport !== 'stdio'" class="badge gray">仅检测</span>
                <span v-if="!s.pendingAdmin && !testing && s.status === 'connected' && s.toolCount != null" class="badge gray">{{ s.toolCount }} 个工具</span>
                <span v-if="!s.enabled" class="badge gray">已停用</span>
                <span v-if="s.pendingAdmin" class="badge amber" data-testid="mcp-pending-admin">待管理员启用</span>
              </div>
              <div v-if="s.description" class="idesc">{{ s.description }}</div>
              <div v-if="s.pendingAdmin" class="tnote">当前启动配置还未获管理员逐项批准，已保留但不会执行。请管理员审批当前命令、参数与环境；任何实质修改后都需重新审批。</div>
              <div v-if="s.envKeys.length || s.headerKeys.length" class="ifp">密钥已保存：{{ [...s.envKeys, ...s.headerKeys].join(', ') }}</div>
              <div v-if="testResult[s.id]?.version === s.updatedAt" role="status" class="tnote" :class="{ err: !testResult[s.id].ok }">{{ testResult[s.id].message }}</div>
              <div v-else-if="s.status === 'error' && !testing && !s.pendingAdmin" class="tnote err">{{ s.lastError }}</div>
              <div class="iops">
                <button v-if="isAdmin && s.pendingAdmin" class="mini ok" :disabled="busy" data-testid="mcp-admin-enable" @click="adminEnable(s)">一键启用</button>
                <button class="mini ok" :disabled="busy || s.pendingAdmin || s.status === 'unconfigured'" @click="test(s)">{{ testing === s.id ? '检测中…' : '测试连通' }}</button>
                <button class="mini" :disabled="busy" @click="openEdit(s)">配置</button>
                <button class="mini" :disabled="busy || (!s.enabled && s.pendingAdmin)" @click="toggle(s)">{{ s.enabled ? '停用' : '启用' }}</button>
                <template v-if="confirmDel === s.id">
                  <span class="cq">删除？</span>
                  <button class="mini" @click="confirmDel = null">取消</button>
                  <button class="mini danger go" :disabled="busy" @click="del(s.id)">确认</button>
                </template>
                <button v-else class="mini danger" :disabled="busy" @click="confirmDel = s.id">删除</button>
              </div>
            </li>
          </ul>
          <div v-if="isAdmin" class="frow allowrow">
            <details><summary>管理员设置 · 本机命令白名单</summary>
            <label for="mcp-allow">可用命令（空格分隔）</label>
            <input id="mcp-allow" v-model="allowText" :disabled="!allowReady || busy" class="in" data-testid="mcp-allowlist-input" placeholder="npx node python uvx" />
            <div class="allowops">
              <button class="mini" :disabled="busy || !allowReady" @click="saveAllowlist">保存白名单</button>
              <button v-if="allowFailed" class="mini" @click="loadAllowlist">读取失败，重试</button>
              <span v-if="allowMsg" class="note">{{ allowMsg }}</span>
            </div>
            <div class="note">此名单用于本机兼容。云端普通用户必须逐项审批当前命令、参数与环境；修改后须重新审批。留空保存＝恢复默认四项。</div>
            </details>
          </div>

        </template>
      </template>
    </div>
  </div>
</template>

<style scoped>
.panel { width: min(754px, 100%); }
.toolbar, .finder { display: flex; gap: 8px; align-items: center; margin-bottom: 14px; }
.toolbar { flex-wrap: wrap; }
.toolbar > button { min-height: 36px; margin: 0; }
.toolbar > div { margin-right: auto; font-size: var(--font-control); }
.toolbar strong { font-weight: 600; }
.toolbar .note { font-size: var(--font-caption); }
.finder > input { min-width: 0; }
.finder > select { flex: none; width: auto; }
.panel .finder .in[type=search] { border-color: transparent; border-radius: var(--button-radius); background-color: var(--chip-bg); padding-inline: 15px; }
.panel .finder .in[type=search]:focus-visible { border-color: color-mix(in srgb, var(--primary-fill) 70%, transparent); background-color: var(--input-bg); }
.add:disabled { opacity: .5; }
.form { min-inline-size: 0; margin-inline: 0; border: 0; }
/* 标题浮动后才会待在卡片内边距里，不然会贴着卡片上沿。 */
.form legend { float: left; width: 100%; margin-bottom: 14px; padding: 0; color: var(--fg); font-size: 15px; font-weight: 600; }
.form legend + .frow { clear: both; }
.form .note { margin-bottom: 12px; }
summary { cursor: pointer; padding: 12px 0; font-size: var(--font-control); font-weight: 500; }
.allowrow { margin: 16px 0 0; border-top: 1px solid var(--line-soft); }
.frow label { display: block; margin-bottom: 6px; }
.seg { display: flex; flex-wrap: wrap; gap: 2px; padding: 2px; border-radius: 10px; background: var(--chip-bg); }
.seg-b {
  flex: 1 1 auto;
  min-height: 30px;
  padding: 5px 13px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--fg);
  font-size: var(--font-caption);
  overflow-wrap: anywhere;
  cursor: pointer;
}
.seg-b.on { background: var(--segment-on); box-shadow: var(--segment-shadow); font-weight: 600; }
.note { margin-top: 8px; font-size: var(--font-caption); color: var(--fg-dim); line-height: 1.6; }
.allowops { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-top: 10px; }
.allowops .note { margin: 0; }
.in { width: 100%; }
.in.ta { resize: vertical; font-family: var(--ui-mono); }
.mini:disabled { opacity: 0.5; cursor: default; }
.item.off .iname { color: var(--fg-dim); }
.ihead { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-bottom: 6px; }
.iname { min-width: 0; font-size: 15px; font-weight: 600; color: var(--fg); }
.plat, .badge { padding: 1px 9px; border-radius: 999px; background: var(--chip-bg); color: var(--fg-dim); font-size: 12px; line-height: 1.6; }
.plat { font-family: var(--ui-mono); }
.badge.blue { color: var(--action-ink); background: color-mix(in srgb, var(--primary-fill) 12%, transparent); }
.badge.amber { color: var(--warn); background: color-mix(in srgb, var(--warn) 10%, transparent); }
.badge.green { color: var(--ok); background: color-mix(in srgb, var(--ok) 11%, transparent); }
.badge.red { color: var(--danger); background: color-mix(in srgb, var(--danger) 9%, transparent); }
.ifp, .tnote, .idesc { margin-bottom: 6px; font-size: var(--font-caption); color: var(--fg-dim); line-height: 1.6; }
.tnote.err { color: var(--danger); }
.iops { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 10px; }
/* 删除放最右，离常用操作远一点；点过以后，问句和两个按钮一起停在右边。 */
.iops > .cq, .iops > .mini.danger:not(.go) { margin-left: auto; }
.cq { font-size: var(--font-caption); color: var(--danger); }
@media (hover: none), (max-width: 700px) {
  .panel button:not(.x), .panel .in { min-height: 40px; }
}
@media (max-width: 540px) {
  .toolbar > div { width: 100%; }
  .toolbar .add { flex: 1; }
}
</style>
