<script setup lang="ts">
import { ui as uiText, uiLocale } from '../i18n/ui';
import { onEnter } from '../utils/panelStack';
import { ref, computed, onMounted } from 'vue';
import {
  getToolCatalog,
  getToolSettings,
  putToolSettings,
  restoreToolFactory,
  getToolOverrides,
  putToolOverride,
  restoreToolOverride,
  type ToolUnit,
  type ToolSpec,
  type ToolKnob,
} from '../api/tools';
import { useAuthStore } from '../stores/auth';
import { listPlugins, type Plugin, getSystemModules, type SystemModuleCategory, listPresets, createPreset, deletePreset, applyPreset, type PluginPreset } from '../api/plugins';
import type { PanelPlugin } from '../panels/registry';
import { disabledPanels, setPanelEnabled, CORE_PANEL_KEYS, updateDisabledPanels } from '../panels/panel-prefs';
import { tooLightOnWhite } from '../utils/contrast';
import { ICONS } from '../utils/icons';

const emit = defineEmits<{ (e: 'close' | 'open-mcp'): void }>();
const auth = useAuthStore();
/** Part B（用户 2026-07-05·#438）：只有管理员能编辑工具本身（看运作过程 / 调出厂参数 / 恢复出厂）；普通用户只能开关。 */
const isAdmin = computed(() => auth.user?.role === 'admin');

const plugins = ref<Plugin[]>([]);
const loading = ref(true);
const error = ref('');

// —— 工具纳管（#437）——
const catalog = ref<ToolUnit[]>([]);
const disabled = ref<string[]>([]); // 当前角色关掉的能力单元 id
const toolBusy = ref(false);
/** 搜索词（2026-10-18 插件库改版：按名字/说明/id/分组过滤，与内置插件页同一手感）。 */
const search = ref('');
const query = computed(() => search.value.trim().toLowerCase());
function matches(...fields: (string | undefined)[]): boolean {
  return !query.value || fields.some(field => field?.toLowerCase().includes(query.value));
}
/** 按分组聚合（保持目录顺序·同类相邻）；带搜索词时只留命中的单元、空组不显示。 */
const groupedCatalog = computed(() => {
  const groups: { category: string; units: ToolUnit[] }[] = [];
  for (const u of catalog.value) {
    if (!matches(u.label, u.desc, u.id, u.category) &&
        !matches(uiText(u.label), uiText(u.desc), uiText(u.category))) continue;
    if (onlyOff.value && isOn(u.id)) continue; // 查看停用和隐藏项
    let g = groups.find((x) => x.category === u.category);
    if (!g) {
      g = { category: u.category, units: [] };
      groups.push(g);
    }
    g.units.push(u);
  }
  return groups;
});
const isOn = (id: string) => !disabled.value.includes(id);
async function toggleTool(id: string) {
  if (toolBusy.value || loading.value || !catalog.value.length) return;
  const prev = disabled.value;
  const next = prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id];
  disabled.value = next; // 乐观更新（先动界面）
  toolBusy.value = true;
  error.value = '';
  try {
    disabled.value = (await putToolSettings(next)).disabled;
  } catch (e) {
    disabled.value = prev; // 失败回滚，绝不留下与后端不一致的假象
    error.value = (e as Error).message;
  }
  toolBusy.value = false;
}

// —— 编辑工具·出厂参数覆盖（仅管理员·#438 Part C）——
// 说明书（每个工具的运作过程）＋可调安全项定义，全局一份（管理员为所有人重调）。普通用户看不到「编辑」入口。
const specs = ref<Record<string, ToolSpec>>({});
const overrides = ref<Record<string, Record<string, string | number>>>({});
const editUnit = ref<ToolUnit | null>(null); // 当前正在「编辑」的能力单元（null＝没开编辑框）
const editForm = ref<Record<string, string | number>>({}); // 可调项的工作副本
const editBusy = ref(false);
const confirmEditRestore = ref(false);
/** 当前编辑单元的说明书。 */
const editSpec = computed<ToolSpec | null>(() => (editUnit.value ? specs.value[editUnit.value.id] || null : null));
/** 该工具是否已被管理员调过出厂参数（据此显示「已调整」小标 + 决定「恢复出厂」可否点）。 */
function unitHasOverride(u: ToolUnit): boolean {
  const et = specs.value[u.id]?.engineTool;
  return !!(et && overrides.value[et] && Object.keys(overrides.value[et]).length);
}
/** 该工具是否开放可调项（否＝只展示运作过程 + 诚实「已锁定」说明）。 */
function unitEditable(u: ToolUnit): boolean {
  const s = specs.value[u.id];
  return !!(s && s.engineTool && (s.knobs || []).length);
}
function specHasOverride(s: ToolSpec | null): boolean {
  const et = s?.engineTool;
  return !!(et && overrides.value[et] && Object.keys(overrides.value[et]).length);
}
/** 当前编辑工具的颜色类可调项（用于「效果预览」；无颜色项＝不显示预览块）。 */
const colorKnobs = computed<ToolKnob[]>(() => (editSpec.value?.knobs || []).filter((k) => k.kind === 'color'));
/** 预览用字体名：取工作副本里的字体项（留空则回其出厂默认）；没有字体项＝空串（预览用系统默认）。 */
const previewFont = computed<string>(() => {
  const fk = (editSpec.value?.knobs || []).find((k) => k.kind === 'font');
  if (!fk) return '';
  const v = editForm.value[fk.key];
  return String(typeof v === 'string' && v.trim() ? v : fk.factory).trim();
});
/** 预览样例文字：从颜色项中文名里剥掉「Word / 颜色」，得到「一级标题」这样的示例词（纯展示·驱动于 knob·不写死）。 */
function knobSample(k: ToolKnob): string {
  return k.label.replace(/^Word\s*/i, '').replace(/颜色$/, '').trim() || k.label;
}
/** 当前编辑工具的「追加文本」类可调项（如生成图片的统一风格语）：用于预览它拼进最终提示词的样子。 */
const textKnobs = computed<ToolKnob[]>(() => (editSpec.value?.knobs || []).filter((k) => k.kind === 'text'));
/** 该追加文本项当前填了什么（去首尾空白）；空＝出厂不追加＝没什么可预览。 */
function textKnobValue(k: ToolKnob): string {
  const v = editForm.value[k.key];
  return typeof v === 'string' ? v.trim() : '';
}
/** 有任一追加文本项填了内容才显示「拼接示意」预览。 */
const hasTextPreview = computed<boolean>(() => textKnobs.value.some((k) => textKnobValue(k)));
/**
 * 该颜色项当前选的颜色，在白纸上是否太浅、标题可能看不清（对白底对比度 < 1.5·仅提醒不拦截，守「不能改坏」）。
 * 出厂三色（藏青 / 深蓝 / 暗金）对比度都远高于此阈值，绝不会误报；只有挑到接近白的浅色才提醒。
 * 亮度 / 对比度算法归到 utils/contrast（纯逻辑·已真跑钉死），此处只做「是不是颜色项」的界面判断。
 */
function colorTooLight(k: ToolKnob): boolean {
  if (k.kind !== 'color') return false;
  return tooLightOnWhite(colorVal(k));
}
/** 打开某工具的「编辑」：把当前覆盖值（没有则出厂默认）灌进工作副本。 */
function openToolEdit(u: ToolUnit) {
  editUnit.value = u;
  confirmEditRestore.value = false;
  const s = specs.value[u.id];
  const cur = (s?.engineTool && overrides.value[s.engineTool]) || {};
  const form: Record<string, string | number> = {};
  for (const k of s?.knobs || []) {
    // 有覆盖用覆盖、否则用出厂默认（让管理员在出厂基础上改，字段不空着）
    form[k.key] = cur[k.key] !== undefined ? cur[k.key] : k.factory;
  }
  editForm.value = form;
}
function closeToolEdit() {
  editUnit.value = null;
  confirmEditRestore.value = false;
}
/** 颜色输入框需要 #rrggbb；工作副本里存 6 位大写（无 #）。 */
function colorVal(k: ToolKnob): string {
  const v = editForm.value[k.key];
  const hex = String(typeof v === 'string' && v ? v : k.factory).replace(/^#/, '');
  return '#' + (/^[0-9a-fA-F]{6}$/.test(hex) ? hex : String(k.factory).replace(/^#/, ''));
}
function onColorInput(k: ToolKnob, e: Event) {
  editForm.value[k.key] = (e.target as HTMLInputElement).value.replace(/^#/, '').toUpperCase();
}
/** 该 knob 当前值是否真的和出厂不同（相同的不入库→跟随引擎出厂·「已调整」小标才诚实）。 */
function knobChanged(k: ToolKnob, v: string | number): boolean {
  if (k.kind === 'color') return String(v).replace(/^#/, '').toUpperCase() !== String(k.factory).replace(/^#/, '').toUpperCase();
  if (k.kind === 'int') return Number(v) !== Number(k.factory);
  return String(v).trim() !== String(k.factory).trim();
}
/** 保存：只把「真改了的」项提交（后端还会逐项净化·脏值回出厂）。 */
async function saveToolEdit() {
  const s = editSpec.value;
  if (!s?.engineTool) return;
  const payload: Record<string, string | number> = {};
  for (const k of s.knobs) {
    let v = editForm.value[k.key];
    if (v === undefined || v === null || v === '') continue; // 清空＝该项用出厂默认
    if (k.kind === 'int') {
      if (!Number.isFinite(Number(v))) continue;
      v = Number(v);
    } else {
      v = String(v);
    }
    if (knobChanged(k, v)) payload[k.key] = k.kind === 'color' ? String(v).replace(/^#/, '') : v;
  }
  editBusy.value = true;
  error.value = '';
  try {
    const res = await putToolOverride(s.engineTool, payload);
    overrides.value = { ...overrides.value, [s.engineTool]: res.overrides };
    closeToolEdit();
  } catch (e) {
    error.value = (e as Error).message;
  }
  editBusy.value = false;
}
/** 该工具恢复出厂：删掉它的覆盖（回到用户调好的引擎出厂默认）。 */
async function doRestoreToolEdit() {
  const s = editSpec.value;
  if (!s?.engineTool) return;
  editBusy.value = true;
  error.value = '';
  try {
    const res = await restoreToolOverride(s.engineTool);
    overrides.value = { ...overrides.value, [s.engineTool]: res.overrides };
    closeToolEdit();
  } catch (e) {
    error.value = (e as Error).message;
  }
  editBusy.value = false;
}

async function loadLegacy() {
  try {
    const result = await listPlugins();
    plugins.value = Array.isArray(result.plugins) ? result.plugins : [];
  } catch (e) {
    error.value = (e as Error).message || uiText('旧版插件记录读取失败');
  }
}
const catalogError = ref('');
async function loadTools() {
  loading.value = true;
  catalogError.value = '';
  try {
    const [cat, st] = await Promise.all([getToolCatalog(), getToolSettings()]);
    if (!Array.isArray(cat.catalog) || !Array.isArray(st.disabled)) throw new Error(uiText('工具数据不完整'));
    catalog.value = cat.catalog;
    disabled.value = st.disabled;
  } catch {
    catalogError.value = uiText('工具列表加载失败。');
  } finally {
    loading.value = false;
  }
}
async function loadOverrides() {
  // 说明书 + 出厂参数覆盖：仅管理员拉取（普通用户拉会 403·Part B），失败静默降级（编辑入口不显示）。
  if (isAdmin.value) {
    try {
      const ov = await getToolOverrides();
      specs.value = ov.specs ?? {};
      overrides.value = ov.overrides ?? {};
    } catch {
      /* 拿不到说明书（旧后端 / 非管理员）：不显示「编辑」入口，开关照常可用 */
    }
  }
}
// ⭐ 系统能力插件总览（用户 2026-08-15）：模型/工具/技能/会话/沙箱/存储/循环/调度/UI 十一大类全部能力插件。
const sysCats = ref<SystemModuleCategory[]>([]);
async function loadSys(): Promise<void> {
  try {
    const { modules } = await getSystemModules();
    sysCats.value = Array.isArray(modules) ? modules.filter(c => Array.isArray(c?.modules)) : [];
  } catch {
    /* 拉不到就收起这块（不影响工具/插件管理） */
  }
}
/** 全局插件按搜索词过滤（名字/说明/id/类别名），空组不显示——与上面工具卡片共用同一个搜索框。 */
const filteredSysCats = computed(() => {
  if (onlyOff.value) return [];
  if (!query.value) return sysCats.value;
  return sysCats.value
    .map((c) => ({
      ...c,
      modules: c.modules.filter((m) => matches(c.name, m.name, m.desc, m.id)),
    }))
    .filter((c) => c.modules.length > 0);
});
const props = defineProps<{ panels: PanelPlugin[] }>();
const panelItems = computed(() => props.panels.filter(p =>
  (!onlyOff.value || !panelOn(p.key)) && matches(p.label, p.key, p.hint, p.keywords)));
const hitCount = computed(() => panelItems.value.length
  + groupedCatalog.value.reduce((n, group) => n + group.units.length, 0)
  + filteredSysCats.value.reduce((n, group) => n + group.modules.length, 0));
const isCorePanel = (key: string): boolean => CORE_PANEL_KEYS.includes(key);
/** 核心面板永远算开（即便老数据里存过也忽略）。 */
const panelOn = (key: string): boolean => isCorePanel(key) || !disabledPanels.value.includes(key);
function togglePanel(key: string): void {
  if (!toolBusy.value) setPanelEnabled(key, !panelOn(key));
}


// —— 预设（2026-10-18·阶段③第一刀）：名字 + 一组「关掉的能力单元」，应用即写进当前角色的减法名单 ——
// —— 能力说明（2026-10-18）：普通用户看不到管理员那份「运作过程」说明书，至少要把「它做什么、碰什么」讲清楚 ——
const infoUnit = ref<ToolUnit | null>(null);
const openInfo = (u: ToolUnit): void => { infoUnit.value = u; };
const closeInfo = (): void => { infoUnit.value = null; };
/** 风险档的人话（与后端 ToolRisk 三档同口径）。 */
function riskText(u: ToolUnit): string {
  return u.risk === 'high' ? uiText('高危：会改删文件、操作电脑、跑命令或操作浏览器') : u.risk === 'medium' ? uiText('涉及隐私或外部计费：会看本机文件、看屏幕或查线索') : uiText('安全常用：只做生成与整理，不动系统');
}
/** 资源段的人话。 */
function capText(caps?: string[]): string {
  const map: Record<string, string> = { fs: uiText('读写你的文件'), net: uiText('访问网络'), proc: uiText('启动子进程') };
  const list = (caps || []).map((c) => map[c] || c);
  return list.length ? list.join(uiLocale.value === 'en' ? ', ' : '、') : uiText('不碰额外资源');
}

const presets = ref<PluginPreset[]>([]);

const newPresetName = ref('');
/** 当前生效的预设（2026-10-18 第二批）：**从状态推导**，不靠「上次点了谁」——
 *  开关集合与某条预设完全一致才高亮；手动改了就自动落到别的预设或不高亮，绝不假装还在预设里。 */
const matchedPreset = computed(() => {
  const cur = [...disabled.value].sort().join(',');
  const hit = presets.value.find((p) => [...(p.disabledUnits || [])].sort().join(',') === cur);
  return hit ? hit.id : '';
});
async function loadPresets(): Promise<void> {
  try {
    const result = await listPresets();
    presets.value = Array.isArray(result.presets) ? result.presets : [];
  } catch {
    /* 拉不到就少这一块（工具开关照常可用） */
  }
}
async function applyOne(id: string): Promise<void> {
  if (toolBusy.value || loading.value || !catalog.value.length) return;
  toolBusy.value = true;
  error.value = '';
  try {
    const r = await applyPreset(id);
    disabled.value = r.disabled;
    // 预设重版：模型那半没切成（服务商/模型已不在）要如实说，绝不假装整套都生效了
    if (r.modelApplied === false && r.modelError) error.value = r.modelError;
    if (r.modelApplied) { try { window.dispatchEvent(new CustomEvent('owlagent:model-changed')); } catch { /* 非浏览器环境 */ } }
  } catch (e) {
    error.value = (e as Error).message;
  }
  toolBusy.value = false;
}
async function savePreset(): Promise<void> {
  if (toolBusy.value || loading.value || !catalog.value.length) return;
  const name = newPresetName.value.trim();
  if (!name) return;
  toolBusy.value = true;
  error.value = '';
  try {
    const r = await createPreset({ name, disabledUnits: disabled.value });
    presets.value = r.presets;
    newPresetName.value = '';
  } catch (e) {
    error.value = (e as Error).message;
  }
  toolBusy.value = false;
}
async function removePreset(id: string): Promise<void> {
  if (toolBusy.value || loading.value || !catalog.value.length) return;
  toolBusy.value = true;
  error.value = '';
  try {
    presets.value = (await deletePreset(id)).presets;
  } catch (e) {
    error.value = (e as Error).message;
  }
  toolBusy.value = false;
}


// —— 已停用总览（2026-10-18）：一眼看到关了多少、只看关着的、一键全部恢复 ——
const onlyOff = ref(false); // 查看停用和隐藏项（工具 + 面板）
const offToolCount = computed(() => catalog.value.filter((u) => !isOn(u.id)).length);
const offPanelCount = computed(() => props.panels.filter((x) => !isCorePanel(x.key) && !panelOn(x.key)).length);
const confirmRestoreAll = ref(false);
async function restoreAll(): Promise<void> {
  if (toolBusy.value || loading.value) return;
  toolBusy.value = true;
  error.value = '';
  try {
    if (offToolCount.value) disabled.value = (await restoreToolFactory()).disabled;
    if (offPanelCount.value) {
      const visible = new Set(props.panels.map(p => p.key));
      updateDisabledPanels(disabledPanels.value.filter(key => !visible.has(key)));
    }
    onlyOff.value = false;
  } catch (e) {
    error.value = (e as Error).message;
  }
  toolBusy.value = false;
  confirmRestoreAll.value = false;
}

onMounted(() => {
  void loadTools();
  void loadLegacy();
  void loadOverrides();
  void loadSys();
  void loadPresets();
});
</script>

<template>
  <div class="overlay" v-backdrop-close="() => emit('close')">
    <div data-sheet="plugins" role="dialog" aria-modal="true" aria-label="插件" class="panel">
      <header class="ph">
        <strong>插件</strong>
        <button class="x" @click="emit('close')" aria-label="关闭" v-html="ICONS.close"></button>
      </header>
      <div class="hint plugin-hint">
        <span>工具开关仅对当前角色生效。</span>
        <button v-if="panelOn('mcp')" class="mini" @click="emit('open-mcp')">接入 MCP 工具</button>
      </div>
      <p v-if="error" class="err">{{ error }}</p>

      <div class="tsearch">
        <input v-model="search" class="tin" type="search" placeholder="搜索工具、面板和系统模块" aria-label="搜索插件" />
        <span v-if="query && !loading" class="tcount" role="status">{{ $ui('找到 {0} 项', [hitCount]) }}</span>
      </div>

      <div v-if="offToolCount || offPanelCount || onlyOff" class="ptools">
        <span class="pstat">{{ $ui('{0} 个工具已停用 · {1} 个面板已收起', [offToolCount, offPanelCount]) }}</span>
        <button class="mini" :class="{ on: onlyOff }" :aria-pressed="onlyOff" @click="onlyOff = !onlyOff">
          {{ onlyOff ? '显示全部' : '查看停用和隐藏项' }}
        </button>
        <template v-if="!loading && offToolCount + offPanelCount > 0">
          <template v-if="confirmRestoreAll">
            <span class="cq">{{ offToolCount ? (offPanelCount ? '启用工具并显示隐藏的面板？' : '启用已停用的工具？') : '显示隐藏的面板？' }}</span>
            <button class="mini" @click="confirmRestoreAll = false">取消</button>
            <button class="mini danger" :disabled="toolBusy" @click="restoreAll">确认</button>
          </template>
          <button v-else class="mini" @click="confirmRestoreAll = true">全部恢复</button>
        </template>
      </div>

      <p v-if="catalogError" class="err" role="alert">
        {{ catalogError }}<button class="mini" :disabled="loading" @click="loadTools">重试</button>
      </p>
      <div v-if="loading" class="empty">加载中…</div>
      <template v-else>
        <div v-if="!hitCount && !catalogError" class="empty" role="status">
          {{ query ? '没有匹配项，请换个关键词。' : '没有已停用的工具或收起的面板。' }}
        </div>
      <!-- 预设（2026-10-18·阶段③第一刀）：一键切一组开关；应用＝写当前角色的减法名单，随时可切回「全开」 -->
      <section v-if="catalog.length && presets.length && !onlyOff && !query" class="presets">
        <div class="thead">
          <strong>预设</strong>
          <span class="toffcount">保存常用组合，按任务切换</span>
        </div>
        <div class="preset-row">
          <div
            v-for="p in presets"
            :key="p.id"
            class="preset-chip"
            :class="{ on: matchedPreset === p.id }"
            role="button"
            tabindex="0"
            :aria-pressed="matchedPreset === p.id"
            :aria-disabled="toolBusy"
            :title="p.model ? '工具开关 ＋ 模型：' + p.model.model : '只切工具开关'"
            @click="applyOne(p.id)"
            @keydown.enter.self.prevent="applyOne(p.id)"
            @keydown.space.self.prevent="applyOne(p.id)"
          >
            <span class="preset-name">{{ p.builtin ? $ui(p.name) : p.name }}</span>
            <span v-if="p.builtin" class="preset-badge">内置</span>
            <button v-else class="preset-del" :aria-label="'删除预设 ' + p.name" title="删除这个预设" :disabled="toolBusy" @click.stop="removePreset(p.id)">×</button>
          </div>
          <input v-model="newPresetName" class="tin preset-input" maxlength="24" placeholder="把当前组合存为预设…" @keydown.enter="onEnter($event, savePreset)" />
          <button class="mini" :disabled="toolBusy || !newPresetName.trim()" @click="savePreset">保存</button>
        </div>
      </section>

      <!-- 系统能力（内置工具·#437）：全部内置工具按分组罗列、按角色开关、恢复出厂 -->
        <section v-if="groupedCatalog.length" class="tools">
          <div class="thead">
            <strong>系统能力</strong>
            <span class="toffcount">按当前角色保存</span>
          </div>
          <div class="thint">停用后，对话、外部通道和定时任务都将无法调用该工具。</div>

          <div v-for="g in groupedCatalog" :key="g.category" class="tgroup">
            <div class="tcat">{{ $ui(g.category) }}</div>
            <div class="tgrid">
              <div v-for="u in g.units" :key="u.id" class="tcard" :class="{ off: !isOn(u.id) }">
                <div class="tcard-head">
                  <span class="tname">{{ $ui(u.label) }}</span>
                  <span v-if="!isOn(u.id)" class="offbadge">已停用</span>
                  <span v-if="u.risk === 'high'" class="rbadge high">高危</span>
                  <span v-else-if="u.risk === 'medium'" class="rbadge med">涉及隐私</span>
                  <span v-if="isAdmin && unitHasOverride(u)" class="rbadge tuned">已调整</span>
                  <button
                    class="sw"
                    :class="{ on: isOn(u.id) }"
                    :disabled="toolBusy"
                    role="switch"
                    :aria-checked="isOn(u.id)"
                    :aria-label="isOn(u.id) ? $ui('关闭{0}', [$ui(u.label)]) : $ui('开启{0}', [$ui(u.label)])"
                    @click="toggleTool(u.id)"
                  >
                    <span class="knob"></span>
                  </button>
                </div>
                <div class="tdesc">{{ $ui(u.desc) }}</div>
                <div class="tcard-foot">
                  <span class="ttag">{{ u.id }}</span>
                  <!-- 编辑（仅管理员·Part B）：看运作过程 + 调可编辑工具的出厂参数 + 恢复出厂。
                       诚实标注：只有真能调的工具写「编辑」，其余只能看运作过程的写「查看」。 -->
                  <button v-if="isAdmin && specs[u.id]" class="tedit-btn" @click="openToolEdit(u)">
                    {{ unitEditable(u) ? '编辑' : '查看' }}
                  </button>
                  <button v-else class="tedit-btn" @click="openInfo(u)">说明</button>
                </div>
              </div>
            </div>
          </div>
          </section>

        <!-- 界面插件（2026-10-18）：面板注册表 26 项的唯一真源 → 每个面板一个开关；停用只是收起入口，随时可恢复 -->
        <section v-if="panelItems.length" class="panels">
          <div class="thead">
            <strong>界面插件</strong>
            <span class="toffcount">隐藏入口不会更改权限</span>
          </div>
          <div class="tgrid">
            <div v-for="p in panelItems" :key="p.key" class="tcard" :class="{ off: !panelOn(p.key) }">
              <div class="tcard-head">
                <span class="tname">{{ p.label }}</span>
                <span v-if="isCorePanel(p.key)" class="offbadge">固定</span>
                <span v-else-if="!panelOn(p.key)" class="offbadge">已收起</span>
                <button
                  v-if="!isCorePanel(p.key)"
                  class="sw"
                  :class="{ on: panelOn(p.key) }"
                  role="switch"
                  :aria-checked="panelOn(p.key)"
                  :aria-label="panelOn(p.key) ? $ui('收起{0}', [p.label]) : $ui('显示{0}', [p.label])"
                  :disabled="toolBusy"
                  @click="togglePanel(p.key)"
                >
                  <span class="knob"></span>
                </button>
              </div>
              <div class="tdesc">{{ p.hint }}</div>
            </div>
          </div>
        </section>

        <details v-if="filteredSysCats.length" class="syscats" :open="!!query">
          <summary>系统模块与运行状态</summary>
        <div v-for="c in filteredSysCats" :key="c.id" class="tgroup">
          <div class="tcat">{{ c.name }}<span class="syscat-count">{{ c.modules.length }} 项</span></div>
          <div class="tgrid">
            <div v-for="m in c.modules" :key="m.id" class="tcard">
              <div class="tcard-head">
                <span class="tname">{{ m.name }}</span>
              </div>
              <div v-if="m.state" class="tstate">{{ m.state }}</div>
              <div class="tdesc">{{ m.desc }}</div>
              <div class="tcard-foot">
                <span class="ttag">{{ m.id }}</span>
              </div>
            </div>
          </div>
        </div>
        </details>
        <details v-if="plugins.length && !query && !onlyOff" class="legacy">
          <summary>旧版扩展记录（{{ plugins.length }}）</summary>
          <p class="thint">这些记录仅供查阅，无法直接加载工具。如需使用外部工具，请接入 MCP 服务。</p>
          <ul>
            <li v-for="plugin in plugins" :key="plugin.id">{{ plugin.name }} · {{ plugin.version }} {{ plugin.description }}</li>
          </ul>
        </details>
      </template>
    </div>
  </div>

  <!-- 能力说明（人人可见·2026-10-18）：做什么、什么风险、会碰哪些资源、关掉会怎样——管理员那份「运作过程」之外的诚实兜底 -->
  <div v-if="infoUnit" class="overlay sub-overlay tedit-overlay" v-backdrop-close="closeInfo">
    <div class="tedit sub-card" role="dialog" aria-modal="true" :aria-label="$ui(infoUnit.label)">
      <header class="ph">
        <strong>{{ $ui(infoUnit.label) }}</strong>
        <button class="x" @click="closeInfo" aria-label="关闭" v-html="ICONS.close"></button>
      </header>
      <div class="tesec">
        <div class="tetitle">它做什么</div>
        <p class="tenote">{{ $ui(infoUnit.desc) }}</p>
      </div>
      <div class="tesec">
        <div class="tetitle">风险与资源</div>
        <p class="tenote">{{ $ui('{0}；会碰到的资源：{1}。', [riskText(infoUnit), capText(infoUnit.caps)]) }}</p>
      </div>
      <div class="tesec">
        <div class="tetitle">关掉它会怎样</div>
        <p class="tenote">AI 在对话、外部通道、定时任务里都不会再用它——代码与配置一字不删，随时开回来。</p>
      </div>
      <div class="tesec">
        <div class="tetitle">对应的内部工具</div>
        <p class="tenote">{{ infoUnit.tools.join(uiLocale === 'en' ? ', ' : '、') }}</p>
      </div>
      <div class="teactions factions">
        <button class="mini" @click="closeInfo">知道了</button>
      </div>
    </div>
  </div>

  <!-- 编辑工具·弹窗（仅管理员·#438 Part C）：看运作过程 + 调可编辑工具的出厂参数 + 逐工具恢复出厂 -->
  <div v-if="editUnit" class="overlay sub-overlay tedit-overlay" v-backdrop-close="closeToolEdit">
    <div class="tedit sub-card" role="dialog" aria-modal="true" :aria-label="$ui(editUnit.label)">
      <header class="ph">
        <strong>{{ $ui(editUnit.label) }}</strong>
        <button class="x" @click="closeToolEdit" aria-label="关闭" v-html="ICONS.close"></button>
      </header>

      <!-- 运作过程（说明书·人人管理员看得懂）-->
      <div class="tesec">
        <div class="tetitle">运作过程</div>
        <ol class="testeps">
          <li v-for="(s, i) in editSpec?.steps || []" :key="i">{{ s }}</li>
        </ol>
      </div>

      <!-- 可调项：仅两件安全工具（制作文档 / 生成图片）开放；其余诚实标注「已锁定」 -->
      <template v-if="editUnit && unitEditable(editUnit)">
        <div class="tesec">
          <div class="tetitle">可调整的参数</div>
          <p class="tenote">下面这些怎么填都不会把版面或生成效果搞坏。改完点「保存修改」对所有人生效；留空＝用出厂默认。</p>
          <div v-for="k in editSpec?.knobs || []" :key="k.key" class="tefield">
            <label>{{ k.label }}</label>
            <div class="tedesc">{{ k.desc }}</div>
            <!-- 颜色 -->
            <div v-if="k.kind === 'color'" class="tecolor">
              <input type="color" :value="colorVal(k)" @input="onColorInput(k, $event)" />
              <span class="tehex">{{ colorVal(k).toUpperCase() }}</span>
              <span class="tefactory">出厂 #{{ String(k.factory).toUpperCase() }}</span>
            </div>
            <!-- 字体 -->
            <input
              v-else-if="k.kind === 'font'"
              v-model="editForm[k.key]"
              class="in"
              :maxlength="k.max || 60"
              :placeholder="'出厂：' + k.factory"
            />
            <!-- 一段文本 -->
            <textarea
              v-else-if="k.kind === 'text'"
              v-model="editForm[k.key]"
              class="in ta"
              :maxlength="k.max || 2000"
              :placeholder="k.factory ? String(k.factory) : '留空＝不追加'"
            ></textarea>
            <!-- 整数（夹范围）-->
            <div v-else-if="k.kind === 'int'" class="teint">
              <input type="number" v-model.number="editForm[k.key]" class="in" :min="k.min" :max="k.max" />
              <span class="tefactory">出厂 {{ k.factory }}（范围 {{ k.min }}–{{ k.max }}）</span>
            </div>
            <!-- 温和提醒：选到接近白的浅色时，标题在白纸上可能看不清（只提醒不拦截·守「不能改坏」）-->
            <div v-if="k.kind === 'color' && colorTooLight(k)" class="tewarn">
              这个颜色在白纸上偏浅、标题可能看不清，建议挑深一点的。
            </div>
          </div>
        </div>

        <!-- 效果预览：按当前所选颜色 / 字体即时渲染标题样例（纯展示·不改任何生成逻辑；有颜色项才显示）-->
        <div v-if="colorKnobs.length" class="tesec tepreview">
          <div class="tetitle">效果预览</div>
          <p class="tenote">按你选的颜色与字体，在白纸上即时预览标题样子（文档就是白底，这样看颜色最准）；实际字号、版式由系统自动排版，这里只看配色与字体。</p>
          <div class="teprev-card">
            <div
              v-for="k in colorKnobs"
              :key="'pv-' + k.key"
              class="teprev-line"
              :style="{ color: colorVal(k), fontFamily: previewFont ? previewFont + ', sans-serif' : undefined }"
            >
              {{ knobSample(k) }}
            </div>
            <div
              class="teprev-body"
              :style="{ fontFamily: previewFont ? previewFont + ', sans-serif' : undefined }"
            >
              正文示例：这是一段用于预览默认字体效果的正文文字。
            </div>
          </div>
        </div>

        <!-- 拼接示意：追加文本类可调项（如生成图片的统一风格语）填了内容时，展示它接进最终提示词的样子（纯展示）-->
        <div v-if="hasTextPreview" class="tesec tepreview">
          <div class="tetitle">效果预览</div>
          <p class="tenote">您追加的这句，会自动接在 AI 为每张图写好的画面描述之后，一起发给生图模型。下面是拼接示意。</p>
          <div class="teprev-pcard">
            <template v-for="k in textKnobs" :key="'tp-' + k.key">
              <div v-if="textKnobValue(k)" class="teprev-pwrap">
                <div class="teprev-mock">（示例）AI 为这张图写好的画面描述……</div>
                <div class="teprev-suffix">＋ 统一追加：{{ textKnobValue(k) }}</div>
              </div>
            </template>
          </div>
        </div>

        <div class="teactions factions">
          <button class="mini ok" :disabled="editBusy" @click="saveToolEdit">保存修改</button>
          <template v-if="confirmEditRestore">
            <span class="cq">恢复该工具出厂设置？</span>
            <button class="mini" @click="confirmEditRestore = false">取消</button>
            <button class="mini danger" :disabled="editBusy" @click="doRestoreToolEdit">确认</button>
          </template>
          <button
            v-else
            class="mini"
            :disabled="editBusy || !specHasOverride(editSpec)"
            @click="confirmEditRestore = true"
          >
            恢复出厂
          </button>
          <button class="mini" :disabled="editBusy" @click="closeToolEdit">关闭</button>
        </div>
      </template>

      <!-- 无可调项：诚实说明为什么不开放改（不假装能改）-->
      <template v-else>
        <div class="tesec">
          <div class="telocked">{{ editSpec?.locked }}</div>
        </div>
        <div class="teactions factions">
          <button class="mini" @click="closeToolEdit">知道了</button>
        </div>
      </template>
    </div>
  </div>
</template>

<style scoped>
/* 说明和编辑弹窗与主面板并列，外层面板的遮罩样式到不了这里，自己写全。 */
.overlay {
  position: fixed;
  inset: 0;
  z-index: 55;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: clamp(8px, 2vw, 22px);
  background: var(--overlay-bg);
}
.tedit-overlay { z-index: 60; } /* 盖在插件面板之上，点空白只关自己 */
.panel { width: min(912px, 100%); }
.plugin-hint { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: space-between; }
.tsearch {
  position: sticky;
  top: 62px; /* 停在标题栏下面 */
  z-index: 2;
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 0 0 6px;
  padding-block: 6px;
  background: var(--dialog-surface);
}
.tin { flex: 1 1 auto; min-width: 0; }
.panel .tsearch .tin { border-color: transparent; border-radius: var(--button-radius); background-color: var(--chip-bg); padding-inline: 15px; }
.panel .tsearch .tin:focus-visible { border-color: color-mix(in srgb, var(--primary-fill) 70%, transparent); background-color: var(--input-bg); }
.tcount { flex: 0 0 auto; font-size: var(--font-caption); color: var(--fg-dim); }
.ptools { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin: 4px 0 10px; }
.pstat { margin-right: auto; font-size: var(--font-caption); color: var(--fg-dim); }
.mini:disabled { opacity: 0.5; cursor: default; }
.cq { font-size: var(--font-caption); color: var(--danger); }
.thead {
  display: flex;
  align-items: baseline;
  gap: 8px;
  flex-wrap: wrap; /* 窄屏时标题与说明各占一行 */
  margin-bottom: 6px;
}
.thead strong { margin-right: auto; font-size: 15px; font-weight: 600; color: var(--fg); }
.toffcount { font-size: var(--font-caption); color: var(--fg-dim); }
.thint { font-size: var(--font-caption); color: var(--fg-dim); line-height: 1.6; margin-bottom: 4px; }
.presets, .tools, .panels { margin: 14px 0 28px; }
.preset-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 10px; }
.preset-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 32px;
  padding: 4px 13px;
  border-radius: var(--button-radius);
  background: var(--chip-bg);
  color: var(--fg);
  font-size: var(--font-caption);
  cursor: pointer;
  user-select: none;
}
.preset-chip:hover { background: var(--chip-hover); }
.preset-chip.on { background: color-mix(in srgb, var(--primary-fill) 14%, transparent); color: var(--action-ink); font-weight: 600; }
.preset-badge { font-size: 12px; font-weight: 400; color: var(--fg-dim); }
.preset-del {
  display: grid;
  place-items: center;
  width: 22px;
  height: 22px;
  margin-right: -7px;
  padding: 0;
  border: none;
  border-radius: 50%;
  background: transparent;
  color: var(--fg-dim);
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
}
.preset-del:hover { background: var(--chip-hover); color: var(--fg); }
.preset-input { flex: 0 1 220px; }
.tgroup { margin-top: 2px; }
.tcat { margin: 16px 0 2px; font-size: var(--font-caption); font-weight: 600; color: var(--fg-dim); }
.syscat-count { margin-left: 8px; font-weight: 400; }
.tgrid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; margin: 8px 0 2px; }
.tcard { display: flex; flex-direction: column; gap: 6px; padding: 13px 15px; border-radius: var(--ui-radius); background: var(--tile-bg); }
.tcard-head { display: flex; align-items: center; gap: 7px; min-height: 24px; }
.tname { font-size: var(--font-control); font-weight: 600; color: var(--fg); }
.tcard-head .tname { margin-right: auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tcard-head .tname:lang(en) { white-space: normal; overflow-wrap: anywhere; }
.tcard.off .tname { color: var(--fg-dim); }
.offbadge, .rbadge { flex: 0 0 auto; padding: 1px 8px; border-radius: 999px; font-size: 12px; line-height: 1.6; }
.offbadge { color: var(--fg-dim); background: var(--chip-bg); }
.rbadge.high { color: var(--danger); background: color-mix(in srgb, var(--danger) 9%, transparent); }
.rbadge.med { color: var(--warn); background: color-mix(in srgb, var(--warn) 10%, transparent); }
.rbadge.tuned { color: var(--action-ink); background: color-mix(in srgb, var(--primary-fill) 12%, transparent); }
.tdesc { font-size: var(--font-caption); color: var(--fg-dim); line-height: 1.55; }
.tcard-foot { display: flex; align-items: center; gap: 8px; margin-top: auto; padding-top: 2px; }
.ttag {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--ui-mono);
  font-size: 12px;
  color: var(--fg-faint);
}
.tedit-btn {
  flex: none;
  min-height: 28px;
  margin-left: auto;
  padding: 3px 13px;
  border: 0;
  border-radius: var(--button-radius);
  background: var(--chip-bg);
  color: var(--fg);
  font-size: var(--font-caption);
  font-weight: 500;
  cursor: pointer;
}
.tedit-btn:hover { background: var(--chip-hover); }
.sw {
  position: relative;
  flex: 0 0 auto;
  width: 40px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: var(--switch-off);
  cursor: pointer;
  transition: background 0.18s;
}
.sw::after { content: ''; position: absolute; inset: -8px 0; } /* 手指点得准，看着不变大 */
.sw.on { background: var(--switch-on); }
.sw .knob {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 20px;
  height: 20px;
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 1px 3px #0000003d;
  transition: transform 0.18s;
}
.sw.on .knob { transform: translateX(16px); }
.sw:disabled { opacity: 0.55; cursor: default; }
/* Windows 高对比度模式会抹掉底色，补上边框和系统色，才看得见开关是开是关。 */
@media (forced-colors: active) {
  .sw { border: 1px solid ButtonText; }
  .sw.on { background: Highlight; }
  .sw .knob { top: 1px; left: 1px; background: ButtonText; }
}
summary { cursor: pointer; font-weight: 600; padding: 12px 0; }
.syscats, .legacy { border-top: 1px solid var(--line-soft); }
.legacy { overflow-wrap: anywhere; }
/* 模块的当前状态，长文案最多两行 */
.tstate {
  font-size: var(--font-caption);
  line-height: 1.55;
  color: var(--action-ink);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
/* —— 说明与编辑弹窗 —— */
.tedit { width: min(540px, 100%); }
.tesec + .tesec { margin-top: 20px; }
.tetitle { margin-bottom: 7px; font-size: var(--font-control); font-weight: 600; color: var(--fg); }
.testeps { margin: 0; padding-left: 20px; display: flex; flex-direction: column; gap: 6px; }
.testeps li { font-size: var(--font-control); color: var(--fg); line-height: 1.6; }
.tenote { margin: 0 0 12px; font-size: var(--font-caption); color: var(--fg-dim); line-height: 1.65; }
.tefield { margin-bottom: 16px; }
.tefield label { display: block; margin-bottom: 3px; font-size: var(--font-control); font-weight: 500; color: var(--fg); }
.tedesc { margin-bottom: 7px; font-size: var(--font-caption); color: var(--fg-dim); line-height: 1.55; }
.in { width: 100%; }
.ta { min-height: 64px; resize: vertical; }
.tecolor, .teint { display: flex; align-items: center; gap: 10px; }
.tecolor input[type='color'] {
  width: 46px;
  height: 30px;
  padding: 0;
  border: 1px solid var(--glass-border);
  border-radius: var(--control-radius);
  background: transparent;
  cursor: pointer;
}
.tehex { font-size: var(--font-caption); color: var(--fg); font-variant-numeric: tabular-nums; }
.tefactory { font-size: var(--font-caption); color: var(--fg-dim); }
.tewarn { margin-top: 6px; font-size: var(--font-caption); line-height: 1.55; color: var(--text-amber); }
.teint .in { width: 120px; }
.telocked { padding: 12px 14px; border-radius: var(--ui-radius); background: var(--tile-bg); font-size: var(--font-caption); color: var(--fg-dim); line-height: 1.7; }
/* 文档是白底，标题颜色只有放在白纸上预览才和成品一致。 */
.tepreview .teprev-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 16px 18px;
  border: 1px solid var(--line-soft);
  border-radius: var(--ui-radius);
  background: #ffffff;
}
.teprev-line { font-weight: 700; font-size: 15px; line-height: 1.3; }
.teprev-body {
  padding-top: 8px;
  border-top: 1px dashed #0000001f;
  font-size: var(--font-caption);
  color: #20242c; /* 与引擎正文墨同色，预览即成品 */
  line-height: 1.6;
}
/* 提示词拼接示意不是文档，跟着主题走 */
.teprev-pcard { display: flex; flex-direction: column; gap: 10px; padding: 14px 16px; border-radius: var(--ui-radius); background: var(--tile-bg); }
.teprev-pwrap { display: flex; flex-direction: column; gap: 8px; }
.teprev-mock { font-size: var(--font-caption); color: var(--fg-dim); line-height: 1.55; }
.teprev-suffix { padding-top: 8px; border-top: 1px solid var(--line-soft); font-size: var(--font-caption); color: var(--action-ink); line-height: 1.55; font-weight: 500; }
.teactions { align-items: center; margin-top: 20px; }
@media (max-width: 720px) {
  .tgrid { grid-template-columns: 1fr; }
}
@media (max-width: 700px) {
  .tsearch { top: 56px; }
}
@media (hover: none), (max-width: 700px) {
  .preset-chip, .tedit-btn { min-height: 40px; }
  .tecolor input[type='color'] { height: 40px; }
  .preset-del { width: 40px; height: 40px; margin: -4px -13px -4px -4px; }
}
@media (max-width: 520px) {
  .pstat { flex-basis: 100%; }
  .preset-input { flex: 1 1 150px; }
  .thead strong { white-space: nowrap; }
  /* 名称和开关占一行，徽标排到下一行，工具名才不会被挤得只剩几个字。 */
  .tcard-head { flex-wrap: wrap; }
  .tcard-head .tname { flex: 1 1 calc(100% - 60px); overflow-wrap: anywhere; white-space: normal; }
  .tcard-head .sw { order: 1; }
  .tcard-head :is(.offbadge, .rbadge) { order: 2; }
}
@media (max-height: 510px) {
  .tsearch { position: static; }
}
</style>
