<template>
  <span class="in-use-badge">
    <svg aria-hidden="true" viewBox="0 0 16 16" fill="none">
      <path d="m2.5 8.1 3.6 3.6 7.4-7.4" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
    在用模型
  </span>
</template>

<style scoped>
.in-use-badge {
  display:inline-flex; align-items:center; gap:4px; flex:none; white-space:nowrap;
  background:var(--ok); color:var(--dialog-surface); border-radius:999px; padding:2px 8px;
  font-size:var(--font-caption); font-weight:550; line-height:1.35;
}
.in-use-badge svg { width:.95em; height:.95em; }
</style>
