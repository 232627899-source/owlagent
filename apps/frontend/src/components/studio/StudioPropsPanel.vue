<script setup lang="ts">
// T53（2026-09-03）从 StudioEditor.vue 拆出：属性面板（多选批量 / 整段草稿参数 / 单选片段属性）。
// 模板与样式逐字节迁入；全部状态与逻辑在父级（含提交链/智能封面海报族），经 inject 取用。
import { inject } from 'vue';
import { clipKindLabel, effectLabel, type SubtitleColor, type SubtitlePos, type SubtitleSize } from '../../utils/timeline';
import { clampAspectPart } from '../../utils/studioformat';
import { STUDIO_PROPS_PANEL_CTX } from './ctx';
import LineIcon from './LineIcon.vue';
const ctx = inject(STUDIO_PROPS_PANEL_CTX)!;
const {
  multiCount, selectedClipId, selectedClip, selectedExisting, selectedIsImage, selectedTrackKind,
  selVideoClip, selEffects, selHasCrop, selIsFullCanvasClip, selSubIsFree, selSubStyle,
  selTrackSiblingCount, selSpeedRate, selOpacity, selRotate, selShape, selBorder, selBox, selBoxLabel,
  selCanRestoreAspect, canVisualFx, canvasFit, canvasPoster, activeCanvasKind, activeCanvasRes, project,
  batchAudioCount, batchAllHaveEffect, batchToggleEffect, removeSelEffect, removeSelected, rippleDeleteSelected,
  cropMode, toggleCropMode, resetSelCrop, resetSubTransform, restoreSelAspect,
  applyLookToAllTrackClips, applySubStyleAll, setSubStyle, applyAllNote,
  applyText, applyStart, applyInPoint, applyDuration, 
  ASPECT_PRESETS, genAspectSel, genAspectW, genAspectH, pickGenAspect,
  pickSpeed, SPEED_PRESETS, liveRotate, liveOpacityPct, applyRotate, applyOpacityPct, applyBoxPct,
  pickShape, pickBorder, CANVAS_KINDS, CANVAS_RES, pickCanvasKind, pickCanvasRes, pickCanvasFit,
  applyAspectToSelBox, visualFxTitle,
  opBusy, opStage, autocutErr, autocutNote, autocutResults, doAutocut,
  ttsBusy, ttsNote, generateSubtitleForClip, clipSubBusy, clipSubNote,
  i2vBusy, i2vNote, imageToVideoSelected, illustrateBusy, illustrateNote, illustrateSelected, voiceoverSelected,
  coverBusy, coverDl, coverNote, makeSmartCover,
  posterBusy, posterDlUrl, posterNote, posterPrompt, posterReady, makeSmartPoster, removeSmartPoster,
} = ctx;
</script>

<template>
      <aside class="se-props">
        <div class="se-props-cliphead">
          <template v-if="multiCount >= 2">已选 {{ multiCount }} 段 · 批量操作</template>
          <template v-else-if="selectedClip">片段属性<span v-if="selectedTrackKind" class="se-cliphead-kind"> · {{ clipKindLabel(selectedTrackKind, selectedIsImage ? 'image' : undefined) }}</span></template>
          <template v-else>草稿参数</template>
        </div>
        <div class="se-props-body">
          <!-- 多选（≥2 段）：批量条——一次性删除 / 波纹删除 / 去掉声音 / 清理杂音 / 统一音量（用户 2026-07-17）。声音三项只作用到有声音的那些段，字幕/图片自动跳过。 -->
          <template v-if="multiCount >= 2">
            <div class="se-batch-ops">
              <button class="se-batch-btn se-batch-danger" @click="removeSelected" title="把选中的这一批片段一次性删除（留空位·可撤销找回）"><LineIcon name="trash" />批量删除（{{ selectedExisting.length }}）</button>
              <button class="se-batch-btn se-batch-danger" @click="rippleDeleteSelected" title="把选中的这一批一次性波纹删除：删掉并让其后片段左移补位·不留空档（可撤销找回）"><LineIcon name="ripple" />波纹删除（{{ selectedExisting.length }}）</button>
            </div>
            <div v-if="batchAudioCount > 0" class="se-batch-ops">
              <button class="se-batch-btn" :class="{ on: batchAllHaveEffect('mute') }" @click="batchToggleEffect('mute')" title="把这一批有声音的片段一次性去掉声音（再点一次全部恢复）·导出成片时这些段静音。字幕 / 图片自动跳过"><LineIcon name="mute" />去掉声音</button>
              <button class="se-batch-btn" :class="{ on: batchAllHaveEffect('denoise') }" @click="batchToggleEffect('denoise')" title="给这一批有声音的片段一次性清理背景杂音（再点一次全部取消）·导出时对这些段做降噪。字幕 / 图片自动跳过"><LineIcon name="wave" />清理杂音</button>
              <button class="se-batch-btn" :class="{ on: batchAllHaveEffect('loudnorm') }" @click="batchToggleEffect('loudnorm')" title="把这一批有声音的片段一次性统一音量（再点一次全部取消）·导出时对这些段做响度标准化、声音大小一致。字幕 / 图片自动跳过"><LineIcon name="level" />统一音量</button>
            </div>
          </template>
          <template v-else-if="!selectedClip">
            <!-- 草稿参数（没选片段时）：整段画布取向 / 装框——即时改比例、导出真按这块画布出片 -->
            <div class="se-field"><span class="se-field-k">画布</span><span class="se-field-v">{{ project.canvas.width }} × {{ project.canvas.height }}</span></div>
            <div class="se-field se-field-canvas">
              <span class="se-field-k">取向</span>
              <div class="se-canvas-kinds" role="group" aria-label="画布取向">
                <button
                  v-for="ck in CANVAS_KINDS"
                  :key="ck.key"
                  class="se-canvas-kind"
                  :class="{ on: activeCanvasKind === ck.key }"
                  @click="pickCanvasKind(ck.key)"
                  :title="$ui('切换为{0}画布', [$ui(ck.label)])"
                >{{ $ui(ck.label) }}</button>
              </div>
            </div>
            <!-- 清晰度（用户 2026-07-18「导出横版竖版的 2K/4K 高清视频」）：横/竖/方画布可选 1080P/2K/4K，导出真按这块画布出片；「原始」按源真实分辨率导出、无此档故不显。 -->
            <div v-if="activeCanvasKind !== 'source'" class="se-field se-field-canvas">
              <span class="se-field-k">清晰度</span>
              <div class="se-canvas-kinds" role="group" aria-label="导出清晰度">
                <button
                  v-for="cr in CANVAS_RES"
                  :key="cr.key"
                  class="se-canvas-kind"
                  :class="{ on: activeCanvasRes === cr.key }"
                  @click="pickCanvasRes(cr.key)"
                  :title="$ui(cr.title)"
                >{{ cr.label }}</button>
              </div>
            </div>
            <div class="se-field se-field-canvas">
              <span class="se-field-k">装框</span>
              <div class="se-canvas-fit-grp" role="group" aria-label="装框方式">
                <button
                  class="se-fit"
                  :class="{ on: canvasFit === 'contain' }"
                  @click="pickCanvasFit('contain')"
                  title="适应：等比缩放、四周补黑边——画面完整不裁切（横转竖不丢内容）"
                >适应</button>
                <button
                  class="se-fit"
                  :class="{ on: canvasFit === 'cover' }"
                  @click="pickCanvasFit('cover')"
                  title="填满：等比放大裁切铺满——不留黑边，但会切掉画面边角"
                >填满</button>
                <button
                  class="se-fit"
                  :class="{ on: canvasFit === 'blur' }"
                  @click="pickCanvasFit('blur')"
                  title="模糊铺满：画面完整居中不裁切，留白处用同一画面放大模糊铺底——既不留黑边也不丢内容（横转竖同款观感）"
                >模糊铺满</button>
              </div>
            </div>
            <div class="se-field se-field-canvas">
              <span class="se-field-k">海报</span>
              <div class="se-poster-grp" role="group" aria-label="智能海报">
                <button
                  class="se-fit se-poster-btn"
                  :disabled="posterBusy || !posterReady"
                  @click="makeSmartPoster"
                  :title="posterReady ? '按轨道字幕（没有字幕就自动转录视频里的讲解）自动生成一张背景海报，铺在视频四周没被盖住的空白处，让视频、画中画与背景自然融为一体' : '先在设置里配置一个生图大模型，才能生成智能海报'"
                >{{ posterBusy ? '生成中…' : (canvasPoster ? '重做海报' : '智能海报') }}</button>
                <button
                  v-if="canvasPoster"
                  class="se-fit se-poster-clear"
                  :disabled="posterBusy"
                  @click="removeSmartPoster"
                  title="去掉背景海报，回到黑底留白"
                >清除</button>
                <a
                  v-if="posterDlUrl"
                  class="se-fit se-poster-clear se-poster-dl"
                  :href="posterDlUrl.url"
                  :download="posterDlUrl.name"
                  title="把这张背景海报原图保存到本机"
                >下载</a>
              </div>
            </div>
            <div class="se-field se-field-canvas">
              <span class="se-field-k">封面</span>
              <div class="se-poster-grp" role="group" aria-label="智能封面">
                <button
                  class="se-fit se-poster-btn"
                  :disabled="coverBusy || !posterReady"
                  @click="makeSmartCover"
                  :title="posterReady ? '按轨道全部字幕（没有字幕就自动转录视频里的讲解）＋参考知识库/记忆，生成一张与画布同朝向的封面图，放到轨道最开头占 1 秒——导出的视频前一秒就是这张封面；封面同时进素材库可右击下载' : '先在设置里配置一个生图大模型，才能生成智能封面'"
                >{{ coverBusy ? '生成中…' : '智能封面' }}</button>
                <a
                  v-if="coverDl"
                  class="se-fit se-poster-clear se-poster-dl"
                  :href="coverDl.url"
                  :download="coverDl.name"
                  title="把这张封面图原图保存到本机"
                >下载</a>
              </div>
            </div>
            <p v-if="coverNote" class="se-poster-note">{{ coverNote }}</p>
            <div class="se-field se-field-canvas se-poster-prompt-field">
              <textarea
                v-model="posterPrompt"
                class="se-poster-prompt"
                rows="2"
                :disabled="posterBusy"
                placeholder="可选：一句话描述你想要的背景海报（如「科技感深蓝、标题靠上居左、简洁大气」）。填了就完全按你的描述来生成；留空则按字幕自动生成。"
                title="在这里描述你想要的背景海报风格与要点，生成时会优先、完整地照你说的来（仍会自动保留中央供视频覆盖的留白）"
              ></textarea>
            </div>
            <p v-if="posterNote" class="se-poster-note">{{ posterNote }}</p>
          </template>
          <template v-else>
            <div class="se-field"><span class="se-field-k">画布</span><span class="se-field-v">{{ project.canvas.width }} × {{ project.canvas.height }}</span></div>
            <div class="se-field">
              <span class="se-field-k">起点</span>
              <span class="se-num-wrap">
                <input class="se-num" type="number" min="0" step="0.1" :value="selectedClip.start.toFixed(2)" @change="applyStart(($event.target as HTMLInputElement).value)" title="片段在时间轴上的起点（秒）·键入精确值即时定位" />
                <span class="se-num-unit">秒</span>
              </span>
            </div>
            <div class="se-field">
              <span class="se-field-k">时长</span>
              <span class="se-num-wrap">
                <input class="se-num" type="number" min="0.1" step="0.1" :value="selectedClip.duration.toFixed(2)" @change="applyDuration(($event.target as HTMLInputElement).value)" title="片段时长（秒）·改它＝裁右端·起点/入点不动" />
                <span class="se-num-unit">秒</span>
              </span>
            </div>
            <div v-if="selectedTrackKind === 'text'" class="se-field se-field-text">
              <span class="se-field-k">字幕文字</span>
              <textarea :ref="ctx.subtitleTextEl" class="se-textarea" :value="selectedClip.text ?? ''" @change="applyText(($event.target as HTMLTextAreaElement).value)" rows="2" placeholder="输入这段字幕的文字…" title="这段字幕显示的文字·改动可撤销"></textarea>
            </div>
            <div v-if="selectedTrackKind === 'text' && selSubStyle" class="se-field se-field-substyle">
              <span class="se-field-k">字幕样式</span>
              <div class="se-substyle">
                <select class="se-select" :value="selSubStyle.color" @change="setSubStyle({ color: ($event.target as HTMLSelectElement).value as SubtitleColor })" title="这一句字幕的颜色（逐句单独调·预览即所见·导出烧进画面）">
                  <option value="white">白字</option>
                  <option value="yellow">黄字</option>
                  <option value="black">黑字</option>
                </select>
                <select class="se-select" :value="selSubStyle.pos" @change="setSubStyle({ pos: ($event.target as HTMLSelectElement).value as SubtitlePos })" title="这一句字幕的位置（逐句单独调·预览即所见·导出烧进画面）">
                  <option value="bottom">底部</option>
                  <option value="top">顶部</option>
                </select>
                <select class="se-select" :value="selSubStyle.size" @change="setSubStyle({ size: ($event.target as HTMLSelectElement).value as SubtitleSize })" title="这一句字幕的字号（逐句单独调·预览即所见·导出烧进画面）">
                  <option value="xsmall">小字</option>
                  <option value="small">常规</option>
                  <option value="normal">大字</option>
                  <option value="large">巨大</option>
                </select>
              </div>
              <div class="se-substyle-ops">
                <button class="se-substyle-all" @click="applySubStyleAll" title="把这一句的完整外观——颜色、位置、大小（连在预览里拖到的位置、拖角缩放的大小）一键套到全部字幕，让所有字幕和这一句长得一模一样">套用到全部字幕</button>
                <button v-if="selSubIsFree" class="se-substyle-reset" @click="resetSubTransform" title="这句字幕已在预览里拖过位置 / 缩过大小——点这里恢复到默认位置和大小（回到档位定位与档位字号·可撤销）">恢复默认位置大小</button>
              </div>
              <p v-if="selSubIsFree" class="se-substyle-hint">这句已自由摆放（在预览里拖动改位置、拖四角改大小）。</p>
            </div>
            <div v-if="selectedTrackKind === 'text'" class="se-field se-field-tts">
              <span class="se-field-k">一键配音</span>
              <div class="se-tts">
                <button
                  class="se-tts-btn"
                  :disabled="ttsBusy !== '' || !(selectedClip.text ?? '').trim()"
                  @click="voiceoverSelected"
                  title="把这句字幕的文字念成配音、自动落到下面的音频轨（对齐这句字幕出现的时刻）·预览里能听到、导出真混进成片声音·配音片段可拖可撤销。需先退出剪辑器去「模型配置」配语音合成大模型（没配会如实提示、不假装出声）"
                ><template v-if="ttsBusy === selectedClipId">合成中…</template><template v-else><LineIcon name="sound" />为这句配音</template></button>
                <p v-if="ttsNote" class="se-tts-note">{{ ttsNote }}</p>
              </div>
            </div>
            <div v-if="selectedTrackKind === 'text'" class="se-field se-field-tts">
              <span class="se-field-k">一键配图</span>
              <div class="se-tts">
                <button
                  class="se-tts-btn"
                  :disabled="illustrateBusy !== '' || !(selectedClip.text ?? '').trim()"
                  @click="illustrateSelected"
                  title="按这句字幕的意思生成一张配图、作画中画自动叠到主画面上（对齐这句字幕出现的时刻·时长与这句字幕一致）·预览里能看到、导出真叠进成片画面·小窗可拖动改位/拖四角拖大到铺满，也可在时间线拖动/撤销。需先退出剪辑器去「模型配置」配生图大模型（没配会如实提示、不假装出图）"
                ><template v-if="illustrateBusy === selectedClipId">生成中…</template><template v-else><LineIcon name="image" />为这句配图</template></button>
                <p v-if="illustrateNote" class="se-tts-note">{{ illustrateNote }}</p>
              </div>
            </div>
            <div v-if="selectedIsImage" class="se-field se-field-tts">
              <span class="se-field-k">图生视频</span>
              <div class="se-tts">
                <button
                  class="se-tts-btn"
                  :disabled="i2vBusy !== ''"
                  @click="imageToVideoSelected"
                  title="把这张图当首帧、让画面自然动起来生成一小段视频，落到叠加视频轨、摆在这张图原来的位置·预览里能看到、导出真叠进成片画面。若这张图是由某句字幕「一键配图」来的，生成时会把图和那句字幕一起交给视频大模型。需先退出剪辑器去「模型配置」配支持图生视频的大模型（没配会如实提示、不假装出片）。视频生成较慢，请耐心等一会儿"
                ><template v-if="i2vBusy === selectedClipId">生成中…</template><template v-else><LineIcon name="video" />一键图生视频</template></button>
                <p v-if="i2vNote" class="se-tts-note">{{ i2vNote }}</p>
              </div>
            </div>
            <!-- 图片在线实时裁剪（用户 2026-07-18·仅图片画中画·非破坏）：点「裁剪这张图」在预览里进入裁剪模式，拖裁剪框选出原图里要保留的那块——所见即所得、导出真的只保留这块，原图零改动，随时可「恢复整幅」。 -->
            <div v-if="selectedIsImage" class="se-field se-field-tts se-field-crop">
              <span class="se-field-k">在线裁剪</span>
              <div class="se-tts">
                <button
                  class="se-tts-btn"
                  :class="{ on: cropMode === selectedClipId }"
                  @click="toggleCropMode"
                  title="在预览里裁剪这张图：拖裁剪框选出要保留的那块画面——所见即所得、导出真的只保留这块。原图零改动、随时可点「恢复整幅」还原。只裁这张图，不影响别的画面。"
                ><LineIcon :name="cropMode === selectedClipId ? 'check' : 'crop'" />{{ cropMode === selectedClipId ? '完成裁剪' : '裁剪这张图' }}</button>
                <button v-if="selHasCrop" class="se-crop-reset" @click="resetSelCrop" title="把这张图恢复成完整一幅（取消裁剪·原图本就没被改过·可撤销）">恢复整幅</button>
                <p class="se-tts-note">{{ cropMode === selectedClipId ? '拖裁剪框选出要保留的那块：拖四角改大小、拖框体移动；完成后点「完成裁剪」。' : (selHasCrop ? '已裁剪：只保留选中那块画面（原图未改·可「恢复整幅」）。' : '把这张图裁出要用的那一块，原图不改、导出所见即所得。') }}</p>
              </div>
            </div>
            <!-- 画面比例（用户 2026-07-18）：一键配图 / 图生视频共用这一处比例选择——两者永不同时可选（配图在文字片段属性、图生视频在图片片段属性），故一处即可，绝不重复两套。默认「跟随画布」＝零回归（配图跟画布横竖、图生视频跟原图）；16:9 / 9:16 / 1:1 一点即用，自定义可填任意宽:高（如 4:5、21:9）。 -->
            <div v-if="selectedTrackKind === 'text' || selectedIsImage" class="se-field se-field-aspect">
              <span class="se-field-k" title="给「一键配图」和「图生视频」选画面比例。跟随画布＝配图按画布横竖、图生视频跟随原图（默认，和以前一样）；也可指定 16:9 / 9:16 / 1:1 或自定义任意宽:高。">画面比例</span>
              <div class="se-aspect">
                <div class="se-aspect-grp" role="group" aria-label="画面比例">
                  <button v-for="a in ASPECT_PRESETS" :key="a.v" class="se-aspect-btn" :class="{ on: genAspectSel === a.v }" @click="pickGenAspect(a.v)" :title="$ui(a.title)">{{ $ui(a.label) }}</button>
                  <button class="se-aspect-btn" :class="{ on: genAspectSel === 'custom' }" @click="pickGenAspect('custom')" title="自定义任意宽:高比例（如 4:5、21:9）">自定义</button>
                </div>
                <div v-if="genAspectSel === 'custom'" class="se-aspect-custom">
                  <input class="se-aspect-num" type="number" min="1" max="999" step="1" :value="genAspectW" @input="genAspectW = clampAspectPart(($event.target as HTMLInputElement).value)" @change="applyAspectToSelBox" aria-label="宽比" title="宽比（1–999 的整数）" />
                  <span class="se-aspect-colon">:</span>
                  <input class="se-aspect-num" type="number" min="1" max="999" step="1" :value="genAspectH" @input="genAspectH = clampAspectPart(($event.target as HTMLInputElement).value)" @change="applyAspectToSelBox" aria-label="高比" title="高比（1–999 的整数）" />
                </div>
              </div>
            </div>
            <div v-if="selectedTrackKind !== 'text'" class="se-field">
              <span class="se-field-k">素材入点</span>
              <span class="se-num-wrap">
                <input class="se-num" type="number" min="0" step="0.1" :value="selectedClip.inPoint.toFixed(2)" @change="applyInPoint(($event.target as HTMLInputElement).value)" title="从素材第几秒起取（滑移·slip）·起点/时长纹丝不动" />
                <span class="se-num-unit">秒</span>
              </span>
            </div>
            <!-- 变速：与左侧「画面变换」同一套倍率、同一处写回（selSpeedRate/pickSpeed）·点亮＝当前档，再点取回原速；导出真按此倍率出片、字幕自动对齐。只给视频——图片没有「播放快慢」可言（用户 2026-07-20「图片没必要有变速选项」） -->
            <div v-if="selectedTrackKind !== 'text' && !selectedIsImage" class="se-field se-field-speed">
              <span class="se-field-k">变速</span>
              <div class="se-speed-grp" role="group" aria-label="变速倍率">
                <button
                  v-for="sp in SPEED_PRESETS"
                  :key="sp.f"
                  class="se-speed"
                  :class="{ on: selSpeedRate === sp.f }"
                  :disabled="!canVisualFx"
                  @click="pickSpeed(sp.f)"
                  :title="visualFxTitle($ui('把这段设为「变速 {0}」——{1}，声音同步变速不变声；再点当前档＝取回原速。导出真按此倍率出片、字幕自动对齐', [$ui(sp.label), sp.f < 1 ? $ui('慢放看清细节') : $ui('快进省时')]))"
                >{{ $ui(sp.label) }}</button>
              </div>
            </div>
            <!-- 生成字幕（用户 2026-07-22「发现某段视频没有自动生成字幕的时候，可以再单独点击生成字幕」）：
                 只把选中这段（视频/音频）的讲话识别成字幕、追加进字幕轨（已有字幕的段会如实提示不叠双份）。图片没有音源·不显。 -->
            <div v-if="selVideoClip && !selectedIsImage" class="se-field se-field-box">
              <span class="se-field-k">生成字幕</span>
              <button class="se-box-restore" :disabled="clipSubBusy" @click="generateSubtitleForClip" title="把这段视频/音频里的讲话识别成字幕、追加到字幕轨（对齐这段出现的时刻）——这段没自动出字幕时点我。需已在「模型」里配好语音识别（没配会如实提示）"><template v-if="clipSubBusy">识别中…</template><template v-else><LineIcon name="caption" />为这段生成字幕</template></button>
              <span v-if="clipSubNote" class="se-applyall-note">{{ clipSubNote }}</span>
            </div>
            <!-- 自动剪掉停顿（用户 2026-07-17：从左侧图标栏挪进「视频片段属性」·仅视频片段显示，图片/音频/字幕不显）：形态特殊——对整段原录像另存一段剪好的新成片、不改动时间线；纯剪辑、不需要任何大模型，一直可用。进度 / 诚实说明 / 成片下载都就近显在这里。 -->
            <div v-if="selectedTrackKind === 'video' && !selectedIsImage" class="se-field se-field-tts se-field-autocut">
              <span class="se-field-k">自动剪掉停顿</span>
              <div class="se-tts">
                <button
                  class="se-tts-btn"
                  :disabled="!!opBusy"
                  @click="doAutocut"
                  title="自动识别整段原录像里「静音且静止」的停顿废片剪掉、拼成更紧凑的成片（没有明显停顿会如实告知·不产假成片）·纯剪辑不需要任何大模型，一直可用。它另存一段剪好的新成片、不改动时间线——想按你在时间线上剪好的版本出片，请用右上角「导出」。"
                ><template v-if="opBusy === 'autocut'">剪辑中…</template><template v-else><LineIcon name="scissors" />自动剪掉停顿</template></button>
                <p v-if="opBusy === 'autocut'" class="se-tts-note"><LineIcon name="busy" /> {{ opStage || '正在处理…' }}<span class="se-ops-hint"> 视频越长越久、不会白等。</span></p>
                <p v-if="autocutErr" class="se-ops-err">✕ {{ autocutErr }}</p>
                <p v-if="autocutNote" class="se-tts-note">ⓘ {{ autocutNote }}</p>
                <div v-if="autocutResults.length" class="se-ops-results se-props-autocut-results">
                  <div v-for="r in autocutResults" :key="r.key" class="se-ops-card is-video">
                    <video :src="r.url" class="se-ops-thumb" muted preload="metadata"></video>
                    <div class="se-ops-meta">
                      <span class="se-ops-cardname">{{ r.label }}<span v-if="r.sizeMB > 0" class="se-ops-size"> · {{ r.sizeMB }} MB</span></span>
                      <span class="se-ops-cardnote">{{ r.note }}</span>
                      <a :href="r.url" :download="r.dlName" class="se-ops-dl">下载 / 查看</a>
                    </div>
                  </div>
                </div>
              </div>
            </div>
            <!-- 画面·位置/大小（W6·所有视频都能像画中画一样拖动缩放）：画中画（第 2、3… 条视频轨）与底轨主视频都在此显；底轨没拖过＝铺满画布（100/100），拖成小窗后框外留黑。与预览里拖窗体/拖四角同一套框（applyBox→setClipBox·自动收口画布内），可精确键入百分比、导出真按此摆放 -->
            <template v-if="selBox">
              <div class="se-field se-field-box">
                <span class="se-field-k">{{ selBoxLabel }}位置</span>
                <span class="se-box-xy">
                  <span class="se-num-wrap se-box-cell"><span class="se-box-axis">横</span>
                    <input class="se-num" type="number" min="0" max="100" step="1" :value="Math.round(selBox.x * 100)" @change="applyBoxPct('x', ($event.target as HTMLInputElement).value)" title="画中画小窗左上角在画布上的横向位置（0＝最左，100＝最右）·与预览里拖动同一套" />
                    <span class="se-num-unit">%</span>
                  </span>
                  <span class="se-num-wrap se-box-cell"><span class="se-box-axis">纵</span>
                    <input class="se-num" type="number" min="0" max="100" step="1" :value="Math.round(selBox.y * 100)" @change="applyBoxPct('y', ($event.target as HTMLInputElement).value)" title="画中画小窗左上角在画布上的纵向位置（0＝最上，100＝最下）·与预览里拖动同一套" />
                    <span class="se-num-unit">%</span>
                  </span>
                </span>
              </div>
              <div class="se-field se-field-box">
                <span class="se-field-k">{{ selBoxLabel }}大小</span>
                <span class="se-box-xy">
                  <span class="se-num-wrap se-box-cell"><span class="se-box-axis">宽</span>
                    <input class="se-num" type="number" min="2" max="100" step="1" :value="Math.round(selBox.w * 100)" @change="applyBoxPct('w', ($event.target as HTMLInputElement).value)" title="画中画小窗的宽度占画布的百分比·与预览里拖四角缩放同一套" />
                    <span class="se-num-unit">%</span>
                  </span>
                  <span class="se-num-wrap se-box-cell"><span class="se-box-axis">高</span>
                    <input class="se-num" type="number" min="2" max="100" step="1" :value="Math.round(selBox.h * 100)" @change="applyBoxPct('h', ($event.target as HTMLInputElement).value)" title="画中画小窗的高度占画布的百分比·与预览里拖四角缩放同一套" />
                    <span class="se-num-unit">%</span>
                  </span>
                </span>
              </div>
              <!-- 套用到全部段（用户 2026-07-22）：把选中段的位置/大小＋效果链（美化衬底等）一键同步到同一轨道上的所有其他段（一步可撤销）；
                   选中段所在轨道还有别的片段时才显（独一段无的可套）。 -->
              <div v-if="selVideoClip && selTrackSiblingCount > 0 && !selIsFullCanvasClip" class="se-field se-field-box">
                <span class="se-field-k">同步同款</span>
                <button class="se-box-restore" @click="applyLookToAllTrackClips" :title="`把这段的位置/大小和效果（美化衬底等）套用到这条轨道上的所有其他段（另外 ${selTrackSiblingCount} 段）·一步可撤销`"><LineIcon name="copy" />套用到全部段</button>
                <span v-if="applyAllNote" class="se-applyall-note">{{ applyAllNote }}</span>
              </div>
              <div v-if="selCanRestoreAspect" class="se-field se-field-box">
                <span class="se-field-k">画面比例</span>
                <button class="se-box-restore" @click="restoreSelAspect" title="把这块画面收回素材原始的宽高比例，取消之前拖角造成的拉伸变形（等同于选中后按 Shift 键）"><LineIcon name="undo" />恢复原始比例</button>
              </div>
              <!-- 画中画外形（用户 2026-07-20「右侧增加圆角、圆形的按钮」）：矩形（默认）/ 圆角矩形 / 圆形——圆形头像式解说点一下就成；预览即时圆角裁边、导出真烧透明遮罩（所见即所得） -->
              <div v-if="selRotate !== null" class="se-field se-field-box">
                <span class="se-field-k">画中画外形</span>
                <div class="se-aspect-grp" role="group" aria-label="画中画外形">
                  <button class="se-aspect-btn" :class="{ on: !selShape }" @click="pickShape(undefined)" title="矩形（默认·四直角）">矩形</button>
                  <button class="se-aspect-btn" :class="{ on: selShape === 'rounded' }" @click="pickShape('rounded')" title="圆角矩形——四个角变成圆润的弧角">圆角</button>
                  <button class="se-aspect-btn" :class="{ on: selShape === 'circle' }" @click="pickShape('circle')" title="圆形——摄像头/人像解说秒变圆形头像式小窗">圆形</button>
                </div>
              </div>
              <!-- 画中画边框（用户 2026-07-20「增加一个边框按钮」）：给图片/视频画中画加一圈流动玻璃质感边框（预览流动发光·导出烧同节奏呼吸亮边） -->
              <div v-if="selRotate !== null" class="se-field se-field-box">
                <span class="se-field-k">画中画边框</span>
                <div class="se-aspect-grp" role="group" aria-label="画中画边框">
                  <button class="se-aspect-btn" :class="{ on: !selBorder }" @click="pickBorder(undefined)" title="无边框（默认）">无</button>
                  <button class="se-aspect-btn" :class="{ on: selBorder === 'glass' }" @click="pickBorder('glass')" title="加一圈玻璃质感边框——高光棱线＋深色勾线的刻面质感，光晕轻柔呼吸；导出成片烧同款（圆形/圆角沿着外形走）">玻璃边框</button>
                </div>
              </div>
              <!-- 旋转/不透明度（仅画中画·底轨主视频不转不淡·与导出引擎一致）：滑块粗调＋数值精调，预览即时刷新、导出所见即所得。 -->
              <template v-if="selRotate !== null">
                <div class="se-field se-field-box">
                  <span class="se-field-k">画中画旋转</span>
                  <span class="se-box-slide">
                    <input class="se-range" type="range" min="-180" max="180" step="1" :value="Math.round(selRotate)" @input="liveRotate(($event.target as HTMLInputElement).value)" @change="applyRotate(($event.target as HTMLInputElement).value)" title="把这块画中画整体旋转（-180°～180°·正数顺时针·绕画面中心）" />
                    <span class="se-num-wrap se-box-cell">
                      <input class="se-num" type="number" min="-360" max="360" step="1" :value="Math.round(selRotate)" @change="applyRotate(($event.target as HTMLInputElement).value)" title="旋转角度（度·正数顺时针·可精确键入 -360～360）" />
                      <span class="se-num-unit">°</span>
                    </span>
                  </span>
                </div>
                <div class="se-field se-field-box">
                  <span class="se-field-k">画中画透明度</span>
                  <span class="se-box-slide">
                    <input class="se-range" type="range" min="0" max="100" step="1" :value="Math.round((selOpacity ?? 1) * 100)" @input="liveOpacityPct(($event.target as HTMLInputElement).value)" @change="applyOpacityPct(($event.target as HTMLInputElement).value)" title="把这块画中画整体变淡（0＝全透明看不见，100＝完全不透明）" />
                    <span class="se-num-wrap se-box-cell">
                      <input class="se-num" type="number" min="0" max="100" step="1" :value="Math.round((selOpacity ?? 1) * 100)" @change="applyOpacityPct(($event.target as HTMLInputElement).value)" title="不透明度（0～100·可精确键入）" />
                      <span class="se-num-unit">%</span>
                    </span>
                  </span>
                </div>
              </template>
            </template>
            <div v-if="selectedTrackKind !== 'text' && selEffects.length" class="se-field se-field-effects">
              <span class="se-field-k">已挂效果</span>
              <div class="se-eff-chips">
                <span v-for="e in selEffects" :key="e.type" class="se-eff-chip" :title="effectLabel(e) + '：导出时烧进这一段成片'">
                  {{ effectLabel(e) }}
                  <button type="button" class="se-eff-x" :aria-label="'移除效果 ' + effectLabel(e)" @click="removeSelEffect(e.type)" :title="'摘掉「' + effectLabel(e) + '」这层'">×</button>
                </span>
              </div>
            </div>
          </template>
        </div>
      </aside>
</template>

<style scoped>
/* 右侧属性面板：只显示所选片段的属性，没选中时显示草稿参数 */
.se-props { width: 300px; flex: 0 0 300px; background: var(--page-bg); border-left: 1px solid var(--line-soft); display: flex; flex-direction: column; min-height: 0; overflow-y: auto; }
.se-props-cliphead { padding: 12px 14px 0; color: var(--fg); font-weight: 600; font-size: 14px; }
.se-cliphead-kind { color: var(--fg-dim); font-weight: 500; }
.se-props-body { padding: 6px 14px 14px; }
/* 名称在左，控件靠右，行高一致。行间不画线，换一类内容时才隔一条。 */
.se-field { display: flex; justify-content: space-between; align-items: center; gap: 6px 10px; min-height: 38px; padding: 3px 0; }
.se-field-text, .se-field-effects, .se-field:not([class*=' se-field-']) + .se-field-tts,
:is(.se-field-substyle, .se-field-speed, .se-field-autocut, .se-field-aspect) + .se-field {
  margin-top: 8px; padding-top: 11px; border-top: 1px solid var(--line-soft);
}
.se-field-k { flex: none; color: var(--fg-dim); }
.se-field-v { color: var(--fg); font-variant-numeric: tabular-nums; }
/* 标签在上、控件在下的几种行 */
.se-field-text, .se-field-effects, .se-field-substyle, .se-field-speed, .se-field-aspect {
  flex-direction: column; align-items: stretch; gap: 7px; padding-block: 7px;
}

/* 数值框、下拉和多行输入 */
.se-num, .se-aspect-num, .se-select, .se-textarea, .se-poster-prompt {
  border: 1px solid var(--glass-border); border-radius: var(--control-radius);
  background: var(--input-bg); color: var(--fg); font-family: inherit; font-size: 13px; outline: none;
}
:is(.se-num, .se-aspect-num, .se-select, .se-textarea, .se-poster-prompt):focus {
  border-color: color-mix(in srgb, var(--primary-fill) 70%, transparent); box-shadow: var(--focus-ring);
  outline: 2px solid transparent; /* 高对比度模式会抹掉光圈，由它画出停在哪个框 */
}
.se-num-wrap { display: inline-flex; align-items: center; gap: 4px; }
.se-num { width: 74px; padding: 4px 8px; text-align: right; font-variant-numeric: tabular-nums; }
.se-num::-webkit-outer-spin-button, .se-num::-webkit-inner-spin-button { opacity: 0.55; }
.se-num-unit { min-width: 12px; color: var(--fg-dim); font-size: 12px; } /* 秒、%、° 占一样宽，数值框右边才对得齐 */
.se-textarea { width: 100%; padding: 7px 10px; line-height: 1.5; resize: vertical; box-sizing: border-box; }
.se-select { flex: 1 1 0; min-width: 0; padding: 5px 8px; cursor: pointer; }
.se-substyle { display: flex; gap: 8px; }

/* 画布取向、清晰度、装框、变速、画面比例、画中画外形和边框：都是几选一，用分段选择 */
.se-canvas-kinds, .se-canvas-fit-grp, .se-speed-grp, .se-aspect-grp {
  display: flex; flex-wrap: wrap; gap: 2px; padding: 2px; border-radius: 10px; background: var(--chip-bg);
}
.se-canvas-kinds, .se-canvas-fit-grp, .se-field-box .se-aspect-grp { margin-left: auto; }
.se-canvas-kind, .se-canvas-fit-grp .se-fit, .se-speed, .se-aspect-btn {
  flex: 1 1 auto; min-height: 26px; padding: 3px 11px; border: none; border-radius: 8px; white-space: nowrap;
  background: transparent; color: var(--fg); font-size: 13px; line-height: 1.4; font-variant-numeric: tabular-nums; cursor: pointer;
}
.se-field-aspect .se-aspect-btn { padding-inline: 7px; } /* 五档要排进一行 */
:is(.se-canvas-kind, .se-canvas-fit-grp .se-fit, .se-speed, .se-aspect-btn):not(.on, :disabled):hover { background: color-mix(in srgb, var(--fg) 5%, transparent); }
:is(.se-canvas-kind, .se-canvas-fit-grp .se-fit, .se-speed, .se-aspect-btn).on { background: var(--segment-on); box-shadow: var(--segment-shadow); font-weight: 600; }

/* 普通按钮：灰底胶囊 */
.se-batch-btn, .se-tts-btn, .se-box-restore, .se-substyle-all, .se-substyle-reset,
.se-crop-reset, .se-poster-btn, .se-poster-clear {
  display: inline-flex; align-items: center; justify-content: center; gap: 5px; min-height: 30px; padding: 4px 13px;
  border: none; border-radius: var(--button-radius); background: var(--chip-bg); color: var(--fg);
  font-family: inherit; font-size: 13px; line-height: 1.4; text-decoration: none; cursor: pointer;
}
:is(.se-batch-btn, .se-tts-btn, .se-box-restore, .se-substyle-all, .se-substyle-reset,
.se-crop-reset, .se-poster-btn, .se-poster-clear):hover:not(:disabled) { background: var(--chip-hover); }
:is(.se-tts-btn, .se-speed, .se-box-restore, .se-poster-btn, .se-poster-clear, .se-poster-prompt):disabled { opacity: .5; cursor: not-allowed; }
/* 已挂的批量效果 */
.se-batch-btn.on { background: color-mix(in srgb, var(--primary-fill) 14%, transparent); color: var(--action-ink); font-weight: 600; }
.se-batch-btn.on:hover:not(:disabled) { background: color-mix(in srgb, var(--primary-fill) 20%, transparent); color: var(--fg); }
/* 正在裁剪时这枚按钮就是「完成裁剪」 */
.se-field-crop .se-tts-btn.on { background: var(--primary-fill); color: #fff; }
.se-field-crop .se-tts-btn.on:hover { background: var(--primary-hover); }
.se-batch-danger { color: var(--danger); background: color-mix(in srgb, var(--danger) 9%, transparent); }
.se-batch-danger:hover:not(:disabled) { color: #fff; background: var(--danger-fill); }
.se-batch-ops { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin: 4px 0 12px; }
.se-batch-btn { padding-inline: 6px; }
/* 按钮和名称同一行，回执、报错和成片卡另起一行铺满。外层不占格子，才排得成这样。 */
.se-field-tts { flex-wrap: wrap; }
.se-tts { display: contents; }
.se-tts-btn { margin-left: auto; }
.se-tts > :is(.se-tts-note, .se-ops-err, .se-ops-results) { flex: 1 0 100%; }
.se-tts-note { margin: 0; color: var(--fg-dim); font-size: 12px; line-height: 1.6; }

/* 智能海报和封面 */
.se-poster-grp { display: inline-flex; flex-wrap: wrap; justify-content: flex-end; gap: 6px; margin-left: auto; }
.se-poster-note { margin: 6px 0 0; padding: 0 2px; font-size: 12px; line-height: 1.55; color: var(--fg-dim); }
.se-poster-prompt { width: 100%; box-sizing: border-box; resize: vertical; min-height: 116px; padding: 7px 10px; line-height: 1.5; } /* 说明有五行，矮了会切掉半行 */

/* 自动剪掉停顿的成片卡：面板窄，缩略图缩小 */
.se-ops-hint { color: var(--fg-dim); }
.se-ops-err { margin: 0; color: var(--danger); font-size: 12px; line-height: 1.6; }
.se-ops-results { width: 100%; display: flex; flex-direction: column; gap: 8px; }
.se-props-autocut-results { margin-top: 4px; }
.se-ops-card { display: flex; gap: 10px; align-items: center; background: var(--tile-bg); border-radius: 12px; padding: 8px; }
.se-ops-thumb { width: 56px; height: 34px; object-fit: cover; border-radius: 6px; background: var(--chip-bg); flex: 0 0 auto; }
.se-ops-meta { display: flex; flex-direction: column; gap: 2px; min-width: 0; overflow-wrap: anywhere; }
.se-ops-cardname { color: var(--fg); font-size: 13px; font-weight: 500; }
.se-ops-size { color: var(--fg-dim); font-weight: 400; }
.se-ops-cardnote { color: var(--fg-dim); font-size: 12px; line-height: 1.5; }
.se-ops-dl { align-self: flex-start; color: var(--action-ink); font-size: 13px; font-weight: 500; text-decoration: none; margin-top: 2px; }

/* 已挂效果：浅蓝底小标签，点 × 摘掉 */
.se-eff-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.se-eff-chip { display: inline-flex; align-items: center; gap: 3px; background: color-mix(in srgb, var(--primary-fill) 14%, transparent); color: var(--action-ink); border-radius: 999px; padding: 2px 4px 2px 11px; font-size: 12px; line-height: 1.5; }
.se-eff-x { background: none; border: none; color: inherit; cursor: pointer; font-size: 15px; width: 26px; height: 26px; line-height: 1.4; padding: 0; border-radius: 50%; }
.se-eff-x:hover { color: #fff; background: var(--primary-fill); }

.se-substyle-ops { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; }
.se-substyle-hint { margin: 2px 0 0; font-size: 12px; line-height: 1.5; color: var(--fg-dim); }
.se-aspect { display: flex; flex-direction: column; gap: 8px; }
.se-aspect-custom { display: flex; align-items: center; gap: 6px; }
.se-aspect-num { width: 56px; padding: 4px 8px; font-variant-numeric: tabular-nums; text-align: center; }
.se-aspect-colon { color: var(--fg-dim); font-weight: 600; }

/* 位置、大小、旋转、透明度 */
.se-box-xy { display: flex; gap: 8px; flex: 1 1 auto; justify-content: flex-end; flex-wrap: wrap; }
.se-box-axis { color: var(--fg-dim); font-size: 12px; }
.se-box-cell .se-num { width: 49px; padding: 4px 2px 4px 6px; } /* 横纵两格排在一行 */
.se-applyall-note { font-size: 12px; color: var(--ok); }
.se-box-slide { display: flex; align-items: center; gap: 10px; flex: 1 1 auto; min-width: 0; justify-content: flex-end; }
.se-range { flex: 1 1 auto; min-width: 70px; max-width: 150px; cursor: pointer; }

@media (hover: none) {
  .se-canvas-kind, .se-canvas-fit-grp .se-fit, .se-num, .se-aspect-num, .se-select,
  .se-batch-btn, .se-tts-btn, .se-speed, .se-aspect-btn, .se-box-restore, .se-substyle-all, .se-substyle-reset,
  .se-crop-reset, .se-poster-btn, .se-poster-clear { min-height: 40px; }
  .se-num, .se-aspect-num, .se-select, .se-textarea, .se-poster-prompt { font-size: 16px; } /* 再小，手机浏览器点一下会放大整页 */
  .se-box-cell .se-num { width: 58px; }
  .se-eff-x { width: 40px; height: 40px; }
  .se-ops-dl { padding-block: 8px; }
}
</style>
