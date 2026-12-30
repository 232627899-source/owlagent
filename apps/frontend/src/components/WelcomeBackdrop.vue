<script setup lang="ts">
import { ref, watch } from 'vue';

defineProps<{ animate?: boolean }>();
const canvas = ref<HTMLCanvasElement | null>(null);

// 背景独立绘制，下载失败时不触发主应用的版本更新与整页重载。
watch(canvas, (el, _, onCleanup) => {
  if (!el?.transferControlToOffscreen || typeof Worker === 'undefined') return;
  let worker: Worker | undefined;
  const size = () => ({ w: el.clientWidth, h: el.clientHeight, dpr: window.devicePixelRatio || 1 });
  const observer = new ResizeObserver(() => worker?.postMessage(size()));
  function stop() {
    observer.disconnect();
    worker?.terminate();
    worker = undefined;
  }
  const frame = requestAnimationFrame(() => {
    try {
      worker = new Worker(new URL('../visual/flow.ts', import.meta.url), { type: 'module' });
      worker.onerror = stop;
      const surface = el.transferControlToOffscreen();
      worker.postMessage({ surface, ...size() }, [surface]);
      observer.observe(el);
    } catch {
      stop();
    }
  });
  onCleanup(() => {
    cancelAnimationFrame(frame);
    stop();
  });
}, { flush: 'post' });
</script>

<template>
  <div class="backdrop" aria-hidden="true">
    <canvas v-if="animate" ref="canvas"></canvas>
  </div>
</template>

<style scoped>
.backdrop {
  position: absolute;
  inset: 0;
  overflow: hidden;
  pointer-events: none;
  background: var(--page-bg);
}
.backdrop::before {
  content: '';
  position: absolute;
  inset: auto 0 0;
  height: min(60vw, 100%);
  background: url('/owl-circuit.webp') center bottom / 100% 100% no-repeat;
  opacity: .16;
  filter: grayscale(1);
  mix-blend-mode: multiply;
  mask-image: linear-gradient(transparent 62%, black 100%);
}
:root[data-theme='dark'] .backdrop::before {
  filter: invert(1) grayscale(1);
  mix-blend-mode: screen;
  opacity: .16;
}
canvas {
  position: absolute;
  width: 100%;
  height: min(32vw, 33%);
  bottom: 0;
  opacity: .39;
}
</style>
