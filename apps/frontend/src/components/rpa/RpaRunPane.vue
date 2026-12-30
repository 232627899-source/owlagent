<script setup lang="ts">
// C21 RpaPanel 拆分（2026-09-22）：本文件的模板与样式从 RpaPanel.vue 逐行搬来，状态 / 函数全在父级，经 RPA_RUN_PANE_CTX 注入。
import { inject } from 'vue';
import { ICONS } from '../../utils/icons';
import { RPA_RUN_PANE_CTX } from './ctx';
import { FIELD_LABELS, RUN_STATUS_LABEL, STEP_STATUS_LABEL } from '../../utils/rpaOptions';
import { chainText, lostFilesText } from '../../utils/rpaRunFmt';
import { fmtVerField } from '../../utils/rpaformat';
import { closeBatch } from '../../utils/rpaRunBoard';
import { onEnter } from '../../utils/panelStack';

const {
  adoptRepair, askAiAnalyze, askAiRepair, batch, batchSummary, busy, copyRunText, currentStepLabel, expandDetail,
  filesOfStep, humanInput, answer, repair, resumeRun, resumeWithInput, resuming, runDrawer, runDuration,
  runFlow, runPaneW, running, showRun, startPaneResize, stopRun, stopping, waitingKind
} = inject(RPA_RUN_PANE_CTX)!;
const closeCard = (): void => closeBatch(batch); // 模板里的 batch 已经拆开了，要在这里把 ref 交过去
</script>

<template>
      <!-- 右：执行结果（跑流程时滑出·分线可拖拽调宽） -->
      <div v-if="showRun && running" class="pane-resizer" title="按住拖拽调整结果栏宽度" @mousedown="startPaneResize('runpane', $event)"></div>
      <aside v-if="showRun && running" class="run-pane" :class="{ 'drawer-open': runDrawer }" :style="{ width: runPaneW + 'px' }">
        <div class="run-head">
          <button class="x pane-x" @click="showRun = false" aria-label="收起结果栏" v-html="ICONS.close"></button>
          <strong>执行结果：{{ running.flow_name }}</strong>
          <span class="badge" :class="running.status">{{ RUN_STATUS_LABEL[running.status] || running.status }}</span>
          <span v-if="runDuration(running)" class="dim">用时 {{ runDuration(running) }}</span>
          <span v-if="currentStepLabel()" class="dim running-now">{{ currentStepLabel() }}</span>
        </div>
        <p v-if="running.rpa_granted && running.rpa_granted.length" class="notify-note" data-testid="rpa-run-granted">
          🔓 本次运行已按 RPA 默认授权启用：{{ running.rpa_granted.join('、') }}
        </p>
        <p v-if="running.rpa_missing && running.rpa_missing.length" class="perm-missing" data-testid="rpa-run-missing">
          本次运行差这些权限：{{ running.rpa_missing.join('、') }}——请到「用户管理」给这个账号授予对应权限后重跑。
        </p>
        <p v-if="running.error" class="err">{{ running.error }}</p>
        <!-- 通知送达回执（2026-08-18）：如实露出（已送达/未送达+原因）——发送失败绝不影响运行结果本身 -->
        <p v-if="running.notify && (running.notify.sent || running.notify.error)" class="notify-note"
           :data-testid="'rpa-run-notify-' + (running.notify.sent ? 'sent' : 'fail')">
          {{ running.notify.sent ? '🔔 已发送运行通知' : '🔔 运行通知未送达' }}{{ running.notify.error ? `（${running.notify.error}）` : '' }}：{{ running.notify.text }}
        </p>
        <!-- 链式触发标注（2026-08-18）：这次运行是被谁自动触发的 + 成功后的下一个流程跑没跑、结果如何 -->
        <p v-if="running.triggered_by" class="notify-note" data-testid="rpa-run-triggeredby">⛓ {{ running.triggered_by }}</p>
        <p v-if="running.chain && running.chain.length" class="notify-note" data-testid="rpa-run-chain">
          ⛓ 成功后的下一个流程：{{ chainText(running.chain) }}
        </p>
        <div class="run-steps">
          <div v-for="(s, si) in running.steps" :key="s.id + '_' + si" class="run-step">
            <span class="tl-dot" :class="s.status"></span>
            <span class="step-kind">{{ s.kind }}</span>
            <span :class="'step-st ' + s.status">{{ STEP_STATUS_LABEL[s.status] || s.status }}</span>
            <span class="step-detail" :class="{ clamped: !expandDetail[si] }" @click="String(s.detail || '').length > 120 && (expandDetail[si] = !expandDetail[si])"
                  :title="String(s.detail || '').length > 120 ? '点击展开/收起全文' : ''">{{ s.detail }}
              <template v-for="fd in filesOfStep(s.id)" :key="fd.url">
                <a :href="fd.url" download class="file-link step-file"><span class="line-icon" aria-hidden="true" v-html="ICONS.download"></span>{{ fd.name }}</a>
              </template>
            </span>
          </div>
        </div>
        <div v-if="running.status === 'waiting'" class="waiting-box">
          <template v-if="waitingKind === 'input.request'">
            <input v-model="humanInput" class="in" :type="answer.secret ? 'password' : 'text'"
                   :required="answer.required" autocomplete="off" :spellcheck="false"
                   :placeholder="answer.required ? '请先填写，后续步骤需要这次回答' : '请输入回答（可留空）'"
                   @keydown.enter="onEnter($event, resumeWithInput)" />
            <button class="btn primary" :disabled="answer.missing || resuming.has(running.flow_id || '')" @click="resumeWithInput">提交并继续 ⏩</button>
          </template>
          <button v-else class="btn primary" :disabled="resuming.has(running.flow_id || '')" @click="resumeRun(running.flow_id || '')">⏩ 我已确认，继续执行</button>
        </div>
        <p v-if="lostFilesText(running.files)" class="err" data-testid="rpa-run-lostfiles">{{ lostFilesText(running.files) }}</p>
        <div v-if="(running.files || []).some((x) => x.url)" class="run-files">
          <div class="dim">本次运行产出的文件：</div>
          <a v-for="fd in (running.files || []).filter((x) => x.url)" :key="fd.url" :href="fd.url" download class="file-card">
            <span class="line-icon" aria-hidden="true" v-html="ICONS.download"></span>{{ fd.name || fd.type }}
          </a>
        </div>
        <p v-if="repair.err" class="err">{{ repair.err }}</p>
        <div v-if="repair.draft" class="repair-box">
          <div class="repair-title">🔧 AI 修复建议（还未生效——点「采纳」才落成新版本）</div>
          <div v-for="w in repair.draft.warnings" :key="w" class="repair-warn">⚠ {{ w }}</div>
          <table class="diff-table">
            <thead><tr><th style="width:76px"></th><th>原步骤</th><th>修复后</th></tr></thead>
            <tbody>
              <tr v-for="f in FIELD_LABELS" :key="f.key"
                  :class="{ changed: fmtVerField(repair.draft.original[f.key]) !== fmtVerField(repair.draft.fixed[f.key]) }">
                <td class="fl">{{ f.label }}</td>
                <td class="old">{{ fmtVerField(repair.draft.original[f.key]) }}</td>
                <td class="new">{{ fmtVerField(repair.draft.fixed[f.key]) }}</td>
              </tr>
            </tbody>
          </table>
          <div class="repair-actions">
            <button class="mini" :disabled="repair.busy" @click="repair.draft = null">✕ 丢弃</button>
            <button class="mini primary" :disabled="repair.busy" @click="adoptRepair">✓ 采纳（落成新版本）</button>
          </div>
        </div>
        <div class="run-actions">
          <button v-if="running.status === 'running'" class="mini danger" :disabled="stopping.has(running.flow_id || '')" @click="stopRun(running.flow_id || '')">{{ stopping.has(running.flow_id || '') ? '正在停止…' : '■ 停止' }}</button>
          <button v-else class="mini" :disabled="busy" @click="runFlow(running.flow_id || '')">↻ 再跑一次</button>
          <button class="mini" @click="copyRunText" title="把执行结果复制成文字">复制结果</button>
          <button v-if="running.status === 'failed' || running.status === 'waiting'" class="mini"
                  title="把这次失败/暂停的账交给 AI 分析原因" @click="askAiAnalyze(running.flow_name)"><span class="line-icon" aria-hidden="true" v-html="ICONS.search"></span>问 AI 分析</button>
          <button v-if="running.status === 'failed'" class="mini" :disabled="repair.busy"
                  title="让 AI 针对失败的这一步给出修复版（差异对照·采纳才生效）" @click="askAiRepair"><span class="line-icon" aria-hidden="true" v-html="ICONS.edit"></span>{{ repair.busy ? 'AI 正在生成修复…' : 'AI 修复' }}</button>
          <button class="btn ghost" @click="showRun = false">收起</button>
        </div>
      </aside>

      <!-- 批量顺序运行进度卡（2026-08-18·右下角）：第 k/N 个·当前流程名·逐个成败点数·跑完中文汇总 -->
      <button v-if="batch?.folded && !batch.done" class="batch-card batch-strip" data-testid="rpa-batch-strip"
              title="点开看进度，或者让后面的不跑" @click="batch.folded = false">批量运行第 {{ batch.k }}/{{ batch.n }} 个 · {{ batch.note ? '正在等' : '正在跑' }}：{{ batch.current }}</button>
      <div v-else-if="batch" class="batch-card" data-testid="rpa-batch-card">
        <div class="batch-card-head">
          <strong>{{ batch.done ? '批量运行汇总' : '批量顺序运行中' }}</strong>
          <button class="sclose" :title="batch.done ? '关闭汇总' : '收成一个小条，后面的照样接着跑'" @click="closeCard" v-html="ICONS.close"></button>
        </div>
        <div v-if="!batch.done" class="dim" data-testid="rpa-batch-progress">第 {{ batch.k }}/{{ batch.n }} 个 · 正在跑：{{ batch.current || '…' }}</div>
        <div v-if="batch.note" class="err" data-testid="rpa-batch-note">{{ batch.note }}</div>
        <div class="batch-bar-line"><i :style="{ width: Math.min(100, batch.items.length / batch.n * 100) + '%' }"></i></div>
        <div class="batch-items">
          <div v-for="(it, ii) in batch.items" :key="ii" class="batch-item" :data-testid="'rpa-batch-item-' + ii">
            <span class="step-st" :class="it.status">{{ RUN_STATUS_LABEL[it.status] || it.status }}</span>
            <span class="batch-name">{{ it.name }}</span>
            <span v-if="it.brief" class="dim batch-brief">{{ it.brief }}</span>
          </div>
        </div>
        <div v-if="batch.done" class="batch-sum" data-testid="rpa-batch-summary">{{ batchSummary() }}</div>
        <button v-else class="mini" :disabled="batch.quit" data-testid="rpa-batch-quit" title="正在跑的这个不停，后面的不再开始" @click="batch.quit = true">{{ batch.quit ? '后面的不会再跑了' : '后面的不跑了' }}</button>
      </div>
</template>

<style scoped>
/* scoped-style-gate: allow pending_check succeeded verified — 步骤和运行状态的类名由后端返回的状态拼进 :class，字面量不在本文件里 */
.err { margin: 0; color: var(--danger); font-size: var(--font-caption); line-height: 1.6; overflow-wrap: anywhere; }
.dim { font-size: 12px; color: var(--fg-dim); }
.mini { min-height: 30px; padding: 4px 13px; border: 0; border-radius: var(--button-radius); background: var(--chip-bg); color: var(--fg); font-size: var(--font-caption); font-weight: 500; white-space: nowrap; cursor: pointer; }
.mini:enabled:hover { background: var(--chip-hover); }
.mini:disabled { opacity: .5; cursor: default; }
.mini.primary { background: var(--primary-fill); color: #fff; }
.mini.primary:enabled:hover { background: var(--primary-hover); }
.mini.danger { background: color-mix(in srgb, var(--danger) 9%, transparent); color: var(--danger); }
.mini.danger:enabled:hover { background: color-mix(in srgb, var(--danger) 10%, transparent); }
.btn { min-height: 34px; padding: 6px 16px; border: 0; border-radius: var(--button-radius); background: var(--chip-bg); color: var(--fg); font-size: var(--font-control); font-weight: 500; cursor: pointer; }
.btn.primary { background: var(--primary-fill); color: #fff; }
.btn.primary:enabled:hover { background: var(--primary-hover); }
.btn:disabled { opacity: .5; cursor: default; }
.btn.ghost { min-height: 30px; margin-left: auto; padding: 4px 10px; background: transparent; color: var(--action-ink); font-size: var(--font-caption); }
.btn.ghost:hover { background: var(--chip-bg); }
.in { min-width: 0; min-height: 34px; padding: 5px 11px; border: 1px solid var(--glass-border); border-radius: var(--control-radius); background-color: var(--input-bg); color: var(--fg); font-size: var(--font-control); line-height: 1.5; }
.in:focus-visible { outline: 2px solid transparent; border-color: color-mix(in srgb, var(--primary-fill) 70%, transparent); box-shadow: var(--focus-ring); }
.sclose { flex: none; display: inline-grid; place-items: center; width: 26px; height: 26px; margin-left: 2px; padding: 0; border: 0; border-radius: 50%; background: transparent; color: var(--fg-dim); font-size: 13px; cursor: pointer; }
:is(.x, .sclose) :deep(svg) { width: 14px; height: 14px; }
.sclose:hover { background: var(--chip-bg); color: var(--fg); }
/* —— 右侧执行结果栏：长流程名、长错误、窄栏按钮都换行，不溢出 —— */
.run-pane { flex: none; min-width: 0; display: flex; flex-direction: column; gap: 10px; padding: 14px; overflow-y: auto; border-left: 1px solid var(--line-soft); background: var(--rail-bg); }
.run-head { display: flex; align-items: center; gap: 6px 8px; flex-wrap: wrap; }
.run-head strong { flex: 1 1 calc(100% - 52px); min-width: 0; font-size: 15px; font-weight: 600; overflow-wrap: anywhere; }
.x { flex: none; align-self: flex-start; display: grid; place-items: center; width: 28px; height: 28px; padding: 0; border: 0; border-radius: 50%; background: var(--chip-bg); color: var(--fg-dim); font-size: 13px; cursor: pointer; }
.x:hover { background: var(--chip-hover); color: var(--fg); }
.badge { flex: none; padding: 1px 9px; border-radius: 999px; background: var(--chip-bg); color: var(--fg-dim); font-size: 12px; line-height: 1.6; }
.badge.succeeded { background: color-mix(in srgb, var(--ok) 11%, transparent); color: var(--ok); }
.badge.failed { background: color-mix(in srgb, var(--danger) 9%, transparent); color: var(--danger); }
.badge.waiting { background: color-mix(in srgb, var(--warn) 10%, transparent); color: var(--warn); }
.badge.running { background: color-mix(in srgb, var(--primary-fill) 12%, transparent); color: var(--action-ink); animation: pulse 1.4s ease-in-out infinite; }
.running-now { color: var(--action-ink); animation: pulse 1.4s ease-in-out infinite; }
@keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: .45; } }
.notify-note, .perm-missing { margin: 0; padding: 9px 12px; border-radius: 10px; font-size: var(--font-caption); line-height: 1.6; overflow-wrap: anywhere; }
.notify-note { background: var(--chip-bg); color: var(--fg); }
.perm-missing { background: color-mix(in srgb, var(--danger) 8%, transparent); color: var(--danger); }
/* 步骤时间线：左边一串圆点，颜色就是这一步的结果 */
.run-steps { display: flex; flex-direction: column; gap: 7px; }
.run-step { position: relative; display: flex; gap: 8px; align-items: baseline; padding-left: 18px; font-size: 12px; line-height: 1.55; }
.run-step:not(:last-child)::before { content: ""; position: absolute; left: 4px; top: 16px; bottom: -9px; width: 1px; background: var(--tile-line); }
.tl-dot { flex: none; position: absolute; left: 0; top: 5px; width: 9px; height: 9px; border-radius: 50%; background: var(--fg-faint); }
.tl-dot.succeeded { background: var(--ok); }
.tl-dot.failed { background: var(--danger); }
.tl-dot:is(.waiting, .pending_check) { background: var(--warn); }
.tl-dot.running { background: var(--primary-fill); animation: pulse 1.1s ease-in-out infinite; }
.step-kind { flex: none; color: var(--fg-dim); font-family: var(--ui-mono); white-space: nowrap; }
.step-st { flex: none; }
.step-st:is(.succeeded, .verified) { color: var(--ok); }
.step-st.failed { color: var(--danger); }
.step-st.pending_check { color: var(--warn); }
.step-detail { flex: 1; min-width: 0; color: var(--fg-dim); overflow-wrap: anywhere; cursor: pointer; }
.step-detail.clamped { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.step-detail:not(.clamped) { white-space: pre-wrap; word-break: break-all; }
.file-link { color: var(--action-ink); font-size: 12px; text-decoration: none; }
.step-file { margin-left: 8px; }
.waiting-box { display: flex; flex-direction: column; gap: 8px; padding: 12px; border-radius: var(--ui-radius); background: color-mix(in srgb, var(--warn) 10%, transparent); }
.run-files { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.line-icon { flex: none; display: inline-block; vertical-align: -2px; margin-right: 4px; }
.line-icon :deep(svg) { display: block; width: 14px; height: 14px; }
.file-card { display: inline-flex; align-items: center; gap: 4px; min-height: 32px; padding: 5px 14px; border-radius: 16px; background: var(--chip-bg); color: var(--action-ink); font-size: var(--font-caption); text-decoration: none; overflow-wrap: anywhere; }
.file-card:hover { background: var(--chip-hover); color: var(--fg); }
/* AI 修复建议：原步骤和修复后按字段并排，改动的行变底色 */
.repair-box { display: flex; flex-direction: column; gap: 10px; padding: 14px; border-radius: var(--ui-radius); background: var(--tile-bg); }
.repair-title { font-size: var(--font-control); font-weight: 600; }
.repair-warn { font-size: 12px; line-height: 1.55; color: var(--warn); }
.diff-table { width: 100%; border-collapse: collapse; font-size: 12px; }
.diff-table :is(th, td) { padding: 8px 6px; border-bottom: 1px solid var(--line-soft); text-align: left; vertical-align: top; }
.diff-table th { color: var(--fg-dim); font-weight: 500; }
.diff-table td { font-family: var(--ui-mono); line-height: 1.55; white-space: pre-wrap; word-break: break-all; }
.diff-table td.fl { font-family: inherit; white-space: nowrap; }
.diff-table tr:last-child td { border-bottom: 0; }
.diff-table tr.changed td { background: color-mix(in srgb, var(--primary-fill) 7%, transparent); }
.diff-table tr.changed td.new { color: var(--action-ink); font-weight: 600; }
.repair-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; }
.run-actions { position: sticky; bottom: -14px; display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin: auto 0 -14px; padding: 10px 0 14px; background: inherit; }
/* 分栏把手：按住左键拖拽调宽 */
.pane-resizer { width: 7px; flex: none; cursor: col-resize; position: relative; }
.pane-resizer::after { content: ""; position: absolute; inset: 0 3px; border-radius: 2px; background: transparent; transition: background .15s; }
.pane-resizer:hover::after, .pane-resizer:active::after { background: color-mix(in srgb, var(--primary-fill) 60%, transparent); }
/* —— 右下角批量进度卡，可以收成一个小条 —— */
.batch-card { position: fixed; right: 18px; bottom: 18px; z-index: 90; display: flex; flex-direction: column; gap: 9px; width: min(360px, 92vw); padding: 14px 16px; border-radius: 14px; background: var(--dialog-surface); box-shadow: var(--menu-shadow); }
.batch-card > .mini { align-self: flex-end; }
.batch-strip { width: auto; max-width: 92vw; border: 0; color: var(--fg); font-size: var(--font-caption); text-align: left; cursor: pointer; }
.batch-strip:hover { background: color-mix(in srgb, var(--fg) 5%, var(--dialog-surface)); }
.batch-card-head { display: flex; align-items: center; justify-content: space-between; }
.batch-card-head strong { margin-right: auto; font-size: 15px; font-weight: 600; }
.batch-card-head .sclose { order: -1; margin: 0 8px 0 -4px; background: var(--chip-bg); }
.batch-card-head .sclose:hover { background: var(--chip-hover); }
.batch-bar-line { height: 5px; border-radius: 999px; background: var(--chip-bg); overflow: hidden; }
.batch-bar-line i { display: block; height: 100%; border-radius: 999px; background: var(--primary-fill); transition: width .4s ease; }
.batch-items { max-height: 200px; overflow-y: auto; }
.batch-item { display: flex; align-items: baseline; gap: 8px; padding: 6px 0; font-size: 12px; }
.batch-item + .batch-item { border-top: 1px solid var(--line-soft); }
.batch-item .step-st { min-width: 52px; }
.batch-name { font-weight: 500; }
.batch-brief { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.batch-sum { font-size: var(--font-caption); font-weight: 600; line-height: 1.55; }
@media (hover: none), (max-width: 700px) {
  .mini, .btn, .btn.ghost, .in, .file-card { min-height: 40px; }
  .x, .sclose { width: 40px; height: 40px; }
}
/* 小于 16px 时，手机浏览器点一下会放大整页。 */
@media (hover: none) { .in { font-size: max(16px, var(--font-control)); } }
@media (max-width: 1080px) {
  .pane-resizer { display: none; }
  /* 宽度写在行内样式里，这里用最小、最大宽度一起卡住 */
  .run-pane { position: fixed; right: 0; top: 58px; bottom: 0; z-index: 45; min-width: min(340px, 88vw); max-width: min(340px, 88vw); border-left: 0; box-shadow: var(--ui-shadow); }
  .run-pane:not(.drawer-open) { display: none; }
}
@media (max-width: 640px) {
  .run-pane { top: 52px; }
}
</style>
