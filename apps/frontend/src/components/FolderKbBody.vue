<script setup lang="ts">
import { ui as uiText } from '../i18n/ui';
import { hostText } from '../utils/platform';
import { withoutSystemFiles } from '../utils/systemFiles';
import { ref, computed, onMounted, onBeforeUnmount } from 'vue';
import { useAppStore } from '../stores/app';
import { uploadFolder, deleteFolderUpload } from '../api/folderUpload';
import { startKbCompileTask } from '../api/kbcompile';
import { useFolderChoice } from '../utils/folderChoice';
import FolderPicker from './FolderPicker.vue';
import { fmtBytes } from '../utils/formbits';
import { useKbCompileOps, kbTargetWords, createKbTaskFeed } from '../utils/kbcompileops'; // 汇编任务操作组合式（两面板归一·2026-08-25）
import { canResumeKbTask, kbTaskStatusText, useKbTasks } from '../utils/kbtaskops';

/**
 * 「批量整理知识库」——知识库面板下的一个分页（用户 2026-06-19 拍板：照「微信资料整理」两段式重做）。
 * 与微信资料整理同一条汇编链路、只在最上面多一格「要整理的文件夹」（任意原始夹）：点「整理成知识库 Word」，引擎先从
 * 这个文件夹归集明文资料（图片 / Word / PDF / PPT / Excel / 音视频原件，不需要密钥）、抽成文字稿（markdown），再分章扩写
 * 汇编成一本知识库长文 Word；只读源·绝不动原件·分类去重·敏感不收。生成后可下载查看，满意了一键导入到当前角色知识库。
 * 本组件是内嵌正文（无浮层外壳），由 KnowledgePanel 作分页渲染。
 */
const emit = defineEmits<{ (e: 'view-entries'): void }>();

// 云端 / 公开模式（用户 2026-07-13）：通过域名访问的用户没有系统选择框（那读的是服务器磁盘），
//   「整理本机资料」改走「上传你电脑里的文件夹」→ 服务端暂存 → 走同一条汇编链路。本地桌面模式行为分毫不变。
const app = useAppStore();

const error = ref('');

// 要整理的源文件夹（任意原始夹）——本面板比微信资料整理多出来的那一格，放最上面。（仅本地桌面模式用）
const src = ref('');
// 保存位置：引擎在其下归集资料、抽 md，成品知识库 Word 也落这一个文件夹。（仅本地桌面模式用）
const dest = ref('');

// —— 云端 / 公开模式：上传文件夹相关状态 ——
const pickedFiles = ref<File[]>([]); // 选中的本机文件夹里的所有文件（含子目录，带 webkitRelativePath 保层级）
const pickedFolderName = ref(''); // 所选文件夹顶层名（显示 + 兜底知识库名）
const uploading = ref(false); // 正在上传（进度条 + 禁开始）
const uploadPct = ref(0); // 整体上传百分比
const uploadMsg = ref(''); // 「正在上传 x/y 个文件…」
// task.id → stagingId：整理完成后把上传的原始文件夹删掉释放服务器磁盘（超时清扫是兜底）。非响应式、纯本地台账。
const stagingByTask = new Map<string, string>();
const pickedBytes = computed(() => pickedFiles.value.reduce((s, f) => s + f.size, 0));

/** 人类可读的字节数（选好文件夹后给用户一个大小感）。 */
// fmtBytes 已收口至 utils/formbits.ts（2026-08-28 体检·六份分叉统一）

/** 选文件夹（云端上传）：`<input webkitdirectory>` 会把该文件夹下所有文件带 webkitRelativePath 递归列出。 */
function onPickFolder(e: Event): void {
  const input = e.target as HTMLInputElement;
  if (kbBusy.value || !input.files?.length) return;
  const top = input.files[0].webkitRelativePath.split('/')[0] || '';
  const files = withoutSystemFiles(input.files);
  if (!kbTitle.value.trim() || kbTitle.value === pickedFolderName.value + uiText('知识库')) {
    kbTitle.value = top ? top + uiText('知识库') : '';
  }
  pickedFiles.value = files;
  pickedFolderName.value = top;
  input.value = ''; // 同一目录可以重新选取。
}

/** 清理粘贴的路径：去掉首尾引号（Windows「复制为路径」会带双引号）+ 空白。 */

// —— 整理成知识库 Word：一个按钮先归集再汇编，下载查看满意后一键导入到当前角色知识库 ——
const kbWords = ref<number | ''>(10);
const wordCount = computed(() => kbTargetWords(kbWords.value));
const kbTitle = ref(''); // 知识库命名（书名；类型据它自动认出，如「销售知识库」→ 销售）
const kbBusy = ref(false);
const kbHighlightId = ref<string | null>(null);
/** 从「知识库命名」认出知识库类型：剥掉结尾的「知识库 / 手册 / 大全…」等词，剩下的就是类型（「销售知识库」→「销售」）；认不出缺省「销售」。 */
const derivedKbType = computed(() => deriveKbType(kbTitle.value));
const kbPreviewName = computed(() => cleanPath(kbTitle.value) || derivedKbType.value + uiText('知识库'));
const canKbStart = computed(() => {
  if (kbBusy.value || uploading.value || pickingSrc.value || picking.value || !wordCount.value) return false;
  // 云端：选了本机文件夹就能开始（点开始后先上传再整理）；本地：源 + 保存位置都填了才能开始。
  if (app.publicMode) return pickedFiles.value.length > 0;
  return cleanPath(src.value).length > 0 && cleanPath(dest.value).length > 0;
});
const { kbTasks, now, load, dispose, loadError } = createKbTaskFeed('folder-kb', tasks => {
  if (!app.publicMode || !stagingByTask.size) return;
  for (const t of tasks) {
    const sid = stagingByTask.get(t.id);
    // 失败和暂停的任务仍需使用暂存区，只有完成后才能移除。
    if (sid && t.status === 'done') {
      stagingByTask.delete(t.id);
      void deleteFolderUpload(sid).catch(() => { /* 由服务端过期清理兜底 */ });
    }
  }
});

/** 取路径最后一段做文件夹名（给知识库名一个默认建议，少敲一步）。 */
function baseName(p: string): string {
  const parts = cleanPath(p).replace(/[\\/]+$/, '').split(/[\\/]/);
  return (parts[parts.length - 1] || '').replace(/:$/, '').trim();
}

// —— 选「要整理的文件夹」（源）：弹本机系统「选择文件夹」窗口、拿绝对路径 ——
const { request: folderRequest, choose } = useFolderChoice();
const pickingSrc = ref(false);
async function onBrowseSrc(): Promise<void> {
  if (pickingSrc.value) return;
  pickingSrc.value = true;
  error.value = '';
  try {
    const path = await choose(cleanPath(src.value));
    if (path) {
      src.value = path;
      // 知识库名留空时，用所选文件夹名兜个默认（可改）——少敲一步。
      if (!kbTitle.value.trim()) {
        const b = baseName(path);
        if (b) kbTitle.value = b + uiText('知识库');
      }
    }
  } finally {
    pickingSrc.value = false;
  }
}

// —— 选「保存到哪」（成品落点）：同上 ——
const picking = ref(false);

// —— 整理成知识库 Word：一键先从源文件夹归集再汇编 / 中止 / 一键导入 / 删除 ——
async function onKbStart(): Promise<void> {
  if (!canKbStart.value) return;
  if (app.publicMode) return onKbStartCloud(); // 云端：先上传本机文件夹，再走同一条汇编链路
  const cleanedSrc = cleanPath(src.value); // 要整理的源文件夹
  const cleanedDest = cleanPath(dest.value); // 成品落点
  if (kbTasks.value.some((t) => t.status === 'running' && t.sourceDir === cleanedSrc)) {
    error.value = uiText('这个文件夹已经在整理中了（见下方进度），不用重复开始。');
    return;
  }
  kbBusy.value = true;
  error.value = '';
  try {
    src.value = cleanedSrc; // 回填清理后的路径
    dest.value = cleanedDest;
    const words = wordCount.value;
    const name = cleanPath(kbTitle.value);
    const res = await startKbCompileTask({
      dir: cleanedDest,
      origin: 'folder-kb', // 显式标明是「批量整理知识库」面板的任务（两功能相互独立、各页只见各页的）
      sourceDir: cleanedSrc, // 给了源文件夹 → 引擎先从它归集、抽 md，再汇编（与微信资料整理只此一别）
      kbType: deriveKbType(name), // 知识库类型据「知识库命名」自动认出（如「销售知识库」→ 销售）
      targetWords: words ?? undefined,
      title: name || undefined,
    });
    await load(true);
    focusKbTask(res.task?.id);
  } catch (e) {
    error.value = (e as Error).message || uiText('启动失败');
  }
  kbBusy.value = false;
}

/**
 * 云端 / 公开模式的「整理成知识库 Word」：先把选中的本机文件夹**串行上传**到服务器暂存区（拿 stagingId），
 * 再用 stagingId 起任务（服务端据它定源/工作区、绝不采信客户端服务器路径），之后与本地模式共用同一条汇编链路。
 * 上传成功但没能建起任务 → 清掉这个孤儿暂存区，别白占服务器磁盘。
 */
async function onKbStartCloud(): Promise<void> {
  if (!pickedFiles.value.length || !wordCount.value) return;
  kbBusy.value = true;
  uploading.value = true;
  uploadPct.value = 0;
  uploadMsg.value = uiText('准备上传…');
  error.value = '';
  let uploadedStaging = '';
  let taskCreated = false;
  try {
    const name = cleanPath(kbTitle.value);
    const words = wordCount.value;
    const up = await uploadFolder(pickedFiles.value, (p) => {
      uploadPct.value = p.pct;
      uploadMsg.value = uiText('正在上传 {0}/{1} 个文件…（{2}%）', [p.filesDone, p.filesTotal, p.pct]);
    });
    uploadedStaging = up.stagingId;
    uploading.value = false;
    const res = await startKbCompileTask({
      stagingId: up.stagingId, // 云端凭据：服务端据它定源/工作区，不填 dir / sourceDir
      origin: 'folder-kb',
      kbType: deriveKbType(name),
      targetWords: words ?? undefined,
      title: name || undefined,
    });
    taskCreated = true;
    if (res.task?.id) stagingByTask.set(res.task.id, up.stagingId);
    // 上传完清掉已选（避免重复上传同一份），知识库名保留。
    pickedFiles.value = [];
    pickedFolderName.value = '';
    await load(true);
    focusKbTask(res.task?.id);
  } catch (e) {
    error.value = (e as Error).message || uiText('上传或启动失败');
    if (uploadedStaging && !taskCreated) {
      try {
        await deleteFolderUpload(uploadedStaging);
      } catch {
        /* 删残暂存区失败无妨：后端超时清扫会兜底 */
      }
    }
  }
  uploading.value = false;
  kbBusy.value = false;
}

/** 滚到刚发起的这条任务、短暂高亮——免得进度藏在表单下方被当成没反应而重复点（冒出重复任务）。 */


/** 继续整理（断点重续）：把中止/出错的任务接着上次往下做（复用同一条卡片·已归集的不重收）。 */


/** 删除整理任务：行内「确认删除」（这类任务可能已跑几十分钟——与定时任务/知识库列表同款，防误点）。 */
const kbConfirmDel = ref('');
/** 汇编任务操作（路径清洗/类型推断/耗时状态文案/定位高亮/选目录/删/导入/续跑）已与另一面板归一到 utils/kbcompileops（2026-08-25）。 */
const { cleanPath, deriveKbType, elapsed, kbStatusText, focusKbTask, onBrowse, onKbDelete, onKbImport, onKbResume, onKbCancel } =
  useKbCompileOps({
    error, picking, dest, kbBusy, kbConfirmDel, kbHighlightId, now, choose,
    load,
  });

/** 在对话里让 AI 整理的文件夹也在这里看进度、中止、续跑。 */
const {
  tasks: chatTasks, load: loadChat, dispose: disposeChat, loadError: chatLoadError, busy: chatBusy, confirmDel: chatConfirmDel,
  cancel: onChatCancel, resume: onChatResume, remove: onChatDelete,
} = useKbTasks(error);

onMounted(() => {
  void load();
  void loadChat();
});
onBeforeUnmount(() => {
  dispose();
  disposeChat();
});
</script>

<template>
  <div class="fkb">
    <p v-if="error" class="err">{{ error }}</p>
    <p v-if="loadError" class="err" role="alert">{{ loadError }} <button class="mini" @click="load()">重新加载</button></p>

    <div class="form">
      <!-- 云端 / 公开模式：没有系统选择框（那读的是服务器磁盘），改「上传你电脑里的文件夹」上来整理 -->
      <template v-if="app.publicMode">
        <div class="pathfield">
          <div class="pathrow">
            <span class="plabel">要整理的文件夹</span>
            <label class="uploadpick">
              <input type="file" :disabled="kbBusy" webkitdirectory multiple class="filehide" @change="onPickFolder" />
              <span class="mini browse-btn">{{ pickedFiles.length ? '重新选择…' : '选择文件夹…' }}</span>
            </label>
            <span v-if="pickedFiles.length" class="pickedname" :title="pickedFolderName">已选「{{ pickedFolderName }}」</span>
          </div>
          <p v-if="pickedFiles.length" class="phelp">共 {{ pickedFiles.length }} 个文件 · {{ fmtBytes(pickedBytes) }}；点「整理成知识库 Word」后<b>先上传再自动整理</b>（只上传、绝不改动你本地文件）</p>
          <p v-else class="phelp">选你<b>自己电脑</b>里的一个文件夹（含所有子目录、各种格式）上传上来整理；成品可直接下载、一键导入知识库</p>
        </div>
        <div v-if="uploading" class="uprow">
          <div class="btrack"><span class="bfill" :style="{ width: uploadPct + '%' }"></span></div>
          <span class="upmsg">{{ uploadMsg }}</span>
        </div>
      </template>
      <!-- 本地桌面模式：照旧用系统选择框选本机文件夹（行为分毫不变） -->
      <template v-else>
        <!-- 本面板比微信资料整理多出来的那一格：要整理的文件夹（源），放最上面 -->
        <div class="pathfield">
          <div class="pathrow">
            <span class="plabel">要整理的文件夹</span>
            <input :disabled="kbBusy" v-model="src" class="in pathin" :placeholder="`如 ${hostText.source}（可粘贴，或点右侧「浏览」从系统窗口选）`" />
            <button type="button" class="mini browse-btn" :disabled="kbBusy || pickingSrc" @click="onBrowseSrc">{{ pickingSrc ? '选择中…' : '浏览…' }}</button>
          </div>
          <p class="phelp">从这个文件夹（含所有子目录、各种格式）归集明文资料、抽文字稿，再汇编成知识库</p>
        </div>
        <div class="pathfield">
          <div class="pathrow">
            <span class="plabel">保存到哪</span>
            <input :disabled="kbBusy" v-model="dest" class="in pathin" :placeholder="`如 ${hostText.output}（可粘贴，或点右侧「浏览」从系统窗口选）`" />
            <button type="button" class="mini browse-btn" :disabled="kbBusy || picking" @click="onBrowse">{{ picking ? '选择中…' : '浏览…' }}</button>
          </div>
          <p class="phelp">归集件、抽出的文字稿、成品知识库 Word 都存这一个文件夹</p>
        </div>
      </template>
      <div class="kbrow">
        <label class="fl kbf">
          <span class="fhead"><span class="lstrong">目标字数</span></span>
          <div class="unitrow">
            <input v-model.number="kbWords" :disabled="kbBusy" :aria-invalid="!wordCount" type="number" step="any" min="1" max="200" class="in" placeholder="10" />
            <span class="unit">万字</span>
          </div>
        </label>
        <label class="fl kbf grow">
          <span class="fhead"><span class="lstrong">知识库命名</span><span class="sub">（据命名自动识别类型，如「销售知识库」→ 销售）</span></span>
          <input :disabled="kbBusy" v-model="kbTitle" class="in" maxlength="120" placeholder="如 销售知识库" />
        </label>
      </div>
      <div class="startrow">
        <button class="primary" :disabled="!canKbStart" @click="onKbStart">整理成知识库 Word</button>
        <span v-if="!wordCount" class="err" role="status">请输入 1 至 200 万字，留空按 10 万字整理。</span>
        <span v-else class="anote">《{{ kbPreviewName }}》目标约 {{ wordCount / 10000 }} 万字，实际篇幅取决于资料内容。</span>
      </div>
    </div>

    <ul v-if="kbTasks.length" class="tlist">
      <li v-for="t in kbTasks" :key="t.id" :id="'kb-task-' + t.id" class="titem" :class="{ hl: kbHighlightId === t.id }">
        <div class="trow1">
          <span class="tname" :title="t.sourceDir || t.dir">{{ t.title || (t.kbType + '知识库') }}</span>
          <span class="badge" :class="t.status">{{ kbStatusText(t.status) }}</span>
        </div>
        <div class="btrack">
          <span class="bfill" :class="[t.status, { indet: t.status === 'running' && !t.progressTotal }]" :style="{ width: t.status === 'done' ? '100%' : (t.progressTotal ? Math.min(100, Math.round(t.progressCompleted * 100 / t.progressTotal)) + '%' : (t.status === 'running' ? '40%' : '0%')) }"></span>
        </div>
        <div class="tmeta">
          <span>
            {{ t.kbType }}知识库 · 目标约 {{ t.targetWords / 10000 }} 万字
            <span v-if="t.progressTotal"> · 已保存断点 {{ t.progressCompleted }}/{{ t.progressTotal }} 节（{{ Math.min(100, Math.round(t.progressCompleted * 100 / t.progressTotal)) }}%）</span>
            <span v-if="t.status === 'running' || t.status === 'done'"> · {{ t.status === 'done' ? '用时' : '已跑' }} {{ elapsed(t) }}</span>
          </span>
        </div>

        <div v-if="t.message || t.error" class="tmsg" :class="{ bad: t.status === 'error' }">{{ t.error || t.message }}</div>

        <!-- 成品下载（同源静态、点即下）+ 一键导入后的回执 -->
        <div v-if="t.status === 'done' && t.files.length" class="kbout">
          <a v-for="(f, i) in t.files" :key="i" class="dlbtn" :href="f.url" :download="f.name" :title="'下载 ' + f.name">⬇ 下载 {{ f.name }}</a>
          <span v-if="t.kbImported" class="chip ok">已导入知识库 {{ t.entriesCreated }} 条</span>
        </div>

        <div class="tbtns">
          <button v-if="t.status === 'running'" class="mini" :disabled="kbBusy" @click="onKbCancel(t.id)">中止</button>
          <button v-if="t.status === 'cancelled' || t.status === 'error'" class="mini resume" :disabled="kbBusy" @click="onKbResume(t.id)" title="接着上次往下做：已抽好的资料不重抽，再汇编出一份新的知识库 Word">继续整理</button>
          <button v-if="t.status === 'done' && t.files.length && !t.kbImported" class="mini resume" :disabled="kbBusy" @click="onKbImport(t.id)" title="把这本知识库的整本正文切条并进你当前角色的知识库（幂等·重复点不翻倍）">一键导入知识库</button>
          <button v-if="t.kbImported" class="mini" @click="emit('view-entries')">查看知识库</button>
          <template v-if="t.status !== 'running' && kbConfirmDel === t.id">
            <span class="cq">删除这条记录？</span>
            <button class="mini danger" :disabled="kbBusy" @click="onKbDelete(t.id)">确认删除</button>
            <button class="mini" :disabled="kbBusy" @click="kbConfirmDel = ''">取消</button>
          </template>
          <button v-else-if="t.status !== 'running'" class="mini danger" :disabled="kbBusy" @click="kbConfirmDel = t.id">删除</button>
        </div>
      </li>
    </ul>

    <p v-if="chatLoadError" class="err" role="alert">在对话里整理的任务没读出来：{{ chatLoadError }} <button class="mini" @click="loadChat()">重新加载</button></p>
    <template v-if="chatTasks.length">
      <p class="lhead">在对话里让 AI 整理的文件夹（整理完直接入库）</p>
      <ul class="tlist">
        <li v-for="t in chatTasks" :key="t.id" class="titem">
          <div class="trow1">
            <span class="tname" :title="t.folder">{{ t.kbTitle }}</span>
            <span class="badge" :class="t.retryable ? 'paused' : t.status">{{ kbTaskStatusText(t) }}</span>
          </div>
          <div class="tmeta">
            <span>{{ t.folder }}<template v-if="t.totalFiles"> · 已读 {{ t.filesProcessed }}/{{ t.totalFiles }} 个文件</template></span>
          </div>
          <div v-if="t.message || t.error" class="tmsg" :class="{ bad: t.status === 'error' }">{{ t.error || t.message }}</div>
          <div class="tbtns">
            <button v-if="t.status === 'running'" class="mini" :disabled="chatBusy" @click="onChatCancel(t.id)">中止</button>
            <button v-if="canResumeKbTask(t)" class="mini resume" :disabled="chatBusy" @click="onChatResume(t.id)" title="从断点接着整理：已经整理好的不重做，补齐后更新知识库里原来那一篇">续跑</button>
            <button v-if="t.status === 'done'" class="mini" @click="emit('view-entries')">查看知识库</button>
            <template v-if="t.status !== 'running' && chatConfirmDel === t.id">
              <span class="cq">删除这条记录？{{ t.status === 'done' ? '知识库里的内容不受影响。' : '' }}{{ canResumeKbTask(t) ? '断点会一起删掉，不能再续跑。' : '' }}</span>
              <button class="mini danger" :disabled="chatBusy" @click="onChatDelete(t.id)">确认删除</button>
              <button class="mini" :disabled="chatBusy" @click="chatConfirmDel = ''">取消</button>
            </template>
            <button v-else-if="t.status !== 'running'" class="mini danger" :disabled="chatBusy" @click="chatConfirmDel = t.id">删除</button>
          </div>
        </li>
      </ul>
    </template>

    <div class="hint">
      {{ app.publicMode ? '所选文件和子目录将上传至服务器，请先移除不需要的文件。' : '系统读取所选目录和子目录中的资料，原文件保持不变。' }}
      完成后可下载 Word 核对内容，再导入当前角色的知识库。
    </div>
    <FolderPicker v-if="folderRequest" :request="folderRequest" />
  </div>
</template>

<style scoped src="./knowledge-tasks.css"></style>
<style scoped>
.fkb { display: flex; flex-direction: column; }
/* 真正的选择文件夹控件藏起来，由旁边的按钮触发。 */
.filehide { display: none; }
.uploadpick { display: inline-flex; flex: none; cursor: pointer; }
.pickedname { flex: 1 1 auto; min-width: 0; overflow: hidden; color: var(--fg); font-size: var(--font-caption); text-overflow: ellipsis; white-space: nowrap; }
.uprow { display: flex; align-items: center; gap: 10px; }
.uprow .btrack { flex: 1 1 auto; }
.upmsg { flex: none; color: var(--fg-dim); font-size: var(--font-caption); white-space: nowrap; }
.phelp b { color: var(--fg); font-weight: 600; }
.lhead { margin: 4px 0 8px; color: var(--fg); font-size: var(--font-control); font-weight: 600; }
</style>
