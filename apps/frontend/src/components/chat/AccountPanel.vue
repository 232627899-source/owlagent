<script setup lang="ts">
import { ui as uiText } from '../../i18n/ui';
import { computed, nextTick, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { useAuthStore } from '../../stores/auth';
import { listUsers, isSwitchableUser, PERM_LABELS } from '../../api/users';
import { switchUser } from '../../utils/switchUser';
import { ICONS } from '../../utils/icons';
import { useNativeDialog } from '../../utils/nativeDialog';

defineProps<{ roleName: string }>();
const emit = defineEmits<{ close: []; exit: [] }>();
const auth = useAuthStore();
const router = useRouter();
const dialog = ref<HTMLDialogElement>();
const search = ref<HTMLInputElement>();
const permissions = computed(() => Object.entries(PERM_LABELS)
  .filter(([key]) => auth.user?.permissions?.[key] === true).map(([, label]) => label));

const names = ref<string[]>([]);
const loading = ref(false);
const query = ref('');
const failure = ref<{ name: string; message: string }>();
const error = ref('');
const results = computed(() => {
  const word = query.value.trim().toLowerCase();
  return names.value.filter(name => name.toLowerCase().includes(word));
});
const initial = (name: string) => Array.from(name)[0]?.toUpperCase();

async function loadUsers() {
  if (!auth.canSwitchUser || loading.value) return;
  loading.value = true;
  error.value = '';
  try {
    const { users } = await listUsers();
    if (!Array.isArray(users)) throw new Error(uiText('用户列表不完整，请重试。'));
    // 切换页只保留可选账号名，其他账号的权限、目录等信息不进入页面。
    names.value = users.filter(isSwitchableUser).map(u => u.username)
      .filter(name => name !== auth.user?.username).sort((a, b) => a.localeCompare(b, 'zh-CN'));
  } catch (e) {
    error.value = (e as Error).message || uiText('暂时无法读取用户列表。');
  } finally {
    loading.value = false;
  }
}

const { show } = useNativeDialog(dialog, close);
onMounted(() => {
  show();
  if (auth.canSwitchUser) {
    if (matchMedia('(pointer: fine)').matches) search.value?.focus();
    void loadUsers();
  }
});

function close() {
  if (!auth.switchingTo) emit('close');
}

async function selectUser(name: string, event: MouseEvent) {
  if (!auth.canSwitchUser || auth.switchingTo || !names.value.includes(name)) return;
  const row = event.currentTarget as HTMLButtonElement;
  // 列表禁用时保留弹窗焦点，避免 Esc 关闭背后的会话侧栏。
  dialog.value?.focus({ preventScroll: true });
  failure.value = undefined;
  try {
    await switchUser(auth, router, name);
  } catch (e) {
    failure.value = { name, message: (e as Error).message || uiText('切换失败，请重试。') };
    await nextTick();
    row.focus();
  }
}
</script>

<template>
  <dialog ref="dialog" class="account-page" aria-labelledby="account-heading"
          @keydown.stop @cancel.self.prevent="close" @click.self="close">
    <div v-if="auth.user" class="surface">
      <header>
        <h2 id="account-heading">{{ auth.canSwitchUser ? '切换用户' : '我的账号' }}</h2>
        <button type="button" class="close" aria-label="关闭" :disabled="!!auth.switchingTo" @click="close">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M6 6l12 12M6 18 18 6"/></svg>
        </button>
      </header>

      <div class="body">
        <div class="current">
          <span class="avatar" aria-hidden="true">{{ initial(auth.user.username) }}</span>
          <div class="identity">
            <bdi>{{ auth.user.username }}</bdi>
            <span>{{ auth.canSwitchUser ? '管理员' : auth.isImpersonating ? '普通用户 · 代登中' : '普通用户' }}</span>
          </div>
          <span class="current-label">当前账号</span>
        </div>

        <div v-if="auth.canSwitchUser" class="picker">
          <label class="search">
            <span aria-hidden="true" v-html="ICONS.search"></span>
            <input v-model="query" type="search" ref="search" :disabled="!!auth.switchingTo" @input="failure = undefined"
                   aria-label="搜索用户名" placeholder="搜索用户名" autocomplete="off" spellcheck="false" />
          </label>
          <p v-if="loading" role="status">正在读取用户列表…</p>
          <div v-else-if="error" class="error" role="alert">
            {{ error }}<button type="button" class="action" @click="loadUsers">重试</button>
          </div>
          <p v-else-if="!results.length" role="status">{{ names.length ? '没有匹配的用户。' : '暂无可切换的普通用户。' }}</p>
          <template v-else>
            <h3>可切换的用户 <span>{{ results.length }}</span></h3>
            <div class="people">
              <button class="person" type="button" v-for="name in results" :key="name"
                      :disabled="!!auth.switchingTo" :aria-busy="auth.switchingTo === name" @click="selectUser(name, $event)">
                <span class="avatar" aria-hidden="true">{{ initial(name) }}</span>
                <span class="person-name">
                  <bdi>{{ name }}</bdi>
                  <span v-if="failure?.name === name" class="error" role="alert">{{ failure.message }}</span>
                </span>
                <span v-if="auth.switchingTo === name" class="switching" role="status">切换中…</span>
                <svg v-else width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="m6 4 4 4-4 4"/></svg>
              </button>
            </div>
          </template>
        </div>

        <section v-else class="profile">
          <dl>
            <dt>当前角色</dt><dd>{{ roleName }}</dd>
          </dl>
          <h3>已开通的功能</h3>
          <ul v-if="permissions.length">
            <li v-for="label in permissions" :key="label">{{ label }}</li>
          </ul>
          <p v-else>暂无已开通的功能。</p>
          <footer v-if="auth.isImpersonating">
            <button type="button" class="action primary return-admin" @click="emit('exit')">返回管理员账号</button>
          </footer>
        </section>
      </div>
    </div>
  </dialog>
</template>

<style scoped>
.account-page {
  --ink: var(--action-ink, var(--accent));
  --rule: var(--line-soft, var(--glass-border));
  width: min(440px, calc(100vw - 24px));
  max-width: none;
  max-height: none;
  margin: auto;
  padding: 0;
  overflow: hidden;
  color: var(--fg);
  background: var(--dialog-surface);
  border: 0;
  border-radius: var(--ui-panel-radius);
  box-shadow: var(--ui-shadow);
  font: inherit;
  font-size: 14px;
  line-height: 1.55;
}
.account-page::backdrop { background: var(--overlay-bg); }
.surface { display: flex; flex-direction: column; max-height: min(610px, calc(100dvh - 32px)); }
header, .current, .search, .person, footer { display: flex; align-items: center; gap: 12px; }
header { border-bottom: 1px solid var(--rule); min-height: 56px; padding: 6px 22px 6px 14px; }
h2, h3, dl, dd, ul, p { margin: 0; }
h2 { font-size: 17px; font-weight: 600; }
h3 { font-size: 13px; font-weight: 500; color: var(--fg-dim); }
h3 span { margin-left: 4px; font-variant-numeric: tabular-nums; }
button, input {
  min-width: 0;
  color: inherit;
  background: none;
  font: inherit;
  border: 0;
  padding: 0;
}
button { cursor: pointer; border-radius: var(--control-radius); }
button:disabled { opacity: .55; cursor: default; }
button:focus-visible { outline: 2px solid var(--ink); outline-offset: -2px; }
.close { order: -1; width: 30px; height: 30px; display: grid; place-items: center; border-radius: 50%; color: var(--fg-dim); background: var(--chip-bg); }
.close svg { width: 16px; height: 16px; }
.close:enabled:hover { color: var(--fg); background: var(--chip-hover); }
.person:enabled:hover { background: var(--chip-bg); }
.body { padding: 0 22px 20px; overflow-y: auto; overscroll-behavior: contain; overflow-wrap: anywhere; }
.current { padding-block: 18px; }
.avatar {
  flex: none;
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
  border-radius: 50%;
  background: var(--chip-bg);
  font-weight: 600;
}
.current .avatar { width: 42px; height: 42px; background: var(--primary-fill); color: #fff; font-size: 18px; }
.identity { display: grid; min-width: 0; }
.identity bdi { font-size: 16px; font-weight: 600; color: var(--fg); }
.identity span, .current-label { color: var(--fg-dim); font-size: 13px; }
.current-label { margin-left: auto; flex: none; }
.search { height: 34px; border: 1px solid transparent; border-radius: var(--button-radius); background: var(--chip-bg); padding-inline: 11px; gap: 8px; margin-bottom: 18px; }
.search:focus-within { border-color: color-mix(in srgb, var(--primary-fill) 70%, transparent); background: var(--input-bg); box-shadow: var(--focus-ring); }
.search :deep(svg) { width: 17px; height: 17px; display: block; color: var(--fg-dim); }
.search input { flex: 1; outline: none; height: 100%; }
.picker { margin-inline: -8px; padding-inline: 8px; }
.people { margin: 6px -8px 0; } /* 头像和上面的标题对齐，指到哪行时底色往两边多铺一点 */
.person { padding: 9px 8px; width: 100%; text-align: left; }
.person-name { min-width: 0; flex: 1; }
.person-name .error { display: block; font-size: 13px; }
.person svg { flex: none; color: var(--fg-dim); }
.person[aria-busy="true"] { opacity: 1; background: var(--chip-bg); }
.switching { flex: none; color: var(--ink); font-size: 13px; }
.profile { border-top: 1px solid var(--rule); padding-top: 16px; }
dl { display: flex; gap: 16px; justify-content: space-between; margin-bottom: 20px; }
dt { flex: none; color: var(--fg-dim); }
dd { text-align: end; }
ul { display: flex; gap: 7px; flex-wrap: wrap; list-style: none; padding: 10px 0 0; }
li { font-size: 13px; padding: 4px 12px; background: var(--chip-bg); border-radius: var(--button-radius); }
p { padding-top: 9px; color: var(--fg-dim); line-height: 1.7; }
footer { justify-content: flex-end; margin-top: 20px; gap: 8px; }
.action { padding: 6px 18px; min-height: 34px; border-radius: var(--button-radius); background: var(--chip-bg); font-weight: 500; }
.action:enabled:hover { background: var(--chip-hover); }
.primary { background: var(--primary-fill); color: #fff; }
.primary:enabled:hover { background: var(--primary-hover); }
.error { color: var(--danger); }
.error button { margin-left: 8px; color: var(--fg); }
@media (hover: none) {
  .close { width: 40px; height: 40px; }
  .search, .action { min-height: 40px; }
}
@media (max-width: 570px), (max-height: 480px) {
  .body { padding-inline: 16px; }
  header { min-height: 48px; padding: 3px 16px 3px 10px; }
  .close { width: 40px; height: 40px; }
  .search input { font-size: 16px; }
  ul { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); }
  li { text-align: center; padding-inline: 3px; }
  .search, .action { min-height: 44px; }
  .surface { max-height: calc(100dvh - 24px); }
}
@media (max-width: 350px) {
  .current-label { display: none; }
}
@media (max-height: 480px) {
  .current { padding-block: 10px; }
  .search { margin-bottom: 8px; }
}
</style>
