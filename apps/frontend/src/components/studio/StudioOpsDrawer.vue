<script setup lang="ts">
// T53（2026-09-03）从 StudioEditor.vue 拆出：快捷处理抽屉（转换取图/增强美化/画面变换/声音处理 + 产物结果卡）。
// 模板与样式逐字节迁入；op* 状态机在父级，经 inject 取用。父级 template v-else-if 壳保留（链不断）。
import { inject } from 'vue';
import { STUDIO_OPS_DRAWER_CTX } from './ctx';
import LineIcon from './LineIcon.vue';
const {
  activeTool, SPEED_PRESETS, opBusy, opErr, opResults, opStage,
  canGif, canVisualFx, canSoundFx, canTimeFx, canBoomerangFx, canDetachAudio, autoDeblack, beautifyNote,
  selVideoClip, selSpeedRate, selHasEffect, hasOutEffect,
  toggleSelEffect, toggleOutEffect, toggleDeblack, toggleBeautifySmart, detachSelectedAudio,
  doTranscode, doGif, doCompress, doStoryboard, doCoverFrame, pickSpeed,
  beautifyTitle, boomerangFxTitle, detachAudioTitle, soundFxTitle, visualFxTitle,
} = inject(STUDIO_OPS_DRAWER_CTX)!;
</script>

<template>
          <div class="se-left-head">{{ $ui(activeTool) }}</div>
          <div class="se-drawer-body">
            <!-- 自动剪掉停顿已于 2026-07-17 从这条快捷处理族里挪进「视频片段属性 / 右键菜单」（见 se-props 视频分支与 se-clipmenu），此处不再摆左侧类目 -->
            <div v-if="activeTool === '转换取图'" class="se-ops-catbtns">
              <button class="se-op" :disabled="!!opBusy" @click="doTranscode" title="整段原录像原样转成通用 MP4（不剪辑、不改内容）">{{ opBusy === 'transcode' ? '转换中…' : '转成 MP4' }}</button>
              <button v-if="canGif" class="se-op" :disabled="!!opBusy" @click="doGif" title="整段原录像转成自动循环的 GIF 动图（≤60 秒）">{{ opBusy === 'gif' ? '转换中…' : '转成 GIF' }}</button>
              <button class="se-op" :disabled="!!opBusy" @click="doCompress" title="整段原录像压小，发微信 / 邮件 / 上传更省事">{{ opBusy === 'compress' ? '压缩中…' : '压缩变小' }}</button>
              <button class="se-op" :disabled="!!opBusy" @click="doStoryboard" title="整段原录像抽 9 帧拼成九宫格总览图">{{ opBusy === 'storyboard' ? '生成中…' : '视频概览图' }}</button>
              <button class="se-op" :disabled="!!opBusy" @click="doCoverFrame" title="在播放头当前所在的源时刻截一张原生分辨率封面图">{{ opBusy === 'frame' ? '截取中…' : '截取封面图' }}</button>
            </div>
            <div v-else-if="activeTool === '增强美化'" class="se-ops-catbtns">
              <button class="se-op" :class="{ on: selHasEffect('fade') }" :disabled="!canVisualFx" @click="toggleSelEffect('fade')" :title="visualFxTitle($ui('给选中的这段挂上 / 摘掉「首尾淡入淡出」——这段开头从黑场淡入、结尾淡出到黑场（有声音则声音一起淡），可与别的效果叠加，导出时才一起烧进成片'))">首尾淡入淡出</button>
              <button class="se-op" :class="{ on: hasOutEffect('progress') }" @click="toggleOutEffect('progress')" title="给整条成片开 / 关「加进度条」——导出时在成片最底部压一条随播放从左填满的进度条（教程 / 演示让观众一眼知道还剩多少）；作用于你剪好的整条成片、可与「美化衬底」叠加，导出时一次性套上">加进度条</button>
              <!-- 美化衬底（用户 2026-07-22「选中某个素材点美化衬底，只有这个素材生效」）：选中视频段→只裱这一段；没选中→照旧裱整条成片。 -->
              <button class="se-op" :class="{ on: selVideoClip ? selHasEffect('beautify') : hasOutEffect('beautify') }" @click="toggleBeautifySmart" :title="beautifyTitle()">美化衬底</button>
              <button class="se-op" :class="{ on: selHasEffect('freeze') }" :disabled="!canTimeFx" @click="toggleSelEffect('freeze')" :title="canTimeFx ? visualFxTitle($ui('给选中的这段挂上 / 摘掉「定格结尾」——在这段片尾把最后一帧多停 2 秒，让观众看清结果、来得及截图（有声音则补等长静音·音画不错位）；这段时长跟着变长、字幕自动对齐，可与别的效果叠加，导出时才一起烧进成片；中间预览播到片尾会即时标出「尾帧将多停 2 秒」（时间类效果·预览如实提示、不假装停顿）')) : '定格结尾只作用于底轨主视频——画中画段不支持（挂了导出不生效，故如实置灰）'">定格结尾</button>
              <button class="se-op" :class="{ on: selHasEffect('boomerang') }" :disabled="(!canBoomerangFx || !canTimeFx) && !selHasEffect('boomerang')" @click="toggleSelEffect('boomerang')" :title="canTimeFx ? boomerangFxTitle() : '来回循环只作用于底轨主视频——画中画段不支持（挂了导出不生效，故如实置灰）'">来回循环</button>
              <button class="se-op" :class="{ on: selHasEffect('sharpen') }" :disabled="!canVisualFx" @click="toggleSelEffect('sharpen')" :title="visualFxTitle($ui('给选中的这段挂上 / 摘掉「锐化增清」——适度锐化让文字 / 边缘更清晰，可与别的效果叠加，导出时才一起烧进成片'))">锐化增清</button>
              <p v-if="beautifyNote" class="se-ops-autosub-note">ⓘ {{ beautifyNote }}</p>
            </div>
            <div v-else-if="activeTool === '画面变换'" class="se-ops-catbtns">
              <button v-for="sp in SPEED_PRESETS" :key="sp.f" class="se-op" :class="{ on: selSpeedRate === sp.f }" :disabled="!canVisualFx" @click="pickSpeed(sp.f)" :title="visualFxTitle($ui('给选中的这段挂上 / 换成「变速 {0}」——{1}，声音同步变速且不变声（说话不变尖）；再点当前档＝取回原速。中间预览播放到这段就即时按该倍率快 / 慢放（所见即所得），变速会连带压缩这段的时长、字幕自动跟着对齐，可与别的效果叠加，导出时一起烧进成片', [$ui(sp.label), sp.f < 1 ? $ui('慢放（看清手速 / 细节）') : $ui('快进（长教程略览省时）')]))">变速 {{ $ui(sp.label) }}</button>
              <button class="se-op" :class="{ on: autoDeblack }" @click="toggleDeblack" title="给整条成片开 / 关「去黑边」——导出时自动探测源画面四周的纯黑边（letterbox）并在装画布之前裁掉，画面填满不留黑框；作用于你剪好的整条成片、可与画布 / 别的效果叠加，导出时一次性套上。源本身没黑边则照常导出、如实标注不瞎裁">去黑边</button>
            </div>
            <div v-else-if="activeTool === '声音处理'" class="se-ops-catbtns">
              <button class="se-op" :disabled="!canDetachAudio" @click="detachSelectedAudio" :title="detachAudioTitle()">音频分离</button>
              <button class="se-op" :class="{ on: selHasEffect('mute') }" :disabled="!canSoundFx" @click="toggleSelEffect('mute')" :title="soundFxTitle($ui('给选中的这段挂上 / 摘掉「去掉声音」——真静音，预览即时体现、可与别的效果叠加，导出时才一起烧进成片'))">去掉声音</button>
              <button class="se-op" :class="{ on: selHasEffect('denoise') }" :disabled="!canSoundFx" @click="toggleSelEffect('denoise')" :title="soundFxTitle($ui('给选中的这段挂上 / 摘掉「清理杂音」——压掉空调 / 电流 / 风扇等稳态底噪，可叠加，导出时一起烧进成片'))">清理杂音</button>
              <button class="se-op" :class="{ on: selHasEffect('loudnorm') }" :disabled="!canSoundFx" @click="toggleSelEffect('loudnorm')" :title="soundFxTitle($ui('给选中的这段挂上 / 摘掉「统一音量」——响度归一到播客级，可叠加，导出时一起烧进成片'))">统一音量</button>
            </div>
            <p v-if="activeTool === '声音处理'" class="se-ops-note">「音频分离」把<b>选中那段视频</b>的声音拆到一条<b>独立音频轨</b>上、同时给这段视频<b>去声</b>（画面照播、声音改由音频轨发出）——从此声音能单独移动 / 裁剪 / 删除，是主流剪辑式纯时间线操作（秒开、可撤销、随工程存下重开不丢）；这段要有声音、且还没去声时才可点。「去掉声音 / 清理杂音 / 统一音量」是<b>可叠加的实时效果</b>：挂到时间线上<b>选中的那一段</b>视频、预览即时体现，能和别的效果叠在一起，最后用右上角「导出」<b>一次性</b>烧进成片（不单独出文件）。这段本身要有声音才有作用，没声音时按钮自动置灰。想识别讲解自动生成字幕，请到左侧「<b>字幕</b>」里点「一键自动字幕」。</p>
            <p v-else-if="activeTool === '增强美化'" class="se-ops-note">「首尾淡入淡出 / 锐化增清 / 定格结尾 / 来回循环」是<b>可叠加的实时效果</b>：挂到时间线上<b>选中的那一段</b>视频，能和别的效果叠在一起，最后用右上角「导出」<b>一次性</b>烧进成片（不单独出文件）。其中<b>定格结尾</b>在这段片尾把最后一帧多停 2 秒（有声音则补等长静音）、<b>来回循环</b>把这段正放接着倒放拼成无缝循环（这段自动静音、时长翻倍、字幕只留在正放的前半段），二者都会让<b>这段时长改变、字幕自动跟着对齐</b>（来回循环要把整段缓存进内存做倒放，只对 30 秒内的短片开放）。<b>淡入淡出 / 锐化增清</b>挂上后，中间预览里<b>即时可见</b>（片头片尾黑场渐变、画面更清晰）；<b>定格结尾 / 来回循环</b>改的是这段时长，改动即时反映在下方时间线、导出时按该段真实时长烧进成片。「加进度条」是作用于<b>整条成片</b>的输出效果：点亮就一直挂着、预览里<b>即时可见</b>（底部品牌蓝进度条），导出时对你<b>剪好的整条成片</b>压在最底部。「美化衬底」<b>只裱选中的那一段视频</b>（柔和深蓝紫衬底把这段裱起来、预览即时可见）——其余视频段、智能海报、背景图一律不受影响；没选中时它会提示你先选段，不会把整条成片都裱进去。想让同一条轨道上的其他段也跟这段一样（位置/大小和效果），选中那段后点属性栏里的「<b>套用到全部段</b>」——只统一这一条轨道上的段，不碰其他轨道和海报、背景。导出时逐段真烧（不单独出文件）。</p>
            <p v-else-if="activeTool === '画面变换'" class="se-ops-note">「变速」是<b>可叠加的实时效果</b>：挂到时间线上<b>选中的那一段</b>视频、点一档亮一档（再点当前档＝取回原速），快进 / 慢放时声音同步变速且不变尖，<b>中间预览播放到这段就即时变快 / 变慢（所见即所得）</b>，<b>这段的时长跟着压缩、字幕自动对齐</b>，能和别的效果叠在一起，最后用右上角「导出」<b>一次性</b>烧进成片（不单独出文件）。「去黑边」是作用于<b>整条成片</b>的输出效果：点亮就一直挂着，导出时对你<b>剪好的整条成片</b>自动探测四周纯黑边、在装画布之前裁掉（画面填满不留黑框；源本身没黑边就照常导出、如实标注不瞎裁），能和画布 / 别的效果叠一起。想把整片切成手机竖屏，用中间预览右下角的「<b>竖屏</b>」一键切换（实时预览、可继续在线剪辑、导出按竖屏出片）。</p>
            <p v-else-if="activeTool === '转换取图'" class="se-ops-note">这些操作作用于<b>整段原录像</b>本体（不含时间线上的裁剪）、点一下各自出一个文件——想按你剪好的版本出片，请用右上角「导出」。</p>
            <p v-if="opBusy" class="se-ops-stage"><LineIcon name="busy" />{{ opStage || '正在处理…' }}<span class="se-ops-hint"> 视频越长越久、不会白等。</span></p>
            <p v-if="opErr" class="se-ops-err">✕ {{ opErr }}</p>
            <div v-if="opResults.length" class="se-ops-results">
              <div v-for="r in opResults" :key="r.key" class="se-ops-card" :class="'is-' + r.kind">
                <img v-if="r.kind === 'image'" :src="r.url" class="se-ops-thumb" alt="" />
                <video v-else-if="r.kind === 'video'" :src="r.url" class="se-ops-thumb" muted preload="metadata"></video>
                <span v-else class="se-ops-thumb se-ops-audio"><LineIcon name="music" /></span>
                <div class="se-ops-meta">
                  <span class="se-ops-cardname">{{ r.label }}<span v-if="r.sizeMB > 0" class="se-ops-size"> · {{ r.sizeMB }} MB</span></span>
                  <span class="se-ops-cardnote">{{ r.note }}</span>
                  <a :href="r.url" :download="r.dlName" class="se-ops-dl">下载 / 查看</a>
                </div>
              </div>
            </div>
          </div>
</template>

<style scoped>
.se-left-head { padding: 12px 14px 10px; color: var(--fg); font-size: 14px; font-weight: 600; }
/* 工作区体（滚动区，纵向堆叠内容） */
.se-drawer-body { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; gap: 8px; padding: 2px 14px 14px; overflow-y: auto; }
.se-ops-note { margin: 2px 0 0; color: var(--fg-dim); font-size: 12px; line-height: 1.65; text-align: left; }
.se-ops-note b { color: var(--fg); font-weight: inherit; } /* 整段里重点很多，只加深颜色不加粗，读着不花 */
.se-ops-stage { margin: 8px 0 0; color: var(--action-ink); font-size: 12px; display: flex; align-items: center; gap: 6px; }
.se-ops-hint { color: var(--fg-dim); }
.se-ops-err { margin: 8px 0 0; color: var(--danger); font-size: 12px; }
.se-ops-autosub-note { margin: 0; color: var(--text-amber); font-size: 12px; line-height: 1.6; }
.se-ops-results { margin-top: 10px; width: 100%; display: flex; flex-direction: column; gap: 8px; }
.se-ops-card { display: flex; gap: 10px; align-items: center; background: var(--tile-bg); border-radius: 12px; padding: 9px; }
.se-ops-thumb { width: 72px; height: 44px; object-fit: cover; border-radius: 7px; background: var(--chip-bg); flex: 0 0 auto; }
.se-ops-audio { display: flex; align-items: center; justify-content: center; color: var(--action-ink); font-size: 20px; }
.se-ops-meta { display: flex; flex-direction: column; gap: 2px; min-width: 0; overflow-wrap: anywhere; }
.se-ops-cardname { color: var(--fg); font-size: 13px; font-weight: 500; }
.se-ops-size { color: var(--fg-dim); font-weight: 400; }
.se-ops-cardnote { color: var(--fg-dim); font-size: 12px; line-height: 1.5; }
.se-ops-dl { align-self: flex-start; color: var(--action-ink); font-size: 13px; font-weight: 500; text-decoration: none; margin-top: 3px; }

.se-ops-catbtns { display: flex; flex-wrap: wrap; gap: 7px; padding: 2px 0 6px; }
.se-op {
  min-height: 30px; padding: 4px 13px; border: none; border-radius: var(--button-radius);
  background: var(--chip-bg); color: var(--fg); font-size: 13px; line-height: 1.4; cursor: pointer;
}
.se-op:hover:not(:disabled) { background: var(--chip-hover); }
.se-op:disabled { opacity: 0.5; cursor: default; }
/* 已挂上的效果：浅蓝底，和右侧属性栏「已挂效果」同一种颜色 */
.se-op.on { background: color-mix(in srgb, var(--primary-fill) 14%, transparent); color: var(--action-ink); font-weight: 600; }
.se-op.on:hover:not(:disabled) { background: color-mix(in srgb, var(--primary-fill) 20%, transparent); color: var(--fg); }
@media (hover: none) {
  .se-op { min-height: 40px; }
  .se-ops-dl { padding-block: 8px; }
}
</style>
