<script setup lang="ts">
// T53（2026-09-03）从 StudioEditor.vue 拆出：素材/字幕抽屉（素材导入/拖上轨 + 字幕四件套）。
// 模板与样式逐字节迁入；素材与字幕状态机在父级，经 inject 取用。父级 template v-else 壳保留（链不断）。
import { inject } from 'vue';
import { STUDIO_MATERIALS_DRAWER_CTX } from './ctx';
import { fmtTime } from '../../utils/studioformat';
import LineIcon from './LineIcon.vue';
const ctx = inject(STUDIO_MATERIALS_DRAWER_CTX)!;
const {
  activeTool, materials, selectedMaterialId, materialNote,
  autosubNote, autosubTranscript, batchSubText, batchSubNote,
  ttsBatchBusy, ttsBatchProgress, ttsBusy, ttsNote,
  noAudioHintTail, showNoAudioWarning,
  thumbUndrawable, markThumbUndrawable, materialDeletable, materialRes,
  pickMaterialFile, selectMaterial, addTextAtPlayhead, addAllSubtitles, onMaterialDragEnd,
  onMaterialDragStart, onMaterialFilePicked, openMaterialMenu,
  appendMaterialToTimeline, appendMaterialAsOverlay, doAutoSubtitle, voiceoverAllCues,
  opBusy, opErr, opStage,
} = ctx;
</script>

<template>
          <div class="se-left-head">{{ activeTool }}</div>
          <div v-if="activeTool === '素材'" class="se-materials">
            <!-- 导入本机视频 / 图片 / 音频当素材（用户 2026-07-18：不论什么图片/音频/视频格式都要能导入、能识别）：读真实分辨率/时长登记进素材库，出一张可拖的卡；拖到下方时间线即接上一段。 -->
            <button class="se-import" @click="pickMaterialFile" title="从本机选视频 / 图片 / 音频加进素材库（可多选·任意常见格式都能导入识别）"><LineIcon name="plus" />导入素材</button>
            <!-- accept 用三类通配符打底、再补上常缺 MIME 的容器/图片/音频扩展名（.mkv/.rmvb/.heic/.flac 等），确保各种格式都选得到；选进来后按真实探测识别类型（见 detectMediaKindAndMeta）。multiple＝一次可选多个。 -->
            <input :ref="ctx.materialFileInput" type="file" accept="video/*,image/*,audio/*,.mkv,.flv,.rmvb,.rm,.vob,.m2ts,.mts,.ts,.ogv,.f4v,.3gp,.webm,.heic,.heif,.avif,.tif,.tiff,.jfif,.flac,.ape,.opus,.amr,.aiff,.aif,.wma,.mid,.midi,.m4a,.oga" multiple class="se-hidden-file" @change="onMaterialFilePicked" />
            <div
              v-for="m in materials"
              :key="m.id"
              class="se-material"
              :class="{ on: selectedMaterialId === m.id }"
              draggable="true"
              @dragstart="onMaterialDragStart($event, m.id)"
              @dragend="onMaterialDragEnd"
              @click="selectMaterial(m.id)"
              @contextmenu="openMaterialMenu($event, m.id)"
              :title="m.name + '（拖到下方时间线即接上一段，或点右下角＋' + (materialDeletable(m.id) ? '；右击可下载/删除' : '') + '）'"
            >
              <div class="se-material-thumb" :class="{ 'is-img': m.kind === 'image' }">
                <!-- 图片素材（品牌 LOGO / 一键配图 / 导入的图片）用 <img> 显示：<video> 解不了 PNG 会整块显黑，且 LOGO 本是透明背景，故 img 走 contain 完整显示、缩略图垫浅格底不再是黑方块（用户 2026-07-17）。 -->
                <img v-if="m.url && m.kind === 'image' && !thumbUndrawable(m.id)" :src="m.url" class="se-material-video se-material-img" alt="" draggable="false" loading="lazy" @error="markThumbUndrawable(m.id)" />
                <!-- 浏览器解不了画面的图片格式（如 iPhone 的 HEIC）：不显浏览器裂图，改显一枚图片占位＋如实说明——这类格式预览、导出都可能不认，建议先转成 JPG/PNG 再导入（用户 2026-07-18：诚实·绝不假装能用）。 -->
                <div v-else-if="m.url && m.kind === 'image'" class="se-material-noimg" title="这种图片格式（如 iPhone 的 HEIC）本机浏览器画不出预览，导出也可能不认——建议先转成 JPG/PNG 再导入"><LineIcon name="image" /></div>
                <!-- 音频素材（导入的音频 / 配乐 / 配音）没有画面：显一枚音乐图标当封面，不塞 <video>（音频进 <video> 只会黑一块）。 -->
                <div v-else-if="m.url && m.kind === 'audio'" class="se-material-noimg" title="音频素材：拖到时间线即落音频轨（作配乐 / 音轨）"><LineIcon name="music" /></div>
                <video v-else-if="m.url" :src="m.url" muted preload="none" class="se-material-video"></video>
                <div v-else class="se-material-noimg" title="这条素材当初没随工程存下·画面无法恢复"><LineIcon name="film" /></div>
                <span v-if="m.durationSec" class="se-material-dur">{{ fmtTime(m.durationSec) }}</span>
                <span v-if="m.hasAudio === false" class="se-material-mute" title="这段没有声音"><LineIcon name="mute" /></span>
                <!-- 音频没有画面·叠不成画中画：只对有画面的素材（视频/图片）显「画中画」钮。 -->
                <button v-if="m.kind !== 'audio'" class="se-material-pip" @click.stop="appendMaterialAsOverlay(m.id)" title="叠成画中画：新建一条叠加轨，把它作为小窗叠在主画面上">画中画</button>
                <button class="se-material-add" aria-label="加到时间线" @click.stop="appendMaterialToTimeline(m.id)" :title="m.kind === 'image' ? '把这张图叠成画中画（图片不作主画面·叠在主画面上·可在预览里拖动/拖四角缩放）' : (m.kind === 'audio' ? '把这段音频接到音频轨末尾（作配乐 / 音轨·可拖动 / 裁剪）' : '接到主视频轨末尾（顺次接上一段）')">＋</button>
              </div>
              <div class="se-material-name">{{ m.name }}</div>
              <div v-if="materialRes(m)" class="se-material-res" title="素材真实分辨率（宽×高）">{{ materialRes(m) }}</div>
            </div>
            <!-- 没录到声音：只在「整段真没声」时提醒（见 showNoAudioWarning）——底轨没声但摄像头轨有讲解就不弹，免得双轨录制时吓用户「我明明在讲话」；
                 打开的本机文件音轨未知（undefined）也绝不瞎报无声（那是假话）。
                 后半句按真实原因给对症的话（见 noAudioHintTail）：共享单窗口/开了声没抓到/压根没开各说各的，绝不一律冤枉「你没开系统声音」。 -->
            <p v-if="showNoAudioWarning" class="se-src-noaudio"><LineIcon name="mute" /> 这段录像<b>没录到声音</b>——{{ noAudioHintTail }}</p>
            <!-- 素材放置回执（如：图片得先有主画面垫底才能叠上去）——放置成功即清空，绝不静默失败让用户以为没反应。 -->
            <p v-if="materialNote" class="se-src-noaudio">{{ materialNote }}</p>
          </div>
          <div v-else-if="activeTool === '字幕'" class="se-texttool">
            <!-- ① 添加一段字幕：在播放头处新建一段空字幕，选中即改字 -->
            <button class="se-addtext" @click="addTextAtPlayhead"><LineIcon name="plus" />添加一段字幕</button>

            <!-- ② 批量添加所有字幕：整段讲解词一次贴进来，按视频总时长自动断句、分段，一句接一句铺满整条时间线 -->
            <div class="se-sub-sec">
              <div class="se-sub-title">批量添加所有字幕</div>
              <textarea v-model="batchSubText" class="se-sub-input" rows="5" placeholder="把整段讲解 / 台词一次粘进来（用句号、问号断句，或一句一行都行）。点下面按钮后，会按视频总时长自动断句、分段，一句接一句铺满整条时间线，生成一条可逐句编辑的字幕轨。"></textarea>
              <button class="se-addtext" :disabled="!batchSubText.trim()" @click="addAllSubtitles">按时长自动分段，添加全部字幕</button>
              <p v-if="batchSubNote" class="se-ops-autosub-note">ⓘ {{ batchSubNote }}</p>
            </div>

            <!-- ③ 一键自动字幕：从原「声音处理」搬到字幕面板这里 -->
            <div class="se-sub-sec">
              <div class="se-sub-title">一键自动字幕</div>
              <button class="se-addtext" :disabled="!!opBusy" @click="doAutoSubtitle">{{ opBusy === 'autosub' ? '识别中…' : '识别讲解，自动生成字幕' }}</button>
              <p v-if="opBusy === 'autosub'" class="se-ops-stage"><LineIcon name="busy" />{{ opStage || '正在识别…' }}<span class="se-ops-hint"> 视频越长越久、不会白等。</span></p>
              <p v-if="opErr" class="se-ops-err">✕ {{ opErr }}</p>
              <!-- 回执：成功＝已生成可编辑字幕轨、共几句；no_timing 诚实软回退＝识别到文字但没逐句时间轴，整段文字原样回吐（可复制·绝不丢字·绝不假装出字幕） -->
              <div v-if="autosubNote" class="se-ops-autosub">
                <p class="se-ops-autosub-note">ⓘ {{ autosubNote }}</p>
                <textarea v-if="autosubTranscript" class="se-ops-autosub-text" readonly :value="autosubTranscript" title="识别到的整段讲解文字（没有逐句时间轴·无法切成逐句字幕·可全选复制自行使用）"></textarea>
              </div>
            </div>

            <!-- ④ 一键配音（用户 2026-07-22「在一键自动字幕下面增加一个一键配音按钮，为所有字幕批量配音」）：
                 逐句合成、各自对齐那句字幕出现的时刻落到音频轨；已有配音的句自动跳过（点第二次只补没配的·不重复出声）；一步可撤销。 -->
            <div class="se-sub-sec">
              <div class="se-sub-title">一键配音</div>
              <button class="se-addtext" :disabled="ttsBatchBusy || !!ttsBusy" @click="voiceoverAllCues"><template v-if="ttsBatchBusy">{{ ttsBatchProgress || '配音中…' }}</template><template v-else><LineIcon name="sound" />为所有字幕批量配音</template></button>
              <p v-if="ttsBatchBusy" class="se-ops-stage"><LineIcon name="busy" />{{ ttsBatchProgress || '正在逐句合成…' }}<span class="se-ops-hint"> 逐句合成、句数多会久一些，不会白等。</span></p>
              <p v-if="ttsNote" class="se-ops-autosub-note">ⓘ {{ ttsNote }}</p>
            </div>
          </div>
</template>

<style scoped>
.se-left-head { padding: 12px 14px 10px; color: var(--fg); font-size: 14px; font-weight: 600; }
.se-materials { padding: 2px 14px clamp(6px, 2dvh, 14px); display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); grid-auto-rows: max-content; column-gap: 10px; row-gap: clamp(6px, 1.8dvh, 10px); overflow-y: auto; }
/* 拖起来手型变抓取 */
.se-material { cursor: grab; border-radius: 9px; overflow: hidden; border: 2px solid transparent; }
.se-material:active { cursor: grabbing; }
.se-material.on { border-color: var(--primary-fill); }
.se-material-thumb { position: relative; background: #000; border-radius: 7px; overflow: hidden; }
/* 图片素材垫浅色棋盘格：标志多是透明底，垫黑的看不清（用户 2026-07-17）。两种主题都用浅格。 */
.se-material-thumb.is-img { background: #ececee; background-image: linear-gradient(45deg, #d4d4d7 25%, transparent 25%, transparent 75%, #d4d4d7 75%), linear-gradient(45deg, #d4d4d7 25%, transparent 25%, transparent 75%, #d4d4d7 75%); background-size: 14px 14px; background-position: 0 0, 7px 7px; }
.se-material-video { width: 100%; height: 68px; object-fit: cover; display: block; }
.se-material-img { object-fit: contain; }
.se-material-noimg {
  width: 100%; height: 68px; display: flex; align-items: center; justify-content: center;
  font-size: 22px; color: var(--fg-dim); background: var(--tile-bg);
}
/* 压在画面上的小标记和按钮自带底色，画面是黑是白都看得清。 */
.se-material-dur, .se-material-mute {
  position: absolute; bottom: 4px; padding: 1px 6px; border-radius: 6px;
  background: var(--material); color: var(--fg); font-size: 12px; font-variant-numeric: tabular-nums;
}
.se-material-dur { right: 4px; }
.se-material-mute { left: 4px; }
.se-material-name { overflow-wrap: anywhere; padding: 5px 3px 1px; color: var(--fg); font-size: 12px; }
.se-material-res { padding: 0 3px 3px; color: var(--fg-dim); font-size: 12px; }
.se-hidden-file { display: none; }
/* 右上角「＋」接到时间线，左上角「画中画」叠成小窗。悬停整卡才亮出来，触屏上一直在。 */
.se-material-add, .se-material-pip {
  position: absolute; top: 4px; height: 24px; border: none; border-radius: var(--button-radius);
  cursor: pointer; opacity: 0; transition: opacity .15s;
}
.se-material-add {
  right: 4px; width: 24px; padding: 0; background: var(--primary-fill); color: #fff; font-size: 15px; line-height: 1;
  display: flex; align-items: center; justify-content: center;
}
.se-material-add:hover { background: var(--primary-hover); }
.se-material-pip { left: 4px; padding: 0 9px; background: var(--material); color: var(--fg); font-size: 12px; }
.se-material-pip:hover { background: var(--primary-fill); color: #fff; }
.se-material:is(:hover, :focus-within) :is(.se-material-pip, .se-material-add) { opacity: 1; }
.se-src-noaudio {
  grid-column: 1 / -1; margin: 8px 0 0; padding: 9px 11px; border-radius: 9px; line-height: 1.55; overflow-wrap: anywhere;
  background: color-mix(in srgb, var(--warn) 11%, transparent); color: var(--fg); font-size: 12px;
}
.se-src-noaudio b { font-weight: 600; }
.se-ops-stage { margin: 4px 0 0; color: var(--action-ink); font-size: 12px; display: flex; align-items: center; gap: 6px; }
.se-ops-hint { color: var(--fg-dim); }
.se-ops-err { margin: 4px 0 0; color: var(--danger); font-size: 12px; }
.se-ops-autosub { margin: 4px 0 0; width: 100%; }
.se-ops-autosub-note { margin: 0; color: var(--text-amber); font-size: 12px; line-height: 1.6; }
.se-texttool { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 2px 14px 14px; overflow-wrap: anywhere; }
/* 各段的动作按钮占满一行 */
.se-import, .se-addtext {
  display: flex; align-items: center; justify-content: center; gap: 6px; width: 100%; min-height: 36px; padding: 7px 14px; border: none; border-radius: var(--button-radius);
  background: var(--chip-bg); color: var(--fg); font-size: 13px; font-weight: 500; line-height: 1.4; cursor: pointer;
}
.se-import { grid-column: 1 / -1; }
.se-import:hover, .se-addtext:hover:not(:disabled) { background: var(--chip-hover); }
.se-addtext:disabled { opacity: 0.5; cursor: not-allowed; }
/* 字幕工具分几段，段间一条细线 */
.se-sub-sec { margin-top: 16px; padding-top: 14px; border-top: 1px solid var(--line-soft); display: flex; flex-direction: column; gap: 9px; }
.se-sub-title { color: var(--fg); font-size: 13px; font-weight: 600; }
.se-sub-input, .se-ops-autosub-text {
  width: 100%; box-sizing: border-box; resize: vertical;
  padding: 9px 11px; border: 1px solid var(--glass-border); border-radius: var(--control-radius);
  background: var(--input-bg); color: var(--fg); font-size: 13px; line-height: 1.6;
}
.se-sub-input { min-height: 148px; } /* 说明有六行，矮了会切掉半行 */
.se-ops-autosub-text { margin-top: 8px; min-height: 96px; max-height: 220px; }
.se-sub-input:focus, .se-ops-autosub-text:focus { outline: none; border-color: color-mix(in srgb, var(--primary-fill) 70%, transparent); box-shadow: var(--focus-ring); }
@media (hover: none) {
  .se-material-pip, .se-material-add { top: 2px; height: 40px; opacity: 1; }
  .se-material-add { right: 2px; width: 40px; }
  .se-material-pip { left: 2px; padding-inline: 7px; } /* 缩略图窄，两枚按钮并排才不会叠上 */
  .se-import, .se-addtext { min-height: 40px; }
  .se-sub-input, .se-ops-autosub-text { font-size: 16px; }
}
</style>
