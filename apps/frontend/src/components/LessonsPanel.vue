<script setup lang="ts">
import { ui as uiText } from '../i18n/ui';
// 经验账本（Harness² 借鉴·2026-10-19）：系统自己从**作业事件**里记下的经验（有证据、限量注入、可删）。
// 这里只做三件事：列出来、说清每条的证据、删掉。**不提供手工新增**——账本只从确定性信号派生，手写会毁掉证据性。
import { onMounted, ref } from 'vue';
import { listLessons, deleteLesson, deleteAllLessons, setLessonsEnabled, type HarnessLesson } from '../api/harness';
import { ICONS } from '../utils/icons';

const emit = defineEmits<{ close: []; 'open-conv': [string] }>();
const rows = ref<HarnessLesson[]>([]);
const loading = ref(true);
const error = ref('');
const busyId = ref('');
const tip = ref('');
const enabled = ref(true);
const switching = ref(false);
const confirmingAll = ref(false);
const busyAll = ref(false);

function fmt(at: number): string {
  const d = new Date(at || 0);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

async function load(): Promise<void> {
  loading.value = true;
  error.value = '';
  try {
    const r = await listLessons();
    rows.value = r.lessons;
    enabled.value = r.enabled;
  } catch (e) {
    error.value = uiText('没读到经验账本：') + ((e as Error).message || uiText('网络错误'));
  } finally {
    loading.value = false;
  }
}

async function del(l: HarnessLesson): Promise<void> {
  if (busyId.value) return;
  busyId.value = l.id;
  try {
    await deleteLesson(l.id);
    rows.value = rows.value.filter((x) => x.id !== l.id);
    tip.value = uiText('已删除——下一轮不会再注入这条');
  } catch (e) {
    error.value = uiText('删除失败：') + ((e as Error).message || uiText('网络错误'));
  } finally {
    busyId.value = '';
  }
}

async function toggle(): Promise<void> {
  if (switching.value) return;
  switching.value = true;
  try {
    enabled.value = await setLessonsEnabled(!enabled.value);
    tip.value = enabled.value ? uiText('已开启：编程任务会参考这些经验') : uiText('已关闭：既不再记录，也不再注入');
  } catch (e) {
    error.value = uiText('切换失败：') + ((e as Error).message || uiText('网络错误'));
  } finally {
    switching.value = false;
  }
}

async function removeAll(): Promise<void> {
  if (busyAll.value) return;
  if (!confirmingAll.value) { confirmingAll.value = true; return; } // 两段确认：先点亮，再点一次才真删
  busyAll.value = true;
  try {
    const n = await deleteAllLessons();
    rows.value = [];
    confirmingAll.value = false;
    tip.value = n ? uiText('已清空 {0} 条经验——下一轮起不再注入', [n]) : uiText('账本本来就是空的');
  } catch (e) {
    error.value = uiText('清空失败：') + ((e as Error).message || uiText('网络错误'));
  } finally {
    busyAll.value = false;
  }
}

onMounted(() => void load());
</script>

<template>
  <div class="overlay" v-backdrop-close="() => emit('close')">
    <div data-sheet="lessons" role="dialog" aria-modal="true" aria-label="经验账本" class="panel lessons-panel">
      <header class="ph">
        <strong>经验账本</strong>
        <button class="x" @click="emit('close')" aria-label="关闭" v-html="ICONS.close"></button>
      </header>
      <div class="hint">
        这些是系统从<b>自己的任务记录</b>里记下的经验（比如「用户中途停止时，先做最小可交付」）。
        <b>只从确定性信号派生</b>——验证没过、中途停止这类有证据的结局才会记，顺利的一轮什么都不写；
        每次最多挑 <b>3 条</b>相关的注入给模型，并且会在「依据来源 · 经验」里显示出来。
        <b>删掉就不再注入</b>，绝不偷偷学。
      </div>
      <p v-if="error" class="err">{{ error }}</p>
      <div class="sw">
        <label>
          <input type="checkbox" :checked="enabled" :disabled="switching" @change="toggle" />
          <span>在编程任务里参考这些经验（关掉后既不记录、也不注入）</span>
        </label>
      </div>
      <p v-if="tip" class="tip">{{ tip }}</p>
      <div v-if="loading" class="empty">读取中…</div>
      <div v-else-if="!rows.length" class="empty">
        还没有经验。等某次编程任务「中途停止、计划没做完」这类有证据的结局发生后，这里才会出现条目。
      </div>
      <ul v-else class="ls">
        <li v-for="l in rows" :key="l.id" class="ls-item">
          <div class="ls-text selectable">{{ l.text }}</div>
          <div class="ls-meta">
            <span class="ls-ev" :title="l.evidence">证据：{{ l.evidence }}</span>
            <span class="ls-at">{{ fmt(l.createdAt) }}</span>
            <span v-if="l.uses" class="ls-uses">用过 {{ l.uses }} 次</span>
            <button v-if="l.convId" class="ls-link" @click="emit('open-conv', l.convId!)">打开来源对话</button>
            <button class="ls-del" :disabled="busyId === l.id" @click="del(l)">
              {{ busyId === l.id ? '删除中…' : '删除' }}
            </button>
          </div>
        </li>
      </ul>
      <div v-if="rows.length" class="bulk">
        <button class="ls-del bulk-del" :class="{ go: confirmingAll }" :disabled="busyAll" @click="removeAll">
          {{ confirmingAll ? '再点一次确认清空' : '全部删除' }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.lessons-panel { width: min(720px, 100%); }
.hint b { color: var(--fg); font-weight: 600; }
.tip { margin: 0 0 12px; color: var(--fg-dim); font-size: var(--font-caption); }
.bulk { display: flex; margin-top: 16px; }
/* 勾选框直接画成开关，点整行都能切。 */
.sw { margin: 0 0 14px; border-radius: var(--ui-radius); background: var(--tile-bg); font-size: var(--font-control); }
.sw label { display: flex; flex-direction: row-reverse; align-items: center; justify-content: space-between; gap: 16px; padding: 13px 16px; line-height: 1.6; cursor: pointer; }
.sw input {
  appearance: none; flex: none; width: 42px; height: 24px; margin: 0; padding: 2px; border-radius: 999px;
  background: var(--switch-off); cursor: inherit; transition: background .18s;
}
.sw input::before {
  content: ''; display: block; width: 20px; height: 20px; border-radius: 50%; background: #fff;
  box-shadow: 0 1px 3px #0000003d; transition: transform .18s;
}
.sw input:checked { background: var(--switch-on); }
.sw input:checked::before { transform: translateX(18px); }
.sw input:disabled { opacity: .5; }
/* Windows 高对比度模式会抹掉底色，换回系统自带的勾选框，才看得见开关是开是关。 */
@media (forced-colors: active) {
  .sw input { appearance: auto; }
  .sw input::before { content: none; }
}
.empty { line-height: 1.7; }
.ls { margin: 0; padding: 0; overflow: hidden; border-radius: var(--ui-radius); background: var(--tile-bg); list-style: none; }
.ls-item { padding: 12px 16px; }
.ls-item + .ls-item { border-top: 1px solid var(--line-soft); }
.ls-text { color: var(--fg); font-size: var(--font-control); line-height: 1.6; }
.ls-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; margin-top: 6px; color: var(--fg-dim); font-size: 12px; }
/* 证据单独占一行、写全，下面一行才排得下时间和按钮。 */
.ls-ev { flex: 1 0 100%; line-height: 1.6; overflow-wrap: anywhere; }
.ls-link, .ls-del { min-height: 28px; padding: 3px 12px; border: 0; border-radius: var(--button-radius); font-size: 12px; font-weight: 500; cursor: pointer; }
.ls-link { margin-inline: -12px; color: var(--action-ink); background: none; }
.ls-link:hover { background: var(--chip-bg); }
.ls-meta .ls-del { margin-left: auto; }
.ls-del { color: var(--danger); background: color-mix(in srgb, var(--danger) 9%, transparent); }
.ls-del:hover:not(:disabled) { color: color-mix(in srgb, var(--danger) 82%, var(--fg)); background: color-mix(in srgb, var(--danger) 15%, transparent); }
.ls-del:disabled { opacity: .5; }
.bulk-del { min-height: 32px; padding: 5px 14px; font-size: var(--font-caption); }
/* 第二下才真的清空，用实心红。 */
.bulk-del.go, .bulk-del.go:hover:not(:disabled) { color: #fff; background: var(--danger-fill); }
@media (hover: none) { .ls-link, .ls-del { min-height: 40px; } }
</style>
