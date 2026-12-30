<script setup lang="ts">
// T53（2026-09-03）从 StudioEditor.vue 拆出：片段右键菜单 + 素材右键菜单（双双 Teleport 到 body·碎片根组件）。
// 模板与样式逐字节迁入；菜单动作族在父级，经 inject 取用。
import { inject } from 'vue';
import { STUDIO_CLIP_MENUS_CTX } from './ctx';
import LineIcon from './LineIcon.vue';
const {
  clipMenu, materialMenu, clipMenuIsText, clipMenuIsImage, clipMenuMuted, clipMenuCanSplit, canDetachAudio,
  clipMenuAct, closeClipMenu, closeMaterialMenu, deleteMaterialFromMenu, downloadMaterialFromMenu, detachAudioTitle,
  ttsBusy, i2vBusy, illustrateBusy, opBusy,
} = inject(STUDIO_CLIP_MENUS_CTX)!;
</script>

<template>
    <Teleport to="body">
      <div
        v-if="clipMenu"
        class="se-clipmenu-backdrop"
        @pointerdown="closeClipMenu"
        @wheel="closeClipMenu"
        @contextmenu.prevent="closeClipMenu"
      >
        <div class="se-clipmenu" :style="{ left: clipMenu.x + 'px', top: clipMenu.y + 'px' }" @pointerdown.stop @contextmenu.prevent.stop>
          <button v-if="clipMenu.kind === 'text'" class="se-clipmenu-item" @click="clipMenuAct('editText')" title="改这句字幕的文字（光标直接落进文字框）"><LineIcon name="edit" />编辑文字</button>
          <!-- 智能一键动作（用户 2026-07-16）：右键字幕→一键配音/一键配图；右键图片→一键图生视频（图生视频会把图 + 当初为它配图那句字幕一起交给视频大模型）。都复用属性面板同一套动作、内部防重复点，进度在右侧属性面板里显。 -->
          <button v-if="clipMenuIsText" class="se-clipmenu-item" :disabled="ttsBusy !== ''" @click="clipMenuAct('voiceover')" title="把这句字幕念成配音、落到音频轨（对齐这句字幕出现的时刻）。需先在「模型」里配语音合成大模型（没配会如实提示、不假装出声）"><LineIcon name="sound" />一键配音</button>
          <button v-if="clipMenuIsText" class="se-clipmenu-item" :disabled="illustrateBusy !== ''" @click="clipMenuAct('illustrate')" title="按这句字幕的意思生成一张配图、作画中画叠到主画面上。需先在「模型」里配生图大模型（没配会如实提示、不假装出图）"><LineIcon name="image" />一键配图</button>
          <button v-if="clipMenuIsImage" class="se-clipmenu-item" :disabled="i2vBusy !== ''" @click="clipMenuAct('imageToVideo')" title="把这张图当首帧、让画面自然动起来生成一小段视频，落到叠加视频轨、摆在这张图原来的位置。若这张图来自某句字幕「一键配图」，生成时会把图和那句字幕一起交给视频大模型。需先在「模型 → 视频」里配支持图生视频的大模型（没配会如实提示、不假装出片）。视频生成较慢，请耐心等一会儿"><LineIcon name="video" />一键图生视频</button>
          <!-- 自动剪掉停顿（用户 2026-07-17：右键视频片段也能触发·与右侧属性面板同一个 doAutocut）：对整段原录像另存一段剪好的新成片、不改动时间线；进度与结果就近显在右侧属性面板里。 -->
          <button v-if="clipMenu.kind === 'video' && !clipMenuIsImage" class="se-clipmenu-item" :disabled="!!opBusy" @click="clipMenuAct('autocut')" title="自动识别整段原录像里「静音且静止」的停顿废片剪掉、拼成更紧凑的成片（没有明显停顿会如实告知·不产假成片）·纯剪辑不需要任何大模型，一直可用。它另存一段剪好的新成片、不改动时间线，进度与结果显示在右侧属性面板里。"><LineIcon name="scissors" />{{ opBusy === 'autocut' ? '剪辑中…' : '自动剪掉停顿' }}</button>
          <div v-if="clipMenuIsText || clipMenuIsImage || (clipMenu.kind === 'video' && !clipMenuIsImage)" class="se-clipmenu-sep"></div>
          <button class="se-clipmenu-item" :disabled="!clipMenuCanSplit" @click="clipMenuAct('split')" :title="clipMenuCanSplit ? '在播放头（红线）处把这段一刀两断' : '先把播放头（红线）移到这段上面，才能从那一刻切开'"><LineIcon name="scissors" />在播放头处分割</button>
          <button class="se-clipmenu-item" @click="clipMenuAct('duplicate')" title="原样复制一份、接在这段后面（效果 / 画中画位置一并带过）"><LineIcon name="copy" />复制一份</button>
          <button v-if="clipMenu.kind === 'video' && !clipMenuIsImage" class="se-clipmenu-item" :disabled="!canDetachAudio" @click="clipMenuAct('detachAudio')" :title="detachAudioTitle()"><LineIcon name="music" />音频分离</button>
          <button v-if="clipMenu.kind === 'video' || clipMenu.kind === 'audio'" class="se-clipmenu-item" @click="clipMenuAct('toggleMute')" :title="clipMenuMuted ? '恢复这段的声音' : '去掉这段的声音（导出真静音·可撤销）'"><LineIcon :name="clipMenuMuted ? 'sound' : 'mute'" />{{ clipMenuMuted ? '恢复声音' : '去掉声音' }}</button>
          <div class="se-clipmenu-sep"></div>
          <button class="se-clipmenu-item se-clipmenu-danger" @click="clipMenuAct('delete')" title="删掉这段·留出空位（可撤销找回）"><LineIcon name="trash" />删除</button>
          <button class="se-clipmenu-item se-clipmenu-danger" @click="clipMenuAct('rippleDelete')" title="删掉并让后面的片段左移补位·不留空档（可撤销找回）"><LineIcon name="ripple" />波纹删除</button>
        </div>
      </div>
    </Teleport>

    <!-- 素材·右键菜单（用户 2026-07-17：导入的素材可右击删除）：复用 se-clipmenu 那套样式；Teleport 到 body 盖满整屏，点空白 / 滚滚轮 / Esc / 再右键 都关掉。只对导入 / 生成的素材出现（本次录像 / 摄像头不可删、不弹）。 -->
    <Teleport to="body">
      <div
        v-if="materialMenu"
        class="se-clipmenu-backdrop"
        @pointerdown="closeMaterialMenu"
        @wheel="closeMaterialMenu"
        @contextmenu.prevent="closeMaterialMenu"
      >
        <div class="se-clipmenu" :style="{ left: materialMenu.x + 'px', top: materialMenu.y + 'px' }" @pointerdown.stop @contextmenu.prevent.stop>
          <button class="se-clipmenu-item" @click="downloadMaterialFromMenu" title="把这条素材原样保存到本机（导入的原件 / 生成的图都能下）"><LineIcon name="download" />下载素材</button>
          <button class="se-clipmenu-item se-clipmenu-danger" @click="deleteMaterialFromMenu" title="从素材库删掉这条素材·并连带删掉它在时间线上引用到的所有片段（可撤销找回）"><LineIcon name="trash" />删除素材</button>
        </div>
      </div>
    </Teleport>
</template>

<style scoped>
/* 片段和素材的右键菜单。整屏透明遮罩接住「点空白处就关」，菜单浮在光标处。 */
.se-clipmenu-backdrop { position: fixed; inset: 0; z-index: 5000; }
.se-clipmenu {
  position: fixed; min-width: 208px; padding: 5px;
  border-radius: var(--menu-radius); background: var(--material);
  -webkit-backdrop-filter: var(--material-blur); backdrop-filter: var(--material-blur);
  box-shadow: var(--menu-shadow);
  display: flex; flex-direction: column;
}
.se-clipmenu-item {
  display: flex; align-items: center; gap: 8px; min-height: 31px;
  padding: 4px 12px; border: 0; background: transparent; color: var(--fg);
  font-size: 13px; text-align: left; border-radius: 7px; cursor: pointer; white-space: nowrap;
}
.se-clipmenu-danger { color: var(--danger); }
/* 透明的轮廓平时看不见。Windows 高对比度模式会抹掉蓝底，由它画出停在哪一行。 */
.se-clipmenu-item:is(:hover, :focus-visible):not(:disabled) { background: var(--primary-fill); color: #fff; outline: 2px solid transparent; outline-offset: -2px; }
.se-clipmenu-danger:is(:hover, :focus-visible):not(:disabled) { background: var(--danger-fill); }
.se-clipmenu-item:disabled { opacity: .45; cursor: not-allowed; }
.se-clipmenu-sep { height: 1px; margin: 5px 12px; background: var(--line-soft); }
@media (hover: none) {
  .se-clipmenu-item { min-height: 40px; }
}
</style>
