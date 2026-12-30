/**
 * 门禁：外部通道「文档回挂」（T144·2026-09-05）——把自家刚做出来的产物正文回挂给模型，取不到就一个字都不编。
 *
 * 背景：通道里 allow_fs_read 恒 false（安全红线不动），模型手上没有 read_file——它**看不见自己刚做的文件**。
 * 用户在微信里说「把刚才那份文档做成 PPT」，此前只能凭空另做一个（内容对不上、白做）或干说一句「正在读取…」
 * （它没有后台线程，这一轮说完就结束了＝骗用户干等）。reattachOwnDocProducts 是这条路的单源实现，本门禁真跑它：
 *   ①有完整正文 → 拼成文本块进**对应那条** assistant 历史（不重复走读盘）；
 *   ②没有正文 / 正文被截 → 读原件转 dataUrl 挂当轮 user 附件，交引擎抽全文（拿到的比内联更多）；
 *   ③非意图句零命中（普通闲聊绝不白灌上下文）；只回挂最近 2 份；
 *   ④**命门**：两条路都断（记录没正文 + 原件读不到）→ 既不注入文本块也不挂附件、**绝不编一段**，
 *     诚实交给提示词那条【文件正文拿不到时·如实说】规矩；
 *   ⑤索引对齐回归：历史里夹了「收到，正在处理…」回执（个人微信真会落库）时，文本块仍拼在正确那条上。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { reattachOwnDocProducts } from '../../src/channels/gateway-reply.js';
import type { ChannelMessage } from '../../src/channels/messages-store.js';

type Msg = { role?: string; content?: string; files?: Array<{ name?: string; mime?: string; dataUrl?: string }> };

/** 造一条「自家出的文件」通道记录。 */
const fileRec = (fileName: string, extra: Partial<ChannelMessage> = {}): ChannelMessage => ({
  id: fileName, direction: 'out', text: `[文件] ${fileName}`, ts: 1,
  kind: 'file', url: `/api/media/u1/files/${fileName}`, fileName,
  mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ...extra,
} as ChannelMessage);
const inRec = (text: string): ChannelMessage => ({ id: text, direction: 'in', text, ts: 1 } as ChannelMessage);

/** 桩媒体库：把 url 尾名映射到临时目录里的真文件（读盘那条路要真读得到字节）。 */
const mkMedia = (dir: string, files: Record<string, Buffer | null>) => {
  for (const [name, buf] of Object.entries(files)) if (buf) fs.writeFileSync(path.join(dir, name), buf);
  return {
    resolveUrlToPath(url: string): string | null {
      const name = url.split('/').pop() || '';
      return files[name] ? path.join(dir, name) : null;
    },
  };
};

const withTmp = (fn: (dir: string) => void): void => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-docreattach-'));
  try { fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
};

test('T144 回挂·有完整正文：拼成文本块进对应 assistant 历史，当轮不挂附件（省一趟读盘）', () => {
  withTmp((dir) => {
    const media = mkMedia(dir, { '季度报告.docx': Buffer.from('PKxxxxxxxxxxxxxxxx') });
    const histSrc = [inRec('写份季度报告'), fileRec('季度报告.docx', { extractedText: '季度营收 1234 万，毛利 32%。' }), inRec('把刚才那份文档做成 PPT')];
    const msgs: Msg[] = [{ role: 'user', content: '写份季度报告' }, { role: 'assistant', content: '[文件] 季度报告.docx' }, { role: 'user', content: '把刚才那份文档做成 PPT' }];
    reattachOwnDocProducts(media, histSrc, msgs, '把刚才那份文档做成 PPT');
    assert.match(msgs[1].content!, /【这份文件《季度报告\.docx》的正文/, '正文块必须挂在那条 assistant 消息上');
    assert.match(msgs[1].content!, /季度营收 1234 万/, '模型要真看见自己刚写了什么');
    assert.equal(msgs[2].files, undefined, '有完整正文就不必再读盘塞 dataUrl（省 base64、省上下文）');
  });
});

test('T144 回挂·没有正文：读原件转 dataUrl 挂当轮附件（交引擎抽全文·比内联拿到的更多）', () => {
  withTmp((dir) => {
    const media = mkMedia(dir, { '季度报告.docx': Buffer.from('PK真实文件字节内容占位') });
    const histSrc = [fileRec('季度报告.docx'), inRec('根据刚才那份文件做个 PPT')];
    const msgs: Msg[] = [{ role: 'assistant', content: '[文件] 季度报告.docx' }, { role: 'user', content: '根据刚才那份文件做个 PPT' }];
    reattachOwnDocProducts(media, histSrc, msgs, '根据刚才那份文件做个 PPT');
    assert.equal(msgs[1].files!.length, 1, '原件必须随当轮进引擎');
    assert.equal(msgs[1].files![0].name, '季度报告.docx');
    assert.match(msgs[1].files![0].dataUrl!, /^data:/, '按 dataUrl 挂（attachops 就吃这个）');
    assert.match(msgs[1].content!, /^（系统已把此前生成的《季度报告\.docx》原件随本轮回挂/, '要跟模型说清楚这份附件是哪来的');
    assert.ok(!/【这份文件/.test(msgs[0].content!), '没正文就别往历史里塞空文本块');
  });
});

test('T144 回挂·正文被截断：即使有 extractedText 也必须走读盘（绝不拿半截正文糊弄）', () => {
  withTmp((dir) => {
    const media = mkMedia(dir, { '大稿.docx': Buffer.from('PK超长文档的真实字节') });
    const histSrc = [fileRec('大稿.docx', { extractedText: '只有前两万字…', extractedTruncated: true }), inRec('把那份文档做成 PPT')];
    const msgs: Msg[] = [{ role: 'assistant', content: '[文件] 大稿.docx' }, { role: 'user', content: '把那份文档做成 PPT' }];
    reattachOwnDocProducts(media, histSrc, msgs, '把那份文档做成 PPT');
    assert.equal(msgs[1].files!.length, 1, '截断态一律走读盘抽全文');
    assert.ok(!/【这份文件/.test(msgs[0].content!), '截断的半截正文绝不进历史（那会让模型以为自己看全了）');
  });
});

test('T144 回挂·非意图句零命中：普通闲聊绝不白灌上下文', () => {
  withTmp((dir) => {
    const media = mkMedia(dir, { '季度报告.docx': Buffer.from('PKxxxxxxxxxxxxxxxx') });
    const histSrc = [fileRec('季度报告.docx', { extractedText: '季度营收 1234 万' }), inRec('今天天气怎么样')];
    const msgs: Msg[] = [{ role: 'assistant', content: '[文件] 季度报告.docx' }, { role: 'user', content: '今天天气怎么样' }];
    reattachOwnDocProducts(media, histSrc, msgs, '今天天气怎么样');
    assert.equal(msgs[0].content, '[文件] 季度报告.docx', '历史一个字都不该动');
    assert.equal(msgs[1].files, undefined);
  });
});

test('T144 回挂·只回挂最近 2 份（命中的是最新那两条）', () => {
  withTmp((dir) => {
    const media = mkMedia(dir, {});
    const histSrc = [fileRec('稿一.docx', { extractedText: '甲' }), fileRec('稿二.docx', { extractedText: '乙' }), fileRec('稿三.docx', { extractedText: '丙' }), fileRec('稿四.docx', { extractedText: '丁' }), inRec('把刚才那些文档做成 PPT')];
    const msgs: Msg[] = [
      { role: 'assistant', content: 'A' }, { role: 'assistant', content: 'B' },
      { role: 'assistant', content: 'C' }, { role: 'assistant', content: 'D' },
      { role: 'user', content: '把刚才那些文档做成 PPT' },
    ];
    reattachOwnDocProducts(media, histSrc, msgs, '把刚才那些文档做成 PPT');
    assert.ok(!/【这份文件/.test(msgs[0].content!), '稿一（最旧）不回挂');
    assert.ok(!/【这份文件/.test(msgs[1].content!), '稿二不回挂');
    assert.match(msgs[2].content!, /稿三\.docx/, '最近两份之一');
    assert.match(msgs[3].content!, /稿四\.docx/, '最近两份之一');
  });
});

test('T144 回挂·★命门：两条路都断（无正文 + 原件读不到）→ 一个字的假内容都不注入', () => {
  withTmp((dir) => {
    const media = mkMedia(dir, {}); // resolveUrlToPath 恒 null＝文件已被清理
    const histSrc = [fileRec('已清理.docx'), inRec('把刚才那份文档做成 PPT')];
    const msgs: Msg[] = [{ role: 'assistant', content: '[文件] 已清理.docx' }, { role: 'user', content: '把刚才那份文档做成 PPT' }];
    const before = JSON.stringify(msgs);
    assert.doesNotThrow(() => reattachOwnDocProducts(media, histSrc, msgs, '把刚才那份文档做成 PPT'), '读不到也绝不能把整条对话搞崩');
    assert.equal(JSON.stringify(msgs), before, '取不到就什么都不改——由提示词那条规矩如实说「读不到那份文件」并给替代路径，绝不凭印象编一段');
  });
});

test('T144 回挂·索引对齐回归：历史里夹了「收到，正在处理…」回执时仍挂在正确那条上', () => {
  withTmp((dir) => {
    const media = mkMedia(dir, {});
    // 个人微信真会把回执落库；核心里已用 histSrc（过滤后的来源数组）与 history 配对，这里模拟过滤后的形态：
    // 回执已被滤掉 → histSrc[1] 就是那条文件记录，对应 msgs[1]。若谁把配对改回 rawList[i]，文本块会挂到别人身上。
    const histSrc = [inRec('写份报告'), fileRec('报告.docx', { extractedText: '正文甲乙丙' }), inRec('把刚才那份报告做成 PPT')];
    const msgs: Msg[] = [{ role: 'user', content: '写份报告' }, { role: 'assistant', content: '[文件] 报告.docx' }, { role: 'user', content: '把刚才那份报告做成 PPT' }];
    reattachOwnDocProducts(media, histSrc, msgs, '把刚才那份报告做成 PPT');
    assert.match(msgs[1].content!, /正文甲乙丙/, '文本块必须落在那条 assistant 上');
    assert.equal(msgs[0].content, '写份报告', '绝不能错位挂到用户那条上');
  });
});

test('T144 回挂·当轮已带同名附件就不重复灌（用户自己又传了一遍同一份）', () => {
  withTmp((dir) => {
    const media = mkMedia(dir, { '季度报告.docx': Buffer.from('PKxxxxxxxxxxxxxxxx') });
    const histSrc = [fileRec('季度报告.docx'), inRec('把这份文档做成 PPT')];
    const msgs: Msg[] = [
      { role: 'assistant', content: '[文件] 季度报告.docx' },
      { role: 'user', content: '把这份文档做成 PPT', files: [{ name: '季度报告.docx', dataUrl: 'data:x;base64,AA==' }] },
    ];
    reattachOwnDocProducts(media, histSrc, msgs, '把这份文档做成 PPT');
    assert.equal(msgs[1].files!.length, 1, '同名附件只留用户自己带的那份（不重复灌大 base64）');
  });
});

test('T144 回挂·没有媒体库时静默跳过（网关没配 media 也绝不报错）', () => {
  const histSrc = [fileRec('稿.docx', { extractedText: '甲' }), inRec('把刚才那份文档做成 PPT')];
  const msgs: Msg[] = [{ role: 'assistant', content: 'A' }, { role: 'user', content: '把刚才那份文档做成 PPT' }];
  assert.doesNotThrow(() => reattachOwnDocProducts(undefined, histSrc, msgs, '把刚才那份文档做成 PPT'));
  assert.equal(msgs[0].content, 'A');
});
