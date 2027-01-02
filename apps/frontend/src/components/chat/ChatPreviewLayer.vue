<!-- 预览浮层（T52 2026-09-03 从 ChatHome.vue 拆出 · 2026-11-22 升级深浅主题对比、行号、点击展开未改段与单文件快捷还原）：
     lightbox 放大 / 画廊 / 图片右键菜单 / 文件 diff 弹窗 / 改动总览——五个浮层经 CHAT_PREVIEW_CTX 注入。 -->
<script setup lang="ts">
import { computed, inject } from 'vue';
import { CHAT_PREVIEW_CTX } from './ctx';
import { changeGlyph } from './glyphs';
import { ICONS } from '../../utils/icons';
import { appleKeys, hotkeyLabel } from '../../utils/platform';
import LineIcon from '../studio/LineIcon.vue';

const {
  downloadImage, downloadSelectedImages, gallery, galleryBusy, galleryDone, galleryInvert, galleryList, galleryLoaded, gallerySel, gallerySelectAll, galleryTotal, lightbox, lightboxDim, lightboxNav, onGalleryCellClick, onLightboxLoad, openGallery, zipBusy, zipSelectedImages,
  overviewFiles,
  changesOverview,
  overviewReadOnlyReason,
  canRestoreOverview,
  canRestoreSelection,
  closeFileDiff,
  convImages,
  copyDiffPath,
  copyImage,
  diffModal,
  diffReadOnlyReason,
  revertDiffFile,
  diffMode,
  diffNavCount,
  diffSideRows,
  diffUnifiedRows,
  hlSegs,
  imgMenu,
  imgMenuCanvas,
  imgMenuCutout,
  openFileDiff,
  previewHtml,
  revertFile,
  revertSelectedFiles,
  revertedFiles,
  revertingFiles,
  stepDiffFile,
  timeText,
  toggleDiffHunk,
  toggleOverviewSel,
} = inject(CHAT_PREVIEW_CTX)!;

const diffStats = computed(() => {
  let added = 0, removed = 0;
  for (const h of diffModal.value.hunks) {
    if (h.type === 'add') added += h.lines.length;
    else if (h.type === 'del') removed += h.lines.length;
  }
  return { added, removed };
});
</script>

<template>
    <div v-if="lightbox" class="lightbox" v-focus-layer role="dialog" aria-modal="true" aria-label="查看图片" @click="lightbox = null">
      <img :src="lightbox" alt="放大查看" @load="onLightboxLoad" />
      <div v-if="lightboxDim && lightboxDim.src === lightbox" class="lightbox-dim">
        {{ lightboxDim.w }} × {{ lightboxDim.h }}
      </div>
      <button class="lightbox-dl" type="button" @click.stop="downloadImage(lightbox)" title="下载/保存图片">
        ⬇ 下载
      </button>
      <button class="lightbox-copy" type="button" @click.stop="copyImage(lightbox)" title="复制图片到剪贴板">
        ⧉ 复制
      </button>
      <button
        v-if="convImages.length > 1"
        class="lightbox-all"
        type="button"
        @click.stop="openGallery"
        title="查看本次对话所有图片，可勾选后批量下载"
      >
        ▦ 查看所有图片
      </button>
      <button class="lightbox-close" type="button" @click="lightbox = null" aria-label="关闭"><LineIcon name="close" /></button>
      <button v-if="convImages.length > 1" class="lightbox-nav prev" type="button" @click.stop="lightboxNav(-1)" aria-label="上一张" title="上一张（←）">‹</button>
      <button v-if="convImages.length > 1" class="lightbox-nav next" type="button" @click.stop="lightboxNav(1)" aria-label="下一张" title="下一张（→）">›</button>
    </div>
    <div v-if="gallery" class="gallery" v-focus-layer role="dialog" aria-modal="true" aria-label="本次对话的图片" @click.self="gallery = false">
      <div class="gallery-panel" @click.stop>
        <div class="gallery-bar">
          <span class="gallery-title">本次对话的图片 · 共 {{ galleryList.length }} 张 · 已选 {{ gallerySel.size }}</span>
          <div class="gallery-actions">
            <button type="button" class="gal-btn" @click="gallerySelectAll">全选</button>
            <button type="button" class="gal-btn" @click="galleryInvert">反选</button>
            <button
              type="button"
              class="gal-btn primary"
              :disabled="!gallerySel.size || galleryBusy"
              @click="downloadSelectedImages"
            >
              {{ galleryBusy ? (galleryTotal ? `下载中 ${galleryDone}/${galleryTotal}…` : '下载中…') : `批量下载（${gallerySel.size}）` }}
            </button>
            <button
              type="button"
              class="gal-btn"
              :disabled="!gallerySel.size || galleryBusy || zipBusy"
              title="服务端把勾选图片打成一个 zip 压缩包（收进交付物，随时可再下载）"
              @click="zipSelectedImages(false)"
            >{{ zipBusy ? '打包中…' : '打包 zip' }}</button>
            <button
              type="button"
              class="gal-btn"
              :disabled="!gallerySel.size || galleryBusy || zipBusy"
              title="打成一个压缩包直接发到你的微信（≤25MB，超过会如实告知）"
              @click="zipSelectedImages(true)"
            >打包发微信</button>
            <button type="button" class="gal-btn" @click="gallery = false">关闭</button>
          </div>
        </div>
        <div class="gallery-grid">
          <div class="gallery-masonry">
            <button
              v-for="(src, i) in galleryList"
              :key="i"
              type="button"
              class="gallery-cell"
              :class="{ sel: gallerySel.has(i), loaded: galleryLoaded.has(i) }"
              @click="onGalleryCellClick(i, $event)"
              :title="(gallerySel.has(i) ? '取消勾选' : '勾选') + '（按住 Shift 点另一张可连选一整段）'"
            >
              <img :src="src" alt="" loading="lazy" decoding="async" @load="galleryLoaded.add(i)" @error="galleryLoaded.add(i)" />
              <span class="gallery-check" aria-hidden="true">{{ gallerySel.has(i) ? '✓' : '' }}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
    <Teleport to="body">
      <div v-if="imgMenu" class="img-menu-backdrop" @click="imgMenu = null" @contextmenu.prevent="imgMenu = null">
        <div class="img-menu" :style="{ left: `min(${imgMenu.x}px, 100vw - 188px)`, top: `min(${imgMenu.y}px, 100dvh - 108px)` }" @click.stop>
          <button type="button" class="img-menu-item" @click="imgMenuCanvas"><LineIcon name="edit" />画布标注改图</button>
          <button type="button" class="img-menu-item" @click="imgMenuCutout"><LineIcon name="scissors" />抠图（透明背景）</button>
        </div>
      </div>
    </Teleport>
    <Teleport to="body">
      <div v-if="diffModal.open" class="diff-backdrop" @click="closeFileDiff">
        <div class="diff-modal" @click.stop>
          <div class="diff-head">
            <span class="diff-title">⇄ 改动对比 · {{ diffModal.target.split(/[\\/]/).pop() }}</span>
            <span v-if="!diffModal.loading && !diffModal.error && (diffStats.added || diffStats.removed)" class="diff-stat">
              <span class="diff-stat-add">+{{ diffStats.added }}</span>
              <span class="diff-stat-del">−{{ diffStats.removed }}</span>
            </span>
            <span v-if="diffNavCount > 1" class="diff-nav-btns">
              <button type="button" class="diff-tool-btn" :title="`查看上一个改动文件（${appleKeys ? hotkeyLabel('Alt+←') : 'Alt + ←'}）`" @click="stepDiffFile(-1)">‹ 上一个</button>
              <button type="button" class="diff-tool-btn" :title="`查看下一个改动文件（${appleKeys ? hotkeyLabel('Alt+→') : 'Alt + →'}）`" @click="stepDiffFile(1)">下一个 ›</button>
            </span>
            <span class="diff-mode-switch">
              <button type="button" :class="{ on: diffMode === 'unified' }" @click="diffMode = 'unified'">统一</button>
              <button type="button" :class="{ on: diffMode === 'side' }" @click="diffMode = 'side'">并排</button>
            </span>
            <span v-if="diffReadOnlyReason" class="ov-nobak">{{ diffReadOnlyReason }}</span>
            <button
              v-else-if="diffModal.backup"
              type="button"
              class="diff-tool-btn"
              :disabled="diffModal.loading || revertingFiles.has(diffModal.target)"
              title="把覆盖前备份恢复回原文件"
              @click="revertDiffFile"
            >{{ revertingFiles.has(diffModal.target) ? '还原中…' : (revertedFiles.has(diffModal.target) ? '✓ 已还原' : '↩ 还原') }}</button>
            <button class="diff-close" type="button" @click="closeFileDiff" aria-label="关闭" title="关闭（Esc）" v-html="ICONS.close"></button>
          </div>
          <div class="diff-path">
            <span class="diff-path-txt">{{ diffModal.target }}</span>
            <button type="button" class="diff-copy-path" title="复制完整路径" @click="copyDiffPath(diffModal.target)">⧉ 复制路径</button>
          </div>
          <div v-if="diffModal.loading" class="diff-loading">正在计算前后差异…</div>
          <div v-else-if="diffModal.error" class="diff-error">{{ diffModal.error }}</div>
          <div v-else-if="diffMode === 'unified'" class="diff-body">
            <template v-for="(row, ri) in diffUnifiedRows" :key="ri">
              <button
                v-if="row.collapsed"
                type="button"
                class="diff-line diff-same diff-collapsed"
                @click="row.hunkIdx != null && toggleDiffHunk(row.hunkIdx)"
              >↕ 展开 {{ row.collapsed }} 行未改动内容</button>
              <div v-else class="diff-line" :class="'diff-' + row.type">
                <span class="diff-no">{{ row.oldNo ?? '' }}</span>
                <span class="diff-no">{{ row.newNo ?? '' }}</span>
                <span class="diff-sign">{{ row.type === 'add' ? '+' : row.type === 'del' ? '−' : ' ' }}</span>
                <span class="diff-code"><span v-for="(tok, ti) in hlSegs(row.line)" :key="ti" :class="'hl-' + tok.c">{{ tok.t }}</span><template v-if="!row.line">&nbsp;</template></span>
              </div>
            </template>
            <div v-if="!diffUnifiedRows.length" class="diff-empty">这次改动没有内容差异（可能只是改了元数据或重命名）</div>
          </div>
          <div v-else class="diff-body diff-body-side">
            <div class="diff-side-head"><span>改动前</span><span>改动后</span></div>
            <template v-for="(row, ri) in diffSideRows" :key="ri">
              <button
                v-if="row.collapsed"
                type="button"
                class="diff-line diff-same diff-collapsed"
                @click="row.hunkIdx != null && toggleDiffHunk(row.hunkIdx)"
              >↕ 展开 {{ row.collapsed }} 行未改动内容</button>
              <div v-else class="diff-side-row">
                <div class="diff-cell" :class="row.left ? 'diff-' + row.left.type : 'diff-empty-cell'">
                  <template v-if="row.left">
                    <span class="diff-no">{{ row.left.no }}</span>
                    <span class="diff-code"><span v-for="(tok, ti) in hlSegs(row.left.line)" :key="ti" :class="'hl-' + tok.c">{{ tok.t }}</span><template v-if="!row.left.line">&nbsp;</template></span>
                  </template>
                </div>
                <div class="diff-cell" :class="row.right ? 'diff-' + row.right.type : 'diff-empty-cell'">
                  <template v-if="row.right">
                    <span class="diff-no">{{ row.right.no }}</span>
                    <span class="diff-code"><span v-for="(tok, ti) in hlSegs(row.right.line)" :key="ti" :class="'hl-' + tok.c">{{ tok.t }}</span><template v-if="!row.right.line">&nbsp;</template></span>
                  </template>
                </div>
              </div>
            </template>
            <div v-if="!diffSideRows.length" class="diff-empty">这次改动没有内容差异（可能只是改了元数据或重命名）</div>
          </div>
        </div>
      </div>
    </Teleport>
    <Teleport to="body">
      <div v-if="changesOverview.open" v-show="!diffModal.open" class="diff-backdrop" @click="changesOverview.open = false">
        <div class="diff-modal ov-modal" @click.stop>
          <div class="diff-head">
            <span class="diff-title">{{ changesOverview.scoped ? '本任务' : '本次对话' }}改动总览 · {{ overviewFiles.length }} 个文件</span>
            <button class="diff-close" type="button" @click="changesOverview.open = false" aria-label="关闭" title="关闭（Esc）" v-html="ICONS.close"></button>
          </div>
          <div class="ov-body">
            <label v-for="f in overviewFiles" :key="f.path" class="ov-row" :class="{ disabled: !f.backup }">
              <input
                type="checkbox"
                :checked="changesOverview.sel.has(f.path)"
                :disabled="changesOverview.busy || (!changesOverview.sel.has(f.path) && !canRestoreOverview(f.path, f.backup))"
                @change="toggleOverviewSel(f.path)"
              />
              <span class="ov-op" aria-hidden="true" v-html="changeGlyph(f.op)"></span>
              <span class="ov-time">{{ f.at ? timeText(f.at) : '' }}</span>
              <span class="ov-path" :title="f.path">{{ f.path }}</span>
              <button v-if="f.op !== 'delete' && /\.html?$/i.test(f.path)" class="ov-act" type="button" @click.stop.prevent="previewHtml(f.path)" title="在内置浏览器里真打开这个网页">▶ 预览</button>
              <button v-if="f.backup" class="ov-act" type="button" @click.stop.prevent="openFileDiff(f.path, f.backup!)">⇄ 对比</button>
              <span v-if="f.backup && overviewReadOnlyReason(f.path, f.backup)" class="ov-nobak">
                {{ overviewReadOnlyReason(f.path, f.backup) }}
              </span>
              <button
                v-else-if="f.backup"
                class="ov-act"
                type="button"
                :disabled="!canRestoreOverview(f.path, f.backup)"
                @click.stop.prevent="revertFile(f.path, f.backup!)"
                title="把覆盖前备份恢复回原文件"
              >{{ revertingFiles.has(f.path) ? '还原中…' : (revertedFiles.has(f.path) ? '✓ 已还原' : '↩ 还原') }}</button>
              <button
                v-if="f.backup2 && !overviewReadOnlyReason(f.path, f.backup2, true)"
                class="ov-act"
                type="button"
                :disabled="!canRestoreOverview(f.path, f.backup2, true)"
                @click.stop.prevent="revertFile(f.path, f.backup2!, true)"
                title="还原到更早一版（覆盖前的上一代备份）"
              >↩ 还原到更早一版</button>
              <span v-else-if="!f.backup && f.backup2" class="ov-nobak">{{ overviewReadOnlyReason(f.path, f.backup2, true) }}</span>
              <span v-else-if="!f.backup" class="ov-nobak">无备份</span>
            </label>
            <div v-if="!overviewFiles.length" class="diff-empty">没有可显示的文件改动</div>
          </div>
          <div class="ov-foot">
            <span class="ov-count">已选 {{ changesOverview.sel.size }} 个可还原文件</span>
            <button
              class="ov-revert-all"
              type="button"
              :disabled="!canRestoreSelection"
              @click="revertSelectedFiles"
            >{{ changesOverview.busy ? '还原中…' : '↩ 批量还原所选' }}</button>
          </div>
        </div>
      </div>
    </Teleport>
</template>

<style scoped>
.diff-backdrop{
  position: fixed;
  inset: 0;
  background: var(--overlay-bg);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 10000;
}
.diff-modal{
  width: min(92vw, 980px);
  max-height: 86vh;
  background: var(--dialog-surface);
  color: var(--fg);
  border-radius: var(--ui-panel-radius);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  box-shadow: var(--ui-shadow);
}
.diff-head{
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 12px 16px;
  border-bottom: 1px solid var(--line-soft);
}
.diff-title{
  min-width: 0;
  max-width: calc(100% - 52px); /* 名字再长也和关闭按钮同一行 */
  overflow-wrap: anywhere;
  font-size: 15px;
  font-weight: 600;
  color: var(--fg);
}
.diff-stat{
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-family: var(--ui-mono);
  font-size: 12px;
  font-weight: 600;
  padding: 2px 9px;
  border-radius: 999px;
  background: var(--chip-bg);
}
.diff-stat-add{ color: var(--ok); }
.diff-stat-del{ color: var(--danger); }
.diff-nav-btns{
  display: inline-flex;
  gap: 4px;
}
.diff-tool-btn, .ov-act{
  flex-shrink: 0;
  min-height: 28px;
  border: 0;
  background: var(--chip-bg);
  color: var(--fg);
  border-radius: var(--button-radius);
  padding: 3px 13px;
  font-size: 12px;
  font-weight: 500;
  font-family: inherit;
  cursor: pointer;
}
:is(.diff-tool-btn, .ov-act):hover:not(:disabled){
  background: var(--chip-hover);
}
:is(.diff-tool-btn, .ov-act):disabled{
  opacity: 0.5;
  cursor: default;
}
.diff-close{
  order: -1; /* 关闭统一在左上角 */
  flex: none;
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
  margin-right: 4px;
  padding: 0;
  border-radius: 50%;
  border: 0;
  background: var(--chip-bg);
  color: var(--fg-dim);
  cursor: pointer;
}
.diff-close :deep(svg){ width: 14px; height: 14px; }
.diff-close:hover{
  background: var(--chip-hover);
  color: var(--fg);
}
.diff-path{
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 6px 16px;
  font-size: 12px;
  color: var(--fg-dim);
  border-bottom: 1px solid var(--line-soft);
  word-break: break-all;
}
.diff-path-txt{
  flex: 1;
  min-width: 0;
  font-family: var(--ui-mono);
}
.diff-copy-path{
  flex-shrink: 0;
  border: none;
  background: transparent;
  color: var(--action-ink);
  font-size: 12px;
  font-family: inherit;
  cursor: pointer;
  padding: 3px 10px;
  border-radius: var(--button-radius);
}
.diff-copy-path:hover{
  background: var(--chip-bg);
}
.diff-loading, .diff-error, .diff-empty{
  padding: 24px 16px;
  text-align: center;
  color: var(--fg-faint);
  font-size: 13px;
}
.diff-error{
  color: var(--danger);
}
.diff-body{
  flex: 1;
  overflow-y: auto;
  padding: 6px 0;
  font-family: var(--ui-mono);
  font-size: 12.5px;
  line-height: 1.55;
}
.diff-line{
  display: flex;
  align-items: baseline;
  width: 100%;
  box-sizing: border-box;
  padding: 1px 14px 1px 8px;
  white-space: pre-wrap;
  word-break: break-all;
  color: var(--fg);
}
.diff-add{
  background: color-mix(in srgb, var(--ok) 13%, transparent);
  color: var(--fg);
}
.diff-del{
  background: color-mix(in srgb, var(--danger) 12%, transparent);
  color: var(--fg);
}
.diff-same{
  color: var(--fg-dim);
}
.diff-collapsed{
  justify-content: center;
  padding: 6px 16px;
  border: none;
  background: var(--tile-bg);
  color: var(--fg-dim);
  font-family: inherit;
  font-size: 12px;
  cursor: pointer;
}
.diff-collapsed:hover{
  color: var(--fg);
  background: color-mix(in srgb, var(--fg) 5%, var(--tile-bg));
}
.diff-mode-switch{
  display: inline-flex;
  gap: 2px;
  margin-left: auto;
  padding: 2px;
  border-radius: 10px;
  background: var(--chip-bg);
}
.diff-mode-switch button{
  border: 0;
  min-height: 26px;
  background: transparent;
  color: var(--fg);
  border-radius: 8px;
  padding: 2px 14px;
  font-size: 12px;
  font-family: inherit;
  cursor: pointer;
}
.diff-mode-switch button.on{
  background: var(--segment-on);
  box-shadow: var(--segment-shadow);
  font-weight: 600;
}
.diff-sign{
  flex: 0 0 14px;
  color: var(--fg-dim);
  user-select: none;
}
.diff-no{
  flex: 0 0 38px;
  text-align: right;
  padding-right: 8px;
  color: var(--fg-dim);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  user-select: none;
}
.diff-code{
  flex: 1;
  min-width: 0;
}
.diff-body-side .diff-side-head{
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 0;
  padding: 5px 16px;
  color: var(--fg-faint);
  font-size: 12px;
  border-bottom: 1px solid var(--line-soft);
  position: sticky;
  top: 0;
  z-index: 2;
  background: var(--dialog-surface);
}
.diff-side-head span + span{
  border-left: 1px solid var(--line-soft);
  padding-left: 12px;
}
.diff-side-row{
  display: grid;
  grid-template-columns: 1fr 1fr;
}
.diff-cell{
  display: flex;
  align-items: baseline;
  padding: 1px 10px 1px 6px;
  white-space: pre-wrap;
  word-break: break-all;
  font-family: var(--ui-mono);
  font-size: 12.5px;
  line-height: 1.55;
  min-width: 0;
  color: var(--fg);
}
.diff-cell + .diff-cell{
  border-left: 1px solid var(--line-soft);
}
.diff-empty-cell{
  background: color-mix(in srgb, var(--fg) 3%, transparent);
}
/* 行内轻语法高亮四类，颜色取主题变量，深浅主题各有一份 */
.hl-kw{ color: var(--text-blue); font-weight: 500; }
.hl-str{ color: var(--text-green); }
.hl-com{ color: var(--fg-dim); font-style: italic; }
.hl-num{ color: var(--text-amber); }
.img-menu-backdrop{
  position: fixed;
  inset: 0;
  z-index: 300;
}
.img-menu{
  position: fixed;
  width: 180px; /* 模板里按这个宽度把菜单留在屏幕内 */
  background: var(--material);
  -webkit-backdrop-filter: var(--material-blur);
  backdrop-filter: var(--material-blur);
  border-radius: var(--menu-radius);
  padding: 6px;
  box-shadow: var(--menu-shadow);
}
.img-menu-item{
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 32px;
  text-align: left;
  padding: 5px 10px;
  border: none;
  background: transparent;
  color: var(--fg);
  font-size: 13px;
  border-radius: 7px;
  cursor: pointer;
}
.img-menu-item:is(:hover, :focus-visible){
  color: #fff;
  background: var(--primary-fill);
  outline: 2px solid transparent; /* 高对比度模式会抹掉蓝底，由它画出停在哪一行 */
  outline-offset: -2px;
}
.ov-modal{
  max-width: 880px;
}
.ov-body{
  max-height: 56vh;
  overflow-y: auto;
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
}
.ov-row{
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 40px;
  padding: 5px 8px;
  border-radius: 8px;
  cursor: pointer;
  font-size: 13px;
  color: var(--fg);
}
.ov-row:hover{
  background: color-mix(in srgb, var(--fg) 4%, transparent);
}
.ov-row.disabled{
  color: var(--fg-dim);
  cursor: not-allowed;
}
.ov-op{
  flex-shrink: 0;
  width: 16px;
  height: 16px;
  color: var(--fg-dim);
}
.ov-op :deep(svg){ display: block; }
.ov-time{
  flex-shrink: 0;
  color: var(--fg-faint);
  font-size: 11px;
  font-family: var(--ui-mono);
}
.ov-path{
  overflow-wrap: anywhere;
  flex: 1;
  min-width: 0;
  font-family: var(--ui-mono);
  font-size: 12.5px;
}
.ov-nobak{
  color: var(--fg-faint);
  font-size: 12px;
}
.ov-foot{
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 12px 16px;
  border-top: 1px solid var(--line-soft);
}
.ov-count{
  color: var(--fg-dim);
  font-size: 12px;
}
.ov-revert-all{
  flex: none;
  min-height: 34px;
  border: 0;
  background: var(--primary-fill);
  color: #fff;
  border-radius: var(--button-radius);
  padding: 6px 18px;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
}
.ov-revert-all:hover:not(:disabled){
  background: var(--primary-hover);
}
.ov-revert-all:disabled{
  opacity: 0.5;
  cursor: not-allowed;
}
/* 窄屏放不下「时间 + 路径 + 三四个按钮」：路径占满第一行，按钮换到下一行靠右。 */
@media (max-width: 640px) {
  .diff-tool-btn{ padding-inline: 10px; }
  .diff-mode-switch button{ padding-inline: 11px; }
  .ov-row{ flex-wrap: wrap; }
  .ov-path{ flex-basis: calc(100% - 100px); }
  .ov-path + .ov-act, .ov-nobak{ margin-left: auto; }
}
@media (hover: none) {
  .diff-close{ width: 40px; height: 40px; }
  .diff-tool-btn, .ov-act, .diff-copy-path, .diff-mode-switch button, .ov-revert-all{ min-height: 40px; }
  .img-menu-item{ min-height: 44px; }
}
</style>
