<script setup lang="ts">
import { ui as uiText } from '../../i18n/ui';
import ModelSelect from './ModelSelect.vue';
import { computed, ref, watch } from 'vue';
import { describePurpose, modelPurposes, parseIds, type CommitChange, type ModelSource } from '../../utils/modelFilter';
import { modelProviders } from '../chat/modelCatalog';

const props = defineProps<{
  providers: ModelSource[]; id: string; busy: boolean; commit: CommitChange; shared: boolean;
}>();
const emit = defineEmits<{ source: [id: string]; saved: [id: string] }>();
const sources = computed(() => modelProviders(props.providers, true));
const options = computed(() => sources.value.map(p => ({
  value: p.group.id, label: p.label + (' ' + uiText('· 已有') + ' ') + p.group.models.length + (' ' + uiText('个模型')),
})));
const current = computed(() => props.providers.find(p => p.id === props.id));
const raw = ref('');
const expanded = ref('');
const error = ref('');
const parsed = computed(() => parseIds(raw.value, current.value?.models));
const preview = computed(() => {
  const result = new Map<string, string[]>();
  const provider = current.value;
  if (provider) for (const id of parsed.value.added) {
    const name = describePurpose(modelPurposes(id, provider.type, provider.baseURL), id);
    const group = result.get(name) ?? [];
    group.push(id);
    result.set(name, group);
  }
  return result;
});
watch([raw, () => props.id], () => { error.value = ''; expanded.value = ''; });
async function submit() {
  const id = current.value?.id;
  if (!id || props.busy || !parsed.value.added.length) return;
  error.value = '';
  try {
    await props.commit({ action: 'append', providerId: id, models: parsed.value.added });
    emit('saved', id);
  } catch (e) { error.value = (e as Error).message; }
}
</script>

<template>
  <form class="append-page" @submit.prevent="submit">
    <div class="append-source">服务商
      <ModelSelect :model-value="id" label="选择服务商" :disabled="busy" :options="options" @update:model-value="emit('source', $event)" />
    </div>
    <label>模型 ID
      <textarea v-model="raw" aria-label="批量输入模型 ID" :disabled="busy" spellcheck="false" rows="7"
        placeholder="每行一个，或用逗号、分号分隔"></textarea>
    </label>
    <div class="counts" role="status">
      可新增 <b>{{ parsed.added.length }}</b> 个<span v-if="parsed.skipped">，已跳过 {{ parsed.skipped }} 个重复项</span>
      <span v-if="!raw">。将保留原有型号、密钥和默认选择。</span>
    </div>
    <section v-if="preview.size" class="preview" aria-label="自动分类预览">
      <span>按模型 ID 识别用途，点击分类核对型号</span>
      <div class="categories">
        <button v-for="[name, ids] in preview" :key="name" type="button"
                :aria-expanded="expanded === name" @click="expanded = expanded === name ? '' : name">
          {{ name }} <b>{{ ids.length }}</b>
        </button>
      </div>
      <pre v-if="expanded">{{ preview.get(expanded)?.join('\n') }}</pre>
    </section>
    <p v-if="shared">这家服务商已对外共享。新增型号也会同步给共享对象。</p>
    <p v-if="error" class="warning" role="alert">{{ error }}</p>
    <div class="end-actions">
      <button type="button" class="compact" :disabled="busy || !raw" @click="raw = ''">清空</button>
      <button type="submit" class="blue-btn" :disabled="busy || !parsed.added.length || !current">
        {{ busy ? '正在添加…' : parsed.added.length ? '添加 ' + parsed.added.length + ' 个模型' : '添加模型' }}
      </button>
    </div>
  </form>
</template>

<style scoped>
label,.append-source { display:block; font-weight:500; margin-top:18px; }
.append-source { margin-top:0; }
.model-select,textarea { display:block; width:100%; margin-top:8px; font-weight:var(--ui-weight); }
textarea { padding:11px 12px; resize:vertical; min-height:80px; line-height:1.65; }
.counts,.preview,p { font-size:var(--font-caption); line-height:1.6; color:var(--fg-dim); margin:12px 0; }
.counts b { font-weight:600; color:var(--fg); font-variant-numeric:tabular-nums; }
.preview > span { display:block; margin-bottom:8px; }
.categories { display:flex; flex-wrap:wrap; gap:7px; }
.categories button { padding:5px 12px; border-radius:var(--button-radius); color:var(--fg); background:var(--chip-bg); }
.categories button:hover { background:var(--chip-hover); }
.categories button[aria-expanded=true] { color:#fff; background:var(--primary-fill); }
.categories b { font-weight:600; font-variant-numeric:tabular-nums; padding-left:4px; }
pre { background:var(--tile-bg); border-radius:var(--ui-radius); padding:12px 14px; font:inherit; line-height:1.8; white-space:pre-wrap; max-height:140px; overflow:auto; overflow-wrap:anywhere; }
@media (hover:none) { .categories button { min-height:40px; } }
</style>
