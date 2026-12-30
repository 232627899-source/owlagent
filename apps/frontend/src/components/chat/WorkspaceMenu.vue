<script setup lang="ts">
import { ui as uiText } from '../../i18n/ui';
import { hotkeyAria, hotkeyLabel } from '../../utils/platform';
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import type { PanelPlugin } from '../../panels/registry';
import OwlSign from './OwlSign.vue';
import LanguageSwitch from '../LanguageSwitch.vue';
import { useAuthStore } from '../../stores/auth';
import { ICONS } from '../../utils/icons';
import { isPanelEnabled } from '../../panels/panel-prefs';

const props = defineProps<{
  roleName: string;
  shortcuts: Pick<PanelPlugin, 'key' | 'icon' | 'label'>[];
  dark: boolean;
  detailsOpen: boolean;
  notices: number;
  exiting: boolean;
  compact?: boolean;
  welcome?: boolean;
}>();
const emit = defineEmits<{ select: [key: string] }>();
const auth = useAuthStore();
const identity = computed(() => auth.isImpersonating ? (uiText('代登 ·') + ' ') + auth.user?.username : props.roleName);
const initial = computed(() => Array.from(auth.user?.username || '')[0] || 'O');
const anchor = ref<HTMLButtonElement>();
const panel = ref<HTMLElement>();
const expanded = defineModel<boolean>('expanded', { required: true });
// 从首页进入对话时，菜单换了挂载位置，继续停在原来的开关上。
onMounted(() => {
  if (expanded.value) panel.value?.querySelector<HTMLButtonElement>('.details-toggle')?.focus();
});

function focusItem(index: number) {
  const buttons = panel.value?.querySelectorAll<HTMLButtonElement>('button:enabled');
  if (buttons?.length) buttons[(index + buttons.length) % buttons.length]?.focus();
}
function open(index = 0) {
  expanded.value = true;
  nextTick(() => focusItem(index));
}
function close() {
  expanded.value = false;
  anchor.value?.focus({ preventScroll: true });
}
function choose(key: string) {
  close();
  emit('select', key);
}
// 这两个开关切换后菜单仍在。WebKit 点击按钮时不一定移交焦点，
// 显式聚焦后，下一次空格和方向键就从用户刚操作的开关继续。
function toggle(event: MouseEvent, key: 'act:theme' | 'act:workbench') {
  (event.currentTarget as HTMLButtonElement).focus({ preventScroll: true });
  emit('select', key);
}
function navigate(e: KeyboardEvent) {
  if (e.target instanceof HTMLSelectElement) return;
  const buttons = panel.value?.querySelectorAll<HTMLButtonElement>('button:enabled');
  if (!buttons) return;
  const at = Array.from(buttons).findIndex(item => item === e.target);
  const next: Record<string, number> = { ArrowUp: at - 1, ArrowDown: at + 1, Home: 0, End: -1 };
  if (next[e.key] !== undefined) {
    e.preventDefault();
    focusItem(next[e.key]);
  }
}

watch(expanded, (on, _, clear) => {
  if (!on) return;
  function outside(event: Event) {
    const target = event.target as Node;
    if (!panel.value?.contains(target) && !anchor.value?.contains(target)) expanded.value = false;
  }
  document.addEventListener('pointerdown', outside, true);
  document.addEventListener('focusin', outside);
  clear(() => {
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('focusin', outside);
  });
}, { immediate: true });
</script>

<template>
  <div class="workspace-menu" :class="{ compact, welcome }">
    <button ref="anchor" type="button" class="workspace-trigger" :class="{ impersonating: auth.isImpersonating }"
            :aria-label="identity + '，打开工作区菜单'" :title="identity + ' · 工作区菜单'"
            :aria-expanded="expanded" aria-controls="workspace-actions"
            @click="expanded ? close() : open()" @keydown.down.prevent="open()" @keydown.up.prevent="open(-1)">
      <OwlSign v-if="!auth.isImpersonating" class="workspace-owl" />
      <span v-else class="avatar" aria-hidden="true">{{ initial }}</span>
      <span class="identity">{{ identity }}</span>
      <span v-if="notices" class="badge" :aria-label="notices + '条系统提醒'">{{ notices > 9 ? '9+' : notices }}</span>
      <svg class="chevron" width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="m4.5 6.5 3.5 3.5 3.5-3.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
      </svg>
    </button>
    <div v-if="expanded" id="workspace-actions" ref="panel" class="workspace-actions" role="group" aria-label="工作区菜单" @keydown="navigate" @keydown.esc.stop.prevent="close">
      <button type="button" class="gear-btn" aria-haspopup="dialog" :aria-keyshortcuts="hotkeyAria('Mod+K')" @click="choose('settings')">
        <span class="mi" aria-hidden="true" v-html="ICONS.gear"></span>设置
      </button>
      <div class="rule"></div>
      <button v-if="auth.can('models') && isPanelEnabled('models')" type="button" data-panel="models" @click="choose('models')">
        <span class="mi" aria-hidden="true" v-html="ICONS.models"></span>模型配置
      </button>
      <button v-for="item in shortcuts" :key="item.key" type="button" class="workspace-shortcut"
              :data-panel="item.key" @click="choose(item.key)">
        <span class="mi" aria-hidden="true" v-html="item.icon"></span>{{ item.key === 'memory' ? '记忆' : item.label }}
      </button>
      <div v-if="shortcuts.length || (auth.can('models') && isPanelEnabled('models'))" class="rule"></div>
      <button type="button" class="theme-btn" :aria-pressed="dark" @click="toggle($event, 'act:theme')">
        <span class="mi" aria-hidden="true" v-html="dark ? ICONS.light : ICONS.moon"></span>深色外观
        <span class="switch" aria-hidden="true"></span>
      </button>
      <button type="button" class="details-toggle" :aria-expanded="detailsOpen" aria-controls="session-details"
              aria-label="对话工作台" :aria-keyshortcuts="hotkeyAria('Mod+J')" :title="`对话工作台 (${hotkeyLabel('Mod+J')})`" @click="toggle($event, 'act:workbench')">
        <svg class="mi" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true">
          <rect x="3" y="4" width="18" height="16" rx="3"/><path d="M15 5v14"/>
        </svg>对话工作台
        <span class="switch" aria-hidden="true"></span>
      </button>
      <LanguageSwitch v-if="!welcome" class="menu-language" />
      <button v-if="notices" class="notice-btn" type="button" data-testid="notice-bell" @click="choose('logs')">
        <span class="mi" aria-hidden="true" v-html="ICONS.bell"></span>系统提醒<span class="badge">{{ notices }}</span>
      </button>
      <div v-if="auth.user" class="rule"></div>
      <button v-if="auth.isImpersonating" type="button" class="imp-exit-btn" :disabled="exiting" @click="choose('exit-impersonation')">
        <span class="mi" aria-hidden="true" v-html="ICONS.logout"></span>{{ exiting ? '退出中…' : '退出代登' }}
      </button>
      <button v-else-if="auth.can('profiles') && isPanelEnabled('profiles')" type="button" class="role-chip" @click="choose('profiles')">
        <span class="mi" aria-hidden="true" v-html="ICONS.users"></span>切换角色
      </button>
      <button v-if="auth.user" type="button" class="account-trigger" aria-haspopup="dialog" @click="choose('account')">
        <svg class="mi" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M3 7h17l-4-4M21 17H4l4 4"/>
        </svg>
        <span class="account-label">{{ auth.canSwitchUser ? '切换用户' : '我的账号' }}</span>
        <bdi :title="auth.user.username">{{ auth.user.username }}</bdi>
      </button>
    </div>
  </div>
</template>

<style scoped>
.workspace-menu {
  position: relative;
  flex: none;
  padding-top: 7px;
  border-top: 1px solid var(--line-soft, var(--glass-border));
  color: var(--fg);
}
.workspace-menu:is(.compact,.welcome) {
  position: fixed;
  z-index: 5;
  bottom: max(10px,env(safe-area-inset-bottom));
  left: 12px;
  padding: 0;
  border: none;
}
.workspace-menu.compact:has(.workspace-actions) { z-index: 41; }
.workspace-menu.welcome {
  position: relative;
  inset: auto;
  min-width: 0;
  flex: 0 1 auto;
  max-width: min(360px, calc(100vw - 156px));
}
.workspace-menu.welcome .workspace-trigger {
  gap: 8px;
  padding: 5px 10px;
  border-radius: 21px;
  background: var(--chip-bg);
}
.workspace-menu.welcome .workspace-trigger:is(:hover, [aria-expanded=true]) { background: var(--chip-hover); }
.workspace-menu.welcome .workspace-actions { inset: calc(100% + 8px) 0 auto auto; }
@media (max-width: 640px) {
  .workspace-menu.welcome .workspace-trigger { gap: 4px; padding-inline: 6px; font-size: var(--font-caption); }
}
@media (max-width: 370px) {
  /* 顶栏左侧已有应用图标，为语言切换和账号名保留空间。 */
  .workspace-menu.welcome .workspace-owl { display: none; }
}
.workspace-menu button {
  display: flex;
  align-items: center;
  width: 100%;
  padding: 0 10px;
  min-height: 36px;
  gap: 10px;
  border: 0;
  border-radius: var(--control-radius);
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: var(--font-control);
  cursor: pointer;
}
.workspace-menu .workspace-trigger { min-height: 42px; padding: 5px 8px; font-weight: 500; }
.workspace-menu button:hover, .workspace-trigger[aria-expanded=true] { background: var(--nav-active, var(--chip-bg)); }
.workspace-menu button:focus-visible { outline: 3px solid color-mix(in srgb, var(--primary-fill) 62%, transparent); outline-offset: -2px; }
.workspace-menu .impersonating { color: var(--danger); }
.workspace-owl { flex: none; width: 27px; height: 27px; }
.avatar {
  display: grid;
  place-items: center;
  width: 26px;
  height: 26px;
  flex: none;
  border-radius: 50%;
  background: var(--action-ink, var(--accent));
  color: var(--page-bg);
  font-size: 13px;
  font-weight: 600;
}
.identity { flex: 1 1 auto; min-width: 0; text-align: left; line-height: 1.4; overflow-wrap: anywhere; }
.chevron { flex: none; color: var(--fg-dim); }
[aria-expanded=true] .chevron { transform: rotate(180deg); }
.compact :is(.identity,.chevron) { display: none; }
.compact .workspace-trigger .badge { position: absolute; top: 0; right: 0; }
.workspace-actions {
  position: absolute;
  z-index: 1;
  bottom: calc(100% + 4px);
  left: 0;
  width: max(100%, 214px);
  max-width: calc(100vw - 24px);
  max-height: calc(100dvh - 100% - 26px - env(safe-area-inset-bottom));
  overscroll-behavior: contain;
  overflow: auto;
  padding: 6px;
  background: var(--material);
  -webkit-backdrop-filter: var(--material-blur);
  backdrop-filter: var(--material-blur);
  border-radius: var(--menu-radius);
  box-shadow: var(--menu-shadow);
}
.workspace-menu .workspace-actions > button { min-height: 32px; border-radius: 7px; }
.menu-language { padding: 2px 8px; }
.workspace-menu .workspace-actions > button:is(:hover, :focus-visible), .workspace-actions > button:is(:hover, :focus-visible) :is(bdi, .mi) {
  color: #fff;
  background: var(--primary-fill);
}
/* 透明的轮廓平时看不见。Windows 高对比度模式会抹掉蓝底，由它画出停在哪一行。 */
.workspace-menu .workspace-actions > button:is(:hover, :focus-visible) { outline: 2px solid transparent; outline-offset: -2px; }
.mi, .mi :deep(svg) { width: 17px; height: 17px; display: block; }
.mi, .account-label { flex: none; }
.workspace-menu .account-trigger { flex-wrap: wrap; row-gap: 2px; padding-block: 6px; }
.account-trigger bdi {
  max-width: calc(100% - 27px);
  text-align: right;
  overflow-wrap: anywhere;
  min-width: 0;
  margin-left: auto;
  font-size: var(--font-caption);
  color: var(--fg-dim);
}
.rule { margin: 5px; border-top: 1px solid var(--line-soft, var(--glass-border)); }
.badge, .switch { margin-left: auto; }
.badge { border-radius: 10px; color: #fff; background: var(--danger-fill); padding: 1px 5px; font-size: 11px; }
.switch {
  width: 30px;
  border-radius: 10px;
  padding: 2px;
  background: var(--switch-off);
}
.switch::after { content: ''; display: block; height: 14px; width: 14px; background: white; border-radius: 50%; box-shadow: 0 1px 2px #0000003d; }
:is([aria-pressed=true],[aria-expanded=true]) > .switch { background: var(--switch-on); }
:is([aria-pressed=true],[aria-expanded=true]) > .switch::after { transform: translateX(12px); }
/* 所在行变蓝时，蓝色的开关会和底色混在一起：槽换成半透明白，开着的换成白槽蓝钮。 */
.workspace-actions > button:is(:hover, :focus-visible) > .switch { background: color-mix(in srgb, currentColor 34%, transparent); }
.workspace-actions > button:is([aria-pressed=true],[aria-expanded=true]):is(:hover, :focus-visible) > .switch { background: currentColor; }
.workspace-actions > button:is([aria-pressed=true],[aria-expanded=true]):is(:hover, :focus-visible) > .switch::after { background: var(--primary-fill); box-shadow: none; }
/* Windows 高对比度模式会抹掉底色，补上边框和系统色，才看得见开关是开是关。悬停时的写法也要列上，不然压不过上面几条。 */
@media (forced-colors: active) {
  .switch { padding: 1px; border: 1px solid ButtonText; }
  :is([aria-pressed=true],[aria-expanded=true]) > .switch,
  .workspace-actions > button:is([aria-pressed=true],[aria-expanded=true]):is(:hover, :focus-visible) > .switch { background: Highlight; }
  .switch::after,
  .workspace-actions > button:is([aria-pressed=true],[aria-expanded=true]):is(:hover, :focus-visible) > .switch::after { background: ButtonText; }
}
@media (max-width: 1099px), (hover: none) {
  .workspace-menu button, .workspace-menu .workspace-actions > button { min-height: 44px; }
}
</style>
