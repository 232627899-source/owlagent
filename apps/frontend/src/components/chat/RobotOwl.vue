<script setup lang="ts">
import { ref, watch } from 'vue';
import { owlLogo, owlLogoSrcset } from './owlLogo';

const props = defineProps<{ animate?: boolean; small?: boolean }>();
const canvas = ref<HTMLCanvasElement>();
const ready = ref(false);
// Higher pixel density improves the glasses and wing contours without increasing the default GPU budget.
const dense = typeof window !== 'undefined' && window.devicePixelRatio >= 1.5;
const side = props.small ? (dense ? 168 : 120) : (dense ? 360 : 240);

// Reopening a panel should resume the idle pose, not repeat the welcome wave.
let greeted = false;
watch(canvas, (el, _, cleanup) => {
  ready.value = false;
  if (!el) return;
  const controller = new AbortController();
  const { signal } = controller;
  let stop: (() => void) | undefined;
  let gl: WebGL2RenderingContext | null = null;
  function dispose() {
    if (signal.aborted) return;
    controller.abort();
    cancelAnimationFrame(frame);
    ready.value = false;
    stop?.();
    if (gl && !gl.isContextLost()) gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
  const frame = requestAnimationFrame(async () => {
    try {
      // Keep the SVG visible and skip the mesh, texture and renderer on unsupported devices.
      gl = el.getContext('webgl2', { alpha: true, antialias: false, powerPreference: 'low-power' });
      if (!gl) return;
      el.addEventListener('webglcontextlost', dispose, { signal });
      const { loadOwl, mountOwl } = await import('../../visual/owl');
      if (signal.aborted) return;
      const data = await loadOwl(signal);
      if (signal.aborted || gl.isContextLost()) return;
      stop = mountOwl(el, gl, data, !greeted);
      ready.value = true;
      greeted = true;
    } catch { dispose(); }
  });
  cleanup(dispose);
}, { flush: 'post' });
</script>

<template>
  <span class="robot-owl" :class="{ awake: animate, ready, small }" aria-hidden="true">
    <img :srcset="owlLogoSrcset" :src="owlLogo" alt="" />
    <canvas v-if="animate" ref="canvas" :width="small ? side : Math.round(side * 1.4)" :height="side" />
  </span>
</template>

<style scoped>
.robot-owl { display: inline-block; position: relative; z-index: 1; height: 100%; aspect-ratio: 1; pointer-events: none; }
img, canvas { width: 100%; height: 100%; display: block; }
canvas { position: absolute; inset: 0; opacity: 0; }
.robot-owl:not(.small) canvas { width: 140%; left: -20%; }
.ready canvas { opacity: 1; }
.ready img { opacity: 0; }
@media (prefers-reduced-motion: no-preference) {
  .ready img, .ready canvas { transition: opacity 140ms ease-out; }
}
</style>
