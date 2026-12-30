<script setup lang="ts">
// C21 RpaPanel 拆分（2026-09-22）：本文件的模板与样式从 RpaPanel.vue 逐行搬来，状态 / 函数全在父级，经 RPA_FLOW_LIST_CTX 注入。
import OwlSign from '../chat/OwlSign.vue';
import { inject } from 'vue';
import { RPA_FLOW_LIST_CTX } from './ctx';
import { NOTIFY_CHANNEL_OPTIONS, RUN_STATUS_LABEL, STATUS_LABEL, STEP_STATUS_LABEL } from '../../utils/rpaOptions';
import { batchConfirmSummary, costLine, fmtDur, fmtMs, fmtRunTime, lostFilesText, relTime } from '../../utils/rpaRunFmt';
import { fragileStepCount } from '../../utils/rpaHealth';
import { ICONS } from '../../utils/icons';
import { onEnter } from '../../utils/panelStack';
import { stepTagTip } from '../../utils/rpaBuilderBits';
import { tplListIssues, tplListItems } from '../../utils/rpaTplVars';

const {
  archFailed, archLoading, archiveFlow, archivedFlows, archivedView, askAiAnalyze, batch, batchConfirm, batchMode, batchSel,
  batchStopOnFail, busy, cancelBatchConfirm, chainErr, chainFlow, chainTargetName, clearRuns, closeCardMenu, cmpSel,
  collapsedFlowGroups, compareTwoVersions, confirmBatchRun, createErr, createFlow, createJson, createName,
  createOpen, deleteArchivedFlow, deleteTemplate, diffVersion, dryRunCard, duplicateFlow, editFlow, exportFlow,
  exportRuns, exportShare, filteredFlows, flowGroups, flowSearch, flowStatusFilter, flows, genManualFromFlow,
  groupChips, groupFilter, highlightId, importFlowFile, instantiateTpl, isAdminUser, load, loadArchived, loadFailed, loading, menuOpenId,
  moveGroupErr, moveGroupFlow, moveGroupText, notifyOpen, notifySettings, openBatchConfirm, openCompare,
  openSaveTemplate, overviewStats, pacingFlow, pacingLabelOf, pendingVerifyCount, pickTemplate, removeFlow,
  renamingId, renamingText, resumeRun, resuming, rollbackTo, runDetailIdx, runFlow, runInputVars, runningHere, runsBusy, runsList, runsOpen,
  runsSummary, saveNotifySettings, scheduleFlow, scheduleText, scheduleVars, sortedTemplates, startRename, stopRun, stopping,
  submitRename, templates, toggleArchivedView, toggleBatchMode, toggleBatchSel, toggleCardMenu, toggleCmpSel,
  toggleFlowGroup, toggleNotifyEnabled, toggleRunDetail, toggleRuns, toggleTplAdv, toggleTplStar,
  toggleTplVisibility, toggleVerCmpSel, toggleVersions, tplAdvOpen, tplBusy, tplDetail, tplOpen, tplPreviewSteps,
  tplRiskSummary, tplStars, tplVars, transition, unarchiveFlow, verCmpSel, verDiff, verDiffBusy, verifiedCount,
  verifyRuns, versionDiff, versionsList, versionsOpen
} = inject(RPA_FLOW_LIST_CTX)!;
</script>

<template>
          <div v-if="loading" class="empty">加载中…</div>
          <template v-else>
            <div v-if="createOpen" class="create-box">
              <div class="import-row">
                <input v-model="createName" type="text" placeholder="流程名称" class="in grow" />
                <label class="mini import-btn">从文件导入<input type="file" accept=".json" style="display:none" @change="importFlowFile" /></label>
              </div>
              <textarea v-model="createJson" class="ta" placeholder='流程 DSL JSON（含 steps 数组）' rows="8"></textarea>
              <p v-if="createErr" class="err">{{ createErr }}</p>
              <button class="btn primary" :disabled="busy" @click="createFlow">创建</button>
            </div>

            <div v-if="tplOpen" class="create-box">
              <template v-if="!tplDetail">
                <div v-if="tplBusy && !templates.length" class="dim">加载模板…</div>
                <div class="tpl-grid">
                  <div v-for="t in sortedTemplates" :key="t.id" class="tpl-card" :class="{ starred: tplStars.has(t.id) }" :data-testid="'tpl-card-' + t.name" @click="pickTemplate(t.id)">
                    <div class="tpl-name"><strong>{{ t.name }}</strong><span class="dim">{{ t.step_count }} 步 · {{ t.variables.length }} 个待填项</span><span v-if="t.custom" class="badge draft" title="从您的流程存成的团队模板">团队</span><span v-if="t.visibility === 'admin'" class="badge failed" data-testid="tpl-vis-badge" title="仅管理员可见的团队模板——普通用户的列表里不出现">仅管理员</span></div>
                    <div class="dim">{{ t.desc }}</div>
                    <button class="mini tpl-star" :class="{ on: tplStars.has(t.id) }" :data-testid="'tpl-star-' + t.name"
                            :title="tplStars.has(t.id) ? '取消收藏（不再置顶）' : '收藏——常用模板置顶好找'" @click.stop="toggleTplStar(t.id)">{{ tplStars.has(t.id) ? '★ 已收藏' : '☆ 收藏' }}</button>
                    <button v-if="t.custom && isAdminUser" class="mini tpl-vis" :data-testid="'tpl-vis-btn-' + t.name"
                            :title="t.visibility === 'admin' ? '改成全员可见（团队里所有人都能用）' : '改成仅管理员可见（普通用户的列表里不出现）'"
                            @click.stop="toggleTplVisibility(t)">{{ t.visibility === 'admin' ? '切为全员可见' : '切为仅管理员' }}</button>
                    <button v-if="t.custom" class="mini danger tpl-del" title="只删模板，不动原流程" @click.stop="deleteTemplate(t.id, t.name)">删除模板</button>
                  </div>
                </div>
                <div v-if="templates.length && !tplBusy" class="dim">点一个模板 → 填变量 → 一键成草稿。</div>
              </template>
              <template v-else>
                <div><button class="mini" @click="tplDetail = null">← 换一个模板</button></div>
                <strong>{{ tplDetail.name }}</strong>
                <div v-if="tplDetail.desc" class="dim">{{ tplDetail.desc }}</div>
                <!-- 风险摘要一行（OA-20260819-05）：将访问哪些站点（去重域名）· 会生成哪些产物 · 是否调用模型 -->
                <div v-if="tplRiskSummary()" class="tpl-risk" data-testid="tpl-risk-summary">{{ tplRiskSummary() }}</div>
                <!-- 步骤预览：每步中文名 + 一句「这步做什么」；内部 kind 收进可展开的「高级信息」，不再直接甩给用户 -->
                <div v-if="tplPreviewSteps().length" class="tpl-steps-v" title="这个模板会搭出的步骤（创建后可在编排器里微调）">
                  <div class="dim">步骤预览（{{ tplPreviewSteps().length }} 步）：</div>
                  <div v-for="(ss, si) in tplPreviewSteps()" :key="si" class="tpl-step-line" :data-testid="'tpl-step-' + si">
                    <div class="tpl-step-main">
                      <span class="tpl-step-idx dim">{{ si + 1 }}.</span>
                      <strong class="tpl-step-label">{{ ss.label }}</strong>
                      <span class="dim tpl-step-desc">{{ ss.desc }}</span>
                      <button class="tpl-adv" :data-testid="'tpl-step-adv-' + si"
                              :title="tplAdvOpen.has(si) ? '收起内部类型' : '看内部类型（高级信息）'"
                              @click="toggleTplAdv(si)">高级信息<span class="caret" :class="{ open: tplAdvOpen.has(si) }" aria-hidden="true"></span></button>
                    </div>
                    <div v-if="tplAdvOpen.has(si)" class="tpl-step-kind dim" :data-testid="'tpl-step-kind-' + si">内部类型：{{ ss.kind }}<template v-if="ss.tool"> · 工具：{{ ss.tool }}</template></div>
                  </div>
                </div>
                <div v-for="(spec, k) in tplDetail.variables" :key="k" class="var-row">
                  <label class="dim var-label">{{ k }}<span v-if="spec?.type === 'credential'">（凭据·留空则运行时安全引用）</span><span v-else-if="spec?.type === 'list'">（每行/逗号分隔一个）</span></label>
                  <!-- list 型变量（多网址/逐行清单）→ 多行文本框：完整值可见 + 项数统计 + 逐项网址校验（错误点名第 N 项） -->
                  <div v-if="spec?.type === 'list'" class="grow">
                    <textarea v-model="tplVars[k]" class="in list-ta" rows="3" :placeholder="spec?.desc || ''" :data-testid="'tpl-var-' + k"></textarea>
                    <div class="dim list-meta" :data-testid="'tpl-var-meta-' + k">共 {{ tplListItems(tplVars[k] || '').length }} 项</div>
                    <div v-for="(msg, mi) in tplListIssues(String(k), tplVars[k] || '', spec)" :key="mi" class="list-issue" :data-testid="'tpl-var-issue-' + k + '-' + mi">⚠ {{ msg }}</div>
                  </div>
                  <input v-else v-model="tplVars[k]" :type="spec?.type === 'credential' ? 'password' : 'text'" :placeholder="spec?.desc || ''" class="in grow" :data-testid="'tpl-var-' + k" />
                </div>
                <p class="dim">没填的变量保留 $&#123;原名&#125; 占位，创建后可在流程里再补。</p>
                <button class="btn primary" :disabled="tplBusy" @click="instantiateTpl">用这个模板创建</button>
              </template>
            </div>

            <div v-if="flows.length" class="overview-bar dim">{{ overviewStats() }}</div>
            <div v-if="flows.length" class="flow-toolbar">
              <input v-model="flowSearch" type="text" class="in" placeholder="搜索流程名…" />
              <select v-model="flowStatusFilter" class="in narrow2">
                <option value="">全部状态</option>
                <option v-for="(lb, k) in STATUS_LABEL" :key="k" :value="k">{{ lb }}</option>
              </select>
              <button v-if="flows.length > 1" class="mini" :class="{ on: batchMode }" data-testid="rpa-batch-toggle"
                      title="勾选多个流程，按列表顺序一个接一个跑（绝不并发）" @click="toggleBatchMode">{{ batchMode ? '退出批量' : '批量' }}</button>
            </div>
            <!-- 运行通知设置（2026-08-18）：默认关·失败必通知·成功可选勾·发送走外部通道既有链路 -->
            <div v-if="notifyOpen" class="batch-bar notify-bar" data-testid="rpa-notify-bar">
              <label class="batch-stopchk" title="默认关——开了以后流程跑完把结果推到所选渠道">
                <input type="checkbox" :checked="notifySettings.enabled" data-testid="rpa-notify-enabled" @change="toggleNotifyEnabled" /> 运行通知
              </label>
              <template v-if="notifySettings.enabled">
                <select v-model="notifySettings.channel" class="in" data-testid="rpa-notify-channel" title="通知发到哪个渠道（与定时任务外部通道同一条发送链路）" @change="saveNotifySettings">
                  <option v-for="c in NOTIFY_CHANNEL_OPTIONS" :key="c" :value="c">{{ c }}</option>
                </select>
                <label class="batch-stopchk" title="默认不勾——成功静默、失败必达（通知绝不骚扰）">
                  <input type="checkbox" v-model="notifySettings.onSuccess" data-testid="rpa-notify-onsuccess" @change="saveNotifySettings" /> 成功也通知
                </label>
              </template>
              <span class="dim">{{ notifySettings.enabled ? '失败必通知' + (notifySettings.onSuccess ? '·成功也通知' : '·成功静默') : '未开启' }}</span>
            </div>
            <div v-if="batchMode" class="batch-bar" data-testid="rpa-batch-bar">
              <span class="dim">已选 {{ batchSel.size }} 个——按列表顺序逐个跑，上一个结束才起下一个</span>
              <label class="batch-stopchk" title="勾上后某个流程失败就不再跑后面的（默认跑完全部、汇总里如实标注）">
                <input type="checkbox" v-model="batchStopOnFail" data-testid="rpa-batch-stopfail" /> 失败即停
              </label>
              <button class="mini primary" :disabled="!!batch && !batch.done" data-testid="rpa-batch-run"
                      title="先看一遍将跑哪些流程（含风险提示），确认了才开跑" @click="openBatchConfirm">顺序运行 {{ batchSel.size }} 个</button>
            </div>
            <!-- 批量运行预演确认页（2026-08-18）：逐个列出将跑的流程+顶部风险汇总，确认才开跑 -->
            <div v-if="batchConfirm" class="batch-confirm" data-testid="rpa-batch-confirm">
              <div class="bc-head">
                <strong>确认顺序运行 {{ batchConfirm.length }} 个流程</strong>
                <span class="dim">{{ batchConfirmSummary(batchConfirm) }}</span>
              </div>
              <div class="bc-rows">
                <div v-for="(row, ri) in batchConfirm" :key="row.f.id" class="bc-row" :data-testid="'rpa-bc-row-' + ri">
                  <span class="bc-idx dim">{{ ri + 1 }}</span>
                  <strong class="bc-name">{{ row.f.name }}</strong>
                  <span class="dim">{{ row.group }}</span>
                  <span class="dim bc-vars" :title="'输入变量默认值：' + row.varsBrief">变量 {{ row.varsBrief }}</span>
                  <span v-if="row.highRisk" class="badge danger" :data-testid="'rpa-bc-high-' + ri">高危 {{ row.highRisk }} 步</span>
                  <span v-if="row.fragile" class="badge fragile">易碎 {{ row.fragile }} 处</span>
                  <span v-if="!row.highRisk && !row.fragile" class="dim">无高危·无易碎</span>
                </div>
              </div>
              <div class="bc-actions">
                <button class="mini" data-testid="rpa-bc-cancel" @click="cancelBatchConfirm">再想想</button>
                <button class="mini primary" data-testid="rpa-bc-go" @click="confirmBatchRun">确认开跑</button>
              </div>
            </div>
            <div v-if="flows.length" class="group-chips" data-testid="rpa-group-chips">
              <button v-for="c in groupChips()" :key="c.key || '__all__'" class="chip gchip"
                      :class="{ on: groupFilter === c.key && !archivedView }" :data-testid="'gchip-' + (c.label)"
                      @click="groupFilter = c.key; archivedView = false">{{ c.label }}<span class="dim"> {{ c.count }}</span></button>
              <button class="chip gchip" :class="{ on: archivedView }" data-testid="rpa-arch-chip"
                      title="归档的流程收在这里：不被运行/链式/统计波及，可随时恢复回主列表"
                      @click="toggleArchivedView()">已归档<span v-if="archivedFlows.length" class="dim"> {{ archivedFlows.length }}</span></button>
            </div>
            <!-- 已归档（2026-08-18）：收起不用的流程·可看可恢复；归档流程不被运行/链式/统计波及 -->
            <div v-if="archivedView" class="archived-box" data-testid="rpa-archived-box">
              <div class="dim" style="margin-bottom:8px">
                归档的流程不会被运行、链式触发、体检和概览统计波及；恢复即回主列表，数据一直都在。
                <span v-if="archLoading">（加载中…）</span>
              </div>
              <div v-if="!archivedFlows.length && archFailed" class="empty">已归档的流程没查到，原因写在页面上方。<button class="mini" :disabled="archLoading" @click="loadArchived">再查一次</button></div>
              <div v-else-if="!archivedFlows.length && !archLoading" class="empty">还没有归档的流程——流程卡「⋯ → 归档（从列表收起）」可以把不常用的先收起来。</div>
              <div v-for="f in archivedFlows" :key="f.id" class="archived-row" :data-testid="'rpa-arch-row-' + f.name">
                <strong>{{ f.name }}</strong>
                <span class="badge">{{ STATUS_LABEL[f.status] || f.status }}</span>
                <span class="dim">v{{ f.version }} · {{ f.steps?.length || 0 }} 步 · 归档于 {{ relTime(f.updated_at) }}</span>
                <button class="mini primary" data-testid="rpa-arch-restore" :disabled="busy" @click="unarchiveFlow(f)">恢复到主列表</button>
                <button class="mini danger" :disabled="busy" @click="deleteArchivedFlow(f)">彻底删除</button>
              </div>
            </div>
            <div v-else-if="!flows.length && loadFailed" class="empty" data-testid="rpa-load-failed">流程列表没查到，原因写在页面上方。<button class="mini" @click="load">再查一次</button></div>
            <div v-else-if="!flows.length" class="onboard">
              <div class="empty-icon"><OwlSign /></div>
              <div class="empty-title">创建第一个自动化流程</div>
              <div class="onboard-steps">
                <div class="onboard-step"><span class="onb-num">1</span>打开「可视化搭建」，从模块库添加步骤。</div>
                <div class="onboard-step"><span class="onb-num">2</span>填写网址、路径等参数，或录制操作生成步骤。</div>
                <div class="onboard-step"><span class="onb-num">3</span>保存流程，点击「执行」查看进度。</div>
              </div>

            </div>
            <div v-else-if="!filteredFlows().length" class="empty">没有匹配的流程。</div>
            <template v-else>
              <section v-for="g in flowGroups()" :key="g.key" class="flow-group" :data-group="g.key">
                <div class="group-head" :data-testid="'rpa-group-head-' + g.label" @click="toggleFlowGroup(g.key)">
                  <span class="caret" :class="{ open: !collapsedFlowGroups.has(g.key) }" aria-hidden="true"></span>
                  <strong>{{ g.label }}</strong>
                  <span class="dim">{{ g.flows.length }} 个流程</span>
                </div>
                <div v-if="!collapsedFlowGroups.has(g.key)" class="flow-grid">
              <div v-for="f in g.flows" :key="f.id" class="flow-card" :class="['st-' + f.status, { hl: highlightId === f.id }]" :data-flowid="f.id" :data-testid="'flow-card-' + f.name">
                <div class="flow-head">
                  <input v-if="batchMode" type="checkbox" class="batch-chk" :data-testid="'rpa-batch-chk-' + f.name"
                         title="勾选加入批量顺序运行" :checked="batchSel.has(f.id)" @click.stop @change="toggleBatchSel(f.id)" />
                  <input v-if="renamingId === f.id" v-model="renamingText" class="in rename-in"
                         @keydown.enter="onEnter($event, submitRename)" @blur="submitRename" autofocus />
                  <strong v-else @dblclick="startRename(f)" title="双击改名">{{ f.name }}</strong>
                  <span class="badge" :class="f.status">{{ STATUS_LABEL[f.status] || f.status }}</span>
                  <span class="dim">v{{ f.version }} · {{ f.steps?.length || 0 }} 步 · {{ f.risk_level }}</span>
                  <span v-if="f.last_run" class="badge" :class="f.last_run.status" :title="'上次执行 ' + fmtRunTime(f.last_run.at) + (f.last_run.unverified ? '·' + f.last_run.unverified + ' 步动作做了但成功条件没核实上' : '')">
                    上次{{ RUN_STATUS_LABEL[f.last_run.status || ''] || f.last_run.status }}{{ f.last_run.unverified ? `·${f.last_run.unverified} 待核对` : '' }}·{{ relTime(f.last_run.at) }}
                  </span>
                  <span v-if="f.last_run" class="dim cost-chip" data-testid="flow-cost-chip" :title="'上次运行计量（老记录没有的字段显示「—」）'">上次运行 {{ costLine(f.last_run) }}</span>
                  <span v-if="f.recording_metadata?.quality_score !== undefined" class="quality" :class="f.recording_metadata.quality_label">
                    质量 {{ (f.recording_metadata.quality_score * 100).toFixed(0) }}%
                  </span>
                  <span v-if="fragileStepCount(f) > 0" class="badge fragile"
                        :title="`${fragileStepCount(f)} 处步骤只剩绝对坐标定位——换分辨率/布局变了就点不准；编排器里可用 AI 认元素换文字定位`">
                    ⚠ {{ fragileStepCount(f) }} 处绝对坐标·易碎
                  </span>
                </div>
                <div class="flow-steps">
                  <span v-for="s in (f.steps || []).slice(0, 5)" :key="s.id" class="step-tag"
                        :title="stepTagTip(s)">{{ s.kind }}</span>
                  <span v-if="(f.steps || []).length > 5" class="dim">…共 {{ f.steps.length }} 步</span>
                </div>
                <div v-if="f.on_success_flow" class="dim chain-tip" :data-testid="'rpa-chain-tip-' + f.name"
                     :title="'这个流程成功后会自动跑「' + chainTargetName(f) + '」（链式触发·⋯菜单可改）'">⛓ 成功后自动跑「{{ chainTargetName(f) }}」</div>
                <p v-if="f.last_refused" class="err" :data-testid="'rpa-refused-' + f.name">上次点继续没跑起来：{{ f.last_refused }}</p>
                <div class="flow-actions">
                  <button v-if="f.running || runningHere.has(f.id)" class="mini danger" :disabled="stopping.has(f.id)" @click="stopRun(f.id)">{{ stopping.has(f.id) ? '正在停止…' : '■ 停止' }}</button>
                  <button v-else-if="f.finishing" class="mini" disabled title="已经停下来了，正在记这次的结果">正在收尾…</button>
                  <button v-else-if="f.last_run?.status === 'waiting'" class="mini primary" :disabled="busy || resuming.has(f.id)" @click="resumeRun(f.id)">▶ 继续执行（已过审批）</button>
                  <button v-else class="mini primary" :disabled="busy" @click="runFlow(f.id)">▶ 执行</button>
                  <button class="mini" :disabled="busy" :title="f.status === 'published' ? '正式流程也可以直接改——每次保存自动留版本底，改坏可回滚' : '打开编排器修改'" @click="editFlow(f)">编辑</button>
                  <button class="mini" :disabled="busy" @click="toggleRuns(f.id)">{{ runsOpen === f.id ? '收起历史' : '历史' }}</button>
                  <button v-if="f.status === 'draft'" class="mini" :disabled="busy" title="把流程标记为「测试中」阶段（状态流转，不是试跑）" @click="transition(f.id, 'testing')">转入测试</button>
                  <button v-if="f.status === 'testing'" class="mini" :disabled="busy" @click="transition(f.id, 'review')">提交复核</button>
                  <button v-if="f.status === 'testing'" class="mini" :disabled="busy" @click="transition(f.id, 'draft')">回草稿</button>
                  <button v-if="f.status === 'review'" class="mini primary" :disabled="busy" @click="transition(f.id, 'published')">发布</button>
                  <button v-if="f.status === 'review'" class="mini" :disabled="busy" @click="transition(f.id, 'draft')">回草稿</button>
                  <button v-if="f.status === 'published'" class="mini" :disabled="busy" @click="transition(f.id, 'disabled')">停用</button>
                  <button v-if="f.status === 'disabled'" class="mini" :disabled="busy" @click="transition(f.id, 'archived')">归档</button>
                  <button v-if="f.status !== 'published'" class="mini danger" :disabled="busy"
                          :title="f.status === 'disabled' ? '已停用的流程可以直接删除' : '删除这个流程（弹确认·删了不可恢复）'"
                          @click="removeFlow(f.id)">删除</button>
                  <div class="menu-wrap">
                    <button class="mini" :class="{ on: menuOpenId === f.id }" title="更多操作" @click.stop="toggleCardMenu(f.id)">⋯</button>
                    <div v-if="menuOpenId === f.id" class="card-menu" @click.stop>
                      <button class="cmenu-item" @click="dryRunCard(f); closeCardMenu()">干跑（不真执行·推演一遍）</button>
                      <button class="cmenu-item" @click="exportShare(f); closeCardMenu()">导出分享（.owlflow.json）</button>
                      <button class="cmenu-item" @click="exportFlow(f); closeCardMenu()">导出 JSON</button>
                      <button class="cmenu-item" @click="openSaveTemplate(f); closeCardMenu()">存为模板（留团队）</button>
                      <button class="cmenu-item" @click="moveGroupFlow = f; moveGroupText = (f.group || ''); moveGroupErr = ''; closeCardMenu()">移动到分组</button>
                      <button class="cmenu-item" @click="duplicateFlow(f); closeCardMenu()">复制副本</button>
                      <button class="cmenu-item" @click="startRename(f); closeCardMenu()">改名</button>
                      <button class="cmenu-item" @click="scheduleFlow = f; scheduleText = '0 8 * * *'; scheduleVars = {}; closeCardMenu()">定时执行</button>
                      <button class="cmenu-item" data-testid="rpa-flow-pacing" @click="pacingFlow = f; closeCardMenu()">回放节奏（当前：{{ pacingLabelOf(f) }}）</button>
                      <button class="cmenu-item" data-testid="rpa-flow-archive" @click="archiveFlow(f); closeCardMenu()">归档（从列表收起）</button>
                      <button class="cmenu-item" data-testid="rpa-flow-chain" @click="chainFlow = f; chainErr = ''; closeCardMenu()">链式触发（成功后自动跑）</button>
                      <button class="cmenu-item" @click="toggleVersions(f.id); closeCardMenu()">版本历史</button>
                      <button class="cmenu-item" data-testid="rpa-flow-manual" @click="genManualFromFlow(f); closeCardMenu()">生成操作说明（Word·给人看的）</button>
                    </div>
                  </div>
                </div>
                <div v-if="versionsOpen === f.id" class="versions-box">
                  <div v-if="!versionsList.length" class="dim">还没有历史版本（每次保存自动留底，保最近 10 版）</div>
                  <template v-else>
                  <div class="dim ver-cmp-tip">
                    勾任意两版可逐步骤对比：
                    <button v-if="verCmpSel.size === 2" class="mini primary" data-testid="rpa-vercmp-btn"
                            :disabled="verDiffBusy" @click="compareTwoVersions(f.id)">{{ verDiffBusy ? '对比中…' : '对比选中的两版' }}</button>
                    <span v-else class="dim">（已选 {{ verCmpSel.size }}/2）</span>
                  </div>
                  <div v-for="v in versionsList" :key="v.version" class="version-line">
                    <input type="checkbox" class="cmp-chk" :data-testid="'rpa-vercmp-chk-' + v.version"
                           title="勾选两个版本做对比" :checked="verCmpSel.has(v.version)" @change="toggleVerCmpSel(v.version)" />
                    <span class="vbadge" :class="{ cur: v.current }">v{{ v.version }}</span>
                    <span class="dim">{{ v.name }}</span>
                    <span class="dim">{{ v.step_count }} 步 · {{ fmtRunTime(v.updated_at) }}</span>
                    <button v-if="!v.current" class="mini" @click="diffVersion(f.id, v.version)">对比</button>
                    <button v-if="!v.current" class="mini" @click="rollbackTo(f.id, v.version)">回滚到这版</button>
                    <span v-else class="dim">当前</span>
                  </div>
                  </template>
                </div>
                <!-- 两版对比弹层（2026-08-18）：并排步骤序列 + 增/删/改高亮 + 字段中文对照 -->
                <div v-if="verDiff && versionsOpen === f.id" class="runvars-overlay" data-testid="rpa-verdiff" @click.self="verDiff = null">
                  <div class="runvars-card verdiff-card">
                    <strong>版本对比：v{{ verDiff.va }} → v{{ verDiff.vb }}</strong>
                    <div class="verdiff-sum" data-testid="rpa-verdiff-sum">
                      {{ verDiff.add ? `＋${verDiff.add} 步 ` : '' }}{{ verDiff.mod ? `改 ${verDiff.mod} 步 ` : '' }}{{ verDiff.del ? `删 ${verDiff.del} 步` : '' }}{{ !verDiff.add && !verDiff.mod && !verDiff.del ? '两版步骤完全一致' : '' }}
                      <span class="dim">（v{{ verDiff.va }} · {{ verDiff.rows.filter(r => r.ai >= 0).length }} 步 → v{{ verDiff.vb }} · {{ verDiff.rows.filter(r => r.bi >= 0).length }} 步）</span>
                    </div>
                    <div class="verdiff-cols"><span class="dim">v{{ verDiff.va }}（旧）</span><span class="dim">v{{ verDiff.vb }}（新）</span></div>
                    <div class="verdiff-scroll">
                      <div v-for="(row, ri) in verDiff.rows" :key="ri" class="verdiff-row" :class="row.t" :data-testid="'rpa-verdiff-row-' + ri">
                        <span class="verdiff-badge">{{ row.t === 'add' ? '＋新增' : row.t === 'del' ? '－删除' : row.t === 'mod' ? '≈修改' : '　未变' }}</span>
                        <span class="verdiff-a dim">#{{ row.ai >= 0 ? row.ai + 1 : '—' }} {{ row.kind }}</span>
                        <span class="verdiff-b">#{{ row.bi >= 0 ? row.bi + 1 : '—' }} {{ row.kind }}</span>
                        <div v-if="row.fields.length" class="verdiff-fields">
                          <div v-for="fd in row.fields" :key="fd.label" class="verdiff-field">
                            <span class="dim fd-label">{{ fd.label }}</span>
                            <span class="fd-a">{{ fd.av }}</span>
                            <span class="fd-arrow">→</span>
                            <span class="fd-b">{{ fd.bv }}</span>
                          </div>
                        </div>
                      </div>
                    </div>
                    <button class="mini" @click="verDiff = null">收起对比</button>
                  </div>
                </div>
                <div v-if="versionDiff" class="diff-box">
                  <div class="dim">v{{ versionDiff.v }} 与当前版的差异：</div>
                  <div v-for="(ln, li) in versionDiff.lines" :key="li" class="diff-line" :class="ln.t">{{ ln.text }}</div>
                  <button class="mini" @click="versionDiff = null">收起对比</button>
                </div>
                <div v-if="runsOpen === f.id" class="runs-box">
                  <div v-if="runsList.length" class="dim run-summary">{{ runsSummary() }}
                    <button class="mini" title="导出运行历史 JSON（审计留档）" @click="exportRuns(f)">导出账</button>
                    <button class="mini" title="清空这个流程的全部运行历史" @click="clearRuns(f.id)">清空历史</button>
                    <button v-if="pendingVerifyCount() > 0" class="mini primary verify-all"
                            title="把这些运行账里全部待核对步骤一次性标记为已核对（请先点开逐步账确认过）"
                            @click="verifyRuns(f.id, 'confirm')">✓ 全部确认（{{ pendingVerifyCount() }}）</button>
                    <button v-if="verifiedCount() > 0" class="mini verify-reset"
                            title="把已核对的步骤退回「待核对」，回到逐条核对"
                            @click="verifyRuns(f.id, 'reset')">↩ 全部退回重核（{{ verifiedCount() }}）</button>
                    <button v-if="cmpSel.size === 2" class="mini primary" data-testid="rpa-cmp-btn"
                            title="把勾选的两次运行并排逐步骤对比（状态差异高亮）" @click="openCompare()">对比</button>
                    <span v-else-if="cmpSel.size === 1" class="dim">再勾一次运行即可「对比」（{{ cmpSel.size }}/2）</span>
                  </div>
                  <div v-if="runsBusy" class="dim">读取运行历史…</div>
                  <div v-else-if="!runsList.length" class="dim">还没有运行记录——点「执行」跑一次就有账可查。</div>
                  <div v-for="(rr, ri) in runsList" :key="ri" class="run-line-wrap">
                    <div class="run-line" @click="toggleRunDetail(ri)" title="点开看逐步账">
                      <input type="checkbox" class="cmp-chk" :data-testid="'rpa-cmp-chk-' + ri"
                             title="勾选两次运行做对比" :checked="cmpSel.has(ri)" @click.stop @change="toggleCmpSel(ri)" />
                      <span class="dim">{{ fmtRunTime(rr.started_at) }}</span>
                      <span class="badge" :class="rr.status">{{ RUN_STATUS_LABEL[rr.status || ''] || rr.status }}{{ rr.unverified ? `·${rr.unverified} 待核对` : '' }}{{ rr.verified ? `·${rr.verified} 已核对` : '' }}</span>
                      <span v-if="fmtDur(rr.started_at, rr.finished_at)" class="dim">{{ fmtDur(rr.started_at, rr.finished_at) }}</span>
                      <span v-if="rr.triggered_by" class="dim chain-tip" :data-testid="'rpa-runs-triggered-' + ri" :title="'由「' + rr.triggered_by + '」成功后自动触发'">⛓ 自动</span>
                      <span v-if="rr.step_count !== undefined" class="dim" :title="'总耗时 ' + fmtMs(rr.duration_ms) + (rr.model_calls !== undefined ? ' · 模型调用 ' + rr.model_calls + ' 步' : '')">{{ rr.step_count }} 步<template v-if="rr.vision_calls"> · 识图 {{ rr.vision_calls }} 次</template></span>
                      <span class="dim run-err">{{ (rr.error || '').slice(0, 60) }}</span>
                      <span v-if="lostFilesText(rr.files)" class="dim run-err">{{ lostFilesText(rr.files) }}</span>
                      <span v-for="fd in (rr.files || []).filter((x) => x.url)" :key="fd.url" class="run-file">
                        <a :href="fd.url" download class="file-link" @click.stop><span class="line-icon" aria-hidden="true" v-html="ICONS.download"></span>{{ fd.name || fd.type }}</a>
                      </span>
                      <button v-if="rr.status === 'waiting'" class="mini primary" :disabled="resuming.has(f.id)" @click.stop="resumeRun(f.id)">▶ 继续</button>
                      <button v-if="rr.status === 'failed'" class="mini" @click.stop="askAiAnalyze(f.name)" title="让 AI 分析这次失败" aria-label="让 AI 分析这次失败"><span class="ask-icon" aria-hidden="true" v-html="ICONS.search"></span></button>
                      <span class="caret" :class="{ open: runDetailIdx === ri }" aria-hidden="true"></span>
                    </div>
                    <div v-if="runDetailIdx === ri && runInputVars(rr)" class="run-vars">
                      <span v-for="(vv, kk) in runInputVars(rr)" :key="kk" class="var-chip">{{ kk }}={{ vv }}</span>
                    </div>
                    <div v-if="runDetailIdx === ri && (rr.steps || []).length" class="run-detail">
                      <div v-for="(st, sj) in (rr.steps as Array<{ kind?: string; status?: string; detail?: string; duration_ms?: number }>)" :key="sj" class="run-detail-line">
                        <span :class="'step-st ' + st.status">{{ STEP_STATUS_LABEL[st.status || ''] || st.status }}</span>
                        <span v-if="st.duration_ms !== undefined" class="dur-chip" data-testid="rpa-step-dur"
                              :title="'这一步真执行耗时（审批等待不算在内·老记录没有则不显示）'">{{ fmtMs(st.duration_ms) }}</span>
                        <span class="step-kind">{{ st.kind }}</span>
                        <span class="step-detail">{{ st.detail }}</span>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
                </div>
              </section>
            </template>
          </template>
</template>

<style scoped>
/* scoped-style-gate: allow green pending_check red same succeeded yellow — 状态、开关这类修饰类由数据拼进 :class，字面量不在本文件里 */
.err { margin: 0; color: var(--danger); font-size: var(--font-caption); overflow-wrap: anywhere; }
.dim { font-size: 12px; color: var(--fg-dim); }
.empty { padding: 60px 0; color: var(--fg-dim); font-size: var(--font-control); text-align: center; }
.empty .mini { margin-left: 8px; }
.btn { align-self: flex-start; min-height: 36px; padding: 7px 18px; border: 0; border-radius: var(--button-radius); background: var(--chip-bg); color: var(--fg); font-size: var(--font-control); font-weight: 500; cursor: pointer; }
.btn.primary { background: var(--primary-fill); color: #fff; }
.btn.primary:enabled:hover { background: var(--primary-hover); }
.btn:disabled { opacity: .5; cursor: default; }
.mini { min-height: 30px; padding: 4px 13px; border: 0; border-radius: var(--button-radius); background: var(--chip-bg); color: var(--fg); font-size: var(--font-caption); font-weight: 500; white-space: nowrap; cursor: pointer; }
.mini:enabled:hover { background: var(--chip-hover); }
.mini:disabled { opacity: .5; cursor: default; }
.mini.on, .mini.on:enabled:hover { background: color-mix(in srgb, var(--primary-fill) 14%, transparent); color: var(--action-ink); font-weight: 600; }
/* 每张卡都有“执行”，用浅蓝；实心蓝只留给工具栏和弹层里的那一个 */
.mini.primary, .mini.primary:enabled:hover { background: color-mix(in srgb, var(--primary-fill) 14%, transparent); color: var(--action-ink); }
.mini.danger { background: color-mix(in srgb, var(--danger) 9%, transparent); color: var(--danger); }
.mini.danger:enabled:hover { background: color-mix(in srgb, var(--danger) 11%, transparent); }
.in, .ta { min-width: 0; min-height: 34px; padding: 5px 11px; border: 1px solid var(--glass-border); border-radius: var(--control-radius); background-color: var(--input-bg); color: var(--fg); font-size: var(--font-control); line-height: 1.5; }
.in:focus-visible, .ta:focus-visible { outline: 2px solid transparent; border-color: color-mix(in srgb, var(--primary-fill) 70%, transparent); box-shadow: var(--focus-ring); }
.ta { resize: vertical; font-family: var(--ui-mono); font-size: 13px; }
.grow { flex: 1; min-width: 0; }
.import-row { display: flex; gap: 8px; align-items: center; }
.import-btn { display: inline-flex; align-items: center; }
/* 徽标：灰是没动静，蓝是进行中，绿是成功，黄要留意，红是失败 */
.badge, .quality { flex: none; padding: 1px 9px; border-radius: 999px; background: var(--chip-bg); color: var(--fg-dim); font-size: 12px; line-height: 1.6; }
.badge:is(.published, .succeeded), .quality.green { background: color-mix(in srgb, var(--ok) 11%, transparent); color: var(--ok); }
.badge:is(.testing, .running) { background: color-mix(in srgb, var(--primary-fill) 12%, transparent); color: var(--action-ink); }
.badge:is(.review, .waiting, .fragile), .quality.yellow { background: color-mix(in srgb, var(--warn) 10%, transparent); color: var(--warn); }
.badge:is(.failed, .danger), .quality.red { background: color-mix(in srgb, var(--danger) 9%, transparent); color: var(--danger); }
.badge.running { animation: pulse 1.4s ease-in-out infinite; }
@keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: .45; } }
/* —— 新建与模板 —— */
.create-box { display: flex; flex-direction: column; gap: 10px; margin-bottom: 16px; padding: 16px; border-radius: var(--ui-radius); background: var(--tile-bg); }
.create-box > strong { font-size: 15px; font-weight: 600; }
.tpl-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(300px, 100%), 1fr)); gap: 10px; }
.tpl-card { padding: 13px 15px; border-radius: 10px; background: var(--dialog-surface); cursor: pointer; }
.tpl-card:hover { background: color-mix(in srgb, var(--fg) 4%, var(--dialog-surface)); }
.tpl-name { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; margin-bottom: 4px; }
.tpl-name strong { font-weight: 600; }
.tpl-star, .tpl-vis, .tpl-del { margin-top: 10px; margin-right: 6px; }
.tpl-risk { padding: 10px 14px; border-radius: 10px; background: var(--chip-bg); color: var(--fg); font-size: var(--font-caption); line-height: 1.6; }
.tpl-steps-v > .dim { margin-bottom: 2px; }
.tpl-step-line { padding: 9px 0; }
.tpl-step-line + .tpl-step-line { border-top: 1px solid var(--line-soft); }
.tpl-step-main { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
.tpl-step-idx { flex: none; font-variant-numeric: tabular-nums; }
.tpl-step-label { flex: none; font-size: var(--font-caption); font-weight: 600; color: var(--fg); }
.tpl-step-desc { flex: 1 1 200px; line-height: 1.55; }
.tpl-adv { flex: none; padding: 2px 4px; border: 0; background: transparent; color: var(--action-ink); font-size: 12px; cursor: pointer; }
.tpl-step-kind { margin-top: 4px; padding-left: 22px; font-family: var(--ui-mono); overflow-wrap: anywhere; }
.var-row { display: flex; align-items: flex-start; gap: 10px; }
.var-label { flex: none; width: 220px; padding-top: 8px; }
.list-ta { width: 100%; resize: vertical; line-height: 1.6; }
.list-meta { margin-top: 3px; }
.list-issue { margin-top: 2px; font-size: 12px; line-height: 1.55; color: var(--warn); }
/* —— 筛选、通知、批量 —— */
.overview-bar { padding: 0 2px 10px; }
.flow-toolbar { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
.flow-toolbar input.in { flex: 0 1 260px; padding-inline: 15px; border-color: transparent; border-radius: var(--button-radius); background-color: var(--chip-bg); }
.flow-toolbar input.in:focus-visible { border-color: color-mix(in srgb, var(--primary-fill) 70%, transparent); background-color: var(--input-bg); }
.narrow2 { flex: none; width: 130px; }
.batch-bar { display: flex; align-items: center; gap: 8px 14px; flex-wrap: wrap; margin-bottom: 12px; padding: 10px 16px; border-radius: var(--ui-radius); background: var(--tile-bg); font-size: var(--font-caption); }
.batch-stopchk { display: inline-flex; align-items: center; gap: 6px; min-height: 30px; cursor: pointer; }
.batch-stopchk input, .batch-chk, .cmp-chk { flex: none; width: 16px; height: 16px; margin: 0; cursor: pointer; }
.batch-confirm { display: flex; flex-direction: column; gap: 10px; margin-bottom: 12px; padding: 14px 16px; border-radius: var(--ui-radius); background: var(--tile-bg); font-size: var(--font-caption); }
.bc-head { display: flex; flex-direction: column; gap: 2px; }
.bc-head strong { font-size: 15px; font-weight: 600; }
.bc-rows { max-height: 240px; overflow-y: auto; }
.bc-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-height: 40px; padding: 6px 0; }
.bc-row + .bc-row { border-top: 1px solid var(--line-soft); }
.bc-idx { min-width: 14px; text-align: right; font-variant-numeric: tabular-nums; }
.bc-name { font-weight: 500; overflow-wrap: anywhere; }
.bc-vars { flex: 1; min-width: 120px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.bc-actions { display: flex; justify-content: flex-end; gap: 8px; }
.bc-actions .mini.primary { background: var(--primary-fill); color: #fff; }
.bc-actions .mini.primary:hover { background: var(--primary-hover); }
.group-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 14px; }
.gchip { min-height: 30px; padding: 4px 13px; border: 0; border-radius: var(--button-radius); background: var(--chip-bg); color: var(--fg); font-size: var(--font-caption); cursor: pointer; }
.gchip:hover { background: var(--chip-hover); }
.gchip.on { background: color-mix(in srgb, var(--primary-fill) 14%, transparent); color: var(--action-ink); font-weight: 600; }
.gchip .dim { margin-left: 5px; }
.gchip.on .dim { color: inherit; }
.archived-box { display: flex; flex-direction: column; gap: 8px; margin-bottom: 12px; }
.archived-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 11px 16px; border-radius: var(--ui-radius); background: var(--tile-bg); }
.archived-row strong { font-weight: 500; overflow-wrap: anywhere; }
.archived-row .mini.primary { margin-left: auto; }
/* —— 还没有流程时的三步说明 —— */
.onboard { display: flex; flex-direction: column; gap: 14px; align-items: center; padding: clamp(16px, 8vh, 80px) 0; text-align: center; }
.empty-icon { font-size: 32px; color: var(--action-ink); }
.empty-title { margin-bottom: 8px; font-size: 17px; font-weight: 600; color: var(--fg); }
.onboard-steps { display: flex; flex-direction: column; gap: 18px; text-align: left; }
.onboard-step { display: flex; align-items: flex-start; gap: 12px; font-size: var(--font-control); line-height: 1.7; }
.onb-num { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; border-radius: 50%; background: color-mix(in srgb, var(--primary-fill) 14%, transparent); color: var(--action-ink); font-size: 12px; font-weight: 600; }
/* —— 流程卡 ——
   卡片上不能加 transform、filter 或 backdrop-filter：版本对比弹层就在卡片里，加了会被关在卡片范围内。 */
.flow-group { margin-bottom: 10px; }
.group-head { display: flex; align-items: center; gap: 8px; min-height: 36px; margin-bottom: 6px; padding: 4px 2px; font-size: var(--font-control); cursor: pointer; user-select: none; }
.group-head strong { font-weight: 600; }
/* 展开箭头：合着朝右，开着朝下 */
.caret { flex: none; display: inline-block; width: 7px; height: 7px; margin: 0 3px; border: solid var(--fg-dim); border-width: 1.5px 1.5px 0 0; transform: rotate(45deg); transition: transform .18s; }
.caret.open { transform: translateY(-2px) rotate(135deg); }
.tpl-adv .caret { width: 6px; height: 6px; margin: 0 2px 0 6px; border-color: currentColor; }
.ask-icon { display: grid; }
.ask-icon :deep(svg) { width: 15px; height: 15px; }
.flow-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(360px, 100%), 1fr)); gap: 12px; }
.flow-card { position: relative; min-width: 0; display: flex; flex-direction: column; gap: 10px; padding: 15px 16px; border-radius: var(--ui-radius); background: var(--tile-bg); }
.flow-card.hl { box-shadow: 0 0 0 2px var(--primary-fill), 0 0 0 6px color-mix(in srgb, var(--primary-fill) 26%, transparent); }
.flow-head { display: flex; align-items: center; gap: 6px 8px; flex-wrap: wrap; padding-right: 32px; }
.flow-head > strong { font-size: 15px; font-weight: 600; overflow-wrap: anywhere; }
.rename-in { width: 200px; font-weight: 600; }
.flow-steps { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; }
.step-tag, .var-chip, .vbadge, .dur-chip { padding: 1px 9px; border-radius: 999px; background: var(--chip-bg); color: var(--fg-dim); font-family: var(--ui-mono); font-size: 12px; line-height: 1.6; }
.step-tag { cursor: default; }
.chain-tip { overflow-wrap: anywhere; }
.flow-actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: auto; }
/* 更多按钮固定在卡片右上角，不和下面那排操作抢位置；菜单向左展开，不会伸出卡片外 */
.menu-wrap { position: absolute; top: 11px; right: 10px; }
.menu-wrap > .mini { min-width: 32px; min-height: 32px; padding: 0; border-radius: 50%; font-size: 16px; line-height: 1; }
.menu-wrap > .mini:not(.on, :hover) { background: transparent; color: var(--fg-dim); }
.card-menu { position: absolute; right: 0; top: calc(100% + 5px); z-index: 30; display: flex; flex-direction: column; width: 250px; padding: 5px; border-radius: var(--menu-radius); background: var(--material); -webkit-backdrop-filter: var(--material-blur); backdrop-filter: var(--material-blur); box-shadow: var(--menu-shadow); }
.cmenu-item { min-height: 30px; padding: 5px 11px; border: 0; border-radius: 7px; background: transparent; color: var(--fg); font-size: var(--font-caption); text-align: left; cursor: pointer; }
.cmenu-item:hover, .cmenu-item:focus-visible { background: var(--primary-fill); color: #fff; }
/* —— 版本历史与两版对比 —— */
.versions-box, .diff-box, .runs-box { padding-top: 10px; border-top: 1px solid var(--line-soft); }
.ver-cmp-tip { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; min-height: 30px; }
.version-line { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; min-height: 40px; padding: 5px 0; font-size: var(--font-caption); }
.version-line + .version-line { border-top: 1px solid var(--line-soft); }
.vbadge.cur { background: var(--primary-fill); color: #fff; }
.diff-box { display: flex; flex-direction: column; align-items: flex-start; gap: 5px; }
.diff-line { font-family: var(--ui-mono); font-size: 12px; overflow-wrap: anywhere; }
.diff-line.add { color: var(--ok); }
.diff-line.del { color: var(--danger); }
.diff-line.mod { color: var(--warn); }
.diff-line.same { color: var(--fg-dim); }
.runvars-overlay { position: fixed; inset: 0; z-index: 95; display: flex; align-items: center; justify-content: center; padding: 10px; background: var(--overlay-bg); }
.runvars-card { display: flex; flex-direction: column; gap: 10px; width: min(460px, 100%); padding: 20px; }
.runvars-card > strong { font-size: var(--ui-title); font-weight: 600; }
.runvars-card > .mini { align-self: flex-end; }
.runvars-card.verdiff-card { width: min(760px, 100%); }
.verdiff-sum { font-size: var(--font-caption); font-weight: 600; }
.verdiff-sum .dim { font-weight: 400; }
.verdiff-cols, .verdiff-row { display: grid; grid-template-columns: 64px 1fr 1fr; gap: 8px; font-size: 12px; }
.verdiff-cols { padding-inline: 10px; }
.verdiff-cols .dim:first-child { grid-column: 2; }
.verdiff-scroll { max-height: 46vh; overflow: auto; display: flex; flex-direction: column; gap: 3px; }
.verdiff-row { align-items: center; padding: 7px 10px; border-radius: 8px; }
.verdiff-row.same { color: var(--fg-dim); }
.verdiff-row.add { background: color-mix(in srgb, var(--ok) 9%, transparent); }
.verdiff-row.del { background: color-mix(in srgb, var(--danger) 8%, transparent); }
.verdiff-row.mod { background: color-mix(in srgb, var(--warn) 9%, transparent); }
.verdiff-badge { font-weight: 600; }
.verdiff-row.add .verdiff-badge { color: var(--ok); }
.verdiff-row.del .verdiff-badge { color: var(--danger); }
.verdiff-row.mod .verdiff-badge { color: var(--warn); }
.verdiff-fields { grid-column: 2 / 4; display: flex; flex-direction: column; gap: 3px; }
.verdiff-field { display: grid; grid-template-columns: 52px 1fr 16px 1fr; gap: 6px; align-items: start; }
.fd-a, .fd-b { font-family: var(--ui-mono); white-space: pre-wrap; word-break: break-all; }
.fd-a, .fd-arrow { color: var(--fg-dim); }
.fd-b { color: var(--warn); }
/* —— 运行历史 —— */
.run-summary { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding-bottom: 6px; }
.run-summary .verify-all { color: var(--ok); }
.run-summary .verify-reset { color: var(--warn); }
.run-line-wrap + .run-line-wrap { border-top: 1px solid var(--line-soft); }
.run-line { display: flex; align-items: center; gap: 5px 8px; flex-wrap: wrap; min-height: 40px; padding: 6px 0; font-size: 12px; cursor: pointer; }
/* 折行时，分析按钮和展开箭头仍停在最右 */
.run-line > .mini, .run-line > :not(.mini) + .caret { margin-left: auto; }
.run-err:empty { display: none; }
.run-err { flex: 1; min-width: 120px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.file-link { color: var(--action-ink); font-size: 12px; text-decoration: none; overflow-wrap: anywhere; }
.line-icon { flex: none; display: inline-block; vertical-align: -2px; margin-right: 4px; }
.line-icon :deep(svg) { display: block; width: 14px; height: 14px; }
.run-vars { display: flex; flex-wrap: wrap; gap: 5px; margin: 2px 0 6px; }
.var-chip { overflow-wrap: anywhere; }
.run-detail { display: flex; flex-direction: column; gap: 4px; margin: 0 0 8px; padding: 9px 12px; border-radius: 8px; background: color-mix(in srgb, var(--fg) 3%, transparent); }
.run-detail-line { display: flex; gap: 8px; align-items: baseline; font-size: 12px; line-height: 1.55; }
.dur-chip { flex: none; padding-inline: 7px; }
.step-st { flex: none; }
.step-st:is(.succeeded, .verified) { color: var(--ok); }
.step-st.failed { color: var(--danger); }
.step-st.pending_check { color: var(--warn); }
.step-kind { flex: none; color: var(--fg-dim); font-family: var(--ui-mono); white-space: nowrap; }
.step-detail { flex: 1; min-width: 0; color: var(--fg-dim); overflow-wrap: anywhere; white-space: pre-wrap; }
@media (hover: none), (max-width: 700px) {
  .mini, .btn, .in, .gchip, .cmenu-item, .tpl-adv, .batch-stopchk { min-height: 40px; }
  .menu-wrap { top: 6px; right: 6px; }
  .menu-wrap > .mini { min-width: 40px; min-height: 40px; }
}
@media (hover: none) {
  .cmenu-item { min-height: 44px; }
  .in, .ta { font-size: max(16px, var(--font-control)); } /* 小于 16px 时，手机浏览器点一下会放大整页 */
}
@media (max-width: 640px) {
  .tpl-step-label { flex: 1; }
  .tpl-step-desc { order: 1; flex-basis: 100%; padding-left: 20px; }
  .flow-toolbar input.in { flex: 1 1 100%; }
  .var-row { flex-wrap: wrap; gap: 4px; }
  .var-label { width: 100%; padding-top: 0; }
  .var-row > .grow { flex-basis: 100%; }
  .run-detail-line { flex-wrap: wrap; gap: 2px 8px; }
  .run-detail-line .step-detail { flex-basis: 100%; }
}
</style>
