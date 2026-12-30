<script setup lang="ts">
// C21 RpaPanel 拆分（2026-09-22）：本文件的模板与样式从 RpaPanel.vue 逐行搬来，状态 / 函数全在父级，经 RPA_PALETTE_CTX 注入。
import { inject } from 'vue';
import { RPA_PALETTE_CTX } from './ctx';
import { catIcon } from '../../utils/rpaOptions';
import { ICONS } from '../../utils/icons';

const {
  addModule, builderOpen, collapsedGroups, emit, excludedNotes, excludedOpen, filteredModules, frequentModules,
  moduleGroups, moduleSearch, onDragStartModule, openModelSettings, paletteDrawer, paletteW, startPaneResize,
  toggleGroup
} = inject(RPA_PALETTE_CTX)!;
</script>

<template>
      <!-- 左：模块库（仅可视化搭建时显示） -->
      <aside v-if="builderOpen" class="palette" :class="{ 'drawer-open': paletteDrawer }" :style="{ width: paletteW + 'px' }">
        <div class="drawer-bar only-narrow-flex">
          <span class="dim">模块库</span>
          <button class="sclose" data-testid="rpa-drawer-palette-close" title="收起抽屉" @click="paletteDrawer = false" v-html="ICONS.close"></button>
        </div>
        <input v-model="moduleSearch" type="text" placeholder="搜索模块…" class="in" />
        <div v-if="frequentModules().length && !moduleSearch" class="pgroup">
          <div class="pgroup-title"><span><span class="pcat-icon" aria-hidden="true" v-html="ICONS.star"></span>常用</span><span class="dim gcount">{{ frequentModules().length }}</span></div>
          <div v-for="m in frequentModules()" :key="'freq_' + m.id" class="pmod"
               draggable="true" @dragstart="onDragStartModule(m, $event)" :title="m.desc" @dblclick="addModule(m)">
            <div class="pmod-name">
              <span class="pmod-icon" aria-hidden="true" v-html="catIcon(m.category)"></span>
              <strong>{{ m.label }}</strong>
              <button class="pmod-add" title="添加到流程末尾" @click.stop="addModule(m)">＋</button>
            </div>
          </div>
        </div>
        <div v-for="g in moduleGroups" :key="g.category" class="pgroup">
          <div class="pgroup-title" @click="toggleGroup(g.category)">
            <span><span class="pcat-icon" aria-hidden="true" v-html="catIcon(g.category)"></span>{{ g.category }}</span>
            <span class="dim gcount">{{ g.modules.length }}<span class="caret" :class="{ open: !collapsedGroups.has(g.category) }" aria-hidden="true"></span></span>
          </div>
          <div v-show="!collapsedGroups.has(g.category) || !!moduleSearch.trim()">
            <div v-for="m in filteredModules(g)" :key="m.id" class="pmod"
                 draggable="true" @dragstart="onDragStartModule(m, $event)"
                 :title="m.desc" @dblclick="addModule(m)">
              <div class="pmod-name">
                <span class="pmod-icon" aria-hidden="true" v-html="catIcon(m.category)"></span>
                <strong>{{ m.label }}</strong>
                <button class="pmod-add" title="添加到流程末尾" @click.stop="addModule(m)">＋</button>
                <span v-if="m.risk === 'high'" class="badge-high">高危</span>
                <span v-if="m.gated" class="badge-dim gated-link" title="需要先配置对应模型——点我去「模型设置」" @click.stop="emit('close'); openModelSettings()">需配置</span>
              </div>
              <div class="pmod-desc">{{ m.desc }}</div>
            </div>
            <div v-if="!filteredModules(g).length && moduleSearch" class="dim pmod-empty">本组没有匹配的模块</div>
          </div>
        </div>
        <div v-if="excludedNotes.length" class="excluded-note">
          <div class="dim excluded-toggle" @click="excludedOpen = !excludedOpen">
            <strong>为什么没有这些能力（{{ excludedNotes.length }} 项·点开看原因）</strong><span class="caret" :class="{ open: excludedOpen }" aria-hidden="true"></span>
          </div>
          <template v-if="excludedOpen">
            <div v-for="e in excludedNotes" :key="e.label" class="dim excluded-item">· {{ e.label }}：{{ e.reason }}</div>
          </template>
        </div>
      </aside>
      <div v-if="builderOpen" class="pane-resizer" title="按住拖拽调整模块库宽度" @mousedown="startPaneResize('palette', $event)"></div>
</template>

<style scoped>
/* 左侧模块库 */
.palette { flex: none; display: flex; flex-direction: column; gap: 6px; padding: 12px; overflow-y: auto; border-right: 1px solid var(--line-soft); background: var(--rail-bg); }
.in { flex: none; min-height: 34px; padding: 5px 15px; border: 1px solid transparent; border-radius: var(--button-radius); background: var(--chip-bg); color: var(--fg); font-size: var(--font-control); }
.in:focus-visible { outline: 2px solid transparent; border-color: color-mix(in srgb, var(--primary-fill) 70%, transparent); background: var(--input-bg); box-shadow: var(--focus-ring); }
.pgroup-title { display: flex; justify-content: space-between; align-items: center; padding: 8px 8px 5px; border-radius: 7px; color: var(--fg-dim); font-size: 12px; font-weight: 600; cursor: pointer; user-select: none; }
.pgroup-title:hover { color: var(--fg); }
.pcat-icon { display: inline-block; margin-right: 6px; vertical-align: -3px; }
:is(.pcat-icon, .pmod-icon, .sclose) :deep(svg) { display: block; width: 14px; height: 14px; }
/* 展开箭头：合着朝右，开着朝下 */
.caret { flex: none; display: inline-block; width: 6px; height: 6px; margin: 0 3px 1px 9px; border: solid var(--fg-dim); border-width: 1.5px 1.5px 0 0; transform: rotate(45deg); transition: transform .18s; }
.caret.open { transform: translateY(-2px) rotate(135deg); }
.gcount { font-weight: 400; font-variant-numeric: tabular-nums; }
.pmod { display: flex; flex-direction: column; gap: 2px; padding: 7px 8px; border-radius: 8px; cursor: grab; }
.pmod:hover { background: var(--nav-active); }
.pmod:active { cursor: grabbing; }
.pmod-name { display: flex; align-items: center; gap: 8px; font-size: 13px; }
.pmod-name strong { min-width: 0; font-weight: 500; }
.pmod-icon { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 22px; height: 22px; border-radius: 6px; background: var(--chip-bg); }
.pmod-desc { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; padding-left: 30px; font-size: 12px; line-height: 1.45; color: var(--fg-dim); }
.pmod-empty { padding: 4px 8px; }
.pmod-add { flex: none; display: grid; place-items: center; width: 24px; height: 24px; margin-left: auto; padding: 0; border: 0; border-radius: 50%; background: var(--chip-bg); color: var(--fg); font-size: 14px; line-height: 1; cursor: pointer; opacity: 0; transition: opacity .12s; }
.pmod:hover .pmod-add, .pmod-add:focus-visible { opacity: 1; }
.pmod-add:hover { background: var(--primary-fill); color: #fff; }
.badge-high, .badge-dim { flex: none; padding: 1px 8px; border-radius: 999px; font-size: 12px; line-height: 1.5; }
.badge-high { background: color-mix(in srgb, var(--danger) 9%, transparent); color: var(--danger); }
.badge-dim { background: var(--chip-bg); color: var(--fg-dim); }
/* 指到的那一行变灰，徽标的淡底色再叠上去字就看不清了，改垫侧栏底色 */
.pmod:hover :is(.badge-high, .badge-dim) { background: var(--rail-bg); }
.gated-link { cursor: pointer; }
.gated-link:hover { color: var(--action-ink); }
.excluded-note { margin-top: 6px; padding: 8px 8px 0; border-top: 1px solid var(--line-soft); }
.excluded-toggle { padding: 4px 0; cursor: pointer; user-select: none; }
.excluded-toggle strong { font-weight: 500; }
.excluded-item { line-height: 1.6; }
.dim { font-size: 12px; color: var(--fg-dim); }
.sclose { flex: none; display: grid; place-items: center; width: 26px; height: 26px; margin-left: 4px; padding: 0; border: 0; border-radius: 50%; background: var(--chip-bg); color: var(--fg-dim); cursor: pointer; }
.sclose:hover { background: var(--chip-hover); color: var(--fg); }
.only-narrow-flex { display: none; }
.drawer-bar { align-items: center; gap: 10px; }
.drawer-bar .sclose { order: -1; margin: 0; } /* 关闭统一在左上角 */
.drawer-bar .dim { font-size: 15px; font-weight: 600; color: var(--fg); }
/* 分栏把手：按住左键拖拽调宽 */
.pane-resizer { width: 7px; flex: none; cursor: col-resize; position: relative; }
.pane-resizer::after { content: ""; position: absolute; inset: 0 3px; border-radius: 2px; background: transparent; transition: background .15s; }
.pane-resizer:hover::after, .pane-resizer:active::after { background: color-mix(in srgb, var(--primary-fill) 60%, transparent); }
/* 触屏没有悬停，加号常驻 */
@media (hover: none) {
  .pmod-add { opacity: 1; width: 40px; height: 40px; }
  .in { min-height: 40px; font-size: max(16px, var(--font-control)); } /* 小于 16px 时，手机浏览器点一下会放大整页 */
}
@media (max-width: 1080px) {
  .pane-resizer { display: none; }
  /* 宽度写在行内样式里，这里用最小、最大宽度一起卡住 */
  .palette { display: none; position: fixed; left: 0; top: 58px; bottom: 0; z-index: 45; min-width: min(320px, 86vw); max-width: min(320px, 86vw); border-right: 0; box-shadow: var(--ui-shadow); }
  .palette.drawer-open { display: flex; }
  .palette .pmod-add, .palette .drawer-bar .sclose { width: 40px; height: 40px; opacity: 1; font-size: 18px; }
  .only-narrow-flex { display: flex; }
}
@media (max-width: 640px) {
  .palette { top: 52px; }
}
</style>
