<script setup lang="ts">
// T53（2026-09-03）从 StudioEditor.vue 拆出：底部多轨时间线（工具条/标尺/轨道/片段/画中画落区/播放头/框选）。
// 模板与样式逐字节迁入；播放时钟与拖拽族在父级，经 inject 取用。
import { inject } from 'vue';
import { STUDIO_TIMELINE_CTX } from './ctx';
import { clipLabel } from '../../utils/timeline';
import { hotkeyLabel } from '../../utils/platform';
import { fmtDur, fmtTime, fmtTimeMs } from '../../utils/studioformat';
import LineIcon from './LineIcon.vue';
const ctx = inject(STUDIO_TIMELINE_CTX)!;
const {
  project, playhead, pxPerSec, snapEnabled, contentWidthPx, ruler, marquee,
  dragMaterialId, dragOverTrackId, dragToNewTrack, noVideoOnTimeline,
  canUndo, canRedo, canSplit, canDelete, 
  px, isSelected, clipMaterialKind, beginDrag, editClip, openClipMenu,
  onTracksPointerDown, seekFromEvent, onTimelineWheel, onTrackDragOver, onTrackDrop, onOverlayLaneDrop,
  undo, redo, splitAtPlayhead, removeSelected, rippleDeleteSelected, zoomIn, zoomOut, zoomFit,
} = ctx;
</script>

<template>
    <div class="se-timeline">
      <div class="se-tl-tools">
        <button class="se-tl-btn" :disabled="!canUndo" @click="undo" :title="`撤销上一步（${hotkeyLabel('Mod+Z')}）`"><LineIcon name="undo" />撤销</button>
        <button class="se-tl-btn" :disabled="!canRedo" @click="redo" :title="`重做（${hotkeyLabel('Mod+Shift+Z')}）`"><LineIcon name="redo" />重做</button>
        <span class="se-tl-sep"></span>
        <button class="se-tl-btn" :disabled="!canSplit" @click="splitAtPlayhead" :title="`在播放头处把片段一刀两断（${hotkeyLabel('Mod+B')}）`"><LineIcon name="scissors" />分割</button>
        <button class="se-tl-btn" :disabled="!canDelete" @click="removeSelected" title="删除选中片段（留空位·Delete 键）"><LineIcon name="trash" />删除</button>
        <button class="se-tl-btn" :disabled="!canDelete" @click="rippleDeleteSelected" title="波纹删除：删掉并让其后片段左移补位"><LineIcon name="ripple" />波纹删除</button>
        <span class="se-tl-sep"></span>
        <button
          class="se-tl-btn"
          :class="{ on: snapEnabled }"
          @click="snapEnabled = !snapEnabled"
          :title="snapEnabled ? '吸附对齐已开——拖片段到边缘/播放头会自动咬合对齐（点这里关掉可自由微调）' : '吸附对齐已关——拖动自由落点、不咬合（点这里开启对齐）'"
        ><LineIcon name="magnet" />吸附</button>
        <div class="se-zoom">
          <button class="se-tl-btn" @click="zoomFit" title="缩放到正好铺满窗口：整条时间线一眼看全、不用横向滚动——哪怕再长的视频也全部看到">适应</button>
          <button class="se-tl-btn" @click="zoomOut" aria-label="缩小时间线" title="缩小时间线"><LineIcon name="minus" /></button>
          <span class="se-zoom-val" :title="`按住 ${hotkeyLabel('Mod')} 滚动鼠标滚轮，或触控板双指捏合＝对着光标缩放；普通滚轮＝左右滚动时间线`">{{ pxPerSec < 10 ? pxPerSec.toFixed(1) : Math.round(pxPerSec) }} px/s</span>
          <button class="se-tl-btn" @click="zoomIn" aria-label="放大时间线" title="放大时间线"><LineIcon name="plus" /></button>
        </div>
      </div>

      <div :ref="ctx.scrollEl" class="se-tl-scroll" @wheel="onTimelineWheel">
        <div class="se-tl-content" :style="{ width: contentWidthPx + 'px' }">
          <!-- 标尺（点它跳转播放头） -->
          <div class="se-ruler" @pointerdown="seekFromEvent">
            <div
              v-for="m in ruler"
              :key="m"
              class="se-tick"
              :style="{ left: px(m) + 'px' }"
            ><span class="se-tick-label">{{ fmtTime(m) }}</span></div>
          </div>

          <!-- 轨道 + 片段块（也是素材拖放落区：从素材面板把素材拖进来即接到主视频轨末尾） -->
          <div :ref="ctx.seTracksEl" class="se-tracks" :class="{ 'is-droptarget': dragMaterialId }" @pointerdown="onTracksPointerDown" @dragover="onTrackDragOver" @drop="onTrackDrop">
            <div
              v-for="track in project.tracks"
              :key="track.id"
              class="se-track"
              :class="{ 'is-drop-over': dragOverTrackId === track.id }"
              :data-kind="track.kind"
              :data-track-id="track.id"
            >
              <div
                v-for="clip in track.clips"
                :key="clip.id"
                class="se-clip"
                :class="{ on: isSelected(clip.id) }"
                :data-clip-id="clip.id"
                :style="{ left: px(clip.start) + 'px', width: px(clip.duration) + 'px' }"
                @pointerdown.stop="beginDrag($event, clip.id, 'move')"
                @dblclick.stop="editClip(clip.id, track.kind)"
                @contextmenu.stop.prevent="openClipMenu($event, clip.id, track.kind)"
                title="拖动片段体＝平移，也可上下拖到别的同类轨道（视频/画中画/图片在视频轨之间、音频在音频轨之间），拖到最下方空白处＝新建一条轨道放过去；拖两侧把手＝裁头/裁尾；双击＝编辑（字幕直接改文字）；右键＝操作菜单（分割/复制/去声/删除…）"
              >
                <span class="se-clip-handle se-clip-handle-l" @pointerdown.stop="beginDrag($event, clip.id, 'trim-l')" title="拖动裁掉片头"></span>
                <span class="se-clip-label">{{ clipLabel(track.kind, clip, clipMaterialKind(clip)) }}</span>
                <span v-if="px(clip.duration) > 54" class="se-clip-dur">{{ fmtDur(clip.duration) }}</span>
                <span class="se-clip-handle se-clip-handle-r" @pointerdown.stop="beginDrag($event, clip.id, 'trim-r')" title="拖动裁掉片尾"></span>
              </div>
            </div>
            <div v-if="noVideoOnTimeline && canUndo" class="se-tracks-empty">时间线上已没有视频片段了——按 {{ hotkeyLabel('Mod+Z') }} 撤销即可找回。</div>
            <!-- 框选矩形：在轨道空白处按住左键拖出，框到的片段一起选中（松手即消失）。 -->
            <div v-if="marquee" class="se-marquee" :style="{ left: marquee.x + 'px', top: marquee.y + 'px', width: marquee.w + 'px', height: marquee.h + 'px' }"></div>
          </div>

          <!-- 换轨拖拽·新建轨落区提示：把时间线片段往所有轨道下方的空白处拖，松手＝新建一条同类轨道把它放过去（主流剪辑式·用户 2026-07-16「也可以拖到更下面的轨道」）。仅在真拖到下方空白时点亮。 -->
          <div v-if="dragToNewTrack" class="se-newtrack-hint">＋ 松手＝新建一条轨道，把这段素材放到这里</div>

          <!-- 画中画落区：把素材拖到这条专用落区＝新建一条叠加轨、叠成 PiP 小窗（区别于拖到上方轨道＝接主视频轨末尾）。标签贴左常驻，放大/横向滚动也看得见。 -->
          <div
            class="se-overlay-lane"
            :class="{ 'is-droptarget': dragMaterialId }"
            @dragover="onTrackDragOver"
            @drop="onOverlayLaneDrop"
            title="把素材拖到这里，叠成画中画（新叠加轨·小窗叠在主画面上）"
          >
            <span class="se-overlay-lane-txt">拖入素材，添加画中画</span>
          </div>

          <!-- 播放头（红色竖线，覆盖标尺+轨道）＋顶端时间码徽标：放大/横向滚动时也能就地看清当前时刻 -->
          <div class="se-playhead" :style="{ left: px(playhead) + 'px' }">
            <span class="se-playhead-time">{{ fmtTimeMs(playhead) }}</span>
          </div>
        </div>
      </div>
    </div>
</template>

<style scoped>
/* 正拖着素材时整块亮一圈虚线，指明松手就接到这里 */
.se-tracks.is-droptarget { outline: 2px dashed var(--primary-fill); outline-offset: -2px; background: color-mix(in srgb, var(--primary-fill) 6%, transparent); }
/* 画中画落区：时间线最下方一条，松手就新建叠加轨。标签贴左常驻，横向滚动也看得见。平时和轨道同底，拖着素材时才亮出虚线。 */
.se-overlay-lane {
  position: relative; min-height: 34px; border-radius: 9px 0 0 9px; background: color-mix(in srgb, var(--fg) 3%, transparent); display: flex; align-items: center;
}
.se-overlay-lane.is-droptarget { outline: 2px dashed var(--primary-fill); outline-offset: -2px; background: color-mix(in srgb, var(--primary-fill) 10%, transparent); }
.se-overlay-lane-txt { position: sticky; left: 0; padding: 0 16px; color: var(--fg-dim); font-size: 12px; line-height: 1; white-space: nowrap; pointer-events: none; }
.se-overlay-lane.is-droptarget .se-overlay-lane-txt { color: var(--action-ink); }
/* 底部时间线 */
.se-timeline { flex: 0 0 auto; height: 258px; background: var(--page-bg); border-top: 1px solid var(--line-soft); display: flex; flex-direction: column; }
.se-tl-tools { display: flex; align-items: center; gap: 2px; padding: 6px 12px; }
.se-tl-btn { display: inline-flex; align-items: center; justify-content: center; gap: 5px; min-height: 30px; padding: 4px 10px; border: none; border-radius: var(--control-radius); background: transparent; color: var(--fg); font-size: 13px; cursor: pointer; }
.se-tl-btn:hover:not(:disabled) { background: var(--chip-bg); }
.se-tl-btn:disabled { opacity: .4; cursor: not-allowed; }
.se-tl-btn.on, .se-tl-btn.on:hover { background: color-mix(in srgb, var(--primary-fill) 14%, transparent); color: var(--action-ink); font-weight: 500; }
.se-tl-sep { width: 1px; height: 18px; margin: 0 6px; background: var(--line-soft); }
.se-zoom { margin-left: auto; display: flex; align-items: center; gap: 4px; }
.se-zoom-val { color: var(--fg-dim); font-size: 12px; font-variant-numeric: tabular-nums; min-width: 62px; text-align: center; }
/* 左边留出一条，与工具行对齐。留在滚动区外面，点标尺跳转算的位置不受影响。 */
.se-tl-scroll { flex: 1 1 auto; margin-left: 12px; overflow: auto; position: relative; }
.se-tl-content { position: relative; min-width: 100%; min-height: 100%; }
.se-ruler { position: relative; height: 26px; border-bottom: 1px solid var(--line-soft); cursor: pointer; }
.se-tick { position: absolute; bottom: 0; height: 9px; border-left: 1px solid var(--tile-line); }
.se-tick-label { position: absolute; left: 5px; bottom: 4px; line-height: 18px; font-size: 12px; color: var(--fg-dim); white-space: nowrap; }
.se-tracks { position: relative; padding: 4px 0; cursor: pointer; }
.se-tracks-empty { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; color: var(--fg-dim); font-size: 13px; text-align: center; padding: 0 16px; pointer-events: none; }
.se-track { position: relative; height: 52px; margin: 4px 0; border-radius: 9px 0 0 9px; background: color-mix(in srgb, var(--fg) 3%, transparent); }
/* 上下拖片段换轨时，正要落进去的那条轨整条亮起来 */
.se-track.is-drop-over { border-radius: 8px; outline: 2px dashed var(--primary-fill); outline-offset: -2px; background: color-mix(in srgb, var(--primary-fill) 10%, transparent); }
/* 拖到最下方空白处：提示松手会新建一条轨道 */
.se-newtrack-hint {
  min-height: 30px; margin-top: 4px; border-radius: 7px; display: flex; align-items: center; justify-content: center;
  border: 1px dashed var(--primary-fill); background: color-mix(in srgb, var(--primary-fill) 10%, transparent);
  color: var(--action-ink); font-size: 12px; white-space: nowrap; pointer-events: none;
}
/* 片段按种类分色：视频蓝、音频绿、字幕黄。底色由主题色调淡，两种主题下深字浅字都看得清。 */
.se-clip {
  --clip: var(--primary-fill);
  position: absolute; top: 4px; height: 44px; border-radius: 7px;
  background: color-mix(in srgb, var(--clip) 30%, var(--tile-bg));
  border: 2px solid transparent; box-sizing: border-box; overflow: hidden;
  display: flex; align-items: center; padding: 0 15px; cursor: grab; min-width: 3px;
  touch-action: none; user-select: none;
}
.se-track[data-kind="audio"] .se-clip { --clip: var(--ok); }
.se-track[data-kind="text"] .se-clip { --clip: var(--warn); }
.se-clip:active { cursor: grabbing; }
.se-clip.on { border-color: var(--action-ink); }
/* 框选矩形：不接指针，别挡住底下的片段 */
.se-marquee { position: absolute; z-index: 6; border: 1px solid var(--primary-fill); background: color-mix(in srgb, var(--primary-fill) 14%, transparent); border-radius: 3px; pointer-events: none; }
.se-clip-label { color: var(--fg); font-size: 12px; font-weight: 500; white-space: nowrap; pointer-events: none; }
.se-clip-dur { position: absolute; right: 15px; top: 50%; transform: translateY(-50%); font-size: 12px; color: var(--fg); font-variant-numeric: tabular-nums; pointer-events: none; }
/* 两侧把手：拖它裁头裁尾，拖片段中间是平移 */
.se-clip-handle {
  position: absolute; top: 0; bottom: 0; width: 9px; cursor: ew-resize; z-index: 2;
  background: color-mix(in srgb, var(--fg) 8%, transparent);
}
.se-clip-handle::after {
  content: ''; position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%);
  width: 2px; height: 16px; border-radius: 1px; background: color-mix(in srgb, var(--fg) 55%, transparent);
}
.se-clip-handle-l { left: 0; border-radius: 5px 0 0 5px; }
.se-clip-handle-r { right: 0; border-radius: 0 5px 5px 0; }
.se-clip:hover .se-clip-handle, .se-clip.on .se-clip-handle { background: color-mix(in srgb, var(--clip) 45%, transparent); }
.se-playhead { position: absolute; top: 0; bottom: 0; width: max-content; border-left: 2px solid var(--danger-fill); pointer-events: none; z-index: 5; }
.se-playhead-time { display: block; background: var(--danger-fill); color: #fff; font-size: 12px; line-height: 1; padding: 4px 6px; border-radius: 0 6px 6px 0; white-space: nowrap; font-variant-numeric: tabular-nums; }

@media(max-width: 1080px) {
  .se-timeline { height: clamp(220px, 33dvh, 268px); }
}
@media(max-width: 980px) {
  .se-tl-tools { display: flex; flex-wrap: wrap; justify-content: center; padding: 6px; gap: 4px; }
  .se-tl-btn { min-height: 34px; padding: 4px 8px; white-space: nowrap; }
  .se-zoom button { min-width: 36px; }
  .se-tl-sep { display: none; }
}
@media(max-width: 680px) {
  .se-zoom { margin: 0 auto; justify-content: center; flex-basis: 100%; }
  .se-tl-btn { padding-inline: 5px; }
  .se-tl-btn > .line-ico { display: none; } /* 窄屏只留文字，六个操作才排得进一行 */
  .se-zoom .line-ico { display: inline-block; }
}
@media(max-width: 380px) {
  .se-timeline { height: 244px; }
}
/* 手指点得准，工具行加高，时间线跟着加高，轨道露出来的部分不变。 */
@media (hover: none) {
  .se-tl-btn, .se-zoom button { min-height: 40px; min-width: 40px; }
  .se-timeline { height: 268px; }
}
@media (hover: none) and (max-width: 1080px) {
  .se-timeline { height: clamp(238px, calc(33dvh + 18px), 286px); }
}
</style>
