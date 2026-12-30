<script setup lang="ts">
// T53（2026-09-03）从 StudioEditor.vue 拆出：「我的工程」面板（列已存工程·打开·两步确认删除）。
// 模板与样式逐字节迁入；工程存取逻辑在父级，经 inject 取用。
import { inject } from 'vue';
import { STUDIO_OPEN_PANEL_CTX } from './ctx';
import { fmtBytes, fmtWhen } from '../../utils/studioformat';
import { ICONS } from '../../utils/icons';
const { openPanelShown, openLoading, openErr, projectsList, projectId, pendingDeleteId, openProject, confirmDeleteProject } = inject(STUDIO_OPEN_PANEL_CTX)!;
</script>

<template>
    <div v-if="openPanelShown" class="se-openpanel">
      <div class="se-openpanel-head">
        <span class="se-openpanel-title">我的工程</span>
        <button class="se-openpanel-x" @click="openPanelShown = false" aria-label="收起" title="收起" v-html="ICONS.close"></button>
      </div>
      <div v-if="openLoading" class="se-openpanel-hint">加载中…</div>
      <div v-else-if="openErr" class="se-openpanel-hint is-err">{{ openErr }}</div>
      <div v-else-if="projectsList.length === 0" class="se-openpanel-hint">还没有保存过工程。剪好后点「保存工程」，这里就能随时打开继续改。</div>
      <ul v-else class="se-openpanel-list">
        <li v-for="p in projectsList" :key="p.id" class="se-openpanel-item" :class="{ on: p.id === projectId }">
          <button class="se-openpanel-open" @click="openProject(p.id)" :title="'打开《' + p.name + '》继续编辑'">
            <span class="se-openpanel-name">{{ p.name }}</span>
            <span class="se-openpanel-meta">{{ fmtWhen(p.updatedAt) }}<template v-if="fmtBytes(p.bytes)"> · {{ fmtBytes(p.bytes) }}</template><span v-if="p.id === projectId" class="se-openpanel-cur">当前</span></span>
          </button>
          <!-- 删除工程＝永久删服务端存档、撤不回（2.6 危险动作确认）：先亮「删除？」两步，确认才真删；绝不一点就删 -->
          <div v-if="pendingDeleteId === p.id" class="se-openpanel-delask">
            <span class="se-openpanel-delword" title="永久删除、无法恢复">删除？</span>
            <button class="se-openpanel-delyes" @click="confirmDeleteProject(p.id)" title="确认永久删除这份工程存档（无法恢复）">删除</button>
            <button class="se-openpanel-delno" @click="pendingDeleteId = null" title="不删、收起">取消</button>
          </div>
          <button v-else class="se-openpanel-del" @click="pendingDeleteId = p.id" :title="'删除《' + p.name + '》（永久删除·会先请你确认一次）'">删除</button>
        </li>
      </ul>
    </div>
</template>

<style scoped>
/* 「我的工程」：从顶栏右侧垂下来的浮层 */
.se-openpanel {
  position: absolute; top: 58px; right: 14px; z-index: 30;
  width: min(344px, calc(100vw - 28px)); max-height: 62vh; overflow: auto; padding: 8px;
  border-radius: var(--menu-radius); background: var(--material);
  -webkit-backdrop-filter: var(--material-blur); backdrop-filter: var(--material-blur);
  box-shadow: var(--menu-shadow);
}
.se-openpanel-head { display: flex; align-items: center; gap: 9px; padding: 3px 4px 9px; }
.se-openpanel-title { color: var(--fg); font-weight: 600; font-size: 14px; }
.se-openpanel-x {
  order: -1; flex: none; display: inline-grid; place-items: center; width: 26px; height: 26px; padding: 0;
  border: none; border-radius: 50%; background: var(--chip-bg); color: var(--fg-dim); font-size: 12px; cursor: pointer;
}
.se-openpanel-x :deep(svg) { width: 13px; height: 13px; }
.se-openpanel-x:hover { background: var(--chip-hover); color: var(--fg); }
.se-openpanel-hint { padding: 14px 10px; color: var(--fg-dim); font-size: 13px; line-height: 1.6; }
.se-openpanel-hint.is-err { color: var(--danger); }
.se-openpanel-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 2px; }
.se-openpanel-item { display: flex; align-items: stretch; gap: 4px; padding-right: 6px; border-radius: var(--control-radius); }
.se-openpanel-item.on { background: var(--chip-bg); }
.se-openpanel-open {
  flex: 1 1 auto; min-width: 0; text-align: left; background: transparent; border: none;
  color: var(--fg); cursor: pointer; padding: 8px 10px; border-radius: var(--control-radius); display: flex; flex-direction: column; gap: 2px;
}
.se-openpanel-open:hover { background: var(--chip-bg); }
.se-openpanel-name { font-size: 13px; font-weight: 500; overflow-wrap: anywhere; }
.se-openpanel-meta { font-size: 12px; color: var(--fg-dim); display: flex; flex-wrap: wrap; align-items: center; gap: 2px 6px; }
.se-openpanel-cur { color: var(--ok); font-weight: 500; }
.se-openpanel-del, .se-openpanel-delyes, .se-openpanel-delno {
  flex: 0 0 auto; align-self: center; min-height: 28px; padding: 3px 11px; border: none;
  border-radius: var(--button-radius); background: var(--chip-bg); color: var(--fg); font-size: 12px; font-weight: 500; cursor: pointer;
}
.se-openpanel-delno:hover { background: var(--chip-hover); }
.se-openpanel-del { color: var(--danger); background: color-mix(in srgb, var(--danger) 9%, transparent); }
.se-openpanel-del:hover { background: var(--danger-fill); color: #fff; }
/* 「取消」留在原来「删除」的位置，连点两下不会把工程删掉。 */
.se-openpanel-delask { flex: 0 0 auto; align-self: center; display: flex; align-items: center; gap: 5px; }
.se-openpanel-delword { font-size: 12px; color: var(--fg); white-space: nowrap; }
.se-openpanel-delyes { background: var(--danger-fill); color: #fff; }
.se-openpanel-delyes:hover { filter: brightness(1.06); }
@media (hover: none) {
  .se-openpanel-x { width: 40px; height: 40px; }
  .se-openpanel-del, .se-openpanel-delyes, .se-openpanel-delno { min-height: 40px; }
}
/* 窄屏顶栏排成两行，浮层跟着往下让。 */
@media (max-width: 519px) {
  .se-openpanel { top: 104px; }
}
</style>
