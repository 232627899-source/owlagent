<script setup lang="ts">
import { ui as uiText } from '../i18n/ui';
import { useFlash } from '../utils/flash';
import { onEnter } from '../utils/panelStack'; // 回车提交守卫（输入法候选词确认不误提交·七处同款已收口）
import { ref, computed, onMounted } from 'vue';
import {
  getBrandStyle,
  setBrandStyle,
  resetBrandStyle,
  uploadBrandLogo,
  analyzeBrandLogo,
  type BrandStyle,
  type BrandStyleSuggestion,
  type WatermarkPosition,
} from '../api/memory';

// 模块E §7 / PRD §4.3：品牌风格配置（本人本角色，按工作区键隔离）——作为「我的记忆」下的一个子页面（§4.3
// 「这是记忆模块下的一个独立子功能」）。开启后由「出图/出稿入口」一处自动套用（colors/fonts/shape→文档主题，
// LOGO/禁用项/调性→出图描述与素材，sourceWatermark→产出叠加），并在产出里附一行声明。全部即时保存（与「我的记忆」
// 同款手感，无需点保存）；LOGO 上传走专用端点、即时落盘，非 PNG/无透明仅温和提醒不拒绝（§7.1）。
// 上传 LOGO 后自动调大模型据 LOGO 生成配色/字体/守则/禁用项（PRD §4.3），生成后可人工再编辑。
// 嵌在「我的记忆」面板里，自身不带遮罩/标题栏；变更后 emit('changed') 让宿主刷新「是否已定制」（影响选择性导出）。
const emit = defineEmits<{ (e: 'changed'): void }>();

function blankStyle(): BrandStyle {
  return {
    enabled: false,
    logos: [],
    colors: {},
    fonts: {},
    forbidden: [],
    sourceWatermark: { enabled: false, text: '', position: 'br', opacity: 0.12 },
  };
}

const draft = ref<BrandStyle>(blankStyle());
const customized = ref(false); // 是否已定制过（出厂默认 vs 用户改过）——影响「重置」按钮可用与否
const loading = ref(true);
const error = ref('');
const busy = ref(false);
const { flash, flashKey, showFlash } = useFlash(); // 一闪即逝的成功提示文案（保存/上传/重置）
const logoWarning = ref(''); // 最近一次 LOGO 上传的温和提醒（非 PNG/无透明）
const confirmReset = ref(false);
const newForbidden = ref('');
const logoScene = ref(''); // 上传 LOGO 时可选填的「适用场景」
const fileInput = ref<HTMLInputElement | null>(null);
// —— AI 看 LOGO 自动生成（PRD §4.3）——
const aiBusy = ref(false);
const aiStatus = ref(''); // 生成进行中的状态文案
const aiNote = ref(''); // 生成完成后的结果横幅（持久到下次操作）

// 配色：语义键 → 友好名（与 seed/品牌规范手册一致：品牌蓝 #1E4A92 / 金 #F2B91F / 深蓝 #163A7A）。
const COLOR_FIELDS = [
  { key: 'brand', get label() { return uiText('品牌主色'); } },
  { key: 'gold', get label() { return uiText('强调色'); } },
  { key: 'deep', get label() { return uiText('深色'); } },
];
const FONT_FIELDS = [
  { key: 'zh', get label() { return uiText('中文字体'); } },
  { key: 'en', get label() { return uiText('英文字体'); } },
];
const WM_POSITIONS: { value: WatermarkPosition; label: string }[] = [
  { value: 'tl', get label() { return uiText('左上'); } },
  { value: 'tr', get label() { return uiText('右上'); } },
  { value: 'bl', get label() { return uiText('左下'); } },
  { value: 'br', get label() { return uiText('右下'); } },
  { value: 'center', get label() { return uiText('居中'); } },
];

// 已知键之外的额外配色/字体（一般只在导入了自定义包时才有）——也展示出来、别藏数据。
const extraColorKeys = computed(() =>
  Object.keys(draft.value.colors).filter((k) => !COLOR_FIELDS.some((f) => f.key === k)),
);
const extraFontKeys = computed(() =>
  Object.keys(draft.value.fonts).filter((k) => !FONT_FIELDS.some((f) => f.key === k)),
);
const wmOpacityPct = computed(() => Math.round((draft.value.sourceWatermark.opacity || 0) * 100));

/** 合法 #RRGGBB 才喂给取色器（否则取色器显示黑、且会把脏值写回）；非法/空 → 退一个深色占位。 */
function pickColor(key: string): string {
  const v = draft.value.colors[key] || '';
  return /^#[0-9a-fA-F]{6}$/.test(v) ? v : '#1E4A92';
}

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const r = await getBrandStyle();
    draft.value = r.style;
    customized.value = r.customized;
    // 补齐已知键，方便取色器/输入框直接双向绑定（缺则留空、不强塞默认值）。
    for (const f of COLOR_FIELDS) if (!(f.key in draft.value.colors)) draft.value.colors[f.key] = '';
    for (const f of FONT_FIELDS) if (!(f.key in draft.value.fonts)) draft.value.fonts[f.key] = '';
  } catch (e) {
    error.value = (e as Error).message || uiText('加载失败');
  }
  loading.value = false;
}
onMounted(load);

/** 即时保存一个补丁（部分更新）：成功后标记已定制 + 闪一下提示。失败如实报错、不静默。 */
async function save(patch: Partial<BrandStyle>, flashMsg = uiText('已保存')) {
  busy.value = true;
  error.value = '';
  try {
    const r = await setBrandStyle(patch);
    customized.value = true;
    // 用归一后的服务端值校准（截断/丢非法值都在这里体现），但不整盘替换 draft 以免打断正在编辑的别处。
    if (patch.colors) draft.value.colors = { ...r.style.colors };
    if (patch.fonts) draft.value.fonts = { ...r.style.fonts };
    if (patch.forbidden) draft.value.forbidden = [...r.style.forbidden];
    if (patch.logos) draft.value.logos = [...r.style.logos];
    if (patch.sourceWatermark) draft.value.sourceWatermark = { ...r.style.sourceWatermark };
    if (flashMsg) showFlash(flashMsg);
    emit('changed');
  } catch (e) {
    error.value = (e as Error).message;
    await load(); // 保存失败 → 拉回服务端真相，别让界面停在没存上的状态
  }
  busy.value = false;
}


// —— 各字段的保存动作（colors/fonts/forbidden/logos 整字段替换，故每次发整份；水印浅合并，标量直传）——
const saveEnabled = () => save({ enabled: draft.value.enabled });
/** 一键开启（醒目提示里的「立即开启」按钮用）：把总开关打开并即时保存。 */
function enableNow() {
  if (draft.value.enabled) return;
  draft.value.enabled = true;
  save({ enabled: true }, '已开启自动套用 ✓');
}
/**
 * 「配置了却没生效」这个坑的根因提示条是否显示：已定制过（传了 LOGO / 配了色…）但总开关还关着。
 * 开关仍由用户掌握（PRD §4.3「开关由用户掌握」），这里只是把「关着＝任何设计任务都不会套用」这个后果讲明、并给一键开启，
 * 让用户不必先做一张海报、发现没生效、再回来翻这个开关。开启后/未定制过都不显示（零打扰、零回归）。
 */
const showOffNudge = computed(() => customized.value && !draft.value.enabled);
const saveColors = () => save({ colors: { ...draft.value.colors } });
const saveFonts = () => save({ fonts: { ...draft.value.fonts } });
const saveShape = () => save({ shape: draft.value.shape || '' });
const saveTone = () => save({ tone: draft.value.tone || '' });
const saveVoice = () => save({ voice: draft.value.voice || '' });
const saveWatermark = () => save({ sourceWatermark: { ...draft.value.sourceWatermark } });

function onColorPick(key: string, e: Event) {
  draft.value.colors[key] = (e.target as HTMLInputElement).value;
  saveColors();
}
function addForbidden() {
  const t = newForbidden.value.trim();
  if (!t) return;
  draft.value.forbidden.push(t);
  newForbidden.value = '';
  saveForbidden();
}
function removeForbidden(i: number) {
  draft.value.forbidden.splice(i, 1);
  saveForbidden();
}
const saveForbidden = () => save({ forbidden: [...draft.value.forbidden] });

// —— LOGO 上传 / 删除 ——
function triggerUpload() {
  logoWarning.value = '';
  fileInput.value?.click();
}
function onFilePicked(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = ''; // 允许连选同名文件
  if (!file) return;
  const reader = new FileReader();
  reader.onload = async () => {
    const dataUrl = String(reader.result || '');
    if (!dataUrl) {
      error.value = uiText('读取图片失败');
      return;
    }
    busy.value = true;
    error.value = '';
    logoWarning.value = '';
    aiNote.value = '';
    let uploaded = false;
    try {
      const r = await uploadBrandLogo(dataUrl, file.name, logoScene.value.trim() || undefined);
      draft.value.logos = [...r.style.logos];
      customized.value = true;
      logoScene.value = '';
      if (r.warning) logoWarning.value = r.warning;
      showFlash(uiText('LOGO 已上传 ✓'));
      emit('changed');
      uploaded = true;
    } catch (err) {
      error.value = (err as Error).message;
    }
    busy.value = false;
    // PRD §4.3：上传 LOGO 后自动调大模型据 LOGO 生成配色/字体/守则/禁用项（用刚读到的同一份字节，无需再读盘）。
    if (uploaded) await runAiGen({ dataUrl });
  };
  reader.onerror = () => {
    error.value = uiText('读取图片失败');
  };
  reader.readAsDataURL(file);
}
function removeLogo(i: number) {
  draft.value.logos.splice(i, 1);
  save({ logos: [...draft.value.logos] });
}

// —— AI 看 LOGO 自动生成品牌风格建议（PRD §4.3），生成后可人工再编辑 ——
/** 把 AI 建议合并进 draft 并保存（只覆盖 AI 给出的字段；配色/字体按键合并、禁用项去重追加，绝不抹掉已有别的键）。 */
async function applySuggestion(sug: BrandStyleSuggestion) {
  const patch: Partial<BrandStyle> = {};
  if (sug.colors && Object.keys(sug.colors).length) {
    draft.value.colors = { ...draft.value.colors, ...sug.colors };
    patch.colors = { ...draft.value.colors };
  }
  if (sug.fonts && Object.keys(sug.fonts).length) {
    draft.value.fonts = { ...draft.value.fonts, ...sug.fonts };
    patch.fonts = { ...draft.value.fonts };
  }
  if (typeof sug.shape === 'string' && sug.shape.trim()) {
    draft.value.shape = sug.shape.trim();
    patch.shape = draft.value.shape;
  }
  if (typeof sug.tone === 'string' && sug.tone.trim()) {
    draft.value.tone = sug.tone.trim();
    patch.tone = draft.value.tone;
  }
  if (typeof sug.voice === 'string' && sug.voice.trim()) {
    draft.value.voice = sug.voice.trim();
    patch.voice = draft.value.voice;
  }
  if (Array.isArray(sug.forbidden) && sug.forbidden.length) {
    const merged = [...draft.value.forbidden];
    for (const f of sug.forbidden) {
      const t = (f || '').trim();
      if (t && !merged.includes(t)) merged.push(t);
    }
    draft.value.forbidden = merged;
    patch.forbidden = [...merged];
  }
  if (Object.keys(patch).length) await save(patch, ''); // 不抢用 flash（下面用 aiNote 横幅汇报）
  return patch;
}

/** 调后端 analyze-logo（传刚上传的 dataUrl，或已有 LOGO 的同源 logoUrl），填回建议并如实汇报。 */
async function runAiGen(arg: { dataUrl?: string; logoUrl?: string }) {
  if (aiBusy.value) return;
  aiBusy.value = true;
  error.value = '';
  aiNote.value = '';
  aiStatus.value = uiText('正在用 AI 根据 LOGO 生成配色 / 字体 / 设计守则…（守在你所选的模型上，绝不偷换别家）');
  try {
    const r = await analyzeBrandLogo(arg);
    await applySuggestion(r.suggestion);
    const got: string[] = [];
    if (r.suggestion.colors && Object.keys(r.suggestion.colors).length) got.push(uiText('配色'));
    if (r.suggestion.fonts && Object.keys(r.suggestion.fonts).length) got.push(uiText('字体'));
    if (r.suggestion.shape) got.push(uiText('形状语言'));
    if (r.suggestion.tone) got.push(uiText('视觉调性'));
    if (r.suggestion.voice) got.push(uiText('口吻'));
    if (r.suggestion.forbidden && r.suggestion.forbidden.length) got.push(uiText('禁用项'));
    aiNote.value = got.length
      ? uiText('✨ AI 已根据 LOGO 生成「{0}」并填入，下面可继续手动调整', [got.join(' / ')])
      : uiText('AI 这次没识别出可用建议，可手动填写或重试');
  } catch (e) {
    error.value = uiText('AI 生成失败：') + ((e as Error).message || uiText('请稍后重试，或手动填写'));
  }
  aiStatus.value = '';
  aiBusy.value = false;
}
/** 手动「用 AI 重新生成」：取第一张已上传 LOGO 的同源引用喂后端（无需再持有 dataUrl）。 */
function regenFromLogo() {
  const url = draft.value.logos[0]?.url;
  if (!url) return;
  void runAiGen({ logoUrl: url });
}

// —— 重置为出厂默认（§7.1「可清」）——
async function doReset() {
  busy.value = true;
  error.value = '';
  try {
    const r = await resetBrandStyle();
    draft.value = r.style;
    for (const f of COLOR_FIELDS) if (!(f.key in draft.value.colors)) draft.value.colors[f.key] = '';
    for (const f of FONT_FIELDS) if (!(f.key in draft.value.fonts)) draft.value.fonts[f.key] = '';
    customized.value = false;
    confirmReset.value = false;
    logoWarning.value = '';
    aiNote.value = '';
    showFlash(uiText('已重置为默认'));
    emit('changed');
  } catch (e) {
    error.value = (e as Error).message;
  }
  busy.value = false;
}
</script>

<template>
  <div class="brand-editor">
    <div class="hint">
      设定你的 LOGO、配色、字体与设计守则。开启后，做海报 / PPT / Word / Excel / 改图时会
      <b>自动套用</b>，并在产出里附一行「已自动套用品牌风格」。只影响你本人本角色，随时可关、可改、可重置。
      <br />上传 LOGO 后会<b>自动用 AI 据 LOGO 生成</b>配色 / 字体 / 守则 / 禁用项，生成后都可手动再编辑。
      <span v-if="flash" :key="flashKey" class="flash">{{ flash }}</span>
    </div>
    <p v-if="error" class="err">{{ error }}</p>

    <div v-if="loading" class="empty">加载中…</div>
    <template v-else>
      <!-- 根因提示：已配置但总开关还关着——把「关着＝设计任务都不会套用」讲明 + 一键开启（开关仍由用户掌握·PRD §4.3） -->
      <section v-if="showOffNudge" class="nudge">
        <div class="nudge-ico">!</div>
        <div class="nudge-txt">
          <div class="nudge-title">品牌风格已配置，但「自动套用」还没开启</div>
          <div class="nudge-sub">现在做海报 / PPT / Word / Excel 都<b>不会</b>套用你的 LOGO 与配色。开启后，下一次设计任务即生效。</div>
        </div>
        <button class="nudge-btn" :disabled="busy" @click="enableNow">立即开启</button>
      </section>

      <!-- 总开关（§7.2）：关闭则任何任务都不自动注入 -->
      <section class="card switch-card">
        <div class="sw-text">
          <div class="sw-title">自动套用品牌风格</div>
          <div class="sw-sub">{{ draft.enabled ? '已开启——设计 / 出稿任务会自动套用下面的设定' : '已关闭——任何任务都不会自动套用（仍可在下面先配置好）' }}</div>
        </div>
        <label class="toggle">
          <input type="checkbox" v-model="draft.enabled" :disabled="busy" @change="saveEnabled" />
          <span class="track"><span class="thumb"></span></span>
        </label>
      </section>

      <!-- LOGO（§7.1）：上传 PNG/透明背景最佳；只存同源引用、出图出稿时作素材合成；上传后自动 AI 生成（PRD §4.3） -->
      <section class="card">
        <div class="sub">LOGO<span class="tag">出图 / 出稿时作素材合成</span></div>
        <ul v-if="draft.logos.length" class="logo-list">
          <li v-for="(lg, i) in draft.logos" :key="lg.url + i" class="logo-item">
            <img :src="lg.url" class="logo-thumb" alt="LOGO" />
            <div class="logo-meta">
              <div class="logo-name">{{ lg.name || 'LOGO' }}</div>
              <div v-if="lg.scene" class="logo-scene">适用：{{ lg.scene }}</div>
              <div v-if="lg.warning" class="logo-warn">{{ lg.warning }}</div>
            </div>
            <button class="mini danger" :disabled="busy || aiBusy" @click="removeLogo(i)">删除</button>
          </li>
        </ul>
        <div v-else class="empty sm">还没有 LOGO——上传一张（建议 PNG、透明背景）</div>
        <div class="logo-up">
          <input
            v-model="logoScene"
            class="in scene-in"
            placeholder="适用场景（可选，如 深色背景 / 页眉）"
            maxlength="200"
          />
          <button class="mini add" :disabled="busy || aiBusy" @click="triggerUpload">上传 LOGO</button>
          <input ref="fileInput" type="file" accept="image/*" class="file-hidden" @change="onFilePicked" />
        </div>
        <p v-if="logoWarning" class="logo-warn up">{{ logoWarning }}</p>
        <!-- AI 生成：进行中状态 / 完成横幅 / 手动重新生成 -->
        <div v-if="aiStatus" class="ai-status"><span class="ai-spin"></span>{{ aiStatus }}</div>
        <p v-else-if="aiNote" class="ai-note">{{ aiNote }}</p>
        <button v-if="draft.logos.length && !aiStatus" class="ai-btn" :disabled="busy || aiBusy" @click="regenFromLogo">
          ✨ 用 AI 根据 LOGO 重新生成配色 / 字体 / 守则
        </button>
      </section>

      <!-- 配色 -->
      <section class="card">
        <div class="sub">配色</div>
        <div class="kv-grid">
          <div v-for="f in COLOR_FIELDS" :key="f.key" class="kv-row">
            <span class="kv-label">{{ f.label }}</span>
            <input
              type="color"
              class="color-pick"
              :value="pickColor(f.key)"
              :disabled="busy"
              @change="onColorPick(f.key, $event)"
            />
            <input
              v-model="draft.colors[f.key]"
              class="in hex-in"
              placeholder="#1E4A92"
              maxlength="60"
              :disabled="busy"
              @change="saveColors"
            />
          </div>
          <div v-for="k in extraColorKeys" :key="'x-' + k" class="kv-row">
            <span class="kv-label">{{ k }}</span>
            <input
              type="color"
              class="color-pick"
              :value="pickColor(k)"
              :disabled="busy"
              @change="onColorPick(k, $event)"
            />
            <input v-model="draft.colors[k]" class="in hex-in" maxlength="60" :disabled="busy" @change="saveColors" />
          </div>
        </div>
      </section>

      <!-- 字体 -->
      <section class="card">
        <div class="sub">字体</div>
        <div class="kv-grid">
          <div v-for="f in FONT_FIELDS" :key="f.key" class="kv-row">
            <span class="kv-label">{{ f.label }}</span>
            <input
              v-model="draft.fonts[f.key]"
              class="in font-in"
              :placeholder="f.key === 'zh' ? '思源黑体' : 'Montserrat'"
              maxlength="60"
              :disabled="busy"
              @change="saveFonts"
            />
          </div>
          <div v-for="k in extraFontKeys" :key="'xf-' + k" class="kv-row">
            <span class="kv-label">{{ k }}</span>
            <input v-model="draft.fonts[k]" class="in font-in" maxlength="60" :disabled="busy" @change="saveFonts" />
          </div>
        </div>
      </section>

      <!-- 设计守则：形状语言 / 调性 / 口吻 -->
      <section class="card">
        <div class="sub">设计守则</div>
        <label class="field">
          <span class="field-label">形状语言</span>
          <input
            v-model="draft.shape"
            class="in"
            placeholder="如：圆角克制、留白充足、线性图标"
            maxlength="200"
            :disabled="busy"
            @change="saveShape"
          />
        </label>
        <label class="field">
          <span class="field-label">视觉调性</span>
          <input
            v-model="draft.tone"
            class="in"
            placeholder="如：专业、克制、有科技感（可选）"
            maxlength="200"
            :disabled="busy"
            @change="saveTone"
          />
        </label>
        <label class="field">
          <span class="field-label">口吻语气</span>
          <input
            v-model="draft.voice"
            class="in"
            placeholder="如：真诚、简洁、不夸大（可选）"
            maxlength="200"
            :disabled="busy"
            @change="saveVoice"
          />
        </label>
      </section>

      <!-- 禁用项（§7.1 forbidden[]）：出图 / 出稿时「务必避免」的清单 -->
      <section class="card">
        <div class="sub">禁用项<span class="tag">出图 / 出稿时务必避免</span></div>
        <ul v-if="draft.forbidden.length" class="items">
          <li v-for="(it, i) in draft.forbidden" :key="i" class="item">
            <span class="txt">{{ it }}</span>
            <button class="mini danger" :disabled="busy" @click="removeForbidden(i)">删除</button>
          </li>
        </ul>
        <div v-else class="empty sm">暂无禁用项</div>
        <div class="add-row">
          <input
            v-model="newForbidden"
            class="in"
            placeholder="添加一条禁用项（如 拉伸变形 LOGO）…"
            maxlength="200"
            :disabled="busy"
            @keydown.enter="onEnter($event, addForbidden)"
          />
          <button class="mini add" :disabled="busy || !newForbidden.trim()" @click="addForbidden">添加</button>
        </div>
      </section>

      <!-- 来源水印（§7.5）：默认关闭、零回归；开启则在产出物上叠一行浅色署名 -->
      <section class="card">
        <div class="sub-row">
          <div class="sub">来源水印<span class="tag">产出物上的浅色署名 · 默认关</span></div>
          <label class="toggle sm">
            <input type="checkbox" v-model="draft.sourceWatermark.enabled" :disabled="busy" @change="saveWatermark" />
            <span class="track"><span class="thumb"></span></span>
          </label>
        </div>
        <template v-if="draft.sourceWatermark.enabled">
          <label class="field">
            <span class="field-label">水印文字</span>
            <input
              v-model="draft.sourceWatermark.text"
              class="in"
              placeholder="如：©某某公司 出品"
              maxlength="80"
              :disabled="busy"
              @change="saveWatermark"
            />
          </label>
          <div class="field-row">
            <label class="field half">
              <span class="field-label">位置</span>
              <select v-model="draft.sourceWatermark.position" class="in" :disabled="busy" @change="saveWatermark">
                <option v-for="p in WM_POSITIONS" :key="p.value" :value="p.value">{{ p.label }}</option>
              </select>
            </label>
            <label class="field half">
              <span class="field-label">透明度 {{ wmOpacityPct }}%</span>
              <input
                v-model.number="draft.sourceWatermark.opacity"
                type="range"
                min="0"
                max="1"
                step="0.01"
                class="range"
                :disabled="busy"
                @change="saveWatermark"
              />
            </label>
          </div>
        </template>
      </section>

      <div class="foot">
        <button v-if="!confirmReset" class="reset" :disabled="busy || !customized" @click="confirmReset = true">
          重置为默认
        </button>
        <template v-else>
          <span class="confirm-q">确认重置为出厂默认？你的定制（含已传 LOGO 引用）将被清除</span>
          <button class="mini danger" :disabled="busy" @click="doReset">确认重置</button>
          <button class="mini" :disabled="busy" @click="confirmReset = false">取消</button>
        </template>
      </div>
    </template>
  </div>
</template>

<style scoped src="./memory-format.css"></style>
<style scoped>
.brand-editor { display: flex; flex-direction: column; gap: 14px; }
.flash { animation: fade 1.8s ease forwards; }
/* 减少动效时动画会立刻走完，停在看不见的最后一帧。改成静止显示，由定时器收走。 */
html[data-motion='reduce'] .flash { animation: none !important; }
@keyframes fade {
  0% { opacity: 0; transform: translateY(-2px); }
  12% { opacity: 1; transform: none; }
  72% { opacity: 1; }
  100% { opacity: 0; }
}
/* 配好了却没开启，等于白配。用提醒色标出来，右侧一点就开。 */
.nudge {
  display: flex; flex-wrap: wrap; align-items: center; gap: 12px; padding: 12px 16px;
  border-radius: var(--ui-radius); background: color-mix(in srgb, var(--warn) 12%, var(--dialog-surface));
}
.nudge-ico {
  display: grid; place-items: center; flex: none; width: 22px; height: 22px;
  border: 1.5px solid currentColor; border-radius: 50%; color: var(--warn); font-size: 13px; font-weight: 600;
}
.nudge-txt { flex: 1 1 220px; min-width: 0; }
.nudge-title { color: var(--fg); font-size: var(--font-control); font-weight: 600; }
.nudge-sub { margin-top: 3px; color: var(--fg-dim); font-size: var(--font-caption); line-height: 1.6; }
.nudge-sub b { color: var(--fg); font-weight: 600; }
.nudge-btn {
  flex: none; min-height: 34px; padding: 6px 18px; border: 0; border-radius: var(--button-radius);
  color: #fff; background: var(--primary-fill); font-size: var(--font-caption); font-weight: 600; cursor: pointer;
}
.nudge-btn:hover:not(:disabled) { background: var(--primary-hover); }
.nudge-btn:disabled { opacity: .5; }

.sub-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.sub-row .sub { margin-bottom: 0; }
.sub-row ~ .field { margin-top: 12px; }
.field { display: block; margin-bottom: 12px; }
.field:last-child { margin-bottom: 0; }
.field-label { display: block; margin-bottom: 6px; color: var(--fg-dim); font-size: var(--font-caption); }
.field-row { display: flex; gap: 12px; }
.field.half { flex: 1; min-width: 0; margin-bottom: 0; }
.range { width: 100%; height: 36px; margin: 0; } /* 和左边的下拉框一样高，滑条才居中对齐 */

.kv-grid { display: flex; flex-direction: column; gap: 10px; }
.color-pick {
  flex: none; width: 36px; height: 30px; padding: 0; overflow: hidden;
  border: 1px solid var(--glass-border); border-radius: var(--control-radius); background: none; cursor: pointer;
}
.color-pick::-webkit-color-swatch-wrapper { padding: 0; }
.color-pick::-webkit-color-swatch { border: 0; border-radius: 0; }

.logo-list, .items { margin: 0 0 10px; padding: 0; list-style: none; }
.logo-item, .item { display: flex; align-items: center; gap: 12px; padding: 9px 0; border-radius: 0; background: none; }
.logo-item + .logo-item, .item + .item { border-top: 1px solid var(--line-soft); }
/* 棋盘格用来看出 LOGO 是不是透明底。 */
.logo-thumb {
  flex: none; width: 46px; height: 46px; object-fit: contain; border-radius: var(--control-radius);
  background: repeating-conic-gradient(var(--glass-border) 0% 25%, transparent 0% 50%) 50% / 12px 12px;
}
.logo-meta { flex: 1; min-width: 0; }
.logo-name { color: var(--fg); font-size: var(--font-control); overflow-wrap: anywhere; }
.logo-scene, .logo-warn { margin-top: 2px; color: var(--fg-dim); font-size: var(--font-caption); line-height: 1.6; }
.logo-warn { color: var(--warn); }
.logo-warn.up { margin: 8px 0 0; }
.logo-up, .add-row { display: flex; align-items: center; gap: 8px; }
.scene-in, .hex-in, .font-in { flex: 1; }
.txt { flex: 1; min-width: 0; color: var(--fg); font-size: var(--font-control); line-height: 1.6; word-break: break-word; }
.mini.add { flex: none; margin: 0; }
/* 没填内容时是灰的，填了才变成蓝色主按钮，和「记忆条目」一致。 */
.add-row .mini.add:disabled { opacity: 1; color: var(--fg-dim); background: var(--chip-bg); }
/* 上传是随手一步，不和「立即开启」「添加」抢主按钮。 */
.logo-up .mini.add { min-height: 36px; padding: 6px 16px; color: var(--fg); background: var(--chip-bg); font-size: var(--font-caption); }
.logo-up .mini.add:hover:not(:disabled) { color: var(--fg); background: var(--chip-hover); }

.ai-status { display: flex; align-items: center; gap: 8px; margin-top: 12px; color: var(--action-ink); font-size: var(--font-caption); line-height: 1.6; }
.ai-spin {
  flex: none; width: 14px; height: 14px; border-radius: 50%;
  border: 2px solid color-mix(in srgb, var(--accent) 30%, transparent); border-top-color: var(--accent);
  animation: spin .8s linear infinite;
}
@keyframes spin {
  to { transform: rotate(360deg); }
}
.ai-note {
  margin: 12px 0 0; padding: 9px 12px; border-radius: var(--control-radius); color: var(--fg);
  background: color-mix(in srgb, var(--primary-fill) 10%, transparent); font-size: var(--font-caption); line-height: 1.6;
}
.ai-btn {
  min-height: 34px; margin-top: 12px; padding: 6px 16px; border: 0; border-radius: 17px;
  color: var(--action-ink); background: var(--chip-bg); font-size: var(--font-caption); font-weight: 500; line-height: 1.5; cursor: pointer;
}
.ai-btn:hover:not(:disabled) { color: color-mix(in srgb, var(--action-ink) 80%, var(--fg)); background: var(--chip-hover); }
.ai-btn:disabled { opacity: .5; cursor: default; }

.reset {
  min-height: 32px; padding: 5px 14px; border: 0; border-radius: var(--button-radius); color: var(--danger);
  background: color-mix(in srgb, var(--danger) 9%, transparent); font-size: var(--font-caption); font-weight: 500; cursor: pointer;
}
.reset:hover:not(:disabled) { color: color-mix(in srgb, var(--danger) 82%, var(--fg)); background: color-mix(in srgb, var(--danger) 15%, transparent); }
.reset:disabled { opacity: .5; cursor: default; }
.confirm-q { flex: 1 1 200px; color: var(--fg); line-height: 1.6; }
/* 问过「确认重置」之后的那一下才真的清掉设定，用实心红。 */
.confirm-q ~ .mini.danger { order: 1; color: #fff; background: var(--danger-fill); }
.confirm-q ~ .mini.danger:hover:not(:disabled) { background: var(--danger-fill); filter: brightness(1.06); }
@media (hover: none) {
  .nudge-btn, .logo-up .mini.add, .ai-btn, .reset { min-height: 40px; }
  .color-pick { width: 44px; height: 40px; }
}
@media (max-width: 480px) {
  .logo-up { flex-wrap: wrap; }
  .logo-up .scene-in, .confirm-q { flex-basis: 100%; }
}
</style>
