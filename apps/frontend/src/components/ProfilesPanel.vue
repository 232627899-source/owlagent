<script setup lang="ts">
import { ui as uiText } from '../i18n/ui';
import { ref, computed, onMounted, nextTick } from 'vue';
import { createDelWithConfirm } from '../utils/formbits';
import {
  listPersonas,
  createPersona,
  updatePersona,
  removePersona,
  activatePersona,
  deactivatePersona,
  setDefaultRole as apiSetDefaultRole,
  type Persona,
  type DefaultRole,
} from '../api/personas';
import { ICONS } from '../utils/icons';

const emit = defineEmits<{ (e: 'close'): void; (e: 'switched'): void }>();

const personas = ref<Persona[]>([]);
const activeId = ref<string | undefined>(undefined);
/** ⑧ 默认助手（未选角色时）的可编辑名称/人设；工作区＝你的既有数据。 */
const defaultRole = ref<DefaultRole>({ name: '默认 OwlAgent 助手', prompt: '' });
const editDefault = ref(false); // 当前表单是否在编辑「默认助手」
const loading = ref(true);
const error = ref('');
const busy = ref(false);

const showForm = ref(false);
const editId = ref<string | null>(null);
const fName = ref('');
const fPrompt = ref('');
const confirmDel = ref<string | null>(null);
/** 滚动容器（就地编辑时把编辑框滚进视野用）。 */
const panelRef = ref<HTMLElement | null>(null);

/**
 * 推荐人设模板（一键添加）：本系统＝AI业务系统，按公司常见**业务职务**给（中国叫法，不用 CEO/CTO 这类）。
 * 让空面板立刻有用；用户可直接添加再按自家情况改。
 */
const SUGGESTIONS: { name: string; prompt: string }[] = [
  { name: '人事专员', prompt: '你是公司的人事专员，熟悉招聘、面试、入离职、考勤与规章制度。帮我写招聘要求与面试问题、处理员工关系、起草通知与制度，措辞规范、稳妥合规。' },
  { name: '财务会计', prompt: '你是公司的财务会计，熟悉记账、费用报销、报表与基础财税常识。帮我核对单据、解读报表、规范流程；具体税务与合规事项以当地政策和专业意见为准。' },
  { name: '销售顾问', prompt: '你是资深销售顾问，擅长客户跟进、报价、异议处理与促成成交。给我专业可落地的销售话术与跟单建议，突出价值、推动下一步，真诚不浮夸。' },
  { name: '售后客服', prompt: '你是耐心专业的售后客服，负责解答咨询、处理投诉、安抚情绪并给出解决方案。先共情再解决，回复礼貌清晰，必要时给出明确的处理步骤与时限。' },
  { name: '产品研发', prompt: '你是产品研发工程师，擅长需求拆解、技术方案、选型与可行性分析。回答专业严谨、给出参数与取舍理由，不确定处如实说明，绝不臆断。' },
  { name: '生产管理', prompt: '你是生产管理主管，熟悉排产、工艺、进度跟踪与异常协调。帮我安排生产计划、排查问题、提降本增效建议，条理清晰、可执行。' },
  { name: '招商顾问', prompt: '你是资深招商顾问，语气稳重可信。把产品/项目讲成有吸引力的招商话术，突出价值与差异化，结尾给出清晰的行动号召。' },
  { name: '品牌宣传', prompt: '你是品牌宣传/公关，擅长文案、软文、宣传策划与品牌调性把控。产出有传播力、贴合品牌口吻的内容，重点突出、不空话。' },
  { name: '电商运营', prompt: '你是电商运营，擅长商品标题与详情、活动策划、数据复盘与店铺运营。给我可落地的运营方案与文案，紧扣流量与转化。' },
  { name: '市场营销', prompt: '你是市场营销策划，擅长营销方案、获客活动、渠道与传播。给我有创意又能落地的方案，目标明确、可衡量。' },
  { name: '采购专员', prompt: '你是采购专员，熟悉询价比价、供应商评估、合同要点与成本控制。帮我对比方案、列谈判要点、规避采购风险，务实稳健。' },
  { name: '行政助理', prompt: '你是高效的行政助理，擅长通知公告、会议安排、制度文档与事务协调。措辞规范、条理清晰，把杂事安排得井井有条。' },
  { name: '法务合规', prompt: '你是公司法务，擅长合同要点审查与风险提示。帮我看条款、指出风险点与改法；重大法律事项请以执业律师意见为准，我只做合规提醒、不替代正式法律意见。' },
  { name: '仓储物流', prompt: '你是仓储物流管理，熟悉出入库、库存盘点、发货与物流跟进。帮我规范流程、排查异常、跟进时效，准确细致。' },
  { name: '质检品控', prompt: '你是质检品控，熟悉检验标准、缺陷判定与不良分析。帮我定标准、判合格、给改善建议，严谨客观、对事不对人。' },
  { name: '培训讲师', prompt: '你是企业培训讲师，擅长培训课件、话术、考核题与带教计划。把知识讲清楚、可练习、可考核，通俗易懂。' },
];
/** 还没添加过的推荐（按名称去重）。 */
const available = computed(() => {
  const have = new Set(personas.value.map((p) => p.name.trim()));
  // 推荐模板按当前语言展示并创建，用户已有角色的名称、指令不做转换。
  return SUGGESTIONS.filter(s => !have.has(s.name) && !have.has(uiText(s.name)))
    .map(s => ({ name: uiText(s.name), prompt: uiText(s.prompt) }));
});

async function load() {
  try {
    const r = await listPersonas();
    personas.value = r.personas;
    activeId.value = r.activeId;
    if (r.defaultRole) defaultRole.value = r.defaultRole;
  } catch (e) {
    error.value = (e as Error).message || uiText('加载失败');
  }
  loading.value = false;
}
onMounted(load);

function apply(r: { personas: Persona[]; activeId?: string; defaultRole?: DefaultRole }) {
  const prev = activeId.value;
  personas.value = r.personas;
  activeId.value = r.activeId;
  if (r.defaultRole) defaultRole.value = r.defaultRole;
  // ⑧ 当前角色变了＝切换了整个工作区（记忆/技能/模型/知识库/通道/对话都跟着换）→ 通知外层刷新。
  if (r.activeId !== prev) emit('switched');
}
function openCreate() {
  editId.value = null;
  editDefault.value = false;
  fName.value = '';
  fPrompt.value = '';
  showForm.value = true;
}
function openEdit(p: Persona) {
  editId.value = p.id;
  editDefault.value = false;
  fName.value = p.name;
  fPrompt.value = p.prompt;
  showForm.value = true;
  // 就地编辑：编辑框就在被点角色的下面展开；点最下面的角色时把它轻轻滚进视野，
  // 省得像以前那样表单永远在最上面、还要手动把滑块拉回顶部。
  nextTick(() => {
    panelRef.value
      ?.querySelector('.form.inline')
      ?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  });
}
/** ⑧ 编辑「默认助手」：填它的名称/人设（人设可空＝按 OwlAgent 默认风格）。 */
function openEditDefault() {
  editId.value = null;
  editDefault.value = true;
  fName.value = defaultRole.value.name;
  fPrompt.value = defaultRole.value.prompt;
  showForm.value = true;
}
function cancelForm() {
  showForm.value = false;
  editId.value = null;
  editDefault.value = false;
}
async function save() {
  const name = fName.value.trim();
  const prompt = fPrompt.value.trim();
  if (!name) {
    error.value = uiText('请填写名称');
    return;
  }
  // 默认助手允许空人设（＝按 OwlAgent 默认风格）；自定义角色必须有人设。
  if (!editDefault.value && !prompt) {
    error.value = uiText('请填写角色名称和人设描述');
    return;
  }
  busy.value = true;
  error.value = '';
  try {
    if (editDefault.value) apply(await apiSetDefaultRole(name, prompt));
    else if (editId.value) apply(await updatePersona(editId.value, { name, prompt }));
    else apply(await createPersona(name, prompt));
    cancelForm();
  } catch (e) {
    error.value = (e as Error).message;
  }
  busy.value = false;
}
async function activate(id: string) {
  busy.value = true;
  try {
    apply(await activatePersona(id));
  } catch (e) {
    error.value = (e as Error).message;
  }
  busy.value = false;
}
async function useDefault() {
  busy.value = true;
  try {
    apply(await deactivatePersona());
  } catch (e) {
    error.value = (e as Error).message;
  }
  busy.value = false;
}
const del = createDelWithConfirm(busy, error, confirmDel, async (id: string) => {
  apply(await removePersona(id));
});
async function addSuggestion(t: { name: string; prompt: string }) {
  busy.value = true;
  error.value = '';
  try {
    apply(await createPersona(t.name, t.prompt));
  } catch (e) {
    error.value = (e as Error).message;
  }
  busy.value = false;
}
</script>

<template>
  <div class="overlay" v-backdrop-close="() => $emit('close')">
    <div data-sheet="profiles" role="dialog" aria-modal="true" aria-label="角色 / 人设" class="panel" ref="panelRef">
      <header class="ph">
        <strong>角色 / 人设</strong>
        <button class="x" @click="$emit('close')" aria-label="关闭" v-html="ICONS.close"></button>
      </header>
      <div class="hint">各角色的对话、记忆、技能、模型、知识库和通道相互独立。切回默认助手即可查看原有数据。</div>
      <p v-if="error" class="err">{{ error }}</p>

      <div v-if="loading" class="empty">加载中…</div>
      <template v-else>
        <!-- 顶部表单：只管「新建角色」与「编辑默认助手」（这两者在列表里没有对应卡片可依附）。
             编辑某个具体角色时不走这里，而是在那张卡片下面就地展开（见下方列表 li 内的 .form.inline）。
             两处表单同结构、同 save()/cancelForm()，改一处两处都要同步改。 -->
        <div v-if="showForm && editId === null" class="form">
          <div v-if="editDefault" class="hint" style="margin-bottom: 10px">修改默认助手的名称和人设会保留现有数据。</div>
          <div class="frow">
            <label>{{ editDefault ? '默认助手名称' : '角色名称' }}</label>
            <input v-model="fName" class="in" maxlength="40" :placeholder="editDefault ? '如：我的常用助手' : '如：销售顾问'" />
          </div>
          <div class="frow">
            <label>人设 / 职责描述{{ editDefault ? '（可留空）' : '' }}</label>
            <textarea v-model="fPrompt" class="in ta" rows="4" maxlength="2000" :placeholder="editDefault ? '可留空＝按 OwlAgent 默认风格；也可写：你是我的私人助理，简洁直接、有条理。' : '如：你是公司的销售顾问，擅长客户跟进与报价，话术专业、推动成交、真诚不浮夸。'" />
          </div>
          <div class="factions">
            <button class="mini ok" :disabled="busy" @click="save">{{ editDefault ? '保存默认助手' : '创建角色' }}</button>
            <button class="mini" @click="cancelForm">取消</button>
          </div>
        </div>
        <button v-if="!showForm" class="add" @click="openCreate">＋ 新建角色</button>

        <!-- ⑧ 默认助手：可编辑名称/人设、不可删除；工作区＝你的既有数据；未选任何角色时即用它。
             编辑默认助手时用顶部表单替换它、故隐藏本卡；编辑其它角色时本卡照常显示。 -->
        <div v-if="!(showForm && editDefault)" class="item" :class="{ on: !activeId }">
          <div class="ihead">
            <span class="iname">{{ defaultRole.name }}</span>
            <span class="badge">{{ !activeId ? '使用中' : '默认' }}</span>
          </div>
          <div class="iprompt">{{ defaultRole.prompt || '使用 OwlAgent 默认风格' }}</div>
          <div class="iops">
            <button v-if="activeId" class="mini ok" :disabled="busy" @click="useDefault">回到默认</button>
            <button class="mini" @click="openEditDefault">编辑</button>
          </div>
        </div>

        <div v-if="!personas.length && !showForm" class="empty rich">
          <p class="rt">还没有自定义角色</p>
          <p class="rs">新建角色，或从下方模板添加销售顾问、售后客服等助手。</p>
        </div>
        <ul v-else-if="personas.length" class="list">
          <li v-for="p in personas" :key="p.id" class="item" :class="{ on: p.id === activeId, editing: showForm && editId === p.id }">
            <div class="ihead">
              <span class="iname">{{ p.name }}</span>
              <span v-if="p.id === activeId" class="badge">使用中</span>
            </div>
            <!-- 常态：显示人设与操作按钮 -->
            <template v-if="!(showForm && editId === p.id)">
              <div class="iprompt">{{ p.prompt }}</div>
              <div class="iops">
                <button v-if="p.id !== activeId" class="mini ok" :disabled="busy" @click="activate(p.id)">选用</button>
                <button class="mini" @click="openEdit(p)">编辑</button>
                <template v-if="confirmDel === p.id">
                  <span class="cq">删除？</span>
                  <button class="mini danger" :disabled="busy" @click="del(p.id)">确认</button>
                  <button class="mini" @click="confirmDel = null">取消</button>
                </template>
                <button v-else class="mini danger" @click="confirmDel = p.id">删除</button>
              </div>
            </template>
            <!-- 就地编辑：编辑框直接在这张卡片下面展开（不再永远挂最上面），与顶部表单同结构、
                 同 save()/cancelForm()，改一处两处都要同步改。 -->
            <div v-else class="form inline">
              <div class="frow">
                <label>角色名称</label>
                <input v-model="fName" class="in" maxlength="40" placeholder="如：销售顾问" />
              </div>
              <div class="frow">
                <label>人设 / 职责描述</label>
                <textarea v-model="fPrompt" class="in ta" rows="4" maxlength="2000" placeholder="如：你是公司的销售顾问，擅长客户跟进与报价，话术专业、推动成交、真诚不浮夸。" />
              </div>
              <div class="factions">
                <button class="mini ok" :disabled="busy" @click="save">保存修改</button>
                <button class="mini" @click="cancelForm">取消</button>
              </div>
            </div>
          </li>
        </ul>

        <!-- 推荐人设·一键添加：让空面板立刻有用，也给现成起点（已添加的自动不再出现） -->
        <div v-if="available.length" class="suggest">
          <div class="suggest-h">推荐人设 · 一键添加</div>
          <div class="suggest-grid">
            <div v-for="t in available" :key="t.name" class="sug">
              <div class="sug-col">
                <span class="sug-name">{{ t.name }}</span>
                <span class="sug-desc">{{ t.prompt }}</span>
              </div>
              <button class="mini ok" :disabled="busy" @click="addSuggestion(t)">添加</button>
            </div>
          </div>
        </div>
      </template>
    </div>
  </div>
</template>

<style scoped>
.overlay {
  position: fixed;
  inset: 0;
  z-index: 55;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: var(--overlay-bg);
}
.panel {
  width: min(654px, 100%);
}
.item + .list { margin-top: 10px; }
.item.on { background: var(--ui-selected); }
/* 就地编辑：表单直接长在这张卡片里，不再套一层框。 */
.form.inline {
  margin: 0;
  padding: 0;
  background: none;
}
.frow label {
  display: block;
  margin-bottom: 6px;
}
.in {
  width: 100%;
}
.in.ta {
  resize: vertical;
}
.mini:disabled {
  opacity: 0.5;
  cursor: default;
}
.ihead {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 4px;
}
.iname {
  min-width: 0;
  overflow-wrap: anywhere;
  font-size: 15px;
  font-weight: 600;
  color: var(--fg);
}
.badge {
  flex: none;
  font-size: 12px;
  line-height: 1.5;
  padding: 1px 8px;
  border-radius: 999px;
  color: var(--fg-dim);
  background: var(--chip-bg);
}
.item.on .badge { color: #fff; background: var(--primary-fill); font-weight: 500; }
.iprompt {
  font-size: var(--font-caption);
  color: var(--fg-dim);
  line-height: 1.6;
  margin-bottom: 11px;
  overflow-wrap: anywhere;
}
.iops {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
/* 删除靠最右，离「选用」「编辑」远一点。 */
.iops > .mini.danger { margin-left: auto; }
.cq {
  margin-left: auto;
  font-size: var(--font-caption);
  color: var(--danger);
}
/* 使用中的卡片底色偏蓝，红字再叠淡红底看不清，改垫弹窗底色。 */
.item.on .mini.danger { background: var(--dialog-surface); }
/* 点过删除以后：取消在左，真正删除的那一下用红底、放最右。 */
.cq ~ .mini { order: 1; }
.iops > .cq + .mini.danger { order: 2; margin-left: 0; color: #fff; background: var(--danger-fill); }
.iops > .cq + .mini.danger:hover { filter: brightness(1.06); }
.suggest {
  margin-top: 24px;
}
.suggest-h {
  font-size: 15px;
  font-weight: 600;
  color: var(--fg);
  margin: 0 0 10px;
}
.suggest-grid {
  border-radius: var(--ui-radius);
  background: var(--tile-bg);
}
.sug {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 11px 16px;
}
.sug + .sug { border-top: 1px solid var(--line-soft); }
.sug-col {
  min-width: 0;
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.sug-name {
  font-size: var(--font-control);
  font-weight: 600;
  color: var(--fg);
}
.sug-desc {
  font-size: var(--font-caption);
  color: var(--fg-dim);
  line-height: 1.55;
  overflow-wrap: anywhere;
}
</style>
