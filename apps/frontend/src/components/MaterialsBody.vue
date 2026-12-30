<script setup lang="ts">
import { ui as uiText } from '../i18n/ui';
import { useFolderChoice } from '../utils/folderChoice';
import FolderPicker from './FolderPicker.vue';
import { hostText } from '../utils/platform';
import { ref, computed, onMounted, onBeforeUnmount } from 'vue';
import { useAppStore } from '../stores/app';
import { startKbCompileTask } from '../api/kbcompile';
import { useKbCompileOps, kbTargetWords, createKbTaskFeed } from '../utils/kbcompileops'; // 汇编任务操作组合式（两面板归一·2026-08-25）

/**
 * 「微信资料整理 · 整理成知识库 Word」——知识库面板下的一个分页（用户 2026-06-19：一个按钮一键成稿）。
 * 点一下「整理成知识库 Word」：引擎先从本机微信归集明文资料（图片 / Word / PDF / PPT / Excel / 音视频原件，
 * 不需要密钥）、抽成文字稿（markdown），再分章扩写汇编成一本知识库长文 Word；只读源·绝不动原件·分类去重·敏感不收。
 * 生成后可下载查看，满意了一键导入到当前角色知识库。本组件是内嵌正文（无浮层外壳），由 KnowledgePanel 作分页渲染。
 */
// 云端 / 公开模式（用户 2026-07-13）：本功能是从**这台电脑本机的微信**直接归集，通过域名远程访问时服务器上
//   没有用户的微信、隔着网络也读不到，故只在本地桌面版可用；云端如实告知并指向「批量整理知识库」（上传文件夹）。
const app = useAppStore();

const error = ref('');

// 保存位置：引擎在其下建「微信资料整理」存放归集件 / 提取的 md，成品知识库 Word 也落这一个文件夹。
const dest = ref('');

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
const canKbStart = computed(() => !app.publicMode && !!wordCount.value && cleanPath(dest.value).length > 0 && !kbBusy.value && !picking.value);
const { kbTasks, now, load, dispose, loadError } = createKbTaskFeed('materials');

// —— 选择保存位置：弹本机系统「选择文件夹」窗口、拿绝对路径（浏览器拿不到本机绝对路径，故由后端弹系统框）——
const { request: folderRequest, choose } = useFolderChoice();
const picking = ref(false);

// —— 整理成知识库 Word：一键先归集再汇编 / 中止 / 一键导入 / 删除 ——
async function onKbStart(): Promise<void> {
  if (!canKbStart.value) return;
  const cleaned = cleanPath(dest.value); // 就用这一个文件夹（引擎先在其下归集微信资料、抽 md，再汇编）
  if (kbTasks.value.some((t) => t.status === 'running' && t.dir === cleaned)) {
    error.value = uiText('这个文件夹已经在整理中了（见下方进度），不用重复开始。');
    return;
  }
  kbBusy.value = true;
  error.value = '';
  try {
    dest.value = cleaned; // 回填清理后的路径
    const words = wordCount.value;
    const name = cleanPath(kbTitle.value);
    const res = await startKbCompileTask({
      dir: cleaned,
      origin: 'materials', // 显式标明是「微信资料整理」面板的任务（两功能相互独立、各页只见各页的）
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

/** 滚到刚发起的这条任务、短暂高亮——免得进度藏在表单下方被当成没反应而重复点（冒出重复任务）。 */


/** 继续整理（断点重续）：把中止/出错的任务接着上次往下做（复用同一条卡片·已归集的不重收）。 */


/** 删除整理任务：点了先出「确认删除」（这类任务可能已跑几十分钟，误点一秒就没——与定时任务/知识库列表同款行内确认）。 */
const kbConfirmDel = ref('');
/** 汇编任务操作（路径清洗/类型推断/耗时状态文案/定位高亮/选目录/删/导入/续跑）已与另一面板归一到 utils/kbcompileops（2026-08-25）。 */
const { cleanPath, deriveKbType, elapsed, kbStatusText, focusKbTask, onBrowse, onKbDelete, onKbImport, onKbResume, onKbCancel } =
  useKbCompileOps({
    error, picking, dest, kbBusy, kbConfirmDel, kbHighlightId, now, choose,
    load,
  });

onMounted(() => load());
onBeforeUnmount(dispose);
</script>

<template>
  <div class="mat">
    <p v-if="error" class="err">{{ error }}</p>
    <p v-if="loadError" class="err" role="alert">{{ loadError }} <button class="mini" @click="load()">重新加载</button></p>

    <!-- 云端 / 公开模式：本功能读的是「本机微信」，隔着域名访问服务器上没有你的微信、读不到，如实告知并指路上传整理 -->
    <div v-if="app.publicMode" class="cloudnote">
      <p class="cnt">云端无法读取本机微信资料。请切换到「批量整理知识库」，上传要整理的文件夹。</p>
    </div>

    <div v-else class="form">
      <div class="pathfield">
        <div class="pathrow">
          <span class="plabel">保存到哪</span>
          <input :disabled="kbBusy" v-model="dest" class="in pathin" :placeholder="`如 ${hostText.folder}（可粘贴，或点右侧「浏览」从系统窗口选）`" />
          <button type="button" class="mini browse-btn" :disabled="kbBusy || picking" @click="onBrowse">{{ picking ? '选择中…' : '浏览…' }}</button>
        </div>
        <p class="phelp">提取的文字和 Word 文档都将保存在此目录。</p>
      </div>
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
          <span class="tname" :title="t.dir">{{ t.title || (t.kbType + '知识库') }}</span>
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
          <button v-if="t.status === 'cancelled' || t.status === 'error'" class="mini resume" :disabled="kbBusy" @click="onKbResume(t.id)" title="接着上次往下做：已归集的资料不重收，再汇编出一份新的知识库 Word">继续整理</button>
          <button v-if="t.status === 'done' && t.files.length && !t.kbImported" class="mini resume" :disabled="kbBusy" @click="onKbImport(t.id)" title="把这本知识库的整本正文切条并进你当前角色的知识库（幂等·重复点不翻倍）">一键导入知识库</button>
          <template v-if="t.status !== 'running' && kbConfirmDel === t.id">
            <span class="cq">删除这条记录？</span>
            <button class="mini danger" :disabled="kbBusy" @click="onKbDelete(t.id)">确认删除</button>
            <button class="mini" :disabled="kbBusy" @click="kbConfirmDel = ''">取消</button>
          </template>
          <button v-else-if="t.status !== 'running'" class="mini danger" :disabled="kbBusy" @click="kbConfirmDel = t.id">删除</button>
        </div>
      </li>
    </ul>

    <div v-if="!app.publicMode" class="hint">
      系统读取本机微信中的图片、文档和音视频附件，原文件保持不变。请确认有权处理这些资料，生成后先下载核对，再导入知识库。
    </div>
    <FolderPicker v-if="folderRequest" :request="folderRequest" />
  </div>
</template>

<style scoped src="./knowledge-tasks.css"></style>
<style scoped>
.mat { display: flex; flex-direction: column; }
/* 云端读不到本机微信，如实说明，并指路去「批量整理知识库」。 */
.cloudnote { margin-bottom: 12px; padding: 14px 16px; border-radius: var(--ui-radius); background: var(--tile-bg); }
.cnt { margin: 0; color: var(--fg-dim); font-size: var(--font-caption); line-height: 1.7; }
</style>
