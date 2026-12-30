<script setup lang="ts">
import { ui as uiText } from '../i18n/ui';
import { isAudioDoc, videoFileName } from '../utils/mediaDoc'; // 音频交付物判定（正典在 utils/mediaDoc·本地副本删除·2026-08-25 归一）
import { formatBeijingMDMin as fmtWhen } from '../utils/datetime';
import { computed, reactive, ref } from 'vue';
import { ICONS } from '../utils/icons';

/** 我的交付物（05 篇模块 11 文件与交付物 / 权限 files）：把各对话里 AI 生成的文档、图片、视频汇到一处，
 *  再按扩展名分成「图片 / 视频 / 音频 / Word / PPT / Excel / PDF / 其他文件」几个选项卡，随时回看与下载。
 *  纯前端从本地会话聚合（对话里存的是同源小链接），按账号隔离、不外发。
 *  音频交付物（生成的音乐/歌曲/语音）本就藏在 docs 里，这里按 mime/扩展名把它单独归到「音频」页、内联播放。
 *  完整文件浏览器（服务端根目录/上传/统计/归属校验）属后端，按需求文档后续接入。 */
interface DocItem {
  url: string;
  name: string;
  ext?: string;
  mime?: string;
  savedPath?: string;
  title: string;
  at: number;
  convId: string;
}
interface ImgItem {
  src: string;
  title: string;
  at: number;
  convId: string;
}
interface VideoItem {
  src: string;
  title: string;
  at: number;
  convId: string;
}
const props = defineProps<{ docs: DocItem[]; images: ImgItem[]; videos: VideoItem[] }>();
const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'open-image', src: string): void;
  (e: 'open-conv', id: string): void;
  /** 批量删除：交出选中交付物的同源 URL 列表，由父组件删盘（/api/media/delete）+ 抹掉对话里的引用 + 落盘。 */
  (e: 'delete', urls: string[]): void;
}>();

const empty = computed(() => !props.docs.length && !props.images.length && !props.videos.length);
// 图片加载失败 → 温和占位，绝不显示裂图（篇11 / 08#53；与主对话视图一致）
const imgFailed = reactive<Record<string, boolean>>({});

function fullName(d: DocItem): string {
  return d.name + (d.ext ? '.' + d.ext : '');
}
/** 图片下载用的中文友好文件名：从 URL 猜扩展名（/api/media/xxx.png），取不到默认 png；用标题 + 北京时间戳，净化非法字符。 */
function imgDlName(im: ImgItem): string {
  const m = /\.(png|jpe?g|webp|gif|bmp)(?:[?#]|$)/i.exec(im.src);
  const ext = m ? m[1].toLowerCase().replace('jpeg', 'jpg') : 'png';
  const base = (im.title || '生成图片').replace(/[\\/:*?"<>|\n\r]+/g, '_').slice(0, 60) || '生成图片';
  const d = new Date((im.at || Date.now()) + 8 * 3600 * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  const ts = `${d.getUTCMonth() + 1}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}`;
  return `${base}-${ts}.${ext}`;
}

/** 取文档扩展名（小写去点）：优先 ext 字段，缺失就从文件名末段兜底。 */
function docExt(d: DocItem): string {
  let e = (d.ext || '').toLowerCase().replace(/^\./, '');
  if (!e) {
    const m = /\.([a-z0-9]{1,6})$/i.exec(d.name || '');
    if (m) e = m[1].toLowerCase();
  }
  return e;
}
/** 把 docs 按类别分桶（音频优先，其余按扩展名归到 Word/PPT/Excel/PDF/其他）。 */
const cat = computed(() => {
  const audio: DocItem[] = [];
  const word: DocItem[] = [];
  const ppt: DocItem[] = [];
  const excel: DocItem[] = [];
  const pdf: DocItem[] = [];
  const other: DocItem[] = [];
  for (const d of props.docs) {
    if (isAudioDoc(d)) {
      audio.push(d);
      continue;
    }
    const e = docExt(d);
    if (['doc', 'docx', 'rtf'].includes(e)) word.push(d);
    else if (['ppt', 'pptx'].includes(e)) ppt.push(d);
    else if (['xls', 'xlsx', 'xlsm', 'csv'].includes(e)) excel.push(d);
    else if (e === 'pdf') pdf.push(d);
    else other.push(d);
  }
  return { audio, word, ppt, excel, pdf, other };
});

/** 选项卡列表：只列**非空**类别，各带数量。顺序：图片 → 视频 → 音频 → Word → PPT → Excel → PDF → 其他文件。 */
const tabs = computed(() => {
  const t: { key: string; label: string; count: number }[] = [];
  if (props.images.length) t.push({ key: 'image', label: uiText('图片'), count: props.images.length });
  if (props.videos.length) t.push({ key: 'video', label: uiText('视频'), count: props.videos.length });
  if (cat.value.audio.length) t.push({ key: 'audio', label: uiText('音频'), count: cat.value.audio.length });
  if (cat.value.word.length) t.push({ key: 'word', label: 'Word', count: cat.value.word.length });
  if (cat.value.ppt.length) t.push({ key: 'ppt', label: 'PPT', count: cat.value.ppt.length });
  if (cat.value.excel.length) t.push({ key: 'excel', label: 'Excel', count: cat.value.excel.length });
  if (cat.value.pdf.length) t.push({ key: 'pdf', label: 'PDF', count: cat.value.pdf.length });
  if (cat.value.other.length) t.push({ key: 'other', label: uiText('其他文件'), count: cat.value.other.length });
  return t;
});
// 当前选中页：默认第一个非空页；用户点了别的就跟随，但所选页若变空（如未来删除后）自动回落到第一个可用页。
const picked = ref('');
const activeKey = computed(() => {
  const keys = tabs.value.map((t) => t.key);
  if (picked.value && keys.includes(picked.value)) return picked.value;
  return keys[0] || '';
});
/** 当前页要展示的文档（仅 Word/PPT/Excel/PDF/其他；图片/视频/音频各自单独渲染）。 */
const activeDocs = computed(() => {
  switch (activeKey.value) {
    case 'word':
      return cat.value.word;
    case 'ppt':
      return cat.value.ppt;
    case 'excel':
      return cat.value.excel;
    case 'pdf':
      return cat.value.pdf;
    case 'other':
      return cat.value.other;
    default:
      return [];
  }
});

// —— 管理 / 批量删除（用户：多选 + 全选删除，交付物不再只能一个个看）——
const selecting = ref(false); // 管理模式：条目变可勾选、点条目＝勾选（而非打开/下载）
const selected = ref<Set<string>>(new Set()); // 已勾选条目的同源 URL/src（跨选项卡累计）
const confirming = ref(false); // 删除二次确认条——破坏性动作加一道刹车，别手滑清空
const selectedCount = computed(() => selected.value.size);
function isSel(k: string): boolean {
  return selected.value.has(k);
}
function toggle(k: string): void {
  if (selected.value.has(k)) selected.value.delete(k);
  else selected.value.add(k);
}
/** 点图片：管理模式＝勾选；平时＝看大图（失败图不响应）。 */
function onImgClick(im: ImgItem): void {
  if (selecting.value) {
    toggle(im.src);
    return;
  }
  if (!imgFailed[im.src]) emit('open-image', im.src);
}
/** 当前选项卡里全部条目的 key——「全选/取消全选」按**当前页**作用（跨页的选择仍累计保留）。 */
const currentKeys = computed<string[]>(() => {
  switch (activeKey.value) {
    case 'image':
      return props.images.map((im) => im.src);
    case 'video':
      return props.videos.map((v) => v.src);
    case 'audio':
      return cat.value.audio.map((d) => d.url);
    default:
      return activeDocs.value.map((d) => d.url);
  }
});
const allPicked = computed(() => currentKeys.value.length > 0 && currentKeys.value.every((k) => selected.value.has(k)));
function toggleAll(): void {
  if (allPicked.value) for (const k of currentKeys.value) selected.value.delete(k);
  else for (const k of currentKeys.value) selected.value.add(k);
}
function enterManage(): void {
  selecting.value = true;
}
function exitManage(): void {
  selecting.value = false;
  confirming.value = false;
  selected.value.clear();
}
function askDelete(): void {
  if (selected.value.size) confirming.value = true;
}
function doDelete(): void {
  const urls = Array.from(selected.value);
  if (!urls.length) {
    confirming.value = false;
    return;
  }
  emit('delete', urls);
  exitManage(); // 交给父组件删盘 + 抹引用；本面板乐观退出管理态、清空勾选（条目随对话引用被抹而消失）
}
</script>

<template>
  <div class="overlay" v-backdrop-close="() => $emit('close')">
    <div data-sheet="deliverables" role="dialog" aria-modal="true" aria-label="我的交付物" class="panel">
      <header class="ph">
        <strong>我的交付物</strong>
        <span class="ph-acts">
          <button v-if="!empty" class="manage-btn" type="button" @click="selecting ? exitManage() : enterManage()">
            {{ selecting ? '完成' : '管理' }}
          </button>
          <button class="x" @click="$emit('close')" aria-label="关闭" v-html="ICONS.close"></button>
        </span>
      </header>
      <div class="hint">按当前账号汇总文档、图片和视频，文件只在本机整理。</div>

      <div v-if="empty" class="empty rich">
        <p class="rt">还没有交付物</p>
        <p class="rs">让我帮你做个 PPT、整理份 Word、画张图、做条视频，生成的文件就会出现在这里，方便以后随时找回。</p>
      </div>

      <template v-else>
        <!-- 分类选项卡：只显示非空类别，各带数量；默认停在第一个非空页 -->
        <div class="tabs" role="tablist">
          <button
            v-for="t in tabs"
            :key="t.key"
            class="tab"
            :class="{ on: activeKey === t.key }"
            type="button"
            role="tab"
            :aria-selected="activeKey === t.key"
            @click="picked = t.key"
          >
            <span class="tab-lb">{{ t.label }}</span>
            <span class="tab-ct">{{ t.count }}</span>
          </button>
        </div>

        <!-- 管理工具条：全选本页 / 已选数 / 删除（勾选后才可删） -->
        <div v-if="selecting" class="sel-toolbar">
          <button class="sel-btn" type="button" :disabled="!currentKeys.length" @click="toggleAll">
            {{ allPicked ? '取消全选' : '全选本页' }}
          </button>
          <span class="sel-count">已选 {{ selectedCount }} 个</span>
          <button class="del-btn" type="button" :disabled="!selectedCount" @click="askDelete">🗑 删除</button>
        </div>
        <!-- 删除二次确认：破坏性、不可恢复，明说清楚再动手 -->
        <div v-if="selecting && confirming" class="confirm-bar">
          <span class="cf-tip">将永久删除选中的 {{ selectedCount }} 个交付物——文件从本机移除、不可恢复。</span>
          <span class="cf-acts">
            <button class="cf-no" type="button" @click="confirming = false">取消</button>
            <button class="cf-yes" type="button" @click="doDelete">确认删除</button>
          </span>
        </div>

        <!-- 图片（生成图 / 海报等） -->
        <div v-if="activeKey === 'image'" class="img-grid">
          <div v-for="(im, i) in images" :key="i" class="img-wrap">
            <button
              class="img-cell"
              :class="{ failed: imgFailed[im.src], picked: selecting && isSel(im.src) }"
              type="button"
              :title="selecting ? (isSel(im.src) ? '已选中（点击取消）' : '点击选中') : (imgFailed[im.src] ? im.title + ' · 图片暂时无法加载' : im.title + ' · ' + fmtWhen(im.at) + '（点击查看大图）')"
              @click="onImgClick(im)"
            >
              <img
                v-if="!imgFailed[im.src]"
                :src="im.src"
                alt="生成的图片"
                loading="lazy"
                @error="imgFailed[im.src] = true"
              />
              <span v-else class="img-fail">
                <span class="img-fail-ic">⚠️</span>
                <span class="img-fail-tip">暂时无法加载</span>
              </span>
              <span v-if="selecting" class="cbox img-cbox" :class="{ on: isSel(im.src) }">{{ isSel(im.src) ? '✓' : '' }}</span>
            </button>
            <!-- 下载这张图：与文档下载对齐（本面板本就是"回看与下载"）。@click.stop 避免触发查看大图；触屏无 hover 时也常驻可见。管理模式下隐藏，专心勾选。 -->
            <a
              v-if="!imgFailed[im.src] && !selecting"
              class="img-dl"
              :href="im.src"
              :download="imgDlName(im)"
              title="下载这张图"
              @click.stop
            >⬇</a>
            <!-- 跳到这张图所在的对话：与文件/视频/音频行的「↗ 对话」同一跳转口（open-conv）。
                 加载失败的图也能跳——回原对话看上下文正是找回它的路；@click.stop 避免触发查看大图。 -->
            <button
              v-if="!selecting"
              class="img-dl img-chat"
              type="button"
              :aria-label="'打开对话：' + im.title" :title="'打开对话：' + im.title"
              @click.stop="$emit('open-conv', im.convId)"
            >↗</button>
          </div>
        </div>

        <!-- 视频（AI 生成的短片）：内联播放 + 下载 -->
        <div v-else-if="activeKey === 'video'" class="video-grid">
          <div v-for="(v, i) in videos" :key="i" class="video-wrap" :class="{ picked: selecting && isSel(v.src) }">
            <video class="video-el" :src="v.src" controls preload="metadata" playsinline></video>
            <div class="video-meta">
              <button v-if="selecting" class="cbox" type="button" :class="{ on: isSel(v.src) }" @click="toggle(v.src)">{{ isSel(v.src) ? '✓' : '' }}</button>
              <span class="video-when" :title="v.title + ' · ' + fmtWhen(v.at)" @click="selecting && toggle(v.src)">{{ v.title }} · {{ fmtWhen(v.at) }}</span>
              <span v-if="!selecting" class="video-acts">
                <a class="doc-btn dl" :href="v.src" :download="videoFileName(v.src)" :title="'下载 ' + videoFileName(v.src)">⬇ 下载</a>
                <button class="doc-btn" type="button" :title="'打开对话：' + v.title" @click="$emit('open-conv', v.convId)">↗ 对话</button>
              </span>
            </div>
          </div>
        </div>

        <!-- 音频（生成的音乐/歌曲/语音）：内联播放 + 下载 -->
        <ul v-else-if="activeKey === 'audio'" class="audio-list">
          <li v-for="(d, i) in cat.audio" :key="i" class="audio-item" :class="{ picked: selecting && isSel(d.url) }">
            <div class="audio-top">
              <button v-if="selecting" class="cbox" type="button" :class="{ on: isSel(d.url) }" @click="toggle(d.url)">{{ isSel(d.url) ? '✓' : '' }}</button>
              <span class="doc-ic" aria-hidden="true" v-html="ICONS.audio"></span>
              <span class="doc-col" :class="{ pickable: selecting }" @click="selecting && toggle(d.url)">
                <span class="doc-name">{{ fullName(d) }}</span>
                <span class="doc-meta">{{ d.title }} · {{ fmtWhen(d.at) }}</span>
                <span v-if="d.savedPath" class="doc-saved" :title="d.savedPath">✅ 已保存到本机</span>
              </span>
              <span v-if="!selecting" class="doc-acts">
                <a class="doc-btn dl" :href="d.url" :download="fullName(d)" :title="'下载 ' + fullName(d)">⬇ 下载</a>
                <button class="doc-btn" type="button" :title="'打开对话：' + d.title" @click="$emit('open-conv', d.convId)">↗ 对话</button>
              </span>
            </div>
            <audio class="audio-player" :src="d.url" controls preload="metadata"></audio>
          </li>
        </ul>

        <!-- 文档（Word / PPT / Excel / PDF / 其他文件）：点即下载；管理态点整行＝勾选 -->
        <ul v-else class="doc-list">
          <li
            v-for="(d, i) in activeDocs"
            :key="i"
            class="doc"
            :class="{ picked: selecting && isSel(d.url), pickable: selecting }"
            @click="selecting && toggle(d.url)"
          >
            <button v-if="selecting" class="cbox" type="button" :class="{ on: isSel(d.url) }" @click.stop="toggle(d.url)">{{ isSel(d.url) ? '✓' : '' }}</button>
            <span class="doc-ic" :data-kind="activeKey" aria-hidden="true">{{ docExt(d).toUpperCase().slice(0, 4) || '文件' }}</span>
            <span class="doc-col">
              <span class="doc-name">{{ fullName(d) }}</span>
              <span class="doc-meta">{{ d.title }} · {{ fmtWhen(d.at) }}</span>
              <span v-if="d.savedPath" class="doc-saved" :title="d.savedPath">✅ 已保存到本机</span>
            </span>
            <span v-if="!selecting" class="doc-acts">
              <a class="doc-btn dl" :href="d.url" :download="fullName(d)" :title="'下载 ' + fullName(d)">⬇ 下载</a>
              <button class="doc-btn" type="button" :title="'打开对话：' + d.title" @click="$emit('open-conv', d.convId)">↗ 对话</button>
            </span>
          </li>
        </ul>
      </template>
    </div>
  </div>
</template>

<style scoped>
.panel { width: min(694px, 100%); }
/* 这层只为分组，去掉它的盒子，关闭按钮才能排到标题栏最左边。 */
.ph-acts { display: contents; }
.manage-btn, .sel-btn, .del-btn, .cf-yes, .cf-no, .doc-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 3px;
  flex: none;
  min-height: 32px;
  padding: 5px 14px;
  border: 0;
  border-radius: var(--button-radius);
  background: var(--chip-bg);
  color: var(--fg);
  font-size: var(--font-caption);
  font-weight: 500;
  text-decoration: none;
  white-space: nowrap;
  cursor: pointer;
}
:is(.manage-btn, .sel-btn, .cf-no, .doc-btn):not(:disabled):hover { background: var(--chip-hover); }
.sel-btn:disabled, .del-btn:disabled { opacity: 0.5; cursor: default; }
.doc-btn.dl, .doc-btn.dl:not(:disabled):hover { background: color-mix(in srgb, var(--primary-fill) 14%, transparent); color: var(--action-ink); }
.del-btn { background: color-mix(in srgb, var(--danger) 9%, transparent); color: var(--danger); }
.del-btn:not(:disabled):hover { background: color-mix(in srgb, var(--danger) 11%, transparent); }
.cf-yes { background: var(--danger-fill); color: #fff; }
.cf-yes:hover { filter: brightness(.93); }
.tab-ct { padding: 0 2px; font-size: 12px; font-weight: 400; color: var(--fg-dim); font-variant-numeric: tabular-nums; }
.tab.on .tab-ct { color: inherit; } /* 深色下选中块是中灰色，灰字压在上面看不清 */
/* 文档、音频各是一张卡片，一行一个文件 */
.doc-list, .audio-list { list-style: none; margin: 0; padding: 0; border-radius: var(--ui-radius); background: var(--tile-bg); overflow: hidden; }
.doc, .audio-item { padding: 12px 16px; }
.doc + .doc, .audio-item + .audio-item { border-top: 1px solid var(--line-soft); }
.doc, .audio-top { display: flex; align-items: center; gap: 12px; }
.audio-item { display: flex; flex-direction: column; gap: 10px; }
/* 文件类型小方块，和对话工作台里的文件列表同一种画法 */
.doc-ic {
  --tint: var(--action-ink);
  display: grid;
  place-items: center;
  flex: none;
  width: 42px;
  height: 42px;
  border-radius: 8px;
  background: color-mix(in srgb, var(--tint) 11%, transparent);
  color: var(--tint);
  font-size: 12px;
  font-weight: 600;
}
.doc-ic:is([data-kind="pdf"], [data-kind="ppt"]) { --tint: var(--danger); }
.doc-ic[data-kind="excel"] { --tint: var(--ok); }
.doc-ic :deep(svg) { display: block; width: 20px; height: 20px; }
.doc-col { min-width: 0; flex: 1 1 auto; display: flex; flex-direction: column; gap: 2px; overflow-wrap: anywhere; }
.doc-name { font-size: var(--font-control); font-weight: 500; color: var(--fg); }
.doc-meta, .doc-saved { font-size: var(--font-caption); color: var(--fg-dim); }
.doc-acts, .video-acts { flex: 0 0 auto; display: flex; gap: 6px; }
.audio-player { width: 100%; height: 34px; }
.video-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 12px; }
.video-wrap { border-radius: var(--ui-radius); overflow: hidden; background: var(--tile-bg); }
.video-el { width: 100%; display: block; aspect-ratio: 16 / 9; background: #000; object-fit: contain; }
.video-meta { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; padding: 10px 12px; }
.video-when { flex: 1 1 130px; min-width: 0; overflow-wrap: anywhere; font-size: var(--font-caption); color: var(--fg-dim); }
.img-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(104px, 1fr)); gap: 8px; }
.img-wrap { position: relative; }
.img-cell { position: relative; width: 100%; aspect-ratio: 1; padding: 0; border: 0; border-radius: 10px; overflow: hidden; background: var(--chip-bg); cursor: pointer; }
.img-cell img { width: 100%; height: 100%; object-fit: cover; display: block; transition: filter .15s; }
.img-cell:hover img { filter: brightness(.93); }
.img-cell.failed { cursor: default; }
.img-fail { width: 100%; height: 100%; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 3px; color: var(--fg-dim); }
.img-fail-ic { font-size: 18px; }
.img-fail-tip { font-size: 12px; }
/* 压在图片上的小圆钮：图片深浅不定，用固定的深底白字才看得清 */
.img-dl, .img-cbox {
  --on-photo: #000000a6;
  position: absolute;
  top: 5px;
  width: 28px;
  height: 28px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 50%;
  background: var(--on-photo);
  color: #fff;
  font-size: 13px;
}
.img-dl { right: 5px; padding: 0; border: 0; text-decoration: none; cursor: pointer; opacity: 0; transition: opacity 0.15s; }
.img-chat { top: 38px; }
.img-wrap:hover .img-dl, .img-dl:focus-visible { opacity: 1; }
/* 触屏没有悬停，按钮常驻并放大到手指点得准 */
@media (hover: none) {
  .img-dl { width: 40px; height: 40px; opacity: 1; }
  .img-chat { top: 50px; }
}
/* —— 管理与批量删除 —— */
.sel-toolbar, .confirm-bar { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; margin-bottom: 14px; padding: 9px 14px; border-radius: var(--ui-radius); background: var(--tile-bg); }
.sel-count { flex: 1 1 auto; font-size: var(--font-caption); color: var(--fg-dim); font-variant-numeric: tabular-nums; }
.confirm-bar { justify-content: space-between; background: color-mix(in srgb, var(--danger) 8%, transparent); }
.cf-tip { flex: 1 1 200px; font-size: var(--font-caption); line-height: 1.55; color: var(--fg); }
.cf-acts { flex: 0 0 auto; display: flex; gap: 8px; margin-left: auto; }
/* 条目左侧的圆形勾选框 */
.cbox {
  flex: 0 0 auto;
  width: 22px;
  height: 22px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: 1.5px solid var(--fg-faint);
  border-radius: 50%;
  background: transparent;
  color: var(--fg);
  font-size: 13px;
  line-height: 1;
  cursor: pointer;
}
.img-cbox { left: 5px; width: 24px; height: 24px; border-color: #fff; background: var(--on-photo); z-index: 2; }
.cbox.on { background: var(--primary-fill); border-color: var(--primary-fill); color: #fff; }
.img-cbox.on { border-color: #fff; }
:is(.audio-item, .doc, .video-wrap).picked { background: color-mix(in srgb, var(--primary-fill) 10%, var(--tile-bg)); }
/* 图片铺满整格，还带着滤镜，会盖住这一格自己的边框和描边，所以蓝框单独画在图片上面。 */
.img-cell.picked::after { content: ''; position: absolute; inset: 0; border: 3px solid var(--primary-fill); border-radius: inherit; pointer-events: none; }
.img-cell.picked img { filter: brightness(.85); }
/* 管理模式下整行都能点 */
.doc.pickable, .doc-col.pickable { cursor: pointer; }
@media (hover: none), (max-width: 700px) {
  .manage-btn, .sel-btn, .del-btn, .cf-yes, .cf-no, .doc-btn { min-height: 40px; }
}
@media (max-width: 560px) {
  .doc-acts { flex-direction: column; }
}
</style>
