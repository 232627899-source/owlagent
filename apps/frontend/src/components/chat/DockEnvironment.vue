<script setup lang="ts">
import { computed, inject, ref, useId, watch } from 'vue';
import { ui as uiText } from '../../i18n/ui';
import { useAuthStore } from '../../stores/auth';
import { copyText } from '../../utils/clipboard';
import { environmentDirectory, environmentReferences } from '../../utils/dockEnvironment';
import { ICONS } from '../../utils/icons';
import { CHAT_COMPOSER_CTX, SIDE_DOCK_CTX, WORKBENCH_DOCK_CTX } from './ctx';
import DockSection from './DockSection.vue';
import DockReferenceRow from './DockReferenceRow.vue';
import SideDock from './SideDock.vue';

const auth = useAuthStore();
const emit = defineEmits<{ locate: [index: number] }>();
const { messages, currentId, workbenchOpen, roleName, availablePanels, onMenuSelect } = inject(WORKBENCH_DOCK_CTX)!;
const { activeSkills } = inject(CHAT_COMPOSER_CTX)!;
const { showBrowser } = inject(SIDE_DOCK_CTX)!;
// 与工作区菜单共用已经过账号权限和面板偏好筛选的入口。
const panels = computed(() => new Set(availablePanels.value.map(panel => panel.key)));
const references = computed(() => environmentReferences(messages.value));
const instructions = computed(() => activeSkills.value.map(skill => skill.name));

const access = computed(() => ({ terminal: auth.can('terminal'), files: auth.can('files') }));
const directory = computed(() => environmentDirectory(messages.value, access.value));
const directoryId = useId();
const expanded = ref(false);
const copied = ref<boolean>();
let copyRequest = 0;
watch(currentId, () => { expanded.value = false; });
watch([currentId, expanded, () => directory.value?.path], () => {
  ++copyRequest;
  copied.value = undefined;
});
async function copyDirectory() {
  if (!directory.value) return;
  const request = ++copyRequest;
  const ok = await copyText(directory.value.path);
  if (request === copyRequest) copied.value = ok;
}

// 浏览器使用自己的面板。窄屏先让出抽屉，原地切换电脑操作授权时则保留按钮焦点。
watch(showBrowser, open => {
  if (open && !window.matchMedia('(min-width: 1280px)').matches) workbenchOpen.value = false;
}, { flush: 'sync' });
</script>

<template>
  <DockSection :title="uiText('环境')">
    <template #actions><slot name="tools" /></template>

    <button v-if="auth.user" class="dock-row" type="button"
      :title="panels.has('profiles') ? uiText('切换或编辑助手角色') : uiText('查看当前账号与登录身份')"
      @click="onMenuSelect(panels.has('profiles') ? 'profiles' : 'account')">
      <span class="dock-icon" aria-hidden="true" v-html="ICONS.users"></span>
      <span class="dock-name">{{ uiText('当前角色') }}</span>
      <span class="dock-meta" :title="roleName">{{ roleName }}</span>
    </button>
    <DockReferenceRow v-if="panels.has('knowledge')" :name="uiText('知识库')" :icon="ICONS.book"
      :action="uiText('管理资料与检索内容')" :items="references.knowledge"
      @manage="onMenuSelect('knowledge')" @locate="emit('locate', $event)" />

    <template v-if="access.terminal || access.files">
      <button class="dock-row" type="button" :aria-expanded="expanded" :aria-controls="directoryId"
        :title="directory?.path" @click="expanded = !expanded">
        <span class="dock-icon" aria-hidden="true" v-html="ICONS.folder"></span>
        <span class="dock-name">{{ uiText('所在目录') }}</span>
        <span class="dock-meta">{{ directory?.name || uiText('未记录') }}</span>
      </button>
      <div v-show="expanded" :id="directoryId" class="dock-detail">
        <template v-if="directory">
          <div class="directory-head">
            <span>{{ directory.from === 'command' ? uiText('最近命令的工作目录') : uiText('文件所在目录') }}</span>
            <button class="dock-tool" type="button" :title="uiText('复制目录路径')"
              :aria-label="uiText('复制目录路径')" @click="copyDirectory" v-html="ICONS.copy"></button>
          </div>
          <code dir="ltr">{{ directory.path }}</code>
          <span role="status">{{ copied === undefined ? '' : copied ? uiText('已复制') : uiText('复制失败') }}</span>
        </template>
        <div v-else class="dock-empty">{{ uiText('本次对话尚无目录记录。') }}</div>
      </div>
    </template>

    <button v-if="panels.has('skills')" class="dock-row" type="button"
      :title="instructions.join(' · ') || uiText('保存和复用常用指令')" @click="onMenuSelect('skills')">
      <span class="dock-icon" aria-hidden="true" v-html="ICONS.command"></span>
      <span class="dock-name">{{ uiText('指令') }}</span>
      <span class="dock-meta">{{ instructions.length > 1 ? uiText('已选 {0} 项', [instructions.length]) : instructions[0] || uiText('技能管理') }}</span>
    </button>
    <DockReferenceRow v-if="panels.has('memory')" :name="uiText('记忆')" :icon="ICONS.history"
      :action="uiText('查看和编辑长期记忆')" :items="references.memory"
      @manage="onMenuSelect('memory')" @locate="emit('locate', $event)" />

    <footer><SideDock workbench /></footer>
  </DockSection>
</template>

<style scoped>
.directory-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
code { display: block; color: var(--fg); overflow-wrap: anywhere; user-select: text; }
footer { margin-top: 6px; }
footer:empty { display: none; }
footer :deep(.dock-btn svg) { flex: none; }
footer :deep(.dock-cap) { min-width: 0; white-space: normal; overflow-wrap: anywhere; }
</style>
