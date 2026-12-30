<script setup lang="ts">
import { ref, computed, watch, onBeforeUnmount } from 'vue';
import { onBeforeRouteLeave, useRouter } from 'vue-router';
import { apiGet, apiPost } from '../api/client';
import { useAuthStore } from '../stores/auth';
import { ui } from '../i18n/ui';
import { acquireUnloadGuard, releaseUnloadGuard } from '../utils/unloadGuard';
import { lazyView } from '../utils/lazyView';
import OwlSign from '../components/chat/OwlSign.vue';
import LanguageSwitch from '../components/LanguageSwitch.vue';
import ModelConfigForm from '../components/ModelConfigForm.vue';

const ChannelsPanel = lazyView(() => import('../components/ChannelsPanel.vue'));
const MemoryPanel = lazyView(() => import('../components/MemoryPanel.vue'));
const KnowledgePanel = lazyView(() => import('../components/KnowledgePanel.vue'));
const SkillsPanel = lazyView(() => import('../components/SkillsPanel.vue'));

const router = useRouter();
const auth = useAuthStore();
// 与首页的功能入口使用相同权限。代登或换回原账号时 App 会重新挂载本页。
const steps = ([
  { key: 'models', perm: 'models', title: '配置大模型', sub: '选择在线服务商或本地 Ollama。', cfg: '' },
  { key: 'channels', perm: 'channels', title: '接入外部通道', sub: '选择微信、企业微信、钉钉或飞书，再按平台要求扫码或填写凭据。', cfg: '接入外部通道' },
  { key: 'memory', perm: 'memory', title: '配置记忆偏好', sub: '告诉助手如何称呼你、有哪些工作偏好。可随时编辑或删除。', cfg: '配置记忆' },
  { key: 'knowledge', perm: 'memory', title: '上传知识库', sub: '上传常用资料，让助手在回答时查阅。', cfg: '上传知识库' },
  { key: 'skills', perm: 'skills', title: '配置技能', sub: '把常用指令存成技能，下次直接选用。', cfg: '配置技能' },
] as const).filter(item => auth.can(item.perm));
const step = ref(0);
const cur = computed(() => steps[step.value]);
const following = computed(() => steps[step.value + 1]);
const page = ref<HTMLElement>();
const stage = ref<HTMLElement>();
const modelForm = ref<InstanceType<typeof ModelConfigForm>>();
const panel = ref<'' | typeof steps[number]['key']>('');
const finishing = ref(false);
const modelBusy = ref(false);
const blocked = computed(() => modelBusy.value || finishing.value || !!panel.value);
const partialSave = ref(false);
const modelSaved = ref(false);
const navigationError = ref('');

// 只保护当前账号仍有权编辑的表单。登录过期、代登或收回权限时，不能用旧草稿阻止导航。
const { token, identityEpoch } = auth;
const owner = auth.user?.username;
const editing = computed(() => !finishing.value && auth.isAuthenticated && auth.can('models') &&
  !auth.pendingPasswordChange && auth.token === token && auth.identityEpoch === identityEpoch && auth.user?.username === owner);
function canLeaveModel() {
  return !editing.value || modelForm.value?.canLeave() !== false;
}
// 完成和跳过在按钮处已经确认。浏览器后退、站内跳转和整页关闭也要保护选择。
onBeforeRouteLeave(canLeaveModel);
watch(() => editing.value && modelForm.value?.hasChanges, (dirty, _, cleanup) => {
  if (!dirty) return;
  acquireUnloadGuard('model-setup');
  cleanup(() => releaseUnloadGuard('model-setup'));
}, { flush: 'sync' });

// 手动重新打开向导、返回第一步或继续添加时，不能再按空工作区写入一套默认模型。
type Inventory = { workspace: string; revision: string };
const context = ref<{ configured: boolean; inventory?: Inventory }>();
const loadFailure = ref<string | (() => string)>('');
const loadError = computed(() => typeof loadFailure.value === 'function' ? loadFailure.value() : loadFailure.value);
let pending: AbortController | undefined;
async function loadModels() {
  pending?.abort();
  const controller = new AbortController();
  pending = controller;
  context.value = undefined;
  loadFailure.value = '';
  try {
    const signal = typeof AbortSignal.any === 'function'
      ? AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]) : undefined;
    const data = await apiGet<{
      inventory?: Inventory; providers: unknown[]; sharedWithMe?: { providers: unknown[] }[];
    }>('/api/models/providers', { signal, timeoutMs: 15000 });
    if (controller.signal.aborted) return;
    const inventory = data?.inventory;
    const shared = data?.sharedWithMe ?? [];
    if (!Array.isArray(data?.providers) || !Array.isArray(shared) || !shared.every(group => Array.isArray(group?.providers)) ||
        (inventory !== undefined && (typeof inventory?.workspace !== 'string' || !inventory.workspace.trim() ||
          typeof inventory.revision !== 'string' || !inventory.revision.trim()))) {
      loadFailure.value = () => ui('模型列表格式异常。');
      return;
    }
    context.value = {
      inventory: inventory && { workspace: inventory.workspace, revision: inventory.revision },
      configured: !!data.providers.length || shared.some(group => group.providers.length),
    };
  } catch (e) {
    if (!controller.signal.aborted) loadFailure.value = (e as Error).message || (() => ui('暂时无法读取模型配置。'));
  } finally {
    if (pending === controller) pending = undefined;
  }
}
onBeforeUnmount(() => pending?.abort());
function focusStep() {
  page.value?.scrollTo({ top: 0, behavior: 'instant' });
  stage.value?.focus({ preventScroll: true });
}
function retryModels() {
  // 重读后按钮会移除。先把焦点交给标题，异步响应到达时不要打断其他操作。
  focusStep();
  void loadModels();
}
watch(step, () => {
  if (cur.value?.key === 'models') void loadModels();
  else pending?.abort();
  focusStep();
}, { immediate: true, flush: 'post' });

function onConflict() {
  context.value = undefined;
  loadFailure.value = () => ui('当前角色或模型配置已更改，本次未保存。请重新读取配置并选择服务商。');
  focusStep();
}

// 记录完成或跳过。下次是否展示向导仍取决于当前工作区是否有可用模型。
function complete(): void {
  if (blocked.value) return;
  finishing.value = true;
  navigationError.value = '';
  void apiPost('/api/auth/onboarded', {}).catch(() => {});
  void router.push('/').catch(() => {
    navigationError.value = '暂时无法进入对话，请重试。';
  }).finally(() => { finishing.value = false; });
}
function next(): void {
  if (blocked.value || !canLeaveModel()) return;
  if (following.value) step.value++;
  else complete();
}
function prev(): void {
  if (!blocked.value && step.value > 0) step.value--;
}
function finishAll(): void {
  if (blocked.value || !canLeaveModel()) return;
  complete();
}
function onModelSaved(warning = ''): void {
  partialSave.value = !!warning;
  if (following.value) {
    step.value++;
  } else {
    modelSaved.value = true;
    focusStep();
  }
}
</script>

<template>
  <div ref="page" class="setup">
    <header class="topbar" data-drag>
      <LanguageSwitch class="setup-language" compact />
      <div class="brand"><OwlSign /> OwlAgent</div>
      <button v-if="cur && !modelSaved" class="skip" :disabled="blocked" title="跳过剩余设置，进入对话" @click="finishAll">稍后设置</button>
    </header>
    <main class="stage">
      <div v-if="steps.length > 1" class="steps-bar" aria-hidden="true">
        <span v-for="(item,i) in steps" :key="item.key" class="dot" :class="{ on: i === step, done: i < step }"></span>
      </div>
      <p v-if="steps.length > 1" id="setup-step" class="step-no">{{ $ui('第 {0} / {1} 步', [step + 1, steps.length]) }}</p>
      <h1 ref="stage" tabindex="-1" :aria-describedby="steps.length > 1 ? 'setup-step' : undefined">
        {{ modelSaved ? '服务商已保存' : cur ? $ui(cur.title) : '当前账号没有可设置的项目' }}
      </h1>
      <p v-if="cur && !modelSaved" class="sub intro">{{ $ui(cur.sub) }}</p>
      <p v-if="partialSave && (modelSaved || step === 1)" role="alert" class="sub">{{ modelSaved ? '' : '服务商已保存。' }}部分用途尚未确认，进入对话后请打开「模型配置」核对。</p>
      <p v-if="navigationError" role="alert" class="sub">{{ $ui(navigationError) }}</p>

      <div v-if="!cur || modelSaved" class="nav">
        <button class="next" :disabled="blocked" @click="finishAll">进入对话 →</button>
      </div>
      <div v-else-if="cur.key === 'models'" class="form-wrap">
        <div v-if="loadError" class="load-error">
          <p role="alert">{{ loadError }}</p>
          <button class="cfg-btn" @click="retryModels">重新读取配置</button>
        </div>
        <ModelConfigForm v-else-if="context" ref="modelForm" onboarding
          :workspace="context.inventory?.workspace" :revision="context.inventory?.revision" :configured="context.configured"
          @busy="modelBusy = $event" @saved="onModelSaved" @conflict="onConflict" @again="loadModels" />
        <p v-else class="sub" role="status">正在读取模型配置…</p>
        <div class="nav">
          <button class="next" :disabled="blocked" @click="next">{{ $ui('跳过此步，{0}', [following ? $ui(following.title) : $ui('进入对话')]) }} →</button>
        </div>
      </div>

      <div v-else class="step-card">
        <button class="cfg-btn" :disabled="finishing" @click="panel = cur.key">{{ $ui(cur.cfg) }} →</button>
        <div class="nav">
          <button v-if="step > 0" class="ghost" :disabled="blocked" @click="prev">← 上一步</button>
          <button class="next" :disabled="blocked" @click="next">{{ following ? '下一步' : '进入对话' }} →</button>
        </div>
      </div>
    </main>

    <ChannelsPanel v-if="panel === 'channels'" @close="panel = ''" />
    <MemoryPanel v-if="panel === 'memory'" @close="panel = ''" />
    <KnowledgePanel v-if="panel === 'knowledge'" @close="panel = ''" />
    <SkillsPanel v-if="panel === 'skills'" @use="panel = ''" @close="panel = ''" />
  </div>
</template>

<style scoped>
/* 苹果「设置助理」的排法：不套框，标题居中，一步只做一件事。 */
.setup { height: 100dvh; overflow: auto; color: var(--fg); background: var(--page-bg); overflow-wrap: anywhere; }
.topbar { display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; gap: 4px; min-height: 60px; padding: 8px clamp(14px,3vw,24px); }
/* 标识放正中：左上角在 OwlAgent 自己的窗口里是三个圆按钮。 */
.brand { grid-column: 2; display: flex; align-items: center; gap: 8px; font-size: var(--font-reading); font-weight: 600; }
.skip { grid-column: 3; justify-self: end; }
.setup-language :deep(.language-status) { left: 0; right: auto; }
@media (min-width: 441px) {
  .setup-language { margin-inline-start: var(--traffic, 0px); }
}
.stage { box-sizing: border-box; width: min(48rem,100%); margin: 0 auto; padding: clamp(18px,4vh,48px) clamp(16px,4vw,28px) 24px; }
/* 进度用一排小圆点，具体第几步写在下面那行字里。 */
.steps-bar { display: flex; justify-content: center; gap: 9px; margin: 0 0 16px; }
.dot { width: 7px; height: 7px; border-radius: 50%; background: color-mix(in srgb, var(--fg) 20%, transparent); }
.dot.done { background: color-mix(in srgb, var(--primary-fill) 45%, transparent); }
.dot.on { background: var(--primary-fill); }
.step-no, .stage h1, .sub { text-align: center; }
.step-no { font-size: var(--font-caption); color: var(--fg-dim); margin: 0; font-weight: 500; }
.stage h1 { margin: 8px 0 12px; font-size: clamp(1.65rem,4.4vw,2.1rem); line-height: 1.25; letter-spacing: -.01em; text-wrap: balance; outline: none; font-weight: 600; }
.sub { margin: 0 auto 22px; max-width: 34em; color: var(--fg-dim); line-height: 1.65; font-size: var(--font-reading); text-wrap: balance; }
.sub[role='alert'] { color: var(--warn); font-size: var(--font-control); }
.stage:has(.form-wrap > [data-editing="true"]) > .intro { display: none; }
.nav { display: flex; align-items: center; justify-content: center; flex-wrap: wrap; gap: 10px; }
.nav button, .cfg-btn, .skip {
  padding: 7px 20px; min-height: 36px; border: 0; border-radius: var(--button-radius); cursor: pointer;
  color: var(--fg); background: var(--chip-bg); font-size: var(--font-control); font-weight: 500;
}
.nav button:hover, .cfg-btn:hover { background: var(--chip-hover); }
.nav .next { min-width: 128px; font-weight: 600; color: #fff; background: var(--primary-fill); }
.nav .next:hover { background: var(--primary-hover); }
.load-error { text-align: center; color: var(--danger); font-size: var(--font-control); line-height: 1.6; }
.setup button:disabled { opacity: .55; cursor: default; }
.skip { padding-inline: 12px; white-space: nowrap; color: var(--action-ink); background: none; }
.skip:hover { background: var(--chip-bg); }
.step-card { display: flex; flex-direction: column; align-items: center; gap: clamp(36px,9vh,88px); padding-top: 6px; }
.form-wrap:has(> [data-editing="true"]) { max-width: 34rem; margin-inline: auto; }
/* 第一步的蓝色按钮是表单里的「保存」，跳过只用文字。 */
.form-wrap > .nav { margin-top: 18px; }
.form-wrap > .nav .next { font-weight: 500; color: var(--action-ink); background: transparent; }
.form-wrap > .nav .next:hover { background: var(--chip-bg); }
/* 服务商多时要往下滚，「稍后设置」一直留在右上角。窗口太矮就不占这一条。 */
@media (min-height: 560px) {
  .topbar { position: sticky; top: 0; z-index: 5; background: var(--page-bg); }
  .setup { scroll-padding-top: 72px; }
  .form-wrap:has(> [data-editing="false"]) > .nav {
    position: sticky; bottom: 0; margin-top: 6px; padding-block: 6px max(6px, env(safe-area-inset-bottom));
    background: var(--page-bg);
  }
  .setup:has(.form-wrap > [data-editing="false"]) { scroll-padding-bottom: 64px; }
}
@media (max-height: 450px) {
  .stage { padding-block: 4px 12px; }
  .steps-bar { display: none; }
  .stage h1 { font-size: 1.45rem; margin-block: 4px 8px; }
  .sub { margin-bottom: 12px; }
  .step-card { gap: 14px; padding-top: 0; }
}
@media (hover: none), (max-width: 700px) {
  .nav button, .cfg-btn, .skip { min-height: 44px; }
}
@media (max-width: 440px) {
  .stage { padding-top: 18px; }
  .topbar { grid-template-columns: auto minmax(0, 1fr) auto; padding-left: max(14px, var(--traffic, 0px)); }
  .brand { justify-self: center; }
  .skip { padding-inline: 6px; }
  .step-card { align-items: stretch; }
  .step-card .nav button { flex: 1 1 auto; }
}
</style>
