<script setup lang="ts">
import { ui as uiText } from '../i18n/ui';
import OwlSign from '../components/chat/OwlSign.vue';
import LanguageSwitch from '../components/LanguageSwitch.vue';
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { useAuthStore, type AuthUser } from '../stores/auth';
import { apiGet, apiPost, apiPatch } from '../api/client';
import { setHostOs } from '../utils/platform';

const router = useRouter();
const auth = useAuthStore();
const username = ref('');
const password = ref('');
const usernameInput = ref<HTMLInputElement>();
const passwordInput = ref<HTMLInputElement>();
// 本地校验提示跟随语言切换，服务端返回的原文不参与翻译。
const failure = ref<string | (() => string)>('');
const error = computed(() => typeof failure.value === 'function' ? failure.value() : failure.value);
const loading = ref(false);
const showPwd = ref(false); // 显示/隐藏密码：初始管理员密码来自文件、较复杂，让人能核对、少打错

const checking = ref(false);
const step = computed(() => auth.pendingPasswordChange ? 'changePwd' : checking.value ? 'checking' : 'login');
let signedInToken = '';
let lookup: AbortController | undefined;
let disposed = false;
onBeforeUnmount(() => {
  disposed = true;
  lookup?.abort();
});
onMounted(() => newPwdInput.value?.focus());
const newPwdInput = ref<HTMLInputElement>();
const confirmPwdInput = ref<HTMLInputElement>();
const newPwd = ref('');
const newPwd2 = ref('');

async function onLogin(): Promise<void> {
  if (loading.value) return;
  failure.value = '';
  if (!checking.value && (!username.value || !password.value)) {
    failure.value = () => uiText('请输入用户名和密码');
    (username.value ? passwordInput : usernameInput).value?.focus();
    return;
  }
  loading.value = true;
  try {
    if (!checking.value) {
      const r = await apiPost<{ token: string; user: AuthUser; hostOs?: string }>('/api/auth/login', {
        username: username.value,
        password: password.value,
      });
      if (disposed) return;
      auth.setSession(r.token, r.user);
      setHostOs(r.hostOs);
      password.value = '';
      showPwd.value = false;
      // 普通账号没有模型管理权限时，服务端会拒绝该查询。首页按已有权限显示功能。
      if (!auth.can('models')) {
        await router.replace('/');
        return;
      }
      signedInToken = r.token;
      checking.value = true;
    }
    // 登录已成功。这里只重试状态查询，不重复提交密码或签发会话。
    if (!signedInToken || signedInToken !== auth.token) {
      checking.value = false;
      failure.value = () => uiText('登录状态已变化，请重新登录。');
      return;
    }
    const controller = new AbortController();
    lookup = controller;
    const timeout = setTimeout(() => controller.abort(new DOMException('Timeout', 'TimeoutError')), 30_000);
    const s = await apiGet<{ hasModel: boolean; needsOnboarding?: boolean; mustChangePassword?: boolean }>(
      '/api/models/state', { signal: controller.signal },
    ).finally(() => clearTimeout(timeout));
    if (disposed || signedInToken !== auth.token) return;
    if (typeof s?.hasModel !== 'boolean' ||
        (s.needsOnboarding !== undefined && typeof s.needsOnboarding !== 'boolean') ||
        ((s.mustChangePassword !== undefined || auth.user?.username === 'admin') && typeof s.mustChangePassword !== 'boolean')) {
      failure.value = () => uiText('暂时无法确认工作区状态，请重新检查。');
      return;
    }
    const need = s.needsOnboarding ?? !s.hasModel;
    if (!need) auth.bootHasModel = s.hasModel;
    if (s.mustChangePassword) {
      auth.pendingPasswordChange = { needsOnboarding: need };
      return;
    }
    await router.replace(need ? '/setup' : '/');
  } catch (e) {
    if (disposed) return;
    if (auth.token !== signedInToken || !auth.isAuthenticated) checking.value = false;
    failure.value = (e as Error).message || (() => checking.value ? uiText('暂时无法确认工作区状态') : uiText('登录失败'));
  } finally {
    lookup = undefined;
    loading.value = false;
  }
}

function switchAccount(): void {
  if (loading.value) return;
  if (signedInToken && auth.token === signedInToken) {
    void apiPost('/api/auth/logout', {}).catch(() => {});
    auth.clear();
  }
  signedInToken = '';
  checking.value = false;
  failure.value = '';
  username.value = '';
}

async function onChangePwd(): Promise<void> {
  if (loading.value) return;
  failure.value = '';
  if (newPwd.value.length < 8) {
    failure.value = () => uiText('云端部署下密码至少 8 位');
    newPwdInput.value?.focus();
    return;
  }
  if (newPwd.value !== newPwd2.value) {
    failure.value = () => uiText('两次输入的新密码不一致');
    confirmPwdInput.value?.focus();
    return;
  }
  loading.value = true;
  try {
    const pending = auth.pendingPasswordChange;
    if (!pending) return;
    await apiPatch('/api/users/admin', { password: newPwd.value });
    if (disposed || auth.pendingPasswordChange !== pending) return;
    await router.replace(pending.needsOnboarding ? '/setup' : '/');
    auth.pendingPasswordChange = null;
  } catch (e) {
    failure.value = (e as Error).message || (() => uiText('修改密码失败'));
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <div class="login">
    <div class="drag-strip" data-drag aria-hidden="true"></div>
    <div class="panel">
      <LanguageSwitch class="login-language" compact />
      <div class="brand"><OwlSign /> OwlAgent</div>
      <h1 class="title">{{ step === 'changePwd' ? '请先设置新密码' : '欢迎回来' }}</h1>
      <p class="sub">{{ step === 'changePwd' ? '首次登录，请修改初始密码。' : step === 'checking' ? (error ? '已登录，暂时无法打开工作区' : '已登录，正在确认工作区状态') : '登录你的工作区' }}</p>

      <form v-if="step === 'login'" class="form" @submit.prevent="onLogin">
        <label class="field">
          <span class="label">用户名</span>
          <input ref="usernameInput" v-model="username" type="text" autocomplete="username" placeholder="请输入用户名" autocapitalize="none" spellcheck="false" />
        </label>
        <div class="field">
          <label class="label" for="login-password">密码</label>
          <div class="pwd-wrap">
            <input
              id="login-password" ref="passwordInput" v-model="password"
              :type="showPwd ? 'text' : 'password'"
              autocomplete="current-password"
              placeholder="请输入密码"
            />
            <button
              type="button"
              class="pwd-toggle"
              :aria-label="showPwd ? '隐藏密码' : '显示密码'"
              :aria-pressed="showPwd"
              @click="showPwd = !showPwd"
            >
              {{ showPwd ? '隐藏' : '显示' }}
            </button>
          </div>
        </div>

        <p v-if="error" class="error" role="alert">{{ error }}</p>

        <button class="submit" type="submit" :disabled="loading">
          {{ loading ? '登录中…' : '登录' }}
        </button>
      </form>

      <form v-else-if="step === 'checking'" class="form" @submit.prevent="onLogin">
        <p v-if="error" class="error" role="alert">{{ error }}</p>
        <button class="submit" type="submit" :disabled="loading">{{ loading ? '检查中…' : '重新检查' }}</button>
        <button v-if="!loading" class="switch-account" type="button" @click="switchAccount">换个账号登录</button>
      </form>

      <form v-else class="form" @submit.prevent="onChangePwd">
        <label class="field">
          <span class="label">新密码（至少 8 位）</span>
          <input ref="newPwdInput" v-model="newPwd" type="password" autocomplete="new-password" placeholder="请设置新密码" />
        </label>
        <label class="field">
          <span class="label">确认新密码</span>
          <input ref="confirmPwdInput" v-model="newPwd2" type="password" autocomplete="new-password" placeholder="请再输入一次" />
        </label>

        <p v-if="error" class="error" role="alert">{{ error }}</p>

        <button class="submit" type="submit" :disabled="loading">
          {{ loading ? '保存中…' : '保存并进入' }}
        </button>
      </form>

      <p v-if="step === 'login'" class="hint">
        管理员首次登录可在程序数据目录查看 <code>initial-admin-password.txt</code>。
      </p>
      <p v-else-if="step === 'changePwd'" class="hint">密码修改后，系统会清除初始密码文件。</p>
    </div>
  </div>
</template>

<style scoped>
/* 苹果「设置助理」的排法：不套框，内容居中，一屏一个蓝色按钮。 */
.login {
  height: 100dvh; padding: 24px 20px; display: flex; overflow: auto; box-sizing: border-box;
  background: var(--page-bg); color: var(--fg);
}
/* 只在 OwlAgent 自己的窗口里有高度，按住这里能拖动窗口。 */
.drag-strip { position: fixed; inset: 0 0 auto; height: var(--titlebar, 0); }
.login-language { margin-inline-start: auto; }
.panel { width: min(100%, 21rem); margin: auto; padding-bottom: 4vh; min-width: 0; box-sizing: border-box; overflow-wrap: anywhere; }
.brand {
  display: flex; flex-direction: column; align-items: center; gap: 10px;
  font-size: var(--font-control); font-weight: 600; color: var(--fg-dim);
}
.brand :deep(.owl-sign) { width: 76px; height: 76px; }
.title { margin: 18px 0 8px; text-align: center; text-wrap: balance; font-weight: 600; font-size: 1.875rem; line-height: 1.25; letter-spacing: -.01em; }
.sub { margin: 0 0 32px; text-align: center; font-size: var(--font-reading); line-height: 1.6; color: var(--fg-dim); }
.form, .field { display: grid; gap: 16px; min-width: 0; }
.field { gap: 6px; }
.label { font-size: var(--font-caption); font-weight: 500; }
.field input {
  min-width: 0; width: 100%; box-sizing: border-box; min-height: 38px; padding: 6px 12px; color: var(--fg); font-size: var(--font-reading);
  background: var(--input-bg); border: 1px solid var(--glass-border); border-radius: var(--control-radius);
}
.field input:focus { border-color: color-mix(in srgb, var(--primary-fill) 70%, transparent); box-shadow: var(--focus-ring); outline: none; }
.pwd-wrap { position: relative; min-width: 0; }
.pwd-wrap input { padding-right: 4.75em; }
.pwd-toggle {
  position: absolute; inset: 1px 1px 1px auto; padding: 0 12px; background: transparent; color: var(--action-ink);
  border: none; font-size: var(--font-caption); font-weight: 500; cursor: pointer; border-radius: 7px;
}
.pwd-toggle:hover { color: var(--fg); }
.error { margin: 0; font-size: var(--font-caption); line-height: 1.6; color: var(--danger); overflow-wrap: anywhere; }
.submit {
  border: none; border-radius: var(--button-radius); cursor: pointer; margin-top: 10px; min-height: 36px; padding: 6px 18px;
  font-size: var(--font-control); font-weight: 600; background: var(--primary-fill); color: #fff;
}
.switch-account { color: var(--fg); background: transparent; border: none; min-height: 42px; cursor: pointer; }
.switch-account:hover { text-decoration: underline; }
.submit:hover:not(:disabled) { background: var(--primary-hover); }
.submit:disabled { opacity: .6; cursor: wait; }
.hint { margin: 30px 0 0; text-align: center; text-wrap: pretty; font-size: var(--font-caption); line-height: 1.7; color: var(--fg-dim); overflow-wrap: anywhere; }
.hint code { color: var(--fg); font-family: var(--ui-mono); font-size: .96em; }
/* 触屏：控件加高；输入框小于 16px 时，手机浏览器点一下会放大整页。 */
@media (hover: none), (max-width: 700px) {
  .field input { min-height: 46px; font-size: max(16px, var(--font-reading)); }
  .submit { min-height: 48px; font-size: max(16px, var(--font-control)); }
}
@media (max-height: 560px) {
  .brand :deep(.owl-sign) { width: 48px; height: 48px; }
  .title { margin-top: 10px; font-size: 1.5rem; }
  .sub { margin-bottom: 20px; }
  .hint { margin-top: 18px; }
}
</style>
