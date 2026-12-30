// 量「眼睛看到的」颜色：字（或图标）和它背后底色的对比度。工具件，不是测试。
//   半透明的底色一层层叠出来再算，字本身的透明度也算进去；换哪种写法（调透明度 / 换浅色）都按结果判。
//   正文要看得清，对比度至少 4.5。
/** @returns {Promise<{contrast:number,bgAlpha:number,borderAlpha:number,bgImage:string}>} bgAlpha / borderAlpha 是元素自己那一层，0～255 */
export function seenContrast(locator) {
  return locator.evaluate((el) => {
    const paint = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    const rgba = (css) => {
      paint.clearRect(0, 0, 1, 1);
      paint.fillStyle = css;
      paint.fillRect(0, 0, 1, 1);
      return [...paint.getImageData(0, 0, 1, 1).data];
    };
    const over = (top, alpha, under) => top.slice(0, 3).map((v, i) => v * alpha + under[i] * (1 - alpha));
    const lum = (c) => c
      .map((v) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; })
      .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
    const layers = []; // 从里到外收齐各层底色，再从最外层往里叠
    for (let node = el; node; node = node.parentElement) layers.push(rgba(getComputedStyle(node).backgroundColor));
    const back = layers.reverse().reduce((under, c) => over(c, c[3] / 255, under), [255, 255, 255]);
    const cs = getComputedStyle(el);
    const ink = rgba(cs.color);
    const [hi, lo] = [lum(over(ink, (ink[3] / 255) * Number(cs.opacity), back)), lum(back)].sort((a, b) => b - a);
    return {
      contrast: (hi + 0.05) / (lo + 0.05),
      bgAlpha: rgba(cs.backgroundColor)[3],
      // 写了 border: 0 的，浏览器仍会报一个颜色（等于字色）；没有线就是看不见，按 0 算
      borderAlpha: parseFloat(cs.borderTopWidth) > 0 ? rgba(cs.borderTopColor)[3] : 0,
      bgImage: cs.backgroundImage,
    };
  });
}
