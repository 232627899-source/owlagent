<script setup lang="ts">
// C21 RpaPanel 拆分（2026-09-22）：本文件的模板与样式从 RpaPanel.vue 逐行搬来，状态 / 函数全在父级，经 RPA_OVERLAYS_CTX 注入。
import { inject } from 'vue';
import { RPA_OVERLAYS_CTX } from './ctx';
import { PACING_OPTIONS, STEP_STATUS_LABEL, schedulePresets } from '../../utils/rpaOptions';
import { cmpDur } from '../../utils/rpaRunFmt';
import { onEnter } from '../../utils/panelStack';
import { clickVerb, recCmpBadgeText, recIcon, recSecretTag, recTargetText, recTargetWindow } from '../../utils/rpaRecView';
import { ICONS } from '../../utils/icons';

const {
  aiRecognizeAll, aiRecognizeEvent, chainBusy, chainErr, chainFlow, chainTargetName, cmpDiffNote, cmpOpen, cmpRows,
  cmpSummaryLine, compareWithLast, confirmConvert, confirmImport, copyDryReport, copyHealthReport, discardRecording,
  deskBusy, deskCard, deskRecheck, deskRequest, dropPreviewEvent, dryCopied, dryErr, dryReport, dryRunOpen, existingGroups, flows, genManualFromPreview,
  healthCopied, healthData, healthOpen, importBusy, importCredVars, importData, importErr, importOpen, isAdminUser,
  kindLabelOf, manualBusy, moveGroupErr, moveGroupFlow, moveGroupText, pacingBusy, pacingFlow, precheckCard,
  precheckGo, recAiAll, recAiBusy, recCmp, recCmpBase, recName, recNote, recPreview, recShotBig, runVars, runVarsFlow,
  saveAsTemplate, saveTplAdminOnly, saveTplBusy, saveTplFlow, scheduleFlow, scheduleText, scheduleVars, setChain,
  setPacing, submitMoveGroup, submitRunVars, submitSchedule
} = inject(RPA_OVERLAYS_CTX)!;
</script>

<template>
      <!-- 导入流程预览（选文件后先看清步骤再决定·必过引擎 DSL 校验才落库） -->
      <div v-if="importOpen" class="runvars-overlay" @click.self="importOpen = false">
        <div class="runvars-card" data-testid="rpa-import-preview">
          <strong>导入流程</strong>
          <div v-if="importErr" class="err">{{ importErr }}</div>
          <template v-if="importData">
            <div class="dim">名字：{{ importData.name }} · {{ (importData.steps as unknown[]).length }} 步</div>
            <div class="tpl-steps dim" title="导入后可在编排器里微调">
              步骤预览：<span v-for="(ss, si) in (importData.steps as Array<{ kind?: string; params?: { tool?: string } }>)" :key="si" class="step-tag" :title="'内部类型：' + ss.kind">{{ si + 1 }}. {{ kindLabelOf(String(ss.kind || ''), ss.params?.tool).label }}</span>
            </div>
            <div v-if="importCredVars().length" class="dim">
              含凭据变量：{{ importCredVars().join('、') }}（默认值不随分享文件导出，导入后请重新填写）
            </div>
            <p class="dim">导入会先过引擎严格校验，不过会给出中文原因、绝不硬塞；名字冲突自动加「（导入）」后缀。</p>
            <div class="import-actions">
              <button class="mini" @click="importOpen = false">取消</button>
              <button class="mini primary" :disabled="importBusy" @click="confirmImport">{{ importBusy ? '导入中…' : '导入成新草稿' }}</button>
            </div>
          </template>
          <button v-else class="mini" @click="importOpen = false">关闭</button>
        </div>
      </div>

      <!-- 流程健康体检报告（2026-08-18）：批量扫全部流程·纯前端计算·一键复制文本 -->
      <div v-if="healthOpen" class="runvars-overlay" @click.self="healthOpen = false">
        <div class="runvars-card health-card" data-testid="rpa-health-report">
          <strong>流程健康体检</strong>
          <div v-if="healthData" class="health-total" data-testid="rpa-health-total">
            {{ healthData.total.flows }} 个流程 · {{ healthData.total.fragile }} 处易碎 · {{ healthData.total.high }} 处高危
          </div>
          <div v-if="healthData" class="dim health-advice" data-testid="rpa-health-advice">{{ healthData.advice }}</div>
          <div v-if="healthData" class="health-lines">
            <div v-for="(l, li) in healthData.lines" :key="li" class="health-line" :data-testid="'rpa-health-line-' + li">
              <strong class="health-name">{{ l.name }}</strong>
              <span class="dim">{{ l.stepCount }} 步</span>
              <span v-if="l.fragile" class="badge fragile">⚠ 易碎定位 {{ l.fragile }}</span>
              <span v-if="l.highRisk" class="badge error">高危 {{ l.highRisk }}</span>
              <span v-if="l.absPct > 0" class="dim">绝对坐标占 {{ l.absPct }}%</span>
              <span v-if="l.unusedVars.length" class="dim">未使用变量：{{ l.unusedVars.join('、') }}</span>
              <span v-if="l.undeclaredRefs.length" class="dim warn-text">引用了未声明变量：{{ l.undeclaredRefs.join('、') }}</span>
              <span v-if="!l.fragile && !l.highRisk && !l.unusedVars.length && !l.undeclaredRefs.length && l.absPct === 0" class="dim">无风险项</span>
            </div>
          </div>
          <div class="import-actions">
            <button class="mini" @click="healthOpen = false">关闭</button>
            <button class="mini primary" data-testid="rpa-health-copy" @click="copyHealthReport">{{ healthCopied ? '已复制✓' : '复制报告文本' }}</button>
          </div>
        </div>
      </div>

      <!-- 干跑报告（2026-08-18）：按执行顺序推演·绝不真执行——与「校验」的区别在弹层里讲清 -->
      <div v-if="dryRunOpen" class="runvars-overlay" @click.self="dryRunOpen = false">
        <div class="runvars-card wide dry-card" data-testid="rpa-dry-report">
          <strong>干跑报告：{{ dryReport?.flow_name || '未命名流程' }}</strong>
          <div class="dry-total" data-testid="rpa-dry-total">{{ dryReport?.total || 0 }} 步 · {{ dryReport?.issues || 0 }} 处问题</div>
          <div class="dim dry-explain">
            干跑＝按执行顺序把流程演一遍（含 $&#123;变量&#125; 替换成值、循环展开、子流程内联、高危步骤点名），
            <strong>不真执行任何动作、不联网、零副作用</strong>——参数对不对、变量缺不缺，跑之前先看见。
            与「校验」的区别：校验只静态查结构，干跑按执行顺序推演。
          </div>
          <div v-if="dryErr" class="err">{{ dryErr }}</div>
          <div class="dry-list">
            <div v-for="(s, si) in dryReport?.steps || []" :key="si" class="dry-line"
                 :class="{ problem: s.status === 'problem' }" :data-testid="'rpa-dry-line-' + si">
              <span class="dry-mark" :class="s.status">{{ s.status === 'problem' ? '✗ 干跑发现问题' : '✓ 干跑通过' }}</span>
              <span class="dry-idx">{{ s.index + 1 }}.</span>
              <span class="step-kind">{{ s.kind }}</span>
              <span v-if="s.params_brief" class="dim dry-brief">{{ s.params_brief }}</span>
              <span v-if="s.notes.length" class="dry-notes">{{ s.notes.join('；') }}</span>
            </div>
          </div>
          <div class="import-actions">
            <button class="mini" @click="dryRunOpen = false">关闭</button>
            <button class="mini primary" data-testid="rpa-dry-copy" @click="copyDryReport">{{ dryCopied ? '已复制✓' : '复制报告文本' }}</button>
          </div>
        </div>
      </div>

      <!-- 运行结果对比（2026-08-18·纯前端读两份既有运行账）：并排逐步骤状态·差异行高亮 -->
      <div v-if="cmpOpen" class="runvars-overlay" @click.self="cmpOpen = false">
        <div class="runvars-card wide cmp-card" data-testid="rpa-cmp-report">
          <strong>两次运行对比</strong>
          <div class="dim" data-testid="rpa-cmp-summary">{{ cmpSummaryLine() }}</div>
          <div class="cmp-note" data-testid="rpa-cmp-note">{{ cmpDiffNote() }}</div>
          <div class="cmp-table">
            <div class="cmp-row cmp-head-row">
              <span class="cmp-cell">步骤</span><span class="cmp-cell">前一次</span><span class="cmp-cell">这一次</span>
            </div>
            <div v-for="row in cmpRows()" :key="row.i" class="cmp-row"
                 :class="{ diff: row.diff, worse: row.worse, slower: row.slower }" :data-testid="'rpa-cmp-row-' + row.i">
              <span class="cmp-cell cmp-kind">{{ row.i + 1 }}. {{ row.b?.kind || row.a?.kind || '?' }}</span>
              <span class="cmp-cell" :class="'step-st ' + (row.a?.status || '')">
                {{ STEP_STATUS_LABEL[row.a?.status || ''] || '（无此步）' }}<i class="cmp-dur">{{ cmpDur(row.a) }}</i>
              </span>
              <span class="cmp-cell" :class="'step-st ' + (row.b?.status || '')">
                {{ STEP_STATUS_LABEL[row.b?.status || ''] || '（无此步）' }}<i class="cmp-dur">{{ cmpDur(row.b) }}</i>
              </span>
            </div>
          </div>
          <div class="import-actions">
            <button class="mini" @click="cmpOpen = false">关闭</button>
          </div>
        </div>
      </div>

      <!-- 移动到分组（2026-08-18）：选既有组或直接键入新组名；留空＝移回未分组 -->
      <div v-if="moveGroupFlow" class="runvars-overlay" @click.self="moveGroupFlow = null">
        <div class="runvars-card" data-testid="rpa-move-group">
          <strong>移动「{{ moveGroupFlow.name }}」到分组</strong>
          <div v-if="existingGroups().length" class="import-row">
            <button v-for="g in existingGroups()" :key="g" class="chip" :class="{ on: moveGroupText === g }"
                    :data-testid="'mg-chip-' + g" @click="moveGroupText = g">{{ g }}</button>
          </div>
          <input v-model="moveGroupText" type="text" class="in" placeholder="输入新分组名（留空＝移回未分组）"
                 data-testid="rpa-move-group-input" @keydown.enter="onEnter($event, submitMoveGroup)" />
          <p v-if="moveGroupErr" class="err">{{ moveGroupErr }}</p>
          <p class="dim">一个流程只属一个组；列表按组折叠展示，顶栏可按组筛选。</p>
          <div class="import-actions">
            <button class="mini" @click="moveGroupFlow = null">取消</button>
            <button class="mini primary" data-testid="rpa-move-group-ok" @click="submitMoveGroup">移动</button>
          </div>
        </div>
      </div>

      <!-- 存为团队模板（2026-08-19）：普通用户直接存（全员可见）；管理员多一个「仅管理员可见」勾选（默认不勾·极简基调） -->
      <div v-if="saveTplFlow" class="runvars-overlay" data-testid="rpa-save-tpl" @click.self="saveTplFlow = null">
        <div class="runvars-card">
          <strong>存「{{ saveTplFlow.name }}」为团队模板</strong>
          <label v-if="isAdminUser" class="mini" style="display:flex;align-items:center;gap:6px;margin:10px 0 0">
            <input v-model="saveTplAdminOnly" type="checkbox" data-testid="rpa-save-tpl-adminonly" />
            仅管理员可见（普通用户的「从模板创建」里不出现）
          </label>
          <p class="dim">不勾＝全员可见。凭据默认值不进模板（用模板创建后重新填写）。</p>
          <div class="import-actions">
            <button class="mini" @click="saveTplFlow = null">取消</button>
            <button class="mini primary" :disabled="saveTplBusy" data-testid="rpa-save-tpl-ok" @click="saveAsTemplate()">存为团队模板</button>
          </div>
        </div>
      </div>

      <!-- 录制预览（停止后先看清录到什么，再决定生成/放弃·2026-08-18 升级：一键认全部/行内命名/行卡片化） -->
      <div v-if="recPreview" class="runvars-overlay" @click.self="recPreview = null">
        <div class="runvars-card wide">
          <strong>录制完成——共 {{ recPreview.length }} 个动作</strong>
          <div class="dim">核对一下录到的内容（点 ✕ 剔除误操作）；点击类可用 AI 看留证截图补定位，生成后还能在编排器里逐条微调：</div>
          <div v-if="recNote && recPreview.length" class="dim" data-testid="rpa-rec-note">{{ recNote }}</div>
          <div class="rec-toolbar">
            <button class="mini rec-ai" :disabled="recAiAll.on || recAiBusy >= 0" @click="aiRecognizeAll"
              title="对预览里所有带留证截图的行逐条跑视觉认元素、认出的直接填回目标——不用一条条点">
              {{ recAiAll.on ? `AI 认元素中… ${recAiAll.done}/${recAiAll.total}` : '✨ AI 认全部元素' }}
            </button>
            <button v-if="recCmpBase && recPreview.length" class="mini" data-testid="rpa-reccmp-btn"
              :title="`这次录的和上次保存的「${recCmpBase.name}」逐行比一遍：定位一致的标稳定；这次只有坐标而上次有文字定位的自动取上次的（更稳）；参数值不同会逐条列出`"
              @click="compareWithLast">和上次录制对比</button>
            <span v-if="recAiAll.on" class="dim">认出的会直接填进对应行的目标，请稍候</span>
          </div>
          <!-- 对比结果（2026-08-18）：逐行显示两版定位器；徽标说明每行结论；参数差异绝不静默 -->
          <div v-if="recCmp" class="rec-cmp" data-testid="rpa-reccmp">
            <div class="rec-cmp-head">
              <strong>和上次录制对比：{{ recCmp.flowName }}</strong>
              <span class="dim">{{ recCmp.note }}</span>
              <button class="sclose" title="收起对比" @click="recCmp = null" v-html="ICONS.close"></button>
            </div>
            <div v-if="recCmp.ok" class="rec-cmp-rows" data-testid="rpa-reccmp-rows">
              <div v-for="row in recCmp.rows" :key="row.index" class="rec-cmp-row" :data-testid="'rpa-reccmp-row-' + row.index">
                <span class="rec-cmp-idx">{{ row.index }}</span>
                <span class="rec-cmp-kind">{{ row.kind }}</span>
                <span class="rec-cmp-badge" :class="row.badge" :data-testid="'rpa-reccmp-badge-' + row.index">{{ recCmpBadgeText(row.badge) }}</span>
                <span class="rec-cmp-txt">{{ row.note }}</span>
                <div v-for="(d, di) in row.paramDiffs" :key="di" class="rec-cmp-diff" :data-testid="'rpa-reccmp-diff-' + row.index">⚠ 参数不同·{{ d }}</div>
              </div>
            </div>
          </div>
          <div class="rec-list">
            <div v-for="(ev, ei) in recPreview" :key="ei" class="rec-line">
              <button class="sclose rec-x" title="误操作？剔除这条" @click="dropPreviewEvent(ei)" v-html="ICONS.close"></button>
              <img v-if="ev.shot_url" :src="ev.shot_url" class="rec-shot" alt="" role="button" tabindex="0"
                title="点开放大查看当时画面（核对 AI 认的元素对不对）" @click="recShotBig = ev.shot_url || ''" @keydown.enter="recShotBig = ev.shot_url || ''" />
              <span class="rec-ico">{{ recIcon(ev.type) }}</span>
              <span class="rec-type">{{ ev.type }}</span>
              <span class="rec-txt">{{ recTargetText(ev) || '（打在当前焦点）' }}</span>
              <span v-if="ev.type === 'click' && clickVerb(ev) !== '点击'" class="rec-tag">{{ clickVerb(ev) }}</span>
              <span v-if="ev.type === 'input'" class="rec-tag" title="键盘输入打在「当前焦点」上（录制抓不到焦点元素，这是正常语义——生成后可先点目标框再打）">当前焦点</span>
              <span v-if="ev.type === 'input' && ev.ime" class="rec-tag rec-ime" title="这段文字录入时中文输入法开着——录到的是按键（拼音/候选空格），不一定是最终上屏的文字。回放是直接注入文字不受影响，但生成草稿前请核对这里显示的内容是不是您想要的那段字">⌨ 经输入法·请核对</span>
              <span v-if="recSecretTag(ev)" class="rec-tag" :class="recSecretTag(ev)?.unsure ? 'rec-ime' : 'rec-secret'" :title="recSecretTag(ev)?.title">{{ recSecretTag(ev)?.text }}</span>
              <span v-if="ev.blind" class="rec-tag rec-ime" title="系统在密码框里不让任何程序看到按键，所以这一步是推断出来的。当时如果是按回车登录的，那一下也没录到——生成流程后请检查要不要补一步「按快捷键 enter」">按键被系统挡住·请核对</span>
              <span class="dim rec-win" :title="ev.window || recTargetWindow(ev)">{{ ev.window || recTargetWindow(ev) }}</span>
              <button
                v-if="ev.shot"
                class="mini rec-ai"
                :disabled="recAiBusy >= 0 || recAiAll.on"
                :title="'让识图模型看留证截图，认出这步操作的是哪个元素并填回目标（生成草稿时定位器就用它）'"
                @click="aiRecognizeEvent(ei)"
              >{{ recAiBusy === ei ? '认图中…' : '✨ 认元素' }}</button>
            </div>
          </div>
          <!-- 空录制引导（2026-08-18：0 事件时不给「生成」按钮——点了必报错；给重录引导） -->
          <div v-if="!recPreview.length" class="rec-empty">
            <div>{{ recNote || '这次没录到任何操作——录的时候要真动一动（点几下、打点字、切个页面都会记下来）。' }}</div>
            <div v-if="!recNote" class="dim">常见原因：录制刚开始就停了 / 操作发生在录不到的界面里（锁屏、系统的管理员确认窗口）。</div>
          </div>
          <div class="runvars-actions rec-foot">
            <input v-model="recName" class="rec-name" maxlength="40" placeholder="给流程起个名字" title="流程名（生成后可再改）" />
            <button class="mini danger" @click="discardRecording">{{ recPreview.length ? '放弃这次录制' : '关闭，去重录' }}</button>
            <button class="mini" :disabled="manualBusy || !recPreview.length" data-testid="rpa-rec-manual"
                    title="把这次录到的操作写成一份给人看的中文 Word 操作手册（每步·做什么·在哪做·注意什么）——不是给机器跑的流程文件"
                    @click="genManualFromPreview">{{ manualBusy ? '生成中…' : '📝 生成操作说明' }}</button>
            <button v-if="recPreview.length" class="mini primary" :disabled="recAiAll.on" @click="confirmConvert">确认生成流程草稿</button>
          </div>
        </div>
      </div>

      <!-- 留证截图放大查看（核对 AI 认元素） -->
      <div v-if="recShotBig" class="rec-shotbig" @click="recShotBig = ''">
        <img :src="recShotBig" alt="留证截图" />
        <div class="dim">点任意处关闭</div>
      </div>

      <!-- 桌面能力说明卡（2026-12-23）：录不了时说清缺哪项系统授权、去哪开；会话不支持就说明原因和办法 -->
      <div v-if="deskCard" class="runvars-overlay" data-testid="rpa-desktop-card" @click.self="deskCard = null">
        <div class="runvars-card">
          <strong>{{ deskCard.title }}</strong>
          <div v-for="(l, li) in deskCard.lines" :key="li" class="dim">{{ l }}</div>
          <div v-for="p in deskCard.missing" :key="p.id" class="desk-perm" :data-testid="'rpa-desktop-perm-' + p.id">
            <div><b>{{ p.label }}</b><div class="dim">没有它就不能：{{ p.affects }}</div></div>
            <button class="mini primary" :disabled="deskBusy" @click="deskRequest(p.id)">去授权</button>
          </div>
          <div class="runvars-actions">
            <button class="mini" @click="deskCard = null">关闭</button>
            <button class="mini" :disabled="deskBusy" data-testid="rpa-desktop-recheck" @click="deskRecheck">{{ deskBusy ? '检查中…' : '重新检查' }}</button>
          </div>
        </div>
      </div>

      <!-- 回放节奏弹层（2026-08-19·回放稳定三件套）：三档 + 一句解释，选了即存 -->
      <div v-if="pacingFlow" class="runvars-overlay" data-testid="rpa-pacing-overlay" @click.self="pacingFlow = null">
        <div class="runvars-card">
          <strong>回放节奏「{{ pacingFlow.name }}」</strong>
          <div class="dim">录制回放的桌面动作之间留多大空档——真机上一个动作还没落定下一个就拍上去，容易丢焦/丢键。</div>
          <div class="pacing-list">
            <button v-for="o in PACING_OPTIONS" :key="o.ms" class="pacing-opt"
                    :class="{ on: (typeof pacingFlow.pacing_ms === 'number' ? pacingFlow.pacing_ms : 300) === o.ms }"
                    :disabled="pacingBusy" :data-testid="'rpa-pacing-' + o.ms" @click="setPacing(o.ms)">
              <b>{{ o.label }}（{{ o.ms }}ms）</b>
              <span class="dim">{{ o.desc }}</span>
            </button>
          </div>
          <div class="runvars-actions">
            <button class="mini" @click="pacingFlow = null">关闭</button>
          </div>
        </div>
      </div>

      <!-- 就绪预检提醒卡（2026-08-19·回放稳定三件套）：真跑前只读预检发现 ⚠ 项才弹——项+后果+两个选择 -->
      <div v-if="precheckCard" class="runvars-overlay" data-testid="rpa-precheck-card">
        <div class="runvars-card">
          <strong>{{ precheckCard.title }}：{{ precheckCard.report.issues.length }} 项要先看一眼</strong>
          <div v-for="(iss, ii) in precheckCard.report.issues" :key="ii" class="precheck-issue" data-testid="rpa-precheck-issue">⚠ {{ iss.label }}</div>
          <div v-if="precheckCard.report.granted?.length" class="dim" data-testid="rpa-precheck-granted">已自动启用：{{ precheckCard.report.granted.join('、') }}</div>
          <div v-if="precheckCard.report.missing?.length" class="dim" data-testid="rpa-precheck-missing">本次运行差这些权限：{{ precheckCard.report.missing.join('、') }}（到「用户管理」授予后重跑更稳）</div>
          <div class="runvars-actions">
            <button class="mini" data-testid="rpa-precheck-cancel" @click="precheckCard = null">去处理一下</button>
            <button class="mini primary" data-testid="rpa-precheck-go" @click="precheckGo()">仍然执行</button>
          </div>
        </div>
      </div>

      <!-- 中：定时执行弹层（一键挂进定时任务） -->
      <div v-if="scheduleFlow" class="runvars-overlay" @click.self="scheduleFlow = null">
        <div class="runvars-card">
          <strong>定时执行「{{ scheduleFlow.name }}」</strong>
          <div class="dim">选一个节奏，到点系统自动跑这个流程，结果发到新对话窗口：</div>
          <div class="preset-row">
            <button v-for="ps in schedulePresets" :key="ps.cron" class="chip" :class="{ on: scheduleText === ps.cron }" @click="scheduleText = ps.cron">{{ ps.label }}</button>
          </div>
          <div class="var-line">
            <label class="var-label2">cron 表达式</label>
            <input v-model="scheduleText" class="in grow" placeholder="分 时 日 月 周（如 0 8 * * * = 每天 8 点）" />
          </div>
          <template v-if="scheduleFlow.variables && Object.keys(scheduleFlow.variables).length">
            <div class="dim">这个流程的输入变量（到点按这里填的跑）：</div>
            <div v-for="(spec, k) in scheduleFlow.variables" :key="k" class="var-line">
              <label class="var-label2">{{ k }}</label>
              <input v-model="scheduleVars[k]" class="in grow" :placeholder="spec?.desc || ''" />
            </div>
          </template>
          <div class="runvars-actions">
            <button class="mini" @click="scheduleFlow = null">取消</button>
            <button class="mini primary" @click="submitSchedule">挂上定时</button>
          </div>
        </div>
      </div>

      <!-- 链式触发设置（2026-08-18）：选一个已有流程，A 成功后自动跑它；循环链/超深链引擎侧拒、这里如实亮原因 -->
      <div v-if="chainFlow" class="runvars-overlay" data-testid="rpa-chain-overlay" @click.self="chainFlow = null">
        <div class="runvars-card">
          <strong>链式触发：{{ chainFlow.name }}</strong>
          <div class="dim">这个流程运行<b>成功</b>后，自动接着跑您选的流程（用它的变量默认值）；失败或被停绝不连带。链最多自动串 3 层、绝不许绕圈。</div>
          <div v-if="chainFlow.on_success_flow" class="dim" data-testid="rpa-chain-current">当前已设：成功后自动跑「{{ chainTargetName(chainFlow) }}」</div>
          <div class="chain-list">
            <div v-for="c in flows.filter((x) => x.id !== chainFlow?.id)" :key="c.id" class="chain-row" :data-testid="'rpa-chain-pick-' + c.name">
              <span class="chain-name">{{ c.name }}</span>
              <span class="dim">{{ (c.steps || []).length }} 步</span>
              <button class="mini primary" :disabled="chainBusy" @click="setChain(chainFlow!, c.id)">
                {{ chainFlow.on_success_flow === c.id ? '✓ 已选中（再点保持）' : '选它' }}
              </button>
            </div>
            <div v-if="flows.filter((x) => x.id !== chainFlow?.id).length === 0" class="dim">还没有别的流程可选——先再建一个流程。</div>
          </div>
          <p v-if="chainErr" class="err" data-testid="rpa-chain-err">{{ chainErr }}</p>
          <div class="runvars-actions">
            <button v-if="chainFlow.on_success_flow" class="mini danger" data-testid="rpa-chain-cancel" :disabled="chainBusy" @click="setChain(chainFlow!, '')">取消链式触发</button>
            <button class="mini" @click="chainFlow = null">关闭</button>
          </div>
        </div>
      </div>

      <!-- 中：执行传参表单（声明了输入变量的流程点「执行」先填参） -->
      <div v-if="runVarsFlow" class="runvars-overlay" @click.self="runVarsFlow = null">
        <div class="runvars-card">
          <strong>{{ runVarsFlow.resume ? '继续执行' : '执行' }}「{{ runVarsFlow.name }}」</strong>
          <div v-if="runVarsFlow.resume" class="dim">下面这几项上次填的没有留底，请重新填写，填好就从暂停的地方接着跑：</div>
          <div v-else class="dim">这个流程声明了输入变量，填好再跑（留空的按流程里写的占位原样保留）：</div>
          <div v-for="(spec, k) in runVarsFlow.variables" :key="k" class="var-line">
            <label class="var-label2">{{ k }}<span class="dim" v-if="spec?.desc">（{{ spec.desc }}）</span></label>
            <textarea v-if="spec?.type === 'list'" v-model="runVars[k]" class="in grow" rows="2" placeholder="每行/逗号分隔一个"></textarea>
            <input v-else v-model="runVars[k]" :type="spec?.type === 'credential' ? 'password' : 'text'" class="in grow" />
          </div>
          <div class="runvars-actions">
            <button class="mini" @click="runVarsFlow = null">取消</button>
            <button class="mini primary" :disabled="!!runVarsFlow.resume && Object.keys(runVarsFlow.variables || {}).some((k) => !(runVars[k] || '').trim())"
                    @click="submitRunVars">{{ runVarsFlow.resume ? '⏩ 接着跑' : '▶ 开始执行' }}</button>
          </div>
        </div>
      </div>
</template>

<style scoped>
/* scoped-style-gate: allow both-abs failed mismatch pending_check stable succeeded taken verified — 状态类名由后端返回的状态、utils/rpaRecCompare 判出的结论拼进 :class，字面量不在本文件里 */
.err { margin: 0; color: var(--danger); font-size: var(--font-caption); overflow-wrap: anywhere; }
.dim { font-size: var(--font-caption); color: var(--fg-dim); }
.runvars-overlay { position: fixed; inset: 0; z-index: 95; display: flex; align-items: center; justify-content: center; padding: 10px; background: var(--overlay-bg); }
.runvars-card { display: flex; flex-direction: column; gap: 12px; width: min(460px, 100%); padding: 20px; }
.runvars-card.wide { width: min(580px, 100%); }
.runvars-card.health-card, .runvars-card.dry-card { width: min(640px, 100%); }
/* 卡片高度到顶时整张滚动，里面的块不许被压扁 */
.runvars-card > * { flex-shrink: 0; margin-block: 0; }
.runvars-card > strong { font-size: var(--ui-title); font-weight: 600; line-height: 1.4; overflow-wrap: anywhere; }
.runvars-card > .mini { align-self: flex-end; }
.runvars-card > label.mini { align-self: stretch; padding: 9px 12px; border-radius: 10px; }
.runvars-actions, .import-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; margin-top: 4px; }
.runvars-actions .mini.danger { margin-right: auto; }
.mini:enabled:hover { background: var(--chip-hover); }
.mini:disabled { opacity: .5; cursor: default; }
.mini.primary { background: var(--primary-fill); color: #fff; }
.mini.primary:enabled:hover { background: var(--primary-hover); }
.mini.danger { background: color-mix(in srgb, var(--danger) 9%, transparent); color: var(--danger); }
.mini.danger:enabled:hover { background: color-mix(in srgb, var(--danger) 11%, transparent); }
/* 一列里每行都有的按钮用浅蓝，实心蓝留给弹窗底部的确定 */
:is(.chain-row, .desk-perm) .mini.primary, :is(.chain-row, .desk-perm) .mini.primary:enabled:hover { background: color-mix(in srgb, var(--primary-fill) 14%, transparent); color: var(--action-ink); }
.sclose { flex: none; display: inline-grid; place-items: center; width: 26px; height: 26px; margin-left: 2px; padding: 0; border: 0; border-radius: 50%; background: transparent; color: var(--fg-dim); font-size: 13px; cursor: pointer; }
.sclose :deep(svg) { width: 14px; height: 14px; }
.sclose:hover { background: var(--chip-bg); color: var(--fg); }
.grow { flex: 1; min-width: 0; }
.var-line { display: flex; align-items: center; gap: 10px; }
.var-label2 { flex: none; width: 130px; font-size: var(--font-caption); overflow-wrap: anywhere; }
.import-row, .preset-row { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.chip { min-height: 32px; padding: 5px 14px; border: 0; border-radius: var(--button-radius); background: var(--chip-bg); color: var(--fg); font-size: var(--font-caption); cursor: pointer; }
.chip:hover { background: var(--chip-hover); }
.chip.on { background: color-mix(in srgb, var(--primary-fill) 14%, transparent); color: var(--action-ink); font-weight: 600; }
.badge, .step-tag, .rec-tag, .rec-cmp-badge { flex: none; padding: 1px 9px; border-radius: 999px; background: var(--chip-bg); color: var(--fg-dim); font-size: 12px; line-height: 1.6; }
.badge.fragile { background: color-mix(in srgb, var(--warn) 10%, transparent); color: var(--warn); }
.badge.error { background: color-mix(in srgb, var(--danger) 9%, transparent); color: var(--danger); }
.step-tag { font-family: var(--ui-mono); cursor: default; }
.tpl-steps { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; }
/* —— 弹窗里的列表：一张浅灰卡片，行间一条细线，超高时自己滚 —— */
.health-lines, .dry-list, .rec-list, .rec-cmp, .chain-list, .pacing-list, .cmp-table { padding: 0 14px; border-radius: var(--ui-radius); background: var(--tile-bg); }
.health-lines, .dry-list { max-height: 46vh; overflow-y: auto; }
.health-line, .dry-line { display: flex; flex-wrap: wrap; gap: 4px 8px; align-items: baseline; padding: 10px 0; font-size: 12px; }
.health-line + .health-line, .dry-line + .dry-line, .rec-line + .rec-line, .rec-cmp-row + .rec-cmp-row, .chain-row + .chain-row { border-top: 1px solid var(--line-soft); }
.health-total, .dry-total { font-size: var(--font-control); font-weight: 600; }
.health-name { min-width: 90px; font-size: var(--font-caption); font-weight: 600; overflow-wrap: anywhere; }
.warn-text { color: var(--warn); }
.dry-explain { line-height: 1.65; }
.dry-explain strong { font-weight: 600; color: var(--fg); }
.dry-mark { flex: none; font-weight: 600; color: var(--ok); }
.dry-mark.problem, .dry-line.problem .dry-notes { color: var(--danger); }
.dry-idx { color: var(--fg-dim); font-variant-numeric: tabular-nums; }
.dry-brief { min-width: 0; font-family: var(--ui-mono); font-size: 12px; overflow-wrap: anywhere; }
.dry-notes { flex: 1; min-width: 200px; color: var(--fg-dim); line-height: 1.55; }
.step-kind { flex: none; color: var(--fg-dim); font-family: var(--ui-mono); font-size: 12px; white-space: nowrap; }
.step-st:is(.succeeded, .verified) { color: var(--ok); }
.step-st.failed { color: var(--danger); }
.step-st.pending_check { color: var(--warn); }
/* —— 两次运行对比 —— */
.cmp-note { font-size: var(--font-caption); font-weight: 600; }
.cmp-row { display: grid; grid-template-columns: 1.4fr 1fr 1fr; margin: 0 -14px; padding: 0 14px; }
.cmp-row + .cmp-row { border-top: 1px solid var(--line-soft); }
.cmp-cell { padding: 9px 10px 9px 0; font-size: 12px; overflow-wrap: anywhere; }
.cmp-head-row { color: var(--fg-dim); font-weight: 500; }
.cmp-kind { font-family: var(--ui-mono); }
.cmp-dur { margin-left: 6px; font-family: var(--ui-mono); font-style: normal; color: var(--fg-dim); }
.cmp-row:is(.diff, .slower) { background: color-mix(in srgb, var(--warn) 8%, transparent); }
.cmp-row.worse { background: color-mix(in srgb, var(--danger) 8%, transparent); }
.cmp-row.worse .cmp-cell:nth-child(3) { color: var(--danger); font-weight: 600; }
.cmp-row.slower .cmp-cell:nth-child(3) .cmp-dur { color: var(--warn); font-weight: 600; }
.cmp-table { overflow: hidden; }
/* —— 回放节奏、就绪预检、系统授权 —— */
.pacing-list { padding: 0; overflow: hidden; }
.pacing-opt { display: flex; flex-direction: column; align-items: flex-start; gap: 2px; width: 100%; padding: 11px 16px; border: 0; background: transparent; color: var(--fg); font-size: var(--font-control); text-align: left; cursor: pointer; }
.pacing-opt + .pacing-opt { border-top: 1px solid var(--line-soft); }
.pacing-opt b { font-weight: 500; }
.pacing-opt:hover { background: color-mix(in srgb, var(--fg) 4%, transparent); }
.pacing-opt:focus-visible { outline-offset: -3px; }
.pacing-opt.on { background: color-mix(in srgb, var(--primary-fill) 12%, transparent); }
.pacing-opt.on b { color: var(--action-ink); font-weight: 600; }
.pacing-opt:disabled { cursor: default; }
.precheck-issue { padding: 10px 14px; border-radius: 10px; background: color-mix(in srgb, var(--warn) 10%, transparent); color: var(--warn); font-size: var(--font-caption); line-height: 1.6; }
.desk-perm { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding-top: 12px; border-top: 1px solid var(--line-soft); font-size: var(--font-control); }
.desk-perm b { font-weight: 600; }
.desk-perm .mini { flex: none; }
.chain-list { max-height: 280px; overflow-y: auto; }
.chain-row { display: flex; align-items: center; gap: 10px; min-height: 46px; padding: 6px 0; }
.chain-list > .dim { padding: 12px 0; }
.chain-name { flex: 1; min-width: 0; font-size: var(--font-control); font-weight: 500; overflow-wrap: anywhere; }
/* —— 录制预览 —— */
.rec-toolbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.rec-list { max-height: 320px; overflow-y: auto; padding: 0 12px; }
.rec-line { display: flex; flex-wrap: wrap; gap: 4px 8px; align-items: center; min-height: 44px; padding: 7px 0; font-size: 12px; }
.rec-x { margin-left: -6px; }
.rec-x:hover { background: color-mix(in srgb, var(--danger) 9%, transparent); color: var(--danger); }
.rec-shot { flex: none; width: 56px; border-radius: 6px; cursor: zoom-in; }
.rec-ico { flex: none; width: 20px; text-align: center; font-size: 13px; }
.rec-type { min-width: 52px; color: var(--fg-dim); font-family: var(--ui-mono); }
.rec-txt { min-width: 60px; max-width: 45%; overflow-wrap: anywhere; }
.rec-win { flex: 1; min-width: 60px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: right; font-size: 12px; }
.rec-line .rec-ai { flex: none; min-height: 28px; padding: 3px 11px; }
/* 开着中文输入法录到的是按键，不一定是上屏的字，用提醒色请用户核对，没看清是不是密码框的也一样；密码框另用蓝色 */
.rec-ime { background: color-mix(in srgb, var(--warn) 12%, transparent); color: var(--warn); }
.rec-secret { background: color-mix(in srgb, var(--primary-fill) 12%, transparent); color: var(--action-ink); }
.rec-foot { align-items: center; }
.rec-foot .rec-name { flex: 1 1 100%; }
.rec-empty { display: flex; flex-direction: column; gap: 6px; padding: 14px 6px; font-size: var(--font-control); }
.rec-shotbig { position: fixed; inset: 0; z-index: 120; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px; background: #000000bf; cursor: zoom-out; }
.rec-shotbig img { max-width: 92vw; max-height: 78vh; border-radius: var(--ui-radius); }
.rec-shotbig .dim { color: #fff; }
/* 同一流程录两遍的对比 */
.rec-cmp { padding-block: 10px; }
.rec-cmp-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.rec-cmp-head strong { font-weight: 600; }
.rec-cmp-head .sclose { margin-left: auto; }
.rec-cmp-rows { max-height: 220px; margin-top: 4px; overflow-y: auto; }
.rec-cmp-row { display: flex; align-items: baseline; gap: 4px 8px; flex-wrap: wrap; padding: 8px 0; font-size: 12px; }
.rec-cmp-idx { min-width: 18px; text-align: right; color: var(--fg-dim); font-variant-numeric: tabular-nums; }
.rec-cmp-kind { color: var(--fg-dim); font-family: var(--ui-mono); }
.rec-cmp-badge { white-space: nowrap; }
.rec-cmp-badge.stable { background: color-mix(in srgb, var(--ok) 11%, transparent); color: var(--ok); }
.rec-cmp-badge.taken { background: color-mix(in srgb, var(--primary-fill) 12%, transparent); color: var(--action-ink); }
.rec-cmp-badge.both-abs { background: color-mix(in srgb, var(--warn) 10%, transparent); color: var(--warn); }
.rec-cmp-badge:is(.diff, .mismatch) { background: color-mix(in srgb, var(--danger) 9%, transparent); color: var(--danger); }
.rec-cmp-diff { width: 100%; padding-left: 26px; color: var(--warn); }
@media (hover: none), (max-width: 700px) {
  .mini, .chip, .rec-line .rec-ai { min-height: 40px; }
  .sclose { width: 40px; height: 40px; }
}
@media (max-width: 640px) {
  .runvars-card { padding: 16px; }
  .var-line { flex-wrap: wrap; gap: 4px; }
  .var-label2 { width: 100%; }
  .var-line .grow { flex-basis: 100%; }
}
</style>
