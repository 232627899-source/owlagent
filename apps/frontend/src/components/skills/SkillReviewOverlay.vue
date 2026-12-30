<script setup lang="ts">
// T53（2026-09-03）从 SkillsPanel.vue 拆出：技能复盘弹窗（健康结论/真实统计/诊断/建议 + 自我进化确认闸）。
// 模板与样式逐字节迁入；数据与进化提案逻辑留父级，经 inject 取用。
import { inject } from 'vue';
import { SKILL_REVIEW_OVERLAY_CTX } from './ctx';
import { ICONS } from '../../utils/icons';
const {
  reviewFor, closeReview, reviewData, reviewLoading, reviewError, reviewTone, reviewIcon,
  evoData, evoLoading, evoError, evoApplying, evoAppliedMsg,
  openEvolution, evoRemovalIcon, applyEvolutionNow, goAddTriggers,
} = inject(SKILL_REVIEW_OVERLAY_CTX)!;
</script>

<template>
    <div v-if="reviewFor" class="sub-overlay" v-backdrop-close="closeReview">
      <div class="sub-card" role="dialog" aria-modal="true" aria-label="技能复盘">
        <header class="ph">
          <strong>技能复盘 · {{ reviewFor }}</strong>
          <button class="x" @click="closeReview" aria-label="关闭" v-html="ICONS.close"></button>
        </header>
        <div v-if="reviewLoading" class="empty sm">体检中…</div>
        <div v-else-if="reviewError" class="empty sm">{{ reviewError }}</div>
        <template v-else-if="reviewData">
          <!-- 一句话健康结论 -->
          <div class="rv-summary" :class="reviewTone">{{ reviewData.summary }}</div>

          <!-- 真实统计（绝不估算） -->
          <div class="rv-stats">
            <span class="rv-stat" title="手动点「使用」用过多少次">手动用 {{ reviewData.stats.useCount }} 次</span>
            <span class="rv-stat" title="最近的自动调用记录里，这个技能被自动命中多少轮">自动命中 {{ reviewData.stats.appliedCount }} 轮</span>
            <span v-if="reviewData.stats.appliedCount > 0" class="rv-stat" title="其中有把握的命中（强 / 中），与「仅因置顶常驻」区分">有把握 {{ reviewData.stats.confidentHits }} 次</span>
            <span class="rv-stat" :class="{ off: reviewData.generation === 'v1' }">{{ reviewData.generation === 'v2' ? '第二代能力包' : '第一代纯指令' }}</span>
            <span v-if="!reviewData.enabled" class="rv-stat off">已停用</span>
            <span v-else-if="reviewData.muted" class="rv-stat off">已否决自动</span>
          </div>

          <!-- 逐条诊断 -->
          <div class="mf-sec-h">诊断</div>
          <ul class="rv-findings">
            <li v-for="(f, i) in reviewData.findings" :key="'rf-' + i" class="rv-finding" :class="f.level">
              <span class="rv-dot">{{ reviewIcon(f.level) }}</span>
              <span class="rv-msg">{{ f.message }}</span>
            </li>
            <li v-if="!reviewData.findings.length" class="rv-finding good">
              <span class="rv-dot">✓</span>
              <span class="rv-msg">暂时没发现明显问题。</span>
            </li>
          </ul>

          <!-- 改进方向（确定性派生·非模型生成） -->
          <template v-if="reviewData.suggestions.length">
            <div class="mf-sec-h">改进建议</div>
            <ul class="rv-suggest">
              <li v-for="(g, i) in reviewData.suggestions" :key="'rs-' + i">{{ g }}</li>
            </ul>
          </template>

          <!-- 自我进化·确认闸（FR5 Q1）：系统确定性算出"该删哪些过宽/重复/纯虚词触发词"，经你点「确认应用」才存为新版本(可回滚)。绝不自动改、绝不动技能本体。 -->
          <div class="mf-sec-h">自我进化 · 确认后生效</div>
          <div class="evo">
            <!-- 应用回执（成功 / 已无可改） -->
            <div v-if="evoAppliedMsg" class="evo-done">{{ evoAppliedMsg }}</div>
            <div v-if="evoError" class="evo-err">{{ evoError }}</div>

            <!-- 还没生成提案：一句话引导 + 生成按钮 -->
            <template v-if="!evoData">
              <p class="evo-intro">系统会据你的「错例考题」自动算出该删哪些过宽 / 重复 / 纯虚词的触发词，并复验前后误命中数。先看提案，确认后才生效。</p>
              <button class="mini" :disabled="evoLoading" @click="openEvolution">{{ evoLoading ? '生成中…' : '生成触发词优化提案' }}</button>
            </template>

            <!-- 已生成提案 -->
            <template v-else>
              <div class="evo-summary" :class="{ act: evoData.actionable }">{{ evoData.summary }}</div>

              <!-- 拟删除的触发词清单（每条带缘由） -->
              <template v-if="evoData.removals.length">
                <div class="evo-h">拟删除 {{ evoData.removals.length }} 条触发词</div>
                <ul class="evo-removals">
                  <li v-for="(rm, i) in evoData.removals" :key="'evo-rm-' + i" :class="rm.code">
                    <span class="evo-ic" :title="rm.code">{{ evoRemovalIcon(rm.code) }}</span>
                    <span class="evo-rm-body"><code class="evo-val">{{ rm.value }}</code><span class="evo-reason">{{ rm.reason }}</span></span>
                  </li>
                </ul>
                <!-- 改完触发词长啥样 -->
                <div class="evo-next"><span class="evo-next-k">改后触发词</span><span class="evo-next-v">{{ evoData.nextTriggers || '（无触发词，将转为纯靠技能名/说明召回）' }}</span></div>
              </template>

              <!-- 复验：考题误命中前后对比（真实复算·绝不估算） -->
              <div v-if="evoData.exam.total > 0" class="evo-exam">
                <span class="evo-exam-k">考题复验</span>
                <span class="evo-exam-v">{{ evoData.exam.total }} 条考题中，这条技能误命中：<b>{{ evoData.exam.beforeHits }}</b> → <b :class="{ better: evoData.exam.afterHits < evoData.exam.beforeHits }">{{ evoData.exam.afterHits }}</b></span>
              </div>
              <ul v-if="evoData.exam.residual.length" class="evo-residual">
                <li class="evo-residual-h">改后仍会误命中（去触发词解决不了的）：</li>
                <li v-for="(t, i) in evoData.exam.residual" :key="'evo-rs-' + i">「{{ t }}」</li>
              </ul>

              <!-- 确认闸：只有 actionable 才给「确认应用」；无可自动优化时（如还没设触发词）给「去补触发词」直达编辑器，别让用户卡在只能收起 -->
              <div class="evo-actions">
                <button v-if="evoData.actionable" class="mini ok" :disabled="evoApplying" @click="applyEvolutionNow">{{ evoApplying ? '应用中…' : '确认应用，存为新版本' }}</button>
                <button v-else class="mini ok" @click="goAddTriggers">去补触发词 →</button>
                <button class="mini" :disabled="evoApplying" @click="evoData = null">{{ evoData.actionable ? '取消' : '收起' }}</button>
              </div>
            </template>
          </div>

          <div class="mf-tip">这份复盘由系统据真实用量与自动调用记录自动生成、只读不改；建议是「该往哪改」的方向，想改请点「编辑」。自我进化只会调整触发词、且必须经你确认才生效，绝不自动改写技能正文。</div>
        </template>
      </div>
    </div>
</template>

<style scoped>
.empty.sm { padding: 12px 0; font-size: var(--font-caption); }
.mini:disabled { opacity: .5; cursor: default; }
.mf-sec-h { margin: 18px 0 8px; color: var(--fg); font-size: var(--font-caption); font-weight: 600; }
.mf-tip { margin-top: 16px; color: var(--fg-dim); font-size: var(--font-caption); line-height: 1.6; }
.rv-summary, .evo-summary { padding: 12px 16px; border-radius: var(--ui-radius); color: var(--fg); background: var(--tile-bg); font-size: var(--font-control); line-height: 1.6; }
.rv-summary { font-weight: 600; }
.rv-summary.good { background: color-mix(in srgb, var(--ok) 10%, var(--dialog-surface)); }
.rv-summary.warn { background: color-mix(in srgb, var(--warn) 12%, var(--dialog-surface)); }
.evo-summary { padding: 10px 14px; font-size: var(--font-caption); }
.evo-summary.act { background: color-mix(in srgb, var(--primary-fill) 10%, var(--dialog-surface)); }
.rv-stats { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
.rv-stat, .evo-next-k, .evo-exam-k {
  flex: none; padding: 1px 9px; border-radius: 999px; color: var(--fg-dim); background: var(--chip-bg); font-size: 12px; font-weight: 500; line-height: 1.7;
}
.rv-stat.off { color: var(--danger); background: color-mix(in srgb, var(--danger) 9%, transparent); }
.rv-findings, .evo-removals { margin: 0; padding: 0; overflow: hidden; border-radius: var(--ui-radius); background: var(--tile-bg); list-style: none; }
.rv-finding, .evo-removals li { display: flex; align-items: baseline; gap: 8px; padding: 9px 16px; }
.rv-finding + .rv-finding, .evo-removals li + li { border-top: 1px solid var(--line-soft); }
.rv-dot, .evo-ic { flex: none; width: 16px; color: var(--fg-dim); font-weight: 600; text-align: center; }
.rv-finding.good .rv-dot { color: var(--ok); }
.rv-finding.warn .rv-dot, .evo-removals li.false-trigger .evo-ic { color: var(--warn); }
.rv-msg { color: var(--fg); font-size: var(--font-caption); line-height: 1.6; }
.rv-suggest { display: flex; flex-direction: column; gap: 5px; margin: 0; padding-left: 20px; }
.rv-suggest li { color: var(--fg-dim); font-size: var(--font-caption); line-height: 1.6; }

/* 自我进化：先给提案，点了确认才改触发词。 */
.evo { display: flex; flex-direction: column; align-items: stretch; gap: 10px; }
.evo > .mini { align-self: flex-start; }
.evo-intro { margin: 0; color: var(--fg-dim); font-size: var(--font-caption); line-height: 1.6; }
.evo-h { color: var(--fg); font-size: var(--font-caption); font-weight: 600; }
.evo-rm-body { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.evo-val { align-self: flex-start; padding: 0 6px; border-radius: 5px; color: var(--fg); background: color-mix(in srgb, var(--danger) 12%, transparent); font-size: 12px; font-weight: 600; text-decoration: line-through; overflow-wrap: anywhere; }
.evo-reason { color: var(--fg-dim); font-size: 12px; line-height: 1.6; }
.evo-next, .evo-exam { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px; font-size: var(--font-caption); line-height: 1.6; }
.evo-next-v { color: var(--action-ink); font-weight: 600; word-break: break-all; }
.evo-exam-v { color: var(--fg); }
.evo-exam-v b { font-weight: 600; }
.evo-exam-v b.better { color: var(--ok); }
.evo-residual { display: flex; flex-direction: column; gap: 2px; margin: 0; padding: 0; list-style: none; }
.evo-residual li { color: var(--fg-dim); font-size: 12px; line-height: 1.6; }
.evo-residual li.evo-residual-h { color: var(--warn); font-weight: 600; }
.evo-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; margin-top: 2px; }
/* 这个弹窗里真正会改东西的只有这一下，用主按钮，放最右。 */
.evo-actions .mini.ok { order: 1; color: #fff; background: var(--primary-fill); }
.evo-actions .mini.ok:hover:not(:disabled) { background: var(--primary-hover); }
.evo-done { padding: 9px 14px; border-radius: var(--control-radius); color: var(--ok); background: color-mix(in srgb, var(--ok) 10%, var(--dialog-surface)); font-size: var(--font-caption); line-height: 1.6; }
.evo-err { color: var(--danger); font-size: var(--font-caption); line-height: 1.6; }
</style>
