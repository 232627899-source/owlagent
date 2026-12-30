/* 离线回归测试：utils/studioformat.ts（2026-08-23 从 StudioEditor.vue 拆出的时间/尺寸格式化族）——
   时间刻度（h:mm:ss 长片口径·用户 2026-07-20）/时长徽标/文件大小/相对时间/定格秒数钉死。 */
import { fmtWhen, fmtTime, fmtTimeMs, fmtBytes, fmtDur, fmtHold, clampAspectPart, extFromBlob, opDlName, autocutReportNote } from '../src/utils/studioformat';

let pass = 0, fail = 0;
function check(name: string, cond: boolean): void {
  if (cond) { pass++; } else { fail++; }
  console.log((cond ? 'PASS ' : 'FAIL ') + name);
}

// fmtTime：不足 1 小时 m:ss，满 1 小时 h:mm:ss
check('刻度：m:ss', fmtTime(0) === '0:00' && fmtTime(65) === '1:05' && fmtTime(3599) === '59:59');
check('刻度：满小时 h:mm:ss', fmtTime(3600) === '1:00:00' && fmtTime(3661) === '1:01:01');
check('刻度：负/空安全', fmtTime(-5) === '0:00' && fmtTime(NaN) === '0:00');

// fmtTimeMs：一位小数 m:ss.s
check('精确：m:ss.s', fmtTimeMs(65.25) === '1:05.3' && fmtTimeMs(0) === '0:00.0');
check('精确：小数位补齐', fmtTimeMs(9.05) === '0:09.1' || fmtTimeMs(9.05) === '0:09.0');

// fmtBytes：KB/MB/GB 三档 + 0 空串
check('大小：0 空串', fmtBytes(0) === '' && fmtBytes(-1) === '');
check('大小：KB 档', fmtBytes(500) === '1 KB' && fmtBytes(2048) === '2 KB');
check('大小：MB 一位小数', fmtBytes(1.5 * 1024 * 1024) === '1.5 MB');
check('大小：GB 两位小数', fmtBytes(2 * 1024 * 1024 * 1024) === '2.00 GB');

// fmtDur：不足 1 分钟给秒，满分钟 m:ss
check('徽标：秒档', fmtDur(5) === '5.0秒' && fmtDur(59.9) === '59.9秒');
check('徽标：分钟档', fmtDur(60) === '1:00' && fmtDur(65.4) === '1:05');

// fmtHold：整数无小数点、否则一位
check('定格：整数原样', fmtHold(3) === '3');
check('定格：小数一位', fmtHold(2.5) === '2.5');

// fmtWhen：相对时间阶梯
check('相对：刚刚', fmtWhen(Date.now() - 10000) === '刚刚');
check('相对：分钟/小时/天', fmtWhen(Date.now() - 5 * 60000) === '5 分钟前' && fmtWhen(Date.now() - 3 * 3600000) === '3 小时前' && fmtWhen(Date.now() - 2 * 86400000) === '2 天前');
check('相对：满 30 天给日期', /^\d{4}-\d{2}-\d{2}$/.test(fmtWhen(Date.now() - 40 * 86400000)));
check('相对：0/负安全', fmtWhen(0) === '');

// ── 2026-08-24 第二批（clampAspectPart / extFromBlob / opDlName / autocutReportNote·StudioEditor 随迁纯函数）──
check('宽高比夹取：正常原样', clampAspectPart(16) === 16 && clampAspectPart('9') === 9);
check('宽高比夹取：空/0/负/NaN 回 1', clampAspectPart('') === 1 && clampAspectPart(0) === 1 && clampAspectPart(-3) === 1 && clampAspectPart('abc') === 1);
check('宽高比夹取：小数去尾·超大夹 999', clampAspectPart(16.9) === 16 && clampAspectPart(10000) === 999);
check('blob 扩展名：codecs 尾巴剥掉', extFromBlob(new Blob([], { type: 'video/webm;codecs=vp9' })) === 'webm');
check('blob 扩展名：mp4 照认', extFromBlob(new Blob([], { type: 'video/mp4' })) === 'mp4');
check('blob 扩展名：空类型/超 8 位子类型/含横线子类型一律退 webm', extFromBlob(new Blob([])) === 'webm' && extFromBlob(new Blob([], { type: 'video/quicktime' })) === 'webm' && extFromBlob(new Blob([], { type: 'application/octet-stream' })) === 'webm');
check('blob 扩展名：怪子类型（含非字母数字）退 webm', extFromBlob(new Blob([], { type: 'video/x-ms-wmv-hd' })) === 'webm');
check('下载名：品牌前缀+类型+时间戳+扩展名', /^屏幕录制-MP4-\d{8}-\d{6}\.mp4$/.test(opDlName('MP4', 'mp4')));
check('剪辑报告：缺参/零剪回空串（绝不编）', autocutReportNote(undefined) === '' && autocutReportNote({ cut_count: 0, removed_s: 0 } as never) === '');
const rep = { cut_count: 3, removed_s: 12.34, duration_s: 100, final_s: 87.66 } as never;
check('剪辑报告：几处+共几秒+从长缩到短', autocutReportNote(rep).includes('3 处停顿') && autocutReportNote(rep).includes('12.3 秒'));
check('剪辑报告：超 60 秒说「N 分 N 秒」', autocutReportNote({ cut_count: 1, removed_s: 5, duration_s: 130, final_s: 125 } as never).includes('2 分 10 秒'));

console.log(fail === 0 ? `\n全部通过（${pass}）` : `\n有失败项（通过 ${pass} · 失败 ${fail}）`);
process.exit(fail === 0 ? 0 : 1);
