<script setup lang="ts">
// T53（2026-09-03）从 StudioEditor.vue 拆出：智能剪辑抽屉（能力探测 + 一键智能剪辑·预确认/复核/应用 + 一键成片）。
// 模板与样式逐字节迁入；aiCut*/one*/caps* 状态机在父级，经 inject 取用。父级 template v-if 壳保留（v-else-if 链不断）。
import { inject } from 'vue';
import { STUDIO_AICUT_DRAWER_CTX } from './ctx';
import { hotkeyLabel } from '../../utils/platform';
import LineIcon from './LineIcon.vue';
import StudioJobProgress from './StudioJobProgress.vue';
const {
  aiCutBusy, aiCutStage, aiCutErr, aiCutReview, aiCutPreflight,
  aiCutEmptyLead, aiCutMarkNote, aiCutSrcLabel,
  applyAiCut, cancelAiCut, cancelAiCutPreflight, discardAiCut, confirmAiCut, doAiSmartCut,
  aiAutoBusy, aiAutoNote, aiAutoStage,
  caps, capsErr, capsLoading, capDialogue, capsSecondaryOff, loadCaps,
  doOneclick, oneBusy, oneNote, oneReport, oneStage, oneRestoring, oneTracker, exporting, opBusy,
} = inject(STUDIO_AICUT_DRAWER_CTX)!;
</script>

<template>
          <div class="se-left-head">智能剪辑</div>
          <div class="se-drawer-body">
            <!-- 2.1 能力探测与前端灰显：如实显示各智能用途是否已配置可用，未配置的智能功能置灰并给诚实指引；基础剪辑与出片不受影响。 -->
            <div v-if="caps" class="se-caps">
              <div class="se-caps-head">
                <span>智能能力 · 按你配置的模型</span>
                <button class="se-caps-refresh" :disabled="capsLoading" @click="loadCaps" title="改了「模型」里的配置后点一下，重新探测各智能用途是否可用">{{ capsLoading ? '探测中…' : '刷新' }}</button>
              </div>
              <div class="se-caps-pills">
                <span v-for="r in caps.roles" :key="r.key" class="se-cap" :class="{ ready: r.ready, off: !r.ready }" :title="r.hint">
                  <span class="se-cap-dot" aria-hidden="true"></span>{{ r.label }}
                  <span class="se-cap-state">{{ r.ready ? '已就绪' : '未配置' }}</span>
                </span>
              </div>
              <!-- 焦点引导（不堆砌）：本页主行动只有「配好对话推理」——它解锁智能理解＋智能剪辑；其余进阶用途收敛成一行安静提示，逐项完整指引藏在上方徽标的悬浮里 -->
              <div class="se-caps-guide">
                <p v-if="capDialogue && !capDialogue.ready" class="se-caps-primary">
                  <span class="se-caps-primary-k">先配置对话大模型</span>
                  <span class="se-caps-primary-v">智能理解、智能剪辑都靠它（识图也由它兼任）。去「模型」里配一个（如 DeepSeek、豆包、通义千问）即可解锁。</span>
                </p>
                <p v-else-if="capDialogue && capDialogue.ready" class="se-caps-ok">✓ 智能理解与智能剪辑已就绪，随时可用。</p>
                <p v-if="capsSecondaryOff.length" class="se-caps-secondary">
                  <span class="se-caps-sec-names">{{ capsSecondaryOff.map((r) => r.label).join('、') }}</span> 等进阶用途暂未配置——用到字幕 / 配音 / 封面 / 配乐时再去「模型」里补即可，不影响现在的剪辑与出片。
                </p>
              </div>
            </div>
            <p v-else-if="capsLoading" class="se-caps-loading">正在探测智能能力…</p>
            <p v-else-if="capsErr" class="se-ops-err">✕ {{ capsErr }} <button class="se-caps-refresh" :disabled="capsLoading" @click="loadCaps">重试</button></p>
            <!-- 本抽屉 AI 主行动：让模型看懂整段画面、挑出可删废段，出一份可复核、可一键撤销的剪辑清单（2.5(c)）。对话模型没就绪则置灰指路。 -->
            <button
              class="se-op se-op-primary"
              :disabled="!!opBusy || aiCutBusy || !!aiCutPreflight || !(capDialogue && capDialogue.ready)"
              @click="doAiSmartCut"
              :title="capDialogue && capDialogue.ready ? '让 AI 看懂整段画面、自动挑废段，顺带自动加字幕、剪掉口头禅/语气词，并为重点句自动配图/配视频（生成视频自动去声）' : '需要先配置「对话大模型」（识图也由它兼任），再点上方「刷新」'"
            ><template v-if="aiCutBusy">智能分析中…</template><template v-else><LineIcon name="sparkle" />一键智能剪辑</template></button>
            <!-- 高消耗预确认（2.6）：真正抽帧识图、调大模型之前，先把「这一趟大概花多少」讲清楚，用户点「开始」才动手花额度（诚实：没确认就一分不花） -->
            <div v-if="aiCutPreflight" class="se-aicut-review">
              <div class="se-aicut-head">
                <span class="se-aicut-title">确认智能剪辑</span>
                <span class="se-aicut-src is-cost">高消耗动作</span>
              </div>
              <p class="se-aicut-lead">
                <template v-if="aiCutPreflight.frameCount > 0">这一趟将逐帧识别 <b>{{ aiCutPreflight.frameCount }}</b> 帧画面 ＋ <b>1</b> 次剪辑推理，</template>
                <template v-else>这一趟将做 <b>1</b> 次剪辑推理，</template>
                会用到你配置的<b>对话大模型</b>额度。
              </p>
              <p class="se-aicut-note">抽帧在本机完成，识图与出清单走你的大模型；出清单后还会让你复核，确认才落时间线、可随时撤销。</p>
              <div class="se-aicut-actions">
                <button class="se-aicut-apply" @click="confirmAiCut">开始智能剪辑</button>
                <button class="se-aicut-discard" @click="cancelAiCutPreflight">取消</button>
              </div>
            </div>
            <div v-if="aiCutBusy" class="se-aicut-progress">
              <LineIcon name="busy" /><span class="se-aicut-stage">{{ aiCutStage || '正在分析…' }}</span>
              <button class="se-aicut-stop" @click="cancelAiCut">停止</button>
            </div>
            <p v-if="aiCutErr" class="se-ops-err">✕ {{ aiCutErr }}</p>
            <!-- EDL 复核卡：AI 的清单先看清楚（剪几段·约剪多少·成片多长），确认才落时间轴（可撤销）；绝不自动改 -->
            <div v-if="aiCutReview" class="se-aicut-review">
              <div class="se-aicut-head">
                <span class="se-aicut-title">智能剪辑清单</span>
                <span class="se-aicut-src" :class="aiCutReview.source === 'ai' ? 'is-ai' : 'is-fallback'">{{ aiCutSrcLabel }}</span>
              </div>
              <template v-if="aiCutReview.segments.length">
                <p class="se-aicut-lead">将剪掉 <b>{{ aiCutReview.summary.cuts }}</b> 段、约 <b>{{ (aiCutReview.summary.cutMs / 1000).toFixed(1) }}</b> 秒；成片 {{ aiCutReview.beforeSec.toFixed(1) }} → <b>{{ aiCutReview.afterSec.toFixed(1) }}</b> 秒。</p>
                <p v-if="aiCutMarkNote" class="se-aicut-mark">ⓘ {{ aiCutMarkNote }}</p>
                <p v-if="aiCutReview.note" class="se-aicut-note">{{ aiCutReview.note }}</p>
                <div class="se-aicut-actions">
                  <button class="se-aicut-apply" @click="applyAiCut">应用到时间线</button>
                  <button class="se-aicut-discard" @click="discardAiCut">放弃</button>
                </div>
                <p class="se-aicut-tip">应用后可随时点「撤销」或按 {{ hotkeyLabel('Mod+Z') }} 整份还原。</p>
              </template>
              <template v-else>
                <p class="se-aicut-lead">{{ aiCutEmptyLead }}</p>
                <p v-if="aiCutReview.note" class="se-aicut-note">{{ aiCutReview.note }}</p>
                <div class="se-aicut-actions"><button class="se-aicut-discard" @click="discardAiCut">知道了</button></div>
              </template>
            </div>
            <!-- 应用后的接力（用户 2026-07-19）：自动字幕 + 重点句自动配图/配视频（生成视频自动去声）的进度与小结 -->
            <div v-if="aiAutoBusy" class="se-aicut-progress">
              <LineIcon name="busy" /><span class="se-aicut-stage">{{ aiAutoStage || '正在为重点句配画面…' }}</span>
            </div>
            <p v-if="aiAutoNote" class="se-aicut-note">✓ {{ aiAutoNote }}</p>
            <!-- 一键成片（第四期 4.4）：不动时间线，直接把素材交引擎自动编排出一版成片落「我的交付物」；逐步小结如实摆出每步成了/跳过了什么 -->
            <button
              class="se-op"
              v-if="!oneBusy && !oneTracker.restoreError.value"
              :disabled="oneRestoring || exporting || aiCutBusy"
              @click="doOneclick"
              title="不动当前时间线：把素材交给引擎按「剪辑→字幕→解说→配乐→封面海报→画中画」自动编排，出一版成片存进「我的交付物」；缺模型的步骤诚实跳过"
            ><template v-if="oneRestoring">正在读取任务…</template><template v-else><LineIcon name="clapper" />一键成片</template></button>
            <div v-if="oneBusy && oneStage" class="se-aicut-progress" role="status">
              <LineIcon name="busy" /><span class="se-aicut-stage">{{ oneStage }}</span>
            </div>
            <StudioJobProgress :tracker="oneTracker" />
            <ul v-if="oneReport.length" class="se-one-report">
              <li v-for="(st, i) in oneReport" :key="i" :class="'is-' + st.status">
                <b>{{ st.label }}</b>·{{ st.status === 'ok' ? '完成' : st.status === 'degraded' ? '降级完成' : st.status === 'empty' ? '无产出' : st.status === 'skipped' ? '跳过' : '失败' }}<span v-if="st.reason">（{{ st.reason }}）</span>
              </li>
            </ul>
            <p v-if="oneNote" class="se-aicut-note">{{ oneNote }}</p>
            <p class="se-caps-foot">不想配模型？选中一段视频后，右侧属性面板里（或右键这段视频）的「自动剪掉停顿」不依赖任何大模型、随时可用（它另存一段剪好的新成片，不改动时间线）。</p>
          </div>
</template>

<style scoped>
.se-left-head { padding: 12px 14px 10px; color: var(--fg); font-size: 14px; font-weight: 600; }
/* 工作区体（滚动区，纵向堆叠内容） */
.se-drawer-body { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; gap: 9px; padding: 2px 14px 14px; overflow-y: auto; }
.se-op {
  display: flex; align-items: center; justify-content: center; gap: 6px; min-height: 36px; padding: 6px 14px; border: none; border-radius: var(--button-radius);
  background: var(--chip-bg); color: var(--fg); font-size: 13px; font-weight: 500; line-height: 1.4; cursor: pointer;
}
.se-op:hover:not(:disabled) { background: var(--chip-hover); }
.se-op:disabled { opacity: 0.5; cursor: default; }
/* 本抽屉的主行动。蓝底白字留给顶栏「导出」和下面的确认按钮，这里用浅蓝底。 */
.se-op-primary { background: color-mix(in srgb, var(--primary-fill) 14%, transparent); color: var(--action-ink); font-weight: 600; }
.se-op-primary:hover:not(:disabled) { background: color-mix(in srgb, var(--primary-fill) 20%, transparent); color: var(--fg); }
.se-ops-err { margin: 8px 0 0; color: var(--danger); font-size: 12px; }
/* 各智能用途配好没有：配好的绿点，没配的灰点加一句指引 */
.se-caps { width: 100%; box-sizing: border-box; background: var(--tile-bg); border-radius: 12px; padding: 12px 13px; margin: 0 0 4px; }
.se-caps-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; color: var(--fg); font-size: 13px; font-weight: 600; }
.se-caps-refresh { min-height: 28px; padding: 3px 11px; border: none; border-radius: var(--button-radius); background: var(--chip-bg); color: var(--fg); font-size: 12px; font-weight: 500; cursor: pointer; white-space: nowrap; }
.se-caps-refresh:hover:not(:disabled) { background: var(--chip-hover); }
.se-caps-refresh:disabled { opacity: 0.5; cursor: default; }
.se-caps-pills { display: flex; flex-wrap: wrap; gap: 6px; margin: 9px 0 0; }
.se-cap { display: inline-flex; align-items: center; gap: 5px; font-size: 12px; padding: 3px 10px; border-radius: 999px; background: var(--chip-bg); white-space: nowrap; }
.se-cap-dot { width: 7px; height: 7px; border-radius: 50%; flex: 0 0 auto; background: var(--fg-faint); }
.se-cap.ready { background: color-mix(in srgb, var(--ok) 9%, transparent); color: var(--ok); }
.se-cap.ready .se-cap-dot { background: var(--ok); }
.se-cap.off { color: var(--fg-dim); }
.se-caps-guide { margin: 11px 0 0; display: flex; flex-direction: column; gap: 8px; }
.se-caps-primary { display: flex; flex-direction: column; gap: 3px; margin: 0; padding: 10px 12px; border-radius: 9px; background: color-mix(in srgb, var(--primary-fill) 9%, transparent); }
.se-caps-primary-k { color: var(--action-ink); font-size: 13px; font-weight: 600; }
.se-caps-primary-v { color: var(--fg); font-size: 12px; line-height: 1.6; }
.se-caps-ok { margin: 0; color: var(--ok); font-size: 13px; }
.se-caps-secondary { margin: 0; color: var(--fg-dim); font-size: 12px; line-height: 1.6; }
.se-caps-sec-names { color: var(--fg); }
.se-caps-loading { margin: 2px 0 4px; color: var(--fg-dim); font-size: 12px; }
.se-caps-foot { margin: 2px 0 0; color: var(--fg-dim); font-size: 12px; line-height: 1.65; }
.se-aicut-progress { display: flex; align-items: center; gap: 8px; margin: 4px 0 0; color: var(--action-ink); font-size: 12px; }
.se-aicut-stage { flex: 1 1 auto; min-width: 0; }
.se-aicut-stop, .se-aicut-apply, .se-aicut-discard {
  flex: 0 0 auto; min-height: 32px; padding: 5px 15px; border: none; border-radius: var(--button-radius);
  background: var(--chip-bg); color: var(--fg); font-size: 13px; font-weight: 500; cursor: pointer;
}
.se-aicut-stop:hover, .se-aicut-discard:hover { background: var(--chip-hover); }
.se-aicut-review { box-sizing: border-box; margin: 4px 0 0; background: var(--tile-bg); border-radius: 12px; padding: 13px; display: flex; flex-direction: column; gap: 8px; }
.se-aicut-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.se-aicut-title { color: var(--fg); font-size: 14px; font-weight: 600; }
.se-aicut-src { font-size: 12px; padding: 2px 9px; border-radius: 999px; white-space: nowrap; }
.se-aicut-src.is-ai { color: var(--action-ink); background: color-mix(in srgb, var(--primary-fill) 12%, transparent); }
.se-aicut-src.is-fallback, .se-aicut-src.is-cost { color: var(--warn); background: color-mix(in srgb, var(--warn) 9%, transparent); }
.se-aicut-lead { margin: 0; color: var(--fg); font-size: 13px; line-height: 1.6; }
.se-aicut-lead b { font-weight: 600; font-variant-numeric: tabular-nums; }
.se-aicut-mark { margin: 0; color: var(--text-amber); font-size: 12px; line-height: 1.6; }
.se-aicut-note { margin: 0; color: var(--fg-dim); font-size: 12px; line-height: 1.6; }
/* 一键成片的逐步小结，每步一行：完成绿、降级黄、跳过灰、失败红 */
.se-one-report { list-style: none; margin: 0; padding: 10px 12px; border-radius: 12px; background: var(--tile-bg); display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: var(--fg-dim); }
.se-one-report li.is-ok { color: var(--ok); }
.se-one-report li.is-degraded { color: var(--warn); }
.se-one-report li.is-failed { color: var(--danger); }
.se-aicut-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; margin: 3px 0 0; }
.se-aicut-apply { order: 1; background: var(--primary-fill); color: #fff; }
.se-aicut-apply:hover { background: var(--primary-hover); }
.se-aicut-tip { margin: 1px 0 0; color: var(--fg-dim); font-size: 12px; line-height: 1.5; }
@media (hover: none) {
  .se-op, .se-caps-refresh, .se-aicut-stop, .se-aicut-apply, .se-aicut-discard { min-height: 40px; }
}
</style>
