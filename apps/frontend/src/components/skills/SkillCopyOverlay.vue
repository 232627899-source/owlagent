<script setup lang="ts">
// T53（2026-09-03）从 SkillsPanel.vue 拆出：一键复制技能给其他角色弹窗（选目标角色 + 同名处置）。
// 模板与样式逐字节迁入；复制流状态在父级，经 inject 取用。
import { inject } from 'vue';
import { SKILL_COPY_OVERLAY_CTX } from './ctx';
import { ICONS } from '../../utils/icons';
const {
  copyFor, copyTargets, copyTarget, copyResolution, copyLoading, copying, cancelCopy, confirmCopy,
} = inject(SKILL_COPY_OVERLAY_CTX)!;
</script>

<template>
    <div v-if="copyFor" class="sub-overlay" v-backdrop-close="cancelCopy">
      <div class="sub-card" role="dialog" aria-modal="true" aria-label="复制到其他角色">
        <header class="ph">
          <strong>复制到其他角色</strong>
          <button class="x" @click="cancelCopy" aria-label="关闭" v-html="ICONS.close"></button>
        </header>
        <div class="hint">
          把技能「<b>{{ copyFor.name }}</b>」复制一份给你<b>自己的另一个角色</b>——生成<b>独立副本</b>，之后两边各自编辑互不影响。
        </div>
        <div v-if="copyLoading" class="empty sm">加载角色…</div>
        <template v-else-if="copyTargets.length">
          <div class="copy-sec-h">复制到哪个角色</div>
          <ul class="conf-list">
            <li
              v-for="t in copyTargets"
              :key="t.workspaceKey"
              class="role-pick"
              :class="{ on: copyTarget === t.workspaceKey }"
              @click="copyTarget = t.workspaceKey"
            >
              <input v-model="copyTarget" type="radio" :value="t.workspaceKey" @click.stop />
              <span class="role-name">{{ t.name }}</span>
            </li>
          </ul>
          <div class="copy-sec-h">若目标角色已有同名技能</div>
          <div class="batch-row">
            <label class="ro" :class="{ on: copyResolution === 'overwrite' }"><input v-model="copyResolution" type="radio" value="overwrite" />覆盖（旧版自动备份，可回滚）</label>
            <label class="ro" :class="{ on: copyResolution === 'skip' }"><input v-model="copyResolution" type="radio" value="skip" />跳过不覆盖</label>
            <label class="ro" :class="{ on: copyResolution === 'keep' }"><input v-model="copyResolution" type="radio" value="keep" />两者都留</label>
          </div>
          <div class="factions">
            <button class="mini ok" :disabled="copying || !copyTarget" @click="confirmCopy">{{ copying ? '复制中…' : '确认复制' }}</button>
            <button class="mini" :disabled="copying" @click="cancelCopy">取消</button>
          </div>
        </template>
        <div v-else class="empty sm">
          你还没有别的角色可以复制到。先到「角色」里新建一个角色，再回来复制。
        </div>
      </div>
    </div>
</template>

<style scoped src="./choice.css"></style>
<style scoped>
.hint b { color: var(--fg); font-weight: 600; }
.role-pick.on .role-name { font-weight: 600; }
</style>
