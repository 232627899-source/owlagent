<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { describePurpose, indexModels, modelIssueText, queryModels } from '../../utils/modelFilter';

const props = defineProps<{
  ids: string[]; included: Set<string>; disabled: boolean; type: string; url: string;
  preset: boolean; preferred: string;
}>();
const emit = defineEmits<{ change: [ids: Set<string>]; prefer: [id: string] }>();
const query = ref('');
const review = ref(false);
const page = ref(1);
const size = 20;
const models = computed(() => indexModels([
  { id:'source', name:'', type:props.type, baseURL:props.url, models:props.ids },
]));
const matches = computed(() => queryModels(models.value,query.value)
  .filter(r => !review.value || props.included.has(r.model)));
const pages = computed(() => Math.max(1,Math.ceil(matches.value.length / size)));
const visible = computed(() => matches.value.slice((page.value-1)*size,page.value*size));
const selected = computed(() => matches.value.filter(r => props.included.has(r.model)).length);
const all = computed(() => !!matches.value.length && selected.value === matches.value.length);
const box = ref<HTMLElement>();
watch([query,review,()=>props.ids],()=> { page.value = 1; if (box.value) box.value.scrollTop = 0; });
watch(pages,count=>{ page.value=Math.min(count,page.value); });
watch(page,()=>{ if (box.value) box.value.scrollTop=0; });
watch(()=>props.ids,()=>{ query.value=''; review.value=false; });
watch(()=>props.included.size,n=>{ if (!n) review.value=false; });

function change(ids: string[], on: boolean) {
  const next = new Set(props.included);
  for (const id of ids) {
    if (on) next.add(id);
    else next.delete(id);
  }
  emit('change',next);
}
</script>

<template>
  <details class="import-choices" :open="!preset">
    <summary>导入范围 <b>{{ included.size }} / {{ models.length }}</b> 个型号</summary>
    <input v-model="query" type="search" :disabled="disabled" aria-label="筛选待导入模型" placeholder="按型号或用途筛选" />
    <div class="import-actions">
      <label>
        <input type="checkbox" :disabled="disabled || !matches.length" :checked="all"
          :indeterminate="!!selected && !all" @change="change(matches.map(r=>r.model),!all)" />全选结果 {{ matches.length }}
      </label>
      <button v-if="query && !review" type="button" :disabled="disabled || !matches.length" @click="emit('change',new Set(matches.map(r=>r.model)))">只选匹配项</button>
      <button type="button" :disabled="disabled || !included.size" :aria-pressed="review" @click="review = !review; query = ''">{{ review ? '返回全部' : '查看已选' }}</button>
      <button type="button" :disabled="disabled || !included.size" @click="emit('change',new Set())">清空</button>
    </div>
    <div ref="box" class="import-rows">
      <p v-if="!matches.length">没有匹配的模型</p>
      <div v-for="row in visible" :key="row.key" class="import-row">
        <label><input type="checkbox" :checked="included.has(row.model)" :disabled="disabled"
          @change="change([row.model],!included.has(row.model))" />
          <span>
            <bdi>{{ row.model }}</bdi>
            <small>{{ describePurpose(row.purposes, row.model) }}{{ row.unavailable ? ' · ' + $ui('暂不可分配') : row.input ? ' · ' + $ui('需{0}', [$ui(row.input)]) : '' }}</small>
            <small v-if="row.issue" class="route-note">{{ modelIssueText(row.issue, row.input) }}</small>
          </span>
        </label>
        <button v-if="!row.issue && row.purposes.length" type="button" :disabled="disabled || row.model === preferred"
          :aria-pressed="row.model === preferred" @click="emit('prefer',row.model)">{{ row.model === preferred ? '首选' : '设为首选' }}</button>
      </div>
    </div>
    <div v-if="pages>1" class="import-pager">
      <button type="button" :disabled="page===1" @click="page--">上一页</button>
      <span>{{ page }} / {{ pages }}</span>
      <button type="button" :disabled="page===pages" @click="page++">下一页</button>
    </div>
  </details>
</template>

<style scoped>
/* 放在表单的浅灰分组里，用输入框的底色托出来，不再描边。 */
.import-choices { font-size:var(--font-caption); padding:10px 14px; border-radius:10px; background:var(--input-bg); }
.import-choices summary { cursor:pointer; font-weight:500; padding:2px 0; }
.import-choices summary b { margin-left:6px; font-weight:600; font-variant-numeric:tabular-nums; }
.import-choices input[type=search] { width:100%; min-height:32px; padding:5px 13px; margin:10px 0 6px; border:1px solid transparent; background:var(--chip-bg); border-radius:var(--button-radius); color:var(--fg); outline:none; }
.import-choices input[type=search]:focus { background:var(--input-bg); border-color:color-mix(in srgb,var(--primary-fill) 70%,transparent); box-shadow:var(--focus-ring); }
.import-choices button { font:inherit; font-weight:500; color:var(--action-ink); padding:5px 0; border:none; background:none; cursor:pointer; white-space:nowrap; }
.import-choices button:hover:not(:disabled) { color:var(--fg); }
.import-choices button[aria-pressed=true] { font-weight:600; }
.import-choices button:disabled { cursor:default; }
.import-choices button:disabled:not([aria-pressed=true]) { opacity:.55; }
.import-actions,.import-row,.import-pager { display:flex; gap:4px 14px; align-items:center; padding:4px 0; }
.import-actions { flex-wrap:wrap; }
.import-actions label { margin-right:auto; }
.import-pager { justify-content:center; font-variant-numeric:tabular-nums; }
.import-row { justify-content:space-between; border-top:1px solid var(--line-soft); }
.import-choices label { display:flex; align-items:center; gap:9px; padding:5px 0; cursor:pointer; min-width:0; }
.import-row label { flex:1; overflow-wrap:anywhere; }
.import-row label span { min-width:0; }
.import-row .route-note { overflow-wrap:anywhere; white-space:normal; line-height:1.45; margin-block:2px; }
.import-row small { display:block; font-size:var(--font-caption); color:var(--fg-dim); }
.import-choices input[type=checkbox] { flex:none; width:16px; height:16px; margin:0; }
.import-rows { max-height:min(32dvh,230px); overflow:auto; overscroll-behavior:contain; }
@media (hover:none) {
  .import-choices button,.import-choices label { min-height:40px; }
  .import-choices input[type=search] { min-height:40px; font-size:16px; }
}
</style>
