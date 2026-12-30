<script setup lang="ts">
import { ui as uiText } from '../i18n/ui';
/**
 * 通用「导入导出面板」（模块D §6.4）：技能 / 知识 / 记忆三处复用，交互一致、同一逻辑只留一处。
 * 四步：全部导出 / 选择导出 / 导入（预扫描 dry-run → 无冲突直接并入；有冲突弹裁决） / 回执如实告知。
 * 各实体只需把自家 API 适配成下面几个 props（导出/选择导出/归一化预扫描/带裁决导入），UI 与冲突裁决全在本组件。
 * §6.4 统一校验：导入包做「格式(JSON)/体积(对齐后端 100mb)/字段(kind 对得上·items 是数组)」三道校验，异常包友好拒绝、绝不卡死。
 */
import { fmtBytes, exitSelectMode, toggleSelect } from '../utils/formbits'; // 面板小件原语（两面板同款归一·2026-08-25）
import { downloadJsonFile } from '../utils/textfile';
import { ref, reactive, computed } from 'vue';
import type {
  ConflictResolution,
  ImportResolution,
  NormalizedPreview,
  ImportReceiptLike,
  ImportDetail,
  SelectableItem,
  ExportablePackage,
  ResolutionOption,
} from '../api/import-export';

const props = withDefaults(
  defineProps<{
    /** 实体显示名（用于提示文案）：如「记忆」「知识库条目」。 */
    entityLabel: string;
    /** 包文件名词（下载文件名 + 异常提示）：如「记忆包」「知识库包」。 */
    fileNoun: string;
    /** 包类型标识（客户端字段校验）：如 owlagent-memory-package。 */
    packageKind: string;
    /** 可选择导出的项：id＝后端定位键（记忆为 ref 如 fact:&lt;at&gt;）、name＝显示名、size＝字节估算（可选）。 */
    items: SelectableItem[];
    /** 是否有可导出的内容（控制「全部导出/选择导出」是否可点）。 */
    canExport: boolean;
    /** 外部忙碌态（父面板加载/写库时禁用本面板按钮）。 */
    disabled?: boolean;
    /** 覆盖是否会备份旧版（技能=true 可回滚；知识/记忆就地替换=false）——只影响回执措辞，不谎报。 */
    overwriteBackup?: boolean;
    /** 整批默认裁决（最稳＝先全跳过/保留现有，用户再决定覆盖）。 */
    defaultResolution?: ConflictResolution;
    /** 冲突可选项（知识三选「覆盖/跳过/都留」；记忆画像单值二选「覆盖/保留现有」）。 */
    resolutionOptions?: ResolutionOption[];
    /** 适配：全部导出（返回导出包，本组件触发下载）。 */
    exportAll: () => Promise<ExportablePackage>;
    /** 适配：选择性导出所选 id。 */
    exportSelected: (ids: string[]) => Promise<ExportablePackage>;
    /** 适配：导入预扫描（归一化后回 items.name/status + conflictNames）。绝不改库。 */
    preview: (pkg: unknown) => Promise<NormalizedPreview>;
    /** 适配：按裁决导入（不传 resolution＝保守默认）。 */
    runImport: (pkg: unknown, resolution?: ImportResolution) => Promise<ImportReceiptLike>;
  }>(),
  {
    disabled: false,
    overwriteBackup: false,
    defaultResolution: 'skip',
    resolutionOptions: () => [
      { value: 'overwrite', label: uiText('覆盖') },
      { value: 'skip', label: uiText('跳过') },
      { value: 'keep', label: uiText('都留') },
    ],
  },
);

/** 导入成功后通知父面板刷新自己的列表（父面板据此重新拉取，服务端为唯一真相）。 */
const emit = defineEmits<{ (e: 'imported'): void }>();

// 与后端 express.json({ limit: '100mb' }) 对齐（5e：下游入口上限绝不小于上游产出，导出多大就能导回多大）。
const MAX_PKG_BYTES = 100 * 1024 * 1024;

const fileInput = ref<HTMLInputElement | null>(null);
const exporting = ref(false);
const importing = ref(false);
const ioMsg = ref(''); // 成功类提示（绿）
const ieErr = ref(''); // 失败类提示（红）
const busy = computed(() => props.disabled || exporting.value || importing.value);

function resetMsg(): void {
  ioMsg.value = '';
  ieErr.value = '';
}
/** 把一个导出包在浏览器里生成 JSON 文件并触发下载（全部导出 / 导出所选共用；下载本体已归一 utils/textfile）。 */
function downloadPkg(pkg: ExportablePackage): void {
  downloadJsonFile(pkg, `${props.fileNoun}-${pkg.count}项-${new Date().toISOString().slice(0, 10)}.json`);
}

// —— 全部导出 ——
async function doExportAll(): Promise<void> {
  if (!props.canExport) return;
  exporting.value = true;
  resetMsg();
  try {
    const pkg = await props.exportAll();
    downloadPkg(pkg);
    ioMsg.value = uiText('已导出全部 {0} 项{1}为{2}文件', [pkg.count, props.entityLabel, props.fileNoun]);
  } catch (e) {
    ieErr.value = (e as Error).message || uiText('导出失败');
  }
  exporting.value = false;
}

// —— 选择性导出（§6.2/§6.3：勾选某几项导出）——
const selectMode = ref(false);
const selected = reactive(new Set<string>());
const selectedItems = computed(() => props.items.filter((i) => selected.has(i.id)));
const selectedCount = computed(() => selectedItems.value.length);
const hasSizes = computed(() => props.items.length > 0 && props.items.every((i) => typeof i.size === 'number'));
const selectedSize = computed(() => selectedItems.value.reduce((s, i) => s + (i.size || 0), 0));

function enterSelect(): void {
  selected.clear();
  selectMode.value = true;
  resetMsg();
}
function exitSelect(): void {
  exitSelectMode(selectMode, selected); // 退出选择模式收口 formbits（两面板同款归一）
}
function toggleSel(id: string): void {
  toggleSelect(selected, id); // 勾选切换收口 formbits
}
function selectAll(): void {
  for (const i of props.items) selected.add(i.id);
}
function invert(): void {
  for (const i of props.items) {
    if (selected.has(i.id)) selected.delete(i.id);
    else selected.add(i.id);
  }
}
async function doExportSelected(): Promise<void> {
  if (!selectedCount.value) return;
  exporting.value = true;
  resetMsg();
  try {
    const pkg = await props.exportSelected(selectedItems.value.map((i) => i.id));
    downloadPkg(pkg);
    ioMsg.value = uiText('已导出所选 {0} 项{1}为{2}文件', [pkg.count, props.entityLabel, props.fileNoun]);
    exitSelect();
  } catch (e) {
    ieErr.value = (e as Error).message || uiText('导出失败');
  }
  exporting.value = false;
}

// —— 导入（预扫描 → 冲突裁决）——
const pending = ref<{ pkg: unknown; preview: NormalizedPreview } | null>(null);
const resolveDefault = ref<ConflictResolution>(props.defaultResolution);
const perName = reactive<Record<string, ConflictResolution>>({});

/** 冲突明细（去重按名）：给对话框显示「现有 N 字 → 新版 N 字」，让用户对比着裁决。 */
const conflictDetails = computed(() => {
  const p = pending.value?.preview;
  if (!p) return [] as { name: string; existingLen?: number; incomingLen?: number }[];
  const seen = new Set<string>();
  const out: { name: string; existingLen?: number; incomingLen?: number }[] = [];
  for (const it of p.items) {
    if (it.status !== 'conflict' || seen.has(it.name)) continue;
    seen.add(it.name);
    out.push({ name: it.name, existingLen: it.existingLen, incomingLen: it.incomingLen });
  }
  return out;
});

/** 把导入回执翻译成一句中文提示（优先用 §11.4 明细 result，否则回落旧字段）。 */
function receiptMsg(r: ImportReceiptLike): string {
  const d: ImportDetail | undefined = r.result;
  const parts: string[] = [];
  if (d) {
    if (d.added) parts.push(uiText('新增 {0} 项', [d.added]));
    if (d.overwritten)
      parts.push(props.overwriteBackup ? uiText('覆盖 {0} 项（旧版已备份，可回滚）', [d.overwritten]) : uiText('覆盖 {0} 项', [d.overwritten]));
    if (d.kept) parts.push(uiText('两者都留 {0} 项', [d.kept]));
    if (d.skipped) parts.push(uiText('保留现有 {0} 项', [d.skipped]));
    if (d.identicalSkipped) parts.push(uiText('{0} 项完全相同、自动略过', [d.identicalSkipped]));
    if (d.invalid) parts.push(uiText('{0} 项格式不符已跳过', [d.invalid]));
  } else {
    if (r.imported) parts.push(uiText('成功导入 {0} 项', [r.imported]));
    if (r.skippedDup) parts.push(uiText('{0} 项完全相同、已跳过', [r.skippedDup]));
    if (r.skippedInvalid) parts.push(uiText('{0} 项格式不符已跳过', [r.skippedInvalid]));
  }
  return parts.length ? parts.join('，') : uiText('这个{0}里没有可导入的内容', [props.fileNoun]);
}

async function onPickFile(e: Event): Promise<void> {
  const input = e.target as HTMLInputElement;
  const file = (input.files || [])[0];
  input.value = ''; // 重置，便于再次选同一文件
  if (!file) return;
  importing.value = true;
  resetMsg();
  try {
    // §6.4 统一校验①·体积：与后端 body 上限对齐，过大友好拒绝（绝不卡死浏览器）。
    if (file.size > MAX_PKG_BYTES) {
      throw new Error(uiText('这个文件太大（{0}），超过单次导入上限 {1}，请拆分后再导入', [fmtBytes(file.size), fmtBytes(MAX_PKG_BYTES)]));
    }
    const text = await file.text();
    // §6.4 统一校验②·格式：必须是合法 JSON。
    let pkg: unknown;
    try {
      pkg = JSON.parse(text);
    } catch {
      throw new Error(uiText('这个文件不是有效的{0}（JSON 解析失败）', [props.fileNoun]));
    }
    // §6.4 统一校验③·字段：必须是本类型的包（kind 对得上）且 items 为数组。
    const obj = pkg as { kind?: unknown; items?: unknown } | null;
    if (!obj || typeof obj !== 'object' || obj.kind !== props.packageKind) {
      throw new Error(uiText('这不是{0}文件（格式不符），请选择由「批量导出」导出的{1}', [props.fileNoun, props.fileNoun]));
    }
    if (!Array.isArray(obj.items)) {
      throw new Error(uiText('这个{0}缺少内容（items 字段缺失或损坏）', [props.fileNoun]));
    }
    // 预扫描 dry-run：只读分类、不改库；据此判断要不要让用户裁决同名冲突。
    const pv = await props.preview(pkg);
    if (!pv.conflictNames.length) {
      const r = await props.runImport(pkg);
      ioMsg.value = receiptMsg(r);
      emit('imported');
    } else {
      for (const n of pv.conflictNames) perName[n] = props.defaultResolution;
      resolveDefault.value = props.defaultResolution;
      pending.value = { pkg, preview: pv };
    }
  } catch (err) {
    ieErr.value = (err as Error).message || uiText('导入失败');
  }
  importing.value = false;
}

/** 整批一键：把所有冲突都设为同一处置。 */
function setAll(how: ConflictResolution): void {
  resolveDefault.value = how;
  if (pending.value) for (const n of pending.value.preview.conflictNames) perName[n] = how;
}
function allIs(how: ConflictResolution): boolean {
  const names = pending.value?.preview.conflictNames || [];
  return names.length > 0 && names.every((n) => perName[n] === how);
}
function cancelImport(): void {
  pending.value = null;
  for (const k of Object.keys(perName)) delete perName[k];
}
async function confirmImport(): Promise<void> {
  if (!pending.value) return;
  importing.value = true;
  ieErr.value = '';
  try {
    const r = await props.runImport(pending.value.pkg, { default: resolveDefault.value, perName: { ...perName } });
    ioMsg.value = receiptMsg(r);
    emit('imported');
    cancelImport();
  } catch (err) {
    ieErr.value = (err as Error).message || uiText('导入失败');
  }
  importing.value = false;
}
</script>

<template>
  <div class="ie">
    <!-- 工具条：全部导出 / 选择导出 / 批量导入 -->
    <div class="ie-bar">
      <button class="mini" :disabled="busy || !canExport" :title="canExport ? '把当前全部' + entityLabel + '导成一个' + fileNoun + '文件' : '还没有可导出的内容'" @click="doExportAll">
        {{ exporting && !selectMode ? '导出中…' : '全部导出' }}
      </button>
      <button class="mini" :disabled="busy || !canExport" title="勾选要导出的几项，只导出所选" @click="enterSelect">选择导出</button>
      <button class="mini" :disabled="busy" :title="'选择一个' + fileNoun + '文件，一键导入批量并入'" @click="fileInput?.click()">
        {{ importing && !pending ? '导入中…' : '批量导入' }}
      </button>
      <input ref="fileInput" type="file" accept="application/json,.json" class="ie-file" @change="onPickFile" />
    </div>
    <p v-if="ioMsg" class="ie-ok">{{ ioMsg }}</p>
    <p v-if="ieErr" class="ie-err">{{ ieErr }}</p>

    <!-- 选择导出：勾选清单 + 全选/反选 + 体量预估 -->
    <div v-if="selectMode" class="ie-select">
      <div class="ie-select-head">
        <span class="ie-sel-cnt">已选 {{ selectedCount }} / {{ items.length }} 项<template v-if="hasSizes"> · 约 {{ fmtBytes(selectedSize) }}</template></span>
        <button class="mini" @click="selectAll">全选</button>
        <button class="mini" @click="invert">反选</button>
        <button class="mini ok" :disabled="!selectedCount || exporting" @click="doExportSelected">
          {{ exporting ? '导出中…' : `导出所选（${selectedCount}）` }}
        </button>
        <button class="mini" @click="exitSelect">取消</button>
      </div>
      <ul v-if="items.length" class="ie-pick">
        <li v-for="it in items" :key="it.id" class="ie-pick-item" :class="{ on: selected.has(it.id) }">
          <label>
            <input type="checkbox" :checked="selected.has(it.id)" @change="toggleSel(it.id)" />
            <span class="ie-pick-name">{{ it.name }}</span>
          </label>
        </li>
      </ul>
      <p v-else class="ie-pick-empty">还没有可导出的{{ entityLabel }}。</p>
    </div>

    <!-- 导入冲突处理：包里有与现有同名但内容不同的，让用户逐条/整批选 覆盖/跳过/都留（记忆画像单值＝覆盖/保留现有） -->
    <div v-if="pending" class="ie-mask" v-backdrop-close="cancelImport">
      <div class="ie-dialog" role="dialog" aria-modal="true" aria-label="导入冲突处理">
        <strong class="ie-dlg-title">导入冲突处理</strong>
        <p class="ie-dlg-tip">这个{{ fileNoun }}里有 {{ conflictDetails.length }} 项与现有同名但内容不同。请选择如何处理（内容完全相同的会自动略过）：</p>
        <div class="ie-batch">
          <span class="ie-batch-label">整批：</span>
          <button v-for="opt in resolutionOptions" :key="opt.value" class="mini" :class="{ on: allIs(opt.value) }" @click="setAll(opt.value)">
            全部{{ opt.label }}
          </button>
        </div>
        <ul class="ie-clist">
          <li v-for="c in conflictDetails" :key="c.name" class="ie-citem">
            <div class="ie-cname">{{ c.name }}</div>
            <div v-if="c.existingLen != null" class="ie-clen">现有 {{ c.existingLen }} 字 → 新版 {{ c.incomingLen }} 字</div>
            <div class="ie-cradio">
              <label v-for="opt in resolutionOptions" :key="opt.value">
                <input
                  type="radio"
                  :name="'ie-r-' + c.name"
                  :checked="perName[c.name] === opt.value"
                  @change="perName[c.name] = opt.value"
                />
                {{ opt.label }}
              </label>
            </div>
          </li>
        </ul>
        <div class="ie-dlg-foot">
          <button class="mini ok" :disabled="importing" @click="confirmImport">{{ importing ? '导入中…' : '确认导入' }}</button>
          <button class="mini" :disabled="importing" @click="cancelImport">取消</button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.ie {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ie-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}
.ie-file {
  display: none;
}
/* 按钮的样子在公共样式里，这里只补不能点的时候。 */
.mini:disabled {
  opacity: 0.5;
  cursor: default;
}
.ie-ok, .ie-err, .ie-pick-empty, .ie-dlg-tip {
  margin: 0;
  font-size: var(--font-caption);
  line-height: 1.6;
  color: var(--fg-dim);
}
.ie-ok { color: var(--ok); }
.ie-err { color: var(--danger); }
/* 选择导出清单 */
.ie-select {
  border-radius: var(--ui-radius);
  padding: 12px 14px;
  background: var(--tile-bg);
}
.ie-select-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
}
.ie-select-head .mini.ok, .ie-dlg-foot .mini.ok { order: 1; } /* 确定在最右，取消在它左边 */
.ie-sel-cnt {
  font-size: var(--font-caption);
  color: var(--fg-dim);
  margin-right: auto;
  font-variant-numeric: tabular-nums;
}
.ie-pick {
  list-style: none;
  margin: 0;
  padding: 0;
  max-height: 260px;
  overflow-y: auto;
  overscroll-behavior: contain;
}
.ie-pick-item + .ie-pick-item { border-top: 1px solid var(--line-soft); }
.ie-pick-item label {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 34px;
  padding: 5px 2px;
  cursor: pointer;
}
.ie-pick-item input, .ie-cradio input { flex: none; width: 16px; height: 16px; margin: 0; }
.ie-pick-name {
  flex: 1;
  min-width: 0;
  font-size: var(--font-caption);
  color: var(--fg);
  overflow-wrap: anywhere;
}
.ie-pick-item.on .ie-pick-name { font-weight: 500; }
/* 冲突处理对话框 */
.ie-mask {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: var(--overlay-bg);
}
.ie-dialog {
  width: min(460px, 100%);
  max-height: 84dvh;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 20px 20px 0;
  border-radius: var(--ui-panel-radius);
  background: var(--dialog-surface);
  box-shadow: var(--ui-shadow);
}
.ie-dlg-title {
  font-size: var(--ui-title);
  font-weight: 600;
  color: var(--fg);
}
.ie-dialog .ie-dlg-tip { margin: 6px 0 14px; }
.ie-batch {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-bottom: 14px;
}
.ie-batch-label {
  font-size: var(--font-caption);
  color: var(--fg-dim);
}
.ie-clist {
  list-style: none;
  margin: 0;
  padding: 0;
  border-radius: var(--ui-radius);
  background: var(--tile-bg);
}
.ie-citem { padding: 11px 14px; }
.ie-citem + .ie-citem { border-top: 1px solid var(--line-soft); }
.ie-cname {
  font-size: var(--font-control);
  font-weight: 600;
  color: var(--fg);
  overflow-wrap: anywhere;
}
.ie-clen {
  font-size: var(--font-caption);
  color: var(--fg-dim);
}
.ie-cradio {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 18px;
  margin-top: 5px;
}
.ie-cradio label {
  display: flex;
  align-items: center;
  gap: 7px;
  min-height: 28px;
  font-size: var(--font-caption);
  color: var(--fg);
  cursor: pointer;
}
/* 条目很多时按钮一直露在底部。 */
.ie-dlg-foot {
  position: sticky;
  bottom: 0;
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 14px 0 18px;
  background: var(--dialog-surface);
}
.ie-dlg-foot .mini { min-height: 36px; padding-inline: 18px; font-size: var(--font-control); }
.ie-dlg-foot .mini.ok { color: #fff; background: var(--primary-fill); font-weight: 600; }
.ie-dlg-foot .mini.ok:hover:not(:disabled) { background: var(--primary-hover); }
/* 手机上「已选几项」单独一行，四个按钮排成一行 */
@media (max-width: 520px) { .ie-sel-cnt { flex-basis: 100%; } }
@media (hover: none) {
  .ie-pick-item label, .ie-cradio label, .ie .mini { min-height: 40px; }
}
</style>
