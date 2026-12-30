<script setup lang="ts">
import { ui as uiText } from '../i18n/ui';
import { ICONS } from '../utils/icons';
import { onEscape } from '../utils/panelStack';
import { ref, computed, onMounted, watch } from 'vue';
import { compact } from './chat/modelCatalog';
import { getExpert, saveExpert, type ExpertCandidate, type ExpertInput, type ExpertModelRef } from '../api/expert';

/**
 * 专家模式（用户 2026-07-04）：答前更审慎的两种思考方式——
 *   ① 多模型会诊：多个大模型分别作答、互相研讨，再由「汇总模型」合成最终答案；
 *   ② 循环深度思考：单个模型答前多轮自我推敲、反复修正。
 * 两者可各自独立开、也可叠加（都开＝所选多个模型各自深度思考后再汇总）。
 * 设置按 当前用户/角色 各自独立保存，在对话窗口、外部通道、定时任务里一并生效。
 * 参与会诊**精确到具体模型**：中转站那种一家几十个模型的，可逐个勾选，绝不"选了这家就 52 个全用"。
 */
const emit = defineEmits<{ (e: 'close' | 'saved'): void }>();

/** 会诊「建议」模型数：仅用于选得较多时给一句温馨提示，纯展示、不是功能上限。
 *  勾几个就用几个、绝不取前 N 个截断——与引擎「显式选择不截断」一致（用户 2026-07-04：勾了 5 个就得会诊 5 个）。 */
const MAX_MOA = 4;

const loading = ref(true);
const saving = ref(false);
const saved = ref(false);
const error = ref('');
const failedLoad = ref(false);
const revision = ref<ExpertInput['inventory']>();
const query = ref('');
const review = ref(false);
const page = ref(1);
const scroller = ref<HTMLElement>();
const pageSize = 24;

const moaOn = ref(false);
const deepOn = ref(false);
const candidates = ref<ExpertCandidate[]>([]);
/** 参与会诊的「服务商+模型」集合，键＝refKey。 */
const checked = ref<Set<string>>(new Set());
/** 汇总模型键（refKey）；''＝自动（主模型）。 */
const synth = ref('');

/** 「服务商+模型」规范化键（与后端 expertRefKey 一致，仅前端内存用）。 */
function refKey(providerId: string, model: string): string {
  return `${providerId}\n${model}`;
}
function candKey(c: { providerId: string; model: string }): string {
  return refKey(c.providerId, c.model);
}

/** 按服务商分组的候选（保序：默认服务商在前、代表模型在前）。 */
const matching = computed(() => {
  const terms = query.value.normalize('NFKC').toLowerCase().trim().split(/\s+/).map(t => compact(t) || t);
  return candidates.value.filter(c => {
    if (review.value && !checked.value.has(candKey(c))) return false;
    const text = compact(c.name) + ' ' + compact(c.model);
    return terms.every(t => text.includes(t));
  });
});
const pages = computed(() => Math.max(1,Math.ceil(matching.value.length / pageSize)));
const groups = computed(() => {
  const start = (page.value - 1) * pageSize;
  const map = new Map<string, { providerId: string; name: string; models: ExpertCandidate[] }>();
  for (const c of matching.value.slice(start,start+pageSize)) {
    const group = map.get(c.providerId) || { providerId:c.providerId, name:c.name, models:[] };
    group.models.push(c);
    map.set(c.providerId,group);
  }
  return [...map.values()];
});
const byKey = computed(() => new Map(candidates.value.map(c => [candKey(c),c])));
const selectedSynth = computed(() => byKey.value.get(synth.value));
watch([query,review],()=>{ page.value=1; if(scroller.value)scroller.value.scrollTop=0; });
watch(pages,n=>{ if (page.value>n) page.value=n; });
watch(page,()=>{ if(scroller.value)scroller.value.scrollTop=0; });

const defaultKeys = computed(() => new Set(candidates.value.filter((c) => c.isDefault).map(candKey)));

async function load() {
  loading.value = true;
  failedLoad.value = false;
  error.value = '';
  try {
    const st = await getExpert();
    revision.value = st.inventory;
    moaOn.value = st.moaOn;
    deepOn.value = st.deepOn;
    candidates.value = st.candidates;
    // 存了明确子集→回显那几条；空＝缺省＝每个服务商的代表模型（绝不默认把 52 个全勾上）。
    checked.value = st.moaModels.length
      ? new Set(st.moaModels.map((r) => refKey(r.providerId, r.model)))
      : new Set(candidates.value.filter((c) => c.isDefault).map(candKey));
    synth.value = st.synthModel ? refKey(st.synthModel.providerId, st.synthModel.model) : '';
  } catch (e) {
    failedLoad.value = true;
    // 后台回来的内容不完整时，浏览器给的是英文报错，用户看不懂。
    error.value = e instanceof TypeError ? uiText('没能读出专家模式的设置，请重试。') : (e as Error).message || uiText('加载失败');
  }
  loading.value = false;
}
onMounted(load);

/** 键→{providerId, model}（把勾选/汇总键还原成引用；已不在候选里→null）。 */
function refFromKey(k: string): ExpertModelRef | null {
  const c = byKey.value.get(k);
  return c ? { providerId: c.providerId, model: c.model } : null;
}

/** 组装保存入参：勾选恰好＝"每个服务商代表模型"这套→moaModels 传空（＝缺省·日后新增服务商自动跟随）；否则传明确子集。 */
function buildInput(): ExpertInput {
  const isDefaultSet =
    checked.value.size === defaultKeys.value.size && [...checked.value].every((k) => defaultKeys.value.has(k));
  const moaModels = isDefaultSet
    ? []
    : [...checked.value].map(refFromKey).filter((r): r is ExpertModelRef => !!r);
  return {
    inventory: revision.value,
    moaOn: moaOn.value,
    deepOn: deepOn.value,
    moaModels,
    synthModel: synth.value ? refFromKey(synth.value) : null,
  };
}

// Serialize rapid changes. A close immediately after a selection must wait for the last write.
let pending = false;
let inFlight: Promise<void> | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
function schedule() {
  saved.value = false;
  pending = true;
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => { void persist(); }, 200);
}
function persist(): Promise<void> {
  if (timer) clearTimeout(timer);
  timer = undefined;
  if (inFlight) return inFlight;
  if (!pending) return Promise.resolve();
  saving.value = true;
  error.value = '';
  inFlight = (async () => {
    while (pending) {
      pending = false;
      const r = await saveExpert(buildInput());
      if (!r.ok) throw new Error(uiText('未能确认保存结果。'));
      revision.value = r.inventory;
      candidates.value = r.candidates;
      emit('saved');
    }
    saved.value = true;
  })().catch(e => {
    pending = true;
    error.value = (e as Error).message || uiText('保存失败');
  }).finally(() => { inFlight = undefined; saving.value = false; });
  return inFlight;
}
async function close() {
  if (failedLoad.value) { emit('close'); return; }
  await persist();
  if (!pending && !error.value) emit('close');
}
function setSynth(key: string) {
  synth.value = key === synth.value ? '' : key;
  schedule();
}

function toggleModel(key: string) {
  const s = new Set(checked.value);
  if (s.has(key)) {
    if (s.size <= 1) {
      checked.value = new Set(s); // 至少保留一个参与会诊：强制回填勾选态
      return;
    }
    s.delete(key);
  } else {
    s.add(key);
  }
  checked.value = s;
  schedule();
}

function groupCheckedCount(g: { models: ExpertCandidate[] }): number {
  return g.models.reduce((n, c) => n + (checked.value.has(candKey(c)) ? 1 : 0), 0);
}
function allInGroupChecked(g: { models: ExpertCandidate[] }): boolean {
  return g.models.length > 0 && g.models.every((c) => checked.value.has(candKey(c)));
}
/** 「全选/清空本家」：一次性勾上或清掉某服务商名下所有模型；清空时若会导致一个都不剩，则保留其代表模型。 */
function toggleGroup(g: { models: ExpertCandidate[] }) {
  const s = new Set(checked.value);
  if (allInGroupChecked(g)) {
    for (const c of g.models) s.delete(candKey(c));
    if (s.size === 0) {
      const rep = g.models.find((c) => c.isDefault) || g.models[0];
      if (rep) s.add(candKey(rep));
    }
  } else {
    for (const c of g.models) s.add(candKey(c));
  }
  checked.value = s;
  schedule();
}
</script>

<template>
  <div class="overlay expert-overlay" v-backdrop-close="close" @keydown.esc="onEscape($event, close)">
    <div data-sheet="expert" role="dialog" aria-modal="true" aria-label="专家模式" class="panel">
      <header class="ph">
        <strong>专家模式</strong>
        <button class="x" @click="close" aria-label="关闭" v-html="ICONS.close"></button>
      </header>
      <div class="hint">以下设置只影响当前角色，适用于对话、外部通道和定时任务。</div>
      <div v-if="error" class="err" role="alert">
        {{ error }}
        <button v-if="!failedLoad" type="button" class="grpsel" @click="persist">重试</button>
        <button v-if="!failedLoad" type="button" class="grpsel" @click="emit('close')">放弃更改</button>
      </div>
      <div v-if="loading" class="empty">加载中…</div>
      <button v-else-if="failedLoad" type="button" class="grpsel" @click="load">重新加载</button>
      <template v-else>
        <!-- 多模型会诊 -->
        <section class="card">
          <div class="row">
            <div class="rt">
              <div class="rn">多模型会诊</div>
              <div class="rs">让多个大模型分别作答、互相研讨，再汇总成一个更靠谱的答案。</div>
            </div>
            <button class="sw" :class="{ on: moaOn }" role="switch" aria-label="多模型会诊" :aria-checked="moaOn" @click="moaOn = !moaOn; schedule()">
              <span class="knob"></span>
            </button>
          </div>

          <div v-if="moaOn" class="sub">
            <div class="sublabel">参与会诊的模型</div>
            <div v-if="!candidates.length" class="note">还没有配置对话模型，请先到「模型配置」添加。</div>
            <template v-else>
              <div class="expert-filter">
                <input v-model="query" type="search" aria-label="搜索会诊模型" placeholder="搜索型号或服务商" class="in" />
                <button type="button" class="grpsel" :aria-pressed="review" @click="review = !review; query = ''">
                  {{ review ? '全部模型' : '已选 ' + checked.size }}
                </button>
              </div>
              <div ref="scroller" class="groups">
                <p v-if="!matching.length" class="note">没有匹配的型号</p>
                <div v-for="g in groups" :key="g.providerId" class="grp">
                  <div class="grph">
                    <span class="grpn">{{ g.name }}</span>
                    <span class="grpc">{{ groupCheckedCount(g) }}/{{ g.models.length }}</span>
                    <button v-if="g.models.length > 1" type="button" class="grpsel" @click="toggleGroup(g)">
                      {{ allInGroupChecked(g) ? '取消本页该组' : '全选本页该组' }}
                    </button>
                  </div>
                  <div v-for="c in g.models" :key="candKey(c)" class="participant">
                    <label class="chk" :class="{ on: checked.has(candKey(c)) }">
                      <input type="checkbox" :checked="checked.has(candKey(c))" :disabled="checked.size === 1 && checked.has(candKey(c))" @change="toggleModel(candKey(c))" />
                      <bdi class="cm">{{ c.model }}</bdi>
                      <span v-if="c.isDefault" class="tag">代表</span>
                    </label>
                    <button type="button" class="grpsel synth" :aria-pressed="synth === candKey(c)" @click="setSynth(candKey(c))">
                      {{ synth === candKey(c) ? '✓ 汇总' : '设为汇总' }}
                    </button>
                  </div>
                </div>
              </div>
              <div v-if="pages>1" class="expert-pager">
                <button type="button" class="grpsel" :disabled="page===1" @click="page--">上一页</button>
                <span>{{ page }} / {{ pages }}</span>
                <button type="button" class="grpsel" :disabled="page===pages" @click="page++">下一页</button>
              </div>
              <div v-if="checked.size === 1" class="note">只选了一个模型，将由它单独回答。至少保留一个模型。</div>
              <div v-else-if="checked.size > MAX_MOA" class="note">已选 {{ checked.size }} 个模型。参与越多，等待时间和用量通常越高。</div>
              <div class="synthesis">
                <span>汇总模型 · {{ selectedSynth ? selectedSynth.model + '（' + selectedSynth.name + '）' : '自动使用主模型' }}</span>
                <button v-if="synth" type="button" class="grpsel" @click="setSynth('')">恢复自动</button>
              </div>
            </template>
          </div>
        </section>

        <!-- 循环深度思考 -->
        <section class="card">
          <div class="row">
            <div class="rt">
              <div class="rn">循环深度思考</div>
              <div class="rs">回答前多轮自我推敲、反复修正，想透了再作答。</div>
            </div>
            <button class="sw" :class="{ on: deepOn }" role="switch" aria-label="循环深度思考" :aria-checked="deepOn" @click="deepOn = !deepOn; schedule()">
              <span class="knob"></span>
            </button>
          </div>
        </section>

        <div v-if="moaOn && deepOn" class="combo">两者已叠加：所选的多个模型会各自深度思考后，再汇总成最终答案。</div>

        <div class="tip">
          <div class="tipt">临时用一次（无需在这里开关）</div>
          <div class="tips">对话里直接说一句就行，只对当次生效、下次自动恢复：</div>
          <ul class="tipl">
            <li>「用多个大模型回答」→ 这次走多模型会诊</li>
            <li>「深度思考这个问题」→ 这次走循环深度思考</li>
            <li>「用多个大模型深度思考后再回答我」→ 两者一起用</li>
          </ul>
        </div>

        <div class="saveline">
          <span v-if="saving" class="sv">保存中…</span>
          <span v-else-if="saved" class="sv ok">已保存</span>
        </div>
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
.panel {
  width: min(654px, 100%);
}
.card {
  padding: 14px 16px;
  border-radius: var(--ui-radius);
  background: var(--tile-bg);
  margin-bottom: 12px;
}
.row {
  display: flex;
  align-items: center;
  gap: 14px;
}
.rt {
  flex: 1 1 auto;
  min-width: 0;
}
.rn {
  font-size: 15px;
  font-weight: 600;
  color: var(--fg);
  margin-bottom: 2px;
}
.rs {
  font-size: var(--font-caption);
  color: var(--fg-dim);
  line-height: 1.55;
}
.sw {
  flex: 0 0 auto;
  position: relative;
  width: 40px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: 12px;
  background: var(--switch-off);
  cursor: pointer;
  transition: background 0.2s;
}
/* 开关本身不高，手指点得到的范围往外撑一圈。 */
.sw::after { content: ''; position: absolute; inset: -8px 0; }
.sw.on {
  background: var(--switch-on);
}
.knob {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 20px;
  height: 20px;
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 1px 3px #0000003d;
  transition: transform 0.2s;
}
.sw.on .knob {
  transform: translateX(16px);
}
/* Windows 高对比度模式会抹掉底色，补上边框和系统色，才看得见开关是开是关。 */
@media (forced-colors: active) {
  .sw { border: 1px solid ButtonText; }
  .sw.on { background: Highlight; }
  .knob { top: 1px; left: 1px; background: ButtonText; }
}
.sub {
  margin-top: 14px;
  padding-top: 14px;
  border-top: 1px solid var(--line-soft);
}
.sublabel {
  font-size: var(--font-caption);
  font-weight: 600;
  color: var(--fg);
}
.expert-filter, .participant, .expert-pager, .synthesis { display: flex; align-items: center; gap: 8px; }
.expert-filter { margin: 8px 0 12px; }
.expert-filter input.in {
  flex: 1;
  min-width: 0;
  padding-inline: 13px;
  border-color: transparent;
  border-radius: var(--button-radius);
  background-color: var(--chip-bg);
}
.expert-filter input.in:focus { background-color: var(--input-bg); border-color: color-mix(in srgb, var(--primary-fill) 70%, transparent); }
.expert-pager { justify-content: center; margin-top: 8px; font-size: var(--font-caption); font-variant-numeric: tabular-nums; }
/* 参与会诊的模型按服务商分组，中转站有几十个型号时在这里滚动。 */
.groups {
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-height: 300px;
  overflow-y: auto;
  overscroll-behavior: contain;
}
.grph {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 36px;
}
.grph .grpsel { margin-left: auto; }
.grpn {
  min-width: 0;
  overflow-wrap: anywhere;
  font-size: var(--font-caption);
  font-weight: 600;
  color: var(--fg);
}
.grpc {
  font-size: var(--font-caption);
  color: var(--fg-dim);
  font-variant-numeric: tabular-nums;
}
.grpsel {
  flex: none;
  min-height: 28px;
  padding: 4px 11px;
  border: 0;
  border-radius: var(--button-radius);
  background: transparent;
  color: var(--action-ink);
  font-size: var(--font-caption);
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
}
.grpsel:hover:not(:disabled) { color: var(--fg); background: var(--chip-bg); }
.grpsel:disabled { opacity: .5; cursor: default; }
.grpsel[aria-pressed=true] { background: var(--chip-bg); color: var(--fg); }
.participant { border-top: 1px solid var(--line-soft); }
.chk {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 38px;
  padding: 6px 2px;
  cursor: pointer;
}
.chk input {
  width: 16px;
  height: 16px;
  margin: 0;
  cursor: pointer;
  flex: 0 0 auto;
}
.cm {
  flex: 1 1 auto;
  min-width: 0;
  font-size: var(--font-caption);
  color: var(--fg);
  overflow-wrap: anywhere;
}
.chk.on .cm { font-weight: 500; }
.tag {
  flex: 0 0 auto;
  font-size: 12px;
  color: var(--fg-dim);
  border-radius: 999px;
  padding: 1px 8px;
  background: var(--chip-bg);
}
.note, .combo {
  font-size: var(--font-caption);
  color: var(--fg-dim);
  line-height: 1.6;
}
.note { margin: 8px 0 0; }
.combo { margin: 0 16px 12px; }
.synthesis { font-size: var(--font-caption); margin-top: 12px; padding-top: 10px; border-top: 1px solid var(--line-soft); }
.synthesis span { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.tip {
  padding: 6px 16px 0;
  font-size: var(--font-caption);
  line-height: 1.55;
  color: var(--fg-dim);
}
.tipt {
  font-weight: 600;
  color: var(--fg);
  margin-bottom: 3px;
}
.tips { margin-bottom: 6px; }
.tipl {
  margin: 0;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.saveline {
  min-height: 18px;
  margin-top: 8px;
  text-align: right;
}
.sv {
  font-size: var(--font-caption);
  color: var(--fg-dim);
}
.sv.ok {
  color: var(--ok);
}
@media (max-width: 450px) {
  .participant { gap: 2px; }
  .participant .tag { display: none; }
  .grph { flex-wrap: wrap; }
}
@media (hover: none) {
  .grpsel, .chk { min-height: 40px; }
}
</style>
