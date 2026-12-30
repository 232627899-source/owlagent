// 首屏的静态图最大为120px。常规显示器用同一母版生成的288px图，避免重复绘制矢量渐变。
// 超过2.4倍像素密度时使用矢量图，窗口跨屏或缩放时由浏览器重新选择。
export const owlLogo = '/owlagent-logo.png?v=20261220i';
export const owlLogoSrcset = owlLogo + ' 2.4x, /owlagent-logo.svg?v=20261220i-svg 3x';
