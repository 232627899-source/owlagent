<script setup lang="ts">
// 预览画布和播放控件。播放器时钟和同步逻辑由 StudioEditor 管理。
import { computed, inject } from 'vue';
import { STUDIO_PREVIEW_CTX } from './ctx';
import { prevEdge, nextEdge } from '../../utils/timeline';
import { fmtHold, fmtTimeMs } from '../../utils/studioformat';
import { studioPreviewSrc } from '../../api/studio';
import LineIcon from './LineIcon.vue';
const ctx = inject(STUDIO_PREVIEW_CTX)!;
const {
  project, playhead, playing, previewMuted, previewRate, loopPlay, isFullscreen,
  activeVideoIdx, activeSrcUrl, activeHasAudio, cropMode, selectedClipId,
  canvasFit, canvasPoster, sourceMissing, verticalOn, showBlurBg,
  previewBeautify, previewBoomerang, previewContentTransform, previewFadeOpacity, previewFreezeHold, previewProgress,
  timelineTotal, activeOverlays, activeAudios, activeSubCues, activeBaseHandle, activeClipMuted,
  baseImageFrame, cropOverlay, stageStyle, previewVideoStyle, STANDBY_HIDE,
  registerAudioEl, registerOverlayEl, syncPreviewMedia,
  togglePlay, toggleMute, toggleFullscreen, toggleVertical, mirrorPreviewBg, cycleRate, seekTo, applySeek,
  onTimeUpdate, onPreviewPause, onPreviewEnded, onPreviewMediaError, onPreviewMeta,
  beginBoxDrag, beginCropDrag, beginSubDrag,
} = ctx;

// 播放时的 cue 只包含当前一行。全文按片段读取，播放头移动时不必反复扫描字幕轨。
const subtitleText = computed(() => {
  const text = new Map<string, string>();
  for (const track of project.value.tracks) {
    if (track.kind !== 'text') continue;
    for (const clip of track.clips) text.set(clip.id, clip.text ?? '');
  }
  return text;
});

// 字幕内容变化、字体加载和舞台缩放都会改变字框尺寸。按实际边框更新范围，旧工程也能安全打开。
const captionSizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver((entries) => {
  for (const entry of entries) {
    const box = entry.borderBoxSize?.[0];
    const el = entry.target as HTMLElement;
    el.style.setProperty('--half-caption-w', ((box?.inlineSize ?? el.offsetWidth) / 2) + 'px');
    el.style.setProperty('--half-caption-h', ((box?.blockSize ?? el.offsetHeight) / 2) + 'px');
  }
});
const vCaptionBounds = {
  mounted(el: HTMLElement) { captionSizes?.observe(el, { box: 'border-box' }); },
  beforeUnmount(el: HTMLElement) { captionSizes?.unobserve(el); },
};

function previewCueStyle({ text, cssStyle, free }: (typeof activeSubCues.value)[number]) {
  const units = Array.from(text).length + 1.4;
  const style = { ...cssStyle, fontSize: `max(clamp(8px, 6.25cqw, 12px), min(${cssStyle.fontSize}, 91cqw / ${units}))` };
  if (free) {
    style.left = `clamp(min(50%, var(--half-caption-w, 0px) + 2%), ${cssStyle.left}, 98% - var(--half-caption-w, 0px))`;
    style.top = `clamp(min(50%, var(--half-caption-h, 0px) + 2%), ${cssStyle.top}, 98% - var(--half-caption-h, 0px))`;
  }
  return style;
}
</script>

<template>
      <section :ref="ctx.previewSectionEl" class="se-preview">
        <div :ref="ctx.stageEl" class="se-stage" :style="stageStyle" @click="togglePlay" title="点视频画面＝选中可拖动改大小；点画面外的空白处或按空格键＝播放 / 暂停">
          <!-- 美化衬底（所见即所得）：勾了「美化衬底」时铺一层柔和深蓝紫衬底垫底，前景画面随之等比缩进露出四周边距，与导出一致。 -->
          <div v-if="previewBeautify" class="se-fx-beautify-bg" aria-hidden="true"></div>
          <!-- 模糊铺满预览：同一画面放大裁满整块画布 + 高斯模糊，垫在前景之后填留白（所见即所得，与导出口径一致）。跟随前景时钟，见 mirrorPreviewBg。 -->
          <video
            v-if="showBlurBg"
            :ref="ctx.previewBgEl"
            :src="studioPreviewSrc(activeSrcUrl)"
            class="se-preview-bg"
            muted
            playsinline
            aria-hidden="true"
            @loadeddata="mirrorPreviewBg"
            @error="onPreviewMediaError(activeSrcUrl, $event)"
          ></video>
          <!-- 智能海报衬底（所见即所得·主流剪辑式「美化留白」）：铺在整块画布最底层（z=0）；底轨视频（等比缩进·四周留黑边，或被拖成画中画小窗后浮在其上）与画中画小窗照旧盖在其上，
               海报只从四周没被盖住的空白透出来，让视频、画中画与背景自然融为一体。海报按画布比例生成、object-fit:cover 铺满不留缝。
               只在 contain（有留白）时露出——与导出口径完全一致（引擎也只在 contain 把海报烧进留白）；cover/blur 天生铺满、海报无处可露故不显。
               拖动底轨主视频改位/缩放时海报照旧衬在其后（不再随「有段带框」就整片消失）——这样把主视频拖小、四周空白处就露出这张智能海报当背景。 -->
          <img
            v-if="canvasPoster && canvasFit === 'contain'"
            :src="canvasPoster"
            class="se-canvas-poster"
            aria-hidden="true"
            draggable="false"
          />
          <!-- 底轨预览 A/B 双播放器（用户 2026-07-20 真机坑「剪辑后预览跨分割点会卡」）：
               两台 <video> 轮流当班——一台正播当前段，另一台在后台提前 seek 到下一段入点（预缓冲/解码），
               段尾直接换班、不再临时 seek（临时 seek 要等新位置解码，正是跨段卡顿的根）。src 一律命令式管理（双机轮换不受声明式绑定干扰）。 -->
          <video
            :ref="ctx.previewEl"
            class="se-preview-video"
            :style="[previewVideoStyle, activeVideoIdx === 0 ? null : STANDBY_HIDE]"
            playsinline
            :muted="previewMuted || activeClipMuted"
            @timeupdate="onTimeUpdate"
            @seeked="mirrorPreviewBg"
            @loadedmetadata="onPreviewMeta"
            @play="playing = true"
            @pause="onPreviewPause"
            @ended="onPreviewEnded"
          ></video>
          <video
            ref="previewNext"
            class="se-preview-video se-preview-video-standby"
            :style="[previewVideoStyle, activeVideoIdx === 1 ? null : STANDBY_HIDE]"
            playsinline
            muted
            preload="auto"
            @timeupdate="onTimeUpdate"
            @seeked="mirrorPreviewBg"
            @play="playing = true"
            @pause="onPreviewPause"
            @ended="onPreviewEnded"
          ></video>
          <!-- 底轨静图片段（智能封面·用户 2026-07-20）：底轨 <video> 解不了静图——用 <img> 盖在两台播放器之上显示
               （与导出 -loop 成定长视频流同一张图·所见即所得）；播放推进交尾段同款定时时钟（静图没有播放时钟）。 -->
          <img
            v-if="baseImageFrame"
            :src="baseImageFrame.url"
            class="se-preview-video se-preview-baseimg"
            :style="previewVideoStyle"
            alt=""
            draggable="false"
          />
          <!-- 淡入淡出（所见即所得）：片头从黑淡入、片尾淡出到黑——黑遮罩按当前时刻算不透明度。
               ★必须只盖底轨画面（放在底轨层与画中画层之间）：导出只淡底轨这段、画中画不跟着淡——放错层会把画中画也盖住（与预览不一致的病根）。 -->
          <div v-if="previewFadeOpacity > 0" class="se-fx-fade" :style="{ opacity: previewFadeOpacity, transform: previewContentTransform || undefined }" aria-hidden="true"></div>
          <!-- 画中画小窗（所见即所得·多轨叠加）：每条叠加轨此刻活跃的片段各作一块小窗，按其归一叠加框绝对定位、按素材原始比例等比装框不变形（与导出/引擎口径一致），叠在底轨预览之上、字幕之下。
               跟随播放头同步取帧、与底轨同起同停（syncPreviewMedia）；预览里也放它自己的原声——与导出「各叠加层带原声混音」一致（所见即所得），
               这样「桌面录系统声、摄像头录你的话音」这类双轨录制，讲话声（在摄像头这条叠加轨）预览里也听得到，不再只有导出才有。
               全局静音（previewMuted）或这段挂了「去掉声音/来回循环」时才随之哑（ov.muted）。素材地址解析不出的片段直接不显（绝不摆黑窗糊弄）。 -->
          <template v-for="ov in activeOverlays" :key="ov.key">
            <!-- 裁过的叠加层（视频/图片同款·用户 2026-07-20 圆形视频拉伸的病根修复·与导出 crop→scale=decrease→overlay 框内居中逐像素对齐）：
                 框内居中 letterbox 视口(overflow:hidden) + 超大媒体平移·只露出选中矩形；圆形无显式裁时 effCrop 自动居中方形裁·绝不拉伸。
                 此刻正被裁剪的那张图不在这里渲染（下方裁剪层显整幅图 + 可拖裁剪框·避免同一张图叠两遍）。 -->
            <div
              v-if="ov.cropWrap && ov.id !== cropMode"
              class="se-preview-overlay se-preview-overlay-crop"
              :style="ov.boxStyle"
              aria-hidden="true"
            >
              <!-- 玻璃呼吸光挂视口（不挂外层方框）——box-shadow 跟着视口的 border-radius 走：圆形就围着圆、圆角围着圆角、矩形围着可见裁剪块（用户 2026-07-20「边框应该围着圆形而不是围着方形」）。
                   用纯阴影款 se-ov-glass-vp（不带 border）：视口 overflow:hidden+媒体按 padding-box 百分比定位，加 border 会把媒体挤偏 2px、破坏与导出的逐像素对齐。 -->
              <div class="se-crop-vp" :class="{ 'se-ov-glass-vp': ov.glass }" :style="ov.cropWrap">
                <video
                  v-if="ov.kind === 'video'"
                  :ref="(el) => registerOverlayEl(ov.key, el)"
                  :src="ov.purl"
                  :style="ov.cropImg"
                  class="se-crop-vp-img"
                  :muted="previewMuted || ov.muted"
                  playsinline
                  aria-hidden="true"
                  @loadeddata="syncPreviewMedia"
                  @loadedmetadata="syncPreviewMedia"
                  @error="onPreviewMediaError(ov.url, $event)"
                ></video>
                <img v-else :src="ov.url" :style="ov.cropImg" class="se-crop-vp-img" draggable="false" />
              </div>
            </div>
            <!-- 没裁的视频叠加层：<video> 跟随播放头取帧、放原声（与导出各叠加层带原声混音一致）。 -->
            <video
              v-else-if="ov.kind === 'video'"
              :ref="(el) => registerOverlayEl(ov.key, el)"
              :src="ov.purl"
              :style="ov.style"
              class="se-preview-overlay"
              :class="{ 'se-ov-glass': ov.glass }"
              :muted="previewMuted || ov.muted"
              playsinline
              aria-hidden="true"
              @loadeddata="syncPreviewMedia"
              @loadedmetadata="syncPreviewMedia"
              @error="onPreviewMediaError(ov.url, $event)"
            ></video>
            <!-- 没裁的图片叠加层（绝大多数）：<img> objectFit:fill 拉伸铺满整只框·与导出没裁分支 scale=框宽:框高 逐像素对齐（用户 2026-07-18「等比例拉伸填满框」；缺省框＝素材原始比例故默认铺满恰好不变形）。 -->
            <img
              v-else-if="ov.id !== cropMode"
              :src="ov.url"
              :style="ov.style"
              class="se-preview-overlay se-preview-overlay-img"
              :class="{ 'se-ov-glass': ov.glass }"
              aria-hidden="true"
              draggable="false"
            />
          </template>
          <!-- 音频轨（字幕配音/配乐·所见即所得）：无画面的隐藏 <audio>，跟随播放头同步放声，与导出「各音频轨混进成片音轨」一致——
               这样字幕一键配音在预览里就听得到、不再只有导出才有。全局静音或本段挂「去掉声音」时随之哑（:muted）。地址解析不出的不渲染（绝不摆放不出声的空壳）。 -->
          <audio
            v-for="au in activeAudios"
            :key="'au-' + au.key"
            :ref="(el) => registerAudioEl(au.key, el)"
            :src="au.url"
            :muted="previewMuted || au.muted"
            @loadeddata="syncPreviewMedia"
            @loadedmetadata="syncPreviewMedia"
          ></audio>
          <!-- 底轨（主视频）拖拽把手（W6·主流剪辑式：主视频也能像画中画一样在预览里直接拖动缩放·用户 2026-07-17）：只要播放头处底轨有活跃片段就常驻这层把手——
               把手本体随时可抓拖（拖窗体＝移动·像画中画那样一按就拖），四角把手只在选中后冒出来（拖角＝缩放·可改比例·松手落定可撤销）。
               把手罩在「画面实际占的那只框」上（没拖过＝按素材原始比例的居中信箱框·横版录屏在竖版画布里就罩住中间那条），信箱四周黑边仍留给舞台「点空白＝播放/暂停」。
               @click.stop：点主视频只选中它、不连带播放/暂停（主流剪辑式）。四角内嵌（is-base），任何框大小都看得见抓得到。**放在画中画把手之前**：画中画把手在其后、绘制更靠上，多轨叠加时先抓到上层小窗。 -->
          <div
            v-if="activeBaseHandle"
            class="se-overlay-handle is-base"
            :class="{ 'is-selected': activeBaseHandle.selected }"
            :style="activeBaseHandle.boxStyle"
            @pointerdown.stop="beginBoxDrag($event, activeBaseHandle.id, 'move')"
            @click.stop
            title="按住主视频拖动＝移动画面；选中后拖四角＝缩放 / 改比例，可放大到超出画布、只看放大后的局部细节（按住 Shift 或点右侧「恢复原始比例」可还原·松手落定·可撤销）"
          >
            <template v-if="activeBaseHandle.selected">
              <span class="se-oh-corner se-oh-nw" @pointerdown.stop="beginBoxDrag($event, activeBaseHandle.id, 'nw')"></span>
              <span class="se-oh-corner se-oh-ne" @pointerdown.stop="beginBoxDrag($event, activeBaseHandle.id, 'ne')"></span>
              <span class="se-oh-corner se-oh-sw" @pointerdown.stop="beginBoxDrag($event, activeBaseHandle.id, 'sw')"></span>
              <span class="se-oh-corner se-oh-se" @pointerdown.stop="beginBoxDrag($event, activeBaseHandle.id, 'se')"></span>
            </template>
          </div>
          <!-- 画中画交互层（REQ 4e·预览里拖拽改位/缩放·主流剪辑式所见即所得）：盖在每块小窗上接住指针——拖窗体＝移动、拖四角＝缩放（松手落定·可撤销）。
               把手本体随时可抓（一按就拖·像画中画本该有的手感）；四角把手只在选中的那块显（避免多窗时满屏小方块）。@click.stop：点小窗只选中、不连带播放/暂停。层在字幕/淡入淡出之上（z=4），压着字幕也抓得到小窗。 -->
          <template v-for="ov in activeOverlays" :key="'oh-' + ov.key">
            <!-- 正在裁剪的这张图不显拖框把手（改由下方裁剪层接管·避免「拖窗把手」和「拖裁剪框」两套把手打架）。 -->
            <div
              v-if="ov.id !== cropMode"
              class="se-overlay-handle"
              :class="{ 'is-selected': ov.id === selectedClipId }"
              :style="ov.boxStyle"
              @pointerdown.stop="beginBoxDrag($event, ov.id, 'move')"
              @click.stop
              title="拖动＝移动画中画小窗；拖四角＝缩放 / 改比例，可放大到超出画布、只看放大后的局部细节（按住 Shift 或点右侧「恢复原始比例」可还原·松手落定·可撤销）"
            >
              <template v-if="ov.id === selectedClipId">
                <span class="se-oh-corner se-oh-nw" @pointerdown.stop="beginBoxDrag($event, ov.id, 'nw')"></span>
                <span class="se-oh-corner se-oh-ne" @pointerdown.stop="beginBoxDrag($event, ov.id, 'ne')"></span>
                <span class="se-oh-corner se-oh-sw" @pointerdown.stop="beginBoxDrag($event, ov.id, 'sw')"></span>
                <span class="se-oh-corner se-oh-se" @pointerdown.stop="beginBoxDrag($event, ov.id, 'se')"></span>
              </template>
            </div>
          </template>
          <!-- 进度条（所见即所得）：底部一条随播放从左填满的品牌蓝进度条 + 半透明底轨，与导出口径一致（字幕最后烧，故压在进度条之上）。 -->
          <div v-if="previewProgress >= 0" class="se-fx-progress" aria-hidden="true"><div class="se-fx-progress-bar" :style="{ width: (previewProgress * 100).toFixed(2) + '%' }"></div></div>
          <!-- 预览叠字（逐句所见即所得·多位并存 + 可拖可缩·用户 2026-07-18「字幕也要能在预览里拖动位置、拖四角缩放大小」）：
               顶部一句、底部一句可同时叠（档位定位）；拖过位置的字幕各摆各的（自由定位·可并存多条）。每句按**它自己的外观**渲染（颜色/字号/位置·所见即所得与导出成片一致）。
               整块字幕接住指针：拖字幕本体＝移到任意位置；点一下＝选中（冒出四角把手）；选中后拖四角＝以中心为轴放大 / 缩小。@click.stop 让点字幕只选中、不连带播放/暂停。松手落定、可撤销。此刻无字幕即不显。 -->
          <div
            v-for="cue in activeSubCues"
            :key="cue.clipId"
            v-caption-bounds
            class="se-subtitle"
            :class="['se-sub-c-' + cue.color, cue.free ? 'se-sub-free' : ('se-sub-p-' + cue.pos), { 'is-selected': cue.clipId === selectedClipId }]"
            :style="previewCueStyle(cue)"
            @pointerdown.stop="beginSubDrag($event, cue.clipId, 'move')"
            @click.stop
            title="拖动字幕调整位置，选中后拖动四角调整大小。预览折行不影响导出。"
          >{{ cue.text }}<template v-if="cue.clipId === selectedClipId"><span class="se-oh-corner se-oh-nw" @pointerdown.stop="beginSubDrag($event, cue.clipId, 'nw')"></span><span class="se-oh-corner se-oh-ne" @pointerdown.stop="beginSubDrag($event, cue.clipId, 'ne')"></span><span class="se-oh-corner se-oh-sw" @pointerdown.stop="beginSubDrag($event, cue.clipId, 'sw')"></span><span class="se-oh-corner se-oh-se" @pointerdown.stop="beginSubDrag($event, cue.clipId, 'se')"></span></template></div>
          <!-- 时间类效果的实时提示（所见即所得·如实不假装）：定格结尾/来回循环改的是「时长/放法」不是画面，浏览器里放不出那段时间，故播到该处即时打出「会发生什么」的角标；导出时引擎逐段真烧。 -->
          <div v-if="previewBoomerang || previewFreezeHold > 0" class="se-fx-timehints" aria-hidden="true">
            <div v-if="previewBoomerang" class="se-fx-timehint"><LineIcon name="repeat" /> 来回循环 · 正放接倒放（导出时长翻倍·自动静音）</div>
            <div v-if="previewFreezeHold > 0" class="se-fx-timehint"><LineIcon name="hold" /> 定格结尾 · 尾帧多停 {{ fmtHold(previewFreezeHold) }} 秒</div>
          </div>
          <!-- 图片在线实时裁剪层（用户 2026-07-18·仅图片画中画·非破坏）：点右侧「裁剪这张图」进入后，这层盖在这张图原本占的那只框上，显**整幅原图**（框内居中 letterbox）——
               上面一只可拖的裁剪框：拖框体＝移动选区、拖四角＝改选区大小；框外压一层暗罩（只留选中那块亮着）。框住的这块矩形（相对原图 0..1）就是导出/预览真正保留、放进画面的部分（原图零改动·随时可「恢复整幅」）。
               @pointerdown.stop：在裁剪层里按下只裁剪、绝不连带播放/暂停。层压最上（z 高于把手/字幕），裁剪时专注这张图。 -->
          <div v-if="cropOverlay" class="se-crop-edit" :style="cropOverlay.boxStyle" @pointerdown.stop @click.stop>
            <div :ref="ctx.cropAreaEl" class="se-crop-edit-area" :style="cropOverlay.areaStyle">
              <img :src="cropOverlay.url" class="se-crop-edit-img" draggable="false" aria-hidden="true" />
              <div
                class="se-crop-rect"
                :style="cropOverlay.rectStyle"
                @pointerdown.stop="beginCropDrag($event, 'move')"
                title="拖动＝移动裁剪选区；拖四角＝改选区大小。框住的这块就是最终保留、放进画面的部分（原图不改·可点右侧「恢复整幅」还原）"
              >
                <span class="se-crop-corner se-cc-nw" @pointerdown.stop="beginCropDrag($event, 'nw')"></span>
                <span class="se-crop-corner se-cc-ne" @pointerdown.stop="beginCropDrag($event, 'ne')"></span>
                <span class="se-crop-corner se-cc-sw" @pointerdown.stop="beginCropDrag($event, 'sw')"></span>
                <span class="se-crop-corner se-cc-se" @pointerdown.stop="beginCropDrag($event, 'se')"></span>
              </div>
            </div>
          </div>
          <div v-if="sourceMissing" class="se-src-missing" title="这份工程当初没随工程保存原始视频">
            <LineIcon class="se-src-missing-ico" name="film" />
            <span class="se-src-missing-txt">这份工程没保存原始视频，画面无法恢复；时间线结构（剪辑点/字幕）仍在。</span>
          </div>
          <!-- 锐化增清用的 SVG 卷积核（3×3 sharpen）：只作滤镜定义、不占位不可见；预览近似，真锐化仍在导出时由引擎 unsharp 完成。 -->
          <svg class="se-fx-defs" width="0" height="0" aria-hidden="true"><defs><filter id="se-sharpen"><feConvolveMatrix order="3" preserveAlpha="true" kernelMatrix="0 -1 0 -1 5 -1 0 -1 0"></feConvolveMatrix></filter></defs></svg>
        </div>
        <!-- 画布过窄时预览字幕会折行。单独显示原文，字幕进出时保持画布尺寸不变。 -->
        <div v-if="subtitleText.size" class="se-caption-slot">
          <details v-if="activeSubCues.length" class="se-caption-readout">
            <summary aria-label="当前字幕全文">
              <span class="se-cue-label">字幕</span>
              <span class="se-cue-less">收起字幕</span>
              <span class="se-cue">{{ activeSubCues.map(cue => cue.text).join(' · ') }}</span>
            </summary>
            <div :key="activeSubCues.map(cue => cue.clipId).join()" class="se-cue-full" tabindex="0">
              <div v-for="cue in activeSubCues" :key="cue.clipId">{{ subtitleText.get(cue.clipId) ?? cue.text }}</div>
            </div>
          </details>
        </div>
        <div class="se-transport" role="group" aria-label="预览控制">
          <div class="se-tp-head">
            <span class="se-tp-cluster">
              <button class="se-tp" type="button" @click="seekTo(0)" aria-label="回到片头" title="回到片头（Home）">
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5v14M19 5 9 12l10 7Z"/></svg>
              </button>
              <button class="se-tp" type="button" @click="seekTo(prevEdge(project, playhead))" aria-label="上一个剪辑点" title="上一个剪辑点（[）">
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 5-7 7 7 7"/></svg>
              </button>
              <button class="se-play" type="button" @click="togglePlay" :aria-label="playing ? '暂停' : '播放'" title="播放或暂停（空格键）">
                <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="playing ? 'M7 5h3v14H7zM14 5h3v14h-3z' : 'M7 5v14l11-7Z'" fill="currentColor"/></svg>
              </button>
              <button class="se-tp" type="button" @click="seekTo(nextEdge(project, playhead))" aria-label="下一个剪辑点" title="下一个剪辑点（]）">
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg>
              </button>
              <button class="se-tp" type="button" @click="seekTo(timelineTotal)" aria-label="跳到片尾" title="跳到片尾（End）">
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 5v14M5 5l10 7-10 7Z"/></svg>
              </button>
            </span>
            <span class="se-canvas-info">{{ project.canvas.width }}×{{ project.canvas.height }}</span>
            <button
              type="button" class="se-tp se-fs-btn"
              @click="toggleFullscreen"
              :title="isFullscreen ? '退出全屏（Esc）' : '全屏预览播放'"
              :aria-label="isFullscreen ? '退出全屏' : '全屏预览播放'"
            >
              <svg v-if="!isFullscreen" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M4 9V4h5 M15 4h5v5 M20 15v5h-5 M9 20H4v-5" />
              </svg>
              <svg v-else viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M9 4v5H4 M20 9h-5V4 M15 20v-5h5 M4 15h5v5" />
              </svg>
            </button>
          </div>
          <span class="se-time">
            <input class="se-time-input" type="number" min="0" step="0.1" :value="playhead.toFixed(1)"
              @change="applySeek(($event.target as HTMLInputElement).value)"
              aria-label="播放位置（秒）" title="输入秒数跳转" />
            <span class="se-time-sep">/ {{ fmtTimeMs(timelineTotal) }}</span>
          </span>
          <button class="se-tp" type="button" :aria-pressed="loopPlay" @click="loopPlay = !loopPlay"
            aria-label="循环播放" :title="loopPlay ? '关闭循环播放' : '开启循环播放'">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 3 3 3-3 3M18 6H7a4 4 0 0 0-4 4v2m6 9-3-3 3-3m-3 3h11a4 4 0 0 0 4-4v-2"/></svg>
          </button>
          <button class="se-tp se-tp-rate" type="button" :class="{ on: previewRate !== 1 }" @click="cycleRate"
            :aria-label="'预览倍速 ' + previewRate + ' 倍'" title="切换预览倍速，不影响导出">{{ previewRate }}×</button>
          <button v-if="activeHasAudio !== false" class="se-tp" type="button" :aria-pressed="previewMuted" @click="toggleMute"
            aria-label="预览静音" :title="previewMuted ? '恢复预览声音' : '预览静音，不影响导出'">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11 4 6 9H3v6h3l5 5Z"/>
              <path :d="previewMuted ? 'm16 10 5 5m0-5-5 5' : 'M15 9q3 3 0 6m3-9q6 6 0 12'"/></svg>
          </button>
          <button class="se-tp se-tp-vertical" type="button" :aria-pressed="verticalOn" @click="toggleVertical"
            :title="verticalOn ? '切回横屏预览和导出' : '切换为 9:16 竖屏，预览和导出均使用模糊背景填充'">竖屏</button>
        </div>
      </section>
</template>

<style scoped>
/* 打开的工程没随存源视频：预览区诚实提示 */
.se-src-missing {
  position: absolute; z-index: 2; left: 8%; right: 8%; bottom: 12%; display: flex; align-items: center;
  gap: 8px; padding: 9px 13px; background: var(--dialog-surface); box-shadow: var(--menu-shadow);
  border-radius: 12px; color: var(--fg); font-size: 13px; line-height: 1.5;
}
.se-src-missing-ico { font-size: 17px; color: var(--fg-dim); }
.se-preview { container-type: size; flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 18px; min-width: 0; background: color-mix(in srgb, black 5%, var(--page-bg)); }
.se-stage { container-type: inline-size; position: relative; max-width: 100%; max-height: 100%; background: #000; border-radius: 6px; overflow: hidden; box-shadow: 0 2px 14px var(--glass-shadow); display: flex; cursor: pointer; }
.se-preview-video { position: relative; z-index: 1; width: 100%; height: 100%; display: block; object-fit: contain; background: transparent; }
/* A/B 双播放器的备机：绝对叠在正班同一格（后台预 seek·visibility 隐藏但照缓冲解码·display:none 会停解码故不用） */
.se-preview-video-standby { position: absolute; inset: 0; }
/* 底轨静图片段（智能封面）：<img> 绝对叠在两台 <video> 之上显示（底轨播放器解不了静图·与导出 -loop 成视频流同一张图） */
.se-preview-baseimg { position: absolute; inset: 0; z-index: 2; }
/* 画中画「流动玻璃质感」边框（用户 2026-07-20）：一圈会呼吸流动的玻璃光晕（预览动画与导出同节奏——导出烧的亮环也按同一 3.2s 周期呼吸） */
.se-ov-glass { border: 2px solid rgba(255,255,255,.55); box-shadow: 0 0 14px 2px rgba(150,190,255,.55), inset 0 0 12px rgba(255,255,255,.22); animation: se-glass-flow 3.2s ease-in-out infinite; }
/* 裁剪视口款玻璃呼吸光（纯阴影·不带 border）：挂在裁剪视口上、跟着它的 border-radius 走——圆形/圆角的边框围着外形转而不是围着外方框（用户 2026-07-20）。
   不用 border 是因视口 overflow:hidden + 媒体按 padding-box 百分比定位，border 会把媒体挤偏 2px、破坏与导出的逐像素对齐。
   质感款（用户 2026-07-20「增加一些质感和高级感·不要看起来模糊不清」）：更实的高光环 + 收紧不糊的光晕 + ::after 内勾线
   （inset 阴影直接写视口会被媒体内容盖掉，写在浮于媒体之上的 ::after 罩层上则可见）——与导出成片的「高光棱线+深色勾线」刻面同款。 */
.se-ov-glass-vp { box-shadow: 0 0 0 2px rgba(255,255,255,.8), 0 0 10px 1px rgba(150,190,255,.45); animation: se-glass-flow-vp 3.2s ease-in-out infinite; }
.se-ov-glass-vp::after { content: ''; position: absolute; inset: 0; z-index: 1; border-radius: inherit; box-shadow: inset 0 0 0 1.5px rgba(10,26,64,.22), inset 0 0 5px rgba(255,255,255,.25); pointer-events: none; }
/* 全屏也为控制条保留空间，避免遮住画面和字幕。
   全屏时四周是黑的，浅色主题的深色字会看不见，控制条固定用浅字。 */
.se-preview:fullscreen {
  color-scheme: dark;
  --fg: #f5f5f7;
  --fg-dim: #bcbcc2;
  --chip-bg: #7676803d;
  --chip-hover: #76768057;
  --input-bg: #1a1a1c;
  --glass-border: #ffffff21;
  --action-ink: #74bbff;
  --dialog-surface: #242426;
  --page-bg: #1c1c1e;
  background: #000; color: var(--fg); padding: 8px;
}
.se-preview:fullscreen .se-stage { border-radius: 0; box-shadow: none; }
.se-preview:fullscreen .se-caption-slot { display: none; }
/* 画中画小窗（所见即所得·多轨叠加）：叠在底轨预览之上、字幕/淡入淡出/进度条之下——层序＝导出（先把画中画合成进画面，再套输出效果，字幕最后烧）。
   与底轨同 z-index=1、靠 DOM 次序压在其上（本块在底轨 <video> 之后、淡入淡出/进度条之前）；object-fit:fill 把画面拉伸填满整只框（用户 2026-07-18「画面要等比例拉伸填满框、别一直保持原尺寸比例」），
   与引擎 build_overlay_chain 没裁分支 scale=框宽:框高 逐像素对齐（所见即所得）；缺省框按素材原始比例定形（pipDefaultBox·用户 2026-07-17）故默认 fill 恰好不变形，用户把框拖成别的比例才按其意愿铺满。
   注：此处是**没裁**的画中画的兜底样式；裁过的图片走 .se-preview-overlay-crop（cropWrap 居中 letterbox·与引擎裁剪分支 decrease 对齐·另有其样式）。
   <video> 本体不吃指针（pointer-events:none）；拖拽改位/缩放交给上方的画中画交互层 se-overlay-handle（z=4）接管。 */
.se-preview-overlay { position: absolute; z-index: 1; object-fit: fill; background: transparent; border-radius: 2px; overflow: hidden; pointer-events: none; box-shadow: 0 1px 8px rgba(0, 0, 0, .45); }
/* 图片叠加层（品牌 LOGO / 一键配图）：不描方形投影，免得给（含透明背景的）图糊一圈矩形阴影。底色与视频画中画同为透明（等比装框的留白处露出底轨画面）。 */
.se-preview-overlay-img { box-shadow: none; }
/* 画中画交互层（REQ 4e·预览里拖拽改位/缩放）：盖在小窗上接住指针（拖窗体移动·拖四角缩放）；压在字幕/淡入淡出之上(z=4)，压着字幕也抓得到。
   平时透明只等指针；选中才描边 + 四角冒出把手（避免多窗满屏小方块）。 */
.se-overlay-handle { position: absolute; z-index: 4; box-sizing: border-box; cursor: move; pointer-events: auto; touch-action: none; }
.se-overlay-handle.is-selected { outline: 1.5px solid var(--primary-fill); outline-offset: -1px; box-shadow: 0 0 0 1px rgba(255, 255, 255, .35); }
.se-oh-corner { position: absolute; width: 12px; height: 12px; background: #fff; border: 1.5px solid var(--primary-fill); border-radius: 3px; pointer-events: auto; touch-action: none; box-shadow: 0 1px 4px rgba(0, 0, 0, .5); }
.se-oh-nw { left: -6px; top: -6px; cursor: nwse-resize; }
.se-oh-ne { right: -6px; top: -6px; cursor: nesw-resize; }
.se-oh-sw { left: -6px; bottom: -6px; cursor: nesw-resize; }
.se-oh-se { right: -6px; bottom: -6px; cursor: nwse-resize; }
/* 底轨（主视频）把手（W6·所有视频都能像画中画一样拖动缩放）：铺满画布时四角若外挑（-6px）会落在舞台裁切（overflow:hidden）之外看不见→四角一律内嵌 3px，保证任何框大小都看得见、抓得到。 */
.se-overlay-handle.is-base .se-oh-nw { left: 3px; top: 3px; }
.se-overlay-handle.is-base .se-oh-ne { right: 3px; top: 3px; }
.se-overlay-handle.is-base .se-oh-sw { left: 3px; bottom: 3px; }
.se-overlay-handle.is-base .se-oh-se { right: 3px; bottom: 3px; }
/* —— 图片在线实时裁剪（用户 2026-07-18·仅图片画中画·非破坏）—— */
/* 裁过的图片叠加层（预览·所见即所得）：外框不裁角（overflow:visible）——旋转在内层视口上、角落越出框也照显（与引擎旋转在裁后流上、不被框裁一致）；不描方形投影。 */
.se-preview-overlay-crop { overflow: visible; box-shadow: none; background: transparent; }
/* 框内 letterbox 视口：只露出选中那块矩形（overflow:hidden 由内联样式给·这里补底色透明 + 不吃指针）。 */
.se-crop-vp { background: transparent; pointer-events: none; }
/* 视口内超大平移的源图：平移只露选中块——必须解除全局 img{max-width:100%} 约束（宽/高常 >100%），否则被夹回 100% 就露多了。 */
.se-crop-vp-img { display: block; max-width: none; max-height: none; user-select: none; -webkit-user-drag: none; pointer-events: none; }
/* 裁剪编辑层（进入「裁剪」后·盖在这张图原本那只框上·压最上 z=6）：接住指针（拖裁剪框/四角），touch-action:none 防移动端滚动抢手势。 */
.se-crop-edit { position: absolute; z-index: 6; box-sizing: border-box; pointer-events: auto; touch-action: none; }
/* 整幅原图区域（框内 letterbox 居中·内联给 left/top/width/height）：overflow:hidden 把裁剪框外的暗罩剪在这块图内；描一圈浅边示意「这是整幅原图」。 */
.se-crop-edit-area { overflow: hidden; box-shadow: 0 0 0 1px rgba(255, 255, 255, .25) inset; }
.se-crop-edit-img { display: block; width: 100%; height: 100%; object-fit: fill; user-select: none; -webkit-user-drag: none; pointer-events: none; }
/* 裁剪框（内联给 left/top/width/height＝当前选区占整幅图的比例）：亮边框 + 向外 9999px 暗罩（被区域 overflow:hidden 剪成「只暗区域内、选区外」），拖框体＝移动选区。 */
.se-crop-rect { position: absolute; box-sizing: border-box; border: 1.5px solid var(--primary-fill); box-shadow: 0 0 0 9999px rgba(0, 0, 0, .5); cursor: move; pointer-events: auto; touch-action: none; }
.se-crop-corner { position: absolute; width: 14px; height: 14px; background: #fff; border: 1.5px solid var(--primary-fill); border-radius: 3px; pointer-events: auto; touch-action: none; box-shadow: 0 1px 4px rgba(0, 0, 0, .5); }
.se-cc-nw { left: -7px; top: -7px; cursor: nwse-resize; }
.se-cc-ne { right: -7px; top: -7px; cursor: nesw-resize; }
.se-cc-sw { left: -7px; bottom: -7px; cursor: nesw-resize; }
.se-cc-se { right: -7px; bottom: -7px; cursor: nwse-resize; }
/* 「模糊铺满」预览背景层：同画面裁满整块画布 + 高斯模糊，垫在前景之后填留白（放大一点点，避免模糊把边缘吃出缝）。 */
.se-preview-bg { position: absolute; inset: 0; z-index: 0; width: 100%; height: 100%; object-fit: cover; filter: blur(20px); object-view-box: inset(4.55%); pointer-events: none; }
/* 「智能海报」衬底层：按画布比例生成的一整张背景图，铺满整块画布垫在最底（z=0）；底轨视频/画中画盖在其上，海报只从四周空白透出来（主流剪辑式「美化留白」）。 */
.se-canvas-poster { position: absolute; inset: 0; z-index: 0; width: 100%; height: 100%; object-fit: cover; pointer-events: none; }
/* —— 所见即所得：挂效果的实时预览叠层（都不吃鼠标，点画面仍能播放/暂停）—— */
/* 美化衬底垫底层：柔和深蓝紫（与引擎 _BEAUTIFY_BG=0x1E1B2E 同色），前景画面随 previewContentTransform 等比缩进露出四周边距。 */
.se-fx-beautify-bg { position: absolute; inset: 0; z-index: 0; background: #1E1B2E; pointer-events: none; }
/* 淡入淡出黑遮罩：不透明度由 previewFadeOpacity 实时算（片头淡入/片尾淡出）；压在画面上、字幕之下。 */
.se-fx-fade { position: absolute; inset: 0; z-index: 1; background: #000; pointer-events: none; }
/* 进度条：底部半透明底轨 + 品牌蓝进度（与引擎 render_progress 同色 0x4F7CFF / black@0.38，厚度约画面高 1/90）；在淡入淡出之上、字幕之下。 */
.se-fx-progress { position: absolute; left: 0; right: 0; bottom: 0; z-index: 1; height: max(3px, 1.1%); background: rgba(0, 0, 0, 0.38); pointer-events: none; }
.se-fx-progress-bar { height: 100%; background: #4F7CFF; }
/* 锐化用 SVG 卷积核的定义容器：不占位、不可见。 */
.se-fx-defs { position: absolute; width: 0; height: 0; overflow: hidden; }
/* 时间类效果（定格结尾/来回循环）的实时角标：左上角竖排、压在字幕之上，如实标出「导出时这段会怎样」——不假装播那段时间。 */
.se-fx-timehints { position: absolute; left: 8px; top: 8px; z-index: 3; display: flex; flex-direction: column; gap: 6px; pointer-events: none; }
.se-fx-timehint { align-self: flex-start; background: rgba(0, 0, 0, 0.62); color: #eef1ff; font-size: 12px; line-height: 1.1; padding: 5px 9px; border-radius: 999px; border: 1px solid rgba(255, 255, 255, 0.16); white-space: nowrap; }
.se-subtitle {
  position: absolute; left: 50%; transform: translateX(-50%); z-index: 2;
  font-family: 'OwlSubtitle', var(--ui-font); font-weight: 400;
  box-sizing: border-box; width: max-content;
  max-width: 92%; padding: .2em .7em; border-radius: .23em;
  line-height: 1.4; text-align: center; overflow-wrap: anywhere; white-space: normal;
  pointer-events: auto; cursor: move; user-select: none; -webkit-user-select: none; touch-action: none;
}
/* 把手贴近上下边缘，避免遮挡短字幕。 */
.se-subtitle::before {
  content: ''; position: absolute; inset: 15% auto 15% 1px;
  width: max(2px, .115em); background: #eb3041; pointer-events: none;
}
.se-subtitle .se-oh-ne, .se-subtitle .se-oh-se { right: 0; }
.se-subtitle .se-oh-nw, .se-subtitle .se-oh-sw { left: 0; }
.se-subtitle .se-oh-ne, .se-subtitle .se-oh-nw { top: var(--se-handle-offset); }
.se-subtitle .se-oh-se, .se-subtitle .se-oh-sw { bottom: var(--se-handle-offset); }
@container (max-width: 200px) {
  .se-subtitle { text-wrap: balance; }
  .se-subtitle .se-oh-corner { width: 9px; height: 9px; }
}
.se-subtitle.is-selected { z-index: 3; outline: 1.5px solid var(--primary-fill); outline-offset: 2px; box-shadow: 0 0 0 1px rgba(0, 0, 0, .35); }
.se-caption-slot { width: min(100%, 600px); height: 30px; flex: none; }
.se-caption-readout { position: relative; color: var(--fg); font-size: 14px; }
.se-caption-readout summary {
  display: flex; align-items: center; justify-content: center; gap: 8px; height: 30px;
  list-style: none; cursor: pointer; border-radius: 7px; padding: 0 8px;
}
.se-caption-readout summary::-webkit-details-marker { display: none; }
.se-caption-readout summary:hover, .se-caption-readout[open] summary { background: var(--chip-bg); }
.se-cue-less, .se-caption-readout[open] :is(.se-cue, .se-cue-label) { display: none; }
.se-caption-readout[open] .se-cue-less { display: inline; }
.se-cue-label { color: var(--fg-dim); font-size: 12px; flex: none; }
.se-caption-readout summary::after {
  content: ''; width: 6px; height: 6px; flex: none; border: solid var(--fg-dim);
  border-width: 1.5px 1.5px 0 0; transform: translateY(2px) rotate(-45deg);
}
.se-caption-readout[open] summary::after { transform: translateY(-2px) rotate(135deg); }
.se-cue { white-space: nowrap; text-overflow: ellipsis; overflow: hidden; }
.se-cue-full {
  position: absolute; z-index: 12; bottom: 100%; width: 100%; max-height: min(32cqh, 140px);
  overflow: auto; overscroll-behavior: contain; padding: 8px 12px; box-sizing: border-box;
  background: var(--dialog-surface); border-radius: 12px; box-shadow: var(--menu-shadow);
  font-size: 15px; line-height: 1.6; overflow-wrap: anywhere; white-space: pre-wrap;
}
.se-transport { display: flex; flex-wrap: wrap; justify-content: center; max-width: 100%; align-items: center; gap: 8px; margin-top: 10px; color: var(--fg-dim); font-size: 13px; }
.se-tp-cluster { display: inline-flex; align-items: center; gap: 4px; }
.se-tp, .se-play {
  display: inline-grid; place-items: center; background: transparent; border: none; color: var(--fg);
  width: 34px; height: 34px; border-radius: var(--button-radius); padding: 0; cursor: pointer; font-size: 13px; line-height: 1;
}
.se-transport svg { width: 18px; height: 18px; stroke: currentColor; stroke-linecap: round; stroke-linejoin: round; stroke-width: 1.8; fill: none; }
.se-play { background: var(--chip-bg); width: 46px; }
.se-play:hover { background: var(--chip-hover); }
.se-tp-rate { width: 44px; background: var(--chip-bg); font-variant-numeric: tabular-nums; }
.se-tp-vertical { width: 48px; background: var(--chip-bg); }
.se-transport .se-tp:hover { background: var(--chip-hover); }
.se-transport .se-tp.on, .se-transport .se-tp[aria-pressed=true] { background: color-mix(in srgb, var(--primary-fill) 14%, var(--page-bg)); color: var(--action-ink); }
.se-time { display: inline-flex; align-items: center; gap: 6px; font-variant-numeric: tabular-nums; }
.se-time-input {
  width: 72px; height: 30px; background: var(--input-bg); border: 1px solid var(--glass-border); color: var(--fg);
  border-radius: var(--control-radius); padding: 3px 7px; text-align: right; font-variant-numeric: tabular-nums; font-size: 13px;
}
.se-time-input:focus { outline: none; border-color: color-mix(in srgb, var(--primary-fill) 70%, transparent); box-shadow: var(--focus-ring); }
.se-time-input::-webkit-inner-spin-button { appearance: none; margin: 0; }
.se-time-sep { color: var(--fg-dim); }
.se-canvas-info { color: var(--fg-dim); }

.se-stage {
  --controls: 52px;
  width: min(100%, calc((100cqh - var(--controls) - var(--readout, 0px)) * var(--se-ar)));
  flex: none;
}
.se-preview:not(:fullscreen) .se-stage:has(+ .se-caption-slot) { --readout: 30px; }
@media (max-width: 740px) {
  .se-preview { padding: 8px; }
}
.se-tp-head { display: contents; }
.se-canvas-info { order: 1; }
.se-fs-btn { order: 2; }
@container (max-width: 700px) {
  .se-stage { --controls: 86px; }
  .se-transport { display: grid; grid-template-columns: auto repeat(4, max-content); margin-top: 6px; font-size: 12px; gap: 6px; }
  .se-tp-head { grid-column: 1 / -1; display: flex; align-items: center; justify-content: space-between; gap: 4px; }
  .se-transport .se-time-input { width: 60px; height: 34px; }
  .se-transport .se-time { gap: 3px; }
}
@container (max-width: 330px) {
  .se-transport { column-gap: 4px; }
  .se-tp-cluster { gap: 2px; }
  .se-tp-cluster .se-tp { width: 30px; }
  .se-play { width: 42px; }
  .se-transport .se-time-input { width: 56px; padding: 3px 4px; }
}
/* 触屏上按钮加高，舞台多让出这一截，控制条不会被挤出去。 */
@media (hover: none) {
  .se-tp, .se-play, .se-transport .se-time-input { height: 40px; }
  .se-transport .se-time-input { font-size: 16px; }
  .se-stage { --controls: 58px; }
  @container (max-width: 700px) {
    .se-stage { --controls: 98px; }
  }
}

@keyframes se-glass-flow {
  0%, 100% { border-color: rgba(255,255,255,.55); box-shadow: 0 0 14px 2px rgba(150,190,255,.55), inset 0 0 12px rgba(255,255,255,.22); }
  50% { border-color: rgba(190,220,255,.9); box-shadow: 0 0 22px 5px rgba(190,220,255,.85), inset 0 0 16px rgba(200,225,255,.4); }
}
@keyframes se-glass-flow-vp {
  0%, 100% { box-shadow: 0 0 0 2px rgba(255,255,255,.8), 0 0 10px 1px rgba(150,190,255,.45); }
  50% { box-shadow: 0 0 0 2px rgba(225,240,255,.95), 0 0 14px 3px rgba(190,220,255,.7); }
}
/* 预览字幕字体＝导出烧录同一份（思源黑体/Noto Sans SC·开源可商用·随包内置）——字形/字宽与导出逐像素同源（用户铁律「导出必须与预览一致」） */
@font-face { font-family: 'OwlSubtitle'; src: url('/fonts/SourceHanSansCN-VF.woff2') format('woff2'); font-weight: 250 900; font-display: swap; }
/* 自由摆放的字幕（拖过位置·内联给 left/top/transform 把中心钉到 x,y）：定位全由内联接管，这里只声明缩放以中心为轴（与四角对称缩放、导出 \pos 同位一致）。 */
.se-sub-free { transform-origin: center center; }
/* 位置档：底部/顶部（对应 libass Alignment 2/8）——预览与导出口径一致；竖直安全区由 --se-sub-vmargin 驱动（竖版 24%·横版 6%·所见即所得），var 兜底 6% */
.se-sub-p-bottom { bottom: var(--se-sub-vmargin, 6%); }
.se-sub-p-top { top: var(--se-sub-vmargin, 6%); }
/* 颜色档：白/黄配深底深描边、黑配浅底浅描边（描边取对比色·任意画面都读得清，和引擎 _SUBTITLE_COLORS 同语义） */
/* 字幕描边与导出同款硬描边（libass BorderStyle=1·Outline 随字号缩放）：此前是柔和投影（导出是硬描边·观感不一致）。
   0.017em≈常规 2px/116px（导出 ScaledBorderAndShadow 随字号档缩放·与 em 相对描边同口径）；白/黄配深描边、黑配白描边（与引擎 _SUBTITLE_COLORS 同语义）。 */
.se-sub-c-white { color: #fff; background: rgb(13 19 26 / 72%); -webkit-text-stroke: 0.017em rgba(0, 0, 0, 0.9); text-shadow: none; }
.se-sub-c-yellow { color: #ffe000; background: rgb(13 19 26 / 72%); -webkit-text-stroke: 0.017em rgba(0, 0, 0, 0.9); text-shadow: none; }
.se-sub-c-black { color: #000; background: rgb(255 255 255 / 84%); -webkit-text-stroke: 0.017em rgba(255, 255, 255, 0.9); text-shadow: none; }


</style>
