<script setup lang="ts">
// T53（2026-09-03）从 SkillsPanel.vue 拆出：「导入导出与备份」分页（技能包导入导出 + 覆盖备份/版本时间线/对比/一键清理）。
// 模板与样式逐字节迁入；状态机在父级三台控制器（useSkillBackups/useSkillImpExp），经 inject 取用。
import { inject } from 'vue';
import { onEnter, onEscape } from '../../utils/panelStack'; // 回车提交守卫（输入法上屏的回车不提交·与主输入框同一份）
import { SKILL_PACKAGES_PANE_CTX } from './ctx';
const ctx = inject(SKILL_PACKAGES_PANE_CTX)!;
const {
  tab, busy, skills, isAdmin, ioMsg, pkgInput, openAdmin, fmtBytes,
  exporting, importingPkg, doExport, selectMode, visibleSkills, selectedCount, selectedSize,
  enterSelect, exitSelect, selectAllVisible, invertVisible, doExportSelected, onImportPkg,
  backups, showBackups, confirmRmBackup, retention, retentionBusy, bkFilter, toggleBackups,
  visibleBackups, currentAnchor, filteredSkillName, filteredVersionCount, clearBkFilter,
  doRestore, doRollback, doRemoveBackup, fmtTime, originLabel, versionName,
  renamingBackup, renameDraft, startRename, cancelRename, saveRename,
  previewId, compareTarget, compareResult, compareLoading, compareError, showSameFields,
  currentSkillFor, otherVersionsFor, targetLabel, togglePreview, onChangeCompareTarget, shownFields,
  selectedBackups, confirmRmSelected, cleanupKeepN, cleanupPreview, cleaning,
  toggleSelectBackup, allBackupsSelected, toggleSelectAllBackups, doStarBackup, doRemoveSelected,
  openCleanup, cancelCleanup, confirmCleanup, toggleRetention, applyRetentionKeepN,
} = ctx;
</script>

<template>
        <div v-show="tab === 'packages'">
        <!-- 一键批量导出 / 导入（技能包）：把技能（全部或勾选所选）导成一个文件发给同事，对方一键导入即可批量安装 -->
        <div class="io-bar">
          <template v-if="!selectMode">
            <button class="mini" :disabled="busy || exporting || !skills.length" :title="skills.length ? '把当前全部技能导成一个技能包文件' : '还没有技能可导出'" @click="doExport">
              {{ exporting ? '导出中…' : '全部导出' }}
            </button>
            <button class="mini" :disabled="busy || !skills.length" title="勾选要导出的几个技能，只导出所选" @click="enterSelect">选择导出</button>
            <button class="mini" :disabled="busy || importingPkg" title="选择一个技能包文件，一键导入批量安装这些技能" @click="pkgInput?.click()">
              {{ importingPkg ? '导入中…' : '批量导入' }}
            </button>
            <input ref="pkgInput" type="file" accept=".json,application/json" style="display: none" @change="onImportPkg" />
            <button v-if="backups.length" class="mini" :class="{ on: showBackups }" title="查看 / 恢复被覆盖式导入替换掉的旧版技能" @click="toggleBackups">
              覆盖备份（{{ backups.length }}）
            </button>
            <button v-if="isAdmin" class="mini" title="把所选技能下发给其他同事，或把整套技能档案克隆给同事（仅管理员）" @click="openAdmin">下发给同事</button>
            <span v-if="ioMsg" class="io-msg">{{ ioMsg }}</span>
          </template>
          <template v-else>
            <button class="mini" :disabled="busy || !visibleSkills.length" @click="selectAllVisible">全选</button>
            <button class="mini" :disabled="busy || !visibleSkills.length" @click="invertVisible">反选</button>
            <button class="mini ok" :disabled="busy || exporting || !selectedCount" @click="doExportSelected">
              {{ exporting ? '导出中…' : `导出所选（${selectedCount} 个）` }}
            </button>
            <button class="mini" :disabled="busy" @click="exitSelect">取消</button>
            <!-- 导出前显示「将导出的清单（即勾中的几条，列表中已高亮）与体量」（FR9 §11.3） -->
            <span class="io-sel-hint">
              已勾选 {{ selectedCount }} / {{ visibleSkills.length }} 个技能<template v-if="selectedCount"> · 约 {{ fmtBytes(selectedSize) }}</template>
            </span>
          </template>
        </div>

        <!-- 覆盖备份区（FR9 §11.4「覆盖可回滚」＋ FR5 §8.9「版本清理」）：旧版可恢复 / 收藏保护 / 多选删除 / 一键清理 -->
        <div v-if="showBackups" :ref="ctx.backupsEl" class="backups">
          <div class="backups-h">
            <template v-if="bkFilter">版本时间线</template><template v-else>覆盖备份 · 旧版可回滚</template>
            <span class="bk-count">{{ bkFilter ? filteredVersionCount : backups.length }}</span>
          </div>
          <!-- 备份区操作反馈·粘顶常驻：恢复/回滚/删除所选/一键清理/留存策略 的成功提示原本只写进顶部 io 栏的
               <span class="io-msg">；但点「版本」会把整块备份区滚到视口顶端（openVersions→backupsEl.scrollIntoView），
               顶部那条提示早被推出视口——用户在备份区里操作完，结果完全看不到（同「形同虚设·无反馈」那类毛病）。
               这里在备份区内再渲染一条同源（同一个 ioMsg、不另立状态）的成功提示并 sticky 粘在视口顶端，绿色与失败红字区分。 -->
          <p v-if="ioMsg" class="bk-msg-sticky">{{ ioMsg }}</p>
          <!-- 按技能过滤时的横幅（FR5 §8.7 isCurrent）：标明「只看这个技能的版本」，可一键回到跨技能总览 -->
          <div v-if="bkFilter" class="bk-filter-bar">
            <span class="bk-filter-on">只看技能：<b>{{ filteredSkillName }}</b> · 共 {{ filteredVersionCount }} 个版本<template v-if="currentAnchor">（含当前使用中）</template></span>
            <button class="mini" @click="clearBkFilter">查看全部技能的备份</button>
          </div>
          <p v-else class="backups-tip">手动编辑、覆盖式导入或复制给其他角色时，被替换掉的旧版会自动存到这里——可「回到这个版本」就地设回当前生效（当前版会先存进时间线、不丢、可再回滚），也可「恢复成新技能」另存一份，绝不会因覆盖而永久丢失。收藏（⭐）的版本默认不参与「一键清理」。</p>
          <div v-if="!backups.length && !bkFilter" class="empty sm">还没有备份</div>
          <template v-else>
            <!-- 工具条：全选 / 删除所选 / 一键清理。只在「有可批量操作的历史版」时出现（按技能过滤时即该技能的历史版）。 -->
            <div v-if="visibleBackups.length" class="bk-toolbar">
              <label class="bk-all">
                <input type="checkbox" :checked="allBackupsSelected" @change="toggleSelectAllBackups" />
                全选
              </label>
              <span v-if="selectedBackups.size" class="bk-sel">已选 {{ selectedBackups.size }}</span>
              <span class="bk-tb-sp"></span>
              <template v-if="confirmRmSelected">
                <span class="cq">删除所选 {{ selectedBackups.size }} 条？真删不可恢复</span>
                <button class="mini danger" :disabled="busy" @click="doRemoveSelected">确认删除</button>
                <button class="mini" @click="confirmRmSelected = false">取消</button>
              </template>
              <button
                v-else
                class="mini danger"
                :disabled="!selectedBackups.size || busy"
                title="删除所有勾选的旧版（真删、不进回收站）"
                @click="confirmRmSelected = true"
              >删除所选</button>
              <!-- 一键清理是跨技能 housekeeping（按全部备份保留最近 N），只在跨技能总览出现，避免在单技能视图里产生误解。 -->
              <span v-if="!bkFilter" class="bk-cleanup">
                只保留最近
                <input v-model.number="cleanupKeepN" class="bk-keepn" type="number" min="0" max="200" />
                版 ＋ 收藏
                <button class="mini" :disabled="cleaning" title="列出将被清理的旧版，确认后真删、释放空间" @click="openCleanup">一键清理…</button>
              </span>
            </div>
            <!-- 自动清理策略（FR5 §8.9「可选自动清理，默认关」）：全局策略，只在跨技能总览出现。 -->
            <div v-if="!bkFilter" class="bk-retention" :class="{ on: retention.enabled }">
              <label class="bk-auto">
                <input type="checkbox" :checked="retention.enabled" :disabled="retentionBusy" @change="toggleRetention" />
                自动清理
              </label>
              <template v-if="retention.enabled">
                <span class="bk-auto-cfg">
                  超过
                  <input v-model.number="retention.keepN" class="bk-keepn" type="number" min="0" max="200" :disabled="retentionBusy" />
                  版自动删最老的
                  <button class="mini" :disabled="retentionBusy" title="按新版本数应用" @click="applyRetentionKeepN">应用</button>
                </span>
              </template>
              <span class="bk-retention-tip">默认关；开启后每次新增备份会自动删最老的非收藏旧版，绝不碰收藏与当前版。</span>
            </div>
            <ul class="bk-list">
              <!--
                当前使用中·锚点（FR5 §8.7 isCurrent）：按技能过滤时，把「当前在用的那一版」钉在时间线最上、明确标「当前使用中」。
                它是活技能本体（不在备份区），所以没有勾选框、没有「删除」、没有「回到这个版本」（它本就是当前）——
                天然受 §8.9 当前版保护：删除/全选/一键清理任何路径都碰不到它。用量直接取活技能的真实累计，与上方技能列表同一来源。
              -->
              <li v-if="currentAnchor" class="bk-item current-anchor">
                <div class="bk-row">
                  <span class="bk-cur-dot" aria-hidden="true">●</span>
                  <div class="bk-info">
                    <span class="bk-name">
                      <span class="bk-title">{{ currentAnchor.name }}</span>
                      <span class="badge cur">当前使用中</span>
                    </span>
                    <span class="bk-time">现在生效的版本 · 受保护不可删除（要删它请先「回到」别的版本）</span>
                    <span
                      v-if="currentAnchor.useCount"
                      class="bk-metrics"
                      title="当前版的真实累计用量（仅统计实际使用次数；成功率、投诉等暂无可信数据来源，不做估算）"
                    >用过 {{ currentAnchor.useCount }} 次<template v-if="currentAnchor.lastUsedAt"> · 最近 {{ fmtTime(currentAnchor.lastUsedAt) }}</template></span>
                    <span v-else class="bk-metrics">还没被使用过</span>
                    <span class="bk-prompt">{{ currentAnchor.prompt }}</span>
                  </div>
                </div>
              </li>
              <li
                v-for="b in visibleBackups"
                :key="b.id"
                class="bk-item"
                :class="{ sel: selectedBackups.has(b.id), expanded: previewId === b.id }"
              >
                <div class="bk-row">
                  <input
                    class="bk-ck"
                    type="checkbox"
                    :checked="selectedBackups.has(b.id)"
                    @change="toggleSelectBackup(b.id)"
                  />
                  <div class="bk-info">
                    <span class="bk-name">
                      <button
                        class="bk-star"
                        :class="{ on: b.starred }"
                        :disabled="busy"
                        :title="b.starred ? '已收藏为基准版（不参与一键清理）·点击取消' : '收藏为基准/稳定版（默认不参与一键清理）'"
                        @click="doStarBackup(b)"
                      >{{ b.starred ? '★' : '☆' }}</button>
                      <!-- 版本改名（FR5 §8.7 label）：未改名显示技能名；可起个好认的名字（如「稳定版」）让时间线更好认。 -->
                      <template v-if="renamingBackup === b.id">
                        <input
                          v-model="renameDraft"
                          class="bk-rename-in"
                          type="text"
                          maxlength="40"
                          placeholder="给这版起个好认的名字"
                          @keydown.enter="onEnter($event, () => saveRename(b))"
                          @keydown.esc="onEscape($event, cancelRename)"
                        />
                        <button class="mini ok" :disabled="busy" @click="saveRename(b)">保存</button>
                        <button class="mini" @click="cancelRename">取消</button>
                      </template>
                      <template v-else>
                        <span class="bk-title">{{ b.label || b.name }}</span>
                        <button class="bk-rename" title="给这个版本起个好认的名字（如「稳定版」「改对表格那版」）" @click="startRename(b)">改名</button>
                      </template>
                    </span>
                    <span class="bk-time">{{ fmtTime(b.backedUpAt) }} · {{ originLabel(b) }}</span>
                    <span v-if="b.changeSummary" class="bk-summary">改动：{{ b.changeSummary }}</span>
                    <!-- 之后效果·用量（FR5 §8.7 metrics）：这一版被替换前累计用过多少次 + 最近使用；只显真实记录到的用量，绝不编造成功率/投诉 -->
                    <span
                      v-if="b.metrics"
                      class="bk-metrics"
                      title="这一版被替换 / 编辑 / 回滚归档时的真实累计用量（仅统计实际使用次数；成功率、投诉等暂无可信数据来源，不做估算）"
                    >用过 {{ b.metrics.useCount }} 次<template v-if="b.metrics.lastUsedAt"> · 最近 {{ fmtTime(b.metrics.lastUsedAt) }}</template></span>
                    <span class="bk-prompt">{{ b.prompt }}</span>
                  </div>
                  <div class="bk-ops">
                    <button
                      class="mini"
                      :class="{ on: previewId === b.id }"
                      title="查看这个旧版的完整内容，并与当前版逐字段对比（只看不改、不切当前版）"
                      @click="togglePreview(b)"
                    >{{ previewId === b.id ? '收起' : '预览·对比' }}</button>
                    <!-- 回到这个版本（FR5 §8.8 就地回滚）：把旧版设回当前生效；当前版会先存进时间线、不丢、可再回滚。技能已删时后端退化为"恢复成新技能"。 -->
                    <button class="mini ok" :disabled="busy" title="把这个旧版设回当前生效（当前版会先存进时间线、不丢，随时可再回滚）" @click="doRollback(b)">回到这个版本</button>
                    <!-- 恢复成新技能（FR9 §11.4 另存副本）：不动当前版，把这个旧版重建成一个独立的新技能。 -->
                    <button class="mini" :disabled="busy" title="把这个旧版另存成一个新技能（不覆盖、不影响当前版）" @click="doRestore(b)">恢复成新技能</button>
                    <template v-if="confirmRmBackup === b.id">
                      <span class="cq">删除备份？</span>
                      <button class="mini danger" :disabled="busy" @click="doRemoveBackup(b.id)">确认</button>
                      <button class="mini" @click="confirmRmBackup = null">取消</button>
                    </template>
                    <button v-else class="mini danger" @click="confirmRmBackup = b.id">删除</button>
                  </div>
                </div>
                <!-- 预览·对比（FR5 §8.8）：与「对比对象」逐字段并排对照（10 项内容字段，含编排层）；只读、不切当前版、不留痕。
                     字段口径来自服务端（与时间线「一句话改动」同源·只在一处维护，绝不前端再硬编码一份字段表）；长正文只给字数 + 开头预览（十万字不全量回传），看全文 / 回退请用「回到这个版本 / 恢复成新技能」。 -->
                <div v-if="previewId === b.id" class="bk-preview selectable">
                  <div class="bk-cmp-bar">
                    <span class="bk-cmp-bar-lbl">把「这个版本」对比：</span>
                    <select class="bk-cmp-pick" v-model="compareTarget" @change="onChangeCompareTarget(b)" :title="targetLabel(b, compareTarget)">
                      <option v-if="currentSkillFor(b)" :value="'current:' + b.skillId">当前使用中的版本</option>
                      <option v-for="o in otherVersionsFor(b)" :key="o.id" :value="o.id">{{ versionName(o) }}（{{ fmtTime(o.backedUpAt) }}）</option>
                    </select>
                  </div>
                  <div v-if="compareLoading" class="bk-cmp-state">正在对比…</div>
                  <div v-else-if="compareError" class="bk-cmp-state err">{{ compareError }}</div>
                  <template v-else-if="compareResult">
                    <div class="bk-cmp-head">
                      <span class="bk-cmp-h-a">这个版本</span>
                      <span class="bk-cmp-h-sep">↔</span>
                      <span class="bk-cmp-h-b">{{ compareResult.b.kind === 'current' ? '当前使用中' : versionName(compareResult.b) }}</span>
                    </div>
                    <div class="bk-cmp-sum">
                      <template v-if="compareResult.changedCount">
                        共 <b>{{ compareResult.changedCount }}</b> 处不同
                        <label class="bk-cmp-toggle"><input type="checkbox" v-model="showSameFields" />连未变的也展开</label>
                      </template>
                      <template v-else>两版这 10 项内容完全一致（无差别）。</template>
                    </div>
                    <div
                      v-for="f in shownFields()"
                      :key="f.key"
                      class="bk-cmp-row"
                      :class="{ changed: f.changed }"
                    >
                      <span class="bk-cmp-lbl">{{ f.label }}<span class="bk-cmp-tag">{{ f.changed ? '已改' : '未变' }}</span></span>
                      <!-- 短文本：整段对照 -->
                      <div v-if="f.kind === 'text'" class="bk-cmp-vals">
                        <div class="bk-cmp-old"><span class="bk-cmp-side">这个版本</span>{{ f.a || '（空）' }}</div>
                        <div class="bk-cmp-cur"><span class="bk-cmp-side">对比版</span>{{ f.b || '（空）' }}</div>
                      </div>
                      <!-- 长正文：字数 + 开头预览（不全量回传） -->
                      <div v-else-if="f.kind === 'long'" class="bk-cmp-vals">
                        <div class="bk-cmp-old">
                          <span class="bk-cmp-side">这个版本 · {{ f.aLen || 0 }} 字</span>
                          <span class="bk-cmp-pre">{{ f.a || '（空）' }}<i v-if="f.aTruncated"> … 仅显开头</i></span>
                        </div>
                        <div class="bk-cmp-cur">
                          <span class="bk-cmp-side">对比版 · {{ f.bLen || 0 }} 字</span>
                          <span class="bk-cmp-pre">{{ f.b || '（空）' }}<i v-if="f.bTruncated"> … 仅显开头</i></span>
                        </div>
                      </div>
                      <!-- 清单（能力层 / 编排层）：两版清单 + 新增 / 移除 -->
                      <div v-else class="bk-cmp-vals list">
                        <div class="bk-cmp-old">
                          <span class="bk-cmp-side">这个版本 · {{ f.aLen || 0 }} 项</span>
                          <ol v-if="(f.aList || []).length" class="bk-cmp-ol"><li v-for="(x, i) in f.aList" :key="i">{{ x }}</li></ol>
                          <span v-else class="bk-cmp-empty">（无）</span>
                        </div>
                        <div class="bk-cmp-cur">
                          <span class="bk-cmp-side">对比版 · {{ f.bLen || 0 }} 项</span>
                          <ol v-if="(f.bList || []).length" class="bk-cmp-ol"><li v-for="(x, i) in f.bList" :key="i">{{ x }}</li></ol>
                          <span v-else class="bk-cmp-empty">（无）</span>
                        </div>
                        <div v-if="(f.added || []).length || (f.removed || []).length" class="bk-cmp-delta">
                          <span v-for="(x, i) in f.added" :key="'a' + i" class="bk-cmp-add">＋{{ x }}</span>
                          <span v-for="(x, i) in f.removed" :key="'r' + i" class="bk-cmp-rm">－{{ x }}</span>
                        </div>
                      </div>
                    </div>
                    <p class="bk-cmp-note">长正文（指令 / 知识层 / 模板资源层）只摊开头预览与字数；要看全文或回退，请用上面的「回到这个版本 / 恢复成新技能」。</p>
                  </template>
                </div>
              </li>
            </ul>
            <!-- 过滤到某技能但还没有历史版：明确告知「只有当前这一版」（不是 bug、不是空白） -->
            <div v-if="bkFilter && !visibleBackups.length" class="empty sm">
              这个技能还没有历史版本——只有上面「当前使用中」的这一版。手动编辑、覆盖式导入或复制给其他角色时，被替换掉的旧版会自动进这条时间线。
            </div>
          </template>
        </div>

        <!-- 一键清理·确认对话（FR5 §8.9「列出将删清单让用户过目确认」）：dry-run 预览 → 确认后真删 -->
        <div v-if="cleanupPreview" class="sub-overlay" v-backdrop-close="cancelCleanup">
          <div class="sub-card" role="dialog" aria-modal="true" aria-label="一键清理备份">
            <div class="copy-sec-h">一键清理备份</div>
            <p class="backups-tip">
              将保留「最近 {{ Math.max(0, Math.floor(cleanupKeepN || 0)) }} 版（非收藏）＋ 全部收藏」，其余旧版
              <b>真删、释放空间，不进回收站、不可恢复</b>。
            </p>
            <div class="cl-stat">
              将删 <b class="cl-del">{{ cleanupPreview.deleteCount }}</b> 条 ·
              释放约 <b>{{ fmtBytes(cleanupPreview.freedApprox) }}</b> ·
              清理后保留 <b>{{ cleanupPreview.keepCount }}</b> 条
            </div>
            <div v-if="cleanupPreview.deleteCount" class="cl-list">
              <div class="cl-list-h">将被删除：</div>
              <ul>
                <li v-for="b in cleanupPreview.toDelete" :key="b.id" class="cl-row">
                  <span class="cl-name">{{ b.name }}</span>
                  <span class="cl-time">{{ fmtTime(b.backedUpAt) }}</span>
                </li>
              </ul>
            </div>
            <div v-else class="empty sm">没有可清理的旧版（都在保留范围内或已收藏）。</div>
            <div class="factions">
              <button
                v-if="cleanupPreview.deleteCount"
                class="mini danger"
                :disabled="cleaning"
                @click="confirmCleanup"
              >确认清理（真删 {{ cleanupPreview.deleteCount }} 条）</button>
              <button class="mini" :disabled="cleaning" @click="cancelCleanup">取消</button>
            </div>
          </div>
        </div>

        </div>
</template>

<style scoped>
.empty.sm { padding: 12px 0; font-size: var(--font-caption); }
.io-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 16px; }
.io-msg, .io-sel-hint { flex: 1 1 100%; color: var(--fg-dim); font-size: var(--font-caption); line-height: 1.6; }
.io-msg { color: var(--ok); }
.mini:disabled { opacity: .5; cursor: default; }
.cq { color: var(--fg); font-size: var(--font-caption); line-height: 1.6; }
/* 问过之后的那一下才真的删，用实心红。 */
.cq ~ .mini.danger { order: 1; color: #fff; background: var(--danger-fill); }
.cq ~ .mini.danger:hover:not(:disabled) { background: var(--danger-fill); filter: brightness(1.06); }

.io-bar:last-child { margin-bottom: 0; }
.backups-h { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; color: var(--fg); font-size: var(--font-control); font-weight: 600; }
.bk-count, .badge.cur, .bk-cmp-tag {
  flex: none; padding: 1px 9px; border-radius: 999px; color: var(--fg-dim); background: var(--chip-bg); font-size: 12px; font-weight: 500; line-height: 1.6;
}
.badge.cur, .bk-cmp-row.changed .bk-cmp-tag { color: var(--action-ink); background: color-mix(in srgb, var(--primary-fill) 12%, transparent); }
.backups-tip { margin: 0 0 12px; color: var(--fg-dim); font-size: var(--font-caption); line-height: 1.6; }
/* 点「版本」会把备份区滚到最上面，顶部那条提示就看不见了，所以在这里再放一条，粘在标题栏下面。 */
.bk-msg-sticky {
  position: sticky; top: 68px; z-index: 4; margin: 0 0 10px; padding: 9px 14px; border-radius: var(--control-radius);
  color: var(--ok); background: color-mix(in srgb, var(--ok) 12%, var(--dialog-surface)); font-size: var(--font-caption); line-height: 1.6;
}
.bk-filter-bar, .bk-retention {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 12px;
  margin: 0 0 12px; padding: 10px 16px; border-radius: var(--ui-radius); background: var(--tile-bg); color: var(--fg-dim); font-size: var(--font-caption);
}
.bk-filter-on b { color: var(--fg); font-weight: 600; }
.bk-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 9px; margin-bottom: 12px; color: var(--fg-dim); font-size: var(--font-caption); }
.bk-all { display: flex; align-items: center; gap: 7px; min-height: 32px; color: var(--fg); cursor: pointer; user-select: none; }
.bk-all input, .bk-ck { flex: none; margin: 0; cursor: pointer; }
.bk-sel { color: var(--action-ink); }
.bk-tb-sp { flex: 1 1 auto; }
.bk-cleanup, .bk-auto-cfg { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.bk-keepn { width: 72px; text-align: center; }
/* 自动清理是个开关，直接把勾选框画成开关。 */
.bk-auto { display: flex; align-items: center; gap: 10px; color: var(--fg); font-size: var(--font-control); font-weight: 500; cursor: pointer; user-select: none; }
.bk-auto input {
  appearance: none; flex: none; width: 38px; height: 22px; margin: 0; padding: 2px; border-radius: 999px;
  background: var(--switch-off); cursor: inherit; transition: background .18s;
}
.bk-auto input::before {
  content: ''; display: block; width: 18px; height: 18px; border-radius: 50%; background: #fff;
  box-shadow: 0 1px 3px #0000003d; transition: transform .18s;
}
.bk-auto input:checked { background: var(--switch-on); }
.bk-auto input:checked::before { transform: translateX(16px); }
.bk-auto input:disabled { opacity: .5; }
/* Windows 高对比度模式会抹掉底色，换回系统自带的勾选框，才看得见开关是开是关。 */
@media (forced-colors: active) {
  .bk-auto input { appearance: auto; }
  .bk-auto input::before { content: none; }
}
.bk-retention-tip { flex: 1 1 100%; line-height: 1.6; }

/* 版本列表合成一张卡片，一行一版。 */
.bk-list { margin: 0; padding: 0; overflow: hidden; border-radius: var(--ui-radius); background: var(--tile-bg); list-style: none; }
.bk-item { display: flex; flex-direction: column; gap: 10px; padding: 12px 16px; }
.bk-item + .bk-item { border-top: 1px solid var(--line-soft); }
.bk-item.sel { background: color-mix(in srgb, var(--primary-fill) 8%, transparent); }
.bk-row { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 10px; }
.bk-ck { margin-top: 5px; }
.bk-cur-dot { flex: none; color: var(--ok); font-size: 12px; line-height: 2; }
.bk-info { display: flex; flex: 1 1 170px; flex-direction: column; gap: 3px; min-width: 0; }
.bk-name { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 6px; color: var(--fg); font-size: var(--font-control); font-weight: 600; }
.bk-title { min-width: 0; overflow-wrap: anywhere; }
.bk-time, .bk-summary, .bk-metrics, .bk-prompt { color: var(--fg-dim); font-size: 12px; line-height: 1.55; word-break: break-word; }
.bk-prompt { display: -webkit-box; overflow: hidden; -webkit-box-orient: vertical; -webkit-line-clamp: 2; }
.bk-star, .bk-rename { flex: none; border: 0; background: none; cursor: pointer; }
.bk-star { width: 24px; height: 24px; margin-left: -5px; padding: 0; border-radius: 50%; color: var(--fg-dim); font-size: 15px; line-height: 1; }
.bk-star.on { color: var(--text-amber); }
.bk-rename { min-height: 24px; padding: 0 8px; border-radius: var(--button-radius); color: var(--action-ink); font-size: 12px; font-weight: 500; }
:is(.bk-star, .bk-rename):hover:not(:disabled) { background: var(--chip-bg); }
.bk-rename-in { flex: 1 1 140px; min-width: 0; }
/* 改名时输入框和两枚按钮要排得开，右边那排操作先让到下一行。 */
.bk-info:has(.bk-rename-in) { flex-basis: calc(100% - 40px); }
.bk-name > .mini.ok { order: 1; }
.bk-ops { display: flex; flex: none; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 6px; max-width: 100%; margin-left: auto; }

/* 展开的逐项对比。 */
.bk-preview { display: flex; flex-direction: column; gap: 10px; padding-top: 12px; border-top: 1px solid var(--line-soft); }
.bk-cmp-bar, .bk-cmp-sum { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; color: var(--fg-dim); font-size: var(--font-caption); }
.bk-cmp-pick { flex: 1 1 180px; min-width: 0; }
.bk-cmp-state { color: var(--fg-dim); font-size: var(--font-caption); line-height: 1.6; }
.bk-cmp-state.err { margin: 0; color: var(--danger); }
.bk-cmp-head { display: flex; align-items: center; gap: 8px; color: var(--fg); font-size: var(--font-caption); font-weight: 600; }
.bk-cmp-h-sep { color: var(--fg-dim); }
.bk-cmp-sum b { color: var(--fg); font-weight: 600; }
.bk-cmp-toggle { display: inline-flex; align-items: center; gap: 6px; cursor: pointer; }
.bk-cmp-toggle input { margin: 0; }
.bk-cmp-row { display: flex; flex-direction: column; gap: 6px; padding-top: 10px; border-top: 1px solid var(--line-soft); }
.bk-cmp-lbl { display: flex; align-items: center; gap: 8px; color: var(--fg); font-size: var(--font-caption); font-weight: 600; }
.bk-cmp-vals { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(200px, 100%), 1fr)); gap: 8px 16px; }
.bk-cmp-old, .bk-cmp-cur { display: flex; flex-direction: column; gap: 2px; min-width: 0; color: var(--fg-dim); font-size: 12px; line-height: 1.6; word-break: break-word; }
.bk-cmp-cur { color: var(--fg); }
.bk-cmp-side, .bk-cmp-empty, .bk-cmp-pre i { color: var(--fg-dim); font-style: normal; }
.bk-cmp-pre { white-space: pre-wrap; word-break: break-word; }
.bk-cmp-ol { margin: 0; padding-left: 18px; }
.bk-cmp-delta { grid-column: 1 / -1; display: flex; flex-wrap: wrap; gap: 5px; }
.bk-cmp-add, .bk-cmp-rm { padding: 1px 9px; border-radius: 999px; font-size: 12px; line-height: 1.6; }
.bk-cmp-add { color: var(--ok); background: color-mix(in srgb, var(--ok) 10%, transparent); }
.bk-cmp-rm { color: var(--danger); background: color-mix(in srgb, var(--danger) 9%, transparent); text-decoration: line-through; }
.bk-cmp-note { margin: 2px 0 0; color: var(--fg-dim); font-size: 12px; line-height: 1.6; }

/* 一键清理的确认框没有标题栏，顶上自己留白。 */
.sub-card { padding-top: 20px; }
.copy-sec-h { margin: 0 0 8px; color: var(--fg); font-size: var(--ui-title); font-weight: 600; }
.sub-card .backups-tip b { color: var(--danger); font-weight: 600; }
.cl-stat { margin: 4px 0 12px; color: var(--fg); font-size: var(--font-caption); line-height: 1.6; }
.cl-stat b { font-weight: 600; }
.cl-stat .cl-del { color: var(--danger); }
.cl-list { max-height: 220px; margin-bottom: 16px; padding: 10px 16px; overflow-y: auto; border-radius: var(--ui-radius); background: var(--tile-bg); }
.cl-list-h { margin-bottom: 4px; color: var(--fg-dim); font-size: 12px; }
.cl-list ul { margin: 0; padding: 0; list-style: none; }
.cl-row { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; padding: 7px 0; }
.cl-row + .cl-row { border-top: 1px solid var(--line-soft); }
.cl-name { min-width: 0; color: var(--fg); font-size: var(--font-caption); font-weight: 500; overflow-wrap: anywhere; }
.cl-time { flex: none; color: var(--fg-dim); font-size: 12px; }
.factions .mini { min-height: 36px; padding-inline: 18px; }
.factions .mini.danger { order: 9; color: #fff; background: var(--danger-fill); }
.factions .mini.danger:hover:not(:disabled) { background: var(--danger-fill); filter: brightness(1.06); }
@media (max-width: 700px) {
  .bk-msg-sticky { top: 62px; }
  .cq { flex: 1 0 100%; }
  .bk-rename-in { flex-basis: calc(100% - 50px); }
}
@media (max-height: 510px) {
  .bk-msg-sticky { top: 0; }
}
@media (hover: none) {
  .bk-star { width: 40px; height: 40px; margin-left: -12px; }
  .bk-ck { margin-top: 13px; }
  .bk-rename, .bk-all, .bk-auto, .bk-cmp-toggle, .factions .mini { min-height: 40px; }
}
</style>
