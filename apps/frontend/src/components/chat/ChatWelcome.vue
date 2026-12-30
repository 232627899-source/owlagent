<script setup lang="ts">
import { ICONS } from '../../utils/icons';
import { computed, inject } from 'vue';
import { useI18n } from 'vue-i18n';
import { hotkeyParts } from '../../utils/platform';
import { CHAT_THREAD_CTX } from './ctx';
import ModelSetupCard from '../ModelSetupCard.vue';
import OwlOrbit from './OwlOrbit.vue';
import RobotOwl from './RobotOwl.vue';

defineProps<{ compact?: boolean; animate?: boolean }>();
const { hasModel, isTouchDevice, reduceMotionActive, showModels, showSettings, useExample } = inject(CHAT_THREAD_CTX)!;
const { t } = useI18n();
const shortcut = hotkeyParts('Mod+K').join(' ');
const starters = [
  { key: 'organize', path: 'M7 3h8l4 4v12a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Zm7 0v5h5M9 12h6m-6 4h4' },
  { key: 'present', path: 'M3 4h18M5 4v12h14V4M8 12l3-3 2 2 3-3m-4 8v3m-3 2 3-2 3 2' },
  { key: 'analyze', path: 'M4 4v16h16M9 15v-4m5 4V5m5 10V8' },
  { key: 'review', path: 'm7 7-5 5 5 5m10-10 5 5-5 5m-3-13-4 16' },
] as const;
const greeting = computed(() => {
  const h = new Date().getHours();
  if (h < 5) return t('home.greet.night');
  if (h < 11) return t('home.greet.morning');
  if (h < 13) return t('home.greet.noon');
  if (h < 18) return t('home.greet.afternoon');
  return t('home.greet.evening');
});

</script>

<template>
  <div class="welcome" :class="{ compact, still: reduceMotionActive }">
    <div class="mascot" aria-hidden="true">
      <OwlOrbit v-if="animate" />
      <RobotOwl class="welcome-logo" :animate="animate" />
    </div>
    <h1>{{ greeting }}</h1>
    <ModelSetupCard v-if="!hasModel" class="welcome-setup" @configure="showModels = true" />
    <slot />
    <div class="starters">
      <button v-for="item in starters" :key="item.key" class="starter" :class="item.key" type="button"
              :aria-label="t('home.actions.' + item.key)" :title="t('home.hints.' + item.key)" @click="useExample(t('home.examples.' + item.key))">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true"
             stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round">
          <path :d="item.path" />
        </svg>
        <span>{{ t('home.actions.' + item.key) }}</span>
      </button>
    </div>
    <div class="welcome-tools">
      <button class="commands" type="button" @click="showSettings = true">
        <span class="command-icon" aria-hidden="true" v-html="ICONS.gear"></span>
        {{ t('home.commands') }} <kbd v-if="!isTouchDevice">{{ shortcut }}</kbd>
      </button>
      <slot name="tools" />
    </div>
  </div>
</template>

<style scoped>
.welcome {
  width: min(100%, 760px);
  display: flex;
  flex-direction: column;
  align-items: center;
  flex-shrink: 0;
  color: var(--fg);
  text-align: center;
}
.mascot {
  position: relative;
  width: 172px;
  height: 120px;
  margin-bottom: 19px;
}
.welcome h1 {
  margin: 0 0 clamp(24px, 3.5vh, 38px);
  font-size: clamp(24px, 2.6vw, 34px);
  font-weight: 600;
  line-height: 1.38;
  text-wrap: balance;
}
.welcome-setup { margin-bottom: 18px; max-width: 100%; }
.starters {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  width: 100%;
  gap: 12px;
  margin-top: 20px;
}
.welcome.compact { max-width: 700px; }
.compact .starters { margin-top: 0; }
.starter, .commands {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  border: 0;
  font-size: var(--font-control);
  font-weight: 500;
  cursor: pointer;
}
.starter {
  min-height: 50px;
  padding: 8px 6px;
  border-radius: var(--ui-radius);
  color: var(--fg);
  background: var(--tile-bg);
}
.starter svg { color: var(--action-ink); flex: none; }
@media (hover: hover) {
  .starter:hover { background: color-mix(in srgb, var(--fg) 6%, var(--tile-bg)); }
}
.welcome-tools {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  margin-top: 22px;
  gap: 6px;
  color: var(--fg-dim);
}
/* 与同一排的「操作电脑」「浏览器」（SideDock）字重、图标、间距一致。 */
.commands {
  gap: 6px;
  font-weight: inherit;
  background: transparent;
  color: inherit;
  min-height: 36px;
  padding: 0 13px;
  border-radius: var(--button-radius);
}
.command-icon { display: inline-flex; } .command-icon :deep(svg) { width: 18px; height: 18px; }
.commands:hover { color: var(--fg); background: var(--chip-bg); }
.commands kbd {
  padding: 1px 6px;
  font: 500 12px/1.5 var(--ui-font);
  border-radius: 6px;
  background: var(--chip-bg);
}
@media (hover: none) { .commands { min-height: 42px; } }
@media (max-width: 700px) {
  .starters { grid-template-columns: repeat(2,minmax(0,1fr)); gap: 9px; margin-top: 14px; }
  .starter { min-height: 46px; gap: 6px; }
  .commands { padding: 0 7px; gap: 5px; font-size: var(--font-caption); }
  .commands kbd { display: none; }
  .welcome-tools { margin-top: 14px; gap: 0; }
}
@media (max-width: 700px), (max-height: 650px) {
  .mascot { width: 124px; height: 92px; margin-bottom: 12px; }
}
@media (max-width: 360px) {
  .welcome h1 { font-size: 22px; }
  .starter { gap: 4px; font-size: var(--font-caption); }
  .starter svg { width: 16px; }
}
@media (max-height: 420px) {
  .mascot { width: 90px; height: 62px; margin-bottom: 6px; }
  .welcome h1 { font-size: 20px; margin-bottom: 12px; }
}
@media (prefers-reduced-motion: no-preference) {
  .welcome:not(.still) .mascot { animation: settle .42s ease-out; }
}
@keyframes settle {
  from { opacity: .85; transform: translateY(-6px); }
}
</style>
