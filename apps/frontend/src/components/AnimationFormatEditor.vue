<script setup lang="ts">
import { ui } from '../i18n/ui';
import { hostText } from '../utils/platform';
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import AnimationEffectPreview from './AnimationEffectPreview.vue';
import {
  getAnimationFormat,
  getAnimationLogoBlob,
  setAnimationFormat,
  resetAnimationFormat,
  type AnimationFormat,
  type AnimationRuntimeStatus,
} from '../api/memory';
import { requestBackendRestart } from '../api/system';
import type { ApiError } from '../api/client';
import { useAuthStore } from '../stores/auth';
import { settingsLoadFailHint } from '../utils/memoryHint';
import { preparedLogoDataUrl } from '../utils/logoPrepare';

/** 一套产品资料的八样（按交付文件夹里的顺序）和各自的文件格式；带 key 的两样可以不放进整套，其余每套都有。 */
const ITEMS: Array<{ name: string; what: string; key?: 'packFilm' | 'packPpt' }> = [
  { name: 'CAD 图', what: 'DXF' },
  { name: '二维图', what: 'PDF、PNG' },
  { name: '效果图', what: 'JPG、PNG' },
  { name: '三维模型', what: 'GLB、FBX' },
  { name: '三维动画', what: 'MP4', key: 'packFilm' },
  { name: '参数表', what: 'Word、PDF' },
  { name: '方案 PPT', what: 'PPTX', key: 'packPpt' },
  { name: '说明', what: 'TXT' },
];

const blank = (): AnimationFormat => ({
  enabled: false, language: 'both', voice: true, previewQuality: 'standard', stillQuality: 'standard',
  confirmBeforeRender: false, packFilm: true, packPpt: true, packPdf: true, company: '', author: '', workDir: '',
});
const auth = useAuthStore();
const isAdmin = computed(() => auth.user?.role === 'admin');
const draft = ref<AnimationFormat>(blank());
const status = ref<AnimationRuntimeStatus | null>(null);
const loading = ref(true);
const busy = ref(false);
const customized = ref(false);
const error = ref('');
const flash = ref('');
/** 设置没读到时的如实说明（读到之前不摆任何开关——摆出来的只会是没存上的假样子）。outdated＝运行的后端是旧版。 */
const unavailable = ref<{ outdated: boolean; text: string } | null>(null);
const restarting = ref(false);
/** 设置读到了，但后端比页面旧（还没有「用的是哪张标志」这一项）：效果示例摆不出来，如实说要重启，不摆空壳。 */
const stale = ref(false);
const restartNote = ref('');
/** 效果示例里放的标志图（已经整理成资料上实际出现的样子）；标志换了才重取。 */
const logoImage = ref('');
let logoRev = '';
let logoReqSeq = 0;
async function refreshLogo() {
  const rev = status.value?.logo?.rev || '';
  if (rev === logoRev && (logoImage.value || !rev || rev === 'none')) return;
  const reqId = ++logoReqSeq;
  if (!rev || rev === 'none') {
    logoRev = rev;
    logoImage.value = '';
    return;
  }
  try {
    const blob = await getAnimationLogoBlob();
    const image = blob ? await preparedLogoDataUrl(blob) : '';
    if (reqId === logoReqSeq && !disposed) {
      logoImage.value = image;
      logoRev = image ? rev : '';
    }
  } catch {
    if (reqId === logoReqSeq) {
      logoImage.value = '';
      logoRev = ''; // 瞬时失败不锁死 rev，下次重读允许重试
    }
  }
}
watch(() => status.value?.logo?.rev, () => { void refreshLogo(); });

/** 标志这一行：写出实际用的是哪一张；上传了却用不上时说清原因。 */
const logoLine = computed<{ ok: boolean; text: string }>(() => {
  const st = status.value;
  const logo = st?.logo;
  if (!logo) {
    // 后端还没有「用的是哪一张」这项（旧后端）：只知道有没有上传
    return st?.brandLogo
      ? { ok: true, text: ui('标志：图纸、参数表、动画、方案 PPT 上用的是「品牌风格」里上传的那一张。') }
      : { ok: false, text: ui('标志：「品牌风格」里还没上传，图纸、参数表、动画、方案 PPT 现在用自带的示例机器人标志；上传后自动换成你的。') };
  }
  const named = logo.name ? `「${logo.name}」` : ui('那一张');
  const fallback = logo.source === 'bundled' ? ui('现在用的是自带的示例机器人标志') : ui('这台电脑又没带三维动画组件，现在资料上没有标志');
  if (logo.source === 'brand') return { ok: true, text: ui('标志：图纸、参数表、动画、方案 PPT 上用的是「品牌风格」里上传的{0}。', [named]) };
  if (logo.problem === 'format') return { ok: false, text: ui('标志：「品牌风格」里上传的{0}不是能用的图片（要 PNG、JPG、WebP、GIF 或 BMP），{1}。', [named, fallback]) };
  if (logo.problem === 'big') return { ok: false, text: ui('标志：「品牌风格」里上传的{0}太大了（超过 8 MB），{1}。', [named, fallback]) };
  return logo.source === 'bundled'
    ? { ok: false, text: ui('标志：「品牌风格」里还没上传，图纸、参数表、动画、方案 PPT 现在用自带的示例机器人标志；上传后自动换成你的。') }
    : { ok: false, text: ui('标志：「品牌风格」里还没上传，这台电脑也没带三维动画组件，现在资料上没有标志。') };
});

/** 效果示例里的署名：格式开着、填了的用填的；没开或留空用自带的（工作目录里资料包的共用设置）——和真做出来的一致。 */
const signature = computed(() => status.value?.signature ?? { company: '', author: '', notice: '' });
const fxCompany = computed(() => (draft.value.enabled && draft.value.company.trim()) || signature.value.company || ui('（自带的公司名）'));
const fxAuthor = computed(() => (draft.value.enabled && draft.value.author.trim()) || signature.value.author);
const fxNotice = computed(() => {
  const own = draft.value.enabled ? draft.value.company.trim() : '';
  const base = signature.value.notice;
  return own && signature.value.company ? base.split(signature.value.company).join(own) : base;
});
/** 填了公司 / 作者却没打开开关：填的不生效，要说出来。 */
const fxIdle = computed(() => !draft.value.enabled && !!(draft.value.company.trim() || draft.value.author.trim()));

let queue: Promise<unknown> = Promise.resolve();
let version = 0;
let flashTimer: ReturnType<typeof setTimeout> | null = null;
let disposed = false;
onBeforeUnmount(() => {
  disposed = true;
  if (flashTimer) clearTimeout(flashTimer);
});

function showFlash(message: string) {
  flash.value = message;
  if (flashTimer) clearTimeout(flashTimer);
  flashTimer = setTimeout(() => { flash.value = ''; }, 2200);
}

/** 读一次设置；读到返回 true。读不到时把原因按真实情况说清（旧后端 / 网络 / 后台出错），不套「不在了」那句。 */
async function fetchOnce(): Promise<boolean> {
  try {
    const r = await getAnimationFormat();
    draft.value = { ...blank(), ...r.format };
    status.value = r.status;
    customized.value = r.customized;
    unavailable.value = null;
    stale.value = !r.status?.logo;
    return true;
  } catch (e) {
    const err = e as ApiError;
    status.value = null;
    unavailable.value = { outdated: err.status === 404, text: settingsLoadFailHint('三维动画', err.status, err.message || '') };
    return false;
  }
}

async function load() {
  loading.value = true;
  error.value = '';
  restartNote.value = '';
  await fetchOnce();
  loading.value = false;
}
onMounted(load);

/** 旧后端时一键重启（仅管理员）：发起后每 3 秒读一次，读到新后端就自动把设置摆出来。 */
async function restartNow() {
  if (restarting.value) return;
  if (!window.confirm(ui('确定重启后端吗？约 15~25 秒，在跑的任务会先做到检查点；重启好以后这一页会自动读出设置。'))) return;
  restarting.value = true;
  restartNote.value = '';
  try {
    const r = await requestBackendRestart();
    restartNote.value = r?.note || r?.error || ui('已发起重启');
  } catch (e) {
    restartNote.value = ui('重启没能发起：') + ((e as Error).message || ui('请手动重启程序'));
    restarting.value = false;
    return;
  }
  for (let i = 0; i < 40 && !disposed; i++) {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    if (disposed) return;
    // 读到了、而且已经是新后端才算好（旧后端在退出前还会应答几秒）
    if ((await fetchOnce()) && !stale.value) {
      restarting.value = false;
      restartNote.value = '';
      showFlash(ui('后端已重启，设置读出来了 ✓'));
      return;
    }
  }
  restarting.value = false;
  restartNote.value = ui('还没连上，可能还在重启；稍等一会儿点「重试」。');
}

/** 改一项存一项；连着改时按先后排队，只认最后一次的结果（不会被前一次的回包盖回去）。 */
function save(patch: Partial<AnimationFormat>, message?: string) {
  const current = ++version;
  busy.value = true;
  error.value = '';
  const run = async () => {
    try {
      const r = await setAnimationFormat(patch);
      if (current === version) {
        draft.value = { ...blank(), ...r.format };
        status.value = r.status;
        customized.value = true;
        if (message) showFlash(message);
      }
    } catch (e) {
      if (current === version) {
        const reason = (e as Error).message || ui('没保存上');
        // 没存上（比如工作目录写不进去）：把界面退回到真正生效的那一份，再把原因留在页面上；连读都读不回来就改成「用不了」的说明
        if (await fetchOnce()) error.value = reason;
      }
    } finally {
      if (current === version) busy.value = false;
    }
  };
  queue = queue.then(run, run);
  return queue;
}

async function resetAll() {
  if (busy.value || !window.confirm(ui('把三维动画的设置恢复成出厂设置？（已经做好的资料和片子不受影响）'))) return;
  const current = ++version;
  busy.value = true;
  error.value = '';
  const run = async () => {
    try {
      const r = await resetAnimationFormat();
      if (current === version) {
        draft.value = { ...blank(), ...r.format };
        status.value = r.status;
        customized.value = false;
        showFlash(ui('已恢复出厂'));
      }
    } catch (e) {
      if (current === version) error.value = (e as Error).message || ui('重置失败');
    } finally {
      if (current === version) busy.value = false;
    }
  };
  queue = queue.then(run, run);
  await queue;
}
</script>

<template>
  <div class="af-editor">
    <div class="hint">
      三维动画插件已经内置：给一个型号和它的参数表，AI 就能做出一整套产品资料——CAD 图、二维图、效果图、三维模型、三维动画、参数表、方案 PPT、说明，也可以只做其中一样。在对话里说「给这个型号做一套资料」「只出外形图」「做一部产品展示片」就行。这里定默认做法；<b>没开启</b>时按程序自带的缺省来做。
      <span v-if="flash" class="flash">{{ flash }}</span>
    </div>
    <p v-if="error" class="err" data-testid="animation-error">{{ error }}</p>
    <div v-if="loading" class="empty">加载中…</div>
    <section v-else-if="unavailable" class="card status" data-testid="animation-unavailable">
      <div class="st-line"><span class="dot"></span><b>{{ unavailable.outdated ? '这个页签要重启后端才能用' : '设置没有读出来' }}</b></div>
      <div class="st-sub">{{ unavailable.text }}</div>
      <div v-if="unavailable.outdated && !isAdmin" class="st-sub">重启后端要管理员来做，请管理员重启后再打开这一页。</div>
      <div v-if="restartNote" class="st-sub" data-testid="animation-restart-note">{{ restartNote }}</div>
      <div class="actions">
        <button v-if="unavailable.outdated && isAdmin" type="button" class="btn" :disabled="restarting" data-testid="animation-restart" @click="restartNow">{{ restarting ? '正在重启…' : '重启后端' }}</button>
        <button type="button" class="btn ghost" :disabled="restarting" data-testid="animation-retry" @click="load">重试</button>
      </div>
    </section>
    <template v-else>
      <section v-if="status" class="card status" data-testid="animation-status">
        <template v-if="status.installed">
          <div class="st-line"><span class="dot ok"></span><b>三维动画组件已装好</b><span class="tag">渲染内核、依赖库、素材都齐了</span></div>
          <div class="st-sub">配音后的听写核对：{{ status.listenModel ? '已带' : '这台电脑没带（配音照常，只是不自动核对念得对不对）' }}</div>
          <div class="st-sub">资料和片子放在：<code>{{ status.dataDir }}</code></div>
        </template>
        <template v-else>
          <div class="st-line"><span class="dot"></span><b>{{ status.kernelMissing ? '三维动画程序在，但缺渲染内核' : '这台电脑的 OwlAgent 没带三维动画组件' }}</b></div>
          <div class="st-sub">现在还做不了产品资料和三维动画。{{ status.hint || '请安装「三维动画组件包」（解压后双击「一键安装」，装完不用重启）。' }}下面的设置可以先定好，装上以后直接生效。</div>
        </template>
      </section>

      <section v-if="stale" class="card status" data-testid="animation-stale">
        <div class="st-line"><span class="dot"></span><b>效果示例要重启后端才显示</b></div>
        <div class="st-sub">页面已经是新版，正在运行的后端还是旧版：下面的设置照常能改、能存，只是「用的是哪一张标志」和效果示例它还给不出来。{{ isAdmin ? '' : '重启后端要管理员来做。' }}</div>
        <div v-if="restartNote" class="st-sub" data-testid="animation-restart-note">{{ restartNote }}</div>
        <div v-if="isAdmin" class="actions"><button type="button" class="btn" :disabled="restarting" data-testid="animation-restart" @click="restartNow">{{ restarting ? '正在重启…' : '重启后端' }}</button></div>
      </section>

      <section class="card switch-card">
        <div><div class="sw-title">启用三维动画格式</div><div class="sw-sub">作用于对话、定时任务和外部通道里做的产品资料和三维动画；当轮明确说了的要求优先</div></div>
        <button type="button" class="toggle" role="switch" aria-label="启用三维动画格式" :aria-checked="draft.enabled" :disabled="busy" @click="draft.enabled = !draft.enabled; save({ enabled: draft.enabled }, draft.enabled ? '三维动画格式已开启 ✓' : '三维动画格式已关闭')"><span class="track"><span class="thumb"></span></span></button>
      </section>

      <section class="card" data-testid="animation-items">
        <div class="sub">一套资料八样<span class="tag">说「做一套资料」就按这个顺序全做；只要其中一样，直接说要哪样</span></div>
        <div class="items">
          <label v-for="(item, index) in ITEMS" :key="item.name" class="item" :class="{ fixed: !item.key }" :title="item.key ? '不勾＝做整套时不带这一样（单独说要时照样做）' : '每一套都有'">
            <input v-if="item.key" v-model="draft[item.key]" type="checkbox" :disabled="busy" :data-testid="item.key === 'packFilm' ? 'animation-pack-film' : 'animation-pack-ppt'" @change="save({ [item.key]: draft[item.key] })" />
            <span v-else class="no">{{ index + 1 }}</span>
            <span class="item-text"><b>{{ $ui(item.name) }}</b><i>{{ item.what }}</i></span>
          </label>
        </div>
        <div class="item-note">三维动画和方案 PPT 可以不放进整套：正式渲染一部展示片要几十分钟，只要图纸和参数表时勾掉更快。</div>
      </section>

      <section class="card">
        <div class="sub">图纸、效果图、参数表<span class="tag">标题栏、页眉、说明上的署名，和出图的做法</span></div>
        <div class="grid three">
          <label>公司名称<input v-model.trim="draft.company" type="text" maxlength="80" placeholder="留空＝用自带的" :disabled="busy" data-testid="animation-company" @change="save({ company: draft.company })" /></label>
          <label>作者<input v-model.trim="draft.author" type="text" maxlength="40" placeholder="留空＝用自带的" :disabled="busy" data-testid="animation-author" @change="save({ author: draft.author })" /></label>
          <label>效果图质量<select v-model="draft.stillQuality" :disabled="busy" data-testid="animation-still" @change="save({ stillQuality: draft.stillQuality })"><option value="draft">试看（最快）</option><option value="standard">标准</option><option value="fine">精细（更慢）</option></select></label>
          <label class="check wide"><input v-model="draft.packPdf" type="checkbox" :disabled="busy" data-testid="animation-pack-pdf" @change="save({ packPdf: draft.packPdf })" /> 图纸和参数表同时出 PDF（关掉就只出图纸文件、图片和文档版参数表）</label>
        </div>
        <div class="logo-line" data-testid="animation-logo-source">
          <span class="dot" :class="{ ok: logoLine.ok }"></span>
          <span>{{ logoLine.text }}</span>
        </div>
      </section>

      <section v-if="!stale" class="card" data-testid="animation-fx-card">
        <div class="sub">效果示例<span class="tag">公司名称、作者、标志一改，这里马上跟着变</span></div>
        <AnimationEffectPreview :logo="logoImage" :company="fxCompany" :notice="fxNotice" :author="fxAuthor" />
        <div v-if="fxIdle" class="item-note" data-testid="animation-fx-idle">上面填的公司名称、作者还没生效：要打开「启用三维动画格式」才按填的来，现在示例里是自带的署名。</div>
      </section>

      <section class="card">
        <div class="sub">三维动画<span class="tag">产品展示片和剧情片：预览、字幕、配音、渲染</span></div>
        <div class="grid three">
          <label>字幕与旁白语言<select v-model="draft.language" :disabled="busy" data-testid="animation-language" @change="save({ language: draft.language })"><option value="both">中文、英文都出</option><option value="cn">只出中文</option><option value="en">只出英文</option></select></label>
          <label>预览清晰度<select v-model="draft.previewQuality" :disabled="busy" data-testid="animation-preview" @change="save({ previewQuality: draft.previewQuality })"><option value="fast">快速（更糙、最快）</option><option value="standard">标准</option><option value="fine">精细（更慢）</option></select></label>
          <label class="check wide"><input v-model="draft.voice" type="checkbox" :disabled="busy" data-testid="animation-voice" @change="save({ voice: draft.voice })" /> 成片合成旁白配音（关掉就只出无声版；用的是模型设置里配好的语音合成）</label>
          <label class="check wide"><input v-model="draft.confirmBeforeRender" type="checkbox" :disabled="busy" data-testid="animation-ask-first" @change="save({ confirmBeforeRender: draft.confirmBeforeRender })" /> 正式渲染前先问我（不勾＝预览自检无误就直接渲染出成片，全程不打断）</label>
        </div>
      </section>

      <section v-if="status?.customDirAllowed" class="card">
        <div class="sub">工作目录<span class="tag">资料、画面帧、成片都放这里；正式渲染一分钟的片子约占 4 GB</span></div>
        <label class="dir">留空＝放在系统自己的数据目录。也可以填原来「三维动画生成程序」的文件夹，直接接着用里面已有的资料和片子。
          <input v-model.trim="draft.workDir" type="text" maxlength="260" :placeholder="'例如 ' + hostText.animation" :disabled="busy" data-testid="animation-workdir" @change="save({ workDir: draft.workDir }, '工作目录已更新')" />
        </label>
      </section>

      <div class="foot"><button type="button" class="btn ghost" :disabled="busy" @click="resetAll">恢复出厂</button><span>{{ customized ? '已按你的设置来做' : '还是出厂设置' }} · 按当前角色独立保存</span></div>
    </template>
  </div>
</template>

<style scoped src="./memory-format.css"></style>
<style scoped>
.af-editor { display: flex; flex-direction: column; gap: 14px; }
.err { white-space: pre-wrap; }
.status { display: flex; flex-direction: column; gap: 6px; }
.st-line { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; color: var(--fg); font-size: var(--font-control); }
.st-line b { font-weight: 600; }
.st-sub { color: var(--fg-dim); font-size: var(--font-caption); line-height: 1.6; word-break: break-all; }
.st-sub code { color: var(--fg); font-family: inherit; }
.dot { flex: none; width: 8px; height: 8px; border-radius: 50%; background: var(--warn); }
.dot.ok { background: var(--ok); }
.logo-line .dot { margin-top: 6px; } /* 和第一行字对齐 */
.actions { display: flex; gap: 8px; margin-top: 6px; }
/* 要重启才能往下走，这时候它就是这一屏的主按钮。 */
.actions .btn:not(.ghost) { color: #fff; background: var(--primary-fill); }
.actions .btn:not(.ghost):hover:not(:disabled) { background: var(--primary-hover); }
.actions .btn.ghost { order: -1; }

.grid { display: grid; align-items: end; gap: 12px; }
.grid.three { grid-template-columns: repeat(3, minmax(0, 1fr)); }
.grid label, .dir { display: flex; flex-direction: column; gap: 6px; min-width: 0; color: var(--fg-dim); font-size: var(--font-caption); line-height: 1.6; }
.grid select, .grid input[type='text'], .dir input { width: 100%; }
.grid label.check { grid-column: 1 / -1; flex-direction: row; align-items: center; gap: 8px; color: var(--fg); cursor: pointer; }
.check input, .item input { flex: none; margin: 0; }

.items { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px 14px; }
.item { display: flex; align-items: flex-start; gap: 8px; min-width: 0; padding: 0; border-radius: 0; background: none; cursor: pointer; }
.item.fixed { cursor: default; }
.item input { margin-top: 3px; }
.no { flex: none; width: 19px; height: 19px; border-radius: 50%; color: var(--fg-dim); background: var(--chip-bg); font-size: 12px; line-height: 19px; text-align: center; }
.item-text { display: flex; flex-direction: column; min-width: 0; line-height: 1.5; }
.item-text b { color: var(--fg); font-size: var(--font-control); font-weight: 500; }
.item-text i { color: var(--fg-dim); font-size: var(--font-caption); font-style: normal; }
.item-note { margin-top: 12px; color: var(--fg-dim); font-size: var(--font-caption); line-height: 1.6; }
.logo-line { display: flex; align-items: flex-start; gap: 8px; margin-top: 12px; color: var(--fg-dim); font-size: var(--font-caption); line-height: 1.6; }
@media (max-width: 900px) {
  .grid.three { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 620px) {
  .items { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 520px) {
  .grid.three { grid-template-columns: 1fr; }
}
@media (hover: none) {
  .grid label.check, .item { min-height: 40px; }
}
</style>
