<script setup lang="ts">
import { ui as uiText } from '../i18n/ui';
import { isImeEvent } from '../utils/panelStack';
import OwlSign from './chat/OwlSign.vue';
import MessageText from './chat/MessageText.vue';
import MessageMenu from './chat/MessageMenu.vue';
import { ref, computed, onMounted, onBeforeUnmount } from 'vue';
import {
  getGroupMessages,
  postGroupMessage,
  deleteGroupMessage,
  clearGroupMessages,
  type GroupRoom,
  type GroupMessage,
} from '../api/groupchat';
import { useMsgStreamBody, fmtTs } from '../utils/msgstream'; // 消息流本体操作组合式（两面板归一·2026-08-25）
import { renderMarkdownCached } from '../utils/markdown';
import { ICONS } from '../utils/icons';
import { onCodeCopyClick } from '../utils/clipboard';
import { fileTypeIcon, fileTypeLabel, fileTypeClass } from '../utils/toolicons'; // 产物卡图标 / 类型名（与外部通道记录页同一处）

/**
 * 工作组 · 群聊（全屏沉浸视图，与外部通道对话记录同观感）：
 * 打开一个房间 → 看人类/各 AI 角色的消息 → 输入框发言 → 后台触发房内 AI 成员**轮流协同回复**，
 * 前端 3s 轮询看回复陆续出现。人类「我」靠右纯文本；AI 角色靠左、Markdown 渲染、带角色名。
 * 用 <Teleport to="body"> 脱离玻璃祖先，fixed 真铺满。
 */
const props = defineProps<{ room: GroupRoom }>();
const emit = defineEmits<{ (e: 'close'): void }>();

const messages = ref<GroupMessage[]>([]);
const loading = ref(true);
const err = ref('');
const bodyEl = ref<HTMLElement | null>(null);
const atBottom = ref(true);
const confirmClear = ref(false);
const busy = ref(false);

const draft = ref('');
const sending = ref(false);
const mutating = ref(false); // 删除中暂停轮询应用，防在飞轮询把刚删的刷回来

// AI 回复进行中指示：发出后保持，直到「已有 AI 回复到达且停增一段」或兜底超时。
// 关键：settle 计时只在**首条回复到达后**才起算——否则慢模型第一条回复要十几秒，指示会被过早撤掉。
const replying = ref(false);
let replyStartAt = 0;
let lastReplyAt = 0; // 最近一条 AI 回复到达的时刻
let gotReply = false; // 本轮是否已有 AI 回复到达
const REPLY_SETTLE_MS = 12_000; // 有回复后、停增这么久视为本轮结束
const REPLY_MAX_MS = 600_000; // 兜底 10 分钟（多成员 × 慢模型可能很久）

const aiNames = computed(() => props.room.aiMembers.map((m) => m.name).join('、'));

let pollTimer: number | null = null;

function sameTail(a: GroupMessage[], b: GroupMessage[]): boolean {
  if (a.length !== b.length) return false;
  const la = a[a.length - 1];
  const lb = b[b.length - 1];
  return !la || !lb || la.id === lb.id;
}

async function refresh(initial = false) {
  if (initial) loading.value = true;
  try {
    const next = (await getGroupMessages(props.room.id)).messages;
    if (!sameTail(next, messages.value)) {
      const grew = next.length > messages.value.length;
      messages.value = next;
      // 本轮等回复期间：末条是发送时刻之后的 AI 回复 → 标记已收到回复、刷新停增计时起点。
      if (grew && replying.value) {
        const last = next[next.length - 1];
        if (last && last.sender.kind === 'ai' && last.ts >= replyStartAt - 1000) {
          gotReply = true;
          lastReplyAt = Date.now();
        }
      }
      scrollToBottom();
    }
  } catch (e) {
    if (initial) err.value = (e as Error).message || uiText('加载失败');
  }
  if (initial) loading.value = false;
}

async function poll() {
  if (mutating.value || busy.value || document.hidden) return;
  await refresh(false);
  // 收尾 AI 回复指示：已有回复且停增 SETTLE，或兜底超时 → 撤。等首条回复期间只看兜底超时（不被 SETTLE 过早撤）。
  if (replying.value) {
    const now = Date.now();
    if (now - replyStartAt > REPLY_MAX_MS || (gotReply && now - lastReplyAt > REPLY_SETTLE_MS)) {
      replying.value = false;
    }
  }
}


async function send() {
  const text = draft.value.trim();
  if (!text || sending.value) return;
  sending.value = true;
  err.value = '';
  try {
    const r = await postGroupMessage(props.room.id, text, '我');
    draft.value = '';
    if (r && r.note) err.value = r.note; // 如"房间还没有 AI 成员"
    else {
      replying.value = true;
      replyStartAt = Date.now();
      gotReply = false;
      lastReplyAt = 0;
    }
    await refresh(false); // 立刻拉一次：自己的发言即时出现
  } catch (e) {
    err.value = (e as Error).message || uiText('发送失败');
  }
  sending.value = false;
}

// 右键单删
const menu = ref<{ x: number; y: number; id: string } | null>(null);
/** 消息流本体操作（滚到底/判在底/草稿回车发送/关菜单）已与另一面板归一到 utils/msgstream（2026-08-25）。 */
const { scrollToBottom, onBodyScroll, onDraftKeydown, closeMenu, openMenu } = useMsgStreamBody({ bodyEl, atBottom, menu, send });
async function delMsg() {
  const m = menu.value;
  closeMenu();
  if (!m) return;
  const prev = messages.value;
  mutating.value = true;
  messages.value = messages.value.filter((x) => x.id !== m.id);
  try {
    await deleteGroupMessage(props.room.id, m.id);
  } catch (e) {
    messages.value = prev;
    err.value = (e as Error).message || uiText('删除失败');
  } finally {
    mutating.value = false;
  }
}

async function clearAll() {
  busy.value = true;
  try {
    await clearGroupMessages(props.room.id);
    messages.value = [];
    confirmClear.value = false;
  } catch (e) {
    err.value = (e as Error).message;
  }
  busy.value = false;
}


// 代码块「复制」键的点击处理走 utils/clipboard.ts 的共享 onCodeCopyClick（三处渲染面共用·模板里 @click 直接挂它）。

// BUG-11 复证（2026-08-20）：原先挂冒泡段——房间里按 Esc，全局关闭链（注册更早）先把整个工作组面板关了、
// 这里再退房间/关菜单，一键关两层。改挂捕获段 + stopPropagation：这枚 Esc 只退最上面一层（菜单→房间），
// 全局链收不到，背后的工作组面板原地不动（层层可退）。
function onEsc(e: KeyboardEvent) {
  if (e.key === 'Escape' && !isImeEvent(e)) {
    e.stopPropagation();
    if (menu.value) closeMenu();
    else emit('close');
  }
}
// 手机宽度用短提示（2026-09-18）：完整那句在窄屏会折成两三行、被只有一行高的输入框截掉半截；
//   「Enter 发送，Shift+Enter 换行」在手机键盘上也用不上。电脑上照旧显示完整那句。
const NARROW = '(max-width: 640px)';
const narrow = ref(typeof window !== 'undefined' && !!window.matchMedia?.(NARROW).matches);
let narrowMql: MediaQueryList | undefined;
function onNarrow(e: MediaQueryListEvent) {
  narrow.value = e.matches;
}
const draftPlaceholder = computed(() =>
  narrow.value ? uiText('@角色名 可单独提问') : uiText('发给全组，@角色名 可单独提问。Enter 发送，Shift+Enter 换行'),
);
onMounted(() => {
  window.addEventListener('keydown', onEsc, true);
  void refresh(true);
  pollTimer = window.setInterval(() => void poll(), 3000);
  narrowMql = window.matchMedia?.(NARROW);
  if (narrowMql) {
    narrow.value = narrowMql.matches;
    narrowMql.addEventListener('change', onNarrow);
  }
});
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onEsc, true);
  if (pollTimer !== null) clearInterval(pollTimer);
  narrowMql?.removeEventListener('change', onNarrow);
});
</script>

<template>
  <Teleport to="body">
    <div class="gr-screen" v-focus-layer role="dialog" aria-modal="true" :aria-label="'群聊 · ' + room.name">
      <header class="gr-top" data-drag>
        <div class="gr-top-main">
          <button class="gr-back" type="button" @click="emit('close')" aria-label="返回">
            <span class="gr-back-arrow">←</span><span class="gr-back-text">返回</span>
          </button>
          <strong class="gr-title" :title="room.name">{{ room.name }}</strong>
          <span class="gr-members" :title="aiNames">{{ room.aiMembers.length }} 个 AI · {{ room.humanMembers.length }} 人</span>
        </div>
        <div class="gr-top-actions">
          <template v-if="confirmClear">
            <span class="gr-cq">清空全部记录？不可恢复</span>
            <button class="gr-mini" @click="confirmClear = false">取消</button>
            <button class="gr-mini danger" :disabled="busy" @click="clearAll">确认清空</button>
          </template>
          <button v-else class="gr-mini danger" :disabled="busy || !messages.length" @click="confirmClear = true">
            清空记录
          </button>
          <button class="gr-x" @click="emit('close')" aria-label="关闭" v-html="ICONS.close"></button>
        </div>
      </header>

      <div ref="bodyEl" class="gr-body" @scroll.passive="onBodyScroll">
        <p v-if="err" class="gr-err">{{ err }}</p>
        <div v-if="loading" class="gr-empty">加载中…</div>
        <template v-else>
          <div v-if="!messages.length" class="gr-empty rich">
            <p class="gr-rt">还没有对话</p>
            <p class="gr-rs">在下面发一条消息，房间里的 AI 角色（{{ aiNames || '请先邀请角色进房' }}）会轮流给出各自的看法。</p>
          </div>
          <div v-else class="gr-thread">
            <div
              v-for="m in messages"
              :key="m.id"
              class="gr-msg"
              :class="m.sender.kind === 'human' && m.sender.name === '我' ? 'mine' : 'other'"
              @contextmenu="openMenu($event, m.id)"
            >
              <div class="gr-who-row">
                <OwlSign v-if="m.sender.kind === 'ai'" class="gr-avatar" />
                <span v-else class="gr-avatar" :class="m.sender.kind">{{ (m.sender.name || '?').slice(0, 1) }}</span>
                <span class="gr-who">{{ m.sender.name }}</span>
                <span v-if="m.sender.kind === 'ai'" class="gr-tag">AI</span>
                <span class="gr-time">{{ fmtTs(m.ts) }}</span>
              </div>
              <div v-if="m.sender.kind === 'human'" class="gr-bubble human selectable"><MessageText :text="m.text || ''" @resize="onBodyScroll" /></div>
              <div v-else-if="m.text" class="gr-bubble ai"><div class="md" v-html="renderMarkdownCached(m.text)" @click="onCodeCopyClick"></div></div>
              <!-- 2026-09-18：成员交出来的产物——图片直接显示（点开看原图），文档出下载卡（与外部通道记录页的产物卡同款） -->
              <div v-if="m.attachments?.length" class="gr-atts">
                <template v-for="f in m.attachments" :key="f.url">
                  <a v-if="f.kind === 'image'" class="gr-att-img" :href="f.url" target="_blank" rel="noopener" title="查看原图">
                    <img :src="f.url" :alt="f.name || '图片'" loading="lazy" />
                  </a>
                  <div v-else class="gr-artifact" :class="fileTypeClass(f.mime, f.name)">
                    <span class="gr-artifact-ico" aria-hidden="true" v-html="fileTypeIcon(f.mime, f.name)"></span>
                    <div class="gr-artifact-info">
                      <span class="gr-artifact-name">{{ f.name || '文件' }}</span>
                      <span class="gr-artifact-meta">{{ fileTypeLabel(f.mime, f.name) }}</span>
                    </div>
                    <a :href="f.url" :download="f.name || ''" class="gr-artifact-dl" title="下载"><span aria-hidden="true" v-html="ICONS.download"></span></a>
                  </div>
                </template>
              </div>
            </div>
            <div v-if="replying" class="gr-replying">
              <span class="gr-dot" aria-hidden="true"></span>
              <span>AI 成员正在轮流回复…</span>
            </div>
          </div>
        </template>
      </div>

      <footer class="gr-input">
        <button
          v-if="!atBottom && messages.length"
          class="gr-to-bottom"
          type="button"
          title="回到最新"
          @click="scrollToBottom(true)"
        >
          <span class="ic" v-html="ICONS.down"></span>
        </button>
        <div class="gr-input-inner">
          <textarea
            v-model="draft"
            class="gr-input-box"
            rows="1"
            aria-label="群聊消息"
            :placeholder="draftPlaceholder"
            :disabled="sending"
            @keydown="onDraftKeydown"
          ></textarea>
          <button class="gr-send" type="button" :disabled="sending || !draft.trim()" @click="send">
            {{ sending ? '发送中…' : '发送' }}
          </button>
        </div>
      </footer>

      <MessageMenu v-if="menu" prefix="gr" :point="menu" @close="closeMenu"
        :items="[{ label: '删除这条', icon: 'trash', run: delMsg }]" />
    </div>
  </Teleport>
</template>

<style scoped>
/* 和外部通道记录、主对话页同一副长相：自己的话是右边的灰底气泡，AI 的回复直接铺在页面上。 */
.gr-screen {
  --thread-width: min(800px, calc(100% - 32px));
  position: fixed;
  inset: 0;
  z-index: 82;
  display: flex;
  flex-direction: column;
  background: var(--page-bg);
}

/* —— 顶栏 —— */
.gr-top {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 54px;
  padding: 8px 14px;
  border-bottom: 1px solid var(--line-soft);
  background: var(--page-bg);
}
/* Mac 窗口左上角三个圆按钮的位置让出来。 */
:root[data-shell='mac']:not([data-fullscreen]) .gr-top { padding-left: calc(var(--traffic) + 4px); }
.gr-top-main { display: flex; align-items: center; gap: 10px; min-width: 0; flex: 1 1 0; }
.gr-back {
  flex: none;
  display: flex;
  align-items: center;
  gap: 5px;
  min-height: 34px;
  padding: 5px 12px;
  border: 0;
  border-radius: var(--button-radius);
  background: none;
  color: var(--action-ink);
  font-size: var(--font-control);
  font-weight: 500;
  cursor: pointer;
}
.gr-back:hover { background: var(--chip-bg); }
.gr-back-arrow { font-size: 17px; line-height: 1.3; }
.gr-title { min-width: 0; color: var(--fg); font-size: 16px; font-weight: 600; line-height: 1.4; overflow-wrap: anywhere; }
.gr-members { flex: none; padding: 2px 10px; border-radius: 999px; background: var(--chip-bg); color: var(--fg-dim); font-size: 12px; white-space: nowrap; }
.gr-top-actions { display: flex; align-items: center; flex: none; gap: 8px; }
.gr-cq { color: var(--danger); font-size: var(--font-caption); }
.gr-mini {
  min-height: 32px;
  padding: 5px 14px;
  border: 0;
  border-radius: var(--button-radius);
  background: var(--chip-bg);
  color: var(--fg);
  font-size: var(--font-caption);
  font-weight: 500;
  cursor: pointer;
}
.gr-mini:hover { background: var(--chip-hover); }
.gr-mini.danger { color: var(--danger); background: color-mix(in srgb, var(--danger) 9%, transparent); }
.gr-mini.danger:hover { background: color-mix(in srgb, var(--danger) 13%, transparent); }
.gr-cq ~ .gr-mini.danger { color: #fff; background: var(--danger-fill); }
.gr-mini:disabled { opacity: .5; cursor: default; }
.gr-x {
  display: grid;
  place-items: center;
  flex: none;
  width: 30px;
  height: 30px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: var(--chip-bg);
  color: var(--fg-dim);
  font-size: 14px;
  cursor: pointer;
}
.gr-x :deep(svg) { width: 14px; height: 14px; }
.gr-x:hover { color: var(--fg); background: var(--chip-hover); }

/* —— 对话流 —— */
.gr-body {
  flex: 1 1 auto;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-gutter: stable both-edges; /* 滚动条两侧各留一样宽，消息列才和输入框对齐 */
  /* 只用 ::-webkit-scrollbar 定制细滑块；不加 scrollbar-width（否则 Edge 忽略 webkit 宽度、滑块变粗）。 */
}
:root:not([data-ui='apple']) .gr-body::-webkit-scrollbar { width: 6px; }
.gr-err { width: var(--thread-width); margin: 14px auto 0; color: var(--danger); font-size: var(--font-caption); overflow-wrap: anywhere; }
.gr-empty { width: var(--thread-width); margin: 0 auto; padding: 44px 16px; color: var(--fg-dim); font-size: var(--font-control); text-align: center; }
.gr-rt { margin: 0 0 8px; color: var(--fg); font-size: 16px; font-weight: 600; }
.gr-rs { margin: 0 auto; max-width: 36em; font-size: var(--font-caption); line-height: 1.7; text-wrap: pretty; overflow-wrap: anywhere; }
.gr-thread { width: var(--thread-width); margin: 0 auto; display: flex; flex-direction: column; gap: 24px; padding: 24px 0 48px; }
.gr-msg { display: flex; flex-direction: column; gap: 7px; min-width: 0; }
.gr-msg.mine { align-items: flex-end; }
.gr-msg.other { align-items: flex-start; }
.gr-who-row { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 7px; max-width: 100%; }
.gr-avatar { display: grid; place-items: center; flex: none; width: 24px; height: 24px; border-radius: 50%; font-size: 12px; font-weight: 600; }
.gr-avatar.human { background: var(--chip-bg); color: var(--fg); }
.gr-who { min-width: 0; color: var(--fg); font-size: var(--font-control); font-weight: 600; overflow-wrap: anywhere; }
.gr-tag { padding: 0 7px; border-radius: 999px; background: color-mix(in srgb, var(--primary-fill) 12%, transparent); color: var(--action-ink); font-size: 12px; line-height: 1.6; }
.gr-time { color: var(--fg-faint); font-size: var(--font-caption); }
.gr-bubble { min-width: 0; color: var(--fg); font-size: var(--font-reading); line-height: 1.65; word-break: break-word; }
/* 底色不透明：长文的「收起全文」停在顶上时，要挡住下面滚过的字（MessageText 用 --bubble-solid）。 */
.gr-bubble.human { --bubble-solid: color-mix(in srgb, var(--fg) 7%, var(--page-bg)); max-width: 86%; padding: 10px 16px; border-radius: 18px 18px 18px 6px; background: var(--bubble-solid); }
.mine .gr-bubble.human { border-radius: 18px 18px 6px 18px; }
.gr-bubble.ai { width: 100%; }

/* 成员交出来的图片和文件，和外部通道记录页一样 */
.gr-atts { display: flex; flex-wrap: wrap; gap: 8px; max-width: 100%; }
.gr-att-img { display: block; max-width: min(260px, 100%); overflow: hidden; border-radius: 12px; box-shadow: 0 0 0 1px var(--line-soft); }
.gr-att-img img { display: block; max-width: 100%; max-height: 220px; object-fit: cover; }
.gr-artifact { display: flex; align-items: center; gap: 10px; max-width: min(490px, 100%); padding: 12px 14px; border-radius: var(--ui-radius); background: var(--tile-bg); }
/* scoped-style-gate: allow ppt pdf doc xls — 文件类型修饰类由 utils/toolicons 的 fileTypeClass() 按 MIME / 文件名算出来（模板写的是 :class="fileTypeClass(f.mime, f.name)"），字面量不在本 SFC；与外部通道记录页 .cr-artifact 同一套 */
.gr-artifact.ppt { --tint: var(--text-amber); }
.gr-artifact.pdf { --tint: var(--danger); }
.gr-artifact.doc { --tint: var(--text-blue); }
.gr-artifact.xls { --tint: var(--text-green); }
.gr-artifact-ico {
  display: grid;
  place-items: center;
  flex: none;
  width: 36px;
  height: 40px;
  border-radius: 8px;
  color: var(--tint, var(--fg-dim));
  background: color-mix(in srgb, var(--tint, var(--fg-dim)) 14%, transparent);
}
.gr-artifact-ico :deep(svg) { display: block; width: 20px; height: 20px; }
.gr-artifact-info { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.gr-artifact-name { color: var(--fg); font-size: var(--font-control); font-weight: 500; line-height: 1.5; overflow-wrap: anywhere; }
.gr-artifact-meta { color: var(--fg-dim); font-size: var(--font-caption); }
.gr-artifact-dl { display: grid; place-items: center; flex: none; width: 34px; height: 34px; margin-left: 4px; border-radius: 50%; color: var(--fg-dim); text-decoration: none; }
.gr-artifact-dl:hover { color: var(--action-ink); background: var(--chip-bg); }
.gr-artifact-dl :deep(svg) { display: block; width: 17px; height: 17px; }

.gr-replying { align-self: flex-start; display: flex; align-items: center; gap: 9px; color: var(--fg-dim); font-size: var(--font-control); }
.gr-dot { flex: none; width: 8px; height: 8px; border-radius: 50%; background: var(--accent); animation: gr-pulse 1.2s ease-in-out infinite; }
@keyframes gr-pulse {
  0%, 100% { opacity: .35; transform: scale(.85); }
  50% { opacity: 1; transform: scale(1.1); }
}

/* —— 输入框 —— */
.gr-input { position: relative; flex: none; padding: 6px 0 max(12px, env(safe-area-inset-bottom)); }
/* 挂在输入框上方，输入框长高时跟着往上走，不会压住文字。 */
.gr-to-bottom {
  position: absolute;
  left: 50%;
  bottom: calc(100% + 6px);
  z-index: 3; /* 代码块的标题条滚动时会停在顶上（z-index: 2），不能让它盖住按钮 */
  display: grid;
  place-items: center;
  width: 36px;
  height: 36px;
  padding: 0;
  transform: translateX(-50%);
  border: 1px solid var(--tile-line);
  border-radius: 50%;
  background: var(--page-bg);
  box-shadow: var(--field-shadow);
  color: var(--fg-dim);
  cursor: pointer;
}
.gr-to-bottom:hover { color: var(--fg); background: color-mix(in srgb, var(--fg) 7%, var(--page-bg)); }
.gr-to-bottom .ic { display: block; width: 18px; height: 18px; }
.gr-input-inner {
  display: flex;
  align-items: flex-end;
  gap: 6px;
  width: var(--thread-width);
  margin: 0 auto;
  padding: 7px;
  border: 1px solid var(--tile-line);
  border-radius: var(--ui-panel-radius);
  background: var(--composer-surface);
  box-shadow: var(--field-shadow);
  transition: border-color .16s, box-shadow .16s;
}
.gr-input-inner:focus-within { border-color: color-mix(in srgb, var(--primary-fill) 60%, transparent); box-shadow: var(--focus-ring); }
.gr-input-box {
  flex: 1 1 0;
  min-width: 0;
  field-sizing: content;
  min-height: 38px;
  max-height: min(160px, 32dvh);
  padding: 7px 8px;
  border: 0;
  outline: none;
  resize: none;
  background: transparent;
  color: var(--fg);
  font-size: var(--font-reading);
  line-height: 1.5;
}
.gr-send {
  flex: none;
  height: 36px;
  margin-bottom: 1px;
  padding: 0 18px;
  border: 0;
  border-radius: var(--button-radius);
  background: var(--primary-fill);
  color: #fff;
  font-size: var(--font-control);
  font-weight: 500;
  cursor: pointer;
}
.gr-send:hover { background: var(--primary-hover); }
.gr-send:disabled { color: var(--fg-dim); background: var(--chip-bg); cursor: default; }

/* —— AI 回复的排版。长相照 styles/chat-messages.css，那边改了这里要跟着改 —— */
.md :deep(p) { margin: 0 0 8px; }
.md :deep(p:last-child) { margin-bottom: 0; }
.md :deep(ul), .md :deep(ol) { margin: 4px 0 8px; padding-left: 22px; }
.md :deep(li.task-item) { list-style: none; margin-left: -1.25em; }
.md :deep(.task-cb) { margin-right: 7px; vertical-align: -1px; cursor: default; }
.md :deep(:is(h1, h2, h3, h4, h5, h6)) { margin: 14px 0 6px; line-height: 1.35; font-weight: 600; }
.md :deep(h1) { font-size: 1.34em; }
.md :deep(h2) { font-size: 1.2em; }
.md :deep(h3) { font-size: 1.08em; }
.md :deep(h4) { font-size: 1em; }
.md :deep(:is(h5, h6)) { font-size: .92em; color: var(--fg-dim); }
.md :deep(:is(h1, h2, h3, h4, h5, h6):first-child) { margin-top: 0; }
.md :deep(strong) { font-weight: 600; }
.md :deep(blockquote) { margin: 8px 0; padding: 2px 0 2px 14px; border-left: 3px solid color-mix(in srgb, var(--fg) 20%, transparent); color: var(--fg-dim); }
.md :deep(hr) { margin: 12px 0; border: 0; border-top: 1px solid var(--line-soft); }
.md :deep(a) { color: var(--accent); }
.md :deep(code) { padding: 1px 6px; border-radius: 6px; background: var(--chip-bg); font-family: var(--ui-mono); font-size: .88em; }
.md :deep(pre) { margin: 10px 0; padding: 12px 16px; overflow-x: auto; border-radius: var(--ui-radius); background: var(--tile-bg); color: var(--fg); line-height: 1.6; }
.md :deep(pre code) { background: none; padding: 0; }
.md :deep(.code-block) { margin: 10px 0; overflow: hidden; overflow: clip; border-radius: var(--ui-radius); }
.md :deep(.code-block pre) { margin: 0; border-radius: 0; }
.md :deep(.code-head) {
  position: sticky;
  top: 0;
  z-index: 2;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 6px 8px 6px 16px;
  border-bottom: 1px solid var(--line-soft);
  background: var(--tile-bg); /* 长代码滚动时这条停在顶上，底色不能透 */
}
.md :deep(.code-lang) { color: var(--fg-dim); font-size: var(--font-caption); letter-spacing: .04em; text-transform: uppercase; }
.md :deep(.code-copy) { flex: none; min-width: 56px; min-height: 26px; padding: 2px 12px; border: 0; border-radius: var(--button-radius); background: var(--chip-bg); color: var(--fg); font-size: var(--font-caption); font-weight: 500; cursor: pointer; }
.md :deep(.code-copy:hover) { background: var(--chip-hover); }
.md :deep(.code-copy.done) { color: var(--ok); }
/* 宽表格在自己的框里横向滚动，不撑破页面。 */
.md :deep(.table-scroll) { margin: 14px 0; overflow-x: auto; border: 1px solid var(--line-soft); border-radius: var(--ui-radius); }
.md :deep(table) { width: 100%; overflow-x: auto; border-collapse: collapse; }
.md :deep(th),
.md :deep(td) { min-width: 5.6em; padding: 9px 12px; border: 1px solid var(--glass-border); border-width: 0 0 1px; text-align: left; vertical-align: top; overflow-wrap: anywhere; }
.md :deep(th) { background: var(--tile-bg); font-weight: 600; }
.md :deep(tbody tr:last-child td) { border-bottom: 0; }
.md :deep(img) { max-width: 100%; height: auto; }

@media (max-width: 640px) {
  .gr-screen { --thread-width: calc(100% - 24px); }
  /* 放得下就一行，放不下（点了清空、要确认的那一排）自动换到第二行靠右，不压字、不出屏。 */
  .gr-top { flex-wrap: wrap; gap: 8px; }
  .gr-top-main { gap: 8px; min-width: min(100%, 300px); }
  .gr-back { padding: 5px 10px; }
  .gr-back-text { display: none; } /* 只留箭头，读屏仍念「返回」 */
  .gr-top-actions { margin-left: auto; max-width: 100%; flex-wrap: wrap; justify-content: flex-end; }
  .gr-x { display: none; } /* 和左上的返回是同一个动作，手机上只留一个 */
  .gr-input-inner { padding: 5px; }
  .gr-input-box { font-size: 16px; } /* 小于 16px 时手机点进输入框会自动放大页面 */
  .gr-send { padding-inline: 14px; }
}
@media (max-width: 480px) {
  .gr-top { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; }
  .gr-top-main { display: contents; }
  .gr-title { grid-column: 2 / -1; }
  .gr-members { grid-column: 1 / 3; justify-self: start; }
  .gr-top-actions:has(.gr-cq) { grid-column: 1 / -1; }
}
@media (hover: none) {
  .gr-back, .gr-mini { min-height: 40px; }
  .gr-x, .gr-to-bottom, .gr-artifact-dl { width: 40px; height: 40px; }
  .gr-send { height: 40px; margin-bottom: 0; }
  .md :deep(.code-copy) { min-height: 40px; }
}
</style>
