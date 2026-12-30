<script setup lang="ts">
import { nextTick, onMounted, onBeforeUnmount, ref, useId } from 'vue';
import { confirmKeyAction } from '../utils/confirmKeys';

defineProps<{ title: string; detail: string; okText?: string }>();
const emit = defineEmits<{ (e: 'confirm'): void; (e: 'cancel'): void }>();
const card = ref<HTMLElement | null>(null);
const okBtn = ref<HTMLButtonElement | null>(null);
const uid = useId();

function onKey(e: KeyboardEvent): void {
  const act = confirmKeyAction(e.key, e.target instanceof Element ? e.target : null, card.value);
  if (act === 'cancel') {
    e.preventDefault();
    emit('cancel');
  } else if (act === 'confirm') {
    e.preventDefault();
    emit('confirm');
  }
  // act === 'native'：焦点就在卡片里的按钮上——交给浏览器原生激活（Tab 到「取消」按回车就是取消），这里绝不抢。
}
onMounted(() => {
  window.addEventListener('keydown', onKey);
  void nextTick(() => okBtn.value?.focus());
});
onBeforeUnmount(() => window.removeEventListener('keydown', onKey));
</script>

<template>
  <div class="cf-overlay" v-backdrop-close="() => emit('cancel')">
    <div ref="card" class="cf-card" role="alertdialog" aria-modal="true" :aria-labelledby="`${uid}-t`" :aria-describedby="`${uid}-d`">
      <span class="cf-ic" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" />
          <path d="M12 9v4M12 17h.01" />
        </svg>
      </span>
      <h3 :id="`${uid}-t`" class="cf-title">{{ title }}</h3>
      <p :id="`${uid}-d`" class="cf-detail">{{ detail }}</p>
      <div class="cf-btns">
        <button type="button" class="cf-cancel" @click="emit('cancel')">取消</button>
        <button ref="okBtn" type="button" class="cf-ok" @click="emit('confirm')">{{ okText || '确认' }}</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.cf-overlay {
  position: fixed;
  inset: 0;
  z-index: 80;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: var(--overlay-bg-soft);
}
.cf-card {
  width: min(320px, 94vw);
  padding: 20px 16px 16px;
  border-radius: 20px;
  text-align: center;
  background: var(--material);
  -webkit-backdrop-filter: var(--material-blur);
  backdrop-filter: var(--material-blur);
  box-shadow: var(--ui-shadow);
}
.cf-ic {
  display: inline-flex;
  width: 44px;
  height: 44px;
  margin-bottom: 12px;
  padding: 9px;
  border-radius: 50%;
  color: var(--danger);
  border: 1px solid var(--danger);
}
.cf-ic svg {
  width: 100%;
  height: 100%;
}
.cf-title {
  margin: 0 0 8px;
  font-size: 17px;
  font-weight: 600;
  color: var(--fg);
}
.cf-detail {
  margin: 0 0 20px;
  font-size: 13.5px;
  line-height: 1.6;
  color: var(--fg-dim);
}
.cf-btns {
  display: flex;
  gap: 10px;
}
.cf-cancel,
.cf-ok {
  flex: 1;
  min-height: 36px;
  padding: 5px 10px;
  border-radius: var(--button-radius);
  font-size: 14px;
  font-weight: 600;
  cursor: pointer;
}
.cf-cancel {
  border: 0;
  background: var(--chip-bg);
  color: var(--fg);
}
.cf-cancel:hover { background: var(--chip-hover); }
.cf-ok {
  border: none;
  background: var(--danger-fill);
  color: #fff;
}
.cf-ok:hover {
  filter: brightness(1.06);
}
@media (hover: none) { .cf-cancel, .cf-ok { min-height: 44px; } }
</style>
