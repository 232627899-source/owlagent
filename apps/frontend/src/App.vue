<script setup lang="ts">
import { ui as uiText } from './i18n/ui';
import { ref, onMounted, onBeforeUnmount, watch, watchEffect } from 'vue';
import { ui, uiLocale } from './i18n/ui';
import LanguageSwitch from './components/LanguageSwitch.vue';
import { useRouter } from 'vue-router';
import { useAppStore } from './stores/app';
import { useAuthStore, type AuthUser } from './stores/auth';
import { setHostOs } from './utils/platform';
import { tellShell } from './utils/macShell';
import { apiGet } from './api/client';
import { owlLogo, owlLogoSrcset } from './components/chat/owlLogo';
import LoginView from './views/LoginView.vue';
import GlobalStudioLayer from './components/GlobalStudioLayer.vue';

const app = useAppStore();
const authStore = useAuthStore();
const router = useRouter();
let baseTitle = document.title;
watch(uiLocale, locale => {
  document.documentElement.lang = locale;
  const title = ui('OwlAgent · AI业务助手');
  if (document.title === baseTitle) document.title = title;
  baseTitle = title;
}, { immediate: true });
onBeforeUnmount(() => { window.removeEventListener('owlagent:unauthorized', onUnauthorized); });

// 系统切换深浅色时，选了「跟随系统」的界面马上跟着变。
const systemDark = window.matchMedia('(prefers-color-scheme: dark)');
const syncDark = () => app.setSystemDark(systemDark.matches);
systemDark.addEventListener('change', syncDark);
onBeforeUnmount(() => systemDark.removeEventListener('change', syncDark));

// 主题切换驱动全局 CSS 变量（深色 / 白色玻璃）；紧凑模式驱动 data-compact（更紧的对话密度）
const lessMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
const systemLessMotion = ref(lessMotion.matches);
const syncMotion = () => { systemLessMotion.value = lessMotion.matches; };
lessMotion.addEventListener('change', syncMotion);
onBeforeUnmount(() => lessMotion.removeEventListener('change', syncMotion));
watchEffect(() => {
  document.documentElement.dataset.theme = app.theme;
  document.documentElement.dataset.motion = app.reduceMotionChosen || systemLessMotion.value ? 'reduce' : '';
  // Safari 的标签栏、手机状态栏和已安装应用的标题栏跟着主题换色，取值同 theme.css 的 --rail-bg。
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', app.theme === 'dark' ? '#252527' : '#f5f5f7');
  tellShell({ type: 'theme', value: app.themeChoice });
  document.documentElement.dataset.readingSize = String(app.readingSize);
  document.documentElement.dataset.compact = app.compact ? '1' : '';
});

const booting = ref(true);
const bootError = ref('');
const startupHintMs = 12_000;
const slowStep = ref<{ label: string; retry: () => void } | null>(null);
let pending: AbortController | undefined;
let disposed = false;
onBeforeUnmount(() => {
  disposed = true;
  pending?.abort();
});

type ModelState = { hasModel: boolean; needsOnboarding?: boolean; mustChangePassword?: boolean };
type StartupState = { loginRequired: boolean; models: ModelState | null };
type LocalSession = { token: string; user: AuthUser; hasModel?: boolean; hostOs?: string };

// 启动查询和本机登录在慢设备上可能超过12秒。此时提供重连操作，继续等原请求，不自动重复签发会话。
async function startupStep<T>(
  label: string,
  load: (signal: AbortSignal, allowTimeout: (value: T) => void) => Promise<T>,
): Promise<T> {
  for (;;) {
    const request = new AbortController();
    pending = request;
    let reconnect = false;
    let fallback: { value: T } | undefined;
    const hint = setTimeout(() => {
      slowStep.value = {
        label,
        retry() {
          reconnect = true;
          request.abort();
        },
      };
    }, startupHintMs);
    const deadline = setTimeout(() => request.abort(), 30_000);
    try {
      // 即使底层读取没有及时响应取消，重连和截止时间也不继续等上一轮。
      const stopped = new Promise<never>((_, reject) => {
        request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true });
      });
      const value = await Promise.race([
        load(request.signal, (value) => { fallback = { value }; }),
        stopped,
      ]);
      if (!request.signal.aborted) return value;
    } catch (error) {
      if (!request.signal.aborted) {
        request.abort(); // 同一步如有其他查询，不让迟到的响应影响下一次重连。
        throw error;
      }
    } finally {
      request.abort(); // 身份无效或没有模型权限时，不留后台预取。
      clearTimeout(hint);
      clearTimeout(deadline);
      slowStep.value = null;
      pending = undefined;
    }
    if (!reconnect || disposed) {
      if (!disposed && fallback) return fallback.value;
      throw new Error(label + uiText('超时，请重新连接'));
    }
  }
}

// 模型接口单独不可用时仍允许进入对话。未知状态不缓存，首页会自行复查。
async function loadModels(signal: AbortSignal): Promise<ModelState | null> {
  const ms = await apiGet<ModelState>('/api/models/state', { signal }).catch(() => null);
  return typeof ms?.hasModel === 'boolean' &&
    (ms.needsOnboarding === undefined || typeof ms.needsOnboarding === 'boolean') &&
    (ms.mustChangePassword === undefined || typeof ms.mustChangePassword === 'boolean') ? ms : null;
}

// 会话过期（2026-10-18 审查 P1-13）：client 收到 401 会广播，这里负责把人送回登录页；
// 已经在登录页就不再跳（避免登录失败时反复 replace 同一个路由）。
function onUnauthorized(): void {
  if (router.currentRoute.value.path !== '/login') void router.replace('/login');
}

// 首启编排（04 + 15 篇）：恢复登录态 → 本地自动引导/云端登录 → 按是否配模型分流。
onMounted(() => { window.addEventListener('owlagent:unauthorized', onUnauthorized); });

async function start() {
  bootError.value = '';
  booting.value = true;
  try {
    // 每次重连都重新并发查询，令牌、身份和模型状态只在同一轮内使用。
    const state = await startupStep<StartupState>(uiText('连接服务'), async (signal, allowTimeout) => {
      const token = authStore.token;
      const session = Promise.all([
        apiGet<{ loginRequired: boolean }>('/api/bootstrap/state', { signal }),
        token
          ? apiGet<{ user: AuthUser; impersonatedBy?: string; hostOs?: string }>('/api/auth/me', { signal }).catch((e) => {
              if (e.status === 401) return null;
              throw e;
            })
          : Promise.resolve(null),
      ]);
      const models = token ? loadModels(signal) : null;
      const [bootstrap, me] = await session;
      if (signal.aborted) throw signal.reason;
      if (typeof bootstrap?.loginRequired !== 'boolean') throw new Error(uiText('服务尚未就绪'));
      if (authStore.token && (authStore.token !== token || !me?.user?.username)) {
        throw new Error(uiText('暂时无法确认当前账号'));
      }
      app.setPublicMode(bootstrap.loginRequired);
      setHostOs(me?.hostOs);
      if (token) {
        if (me && authStore.token) authStore.applyMe(me.user, me.impersonatedBy);
        else authStore.clear();
      }

      const ready = { loginRequired: bootstrap.loginRequired, models: null };
      if (!authStore.isAuthenticated || !authStore.can('models')) return ready;
      // 只有身份已确认、仅剩模型查询时才可超时回退，且不延长这一轮的30秒。
      allowTimeout(ready);
      const checked = await models;
      return { ...ready, models: authStore.token === token ? checked : null };
    });
    let ms = state.models;
    // 登录过期时，云端进入登录页，本机重新申请会话。旧令牌的模型结果不能带到新会话。
    if (!authStore.isAuthenticated) {
      if (state.loginRequired) {
        await router.replace('/login');
        return;
      }
      try {
        const b = await startupStep(uiText('登录本机'), (signal) =>
          apiGet<LocalSession>('/api/auth/bootstrap-token', { signal }));
        if (!b?.token || !b.user?.username) throw new Error(uiText('本机登录未完成'));
        authStore.setSession(b.token, b.user);
        setHostOs(b.hostOs);
        if (authStore.can('models')) {
          ms = typeof b.hasModel === 'boolean' ? { hasModel: b.hasModel }
            : await startupStep<ModelState | null>(uiText('查询模型状态'), (signal, allowTimeout) => {
                allowTimeout(null);
                return loadModels(signal);
              });
        }
      } catch (e) {
        const status = (e as { status?: number }).status;
        if (status !== 401 && status !== 403) throw e;
        await router.replace('/login');
        return;
      }
    }

    if (!authStore.isAuthenticated) return;
    const need = ms && (ms.needsOnboarding ?? !ms.hasModel);
    // 云端管理员刷新或直接打开子页面时，也要先完成服务端要求的首次改密。
    if (state.loginRequired && authStore.user?.username === 'admin' && typeof ms?.mustChangePassword !== 'boolean') {
      throw new Error(uiText('暂时无法确认管理员的密码状态，请重新连接。'));
    }
    if (ms?.mustChangePassword) {
      authStore.pendingPasswordChange = { needsOnboarding: !!need };
      await router.replace('/login');
      return;
    }
    const path = router.currentRoute.value.path;
    // 仅首页消费一次，不把未配置的状态带到向导配置完成之后。
    if (ms && !need && path !== '/setup') authStore.bootHasModel = ms.hasModel;
    if (path === '/login') {
      await router.replace(need ? '/setup' : '/');
    } else if (need && path === '/') {
      await router.replace('/setup');
    }
  } catch (error) {
    bootError.value = (error as Error).message || uiText('服务暂时不可用');
  } finally {
    booting.value = false;
  }
}
onMounted(start);
</script>

<template>
  <!-- 首屏瘦身（2026-09-16·优化盘点「首屏预载界面库」）：这里原先包着界面库的三层外壳（主题 / 消息 / 对话框容器），
       但全前端没有任何一处用它的消息或对话框，唯一用到界面库的二维码组件在「外部通道」面板里（点开才加载）——
       外壳一撤，整个界面库不再压在首屏脚本里。留一层不带样式的 div：与原先外壳渲染出的那一层同构，布局一丝不变。 -->
  <div class="app-root">
    <!-- Shared alpha contour follows the SVG and the moving WebGL silhouette. -->
    <svg class="brand-defs" width="0" height="0" aria-hidden="true" focusable="false">
      <defs>
        <filter id="owl-ice-edge" color-interpolation-filters="sRGB">
          <feGaussianBlur in="SourceAlpha" stdDeviation="0.72" />
          <feComponentTransfer result="outline">
            <feFuncA type="linear" slope="5.8" />
          </feComponentTransfer>
          <feFlood flood-color="#a9caff" flood-opacity=".87" />
          <feComposite in2="outline" operator="in" />
          <feMerge>
            <feMergeNode />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
      </defs>
    </svg>
    <div v-if="bootError" class="boot-gate" role="alert">
      <img class="owl-sign" :srcset="owlLogoSrcset" :src="owlLogo" width="68" height="68" alt="" />
      <span>{{ bootError }}</span>
      <button type="button" class="boot-retry" @click="start">重新连接</button>
      <LanguageSwitch />
    </div>
    <div v-else-if="booting" class="boot-gate" :class="{ still: app.reduceMotion }" role="status">
      <img class="owl-sign" :srcset="owlLogoSrcset" :src="owlLogo" width="68" height="68" alt="" />
      <span>{{ slowStep ? '正在' + slowStep.label + '。你可以继续等待或重新连接。' : '正在进入 OwlAgent…' }}</span>
      <button v-if="slowStep" type="button" class="boot-retry" @click="slowStep.retry()">重新连接</button>
      <LanguageSwitch v-if="slowStep" />
      <span class="boot-pulse" aria-hidden="true"></span>
    </div>
    <!-- key＝身份纪元：管理员「代登」进/出时自增它，让整棵路由子树按新身份干净重挂（各分区数据重载、绝不串台），
         效果等同过去的整页刷新，但保留了网页文档不销毁——正在进行的屏幕录制因此不被打断。 -->
    <LoginView v-else-if="authStore.pendingPasswordChange && authStore.isAuthenticated" />
    <router-view v-else :key="authStore.identityEpoch" />
    <!-- 录屏创作面板的全局宿主：故意挂在 <router-view> 之外，代登重挂路由树时它纹丝不动，MediaRecorder 不被销毁、录制不断。 -->
    <GlobalStudioLayer />
  </div>
</template>

<style scoped>
.brand-defs { position: absolute; pointer-events: none; }
.boot-gate {
  position: fixed;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 16px;
  padding: 16px;
  text-align: center;
  background: var(--page-bg, #060a14);
  color: var(--fg-dim, #7c9eff);
  font-family: inherit;
  font-size: 13.5px;
  letter-spacing: 1px;
}
.boot-pulse {
  width: 90px;
  height: 3px;
  border-radius: 4px;
  background: var(--chip-bg);
  overflow: hidden;
}
.boot-pulse::after {
  content: '';
  display: block;
  width: 55%;
  height: 100%;
  background: var(--action-ink);
  border-radius: inherit;
}
.boot-retry {
  font: inherit; background: var(--primary-fill); color: white; border: none;
  padding: 10px 20px; border-radius: 10px; cursor: pointer;
}
.boot-gate:not(.still) .boot-pulse::after { animation: loading 1s ease-in-out infinite alternate; }
.boot-gate.still .boot-pulse { animation: busy-fade 2.4s ease-in-out infinite; } /* 动画定义在 theme.css */
@media (prefers-reduced-motion: reduce) {
  .boot-gate:not(.still) .boot-pulse::after { animation: none; }
}
@keyframes loading { to { transform: translateX(82%); } }
</style>
