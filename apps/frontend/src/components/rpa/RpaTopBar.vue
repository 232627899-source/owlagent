<script setup lang="ts">
// C21 RpaPanel 拆分（2026-09-22）：本文件的模板与样式从 RpaPanel.vue 逐行搬来，状态 / 函数全在父级，经 RPA_TOP_BAR_CTX 注入。
import { inject } from 'vue';
import { RPA_TOP_BAR_CTX } from './ctx';
import { ICONS } from '../../utils/icons';

const {
  activeTab, barMoreOpen, builderOpen, closeManualCard, createOpen, emit, error, flows, manualCard, notifyOpen,
  notifySettings, okMsg, openBuilder, openHealth, pickImportFile, recEventCount, recording, resumeRun, resuming,
  startRecording, startTour, stopRecording, switchTab, toggleTemplates, waitingFlows
} = inject(RPA_TOP_BAR_CTX)!;
</script>

<template>
    <!-- 顶栏（对标剪辑器·常驻操作区） -->
    <header class="page-bar" data-drag>
      <strong class="brand">流程自动化</strong>
      <div class="bar-actions">
        <div v-if="!builderOpen" class="view-tabs" data-testid="rpa-view-tabs">
          <button class="chip" :class="{ on: activeTab === 'list' }" @click="switchTab('list')">流程</button>
          <button class="chip" :class="{ on: activeTab === 'calendar' }" @click="switchTab('calendar')">日历</button>
          <button class="chip" :class="{ on: activeTab === 'overview' }" data-testid="rpa-ov-tab" @click="switchTab('overview')">概览</button>
        </div>
        <button v-if="!builderOpen" class="btn primary" data-testid="rpa-builder-btn" @click="openBuilder()">可视化搭建</button>
        <!-- 次要按钮：桌面平铺；窄屏收进「⋯」菜单（同一批操作·两处入口共用同一组函数） -->
        <div class="bar-secondary">
          <button v-if="!recording" class="btn" data-testid="rpa-rec-btn" @click="startRecording" title="录制您的桌面操作，自动生成流程草稿"><span class="rec-mark" aria-hidden="true">●</span> 录制</button>
          <button v-else class="btn rec-on" @click="stopRecording">■ 停止（已录 {{ recEventCount }} 个动作）</button>
          <button class="btn" @click="toggleTemplates">从模板创建</button>
          <label class="btn import-btn" title="选一个 .owlflow.json 流程分享文件，预览步骤后导入成新草稿">导入<input type="file" accept=".owlflow.json,.json" style="display:none" @change="pickImportFile" /></label>
          <button class="btn" @click="createOpen = !createOpen">高级：手写 JSON</button>
          <span class="bar-rule" aria-hidden="true"></span>
          <button v-if="!builderOpen && activeTab === 'list' && flows.length" class="btn tool" data-testid="rpa-health-btn"
                  title="批量扫描全部流程：易碎定位器 / 未使用·未声明变量 / 高危步骤 / 绝对坐标占比" @click="openHealth()">体检</button>
          <button v-if="!builderOpen && activeTab === 'list'" class="btn tool" :class="{ on: notifySettings.enabled }" data-testid="rpa-notify-btn"
                  title="流程跑完把结果一句话推到您选的通知渠道（默认关·开了失败必通知·成功可选）" @click="notifyOpen = !notifyOpen">通知</button>
        </div>
        <div class="bar-more-wrap">
          <button class="btn bar-more-btn" aria-label="更多操作" :aria-expanded="barMoreOpen" data-testid="rpa-bar-more" title="更多操作" @click.stop="barMoreOpen = !barMoreOpen">⋯</button>
          <div v-if="barMoreOpen" class="bar-more-menu" data-testid="rpa-bar-more-menu" @click.stop>
            <button v-if="!recording" class="btn" @click="startRecording(); barMoreOpen = false"><span class="rec-mark" aria-hidden="true">●</span> 录制</button>
            <button v-else class="btn rec-on" @click="stopRecording($event); barMoreOpen = false">■ 停止录制</button>
            <button class="btn" @click="toggleTemplates(); barMoreOpen = false">从模板创建</button>
            <label class="btn import-btn" @click="barMoreOpen = false">导入<input type="file" accept=".owlflow.json,.json" style="display:none" @change="pickImportFile" /></label>
            <button class="btn" @click="createOpen = !createOpen; barMoreOpen = false">高级：手写 JSON</button>
            <button v-if="!builderOpen && activeTab === 'list' && flows.length" class="btn" @click="openHealth(); barMoreOpen = false">体检</button>
            <button v-if="!builderOpen && activeTab === 'list'" class="btn" :class="{ on: notifySettings.enabled }" @click="notifyOpen = !notifyOpen; barMoreOpen = false">通知</button>
          </div>
        </div>
        <button class="btn tool" data-testid="rpa-tour-btn" title="再看一遍 5 步新手导览（录制 / 流程卡 / 搭建 / 概览 / 求助）" aria-label="使用引导" @click="startTour">
          <span class="tour-label">使用引导</span><span class="tour-short" aria-hidden="true">?</span>
        </button>
        <button class="x" @click="emit('close')" aria-label="关闭" title="返回对话" v-html="ICONS.close"></button>
      </div>
    </header>

    <div v-if="error || okMsg" class="notices">
      <Transition name="toast">
        <p v-if="error" class="err toast-pill">⚠ {{ error }}</p>
      </Transition>
      <Transition name="toast">
        <p v-if="okMsg" class="ok toast-pill">✓ {{ okMsg }}</p>
      </Transition>
    </div>

    <!-- 操作说明下载卡（2026-08-18）：生成完照常出卡——给人看的 Word 手册，不是给机器跑的流程文件 -->
    <div v-if="manualCard" class="manual-card" data-testid="rpa-manual-card">
      <span>📄 操作说明已生成——这是给人看的 Word 手册，不是给机器跑的流程文件</span>
      <a :href="manualCard.url" :download="manualCard.name" class="file-link" data-testid="rpa-manual-dl">⬇ {{ manualCard.name }}</a>
      <button class="sclose" title="关掉这张卡" @click="closeManualCard" v-html="ICONS.close"></button>
    </div>

    <div v-if="waitingFlows().length" class="waiting-banner">
      ⏸ 有 {{ waitingFlows().length }} 个流程在等您处理：
      <template v-for="wf in waitingFlows()" :key="wf.id">
        <button class="chip" :disabled="resuming.has(wf.id)" @click="resumeRun(wf.id)">「{{ wf.name }}」点我继续 ▶</button>
      </template>
    </div>
</template>

<style scoped>
/* 工具栏：关闭、标题、三个视图靠左，操作靠右。右边按钮随视图增减，视图切换放左边才不会跟着挪。放不下时换行。 */
.page-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; flex: none; min-height: 58px; padding: 9px 16px; background: var(--page-bg); border-bottom: 1px solid var(--line-soft); }
/* 去掉这层盒子，关闭按钮才能排到标题左边。 */
.bar-actions { display: contents; }
.brand { font-size: var(--ui-title); font-weight: 600; white-space: nowrap; }
.tour-short { display: none; }
.x { order: -1; flex: none; display: grid; place-items: center; width: 30px; height: 30px; margin-right: 8px; padding: 0; border: 0; border-radius: 50%; background: var(--chip-bg); color: var(--fg-dim); font-size: 14px; cursor: pointer; }
.x:hover { background: var(--chip-hover); color: var(--fg); }
/* Mac 窗口左上角有三个系统圆钮，给它们让位。 */
:root[data-shell='mac']:not([data-fullscreen]) .page-bar { padding-left: calc(var(--traffic) + 4px); }
/* 右边从左到右：新建流程的几种办法、竖线、查看和设置、实心蓝主按钮 */
.bar-secondary { display: flex; align-items: center; gap: 4px; margin-left: auto; }
.bar-rule { width: 1px; height: 18px; margin: 0 8px; background: var(--tile-line); }
.rec-mark { color: var(--danger); font-size: 12px; }
.view-tabs { display: flex; gap: 2px; margin-left: 14px; padding: 2px; border-radius: 10px; background: var(--chip-bg); }
.view-tabs .chip { min-height: 28px; padding: 4px 16px; border: 0; border-radius: 8px; background: transparent; color: var(--fg); font-size: var(--font-caption); cursor: pointer; }
.view-tabs .chip.on { background: var(--segment-on); box-shadow: var(--segment-shadow); font-weight: 600; }
.btn { min-height: 34px; padding: 5px 11px; border: 0; border-radius: var(--button-radius); background: transparent; color: var(--fg); font-size: var(--font-control); white-space: nowrap; cursor: pointer; }
.btn:hover { background: var(--chip-bg); }
.btn.tool { color: var(--fg-dim); }
.btn.tool:hover { color: var(--fg); }
.btn.on { background: color-mix(in srgb, var(--primary-fill) 14%, transparent); color: var(--action-ink); }
.btn.primary { order: 2; margin-left: 8px; padding-inline: 16px; background: var(--primary-fill); color: #fff; font-weight: 500; }
.btn.primary:hover { background: var(--primary-hover); }
.btn.import-btn { display: inline-flex; align-items: center; }
.btn.rec-on { background: color-mix(in srgb, var(--danger) 9%, transparent); color: var(--danger); font-weight: 600; }
.rec-on { animation: pulse 1.4s ease-in-out infinite; }
@keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: .45; } }
.bar-more-wrap { display: none; }
/* 提示浮在右上角，不顶开下面的内容 */
.notices { position: absolute; top: 66px; right: 18px; z-index: 20; display: flex; flex-direction: column; gap: 6px; max-width: 420px; }
.toast-pill { margin: 0; padding: 10px 16px; border-radius: 12px; background: var(--material); -webkit-backdrop-filter: var(--material-blur); backdrop-filter: var(--material-blur); box-shadow: var(--menu-shadow); font-size: var(--font-caption); line-height: 1.55; overflow-wrap: anywhere; }
.err { color: var(--danger); }
.ok { color: var(--ok); }
.toast-enter-active { transition: opacity .2s ease, transform .2s ease; }
.toast-leave-active { transition: opacity .16s ease, transform .16s ease; }
.toast-enter-from, .toast-leave-to { opacity: 0; transform: translateY(-6px); }
.manual-card { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; width: calc(100% - 32px); max-width: 1080px; margin: 12px auto 0; padding: 10px 14px; border-radius: var(--ui-radius); background: var(--tile-bg); font-size: var(--font-caption); }
.file-link { color: var(--action-ink); font-weight: 500; text-decoration: none; overflow-wrap: anywhere; }
.sclose { flex: none; display: grid; place-items: center; width: 26px; height: 26px; margin-left: auto; padding: 0; border: 0; border-radius: 50%; background: transparent; color: var(--fg-dim); cursor: pointer; }
:is(.x, .sclose) :deep(svg) { width: 14px; height: 14px; }
.sclose:hover { background: var(--chip-bg); color: var(--fg); }
.waiting-banner { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 9px 18px; border-bottom: 1px solid var(--line-soft); background: color-mix(in srgb, var(--warn) 10%, transparent); font-size: var(--font-caption); }
.waiting-banner .chip { min-height: 30px; padding: 4px 13px; border: 0; border-radius: var(--button-radius); background: var(--chip-bg); color: var(--fg); font-size: var(--font-caption); font-weight: 500; cursor: pointer; }
.waiting-banner .chip:enabled:hover { background: var(--chip-hover); }
.waiting-banner .chip:disabled { opacity: .5; cursor: default; }
@media (max-width: 1160px) {
  .bar-secondary { display: none; }
  .bar-actions > .btn.tool { margin-left: auto; }
  .bar-more-wrap { order: 1; display: block; position: relative; }
  .bar-more-menu {
    position: absolute;
    right: 0;
    top: calc(100% + 6px);
    z-index: 60;
    display: grid;
    width: 200px;
    max-height: calc(100dvh - 76px);
    padding: 5px;
    overflow-y: auto;
    border-radius: var(--menu-radius);
    background: var(--material);
    -webkit-backdrop-filter: var(--material-blur);
    backdrop-filter: var(--material-blur);
    box-shadow: var(--menu-shadow);
  }
  .bar-more-menu .btn { min-height: 32px; padding: 5px 11px; border-radius: 7px; text-align: left; }
  .bar-more-menu .btn:hover, .bar-more-menu .btn:focus-visible { background: var(--primary-fill); color: #fff; }
  .bar-more-menu .btn:is(:hover, :focus-visible) .rec-mark { color: inherit; }
  .bar-more-btn { min-width: 34px; font-size: 18px; line-height: 1; }
}
@media (hover: none) {
  .btn, .view-tabs .chip, .waiting-banner .chip { min-height: 40px; }
  .x, .sclose { width: 40px; height: 40px; }
  .bar-more-menu .btn { min-height: 44px; }
}
@media (max-width: 700px) {
  .page-bar { display: grid; grid-template-columns: auto minmax(0, 1fr) auto auto; gap: 8px 4px; padding: 7px 10px 10px; }
  .x { grid-row: 1; grid-column: 1; width: 40px; height: 40px; margin-right: 4px; }
  .brand { grid-row: 1; grid-column: 2; min-width: 0; white-space: normal; overflow-wrap: anywhere; }
  [data-testid="rpa-tour-btn"] { grid-row: 1; grid-column: 3; }
  .bar-more-wrap { grid-row: 1; grid-column: 4; }
  .view-tabs { grid-row: 2; grid-column: 1 / -1; min-width: 0; margin: 0; }
  .view-tabs .chip { flex: 1; min-width: 0; min-height: 40px; padding-inline: 4px; overflow-wrap: anywhere; }
  .btn { min-height: 40px; }
  .btn.primary { grid-row: 3; grid-column: 1 / -1; margin: 0; }
  .bar-more-btn { min-width: 40px; }
  .sclose { width: 40px; height: 40px; }
  .waiting-banner .chip { min-height: 40px; }
  .notices { max-width: calc(100% - 36px); }
}
@media (max-width: 450px) {
  .page-bar:lang(en) .tour-label { display: none; }
  .page-bar:lang(en) .tour-short { display: inline; font-size: 18px; }
  .page-bar:lang(en) [data-testid="rpa-tour-btn"] { min-width: 40px; padding-inline: 4px; }
  .page-bar:lang(en) .brand { font-size: var(--font-control); }
}
@media (max-width: 700px) and (min-width: 520px) {
  .view-tabs { grid-column: 1 / 3; }
  .btn.primary { grid-row: 2; grid-column: 3 / 5; }
}
</style>
