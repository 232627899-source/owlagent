<script setup lang="ts">
// T53（2026-09-03）从 SkillsPanel.vue 拆出：管理员·跨用户批量下发/克隆技能弹窗。
// 模板与样式逐字节迁入；全部状态与逻辑在父级（含核对预览族），经 inject 取用。
import { inject } from 'vue';
import { SKILL_ADMIN_OVERLAY_CTX } from './ctx';
import { ICONS } from '../../utils/icons';
const {
  showAdmin, adminMode, adminUsers, adminLoading, adminBusy, adminSelSkills, adminSelTargets, adminResolution,
  adminResults, adminMsg, adminPeeking, adminPeekErr, skills, closeAdmin, toggleAdminSkill,
  isAdminTargetOn, toggleAdminTarget, isAdminPeekOpen, adminPeekOf, toggleAdminPeek,
  adminResultText, submitAdmin,
} = inject(SKILL_ADMIN_OVERLAY_CTX)!;
</script>

<template>
    <div v-if="showAdmin" class="sub-overlay" v-backdrop-close="closeAdmin">
      <div class="sub-card wide" role="dialog" aria-modal="true" aria-label="下发或克隆技能">
        <header class="ph">
          <strong>下发 / 克隆技能给同事</strong>
          <button class="x" @click="closeAdmin" aria-label="关闭" v-html="ICONS.close"></button>
        </header>
        <div class="hint">
          把你的技能批量发给其他同事：<b>下发所选</b>＝只发你勾选的几条；<b>克隆整套</b>＝把你当前这一整套技能复制给同事。生成的是<b>独立副本</b>，之后各自编辑互不影响。
          <br />克隆只复制技能本体与启用/置顶状态，<b>不会改动对方的账号权限</b>（功能权限仍由「用户管理」单独开关）。
        </div>

        <div class="adm-modes">
          <label class="ro" :class="{ on: adminMode === 'dispatch' }"><input v-model="adminMode" type="radio" value="dispatch" />下发所选技能</label>
          <label class="ro" :class="{ on: adminMode === 'clone' }"><input v-model="adminMode" type="radio" value="clone" />克隆整套档案</label>
        </div>

        <div v-if="adminLoading" class="empty sm">加载同事名单…</div>
        <template v-else>
          <!-- 下发模式：勾选要下发的技能 -->
          <template v-if="adminMode === 'dispatch'">
            <div class="copy-sec-h">下发哪些技能<span v-if="adminSelSkills.size" class="adm-cnt">已选 {{ adminSelSkills.size }}</span></div>
            <div v-if="!skills.length" class="empty sm">你还没有可下发的技能</div>
            <ul v-else class="adm-list">
              <li
                v-for="s in skills"
                :key="s.id"
                class="adm-pick"
                :class="{ on: adminSelSkills.has(s.id) }"
                @click="toggleAdminSkill(s.id)"
              >
                <input type="checkbox" :checked="adminSelSkills.has(s.id)" @click.stop="toggleAdminSkill(s.id)" />
                <span class="adm-name">{{ s.name }}</span>
                <span v-if="s.category" class="adm-cat">{{ s.category }}</span>
              </li>
            </ul>
          </template>

          <!-- 目标：选同事与角色 -->
          <div class="copy-sec-h">下发给谁<span v-if="adminSelTargets.size" class="adm-cnt">已选 {{ adminSelTargets.size }}</span></div>
          <div v-if="!adminUsers.length" class="empty sm">还没有其他同事账号。先到「用户管理」新建同事账号，再回来下发。</div>
          <ul v-else class="adm-list">
            <li v-for="u in adminUsers" :key="u.username" class="adm-user">
              <div class="adm-user-h">
                <span class="adm-uname">{{ u.username }}</span>
                <span v-if="u.role === 'admin'" class="adm-tag">管理员</span>
                <span v-if="u.disabled" class="adm-tag off">已停用</span>
                <span v-if="!u.hasSkillsPermission" class="adm-tag warn" title="该同事当前没有「技能」功能权限，下发不会自动开通；请到「用户管理」开启后对方才能用">无技能权限</span>
              </div>
              <div class="adm-roles">
                <div v-for="rl in u.roles" :key="rl.workspaceKey" class="adm-role-wrap">
                  <label class="adm-role" :class="{ on: isAdminTargetOn(u.username, rl.workspaceKey) }">
                    <input type="checkbox" :checked="isAdminTargetOn(u.username, rl.workspaceKey)" @change="toggleAdminTarget(u.username, rl.workspaceKey)" />
                    {{ rl.name }}<span v-if="rl.isDefault" class="adm-def">默认</span>
                  </label>
                  <!-- 下发前核对：看清这个角色现在已有哪些技能，再决定要不要覆盖（只读·不改任何数据） -->
                  <button
                    type="button"
                    class="adm-peek-btn"
                    :disabled="adminBusy || (adminPeeking && !adminPeekOf(u.username, rl.workspaceKey))"
                    :title="'看「' + u.username + ' · ' + rl.name + '」现在已有哪些技能（只读，下发/覆盖前先核对，心里有数再发）'"
                    @click="toggleAdminPeek(u.username, rl.workspaceKey)"
                  >
                    {{ isAdminPeekOpen(u.username, rl.workspaceKey) ? '收起' : '看TA现有技能' }}
                  </button>
                  <div v-if="isAdminPeekOpen(u.username, rl.workspaceKey)" class="adm-peek">
                    <span v-if="adminPeeking && !adminPeekOf(u.username, rl.workspaceKey)" class="adm-peek-load">读取中…</span>
                    <template v-else-if="adminPeekOf(u.username, rl.workspaceKey)">
                      <span v-if="!adminPeekOf(u.username, rl.workspaceKey)!.count" class="adm-peek-empty">这个角色目前没有任何技能——下发即全为新增，不会覆盖到谁。</span>
                      <template v-else>
                        <span class="adm-peek-h">现有 {{ adminPeekOf(u.username, rl.workspaceKey)!.count }} 个技能（同名才会被「覆盖」命中）：</span>
                        <span v-for="(nm, i) in adminPeekOf(u.username, rl.workspaceKey)!.names" :key="i" class="adm-peek-chip">{{ nm }}</span>
                      </template>
                    </template>
                  </div>
                </div>
              </div>
            </li>
          </ul>
          <div v-if="adminPeekErr" class="adm-peek-err">核对现有技能失败：{{ adminPeekErr }}</div>

          <div class="copy-sec-h">若对方已有同名技能</div>
          <div class="batch-row">
            <label class="ro" :class="{ on: adminResolution === 'overwrite' }"><input v-model="adminResolution" type="radio" value="overwrite" />覆盖（旧版自动备份，对方可回滚）</label>
            <label class="ro" :class="{ on: adminResolution === 'skip' }"><input v-model="adminResolution" type="radio" value="skip" />跳过不覆盖</label>
            <label class="ro" :class="{ on: adminResolution === 'keep' }"><input v-model="adminResolution" type="radio" value="keep" />两者都留</label>
          </div>

          <!-- 逐目标回执 -->
          <div v-if="adminMsg" class="adm-msg">{{ adminMsg }}</div>
          <ul v-if="adminResults.length" class="adm-results">
            <li v-for="(r, i) in adminResults" :key="i" :class="{ bad: !r.ok }">{{ adminResultText(r) }}</li>
          </ul>

          <div class="factions">
            <button class="mini ok" :disabled="adminBusy" @click="submitAdmin">
              {{ adminBusy ? '处理中…' : adminMode === 'dispatch' ? '确认下发' : '确认克隆' }}
            </button>
            <button class="mini" :disabled="adminBusy" @click="closeAdmin">关闭</button>
          </div>
        </template>
      </div>
    </div>
</template>

<style scoped src="./choice.css"></style>
<style scoped>
.hint b { color: var(--fg); font-weight: 600; }
.adm-modes { margin: 0 0 14px; }
.adm-cnt { margin-left: 8px; color: var(--action-ink); font-weight: 500; }
.adm-list { max-height: 30vh; }
.adm-cat { flex: none; margin-left: auto; color: var(--fg-dim); font-size: 12px; }
.adm-user-h { display: flex; flex-wrap: wrap; align-items: center; gap: 7px; margin-bottom: 6px; }
.adm-uname { color: var(--fg); font-size: var(--font-control); font-weight: 600; word-break: break-word; }
.adm-tag { padding: 1px 9px; border-radius: 999px; color: var(--fg-dim); background: var(--chip-bg); font-size: 12px; font-weight: 500; }
.adm-tag.warn { color: var(--danger); background: color-mix(in srgb, var(--danger) 9%, transparent); }
.adm-roles { display: flex; flex-direction: column; gap: 2px; }
.adm-role-wrap { display: flex; flex-wrap: wrap; align-items: center; gap: 0 8px; }
.adm-role { display: flex; align-items: center; gap: 8px; min-height: 30px; color: var(--fg); font-size: var(--font-caption); cursor: pointer; }
.adm-role input { flex: none; margin: 0; cursor: inherit; }
.adm-role.on { font-weight: 600; }
.adm-def { margin-left: 5px; color: var(--fg-dim); font-size: 12px; font-weight: var(--ui-weight); }
/* 下发前先看对方已有哪些技能，只读。 */
.adm-peek-btn {
  min-height: 28px; margin-left: auto; padding: 3px 10px; border: 0; border-radius: var(--button-radius); color: var(--action-ink);
  background: none; font-size: 12px; font-weight: 500; cursor: pointer;
}
.adm-peek-btn:hover:not(:disabled) { background: var(--chip-bg); }
.adm-peek-btn:disabled { opacity: .5; cursor: default; }
.adm-peek { display: flex; flex: 1 0 100%; flex-wrap: wrap; align-items: center; gap: 5px; padding: 6px 0 8px 21px; }
.adm-peek-load, .adm-peek-empty, .adm-peek-h { color: var(--fg-dim); font-size: 12px; line-height: 1.6; }
.adm-peek-h { flex: 1 0 100%; }
.adm-peek-chip { padding: 1px 9px; border-radius: 999px; color: var(--fg); background: var(--chip-bg); font-size: 12px; }
.adm-peek-err { margin: -8px 0 12px; color: var(--danger); font-size: var(--font-caption); }
.adm-msg { margin: 2px 0 8px; color: var(--ok); font-size: var(--font-caption); }
.adm-results { display: flex; flex-direction: column; gap: 5px; max-height: 22vh; margin: 0 0 12px; padding: 0; overflow-y: auto; list-style: none; }
.adm-results li { color: var(--fg-dim); font-size: var(--font-caption); line-height: 1.5; }
.adm-results li.bad { color: var(--warn); }
@media (hover: none) {
  .adm-role, .adm-peek-btn { min-height: 40px; }
}
</style>
