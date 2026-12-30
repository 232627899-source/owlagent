/**
 * 门禁：通道记录随产物落「成品正文」（T144·2026-09-05）——外部通道里模型看得见自己刚做的文件，全靠这一列。
 *
 * 为什么非钉不可：通道里 allow_fs_read 恒 false（安全红线不动），模型没有 read_file。用户在微信里说
 * 「把刚才那份文档做成 PPT」，系统只能靠 ChannelMessage.extractedText 把那份产物的正文回挂给它。
 * 这张门禁真跑落盘读回，钉死三件事：
 *   ①**有界存**：本库是热点（每条 append 全库读改写、前端轮询整库解析），6 万字 ×300 条能把它撑成十几 MB——
 *     超过 MAX_EXTRACTED_TEXT 只**存前段并标真**，回挂时改走读盘交引擎抽全文（拿到的比内联更多，一个字不丢）；
 *   ②**老记录零影响**：不传这两个字段的老式 append，读回对象里连键都不该有；
 *   ③**引用护栏不受影响**：带正文的记录照常进 allMediaUrls()——媒体垃圾清理绝不会把回挂要用的原件抽走。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ChannelMessagesStore, MAX_EXTRACTED_TEXT } from '../../src/channels/messages-store.js';

const mkStore = (): { s: ChannelMessagesStore; dir: string } => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-chmsg-'));
  return { s: new ChannelMessagesStore(dir), dir };
};

test('T144 落库·超长正文有界存：只留前段并标 extractedTruncated（全文另在媒体库、回挂走读盘抽全文）', () => {
  const { s, dir } = mkStore();
  try {
    const long = '经营分析正文。'.repeat(6000); // 4.2 万字，远超上限
    assert.ok(long.length > MAX_EXTRACTED_TEXT, '样本必须真超上限，否则这条断言是空转');
    s.append('u1', 'ch1', { id: 'm1', direction: 'out', text: '[文件] 季度报告.docx', ts: 1, kind: 'file', url: '/api/media/u1/files/a.docx', fileName: '季度报告.docx', extractedText: long });
    const rec = s.list('u1', 'ch1', 10)[0];
    assert.equal(rec.extractedText!.length, MAX_EXTRACTED_TEXT, '超上限只存前段（热点库不许被单条正文撑爆）');
    assert.equal(rec.extractedTruncated, true, '截过必须标真——后端据此改走读盘抽全文，绝不拿半截正文糊弄');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T144 落库·正常长度原样存、不标截断', () => {
  const { s, dir } = mkStore();
  try {
    s.append('u1', 'ch1', { id: 'm1', direction: 'out', text: '[文件] 小稿.docx', ts: 1, kind: 'file', url: '/api/media/u1/files/b.docx', fileName: '小稿.docx', extractedText: '营收 1234 万，毛利 32%。' });
    const rec = s.list('u1', 'ch1', 10)[0];
    assert.equal(rec.extractedText, '营收 1234 万，毛利 32%。', '正文一字不改地存');
    assert.equal('extractedTruncated' in rec, false, '没截就不该有截断标记（省得回挂白走读盘那条慢路）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T144 落库·引擎侧已截过的（extractedTruncated 传真）照样标真', () => {
  const { s, dir } = mkStore();
  try {
    s.append('u1', 'ch1', { id: 'm1', direction: 'out', text: '[文件] 大稿.docx', ts: 1, kind: 'file', url: '/api/media/u1/files/c.docx', fileName: '大稿.docx', extractedText: '前 2000 字…', extractedTruncated: true });
    assert.equal(s.list('u1', 'ch1', 10)[0].extractedTruncated, true, '引擎按 OWLAGENT_PRODUCT_TEXT_PREVIEW 截过的，本库要原样承接这个标记');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T144 落库·老式 append 零影响：不传就连键都没有（老记录自动走读盘兜底）', () => {
  const { s, dir } = mkStore();
  try {
    s.append('u1', 'ch1', { id: 'm1', direction: 'out', text: '[文件] 老稿.docx', ts: 1, kind: 'file', url: '/api/media/u1/files/d.docx', fileName: '老稿.docx' });
    const rec = s.list('u1', 'ch1', 10)[0];
    assert.equal('extractedText' in rec, false, '老路一个字节都不该变');
    assert.equal('extractedTruncated' in rec, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T144 落库·引用护栏不受影响：带正文的记录照常进 allMediaUrls（清理绝不抽走回挂要用的原件）', () => {
  const { s, dir } = mkStore();
  try {
    s.append('u1', 'ch1', { id: 'm1', direction: 'out', text: '[文件] 季度报告.docx', ts: 1, kind: 'file', url: '/api/media/u1/files/e.docx', fileName: '季度报告.docx', extractedText: '正文若干' });
    assert.deepEqual(s.allMediaUrls(), ['/api/media/u1/files/e.docx'], '读盘兜底那条路的地板由它保着，绝不能因为多了一列就漏登记');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
