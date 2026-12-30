<!-- PPT 格式（2026-10-22 用户）：「我的记忆」新增一个页签——两种风格（浅色 / 深色），各自上传一份 LOGO。
     生成 PPT 时按所选风格出稿，并用这一套的 LOGO；把对话里的文字资料（Word/txt/文本/Markdown）与公司/产品图片一起交给生成器。
     与「文档格式」分工：文档格式管 Word/Excel 版式；这里只选 PPT 皮肤与 LOGO。全部即时保存（同「我的记忆」手感，无保存按钮）。 -->
<script setup lang="ts">
import { ui } from '../i18n/ui';
import { computed, onMounted, ref } from 'vue';
import {
  getPptFormat,
  setPptFormat,
  resetPptFormat,
  uploadPptLogo,
  getBrandStyle,
  type PptFormat,
  type PptTheme,
} from '../api/memory';

// 默认值以《通用培训课件生成程序》为准：浅色科技 + 思源黑体 Light（没装时引擎自动退微软雅黑并说一句）。
const blank = (): PptFormat => ({ enabled: false, theme: 'light', light: {}, dark: {}, primary: '', fontZh: '思源黑体 Light', fontEn: '思源黑体 Light', company: '', presenter: '', date: '', footer: '', closingTitle: '', closingSubtitle: '', contact: '' });
const draft = ref<PptFormat>(blank());
const loading = ref(true);
const busy = ref(false);
const error = ref('');
const customized = ref(false);
const flash = ref('');
// 品牌风格里的默认 LOGO（2026-10-22 用户：PPT 页签也要像文档格式那样把默认 LOGO 显示出来）——
//   某一套没单独上传时，显示并沿用品牌风格里那张；上传了就用自己的。
const brandLogo = ref('');
const effectiveLogo = (t: PptTheme) => draft.value[t]?.logo?.url || brandLogo.value;
// —— 实时预览（2026-10-22·借鉴文档格式页签）：照当前设置画封面，换风格 / LOGO / 字体立刻变 ——
const previewLogo = computed(() => effectiveLogo(draft.value.theme));
const previewFont = computed(() => {
  const zh = draft.value.fontZh?.trim();
  const en = draft.value.fontEn?.trim();
  const parts = [zh ? `'${zh}'` : '', en ? `'${en}'` : ''].filter(Boolean);
  return parts.length ? [...parts, 'var(--ui-font)'].join(', ') : undefined;
});
let flashTimer: ReturnType<typeof setTimeout> | null = null;
function showFlash(msg: string) {
  flash.value = msg;
  if (flashTimer) clearTimeout(flashTimer);
  flashTimer = setTimeout(() => { flash.value = ''; }, 2200);
}

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const [r, b] = await Promise.all([getPptFormat(), getBrandStyle().catch(() => null)]);
    draft.value = r.format;
    customized.value = r.customized;
    brandLogo.value = b?.style?.logos?.[0]?.url || '';
  } catch (e) {
    error.value = (e as Error).message || ui('加载失败');
  }
  loading.value = false;
}
onMounted(load);

async function save(patch: Record<string, unknown>, msg?: string) {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    const r = await setPptFormat(patch as Partial<PptFormat>);
    draft.value = r.format;
    customized.value = true;
    if (msg) showFlash(msg);
  } catch (e) {
    error.value = (e as Error).message || ui('没保存上');
    await load();
  }
  busy.value = false;
}

const saveEnabled = () => save({ enabled: draft.value.enabled }, draft.value.enabled ? ui('PPT 格式已开启 ✓') : ui('PPT 格式已关闭'));
const saveTheme = (t: PptTheme) => { draft.value.theme = t; void save({ theme: t }, t === 'light' ? ui('默认用浅色风格') : ui('默认用深色风格')); };

// LOGO 上传：两套风格各一份，互不影响。
const logoBusy = ref<PptTheme | ''>('');
const inputs: Record<PptTheme, HTMLInputElement | null> = { light: null, dark: null };
function pickLogo(theme: PptTheme) { inputs[theme]?.click(); }
async function onLogoPicked(theme: PptTheme, e: Event) {
  const el = e.target as HTMLInputElement;
  const file = el.files && el.files[0];
  el.value = '';
  if (!file) return;
  if (!/^image\/(png|jpeg|jpg|webp)$/i.test(file.type)) { error.value = ui('LOGO 只支持 PNG / JPG / WebP'); return; }
  if (file.size > 8 * 1024 * 1024) { error.value = ui('LOGO 太大了（上限 8MB）'); return; }
  logoBusy.value = theme;
  error.value = '';
  try {
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result || ''));
      fr.onerror = () => reject(new Error(ui('读取图片失败')));
      fr.readAsDataURL(file);
    });
    const r = await uploadPptLogo(theme, dataUrl, file.name);
    draft.value = r.format;
    customized.value = true;
    showFlash(theme === 'light' ? ui('浅色 LOGO 已更新') : ui('深色 LOGO 已更新'));
  } catch (err) {
    error.value = (err as Error).message || ui('上传失败');
  }
  logoBusy.value = '';
}
async function removeLogo(theme: PptTheme) {
  if (logoBusy.value) return;
  await save({ [theme]: { logo: null } }, theme === 'light' ? ui('浅色 LOGO 已移除') : ui('深色 LOGO 已移除'));
}

async function resetAll() {
  if (busy.value) return;
  if (!window.confirm(ui('把 PPT 格式恢复成出厂（关闭、浅色、两份 LOGO 都清掉）？'))) return;
  busy.value = true;
  error.value = '';
  try {
    const r = await resetPptFormat();
    draft.value = r.format;
    customized.value = false;
    showFlash(ui('已恢复出厂'));
  } catch (e) {
    error.value = (e as Error).message || ui('重置失败');
  }
  busy.value = false;
}
</script>

<template>
  <div class="pf-editor">
    <div class="hint">
      给 PPT 定两套皮肤：<b>浅色</b>与<b>深色</b>，各自上传一份 LOGO。做课件时把对话里的文字资料（Word / txt / 文本 / Markdown）与公司、产品图片一起交给它，
      会按这套设置出稿；<b>没开启</b>时照旧（按内容自动挑深浅、用品牌风格里的 LOGO）。
      <span v-if="flash" class="flash">{{ flash }}</span>
    </div>
    <p v-if="error" class="err">{{ error }}</p>
    <div v-if="loading" class="empty">加载中…</div>
    <template v-else>
      <section class="card switch-card">
        <div class="sw-text">
          <div class="sw-title">启用 PPT 格式</div>
          <div class="sw-sub">开启后，生成 PPT 时用下面的风格与 LOGO；关掉＝完全按现有逻辑出稿</div>
        </div>
        <label class="toggle">
          <input type="checkbox" v-model="draft.enabled" :disabled="busy" @change="saveEnabled" />
          <span class="track"><span class="thumb"></span></span>
        </label>
      </section>

      <section class="card">
        <div class="sub">默认风格<span class="tag">做课件时先用它；你在对话里明确说「深色 / 浅色」时，那句话优先</span></div>
        <div class="themes">
          <button type="button" class="theme" :class="{ on: draft.theme === 'light' }" :disabled="busy" @click="saveTheme('light')">
            <span class="swatch light"><i></i><i></i><i></i></span>
            <b>浅色科技</b>
            <small>浅灰白底 · 细网格 · 白卡片</small>
          </button>
          <button type="button" class="theme" :class="{ on: draft.theme === 'dark' }" :disabled="busy" @click="saveTheme('dark')">
            <span class="swatch dark"><i></i><i></i><i></i></span>
            <b>深色高级</b>
            <small>深藏青底 · 冷光 · 细描边</small>
          </button>
        </div>
      </section>

      <!-- 实时预览（2026-10-22）：照当前设置画封面的样子，换风格 / LOGO / 字体立刻变 -->
      <section class="card">
        <div class="sub">实时预览<span class="tag">按当前设置画的封面示意；真实出稿以生成结果为准</span></div>
        <!-- 照参考程序的封面版式画的：左上 LOGO、左对齐大标题、副标题、右侧同心扫描环、细网格底 -->
        <div class="preview" :class="draft.theme">
          <span class="pv-grid"></span><span class="pv-rings"></span>
          <div class="pv-logo">
            <img v-if="previewLogo" :src="previewLogo" alt="LOGO" />
          </div>
          <div class="pv-title" :style="previewFont ? { fontFamily: previewFont } : undefined">产品与报价培训</div>
          <div class="pv-sub">三条产品线 · 报价前必问五项</div>
          <div v-if="draft.company" class="pv-company">{{ draft.company }}</div>
          <div v-if="draft.footer" class="pv-foot">{{ draft.footer }}</div>
        </div>
      </section>

      <section class="card" v-for="t in (['light', 'dark'] as PptTheme[])" :key="t">
        <div class="sub">
          {{ t === 'light' ? '浅色 LOGO' : '深色 LOGO' }}
          <span class="tag">{{ draft[t].logo?.url ? (t === 'light' ? '放在浅底上；用深色/彩色版本的 LOGO' : '放在深底上；用反白/亮色版本的 LOGO') : '还没单独上传：先用「品牌风格」里那张；上传后这一套用自己的' }}</span>
        </div>
        <div class="logo-row">
          <div class="logo-prev" :class="t">
            <img v-if="effectiveLogo(t)" :src="effectiveLogo(t)" alt="LOGO 预览" />
            <span v-else class="logo-empty">还没有上传</span>
          </div>
          <div class="logo-acts">
            <button type="button" class="btn" :disabled="busy || logoBusy === t" @click="pickLogo(t)">
              {{ logoBusy === t ? '上传中…' : (draft[t].logo?.url ? '换一张' : '上传 LOGO') }}
            </button>
            <button v-if="draft[t].logo?.url" type="button" class="btn ghost" :disabled="busy" @click="removeLogo(t)">移除</button>
            <span class="tip">PNG 透明底效果最好；≤8MB</span>
          </div>
          <input :ref="(el) => (inputs[t] = el as HTMLInputElement | null)" type="file" accept="image/png,image/jpeg,image/webp" hidden @change="(e) => onLogoPicked(t, e)" />
        </div>
      </section>

      <section class="card">
        <div class="sub">字体<span class="tag">默认照参考程序：思源黑体 Light（没装时自动退微软雅黑）</span></div>
        <div class="kv">
          <label class="kv-row"><span class="kv-label">中文字体</span>
            <input v-model="draft.fontZh" class="in" maxlength="60" placeholder="如 思源黑体 Light / 微软雅黑" :disabled="busy" @change="save({ fontZh: draft.fontZh })" />
          </label>
          <label class="kv-row"><span class="kv-label">西文字体</span>
            <input v-model="draft.fontEn" class="in" maxlength="60" placeholder="如 Calibri" :disabled="busy" @change="save({ fontEn: draft.fontEn })" />
          </label>
        </div>
      </section>

      <section class="card">
        <div class="sub">品牌主色<span class="tag">可留空：留空＝从 LOGO 取色（推荐）</span></div>
        <div class="kv">
          <label class="kv-row"><span class="kv-label">主色</span>
            <input v-model="draft.primary" class="in" maxlength="7" placeholder="如 E3262E（留空自动取色）" :disabled="busy" @change="save({ primary: draft.primary })" />
          </label>
        </div>
      </section>

      <section class="card">
        <div class="sub">封面与落款<span class="tag">照参考程序的设置区；留空＝不写这一项，由程序兜底</span></div>
        <div class="kv">
          <label class="kv-row"><span class="kv-label">公司</span>
            <input v-model="draft.company" class="in" maxlength="60" placeholder="如 无锡示例机器人有限公司" :disabled="busy" @change="save({ company: draft.company })" />
          </label>
          <label class="kv-row"><span class="kv-label">主讲 / 日期</span>
            <input v-model="draft.presenter" class="in" maxlength="40" placeholder="主讲人" :disabled="busy" @change="save({ presenter: draft.presenter })" />
            <input v-model="draft.date" class="in" maxlength="40" placeholder="如 2026 年 10 月" :disabled="busy" @change="save({ date: draft.date })" />
          </label>
          <label class="kv-row"><span class="kv-label">页脚</span>
            <input v-model="draft.footer" class="in" maxlength="60" placeholder="如 SHOWCASE ROBOT" :disabled="busy" @change="save({ footer: draft.footer })" />
          </label>
          <label class="kv-row"><span class="kv-label">结尾标题</span>
            <input v-model="draft.closingTitle" class="in" maxlength="60" placeholder="如 拿不准的，先问示例" :disabled="busy" @change="save({ closingTitle: draft.closingTitle })" />
          </label>
          <label class="kv-row"><span class="kv-label">结尾副标题</span>
            <input v-model="draft.closingSubtitle" class="in" maxlength="80" placeholder="一句话说明" :disabled="busy" @change="save({ closingSubtitle: draft.closingSubtitle })" />
          </label>
          <label class="kv-row"><span class="kv-label">联系人</span>
            <input v-model="draft.contact" class="in" maxlength="120" placeholder="如 对接销售：姓名 电话" :disabled="busy" @change="save({ contact: draft.contact })" />
          </label>
        </div>
      </section>
      <div class="foot">
        <button type="button" class="btn ghost" :disabled="busy" @click="resetAll">恢复出厂</button>
        <span class="foot-tip">{{ customized ? '已按你的设置出稿' : '还是出厂设置' }} · 作用面：生成 PPT 与导出 PPT</span>
      </div>
    </template>
  </div>
</template>

<style scoped src="./memory-format.css"></style>
<style scoped>
.pf-editor { display: flex; flex-direction: column; gap: 14px; }
.err { white-space: pre-wrap; }
.kv-label { white-space: nowrap; }

.themes { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
.theme {
  display: flex; flex-direction: column; align-items: flex-start; gap: 4px; padding: 0 0 6px; border: 0;
  border-radius: var(--control-radius); color: var(--fg); background: none; text-align: left; cursor: pointer;
}
.theme b { font-size: var(--font-control); font-weight: 500; }
.theme small { color: var(--fg-dim); font-size: var(--font-caption); line-height: 1.5; }
.theme:disabled { opacity: .6; }
.swatch { display: flex; align-items: center; gap: 4px; width: 100%; height: 46px; margin-bottom: 6px; padding: 8px; border-radius: 10px; }
.theme.on .swatch { outline: 2px solid var(--action-ink); outline-offset: 2px; }
.theme.on b { color: var(--action-ink); font-weight: 600; }
.swatch i { display: block; flex: 1; height: 100%; border-radius: 4px; }

/* 以下是幻灯片的样子，颜色照出稿的两套风格来，不跟界面主题走。 */
.swatch.light { background: #f4f7fc; border: 1px solid #d8e2f0; }
.swatch.dark { background: #101c2e; border: 1px solid #263a55; }
.swatch.light i { background: #fff; border: 1px solid #e2eaf5; }
.swatch.dark i { background: #16263c; border: 1px solid #2c4463; }
.preview { position: relative; aspect-ratio: 16 / 9; overflow: hidden; border-radius: 10px; box-shadow: 0 0 0 1px var(--line-soft); }
.preview.light { background: #F7F9FC; color: #0E1A2B; }
.preview.dark { background: #0C121F; color: #fff; }
.pv-grid { position: absolute; inset: 0; background-image: linear-gradient(rgba(46,111,183,.055) 1px,transparent 1px),linear-gradient(90deg,rgba(46,111,183,.055) 1px,transparent 1px); background-size: 26px 26px; }
.preview.dark .pv-grid { background-image: linear-gradient(rgba(255,255,255,.045) 1px,transparent 1px),linear-gradient(90deg,rgba(255,255,255,.045) 1px,transparent 1px); }
.pv-rings { position: absolute; inset: 0; pointer-events: none; background: repeating-radial-gradient(circle at 81% 50%,rgba(46,111,183,.22) 0 1px,transparent 1px 9%),radial-gradient(circle at 81% 50%,rgba(46,111,183,.16) 0%,rgba(46,111,183,.03) 45%,transparent 62%); mask-image: linear-gradient(90deg,transparent 28%,black 68%); }
.preview.dark .pv-rings { background: repeating-radial-gradient(circle at 81% 50%,rgba(120,170,255,.28) 0 1px,transparent 1px 9%),radial-gradient(circle at 81% 50%,rgba(40,90,180,.30) 0%,rgba(20,50,110,.12) 45%,transparent 62%); }
.pv-logo { position: absolute; left: 6%; top: 6%; height: 9%; display: flex; align-items: center; }
.pv-logo img { max-height: 100%; max-width: 180px; object-fit: contain; }
.pv-title { position: absolute; left: 6%; top: 38%; font-size: 23px; font-weight: 600; letter-spacing: .5px; line-height: 1.2; }
.pv-sub { position: absolute; left: 6%; top: 56%; font-size: 12px; opacity: .78; }
.pv-company { position: absolute; left: 6%; top: 66%; font-size: 12px; opacity: .72; }
.pv-foot { position: absolute; left: 6%; bottom: 5%; font-size: 12px; letter-spacing: 1px; opacity: .68; }

.logo-row { display: flex; align-items: center; gap: 16px; }
.logo-prev {
  display: flex; align-items: center; justify-content: center; flex: none; width: 150px; height: 76px;
  overflow: hidden; border-radius: 10px; box-shadow: 0 0 0 1px var(--line-soft);
}
.logo-prev.light { background: #f4f7fc; }
.logo-prev.dark { background: #101c2e; }
.logo-prev img { max-width: 100%; max-height: 100%; object-fit: contain; }
/* 底色固定，字色也要固定，换主题时才不会看不清。 */
.logo-empty { color: #5f6b7a; font-size: 12px; }
.logo-prev.dark .logo-empty { color: #8fa6c4; }
.logo-acts { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
.tip { flex: 1 0 100%; color: var(--fg-dim); font-size: var(--font-caption); }
@media (max-width: 480px) {
  .logo-row { flex-wrap: wrap; }
}
</style>
