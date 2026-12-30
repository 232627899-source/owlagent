<script setup lang="ts">
import { ui } from '../i18n/ui';
import { computed, onMounted, ref } from 'vue';
import {
  getVideoFormat,
  setVideoFormat,
  resetVideoFormat,
  uploadVideoLogo,
  getBrandStyle,
  type VideoFormat,
  type VideoAspect,
} from '../api/memory';

const blank = (): VideoFormat => ({
  enabled: false, aspect: '16:9', width: 1920, height: 1080, fps: 30,
  secondsPerImage: 3, transition: 'fade', transitionDuration: 0.6,
  container: 'mp4', quality: 'standard', logoEnabled: true, logo: null,
  logoPosition: 'top_left', logoOpacity: 1, logoWidthPercent: 12, logoMargin: 24,
  subtitle: { fontSize: 24, marginV: 24, color: 'white', position: 'bottom' },
});
const draft = ref<VideoFormat>(blank());
const loading = ref(true);
const busy = ref(false);
const logoBusy = ref(false);
const customized = ref(false);
const error = ref('');
const flash = ref('');
const brandLogo = ref('');
const logoInput = ref<HTMLInputElement | null>(null);
let queue: Promise<unknown> = Promise.resolve();
let version = 0;
let flashTimer: ReturnType<typeof setTimeout> | null = null;

const effectiveLogo = computed(() => draft.value.logo?.url || brandLogo.value);
const previewStyle = computed(() => ({ aspectRatio: `${draft.value.width} / ${draft.value.height}` }));
const logoPositionStyle = computed(() => {
  const margin = `${Math.min(draft.value.logoMargin, 500)}px`;
  const style: Record<string, string> = { width: `${draft.value.logoWidthPercent}%`, minWidth: '32px', opacity: String(draft.value.logoOpacity) };
  if (draft.value.logoPosition === 'center') {
    style.left = '50%'; style.top = '50%'; style.transform = 'translate(-50%, -50%)';
  } else {
    if (draft.value.logoPosition.startsWith('top')) style.top = margin;
    else style.bottom = margin;
    if (draft.value.logoPosition.endsWith('left')) style.left = margin;
    else style.right = margin;
  }
  return style;
});

function showFlash(message: string) {
  flash.value = message;
  if (flashTimer) clearTimeout(flashTimer);
  flashTimer = setTimeout(() => { flash.value = ''; }, 2200);
}

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const [r, b] = await Promise.all([getVideoFormat(), getBrandStyle().catch(() => null)]);
    draft.value = r.format;
    customized.value = r.customized;
    brandLogo.value = b?.style?.logos?.[0]?.url || '';
  } catch (e) {
    error.value = (e as Error).message || ui('加载失败');
  } finally {
    loading.value = false;
  }
}
onMounted(load);

function save(patch: Record<string, unknown>, message?: string) {
  const current = ++version;
  busy.value = true;
  const run = async () => {
    try {
      const r = await setVideoFormat(patch);
      if (current === version) {
        draft.value = r.format;
        customized.value = true;
        if (message) showFlash(message);
      }
    } catch (e) {
      if (current === version) error.value = (e as Error).message || ui('没保存上');
    } finally {
      busy.value = false;
    }
  };
  queue = queue.then(run, run);
  return queue;
}

function saveAspect(aspect: VideoAspect) {
  draft.value.aspect = aspect;
  void save({ aspect }, ui('默认画幅已更新'));
}

async function onLogoPicked(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  if (!/^image\/(png|jpeg|jpg|webp)$/i.test(file.type)) { error.value = ui('LOGO 只支持 PNG / JPG / WebP'); return; }
  if (file.size > 8 * 1024 * 1024) { error.value = ui('LOGO 太大了（上限 8MB）'); return; }
  logoBusy.value = true;
  error.value = '';
  try {
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error(ui('读取图片失败')));
      reader.readAsDataURL(file);
    });
    const r = await uploadVideoLogo(dataUrl, file.name);
    draft.value = r.format;
    customized.value = true;
    showFlash(ui('视频默认 LOGO 已更新'));
  } catch (e) {
    error.value = (e as Error).message || ui('上传失败');
  } finally {
    logoBusy.value = false;
  }
}

async function resetAll() {
  if (busy.value || !window.confirm(ui('把视频格式恢复成出厂设置？'))) return;
  busy.value = true;
  try {
    const r = await resetVideoFormat();
    draft.value = r.format;
    customized.value = false;
    showFlash(ui('已恢复出厂'));
  } catch (e) {
    error.value = (e as Error).message || ui('重置失败');
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="vf-editor">
    <div class="hint">
      给视频制作和剪辑定一套默认输出：画幅、帧率、封装、质量、LOGO 与字幕。未单独上传 LOGO 时沿用「品牌风格」里的那张；<b>没开启</b>时完全按原逻辑生成。
      <span v-if="flash" class="flash">{{ flash }}</span>
    </div>
    <p v-if="error" class="err">{{ error }}</p>
    <div v-if="loading" class="empty">加载中…</div>
    <template v-else>
      <section class="card switch-card">
        <div><div class="sw-title">启用视频格式</div><div class="sw-sub">作用于 AI 视频生成、图片成片与剪辑导出；当轮明确指定的参数优先</div></div>
        <button type="button" class="toggle" role="switch" aria-label="启用视频格式" :aria-checked="draft.enabled" :disabled="busy" @click="draft.enabled = !draft.enabled; save({ enabled: draft.enabled }, draft.enabled ? '视频格式已开启 ✓' : '视频格式已关闭')"><span class="track"><span class="thumb"></span></span></button>
      </section>

      <section class="card">
        <div class="sub">输出格式<span class="tag">画幅改变时会自动匹配分辨率</span></div>
        <div class="grid four">
          <label>默认画幅<select v-model="draft.aspect" :disabled="busy" @change="saveAspect(draft.aspect)"><option value="16:9">横版 16:9</option><option value="9:16">竖版 9:16</option><option value="1:1">方形 1:1</option><option value="4:5">竖版 4:5</option><option value="custom">自定义</option></select></label>
          <label>封装格式<select v-model="draft.container" :disabled="busy" @change="save({ container: draft.container })"><option value="mp4">MP4</option><option value="mov">MOV</option></select></label>
          <label>输出质量<select v-model="draft.quality" :disabled="busy" @change="save({ quality: draft.quality })"><option value="draft">草稿（更快）</option><option value="standard">标准</option><option value="high">高质量</option></select></label>
          <label>帧率（1–60）<input v-model.number="draft.fps" type="number" min="1" max="60" :disabled="busy" @change="save({ fps: draft.fps })" /></label>
          <template v-if="draft.aspect === 'custom'">
            <label>宽度（偶数）<input v-model.number="draft.width" type="number" min="16" max="7680" step="2" :disabled="busy" @change="save({ width: draft.width })" /></label>
            <label>高度（偶数）<input v-model.number="draft.height" type="number" min="16" max="7680" step="2" :disabled="busy" @change="save({ height: draft.height })" /></label>
          </template>
          <template v-else><div class="readout"><span>输出尺寸</span><b>{{ draft.width }} × {{ draft.height }}</b></div></template>
        </div>
      </section>

      <section class="card">
        <div class="sub">图片成片默认值<span class="tag">对话中明确给定时长和转场时，以当轮要求为准</span></div>
        <div class="grid three">
          <label>每张图片秒数<input v-model.number="draft.secondsPerImage" type="number" min="0.2" max="60" step="0.1" :disabled="busy" @change="save({ secondsPerImage: draft.secondsPerImage })" /></label>
          <label>转场<select v-model="draft.transition" :disabled="busy" @change="save({ transition: draft.transition })"><option value="fade">淡入淡出</option><option value="none">无转场</option></select></label>
          <label>转场秒数<input v-model.number="draft.transitionDuration" type="number" min="0" max="5" step="0.1" :disabled="busy" @change="save({ transitionDuration: draft.transitionDuration })" /></label>
        </div>
      </section>

      <section class="card">
        <div class="sub">默认 LOGO<span class="tag">{{ draft.logo?.url ? '使用这个页签单独上传的 LOGO' : '未单独上传时沿用品牌风格 LOGO' }}</span></div>
        <div class="logo-layout">
          <div class="preview" :style="previewStyle">
            <img v-if="effectiveLogo && draft.logoEnabled" class="preview-logo" :style="logoPositionStyle" :src="effectiveLogo" alt="LOGO 预览" />
            <span v-else class="preview-empty">不叠加 LOGO</span>
          </div>
          <div class="logo-controls">
            <label class="check"><input type="checkbox" v-model="draft.logoEnabled" :disabled="busy" @change="save({ logoEnabled: draft.logoEnabled })" /> 导出时叠加默认 LOGO</label>
            <div class="actions">
              <button type="button" class="btn" :disabled="logoBusy" @click="logoInput?.click()">{{ logoBusy ? '上传中…' : (draft.logo?.url ? '换一张' : '上传 LOGO') }}</button>
              <button v-if="draft.logo?.url" type="button" class="btn ghost" :disabled="busy" @click="save({ logo: null }, '已移除独立 LOGO，改回品牌默认')">移除独立 LOGO</button>
            </div>
            <input ref="logoInput" type="file" accept="image/png,image/jpeg,image/webp" hidden @change="onLogoPicked" />
            <label>位置<select v-model="draft.logoPosition" :disabled="busy" @change="save({ logoPosition: draft.logoPosition })"><option value="top_left">左上</option><option value="top_right">右上</option><option value="bottom_left">左下</option><option value="bottom_right">右下</option><option value="center">居中</option></select></label>
            <label>宽度占比（%）<input v-model.number="draft.logoWidthPercent" type="number" min="1" max="50" :disabled="busy" @change="save({ logoWidthPercent: draft.logoWidthPercent })" /></label>
            <label>不透明度（0.05–1）<input v-model.number="draft.logoOpacity" type="number" min="0.05" max="1" step="0.05" :disabled="busy" @change="save({ logoOpacity: draft.logoOpacity })" /></label>
            <label>边距（像素）<input v-model.number="draft.logoMargin" type="number" min="0" max="500" :disabled="busy" @change="save({ logoMargin: draft.logoMargin })" /></label>
          </div>
        </div>
      </section>

      <section class="card">
        <div class="sub">字幕默认样式<span class="tag">逐句手动调整仍然优先</span></div>
        <div class="grid four">
          <label>颜色<select v-model="draft.subtitle.color" :disabled="busy" @change="save({ subtitle: { color: draft.subtitle.color } })"><option value="white">白色</option><option value="yellow">黄色</option><option value="black">黑色</option></select></label>
          <label>位置<select v-model="draft.subtitle.position" :disabled="busy" @change="save({ subtitle: { position: draft.subtitle.position } })"><option value="bottom">底部</option><option value="top">顶部</option></select></label>
          <label>字号（6–200）<input v-model.number="draft.subtitle.fontSize" type="number" min="6" max="200" :disabled="busy" @change="save({ subtitle: { fontSize: draft.subtitle.fontSize } })" /></label>
          <label>边距（像素）<input v-model.number="draft.subtitle.marginV" type="number" min="0" max="500" :disabled="busy" @change="save({ subtitle: { marginV: draft.subtitle.marginV } })" /></label>
        </div>
      </section>

      <div class="foot"><button type="button" class="btn ghost" :disabled="busy" @click="resetAll">恢复出厂</button><span>{{ customized ? '已按你的设置输出' : '还是出厂设置' }} · 按当前角色独立保存</span></div>
    </template>
  </div>
</template>

<style scoped src="./memory-format.css"></style>
<style scoped>
.vf-editor { display: flex; flex-direction: column; gap: 14px; }
.err { white-space: pre-wrap; }
.grid { display: grid; align-items: end; gap: 12px; }
.grid.four { grid-template-columns: repeat(4, minmax(0, 1fr)); }
.grid.three { grid-template-columns: repeat(3, minmax(0, 1fr)); }
.grid label, .logo-controls label { display: flex; flex-direction: column; gap: 6px; min-width: 0; color: var(--fg-dim); font-size: var(--font-caption); }
.grid :is(select, input), .logo-controls :is(select, input[type='number']) { width: 100%; }
.readout { grid-column: 1 / -1; display: flex; align-items: center; gap: 8px; color: var(--fg-dim); font-size: var(--font-caption); white-space: nowrap; }
.readout b { color: var(--fg); font-weight: 600; font-variant-numeric: tabular-nums; }

.logo-layout { display: grid; grid-template-columns: minmax(220px, 1fr) minmax(220px, 1fr); gap: 16px; align-items: start; }
/* 当成一帧画面看 LOGO 摆在哪，颜色不跟界面主题走。 */
.preview { position: relative; width: 100%; max-width: 420px; min-height: 120px; max-height: 260px; overflow: hidden; border-radius: 10px; background: #22385a; }
.preview-logo { position: absolute; max-width: 50%; max-height: 50%; object-fit: contain; }
.preview-empty { position: absolute; inset: 0; display: grid; place-items: center; color: #ffffffc7; font-size: 12px; }
.logo-controls { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.logo-controls label.check { grid-column: 1 / -1; flex-direction: row; align-items: center; gap: 8px; color: var(--fg); cursor: pointer; }
.check input { flex: none; margin: 0; }
.actions { grid-column: 1 / -1; display: flex; flex-wrap: wrap; gap: 8px; }
@media (max-width: 900px) {
  .grid.four { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .logo-layout { grid-template-columns: 1fr; }
  .preview { max-width: 100%; }
}
/* 手机上仍排两列：都是短选项和数字，一行一个会把页面拉得很长。 */
@media (max-width: 520px) {
  .grid.three { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 350px) {
  .grid.four, .grid.three, .logo-controls { grid-template-columns: 1fr; }
}
@media (hover: none) {
  .logo-controls label.check { min-height: 40px; }
}
</style>
