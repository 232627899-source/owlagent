<script lang="ts">
// 剪辑器、图片标注、内置浏览器按钮上的线条小图标。通用的取 utils/icons，这里只补剪辑和绘图专用的，画法一致。
// 彩色表情在三个系统上长得不一样，和文字也对不齐，所以不用。
import { ICONS, line } from '../../utils/icons';

const speaker = '<path d="M4 9.5h3l4.5-3.6v12.2L7 14.5H4z"/>';

const LINE = {
  caption: line('<rect x="3" y="5" width="18" height="14" rx="2.6"/><path d="M7 11h2.5M12.5 11H17M7 15h5M15 15h2"/>'),
  crop: line('<path d="M6.5 2.5v13a2 2 0 0 0 2 2h13"/><path d="M2.5 6.5h13a2 2 0 0 1 2 2v13"/>'),
  undo: line('<path d="M8.5 4.5 4 9l4.5 4.5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>'),
  redo: line('<path d="M15.5 4.5 20 9l-4.5 4.5"/><path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13"/>'),
  ripple: line('<path d="M4 5v14M20.5 12h-12M13 7.5 8.5 12l4.5 4.5"/>'),
  magnet: line('<path d="M5 4h4.2v8a2.8 2.8 0 0 0 5.6 0V4H19v8a7 7 0 0 1-14 0zM5 8.5h4.2M14.8 8.5H19"/>'),
  minus: line('<path d="M5 12h14"/>'),
  mute: line(speaker + '<path d="m16 9.5 5 5M21 9.5l-5 5"/>'),
  level: line('<path d="M5 14v5M10 9v10M15 12v7M20 5v14"/>'),
  repeat: line('<path d="m16 3 3.5 3.5L16 10M19 6.5H8a4 4 0 0 0-4 4V12M8 21l-3.5-3.5L8 14M5 17.5h11a4 4 0 0 0 4-4V12"/>'),
  hold: line('<path d="M8.5 5v14M15.5 5v14"/>'),
  arrow: line('<path d="M5.5 18.5 18 6M9 5.5h9.5V15"/>'),
  box: line('<rect x="4" y="4.5" width="16" height="15" rx="2"/>'),
  letter: line('<path d="M5 7.5V5h14v2.5M12 5v14M9 19h6"/>'),
  back: line('<path d="m14.5 5.5-6.5 6.5 6.5 6.5"/>'),
  forward: line('<path d="m9.5 5.5 6.5 6.5-6.5 6.5"/>'),
  expand: line('<path d="M14 4.5h5.5V10M19.5 4.5 13.5 10.5M10 19.5H4.5V14M4.5 19.5 10.5 13.5"/>'),
  shrink: line('<path d="M19 10.5h-5.5V5M13.5 10.5 20 4M5 13.5h5.5V19M10.5 13.5 4 20"/>'),
  film: ICONS.film, convert: ICONS.convert, scissors: ICONS.scissors, wave: ICONS.wave, check: ICONS.check, close: ICONS.close,
  bulb: ICONS.expert, sparkle: ICONS.motion, palette: ICONS.palette, sound: ICONS.voice, clapper: ICONS.studio, trash: ICONS.trash,
  plus: ICONS.new, image: ICONS.image, music: ICONS.audio, video: ICONS.video, edit: ICONS.edit, copy: ICONS.copy,
  download: ICONS.download, refresh: ICONS.refresh, up: ICONS.up, down: ICONS.down,
};
export type LineIconName = keyof typeof LINE | 'busy';
</script>

<script setup lang="ts">
defineProps<{ name: LineIconName }>();
</script>

<template>
  <span v-if="name === 'busy'" class="line-ico se-export-spin" aria-hidden="true"></span>
  <span v-else class="line-ico" aria-hidden="true" v-html="LINE[name]"></span>
</template>

<style scoped>
/* 大小跟着字号走，按钮里不用再单独量。 */
.line-ico { flex: none; display: inline-block; width: 1.2em; height: 1.2em; vertical-align: -.24em; }
.line-ico :deep(svg) { display: block; width: 100%; height: 100%; }
.se-export-spin {
  width: 1.1em; height: 1.1em; box-sizing: border-box; border-radius: 50%;
  border: 2px solid color-mix(in srgb, var(--primary-fill) 24%, transparent); border-top-color: var(--primary-fill);
  animation: line-ico-spin .8s linear infinite;
}
@keyframes line-ico-spin { to { transform: rotate(360deg); } }
</style>
