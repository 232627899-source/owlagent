<script setup lang="ts">
import { ui as uiText } from '../i18n/ui';
import { onEnter } from '../utils/panelStack'; // 回车提交守卫（输入法候选词确认不误提交·七处同款已收口）
import { ref, computed, onMounted } from 'vue';
import {
  listRooms,
  createRoom,
  renameRoom,
  removeRoom,
  addAiMember,
  removeAiMember,
  addHumanMember,
  removeHumanMember,
  setCompress,
  forceCompress,
  regenerateInviteCode,
  type GroupRoom,
  type CompressConfig,
} from '../api/groupchat';
import { listPersonas, type Persona } from '../api/personas';
import GroupChatRoom from './GroupChatRoom.vue';
import { ICONS } from '../utils/icons';

/**
 * 工作组（05 篇模块 10 / 权限 group_chat）：把多个 AI 角色 + 人类成员放进同一个房间协作。
 * 本面板：建房 / 起名 / 邀请码、管理 AI 角色成员（从角色库选）与人类成员、配置上下文压缩；
 * 每个房间「进入群聊」→ GroupChatRoom 全屏视图：发言后房内 AI 角色按各自人设**轮流协同回复**（引擎接入、轮询取回复）。
 */
const emit = defineEmits<{ (e: 'close'): void }>();

const rooms = ref<GroupRoom[]>([]);
const personas = ref<Persona[]>([]);
const loading = ref(true);
const error = ref('');
const busy = ref(false);

// 视图：列表 list / 房间设置 settings。
const view = ref<'list' | 'settings'>('list');
const activeId = ref<string | null>(null);

// 建房表单。
const showCreate = ref(false);
const cName = ref('');

// 房间设置内的子表单状态。
const editingName = ref(false);
const eName = ref('');
const aiPickId = ref(''); // 下拉选中的 persona id
const aiName = ref('');
const aiDesc = ref('');
const humanName = ref('');
const forceNote = ref('');
const forceSummary = ref(''); // 手动强制压缩返回的「早前讨论摘要」正文（供展示）
const confirmDel = ref<string | null>(null);
// 进入某房间的群聊（全屏 GroupChatRoom 视图）；null＝不在群聊里。
const enteredRoom = ref<GroupRoom | null>(null);

const activeRoom = computed(() => rooms.value.find((r) => r.id === activeId.value) || null);

/** 还没进房的角色（已在房内的从下拉里去掉）。 */
const availablePersonas = computed(() => {
  const room = activeRoom.value;
  if (!room) return personas.value;
  const inRoom = new Set(room.aiMembers.map((m) => m.profileId));
  return personas.value.filter((p) => !inRoom.has(p.id));
});

function personaName(profileId: string): string {
  return personas.value.find((p) => p.id === profileId)?.name || '（角色已删除）';
}

async function load() {
  try {
    const [rl, pl] = await Promise.all([listRooms(), listPersonas()]);
    rooms.value = rl.rooms;
    personas.value = pl.personas;
  } catch (e) {
    error.value = (e as Error).message || uiText('加载失败');
  }
  loading.value = false;
}
onMounted(load);

function openCreate() {
  cName.value = '';
  showCreate.value = true;
}
/** 回车提交守卫：中文输入法用回车「确认候选词」时不该触发提交（与主输入框同款：isComposing 为现代标准、
 *  keyCode===229 是部分输入法/浏览器的兜底信号）。这些都是中文房间名/同事名输入框，最容易踩这个坑。 */
async function doCreate() {
  if (!cName.value.trim()) {
    error.value = uiText('请填写房间名称');
    return;
  }
  busy.value = true;
  error.value = '';
  try {
    const r = await createRoom(cName.value.trim());
    rooms.value = r.rooms;
    showCreate.value = false;
    // 建好后直接进设置，方便接着拉人。
    openSettings(r.room.id);
  } catch (e) {
    error.value = (e as Error).message;
  }
  busy.value = false;
}

function openSettings(id: string) {
  activeId.value = id;
  view.value = 'settings';
  editingName.value = false;
  aiPickId.value = '';
  aiName.value = '';
  aiDesc.value = '';
  humanName.value = '';
  forceNote.value = '';
  forceSummary.value = '';
  confirmDel.value = null;
  error.value = '';
}
function backToList() {
  view.value = 'list';
  activeId.value = null;
}

function startRename() {
  eName.value = activeRoom.value?.name || '';
  editingName.value = true;
}
async function saveRename() {
  if (!activeRoom.value || !eName.value.trim()) {
    editingName.value = false;
    return;
  }
  busy.value = true;
  try {
    rooms.value = (await renameRoom(activeRoom.value.id, eName.value.trim())).rooms;
    editingName.value = false;
  } catch (e) {
    error.value = (e as Error).message;
  }
  busy.value = false;
}

// 选中角色后自动带入其名字（可再改）。
function onPickPersona() {
  const p = personas.value.find((x) => x.id === aiPickId.value);
  if (p && !aiName.value.trim()) aiName.value = p.name;
}
async function doAddAi() {
  if (!activeRoom.value) return;
  if (!aiPickId.value) {
    error.value = uiText('请先选择一个 AI 角色');
    return;
  }
  busy.value = true;
  error.value = '';
  try {
    const name = aiName.value.trim() || personaName(aiPickId.value);
    rooms.value = (
      await addAiMember(activeRoom.value.id, {
        profileId: aiPickId.value,
        name,
        description: aiDesc.value.trim() || undefined,
      })
    ).rooms;
    aiPickId.value = '';
    aiName.value = '';
    aiDesc.value = '';
  } catch (e) {
    error.value = (e as Error).message;
  }
  busy.value = false;
}
async function doRemoveAi(profileId: string) {
  if (!activeRoom.value) return;
  busy.value = true;
  try {
    rooms.value = (await removeAiMember(activeRoom.value.id, profileId)).rooms;
  } catch (e) {
    error.value = (e as Error).message;
  }
  busy.value = false;
}

async function doAddHuman() {
  if (!activeRoom.value || !humanName.value.trim()) {
    error.value = uiText('请填写成员名字');
    return;
  }
  busy.value = true;
  error.value = '';
  try {
    rooms.value = (await addHumanMember(activeRoom.value.id, humanName.value.trim())).rooms;
    humanName.value = '';
  } catch (e) {
    error.value = (e as Error).message;
  }
  busy.value = false;
}
async function doRemoveHuman(name: string) {
  if (!activeRoom.value) return;
  busy.value = true;
  try {
    rooms.value = (await removeHumanMember(activeRoom.value.id, name)).rooms;
  } catch (e) {
    error.value = (e as Error).message;
  }
  busy.value = false;
}

// 压缩配置：失焦即保存（数字框 + 开关）。
async function patchCompress(patch: Partial<CompressConfig>) {
  if (!activeRoom.value) return;
  busy.value = true;
  try {
    rooms.value = (await setCompress(activeRoom.value.id, patch)).rooms;
  } catch (e) {
    error.value = (e as Error).message;
  }
  busy.value = false;
}
function onCompressNum(field: keyof CompressConfig, ev: Event) {
  const v = Number((ev.target as HTMLInputElement).value);
  if (Number.isFinite(v)) patchCompress({ [field]: v } as Partial<CompressConfig>);
}
async function doForceCompress() {
  if (!activeRoom.value) return;
  busy.value = true;
  forceNote.value = '';
  forceSummary.value = '';
  try {
    const r = await forceCompress(activeRoom.value.id);
    forceNote.value = r.note || (r.ok ? uiText('已压缩') : uiText('暂不可压缩'));
    forceSummary.value = r.summary || '';
  } catch (e) {
    error.value = (e as Error).message;
  }
  busy.value = false;
}

async function doRegenCode() {
  if (!activeRoom.value) return;
  busy.value = true;
  try {
    rooms.value = (await regenerateInviteCode(activeRoom.value.id)).rooms;
  } catch (e) {
    error.value = (e as Error).message;
  }
  busy.value = false;
}

async function doRemoveRoom(id: string) {
  busy.value = true;
  try {
    rooms.value = (await removeRoom(id)).rooms;
    confirmDel.value = null;
    if (activeId.value === id) backToList();
  } catch (e) {
    error.value = (e as Error).message;
  }
  busy.value = false;
}
</script>

<template>
  <div class="overlay" v-backdrop-close="() => emit('close')">
    <div data-sheet="group-chat" role="dialog" aria-modal="true" aria-label="工作组" class="panel">
      <header class="ph">
        <strong v-if="view === 'list'">工作组</strong>
        <button v-else class="back" @click="backToList">‹ 返回</button>
        <button class="x" @click="emit('close')" aria-label="关闭" v-html="ICONS.close"></button>
      </header>

      <p v-if="error" class="err">{{ error }}</p>
      <div v-if="loading" class="empty">加载中…</div>

      <!-- ============ 房间列表 ============ -->
      <template v-else-if="view === 'list'">
        <div class="hint">邀请同事和多个 AI 角色在同一房间协作。房间按账号保存。</div>
        <div class="notice">多个 AI 成员在房间内按顺序协同回复（@某人只他答、@所有人全体答）；长讨论可开上下文压缩省额度。</div>

        <button v-if="!showCreate" class="add" @click="openCreate">＋ 新建工作组</button>

        <div v-if="showCreate" class="form">
          <div class="frow">
            <label>工作组名称</label>
            <input v-model="cName" class="in" maxlength="40" placeholder="如：科宏测温项目组" @keydown.enter="onEnter($event, doCreate)" />
          </div>
          <div class="factions">
            <button class="mini ok" :disabled="busy" @click="doCreate">创建</button>
            <button class="mini" @click="showCreate = false">取消</button>
          </div>
        </div>

        <div v-if="!rooms.length && !showCreate" class="empty rich">
          <p class="rt">还没有工作组</p>
          <p class="rs">点上方「新建工作组」，建一个房间，把 AI 角色和同事请进来一起干活。</p>
        </div>

        <ul v-if="rooms.length" class="list">
          <li v-for="r in rooms" :key="r.id" class="item">
            <div class="ihead">
              <span class="iname">{{ r.name }}</span>
              <span class="code">邀请码 {{ r.inviteCode }}</span>
            </div>
            <div class="imeta">
              <span class="tag">AI 角色 {{ r.aiMembers.length }}</span>
              <span class="tag">人类成员 {{ r.humanMembers.length }}</span>
              <span class="tag" :class="{ on: r.compress.enabled }">压缩 {{ r.compress.enabled ? '开' : '关' }}</span>
            </div>
            <div class="iops">
              <button class="mini ok" @click="enteredRoom = r">进入群聊</button>
              <button class="mini" @click="openSettings(r.id)">设置 / 成员</button>
              <template v-if="confirmDel === r.id">
                <span class="cq">删除？</span>
                <button class="mini" @click="confirmDel = null">取消</button>
                <button class="mini danger" :disabled="busy" @click="doRemoveRoom(r.id)">确认</button>
              </template>
              <button v-else class="mini danger" @click="confirmDel = r.id">删除</button>
            </div>
          </li>
        </ul>
      </template>

      <!-- ============ 房间设置 ============ -->
      <template v-else-if="activeRoom">
        <div class="rtitle">
          <template v-if="editingName">
            <input v-model="eName" class="in name-in" maxlength="40" @keydown.enter="onEnter($event, saveRename)" />
            <button class="mini" @click="editingName = false">取消</button>
            <button class="mini ok" :disabled="busy" @click="saveRename">保存</button>
          </template>
          <template v-else>
            <strong class="rname">{{ activeRoom.name }}</strong>
            <button class="mini" @click="startRename">改名</button>
          </template>
        </div>

        <div class="code-row">
          <span>邀请码 <b class="codeb">{{ activeRoom.inviteCode }}</b></span>
          <button class="mini" :disabled="busy" @click="doRegenCode">换一个</button>
        </div>

        <!-- AI 角色成员 -->
        <section class="sec">
          <div class="sec-h">AI 角色成员</div>
          <ul v-if="activeRoom.aiMembers.length" class="mlist">
            <li v-for="m in activeRoom.aiMembers" :key="m.profileId" class="mitem">
              <div class="mcol">
                <span class="mname">{{ m.name }}</span>
                <span class="mref">来自角色：{{ personaName(m.profileId) }}</span>
                <span v-if="m.description" class="mdesc">{{ m.description }}</span>
              </div>
              <button class="mini danger" :disabled="busy" @click="doRemoveAi(m.profileId)">移除</button>
            </li>
          </ul>
          <p v-else class="sec-empty">还没邀请 AI 角色。</p>

          <div class="addbox">
            <div v-if="!personas.length" class="sec-empty">
              你还没有创建任何 AI 角色。请先在「角色 / 人设」里建一个，再回来邀请进房。
            </div>
            <template v-else-if="availablePersonas.length">
              <span class="pick">
                <select v-model="aiPickId" class="in" @change="onPickPersona">
                  <option value="">选择一个 AI 角色…</option>
                  <option v-for="p in availablePersonas" :key="p.id" :value="p.id">{{ p.name }}</option>
                </select>
              </span>
              <input v-model="aiName" class="in" maxlength="40" placeholder="在本房内的称呼（默认取角色名）" />
              <input v-model="aiDesc" class="in" maxlength="200" placeholder="在本房内的职责（可选）" />
              <button class="mini ok" :disabled="busy || !aiPickId" @click="doAddAi">邀请进房</button>
            </template>
            <p v-else class="sec-empty">你的所有角色都已在房内了。</p>
          </div>
        </section>

        <!-- 人类成员 -->
        <section class="sec">
          <div class="sec-h">人类成员</div>
          <ul v-if="activeRoom.humanMembers.length" class="mlist">
            <li v-for="m in activeRoom.humanMembers" :key="m.name" class="mitem">
              <span class="mname">{{ m.name }}</span>
              <button class="mini danger" :disabled="busy" @click="doRemoveHuman(m.name)">移除</button>
            </li>
          </ul>
          <p v-else class="sec-empty">还没邀请人类成员。</p>
          <div class="addbox row">
            <input v-model="humanName" class="in" maxlength="40" placeholder="同事名字" @keydown.enter="onEnter($event, doAddHuman)" />
            <button class="mini ok" :disabled="busy" @click="doAddHuman">添加</button>
          </div>
        </section>

        <!-- 上下文压缩配置 -->
        <section class="sec">
          <div class="sec-h">上下文压缩</div>
          <p class="sec-tip">长对话里，把较早的内容压成摘要、只留最近若干条原文，控制成本与上下文长度——AI 回复时会按阈值自动这么做（不改动已存的完整记录）。点「手动强制压缩」可立即生成一份「早前讨论摘要」回看。</p>
          <label class="chk">
            <input type="checkbox" :checked="activeRoom.compress.enabled" :disabled="busy" @change="patchCompress({ enabled: ($event.target as HTMLInputElement).checked })" />
            启用上下文压缩
          </label>
          <div class="cgrid">
            <div class="ccol">
              <label>触发阈值（tokens）</label>
              <input class="in" type="number" min="500" :value="activeRoom.compress.triggerTokens" :disabled="busy || !activeRoom.compress.enabled" @change="onCompressNum('triggerTokens', $event)" />
            </div>
            <div class="ccol">
              <label>最大保留历史（tokens）</label>
              <input class="in" type="number" min="200" :value="activeRoom.compress.maxHistoryTokens" :disabled="busy || !activeRoom.compress.enabled" @change="onCompressNum('maxHistoryTokens', $event)" />
            </div>
            <div class="ccol">
              <label>保留最近几条原文</label>
              <input class="in" type="number" min="0" :value="activeRoom.compress.keepRecent" :disabled="busy || !activeRoom.compress.enabled" @change="onCompressNum('keepRecent', $event)" />
            </div>
          </div>
          <div class="frow force">
            <button class="mini" :disabled="busy" @click="doForceCompress">{{ busy ? '压缩中…' : '手动强制压缩' }}</button>
            <span v-if="forceNote" class="note-ok">{{ forceNote }}</span>
          </div>
          <div v-if="forceSummary" class="force-summary">
            <div class="fs-h">早前讨论摘要</div>
            <div class="fs-body">{{ forceSummary }}</div>
          </div>
        </section>

        <!-- 删除房间 -->
        <section class="sec danger-sec">
          <template v-if="confirmDel === activeRoom.id">
            <span class="cq">确认删除整个工作组（含全部成员与配置）？</span>
            <button class="mini" @click="confirmDel = null">取消</button>
            <button class="mini danger" :disabled="busy" @click="doRemoveRoom(activeRoom.id)">确认删除</button>
          </template>
          <button v-else class="mini danger" @click="confirmDel = activeRoom.id">删除这个工作组</button>
        </section>
      </template>
    </div>

    <!-- 进入某房间的群聊（全屏视图，Teleport to body） -->
    <GroupChatRoom v-if="enteredRoom" :room="enteredRoom" @close="enteredRoom = null" />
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
.panel { width: min(694px, 100%); }
.back {
  min-height: 32px;
  padding: 4px 12px;
  border: 0;
  border-radius: var(--button-radius);
  background: none;
  color: var(--action-ink);
  font-size: var(--font-control);
  font-weight: 500;
  cursor: pointer;
}
.back:hover { background: var(--chip-bg); }
/* 和上面那句说明是一回事，接着往下写，不另外套框。 */
.notice { margin: -10px 0 16px; color: var(--fg-dim); font-size: var(--font-caption); line-height: 1.7; }
.frow label, .ccol label { display: block; margin-bottom: 6px; color: var(--fg); font-size: var(--font-caption); font-weight: 550; }
.in { width: 100%; }
.ccol .in:disabled { opacity: .55; }
.mini:disabled { opacity: .5; }

/* —— 房间列表：一张卡片，行与行之间一条细线 —— */
.panel .list { gap: 0; padding: 0 16px; border-radius: var(--ui-radius); background: var(--tile-bg); }
.panel .list .item { padding: 14px 0; border-radius: 0; background: none; }
.panel .list .item + .item { border-top: 1px solid var(--line-soft); }
.ihead { display: flex; align-items: center; gap: 6px 10px; margin-bottom: 7px; }
.iname { min-width: 0; color: var(--fg); font-size: 15px; font-weight: 600; overflow-wrap: anywhere; }
.code { flex: none; margin-left: auto; color: var(--fg-dim); font-size: var(--font-caption); letter-spacing: .04em; }
.imeta { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 11px; }
.tag { padding: 1px 9px; border-radius: 999px; background: var(--chip-bg); color: var(--fg-dim); font-size: 12px; }
.tag.on { color: var(--action-ink); }
.iops { display: flex; align-items: center; gap: 8px; }
.iops > .mini.danger { margin-left: auto; } /* 删除放到最右，离「进入群聊」远一点 */
.cq { min-width: 0; color: var(--danger); font-size: var(--font-caption); overflow-wrap: anywhere; }
.iops > .cq { margin-left: auto; }
.cq ~ .mini.danger, .cq ~ .mini.danger:hover { margin-left: 0; color: #fff; background: var(--danger-fill); }

/* —— 房间设置 —— */
.rtitle { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
.rname { min-width: 0; color: var(--fg); font-size: 17px; font-weight: 600; overflow-wrap: anywhere; }
.name-in { flex: 1 1 180px; width: auto; }
.code-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 14px; padding: 9px 16px; border-radius: var(--ui-radius); background: var(--tile-bg); color: var(--fg-dim); font-size: var(--font-caption); }
.codeb { color: var(--fg); font-size: var(--font-control); font-weight: 600; letter-spacing: .12em; }
.sec { margin-bottom: 14px; padding: 15px 16px; border-radius: var(--ui-radius); background: var(--tile-bg); }
.sec-h { margin-bottom: 8px; color: var(--fg); font-size: 15px; font-weight: 600; }
.sec-tip, .sec-empty { margin: 0 0 12px; color: var(--fg-dim); font-size: var(--font-caption); line-height: 1.65; }
.addbox > .sec-empty:only-child { margin-bottom: 0; }
.mlist { margin: 0 0 12px; padding: 0; list-style: none; }
.mitem { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 9px 0; border-bottom: 1px solid var(--line-soft); }
.mcol { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.mname { min-width: 0; color: var(--fg); font-size: var(--font-control); font-weight: 550; overflow-wrap: anywhere; }
.mref, .mdesc { color: var(--fg-dim); font-size: var(--font-caption); overflow-wrap: anywhere; }
.addbox { display: flex; flex-direction: column; gap: 8px; }
/* 系统自带的箭头贴着右边框，换成和别处一样的细箭头。 */
.pick { position: relative; display: block; }
.panel .pick select.in { appearance: none; padding-right: 32px; }
.pick::after { content: ''; position: absolute; right: 14px; top: calc(50% - 5px); width: 6px; height: 6px; border: solid var(--fg-dim); border-width: 0 1.5px 1.5px 0; transform: rotate(45deg); pointer-events: none; }
.addbox > .mini { align-self: flex-end; }
.addbox.row { flex-direction: row; align-items: center; }
.addbox.row .in { flex: 1; width: auto; }
.addbox.row > .mini { align-self: center; }
.chk { display: flex; align-items: center; gap: 8px; width: fit-content; min-height: 32px; margin-bottom: 10px; color: var(--fg); font-size: var(--font-control); cursor: pointer; }
.chk input { flex: none; margin: 0; }
.cgrid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; margin-bottom: 14px; }
.force { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; margin-bottom: 0; }
.note-ok { color: var(--fg-dim); font-size: var(--font-caption); }
/* 手动压缩后生成的「早前讨论摘要」，正文保留换行。 */
.force-summary { margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--line-soft); }
.fs-h { margin-bottom: 6px; color: var(--fg); font-size: var(--font-caption); font-weight: 600; }
.fs-body { max-height: 240px; overflow-y: auto; color: var(--fg); font-size: var(--font-control); line-height: 1.65; white-space: pre-wrap; overflow-wrap: anywhere; }
.danger-sec { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 0; }
.danger-sec .cq { flex: 1 1 200px; }

@media (max-width: 480px) {
  .code { margin-left: 0; }
}
@media (max-width: 360px) {
  .addbox .in::placeholder { font-size: 14px; } /* 按 16px 排，最后几个字会被框裁掉 */
}
@media (hover: none) {
  .panel .mini, .back, .chk { min-height: 40px; }
}
</style>
