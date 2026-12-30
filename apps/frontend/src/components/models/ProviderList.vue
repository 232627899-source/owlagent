<script setup lang="ts">
import { ui as uiText } from '../../i18n/ui';
import { computed, ref, watch } from 'vue';
import ModelNameField from './ModelNameField.vue';
import { ICONS } from '../../utils/icons';
import { missingRelayModels } from '../../data/relayCatalog';
import { compact, modelProviders } from '../chat/modelCatalog';
import { modelHost, type CommitChange, type Inventory, type ModelSource } from '../../utils/modelFilter';

const props = defineProps<{
  providers: ModelSource[]; inventory?: Inventory; busy: boolean; commit: CommitChange;
  issuesFor: (id: string) => Array<{ key: string; text: string }>;
}>();
const emit = defineEmits<{ view: [id: string]; append: [id: string] }>();
const query = ref('');
const open = ref('');
const name = ref('');
const limit = ref('');
const error = ref('');
const note = ref('');
const confirm = ref(false);
const current = computed(() => props.providers.find(p => p.id === open.value));
const extra = computed(() => current.value ? missingRelayModels(current.value) : []);
const occupied = computed(() => props.inventory?.inUseElsewhere.some(r => r.providerId === open.value));
const assigned = computed(() => props.inventory?.reserved.filter(r => r.providerId === open.value).length ?? 0);
const sources = computed(() => {
  const all = modelProviders(props.providers, true);
  const words = query.value.split(/\s+/).map(compact).filter(Boolean);
  return all.flatMap(({ label, group }, i) => {
    const p = props.providers[i];
    const host = modelHost(p);
    const text = compact([label, host, p.type, p.from, p.shared ? uiText('共享') : uiText('自有')].join(' '));
    return words.every(w => text.includes(w)) ? [{ label, p, host, count: group.models.length }] : [];
  });
});
function toggle(p?: ModelSource) {
  open.value = p && open.value !== p.id ? p.id : '';
  name.value = p?.name || '';
  limit.value = p?.maxOutputTokens?.toString() || '';
  note.value = error.value = '';
  confirm.value = false;
}
watch(query, () => toggle());
async function save(action: 'delete-provider' | 'settings' | 'append') {
  const providerId = open.value;
  if (!providerId || props.busy) return;
  note.value = error.value = '';
  try {
    if (action === 'delete-provider') {
      await props.commit({ action, providerId });
      toggle();
      note.value = uiText('已删除服务商');
    } else if (action === 'settings') {
      if (limit.value && (!/^\d+$/.test(limit.value) || Number(limit.value) < 1 || Number(limit.value) > 1_000_000)) {
        error.value = uiText('请填入 1 至 1000000 的整数，或留空。');
        return;
      }
      await props.commit({ action, providerId, maxOutputTokens: Number(limit.value),
        name: name.value !== current.value?.name ? name.value : undefined });
      note.value = uiText('已保存服务商设置');
    } else {
      const n = await props.commit({ action, providerId, models: extra.value });
      note.value = (uiText('已补充') + ' ') + n + (' ' + uiText('个灵刻模型'));
    }
  } catch (e) { error.value = (e as Error).message; }
}
</script>

<template>
  <section class="providers-page">
    <div class="filters">
      <label class="model-search">
        <span aria-hidden="true" v-html="ICONS.search"></span>
        <input v-model="query" type="search" aria-label="搜索服务商" placeholder="搜索服务商、域名或共享来源" :disabled="busy" />
        <button v-if="query" type="button" aria-label="清空搜索" :disabled="busy" @click="query = ''">×</button>
      </label>
      <span class="total">{{ sources.length }} 家服务商</span>
    </div>
    <div v-if="note" role="status" class="feedback">{{ note }}</div>
    <div class="source-scroll">
      <div v-if="!sources.length" class="no-results">
        <strong>{{ query ? '没有匹配的服务商' : '还没有服务商' }}</strong>
        <button v-if="query" type="button" class="text-btn" @click="query = ''">清除筛选</button>
        <button v-else type="button" class="text-btn" @click="emit('append', '')">添加模型</button>
      </div>
      <article v-for="{ label, p, host, count } in sources" :key="p.id" :data-provider="p.id">
        <div class="source-header">
          <div class="identity">
            <strong>{{ label }}</strong>
            <small>{{ host || p.type }}<span v-if="p.shared"> · {{ p.from }} 共享</span><span v-else-if="inventory?.shared.includes(p.id)"> · 已共享</span></small>
          </div>
          <div class="actions">
            <button type="button" :disabled="busy" class="text-btn" @click="emit('view', p.id)">查看 {{ count }} 个模型</button>
            <template v-if="!p.shared && inventory">
              <button type="button" :disabled="busy" class="compact" @click="emit('append', p.id)">批量添加</button>
              <button type="button" :disabled="busy" class="settings" :aria-expanded="open === p.id" @click="toggle(p)">
                {{ open === p.id ? '收起' : '管理' }}
              </button>
            </template>
          </div>
        </div>
        <p v-for="issue in issuesFor(p.id)" :key="issue.key" class="warning" data-testid="model-issue-badge">{{ issue.text }}</p>
        <div v-if="open === p.id" class="manage">
          <template v-if="!confirm">
            <form class="limit" @submit.prevent="save('settings')">
              <label class="rename">显示名称
                <ModelNameField v-model.trim="name" :disabled="busy" maxlength="100" required
                  @submit="name && save('settings')" />
              </label>
              <label>单次最大输出 <input v-model.trim="limit" type="text" inputmode="numeric" :disabled="busy" maxlength="8" placeholder="不限制" /></label>
              <small>Token</small>
              <button type="submit" class="text-btn" :disabled="busy || !name || (limit === (p.maxOutputTokens?.toString() || '') && p.name === name)">保存设置</button>
            </form>
            <button v-if="extra.length" type="button" class="text-btn" :disabled="busy" @click="save('append')">
              补充 {{ extra.length }} 个灵刻模型
            </button>
            <p v-if="occupied">其他用户或角色仍在使用，暂不能删除服务商。</p>
            <button v-else type="button" class="warning" :disabled="busy" @click="confirm = true; error = note = ''">删除服务商</button>
          </template>
          <template v-else>
            <strong>删除「{{ label }}」？</strong>
            <p>将删除这家服务商的连接、密钥、{{ count }} 个模型和已保存参数。此操作无法撤销。</p>
            <p v-if="assigned" class="warning">其中有 {{ assigned }} 个模型正在使用。删除后需要重新确认模型配置。</p>
            <p v-if="inventory?.shared.includes(p.id)" class="warning">共享对象将同时失去访问权限。</p>
            <div class="end-actions">
              <button type="button" class="compact" :disabled="busy" @click="confirm = false; error = ''">取消</button>
              <button type="button" class="red-btn" :disabled="busy || occupied" @click="save('delete-provider')">确认删除服务商</button>
            </div>
          </template>
          <p v-if="error" role="alert" class="warning">{{ error }}</p>
        </div>
      </article>
    </div>
  </section>
</template>

<style scoped>
.providers-page { min-height:0; display:flex; flex-direction:column; }
.source-scroll { padding:0 var(--model-pad) 16px; overflow:auto; overscroll-behavior:contain; }
.total,small,p { font-size:var(--font-caption); color:var(--fg-dim); }
.total { padding-left:4px; }
/* 所有服务商连成一张圆角卡片，家与家之间只用细线隔开。 */
article { padding:13px 16px; background:var(--tile-bg); border-bottom:1px solid var(--line-soft); overflow-wrap:anywhere; }
article:first-of-type { border-radius:var(--ui-radius) var(--ui-radius) 0 0; }
article:last-of-type { border-bottom:0; border-radius:0 0 var(--ui-radius) var(--ui-radius); }
article:first-of-type:last-of-type { border-radius:var(--ui-radius); }
.source-header,.actions,.limit { display:flex; align-items:center; gap:10px 14px; flex-wrap:wrap; }
.source-header { justify-content:space-between; }
.identity { flex:1 1 160px; display:grid; gap:2px; }
.identity strong { font-weight:600; }
.actions button { white-space:nowrap; }
.actions .settings { min-height:32px; padding:6px 10px; border-radius:var(--button-radius); font-weight:500; }
.actions .settings:hover:not(:disabled),.actions .settings[aria-expanded=true] { background:var(--chip-bg); }
article > .warning { margin:8px 0 0; }
.manage { margin-top:12px; border-top:1px solid var(--line-soft); padding-top:14px; display:grid; gap:12px; justify-items:start; }
.limit { gap:8px; width:100%; }
.limit label { display:flex; align-items:center; gap:8px; white-space:nowrap; min-width:0; }
.limit input { width:110px; min-width:0; }
.limit .rename .model-name-field { flex:1; }
.limit .rename { flex:1 1 294px; min-width:0; }
.manage p { margin:0; }
.manage > button.warning {
  min-height:32px; padding:6px 15px; font-weight:500; border-radius:var(--button-radius); background:color-mix(in srgb,var(--danger) 9%,transparent);
}
.manage > button.warning:hover:not(:disabled) { color:#fff; background:var(--danger-fill); }
.manage .end-actions { margin:0; width:100%; }
@media(max-width:630px) {
  .total { display:none; }
  .actions { gap:6px 10px; flex:1 0 100%; }
  .settings { margin-left:auto; }
}
/* 320 宽时三个按钮仍排得进一行 */
@media(max-width:350px) {
  .actions { gap:6px; }
  .actions .compact { padding-inline:11px; }
  .actions .settings { padding-inline:5px; }
}
@media(hover:none) {
  .actions .settings,.manage > button.warning { min-height:40px; }
}
</style>
