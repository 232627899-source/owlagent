<script setup lang="ts">
import { ui as uiText } from '../i18n/ui';
import { ref, computed, onMounted } from 'vue';
import {
  getMemory,
  addMemory,
  updateMemory,
  removeMemory,
  clearMemory,
  setMemoryProfile,
  setMemoryImportant,
  exportMemory,
  exportSelectedMemory,
  previewImportMemory,
  importMemory,
  listArchivedMemory,
  restoreArchivedMemory,
  purgeArchivedMemory,
  consolidateMemory,
  type ArchivedMemoryItem,
  getAutoExtract,
  setAutoExtract,
  getRecallMode,
  setRecallMode,
  findNearDuplicates,
  removeNearDuplicates,
  getBrandStyle,
  PROFILE_CONFLICT_NAME,
  BRAND_STYLE_CONFLICT_NAME,
  BRAND_STYLE_REF,
  type MemoryList,
  type MemoryKind,
  type MemoryItem,
  type NearDupGroup,
  type RecallMode,
  setMemoryValidity,
  reclassifyMemory,
  type MemoryValidity,
} from '../api/memory';
// 模块D §6.4 通用导入导出面板（技能/知识/记忆三处复用，同一逻辑只留一处）。
import ImportExportPanel from './ImportExportPanel.vue';
// 模块E §7 / PRD §4.3：品牌风格是「记忆模块下的一个独立子功能」——作为本面板的一个子页嵌入（同一逻辑只留一处）。
import BrandStyleEditor from './BrandStyleEditor.vue';
// 文档格式（2026-10-17）：把正式文档那套版式（字体/字号/行距/目录/页边距/禁斜体）作为记忆下的第三个子页——可开关、可逐项改。
import DocFormatEditor from './DocFormatEditor.vue';
// PPT 格式（2026-10-22）：两套风格（浅色/深色）+ 各自 LOGO，作为记忆下的第四个子页。
import PptFormatEditor from './PptFormatEditor.vue';
import VideoFormatEditor from './VideoFormatEditor.vue';
import AnimationFormatEditor from './AnimationFormatEditor.vue';
// 体检/清理近义重复失败时的诚实提示（旧版程序＝去更新重启，绝不误报「不在了」当成「没有重复」）。
import { onEnter, onEscape } from '../utils/panelStack'; // 回车提交守卫（输入法候选词确认不误提交·七处同款已收口）
import { nearDupFailHint } from '../utils/memoryHint';
import type {
  NormalizedPreview,
  ImportResolution,
  ImportReceiptLike,
  SelectableItem,
  ExportablePackage,
  ResolutionOption,
} from '../api/import-export';
import { ICONS } from '../utils/icons';

defineEmits<{ (e: 'close'): void }>();
// 打开时可指定初始子页（命令面板「品牌风格」直达 brand 子页；默认进「记忆条目」）。
const props = withDefaults(defineProps<{ initialTab?: 'memory' | 'brand' | 'docformat' | 'ppt' | 'video' | 'animation' }>(), { initialTab: 'memory' });
const tab = ref<'memory' | 'brand' | 'docformat' | 'ppt' | 'video' | 'animation'>(props.initialTab);

const data = ref<MemoryList>({ facts: [], preferences: [], profile: '' });
// 用户画像（滚动摘要 / 自我进化产物）：查看 + 手动编辑。
const editingProfile = ref(false);
const profileDraft = ref('');
/** 整盘记忆为空（事实+偏好都没有）：走 15 篇式"温暖讲清 + 召唤"空状态，而不是冷冰冰两行"暂无"。 */
const isEmpty = computed(() => !data.value.facts.length && !data.value.preferences.length);
const loading = ref(true);
const error = ref('');
const busy = ref(false);
// 品牌风格（模块E §7）作为记忆包的一条单值项（§6.3）：仅在用户定制过才纳入选择性导出。
// 这里只读「是否已定制 + 体量估算」，配置在独立的「品牌风格」面板里改（同一逻辑只留一处）。
const brandCustomized = ref(false);
const brandSize = ref(0);
// editing 里带上 text（这条**改动前**的原正文）：同毫秒批量写入会撞同一个 at，单靠 kind+at 分不清同 at 的两条
//   （会两条一起进编辑态、保存也会改错条），故用「原正文」当身份，只让点中的那条进编辑、保存也精确定位。
const editing = ref<{ kind: MemoryKind; at: number; text: string } | null>(null);
const editText = ref('');
const draft = ref<Record<MemoryKind, string>>({ fact: '', preference: '' });
const confirmClear = ref(false);
// 记忆三·会话后台自动提取开关（2026-09-21 起默认开）：每轮对话结束会后台回顾，把你没让"记住"却值得长期记的稳定事实/偏好补记进来；不想要就关掉。
const autoExtract = ref(true);
const autoExtractBusy = ref(false);
// 记忆二·召回方式（角色级·2026-09-21 起默认融合）：关键词/语义/融合，准确度由低到高、速度由快到慢。语义/融合走随包本地固定嵌入(bge-small-zh)；
//   若在模型设置里给本角色配了云端向量模型，语义/融合的每轮召回自动摊给云端（上百人并发不挤本地一台）。与技能「匹配方式」同构、单一真相在后端。
const RECALL_MODES: { v: RecallMode; label: string; tip: string }[] = [
  { v: 'keyword', get label() { return uiText('关键词'); }, get tip() { return uiText('按字面命中挑本轮该用的记忆（最快·离线；同一件事换个说法时可能漏）'); } },
  { v: 'semantic', get label() { return uiText('语义'); }, get tip() { return uiText('按意思相近来挑，更懂换了说法的表达（离线略慢一点）；在模型设置里给本角色配了云端向量模型时自动改由云端来算（人多时不挤本地）。向量算不出时自动回落关键词，绝不卡住'); } },
  { v: 'hybrid', get label() { return uiText('融合'); }, get tip() { return uiText('字面与意思两种一起打分融合择优（兼顾准确与找得全·默认）；同样支持切云端向量模型，异常时自动回落关键词'); } },
];
const recallMode = ref<RecallMode>('hybrid');
const recallBusy = ref(false);

const groups = [
  { kind: 'fact' as MemoryKind, get label() { return uiText('已知事实'); }, list: 'facts' as const },
  { kind: 'preference' as MemoryKind, get label() { return uiText('偏好'); }, list: 'preferences' as const },
];

// 空状态的友好图标（书签 + 两道笔记线，寓意"记下来的小条目"）——单色 currentColor、与全局极简线性图标同调。
const MEM_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M7 3.5h10a1.5 1.5 0 0 1 1.5 1.5V20.5l-6.5-3.3L5.5 20.5V5a1.5 1.5 0 0 1 1.5-1.5z"/><path d="M9 8.5h6M9 11.5h4"/></svg>';

/** 品牌风格「是否已定制 + 体量估算」：决定选择性导出里是否列出「品牌风格」一项；取不到不影响记忆主流程，静默降级。
 *  子页改动后也复用它刷新，保证导出清单始终准确。 */
async function loadBrandStatus() {
  try {
    const bs = await getBrandStyle();
    brandCustomized.value = bs.customized;
    brandSize.value = bs.customized ? enc.encode(JSON.stringify(bs.style)).length : 0;
  } catch {
    brandCustomized.value = false;
  }
}
async function load() {
  try {
    data.value = await getMemory();
  } catch (e) {
    error.value = (e as Error).message || uiText('加载失败');
  }
  try {
    autoExtract.value = (await getAutoExtract()).enabled; // 读后台自动提取开关（取不到不影响记忆主流程·缺省开）
  } catch {
    autoExtract.value = true;
  }
  try {
    recallMode.value = (await getRecallMode()).mode || 'hybrid'; // 读本角色记忆召回方式（取不到不影响主流程·缺省融合）
  } catch {
    recallMode.value = 'hybrid';
  }
  await loadBrandStatus();
  loading.value = false;
}
onMounted(load);

/** 记忆二·切换本角色记忆召回方式（关键词/语义/融合）。乐观更新（选中即高亮）失败即回滚，绝不让状态与后端不一致。 */
async function setRecall(m: RecallMode) {
  if (recallBusy.value || recallMode.value === m) return;
  recallBusy.value = true;
  const prev = recallMode.value;
  recallMode.value = m;
  try {
    recallMode.value = (await setRecallMode(m)).mode || 'keyword';
  } catch (e) {
    recallMode.value = prev;
    error.value = (e as Error).message || uiText('设置失败');
  }
  recallBusy.value = false;
}

/** 记忆三·一键开/关"会话后台自动提取"。乐观更新失败即回滚，绝不让开关状态与后端不一致。 */
async function toggleAutoExtract() {
  if (autoExtractBusy.value) return;
  autoExtractBusy.value = true;
  const next = !autoExtract.value;
  try {
    autoExtract.value = (await setAutoExtract(next)).enabled;
  } catch (e) {
    error.value = (e as Error).message || uiText('设置失败');
  }
  autoExtractBusy.value = false;
}
/** 品牌风格子页改动后：重新评估「是否已定制 + 体量」，让选择性导出列表保持准确。 */
function onBrandChanged() {
  void loadBrandStatus();
}

// —— #432·清理近义重复：#431 只拦「新的」重复自动记，此前已积累的旧重复用这里挑出来、逐条勾选确认后再删（绝不自动删）——
const ndOpen = ref(false); // 是否展开体检区
const ndRan = ref(false); // 是否已体检过（区分「没找到」与「还没检」）
const ndLoading = ref(false);
const ndBusy = ref(false); // 删除进行中
const ndMethod = ref<'vector' | 'token'>('token');
const ndGroups = ref<NearDupGroup[]>([]);
const ndChecked = ref<Set<string>>(new Set()); // 勾选待删的 key 集（key = kind:at:正文）
const ndError = ref('');
const ndConfirm = ref(false);

// 勾选 key 带上**正文**：同毫秒批量写入会撞同一个 at（近义重复尤其容易同 at），只用 kind:at 会让两条同 at 的
//   记忆共用一个 key、勾一条等于勾了另一条、复选框分不开。加正文后每条独立可选（同一 kind 内正文互不相同 → key 唯一）。
function ndKey(kind: MemoryKind, at: number, text: string): string {
  return kind + ':' + at + ':' + text;
}
const ndSelectedCount = computed(() => ndChecked.value.size);

/** 体检：挑出意思相同、只是换了说法的旧记忆，成组列出（只读、绝不删）。 */
async function runNearDup() {
  if (ndLoading.value) return;
  ndOpen.value = true;
  ndLoading.value = true;
  ndError.value = '';
  ndConfirm.value = false;
  try {
    const r = await findNearDuplicates();
    ndGroups.value = r.groups;
    ndMethod.value = r.method;
    ndChecked.value = new Set();
    ndRan.value = true;
  } catch (e) {
    // 体检是「扫一整批记忆」，失败绝不能显示「要找的内容已经不在了」（会被读成"没有重复"）。按真实原因说人话。
    const err = e as { status?: number; message?: string };
    ndError.value = nearDupFailHint(err.status, err.message || uiText('体检没能完成，请稍后再试。'));
  }
  ndLoading.value = false;
}
/** 勾/取消勾一条「待删」（整份替换 Set 触发刷新）。 */
function ndToggle(kind: MemoryKind, at: number, text: string) {
  const k = ndKey(kind, at, text);
  const s = new Set(ndChecked.value);
  if (s.has(k)) s.delete(k);
  else s.add(k);
  ndChecked.value = s;
}
/** 一组里「只保留建议这条、其余勾上待删」——只是帮你勾，最终仍需点确认才真的删（绝不立即删）。 */
function ndSelectOthers(g: NearDupGroup) {
  const s = new Set(ndChecked.value);
  for (const it of g.items) {
    const k = ndKey(it.kind, it.at, it.text);
    if (it.keepSuggested) s.delete(k);
    else s.add(k);
  }
  ndChecked.value = s;
}
/** 校验：绝不允许把某一组「全勾删」（每组至少保留一条）。返回被全勾的那组或 null。 */
function ndFullySelectedGroup(): NearDupGroup | null {
  for (const g of ndGroups.value) {
    if (g.items.length && g.items.every((it) => ndChecked.value.has(ndKey(it.kind, it.at, it.text)))) return g;
  }
  return null;
}
/** 确认删除：只删勾选中的这几条；每组至少留一条；删完自动重体检，面板与库保持一致。 */
async function ndApply() {
  if (!ndSelectedCount.value || ndBusy.value) return;
  if (ndFullySelectedGroup()) {
    ndError.value = uiText('每组至少保留一条——请在整组里留下你要保留的那条，再删其余。');
    ndConfirm.value = false;
    return;
  }
  ndBusy.value = true;
  ndError.value = '';
  try {
    const targets: Array<{ kind: MemoryKind; at: number; text: string }> = [];
    for (const g of ndGroups.value)
      for (const it of g.items)
        if (ndChecked.value.has(ndKey(it.kind, it.at, it.text))) targets.push({ kind: it.kind, at: it.at, text: it.text });
    const r = await removeNearDuplicates(targets);
    data.value = r.list; // 服务端为准，刷新主列表
    ndConfirm.value = false;
    ndBusy.value = false;
    await runNearDup(); // 删完再体检一遍（可能还有别的组），保持一致
    return;
  } catch (e) {
    // 同理：清理失败（尤其旧版程序没这功能→404）也别说「不在了」，如实指向更新/重启。
    const err = e as { status?: number; message?: string };
    ndError.value = nearDupFailHint(err.status, err.message || uiText('清理没能完成，请稍后再试。'));
  }
  ndBusy.value = false;
}

// —— 归档与整并（2026-09-21·「记忆满了整并不淘汰」）：存储满 200 条不再删最旧的，溢出的进归档（可看 / 恢复 / 彻底删）；
//    「整并」用你自己的模型把意思相同的几条合成一条，原句归档（可恢复）。归档的一律不注入不召回。——
const arOpen = ref(false);
const arLoading = ref(false);
const arBusy = ref(false);
const arItems = ref<ArchivedMemoryItem[]>([]);
const arError = ref('');
const arNote = ref('');
const arConfirm = ref<string | null>(null); // 彻底删除的行内二次确认（key = at:正文）
const arKey = (it: ArchivedMemoryItem) => it.at + ':' + it.text;
const arReasonLabel = (it: ArchivedMemoryItem) => (it.reason === 'consolidated' ? uiText('已整并进另一条') : it.reason === 'manual' ? uiText('手动归档') : uiText('存储满了溢出'));
async function loadArchived() {
  arOpen.value = true;
  arLoading.value = true;
  arError.value = '';
  try {
    arItems.value = (await listArchivedMemory()).items.sort((a, b) => b.archivedAt - a.archivedAt);
  } catch (e) {
    arError.value = (e as Error).message || uiText('归档没能读出来，请稍后再试。');
  }
  arLoading.value = false;
}
async function restoreOne(it: ArchivedMemoryItem) {
  if (arBusy.value) return;
  arBusy.value = true;
  arError.value = '';
  try {
    const r = await restoreArchivedMemory(it.at, it.text);
    data.value = r.list; // 服务端为准：恢复的那条回到在册表
    arItems.value = arItems.value.filter((x) => arKey(x) !== arKey(it));
    arNote.value = uiText('已恢复「{0}{1}」', [it.text.slice(0, 24), it.text.length > 24 ? '…' : '']);
  } catch (e) {
    arError.value = (e as Error).message || uiText('恢复没能完成。');
  }
  arBusy.value = false;
}
async function purgeOne(it: ArchivedMemoryItem) {
  if (arBusy.value) return;
  arBusy.value = true;
  arError.value = '';
  try {
    await purgeArchivedMemory(it.at, it.text);
    arItems.value = arItems.value.filter((x) => arKey(x) !== arKey(it));
    arConfirm.value = null;
  } catch (e) {
    arError.value = (e as Error).message || uiText('删除没能完成。');
  }
  arBusy.value = false;
}
/** 整并：让你自己的模型把意思相同的几条合成一条（原句归档、可恢复）；回执一句人话直接显示。 */
async function consolidate() {
  if (arBusy.value) return;
  arBusy.value = true;
  arError.value = '';
  arNote.value = uiText('正在让模型把意思相同的记忆合并…');
  try {
    const r = await consolidateMemory();
    arNote.value = r.note;
    if (r.merged) {
      await load(); // 在册表变了（合成句进来、原句出去）
      if (arOpen.value) await loadArchived();
    }
  } catch (e) {
    const err = e as { status?: number; message?: string };
    arNote.value = '';
    arError.value = err.status === 503 ? uiText('整并需要接上模型链：请更新并重启一次程序后再试。') : err.message || uiText('整并没能完成，请稍后再试。');
  }
  arBusy.value = false;
}

function startEdit(kind: MemoryKind, it: MemoryItem) {
  editing.value = { kind, at: it.at, text: it.text }; // 记住原正文当身份（防同 at 撞条）
  editText.value = it.text;
  error.value = '';
}
function cancelEdit() {
  editing.value = null;
  editText.value = '';
}
/** 回车提交守卫：中文输入法用回车「确认候选词」时不该当成"添加/保存"（与主输入框同款：isComposing 为现代标准、
 *  keyCode===229 兜底）。这里记的是整句中文事实/偏好，最容易半截被回车提交掉。 */
async function saveEdit() {
  if (!editing.value || !editText.value.trim()) return;
  busy.value = true;
  try {
    // 带上原正文 editing.text 消歧：同 at 多条也改中用户真正点的那条，绝不改错旁条。
    const r = await updateMemory(editing.value.kind, editing.value.at, editText.value.trim(), editing.value.text);
    data.value = r.list;
    cancelEdit();
  } catch (e) {
    error.value = (e as Error).message;
  }
  busy.value = false;
}
async function del(kind: MemoryKind, at: number, text: string) {
  busy.value = true;
  try {
    const r = await removeMemory(kind, at, text); // 带正文消歧：同 at 多条也删中用户真正点的那条
    data.value = r.list;
  } catch (e) {
    error.value = (e as Error).message;
  }
  busy.value = false;
}
// —— 时效 / 情境（2026-09-21·用户「不能张冠李戴」）——
//    每条记忆三选一：长期（缺省，什么都不标）/ 一事一议（只在记下它的那次对话、或你再提到那件事时才用）/ 有时限（到期不用）。
//    改法：点条目上的时效标签（长期条目是一颗淡淡的「时效」小字）弹出三选一；一事一议要填「关于哪件事」，有时限要填到期。
const spanEditing = ref<{ kind: MemoryKind; at: number; text: string; validity: MemoryValidity; topic: string; validUntil: string } | null>(null);
const reclassNote = ref('');
function fmtDay(ms: number): string {
  const d = new Date(ms);
  const p = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
function expired(it: MemoryItem): boolean {
  return it.validity === 'temporal' && typeof it.validUntil === 'number' && Date.now() > it.validUntil;
}
/** 条目上的时效标签：长期不标（绝大多数是长期，标了只会乱）；有时限过期了标「已过期」。 */
function spanLabel(it: MemoryItem): string {
  if (it.validity === 'temporal' && typeof it.validUntil === 'number') {
    return expired(it) ? uiText('已过期（到 {0}）', [fmtDay(it.validUntil)]) : uiText('有效到 {0}', [fmtDay(it.validUntil)]);
  }
  if (it.validity === 'situational') return it.topic ? uiText('一事一议·{0}', [it.topic]) : uiText('一事一议·仅那次对话');
  return '';
}
/** 这条记忆是不是正在改时效（改时效那组控件独占一行放在行尾，见模板注释）。 */
function isSpanEditing(kind: MemoryKind, it: MemoryItem): boolean {
  const e = spanEditing.value;
  return !!e && e.kind === kind && e.at === it.at && e.text === it.text;
}
function startSpan(kind: MemoryKind, it: MemoryItem) {
  spanEditing.value = {
    kind, at: it.at, text: it.text,
    validity: it.validity || 'durable',
    topic: it.topic || '',
    validUntil: typeof it.validUntil === 'number' ? fmtDay(it.validUntil) : '',
  };
}
async function saveSpan() {
  const e = spanEditing.value;
  if (!e) return;
  if (e.validity === 'situational' && !e.topic.trim()) { error.value = uiText('一事一议要写清关于哪件事（比如「张总报价单」）'); return; }
  if (e.validity === 'temporal' && !e.validUntil.trim()) { error.value = uiText('有时限要填到期日'); return; }
  busy.value = true;
  try {
    // 只发这一档用得上的字段：改回长期时不把旧话题 / 旧日期一起带回去
    const r = await setMemoryValidity(e.kind, e.at, {
      validity: e.validity,
      topic: e.validity === 'situational' ? e.topic.trim() || undefined : undefined,
      validUntil: e.validity === 'temporal' ? e.validUntil.trim() || undefined : undefined,
    }, e.text);
    if (!r.ok) error.value = uiText('没改成：到期日认不出来，换个写法（如 2026-09-26）');
    data.value = r.list;
    if (r.ok) spanEditing.value = null;
  } catch (err) {
    error.value = (err as Error).message;
  }
  busy.value = false;
}
/** 旧记忆按时效整理（确定性·只标不删）：改了哪几条列在面板顶上，看一眼就行。 */
async function reclassify() {
  busy.value = true;
  try {
    const r = await reclassifyMemory();
    data.value = r.list;
    reclassNote.value = r.changed.length
      ? uiText('按时效整理了 {0} 条（只加了标签，一条没删）：', [r.changed.length]) + r.changed.map((c) => `「${c.text.slice(0, 18)}${c.text.length > 18 ? '…' : ''}」→ ${c.label}`).join('；')
      : uiText('没有需要改的：现有记忆里没发现带明确日期或「这次 / 这单」口吻的条目。');
  } catch (err) {
    error.value = (err as Error).message;
  }
  busy.value = false;
}
async function toggleImportant(kind: MemoryKind, it: MemoryItem) {
  busy.value = true;
  try {
    const r = await setMemoryImportant(kind, it.at, !it.imp, it.text); // 带正文消歧：同 at 多条也标中用户真正点的那条
    data.value = r.list;
  } catch (e) {
    error.value = (e as Error).message;
  }
  busy.value = false;
}
async function add(kind: MemoryKind) {
  const text = draft.value[kind].trim();
  if (!text) return;
  busy.value = true;
  try {
    const r = await addMemory(kind, text);
    data.value = r.list;
    draft.value[kind] = '';
  } catch (e) {
    error.value = (e as Error).message;
  }
  busy.value = false;
}
async function clearAll() {
  busy.value = true;
  try {
    const r = await clearMemory();
    data.value = r.list;
    confirmClear.value = false;
  } catch (e) {
    error.value = (e as Error).message;
  }
  busy.value = false;
}
function startEditProfile() {
  profileDraft.value = data.value.profile || '';
  editingProfile.value = true;
  error.value = '';
}
function cancelProfile() {
  editingProfile.value = false;
  profileDraft.value = '';
}
async function saveProfile() {
  busy.value = true;
  try {
    const r = await setMemoryProfile(profileDraft.value.trim());
    data.value = r.list;
    editingProfile.value = false;
  } catch (e) {
    error.value = (e as Error).message;
  }
  busy.value = false;
}

// —— 模块D §6.3/§6.4：记忆接入通用导入导出面板 ——
//   可导出项：事实(fact:<at>)、偏好(preference:<at>)、用户画像(profile)；离散条目追加式·永不冲突，
//   只有单值「用户画像」可能冲突——故裁决只给「覆盖 / 保留现有」二选一（§6.3），与知识/技能的三选不同。
const enc = new TextEncoder();
const memItems = computed<SelectableItem[]>(() => {
  const out: SelectableItem[] = [];
  for (const f of data.value.facts) out.push({ id: 'fact:' + f.at, name: f.text, size: enc.encode(f.text).length });
  for (const p of data.value.preferences) out.push({ id: 'preference:' + p.at, name: p.text, size: enc.encode(p.text).length });
  if (data.value.profile && data.value.profile.trim())
    out.push({ id: 'profile', name: PROFILE_CONFLICT_NAME, size: enc.encode(data.value.profile).length });
  // 品牌风格（§7）：单值项，仅在已定制过时列出（与画像一样冲突时按 覆盖/保留现有 二选一）。
  if (brandCustomized.value) out.push({ id: BRAND_STYLE_REF, name: BRAND_STYLE_CONFLICT_NAME, size: brandSize.value });
  return out;
});
const memCanExport = computed(() => memItems.value.length > 0);
// 画像单值冲突：覆盖 / 保留现有（§6.3 二选一）；默认保留现有最稳，用户再决定是否覆盖。
const memResolutionOptions: ResolutionOption[] = [
  { value: 'overwrite', get label() { return uiText('覆盖'); } },
  { value: 'skip', get label() { return uiText('保留现有'); } },
];
/** 适配·全部导出（MemoryPackage 结构上满足 ExportablePackage）。 */
function memExportAll(): Promise<ExportablePackage> {
  return exportMemory();
}
/** 适配·选择性导出所选记忆项 ref。 */
function memExportSelected(ids: string[]): Promise<ExportablePackage> {
  return exportSelectedMemory(ids);
}
/** 适配·导入预扫描：把记忆项归一成通用面板的 name（画像＝「用户画像」，离散条目无显示名），counts/conflictNames 透传。 */
async function memPreview(pkg: unknown): Promise<NormalizedPreview> {
  const pv = await previewImportMemory(pkg);
  return {
    items: pv.items.map((it) => ({ name: it.name || '', status: it.status, existingLen: it.existingLen, incomingLen: it.incomingLen })),
    counts: pv.counts,
    conflictNames: pv.conflictNames,
  };
}
/** 适配·按裁决导入（MemoryImportResult 含 result，结构上满足回执形状）。 */
function memRunImport(pkg: unknown, resolution?: ImportResolution): Promise<ImportReceiptLike> {
  return importMemory(pkg, resolution);
}
/** 导入成功后：服务端为唯一真相，重新拉一遍记忆列表。 */
function onMemImported() {
  void load();
}
</script>

<template>
  <div class="overlay" v-backdrop-close="() => $emit('close')">
    <div data-sheet="memory" class="panel" role="dialog" aria-modal="true" aria-label="我的记忆">
      <header class="ph">
        <strong>我的记忆</strong>
        <button class="x" @click="$emit('close')" aria-label="关闭" v-html="ICONS.close"></button>
      </header>

      <!-- 子页切换：记忆条目 ｜ 品牌风格（PRD §4.3「品牌风格是记忆模块下的一个独立子功能」）-->
      <div class="tabs" role="tablist" aria-label="记忆与偏好">
        <button class="tab" :class="{ on: tab === 'memory' }" role="tab" :aria-selected="tab === 'memory'" @click="tab = 'memory'">记忆条目</button>
        <button class="tab" :class="{ on: tab === 'brand' }" role="tab" :aria-selected="tab === 'brand'" @click="tab = 'brand'">品牌风格</button>
        <button class="tab" :class="{ on: tab === 'ppt' }" role="tab" :aria-selected="tab === 'ppt'" data-testid="ppt-tab" @click="tab = 'ppt'">PPT 格式</button>
        <button class="tab" :class="{ on: tab === 'docformat' }" role="tab" :aria-selected="tab === 'docformat'" data-testid="docformat-tab" @click="tab = 'docformat'">文档格式</button>
        <button class="tab" :class="{ on: tab === 'video' }" role="tab" :aria-selected="tab === 'video'" data-testid="video-tab" @click="tab = 'video'">视频格式</button>
        <button class="tab" :class="{ on: tab === 'animation' }" role="tab" :aria-selected="tab === 'animation'" data-testid="animation-tab" @click="tab = 'animation'">三维动画</button>
      </div>

      <!-- 品牌风格子页：嵌入独立编辑器；改动后刷新「是否已定制」让选择性导出保持准确 -->
      <BrandStyleEditor v-if="tab === 'brand'" @changed="onBrandChanged" />
      <!-- 文档格式子页（2026-10-17）：独立的版式编辑器；关着＝出稿完全按旧版式（零行为变化） -->
      <DocFormatEditor v-else-if="tab === 'docformat'" />
      <!-- PPT 格式子页（2026-10-22）：两套风格 + 各自 LOGO；关着＝引擎照旧 -->
      <PptFormatEditor v-else-if="tab === 'ppt'" />
      <VideoFormatEditor v-else-if="tab === 'video'" />
      <!-- 三维动画子页：内置三维动画插件的默认做法 + 组件是否就绪 -->
      <AnimationFormatEditor v-else-if="tab === 'animation'" />

      <!-- 记忆条目子页 -->
      <template v-else>
      <p v-if="error" class="err">{{ error }}</p>

      <div v-if="loading" class="empty">加载中…</div>
      <template v-else>
        <!-- 记忆三·会话后台自动提取（一键开关·2026-09-21 起默认开）：开了之后，AI 会在每轮对话结束后台回顾，把你没明说"记住"、却值得长期记的稳定事实/偏好悄悄补记进来（去重、不打扰）。 -->
        <section class="auto-extract" :class="{ on: autoExtract }">
          <div class="ae-text">
            <div class="ae-title">自动记住对话里的要点</div>
            <div class="ae-desc">对话结束后提取称呼、偏好和项目背景，可逐条删除。</div>
          </div>
          <button
            aria-label="自动记住对话里的要点" class="ae-switch"
            role="switch"
            :aria-checked="autoExtract"
            :disabled="autoExtractBusy"
            :title="autoExtract ? '点击关闭自动提取' : '点击开启自动提取'"
            @click="toggleAutoExtract"
          >
            <span class="knob"></span>
          </button>
        </section>

        <details class="memory-tools">
          <summary>记忆设置与整理<span>召回方式、去重与归档</span></summary>
          <!-- 记忆二·召回方式（角色级·2026-09-21 起默认融合）：决定「每轮对话该翻出哪些记忆注入」用什么方式挑——关键词按字面、语义按意思、融合两者兼顾；准确度由低到高、速度由快到慢。语义/融合默认走随包本地向量模型；在模型设置里给本角色配了云端向量模型，则自动改由云端来算（上百人一起用时不挤本地一台）。 -->
          <section class="recall-mode" :class="{ on: recallMode !== 'keyword' }">
            <div class="rm-text">
              <div class="rm-title">记忆召回方式</div>
              <div class="rm-desc">「融合」兼顾关键词和语义。「关键词」可离线查找原词。
                <details><summary>语义匹配如何处理数据</summary>语义和融合模式优先使用当前角色配置的云端向量模型。未配置时在本机计算，计算失败时改用关键词。已过期和仅限单次对话的记忆不参与语义召回。</details>
              </div>
            </div>
            <div class="rm-chips">
              <button
                v-for="m in RECALL_MODES"
                :key="m.v"
                type="button"
                class="rm-chip"
                :aria-pressed="recallMode === m.v"
                :class="{ on: recallMode === m.v }"
                :disabled="recallBusy"
                :title="m.tip"
                @click="setRecall(m.v)"
              >{{ m.label }}</button>
            </div>
          </section>

          <!-- #432·清理近义重复：自动记住只拦「新的」重复，此前已积累的旧重复用这里挑出来、逐条勾选确认后再删（成组给你看，绝不自动删） -->
          <section class="near-dup" :class="{ on: ndOpen }">
            <div class="nd-head">
              <div class="nd-text">
                <div class="nd-title">清理近义重复</div>
                <div class="nd-desc">按意思分组显示相似记忆，由你勾选要删除的条目。</div>
              </div>
              <button class="mini nd-run" :disabled="ndLoading || busy" @click="runNearDup">{{ ndRan ? '重新检查' : '检查重复' }}</button>
            </div>

            <div v-if="ndOpen" class="nd-body">
              <p v-if="ndError" class="err nd-err">{{ ndError }}</p>
              <div v-if="ndLoading" class="empty sm">正在挑出意思相同的记忆…</div>
              <template v-else-if="ndRan">
                <div class="nd-method">
                  {{ ndMethod === 'vector'
                    ? '已用「意思」判断——换个说法也能认出。'
                    : '当前用文字比对判断——认得出换语序、少量改词；若整句换成完全不同的说法，可能没认出。' }}
                </div>
                <div v-if="!ndGroups.length" class="empty sm">太好了，没发现意思重复的记忆。</div>
                <template v-else>
                  <div v-for="(g, gi) in ndGroups" :key="gi" class="nd-group">
                    <div class="nd-group-head">
                      <span class="nd-kind">{{ g.kind === 'fact' ? '已知事实' : '偏好' }}</span>
                      <span class="nd-gtip">这几条像是同一件事</span>
                      <button
                        class="nd-quick"
                        :disabled="ndBusy"
                        title="只保留建议这条、其余勾上待删（仍需你点下方确认才真的删）"
                        @click="ndSelectOthers(g)"
                      >只留建议这条</button>
                    </div>
                    <ul class="nd-items">
                      <li
                        v-for="it in g.items"
                        :key="ndKey(it.kind, it.at, it.text)"
                        class="nd-item"
                        :class="{ del: ndChecked.has(ndKey(it.kind, it.at, it.text)) }"
                      >
                        <label class="nd-check" :title="ndChecked.has(ndKey(it.kind, it.at, it.text)) ? '取消删除这条' : '勾选删除这条'">
                          <input
                            type="checkbox"
                            :checked="ndChecked.has(ndKey(it.kind, it.at, it.text))"
                            :disabled="ndBusy"
                            @change="ndToggle(it.kind, it.at, it.text)"
                          />
                          <span class="nd-box"></span>
                        </label>
                        <span class="nd-txt">{{ it.text }}</span>
                        <span v-if="it.keepSuggested" class="nd-tag keep" title="组内最重要、最新的一条，建议保留（可改）">建议保留</span>
                        <span v-if="it.imp" class="nd-tag imp" title="标了「重要」">★ 重要</span>
                        <span v-if="it.auto" class="nd-tag auto" title="AI 在对话里自动记下的">自动记住</span>
                      </li>
                    </ul>
                  </div>
                  <div class="nd-foot">
                    <template v-if="!ndConfirm">
                      <span class="nd-count">已勾选 <b>{{ ndSelectedCount }}</b> 条待删</span>
                      <button class="mini danger" :disabled="ndBusy || !ndSelectedCount" @click="ndConfirm = true">删除勾选的这些</button>
                    </template>
                    <template v-else>
                      <span class="confirm-q">确认删除勾选的 {{ ndSelectedCount }} 条？删掉的会进「已遗忘」、可事后查看</span>
                      <button class="mini danger" :disabled="ndBusy" @click="ndApply">确认删除</button>
                      <button class="mini" :disabled="ndBusy" @click="ndConfirm = false">取消</button>
                    </template>
                  </div>
                </template>
              </template>
            </div>
          </section>
          <!-- 一键批量导出 / 导入（记忆包）：模块D §6.3/§6.4 通用面板——全部导出 / 选择导出 / 导入预扫描→画像冲突裁决（覆盖/保留现有）/ 如实回执 -->
          <!-- 归档与整并（2026-09-21）：存储满 200 条不再删最旧的——溢出的进这里，可恢复、可彻底删；「整并」让你的模型把意思相同的合成一条（原句也进这里） -->
          <section class="near-dup archived" :class="{ on: arOpen }" data-testid="mem-archived">
            <div class="nd-head">
              <div class="nd-text">
                <div class="nd-title">归档与合并</div>
                <div class="nd-desc">记忆超过 200 条时，多出的条目会归档。合并相似记忆后，原文也会归档，随时可以恢复。</div>
              </div>
              <button class="mini" :disabled="arBusy || busy" data-testid="mem-consolidate" title="让你自己的模型把意思相同的记忆合成一条（原句归档、可恢复）" @click="consolidate">合并相似记忆</button>
              <button class="mini nd-run" :disabled="arLoading || busy" data-testid="mem-archived-run" @click="loadArchived">{{ arOpen ? '刷新归档' : '查看归档' }}</button>
            </div>
            <p v-if="arNote" class="nd-method" data-testid="mem-archived-note">{{ arNote }}</p>
            <div v-if="arOpen" class="nd-body">
              <p v-if="arError" class="err nd-err">{{ arError }}</p>
              <div v-if="arLoading" class="empty sm">正在读取归档…</div>
              <div v-else-if="!arItems.length" class="empty sm">归档是空的：还没记满过，也没整并过。</div>
              <ul v-else class="nd-items">
                <li v-for="it in arItems" :key="arKey(it)" class="nd-item" data-testid="mem-archived-item">
                  <span class="nd-txt">{{ it.text }}</span>
                  <span class="nd-tag" :title="'归档于 ' + new Date(it.archivedAt).toLocaleString()">{{ arReasonLabel(it) }}</span>
                  <span class="nd-tag keep">{{ it.kind === 'fact' ? '事实' : '偏好' }}</span>
                  <span v-if="it.imp" class="nd-tag imp">★ 重要</span>
                  <template v-if="arConfirm === arKey(it)">
                    <span class="confirm-q">彻底删除？删了就没了</span>
                    <button class="mini danger" :disabled="arBusy" @click="purgeOne(it)">确认删除</button>
                    <button class="mini" :disabled="arBusy" @click="arConfirm = null">取消</button>
                  </template>
                  <span v-else class="item-acts">
                    <button class="mini" :disabled="arBusy" data-testid="mem-archived-restore" @click="restoreOne(it)">恢复</button>
                    <button class="mini danger" :disabled="arBusy" @click="arConfirm = arKey(it)">彻底删除</button>
                  </span>
                </li>
              </ul>
            </div>
          </section>
          <div v-if="!isEmpty" class="reclass-row">
            <button class="mini" :disabled="busy" title="把带明确日期或「这次 / 这单」口吻的旧记忆标成「有时限 / 一事一议」——只加标签，一条不删" data-testid="mem-reclassify" @click="reclassify">按时效整理旧记忆</button>
            <span v-if="reclassNote" class="reclass-note" data-testid="mem-reclass-note">{{ reclassNote }}</span>
          </div>
        </details>
        <div v-if="isEmpty" class="mem-empty">
          <span class="mem-empty-ic" v-html="MEM_ICON"></span>
          <p class="mem-empty-title">还没有记忆条目</p>
          <p class="mem-empty-sub">在下方添加，也可以在聊天中说「记住我的公司全称是……」。</p>
        </div>
        <!-- 旧记忆按时效整理（2026-09-21）：确定性、只加标签不删；改了哪几条列在下面一行，扫一眼就行 -->
        <section v-for="grp in groups" :key="grp.kind" class="grp">
          <div class="sub">{{ grp.label }}<span class="cnt">{{ data[grp.list].length }}</span></div>
          <div v-if="!data[grp.list].length && !isEmpty" class="empty sm">暂无{{ grp.label }}</div>
          <ul v-else class="items">
            <li v-for="it in data[grp.list]" :key="it.at + ':' + it.text" class="item" :class="{ auto: it.auto }">
              <template v-if="editing && editing.kind === grp.kind && editing.at === it.at && editing.text === it.text">
                <input
                  v-model="editText"
                  class="edit-in" aria-label="编辑记忆内容"
                  maxlength="300"
                  @keydown.enter="onEnter($event, saveEdit)"
                  @keydown.esc="onEscape($event, cancelEdit)"
                />
                <button class="mini ok" :disabled="busy" @click="saveEdit">保存</button>
                <button class="mini" @click="cancelEdit">取消</button>
              </template>
              <template v-else>
                <button
                  class="star-btn"
                :aria-pressed="!!it.imp" aria-label="标为重要"
                  :class="{ on: it.imp }"
                  :disabled="busy"
                  :title="it.imp ? '取消重要' : '标为重要（优先保留与注入）'"
                  @click="toggleImportant(grp.kind, it)"
                >★</button>
                <span class="txt" :class="{ 'superseded-txt': !!it.supersededAt }">{{ it.text }}</span>
                <!-- 时效标签（2026-09-21）：点一下改。长期条目只留一颗淡淡的「时效」小字，不抢眼。
                     改时效的那组控件（三选一 + 关于哪件事 / 到期日 + 好 / 取消）放在**行尾、独占一行**（.span-edit）——
                     用户 2026-09-21 真机截图：它们挤在正文同一行时，正文被压成一个字一行、右边的编辑 / 删除被顶出卡片。 -->
                <button
                  v-if="!isSpanEditing(grp.kind, it)"
                  class="span-badge"
                  :class="{ blank: !spanLabel(it), expired: expired(it) }"
                  type="button"
                  data-testid="mem-span"
                  :title="spanLabel(it) ? '点一下改时效' : '长期记忆（跨所有对话都用）——点一下可改成「一事一议」或「有时限」'"
                  @click="startSpan(grp.kind, it)"
                >{{ spanLabel(it) || '时效' }}</button>
                <span
                  v-if="it.auto"
                  class="auto-badge"
                  title="AI 在对话里自动记下的（你没明说要记、它主动记的）。你编辑它或手动再记同一条，即取消此标。"
                >自动记住</span>
                <span
                  v-if="it.supersededAt"
                  class="auto-badge superseded-badge"
                  title="后来记下了这件事的新说法（比如价格、日期改了），这条旧的留着备查、不再告诉模型。编辑它即重新生效。"
                >已更正</span>
                <span class="item-acts">
                  <button class="mini" @click="startEdit(grp.kind, it)">编辑</button>
                  <button class="mini danger" :disabled="busy" @click="del(grp.kind, it.at, it.text)">删除</button>
                </span>
                <!-- 改时效控件组：独占一行、缩进到正文起点下方（排版见 .span-edit）；spanEditing && 让模板类型收窄成非空 -->
                <div v-if="spanEditing && isSpanEditing(grp.kind, it)" class="span-edit" data-testid="mem-span-edit">
                  <select v-model="spanEditing.validity" class="span-sel" data-testid="mem-span-select">
                    <option value="durable">长期</option>
                    <option value="situational">一事一议</option>
                    <option value="temporal">有时限</option>
                  </select>
                  <input v-if="spanEditing.validity === 'situational'" v-model="spanEditing.topic" class="span-in" maxlength="60" placeholder="关于哪件事（如 张总报价单）" @keydown.enter="onEnter($event, saveSpan)" />
                  <input v-if="spanEditing.validity === 'temporal'" v-model="spanEditing.validUntil" class="span-in" type="date" @keydown.enter="onEnter($event, saveSpan)" />
                  <button class="mini ok" :disabled="busy" @click="saveSpan">好</button>
                  <button class="mini" @click="spanEditing = null">取消</button>
                </div>
              </template>
            </li>
          </ul>
          <div class="add-row">
            <input
              v-model="draft[grp.kind]"
              class="add-in"
              :aria-label="'添加' + grp.label"
              maxlength="300"
              :placeholder="'让 AI 记住一条' + grp.label + '…'"
              @keydown.enter="onEnter($event, () => add(grp.kind))"
            />
            <button class="mini add" :disabled="busy || !draft[grp.kind].trim()" @click="add(grp.kind)">添加</button>
          </div>
        </section>

        <ImportExportPanel
          class="io-panel"
          entity-label="记忆"
          file-noun="记忆包"
          package-kind="owlagent-memory-package"
          :items="memItems"
          :can-export="memCanExport"
          :disabled="busy"
          :resolution-options="memResolutionOptions"
          :export-all="memExportAll"
          :export-selected="memExportSelected"
          :preview="memPreview"
          :run-import="memRunImport"
          @imported="onMemImported"
        />
        <!-- 用户画像（滚动摘要 / 自我进化）：AI 对你的整体了解，会随对话自动更新，也可手动编辑 -->
        <section class="profile">
          <div class="sub">用户画像<span class="ptag">随对话自动更新</span></div>
          <template v-if="editingProfile">
            <textarea
              v-model="profileDraft"
              class="profile-edit" aria-label="编辑用户画像"
              rows="5"
              maxlength="1500"
              placeholder="用一段话概括你是谁、在做什么、有哪些长期偏好…AI 会在此基础上持续更新"
            ></textarea>
            <div class="prow">
              <button class="mini ok" :disabled="busy" @click="saveProfile">保存画像</button>
              <button class="mini" @click="cancelProfile">取消</button>
            </div>
          </template>
          <template v-else>
            <div v-if="data.profile" class="profile-text">{{ data.profile }}</div>
            <div v-else class="profile-empty">
              可补充你的身份、工作背景和长期偏好。
            </div>
            <button class="mini prof-edit" @click="startEditProfile">{{ data.profile ? '编辑画像' : '手动写一段' }}</button>
          </template>
        </section>

        <!-- 整盘为空：温暖讲清"这是什么、怎么开始"，而不是两行冷冰冰"暂无"（15 篇三 空状态基线） -->
        <div v-if="confirmClear || data.facts.length || data.preferences.length" class="foot">
          <button
            v-if="!confirmClear"
            class="clear"
            :disabled="busy || (!data.facts.length && !data.preferences.length)"
            @click="confirmClear = true"
          >
            清空全部记忆
          </button>
          <template v-else>
            <span class="confirm-q">确认清空全部记忆？此操作不可撤销</span>
            <button class="mini danger" :disabled="busy" @click="clearAll">确认清空</button>
            <button class="mini" @click="confirmClear = false">取消</button>
          </template>
        </div>
      </template>
      </template>
    </div>
  </div>
</template>

<style scoped>
.overlay {
  position: fixed; inset: 0; z-index: 55; display: flex; align-items: center; justify-content: center;
  padding: 20px; background: var(--overlay-bg);
}
.panel { width: min(654px, 100%); }
.io-panel { margin-bottom: 18px; }
.empty.sm { padding: 12px 0; font-size: var(--font-caption); }

/* 整盘为空时讲清这是什么、怎么开始，不只写「暂无」。 */
.mem-empty { display: flex; flex-direction: column; align-items: center; gap: 5px; padding: 14px 4px 18px; text-align: center; }
.mem-empty-ic { width: 28px; height: 28px; margin-bottom: 6px; color: var(--fg-dim); }
.mem-empty-ic :deep(svg) { display: block; width: 100%; height: 100%; }
.mem-empty-title { margin: 0; color: var(--fg); font-size: 15px; font-weight: 600; }
.mem-empty-sub { max-width: 440px; margin: 0; color: var(--fg-dim); font-size: var(--font-caption); line-height: 1.65; }

/* 自动记住：和其他页签的总开关同一个样子。 */
.auto-extract {
  display: flex; align-items: center; gap: 16px; margin-bottom: 14px; padding: 14px 16px;
  border: 0; border-radius: var(--ui-radius); background: var(--tile-bg);
}
.ae-text { flex: 1; min-width: 0; }
.ae-switch {
  position: relative; flex: none; width: 42px; height: 24px; padding: 0; border: 0; border-radius: 999px;
  background: var(--switch-off); cursor: pointer; transition: background .18s;
}
.ae-switch .knob {
  position: absolute; top: 2px; left: 2px; width: 20px; height: 20px; border-radius: 50%;
  background: #fff; box-shadow: 0 1px 3px #0000003d; transition: transform .18s;
}
.auto-extract.on .ae-switch { background: var(--switch-on); }
.auto-extract.on .ae-switch .knob { transform: translateX(18px); }
.ae-switch:disabled { opacity: .5; cursor: default; }
/* Windows 高对比度模式会抹掉底色，补上边框和系统色，才看得见开关是开是关。 */
@media (forced-colors: active) {
  .ae-switch { border: 1px solid ButtonText; }
  .auto-extract.on .ae-switch { background: Highlight; }
  .ae-switch .knob { top: 1px; left: 1px; background: ButtonText; }
}

/* 折叠组：细箭头朝右是收起，朝下是展开。 */
summary { list-style: none; cursor: pointer; }
summary::-webkit-details-marker { display: none; }
summary::before {
  content: ''; display: inline-block; width: 6px; height: 6px; margin: 0 9px 2px 2px;
  border: solid currentColor; border-width: 0 1.5px 1.5px 0; transform: rotate(-45deg); transition: transform .18s;
}
details[open] > summary::before { transform: translateY(-2px) rotate(45deg); }
.memory-tools { margin-bottom: 16px; border-block: 1px solid var(--line-soft); }
.memory-tools > summary { padding-block: 13px; color: var(--fg); font-size: var(--font-control); font-weight: 500; }
.memory-tools > summary::before { color: var(--fg-dim); }
.memory-tools > summary span { margin-left: 10px; color: var(--fg-dim); font-size: var(--font-caption); font-weight: var(--ui-weight); }

.rm-chips { display: inline-flex; flex-wrap: wrap; gap: 2px; max-width: 100%; margin-top: 10px; padding: 2px; border-radius: 10px; background: var(--chip-bg); }
.rm-chip {
  min-height: 28px; padding: 4px 18px; border: 0; border-radius: 8px; color: var(--fg); background: none;
  font-size: var(--font-caption); font-weight: 500; cursor: pointer; transition: background .15s;
}
.rm-chip.on { background: var(--segment-on); box-shadow: var(--segment-shadow); font-weight: 600; }
.rm-chip:disabled { opacity: .6; cursor: default; }

/* 清理近义重复、归档：一组一张卡片，组内一行一条。 */
.nd-head { display: flex; align-items: center; gap: 10px; }
.nd-text { flex: 1; min-width: 0; }
.nd-body { margin-top: 12px; }
.nd-err { margin-bottom: 8px; }
.nd-method { margin: 10px 0; color: var(--fg-dim); font-size: var(--font-caption); line-height: 1.6; }
.nd-group, .nd-body > .nd-items { overflow: hidden; border-radius: var(--ui-radius); background: var(--tile-bg); }
.nd-group { margin-bottom: 12px; }
.nd-group-head { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; padding: 8px 8px 8px 14px; }
.nd-kind { color: var(--fg); font-size: var(--font-caption); font-weight: 600; }
.nd-gtip { color: var(--fg-dim); font-size: var(--font-caption); }
.nd-quick {
  flex: none; min-height: 28px; margin-left: auto; padding: 3px 10px; border: 0; border-radius: var(--button-radius);
  color: var(--action-ink); background: none; font-size: var(--font-caption); font-weight: 500; cursor: pointer;
}
.nd-quick:hover:not(:disabled) { background: var(--chip-bg); }
.nd-quick:disabled { opacity: .5; cursor: default; }
.nd-items { margin: 0; padding: 0; list-style: none; }
/* 归档的条目点「彻底删除」后，一行里要排标签、问句和两枚按钮。放不下就换行，不去挤正文。 */
.nd-item { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 9px 14px; border-top: 1px solid var(--line-soft); transition: background .15s; }
.nd-body > .nd-items .nd-item:first-child { border-top: 0; }
/* 勾了待删的整行泛红、正文划掉，还没真删，取消勾选就恢复。 */
.nd-item.del { background: color-mix(in srgb, var(--danger) 9%, transparent); }
.nd-item.del .nd-txt { color: var(--fg-dim); text-decoration: line-through; }
.nd-item.del .nd-tag { background: var(--dialog-surface); } /* 蓝底叠在红底上，蓝字会看不清 */
.nd-check { position: relative; display: inline-flex; flex: none; align-items: center; justify-content: center; cursor: pointer; }
.nd-check input { position: absolute; width: 0; height: 0; opacity: 0; }
.nd-box { position: relative; display: inline-block; width: 17px; height: 17px; border: 1.5px solid var(--fg-faint); border-radius: 5px; background: var(--input-bg); }
.nd-check input:checked + .nd-box { border-color: var(--danger-fill); background: var(--danger-fill); }
.nd-check input:checked + .nd-box::after {
  content: ''; position: absolute; top: 1px; left: 4.5px; width: 4px; height: 8px;
  border: solid #fff; border-width: 0 2px 2px 0; transform: rotate(45deg);
}
.nd-check input:focus-visible + .nd-box { outline: 3px solid color-mix(in srgb, var(--primary-fill) 62%, transparent); outline-offset: 1px; }
.nd-txt { flex: 1 1 160px; min-width: 0; color: var(--fg); font-size: var(--font-control); line-height: 1.55; word-break: break-word; }
.nd-foot { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 12px; }
.nd-count { flex: 1; color: var(--fg-dim); font-size: var(--font-caption); }
.nd-count b { color: var(--fg); font-weight: 600; }

/* 小标签。蓝色是自动记的、建议留的，灰色是说明。 */
.nd-tag, .auto-badge, .cnt {
  flex: none; padding: 1px 9px; border-radius: 999px; color: var(--fg-dim); background: var(--chip-bg);
  font-size: 12px; font-weight: 500; line-height: 1.6; white-space: nowrap; cursor: default;
}
.nd-tag:is(.keep, .auto), .auto-badge:not(.superseded-badge) { color: var(--action-ink); background: color-mix(in srgb, var(--primary-fill) 12%, transparent); }
.nd-tag.imp { color: var(--text-amber); background: color-mix(in srgb, var(--text-amber) 12%, transparent); }

.reclass-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 0 0 14px; }
.reclass-note { color: var(--fg-dim); font-size: var(--font-caption); line-height: 1.6; }

.grp { margin-bottom: 20px; }
.sub { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 6px 0 8px; color: var(--fg); font-size: var(--font-control); font-weight: 600; }
.items { margin: 0; padding: 0; overflow: hidden; border-radius: var(--ui-radius); background: var(--tile-bg); list-style: none; }
/* 允许换行只为让改时效的那组控件独占一行，正文和按钮照旧排在一行。 */
.item { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 9px 14px; border-radius: 0; background: none; }
.item + .item { border-top: 1px solid var(--line-soft); }
/* 自动记下的在最左边加一道蓝线，和自己手动加的一眼分开。 */
.item.auto { box-shadow: inset 2px 0 0 var(--action-ink); }
.txt { flex: 1; min-width: 0; color: var(--fg); font-size: var(--font-control); line-height: 1.55; word-break: break-word; }
.txt.superseded-txt { color: var(--fg-dim); }
.star-btn {
  display: grid; place-items: center; flex: none; width: 26px; height: 26px; margin-left: -6px; padding: 0;
  border: 0; border-radius: 50%; color: var(--fg-faint); background: none; font-size: 14px; line-height: 1; cursor: pointer;
}
.star-btn:hover:not(:disabled) { color: var(--fg); background: var(--chip-bg); }
.star-btn.on { color: var(--action-ink); }
.star-btn:disabled { cursor: default; }
.span-badge {
  flex: none; min-height: 24px; padding: 2px 9px; border: 0; border-radius: 999px; color: var(--action-ink);
  background: color-mix(in srgb, var(--primary-fill) 12%, transparent); font-size: 12px; font-weight: 500; cursor: pointer;
}
.span-badge.blank { color: var(--fg-dim); background: none; }
.span-badge.blank:hover { color: var(--fg); background: var(--chip-bg); }
.span-badge.expired { color: var(--fg-dim); background: var(--chip-bg); }
/* 改时效的控件和正文挤一行，会把正文压成一个字一行、把编辑和删除顶出卡片，所以独占一行，对齐到正文下面。 */
.span-edit { display: flex; flex: 1 0 100%; flex-wrap: wrap; align-items: center; gap: 8px; padding-left: 28px; }
.span-sel, .span-in { flex: none; max-width: 200px; }
.span-in[type='date'] {
  min-height: 36px; padding: 6px 11px; border: 1px solid var(--glass-border); border-radius: var(--control-radius);
  color: var(--fg); background: var(--input-bg); font-size: var(--font-control);
}
.span-in[type='date']:focus-visible { border-color: color-mix(in srgb, var(--primary-fill) 70%, transparent); }
/* 两枚按钮包在一起，换行时一起换，不会只剩一枚掉到下一行。 */
.item-acts { display: flex; flex: none; gap: 8px; }
.edit-in, .add-in { flex: 1; min-width: 0; }
.add-row { display: flex; align-items: center; gap: 8px; margin-top: 8px; }
.add-row .mini.add { flex: none; margin: 0; }
:is(.item, .span-edit) > .mini.ok { order: 1; }
.mini:disabled { opacity: .5; cursor: default; }
/* 没填内容时是灰的，填了才变成蓝色主按钮。 */
.add-row .mini.add:disabled { opacity: 1; color: var(--fg-dim); background: var(--chip-bg); }

.profile { margin-bottom: 18px; padding: 12px 16px 14px; border-radius: var(--ui-radius); background: var(--tile-bg); }
.ptag { margin-left: auto; color: var(--fg-dim); font-size: var(--font-caption); font-weight: var(--ui-weight); }
.profile-text { margin-bottom: 10px; color: var(--fg); font-size: var(--font-control); line-height: 1.7; white-space: pre-wrap; word-break: break-word; }
.profile-empty { margin-bottom: 10px; color: var(--fg-dim); font-size: var(--font-caption); line-height: 1.65; }
.profile-edit { width: 100%; margin-bottom: 8px; resize: vertical; }
.prow { display: flex; flex-direction: row-reverse; gap: 8px; }

.foot { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 18px; padding-top: 14px; border-top: 1px solid var(--line-soft); }
.clear {
  min-height: 32px; padding: 5px 14px; border: 0; border-radius: var(--button-radius); color: var(--danger);
  background: color-mix(in srgb, var(--danger) 9%, transparent); font-size: var(--font-caption); font-weight: 500; cursor: pointer;
}
.clear:hover:not(:disabled) { color: color-mix(in srgb, var(--danger) 82%, var(--fg)); background: color-mix(in srgb, var(--danger) 15%, transparent); }
.clear:disabled { opacity: .5; cursor: default; }
.confirm-q { flex: 1 1 180px; color: var(--fg); font-size: var(--font-caption); line-height: 1.6; }
/* 问句和后面两枚按钮合起来正好占满一行，一起换到正文下面。 */
.nd-item > .confirm-q { flex-basis: calc(100% - 164px); }
/* 问过「确认删除」之后的那一下才真的删，用实心红。 */
.confirm-q ~ .mini.danger { order: 1; color: #fff; background: var(--danger-fill); }
.confirm-q ~ .mini.danger:hover:not(:disabled) { background: var(--danger-fill); filter: brightness(1.06); }

@media (max-width: 600px) {
  .archived .nd-head { flex-wrap: wrap; gap: 8px; }
  .archived .nd-text { flex-basis: 100%; }
}
@media (max-width: 620px) {
  .memory-tools > summary span { display: block; margin: 4px 0 0 17px; }
  .nd-item .nd-txt { flex-basis: 70%; }
  /* 手机上正文占满一行，标签和按钮另起一行靠右，不再把正文挤成窄窄一列 */
  .item, .nd-item { justify-content: flex-end; }
  .item > .txt { flex-basis: calc(100% - 44px); }
  .item > .edit-in, .confirm-q, .nd-item > .confirm-q { flex-basis: 100%; }
}
@media (hover: none) {
  .ae-switch::before { content: ''; position: absolute; inset: -8px 0; }
  .rm-chip, .nd-quick, .clear { min-height: 40px; }
  /* 时效标签看着和旁边的标签一样高，能点的范围比它大一圈。 */
  .span-badge { position: relative; }
  .span-badge::before { content: ''; position: absolute; inset: -8px 0; }
  .star-btn { width: 40px; height: 40px; margin-left: -12px; }
  .nd-check { width: 40px; height: 40px; margin-left: -10px; }
}
</style>
