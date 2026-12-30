<!-- 输入区（T52 从 ChatHome.vue 拆出 · 2026-11-22 升级 `/` 技能与指令快捷菜单、`@` 工作区文件自动补全与 `↑` 历史提问回溯）：
     三条状态条（附件/已选技能/排队任务）+ 输入框本体。dock=true（对话底栏）＝停止钮 + 可排队/补充发送钮。 -->
<script setup lang="ts">
import { ui as uiText } from '../../i18n/ui';
import { isImeEvent } from '../../utils/panelStack';
import { computed, inject, nextTick, ref, watch, useId } from 'vue';
import { useI18n } from 'vue-i18n';
import { useAppStore } from '../../stores/app';
import { useAuthStore } from '../../stores/auth';
import { ICONS } from '../../utils/icons';
import { fileGlyph } from './glyphs';
import { fmtClock } from '../../utils/attachments';
import { fetchWorkspaceFiles } from '../../api/chat';
import { listSkills, type Skill } from '../../api/skills';
import {
  applyMentionInsertion,
  collectUserPromptHistory,
  detectComposerTrigger,
  matchSlashItems,
  mergeMentionFiles,
  stepPromptHistory,
  type MentionFileItem,
  type SlashItem,
} from '../../utils/composerAssist';
import { CHAT_COMPOSER_CTX } from './ctx';
import ComposerModelBar from './ComposerModelBar.vue';

defineProps<{ dock?: boolean; unsaved?: boolean }>();
defineEmits<{ (e: 'retry-drafts'): void }>();
const { t } = useI18n();
const app = useAppStore();
const auth = useAuthStore();
const {
  attachments, removeAttachment, retryAttachment, activeSkills, removeSkillAt, queuedTasks, cancelQueued,
  dragOver, onComposerDragOver, onComposerDragLeave, onDrop, input, sending, isCodingRun,
  onKeydown, onPaste, pickFiles, micState, onMicClick, onStopClick, currentId, onSendClick,
  messages, allChangedFiles, selectSkill, runSlashCommand,
} = inject(CHAT_COMPOSER_CTX)!;

const textareaEl = ref<HTMLTextAreaElement | null>(null);
function resizeInput() {
  const el = textareaEl.value;
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = el.scrollHeight + 'px';
}
// 键入后马上测高。初次挂载也会收到宽度通知，无需同时强制浏览器排版。
watch(input, resizeInput, { flush: 'post' });
watch(textareaEl, (el, _, clear) => {
  if (!el) return;
  let width = 0;
  let frame = 0;
  const observer = new ResizeObserver(([entry]) => {
    if (entry.contentRect.width === width) return;
    width = entry.contentRect.width;
    // 在观察回调中直接改变同一输入框的高度，会让 WebKit 丢弃这一帧的尺寸通知。
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(resizeInput);
  });
  observer.observe(el);
  clear(() => {
    cancelAnimationFrame(frame);
    observer.disconnect();
  });
});
const cursorPos = ref(0);
const dismissedSig = ref('');
const assistIdx = ref(0);
const assistId = useId();
const assistPop = ref<HTMLElement>();
// 方向键移动选中项时，列表跟着滚，选中项始终看得见。
watch(assistIdx, () => {
  assistPop.value?.querySelector('.assist-item.active')?.scrollIntoView({ block: 'nearest' });
}, { flush: 'post' });

// ── `/` 技能缓存（首次敲 `/` 时按需拉取，15 秒内复用） ──
const cachedSkills = ref<Skill[]>([]);
let skillsLoadedAt = 0;
let skillsLoading = false;
async function ensureSkillsLoaded(): Promise<void> {
  if (skillsLoading || Date.now() - skillsLoadedAt < 15_000) return;
  if (!auth.can('skills')) return;
  skillsLoading = true;
  try {
    const res = await listSkills();
    if (Array.isArray(res?.skills)) cachedSkills.value = res.skills;
    skillsLoadedAt = Date.now();
  } catch {
    /* 技能列表拉不到时仍展示内置快捷指令 */
  } finally {
    skillsLoading = false;
  }
}

// ── `@` 工作区文件异步检索（90ms 防抖 + AbortController） ──
const remoteFiles = ref<string[]>([]);

function syncCursor(): void {
  const el = textareaEl.value;
  cursorPos.value = el ? (el.selectionStart ?? input.value.length) : input.value.length;
}

const trigger = computed(() => detectComposerTrigger(input.value, cursorPos.value));
const triggerSig = computed(() => {
  const tr = trigger.value;
  return tr ? `${tr.mode}:${tr.start}:${tr.query}` : '';
});

// 相同的 @ 关键词在不同对话里也可能对应不同项目。换对话或换词时立刻撤下旧选项。
watch([triggerSig, currentId], ([sig, id], _, cleanup) => {
  const tr = trigger.value;
  assistIdx.value = 0;
  dismissedSig.value = '';
  remoteFiles.value = [];
  if (!tr) return;
  if (tr.mode === 'slash') return void ensureSkillsLoaded();
  const ac = new AbortController();
  const timer = setTimeout(async () => {
    const files = await fetchWorkspaceFiles(tr.query, id, 20, ac.signal);
    if (!ac.signal.aborted && currentId.value === id && triggerSig.value === sig) remoteFiles.value = files;
  }, 90);
  cleanup(() => {
    clearTimeout(timer);
    ac.abort();
  });
});

watch(input, () => {
  nextTick(syncCursor);
});

const slashItems = computed<SlashItem[]>(() => {
  const tr = trigger.value;
  if (!tr || tr.mode !== 'slash') return [];
  return matchSlashItems(tr.query, cachedSkills.value, 10);
});

const mentionItems = computed<MentionFileItem[]>(() => {
  const tr = trigger.value;
  if (!tr || tr.mode !== 'mention') return [];
  const changed = allChangedFiles.value.map((f) => f.path);
  return mergeMentionFiles(tr.query, changed, remoteFiles.value, 10);
});

const assistOpen = computed(() => {
  const tr = trigger.value;
  if (!tr || triggerSig.value === dismissedSig.value) return false;
  return tr.mode === 'slash' ? slashItems.value.length > 0 : mentionItems.value.length > 0;
});

// ── `↑` / `↓` 历史提问回溯状态（切对话或手动打字即归位） ──
const histIdx = ref(-1);
const histSavedDraft = ref('');
let applyingHistory = false;
watch(currentId, () => {
  histIdx.value = -1;
  histSavedDraft.value = '';
  dismissedSig.value = '';
});
watch(input, () => {
  if (!applyingHistory) {
    histIdx.value = -1;
    histSavedDraft.value = '';
  }
});

function pickSlash(item: SlashItem): void {
  const tr = trigger.value;
  const rest = tr ? input.value.slice(tr.end).trimStart() : '';
  input.value = rest;
  dismissedSig.value = '';
  if (item.kind === 'skill' && item.skill) {
    selectSkill(item.skill);
  } else {
    runSlashCommand(item.key);
  }
  nextTick(() => textareaEl.value?.focus());
}

function pickMention(item: MentionFileItem): void {
  const tr = trigger.value;
  if (!tr) return;
  const res = applyMentionInsertion(input.value, tr.start, tr.end, item.path);
  input.value = res.text;
  dismissedSig.value = '';
  nextTick(() => {
    const el = textareaEl.value;
    if (el) {
      el.focus();
      el.setSelectionRange(res.cursor, res.cursor);
      cursorPos.value = res.cursor;
    }
  });
}

function onInputKeydown(e: KeyboardEvent): void {
  if (isImeEvent(e)) return;

  if (assistOpen.value) {
    // Shift+Tab 要能回到前一个控件，组合键选字和移动光标也交给浏览器。
    if (e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) {
      if (e.key === 'Tab') dismissedSig.value = triggerSig.value;
      return;
    }
    const tr = trigger.value!;
    const count = tr.mode === 'slash' ? slashItems.value.length : mentionItems.value.length;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      assistIdx.value = (assistIdx.value + 1) % count;
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      assistIdx.value = (assistIdx.value - 1 + count) % count;
      return;
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      if (e.repeat) return;
      if (tr.mode === 'slash') {
        const hit = slashItems.value[assistIdx.value] || slashItems.value[0];
        if (hit) pickSlash(hit);
      } else {
        const hit = mentionItems.value[assistIdx.value] || mentionItems.value[0];
        if (hit) pickMention(hit);
      }
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      dismissedSig.value = triggerSig.value;
      return;
    }
  }

  // 空框或正在回溯时按 ↑ / ↓ 翻看本对话发过的用户提问
  if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
    const el = textareaEl.value;
    const atStart = !el || (el.selectionStart === 0 && el.selectionEnd === 0);
    const atEnd = !el || (el.selectionStart === input.value.length && el.selectionEnd === input.value.length);
    const canStepUp = e.key === 'ArrowUp' && (histIdx.value >= 0 || (!input.value.trim() && atStart));
    const canStepDown = e.key === 'ArrowDown' && histIdx.value >= 0 && atEnd;
    if (canStepUp || canStepDown) {
      const history = collectUserPromptHistory(messages.value);
      const next = stepPromptHistory(
        history,
        histIdx.value,
        e.key === 'ArrowUp' ? 'up' : 'down',
        input.value,
        histSavedDraft.value,
      );
      if (next) {
        e.preventDefault();
        applyingHistory = true;
        histIdx.value = next.index;
        histSavedDraft.value = next.savedDraft;
        input.value = next.text;
        nextTick(() => {
          applyingHistory = false;
          const box = textareaEl.value;
          if (box) {
            const p = e.key === 'ArrowUp' ? box.value.length : box.value.length;
            box.setSelectionRange(p, p);
            cursorPos.value = p;
          }
        });
        return;
      }
    }
  }

  onKeydown(e);
}

const dockSendLabel = computed(() => {
  if (!sending.value) return uiText('发送');
  if (isCodingRun.value && !attachments.value.length) return uiText('补充给正在干活的 AI');
  return uiText('加入排队');
});
const dockSendTitle = computed(() => {
  if (!sending.value) return uiText('发送');
  if (isCodingRun.value && !attachments.value.length) return uiText('中途补充：不打断当前编程任务，AI 下一步直接读入');
  return uiText('加入排队：前一个任务完成后自动开始');
});
</script>

<template>
  <div v-if="unsaved" class="draft-warning">
    <span role="status">有草稿修改未保存。刷新或关闭前请先复制。</span>
    <button type="button" @click="$emit('retry-drafts')">重试保存</button>
  </div>
  <div v-if="attachments.length" class="attach-strip">
    <div
      v-for="(a, i) in attachments"
      :key="i"
      class="attach-thumb"
      :class="{ 'is-file': a.kind !== 'image' }"
      :title="a.name"
    >
      <img v-if="a.kind === 'image'" :src="a.dataUrl" alt="附件图片" />
      <template v-else>
        <span class="attach-file-ic" aria-hidden="true" v-html="fileGlyph(a.mime, a.name)"></span>
        <span class="attach-file-col">
          <span class="attach-file-name">{{ a.name }}</span>
          <span v-if="a.kind === 'media' && a.durationSec" class="attach-sub">时长 {{ fmtClock(a.durationSec) }}</span>
          <span v-if="a.phase === 'processing'" class="attach-status">正在准备…</span>
          <span v-else-if="a.phase === 'uploading'" class="attach-status">
            <span class="attach-bar" role="progressbar" :aria-label="'上传 ' + a.name" :aria-valuenow="a.pct || 0">
              <i :style="{ width: (a.pct || 0) + '%' }"></i>
            </span>
            <span class="attach-elapsed">{{ a.pct === 100 ? '等待服务确认' : '上传 ' + (a.pct || 0) + '%' }}</span>
          </span>
          <span v-else-if="a.error" class="attach-status err" role="status">{{ a.error }}</span>
          <span v-else-if="a.kind === 'media' && a.mediaUrl && !a.text" class="attach-status ready" role="status">
            <span class="attach-ok">✓</span>已上传
          </span>
        </span>
        <button v-if="a.error && a.retryable" class="attach-retry" type="button"
          :aria-label="(a.kind === 'media' ? '重新上传 ' : '重新读取 ') + a.name" @click="retryAttachment(a)">重试</button>
      </template>
      <button class="attach-x" type="button" @click="removeAttachment(i)" :aria-label="'移除附件 ' + a.name">✕</button>
    </div>
  </div>
  <div v-if="activeSkills.length" class="skill-strip">
    <span v-for="(s, si) in activeSkills" :key="s.id || si" class="skill-chip">
      <span class="skill-chip-ic" aria-hidden="true" v-html="ICONS.skill"></span>
      <span class="skill-chip-name">技能：{{ s.name }}</span>
      <button class="skill-chip-x" type="button" :aria-label="'取消选用 ' + s.name" title="取消选用这个技能" @click="removeSkillAt(si)">✕</button>
    </span>
  </div>
  <div v-if="queuedTasks.length" class="queue-strip">
    <span class="queue-head"><span class="queue-ic" aria-hidden="true" v-html="ICONS.clock"></span>排队中 · {{ queuedTasks.length }} 个，前一个完成后自动开始</span>
    <span
      v-for="(q, qi) in queuedTasks"
      :key="qi"
      class="queue-chip"
      :title="q.text || '附件任务'"
    >
      <span class="queue-chip-n">{{ qi + 1 }}</span>
      <span class="queue-chip-txt">{{ q.text || '（附件任务）' }}</span>
      <button class="queue-chip-x" type="button" aria-label="取消这条排队" title="取消这条排队" @click="cancelQueued(qi)">✕</button>
    </span>
  </div>
  <div
    class="composer"
    :class="{ 'drag-over': dragOver, docked: dock }"
    @dragover="onComposerDragOver"
    @dragleave="onComposerDragLeave"
    @drop="onDrop"
  >
    <!-- `/` 快捷指令·技能 与 `@` 工作区文件补全浮层 -->
    <div v-if="assistOpen && trigger" ref="assistPop" :id="assistId" class="assist-pop" role="listbox" :aria-label="trigger.mode === 'slash' ? '快捷指令与技能' : '引用工作区文件'">
      <div class="assist-head" role="presentation">
        <span>{{ trigger.mode === 'slash' ? '快捷指令与技能' : '引用工作区文件' }}</span>
        <span class="assist-kbd">↑↓ 选择 · Enter/Tab 填入 · Esc 关闭</span>
      </div>
      <template v-if="trigger.mode === 'slash'">
        <button
          v-for="(it, idx) in slashItems"
          :key="it.key"
          type="button"
          class="assist-item"
          role="option"
          tabindex="-1"
          :id="`${assistId}-${idx}`"
          :aria-selected="idx === assistIdx"
          :class="{ active: idx === assistIdx }"
          @mousedown.left.prevent
          @click="pickSlash(it)"
          @mousemove="assistIdx = idx"
        >
          <span class="assist-ic" aria-hidden="true" v-html="it.kind === 'skill' ? ICONS.skill : ICONS.command"></span>
          <span class="assist-main">
            <span class="assist-name">{{ it.label }}<span class="assist-trig">{{ it.trigger }}</span></span>
            <span v-if="it.hint" class="assist-hint">{{ it.hint }}</span>
          </span>
        </button>
      </template>
      <template v-else>
        <button
          v-for="(fi, idx) in mentionItems"
          :key="fi.path"
          type="button"
          class="assist-item"
          role="option"
          tabindex="-1"
          :id="`${assistId}-${idx}`"
          :aria-selected="idx === assistIdx"
          :class="{ active: idx === assistIdx }"
          @mousedown.left.prevent
          @click="pickMention(fi)"
          @mousemove="assistIdx = idx"
        >
          <span class="assist-ic" aria-hidden="true" v-html="ICONS.files"></span>
          <span class="assist-path">{{ fi.path }}</span>
          <span v-if="fi.recent" class="assist-tag">本次改动</span>
        </button>
      </template>
    </div>

    <textarea
      ref="textareaEl"
      v-model="input"
      class="composer-input"
      :placeholder="sending && isCodingRun ? t('home.steerPlaceholder') : (sending ? t('home.queuePlaceholder') : t('home.placeholder'))"
      rows="1"
      aria-autocomplete="list"
      :aria-controls="assistOpen ? assistId : undefined"
      :aria-activedescendant="assistOpen ? `${assistId}-${assistIdx}` : undefined"
      @focus="dismissedSig = ''"
      @input="syncCursor"
      @keydown="onInputKeydown"
      @keyup="syncCursor"
      @click="syncCursor"
      @paste="onPaste"
    ></textarea>
    <div class="composer-row">
      <button class="attach-btn" type="button" @click="pickFiles" aria-label="添加文件" title="添加文件（图片 / Word / Excel / PDF / 文本等，可拖拽、粘贴，多选不限；输入 @ 可直接引用项目文件，输入 / 可调用技能与快捷指令）">
        <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
          <path d="M21 11.5l-8.5 8.5a5 5 0 0 1-7-7l8.5-8.5a3.4 3.4 0 0 1 4.8 4.8l-8.5 8.5a1.8 1.8 0 0 1-2.6-2.6l7.8-7.8" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </button>
      <button class="minimal-btn" :class="{ on: app.minimalMode }" type="button" data-testid="minimal-toggle"
              aria-label="极简模式" :aria-pressed="app.minimalMode"
              :title="app.minimalMode ? '切回普通模式' : '极简模式只带最近几轮对话，不自动加载技能、记忆或知识库'"
              @click="app.setMinimalMode(!app.minimalMode)">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true">
          <path d="M13.5 2 4 14h7l-.5 8L20 10h-7z" />
        </svg>
      </button>
      <button
        v-if="app.voiceInput"
        class="mic-btn"
        :class="{ recording: micState === 'recording', busy: micState === 'transcribing' }"
        type="button"
        :disabled="micState === 'transcribing'"
        :aria-label="micState === 'recording' ? '停止录音并识别' : micState === 'transcribing' ? '识别中' : '语音输入'"
        :title="micState === 'recording' ? '正在听，边说边出字，点一下结束' : micState === 'transcribing' ? '识别中…' : '语音输入（说话转文字·不限时长）'"
        @click="onMicClick"
      >
        <svg v-if="micState === 'transcribing'" class="mic-spin" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
          <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-dasharray="42 14" />
        </svg>
        <svg v-else viewBox="0 0 24 24" width="21" height="21" aria-hidden="true">
          <rect x="9" y="3" width="6" height="11" rx="3" fill="none" stroke="currentColor" stroke-width="1.7" />
          <path d="M6 11a6 6 0 0 0 12 0M12 17v3.5M8.5 20.5h7" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </button>
      <div class="composer-spacer"></div>
      <ComposerModelBar v-if="auth.can('models')" />
      <button
        v-if="dock && sending"
        class="send stop"
        type="button"
        aria-label="停止生成"
        title="停止生成"
        @click="onStopClick"
      >
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
          <rect x="5" y="5" width="14" height="14" rx="2.5" fill="currentColor" />
        </svg>
      </button>
      <button
        v-if="!dock || !sending || input.trim() || attachments.length"
        class="send"
        type="button"
        :class="{ active: input.trim() || attachments.length, queue: dock && sending }"
        :disabled="!input.trim() && !attachments.length"
        :aria-label="dock ? dockSendLabel : '发送'"
        :title="dock ? dockSendTitle : '发送'"
        @click="onSendClick"
      >
        <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
          <path d="M12 20V4m-7 7 7-7 7 7" fill="none" stroke="currentColor" stroke-width="2.15" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </button>
    </div>
  </div>
</template>

<style scoped>
.composer, .skill-strip, .queue-strip, .attach-strip, .draft-warning {
  width: var(--composer-width, 100%);
  min-width: 0;
}
.draft-warning {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 6px 4px 12px;
  margin-bottom: 6px;
  box-sizing: border-box;
  border-radius: var(--control-radius);
  background: var(--ui-selected);
  color: var(--action-ink);
  font-size: var(--font-control);
  line-height: 1.5;
}
.draft-warning button { flex: none; }
.skill-strip {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 8px;
}
.skill-chip {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  flex: 0 0 auto;
  max-width: 100%;
  padding: 5px 7px 5px 12px;
  border-radius: 15px;
  background: color-mix(in srgb, var(--primary-fill) 12%, transparent);
  color: var(--action-ink);
  font-size: var(--font-caption);
}
:is(.skill-chip-ic, .queue-ic, .assist-ic, .attach-file-ic) :deep(svg) { display: block; width: 100%; height: 100%; }
.skill-chip-ic, .queue-ic {
  flex: 0 0 auto;
  width: 14px;
  height: 14px;
}
.skill-chip-name {
  overflow-wrap: anywhere;
  min-width: 0;
  font-weight: 500;
}
.skill-chip-x, .queue-chip-x {
  position: relative;
  flex: 0 0 auto;
  width: 20px;
  height: 20px;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: none;
  border-radius: 50%;
  background: transparent;
  color: inherit;
  font-size: 11px;
  cursor: pointer;
}
.skill-chip-x:hover, .queue-chip-x:hover {
  color: var(--fg);
  background: var(--chip-hover);
}
.queue-strip {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  gap: 6px;
  max-height: 15dvh;
  overflow: auto;
  margin-bottom: 8px;
}
.queue-head {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: var(--font-caption);
  color: var(--fg-dim);
  margin-right: 2px;
}
.queue-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 240px;
  padding: 4px 6px;
  border-radius: 999px;
  background: var(--chip-bg);
  color: var(--fg-dim);
  font-size: var(--font-caption);
}
.queue-chip-n {
  flex: 0 0 auto;
  min-width: 18px;
  height: 18px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 9px;
  background: var(--primary-fill);
  color: #fff;
  font-size: 11px;
  font-weight: 600;
}
.queue-chip-txt {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.composer {
  container: composer / inline-size;
  display: flex;
  flex-direction: column;
  position: relative;
  gap: 16px;
  padding: 16px 12px 12px;
  background: var(--composer-surface);
  border: 1px solid var(--tile-line);
  border-radius: var(--ui-panel-radius);
  box-shadow: var(--field-shadow);
  transition: border-color 160ms, box-shadow 160ms;
}
.assist-pop {
  position: absolute;
  left: 8px;
  right: 8px;
  bottom: calc(100% + 8px);
  z-index: 45;
  max-height: min(280px, 32dvh);
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 6px;
  border-radius: var(--menu-radius);
  background: var(--material);
  -webkit-backdrop-filter: var(--material-blur);
  backdrop-filter: var(--material-blur);
  box-shadow: var(--menu-shadow);
  text-align: left;
}
.assist-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 8px 6px;
  font-size: var(--font-caption);
  color: var(--fg-dim);
  border-bottom: 1px solid var(--line-soft);
  margin-bottom: 4px;
}
.assist-kbd {
  font-size: 11px;
}
.assist-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 32px;
  padding: 5px 9px;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: var(--fg);
  font-family: inherit;
  font-size: var(--font-caption);
  text-align: left;
  cursor: pointer;
}
.assist-ic {
  flex: 0 0 auto;
  width: 16px;
  height: 16px;
  color: var(--fg-dim);
}
.assist-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.assist-name {
  font-weight: 500;
  display: flex;
  align-items: center;
  gap: 6px;
}
.assist-trig {
  font-weight: 400;
  font-size: var(--font-caption);
  font-family: var(--ui-mono);
  color: var(--fg-faint);
}
.assist-hint {
  font-size: var(--font-caption);
  color: var(--fg-dim);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.assist-path {
  overflow-wrap: anywhere;
  flex: 1;
  min-width: 0;
  font-family: var(--ui-mono);
  font-size: var(--font-caption);
}
.assist-tag {
  flex: 0 0 auto;
  font-size: 11px;
  padding: 1px 7px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--primary-fill) 12%, transparent);
  color: var(--action-ink);
}
/* 鼠标移到哪行、方向键停在哪行，都由 active 标出，同一时间只亮一行。 */
.assist-item.active, .assist-item.active :is(.assist-ic, .assist-trig, .assist-hint, .assist-tag) { color: #fff; }
/* 透明的轮廓平时看不见。Windows 高对比度模式会抹掉蓝底，由它画出停在哪一行。 */
.assist-item.active { background: var(--primary-fill); outline: 2px solid transparent; outline-offset: -2px; }
.assist-item.active .assist-tag { background: var(--primary-hover); }
.composer-row {
  display: flex;
  align-items: center;
  gap: 4px;
  width: 100%;
}
.composer-spacer {
  flex: 1 1 auto;
  min-width: 0;
}
.composer:focus-within {
  border-color: color-mix(in srgb, var(--primary-fill) 60%, transparent);
  box-shadow: var(--focus-ring);
}
.composer.drag-over {
  border-color: var(--primary-fill);
  background: color-mix(in srgb, var(--primary-fill) 9%, var(--composer-surface));
}
.composer-input {
  width: 100%;
  min-width: 0;
  resize: none;
  border: none;
  outline: none;
  background: transparent;
  color: var(--fg);
  font-size: var(--font-reading);
  line-height: 1.6;
  max-height: clamp(40px, 22dvh, 160px);
  overflow-y: auto;
  font-family: inherit;
  padding: 4px 8px;
}
.composer-input::placeholder {
  color: var(--fg-faint);
}
.composer-row > button {
  flex: none;
  display: grid;
  place-items: center;
  position: relative;
  width: 36px;
  height: 36px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  color: var(--fg-dim);
  background: transparent;
  cursor: pointer;
  transition: color 140ms, background-color 140ms;
}
.composer-row > button:disabled { cursor: default; }
@media (hover: hover) {
  .composer-row > button:where(:not(.send, .recording, :disabled)):hover {
    background-color: var(--chip-bg);
    color: var(--fg);
  }
}
.composer-row > :is(.minimal-btn.on, .mic-btn.busy) {
  color: var(--action-ink);
  background: color-mix(in srgb, var(--primary-fill) 14%, transparent);
}
.minimal-btn.on svg { fill: currentColor; }
.composer-row .send {
  margin-left: 6px;
  color: var(--fg-faint);
  background: var(--chip-bg);
}
.composer-row .send.active {
  color: #fff;
  background: var(--primary-fill);
}
/* 生成中加进排队的不是主操作，用浅蓝底，红色的停止键才最醒目。 */
.composer-row .send.queue {
  color: var(--action-ink);
  background: color-mix(in srgb, var(--primary-fill) 14%, transparent);
}
.composer-row > :is(.send.stop, .mic-btn.recording) {
  background: var(--danger-fill);
  color: #fff;
}
@media (hover: hover) {
  .composer-row .send.active:enabled:hover { background: var(--primary-hover); }
  .composer-row .send.queue:enabled:hover { background: color-mix(in srgb, var(--primary-fill) 17%, transparent); }
}
.mic-btn.recording {
  animation: mic-pulse 1.4s ease-in-out infinite;
}
.mic-spin {
  animation: mic-rot 0.8s linear infinite;
  transform-origin: 50% 50%;
}
@keyframes mic-pulse {
  0%,
  100% {
    box-shadow: 0 0 0 0 color-mix(in srgb, var(--danger-fill) 50%, transparent);
  }
  50% {
    box-shadow: 0 0 0 6px transparent;
  }
}
@keyframes mic-rot {
  to {
    transform: rotate(360deg);
  }
}

.attach-strip {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 8px;
}
.attach-thumb {
  position: relative;
  width: 60px;
  height: 60px;
  border-radius: 10px;
  overflow: hidden;
}
.attach-thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.attach-thumb.is-file {
  width: auto;
  max-width: min(100%, 420px);
  height: auto;
  min-height: 60px;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 30px 8px 10px;
  background: var(--chip-bg);
}
/* 与消息里的文件卡片同一种图标块。 */
.attach-file-ic {
  box-sizing: border-box;
  flex: none;
  width: 34px;
  height: 38px;
  padding: 9.5px 7.5px;
  border-radius: 7px;
  color: var(--action-ink);
  background: color-mix(in srgb, var(--primary-fill) 12%, transparent);
}
.attach-file-col {
  display: flex;
  flex-direction: column;
  min-width: 0;
  gap: 1px;
}
.attach-file-name {
  overflow-wrap: anywhere;
  font-size: var(--font-caption);
  color: var(--fg);
}
.attach-status {
  overflow-wrap: anywhere;
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: var(--font-caption);
  color: var(--fg-faint);
}
.attach-status.err {
  color: var(--danger);
}
.attach-retry, .draft-warning button {
  flex: none;
  min-height: 36px;
  min-width: 44px;
  margin-right: 6px;
  border: 1px solid var(--tile-line);
  border-radius: var(--control-radius);
  background: var(--dialog-surface);
  color: var(--action-ink);
  font: inherit;
  font-size: var(--font-control);
  cursor: pointer;
}
.attach-retry:hover, .draft-warning button:hover { background: var(--ui-selected); }
.attach-sub {
  font-size: 11px;
  color: var(--fg-faint);
  overflow-wrap: anywhere;
}
.attach-bar {
  position: relative;
  width: 70px;
  height: 4px;
  border-radius: 3px;
  background: var(--switch-off);
  overflow: hidden;
  flex-shrink: 0;
}
.attach-bar > i {
  position: absolute;
  inset: 0 auto 0 0;
  border-radius: 3px;
  background: var(--primary-fill);
  transition: width 0.2s ease;
}
.attach-elapsed {
  font-variant-numeric: tabular-nums;
}
.attach-status.ready {
  color: var(--ok);
}
.attach-ok {
  font-weight: 600;
}

.attach-x {
  position: absolute;
  top: 2px;
  right: 2px;
  width: 24px;
  height: 24px;
  border-radius: 50%;
  border: none;
  background: rgb(0 0 0 / .62); /* 压在图片上，图可能很白，用固定的深底白字 */
  color: #fff;
  font-size: 11px;
  line-height: 1;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
}
.is-file .attach-x { color: var(--fg-dim); background: var(--chip-bg); }
.is-file .attach-x:hover { color: var(--fg); background: var(--chip-hover); }
/* 看着小，点按范围放大到够手指点。 */
@media (hover: none) {
  :is(.skill-chip-x, .queue-chip-x, .attach-x)::after { content: ''; position: absolute; inset: -10px; }
  .composer-row > button { width: 40px; height: 40px; } /* 和旁边的模型、推理按钮一样高 */
  /* 放大的范围不能伸出上下两条的边，否则那一条自己会晃着滚。 */
  .skill-strip .skill-chip-x::after, .queue-strip .queue-chip-x::after { inset: -10px -6px -10px -14px; }
  .skill-strip, .queue-strip { margin-block: -6px 2px; padding-block: 6px; }
  .assist-item { min-height: 44px; }
}

@media (max-width: 720px) {
  .composer {
    padding: 12px 10px 10px;
    gap: 14px;
  }
}
/* 手机竖屏：说明占一行，排队的几条换到下一行。挤在一行里会被推到屏幕外。 */
@media (max-width: 500px) {
  .queue-strip { flex-wrap: wrap; }
}
@container composer (max-width: 420px) {
  .composer-row { gap: 2px; }
  .composer-row .send { margin-left: 2px; }
  .assist-kbd { display: none; }
}
/* 窄屏按输入区实际宽度布局。生成中同时有「停止」和「排队」，或开了语音输入，都要多留一格。 */
@container composer (max-width: 360px) {
  .composer-row:has(.send.queue, .mic-btn) { flex-wrap: wrap; }
  .composer-row:has(.send.queue, .mic-btn) .mb-bar { flex-basis: 100%; order: -1; }
}
@container composer (max-width: 315px) {
  .composer-row { flex-wrap: wrap; }
  .composer-row .mb-bar { flex-basis: 100%; order: -1; }
}
@media (prefers-reduced-motion: reduce) {
  .composer, .composer-row > button, .attach-bar > i { transition: none; }
  .mic-btn.recording, .mic-spin { animation: none; }
}
.docked { padding: 11px 12px 10px; gap: 7px; }
.attach-strip, .skill-strip {
  align-items: flex-start;
  flex-shrink: 0;
  overflow-y: auto;
  max-height: clamp(68px, 20dvh, 168px); /* 手机上正好放下两行附件 */
}
.attach-strip > *, .skill-strip > *, .queue-strip > * { flex-shrink: 0; }
@media (max-height: 450px) {
  .docked { padding: 4px 8px; gap: 0; }
  .docked .composer-input { max-height: 18dvh; }
}
</style>
