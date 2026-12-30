<script setup lang="ts">
import { ui as uiText } from '../../i18n/ui';
import { nextTick, onBeforeUnmount, ref } from 'vue';
import { authHeaders } from '../../api/client';
import { ICONS } from '../../utils/icons';
import { useNativeDialog } from '../../utils/nativeDialog';
import type { ModelStage, ViewAngle } from '../../visual/modelStage';

const props = defineProps<{ url: string; name: string; reduceMotion: boolean }>();
const dialog = ref<HTMLDialogElement>();
const canvas = ref<HTMLCanvasElement>();
const open = ref(false), ready = ref(false), error = ref('');
const time = ref(0), duration = ref(0), speed = ref(1), playing = ref(false);
const angle = ref<ViewAngle>('overview'), wheels = ref(0), onlyWheels = ref(false);
let stage: ModelStage | undefined;
let request: AbortController | undefined;

function stop() {
  request?.abort();
  request = undefined;
  stage?.dispose();
  stage = undefined;
  ready.value = playing.value = false;
}
const { show, hide } = useNativeDialog(dialog, close);
function close() {
  stop();
  hide();
  open.value = false;
}
onBeforeUnmount(close);

async function preview() {
  stop();
  error.value = '';
  open.value = true;
  time.value = duration.value = wheels.value = 0;
  onlyWheels.value = false;
  speed.value = 1;
  angle.value = 'overview';
  const controller = request = new AbortController();
  const { signal } = controller;
  const fail = (message: string) => {
    if (signal.aborted) return;
    stop();
    error.value = message;
  };
  await nextTick();
  if (!dialog.value || signal.aborted) return;
  show();
  const timeout = window.setTimeout(() => fail(uiText('预览加载超时，请稍后重试或下载模型。')), 45000);
  try {
    const { createStage } = await import('../../visual/modelStage');
    if (!canvas.value || signal.aborted) return;
    const result = await createStage(canvas.value, props.url, authHeaders(), signal, t => { time.value = t; }, fail);
    if (signal.aborted) { result.dispose(); return; }
    stage = result;
    ready.value = true;
    wheels.value = stage.wheels;
    duration.value = stage.duration;
    if (duration.value && !props.reduceMotion) togglePlay();
  } catch (e) {
    if (!signal.aborted) {
      fail(e instanceof Error && e.name === 'PreviewError' ? e.message : uiText('暂时无法预览，请重试或下载模型查看。'));
    }
  } finally {
    window.clearTimeout(timeout);
  }
}
function togglePlay() {
  playing.value = !playing.value;
  if (playing.value && time.value >= duration.value) stage?.seek(0);
  stage?.play(playing.value ? speed.value : 0);
}
function seek(e: Event) {
  if (playing.value) togglePlay();
  stage?.seek((e.target as HTMLInputElement).valueAsNumber);
}
function reset() {
  onlyWheels.value = false;
  angle.value = 'overview';
  stage?.shell(true);
  stage?.view(angle.value);
}
</script>

<template>
  <button type="button" class="view-model" aria-haspopup="dialog" :aria-label="'预览 ' + name" @click="preview">预览</button>
  <Teleport to="body">
    <dialog v-if="open" ref="dialog" class="model-dialog" aria-label="三维模型预览"
      @keydown.stop @cancel.self.prevent="close" @click.self="close">
      <div class="model-window">
        <header>
          <strong>{{ name }}</strong>
          <a :href="url" :download="name" aria-label="下载模型" title="下载模型" v-html="ICONS.download"></a>
          <button type="button" @click="close" aria-label="关闭预览" title="关闭预览" autofocus>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M6 18 18 6"/></svg>
          </button>
        </header>
        <div class="stage">
          <canvas v-if="!error" ref="canvas" aria-label="三维视图，拖动旋转，滚轮或双指缩放"></canvas>
          <div v-if="!ready" class="status" role="status">
            {{ error || '正在加载模型…' }}
            <button v-if="error" type="button" @click="preview">重试</button>
          </div>
          <span v-else class="hint">拖动旋转 · 滚轮或双指缩放</span>
        </div>
        <footer v-if="ready">
          <div class="angles">
            <select v-model="angle" aria-label="选择视角" @change="stage?.view(angle)">
              <option value="overview">全景</option>
              <option value="side">侧面</option>
              <option value="bottom">底部</option>
              <option v-for="i in wheels" :key="i" :value="i - 1">车轮 {{ i }}</option>
            </select>
            <button v-if="wheels" type="button" :aria-pressed="onlyWheels"
              @click="onlyWheels = !onlyWheels; stage?.shell(!onlyWheels)">只看轮组</button>
            <button type="button" @click="reset">复位</button>
          </div>
          <div v-if="duration" class="transport">
            <button type="button" :aria-label="playing ? '暂停动画' : '播放动画'" :title="playing ? '暂停' : '播放'" @click="togglePlay">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="playing ? 'M8 5v14M16 5v14' : 'M6 4l13 8-13 8Z'"/></svg>
            </button>
            <input type="range" aria-label="动画进度" min="0" :max="duration" step="0.001" :value="time" @input="seek" />
            <span>{{ time.toFixed(2) }} / {{ duration.toFixed(2) }}s</span>
            <select v-model="speed" aria-label="播放速度" @change="stage?.play(playing ? speed : 0)">
              <option v-for="rate in [0.25, 0.5, 1, 2]" :key="rate" :value="rate">{{ rate }}×</option>
            </select>
          </div>
        </footer>
      </div>
    </dialog>
  </Teleport>
</template>

<style scoped>
.view-model, .model-dialog :is(a, button, select) {
  display: inline-flex; align-items: center; justify-content: center; flex: none;
  font-size: var(--font-control); font-family: inherit; color: var(--fg); background: transparent;
  padding: 0 14px; border-radius: var(--button-radius); border: 0; min-height: 32px; cursor: pointer; white-space: nowrap;
}
.view-model, .model-dialog :is(select, header button, .angles button, .status button) { font-weight: 500; background: var(--chip-bg); }
.view-model:hover, .model-dialog :is(button, a, header button, .angles button, .status button):hover { background: var(--chip-hover); }
.model-dialog .angles button[aria-pressed="true"] { color: var(--action-ink); background: color-mix(in srgb, var(--primary-fill) 14%, transparent); }
.model-dialog {
  margin: auto; padding: 0; width: min(980px, 95vw); max-width: none; max-height: none; overflow: hidden;
  color: var(--fg); background: var(--dialog-surface); box-shadow: var(--ui-shadow);
  border-radius: var(--ui-panel-radius); border: 0;
}
.model-dialog::backdrop { background: var(--overlay-bg); }
.model-window { display: flex; flex-direction: column; height: min(746px, 92dvh); overflow: auto; }
header, footer, .angles, .transport { display: flex; align-items: center; gap: 6px; flex: none; }
header, footer { padding: 10px 14px; }
header strong { flex: 1; min-width: 0; font-size: 15px; font-weight: 600; max-height: 15dvh; overflow: auto; overflow-wrap: anywhere; }
.model-dialog header :is(button,a), .transport button { padding: 0; width: 32px; }
.model-dialog header button { order: -1; margin-right: 4px; color: var(--fg-dim); }
.model-dialog :deep(svg) { width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linejoin: round; stroke-linecap: round; }
.stage {
  flex: 1; position: relative; min-height: 100px; overflow: hidden; isolation: isolate;
  background: color-mix(in srgb, var(--fg) 9%, var(--dialog-surface)); /* 中性灰底，浅色和深色的模型都看得清轮廓 */
  border-block: 1px solid var(--line-soft);
}
canvas { position: absolute; inset: 0; display: block; width: 100%; height: 100%; cursor: grab; }
canvas:active { cursor: grabbing; }
.status, .hint { background: var(--dialog-surface); padding: 6px 12px; border-radius: 8px; position: absolute; }
.status { inset: 50% auto auto 50%; transform: translate(-50%, -50%); width: max-content; max-width: 90%; font-size: var(--font-control); text-align: center; }
.hint { inset: auto auto 12px 12px; color: var(--fg-dim); pointer-events: none; font-size: var(--font-caption); }
footer { gap: 10px; flex-wrap: wrap; }
.angles { flex-wrap: wrap; }
.transport { flex: 1 1 350px; min-width: 0; color: var(--fg-dim); font-size: var(--font-caption); font-variant-numeric: tabular-nums; white-space: nowrap; }
.transport input { min-width: 0; flex: 1; cursor: pointer; accent-color: var(--accent); }
@media(max-width: 520px), (max-height: 470px) {
  .hint { display: none; }
  header, footer { padding: 6px; gap: 4px; }
  .model-dialog select { padding-inline: 6px; }
}
@media (hover: none) {
  .view-model, .model-dialog :is(a, button, select) { min-height: 40px; }
  .model-dialog header :is(button,a), .transport button { width: 40px; }
}
</style>
