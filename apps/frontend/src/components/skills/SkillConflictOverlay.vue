<script setup lang="ts">
// T53（2026-09-03）从 SkillsPanel.vue 拆出：技能包导入冲突裁决弹窗（预扫描概况 + 整批一键 + 逐条裁决）。
// 模板与样式逐字节迁入；导入流与裁决状态在父级（useSkillImpExp），经 inject 取用。
import { inject } from 'vue';
import { SKILL_CONFLICT_OVERLAY_CTX } from './ctx';
import { ICONS } from '../../utils/icons';
const {
  pendingImport, conflictDetails, resolveDefault, perName, importingPkg,
  cancelImport, setAllResolution, confirmImport,
} = inject(SKILL_CONFLICT_OVERLAY_CTX)!;
</script>

<template>
    <div v-if="pendingImport" class="sub-overlay" v-backdrop-close="cancelImport">
      <div class="sub-card" role="dialog" aria-modal="true" aria-label="导入冲突处理">
        <header class="ph">
          <strong>导入冲突处理</strong>
          <button class="x" @click="cancelImport" aria-label="关闭" v-html="ICONS.close"></button>
        </header>
        <div class="hint">
          这个技能包里有 <b>{{ conflictDetails.length }}</b> 个技能与你现有技能<b>同名但内容不同</b>。请选择怎么处理；选「覆盖」会先把旧版存进备份区（随时可恢复，绝不永久丢失）。
        </div>
        <!-- 预扫描概况 -->
        <div class="prev-counts">
          <span v-if="pendingImport.preview.counts.new" class="pc new">全新 {{ pendingImport.preview.counts.new }}</span>
          <span v-if="pendingImport.preview.counts.identical" class="pc same">完全相同 {{ pendingImport.preview.counts.identical }} · 自动略过</span>
          <span v-if="pendingImport.preview.counts.conflict" class="pc conf">同名冲突 {{ pendingImport.preview.counts.conflict }}</span>
          <span v-if="pendingImport.preview.counts.invalid" class="pc bad">非法 {{ pendingImport.preview.counts.invalid }}</span>
        </div>
        <!-- 整批一键 -->
        <div class="batch-row">
          <span class="batch-label">整批一键：</span>
          <button class="mini" :class="{ on: resolveDefault === 'overwrite' }" @click="setAllResolution('overwrite')">全部覆盖</button>
          <button class="mini" :class="{ on: resolveDefault === 'skip' }" @click="setAllResolution('skip')">全部跳过</button>
          <button class="mini" :class="{ on: resolveDefault === 'keep' }" @click="setAllResolution('keep')">全部都留</button>
        </div>
        <!-- 逐条裁决 -->
        <ul class="conf-list">
          <li v-for="c in conflictDetails" :key="c.name" class="conf-item">
            <div class="conf-top">
              <span class="conf-name">{{ c.name }}</span>
              <span class="conf-len">现有 {{ c.existingLen ?? 0 }} 字 → 新版 {{ c.incomingLen ?? 0 }} 字</span>
            </div>
            <div class="conf-ops">
              <label class="ro" :class="{ on: perName[c.name] === 'overwrite' }"><input v-model="perName[c.name]" type="radio" value="overwrite" />覆盖</label>
              <label class="ro" :class="{ on: perName[c.name] === 'skip' }"><input v-model="perName[c.name]" type="radio" value="skip" />跳过</label>
              <label class="ro" :class="{ on: perName[c.name] === 'keep' }"><input v-model="perName[c.name]" type="radio" value="keep" />都留</label>
            </div>
          </li>
        </ul>
        <div class="factions">
          <button class="mini ok" :disabled="importingPkg" @click="confirmImport">{{ importingPkg ? '导入中…' : '确认导入' }}</button>
          <button class="mini" :disabled="importingPkg" @click="cancelImport">取消</button>
        </div>
      </div>
    </div>
</template>

<style scoped src="./choice.css"></style>
<style scoped>
.hint b { color: var(--fg); font-weight: 600; }
.prev-counts { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 14px; }
.pc { padding: 1px 10px; border-radius: 999px; color: var(--fg-dim); background: var(--chip-bg); font-size: 12px; font-weight: 500; line-height: 1.7; }
.pc.new { color: var(--action-ink); background: color-mix(in srgb, var(--primary-fill) 12%, transparent); }
.pc.same { color: var(--ok); background: color-mix(in srgb, var(--ok) 10%, transparent); }
.pc:is(.conf, .bad) { color: var(--danger); background: color-mix(in srgb, var(--danger) 9%, transparent); }
/* 整批一键是三个按钮，横着排。 */
.batch-row { flex-flow: row wrap; align-items: center; gap: 8px; margin-bottom: 14px; }
.batch-label { color: var(--fg-dim); font-size: var(--font-caption); }
.conf-top { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 2px 10px; margin-bottom: 8px; }
.conf-len { flex: none; color: var(--fg-dim); font-size: 12px; font-variant-numeric: tabular-nums; }
</style>
