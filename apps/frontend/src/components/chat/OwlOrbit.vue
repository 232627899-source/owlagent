<template>
  <svg class="owl-orbit" viewBox="-87 -14 174 28" fill="none" aria-hidden="true" focusable="false">
    <!-- Blender projection -->
    <ellipse class="rim" rx="66.00" ry="9.21" />
    <g transform="scale(1 0.13953)">
      <path class="arcs" d="M65.75 -5.75A66 66 0 0 0 54.06 -37.86M51.29 -41.54A66 66 0 0 0 48.27 -45.01M-30.99 -58.27A66 66 0 0 0 -65.00 -11.46M-58.27 30.99A66 66 0 0 0 -40.63 52.01M-21.49 62.40A66 66 0 0 0 10.32 65.19M14.85 64.31A66 66 0 0 0 21.49 62.40" />
      <path class="arcs inner" d="M43.94 29.64A53 53 0 0 0 36.15 -38.76M-16.38 -50.41A53 53 0 0 0 -29.64 -43.94M-34.07 -40.60A53 53 0 0 0 -51.43 12.82M-24.88 46.80A53 53 0 0 0 23.23 47.64" />
    </g>
    <!-- End projection -->
    <g class="beacon">
      <circle r="4" fill="currentColor" opacity=".15" />
      <circle r="1.7" fill="currentColor" />
      <circle r=".82" fill="#ecffff" />
    </g>
  </svg>
</template>

<style scoped>
.owl-orbit {
  position: absolute;
  pointer-events: none;
  left: 0;
  bottom: -10.5%;
  width: 100%;
  height: auto;
  color: var(--accent);
}
.rim,
.arcs {
  vector-effect: non-scaling-stroke;
  stroke: var(--accent);
}
.rim { stroke-width: .85; opacity: .34; }
.arcs {
  stroke-linecap: round;
  stroke-width: 1.35;
  opacity: .76;
  transform-origin: 0 0;
  transform-box: view-box;
  animation: revolve 12s linear infinite;
}
.inner {
  stroke: currentColor;
  stroke-width: 1.1;
  animation: revolve 17s linear infinite reverse;
}
.beacon { animation: glide 12s linear infinite; }
@keyframes revolve { to { transform: rotate(-360deg); } }
/* Blender motion */
@keyframes glide {
  0% { transform: translate(66.00px, -0.00px); }
  2.5% { transform: translate(65.19px, -1.50px); }
  5% { transform: translate(62.77px, -3.05px); }
  7.5% { transform: translate(58.81px, -4.61px); }
  10% { transform: translate(53.40px, -6.11px); }
  12.5% { transform: translate(46.67px, -7.50px); }
  15% { transform: translate(38.79px, -8.73px); }
  17.5% { transform: translate(29.96px, -9.76px); }
  20% { transform: translate(20.40px, -10.53px); }
  22.5% { transform: translate(10.32px, -11.02px); }
  25% { transform: translate(-0.00px, -11.19px); }
  27.5% { transform: translate(-10.32px, -11.02px); }
  30% { transform: translate(-20.40px, -10.53px); }
  32.5% { transform: translate(-29.96px, -9.76px); }
  35% { transform: translate(-38.79px, -8.73px); }
  37.5% { transform: translate(-46.67px, -7.50px); }
  40% { transform: translate(-53.40px, -6.11px); }
  42.5% { transform: translate(-58.81px, -4.61px); }
  45% { transform: translate(-62.77px, -3.05px); }
  47.5% { transform: translate(-65.19px, -1.50px); }
  50% { transform: translate(-66.00px, -0.00px); }
  52.5% { transform: translate(-65.19px, 1.43px); }
  55% { transform: translate(-62.77px, 2.82px); }
  57.5% { transform: translate(-58.81px, 4.13px); }
  60% { transform: translate(-53.40px, 5.33px); }
  62.5% { transform: translate(-46.67px, 6.39px); }
  65% { transform: translate(-38.79px, 7.29px); }
  67.5% { transform: translate(-29.96px, 8.01px); }
  70% { transform: translate(-20.40px, 8.54px); }
  72.5% { transform: translate(-10.32px, 8.86px); }
  75% { transform: translate(0.00px, 8.96px); }
  77.5% { transform: translate(10.32px, 8.86px); }
  80% { transform: translate(20.40px, 8.54px); }
  82.5% { transform: translate(29.96px, 8.01px); }
  85% { transform: translate(38.79px, 7.29px); }
  87.5% { transform: translate(46.67px, 6.39px); }
  90% { transform: translate(53.40px, 5.33px); }
  92.5% { transform: translate(58.81px, 4.13px); }
  95% { transform: translate(62.77px, 2.82px); }
  97.5% { transform: translate(65.19px, 1.43px); }
  100% { transform: translate(66.00px, -0.00px); }
}
/* End motion */
</style>
