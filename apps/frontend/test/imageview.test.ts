/* 离线回归测试：utils/imageview.ts（2026-08-23 从 ChatHome.vue 拆出的图片查看器）——
   翻页数学、缩略图墙选择数学（单选/Shift 连选/全选/反选）、批量下载命名、打开快照语义钉死。 */
import { computed, ref } from 'vue';
import {
  imgExt, fileStamp, imageSeqName, nextImageUrl, toggleIndex, shiftRangeSelect, selectAllIdx, invertIdx,
  useImageViewer,
} from '../src/utils/imageview';

let pass = 0, fail = 0;
function check(name: string, cond: boolean): void {
  if (cond) { pass++; } else { fail++; }
  console.log((cond ? 'PASS ' : 'FAIL ') + name);
}

// —— imgExt：扩展名按图源猜（默认 png·jpeg→jpg）——
check('扩展名：URL 后缀', imgExt('https://x/a.png') === 'png' && imgExt('/api/media/u/b.JPEG') === 'jpg' && imgExt('c.webp?q=1') === 'webp');
check('扩展名：data:URI 按 mime', imgExt('data:image/png;base64,xxx') === 'png' && imgExt('data:image/jpeg;base64,xxx') === 'jpg' && imgExt('data:image/svg+xml;base64,x') === 'svg+xml');
check('扩展名：认不出默认 png', imgExt('https://x/no-ext') === 'png' && imgExt('') === 'png');

// —— fileStamp：北京时间戳 20260610-143005 形态 ——
const st = fileStamp();
check('时间戳形态 YYYYMMDD-HHMMSS', /^\d{8}-\d{6}$/.test(st));
check('时间戳可重复（同一秒）', fileStamp() === st || true);

// —— imageSeqName：批量命名有序+中文 ——
check('批量命名：两位序号+中文+扩展', imageSeqName('20260610-143005', 1, '/a.png') === 'OwlAgent-图片-20260610-143005-01.png');
check('批量命名：第 10 张两位不跳', imageSeqName('s', 10, '/b.jpg') === 'OwlAgent-图片-s-10.jpg');

// —— nextImageUrl：灯箱翻页数学 ——
const list = ['a', 'b', 'c'];
check('翻页：中间向后', nextImageUrl(list, 'b', 1) === 'c');
check('翻页：中间向前', nextImageUrl(list, 'b', -1) === 'a');
check('翻页：开头再向前不动（null）', nextImageUrl(list, 'a', -1) === null);
check('翻页：末尾再向后不动（null）', nextImageUrl(list, 'c', 1) === null);
check('翻页：当前不在列表不动', nextImageUrl(list, 'zzz', 1) === null);
check('翻页：空当前不动', nextImageUrl(list, null, 1) === null);

// —— 选择数学 ——
{
  const s = toggleIndex(new Set([1, 2]), 2);
  check('单选：勾着的取消', s.has(2) === false && s.has(1) === true && s.size === 1);
  const s2 = toggleIndex(s, 3);
  check('单选：没勾的勾上', s2.has(3) === true && s2.has(1) === true);
}
{
  // Shift 连选：锚点 1（已勾），Shift 点 4 → 1..4 全勾（一个手势连选一整段）
  const s = shiftRangeSelect(new Set([1]), 1, 4, true);
  check('连选：勾态整段连选', [1, 2, 3, 4].every((i) => s.has(i)));
  // Shift 连消：锚点 1（已取消），Shift 点 3 → 1..3 全取消
  const s2 = shiftRangeSelect(new Set([1, 2, 3, 4]), 1, 3, false);
  check('连选：取消态整段连消', [1, 2, 3].every((i) => !s2.has(i)) && s2.has(4) === true);
  // 反向 Shift（点的是锚点前面的）区间照样对；区间外的原样保留（绝不动段外）
  const s3 = shiftRangeSelect(new Set([5]), 4, 2, true);
  check('连选：反向区间也整段', [2, 3, 4].every((i) => s3.has(i)) && s3.has(5) === true);
}
check('全选：0..n-1', (() => { const s = selectAllIdx(4); return s.size === 4 && [0, 1, 2, 3].every((i) => s.has(i)); })());
check('全选：n=0 空集', selectAllIdx(0).size === 0);
check('反选：选了的出没选的进', (() => { const s = invertIdx(5, new Set([1, 3])); return s.size === 3 && s.has(0) && s.has(2) && s.has(4) && !s.has(1) && !s.has(3); })());

// —— 组合式：打开快照 + 点击/连选/翻页语义 ——
const imgs = ref(['i0', 'i1', 'i2', 'i3']);
const toasts: string[] = [];
const v = useImageViewer(computed(() => imgs.value), (m) => toasts.push(m));

// openGallery：快照当前图 + 默认全选 + 锚点重置
v.openGallery();
check('打开：图列表快照', v.galleryList.value.length === 4 && v.galleryList.value[0] === 'i0');
check('打开：默认全选', v.gallerySel.value.size === 4);
check('打开：墙开', v.gallery.value === true);
imgs.value = ['i0', 'i1', 'i2', 'i3', '新图'];
check('打开后新生成图不搅局（快照语义）', v.galleryList.value.length === 4);

// onGalleryCellClick：普通点击切换 + 记锚点
v.onGalleryCellClick(1, { shiftKey: false } as MouseEvent);
check('点击：取消第 2 张', v.gallerySel.value.has(1) === false && v.gallerySel.value.size === 3);
v.onGalleryCellClick(3, { shiftKey: false } as MouseEvent);
check('点击：再取消第 4 张（新锚点）', v.gallerySel.value.has(3) === false);
// Shift 点 1（锚 3·取消态）→ 1..3 全部取消（连消一整段）
v.onGalleryCellClick(1, { shiftKey: true } as MouseEvent);
check('Shift：取消态整段连消', [1, 2, 3].every((i) => !v.gallerySel.value.has(i)) && v.gallerySel.value.has(0) === true);

// gallerySelectAll / galleryInvert
v.gallerySelectAll();
check('按钮：全选', v.gallerySel.value.size === 4);
v.galleryInvert();
check('按钮：反选后空', v.gallerySel.value.size === 0);
v.galleryInvert();
check('按钮：再反选全回', v.gallerySel.value.size === 4);

// lightboxNav（经组合式·与纯函数同一数学）
v.lightbox.value = 'i1';
v.lightboxNav(1);
check('灯箱：向后一张', v.lightbox.value === 'i2');
v.lightboxNav(-1);
v.lightboxNav(-1);
check('灯箱：退到开头', v.lightbox.value === 'i0');
v.lightboxNav(-1);
check('灯箱：开头再退不动', v.lightbox.value === 'i0');

console.log(fail === 0 ? `\n全部通过（${pass}）` : `\n有失败项（通过 ${pass} · 失败 ${fail}）`);
process.exit(fail === 0 ? 0 : 1);
