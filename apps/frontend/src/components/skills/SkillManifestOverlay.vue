<script setup lang="ts">
// T53（2026-09-03）从 SkillsPanel.vue 拆出：技能清单弹窗（只读派生·形态/身份/触发/六层能力/版本）。
// 模板与样式逐字节迁入；数据拉取留父级，经 inject 取用。
import { inject } from 'vue';
import { SKILL_MANIFEST_OVERLAY_CTX } from './ctx';
import { ICONS } from '../../utils/icons';
const { manifestFor, manifestData, manifestLoading, manifestError, closeManifest } = inject(SKILL_MANIFEST_OVERLAY_CTX)!;
</script>

<template>
    <div v-if="manifestFor" class="sub-overlay" v-backdrop-close="closeManifest">
      <div class="sub-card" role="dialog" aria-modal="true" aria-label="技能清单">
        <header class="ph">
          <strong>技能清单 · {{ manifestFor }}</strong>
          <button class="x" @click="closeManifest" aria-label="关闭" v-html="ICONS.close"></button>
        </header>
        <div v-if="manifestLoading" class="empty sm">读取清单…</div>
        <div v-else-if="manifestError" class="empty sm">{{ manifestError }}</div>
        <template v-else-if="manifestData">
          <!-- 形态（FR11）：第一代纯指令最小包 vs 第二代六层能力包；已「一键回退旧版行为」时再标注一行 -->
          <div class="mf-gen" :class="[manifestData.generation, { legacy: manifestData.legacy }]">
            <span class="mf-gen-badge">{{ manifestData.generation === 'v2' ? '第二代' : '第一代' }}</span>
            <span class="mf-gen-label">{{ manifestData.generationLabel }}</span>
          </div>
          <div v-if="manifestData.legacy" class="mf-legacy-note">已回退到旧版纯指令行为：被召回 / 点选时只注入入口层指令，下面标「已回退·暂不注入」的层都暂时不进对话（正文都还在、没丢，可在技能卡点「恢复新版能力」一键恢复）。</div>

          <div class="mf-sec-h">身份</div>
          <div class="mf-id">
            <span class="mf-id-name">{{ manifestData.identity.name }}</span>
            <span v-if="manifestData.identity.category" class="mf-tag">分类：{{ manifestData.identity.category }}</span>
            <span class="mf-tag" :class="{ off: !manifestData.enabled }">{{ manifestData.enabled ? '已启用' : '已停用' }}</span>
            <span v-if="manifestData.pinned" class="mf-tag">已置顶</span>
          </div>
          <div v-if="manifestData.identity.description" class="mf-desc">{{ manifestData.identity.description }}</div>

          <div class="mf-sec-h">何时自动出手</div>
          <div v-if="manifestData.triggers.keywords.length || manifestData.triggers.examples.length" class="mf-trig">
            <template v-if="manifestData.triggers.keywords.length">
              <span class="mf-trig-lbl">触发词</span>
              <span v-for="k in manifestData.triggers.keywords" :key="'mk-' + k" class="mf-chip">{{ k }}</span>
            </template>
            <template v-if="manifestData.triggers.examples.length">
              <span class="mf-trig-lbl">示例问法</span>
              <span v-for="x in manifestData.triggers.examples" :key="'mx-' + x" class="mf-chip">{{ x }}</span>
            </template>
          </div>
          <div v-else class="mf-muted">未设触发词，靠名称 / 说明被自动召回。</div>

          <div class="mf-sec-h">会哪些本事 · 六层能力包</div>
          <ul class="mf-layers">
            <li v-for="L in manifestData.layers" :key="L.key" class="mf-layer" :class="{ on: L.present }">
              <span class="mf-layer-dot">{{ L.present ? '✓' : '—' }}</span>
              <span class="mf-layer-label">{{ L.label }}</span>
              <span class="mf-layer-detail">{{ L.detail }}</span>
            </li>
          </ul>

          <div class="mf-foot">
            <span class="mf-foot-i" title="当前在用是第几版 / 版本时间线共几版">版本：当前第 {{ manifestData.version.current }} 版 · 共 {{ manifestData.version.total }} 版</span>
            <span v-if="manifestData.version.lastReason" class="mf-foot-i">最近留版：{{ manifestData.version.lastReason }}</span>
            <span class="mf-foot-i" title="累计实际使用次数（仅统计真实使用，不估算成功率/投诉）">用过 {{ manifestData.useCount }} 次</span>
          </div>
          <div class="mf-tip">这份清单由系统据技能现有内容自动生成、只读不改；想改技能请点「编辑」。</div>
        </template>
      </div>
    </div>
</template>

<style scoped>
.empty.sm { padding: 12px 0; font-size: var(--font-caption); }
.mf-gen { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; margin-bottom: 8px; padding: 12px 16px; border-radius: var(--ui-radius); background: var(--tile-bg); }
.mf-gen-badge, .mf-tag, .mf-chip, .mf-foot-i {
  padding: 1px 9px; border-radius: 999px; color: var(--fg-dim); background: var(--chip-bg); font-size: 12px; font-weight: 500; line-height: 1.7;
}
.mf-gen-badge { flex: none; }
.mf-gen.v2 .mf-gen-badge { color: var(--action-ink); background: color-mix(in srgb, var(--primary-fill) 12%, transparent); }
.mf-gen.legacy .mf-gen-badge { color: var(--warn); background: color-mix(in srgb, var(--warn) 12%, transparent); }
.mf-gen-label { color: var(--fg); font-size: var(--font-control); font-weight: 600; }
.mf-legacy-note { margin: 0 0 8px; color: var(--warn); font-size: var(--font-caption); line-height: 1.6; }
.mf-sec-h { margin: 18px 0 8px; color: var(--fg); font-size: var(--font-caption); font-weight: 600; }
.mf-id, .mf-trig { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.mf-id-name { color: var(--fg); font-size: 15px; font-weight: 600; }
.mf-tag.off { color: var(--danger); background: color-mix(in srgb, var(--danger) 9%, transparent); }
.mf-desc { margin-top: 6px; color: var(--fg-dim); font-size: var(--font-caption); line-height: 1.6; }
.mf-trig-lbl { margin-right: 2px; color: var(--fg-dim); font-size: 12px; }
.mf-muted, .mf-tip { color: var(--fg-dim); font-size: var(--font-caption); line-height: 1.6; }
.mf-tip { margin-top: 14px; }
.mf-layers { margin: 0; padding: 0; overflow: hidden; border-radius: var(--ui-radius); background: var(--tile-bg); list-style: none; }
.mf-layer { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 8px; padding: 9px 16px; }
.mf-layer + .mf-layer { border-top: 1px solid var(--line-soft); }
.mf-layer-dot { flex: none; width: 16px; color: var(--fg-faint); font-weight: 600; text-align: center; }
.mf-layer.on .mf-layer-dot { color: var(--ok); }
/* 没带的那几层字放淡，带了的一眼能数清。 */
.mf-layer-label { flex: none; color: var(--fg-faint); font-size: var(--font-caption); }
.mf-layer.on .mf-layer-label { color: var(--fg); font-weight: 600; }
.mf-layer-detail { margin-left: auto; color: var(--fg-dim); font-size: 12px; text-align: right; }
.mf-foot { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 16px; }
</style>
