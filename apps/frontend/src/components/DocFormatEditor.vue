<script setup lang="ts">
import { ui, uiLocale } from '../i18n/ui';
import { computed, onMounted, ref } from 'vue';
import {
  getDocFormat,
  setDocFormat,
  resetDocFormat,
  applyDocFormatPreset,
  uploadDocFormatBackground,
  uploadDocFormatCoverLogo,
  getBrandStyle,
  setBrandStyle,
  replaceBrandLogo,
  type DocFormat,
  type BrandLogo,
} from '../api/memory';
import { createDocWriteScheduler } from '../utils/docWriteScheduler';

const blank = (): DocFormat => ({
  enabled: false,
  // 出厂值＝那份品牌模板的实测值（Normal 11pt/段后 8pt/1.3 倍；标题 21.5/17/14、近黑；页边距 1.27cm）
  fontZh: '思源黑体 Light',
  fontEn: 'Calibri',
  sizeBody: 11,
  sizeH1: 21.5,
  sizeH2: 17,
  sizeH3: 14,
  lineSpacing: 1.3,
  spaceAfter: 8,
  firstLineIndent: 0,
  noItalic: true,
  toc: { enabled: true, levels: 2, title: '目录', autoPages: true },
  page: { top: 1.27, bottom: 1.27, left: 1.27, right: 1.27 },
  header: { text: '', align: 'left' },
  footer: { text: '', pageNumber: true },
  background: { enabled: false, color: '', image: null },
  cover: { enabled: true, subtitle: '', date: true, company: '', image: { url: '/api/memory/doc-format/default-cover' } },
  writing: { style: '' },
  headings: { h1: '#1A1A1A', h2: '#1A1A1A', h3: '#1A1A1A' },
});

const draft = ref<DocFormat>(blank());
const loading = ref(true);
const docWriteBusy = ref(false);
const docWrites = createDocWriteScheduler((busy) => { docWriteBusy.value = busy; });
const error = ref('');
const customized = ref(false);
const flash = ref('');
let flashTimer: ReturnType<typeof setTimeout> | null = null;

function showFlash(msg: string) {
  flash.value = msg;
  if (flashTimer) clearTimeout(flashTimer);
  flashTimer = setTimeout(() => { flash.value = ''; }, 2200);
}

async function load(generation?: number, preserveError = false) {
  if (generation !== undefined && !docWrites.isCurrent(generation)) return;
  const saveError = preserveError ? error.value : '';
  loading.value = true;
  if (!preserveError) error.value = '';
  try {
    const r = await getDocFormat();
    if (generation !== undefined && !docWrites.isCurrent(generation)) return;
    draft.value = r.format;
    customized.value = r.customized;
  } catch (e) {
    if (generation === undefined || docWrites.isCurrent(generation)) {
      const loadError = (e as Error).message || ui('加载失败');
      error.value = saveError ? ui('{0}；回读失败：{1}', [saveError, loadError]) : loadError;
    }
  } finally {
    loading.value = false;
  }
}
// —— 页眉 LOGO（与「品牌风格」共用同一份数据：这里改＝品牌风格里也改）——
const brandLogos = ref<BrandLogo[]>([]);
const logoInput = ref<HTMLInputElement | null>(null);
const logoBusy = ref(false);
async function loadLogos() {
  try {
    const r = await getBrandStyle();
    brandLogos.value = r.style.logos || [];
  } catch {
    brandLogos.value = [];
  }
}
function pickLogo() { logoInput.value?.click(); }
async function onLogoPicked(e: Event) {
  const el = e.target as HTMLInputElement;
  const file = el.files && el.files[0];
  el.value = '';
  if (!file) return;
  if (!/^image\/(png|jpeg|jpg)$/i.test(file.type)) { error.value = ui('LOGO 只支持 PNG / JPG'); return; }
  logoBusy.value = true;
  error.value = '';
  try {
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result || ''));
      fr.onerror = () => reject(new Error(ui('读取图片失败')));
      fr.readAsDataURL(file);
    });
    const r = await replaceBrandLogo(dataUrl, file.name);
    brandLogos.value = r.style.logos || [];
    showFlash(ui('LOGO 已更新'));
  } catch (err) {
    error.value = (err as Error).message || ui('上传失败');
  }
  logoBusy.value = false;
}
async function removeLogo(i: number) {
  if (logoBusy.value) return;
  logoBusy.value = true;
  try {
    const next = brandLogos.value.filter((_, j) => j !== i);
    const r = await setBrandStyle({ logos: next });
    brandLogos.value = r.style.logos || [];
    showFlash(ui('LOGO 已移除'));
  } catch (err) {
    error.value = (err as Error).message || ui('移除失败');
  }
  logoBusy.value = false;
}

// —— 封面 LOGO：独立上传；移除后跟随页眉 LOGO ——
const coverLogoInput = ref<HTMLInputElement | null>(null);
const coverLogoUrl = computed(() => draft.value.cover.image?.url || brandLogos.value[0]?.url || '');
function pickCoverLogo() {
  if (docWriteBusy.value) return;
  coverLogoInput.value?.click();
}
async function onCoverLogoPicked(e: Event) {
  const el = e.target as HTMLInputElement;
  const file = el.files && el.files[0];
  el.value = '';
  if (!file || docWriteBusy.value) return;
  if (!/^image\/(png|jpeg|jpg)$/i.test(file.type)) { error.value = ui('封面 LOGO 只支持 PNG / JPG'); return; }
  if (file.size > 16 * 1024 * 1024) { error.value = ui('封面 LOGO 太大了（上限 16MB）'); return; }
  await scheduleDocWrite(
    async () => {
      const dataUrl = await readDocImage(file);
      const r = await uploadDocFormatCoverLogo(dataUrl, file.name);
      return r;
    },
    (r) => {
      draft.value = r.format;
      customized.value = true;
      showFlash(ui('封面 LOGO 已更新'));
    },
    (err) => { error.value = (err as Error).message || ui('上传失败'); },
  );
}
async function removeCoverLogo() {
  if (docWriteBusy.value) return;
  await save({ cover: { ...draft.value.cover, image: null } }, ui('封面 LOGO 已移除，现跟随页眉 LOGO'));
}

// 切换样张和重试图片只改变本地预览，不写入当前角色的配置。
const today = computed(() => new Date().toLocaleDateString(uiLocale.value, { year: 'numeric', month: '2-digit', day: '2-digit' }));
const previewBody = ref(false);
const hideBackground = ref(false);
const showBackground = computed(() => draft.value.background.enabled && !hideBackground.value);
const showCover = computed(() => draft.value.cover.enabled && !previewBody.value);
const failedImages = ref(new Set<string>());
const previewImages = computed(() => [
  { name: '页眉 LOGO', url: brandLogos.value[0]?.url },
  { name: '封面 LOGO', url: coverLogoUrl.value },
  { name: '背景图', url: draft.value.background.image?.url },
].filter(item => item.url && failedImages.value.has(item.url)).map(item => ui(item.name)));
function imageError(event: Event) {
  const url = (event.target as HTMLImageElement).getAttribute('src');
  if (url) failedImages.value.add(url);
}
const pageStyle = computed(() => {
  const { background, page } = draft.value;
  const pct = (cm: number) => 'min(' + (cm * 100 / 21) + '%, ' + (cm * 348 / 21) + 'px)';
  return {
    backgroundColor: showBackground.value ? background.color : '',
    padding: [page.top, page.right, page.bottom, page.left].map(pct).join(' '),
  };
});
const bodyStyle = computed(() => ({
  fontSize: Math.max(13, draft.value.sizeBody * 4 / 3) + 'px',
  textIndent: draft.value.firstLineIndent + 'em',
  marginBottom: draft.value.spaceAfter + 'pt',
}));

onMounted(() => {
  void load();
  void loadLogos();
});

async function scheduleDocWrite<T>(
  run: () => Promise<T>,
  onSuccess: (result: T) => void,
  onError: (error: unknown, generation: number) => void | Promise<void>,
): Promise<void> {
  if (docWriteBusy.value) return;
  await docWrites.enqueue({
    run: async () => {
      error.value = '';
      return run();
    },
    onSuccess,
    onError,
  });
}

function readDocImage(file: File): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result || ''));
    fr.onerror = () => reject(new Error(ui('读取图片失败')));
    fr.readAsDataURL(file);
  });
}

/** 串行即时保存一个补丁：成功后用服务端归一值校准，失败如实报错并拉回服务端真相。 */
async function save(patch: Partial<DocFormat>, msg = ui('已保存')) {
  if (docWriteBusy.value) return;
  await scheduleDocWrite(
    () => setDocFormat(patch),
    (r) => {
      draft.value = r.format;
      customized.value = true;
      showFlash(msg);
    },
    async (e, generation) => {
      error.value = (e as Error).message || ui('没保存上');
      await load(generation, true);
    },
  );
}

const saveEnabled = () => save({ enabled: draft.value.enabled }, draft.value.enabled ? ui('文档格式已开启 ✓') : ui('文档格式已关闭'));
const saveScalar = (k: 'fontZh' | 'fontEn' | 'sizeBody' | 'sizeH1' | 'sizeH2' | 'sizeH3' | 'lineSpacing' | 'spaceAfter' | 'firstLineIndent' | 'noItalic') => {
  save({ [k]: draft.value[k] } as Partial<DocFormat>);
};
const saveToc = (k: 'enabled' | 'levels' | 'title' | 'autoPages') => save({ toc: { ...draft.value.toc, [k]: draft.value.toc[k] } });
const savePage = (k: 'top' | 'bottom' | 'left' | 'right') => save({ page: { ...draft.value.page, [k]: draft.value.page[k] } });
const saveHeader = (k: 'text' | 'align') => save({ header: { ...draft.value.header, [k]: draft.value.header[k] } });
const saveFooter = (k: 'text' | 'pageNumber') => save({ footer: { ...draft.value.footer, [k]: draft.value.footer[k] } });
const saveBg = (k: 'enabled' | 'color') => save({ background: { ...draft.value.background, [k]: draft.value.background[k] } });
const saveCover = (k: 'enabled' | 'subtitle' | 'date' | 'company') => save({ cover: { ...draft.value.cover, [k]: draft.value.cover[k] } });
const saveWriting = () => save({ writing: { style: draft.value.writing.style } });
const saveHeading = (k: 'h1' | 'h2' | 'h3') => save({ headings: { ...draft.value.headings, [k]: draft.value.headings[k] } });

/** 写作风格预设（点一下填进输入框，仍可手改）。 */
const WRITING_PRESETS = ['正式严谨，用公文口吻', '简洁直接，少形容词', '商务专业，面向客户', '亲和口语，像当面汇报'];

// —— 背景图上传（PNG/JPG）：读成 dataURL → 后端落媒体目录 → 回填同源引用 ——
const fileInput = ref<HTMLInputElement | null>(null);
function pickBg() {
  if (docWriteBusy.value) return;
  fileInput.value?.click();
}
async function onBgPicked(e: Event) {
  const el = e.target as HTMLInputElement;
  const file = el.files && el.files[0];
  el.value = '';
  if (!file || docWriteBusy.value) return;
  if (!/^image\/(png|jpeg|jpg)$/i.test(file.type)) { error.value = ui('背景图只支持 PNG / JPG'); return; }
  if (file.size > 16 * 1024 * 1024) { error.value = ui('背景图太大了（上限 16MB）'); return; }
  await scheduleDocWrite(
    async () => {
      const dataUrl = await readDocImage(file);
      const r = await uploadDocFormatBackground(dataUrl, file.name);
      return r;
    },
    (r) => {
      draft.value = r.format;
      customized.value = true;
      showFlash(ui('背景图已上传'));
    },
    (err) => { error.value = (err as Error).message || ui('上传失败'); },
  );
}
async function removeBg() {
  if (docWriteBusy.value) return;
  await save({ background: { ...draft.value.background, image: null } }, ui('背景图已移除'));
}

async function useStandard() {
  if (docWriteBusy.value) return;
  await scheduleDocWrite(
    () => applyDocFormatPreset(),
    (r) => {
      draft.value = r.format;
      customized.value = true;
      showFlash(ui('已套用标准版式（思源黑体 Light · 不倾斜 · 目录到二级）'));
    },
    (e) => { error.value = (e as Error).message || ui('套用失败'); },
  );
}

async function resetAll() {
  if (docWriteBusy.value) return;
  await scheduleDocWrite(
    () => resetDocFormat(),
    (r) => {
      draft.value = r.format;
      customized.value = false;
      showFlash(ui('已恢复出厂版式'));
    },
    (e) => { error.value = (e as Error).message || ui('重置失败'); },
  );
}
</script>

<template>
  <div class="df-editor">
    <div v-if="flash" role="status" class="flash">{{ flash }}</div>
    <p v-if="error" class="err">{{ error }}</p>

    <div v-if="loading" class="empty">加载中…</div>
    <template v-else>
      <section class="card switch-card">
        <div class="sw-text">
          <div class="sw-title">启用文档格式</div>
          <div class="sw-sub">
            当前角色{{ draft.enabled ? '使用下方版式生成和导出 Word。' : '使用默认版式，开启后使用下方设置。' }}
          </div>
        </div>
        <label class="toggle">
          <input type="checkbox" aria-label="启用文档格式" v-model="draft.enabled" :disabled="docWriteBusy" @change="saveEnabled" />
          <span class="track"><span class="thumb"></span></span>
        </label>
      </section>
      <div class="df-groups">
        <details class="df-group">
          <summary><strong>文字排版</strong><span>正文 {{ draft.sizeBody }}pt · {{ draft.lineSpacing }} 倍行距</span></summary>
          <section class="df-fields">
            <div class="sub">字体<span class="tag">品牌风格里配了字体时，品牌优先</span></div>
            <div class="kv">
              <label class="kv-row"><span class="kv-label">中文字体</span>
                <input v-model="draft.fontZh" class="in" maxlength="60" placeholder="如 微软雅黑 Light / 思源黑体 Light" :disabled="docWriteBusy" @change="saveScalar('fontZh')" />
              </label>
              <label class="kv-row"><span class="kv-label">西文字体</span>
                <input v-model="draft.fontEn" class="in" maxlength="60" placeholder="如 Calibri（模板里的西文字体）" :disabled="docWriteBusy" @change="saveScalar('fontEn')" />
              </label>
            </div>
          </section>
          <section class="df-fields">
            <div class="sub">字号<span class="tag">单位 pt</span></div>
            <div class="grid4">
              <label class="kv-row"><span class="kv-label">正文</span><input v-model.number="draft.sizeBody" class="in" type="number" min="7" max="16" step="0.5" :disabled="docWriteBusy" @change="saveScalar('sizeBody')" /></label>
              <label class="kv-row"><span class="kv-label">一级标题</span><input v-model.number="draft.sizeH1" class="in" type="number" min="12" max="36" step="1" :disabled="docWriteBusy" @change="saveScalar('sizeH1')" /></label>
              <label class="kv-row"><span class="kv-label">二级标题</span><input v-model.number="draft.sizeH2" class="in" type="number" min="10" max="30" step="1" :disabled="docWriteBusy" @change="saveScalar('sizeH2')" /></label>
              <label class="kv-row"><span class="kv-label">三级标题</span><input v-model.number="draft.sizeH3" class="in" type="number" min="9" max="24" step="1" :disabled="docWriteBusy" @change="saveScalar('sizeH3')" /></label>
            </div>
          </section>
          <section class="df-fields">
            <div class="sub">段落</div>
            <div class="grid4">
              <label class="kv-row"><span class="kv-label">行距（倍）</span><input v-model.number="draft.lineSpacing" class="in" type="number" min="1" max="3" step="0.05" :disabled="docWriteBusy" @change="saveScalar('lineSpacing')" /></label>
              <label class="kv-row"><span class="kv-label">段后（pt）</span><input v-model.number="draft.spaceAfter" class="in" type="number" min="0" max="24" step="0.5" :disabled="docWriteBusy" @change="saveScalar('spaceAfter')" /></label>
              <label class="kv-row"><span class="kv-label">首行缩进（字符）</span><input v-model.number="draft.firstLineIndent" class="in" type="number" min="0" max="4" step="0.5" :disabled="docWriteBusy" @change="saveScalar('firstLineIndent')" /></label>
            </div>
          </section>
          <section class="df-fields">
            <div class="sub">标题颜色<span class="tag">Word 文字独立配色，不跟随品牌风格</span></div>
            <div class="grid4">
              <label class="kv-row"><span class="kv-label">一级标题</span><input v-model="draft.headings.h1" class="in" type="color" :disabled="docWriteBusy" @change="saveHeading('h1')" /></label>
              <label class="kv-row"><span class="kv-label">二级标题</span><input v-model="draft.headings.h2" class="in" type="color" :disabled="docWriteBusy" @change="saveHeading('h2')" /></label>
              <label class="kv-row"><span class="kv-label">三级标题</span><input v-model="draft.headings.h3" class="in" type="color" :disabled="docWriteBusy" @change="saveHeading('h3')" /></label>
            </div>
          </section>
          <section class="df-fields">
            <div class="sub">其他</div>
            <div class="sw-line">
              <span>禁用斜体<span class="tag inline">Word 和 Excel 均使用正体，自动去除 Markdown 斜体标记</span></span>
              <label class="toggle sm">
                <input type="checkbox" aria-label="禁用斜体" v-model="draft.noItalic" :disabled="docWriteBusy" @change="saveScalar('noItalic')" />
                <span class="track"><span class="thumb"></span></span>
              </label>
            </div>
          </section>
        </details>
        <details class="df-group">
          <summary><strong>页面与目录</strong><span>{{ draft.toc.enabled ? draft.toc.levels + " 级目录" : "无目录" }} · {{ draft.footer.pageNumber ? "显示页码" : "无页码" }}</span></summary>
          <section class="df-fields">
            <div class="sub">目录</div>
            <div class="sw-line">
              <span>生成目录</span>
              <label class="toggle sm">
                <input type="checkbox" aria-label="生成目录" v-model="draft.toc.enabled" :disabled="docWriteBusy" @change="saveToc('enabled')" />
                <span class="track"><span class="thumb"></span></span>
              </label>
            </div>
            <div class="grid4">
              <label class="kv-row"><span class="kv-label">收录到第几级</span>
                <select v-model.number="draft.toc.levels" class="in" :disabled="docWriteBusy || !draft.toc.enabled" @change="saveToc('levels')">
                  <option :value="1">只收一级</option>
                  <option :value="2">一级 + 二级</option>
                  <option :value="3">一级 + 二级 + 三级</option>
                </select>
              </label>
              <label class="kv-row"><span class="kv-label">目录标题</span>
                <input v-model="draft.toc.title" class="in" maxlength="20" :disabled="docWriteBusy || !draft.toc.enabled" @change="saveToc('title')" />
              </label>
            </div>
            <div class="sw-line mt">
              <span>自动补页码
                <span class="tag inline">按实际分页填写目录页码，同时检查空白页和孤行。生成文档会多花一些时间。</span>
              </span>
              <label class="toggle sm">
                <input type="checkbox" aria-label="自动补页码" v-model="draft.toc.autoPages" :disabled="docWriteBusy || !draft.toc.enabled" @change="saveToc('autoPages')" />
                <span class="track"><span class="thumb"></span></span>
              </label>
            </div>
          </section>
          <section class="df-fields">
            <div class="sub">页边距<span class="tag">单位 cm</span></div>
            <div class="grid4">
              <label class="kv-row"><span class="kv-label">上</span><input v-model.number="draft.page.top" class="in" type="number" min="0.5" max="6" step="0.1" :disabled="docWriteBusy" @change="savePage('top')" /></label>
              <label class="kv-row"><span class="kv-label">下</span><input v-model.number="draft.page.bottom" class="in" type="number" min="0.5" max="6" step="0.1" :disabled="docWriteBusy" @change="savePage('bottom')" /></label>
              <label class="kv-row"><span class="kv-label">左</span><input v-model.number="draft.page.left" class="in" type="number" min="0.5" max="6" step="0.1" :disabled="docWriteBusy" @change="savePage('left')" /></label>
              <label class="kv-row"><span class="kv-label">右</span><input v-model.number="draft.page.right" class="in" type="number" min="0.5" max="6" step="0.1" :disabled="docWriteBusy" @change="savePage('right')" /></label>
            </div>
          </section>
          <section class="df-fields">
            <div class="sub">页眉与页脚<span class="tag">页眉 LOGO 仍由品牌风格提供</span></div>
            <div class="kv">
              <label class="kv-row"><span class="kv-label">页眉文字</span>
                <input v-model="draft.header.text" class="in" maxlength="60" placeholder="如 产品手册 · 内部资料（留空＝只有 LOGO）" :disabled="docWriteBusy" @change="saveHeader('text')" />
              </label>
              <label class="kv-row"><span class="kv-label">页眉位置</span>
                <select v-model="draft.header.align" class="in" :disabled="docWriteBusy" @change="saveHeader('align')">
                  <option value="left">靠左</option><option value="center">居中</option><option value="right">靠右（有 LOGO 时自动靠右）</option>
                </select>
              </label>
              <label class="kv-row"><span class="kv-label">页脚文字</span>
                <input v-model="draft.footer.text" class="in" maxlength="60" placeholder="如 内部资料 · 请勿外传" :disabled="docWriteBusy" @change="saveFooter('text')" />
              </label>
            </div>
            <div class="sw-line mt">
              <span>显示页码<span class="tag inline">页脚居中「第 X 页」，Word 自动更新</span></span>
              <label class="toggle sm">
                <input type="checkbox" aria-label="显示页码" v-model="draft.footer.pageNumber" :disabled="docWriteBusy" @change="saveFooter('pageNumber')" />
                <span class="track"><span class="thumb"></span></span>
              </label>
            </div>
          </section>
          <section class="df-fields">
            <div class="sub">页眉 LOGO<span class="tag">更改后会同步到品牌风格</span></div>
            <div class="bg-up">
              <img v-if="brandLogos[0] && !failedImages.has(brandLogos[0].url)" :src="brandLogos[0].url" @error="imageError" class="bg-thumb logo-thumb" alt="LOGO" />
              <span v-else-if="brandLogos[0]" class="tag">页眉 LOGO 加载失败</span>
              <div v-else class="empty sm">还没有 LOGO（建议 PNG、透明底）</div>
              <button class="mini add" :disabled="docWriteBusy || logoBusy" @click="pickLogo">{{ brandLogos.length ? '更换 LOGO' : '上传 LOGO' }}</button>
              <button v-if="brandLogos.length" class="mini" :disabled="docWriteBusy || logoBusy" @click="removeLogo(0)">移除</button>
            </div>
            <input ref="logoInput" type="file" accept="image/png,image/jpeg" class="file-hidden" @change="onLogoPicked" />
          </section>
        </details>
        <details class="df-group">
          <summary><strong>封面与背景</strong><span>{{ draft.cover.enabled ? "有封面" : "无封面" }} · {{ draft.background.enabled ? "已启用背景" : "无背景" }}</span></summary>
          <section class="df-fields">
            <div class="sub">封面页<span class="tag">标题居中，可加副标题、落款和日期</span></div>
            <div class="sw-line">
              <span>生成封面页<span class="tag inline">目录从第二页开始</span></span>
              <label class="toggle sm">
                <input type="checkbox" aria-label="生成封面页" v-model="draft.cover.enabled" :disabled="docWriteBusy" @change="saveCover('enabled')" />
                <span class="track"><span class="thumb"></span></span>
              </label>
            </div>
            <div class="kv">
              <label class="kv-row"><span class="kv-label">副标题</span>
                <input v-model="draft.cover.subtitle" class="in" maxlength="80" placeholder="如 客户接待手册 / 版本：V2.0" :disabled="docWriteBusy || !draft.cover.enabled" @change="saveCover('subtitle')" />
              </label>
              <label class="kv-row"><span class="kv-label">落款</span>
                <input v-model="draft.cover.company" class="in" maxlength="60" placeholder="填写单位名称，留空则不显示" :disabled="docWriteBusy || !draft.cover.enabled" @change="saveCover('company')" />
              </label>
            </div>
            <div class="sw-line mt">
              <span>显示日期</span>
              <label class="toggle sm">
                <input type="checkbox" aria-label="显示日期" v-model="draft.cover.date" :disabled="docWriteBusy || !draft.cover.enabled" @change="saveCover('date')" />
                <span class="track"><span class="thumb"></span></span>
              </label>
            </div>
          </section>
          <section class="df-fields">
            <div class="sub">封面 LOGO<span class="tag">移除后使用页眉 LOGO</span></div>
            <div class="bg-up">
              <img v-if="coverLogoUrl && !failedImages.has(coverLogoUrl)" :src="coverLogoUrl" @error="imageError" class="bg-thumb logo-thumb" alt="封面 LOGO" />
              <span v-else-if="coverLogoUrl" class="tag">封面 LOGO 加载失败</span>
              <div v-else class="empty sm">还没有封面 LOGO（未设置时跟随页眉 LOGO）</div>
              <span v-if="!draft.cover.image?.url && brandLogos[0]" class="scope">当前跟随页眉 LOGO</span>
              <button class="mini add" :disabled="docWriteBusy" @click="pickCoverLogo">{{ draft.cover.image?.url ? '更换 LOGO' : '上传 LOGO' }}</button>
              <button v-if="draft.cover.image?.url" class="mini" :disabled="docWriteBusy" @click="removeCoverLogo">移除</button>
            </div>
            <input ref="coverLogoInput" type="file" accept="image/png,image/jpeg" class="file-hidden" @change="onCoverLogoPicked" />
          </section>
          <section class="df-fields">
            <div class="sub">整页背景<span class="tag">可以同时设置底色和背景图，图片铺满每页</span></div>
            <div class="sw-line">
              <span>启用背景</span>
              <label class="toggle sm">
                <input type="checkbox" aria-label="启用背景" v-model="draft.background.enabled" :disabled="docWriteBusy" @change="saveBg('enabled')" />
                <span class="track"><span class="thumb"></span></span>
              </label>
            </div>
            <div class="kv">
              <label class="kv-row"><span class="kv-label">背景颜色</span>
                <input v-model="draft.background.color" class="in" maxlength="7" placeholder="#F2F6FC（留空＝不设纯色）" :disabled="docWriteBusy" @change="saveBg('color')" />
              </label>
            </div>
            <div class="bg-up">
              <img v-if="draft.background.image?.url && !failedImages.has(draft.background.image.url)" :src="draft.background.image.url" @error="imageError" class="bg-thumb" alt="背景图" />
              <span v-else-if="draft.background.image?.url" class="tag">背景图加载失败</span>
              <div v-else class="empty sm">还没有背景图（PNG / JPG，≤16MB）</div>
              <button class="mini add" :disabled="docWriteBusy" @click="pickBg">{{ draft.background.image ? '更换背景图' : '上传背景图' }}</button>
              <button v-if="draft.background.image" class="mini" :disabled="docWriteBusy" @click="removeBg">移除</button>
            </div>
            <input ref="fileInput" type="file" accept="image/png,image/jpeg" class="file-hidden" @change="onBgPicked" />
          </section>
        </details>
        <details class="df-group">
          <summary><strong>写作风格</strong><span>{{ draft.writing.style.trim() ? "已设置" : "未设置" }} · 独立生效</span></summary>
          <section class="df-fields">
            <div class="sub">写作要求<span class="tag">单独生效，只影响表达方式，保留原文事实和数据。</span></div>
            <div class="chips">
              <button v-for="w in WRITING_PRESETS" :key="w" class="chip-btn" :class="{ on: draft.writing.style === w }" :disabled="docWriteBusy" @click="draft.writing.style = w; saveWriting()">{{ $ui(w) }}</button>
            </div>
            <textarea
              v-model="draft.writing.style"
              class="in full ta" aria-label="写作要求"
              rows="6"
              maxlength="4000"
              placeholder="填写写作要求，留空则不额外限制"
              :disabled="docWriteBusy"
              @change="saveWriting"
            ></textarea>
            <div class="ta-count">{{ draft.writing.style.length }} 字</div>
          </section>
        </details>
      </div>
      <section class="df-sample">
        <div class="dp-bar">
          <strong>版式预览</strong>
          <label v-if="draft.background.enabled && (draft.background.image?.url || draft.background.color)" class="dp-hide">
            <input type="checkbox" v-model="hideBackground" />隐藏背景
          </label>
          <div v-if="draft.cover.enabled" class="dp-views" role="group" aria-label="预览页面">
            <button type="button" :aria-pressed="showCover" @click="previewBody = false">封面</button>
            <button type="button" :aria-pressed="!showCover" @click="previewBody = true">正文</button>
          </div>
        </div>
        <div v-if="previewImages.length" class="dp-retry" role="status">
          <span>{{ previewImages.join('、') }}加载失败</span>
          <button class="mini" type="button" @click="failedImages.clear()">重新加载</button>
        </div>
        <div class="doc-preview">
          <div class="dp-page" :style="pageStyle">
            <img v-if="showBackground && draft.background.image?.url && !failedImages.has(draft.background.image.url)"
              class="dp-bg" alt="" :src="draft.background.image.url" @error="imageError" />
            <div v-if="brandLogos[0] || draft.header.text" class="dp-header">
              <img v-if="brandLogos[0] && !failedImages.has(brandLogos[0].url)" :src="brandLogos[0].url" @error="imageError" class="dp-logo" alt="页眉 LOGO" />
              <span v-if="draft.header.text" :style="{ textAlign: brandLogos[0] ? 'right' : draft.header.align }">{{ draft.header.text }}</span>
            </div>
            <div v-if="showCover" class="dp-cover">
              <div class="dp-cover-title" :style="{ color: draft.headings.h1 }">机器人使用手册</div>
              <div v-if="draft.cover.subtitle">{{ draft.cover.subtitle }}</div>
              <img v-if="coverLogoUrl && !failedImages.has(coverLogoUrl)" :src="coverLogoUrl" @error="imageError" class="dp-cover-glyph" alt="封面 LOGO" />
              <div class="dp-cover-foot">
                <div v-if="draft.cover.company">{{ draft.cover.company }}</div>
                <div v-if="draft.cover.date">{{ today }}</div>
              </div>
            </div>
            <template v-else>
              <div class="dp-content" :style="{ lineHeight: draft.lineSpacing }">
                <div class="dp-heading" :style="{ color: draft.headings.h1, fontSize: draft.sizeH1 + 'pt' }">一、首次使用</div>
                <div :style="bodyStyle">打开控制台，在设备列表中选择要连接的机器人。</div>
                <div class="dp-heading" :style="{ color: draft.headings.h2, fontSize: draft.sizeH2 + 'pt' }">1.1 设备信息</div>
                <div :style="bodyStyle">核对设备名称和编号。</div>
                <div class="dp-heading" :style="{ color: draft.headings.h3, fontSize: draft.sizeH3 + 'pt' }">连接状态</div>
                <div :style="bodyStyle">连接成功后，列表会显示“在线”。</div>
              </div>
              <div v-if="draft.footer.text || draft.footer.pageNumber" class="dp-footer">
                <div v-if="draft.footer.text">{{ draft.footer.text }}</div>
                <div v-if="draft.footer.pageNumber">第 1 页</div>
              </div>
            </template>
          </div>
        </div>
        <p class="scope">样张使用界面字体。实际字体和分页请以导出的 Word 文档为准。</p>
      </section>
      <section class="card actions">
        <div class="act-text">
          <div class="act-title">标准版式</div>
          <div class="act-sub">思源黑体 Light 和 Calibri，正文 11pt，行距 1.3 倍，页边距 1.27cm。标题 21.5、17、14pt，目录收录到二级，全文使用正体。</div>
        </div>
        <div class="act-btns">
          <button class="mini add" :disabled="docWriteBusy" @click="useStandard">套用标准版式</button>
          <button class="mini" :disabled="docWriteBusy || !customized" @click="resetAll">恢复默认版式</button>
        </div>
      </section>

      <p class="scope">版式用于生成和导出 Word。Excel 使用相同字体，PDF 和 PPT 保留各自的版式。</p>
    </template>
  </div>
</template>

<style scoped src="./memory-format.css"></style>
<style scoped>
.df-editor { display: flex; flex-direction: column; gap: 14px; container-type: inline-size; color: var(--fg); font-size: var(--font-control); }
.flash {
  align-self: flex-start; margin: 0; padding: 4px 12px; border-radius: 999px;
  background: color-mix(in srgb, var(--primary-fill) 12%, transparent); font-size: var(--font-caption);
}
.kv-label { flex-basis: 8.2em; } /* 放得下「首行缩进（字符）」 */
.grid4 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px 18px; }
.sw-line { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 12px; }
.sw-line.mt { margin-top: 14px; }
.tag.inline { margin-left: 8px; }
.in[type='color'] {
  height: 36px; padding: 3px; border: 1px solid var(--glass-border); border-radius: var(--control-radius);
  background: var(--input-bg); cursor: pointer;
}
.in[type='color']::-webkit-color-swatch-wrapper { padding: 0; }
.in[type='color']::-webkit-color-swatch { border: 0; border-radius: 5px; }
.in.ta { resize: vertical; min-height: 110px; max-height: 320px; }
.ta-count { margin-top: 4px; color: var(--fg-dim); font-size: var(--font-caption); text-align: right; }
.scope { margin: 0; color: var(--fg-dim); font-size: var(--font-caption); line-height: 1.65; }
.bg-up { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-top: 10px; }
.bg-thumb { width: 96px; height: 60px; object-fit: cover; border: 1px solid var(--line-soft); border-radius: var(--control-radius); }
/* 深色 LOGO 放在深色界面上会看不见，垫一层白底。 */
.logo-thumb { padding: 4px; object-fit: contain; background: #fff; }
.mini.add { margin: 0; }
/* 上传、更换是随手一步，这一页的主按钮只留给「套用标准版式」。 */
.bg-up .mini.add { min-height: 32px; padding: 5px 14px; color: var(--fg); background: var(--chip-bg); font-size: var(--font-caption); }
.bg-up .mini.add:hover:not(:disabled) { color: var(--fg); background: var(--chip-hover); }
.chips { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 12px; }
.chip-btn {
  min-height: 30px; padding: 4px 13px; border: 0; border-radius: 15px; color: var(--fg); background: var(--chip-bg);
  font-size: var(--font-caption); line-height: 1.5; text-align: left; cursor: pointer;
}
.chip-btn:hover:not(:disabled) { background: var(--chip-hover); }
.chip-btn.on { color: var(--action-ink); background: color-mix(in srgb, var(--primary-fill) 12%, transparent); font-weight: 600; }
.chip-btn.on:hover:not(:disabled) { color: var(--fg); background: color-mix(in srgb, var(--primary-fill) 18%, transparent); }
.chip-btn:disabled { opacity: .5; cursor: default; }

/* 四组设置合成一张卡片，一行一组，点开才展开。 */
.df-groups { overflow: hidden; border-radius: var(--ui-radius); background: var(--tile-bg); }
.df-group + .df-group, .df-fields + .df-fields { border-top: 1px solid var(--line-soft); }
.df-group > summary {
  display: grid; grid-template-columns: 12px auto minmax(0, 1fr); align-items: center; gap: 8px;
  min-height: 46px; padding: 11px 16px; list-style: none; cursor: pointer;
}
.df-group > summary::-webkit-details-marker { display: none; }
.df-group > summary:hover { background: color-mix(in srgb, var(--fg) 4%, transparent); }
.df-group > summary::before {
  content: ''; width: 7px; height: 7px; border: solid var(--fg-dim); border-width: 0 1.5px 1.5px 0;
  transform: rotate(-45deg); transition: transform .18s;
}
.df-group[open] > summary::before { transform: translateY(-2px) rotate(45deg); }
.df-group > summary span { color: var(--fg-dim); font-size: var(--font-caption); text-align: right; overflow-wrap: anywhere; }
.df-group strong, .dp-bar strong { font-size: var(--font-control); font-weight: 600; }
/* 卡片裁了圆角，焦点圈要画在行里面才看得全。 */
.df-group > summary:focus-visible { outline-offset: -3px; }
.df-fields { margin: 0 16px 0 36px; padding: 15px 0; }
.df-fields:first-of-type { padding-top: 6px; }
.df-fields .sw-line:last-child { margin-bottom: 0; }

.df-sample { margin: 6px 0; }
.dp-bar, .dp-retry { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 10px; }
.dp-bar { gap: 8px 16px; }
.dp-bar strong { margin-right: auto; }
.dp-hide { display: inline-flex; align-items: center; gap: 6px; min-height: 32px; color: var(--fg-dim); font-size: var(--font-caption); cursor: pointer; }
.dp-hide input { width: 16px; height: 16px; margin: 0; }
.dp-retry { color: var(--fg-dim); font-size: var(--font-caption); }
.dp-views { display: inline-flex; gap: 2px; padding: 2px; border-radius: 10px; background: var(--chip-bg); }
.dp-views button {
  min-height: 28px; padding: 4px 16px; border: 0; border-radius: 8px; color: var(--fg); background: none;
  font-size: var(--font-caption); font-weight: 500; cursor: pointer;
}
.dp-views button[aria-pressed='true'] { background: var(--segment-on); box-shadow: var(--segment-shadow); font-weight: 600; }
.doc-preview { padding: clamp(12px, 4cqi, 24px); border-radius: var(--ui-radius); background: var(--tile-bg); }
/* 样张模拟一张白纸，颜色不跟界面主题走。 */
.dp-page {
  position: relative; isolation: isolate; margin: auto; width: min(100%, 348px); aspect-ratio: 210 / 297;
  display: flex; flex-direction: column; overflow-wrap: anywhere; box-sizing: border-box;
  background: #fff; color: #202124; box-shadow: 0 0 0 1px #00000014;
}
.dp-bg { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; z-index: -1; }
.dp-header, .dp-footer, .dp-cover-foot { font-size: 13px; line-height: 1.6; color: #515458; }
.dp-header { display: flex; gap: 12px; align-items: center; border-bottom: 1px solid #0002; padding-bottom: 6px; }
.dp-header span { flex: 1; }
.dp-logo { max-width: 28%; max-height: 32px; object-fit: contain; }
.dp-cover { flex: 1; display: flex; flex-direction: column; align-items: center; gap: 12px; text-align: center; padding-top: 24%; }
.dp-cover-title { font-size: clamp(20px, 6cqi, 28px); font-weight: 650; }
.dp-cover-glyph { width: auto; max-width: 58%; max-height: 100px; object-fit: contain; }
.dp-footer, .dp-cover-foot { margin-top: auto; text-align: center; padding-top: 10px; }
.dp-heading { margin: 0.55em 0 0.35em; font-weight: 600; }
.df-sample .scope { margin-top: 10px; }

.actions { display: flex; align-items: center; gap: 16px; }
.act-text { flex: 1; min-width: 0; }
.act-title { font-weight: 600; }
.act-sub { margin-top: 3px; color: var(--fg-dim); font-size: var(--font-caption); line-height: 1.6; }
.act-btns { display: flex; flex: 0 1 auto; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 8px; }
.act-btns .add { order: 1; }

@container (max-width: 510px) {
  .grid4 { grid-template-columns: 1fr; }
  .kv-label { flex-basis: 84px; }
  .actions { flex-direction: column; align-items: stretch; }
  .df-group > summary { grid-template-columns: 12px minmax(0, 1fr); gap: 2px 8px; padding: 10px 12px; }
  .df-group > summary span { grid-column: 2; text-align: left; }
  .df-fields { margin: 0 12px; }
  .tag.inline { display: block; margin: 2px 0 0; }
}
@container (max-width: 310px) {
  .dp-bar .dp-views { flex: 1 0 100%; }
  .dp-bar .dp-views button { flex: 1; }
}
@media (hover: none) {
  .bg-up .mini.add, .dp-views button, .chip-btn, .dp-hide { min-height: 40px; }
  .chip-btn { border-radius: 20px; }
}
</style>
