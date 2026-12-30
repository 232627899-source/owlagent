<script setup lang="ts">
/**
 * 「三维动画」页签的效果示例：标志和署名在资料上实际出现的位置与大小。
 * 尺寸照随包程序的排版来（单位换成了示例里的坐标）：
 *   图纸标题栏 180 × 36 mm：左边一格 62 宽放标志（最宽 52、最高 14.5，底边离栏底 18）和公司名，右边是名称 / 型号 / 单位 / 比例 / 日期，最下一行是版权说明；
 *   参数表页眉：标志最宽 46、最高 13 mm，右边是型号，下面一条红线；
 *   展示片片尾（1920 × 1080）：标志最宽 860、最高 250 像素，居中；片中在左上角；
 *   方案 PPT 封面（33.87 × 19.05 cm）：标志放在左上角 5.61 × 1.24 cm 的框里。
 * 传进来的值变了，画面立刻跟着变；这里不存任何东西。
 */
const props = defineProps<{ logo: string; company: string; notice: string; author: string }>();

const today = (() => {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
})();

/** 一行字放不下就按比例缩小（中文按一个字宽、其余按半个多一点估）——和程序「放不下就调小字号」的做法一致。 */
function fit(text: string, size: number, room: number): number {
  let width = 0;
  for (const ch of text) width += (ch.codePointAt(0) ?? 0) > 0x2e7f ? size : size * 0.56;
  return width > room ? Math.max(1.2, (size * room) / width) : size;
}
</script>

<template>
  <div class="fx" data-testid="animation-fx">
    <figure class="fx-main">
      <svg viewBox="-1 -1 182 38" role="img" aria-label="图纸标题栏示例" data-testid="animation-fx-titleblock">
        <rect x="0" y="0" width="180" height="36" fill="#fff" stroke="#111" stroke-width="0.7" />
        <path d="M0 28H180M62 0V28M62 9.333H180M62 18.667H180M78 0V28M128 9.333V28M144 9.333V28" fill="none" stroke="#111" stroke-width="0.25" />
        <image v-if="props.logo" :href="props.logo" x="5" y="3.5" width="52" height="14.5" preserveAspectRatio="xMidYMax meet" data-testid="animation-fx-logo" />
        <text v-else x="31" y="11" class="t ph" font-size="3">（标志）</text>
        <text x="31" y="22.8" class="t" :font-size="fit(props.company, 3.2, 60)" data-testid="animation-fx-company">{{ props.company }}</text>
        <text x="70" y="4.67" class="t" font-size="3.5">名称</text>
        <text x="129" y="4.67" class="t" font-size="5">示例型号外形图</text>
        <text x="70" y="14" class="t" font-size="3.5">型号</text>
        <text x="103" y="14" class="t" font-size="4">DEMO-0000</text>
        <text x="136" y="14" class="t" font-size="3.5">单位</text>
        <text x="162" y="14" class="t" font-size="3.5">mm</text>
        <text x="70" y="23.33" class="t" font-size="3.5">比例</text>
        <text x="103" y="23.33" class="t" font-size="3.5">1:15</text>
        <text x="136" y="23.33" class="t" font-size="3.5">日期</text>
        <text x="162" y="23.33" class="t" font-size="3.5">{{ today }}</text>
        <text x="90" y="32" class="t" :font-size="fit(props.notice, 2.5, 174)" data-testid="animation-fx-notice">{{ props.notice }}</text>
      </svg>
      <figcaption>图纸标题栏<template v-if="props.author">　·　PDF 文档属性里的作者：{{ props.author }}</template></figcaption>
    </figure>
    <div class="fx-row">
      <figure>
        <svg viewBox="0 0 160 90" role="img" aria-label="参数表页眉示例">
          <rect width="160" height="90" fill="#fff" />
          <image v-if="props.logo" :href="props.logo" x="8" y="5" width="46" height="13" preserveAspectRatio="xMinYMax meet" />
          <text x="152" y="16" text-anchor="end" font-size="4.2" fill="#6b7280">DEMO-0000　产品参数表</text>
          <line x1="8" y1="20" x2="152" y2="20" stroke="#e72420" stroke-width="0.9" />
          <text x="8" y="34" font-size="9" font-weight="700" fill="#1f2328">示例型号</text>
          <text x="8" y="44.5" font-size="6" font-weight="700" fill="#e72420">DEMO-0000</text>
          <rect x="8" y="52" width="68" height="30" rx="2" fill="#eef0f3" /><rect x="84" y="52" width="68" height="30" rx="2" fill="#eef0f3" />
        </svg>
        <figcaption>参数表页眉</figcaption>
      </figure>
      <figure>
        <svg viewBox="0 0 160 90" role="img" aria-label="展示片片尾示例">
          <rect width="160" height="90" fill="#f1f3f5" />
          <image v-if="props.logo" :href="props.logo" x="44.2" y="28.8" width="71.6" height="20.8" preserveAspectRatio="xMidYMid meet" />
          <text x="80" y="55.5" text-anchor="middle" font-size="3.6" fill="#3c424a">DEMO-0000 示例型号</text>
        </svg>
        <figcaption>展示片片尾（片中在左上角）</figcaption>
      </figure>
      <figure>
        <svg viewBox="0 0 160 90" role="img" aria-label="方案 PPT 封面示例">
          <rect width="160" height="90" fill="#f7f9fc" />
          <circle cx="118" cy="50" r="34" fill="#dbe8f7" opacity="0.75" />
          <image v-if="props.logo" :href="props.logo" x="9" y="6.6" width="26.5" height="5.9" preserveAspectRatio="xMinYMid meet" />
          <rect x="9" y="25" width="1.2" height="1.2" fill="#e72420" />
          <text x="12" y="26.3" font-size="2.6" fill="#2f6fd0">SOLUTION</text>
          <text x="9" y="37" font-size="7.2" fill="#1b2430">DEMO-0000</text>
          <text x="9" y="46.5" font-size="7.2" fill="#1b2430">示例型号解决方案</text>
          <text x="9" y="82" :font-size="fit(props.company, 2.4, 96)" fill="#9aa3ad">{{ props.company }}</text>
        </svg>
        <figcaption>方案 PPT 封面</figcaption>
      </figure>
    </div>
  </div>
</template>

<style scoped>
.fx { display: flex; flex-direction: column; gap: 12px; }
figure { margin: 0; min-width: 0; }
svg { display: block; width: 100%; height: auto; border-radius: 6px; box-shadow: 0 0 0 1px var(--line-soft); }
.fx-main svg { background: #fff; }
.fx-row { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
figcaption { margin-top: 6px; color: var(--fg-dim); font-size: 12px; line-height: 1.5; text-align: center; }
/* 示例里的字印在白纸上，颜色固定。 */
.t { text-anchor: middle; dominant-baseline: central; fill: #111; }
.ph { fill: #9aa3ad; }
text { font-family: inherit; }
@media (max-width: 520px) { .fx-row { grid-template-columns: 1fr; } }
</style>
