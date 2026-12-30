<script setup lang="ts">
// T53（2026-09-03）从 SkillsPanel.vue 拆出：技能编辑器弹出页（新建 / 编辑 / 岗位推荐编辑共用）。
// 模板与样式逐字节迁入；全部状态与逻辑在父级（kb 文档导入族 / 保存 / 一键补齐都在那），经 inject 取用。
import { inject } from 'vue';
import { SKILL_EDIT_FORM_CTX } from './ctx';
import { ICONS } from '../../utils/icons';
const ctx = inject(SKILL_EDIT_FORM_CTX)!;
const {
  showForm, recMode, recEditId, recHideOnSave, editId, cancelForm,
  fName, fCategory, existingCategories, fDesc, fPrompt, MAX_PROMPT_LEN,
  capCatalog, fCapabilities, toggleCapability,
  ksCatalog, fKnowledgeSources, toggleKnowledgeSource,
  flowCatalog, fFlows, toggleFlow, editAssets, assetBusy, assetMsg, onAttachAsset, onDetachAsset,
  fSteps, MAX_STEPS, MAX_STEP_LEN, stepLines,
  fTriggers, MAX_TRIGGERS_LEN, 
  fExamples, MAX_EXAMPLES_LEN, DOC_IMPORT_ACCEPT,
  kbImporting, kbImportLabel, kbFileInput, onImportKnowledgeFiles,
  fKnowledge, MAX_KNOWLEDGE_LEN, kbImportMsg,
  fTemplates, MAX_TEMPLATES_LEN, error, autofillMsg, busy, autofilling, save, doAutofill,
} = ctx;
</script>

<template>
    <div v-if="showForm" class="sub-overlay">
      <div class="sub-card wide skill-edit-card">
        <header class="ph">
          <strong v-if="recMode">{{ (recEditId || recHideOnSave) ? '编辑岗位推荐技能' : '新增岗位推荐技能' }}</strong>
          <strong v-else>{{ editId ? '编辑技能' : '新建技能' }}</strong>
          <button class="x" @click="cancelForm" aria-label="关闭" v-html="ICONS.close"></button>
        </header>
        <div v-if="recMode" class="hint">
          岗位推荐技能是<b>全公司共用</b>的目录，改动对所有同事生效（仅管理员可改）。这里和「在用技能」的编辑页完全一样、字段一应俱全；填好后点「{{ (recEditId || recHideOnSave) ? '保存修改' : '创建推荐技能' }}」。<template v-if="recHideOnSave">这是在内置推荐「{{ recHideOnSave }}」基础上修改：保存后用你的版本替换它（原内置项自动隐藏，可在「已隐藏」处恢复）。</template>
        </div>
        <div v-else class="hint">把要反复用的指令存成技能，下次一句话就能用上。这里只放和「技能编辑」相关的内容，填好后点「{{ editId ? '保存修改' : '创建技能' }}」。</div>

        <!-- ① 技能名称 / 分类 -->
        <div class="frow2">
          <div class="fcol">
            <label>技能名称</label>
            <input v-model="fName" class="in" maxlength="40" placeholder="如：整理会议纪要" />
          </div>
          <div class="fcol">
            <label>分类（可选）</label>
            <input v-model="fCategory" class="in" maxlength="24" placeholder="如：文档 / 销售" />
            <div v-if="existingCategories.length" class="pick-chips">
              <span class="pick-hint">已有：</span>
              <button
                v-for="c in existingCategories"
                :key="c"
                type="button"
                class="pick-chip"
                :class="{ on: fCategory.trim() === c }"
                @click="fCategory = c"
              >{{ c }}</button>
            </div>
          </div>
        </div>
        <!-- ② 一句话说明（可选） -->
        <div class="frow">
          <label>一句话说明（可选）</label>
          <input v-model="fDesc" class="in" maxlength="200" placeholder="这个技能用来做什么" />
        </div>
        <!-- ③ 指令内容（紧跟「一句话说明」之下·用户 2026-06-29 指定顺序） -->
        <div class="frow">
          <label>指令内容</label>
          <textarea
            v-model="fPrompt"
            class="in ta"
            rows="4"
            :maxlength="MAX_PROMPT_LEN"
            placeholder="把要让 AI 做的事写清楚，如：把我接下来粘贴的群聊记录整理成结构化的会议纪要，分『决议 / 待办 / 风险』三部分，待办标注负责人。"
          />
          <div class="ta-count" :class="{ warn: fPrompt.length >= MAX_PROMPT_LEN * 0.9, full: fPrompt.length >= MAX_PROMPT_LEN }">
            {{ fPrompt.length }} / {{ MAX_PROMPT_LEN }} 字<span v-if="fPrompt.length >= MAX_PROMPT_LEN" class="ta-full-note"> · 已达单条上限</span>
          </div>
        </div>
        <!-- ④ 可调用系统能力（可选） -->
        <div v-if="capCatalog.length" class="frow">
          <label>可调用系统能力（可选）</label>
          <div class="cap-grid">
            <button
              v-for="c in capCatalog"
              :key="c.tag"
              type="button"
              class="cap-chip"
              :class="{ 'cap-on': fCapabilities.includes(c.tag) }"
              @click="toggleCapability(c.tag)"
            >
              <span class="cap-tick">{{ fCapabilities.includes(c.tag) ? '✓' : '＋' }}</span>{{ c.label }}
            </button>
          </div>
          <div class="ffield-hint">勾选这个技能「该直接动手用的系统能力」——被自动想到或点选时，会提示 AI 真去调用、产出可直接用的成品（文件 / 图片等），而不是只回「你可以去……」。只是引导调用系统现有能力，不新增任何权限；跑命令、删改文件等危险操作仍各自单独确认。</div>
        </div>
        <!-- ⑤ 订阅知识源（可选）·岗位推荐编辑(recMode)时隐藏：订阅的是「本工作区」专属知识条目 id，装到别的同事工作区里解析不到，所以推荐目录不带它 -->
        <div v-if="ksCatalog.length && !recMode" class="frow">
          <label>订阅知识源（可选）</label>
          <div class="cap-grid">
            <button
              v-for="k in ksCatalog"
              :key="k.id"
              type="button"
              class="cap-chip ks-chip"
              :class="{ 'cap-on': fKnowledgeSources.includes(k.id), 'ks-off': !k.enabled }"
              :title="k.enabled ? `${k.length.toLocaleString()} 字` : '该知识库条目已停用，订阅后将算作「已失效」、不计入同步内容'"
              @click="toggleKnowledgeSource(k.id)"
            >
              <span class="cap-tick">{{ fKnowledgeSources.includes(k.id) ? '✓' : '＋' }}</span>{{ k.title }}<span v-if="!k.enabled" class="ks-off-tag">已停用</span>
            </button>
          </div>
          <div class="ffield-hint">订阅知识库里的条目后，这个技能的「技能专属知识库」会自动用所订阅条目的内容刷新（带「【来自知识库：标题】」来源标注、可追溯）。之后知识库条目一更新，订阅它的技能会自动跟着刷新；也可在技能卡片上点「同步知识」手动刷一次。每次刷新前的旧版会自动留备份、可在「版本」里回滚。注意：订阅后手动改的专属知识库文字，可能被下次同步覆盖——想纯手写就别订阅。</div>
        </div>
        <!-- ⑤b 带东西（优化清单第 7 条·2026-09-21）：关联流程（勾本工作区的 RPA 流程，随技能保存；被想到时 AI 会用 rpa_run_flow 按名跑）
             + 附带文件（保存后的技能才能挂；文件经媒体目录落盘，AI 需要时用 read_file 读）。岗位推荐编辑(recMode)时隐藏（流程 / 文件都是本工作区的）。 -->
        <div v-if="!recMode && (flowCatalog.length || editId)" class="frow" data-testid="skill-assets">
          <label>带东西（可选）</label>
          <template v-if="flowCatalog.length">
            <div class="cap-grid">
              <button
                v-for="f in flowCatalog"
                :key="f.id"
                type="button"
                class="cap-chip ks-chip"
                :class="{ 'cap-on': fFlows.some((x) => x.id === f.id) }"
                title="勾上＝这个技能关联这条 RPA 流程：被自动想到或点选时，AI 知道要跑它就直接跑"
                @click="toggleFlow(f)"
              >
                <span class="cap-tick">{{ fFlows.some((x) => x.id === f.id) ? '✓' : '＋' }}</span>{{ f.name }}
              </button>
            </div>
            <div class="ffield-hint">关联流程：被想到这个技能时，AI 会知道「需要执行就跑这条流程」，不用你再说「跑一下 XX」。</div>
          </template>
          <template v-if="editId">
            <div class="asset-list">
              <span v-for="a in editAssets" :key="a.name" class="cap-chip cap-on asset-chip" :title="a.path">
                📎 <a :href="a.url" target="_blank" rel="noopener">{{ a.name }}</a>
                <button type="button" class="asset-x" :disabled="assetBusy" aria-label="解除挂接" title="解除挂接（文件仍留在媒体库）" @click="onDetachAsset(a.name)">×</button>
              </span>
              <label class="cap-chip asset-add" :class="{ busy: assetBusy }">
                <span class="cap-tick">＋</span>{{ assetBusy ? '上传中…' : '附一份文件' }}
                <input type="file" :disabled="assetBusy" style="display: none" @change="onAttachAsset" />
              </label>
            </div>
            <div class="ffield-hint">附带文件（范本 / 表格 / 图片…，单个 ≤20MB）：被想到这个技能时，AI 会知道「需要时读这份文件、照它的样子出稿」。<span v-if="assetMsg"> {{ assetMsg }}</span></div>
          </template>
          <div v-else class="ffield-hint">先保存技能，再回来附文件。</div>
        </div>
        <!-- ⑥ 多步编排（可选） -->
        <div class="frow">
          <label>多步编排（可选）</label>
          <textarea
            v-model="fSteps"
            class="in ta"
            rows="4"
            :maxlength="MAX_STEPS * (MAX_STEP_LEN + 1)"
            placeholder="把这个技能要按顺序做的事，一行写一步。如：&#10;联网搜集竞品 A/B/C 的公开资料与定价&#10;整理成一张对比表格&#10;生成一份 Word 竞品分析报告"
          />
          <div class="ta-count" :class="{ warn: stepLines.length >= MAX_STEPS, full: stepLines.length > MAX_STEPS }">
            {{ stepLines.length }} / {{ MAX_STEPS }} 步<span v-if="stepLines.length > MAX_STEPS" class="ta-full-note"> · 超出的步会被截掉</span>
          </div>
          <div class="ffield-hint">一行一步，AI 会被引导按这个顺序「一步做完再做下一步」地完成（单循环内顺序编排）。适合「先查→再整理→最后出文档」这类有固定流程的活。每步一句话写清楚就好，别写成长段落。（并行子代理、步骤级超时隔离是后续里程碑，当前先做顺序编排）</div>
        </div>

        <!-- ⑦ 其他（可选）：触发词 / 示例问法 / 技能专属知识库 / 产出模板 -->
        <div class="copy-sec-h skill-edit-other">其他（可选）</div>
        <div class="frow">
          <label>触发词（可选）</label>
          <input
            :ref="ctx.triggersInput"
            v-model="fTriggers"
            class="in"
            :maxlength="MAX_TRIGGERS_LEN"
            placeholder="你这么说就自动想到它，逗号分隔。如：退货政策, 怎么退货, 售后"
          />
          <div class="ffield-hint">填了触发词，AI 在自动触发时命中更准——你当轮话里出现这些词，就优先想到这个技能（只用来匹配，不会进指令正文）。</div>
        </div>
        <div class="frow">
          <label>示例问法（可选）</label>
          <textarea
            v-model="fExamples"
            class="in ta"
            rows="3"
            :maxlength="MAX_EXAMPLES_LEN"
            placeholder="用户大概会怎么问，一行一句。如：&#10;帮我做一份产品报价单&#10;这个月的销售提成怎么算"
          />
          <div class="ffield-hint">描述即触发：写几条「用户大概会这么问」的整句口语，AI 会按你当轮问题与示例的相似度自动想到这个技能——比触发词更口语、更准（只用来匹配，不会进指令正文）。</div>
        </div>
        <div class="frow">
          <!-- 用户 2026-06-29：除了在框里填写，也可上传各类文档（txt/md/docx/xlsx/pdf）作为这个技能的专属知识库。
               与知识库面板共用同一套抽取（同一逻辑只留一处），抽到的文字追加进下方框、可继续编辑。 -->
          <div class="label-row">
            <label>技能专属知识库（可选）</label>
            <button class="mini import-btn" type="button" :disabled="kbImporting" @click="kbFileInput?.click()">
              {{ kbImporting ? kbImportLabel : '📄 从文档导入（可多选）' }}
            </button>
            <input
              ref="kbFileInput"
              type="file"
              multiple
              :accept="DOC_IMPORT_ACCEPT"
              style="display: none"
              @change="onImportKnowledgeFiles"
            />
          </div>
          <textarea
            v-model="fKnowledge"
            class="in ta"
            rows="4"
            :maxlength="MAX_KNOWLEDGE_LEN"
            placeholder="这个技能专属要参考的知识、规则、范例，可以很长（十万字级）。可直接粘贴，或点右上「从文档导入（可多选）」读入 txt/md/docx/xlsx/pdf。如：退货政策全文、产品参数手册、过往优秀话术案例……"
          />
          <div class="ta-count" :class="{ warn: fKnowledge.length >= MAX_KNOWLEDGE_LEN * 0.9, full: fKnowledge.length >= MAX_KNOWLEDGE_LEN }">
            {{ fKnowledge.length }} / {{ MAX_KNOWLEDGE_LEN }} 字<span v-if="fKnowledge.length >= MAX_KNOWLEDGE_LEN" class="ta-full-note"> · 已达单条上限</span>
          </div>
          <div v-if="kbImportMsg" class="kb-import-msg">{{ kbImportMsg }}</div>
          <div class="ffield-hint">这是这个技能<b>专属</b>的知识库，平时不进对话；只有用到（自动想到或点选）这个技能时才触发它，而且一旦触发就把整本知识<b>百分百全量</b>喂给 AI（专属·全量·必达）。只有这个技能会用到它，别的技能不会。内容极大时仍受所选大模型的上下文上限约束（那是模型的硬限制，不是我们悄悄截断）。</div>
        </div>
        <div class="frow">
          <label>产出模板（可选）</label>
          <textarea
            v-model="fTemplates"
            class="in ta"
            rows="4"
            :maxlength="MAX_TEMPLATES_LEN"
            placeholder="这个技能产出该长什么样——给一份「填空成型」的套版或范例，AI 照着填、风格统一。如：报价单的固定表头与栏目、产品详情页的版式结构、周报的固定段落骨架……"
          />
          <div class="ta-count" :class="{ warn: fTemplates.length >= MAX_TEMPLATES_LEN * 0.9, full: fTemplates.length >= MAX_TEMPLATES_LEN }">
            {{ fTemplates.length }} / {{ MAX_TEMPLATES_LEN }} 字<span v-if="fTemplates.length >= MAX_TEMPLATES_LEN" class="ta-full-note"> · 已达单条上限</span>
          </div>
          <div class="ffield-hint">模板平时不进对话，只有这个技能被自动想到时，才整段套给 AI 照着填（渐进式披露·按需套用）。与技能专属知识库不同：专属知识库是「依据」、调用即全量注入；模板是「产出长什么样」、整段套用——所以别写太长，把套版结构放前面。</div>
        </div>

        <!-- 校验/保存出错就地显示（不然错字被弹层盖住、用户看不到）。两种编辑模式共用同一个 error。 -->
        <div v-if="error" class="err skill-edit-err">{{ error }}</div>
        <!-- 一键补齐结果就地提示（补了哪几项 / 已齐全），两种编辑模式共用。 -->
        <div v-if="autofillMsg" class="hint skill-autofill-msg">{{ autofillMsg }}</div>
        <!-- 「保存 / 一键补齐 / 取消」三连（用户 2026-06-30：「一键补齐」加在「保存修改」和「取消」中间）。 -->
        <div class="factions">
          <button v-if="recMode" class="mini ok" :disabled="busy || autofilling" @click="save">{{ busy ? '保存中…' : ((recEditId || recHideOnSave) ? '保存修改' : '创建推荐技能') }}</button>
          <button v-else class="mini ok" :disabled="busy || autofilling" @click="save">{{ editId ? '保存修改' : '创建技能' }}</button>
          <button
            class="mini autofill-btn"
            :disabled="autofilling || busy"
            title="根据已经填好的内容，用大模型自动补齐还没填的可选项（触发词 / 示例问法 / 可调用系统能力 / 多步编排 / 技能专属知识库 / 产出模板）。补完可改，仍需自己点保存。"
            @click="doAutofill"
          >{{ autofilling ? '补齐中…' : '一键补齐' }}</button>
          <button class="mini" :disabled="busy" @click="cancelForm">取消</button>
        </div>
      </div>
    </div>
</template>

<style scoped>
.frow2 { display: flex; gap: 12px; margin-bottom: 14px; }
.fcol { flex: 1; min-width: 0; }
/* 只管字段名。「附一份文件」也是 label，不能被带进来。 */
:is(.frow, .fcol, .label-row) > label { display: block; margin-bottom: 6px; color: var(--fg); font-size: var(--font-caption); font-weight: 600; }
.in { width: 100%; text-overflow: ellipsis; }
.in.ta { resize: vertical; }
.ta-count { margin-top: 4px; color: var(--fg-dim); font-size: 12px; text-align: right; font-variant-numeric: tabular-nums; }
.ta-count.warn { color: var(--warn); }
.ta-count.full { color: var(--danger); }
.ta-full-note { font-weight: 600; }
.ffield-hint { margin-top: 6px; color: var(--fg-dim); font-size: 12px; line-height: 1.6; }

/* 点一下选上、再点取消的小胶囊。 */
.pick-chips, .cap-grid, .asset-list { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.pick-chips { margin-top: 8px; }
.asset-list { margin-top: 8px; }
.pick-hint { color: var(--fg-dim); font-size: 12px; }
.pick-chip, .cap-chip {
  min-height: 28px; padding: 3px 12px; border: 0; border-radius: 14px; color: var(--fg); background: var(--chip-bg);
  font-size: 12px; font-weight: 500; line-height: 1.6; text-align: left; overflow-wrap: anywhere; cursor: pointer; transition: background .15s;
}
:is(.pick-chip, .cap-chip):hover { background: var(--chip-hover); }
.pick-chip.on, .cap-chip.cap-on { color: var(--action-ink); background: color-mix(in srgb, var(--primary-fill) 12%, transparent); font-weight: 600; }
:is(.pick-chip.on, .cap-chip.cap-on):hover { color: color-mix(in srgb, var(--action-ink) 80%, var(--fg)); background: color-mix(in srgb, var(--primary-fill) 18%, transparent); }
.cap-tick { margin-right: 5px; font-weight: 600; }
.cap-chip.ks-off:not(.cap-on) { color: var(--fg-dim); }
.ks-off-tag { margin-left: 5px; color: var(--fg-dim); font-weight: 500; }
.asset-chip { display: inline-flex; align-items: center; gap: 4px; padding-right: 4px; cursor: default; }
.asset-chip a { color: inherit; text-decoration: none; }
.asset-chip a:hover { text-decoration: underline; }
.asset-x { width: 22px; height: 22px; padding: 0; border: 0; border-radius: 50%; color: var(--fg-dim); background: none; font-size: 14px; line-height: 1; cursor: pointer; }
.asset-x:hover:not(:disabled) { color: var(--danger); background: var(--chip-bg); }
.asset-add { display: inline-flex; align-items: center; }
.asset-add.busy { opacity: .6; cursor: wait; }

/* 「其他（可选）」和上面的主要字段隔开。 */
.copy-sec-h { margin: 20px 0 12px; padding-top: 16px; border-top: 1px solid var(--line-soft); color: var(--fg); font-size: var(--font-control); font-weight: 600; }
.label-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 6px; }
.label-row > label { margin-bottom: 0; }
.import-btn { margin-left: auto; }
/* 读进来几份、跳过几份，都如实写在这里。 */
.kb-import-msg { margin-top: 6px; color: var(--action-ink); font-size: 12px; line-height: 1.6; }

.skill-edit-err { margin-top: 2px; }
.skill-autofill-msg { margin: 2px 0 12px; padding: 9px 12px; border-radius: var(--control-radius); color: var(--fg); background: color-mix(in srgb, var(--primary-fill) 10%, transparent); }
/* 补齐只是帮忙填空，放在最左边，和取消、保存分开。 */
.autofill-btn { margin-right: auto; color: var(--action-ink); }
.autofill-btn:hover:not(:disabled) { color: color-mix(in srgb, var(--action-ink) 80%, var(--fg)); }
.factions .mini { min-height: 36px; padding-inline: 18px; }
.mini:disabled { opacity: .5; cursor: default; }
@media (hover: none) {
  .pick-chip, .cap-chip { min-height: 40px; border-radius: 20px; }
  .asset-x { width: 36px; height: 36px; }
  .factions .mini { min-height: 40px; }
}
</style>
