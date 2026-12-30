<script setup lang="ts">
// C21 RpaPanel 拆分（2026-09-22）：本文件的模板与样式从 RpaPanel.vue 逐行搬来，状态 / 函数全在父级，经 RPA_BUILDER_CTX 注入。
import { inject } from 'vue';
import { RPA_BUILDER_CTX } from './ctx';
import { CHECK_TYPES, ON_ERROR_TYPES, catIcon } from '../../utils/rpaOptions';
import { isDisabled, isPathField, mmBlockClass, schemaProps } from '../../utils/rpaBuilderBits';
import { ICONS } from '../../utils/icons';
import { keyLabel } from '../../utils/rpaDesktop';

const {
  MINIMAP_MIN_STEPS, addVarTyped, badStepId, browseData, browseFor, browseTo, builderBusy, builderDryRun,
  builderEditId, builderErr, builderName, builderOk, builderSave, builderSaveAndRun, builderSaveAs, builderSteps,
  builderTrail, builderValidate, builderVars, closeBuilder, dragPayload, dropIndex, dryBusy, duplicateStep,
  hideVarSugLater, insertApprovalBefore, jumpTrail, keysHelpOpen, loopDepth, markVarDirty, mmJump, moreOpen,
  onDragLeaveList, onDragOverStep, onDragStartStep, onDropOnList, onRiskChange, onStepHeadClick, onVarInput,
  openBrowse, paletteDrawer, pickBrowseFile, pickVar, redoStack, redoSteps, removeStep, removeVar, runDrawer,
  seedFromTemplate, selectedStepId, stepTrial, stepsAutoScroll, toggleStepDisabled, tryStep, undoStack, undoSteps,
  varSug, varsOpen, viewSubflow
} = inject(RPA_BUILDER_CTX)!;
</script>

<template>
        <!-- 编排器（搭建态） -->
        <section class="builder" data-testid="rpa-builder">
          <!-- 子流程查看面包屑（2026-08-18）：主流程 ▸ 子流程名，点上层逐级返回 -->
          <div v-if="builderTrail.length" class="subflow-crumb" data-testid="rpa-subflow-crumb">
            <template v-for="(c, ci) in builderTrail" :key="c.id">
              <button class="crumb-link" :data-testid="'rpa-crumb-' + ci" :title="'返回「' + c.name + '」的编排视图'" @click="jumpTrail(ci)">{{ c.name }}</button>
              <span class="dim crumb-sep" aria-hidden="true">▸</span>
            </template>
            <strong class="crumb-now">{{ builderName || '（未命名）' }}</strong>
            <span class="dim crumb-tip">正在查看子流程——改动保存在它自己名下，点上层名字逐级返回</span>
          </div>
          <div class="builder-head">
            <button class="mini only-narrow" data-testid="rpa-drawer-palette" title="模块库收成抽屉——点我开合" @click="paletteDrawer = !paletteDrawer">模块库</button>
            <button class="mini only-narrow" data-testid="rpa-drawer-runpane" title="试跑进度栏收成抽屉——点我开合" @click="runDrawer = !runDrawer">试跑面板</button>
            <input v-model="builderName" type="text" placeholder="给这个流程起个名字（如：每日竞品价格采集）" class="in grow" />
            <button class="mini quiet icon" :disabled="!undoStack.length" :title="`撤销（${keyLabel('Ctrl+Z')}）`" aria-label="撤销" @click="undoSteps"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/></svg></button>
            <button class="mini quiet icon" :disabled="!redoStack.length" :title="`重做（${keyLabel('Ctrl+Y')}）`" aria-label="重做" @click="redoSteps"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 14 5-5-5-5"/><path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13"/></svg></button>
            <span class="head-rule" aria-hidden="true"></span>
            <button class="mini quiet" :disabled="builderBusy" @click="varsOpen = !varsOpen">输入变量<span v-if="builderVars.length">（{{ builderVars.length }}）</span></button>
            <button class="mini quiet" :disabled="builderBusy" @click="builderValidate">校验</button>
            <button class="mini quiet" :disabled="builderBusy || dryBusy" data-testid="rpa-builder-dryrun"
                    title="按执行顺序把流程演一遍但不真执行：逐步骤查参数齐不齐、${变量} 能不能替成值、循环/子流程怎么展开、哪步是高危——不联网、零副作用" @click="builderDryRun">{{ dryBusy ? '干跑中…' : '干跑' }}</button>
            <div class="keys-help-wrap">
              <button class="mini quiet keys-btn" data-testid="rpa-keys-help" title="编排器键盘快捷键一览" @click.stop="keysHelpOpen = !keysHelpOpen">快捷键</button>
              <div v-if="keysHelpOpen" class="keys-pop" data-testid="rpa-keys-pop" @click.stop>
                <strong>编排器快捷键</strong>
                <div class="keys-row"><kbd>{{ keyLabel('Ctrl+Z') }}</kbd>撤销上一步改动</div>
                <div class="keys-row"><kbd>{{ keyLabel('Ctrl+Shift+Z') }}</kbd> 或 <kbd>{{ keyLabel('Ctrl+Y') }}</kbd>重做</div>
                <div class="keys-row"><kbd>{{ keyLabel('Ctrl+D') }}</kbd>复制选中的步骤</div>
                <div class="keys-row"><kbd>{{ keyLabel('Delete') }}</kbd>删除选中的步骤（先确认）</div>
                <div class="keys-row"><kbd>{{ keyLabel('Ctrl+S') }}</kbd>保存草稿</div>
                <div class="keys-row"><kbd>Esc</kbd>关弹层 → 取消选中 → 收起面板</div>
                <div class="dim keys-tip">点步骤卡的标题行选中那一步；输入框里打字时只有 Esc 生效（打字不被劫持）</div>
              </div>
            </div>
            <span class="head-rule" aria-hidden="true"></span>
            <button class="mini" @click="closeBuilder">收起</button>
            <button v-if="builderEditId" class="mini" :disabled="builderBusy" title="当前改动另存成一个新流程" @click="builderSaveAs">另存为</button>
            <button class="mini" :disabled="builderBusy" title="保存后立刻执行，右栏看实时进度" @click="builderSaveAndRun">保存并试跑 ▶</button>
            <button class="mini primary" :disabled="builderBusy" @click="builderSave">{{ builderEditId ? '保存新版本' : '保存为草稿' }}</button>
          </div>
          <div v-if="varsOpen" class="vars-box">
            <div class="dim">声明后，步骤里用 $&#123;变量名&#125; 引用；对话/定时触发时按名传参。</div>
            <div v-for="(v, vi) in builderVars" :key="vi" class="var-line">
              <input v-model="v.name" type="text" class="in" placeholder="变量名（如 网址清单）" @input="markVarDirty" />
              <select v-model="v.type" class="in" style="width:96px;flex:none" title="类型：执行填参时的输入形态" @change="markVarDirty">
                <option value="text">单行文本</option>
                <option value="list">清单（多行）</option>
                <option value="credential">凭据（密码框）</option>
              </select>
              <input v-model="v.desc" type="text" class="in grow" placeholder="说明（可选）" @input="markVarDirty" />
              <input v-model="v.default" type="text" class="in" style="width:120px;flex:none"
                placeholder="默认值（可选）" title="默认值：执行填参时预填；对话/定时没传这个变量时就用它" @input="markVarDirty" />
              <button class="sclose" title="删除这个变量" aria-label="删除这个变量" @click="removeVar(vi)" v-html="ICONS.close"></button>
            </div>
            <button class="mini" @click="addVarTyped">＋ 加一个变量</button>
          </div>
          <p v-if="builderErr" class="err">{{ builderErr }}</p>
          <p v-if="builderOk" class="ok">{{ builderOk }}</p>
          <div class="canvas-wrap">
          <div class="steps" @dragover.prevent="stepsAutoScroll" @drop="onDropOnList" @dragleave="onDragLeaveList">
            <div v-if="!builderSteps.length" class="steps-empty">
              <div class="empty-icon" aria-hidden="true" v-html="ICONS.plugin"></div>
              <div class="empty-title">添加第一个步骤</div>
              <div class="dim">在模块库中点击「＋」添加步骤，也可将模块拖到这里。</div>
              <div class="quickstart">
                <span class="dim">从模板创建</span>
                <button class="chip" @click="seedFromTemplate('tpl_daily_report')"><span class="act-icon" aria-hidden="true" v-html="ICONS.chart"></span>每日数据报表</button>
                <button class="chip" @click="seedFromTemplate('tpl_competitor_check')"><span class="act-icon" aria-hidden="true" v-html="ICONS.search"></span>竞品价格采集</button>
                <button class="chip" @click="seedFromTemplate('tpl_customer_followup')"><span class="act-icon" aria-hidden="true" v-html="ICONS.users"></span>客户跟进提醒</button>
              </div>
            </div>
            <template v-for="(s, i) in builderSteps" :key="s.id + '_' + i">
              <div class="drop-slot" :class="{ hot: dropIndex === i }" @dragover="onDragOverStep(i, $event)"></div>
              <div class="scard" :class="{ inloop: loopDepth(i) > 0, highrisk: s.risk === 'high' || s.risk === 'irreversible', badstep: badStepId === s.id, disabled: isDisabled(s), expanded: s.expanded, picked: s.id === selectedStepId }"
                   :data-stepid="s.id" @dragover="onDragOverStep(i, $event)">
                <div class="scard-head" :title="`点我展开参数（同时选中这步，${keyLabel('Delete')} 删除 / ${keyLabel('Ctrl+D')} 复制）；按住我可拖拽排序`" draggable="true"
                     @dragstart="onDragStartStep(i, $event)" @click="onStepHeadClick(s)">
                  <span class="schev" :class="{ open: s.expanded }" aria-hidden="true"></span>
                  <span class="snum">{{ i + 1 }}</span>
                  <span class="scat-icon" aria-hidden="true" v-html="catIcon(s.module?.category)"></span>
                  <strong class="slabel">{{ s.label }}</strong>
                  <span class="dim skind">{{ s.kind === 'plugin.call' ? s.module?.tool : s.kind }}</span>
                  <span v-if="s.kind === 'browser.navigate' && s.note" class="rec-tag rec-url"
                        :title="`${s.note}——打字+回车已合成稳定的打开网页步骤，不怕分辨率/窗口位置变化`">🌐 已识别为打开网页</span>
                  <button v-if="s.kind === 'subprocess.call'" class="mini subflow-jump" data-testid="rpa-view-subflow"
                          title="跳过去看这个子流程的编排（顶部面包屑可逐级返回）" @click.stop="viewSubflow(s)">↪ 查看子流程</button>
                  <span v-if="s.risk === 'high' || s.risk === 'irreversible'" class="badge-high">高危</span>
                  <span class="dim ssum">
                    <template v-for="(v, k) in Object.entries(s.values).filter((x) => x[1] !== '' && x[1] !== undefined).slice(0, 2)" :key="k">{{ String(v[1]).slice(0, 24) }} </template>
                  </span>
                  <button class="sclose" :class="{ off: isDisabled(s) }" @click.stop="toggleStepDisabled(s)"
                          :title="isDisabled(s) ? '这一步已禁用（跳过不跑）——点我重新启用' : '禁用这一步（调试时临时跳过·不删除）'">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path v-if="!isDisabled(s)" d="M9 6v12M15 6v12"/><g v-else><circle cx="12" cy="12" r="8"/><path d="m6.5 6.5 11 11"/></g></svg>
                  </button>
                  <button class="sclose" @click.stop="duplicateStep(i)" title="复制这一步" aria-label="复制这一步"><span class="act-icon" aria-hidden="true" v-html="ICONS.copy"></span></button>
                  <button class="sclose" @click.stop="removeStep(i)" title="删除这一步" aria-label="删除这一步" v-html="ICONS.close"></button>
                </div>
                <div v-if="s.expanded" class="scard-body">
                  <div class="dim sdesc">{{ s.desc }}</div>
                  <!-- 原语模块字段 -->
                  <template v-if="s.module?.builtin">
                    <div v-for="f in s.module.fields" :key="f.key" class="frow">
                      <label class="flabel">{{ f.label }}<span v-if="f.required" class="req">*</span></label>
                      <textarea v-if="f.type === 'textarea'" v-model="s.values[f.key]" class="in" rows="2" :placeholder="f.placeholder"
                                @input="onVarInput(i, String(f.key), $event)" @blur="hideVarSugLater"></textarea>
                      <select v-else-if="f.type === 'select'" v-model="s.values[f.key]" class="in">
                        <option v-for="o in f.options" :key="o" :value="o">{{ o }}</option>
                      </select>
                      <input v-else-if="f.type === 'number'" v-model="s.values[f.key]" type="number" class="in" :min="f.min" :max="f.max" />
                      <input v-else v-model="s.values[f.key]" type="text" class="in" :placeholder="f.placeholder"
                             @input="onVarInput(i, String(f.key), $event)" @blur="hideVarSugLater" />
                      <button v-if="isPathField(String(f.key))" class="mini browse-btn" title="浏览选择"
                              @click.stop="openBrowse(i, String(f.key), String(s.values[f.key] || ''))">📂</button>
                      <div v-if="varSug && varSug.step === i && varSug.key === String(f.key)" class="varsug">
                        <button v-for="it in varSug.items" :key="it.name" class="varsug-item" :title="it.desc || it.name"
                                @mousedown.prevent="pickVar(i, varSug.key, it.name)">${{ it.name }}</button>
                      </div>
                    </div>
                  </template>
                  <!-- 能力模块（plugin.call）：按 schema 自动生成参数表单 -->
                  <template v-else-if="s.kind === 'plugin.call' && s.module?.argsSchema">
                    <div v-for="[pk, ps] in schemaProps(s.module, true)" :key="pk" class="frow">
                      <label class="flabel">{{ pk }}<span v-if="(s.module.argsSchema.required || []).includes(pk)" class="req">*</span>
                        <span class="dim fhelp">{{ ps.description || '' }}</span></label>
                      <textarea v-if="ps.type === 'array' || ps.type === 'object' || pk === 'content' || pk === 'markdown' || pk === 'text'"
                                v-model="s.values[pk]" class="in" rows="2" placeholder='JSON 或文本'
                                @input="onVarInput(i, String(pk), $event)" @blur="hideVarSugLater"></textarea>
                      <select v-else-if="ps.enum?.length" v-model="s.values[pk]" class="in">
                        <option value="">（默认）</option>
                        <option v-for="o in ps.enum" :key="String(o)" :value="o">{{ o }}</option>
                      </select>
                      <input v-else-if="ps.type === 'boolean'" type="checkbox" class="chk"
                             :checked="s.values[pk] === 'true' || String(s.values[pk]) === 'true'"
                             @change="s.values[pk] = ($event.target as HTMLInputElement).checked ? 'true' : 'false'" />
                      <input v-else-if="ps.type === 'number' || ps.type === 'integer'" v-model="s.values[pk]" type="number" class="in" />
                      <input v-else v-model="s.values[pk]" type="text" class="in"
                             @input="onVarInput(i, String(pk), $event)" @blur="hideVarSugLater" />
                      <div v-if="varSug && varSug.step === i && varSug.key === String(pk)" class="varsug">
                        <button v-for="it in varSug.items" :key="it.name" class="varsug-item" :title="it.desc || it.name"
                                @mousedown.prevent="pickVar(i, varSug.key, it.name)">${{ it.name }}</button>
                      </div>
                    </div>
                    <div v-if="schemaProps(s.module, false).length" class="more-row">
                      <button class="mini" @click.stop="moreOpen[i] = !moreOpen[i]">
                        {{ moreOpen[i] ? '▾ 收起更多参数' : `▸ 更多参数（${schemaProps(s.module, false).length} 个·一般不用动）` }}
                      </button>
                    </div>
                    <template v-if="moreOpen[i]">
                      <div v-for="[pk, ps] in schemaProps(s.module, false)" :key="'more_' + pk" class="frow more">
                        <label class="flabel">{{ pk }}
                          <span class="dim fhelp">{{ ps.description || '' }}</span></label>
                        <textarea v-if="ps.type === 'array' || ps.type === 'object' || pk === 'content' || pk === 'markdown' || pk === 'text'"
                                  v-model="s.values[pk]" class="in" rows="2" placeholder='JSON 或文本'
                                  @input="onVarInput(i, String(pk), $event)" @blur="hideVarSugLater"></textarea>
                        <select v-else-if="ps.enum?.length" v-model="s.values[pk]" class="in">
                          <option value="">（默认）</option>
                          <option v-for="o in ps.enum" :key="String(o)" :value="o">{{ o }}</option>
                        </select>
                        <input v-else-if="ps.type === 'number' || ps.type === 'integer'" v-model="s.values[pk]" type="number" class="in" />
                        <input v-else v-model="s.values[pk]" type="text" class="in"
                               @input="onVarInput(i, String(pk), $event)" @blur="hideVarSugLater" />
                        <div v-if="varSug && varSug.step === i && varSug.key === String(pk)" class="varsug">
                          <button v-for="it in varSug.items" :key="it.name" class="varsug-item" :title="it.desc || it.name"
                                  @mousedown.prevent="pickVar(i, varSug.key, it.name)">${{ it.name }}</button>
                        </div>
                      </div>
                    </template>
                  </template>
                  <!-- 通用三项：成功条件 / 失败策略 / 风险 -->
                  <div class="frow">
                    <label class="flabel">成功条件</label>
                    <select v-model="s.checkType" class="in narrow">
                      <option v-for="c in CHECK_TYPES" :key="c.v" :value="c.v">{{ c.label }}</option>
                    </select>
                    <input v-if="s.checkType !== 'not_empty'" v-model="s.checkValue" type="text" class="in grow" placeholder="期望词 / 正则" />
                  </div>
                  <div class="frow">
                    <label class="flabel">失败策略</label>
                    <select v-model="s.on_error" class="in narrow">
                      <option v-for="o in ON_ERROR_TYPES" :key="o.v" :value="o.v">{{ o.label }}</option>
                    </select>
                  </div>
                  <div class="frow">
                    <label class="flabel">风险级别</label>
                    <select v-model="s.risk" class="in narrow" @change="onRiskChange(s, i)">
                      <option value="low">低</option>
                      <option value="medium">中</option>
                      <option value="high">高（需幂等键+人工审批）</option>
                      <option value="irreversible">不可撤销</option>
                    </select>
                  </div>
                  <div v-if="s.risk === 'high' || s.risk === 'irreversible'" class="frow">
                    <label class="flabel">幂等键</label>
                    <input v-model="s.idempotency_key" type="text" class="in grow" placeholder="防重复提交的业务键" />
                    <button v-if="!builderSteps.some((x, xi) => xi < i && x.kind === 'approval.request')" class="mini"
                            title="在这一步前面自动插入「人工审批」模块" @click.stop="insertApprovalBefore(i)">➕ 前面加审批</button>
                  </div>
                  <div v-if="browseFor && browseFor.step === i" class="browse-box">
                    <div class="browse-head">
                      <span class="dim browse-cwd">{{ browseData.cwd || '选择位置' }}</span>
                      <button v-if="browseData.parent !== undefined && browseData.cwd" class="mini" @click="browseTo(browseData.parent || '')">⬆ 上一级</button>
                      <button class="sclose" title="收起" aria-label="收起选择文件" @click="browseFor = null" v-html="ICONS.close"></button>
                    </div>
                    <div class="browse-list">
                      <div v-for="e in browseData.entries" :key="e.path" class="browse-item" :class="{ file: !e.dir }"
                           @click="e.dir ? browseTo(e.path) : pickBrowseFile(e.path)">{{ e.dir ? '📁' : '📄' }} {{ e.name }}</div>
                      <div v-if="!browseData.entries.length" class="dim">（空目录）</div>
                    </div>
                  </div>
                  <div class="trial-row">
                    <button class="mini" :disabled="stepTrial[i]?.busy" @click.stop="tryStep(i)">
                      {{ stepTrial[i]?.busy ? '试跑中…' : '试跑此步' }}
                    </button>
                    <span v-if="stepTrial[i] && !stepTrial[i].busy" class="trial-result" :class="{ ok: stepTrial[i].ok }">{{ stepTrial[i].text }}</span>
                  </div>
                </div>
              </div>
            </template>
            <div class="drop-slot tail" :class="{ hot: dropIndex === -1 && dragPayload }"></div>
          </div>
          <!-- 画布小地图（2026-08-18）：>12 步才出现——每步一个色块（按 kind 分类·高危描红·禁用变淡），点块定位 -->
          <nav v-if="builderSteps.length > MINIMAP_MIN_STEPS" class="mini-map" data-testid="rpa-minimap"
               aria-label="画布小地图" title="画布缩略——每块一步（颜色按类别·红边=高危·变淡=已禁用）；点击定位到那一步">
            <button v-for="(s, i) in builderSteps" :key="'mm_' + s.id + '_' + i"
                    class="mm-block" :class="mmBlockClass(s)" :data-testid="'rpa-mm-block-' + i"
                    :title="`${i + 1}. ${s.label}${s.risk === 'high' || s.risk === 'irreversible' ? '（高危）' : ''}${isDisabled(s) ? '（已禁用）' : ''}——点击定位`"
                    @click="mmJump(i)"></button>
          </nav>
          </div>
        </section>
</template>

<style scoped>
/* scoped-style-gate: allow k-ai k-browser k-human k-logic k-wait mm-flash — 小地图色块的分类类名由 utils/rpaBuilderBits 的 mmKindClass()/mmBlockClass() 算出来，定位高亮的 mm-flash 由 RpaPanel.vue 加上，字面量都不在本文件里 */
.err, .ok { margin: 0; font-size: var(--font-caption); }
.err { color: var(--danger); }
.ok { color: var(--ok); }
.builder { display: flex; flex-direction: column; gap: 10px; height: 100%; min-height: 0; }
.builder-head { position: sticky; top: -18px; z-index: 5; flex: none; display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 4px 0; background: var(--page-bg); }
.grow { flex: 1; }
.builder-head .grow { min-width: 150px; }
.only-narrow { display: none; }
.mini { min-height: 30px; padding: 4px 13px; border: 0; border-radius: var(--button-radius); background: var(--chip-bg); color: var(--fg); font-size: var(--font-caption); font-weight: 500; white-space: nowrap; cursor: pointer; }
.mini:enabled:hover { background: var(--chip-hover); }
.mini:disabled { opacity: .5; cursor: default; }
/* 工具栏三段：撤销重做、检查工具用无底色的文字按钮，收起和保存用胶囊，主按钮在最右 */
.mini.quiet { padding-inline: 10px; background: transparent; }
.mini.quiet:enabled:hover { background: var(--chip-bg); }
.mini.icon { display: grid; place-items: center; min-width: 30px; padding: 0; border-radius: 50%; }
.mini.icon svg { width: 17px; height: 17px; }
.head-rule { width: 1px; height: 18px; margin: 0 4px; background: var(--tile-line); }
.mini.primary { background: var(--primary-fill); color: #fff; }
.mini.primary:enabled:hover { background: var(--primary-hover); }
.in { min-width: 0; min-height: 34px; padding: 5px 11px; border: 1px solid var(--glass-border); border-radius: var(--control-radius); background-color: var(--input-bg); color: var(--fg); font-size: var(--font-control); line-height: 1.5; }
.in:focus-visible { outline: 2px solid transparent; border-color: color-mix(in srgb, var(--primary-fill) 70%, transparent); box-shadow: var(--focus-ring); }
.dim { font-size: 12px; color: var(--fg-dim); }
.sclose { flex: none; display: inline-grid; place-items: center; width: 26px; height: 26px; margin-left: 2px; padding: 0; border: 0; border-radius: 50%; background: transparent; color: var(--fg-dim); font-size: 13px; cursor: pointer; }
.sclose:hover { background: var(--chip-bg); color: var(--fg); }
.sclose.off { color: var(--danger); }
.sclose svg, .sclose :deep(svg) { width: 16px; height: 16px; }
.act-icon { display: grid; }
.canvas-wrap { flex: 1; display: flex; gap: 10px; min-height: 0; }
/* 画布上一层极淡的点，看得出能往上面拖东西；点太深会抢正文 */
.steps {
  flex: 1;
  min-height: 300px;
  padding: 12px 18px 26px;
  overflow-y: auto;
  border-radius: var(--ui-radius);
  background: radial-gradient(circle, color-mix(in srgb, var(--fg) 9%, transparent) 1px, transparent 1.3px) 0 0 / 24px 24px;
}
.steps > .scard, .steps > .drop-slot, .steps > .steps-empty { max-width: 880px; margin-left: auto; margin-right: auto; }
.steps-empty { margin-top: 90px; padding: 36px 20px; text-align: center; line-height: 1.8; }
.empty-icon { display: grid; place-items: center; margin-bottom: 10px; color: var(--fg-dim); }
.empty-icon :deep(svg) { width: 34px; height: 34px; }
.empty-title { margin-bottom: 6px; font-size: 17px; font-weight: 600; color: var(--fg); }
.quickstart { display: flex; align-items: center; justify-content: center; gap: 8px; flex-wrap: wrap; margin-top: 18px; }
.chip { display: inline-flex; align-items: center; gap: 6px; min-height: 32px; padding: 5px 14px; border: 0; border-radius: var(--button-radius); background: var(--chip-bg); color: var(--fg); font-size: var(--font-caption); cursor: pointer; }
.chip:hover { background: var(--chip-hover); }
.chip :deep(svg) { width: 15px; height: 15px; }
/* —— 步骤卡 —— */
.scard { position: relative; margin: 6px auto; border-radius: var(--ui-radius); background: var(--tile-bg); }
.scard.inloop { border-left: 3px solid color-mix(in srgb, var(--primary-fill) 60%, transparent); transform: translateX(14px); }
.scard.disabled .slabel { color: var(--fg-dim); text-decoration: line-through; }
.scard.highrisk { box-shadow: 0 0 0 1.5px color-mix(in srgb, var(--danger) 45%, transparent); }
.scard.picked { box-shadow: 0 0 0 2px color-mix(in srgb, var(--primary-fill) 70%, transparent); }
.scard.badstep { box-shadow: 0 0 0 2px var(--danger); animation: shake .3s ease; }
@keyframes shake { 0%, 100% { transform: translateX(0); } 25% { transform: translateX(-4px); } 75% { transform: translateX(4px); } }
/* 从小地图点过来的那张卡，光圈要盖过上面几种状态 */
.steps .scard.mm-flash { box-shadow: 0 0 0 4px color-mix(in srgb, var(--primary-fill) 55%, transparent); }
/* 卡片之间的连线和小箭头 */
.drop-slot + .scard::before { content: ""; position: absolute; top: -13px; left: 25px; width: 2px; height: 11px; border-radius: 1px; background: linear-gradient(transparent, color-mix(in srgb, var(--fg) 34%, transparent)); }
.drop-slot + .scard::after { content: ""; position: absolute; top: -4px; left: 22.5px; border: 3.5px solid transparent; border-top: 4.5px solid color-mix(in srgb, var(--fg) 34%, transparent); border-bottom: 0; }
.drop-slot { height: 4px; border-radius: 3px; }
.drop-slot.hot { background: var(--primary-fill); }
.drop-slot.tail { height: 16px; }
.drop-slot.tail.hot { background: color-mix(in srgb, var(--primary-fill) 30%, transparent); }
.scard-head { display: flex; align-items: center; gap: 10px; padding: 10px 12px; border-radius: var(--ui-radius); cursor: grab; user-select: none; }
.scard-head:active { cursor: grabbing; }
.schev { flex: none; width: 7px; height: 7px; margin: 0 2px; border: solid var(--fg-dim); border-width: 1.5px 1.5px 0 0; transform: rotate(45deg); transition: transform .18s; }
.schev.open { transform: translateY(-2px) rotate(135deg); }
.snum { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; border-radius: 50%; background: var(--chip-bg); color: var(--fg); font-size: 12px; font-weight: 600; font-variant-numeric: tabular-nums; }
.scat-icon { flex: none; color: var(--fg-dim); }
.scat-icon :deep(svg) { display: block; width: 16px; height: 16px; }
.slabel { font-size: var(--font-control); font-weight: 600; }
.skind, .rec-tag, .badge-high { flex: none; padding: 1px 9px; border-radius: 999px; font-size: 12px; line-height: 1.6; white-space: nowrap; }
.skind { background: var(--chip-bg); color: var(--fg-dim); font-family: var(--ui-mono); }
.badge-high { background: color-mix(in srgb, var(--danger) 9%, transparent); color: var(--danger); }
/* 录制时打字加回车，已自动合成“打开网页” */
.rec-tag { background: color-mix(in srgb, var(--ok) 11%, transparent); color: var(--ok); }
.ssum { margin-left: auto; max-width: 40%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.scard-body { display: flex; flex-direction: column; gap: 10px; padding: 12px 14px 14px 46px; border-top: 1px solid var(--line-soft); }
.sdesc { line-height: 1.55; }
.frow { display: flex; align-items: flex-start; gap: 10px; position: relative; }
.frow > .in:not(.narrow) { flex: 1; }
.frow > textarea.in { resize: vertical; }
.flabel { flex: none; width: 150px; padding-top: 7px; font-size: var(--font-caption); line-height: 1.4; color: var(--fg); overflow-wrap: anywhere; }
.fhelp { display: block; font-weight: normal; }
.req { color: var(--danger); }
.narrow { flex: none; width: max(220px, 15em); max-width: 100%; } /* 按字号放宽，大字号下最长的选项也看得全 */
.chk { width: 16px; height: 16px; margin: 9px 0 0; }
.frow.more .flabel { color: var(--fg-dim); }
.more-row { padding-top: 2px; }
.trial-row { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; padding-top: 12px; border-top: 1px solid var(--line-soft); }
.trial-result { min-width: 0; font-size: var(--font-caption); color: var(--danger); overflow-wrap: anywhere; }
.trial-result.ok { color: var(--ok); }
/* —— 弹出的小浮层：变量补全、快捷键一览 —— */
.varsug, .keys-pop { position: absolute; border-radius: var(--menu-radius); background: var(--material); -webkit-backdrop-filter: var(--material-blur); backdrop-filter: var(--material-blur); box-shadow: var(--menu-shadow); }
.varsug { top: calc(100% + 4px); left: 160px; z-index: 25; display: flex; flex-wrap: wrap; gap: 2px; max-width: calc(100% - 170px); padding: 5px; }
.varsug-item { min-height: 28px; padding: 3px 10px; border: 0; border-radius: 7px; background: transparent; color: var(--fg); font-family: var(--ui-mono); font-size: 12px; cursor: pointer; }
.varsug-item:hover { background: var(--primary-fill); color: #fff; }
.keys-help-wrap { position: relative; }
.keys-pop { right: 0; top: calc(100% + 6px); z-index: 30; min-width: 280px; padding: 13px 15px; font-size: var(--font-caption); }
.keys-pop strong { display: block; margin-bottom: 6px; font-weight: 600; }
.keys-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; padding: 4px 0; }
.keys-row kbd { padding: 1px 7px; border-radius: 6px; background: var(--chip-bg); font-family: inherit; font-size: 12px; white-space: nowrap; }
.keys-tip { margin-top: 6px; line-height: 1.55; }
/* —— 输入变量、选文件 —— */
.vars-box { display: flex; flex-direction: column; align-items: flex-start; gap: 8px; padding: 14px 16px; border-radius: var(--ui-radius); background: var(--tile-bg); }
.var-line { display: flex; align-items: center; gap: 8px; width: 100%; }
.var-line > select.in { min-width: calc(7em + 48px); } /* 行内写的宽度放不下“凭据（密码框）” */
.browse-btn { flex: none; min-height: 34px; padding-inline: 11px; }
.browse-box { display: flex; flex-direction: column; max-height: 230px; border: 1px solid var(--glass-border); border-radius: 10px; background: var(--input-bg); overflow: hidden; }
.browse-head { display: flex; align-items: center; gap: 8px; padding: 7px 8px 7px 12px; border-bottom: 1px solid var(--line-soft); }
.browse-cwd { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.browse-list { overflow-y: auto; padding: 5px; }
.browse-item { padding: 5px 9px; border-radius: 7px; font-family: var(--ui-mono); font-size: 12px; overflow-wrap: anywhere; cursor: pointer; }
.browse-item:hover { background: var(--primary-fill); color: #fff; }
/* —— 看子流程时的面包屑 —— */
.subflow-crumb { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; flex: none; padding: 8px 14px; border-radius: 10px; background: var(--tile-bg); font-size: var(--font-caption); }
.crumb-link { min-height: 28px; padding: 2px 4px; border: 0; background: transparent; color: var(--action-ink); font-size: var(--font-caption); cursor: pointer; }
.crumb-now { font-weight: 600; }
.crumb-tip { margin-left: 4px; }
.subflow-jump { flex: none; min-height: 26px; padding: 2px 11px; font-size: 12px; }
/* —— 画布小地图：一步一块，颜色分类别，红边是高危，变淡是已禁用 —— */
.mini-map { flex: none; display: flex; flex-direction: column; gap: 3px; width: 46px; padding: 8px 6px; overflow-y: auto; border-radius: 10px; background: var(--tile-bg); }
.mm-block { --kind: var(--fg-faint); flex: none; width: 100%; height: 14px; padding: 0; border: 0; border-radius: 4px; background: color-mix(in srgb, var(--kind) 55%, var(--page-bg)); cursor: pointer; }
.mm-block:hover { outline: 2px solid var(--primary-fill); outline-offset: 1px; }
.mm-block.k-browser { --kind: var(--primary-fill); }
.mm-block.k-wait { --kind: var(--warn); }
.mm-block.k-logic { --kind: color-mix(in srgb, var(--primary-fill) 55%, var(--danger-fill)); }
.mm-block.k-ai { --kind: var(--ok); }
.mm-block.k-human { --kind: var(--danger); }
.mm-block.high { box-shadow: 0 0 0 1.5px var(--danger); }
.mm-block.off { opacity: .3; }
@media (max-width: 1080px) {
  .only-narrow { display: inline-flex; align-items: center; }
  .builder-head { gap: 6px; position: static; }
  .builder-head .grow { flex-basis: 100%; order: -1; }
  .builder-head .mini { min-height: 40px; }
  .mini.icon { min-width: 40px; }
  .head-rule { display: none; }
  .builder-head .primary { margin-left: auto; }
  .canvas-wrap { min-width: 0; }
  .steps { min-width: 0; padding: 4px 4px 20px; }
  .steps .steps-empty { margin-top: 10px; padding: 18px 10px; }
  .scard-head { flex-wrap: wrap; }
  .scard.inloop { margin-left: 12px; transform: none; }
  .keys-pop { position: fixed; left: 5vw; right: 5vw; top: 15vh; max-height: 72dvh; overflow: auto; }
}
@media (hover: none) {
  .sclose { width: 40px; height: 40px; }
  .mini, .in, .chip, .varsug-item, .browse-item, .crumb-link { min-height: 40px; }
  .in { font-size: max(16px, var(--font-control)); } /* 小于 16px 时，手机浏览器点一下会放大整页 */
}
/* 手机上标签放到输入框上面，输入框才够宽 */
@media (max-width: 640px) {
  /* 步骤卡分两行：名称和三个按钮一行，类型、高危和参数摘要一行，按钮不会被挤得东一个西一个 */
  .scard-head { gap: 4px 10px; padding-block: 6px 10px; }
  .scard-head::after { content: ''; order: 1; flex-basis: 100%; }
  .slabel { flex: 1 1 0; min-width: 0; }
  .scard-head > .sclose { margin-left: -8px; }
  .scard-head > :is(.skind, .rec-tag, .subflow-jump, .badge-high, .ssum) { order: 2; }
  .scard-head > .skind { margin-left: 55px; }
  .ssum { flex: 1 1 calc(100% - 55px); max-width: 100%; margin-left: 55px; }
  .ssum:empty { display: none; }
  .scard-body { padding-left: 14px; }
  .frow { flex-wrap: wrap; gap: 5px 8px; }
  .flabel { width: 100%; padding-top: 0; }
  .frow > .in:not(.narrow) { flex-basis: 8em; }
  .varsug { left: 0; max-width: 100%; }
  .var-line { flex-wrap: wrap; }
  .var-line > .in:first-child { flex: 1 1 8em; }
  .var-line > .grow { flex-basis: 100%; }
}
</style>
