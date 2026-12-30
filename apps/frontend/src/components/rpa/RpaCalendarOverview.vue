<script setup lang="ts">
// C21 RpaPanel 拆分（2026-09-22）：本文件的模板与样式从 RpaPanel.vue 逐行搬来，状态 / 函数全在父级，经 RPA_CALENDAR_OVERVIEW_CTX 注入。
import { computed, inject } from 'vue';
import { uiLocale } from '../../i18n/ui';
import { RPA_CALENDAR_OVERVIEW_CTX } from './ctx';
import { AUDIT_ACTION_LABEL } from '../../utils/rpaOptions';
import { UNGROUPED, groupColor } from '../../utils/rpaformat';
import { fmtMs, fmtRunTime, todayStr } from '../../utils/rpaRunFmt';
import { fragileStepCount } from '../../utils/rpaHealth';

const {
  activeTab, auditCopied, auditEntries, calCells, calCursor, calDays, calErr, calLoading, calPickDay, calShift,
  calToday, chainLines, copyAudit, genWeekly, groupOf, isAdminUser, jumpToFlow, ovErr, ovLoading, ovProgress,
  ovToday, ovTop, ovTrend, ovTrendMax, sendWeekly, tplHeat, weeklyBusy, weeklySendNote, weeklyText
} = inject(RPA_CALENDAR_OVERVIEW_CTX)!;
// 展示当地月份名称，同时保留周一起始的网格与原有任务日期键。
const monthLabel = computed(() => new Intl.DateTimeFormat(uiLocale.value, { year: 'numeric', month: 'long' }).format(calCursor.value));
const weekdays = computed(() => uiLocale.value === 'en'
  ? ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
  : ['一', '二', '三', '四', '五', '六', '日']);
</script>

<template>
        <!-- 日历（只读预览·2026-08-18）：定时任务子系统里「定时跑流程」的任务按月排开，改期去定时任务面板 -->
        <section v-if="activeTab === 'calendar'" class="calendar-view" data-testid="rpa-calendar">
          <div class="cal-head">
            <button class="mini step" title="上个月" aria-label="上个月" @click="calShift(-1)"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m14.5 6-6 6 6 6"/></svg></button>
            <strong>{{ monthLabel }}</strong>
            <button class="mini step" title="下个月" aria-label="下个月" @click="calShift(1)"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9.5 6 6 6-6 6"/></svg></button>
            <button class="mini" @click="calToday">回到本月</button>
            <span class="dim">只读预览——改期/暂停请到「定时任务」面板改</span>
          </div>
          <div v-if="calErr" class="err">{{ calErr }}</div>
          <div v-else-if="calLoading" class="empty">读取定时安排…</div>
          <template v-else>
            <div class="cal-grid">
              <div v-for="w in weekdays" :key="'wd' + w" class="cal-wd">{{ w }}</div>
              <div v-for="(c, ci) in calCells()" :key="'c' + ci" class="cal-cell"
                   :class="{ out: !c, today: !!c && c.date === todayStr(), has: !!c && c.count > 0, picked: !!c && c.date === calPickDay }"
                   :data-date="c?.date || ''" role="button" tabindex="0"
                   @click="c && c.count && (calPickDay = c.date)" @keydown.enter="c && c.count && (calPickDay = c.date)">
                <template v-if="c">
                  <span class="cal-daynum">{{ c.day }}</span>
                  <span v-if="c.count" class="cal-dot" :title="`当天 ${c.count} 次定时执行`">{{ c.count }}</span>
                </template>
              </div>
            </div>
            <div v-if="calPickDay && (calDays[calPickDay] || []).length" class="cal-detail" data-testid="rpa-cal-detail">
              <strong>{{ calPickDay }} 要跑：</strong>
              <div v-for="(it, ii) in calDays[calPickDay]" :key="ii" class="cal-item">
                <span class="cal-time">{{ it.time }}</span>
                <span class="cal-flowname">{{ it.flowName || it.name }}</span>
                <button v-if="it.flowId" class="mini" @click="jumpToFlow(it.flowId)">去看流程</button>
              </div>
            </div>
            <div v-else class="dim cal-tip">点带数字的日期，看那天要跑哪些流程、各几点跑。</div>
          </template>
        </section>

        <!-- 概览（仪表盘·2026-08-18）：今日运行一览 + 近 14 天趋势 + 最常跑的 5 个流程，全从既有运行账聚合 -->
        <section v-else class="ov-view" data-testid="rpa-overview">
          <div v-if="ovLoading" class="dim">正在汇总运行账（{{ ovProgress.done }}/{{ ovProgress.total }} 个有账流程）…</div>
          <div v-else-if="ovErr" class="err">{{ ovErr }}</div>
          <template v-else>
            <div class="ov-cards">
              <div class="ov-card"><span class="ov-num" data-testid="rpa-ov-count">{{ ovToday.count }}</span><span class="ov-label">今日运行次数</span></div>
              <div class="ov-card"><span class="ov-num" data-testid="rpa-ov-rate">{{ ovToday.count ? Math.round((ovToday.ok / ovToday.count) * 100) + '%' : '—' }}</span><span class="ov-label">今日成功率（成 {{ ovToday.ok }} / {{ ovToday.count }}）</span></div>
              <div class="ov-card"><span class="ov-num" data-testid="rpa-ov-dur">{{ ovToday.totalMs ? fmtMs(ovToday.totalMs) : '—' }}</span><span class="ov-label">今日总耗时</span></div>
              <div class="ov-card"><span class="ov-num" data-testid="rpa-ov-vision">{{ ovToday.vision || '—' }}</span><span class="ov-label">今日识图调用次数</span></div>
            </div>
            <!-- 链路图（2026-08-18）：设了链式触发的流程画成 A → B → C 横向线；没链式流程整块不显示 -->
            <div v-if="chainLines().length" class="ov-chain" data-testid="rpa-ov-chain">
              <div class="ov-section-title">链路图（⛓ 成功后自动串着跑）</div>
              <div class="dim chain-legend">每条线是一串「成功后自动跑」：左边跑成功，右边自动接棒。虚线红字「断链」＝目标流程已被删；点节点跳到流程卡。</div>
              <div v-for="line in chainLines()" :key="line.id" class="chain-line" :data-testid="'rpa-chain-line-' + line.id">
                <template v-for="(n, ni) in line.nodes" :key="(n.flow?.id || 'broken') + '_' + ni">
                  <span v-if="ni" class="chain-arrow" :class="{ broken: n.broken }" aria-hidden="true"></span>
                  <button v-if="n.flow" class="chain-node" :data-testid="'rpa-chain-node-' + n.flow.name"
                          :title="'流程「' + n.flow.name + '」· 分组：' + (groupOf(n.flow) === UNGROUPED ? '未分组' : groupOf(n.flow)) + ' · 点我跳到流程卡'"
                          @click="jumpToFlow(n.flow.id)">
                    <span class="chain-dot" :style="{ background: groupColor(groupOf(n.flow)) }"></span>
                    <span class="chain-name">{{ n.flow.name }}</span>
                    <span v-if="fragileStepCount(n.flow) > 0" class="chain-frag"
                          :title="fragileStepCount(n.flow) + ' 处步骤只剩绝对坐标定位——换分辨率/布局变了就点不准'">碎{{ fragileStepCount(n.flow) }}</span>
                  </button>
                  <span v-else class="chain-node chain-broken" data-testid="rpa-chain-broken"
                        title="链式目标流程已被删除——到源流程的 ⋯ 菜单里重设或取消链式触发">
                    <span class="chain-broken-tag">断链</span><span class="dim">目标已删</span>
                  </span>
                </template>
              </div>
            </div>
            <!-- 操作记录（2026-08-18·团队审计·仅管理员可见）：谁改了/跑了/删了什么·最近 30 条·一键复制 -->
            <!-- 模板热度（2026-08-18）：从「从模板创建」的真实审计记录算——没人用过就整块不显示，绝不编造 -->
            <div v-if="tplHeat.length" class="ov-heat" data-testid="rpa-ov-tplheat">
              <div class="ov-section-title">模板热度<span class="dim">（从真实「从模板创建」记录算·TOP {{ tplHeat.length }}）</span></div>
              <div class="ov-rows">
                <div v-for="(t, ti) in tplHeat" :key="t.name" class="heat-row" :data-testid="'rpa-tplheat-' + ti">
                  <span class="dim">{{ ti + 1 }}</span>
                  <strong>{{ t.name }}</strong>
                  <span v-if="t.kind === 'custom'" class="badge draft" title="从团队流程存成的模板">团队</span>
                  <span v-else-if="t.kind === 'builtin'" class="badge">内置</span>
                  <span v-else class="dim" title="模板已删（创建出的流程不受影响）">已删</span>
                  <span class="dim heat-count">用了 {{ t.count }} 次</span>
                </div>
              </div>
            </div>
            <div v-if="isAdminUser" class="ov-audit" data-testid="rpa-ov-audit">
              <div class="ov-section-title">操作记录<span class="dim">（最近 {{ Math.min(30, auditEntries.length) }} 条·谁改了/跑了/删了什么）</span>
                <button class="mini" data-testid="rpa-audit-copy" :disabled="!auditEntries.length" @click="copyAudit">{{ auditCopied ? '已复制 ✓' : '复制' }}</button>
              </div>
              <div v-if="!auditEntries.length" class="dim">还没有留痕——创建/更新/运行/删除/归档等操作都会记到这里（凭据绝不记明文）。</div>
              <div v-else class="audit-list">
                <div v-for="(e, ei) in auditEntries" :key="ei" class="audit-line" :data-testid="'rpa-audit-line-' + ei">
                  <span class="dim">{{ fmtRunTime(e.at) }}</span>
                  <strong>{{ e.user }}</strong>
                  <span class="badge">{{ AUDIT_ACTION_LABEL[e.action] || e.action }}</span>
                  <span>「{{ e.flow }}」</span>
                  <span class="dim">{{ e.summary }}</span>
                </div>
              </div>
            </div>
            <!-- 每周简报（2026-08-18）：一键生成上周运行汇总（确定性真计量）；发送走「通知」同一条渠道 -->
            <div class="ov-weekly" data-testid="rpa-ov-weekly">
              <div class="ov-section-title">每周简报</div>
              <div class="dim">一键汇总上周（周一到周日）的运行：次数 · 成功率 · 最常跑 · 失败最多+原因 · 识图次数。点「发到通知渠道」走顶栏「通知」里选好的渠道。</div>
              <div class="import-row">
                <button class="mini primary" data-testid="rpa-weekly-gen" :disabled="weeklyBusy" @click="genWeekly">{{ weeklyBusy ? '统计中…' : '生成上周简报' }}</button>
                <button v-if="weeklyText" class="mini" data-testid="rpa-weekly-send" :disabled="weeklyBusy" @click="sendWeekly">发到通知渠道</button>
                <span v-if="weeklySendNote" class="dim" data-testid="rpa-weekly-send-note">{{ weeklySendNote }}</span>
              </div>
              <div v-if="weeklyText" class="weekly-text" data-testid="rpa-weekly-text">{{ weeklyText }}</div>
            </div>
            <div>
              <div class="ov-section-title">近 14 天运行趋势</div>
              <div class="ov-trend" data-testid="rpa-ov-trend" aria-label="近 14 天运行趋势，红色表示失败">
                <div v-for="d in ovTrend" :key="d.date" class="ov-bar-col" :data-date="d.date" :data-total="d.total" :data-fail="d.fail" :title="`${d.date}：${d.total} 次${d.fail ? ` · 失败 ${d.fail}` : ''}`">
                  <div v-if="d.total > d.fail" class="ov-bar" :style="{ height: ((d.total - d.fail) / ovTrendMax() * 80) + 'px' }"></div>
                  <div v-if="d.fail" class="ov-bar ov-bar-fail" :style="{ height: (d.fail / ovTrendMax() * 80) + 'px' }"></div>
                  <span class="ov-bar-day">{{ d.label }}</span>
                </div>
              </div>
            </div>
            <div>
              <div class="ov-section-title">最常跑的 5 个流程</div>
              <div v-if="!ovTop.length" class="dim">暂时没有运行记录。</div>
              <div v-else class="ov-top" data-testid="rpa-ov-top">
                <div v-for="(t, ti) in ovTop" :key="t.name" class="ov-top-line">
                  <span class="ov-top-rank">{{ ti + 1 }}</span>
                  <span>{{ t.name }}</span>
                  <span class="badge" :class="t.lastOk === null ? '' : (t.lastOk ? 'succeeded' : 'failed')">{{ t.lastOk === null ? '—' : (t.lastOk ? '最近成功' : '最近失败') }}</span>
                  <span class="ov-top-count">{{ t.count }} 次</span>
                </div>
              </div>
            </div>
          </template>
        </section>
</template>

<style scoped>
.err { margin: 0; color: var(--danger); font-size: var(--font-caption); }
.empty { padding: 60px 0; color: var(--fg-dim); font-size: var(--font-control); text-align: center; }
.dim { font-size: var(--font-caption); color: var(--fg-dim); }
.mini { min-height: 30px; padding: 4px 13px; border: 0; border-radius: var(--button-radius); background: var(--chip-bg); color: var(--fg); font-size: var(--font-caption); font-weight: 500; white-space: nowrap; cursor: pointer; }
.mini:enabled:hover { background: var(--chip-hover); }
.mini:disabled { opacity: .5; cursor: default; }
/* 工具栏里已经有一个实心蓝按钮，这里用浅蓝 */
.mini.primary, .mini.primary:enabled:hover { background: color-mix(in srgb, var(--primary-fill) 14%, transparent); color: var(--action-ink); }
.badge { flex: none; padding: 1px 9px; border-radius: 999px; background: var(--chip-bg); color: var(--fg-dim); font-size: 12px; line-height: 1.6; white-space: nowrap; }
.badge.failed { background: color-mix(in srgb, var(--danger) 9%, transparent); color: var(--danger); }
.badge.succeeded { background: color-mix(in srgb, var(--ok) 11%, transparent); color: var(--ok); }
.import-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 10px; }
/* —— 日历 —— */
.calendar-view { min-width: 0; display: flex; flex-direction: column; gap: 14px; }
.cal-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.cal-head .step { display: grid; place-items: center; min-width: 30px; padding: 0; border-radius: 50%; }
.cal-head .step svg { width: 15px; height: 15px; }
.cal-head strong { min-width: 7em; font-size: 17px; font-weight: 600; text-align: center; font-variant-numeric: tabular-nums; }
.cal-grid { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 6px; }
.cal-wd { padding: 2px 0; text-align: center; font-size: 12px; color: var(--fg-dim); }
.cal-cell { display: flex; flex-direction: column; align-items: flex-start; gap: 6px; min-height: 68px; padding: 7px 8px; border-radius: 10px; background: var(--tile-bg); }
.cal-cell.out { visibility: hidden; }
.cal-cell.has { cursor: pointer; }
.cal-cell.has:hover { background: color-mix(in srgb, var(--fg) 5%, var(--tile-bg)); }
.cal-cell.picked { box-shadow: inset 0 0 0 2px var(--primary-fill); }
.cal-daynum { display: grid; place-items: center; min-width: 24px; height: 24px; font-size: 13px; font-weight: 500; font-variant-numeric: tabular-nums; }
.cal-cell.today .cal-daynum { border-radius: 50%; background: var(--primary-fill); color: #fff; font-weight: 600; }
.cal-dot { padding: 1px 9px; border-radius: 999px; background: color-mix(in srgb, var(--primary-fill) 14%, transparent); color: var(--action-ink); font-size: 12px; font-weight: 600; font-variant-numeric: tabular-nums; }
.cal-detail { padding: 14px 16px 6px; border-radius: var(--ui-radius); background: var(--tile-bg); }
.cal-detail > strong { display: block; margin-bottom: 4px; font-weight: 600; }
.cal-item { display: flex; align-items: center; gap: 12px; min-height: 44px; padding: 6px 0; font-size: var(--font-control); }
.cal-item + .cal-item { border-top: 1px solid var(--line-soft); }
.cal-time { color: var(--fg-dim); font-variant-numeric: tabular-nums; }
.cal-flowname { flex: 1; min-width: 0; overflow-wrap: anywhere; }
/* —— 概览 —— */
.ov-view { display: flex; flex-direction: column; gap: 24px; }
.ov-cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(136px, 1fr)); gap: 10px; }
.ov-card { display: flex; flex-direction: column; gap: 3px; padding: 14px 16px; border-radius: var(--ui-radius); background: var(--tile-bg); }
.ov-num { font-size: 22px; font-weight: 600; line-height: 30px; font-variant-numeric: tabular-nums; }
.ov-label { font-size: var(--font-caption); color: var(--fg-dim); }
.ov-section-title { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; margin-bottom: 10px; font-size: 15px; font-weight: 600; color: var(--fg); }
.ov-section-title .dim { font-weight: 400; }
.ov-section-title .mini { margin-left: auto; }
/* 模板热度、操作记录、最常跑的流程：一张卡片里一行一条 */
.ov-rows, .ov-top, .audit-list { padding: 0 16px; border-radius: var(--ui-radius); background: var(--tile-bg); }
.heat-row, .ov-top-line, .audit-line { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; min-height: 42px; padding: 7px 0; font-size: var(--font-caption); }
.heat-row + .heat-row, .ov-top-line + .ov-top-line, .audit-line + .audit-line { border-top: 1px solid var(--line-soft); }
.heat-row strong, .audit-line strong { font-weight: 500; }
.heat-count, .ov-top-count { margin-left: auto; color: var(--fg-dim); font-variant-numeric: tabular-nums; }
.ov-top-rank { width: 18px; color: var(--fg-dim); font-variant-numeric: tabular-nums; }
.audit-list { max-height: 300px; overflow: auto; }
.weekly-text { margin-top: 10px; padding: 12px 16px; border-radius: var(--ui-radius); background: var(--tile-bg); font-size: var(--font-caption); line-height: 1.7; }
.ov-trend { display: flex; align-items: flex-end; gap: 6px; height: 144px; padding: 14px 14px 10px; border-radius: var(--ui-radius); background: var(--tile-bg); }
.ov-bar-col { flex: 1; min-width: 0; display: flex; flex-direction: column; justify-content: flex-end; align-items: center; gap: 3px; height: 100%; }
.ov-bar-col:not(:has(.ov-bar))::before { content: ""; width: 60%; height: 2px; background: var(--line-soft); }
.ov-bar { width: 60%; max-width: 28px; min-height: 2px; border-radius: 4px 4px 0 0; background: var(--primary-fill); }
.ov-bar-fail { background: var(--danger); }
.ov-bar-day { font-size: 12px; color: var(--fg-dim); white-space: nowrap; font-variant-numeric: tabular-nums; }
/* —— 链路图：A → B → C，断链处用虚线 —— */
.ov-chain { display: flex; flex-direction: column; gap: 8px; }
.ov-chain .ov-section-title { margin-bottom: 0; }
.chain-legend { line-height: 1.6; }
.chain-line { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 11px 14px; border-radius: var(--ui-radius); background: var(--tile-bg); }
.chain-node { display: inline-flex; align-items: center; gap: 7px; min-width: 0; max-width: 100%; min-height: 32px; padding: 5px 13px; border: 0; border-radius: var(--button-radius); background: var(--chip-bg); color: var(--fg); font-size: var(--font-caption); cursor: pointer; }
button.chain-node:hover { background: var(--chip-hover); }
.chain-dot { flex: none; width: 9px; height: 9px; border-radius: 50%; }
.chain-name { flex: 1; min-width: 0; font-weight: 500; overflow-wrap: anywhere; text-align: left; }
.chain-frag { color: var(--warn); font-size: 12px; white-space: nowrap; }
.chain-arrow { --line: color-mix(in srgb, var(--fg) 38%, transparent); flex: none; position: relative; width: 26px; height: 0; border-top: 2px solid var(--line); }
.chain-arrow::after { content: ''; position: absolute; right: -2px; top: -5px; width: 0; height: 0; border-left: 7px solid var(--line); border-top: 4px solid transparent; border-bottom: 4px solid transparent; }
.chain-arrow.broken { --line: var(--danger); border-top-style: dashed; }
.chain-node.chain-broken { background: color-mix(in srgb, var(--danger) 9%, transparent); cursor: default; }
.chain-broken-tag { color: var(--danger); font-weight: 600; white-space: nowrap; }
@media (hover: none), (max-width: 700px) {
  .mini, .chain-node { min-height: 40px; }
  .cal-head .step { min-width: 40px; }
}
@media (max-width: 710px) {
  .ov-trend { height: 160px; gap: 2px; padding-inline: 8px; }
  .ov-bar-day { writing-mode: vertical-rl; transform: rotate(180deg); height: 38px; }
  .cal-grid { gap: 3px; }
  .cal-cell { padding: 5px 3px; min-height: 48px; gap: 3px; align-items: center; }
  .cal-dot { padding-inline: 7px; }
}
</style>
