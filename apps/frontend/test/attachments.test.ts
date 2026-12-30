/* 离线回归测试：utils/attachments.ts（2026-08-23 从 ChatHome.vue 拆出的附件管线组合式）——
   「各类文件都能带走」的分类规则钉死：文本智能解码/截断保护、office 带原始字节、原始文件卡体积绝不静默丢、
   音视频走上传流水线、移除即中止、拖拽/粘贴入口。 */
import { ref } from 'vue';
import {
  TEXT_EXT, MAX_TEXT, MAX_FILE_MB, MAX_FILE_BYTES, FileTooLargeError,
  fmtMB, capText, isOfficeImgDoc, isAudioVideo, fmtClock,
  useAttachmentPipeline, useComposerFileDrop, useSessionAttachments, type Attachment,
} from '../src/utils/attachments';

let pass = 0, fail = 0;
function check(name: string, cond: boolean): void {
  if (cond) { pass++; } else { fail++; }
  console.log((cond ? 'PASS ' : 'FAIL ') + name);
}

// —— 纯函数 ——
check('文本截断：短文原样', capText('你好') === '你好');
check('文本截断：空串安全', capText('') === '');
const longText = 'a'.repeat(MAX_TEXT + 10);
check('文本截断：超 200 万字截断并标注', capText(longText).length === MAX_TEXT + '\n…（内容过长已截断）'.length && capText(longText).endsWith('…（内容过长已截断）'));
check('文本截断：恰好等于上限不截', capText('b'.repeat(MAX_TEXT)).length === MAX_TEXT);
check('体积格式化 fmtMB', fmtMB(1.5 * 1024 * 1024) === '1.5MB');
check('上限常量：60MB 字节数', MAX_FILE_MB === 60 && MAX_FILE_BYTES === 60 * 1024 * 1024);
check('office 图文档：docx/pptx/xlsx', isOfficeImgDoc('a.DOCX') && isOfficeImgDoc('b.pptx') && isOfficeImgDoc('c.xlsx'));
check('office 图文档：老二进制/文本不算', !isOfficeImgDoc('a.doc') && !isOfficeImgDoc('a.xls') && !isOfficeImgDoc('a.txt') && !isOfficeImgDoc(undefined));
check('音视频识别：mime', isAudioVideo('audio/mpeg', 'x.txt') && isAudioVideo('video/mp4', 'x.txt'));
check('音视频识别：扩展名', isAudioVideo('', 'a.mp4') && isAudioVideo('', 'b.flac') && isAudioVideo('', 'c.wma'));
check('音视频识别：文本不算', !isAudioVideo('text/plain', 'a.txt') && !isAudioVideo('', 'b.docx'));
check('时长格式化：常规/边界', fmtClock() === '0:00' && fmtClock(0) === '0:00' && fmtClock(-5) === '0:00' && fmtClock(65) === '1:05' && fmtClock(3725) === '62:05');
check('文本扩展名表：常用在/文档不在', TEXT_EXT.has('md') && TEXT_EXT.has('csv') && TEXT_EXT.has('vue') && !TEXT_EXT.has('docx'));
const fe = new FileTooLargeError('大文件.bin', 999);
check('超大文件异常：类型与字段', fe instanceof Error && fe.name === 'FileTooLargeError' && fe.fileName === '大文件.bin' && fe.bytes === 999);

// —— 组合式：classify / addFiles / removeAttachment / abortAll ——
const attachments = ref<Attachment[]>([]);
const mediaCaps = ref({ pipeline: false, packagePresent: false, asrUp: false, canTranscribe: false });
const toasts: string[] = [];
const showToast = (m: string) => toasts.push(m);
const { mediaAborters, classify, addFiles, removeAttachment, retryAttachment, pauseAttachments, abortAllMediaUploads } =
  useAttachmentPipeline(attachments, mediaCaps, showToast);

let user = 'a';
const notes: string[] = [];
const localFiles = useSessionAttachments(() => user, text => notes.push(text));
const images: Attachment[] = [{ name: '草图.png', kind: 'image', mime: 'image/png', dataUrl: 'data:image/png;base64,Zm9v' }];
localFiles.keep('a', { input: '旧文' }, images);
check('其他会话拿不到该图', !localFiles.take('b', { input: '旧文' }));
check('另一标签页修改过的草稿不拼旧图', !localFiles.take('a', { input: '新文' }));
check('临时附件未恢复时提示核对', notes.length === 1 && notes.shift()!.includes('重新添加'));
localFiles.keep('a', { input: ' \n　', atts: [] }, images);
check('只含空白和图片的草稿不落库，回到原对话仍能取回图片', localFiles.take('a', {}) === images);
localFiles.keep('', { input: '\t' }, images);
check('新对话在另一页有正文时不恢复旧图', !localFiles.take('', { input: '另一页的正文' }) && notes.shift()!.includes('重新添加'));
const savedText = { name: '便笺', mime: 'text/plain', kind: 'text', text: '正文' };
localFiles.keep('a', { input: ' ', atts: [savedText] }, images);
savedText.text = '改写';
check('字段顺序与外部对象的变化不改变快照', localFiles.take('a', { input: ' ', atts: [{ text: '正文', kind: 'text', mime: 'text/plain', name: '便笺' }] }) === images);
localFiles.keep('a', { input: ' ', atts: [savedText] }, images);
check('还有持久化附件时不能忽略正文变化', !localFiles.take('a', { input: '', atts: [savedText] }) && notes.shift()!.includes('重新添加'));
localFiles.keep('a', { input: '同文', atts: [] }, images);
check('取回保留同一对象且不会残留第二份', localFiles.take('a', { input: '同文' }) === images && !localFiles.take('a', { input: '同文' }));
localFiles.keep('', {}, images);
user = 'b';
check('切换账号时清空本页临时附件', !localFiles.take('', {}) && !localFiles.entries.size);
user = 'a';
for (let i = 0; i <= 50; i++) localFiles.keep(String(i), {}, images);
check('临时附件有界并提示释放', notes.length === 1 && !localFiles.take('0', {}) && localFiles.take('50', {}) === images);

// classify：文本分支（Node 真读 arrayBuffer → 智能解码）
(async () => {
  const txt = new File(['你好，世界'], '笔记.txt', { type: 'text/plain' });
  const a1 = await classify(txt);
  check('分类：txt→text 且内容原样', a1.kind === 'text' && a1.text === '你好，世界');

  const md = new File(['# 标题'], '说明.md', { type: '' });
  const a2 = await classify(md);
  check('分类：mime 缺失按扩展名→text 且补 mime', a2.kind === 'text' && a2.mime === 'text/plain' && a2.text === '# 标题');

  // classify：超大原始文件明确抛错（size 用属性覆盖模拟、绝不真造 60MB）
  const big = new File([new Uint8Array(8)], '视频素材.mp4', { type: 'video/mp4' });
  Object.defineProperty(big, 'size', { value: MAX_FILE_BYTES + 1 });
  let threw = false;
  try { await classify(big); } catch (e) { threw = e instanceof FileTooLargeError; }
  check('分类：超 60MB 原始文件抛 FileTooLargeError', threw);

  // addFiles：文本文件入列；超大文件不入列且人话提示（绝不静默丢）
  toasts.length = 0;
  await addFiles([new File(['内容A'], 'a.txt', { type: 'text/plain' }), big]);
  check('添加：正常文件入列', attachments.value.length === 1 && attachments.value[0].name === 'a.txt');
  check('添加：超大文件不入列', attachments.value.length === 1);
  check('添加：超大文件给出口的提示', toasts.length === 1 && toasts[0].includes('视频素材.mp4') && toasts[0].includes('超过单次上传上限') && toasts[0].includes('拆分'));
  await addFiles(null);
  check('添加：空入参不炸', attachments.value.length === 1);

  // addFiles·并发分类（2026-08-25 并发化）：混合多份入列严格按原选择顺序（乱序完成也不乱）
  const before = attachments.value.length;
  await addFiles([
    new File(['第一份'], 'b1.txt', { type: 'text/plain' }),
    new File(['第二份'], 'b2.md', { type: '' }),
    new File(['第三份'], 'b3.txt', { type: 'text/plain' }),
  ]);
  const names = attachments.value.slice(before).map((a) => a.name);
  check('添加·并发：混合多份按原顺序入列', names.join(',') === 'b1.txt,b2.md,b3.txt');
  attachments.value.splice(before); // 验完收走，别扰后面移除/粘贴用例的共享清单

  // change 事件返回后浏览器会重置 FileList，此时能力探测可能仍在等待网络。
  const liveFiles = [big, new File(['原始选择'], '现场记录.txt', { type: 'text/plain' })];
  const pendingSelection = addFiles(liveFiles);
  liveFiles.length = 0;
  await pendingSelection;
  check('等待素材能力期间选择器清空，已选文件仍按原顺序交接', attachments.value.length === before + 1 &&
    attachments.value[before].name === '现场记录.txt' && toasts.at(-1)?.includes('视频素材.mp4') === true);
  attachments.value.splice(before);

  const held = new File(['glTF'], '搬运车.glb', { type: 'model/gltf-binary' });
  const droppedBeforeProbe = addFiles([held]);
  check('选择即占位，用户不能先发出没有附件的文字', attachments.value[before]?.phase === 'processing');
  removeAttachment(before);
  await droppedBeforeProbe;
  check('等待探测时取消不重加附件、不发起上传', attachments.value.length === before && mediaAborters.size === 0);
  const old = attachments.value;
  const switched = addFiles([held, new File(['旧对话'], '暂存.txt')]);
  attachments.value = [];
  await switched;
  check('切换对话后媒体和普通文件均不会混入新草稿', attachments.value.length === 0 && mediaAborters.size === 0);
  const preparing = addFiles([txt]);
  const pending = attachments.value[0];
  pauseAttachments();
  await preparing;
  check('准备文件时切走，迟到结果不改暂停状态', pending.retryable === true && !pending.phase && !pending.text);
  retryAttachment(pending);
  retryAttachment(pending);
  await new Promise(resolve => setImmediate(resolve));
  check('普通文件重试仍在原位置且只出现一次', attachments.value.length === 1 && attachments.value[0] === pending && pending.text === '你好，世界' && !pending.phase && !pending.error);
  removeAttachment(0);
  retryAttachment(pending);
  check('移除后重试无效', !attachments.value.length);
  old.splice(before);
  attachments.value = old;
  const giant = new File(['x'], '大型模型.glb');
  Object.defineProperty(giant, 'size', { value: 64 * 1024 * 1024 + 1 });
  Object.assign(mediaCaps.value, { pipeline: true, sourceUploads: true });
  await addFiles([giant]);
  const oversized = attachments.value[before];
  check('过大的 GLB 在本机提示，不传到服务器', oversized?.error?.includes('64 MB') === true && !oversized.dataUrl && mediaAborters.size === 0);
  removeAttachment(before);

  // removeAttachment：在途音视频一并中止
  const att = attachments.value[0];
  const ac = new AbortController();
  mediaAborters.set(att, ac);
  removeAttachment(0);
  check('移除：中止在途上传', ac.signal.aborted === true);
  check('移除：出列', attachments.value.length === 0);
  check('移除：中断器清掉', !mediaAborters.has(att));

  // abortAllMediaUploads：全部中止+清空（组件卸载口径）
  const ac1 = new AbortController(), ac2 = new AbortController();
  const x1: Attachment = { name: 'x1', mime: '', kind: 'media' }, x2: Attachment = { name: 'x2', mime: '', kind: 'media' };
  mediaAborters.set(x1, ac1); mediaAborters.set(x2, ac2);
  abortAllMediaUploads();
  check('卸载中止：全部中止+清空', ac1.signal.aborted && ac2.signal.aborted && mediaAborters.size === 0);

  // —— 拖拽/粘贴入口 ——
  const dropped: Array<FileList | File[] | null> = [];
  const { dragOver, onComposerDragOver, onComposerDragLeave, onDrop, onPaste } = useComposerFileDrop((fs) => dropped.push(fs));
  let handled = 0;
  const preventDefault = () => { handled++; };
  const drag = (types: string[], files: File[] = []) =>
    ({ dataTransfer: { types, files }, preventDefault }) as unknown as DragEvent;
  onComposerDragOver(drag(['Files']));
  check('拖拽：拖文件高亮并允许放下', dragOver.value === true && handled === 1);
  onComposerDragOver(drag(['text/plain']));
  check('拖拽：拖文字不高亮', dragOver.value === true /* 仍为上次 true，未再点亮 */);
  const host = { contains: (n: unknown) => n === null ? false : true };
  onComposerDragLeave({ currentTarget: host, relatedTarget: { child: 1 } } as unknown as DragEvent);
  check('拖拽：子元素间移动不取消', dragOver.value === true);
  onComposerDragLeave({ currentTarget: host, relatedTarget: null } as unknown as DragEvent);
  check('拖拽：真离开才取消', dragOver.value === false);
  const f1 = new File(['x'], 'd.txt', { type: 'text/plain' });
  onDrop(drag(['text/plain']));
  check('拖放：不截断浏览器的原生文本拖动', !dropped.length && handled === 1);
  onDrop(drag(['Files'], [f1]));
  check('拖放：文件交给 addFiles', dropped.length === 1 && (dropped[0] as File[])[0].name === 'd.txt' && dragOver.value === false && handled === 2);

  // 粘贴：文件项拦截+交给 addFiles；纯文本不拦截
  let prevented = 0;
  const fileItems = [{ kind: 'file', getAsFile: () => f1 }, { kind: 'string', getAsFile: () => null }];
  const paste = (clipboardData: { files?: File[]; items?: Pick<DataTransferItem, 'kind' | 'getAsFile'>[] } | null) =>
    onPaste({ clipboardData, preventDefault: () => { prevented++; } } as unknown as ClipboardEvent);
  paste({ items: fileItems });
  check('粘贴：文件粘贴拦截并加为附件', prevented === 1 && dropped.length === 2);
  paste({ items: [{ kind: 'string', getAsFile: () => null }] });
  check('粘贴：纯文本不拦截', prevented === 1 && dropped.length === 2);
  paste(null);
  check('粘贴：无剪贴板数据不炸', prevented === 1);
  paste({ files: [f1] });
  check('粘贴：只暴露 files 时取回原文件', prevented === 2 && dropped.length === 3 && dropped[2]?.[0] === f1);
  paste({ files: [f1], items: fileItems });
  check('粘贴：同一批文件不重复加入', prevented === 3 && dropped.length === 4 && dropped[3]?.length === 1);

  console.log(fail === 0 ? `\n全部通过（${pass}）` : `\n有失败项（通过 ${pass} · 失败 ${fail}）`);
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => { console.error('测试执行异常', e); process.exit(1); });
