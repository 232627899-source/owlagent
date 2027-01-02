/** 微信、企微、钉钉、飞书和外部网关回归测试。共用测试工具见 regression-helpers.ts。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLogger } from '../src/core/logger.js';
import { MediaStore } from '../src/media/store.js';
import { ModelStore } from '../src/models/store.js';
import { KnowledgeStore, SHARED_KB_KEY } from '../src/knowledge/store.js';
import { PersonaStore } from '../src/personas/store.js';
import { ConversationStore } from '../src/chat/conversations.js';
import { resolveJobOutputRouting, deliverJobFailure, EXTERNAL_CHANNELS } from '../src/jobs/executor.js';
import { ScheduledInbox } from '../src/chat/scheduled-inbox.js';
import { GatewayAccessStore, gateInbound, GATE_NOTICE } from '../src/channels/gateway-access.js';
import { type KnowledgeVectorIndex } from '../src/knowledge/vector-store.js';
import { Vault } from '../src/core/vault.js';
import { sharedEngineGate, acquireEngineSlot } from '../src/core/fair-gate.js';
import { isGroupChat, parseBotMessage } from '../src/channels/wecom-stream.js';
import { generateGatewayReply } from '../src/channels/gateway-reply.js';
import { markdownToPlain, wechatEngineFailureReply } from '../src/channels/wechat-gateway.js';
import { MemoryStore } from '../src/memory/store.js';
import { pickKnowledgeForChat } from '../src/chat/routes.js';
import { sharedKeyFor, pickKnowledgeForChat as pickKnowledgeFromAssemble } from '../src/knowledge/assemble.js';
import { ChannelMessagesStore } from '../src/channels/messages-store.js';
import {
  lastHandlerFor,
  mockRes,
  callHandler,
  readCliSrc,
  readChatJobsSrc,
  readChatFamilySrc,
  readEngineRunSrc,
  readEngineCliSrc,
  readEngineToolsSrc,
  readChatHomeSrc,
  readAgentSrc,
  readScreencutSrc,
  readWechatGatewaySrc,
  readStudioRoutesSrc,
  cssDecls,
  readThemes,
  themeColor,
  themeContrast,
} from './regression-helpers.js';

// —— 批量图片打包（2026-08-30 真机痛点：100+ 张海报的任务交付只能一张张下载）——
//    服务端把勾选图打成一个有序命名的 zip（收进媒体库成正式交付物），可选直接发微信；>25MB 如实说绝不硬塞。
test('批量图片打包 /images-zip：真跑打包→zip 内容逐条解出校验→发微信→25MB 超限如实话术', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-imgzip-route-'));
  try {
    const { MediaStore } = await import('../src/media/store.js');
    const { createImageZipRouter } = await import('../src/chat/image-zip-routes.js');
    const { readZipEntries, extractZipEntry } = await import('../src/core/zip.js');
    const media = new MediaStore(dir);
    // 造 3 张真图（最小可存尺寸以上），拿到同源 URL
    const png = (seed: number, size = 2048): Buffer => {
      const b = Buffer.alloc(size);
      for (let i = 0; i < size; i += 4) b.writeUInt32LE(seed + i, i);
      return b;
    };
    const urls = [1, 2, 3].map((s) => media.save('u-x', png(s * 7919).toString('base64'), 'image/png'));
    assert.strictEqual(urls.length, 3, '三张图都应存下');

    const auth = { username: 'u-x', workspaceKey: 'u-x', profileDir: 'u-x', permissions: { chat: true } };
    const pushedNames: string[] = [];
    const gateway = {
      sendProductToWechat: async (_u: string, kind: 'image' | 'file', _buf: Buffer, fileName: string) => {
        pushedNames.push(fileName);
        return { ok: kind === 'file' };
      },
    };
    const router = createImageZipRouter(media, gateway as never);

    // ① 基本打包 + 发微信：3 张 → ok、count=3、zip 落媒体库、微信收到一个 zip 文件
    const res1 = mockRes(auth);
    await callHandler(lastHandlerFor(router, 'post', '/images-zip'), { body: { urls, sendWechat: true } }, res1);
    assert.strictEqual(res1.statusCode, 200, '打包应 200，实际 body：' + JSON.stringify(res1.body));
    const b1 = res1.body as { ok: boolean; url: string; count: number; wechat: { ok: boolean; message: string } };
    assert.strictEqual(b1.count, 3, '三张全打包');
    assert.ok(b1.wechat.ok, '微信推送成功');
    assert.equal(pushedNames.length, 1, '微信应只收到一份打包文件');
    assert.match(pushedNames[0], /\.zip$/, '微信收到的应是 zip 文件名');
    // zip 内容逐条解出校验（readZipEntries 真解析 central directory）
    const zipDisk = media.resolveByUrl('u-x', b1.url)!;
    const zipBuf = fs.readFileSync(zipDisk.diskPath);
    const entries = readZipEntries(zipBuf).sort((a, b2) => a.name.localeCompare(b2.name));
    assert.strictEqual(entries.length, 3, 'zip 里正好 3 条');
    assert.deepStrictEqual(entries.map((e) => e.name), ['海报-001.png', '海报-002.png', '海报-003.png'], '有序中文命名');
    const raw1 = extractZipEntry(zipBuf, entries[0]);
    assert.ok(raw1.equals(png(7919)), '第一条内容逐字节等于原图（storedOnly·不损不乱）');

    // ② 25MB 超限：如实告知发不了、zip 照常生成可下载（绝不硬塞）
    const big = media.save('u-x', png(42, 26 * 1024 * 1024).toString('base64'), 'image/png');
    const res2 = mockRes(auth);
    await callHandler(lastHandlerFor(router, 'post', '/images-zip'), { body: { urls: [big], sendWechat: true } }, res2);
    const b2 = res2.body as { ok: boolean; wechat: { ok: boolean; message: string } };
    assert.strictEqual(res2.statusCode, 200);
    assert.ok(b2.ok, '打包本身成功');
    assert.ok(!b2.wechat.ok && /25MB/.test(b2.wechat.message), '超限必须如实说 25MB 发不了：' + b2.wechat.message);

    // ③ 没勾选 → 400 人话
    const res3 = mockRes(auth);
    await callHandler(lastHandlerFor(router, 'post', '/images-zip'), { body: { urls: [] } }, res3);
    assert.strictEqual(res3.statusCode, 400, '空清单 400');

    // ④ 越权 URL（别人的图）：resolveByUrl 内置属主闸 → 解析不到 → 404 如实说
    const res4 = mockRes(auth);
    await callHandler(lastHandlerFor(router, 'post', '/images-zip'), { body: { urls: ['/api/media/somebody-else/images/x.png'] } }, res4);
    assert.strictEqual(res4.statusCode, 404, '别人的图解析不到 → 404（属主闸生效）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// —— 企微方案选择模板卡片（2026-08-30·官方 101463 button_interaction·用户「全面发挥企微功能」）——
test('企微方案卡：卡片帧结构（按钮/推荐高亮/task_id）、已选更新帧、点击事件解析三态', async () => {
  const { buildRespondPlanCard, buildRespondUpdateCard, extractCardEvent } = await import('../src/channels/wecom-stream.js');
  // ① 卡片帧：button_interaction + 按钮清单（推荐项 style 1）+ task_id 关联
  const card = JSON.parse(buildRespondPlanCard('req1', 'plan_abc', '选哪个方向？', [
    { title: '极简风' }, { title: '工业硬核风', recommended: true }, { title: '自然生态风' },
  ]));
  assert.strictEqual(card.cmd, 'aibot_respond_msg');
  assert.strictEqual(card.body.msgtype, 'template_card');
  assert.strictEqual(card.body.template_card.card_type, 'button_interaction');
  assert.strictEqual(card.body.template_card.task_id, 'plan_abc');
  assert.deepStrictEqual(card.body.template_card.button_list.map((b: { text: string; style: number; key: string }) => [b.text, b.style, b.key]),
    [['极简风', 2, '0'], ['工业硬核风', 1, '1'], ['自然生态风', 2, '2']], '按钮按序、推荐项高亮');
  // ② 已选更新帧：response_type + 同 task_id + 收成一枚已选按钮
  const upd = JSON.parse(buildRespondUpdateCard('req2', 'plan_abc', '选哪个方向？', '工业硬核风'));
  assert.strictEqual(upd.cmd, 'aibot_respond_update_msg');
  assert.strictEqual(upd.body.response_type, 'update_template_card');
  assert.strictEqual(upd.body.template_card.task_id, 'plan_abc');
  assert.ok(upd.body.template_card.button_list[0].text.includes('工业硬核风'), '已选项上卡');
  // ③ 事件解析：已见形态（task_id+key）、数字 key、缺字段→null
  assert.deepStrictEqual(extractCardEvent({ body: { event: { task_id: 'plan_abc', key: '1' } } } as never), { taskId: 'plan_abc', key: '1' });
  assert.deepStrictEqual(extractCardEvent({ body: { event: { task_id: 'plan_abc', event_key: 2 } } } as never), { taskId: 'plan_abc', key: '2' }, '数字 key 转字符串');
  assert.strictEqual(extractCardEvent({ body: { event: { task_id: 'plan_abc' } } } as never), null, '缺 key→null（校准日志）');
  assert.strictEqual(extractCardEvent({ body: {} } as never), null, '空事件→null');
  // ④ 网关接线钉（源码级）：plans 触发发卡、事件驱动消费、过期/未知卡不误动
  const gw = fs.readFileSync(new URL('../src/channels/wecom-gateway.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/pendingCards\.set/.test(gw) && /buildRespondPlanCard/.test(gw), '回复带 plans → 发方案卡并登记待决');
  assert.ok(/template_card_event/.test(gw) && /extractCardEvent/.test(gw) && /pendingCards\.delete/.test(gw), '点选事件：一卡一选消费+原地更新');
  assert.ok(/我选择：/.test(gw), '点选转成用户输入走正常对话流水线（不另造链路）');
});

test('X-02 取证收口·企微连接拆除幂等：定时器清且置空 / 只摘当前 socket / 重连先关旧再换新', () => {
  // 崩溃专项（2026-09-12）：四次 0xC0000409 都死在「句柄/连接剧烈开合」窗口——close 清了定时器却不置空、
  // connect 直接覆盖 ctx.ws 不拆旧连接（旧 socket 的监听器与 ping 闭包永挂）。本闸钉死幂等拆除三件套。
  const gw = fs.readFileSync(new URL('../src/channels/wecom-gateway.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/const teardownIfCurrent = \(\) =>/.test(gw), '拆除必须收口进 teardownIfCurrent 单点（close/重连同走一份）');
  assert.ok(/if \(ctx\.ws === ws\) ctx\.ws = undefined/.test(gw), '只摘「还是当前」的 socket 引用（迟到的旧 close 绝不误摘新连接）');
  // 每一处 clearInterval 都必须配对置空（清而不置空＝新旧定时器槽分不清·句柄竞态温床）
  const clears = gw.match(/clearInterval\(ctx\.pingTimer\)/g) || [];
  const nulls = gw.match(/ctx\.pingTimer = undefined/g) || [];
  assert.ok(clears.length >= 3, 'onConnStop / close 拆除 / connect 换新前三处都要清定时器');
  assert.strictEqual(nulls.length, clears.length, '每处 clearInterval 必须配对 ctx.pingTimer = undefined（清必置空）');
  // connect 里旧 socket 还活着就先干净关掉再换新（raw-ws close 幂等·不担心双关）
  const flat = gw.replace(/\s+/g, ' ');
  assert.ok(/if \(ctx\.ws\) \{ try \{ ctx\.ws\.close\(\); \}/.test(flat), 'connect 重连前必须先关旧 socket 再覆盖（旧连接绝不裸弃）');
});

test('X-02 取证收口·钉钉/飞书同款拆除幂等：重连先关旧再换新 / 只摘当前 socket', () => {
  // 钉钉与企微同构（裸 WebSocket 自管重连）；飞书 SDK 虽自管重连，connect 被重调时仍整个换新——
  // 两家 connect 都补「关旧再换新」，钉钉 close 补「只摘还是当前的引用」。闸死三件套同款防线。
  const dd = fs.readFileSync(new URL('../src/channels/dingtalk-gateway.ts', import.meta.url), 'utf8').replace(/\s+/g, ' ');
  assert.ok(/if \(ctx\.ws\) \{ try \{ ctx\.ws\.close\(\); \}/.test(dd), '钉钉 connect 重连前必须先关旧 socket 再覆盖');
  assert.ok(/if \(ctx\.ws === ws\) ctx\.ws = undefined/.test(dd), '钉钉 close 只摘「还是当前」的 socket 引用');
  const fs_ = fs.readFileSync(new URL('../src/channels/feishu-gateway.ts', import.meta.url), 'utf8').replace(/\s+/g, ' ');
  assert.ok(/if \(ctx\.ws\) \{ try \{ ctx\.ws\.close\(\); \}/.test(fs_), '飞书 connect 重连前必须先关旧 socket 再覆盖');
  assert.ok(fs_.indexOf('ctx.ws = undefined') < fs_.indexOf('ctx.ws = ws'), '飞书先摘旧引用再装新 socket（次序钉）');
});

// —— 飞书方案选择互动卡片（2026-08-31·对齐企微模板卡片·按钮回调需后台订阅 card.action.trigger·卡片带文字兜底）——
test('飞书方案卡：interactive 卡片结构（按钮/推荐高亮/文字兜底/value 关联）+ 网关接线钉', async () => {
  const { buildFeishuPlanCard } = await import('../src/channels/feishu-gateway.js');
  const card = buildFeishuPlanCard('plan_xyz', '选哪个方向？', [
    { title: '极简风' }, { title: '工业硬核风' }, { title: '自然生态风' },
  ], 1) as { elements: Array<{ tag: string; content?: string; actions?: Array<{ text: { content: string }; type: string; value: { plan_task: string; idx: number } }> }> };
  assert.strictEqual(card.elements[0].tag, 'markdown');
  assert.ok(card.elements[0].content!.includes('选哪个方向'), '问题上卡片');
  const actions = card.elements[1].actions!;
  assert.strictEqual(actions.length, 3);
  assert.strictEqual(actions[1].type, 'primary', '推荐项高亮');
  assert.strictEqual(actions[0].type, 'default');
  assert.deepStrictEqual(actions[2].value, { plan_task: 'plan_xyz', idx: 2 }, '按钮 value 带 plan_task+idx 关联待决卡');
  assert.strictEqual(card.elements[2].tag, 'note', '尾部文字兜底注记（按钮没反应就回方案名）');
  // 接线钉：发卡登记+事件订阅+一卡一选消费+合成输入走正常流水线
  const gw = fs.readFileSync(new URL('../src/channels/feishu-gateway.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/pendingCards\.set/.test(gw) && /sendPlanCard/.test(gw), '回复带 plans → 发卡并登记');
  assert.ok(/'card\.action\.trigger'/.test(gw) && /pendingCards\.delete/.test(gw), '按钮回调事件订阅+一卡一选消费');
  assert.ok(/我选择：/.test(gw), '点选合成用户输入走正常流水线');
});

// —— 企微语音条交付（2026-08-31·官方 voice 仅收 amr）：音频产物转 amr 发语音条，失败退回文件形态——
test('企微语音条：voice 帧结构 + 音频判定接线 + 真机 ffmpeg 转 amr 链路（产出 #!AMR 魔数）', async () => {
  const { buildRespondVoice } = await import('../src/channels/wecom-stream.js');
  const f = JSON.parse(buildRespondVoice('req1', 'mid-1'));
  assert.deepStrictEqual([f.cmd, f.body.msgtype, f.body.voice.media_id], ['aibot_respond_msg', 'voice', 'mid-1'], 'voice 帧结构');
  // 接线钉：音频产物判定→toAmr→voice 上传与消息；失败退回文件形态
  const gw = fs.readFileSync(new URL('../src/channels/wecom-gateway.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/toAmr/.test(gw) && /buildRespondVoice/.test(gw) && /type.*voice|'voice'/.test(gw), '音频产物→转 amr→voice 链路接线');
  assert.ok(/退回文件形态/.test(gw), '转码/上传失败退回文件形态（绝不丢产物）');
  // 真跑转码（ffmpeg 不在的环境跳过这一段·不红）：wav → amr 魔数校验
  const { ffmpegPath } = await import('../src/media/local-multimodal.js');
  const ff = ffmpegPath();
  const { execFileSync } = await import('node:child_process');
  // 随包的 Windows 版一定带这个编码器；macOS 组件和用户自装的不一定带，没有时产品退回文件形态，这里不冒充测过
  const canAmr = fs.existsSync(ff) && execFileSync(ff, ['-hide_banner', '-encoders'], { encoding: 'utf8' }).includes('libopencore_amrnb');
  if (fs.existsSync(ff) && process.platform === 'win32') assert.ok(canAmr, 'Windows 随包的 ffmpeg 必须带 AMR 编码器');
  if (canAmr) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-amr-'));
    try {
      const wav = path.join(tmp, 't.wav');
      const amr = path.join(tmp, 't.amr');
      execFileSync(ff, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-ar', '8000', '-ac', '1', '-c:a', 'pcm_s16le', wav, '-y']);
      execFileSync(ff, ['-hide_banner', '-loglevel', 'error', '-i', wav, '-ar', '8000', '-ac', '1', '-c:a', 'libopencore_amrnb', amr, '-y']);
      const head = fs.readFileSync(amr).subarray(0, 6).toString('latin1');
      assert.strictEqual(head, '#!AMR\n', '转码产出有效 AMR（魔数校验）');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  } else {
    console.log('  （本机没有 ffmpeg，或它不带 AMR 编码器，跳过真转码段）');
  }
});
// —— 图文配对聚合（2026-08-31 用户真机痛点：「图+怎么改」分批到·文字先抢答「没收到图」）——
test('图文配对：指代检测 + 文字等附件合并 / 附件等文字合并 / 超时降级 / 无指代零延迟 + 企微批次合成', async () => {
  const { MessageBatcher, hasAttachmentCue, mergeWecomBatch } = await import('../src/channels/message-batcher.js');
  // ① 指代词检测
  assert.ok(hasAttachmentCue('帮我修改这张图片'), '「这张图片」命中');
  assert.ok(hasAttachmentCue('这个文档帮我总结一下'), '「这个文档」命中');
  assert.ok(hasAttachmentCue('语音转文字发我word') === false, '「语音转文字」无指代词（语音本身是后续附件·不误判）');
  assert.ok(!hasAttachmentCue('今天天气怎么样'), '普通问答不命中');
  // ② 文字带指代→等附件→附件到合并一轮
  {
    const fired: Array<{ key: string; items: unknown[] }> = [];
    const b = new MessageBatcher<{ msg: { msgtype: string; text?: string } }>((key, items) => fired.push({ key, items }), { waitTextMs: 50, waitAttachmentMs: 30 });
    b.ingestText('k', { msg: { msgtype: 'text', text: '帮我修改这张图' } });
    assert.strictEqual(fired.length, 0, '指代文字先进缓冲不抢答');
    b.ingestAttachment('k', { msg: { msgtype: 'image' } });
    assert.strictEqual(fired.length, 1, '附件到→立即合并发出');
    assert.strictEqual(fired[0].items.length, 2, '文字+附件同轮');
  }
  // ③ 附件先到→小窗等文字→文字到合并
  {
    const fired: unknown[][] = [];
    const b = new MessageBatcher<unknown>((key, items) => fired.push(items), { waitAttachmentMs: 30 });
    b.ingestAttachment('k', { t: 'img' });
    assert.strictEqual(fired.length, 0, '附件先进小窗等说明');
    b.ingestText('k', { t: 'text' });
    assert.strictEqual(fired.length, 1, '文字到→合并发出');
  }
  // ④ 超时降级：指代文字等不到附件→按纯文字单发（照实说没收到）
  {
    const fired: unknown[][] = [];
    const b = new MessageBatcher<unknown>((key, items) => fired.push(items), { waitTextMs: 30 });
    b.ingestText('k', { t: 1 });
    await new Promise((r) => setTimeout(r, 60));
    assert.strictEqual(fired.length, 1, '超时降级单发');
    assert.strictEqual(fired[0].length, 1, '只有文字没有附件');
  }
  // ⑤ 无指代：fireNow 零延迟
  {
    const fired: unknown[][] = [];
    const b = new MessageBatcher<unknown>((key, items) => fired.push(items));
    b.fireNow('k', { t: 1 });
    assert.strictEqual(fired.length, 1, '无指代立即处理');
  }
  // ⑥ 企微批次合成：文字+语音→voice 形态指令前置；文字+文件→mixed 带 fileUrl；文字+图→mixed 图片并集；单条原样
  {
    const v = mergeWecomBatch([
      { msg: { msgtype: 'text', text: '这段录音转文字', msgid: 't1' }, reqId: 'r1' },
      { msg: { msgtype: 'voice', voiceText: '大家好今天开会', msgid: 'v1' }, reqId: 'r2' },
    ]);
    assert.strictEqual(v.msg.msgtype, 'voice');
    assert.ok(v.msg.voiceText!.startsWith('这段录音转文字'), '指令文字前置到转写文本前');
    assert.ok(v.msg.voiceText!.includes('大家好今天开会'), '转写内容保留');
    const f = mergeWecomBatch([
      { msg: { msgtype: 'text', text: '这个文档总结一下' }, reqId: 'r1' },
      { msg: { msgtype: 'file', fileUrl: 'https://x/f', fileAesKey: 'k' }, reqId: 'r2' },
    ]);
    assert.strictEqual(f.msg.msgtype, 'mixed');
    assert.strictEqual(f.msg.text, '这个文档总结一下');
    assert.strictEqual(f.msg.fileUrl, 'https://x/f', 'fileUrl 带上（文件分支按 mixed 放行）');
    const g = mergeWecomBatch([
      { msg: { msgtype: 'text', text: '改这张图' }, reqId: 'r1' },
      { msg: { msgtype: 'image', imageUrls: [{ url: 'u1' }] }, reqId: 'r2' },
      { msg: { msgtype: 'image', imageUrls: [{ url: 'u2' }] }, reqId: 'r3' },
    ]);
    assert.strictEqual(g.msg.imageUrls!.length, 2, '多图并集');
    const single = mergeWecomBatch([{ msg: { msgtype: 'text', text: 'hi' }, reqId: 'r1' }]);
    assert.strictEqual(single.msg.text, 'hi', '单条原样零变化');
  }
  // ⑦ 网关接线钉：分发走聚合器、无指代零延迟路径保留、文件/视频分支对 mixed 放行且文本附加式
  const gw = fs.readFileSync(new URL('../src/channels/wecom-gateway.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/ingestText/.test(gw) && /ingestAttachment/.test(gw) && /mergeWecomBatch/.test(gw), '分发接聚合器');
  assert.ok(/!hasAttachmentCue\(cueText\)/.test(gw), '无指代零延迟路径保留');
  assert.ok(/mixed' && msg\.fileUrl/.test(gw) && /mixed' && msg\.videoUrl/.test(gw), '文件/视频分支对 mixed 放行');
  assert.ok(/另发来一份文件/.test(gw) && /另发来一段视频/.test(gw), '合并批次文本附加式（指令不丢）');
  // ⑧ 钉钉批次合成：文字+语音→recognition 前置指令；文字+图→附件形态保留+指令注入 text.content
  {
    const { mergeDingtalkBatch } = await import('../src/channels/message-batcher.js');
    const a = mergeDingtalkBatch([
      { msg: { msgtype: 'text', text: { content: '这段录音转文字' }, msgId: 't1' } },
      { msg: { msgtype: 'audio', content: { recognition: '大家好今天开会' }, msgId: 'a1' } },
    ]);
    assert.strictEqual(a.msg.msgtype, 'audio');
    assert.ok(a.msg.content!.recognition!.startsWith('这段录音转文字'), '钉钉语音：指令前置转写文本');
    const p = mergeDingtalkBatch([
      { msg: { msgtype: 'text', text: { content: '改这张图' }, msgId: 't1' } },
      { msg: { msgtype: 'picture', content: { downloadCode: 'dc1' }, msgId: 'p1' } },
    ]);
    assert.strictEqual(p.msg.msgtype, 'picture', '附件形态保留（downloadCode 不丢）');
    assert.strictEqual(p.msg.content!.downloadCode, 'dc1');
    assert.strictEqual(p.msg.text!.content, '改这张图', '指令注入 text.content');
  }
  // ⑨ 飞书批次合成：以附件事件为底、指令塞 content.text、message_id 合成
  {
    const { mergeFeishuBatch } = await import('../src/channels/message-batcher.js');
    const f = mergeFeishuBatch([
      { data: { message: { message_type: 'text', message_id: 'm1', content: JSON.stringify({ text: '这个文档总结一下' }) } } },
      { data: { message: { message_type: 'file', message_id: 'm2', content: JSON.stringify({ file_key: 'fk1' }) } } },
    ]);
    const m = (f.data as { message: Record<string, unknown> }).message;
    assert.strictEqual(m.message_type, 'file', '附件事件为底（file_key 保留下载路径）');
    const c = JSON.parse(String(m.content)) as { file_key?: string; text?: string };
    assert.strictEqual(c.file_key, 'fk1', '附件字段不丢');
    assert.strictEqual(c.text, '这个文档总结一下', '指令塞 content.text');
  }
  // ⑩ 钉钉/飞书网关接线钉
  const dg = fs.readFileSync(new URL('../src/channels/dingtalk-gateway.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/mergeDingtalkBatch/.test(dg) && /ingestText/.test(dg) && /另发来一张图片/.test(dg), '钉钉：聚合器接线+附加式');
  const fg = fs.readFileSync(new URL('../src/channels/feishu-gateway.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/mergeFeishuBatch/.test(fg) && /ingestText/.test(fg) && /另发来一份文件/.test(fg), '飞书：聚合器接线+附加式');
  // ⑪ 个人微信批次合成：指令 text_item 前置 + 附件 items 原样跟随 + 接线钉
  {
    const { mergeWechatBatch } = await import('../src/channels/message-batcher.js');
    const w = mergeWechatBatch([
      { msg: { item_list: [{ text_item: { text: '帮我修改这张图' } }] } },
      { msg: { item_list: [{ image_item: { url: 'https://x/img' } }] } },
    ]);
    assert.deepStrictEqual(w.msg.item_list, [
      { text_item: { text: '帮我修改这张图' } },
      { image_item: { url: 'https://x/img' } },
    ], '指令排在最前，图片附件原样跟随');
    const wv = mergeWechatBatch([
      { msg: { item_list: [{ text_item: { text: '这段录音转文字' } }] } },
      { msg: { item_list: [{ voice_item: { text: '大家好今天开会' } }] } },
    ]);
    assert.deepStrictEqual(wv.msg.item_list, [
      { text_item: { text: '这段录音转文字' } },
      { voice_item: { text: '大家好今天开会' } },
    ], '指令排在最前，语音转写原样跟随');
    const wg = fs.readFileSync(new URL('../src/channels/wechat-gateway.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    assert.ok(/mergeWechatBatch/.test(wg) && /ingestText/.test(wg) && /createSerialQueue/.test(wg), '个人微信：聚合器+串行队列接线');
  }
});

// —— 飞书通道三件套（2026-08-31·通道一致性补齐）：①主动推失败→排队兜底（此前飞书推失败产出只留面板＝丢）；
//    ②下次说话补发+内容哈希去重（与其他三通道同款）；③音频产物→opus 原生语音条（对齐企微·失败退回文件）——
test('飞书三件套：推送失败排队+drain 补发去重+语音条（转码失败退回文件·绝不丢产物）', async () => {
  const gw = fs.readFileSync(new URL('../src/channels/feishu-gateway.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const boot = fs.readFileSync(new URL('../src/server/bootstrap.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  // ① bootstrap：飞书推送失败必须排队（不能 return 了事＝产出只留面板）
  const feishuBranch = boot.match(/if \(output === '飞书'\) \{[\s\S]{0,900}?\n    \}/);
  assert.ok(feishuBranch, 'bootstrap 必须有飞书投递分支');
  assert.ok(/pendingDelivery\.enqueue\(username, 'feishu'/.test(feishuBranch![0]), '飞书推送失败必须 enqueue 排队兜底');
  assert.ok(/new FeishuGateway\([\s\S]{0,4000}?pendingDelivery/.test(boot), '飞书网关必须接入 pendingDelivery 补发队列');
  // ② 网关：drain 补发（has→drainPendingDeliveries→deliverProducts）+ 去重双件 + 无正文补发件带来历说明
  //   T54：消费骨架收口 gateway-drain.drainPendingDeliveries（四网关同源）——引用反解/来历说明文案随骨架进公共件，门禁跟着看公共件。
  const drainCommon = fs.readFileSync(new URL('../src/channels/gateway-drain.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/this\.pending\.has\(ctx\.workspaceKey, 'feishu'\)/.test(gw), '飞书必须检查补发队列');
  assert.ok(/drainPendingDeliveries\(this\.pending, ctx\.workspaceKey, 'feishu'/.test(gw), '飞书必须 drain 补发队列');
  assert.ok(/settlePendingProductBatches\(/.test(drainCommon) && /access: hooks\.mediaAccess/.test(drainCommon), '补发产物必须按本工作区身份走共享详细反解与结算（公共件单一真源）');
  assert.ok(/composePendingItemWithHint/.test(gw) && /早前任务的补发文件/.test(drainCommon), '飞书无正文补发件必须带「来历说明」（与企微同款·文案在公共件）');
  // ③ 语音条：音频产物→toOpus→file_type opus→msg_type audio；任何一步失败退回文件形态（isAudio 块内必有 continue 后的文件兜底）
  assert.ok(/private async toOpus\(/.test(gw), '飞书必须有 toOpus 转码（libopus）');
  assert.ok(/libopus/.test(gw), 'toOpus 必须用 libopus 编码');
  assert.ok(/file_type: 'opus'/.test(gw), '语音条必须按 opus 上传');
  assert.ok(/msg_type: 'audio'/.test(gw), '语音条必须发原生 audio 消息');
  assert.ok(/退回文件形态/.test(gw), '语音条失败必须退回文件形态（绝不丢产物）');
  // ④ 行为级：toOpus 真转码（ffmpeg 在包内·mp3→opus 魔数 OggS 验证）
  //   ——干净环境（CI 干净克隆）没有 ffmpeg（它在 本地多模态/，按设计不入库）：按 weekly-onepager 同款口径
  //   如实跳过并打一行说明（源码钉 ①②③ 照跑），绝不把 spawn ENOENT 当成产品缺陷红（2026-09-14 远端实证过）。
  const { FeishuGateway } = await import('../src/channels/feishu-gateway.js');
  const { ChannelsStore } = await import('../src/channels/store.js');
  const { ffmpegPath } = await import('../src/media/local-multimodal.js');
  const { execFileSync, spawnSync } = await import('node:child_process');
  if (spawnSync(ffmpegPath(), ['-version'], { stdio: 'ignore' }).error) {
    console.log('    （跳过 ④ 真转码：本机没有 ffmpeg——它在 本地多模态/ 按设计不入库，干净克隆里就是没有；源码钉 ①②③ 已照跑）');
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-fs-opus-'));
  try {
    const { Vault } = await import('../src/core/vault.js');
    const gw2 = new FeishuGateway(new ChannelsStore(dir, new Vault(dir)), {} as never);
    const mp3 = path.join(dir, 'tone.mp3');
    execFileSync(ffmpegPath(), ['-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', mp3], { stdio: 'ignore' });
    const opus = await (gw2 as unknown as { toOpus(b: Buffer, n: string): Promise<Buffer | null> }).toOpus(fs.readFileSync(mp3), 'tone.mp3');
    assert.ok(opus && opus.length > 100, 'toOpus 必须产出非空 opus');
    assert.strictEqual(opus!.subarray(0, 4).toString('latin1'), 'OggS', 'opus 必须是 Ogg 封装（飞书 audio 要求）');
    const bad = await (gw2 as unknown as { toOpus(b: Buffer, n: string): Promise<Buffer | null> }).toOpus(Buffer.from('not audio'), 'x.mp3');
    assert.strictEqual(bad, null, '坏音频必须返回 null（退回文件形态）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('专家模式·后端接线源码闸：models/routes 有 GET/POST /expert；五处 spawn(对话/定时/官方网关/个人微信/接口服务) 都下发 expert=resolveExpert；引擎 cli 读 req.expert', () => {
  const routes = fs.readFileSync(new URL('../src/models/routes.ts', import.meta.url), 'utf8');
  assert.match(routes, /r\.get\('\/expert'/, 'GET /expert 回显开关+候选');
  assert.match(routes, /r\.post\('\/expert'/, 'POST /expert 保存设置');
  assert.match(routes, /store\.getExpert\(/, 'GET 走 store.getExpert');
  assert.match(routes, /store\.expertCandidates\(/, '回显带可选模型清单（勾选参与会诊/选汇总模型）');
  assert.match(routes, /store\.setExpert\(/, 'POST 走 store.setExpert');
  // 五处 spawn 全下发 expert（改一处先摸全链：网页对话 / 定时任务 / 官方网关 / 个人微信 / 接口服务 缺一那处就不进专家模式）
  const chat = fs.readFileSync(new URL('../src/chat/routes.ts', import.meta.url), 'utf8');
  assert.match(chat, /expert:\s*translation \? undefined : store\.resolveExpert\(a\.workspaceKey\)/,
    '网页对话按工作区读取专家设置，独立引文翻译不向其他专家发送原文');
  const exec = fs.readFileSync(new URL('../src/jobs/executor.ts', import.meta.url), 'utf8');
  assert.match(exec, /expert:\s*modelStore\.resolveExpert\(username\)/, '定时任务 payload 下发 expert（username＝工作区键、隔离同源）');
  const gw = fs.readFileSync(new URL('../src/channels/gateway-reply.ts', import.meta.url), 'utf8');
  assert.match(gw, /resolveExpert\(workspaceKey\)/, '官方网关（钉钉/飞书/企微/QQ）解析 expert');
  assert.match(gw, /\{\s*providers,\s*expert,/, '官方网关 payload 含 expert 字段');
  const wg = fs.readFileSync(new URL('../src/channels/wechat-gateway.ts', import.meta.url), 'utf8');
  assert.match(wg, /generateGatewayReply\(this\.replyStores\(\), username/, '个人微信 payload 下发 expert（T54 并入公共核心·expert 解析单源在 gateway-reply）');
  const api = fs.readFileSync(new URL('../src/apiservice/routes.ts', import.meta.url), 'utf8');
  assert.match(api, /expert:\s*modelStore\.resolveExpert\(username\)/, '接口服务（/api/v1 OpenAI 兼容）payload 下发 expert——第 5 条注入路，缺了它对外接口就不「和对话窗口一样」进专家模式');
  // 安全红线：定时任务/网关 payload 仍不带任何高危开关（expert 只多做模型调用+注入系统提示，绝不重引入高危工具）
  assert.doesNotMatch(exec.slice(exec.indexOf('const payload: EnginePayload')), /allow_shell|allow_operate|allow_browser/, '定时任务 payload 绝不因专家模式引入高危开关');
  // 引擎侧读取
  const cli = readEngineCliSrc();
  assert.match(cli, /set_expert_mode\(\s*req\.get\("expert"\)/, '引擎 cli 读 req.expert → set_expert_mode');
});

// —— 定时任务 + 接口服务也「和对话窗口一样」用上知识库（RAG）：补齐这两条**同样 spawn 引擎**的路的知识注入 ——
//    此前网页对话 / 官方网关 / 个人微信三条对话路都按当前问题检索本角色知识库（向量优先·回退关键词·并入本人订阅共享标准库）注入「资料」，
//    唯独 定时任务 executor 与 接口服务 routes：只注入了人设+技能+**记忆**，知识库压根没接（deps/签名里连知识库都没有）。于是「根据我的知识库整理一份简报」
//    这类定时任务、以及对接系统走接口的问答，都用不上用户自己的知识库——与用户「定时任务和对话窗口一样」相悖；且和记忆(memory·同属"用户存下来供作答的资料")
//    一比就是**不对称遗漏**（记忆注入了、同类的知识没注入）。这与「共享技能只在网页生效」是同一类"网页做了、别的引擎路没跟上"的跨路漂移。
//    本闸钉死：① 两条路都经 sharedKeyFor 判定共享标准库键、走**同一条** pickKnowledgeForChat（向量优先·回退关键词），命中作「资料」并入记忆桶 memoryFinal；
//    ② 无知识库/未命中→空块→memoryFinal 逐字节等同 memoryBlock（老用户零回归）；③ 两条无人值守/外部路的安全红线不变（payload 仍无任何 allow_* 高危开关·已由各自 payload 闸把守）；
//    ④ bootstrap 真把知识库 + 向量索引接进这两条路。谁把知识注入删了、或让某条路绕开同一条 pickKnowledgeForChat 再各搞一套，跑 npm test 立刻红。
test('知识库⑥·定时任务与接口服务也「和对话窗口一样」注入知识库（补齐两条引擎路·与网页/网关共用同一条 pickKnowledgeForChat·零回归护栏）', async () => {
  // —— Part ① 行为：用这两条路各自的键+查询（username + 任务/末句文本）真调**同一条** pickKnowledgeForChat 能召回本角色知识库条目；不相关/无库→空块（零回归护栏）——
  const kdir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlkb-inject6-'));
  try {
    const kb = new KnowledgeStore(kdir);
    kb.create('alice', { title: '发货时效备注', content: '发货时效方面：所有订单 48 小时内发货，节假日顺延。' });
    // 命中：任务/末句文本作查询、username 作键 → 召回本角色知识条目（正是补齐后两条路调用的那次召回）
    const hit = (await pickKnowledgeForChat(kb, undefined, 'alice', '发货时效是怎样的', [], undefined)).block;
    assert.match(hit, /48 小时内发货/, '定时任务/接口用 username 作键、任务/末句作查询，能召回本角色知识条目');
    // 零回归护栏一：不相关问题→空块（绝不硬塞）
    const miss = (await pickKnowledgeForChat(kb, undefined, 'alice', '今天天气怎么样', [], undefined)).block;
    assert.equal(miss, '', '不相关问题→空块（memoryFinal 逐字节等同 memoryBlock·零回归）');
    // 零回归护栏二：无知识库（缺省 deps knowledge/vectorIndex undefined）→空块
    const noKb = (await pickKnowledgeForChat(undefined, undefined, 'alice', '发货时效', [], undefined)).block;
    assert.equal(noKb, '', '无知识库（缺省 deps）→空块·退回旧裸行为');
  } finally {
    fs.rmSync(kdir, { recursive: true, force: true });
  }

  // —— Part ② 源码闸：定时任务 executor + 接口服务 routes 都经**统一知识网关**（gatewayAssemble·阶段1 起唯一契约）把知识并进记忆桶 memoryFinal ——
  const sites: Array<[string, string, RegExp]> = [
    // C16：作用域对象后来会长出可选字段（如本轮那条链的 ctxWindow），故 channel 之后放开到「本对象内的其余字段」——
    //   要钉的是「account/workspaceKey 都用 username、查询用任务原文/末句、且走网关」，不是那个对象一个字都不许多。
    // 2026-09-28：查询词可以是 turnKbQuery(任务原文)——它只在「检查系统本身」的一轮给空（不预取、要用就调 search_knowledge），其余与原文逐字相同；
    //   行为由 unit/selfcheck-0928-g1.test.ts 钉着（检查系统本身给空、平常照旧、短追问照旧带上一句）。
    ['../src/jobs/executor.ts', '定时任务', /gatewayAssemble\(\{ knowledge, vectorIndex \}, \{ account: username, workspaceKey: username, channel: 'job'[^}]*\}, (?:job\.prompt|turnKbQuery\(job\.prompt, ''\))\)/],
    // 2026-09-25：检索用 kbQuery＝调用方最后一句 queryText，只有短追问才带上调用方传来的上一句（与网页对话同一把尺）——来历与调用一起钉
    ['../src/apiservice/routes.ts', '接口服务', /const previousQuery = prevUserTextOf\(messages\);\s*const kbQuery = turnKbQuery\(queryText, previousQuery\);(?:[ \t]*\/\/[^\n]*)?\s*const kbBlock = \(await gatewayAssemble\(\{ knowledge, vectorIndex \}, \{ account: username, workspaceKey: username, channel: 'api'[^}]*\}, kbQuery\)/],
  ];
  for (const [rel, label, rePick] of sites) {
    const src = fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
    // 2026-09-16：定时任务把「存入知识库」也经同一个网关落库（gatewayCreateEntry），同一行 import 会多一个名字——
    //   要钉的是「gatewayAssemble 从统一知识网关模块引入」，不是这一行一个名字都不许多（断言条数不变）。
    assert.match(src, /import \{[^}]*\bgatewayAssemble\b[^}]*\} from '\.\.\/knowledge\/gateway\.js'/, `${label} 复用**统一知识网关**（gatewayAssemble·绝不另起一套）`);
    assert.doesNotMatch(src, /pickKnowledgeForChat\(|sharedKeyFor\(/, `${label} 不得绕过网关直调装配/自算共享键（统一知识网关·阶段1 收口）`);
    assert.match(src, rePick, `${label} 用 username 作账号与工作区键、任务/末句作查询走**统一知识网关**（向量优先·回退关键词·vectorIndex 缺省→回退关键词）`);
    assert.match(src, /\{ tier: 'knowledge', text: kbBlock \|\| '' \}/, `${label} 知识独立中高档（阶段2·§10.3 不把知识并入记忆层）；无命中→空串零回归`);
    assert.match(src, /recombineMemoryTiers\(budgeted\.byTier\)/, `${label} 仲裁后按原次序重组回 memory 字段（passthrough 逐字节零回归·与网页/网关同口径）`);
  }

  // —— ③ bootstrap 真把知识库 + 向量索引接进这两条路（缺则 knowledge/vectorIndex 恒 undefined、退回旧行为·零回归）——
  const boot = fs.readFileSync(new URL('../src/server/bootstrap.ts', import.meta.url), 'utf8');
  const execIdx = boot.indexOf('createJobExecutor(modelStore, memoryStore');
  const execBlock = boot.slice(execIdx, boot.indexOf('jobScheduler.start', execIdx));
  assert.match(execBlock, /knowledge:\s*knowledgeStore/, 'bootstrap 把知识库接进定时任务装配（否则到点用不上知识库）');
  assert.match(execBlock, /vectorIndex:\s*knowledgeVec/, 'bootstrap 把向量索引接进定时任务装配（语义检索·回退关键词）');
  assert.match(boot, /createOpenAICompatRouter\([^)]*\bknowledgeStore,\s*knowledgeVec[,)]/, 'bootstrap 把知识库+向量索引接进接口服务（否则接口问答用不上知识库）'); // T131 起其后还追加了 usageStore
});

// —— 语音合成出音频（文字→语音大模型→真人声 mp3）在 对话 / 外部通道 / 定时任务 三处都可用（用户 2026-07-03「语音合成出音频」）——
//    机理：make_speech 工具只在后端**注入了语音模型 speechGen** 时才暴露给模型（gated=speech）；三处任一漏传 speechGen，那处就"念不出声"。
//    这条闸把三处的注入 + 引擎侧开关 + 工具本体钉死——改一处先摸全链：谁把某处的 speechGen 摘了、或引擎不再据它开工具/换掉 tool_make_speech，跑 npm test 立刻红。
//    （音频生成本身＝引擎 tts.generate_speech，已由 e2e:tts 真连平台产出真 mp3 证过；此处只钉"三处都把这能力开给模型"。）
test('语音合成出音频·三处全链源码闸（对话/外部通道/定时任务 都注入 speechGen → 引擎据它暴露 make_speech 出真人声 mp3）', () => {
  // ① 网页对话：解析当前生效语音模型 + 进 chat 引擎 payload
  const routes = fs.readFileSync(new URL('../src/chat/routes.ts', import.meta.url), 'utf8');
  assert.match(routes, /selectedMedia\.generation\(\)/, '对话：解析当前生效的语音模型 speechGen');
  assert.match(routes, /payload:\s*\{[^\n]*\bspeechGen\b/, '对话：speechGen 进 chat 引擎 payload（否则网页对话里 make_speech 不暴露）');
  // ② 外部通道：企微/钉钉/飞书共用 gateway-reply，个人微信自有一条——都注入 speechGen
  const gwReply = fs.readFileSync(new URL('../src/channels/gateway-reply.ts', import.meta.url), 'utf8');
  assert.match(gwReply, /selectedMedia\.generation\(/, '外部通道（企微/钉钉/飞书）：构造 speechGen');
  assert.match(gwReply, /runEngineChat\)?\(\s*\{[^\n]*\bspeechGen\b/, '外部通道：speechGen 进网关引擎 payload');
  const wechat = fs.readFileSync(new URL('../src/channels/wechat-gateway.ts', import.meta.url), 'utf8');
  assert.match(wechat, /generateGatewayReply\(this\.replyStores\(\), username/, '个人微信：构造 speechGen（T54 并入公共核心·构造/进 payload 单源在 gateway-reply）');
  // ③ 定时任务：执行器也注入 speechGen（无人值守也能"把产出念成语音"；到点回投当前对话窗口即出可下载 mp3 卡片）
  const exec = fs.readFileSync(new URL('../src/jobs/executor.ts', import.meta.url), 'utf8');
  assert.match(exec, /\.\.\.mediaForTurn\(modelStore,\s*username\)\.generation\(\)/, '定时任务：执行器注入 speechGen');
  // ④ 引擎侧：据 speechGen 开 make_speech 工具、工具真出 mp3 文件卡片
  const cli = readEngineCliSrc();
  assert.match(cli, /set_speech_gen\(req\.get\("speechGen"\)\)/, '引擎：据 payload.speechGen 设语音模型上下文');
  const etools = readEngineToolsSrc();
  assert.match(etools, /"make_speech":\s*\{/, '引擎：make_speech 工具在册');
  assert.match(etools, /"gated":\s*"speech"/, '引擎：make_speech 仅在注入语音模型时暴露（gated=speech）');
  assert.match(etools, /"execute":\s*tool_make_speech/, '引擎：make_speech 绑到 tool_make_speech（真出 mp3 下载卡片）');
});

// —— 生3D 出模型文件（图/文 → 3D 大模型 → 可下载 .glb）在 对话 / 外部通道 / 个人微信 / 定时任务 / 接口服务 五处都可用（用户 2026-07-10 真机开通豆包 Seed3D）——
//    机理：make_3d 工具只在后端**注入了 3D 模型 threedGen** 时才暴露给模型（gated=threed）；五处任一漏传 threedGen，那处就"做不了3D"。
//    这条闸把五处的注入 + 引擎侧开关 + 工具本体钉死——改一处先摸全链：谁把某处的 threedGen 摘了、或引擎不再据它开工具/换掉 tool_make_3d，跑 npm test 立刻红。
//    （3D 文件生成本身＝引擎 threed.generate_3d，与视频共用火山方舟异步端点、已由 test_threed_base_url_normalize 钉死请求格式与取回逻辑；此处只钉"五处都把这能力开给模型"。）
test('生3D出模型·五处全链源码闸（对话/外部通道/个人微信/定时任务/接口服务 都注入 threedGen → 引擎据它暴露 make_3d 出可下载 .glb）', () => {
  // ① 网页对话：解析当前生效 3D 模型 + 进 chat 引擎 payload
  const routes = fs.readFileSync(new URL('../src/chat/routes.ts', import.meta.url), 'utf8');
  assert.match(routes, /selectedMedia\.generation\(\)/, '对话：解析当前生效的 3D 模型 threedGen');
  assert.match(routes, /payload:\s*\{[^\n]*\bthreedGen\b/, '对话：threedGen 进 chat 引擎 payload（否则网页对话里 make_3d 不暴露）');
  // ② 外部通道：企微/钉钉/飞书共用 gateway-reply，个人微信自有一条——都注入 threedGen
  const gwReply = fs.readFileSync(new URL('../src/channels/gateway-reply.ts', import.meta.url), 'utf8');
  assert.match(gwReply, /selectedMedia\.generation\(/, '外部通道（企微/钉钉/飞书）：构造 threedGen');
  assert.match(gwReply, /runEngineChat\)?\(\s*\{[^\n]*\bthreedGen\b/, '外部通道：threedGen 进网关引擎 payload');
  const wechat = fs.readFileSync(new URL('../src/channels/wechat-gateway.ts', import.meta.url), 'utf8');
  assert.match(wechat, /generateGatewayReply\(this\.replyStores\(\), username/, '个人微信：构造 threedGen（T54 并入公共核心·构造/进 payload 单源在 gateway-reply）');
  // ③ 定时任务：执行器也注入 threedGen（无人值守也能"到点做个3D模型"；到点回投当前对话窗口即出可下载 .glb 卡片）
  const exec = fs.readFileSync(new URL('../src/jobs/executor.ts', import.meta.url), 'utf8');
  assert.match(exec, /\.\.\.mediaForTurn\(modelStore,\s*username\)\.generation\(\)/, '定时任务：执行器注入 threedGen');
  // ④ 接口服务：对外 API 也注入 threedGen（与定时任务同源 build*Gen、同口径，绝不另写一套 3D 模型解析）
  const api = fs.readFileSync(new URL('../src/apiservice/routes.ts', import.meta.url), 'utf8');
  assert.match(api, /\.\.\.mediaForTurn\(modelStore,\s*username\)\.generation\(\)/, '接口服务：payload 下发 threedGen（对外 API 也能生3D）');
  // ⑤ 引擎侧：据 threedGen 开 make_3d 工具、工具真出 .glb 文件卡片
  const cli = readEngineCliSrc();
  assert.match(cli, /set_threed_gen\(req\.get\("threedGen"\)\)/, '引擎：据 payload.threedGen 设 3D 模型上下文');
  const etools = readEngineToolsSrc();
  assert.match(etools, /"make_3d":\s*\{/, '引擎：make_3d 工具在册');
  assert.match(etools, /"gated":\s*"threed"/, '引擎：make_3d 仅在注入 3D 模型时暴露（gated=threed）');
  assert.match(etools, /"execute":\s*tool_make_3d/, '引擎：make_3d 绑到 tool_make_3d（真出 .glb 下载卡片）');
});

// —— 企微官方机器人通道：用户 2026-06-23 明令「只回一对一好友、排除群信息」 ——
//    handleMessage 在 msgid 去重之后、生成回复之前，用 isGroupChat(msg.chattype) 把群消息直接跳过。
//    这条把"排除群"的判定钉死：群聊一律 true（不回）、私聊/单聊/缺省一律 false（要回）。
//    AI 若在群里乱回，既打扰所有人又招企微风控——这是产品级红线，不许被悄悄改回去。
test('企微排除群信息：isGroupChat 群聊 true、单聊/私聊/缺省 false（大小写与含 group 子串都算群）', () => {
  // ① 纯判定：含 group（任何大小写）＝群聊；single / 缺省 / 空＝一对一
  assert.equal(isGroupChat('group'), true, 'group 必须判为群聊（不自动回）');
  assert.equal(isGroupChat('Group'), true, '大小写不敏感：Group 也是群聊');
  assert.equal(isGroupChat('single'), false, 'single（单聊）必须判为一对一（要回）');
  assert.equal(isGroupChat(undefined), false, '缺省 chattype（私聊回调常缺省）按一对一处理，绝不漏回好友');
  assert.equal(isGroupChat(''), false, '空字符串按一对一处理');
  // ② 端到端：真实回调帧 parse 出来的 chattype 必须能驱动正确的"跳过群 / 回好友"决策
  const groupFrame = { cmd: 'aibot_msg_callback', body: { msgid: 'm1', chattype: 'group', from: { userid: 'u1' }, msgtype: 'text', text: { content: '在群里@了机器人' } } };
  const singleFrame = { cmd: 'aibot_msg_callback', body: { msgid: 'm2', chattype: 'single', from: { userid: 'u2' }, msgtype: 'text', text: { content: '好友私聊' } } };
  const gm = parseBotMessage(groupFrame as never);
  const sm = parseBotMessage(singleFrame as never);
  assert.ok(gm && sm, '两条回调帧都应能解析出机器人消息对象');
  assert.equal(isGroupChat(gm!.chattype), true, '群聊帧解析后必须被判为群聊→跳过');
  assert.equal(isGroupChat(sm!.chattype), false, '单聊帧解析后必须被判为一对一→自动回复');
});

// —— 官方网关·绝不静默（#313 根因修复钉死）：generateGatewayReply 是企微/钉钉/飞书共用回复内核，
//    其契约是「错误经 error 字段返回、绝不抛」。三个官方网关都是裸 await + `if (r.error && !r.text)` 告知用户；
//    一旦内核抛出（引擎/RAG/服务商装配任一处 reject），企微好友的流式占位帧『正在思考…』就永远收不到 finish、
//    好友被永久卡住（钉钉/飞书则彻底静默）——属"绝不静默"红线。修法＝内核改私有 *CoreImpl、公开入口薄包 try/catch
//    把任何抛出收成 {error} 返回。这条测试用"一进去就炸的 store"模拟内核抛错，钉死「绝不 reject、必返 {error}」，
//    不许谁把那层兜底删掉/把 CoreImpl 直接导出，让好友重新卡回"正在思考"。
test('官方网关绝不静默：generateGatewayReply 内核抛错也必兜成 {error} 返回、绝不 reject（防好友永远卡"正在思考"）', async () => {
  // 造一个会抛的 store：内核第一步就调 modelStore.getConfig —— 让它一进去就炸，模拟引擎/检索/装配链任一处 reject。
  const throwingStores = {
    modelStore: { getConfig() { throw new Error('boom：模拟内核装配抛错'); } },
  } as unknown as Parameters<typeof generateGatewayReply>[0];
  let threw = false;
  let r: Awaited<ReturnType<typeof generateGatewayReply>> | undefined;
  try {
    r = await generateGatewayReply(throwingStores, 'wk', 'ch', '你好', '场景');
  } catch {
    threw = true; // 一旦走到这里就说明兜底被删了——裸 await 的网关会把好友永远卡在"正在思考"
  }
  assert.equal(threw, false, '内核抛错时公开入口绝不能 reject（reject 会让裸 await 的网关把好友永远卡在"正在思考"）');
  assert.ok(r && typeof r === 'object', '必须 resolve 出一个结果对象');
  assert.ok(r!.error && r!.error.length > 0, '内核抛错时必须经 error 字段如实返回原因（绝不静默吞掉）');
  assert.equal(r!.text, '', '抛错时正文必须为空——好友据 r.error && !r.text 收到诚实失败回执、并 finish 掉占位帧');
});

// —— 知识库评审修复⑦门禁（2026-08-23 文档主张⑦属实）：协作群聊接统一知识装配 ——
//   原先 groupchat 全链零知识引用（AI 成员对用户知识库「看不见」）。钉死三处接线：路由收 knowledge/vec、
//   后台按触发消息走统一知识网关（gatewayAssemble·共享判定收口网关内）、run.ts 把装配块注入成员上下文。
test('知识库评审修复⑦：协作群聊接统一知识装配（与单聊/外部通道同一条统一知识网关）', () => {
  const routes = fs.readFileSync(new URL('../src/groupchat/routes.ts', import.meta.url), 'utf8');
  assert.match(routes, /knowledge\?: KnowledgeStore/, 'createGroupChatRouter 必须收 knowledge');
  assert.match(routes, /knowledgeVec\?: KnowledgeVectorIndex/, 'createGroupChatRouter 必须收 knowledgeVec');
  // 2026-09-25：kbQuery＝触发消息，只有短追问才带上**这位发言人自己**的上一句（groupKbQuery·行为测试在 unit/channel-followup-kb）——来历与调用一起钉
  assert.match(routes, /const kbQuery = groupKbQuery\(messagesStore\.list\(a\.username, room\.id, 50\), fromName, text\);[\s\S]{0,600}?gatewayAssemble\(\{ knowledge, vectorIndex: knowledgeVec \}, \{ account: a\.username, workspaceKey: a\.workspaceKey, channel: 'groupchat'(?:, ctxWindow)? \}, kbQuery\)/, '群聊必须按触发消息走统一知识网关（同单聊口径·2026-09-16 起带上模型窗口，与其余入口对齐）');
  assert.doesNotMatch(routes, /pickKnowledgeForChat\(|sharedKeyFor\(/, '群聊不得绕过网关直调装配/自算共享键（阶段1 收口）');
  assert.match(routes, /knowledgeBlock,\s*\n/, '装配块必须传进 generateGroupReplies');
  const run = fs.readFileSync(new URL('../src/groupchat/run.ts', import.meta.url), 'utf8');
  assert.match(run, /knowledgeBlock\?: string;/, 'generateGroupReplies 必须收 knowledgeBlock');
  assert.match(run, /【群聊记录】/, '知识资料与群聊记录必须分区标注注入');
  const boot = fs.readFileSync(new URL('../src/server/bootstrap.ts', import.meta.url), 'utf8');
  assert.match(boot, /createGroupChatRouter\(groupChatStore, groupMessagesStore, modelStore, personaStore, knowledgeStore, knowledgeVec[,)]/, 'bootstrap 挂载必须把 knowledgeStore/knowledgeVec 传进群聊路由'); // T131 起其后还追加了 usageStore
});

// —— 统一知识网关收口总闸（《知识库能力升级与优化方案》阶段1·2026-08-23 开工）：七路入口只经网关、共享判定只在网关内 ——
//   文档§5.1「所有入口只调用这一套查询契约，禁止入口自行拼装知识上下文」+§11.1「统一执行作用域」。
//   钉死：① 七路入口各自带通道标签调 gatewayAssemble；② 入口文件绝无 pickKnowledgeForChat(/sharedKeyFor( 直调（绕过网关当场红）；
//   ③ 网关内部就是 assemble 那份唯一实现（sharedKeyFor+pickKnowledgeForChat 这对搭档只在 gateway.ts 出现一次）；
//   ④ 作用域三分量齐全（account/workspaceKey/channel——订阅跟人、知识跟角色空间、通道只作审计口径）。
test('统一知识网关（阶段1）：七路入口全部只经 gatewayAssemble、共享判定收口网关内、入口零直调', () => {
  const read = (p: string): string => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
  const entries: Array<[string, string]> = [
    ['../src/chat/routes.ts', "channel: 'web'"],
    ['../src/apiservice/routes.ts', "channel: 'api'"],
    ['../src/groupchat/routes.ts', "channel: 'groupchat'"],
    // T54：个人微信的知识装配并入 gateway-reply（由 channel: 'channels' 那条盯住）——微信文件不再直调。
    ['../src/channels/gateway-reply.ts', "channel: 'channels'"],
    ['../src/jobs/executor.ts', "channel: 'job'"],
    ['../src/studio/routes.ts', "channel: 'studio'"],
  ];
  for (const [rel, tag] of entries) {
    const src = read(rel);
    assert.match(src, /gatewayAssemble\(/, `${rel} 必须经统一知识网关装配知识`);
    assert.ok(src.includes(tag), `${rel} 必须带通道标签 ${tag}（审计/诊断口径）`);
    assert.doesNotMatch(src, /pickKnowledgeForChat\(|sharedKeyFor\(/, `${rel} 不得绕过网关直调装配/自算共享键`);
  }
  // chat/routes.ts 的 re-export 是给既有门禁按原路径引用的（零回归），不算直调；但调用面必须只有网关。
  const chat = read('../src/chat/routes.ts');
  assert.doesNotMatch(chat.replace(/export \{ pickKnowledgeForChat, buildKnowledgeBlock \};?/, ''), /pickKnowledgeForChat\(/, '网页端除 re-export 外不得直调 pickKnowledgeForChat');
  // 网关内部契约唯一性
  const gw = read('../src/knowledge/gateway.ts');
  assert.match(gw, /pickKnowledgeForChat\(\s*deps\.knowledge,\s*deps\.vectorIndex,\s*scope\.workspaceKey/, '网关必须以 workspaceKey 检索角色空间');
  assert.match(gw, /sharedKeyFor\(deps\.knowledge, scope\.account\)/, '共享库判定必须按 account（跟人走）且只在网关内');
  assert.match(gw, /channel: KnowledgeChannel/, '作用域必须带通道分量');
});

// —— 统一知识网关·写入侧收口闸（阶段1 第二刀·2026-08-23）：运行时入库只经 gatewayCreateEntry ——
//   四条摄取链（文件夹整理/聊天记录整理/汇编导入/对话确认入库）此前各抄一遍「create + isVectorEnabled + indexEntry」，
//   正是「同一逻辑多处漂移」温床。钉死：四链都走网关写入契约、绝不直调 knowledge.create 自拼索引；
//   网关内索引一律按实际落库正文（entry.content）。（seed/seeder 为装机播种、非运行时入口，不在此闸范围。）
test('统一知识网关（阶段1·写入侧）：四条摄取链只经网关分块写入落库+索引、零直调自拼', () => {
  const read = (p: string): string => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
  const chains: Array<[string, string]> = [
    ['../src/kbtask/executor.ts', "channel: 'kbtask'"],
    ['../src/chatlog/executor.ts', "channel: 'chatlog'"],
    ['../src/kbcompile/executor.ts', "channel: 'kbcompile'"],
    ['../src/chat/jobs.ts', "channel: 'web'"],
  ];
  for (const [rel, tag] of chains) {
    const src = rel.endsWith('/chat/jobs.ts') ? readChatJobsSrc() : read(rel);
    assert.match(src, /gatewayCreateEntries\(/, `${rel} 必须经统一知识网关分块写入契约落库`);
    assert.ok(src.includes(tag), `${rel} 写入必须带通道标签 ${tag}`);
    assert.doesNotMatch(src, /this\.knowledge\.create\(/, `${rel} 不得绕过网关直调 knowledge.create（统一写入契约）`);
  }
  // 网关写入契约的唯一性：create 按 workspaceKey、索引按实际落库正文、向量开启才索引
  const gw = read('../src/knowledge/gateway.ts');
  assert.match(gw, /deps\.knowledge\.create\(scope\.workspaceKey/, '网关写入必须按角色空间落库');
  // 2026-09-21 起索引正文＝indexTextOf(entry.title, entry.content)（【标题】\n 正文·上下文化切块）：仍只来自已落库的 entry 字段，绝不索引没存进去的内容
  assert.match(gw, /indexEntry\(scope\.workspaceKey, entry\.id, (entry\.content|indexTextOf\(entry\.title, entry\.content\))\)/, '网关索引必须按实际落库正文（entry.content 或其标题前缀形 indexTextOf(entry.title, entry.content)）');
  assert.match(gw, /isVectorEnabled\(scope\.workspaceKey\)/, '开了向量检索才自动索引（与面板入库同口径）');
});

// —— 阶段2 第二刀闸（2026-08-23）：文档级多样化 + 精确引用锚点接线钉死 ——
test('阶段2 第二刀：同条目限流常量 + 来源锚点（entryId 恒带、revSeq 接了事实仓库才带）+ bootstrap 绑定事实仓库进网关', () => {
  const read = (p: string): string => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
  const asm = read('../src/knowledge/assemble.ts');
  assert.match(asm, /MAX_CHUNKS_PER_ENTRY = 2/, '文档级多样化：同一条目最多 2 块入选（§9.2 防长文档挤占全部上下文）');
  assert.match(asm, /const diverse = kept\.filter/, '语义路必须做同条目限流');
  assert.match(asm, /entryId\?: string;/, '来源清单必须带条目 id（禁止只引用标题·§6.1 规则4）');
  assert.match(asm, /revSeq\?: number;/, '来源清单必须支持修订号锚点（「条目#第几版」·§10.2）');
  assert.match(asm, /facts\.docOf\(c\.entryId\)\?\.revisions\.at\(-1\)\?\.seq/, '修订号必须取事实仓库最新版');
  // 阶段2 第三刀（§9.1）：多路召回 RRF 融合钉死——两路并行、按条目聚合、融合分排序
  assert.match(asm, /const \{ results: kw \} = knowledge\.retrieveForChat\(key, q, limit\)/, '向量路命中后必须并行跑关键词路（多路召回）');
  assert.match(asm, /fused \+= 1 \/ \(60 \+ i\)/, '两路都中必须 RRF 融合分加倍（排名级融合·不比raw分）');
  assert.match(asm, /fused\.set\(c\.entryId \|\| ''/, '融合必须按条目聚合（§9.2 先聚合再入选）');
  const gw = read('../src/knowledge/gateway.ts');
  assert.match(gw, /setKnowledgeFactStore/, '网关必须提供事实仓库绑定（七路入口零改动获得锚点）');
  const boot = read('../src/server/bootstrap.ts');
  assert.match(boot, /setKnowledgeFactStore\(knowledgeFacts\)/, 'bootstrap 必须把事实仓库绑进网关');
});

// —— 微信文本/回复装配族拆出 channels/wechat-text.ts（2026-08-23）——
//   iLink 协议头、引擎失败人话回复、消息文本抽取、Markdown→纯文本（先剥思考块）、长文分段（多字节字符不截断）——
//   纯函数族从 wechat-gateway.ts 平移；gateway 保留网关类（收发/重连/媒体）并再导出（钉钉/飞书/企微/gateway-reply 等消费方路径不变）。
test('微信文本装配族拆出 wechat-text.ts：gateway 再导出完整 + 纯函数零网关依赖 + 协议版本钉死（2026-08-23）', () => {
  const gw = fs.readFileSync(new URL('../src/channels/wechat-gateway.ts', import.meta.url), 'utf8');
  const tx = fs.readFileSync(new URL('../src/channels/wechat-text.ts', import.meta.url), 'utf8');
  // ① gateway 再导出（六方消费方 import 路径不变；ILINK_BASE 2026-08-30 归位 wechat-text 并随族再导出）
  assert.match(gw, /export \{ wechatEngineFailureReply, ilinkHeaders, baseInfo, ILINK_BASE, markdownToPlain, chunkText, CHANNEL_VERSION, BOT_AGENT \} from '\.\/wechat-text\.js'/, 'gateway 必须再导出文本族全家+协议常量（钉钉/飞书/企微/gateway-reply 等消费方路径不变）');
  assert.match(tx, /export const ILINK_BASE = 'https:\/\/ilinkai\.weixin\.qq\.com';/, 'ILINK_BASE 单源在 wechat-text（协议常量归协议族·断 wechat-gateway↔wechat-media 互引）');
  // ② 本体与语义：markdownToPlain 先剥思考块再转纯文本（微信里绝不露 <think>）；chunkText 多字节不截断
  assert.match(tx, /let s = stripThink\(String\(md \?\? ''\)\)/, 'markdownToPlain 必须先 stripThink 再转纯文本（思考过程绝不发进微信）');
  assert.match(tx, /export const CHANNEL_VERSION = '2\.4\.4';/, 'iLink 渠道协议版本必须钉死 2.4.4（对端按此握手）');
  // ③ 纯函数：不挂网关类/不碰盘/不联网
  assert.ok(!/class WechatGateway/.test(tx) && !/node:fs/.test(tx) && !/fetch\(/.test(tx), 'wechat-text 必须纯函数（不挂网关类·不碰盘·不联网）');
});

// 防回退·源码门禁：钉死那几处嘴上说"桌面"的话术不再硬写死、而是走 alsoAvailableHint / savePhrase 按部署模式与实际落点说。
test('防回退·源码门禁：音频逐字稿话术走 savePhrase、微信失败兜底话术走 alsoAvailableHint（不再硬写"保存到桌面"）', () => {
  const jobsSrc = readChatJobsSrc(); // 2026-08-24 media-prep 合并读（媒体预处理族随迁）
  assert.match(jobsSrc, /savePhrase/, '音频逐字稿告知/完成话术必须按实际落点（savePhrase）说');
  assert.doesNotMatch(
    jobsSrc,
    /saveTo \? '，已保存到桌面'/,
    '音频"完成"话术不许再按意图硬写"已保存到桌面"（云端会谎称）',
  );
  const wechatSrc = fs.readFileSync(new URL('../src/channels/wechat-gateway.ts', import.meta.url), 'utf8');
  assert.match(wechatSrc, /alsoAvailableHint\(\)/, '微信发送失败的兜底话术必须走 alsoAvailableHint（云端不说"你电脑桌面"）');
  assert.doesNotMatch(wechatSrc, /已存到你电脑桌面/, '微信兜底话术不许再硬写"已存到你电脑桌面"');
});

test('markdownToPlain 防御性剥离 <think>：微信纯文本里也绝不漏出思考过程', () => {
  const out = markdownToPlain('# 标题\n<think>内心独白</think>\n**正文**内容');
  assert.doesNotMatch(out, /think|内心独白/, '微信纯文本转换也必须先剥掉 <think>（防御性兜底）');
  assert.match(out, /正文内容/, '正文要保留');
});

// 防回退·源码门禁：钉死四个「累积引擎成品文本→交付真人」的出口都过了 stripThink，不许谁悄悄改回原样吐出。
test('防回退·源码门禁：四个成品出口都剥离思考过程(stripThink)', () => {
  const wx = fs.readFileSync(new URL('../src/channels/engine-chat.ts', import.meta.url), 'utf8'); // 2026-08-30 引擎对话驱动族从 wechat-gateway 拆到 engine-chat（单源未变·只换了住址）
  // runEngineChat 收尾把 stripThink(text) 算一次存进 cleaned，交付的 text 就是 cleaned（DRY·同一份剥离后的成品既判有无产出也作交付）。
  assert.match(wx, /const cleaned\s*=\s*stripThink\(text\)/, '微信/外部通道 runEngineChat 收尾必须先 stripThink(text)');
  assert.match(wx, /resolve\(\{\s*text:\s*cleaned\b/, '微信/外部通道 runEngineChat 交付的 text 必须是剥离思考后的 cleaned');
  const api = fs.readFileSync(new URL('../src/apiservice/routes.ts', import.meta.url), 'utf8');
  // 接口服务同理：stripThink(text) 算一次存进 out，交付 text 即 out（既判有无产出也作交付·DRY）。
  assert.match(api, /const out\s*=\s*stripThink\(text\)/, '接口服务成品答复必须先 stripThink(text)');
  // 2026-10-18：接口服务收尾多了一个统一出口 finish（在它里面记一行带 traceId 的日志再 resolve），
  //   交付的仍是同一个 out——断言跟着钉到 finish 上，强度不变（谁把 stripThink 拿掉、或绕过它直接 resolve 原 text，照样红）。
  assert.match(api, /finish\(\{\s*text:\s*out\b/, '接口服务交付的 text 必须是剥离思考后的 out');
  const er = fs.readFileSync(new URL('../src/core/engine-run.ts', import.meta.url), 'utf8');
  assert.match(er, /stripThink\(r\.text\)/, 'engine-run 唯一出口 finish 必须 stripThink(r.text)');
  const ex = fs.readFileSync(new URL('../src/jobs/executor.ts', import.meta.url), 'utf8');
  assert.match(ex, /stripThink\(text\)/, '定时任务摘要/全文必须 stripThink(text)');
});

test('共享闸·acquireEngineSlot 真的在那唯一的闸上占/还名额（接口/外部通道/定时任务都走这条）', async () => {
  const gate = sharedEngineGate();
  const before = gate.activeCount;
  const rel = await acquireEngineSlot('共享闸-测试用户');
  assert.equal(gate.activeCount, before + 1, '拿到名额后，共享闸的在跑数应 +1');
  assert.equal(gate.runningFor('共享闸-测试用户'), 1, '该 key 名下占用应为 1');
  rel();
  assert.equal(gate.activeCount, before, '归还后回到原值（绝不泄漏）');
  rel(); // 幂等：多还一次无副作用
  assert.equal(gate.activeCount, before, '重复归还不会把名额错误多放');
});

// —— 「发我微信」选品逻辑 recentWechatTargets 收拢成独立小件并真跑钉死（补真跑校验·安全相关）——
//   「发我微信」那一下、到底把 PPT/表格/Word/PDF/图片/视频里的哪一份/哪几份投给对方——选错＝把别的对话的文档、
//   或不该外发的产物，实打实发到某个人手里。规则四条、命中即止（顺序即语义）：①点了类型→每种取最近一份·点多种「多份一起发」
//   ②说「都/全部」→全发 ③点名→按基名匹配 ④都不沾→兜底最近一份。此前单独嵌在对话主视图、没有任何自动体检——
//   谁把某条规则的关键词或先后顺序悄悄一动（比如把兜底提到点名前、或漏掉「PPT和表格」多份一起发那条修过的坑），
//   这个安全相关的坑就可能无声复发。收拢到 utils 后真 import 跑钉死。改坏任一条＝当场红灯。
test('「发我微信」选品 recentWechatTargets：非该意图/无产物→不发·点多类型一起发·点名胜过最近·只收同源图不漏发 base64（补真跑校验·安全）', async () => {
  const { recentWechatTargets, SEND_TO_WECHAT_RE, normDocExt } = await import('../../frontend/src/utils/wechatTargets.js');

  // ① 非「发我微信」意图 → 一律不发（绝不无中生有把产物投出去）
  assert.deepEqual(
    recentWechatTargets([{ role: 'assistant', content: '', docs: [{ url: '/api/media/a.pptx', name: 'x.pptx', ext: 'pptx' }] }], '帮我把这个方案再润色一下'),
    [],
    '不是发我微信意图 → []',
  );
  assert.ok(SEND_TO_WECHAT_RE.test('把PPT发我微信') && !SEND_TO_WECHAT_RE.test('发个朋友圈'), 'SEND_TO_WECHAT_RE 认「发我微信」、不误伤「发个朋友圈」');

  // ② 本对话没有任何产物 → []（后端按旧逻辑兜底，绝不瞎发）
  assert.deepEqual(recentWechatTargets([{ role: 'user', content: '发我微信' }], '发我微信'), [], '无产物 → []');

  // ③ 点了多种类型「PPT和表格」→ 多份一起发（★用户踩坑：以前只发最新那一份、漏发其它）
  const twoDocs = [
    {
      role: 'assistant',
      content: '',
      docs: [
        { url: '/api/media/a.pptx', name: '季度汇报.pptx', ext: 'pptx' },
        { url: '/api/media/b.xlsx', name: '销售明细.xlsx', ext: 'xlsx' },
      ],
    },
  ];
  const both = recentWechatTargets(twoDocs, '把PPT和表格发我微信');
  assert.equal(both.length, 2, '点了 PPT 和表格 → 两份一起发（不漏发）');
  assert.ok(both.some((x) => x.name === '季度汇报.pptx') && both.some((x) => x.name === '销售明细.xlsx'), '两份正好是 PPT 与表格');

  // ④ 只点一种类型「PPT」→ 只发 PPT 那一份（不把表格也捎带上）
  const onlyPpt = recentWechatTargets(twoDocs, '把PPT发我微信');
  assert.equal(onlyPpt.length, 1, '只点 PPT → 只发一份');
  assert.equal(onlyPpt[0].name, '季度汇报.pptx', '发的正是 PPT');

  // ⑤ 点名（基名）胜过「最近一份」：更早生成但被点名的那份优先，绝不错发成最新那份
  const named = [
    { role: 'assistant', content: '', docs: [{ url: '/api/media/r.docx', name: '年度总结报告.docx', ext: 'docx' }] },
    { role: 'assistant', content: '', docs: [{ url: '/api/media/o.docx', name: '其它材料.docx', ext: 'docx' }] },
  ];
  const byName = recentWechatTargets(named, '把年度总结报告发我微信');
  assert.equal(byName.length, 1, '点名 → 只发那一份');
  assert.equal(byName[0].name, '年度总结报告.docx', '点名命中较早那份，胜过「最近一份」的其它材料');

  // ⑥ 兜底：没点类型/没说全部/没点名 → 只发最近一份（此处最近＝其它材料）
  assert.deepEqual(recentWechatTargets(named, '把年度总结报告.docx发我微信'), byName, '文件名优先于同类型中最新的文件');
  assert.deepEqual(recentWechatTargets(named, '把《年度总结报告.docx》发我微信'), byName);
  assert.deepEqual(recentWechatTargets(named, '把不存在.docx发我微信'), []);
  assert.deepEqual(recentWechatTargets(named, '把不存在的文件发我微信'), []);
  assert.deepEqual(recentWechatTargets(named, '把PPT发我微信'), []);
  assert.deepEqual(recentWechatTargets(named, '不要发到微信'), []);
  assert.deepEqual(recentWechatTargets(twoDocs, '把这份PPT转成PDF'), onlyPpt);
  assert.deepEqual(recentWechatTargets(twoDocs, '把PPT和Word一起发我微信'), [], '缺失时不自动代发另一件');
  const fb = recentWechatTargets(named, '发我微信');
  assert.equal(fb.length, 1, '纯意图无指向 → 兜底一份');
  assert.equal(fb[0].name, '其它材料.docx', '兜底发的是最近一份');

  // ⑦ 「都/全部」→ 全发
  const all = recentWechatTargets(twoDocs, '两个文档都发我微信');
  assert.equal(all.length, 2, '说「都」→ 本对话产物全发');

  // ⑧ ★安全：图片只收同源磁盘地址，base64/外链绝不外发（防把不该外发的原图漏出去）
  const imgs = [{ role: 'assistant', content: '', images: ['data:image/png;base64,AAAA', '/api/media/pic.png'] }];
  const gotImg = recentWechatTargets(imgs, '把图片发我微信');
  assert.equal(gotImg.length, 1, '只发同源磁盘那张图');
  assert.equal(gotImg[0].url, '/api/media/pic.png', 'base64 内联图绝不外发（只收 / 开头的同源地址）');

  // ⑨ normDocExt 归一：ppt/xls/doc → pptx/xlsx/docx；ext 缺失时从文件名尾巴兜底取
  assert.equal(normDocExt('PPT'), 'pptx', 'PPT → pptx');
  assert.equal(normDocExt('.XLS'), 'xlsx', '.XLS → xlsx');
  assert.equal(normDocExt(undefined, '合同.docx'), 'docx', 'ext 缺失 → 从文件名取 docx');
});

// —— 代码块两种主题都要看得清（用户 2026-07-12「看不清」续修的同类扫查·2026-12-24 随新配色改成按数值算）——
//   三处渲染 Markdown 的地方：主对话 ChatHome、群聊 GroupChatRoom、渠道记录 ChannelRecordsView。
//   当初的毛病：底写死成半透明深色，字却跟着主题走，浅色主题下深字贴深底，只剩约 4:1。
//   只翻底或只翻字都会在另一种主题里犯同样的错，所以这里守两件事：底和字成对取主题变量；
//   按 theme.css 的取值把两种主题的对比度算出来，都不低于 7:1。
//   主对话和渠道记录共用 styles/chat-messages.css，渠道记录自己不另写一份。
const codeBlockSurfaces = (): Array<[string, (inner: string) => Record<string, string>]> => {
  const read = (rel: string): string => fs.readFileSync(new URL('../../frontend/src/' + rel, import.meta.url), 'utf8');
  const shared = read('styles/chat-messages.css'), group = read('components/GroupChatRoom.vue');
  return [
    ['主对话和渠道记录', (inner) => cssDecls(shared, '.chatapp .md ' + inner)],
    ['群聊', (inner) => cssDecls(group, `.md :deep(${inner})`)],
  ];
};

test('代码块正文：主对话/群聊/渠道记录的底色和字色成对取主题变量，深浅两种主题实算对比度都不低于 7:1（用户 2026-07-12「看不清」续修）', () => {
  const themed = /^var\(--[\w-]+\)$/;
  for (const [where, css] of codeBlockSurfaces()) {
    const pre = css('pre');
    assert.ok(themed.test(pre.background) && themed.test(pre.color),
      `${where}：代码块的底色和字色要一起取主题变量（写死其中一个，换到另一种主题就看不清），实际 ${pre.background} / ${pre.color}`);
    for (const [mode, theme] of Object.entries(readThemes())) {
      const ratio = themeContrast(theme, pre.color, pre.background);
      assert.ok(ratio >= 7, `${where}：${mode} 主题下代码正文对比度只有 ${ratio.toFixed(2)}，要不低于 7`);
    }
  }
  const records = fs.readFileSync(new URL('../../frontend/src/components/ChannelRecordsView.vue', import.meta.url), 'utf8');
  assert.ok(/<div class="cr-screen chatapp">/.test(records) && Object.keys(cssDecls(records, /\.md\b.*(\bpre\b|\.code-)/)).length === 0,
    '渠道记录靠根节点的 chatapp 用共享样式，自己不许再写一份代码块样式');
  assert.ok(['styles/chat-messages.css', 'components/GroupChatRoom.vue', 'components/ChannelRecordsView.vue'].every((rel) =>
    Object.keys(cssDecls(fs.readFileSync(new URL('../../frontend/src/' + rel, import.meta.url), 'utf8'), /\[data-theme.*\.md\b.*(\bpre\b|\.code-)/)).length === 0),
  '不许再给某一种主题单独盖代码块的颜色，那样上面算出来的对比度就不作数了');
});

// —— 代码块头部三处看齐（用户 2026-07-12「看不清」续修顺出来的同类坑）——
//   群聊 AI 气泡走的是带头部的展示渲染器 renderMarkdown，它一定会吐出 .code-block > .code-head（.code-lang 语言标签
//   + .code-copy 复制按钮）+ pre 这套结构。群聊曾经只配了 .md :deep(pre) 一条，头部样式和「pre 里 code 清掉底色」全漏了：
//   复制键成了浏览器默认的灰按钮，代码正文透出行内码那层底色，和另外两处明显两个样。
test('代码块头部：群聊和主对话/渠道记录一样，标签和复制键两种主题都看得清，复制键不是浏览器默认灰按钮，正文清掉行内码底色（用户 2026-07-12 续修）', () => {
  const src = fs
    .readFileSync(new URL('../../frontend/src/components/GroupChatRoom.vue', import.meta.url), 'utf8')
    .replace(/\r\n/g, '\n');
  // 前提：群聊确实走带头部的 renderMarkdown（会渲染出 .code-block 头部结构）
  assert.ok(/renderMarkdown(Cached)?\(/.test(src), '群聊 AI 气泡应走带头部的展示渲染器 renderMarkdown/renderMarkdownCached（会渲染出 .code-block/.code-head/.code-copy）');
  for (const [where, css] of codeBlockSurfaces()) {
    const pre = css('pre'), head = css('.code-head'), lang = css('.code-lang'), copy = css('.code-copy');
    // ① 正文里的 <code> 要清掉行内码那层底色，否则整段代码每行贴一条色块
    assert.ok(css('code').background !== undefined && css('pre code').background === 'none',
      `${where}：要有 pre code { background: none }，清掉行内码的底色`);
    // ② 复制键自己写了底色、去了边框、有圆角，不会露出浏览器默认的灰按钮
    assert.ok(/^var\(--[\w-]+\)$/.test(copy.background) && /^(0|none)$/.test(copy.border) && copy['border-radius'] === 'var(--button-radius)',
      `${where}：.code-copy 要有主题底色、无边框、圆角，否则就是浏览器默认的灰按钮`);
    for (const [mode, theme] of Object.entries(readThemes())) {
      // ③ 头条和正文同一个底色。长代码滚动时它停在顶上，底色不能透出下面的代码
      assert.ok(head.background === pre.background && themeColor(theme, head.background)[3] === 1,
        `${where}：.code-head 要和代码正文同一个底色，而且不透明`);
      // ④ 标签是次级文字，按正文的最低线 4.5；复制键是要点的，按 7
      const label = themeContrast(theme, lang.color, head.background), key = themeContrast(theme, copy.color, copy.background, head.background);
      assert.ok(label >= 4.5, `${where}：${mode} 主题下语言标签对比度只有 ${label.toFixed(2)}，要不低于 4.5`);
      assert.ok(key >= 7, `${where}：${mode} 主题下复制键的字对比度只有 ${key.toFixed(2)}，要不低于 7`);
    }
  }
});

// —— 工作组群聊·AI 回复里的「表格」和「图片」也要和主对话/渠道记录一样有样式（接着代码块那条·把群聊 markdown 补齐到与两处看齐）——
//   群聊 AI 气泡走带样式的展示渲染器，能吐出表格、图片。主对话与渠道记录都给这两样配了样式：表格＝细边框 + 紧凑内边距 + 溢出可横滚、
//   图片＝限宽绝不撑破气泡。可群聊此前只配到代码块为止，表格、图片这两样漏了——AI 一旦回一张表，就渲染成浏览器默认的「无边框挤成一团」，
//   回一张图还可能撑破气泡宽度。本条把这两样补到与主对话/渠道记录一字一样（同一逻辑只留一份·一类毛病同类处一起修）。
test('工作组群聊·表格与图片：AI 回复里的 markdown 表格要有细边框+紧凑内边距+可横滚、图片要限宽不撑破气泡，和主对话/渠道记录一致（别裸奔成浏览器默认表格/超宽图）', () => {
  const src = fs
    .readFileSync(new URL('../../frontend/src/components/GroupChatRoom.vue', import.meta.url), 'utf8')
    .replace(/\r\n/g, '\n');
  // 前提：群聊走带样式的 renderMarkdown（会渲染出真正的 table/img）
  assert.ok(/renderMarkdown(Cached)?\(/.test(src), '群聊 AI 气泡应走带样式的展示渲染器 renderMarkdown/renderMarkdownCached（会渲染出 table/img）');
  // ① 表格：display:block + 可横滚 + 合并边框（与主对话一致，宽表不撑破气泡）
  const table = src.match(/\.md :deep\(table\)\s*\{([^}]*)\}/)?.[1] || '';
  assert.ok(table.length > 0, '群聊应有 .md :deep(table) 样式（否则 AI 回的表渲染成浏览器默认无边框表）');
  assert.ok(/overflow-x:\s*auto/.test(table) && /border-collapse:\s*collapse/.test(table), '群聊表格应可横滚 + 合并边框（宽表不撑破气泡）');
  // ② 单元格：细边框 + 紧凑内边距（走主题描边色，深浅两主题都清楚）
  const cell = src.match(/\.md :deep\(th\),\s*\.md :deep\(td\)\s*\{([^}]*)\}/)?.[1] || '';
  assert.ok(/border:\s*1px solid var\(--glass-border\)/.test(cell), '群聊表格单元格应有 1px 主题描边（否则挤成一团分不清行列）');
  // ③ 图片：限宽 100%、等比（绝不撑破气泡宽度）
  const img = src.match(/\.md :deep\(img\)\s*\{([^}]*)\}/)?.[1] || '';
  assert.ok(/max-width:\s*100%/.test(img), '群聊 markdown 图片应限宽 max-width:100%（否则大图撑破气泡/裁切）');
});

// —— 工作组群聊·复制代码键的「已复制」反馈要和主对话/渠道记录一样闪绿（接着表格图片那条·把最后一处不一致也补齐）——
//   点代码块右上角「复制」：三处都该是「文字换成 ✓ 已复制」+「按钮描边与文字闪成绿色」(.done → var(--ok))、1.5 秒后一起回弹。
//   群聊此前只换文字、不闪绿——同一段 AI 代码，在群聊里复制成功的反馈比别处弱一截（少了那记绿色确认）。
//   闪绿要凑齐两半：一半是「点击后给按钮 toggle .done 类」（这套点击逻辑现已收进 clipboard.ts 的共享 onCodeCopyClick·三处共用·由上面「复制反馈只留一处」那条钉死），
//   另一半是「.code-copy.done 的绿色样式」——这半是每个组件自带的局部样式（<style scoped>），必须群聊这份 .vue 里也有，否则就算共享函数把 .done 加上了、群聊里也没有对应绿样式、依旧不闪。
//   本条专盯群聊这半：确认它①挂了共享 onCodeCopyClick（绿反馈的来源）②本组件带着 .code-copy.done 的 var(--ok) 绿样式（让那记 .done 真的显绿）。
test('工作组群聊·复制反馈闪绿：点「复制」成功后按钮要和主对话/渠道记录一样闪成绿色（var(--ok)），别只换文字不闪绿——三处复制反馈一字看齐', () => {
  const src = fs
    .readFileSync(new URL('../../frontend/src/components/GroupChatRoom.vue', import.meta.url), 'utf8')
    .replace(/\r\n/g, '\n');
  // ① 绿反馈的来源：群聊要挂共享的 onCodeCopyClick（点击后由它 toggle .done——与主对话/渠道记录同一套，闪绿逻辑只此一处）
  assert.ok(/@click="onCodeCopyClick"/.test(src), '群聊 AI 气泡应把复制点击挂到共享的 onCodeCopyClick（绿色反馈由它统一 toggle .done 触发）');
  // ② 要配上 .code-copy.done 的绿色样式（文字与描边都用主题成功色 var(--ok)）——这是每个组件自带的局部样式，群聊这份必须也有，否则 .done 加了也不显绿
  const done = src.match(/\.md :deep\(\.code-copy\.done\)\s*\{([^}]*)\}/)?.[1] || '';
  assert.ok(done.length > 0, '群聊应有 .md :deep(.code-copy.done) 样式（否则复制成功没有绿色反馈，比主对话弱一截）');
  assert.ok(/color:\s*var\(--ok/.test(done), '群聊复制成功反馈应用主题成功色 var(--ok) 闪绿（与主对话/渠道记录一字一样）');
});

// —— 三处渲染面·消息列表统一走「带缓存」的渲染（性能对齐，非观感）——
//   markdown.ts 里专门做了一个带 LRU 缓存的 renderMarkdownCached：消息列表模板 v-html="renderMarkdown(...)" 是「方法调用、无缓存」——
//   列表里任一条变了（典型＝正在流式的那条每来一个字就变），Vue 会重渲整列，把每条消息的 Markdown 都重新解析一遍（含一堆没变的旧消息），
//   长会话 + 长输出下是 O(n²) 的明显浪费、会卡。主对话 ChatHome 早已切到 renderMarkdownCached；可群聊、渠道记录这两处的消息列表
//   （以及渠道记录里的「定时任务产出摘要」列表）还在用未缓存的 renderMarkdown，同样的卡顿隐患没跟上。缓存版对同一输入输出完全一致、零行为改变，
//   本条把这两处也切过去，三处渲染面在「性能」上也对齐（同一逻辑只留一份·一类毛病同类处一起修）。
test('三处渲染面·消息列表统一走带缓存渲染：群聊与渠道记录的每条消息 v-html 改用 renderMarkdownCached、不再残留未缓存的 renderMarkdown（与主对话一致，避免长会话流式时整列重复解析的 O(n²) 卡顿）', () => {
  const gr = fs
    .readFileSync(new URL('../../frontend/src/components/GroupChatRoom.vue', import.meta.url), 'utf8')
    .replace(/\r\n/g, '\n');
  const cr = fs
    .readFileSync(new URL('../../frontend/src/components/ChannelRecordsView.vue', import.meta.url), 'utf8')
    .replace(/\r\n/g, '\n');
  // 群聊：消息列表 v-html 走带缓存版，且全文不再残留未缓存的 renderMarkdown( 调用
  assert.ok(/renderMarkdownCached\(/.test(gr), '群聊消息列表应改用带缓存的 renderMarkdownCached（与主对话一致）');
  assert.ok(!/renderMarkdown\(/.test(gr), '群聊不应再残留未缓存的 renderMarkdown( 调用（流式时会让整列每帧重解析）');
  // 渠道记录：消息列表 + 定时任务产出摘要两处都要走带缓存版，且不再残留未缓存调用
  assert.ok(/renderMarkdownCached\(/.test(cr), '渠道记录应改用带缓存的 renderMarkdownCached（与主对话一致）');
  assert.ok(!/renderMarkdown\(/.test(cr), '渠道记录不应再残留未缓存的 renderMarkdown( 调用');
});

// ════════════════════════════════════════════════════════════════════════════════════════════
// P0·知识一（开发文档最高优先级）：外部通道（钉钉/飞书/企微/个人微信）知识装配对齐网页端——
//   ★ 铁律「同一逻辑只留一处」：网页端 chat/routes.ts 与外部通道 channels/*gateway* 现调用**同一个** pickKnowledgeForChat
//     （向量优先·回退关键词·并入本人订阅共享库）；杜绝此前「外部通道走关键词 renderChatBlock、网页端走向量」两套漂移。
//   下面全部**真调生产函数** + 真实 KnowledgeStore（非源码字符串断言），并用「stub 向量索引」证明真走了向量路。
// ════════════════════════════════════════════════════════════════════════════════════════════
test('P0·知识一：pickKnowledgeForChat 是唯一实现(routes re-export === assemble 源)·外部通道与网页端同参逐字一致·真走向量路·旧关键词路径拿不到语义片段·vectorIndex 缺省回退关键词零回归', async () => {
  // ① 只留一处：routes.ts 导出的与中立模块 assemble.ts 的是**同一个函数对象**（改一处先摸全链的机器保证，杜绝再长出第二份）。
  assert.equal(pickKnowledgeForChat, pickKnowledgeFromAssemble, 'routes 的 pickKnowledgeForChat 必须就是 assemble 的那一个（不允许两份实现）');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-p0k1-'));
  try {
    const kb = new KnowledgeStore(dir);
    // 条目内容与问题共享关键词 → 关键词法也能命中它（用来做真·同条的「关键词 vs 向量」对照，而非空对非空的假差异）。
    const entry = kb.create('alice', { title: '产品参数手册', content: '本产品额定功率与效率是关键参数，详见规格表。' });
    assert.ok(entry, '应成功创建产品参数手册');
    kb.setVectorEnabled('alice', true); // 开向量：满足 gatherKnowledgeCandidates 的 isVectorEnabled 前置
    const query = '这个产品的额定功率是多少';
    const VEC_MARK = '【向量语义片段】额定功率 5.5kW，效率 96%';
    // stub 向量索引：hasVectors=true 且 search 返回一条"只有向量法给得出"的语义片段（entryId 对上真实条目→meta 能取到标题）。
    const stubVec = {
      hasVectors: async (k: string) => k === 'alice',
      search: async (k: string) => (k === 'alice' ? [{ entryId: entry.id, text: `${VEC_MARK}。`, score: 0.91 }] : []),
    } as unknown as KnowledgeVectorIndex;

    // 网页端调用（a.workspaceKey='alice'）与外部通道调用（workspaceKey='alice'）是**同一函数、同一参数**——必然逐字一致。
    const webBlock = (await pickKnowledgeForChat(kb, stubVec, 'alice', query, [], undefined)).block;
    const channelBlock = (await pickKnowledgeForChat(kb, stubVec, 'alice', query, [], undefined)).block;
    assert.equal(channelBlock, webBlock, '外部通道与网页端复用同一函数→同参逐字一致');
    assert.ok(channelBlock.length > 0, '命中→注入块非空');
    assert.ok(channelBlock.includes(VEC_MARK), '真的走了向量路（注入块含向量命中的语义片段）');

    // 对照：旧的外部通道路径 renderChatBlock 仅关键词——命中的是原文快照、拿不到向量语义片段（正是本次要修复的漂移）。
    const oldKeywordBlock = kb.renderChatBlock('alice', query);
    assert.ok(oldKeywordBlock.length > 0, '关键词法也命中该条（确保是真·同条对照）');
    assert.ok(!oldKeywordBlock.includes(VEC_MARK), '旧关键词路径拿不到向量语义片段——外部通道曾停留在此、本次修复令其升级到向量');
    assert.notEqual(oldKeywordBlock, channelBlock, '修复确实改变了外部通道行为（关键词块 ≠ 向量块）');

    // ② vectorIndex 缺省（外部通道旧构造未传索引）→ 自动回退关键词、绝不报错，且与 renderChatBlock 同口径（逐字节零回归）。
    const degraded = (await pickKnowledgeForChat(kb, undefined, 'alice', query, [], undefined)).block;
    assert.equal(degraded, oldKeywordBlock, 'vectorIndex 缺省→回退关键词，与 renderChatBlock 同口径（零回归）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P0·知识一：sharedKeyFor 判定(网页端与外部通道共用同一处·杜绝各算一遍漂移)——共享空/退订→undefined，默认订阅且非空→共享标准库键', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-p0k1-shared-'));
  try {
    const kb = new KnowledgeStore(dir);
    assert.equal(sharedKeyFor(undefined, 'alice'), undefined, '无知识库→undefined');
    assert.equal(sharedKeyFor(kb, ''), undefined, '空身份→undefined');
    // 共享库为空（管理员尚未灌标准资料）→ undefined：所有用户仍走单库快速路径（逐字节零回归门槛）。
    assert.equal(sharedKeyFor(kb, 'alice'), undefined, '共享库为空→undefined（零回归门槛）');
    kb.create(SHARED_KB_KEY, { title: '标准退换货', content: '七天无理由退换货。' });
    // 默认订阅（未退订）+ 共享非空 → 并入共享库键。
    assert.equal(sharedKeyFor(kb, 'alice'), SHARED_KB_KEY, '默认订阅且共享非空→并入共享标准库键');
    // 本人退订 → 即便共享非空也 undefined（只影响本人注入，绝不动共享库数据）。
    kb.setSharedSubscribed('alice', false);
    assert.equal(sharedKeyFor(kb, 'alice'), undefined, '本人退订→不并入');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 第五刀·源码闸：五路通道全部喂 knowledge 独立档 + 仲裁后走 recombineMemoryTiers（谁把知识并回记忆桶，当场红）。
test('阶段2 第五刀·源码闸：五路通道知识独立档 + 统一重组（绝不并回记忆桶）', () => {
  const read = (p: string): string => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
  const sites: Array<[string, RegExp]> = [
    ['../src/chat/routes.ts', /\{ tier: 'knowledge', text: knowledgeBlock \|\| '' \}/],
    ['../src/jobs/executor.ts', /\{ tier: 'knowledge', text: kbBlock \|\| '' \}/],
    ['../src/apiservice/routes.ts', /\{ tier: 'knowledge', text: kbBlock \|\| '' \}/],
    ['../src/channels/gateway-reply.ts', /\{ tier: 'knowledge', text: kbBlock \|\| '' \}/], // T54：个人微信并入公共核心（同一条盯住）
  ];
  for (const [rel, re] of sites) {
    const src = read(rel);
    assert.match(src, re, `${rel} 必须把知识喂进独立 knowledge 预算档（§10.3 不并入记忆层）`);
    assert.match(src, /recombineMemoryTiers\(budgeted\.byTier\)/, `${rel} 必须用统一重组（passthrough 逐字节零回归）`);
    assert.doesNotMatch(src, /memoryWithKb|memoryFinal = kbBlock/, `${rel} 不得再把知识并回记忆桶`);
  }
});

// —— 源码门禁·联网搜索「外部通道/定时任务/接口服务全部向对话窗口对齐」（用户 2026-07-12）——
//    需求原话：外部通道和定时任务，也要和对话窗口一样，有联网搜索功能，调用方式也要一样——配了豆包搜索就用豆包搜索、没配就用本地搜索。
//    根因：此前只有网页对话 chat/routes.ts 把 harness 塞进 payload；定时任务(jobs/executor)、个人微信(wechat-gateway)、
//      官方网关(gateway-reply)、接口服务(apiservice) 四条 spawn 路径都漏传 harness → 引擎只暴露本地 web_search(DuckDuckGo·国内被墙)
//      → 豆包搜索开了也用不上 → 通道里「联网查天气」等一律失败（网页对话却成功）。
//    修法：四条非对话路径与网页对话**共用同一** buildHarnessContext、把 harness 塞进各自 payload（两开关都关＝undefined·零回归·仍留本地 web_search 兜底）。
//    安全红线不变：harness 只是多一个「联网查资料」的只读工具，四条路径的 allow_* 高危开关（跑命令/读写删文件/操作电脑/浏览器）一个没加。
//    任一条被删/改名/漏传，通道联网搜索就会悄悄退回「只有被墙的 DuckDuckGo」——外面看不出来，故逐条钉死。
test('源码门禁·联网搜索四条非对话路径全部带 harness（定时任务/个人微信/官方网关/接口服务·用户 2026-07-12「和对话窗口一样」）', () => {
  const rd = (rel: string) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  // ① 定时任务 jobs/executor.ts：import + EnginePayload 接口有 harness 字段 + payload 用 (modelStore, username) 组装。
  const ex = rd('../src/jobs/executor.ts');
  assert.ok(/import \{[^}]*buildHarnessContext[^}]*\} from '\.\.\/core\/engine-run\.js'/.test(ex), '定时任务 executor 必须 import buildHarnessContext');
  assert.ok(/harness\?:\s*\{\s*doubaoSearch: boolean; proDataset: boolean; planKey\?: string\s*\}/.test(ex), '定时任务 EnginePayload 接口必须声明 harness 字段（否则 TS 会把它当多余属性剔掉）');
  assert.ok(/harness:\s*buildHarnessContext\(modelStore, username\)/.test(ex), '定时任务 payload 必须带 harness: buildHarnessContext(modelStore, username)（漏了＝到点联网搜索用不上豆包搜索）');
  // ② 个人微信 channels/wechat-gateway.ts：import + payload 用 (this.modelStore, username)。（engineCrashError 2026-08-30 随引擎对话驱动族拆到 engine-chat.ts——import 名单相应瘦身）
  const wg = rd('../src/channels/wechat-gateway.ts');
  assert.ok(/generateGatewayReply\(this\.replyStores\(\), username/.test(wg), '个人微信网关必须走公共核心（harness 下发单源在 gateway-reply·T54 起）');
  assert.ok(/generateGatewayReply\(this\.replyStores\(\), username/.test(wg), '个人微信 payload 必须带 harness（T54 并入公共核心·buildHarnessContext 下发单源在 gateway-reply）');
  // ③ 官方网关 channels/gateway-reply.ts：import + 现算 harness(s.modelStore, workspaceKey) + payload 简写带上 harness。
  //    （payload 是 runEngineChat(...) 内联单行对象，为不打断「runEngineChat( 紧跟 {」的既有全链闸，harness 先算成 const、payload 用简写引用——与网页对话 chat/routes.ts 同款写法。）
  const gr = rd('../src/channels/gateway-reply.ts');
  assert.ok(/import \{ buildHarnessContext \} from '\.\.\/core\/engine-run\.js'/.test(gr), '官方网关必须 import buildHarnessContext');
  assert.ok(/const harness = buildHarnessContext\(s\.modelStore, workspaceKey\)/.test(gr), '官方网关必须用 (s.modelStore, workspaceKey) 现算 harness 上下文');
  assert.ok(/mcp,\s*harness,/.test(gr), '官方网关 payload 必须带上 harness 字段（下发引擎·否则通道联网搜索到不了引擎）');
  // ④ 接口服务 apiservice/routes.ts：import（与 engineCrashError 同一行）+ payload 用 (modelStore, username)。
  const api = rd('../src/apiservice/routes.ts');
  assert.ok(/import \{ engineCrashError, buildHarnessContext[^}]*\} from '\.\.\/core\/engine-run\.js'/.test(api), '接口服务必须 import buildHarnessContext（与 engineCrashError 同一 import·名单可随族扩）');
  assert.ok(/harness:\s*buildHarnessContext\(modelStore, username\)/.test(api), '接口服务 payload 必须带 harness: buildHarnessContext(modelStore, username)');
  // ⑤ 安全红线不变：四条非对话路径都**不得**给 run_command（allow_shell）——harness 是只读联网查询，绝不能顺带放开跑命令。
  //    （读/写文件红线各路径已有独立断言；这里只钉「加 harness 没顺手带进高危跑命令开关」这一新增面。）
  for (const [name, src] of [['定时任务', ex], ['个人微信', wg], ['官方网关', gr], ['接口服务', api]] as const) {
    assert.ok(!/allow_shell:\s*true/.test(src), `${name} 路径绝不能出现 allow_shell:true（外部通道/定时/接口无人值守·跑命令高危永不授予）`);
  }
});

test('P1·记忆九(自动记住·范式六透明)：add(auto) 落 auto 标·list 透传·手动再录/编辑=接管清标·AI 再记绝不把手动条倒退成自动·标重要保留 auto·持久化往返·全链6处AI写入点都标auto(手动/出厂/导入不标)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mem9-'));
  try {
    const store = new MemoryStore(dir);
    const ws = 'u';

    // —— A. add 的第 6 参 auto：true → 落 auto:true；缺省/false → 不带 auto 字段（零回归·与手动/出厂/导入一致）。
    store.add(ws, 'fact', 'AI 悄悄记的一条', false, undefined, true);
    store.add(ws, 'fact', '我手动录入的一条'); // auto 缺省 false
    store.add(ws, 'preference', '我手动录入的偏好', false, undefined, false); // 显式 false
    let facts = store.list(ws).facts;
    assert.equal(facts.find((f) => f.text === 'AI 悄悄记的一条')?.auto, true, 'auto=true → 落 auto:true');
    assert.equal(facts.find((f) => f.text === '我手动录入的一条')?.auto, undefined, 'auto 缺省 → 无 auto 字段');
    assert.equal(store.list(ws).preferences.find((p) => p.text === '我手动录入的偏好')?.auto, undefined, 'auto=false → 无 auto 字段');

    // —— B. list 透传：auto 字段随 list() 原样浮到 API（前端据此渲染蓝标），无需改序列化。
    assert.ok('auto' in (facts.find((f) => f.text === 'AI 悄悄记的一条') as object), 'list 结果里带出 auto 键');

    // —— C. 手动再录同一条 = 用户接管 → 清掉 auto 标（变回「我记的」）。
    store.add(ws, 'fact', 'AI 悄悄记的一条'); // 用户手动再录（auto 缺省 false）
    assert.equal(store.list(ws).facts.find((f) => f.text === 'AI 悄悄记的一条')?.auto, undefined, '手动再录同一条 → auto 标被清（用户接管）');

    // —— D. 反向：用户手动条，AI 事后又自动记同一条 → 绝不把用户手动条倒退成「自动」。
    store.add(ws, 'fact', '我手动录入的一条', false, undefined, true); // AI 再记同一条（auto=true）
    assert.equal(store.list(ws).facts.find((f) => f.text === '我手动录入的一条')?.auto, undefined, 'AI 再记用户手动条 → 仍无 auto（绝不把手动倒退成自动）');

    // —— E. 编辑 = 接管 → 清 auto 标（与手动再录同口径）。
    store.add(ws, 'fact', '待编辑的自动条', false, undefined, true);
    const target = store.list(ws).facts.find((f) => f.text === '待编辑的自动条')!;
    store.update(ws, 'fact', target.at, '我亲手改过它');
    assert.equal(store.list(ws).facts.find((f) => f.text === '我亲手改过它')?.auto, undefined, '编辑后 auto 标被清（用户接管）');

    // —— F. 标「重要」不等于接管：setImportant 只调重要度，绝不动 auto 标（自动条标了重要仍是自动条）。
    store.add(ws, 'preference', '自动记的重要偏好', false, undefined, true);
    const imp = store.list(ws).preferences.find((p) => p.text === '自动记的重要偏好')!;
    store.setImportant(ws, 'preference', imp.at, true);
    const impAfter = store.list(ws).preferences.find((p) => p.text === '自动记的重要偏好')!;
    assert.equal(impAfter.imp, true, '已标重要');
    assert.equal(impAfter.auto, true, '标重要后 auto 仍在（标重要 ≠ 用户接管内容）');

    // —— G. 持久化往返：auto 字段真落盘、换实例仍读到（前端刷新后蓝标不丢）。
    const reopened = new MemoryStore(dir).list(ws);
    assert.equal(reopened.preferences.find((p) => p.text === '自动记的重要偏好')?.auto, true, '换实例仍读到 auto:true（真落盘）');
    assert.equal(reopened.facts.find((f) => f.text === '我手动录入的一条')?.auto, undefined, '换实例：手动条仍无 auto');

    // —— H. 全链源码闸（改一处先摸全链）：6 处「AI 在对话里自动记」的写入点都必须走 memory.addAuto（内部 auto=true·带近义重复
    //        写入闸#436·意思相同换说法不重复记）；而「用户手动录入」的面板路由、出厂播种、导入 3 处绝不走 addAuto（用户明示要记的一律照记）。
    const read = (p: string) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
    const jobsSrc = read('../src/chat/jobs.ts');
    const deliverySrc = read('../src/chat/delivery.ts'); // 2026-08-23 交付装配族拆出——applyExtractedCandidates 的 addAuto 落这里
    // 2026-09-21 记忆时效：两路都得把「在哪次对话里学到的」scopeId 一起带进 addAuto（一事一议的记忆据此只在那次对话里生效）——闸按更严改：不带情境键即红。
    assert.ok(/memory\.addAuto\(workspaceKey,.*\{ \.\.\.memoryExtraFromEvent\(c\), \.\.\.\(scopeId \? \{ scopeId \} : \{\}\) \}, task\)/.test(deliverySrc), '① 会话后台自动提取 applyExtractedCandidates → addAuto(近义闸·auto=true·带 scopeId)');
    assert.ok(/memory\.addAuto\(job\.workspaceKey,.*\{ \.\.\.memoryExtraFromEvent\(ev\), scopeId: `conv:\$\{job\.convId\}` \}\)/.test(jobsSrc), '② 模型 remember 工具 memory_event → addAuto(近义闸·auto=true·带 conv 情境键)');
    for (const [f, tag] of [
      ['../src/channels/dingtalk-gateway.ts', '③ 钉钉网关'],
      ['../src/channels/feishu-gateway.ts', '④ 飞书网关'],
      ['../src/channels/wecom-gateway.ts', '⑤ 企微网关'],
    ] as const) {
      assert.ok(/persistGatewayMemory\(this\.reply\.memory, ctx\.workspaceKey, r\)/.test(read(f)), `${tag} 经记忆回写单源 → addAuto(近义闸·auto=true·防绕开)`);
    }
    assert.ok(/memory\.addAuto\(workspaceKey, m\.kind, m\.text, m\.important, m\)/.test(read('../src/channels/gateway-reply.ts')), '记忆回写单源 persistGatewayMemory 内 addAuto(近义闸·auto=true)');
    assert.ok(/persistGatewayMemory\(this\.memory, username,/.test(read('../src/channels/wechat-gateway.ts')), '⑥ 个人微信网关经记忆回写单源 → addAuto(近义闸·auto=true·防绕开)');
    // 负向闸：手动录入路由绝不走 addAuto（保持同步 add 3 参·落成「我记的」·近义与否交用户在体检里定夺）。
    // 2026-09-21：手动新增可带时效三字段（不带＝长期·零回归），仍是同步 add、仍不走 addAuto。
    assert.ok(/memory\.add\(a\.workspaceKey, kind, text, false, \{ validity: body\.validity, topic: body\.topic, validUntil: body\.validUntil \}\)/.test(read('../src/memory/routes.ts')), '手动录入路由用同步 add·不走 addAuto（用户手动 = 非自动·不进近义闸）·可带时效');

    // —— I. 前端全链闸：类型带 auto、面板渲染蓝标 + 「自动记住」备注（改一处摸到前端渲染这一处）。
    const apiSrc = read('../../frontend/src/api/memory.ts');
    assert.ok(/auto\?: boolean/.test(apiSrc), '前端 MemoryItem 类型带 auto?: boolean');
    const panelSrc = read('../../frontend/src/components/MemoryPanel.vue');
    assert.ok(/:class="\{ auto: it\.auto \}"/.test(panelSrc), '面板条目按 it.auto 挂 .auto 类（标蓝）');
    assert.ok(/v-if="it\.auto"/.test(panelSrc) && /自动记住/.test(panelSrc), '面板对 auto 条目渲染「自动记住」备注');
    const badge = { ...cssDecls(panelSrc, '.auto-badge'), ...cssDecls(panelSrc, '.auto-badge:not(.superseded-badge)') };
    assert.ok(/var\(--action-ink\)/.test(cssDecls(panelSrc, '.item.auto')['box-shadow']) && badge.color === 'var(--action-ink)' && badge['border-radius'] === '999px'
      && Object.values(readThemes()).every((theme) => themeContrast(theme, badge.color, badge.background, 'var(--tile-bg)') >= 4.5),
    '自动记住的条目左边有一道蓝线（.item.auto），蓝胶囊（.auto-badge）在两种主题都看得清');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1·记忆六b(接线)：引擎 forget→memory_forget 事件→五路消费方都 memory.forget 真删(防改A漏B)·微信收集器汇进 EngineChatResult.forgets·事件字段恒为 query', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-mem6b-'));
  try {
    // —— A. 行为契约：完全照引擎发出的 memory_forget 事件形状（{type,query}），每路消费方都是「解析出 query → store.forget」。
    //    这里用与消费方逐字一致的解析逻辑跑一遍，证明「事件字段名 query」这条跨语言契约成立、且真删+留墓碑。
    const store = new MemoryStore(dir);
    const ws = 'ws-mem6b';
    store.add(ws, 'fact', '用户住在北京市朝阳区');
    store.add(ws, 'preference', '喜欢喝美式咖啡');
    const line = JSON.stringify({ type: 'memory_forget', query: '住在北京' }); // 引擎 agent.py 三处 emit 的形状
    const ev = JSON.parse(line) as { type?: string; query?: string };
    assert.equal(ev.type, 'memory_forget', '事件类型恒为 memory_forget');
    assert.ok(typeof ev.query === 'string' && ev.query.trim(), '事件携带非空 query（字段名恒为 query，与 memory.forget 对齐）');
    const removed = store.forget(ws, ev.query!).removed;
    assert.deepEqual(removed, ['用户住在北京市朝阳区'], '消费方解析 query→forget→真删匹配条目');
    assert.equal(store.listForgotten(ws).length, 1, '真删后留「已遗忘」墓碑');
    assert.ok(store.list(ws).preferences.some((p) => p.text === '喜欢喝美式咖啡'), '无关记忆不受牵连');

    // —— B. 源码守卫（防"改A漏B"）：五路记忆写入消费方，见到 memory_forget 都必须 memory.forget 真删——
    //    网页端 jobs + 个人微信自有路径 + 钉钉/飞书/企业微信三通道（经共享 EngineChatResult.forgets）。缺任一路 → "说忘却没删"的隐蔽回归，此门禁即红。
    const read = (p: string) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
    const jobsSrc = read('../src/chat/jobs.ts');
    assert.match(jobsSrc, /line\.includes\('"memory_forget"'\)/, '网页端 jobs 拦截 memory_forget 事件');
    assert.match(jobsSrc, /this\.memory\.forget\(job\.workspaceKey, ev\.query\)/, '网页端 jobs 真删（memory.forget）');

    const wxSrc = readWechatGatewaySrc(); // 2026-08-30 引擎对话驱动族拆 engine-chat·合并看
    assert.match(wxSrc, /forgets\?:\s*string\[\]/, 'EngineChatResult 带 forgets 字段（收集器汇总）');
    assert.match(wxSrc, /ev\.type === 'memory_forget'/, '微信收集器有 memory_forget 分支');
    assert.match(wxSrc, /forgets\.push\(ev\.query\)/, '微信收集器把 query 收进 forgets');
    assert.match(wxSrc, /resolve\(\{[^\n]*\bforgets\b[^\n]*\}\)/, 'runEngineChat 把 forgets 随结果 resolve 回上层');
    assert.match(wxSrc, /persistGatewayMemory\(this\.memory, username,/, '个人微信经记忆回写单源消费 forgets→真删（防绕开）');

    for (const [f, label] of [['../src/channels/dingtalk-gateway.ts', '钉钉'], ['../src/channels/feishu-gateway.ts', '飞书'], ['../src/channels/wecom-gateway.ts', '企业微信']] as const) {
      assert.match(read(f), /persistGatewayMemory\(this\.reply\.memory, ctx\.workspaceKey, r\)/, `${label} 经单源消费 r.forgets→真删（防某通道悄悄丢掉遗忘）`);
    }
    assert.match(read('../src/channels/gateway-reply.ts'), /memory\.forget\(workspaceKey, q\)/, '记忆回写单源 persistGatewayMemory 内 forget 真删');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// —— 定时任务「产出去向 → 外部通道」的选择提示必须诚实：企微/钉钉不得再谎称"接入中"（排队补发早已上线·#627） ——
// 根因：JobsPanel 选企微/钉钉时提示「投递接入中，结果先存「定时任务」面板」——**低估了已上线的能力**：后端 channelDeliver
//   到点已把产出排进 pendingDelivery，wecom/dingtalk 网关在用户下次来消息时 drain 补发（文本 + 海报/文档/音视频 必达），
//   后端运行注脚也如实说「已为你排队——下次你在企微里跟机器人说句话即自动补发」。选择时的提示却说"接入中/只存面板"，
//   既与运行时自相矛盾，又会让用户误以为选这两个通道产出根本到不了而避开可用通道。现把提示抽进 utils/jobOutput 的纯函数、
//   与后端三层真相（飞书随时推 / 个人微信推或排队 / 企微·钉钉排队+补发）口径一致（同一逻辑只留一处·可测·改前必红）。
test('定时任务产出去向提示·jobOutputDeliveryHint：企微/钉钉如实说"排队+下次说话自动补发"、不再谎称接入中；个人微信/飞书说到点主动推；JobsPanel 走 import 不再内联误导文案', async () => {
  const { jobOutputDeliveryHint, EXTERNAL_OUTPUTS, LIVE_PUSH_OUTPUTS } = await import('../../frontend/src/utils/jobOutput.js');

  // ① 前端外部通道名单与后端 EXTERNAL_CHANNELS 口径一致（防前后端漂移：将来加第 5 家通道两处都得改）
  assert.deepEqual(EXTERNAL_OUTPUTS, EXTERNAL_CHANNELS, '前端外部通道名单必须与后端 EXTERNAL_CHANNELS 一致');
  assert.deepEqual(LIVE_PUSH_OUTPUTS, ['个人微信', '飞书'], '到点可主动推送的只有个人微信/飞书');

  // ② 企微/钉钉：不得再出现"接入中"这类"还没上线"的话；必须如实说"排队 + 下次说话自动补发"，并点名该通道
  for (const ch of ['企业微信', '钉钉']) {
    const h = jobOutputDeliveryHint(ch);
    assert.ok(!/接入中/.test(h), `${ch} 提示不得再谎称"接入中"（排队补发早已上线）：${h}`);
    assert.ok(/补发/.test(h) && /下次/.test(h), `${ch} 提示必须如实说"下次说话即自动补发"：${h}`);
    assert.ok(h.includes(ch), `${ch} 提示应点名该通道：${h}`);
  }

  // ③ 个人微信/飞书：如实说到点可主动推送（沿用旧"已接入"文案·这一档零回归）
  for (const ch of ['个人微信', '飞书']) {
    const h = jobOutputDeliveryHint(ch);
    assert.ok(/主动推送|自动推送/.test(h), `${ch} 提示应说到点自动/主动推送：${h}`);
    assert.ok(!/接入中/.test(h), `${ch} 提示不得出现"接入中"：${h}`);
  }

  // ④ 源码门禁：JobsPanel.vue 走 import 用 jobOutputDeliveryHint、且不再内联那句会误导的"投递接入中"（同一逻辑只留一处）
  const panel = fs.readFileSync(new URL('../../frontend/src/components/JobsPanel.vue', import.meta.url), 'utf8');
  assert.ok(/from '\.\.\/utils\/jobOutput'/.test(panel), 'JobsPanel 必须从 utils/jobOutput 引入提示（单一真源）');
  assert.ok(/jobOutputDeliveryHint\(/.test(panel), 'JobsPanel 必须调用 jobOutputDeliveryHint 生成提示');
  assert.ok(!panel.includes('投递接入中'), 'JobsPanel 不得再内联"投递接入中"这句误导文案（企微/钉钉补发已上线）');
});

test('定时任务失败诚实告知·deliverJobFailure：引擎出错时把「没能完成＋原因」回投发起对话＋塞收件箱，刻意不发外部通道，无会话库退回仅面板——绝不让到点结果静默消失', async () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-failnote-'));
  try {
    const conversations = new ConversationStore(appRoot);
    const inbox = new ScheduledInbox(appRoot);
    conversations.appendMessage('wsK', 'conv-A', { role: 'user', content: '每天早八点给我发早报', at: 1 }, { createTitle: '早报' });

    // ① 「当前对话窗口」出错：把失败说明写进原对话 + 进收件箱(isNew=false) + 注脚「已回到发起的对话窗口」
    const routingCurrent = resolveJobOutputRouting({ output: '当前对话窗口', originConvId: 'conv-A', originWorkspaceKey: 'wsK' }, 'alice', true);
    const n1 = await deliverJobFailure(routingCurrent, { id: 'job1', name: '每日早报' }, '模型额度不足', { conversations, inbox });
    assert.equal(n1, '（失败说明已回到发起的对话窗口）');
    const convA = conversations.list('wsK').find((c) => c.id === 'conv-A');
    const failMsg = convA && convA.messages.find((m) => m.role === 'assistant');
    assert.ok(failMsg, '失败说明已作为一条 assistant 消息写进发起的那条对话（刷新即在，不再干等）');
    assert.ok(failMsg!.content.includes('没能完成'), '如实说明这次没能完成');
    assert.ok(failMsg!.content.includes('模型额度不足'), '把真实原因原样带给用户');
    assert.ok(failMsg!.content.includes('每日早报'), '标明是哪个定时任务');
    const box1 = inbox.takeAll('wsK');
    assert.equal(box1.length, 1, '实时收件箱里有这条失败告知（页面开着当场弹）');
    assert.equal(box1[0].convId, 'conv-A');
    assert.equal(box1[0].isNew, false, '回投既有对话 isNew=false');
    assert.ok(box1[0].content.includes('模型额度不足'));

    // ② 「新建对话窗口」出错：新开一条承接失败说明 + 收件箱 isNew=true + 注脚「送到新的对话窗口」
    const routingNew = resolveJobOutputRouting({ output: '新建对话窗口', originConvId: 'conv-A', originWorkspaceKey: 'wsK' }, 'alice', true, () => 'conv-NEW');
    const n2 = await deliverJobFailure(routingNew, { id: 'job2', name: '日报' }, '接口超时', { conversations, inbox });
    assert.equal(n2, '（失败说明已送到新的对话窗口）');
    const box2 = inbox.takeAll('wsK');
    assert.equal(box2.length, 1);
    assert.equal(box2[0].convId, 'conv-NEW');
    assert.equal(box2[0].isNew, true, '新开对话 isNew=true');
    assert.ok(box2[0].content.includes('接口超时'));

    // ③ 外部通道出错：刻意不主动发通道（避免往群里/撞防打扰窗口播错误）→ 空注脚，且绝不往会话库写
    const routingCh = resolveJobOutputRouting({ output: '个人微信', originConvId: 'conv-A', originWorkspaceKey: 'wsK' }, 'alice', true);
    const before = conversations.list('wsK').length;
    const n3 = await deliverJobFailure(routingCh, { id: 'job3', name: '播报' }, '引擎崩了', { conversations, inbox });
    assert.equal(n3, '', '外部通道失败不自动播错误（另属产品决定）→ 空注脚，仅面板运行记录留错');
    assert.equal(conversations.list('wsK').length, before, '外部通道失败绝不往应用内会话库写');
    assert.equal(inbox.takeAll('wsK').length, 0, '外部通道失败不进对话收件箱');

    // ④ 没接会话库 → 空注脚（退回老行为·零回归）
    const routingNoConv = resolveJobOutputRouting({ output: '当前对话窗口', originConvId: 'conv-A', originWorkspaceKey: 'wsK' }, 'alice', false);
    const n4 = await deliverJobFailure(routingNoConv, { id: 'job4', name: 'x' }, '任何错误', { conversations, inbox });
    assert.equal(n4, '', '没接会话库时失败告知环节不产注脚（错误仍在面板运行记录）');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

test('个人微信·引擎出错的温和致歉 wechatEngineFailureReply：给好友一句非技术致歉收尾（绝不静默），且绝不外泄引擎内部错误原文', () => {
  // ① 必有产出内容（一句人话致歉）——出错时绝不再是空串/静默，让好友别干等（对齐钉钉/飞书/企微三官方网关 + 绝不静默红线）
  const msg = wechatEngineFailureReply('模型额度不足');
  assert.ok(msg.trim().length > 0, '出错时必须给好友一句致歉收尾，绝不静默');
  assert.ok(/抱歉|没能|稍后/.test(msg), '是一句人话致歉、让对方别卡在"请稍候"');
  // ② "绝不外泄内部错误原文"不变量钉死：个人微信是本人账号、对面是真实客户，绝不把"模型额度不足/引擎出错/密钥"甩给客户（不专业、泄内情）
  const m2 = wechatEngineFailureReply('内部原因：模型额度不足 引擎出错 连接失败 sk-abcdef123456 Error stack');
  for (const secret of ['模型额度不足', '引擎出错', '连接失败', 'sk-abcdef123456', 'Error', 'stack']) {
    assert.ok(!m2.includes(secret), `致歉话术绝不包含内部错误细节「${secret}」（日后谁想把原因拼进这句话，此断言当场变红）`);
  }
  // ③ 不依赖 error 内容 → 传什么（含 undefined）都稳定给同一句人话致歉（天然不可能把内部原文带出去）
  assert.equal(wechatEngineFailureReply(undefined), wechatEngineFailureReply('任何错误'), '致歉话术与 error 内容无关（恒定人话）');
  assert.ok(wechatEngineFailureReply(undefined).trim().length > 0, 'error 为空/undefined 时也照样给致歉');
});

test('个人微信·引擎出错不再静默 return·源码门禁：无产出分支改调 fallbackText(温和致歉) 收尾，绝不裸 return 让好友卡在"请稍候"', () => {
  const wx = fs.readFileSync(new URL('../src/channels/wechat-gateway.ts', import.meta.url), 'utf8');
  // 「无正文、无产物」分支必须调 fallbackText 发温和致歉（用上面那句纯函数）而不是只 log.warn 后裸 return——
  //   否则好友（尤其收到"⏳ 还在处理中，请稍候"心跳后）会永久卡着等一个永不到来的回复。
  assert.match(
    wx,
    /引擎未产出回复[\s\S]{0,400}?this\.fallbackText\([\s\S]{0,120}?wechatEngineFailureReply\(/,
    '个人微信"引擎未产出回复"分支必须调 this.fallbackText(..., wechatEngineFailureReply(error)) 温和收尾，绝不静默 return',
  );
});

// ============ 定时任务/外部通道出海报也自动放 LOGO（用户 2026-07-02：「我做了个定时任务，为什么 LOGO 没有自己放上去？应该要和真人对话一样。因为我直接发送信息设计海报都会把 LOGO 自动放上去的，包括微信/企业微信/钉钉/飞书通道也要一样」）============
// 病根：定时任务执行器 jobs/executor.ts 的引擎 payload 里 logo=null 且**压根没带 brandStyle**——而对话/图/改图/导出各入口都下发
//   resolveBrandStyle(memory, media, 工作区键)，其 logoB64 正是"设计类出图自动叠 LOGO"的来源。故定时任务（以及回投外部通道）出的海报缺 LOGO。
// 定盘：执行器 payload 补上 brandStyle: resolveBrandStyle(memory, media, username)，与对话**同口径**、共用同一份 chat/brand-style.ts（同一逻辑只留一处）。
//   应用内对话与外部通道（微信/企业微信/钉钉/飞书）走的是同一次引擎跑、投递的是同一份引擎产出，故此处一处补齐即所有产出去向统一自动放 LOGO。
// （resolveBrandStyle 自身行为已由「模块E·品牌风格⑤(下发口径)」那条端到端钉死；本条只钉死"执行器确实按同口径把它接进了 payload"。）
test('定时任务/外部通道出海报自动放 LOGO·源码门禁：执行器 payload 必带 brandStyle=resolveBrandStyle(memory,media,username)，与对话同口径', () => {
  const ex = fs.readFileSync(new URL('../src/jobs/executor.ts', import.meta.url), 'utf8');
  // ① 必须从共用小模块导入品牌下发口径（与对话/图/改图/导出共用同一份·绝不各写各的）
  assert.ok(
    /import\s*\{\s*resolveBrandStyle\s*\}\s*from\s*'\.\.\/chat\/brand-style\.js'/.test(ex),
    '执行器应从 chat/brand-style.js 导入 resolveBrandStyle（与对话共用同一份下发口径·同一逻辑只留一处）',
  );
  // ② 引擎 payload 必须复用 resolveBrandStyle(memory, media, username) 现算的同一份配置
  assert.ok(
    /const\s+brandStyle\s*=\s*resolveBrandStyle\(\s*memory\s*,\s*media\s*,\s*username\s*\)/.test(ex)
      && /\n\s+brandStyle,\n\s+docFormat,\n\s+pptFormat,/.test(ex),
    'payload 必须带上现算的 brandStyle、docFormat、pptFormat，定时任务与外部通道才会遵循同一套出稿设置',
  );
  // ③ EnginePayload 把 brandStyle 列为正式类型契约字段（不是顺手塞的散字段），且沿用 null＝不下发的零回归语义
  assert.ok(
    /brandStyle\?:\s*Record<string,\s*unknown>\s*\|\s*null/.test(ex),
    'EnginePayload 应声明 brandStyle?: Record<string, unknown> | null（正式契约·品牌关且无水印时为 null 不下发）',
  );
});

// ============ 外部通道「实时对话」出海报也自动放 LOGO（用户 2026-07-04：「外部通道和定时任务，制作海报和各类文件，也要遵循品牌风格的，
//   我之前让设计海报，就没按照品牌风格自动带 LOGO」）============
// 病根（与上一条互补·同一病根另一半漏网）：上一条修的是**定时任务执行器**（jobs/executor）；而用户在企微/钉钉/飞书/个人微信里**当面对话**
//   「设计张海报」走的是另一条引擎跑——gateway-reply.ts（企微/钉钉/飞书共用）与 wechat-gateway.ts（个人微信）。这两条的 runEngineChat payload
//   **压根没带 brandStyle**（cli.py 注释甚至写着「旧版/外部通道 → None」），故当面让 AI 设计海报缺 LOGO——正是用户这次实际踩到的。
// 定盘：两条 payload 都补 brandStyle=resolveBrandStyle(memory, media, 工作区键)，与网页端/定时任务**共用同一份** chat/brand-style.ts（同一逻辑只留一处）。
//   解 LOGO→base64 需 MediaStore，故 GatewayReplyStores 补 media?（bootstrap 三官方网关 dingtalk/wecom/feishu 都把 mediaStore 接进去），
//   个人微信 WeChatGateway 直接用 this.media。品牌关且无水印 → resolveBrandStyle 返回 null（不下发·逐字节零回归）。
test('外部通道实时对话出海报自动放 LOGO·源码门禁：gateway-reply / wechat-gateway 的引擎 payload 必带 brandStyle=resolveBrandStyle(...)，且 media 已接线', () => {
  const gw = fs.readFileSync(new URL('../src/channels/gateway-reply.ts', import.meta.url), 'utf8');
  const wx = fs.readFileSync(new URL('../src/channels/wechat-gateway.ts', import.meta.url), 'utf8');
  const boot = fs.readFileSync(new URL('../src/server/bootstrap.ts', import.meta.url), 'utf8');
  // ① 企微/钉钉/飞书（gateway-reply）：从共用小模块导入 + 现算 + 进 payload；GatewayReplyStores 声明 media?（否则解不出 LOGO 字节）
  assert.ok(
    /import\s*\{\s*resolveBrandStyle\s*\}\s*from\s*'\.\.\/chat\/brand-style\.js'/.test(gw),
    'gateway-reply 应从 chat/brand-style.js 导入 resolveBrandStyle（与网页端/定时任务共用同一份·同一逻辑只留一处）',
  );
  assert.ok(
    /const\s+brandStyle\s*=\s*resolveBrandStyle\(\s*s\.memory\s*,\s*s\.media\s*,\s*workspaceKey\s*\)/.test(gw),
    'gateway-reply 应现算 brandStyle=resolveBrandStyle(s.memory, s.media, workspaceKey)',
  );
  assert.ok(
    /runEngineChat\)?\(\s*\{[^\n]*\bbrandStyle\b/.test(gw),
    'gateway-reply 的 runEngineChat payload 必须真的带上 brandStyle（否则企微/钉钉/飞书当面设计海报缺 LOGO）',
  );
  assert.ok(/media\?:\s*MediaStore/.test(gw), 'GatewayReplyStores 应声明 media?: MediaStore（供 resolveBrandStyle 反解标准 LOGO→base64）');
  // ② 个人微信（wechat-gateway）：导入 + payload 带 brandStyle: resolveBrandStyle(this.memory, this.media, username)
  assert.ok(
    /generateGatewayReply\(this\.replyStores\(\), username/.test(wx),
    'wechat-gateway 必须走公共核心（T54 起 brandStyle: resolveBrandStyle 单源在 gateway-reply·否则微信里设计海报缺 LOGO）',
  );
  // ③ bootstrap：三个官方网关的 GatewayReplyStores 都要把 mediaStore 接进去（否则 s.media 为 undefined，只有品牌色没有 LOGO）
  assert.ok(
    /new DingtalkGateway\(channelsStore,\s*\{[\s\S]{0,200}?media:\s*mediaStore/.test(boot),
    'bootstrap：DingtalkGateway 的 stores 必须带 media: mediaStore（钉钉出海报才有 LOGO）',
  );
  assert.ok(
    /new WecomGateway\(\s*channelsStore,\s*\{[\s\S]{0,200}?media:\s*mediaStore/.test(boot),
    'bootstrap：WecomGateway 的 stores 必须带 media: mediaStore（企微出海报才有 LOGO）',
  );
  assert.ok(
    /new FeishuGateway\(\s*channelsStore,\s*\{[\s\S]{0,200}?media:\s*mediaStore/.test(boot),
    'bootstrap：FeishuGateway 的 stores 必须带 media: mediaStore（飞书出海报才有 LOGO）',
  );
});

// ============ 定时任务 → 外部通道「主动推送/补发」各类文件（用户 2026-07-04「外部通道和定时任务，制作海报和各类文件，也要真发」）============
// 无人值守的定时任务产出的海报/文档/音视频等**各类文件**，要像真人在对话窗口一样**真发到外部通道**（个人微信/企微/钉钉/飞书），
// 而非只发一段文字、让文件烂在面板里。传输分两轨（同一逻辑只留一处·全复用各网关已在真机验证过的交互式交付代码）：
//   ① 能到点主动推的（个人微信/飞书）→ 原始字节直接交给既有 deliverProducts/sendProducts；
//   ② 只能应答、不能主动推的（企微/钉钉）→ 字节先落媒体库拿同源小 URL、只把 URL 引用排进持久化队列（★绝不把几 MB b64 塞进 pending JSON），
//      用户下次说话时反解回字节（refsToChannelProducts）复用 deliverProducts/pushProducts 补发。
test('定时任务→外部通道 主动推送/补发 各类文件·源码门禁：原始字节走既有交付、企微/钉钉排队只存 URL 引用不塞 b64、pushScheduledText 委托 pushScheduledProducts 不留死代码', async () => {
  const cp = fs.readFileSync(new URL('../src/channels/channel-products.ts', import.meta.url), 'utf8');
  const ex = fs.readFileSync(new URL('../src/jobs/executor.ts', import.meta.url), 'utf8');
  const pd = fs.readFileSync(new URL('../src/jobs/pending-delivery.ts', import.meta.url), 'utf8');
  const boot = fs.readFileSync(new URL('../src/server/bootstrap.ts', import.meta.url), 'utf8');
  const feishu = fs.readFileSync(new URL('../src/channels/feishu-gateway.ts', import.meta.url), 'utf8');
  const wechat = fs.readFileSync(new URL('../src/channels/wechat-gateway.ts', import.meta.url), 'utf8');
  const wecom = fs.readFileSync(new URL('../src/channels/wecom-gateway.ts', import.meta.url), 'utf8');
  const dingtalk = fs.readFileSync(new URL('../src/channels/dingtalk-gateway.ts', import.meta.url), 'utf8');

  // ① 中立叶子 channel-products.ts：单一定义统一形状 + 「URL 引用反解回字节」纯函数（补发时读媒体库磁盘→base64）。
  assert.ok(/export interface ChannelProducts\b/.test(cp), 'channel-products 必须定义 ChannelProducts（图片+文件统一形状）');
  assert.ok(/export interface PendingProductRef\b/.test(cp), 'channel-products 必须定义 PendingProductRef（排队只存 URL 引用）');
  assert.ok(/export function refsToChannelProducts\b/.test(cp), 'channel-products 必须导出 refsToChannelProducts（URL→字节反解）');
  assert.ok(
    /resolveMediaUrl\(media, ref\.url, access\)/.test(cp) && /readFileSync\([^)]*\)\.toString\(['"]base64['"]\)/.test(cp),
    'refsToChannelProducts 必须先按属主反解，再读媒体库磁盘文件转 base64（补发时反解回字节）',
  );
  // ★红线：持久化队列引用**绝不含 b64**（几 MB base64 塞进 pending JSON 会撑爆、拖慢每次 IO）——只存同源小 URL。
  const refIf = (cp.match(/export interface PendingProductRef \{[\s\S]*?\}/) || [''])[0];
  assert.ok(/\burl\b/.test(refIf) && !/\bb64\b/.test(refIf), 'PendingProductRef 只存 url 引用、绝不含 b64（防撑爆 pending JSON）');

  // ② 执行器：wantProducts（发通道）才收原始字节，视频折成 .mp4 文件；回投对话 wantProducts=false→products 恒 undefined（零回归）。
  assert.ok(/wantProducts\?:\s*boolean/.test(ex), 'runEngineToSummary 必须有 wantProducts 开关（仅发通道时收字节）');
  assert.ok(/if\s*\(wantProducts && ev\.b64\)\s*prodFiles\.push/.test(ex), '发通道时 file 事件原始字节 ev.b64 必须收进 prodFiles');
  assert.ok(/name:\s*['"]视频\.mp4['"]/.test(ex), '发通道时视频必须折成 .mp4 文件塞进 prodFiles（与交互路径同一约定）');
  assert.ok(
    /products:\s*wantProducts && \(prodImages\.length \|\| prodFiles\.length\)/.test(ex),
    'products 只在 wantProducts 且真有产物时交出（回投对话恒 undefined·零回归）',
  );
  assert.ok(
    /products\?:\s*ChannelProducts,[\s\S]*?profileDir\?:\s*string,/.test(ex),
    'ChannelDeliver 契约必须能随文本带 products?:ChannelProducts + profileDir?:string',
  );
  assert.ok(
    /deliver\(out,\s*username,\s*result\.fullText \|\| '',\s*result\.products,\s*profileDir[,)]/.test(ex),
    'deliverJobResult 必须把 products + profileDir 一起交给通道投递器',
  );
  // T141：末位再带一份「排队件来历」（kind 档 + 来源任务 id/名）——决定补发队列的 TTL 档与同名折叠判据。
  assert.ok(
    /profileDir,\s*\{[\s\S]{0,400}?kind:[\s\S]{0,200}?jobId: job\.id,[\s\S]{0,120}?jobName: job\.name,/.test(ex),
    'deliverJobResult 必须把排队件来历（kind/jobId/jobName）交给投递器（T141 补发队列按此定 TTL 与折叠）',
  );

  // ③ 持久化队列条目补 files?: PendingProductRef[]（只存 URL 引用）。
  assert.ok(/files\?:\s*PendingProductRef\[\]/.test(pd), 'PendingItem 必须能带 files?: PendingProductRef[]（排队补发的产物引用）');

  // ④ bootstrap channelDeliver 分两轨：微信/飞书主动推原始字节；企微/钉钉排队只存 URL 引用（productsToQueueRefs 落媒体库）。
  assert.ok(
    /wechatGateway\.pushScheduledProducts\(username,\s*caption,\s*products\)/.test(boot),
    '个人微信必须走 pushScheduledProducts（文本+产物一起真发）',
  );
  assert.ok(
    /feishuGateway\.pushScheduledProducts\(username,\s*caption,\s*products\)/.test(boot),
    '飞书必须走 pushScheduledProducts（文本+产物一起真发）',
  );
  // ★T147：实现搬去 gateway-common.productsToQueueRefs（企微断线兜底也要用同一段）——两头一起钉：公共件仍落媒体库、bootstrap 真在用公共件。
  const gwCommonRefs = fs.readFileSync(new URL('../src/channels/gateway-common.ts', import.meta.url), 'utf8');
  assert.ok(
    /media\.save\(profileDir,/.test(gwCommonRefs) && /media\.saveFileB64\(profileDir,/.test(gwCommonRefs),
    'T147：productsToQueueRefs 收口到 gateway-common，仍把字节落进本用户媒体库拿同源 URL（图/文件两路）',
  );
  const services = await import('../src/server/business-services.js');
  const common = await import('../src/channels/gateway-common.js');
  assert.strictEqual(services.gwProductsToQueueRefs, common.productsToQueueRefs, '启动后使用的必须是网关共用的函数本身');
  assert.ok(
    boot.includes("await import('./business-services.js')") && /gwProductsToQueueRefs\(mediaStore,\s*profileDir,\s*products\)/.test(boot),
    'T147：bootstrap 改用公共件（同一逻辑只留一处·企微断线兜底与定时投递共用）',
  );
  assert.ok(
    /enqueue\(username,\s*'wecom',\s*\{\s*text:\s*caption,\s*files:\s*refs[,\s}]/.test(boot),
    '企微排队必须带产物 URL 引用（2026-08-29 起先试主动推·推不成/有产物再排队·refs 同源 URL）',
  );
  assert.ok(
    /enqueue\(username,\s*'dingtalk',\s*\{\s*text:\s*caption,\s*files:\s*productsToQueueRefs\(\)/.test(boot),
    '钉钉排队必须带产物 URL 引用（productsToQueueRefs）',
  );

  // ⑤ 飞书/微信网关：pushScheduledProducts 存在，且 pushScheduledText 委托给它（DRY·不重复两份会话解析/超窗判定·不留死代码）。
  assert.ok(
    /async pushScheduledProducts\(/.test(feishu) && /return this\.pushScheduledProducts\(workspaceKey,\s*text\)/.test(feishu),
    '飞书 pushScheduledText 必须委托 pushScheduledProducts（同一逻辑只留一处）',
  );
  assert.ok(
    /async pushScheduledProducts\(/.test(wechat) && /return this\.pushScheduledProducts\(username,\s*text\)/.test(wechat),
    '个人微信 pushScheduledText 必须委托 pushScheduledProducts（同一逻辑只留一处）',
  );

  // ⑥ 企微/钉钉网关：补发时 drain 出 it.files 引用 → 共享详细反解/结算 → 复用 deliverProducts/pushProducts 真发。
  //   T54：引用反解随消费骨架进公共件；网关侧钉的改盯「走公共件 + 直推原语」。
  assert.ok(
    /drainPendingDeliveries\(this\.pendingDelivery, ctx\.workspaceKey, 'wecom'/.test(wecom) && /settlePendingProductBatches\(/.test(wecom) && /this\.deliverProducts\(ctx,\s*reqId,\s*qp\.images,\s*qp\.files,\s*phonePace\)/.test(wecom),
    '企微补发必须走共享详细反解结算、复用 deliverProducts 真发到手机端',
  );
  assert.ok(
    /drainPendingDeliveries\(this\.pending, ctx\.workspaceKey, 'dingtalk'/.test(dingtalk) && /this\.pushProducts\(ctx,\s*msg,\s*qp\.images,\s*qp\.files\)/.test(dingtalk),
    '钉钉补发必须把排队 URL 引用反解回字节、复用 pushProducts 直推钉钉对话',
  );

  // ⑦ 单一定义（5g·同一逻辑只留一处）：refsToChannelProducts 只在 channel-products.ts 定义，别处只 import、绝不重定义。
  for (const [name, src] of [['executor', ex], ['bootstrap', boot], ['feishu', feishu], ['wechat', wechat], ['wecom', wecom], ['dingtalk', dingtalk]] as const) {
    assert.ok(!/export function refsToChannelProducts\b/.test(src), `${name} 不得重定义 refsToChannelProducts（只在 channel-products.ts 定义一处）`);
  }
});

// —— 网关访问闸·GatewayAccessStore（06 篇 §五 配对/审批·安全关键）：默认全放行零回归；开 allowlist 后拦陌生人；
//    求聊清单登记/放行/隔离/落盘/上限。关键防线钉成攻击样本（安全先行）。——
test('网关访问闸·GatewayAccessStore：默认全放行(零回归)/开名单后拦陌生人/放行/求聊登记/隔离/落盘/上限', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-gwaccess-'));
  try {
    const store = new GatewayAccessStore(appRoot);

    // ① 默认 all（零回归·血泪红线）：没开闸就一个字都不拦——任何陌生人都放行，与从前行为一模一样。
    assert.equal(store.getConfig('boss', 'wechat').mode, 'all', '缺省模式＝all（全放行）');
    assert.equal(store.isAllowed('boss', 'wechat', '陌生人甲'), true, '默认 all：陌生人也放行（零回归）');
    assert.equal(store.isAllowed('boss', 'wechat', '任何人'), true, '默认 all：任何发信人都放行');

    // ② 攻击样本：切到 allowlist 后，**没被拉进名单的陌生人一律拦下**（不再能白嫖机器人/烧额度）。
    store.setMode('boss', 'wechat', 'allowlist');
    assert.equal(store.isAllowed('boss', 'wechat', '陌生人甲'), false, 'allowlist：名单外陌生人被拦');
    assert.equal(store.getConfig('boss', 'wechat').mode, 'allowlist', '模式已切到 allowlist 并落盘');

    // ③ 放行：加进名单即可聊；重复放行幂等（返回 false）；空 id 不塞脏。
    assert.equal(store.allow('boss', 'wechat', '张经理'), true, '首次放行返回 true');
    assert.equal(store.isAllowed('boss', 'wechat', '张经理'), true, '放行后可聊');
    assert.equal(store.allow('boss', 'wechat', '张经理'), false, '重复放行幂等→false');
    assert.equal(store.allow('boss', 'wechat', '   '), false, '空 id 放行→false，绝不塞脏');
    assert.equal(store.isAllowed('boss', 'wechat', ''), true, '拿不到发信人身份→放行（宁可不拦、不误伤）');

    // ④ 移出名单：不再放行；无此人→false。
    assert.equal(store.disallow('boss', 'wechat', '张经理'), true, '移出名单返回 true');
    assert.equal(store.isAllowed('boss', 'wechat', '张经理'), false, '移出后不再放行');
    assert.equal(store.disallow('boss', 'wechat', '没这人'), false, '移出不存在者→false');

    // ⑤ 求聊登记：首次 firstTime=true（供网关只回一次「待主人确认」），再来 false；count 累加；预览截断+去空白；名字更新。
    const first = store.noteBlocked('boss', 'wechat', '陌生人乙', { name: '乙', textPreview: '  你好\n我是ABC公司  想咨询  ' });
    assert.equal(first.firstTime, true, '陌生人首次被拦→firstTime=true');
    const again = store.noteBlocked('boss', 'wechat', '陌生人乙', { textPreview: '在吗' });
    assert.equal(again.firstTime, false, '同一陌生人再来→firstTime=false（不重复骚扰式回复）');
    const seen = store.listSeen('boss', 'wechat');
    const rec = seen.find((s) => s.id === '陌生人乙');
    assert.ok(rec && rec.count === 2, '求聊清单累计条数=2');
    assert.equal(rec?.name, '乙', '带上显示名');
    assert.ok(rec && !/\s{2,}|\n/.test(rec.lastText || ''), '预览已折叠空白/换行');
    assert.ok(rec && (rec.lastText || '').length <= 60, '预览有长度上限（≤60）');

    // ⑥ 放行会把此人从求聊清单移除（审批即出列）。
    store.allow('boss', 'wechat', '陌生人乙');
    assert.ok(!store.listSeen('boss', 'wechat').some((s) => s.id === '陌生人乙'), '放行后从求聊清单移除');

    // ⑦ 隔离：同一发信人在角色 A 放行，不代表角色 B 放行；同角色不同平台也各自隔离。
    store.setMode('mkt', 'wechat', 'allowlist');
    assert.equal(store.isAllowed('mkt', 'wechat', '张经理'), false, '角色隔离：boss 的名单不影响 mkt');
    assert.equal(store.getConfig('boss', 'wecom').mode, 'all', '平台隔离：boss/wechat 开闸不影响 boss/wecom（仍 all）');

    // ⑧ 落盘可复原（换机/重启不丢配置与名单）。
    store.allow('boss', 'wechat', '重启也要在的人');
    const store2 = new GatewayAccessStore(appRoot);
    assert.equal(store2.getConfig('boss', 'wechat').mode, 'allowlist', '重启后模式仍在');
    assert.equal(store2.isAllowed('boss', 'wechat', '重启也要在的人'), true, '重启后名单仍在');

    // ⑨ 求聊清单上限：狂灌超过上限，条数被夹住（防陌生人刷爆磁盘）。
    for (let i = 0; i < 260; i++) store.noteBlocked('flood', 'wechat', 'sender-' + i, { textPreview: 'x' });
    assert.ok(store.listSeen('flood', 'wechat').length <= 200, '求聊清单不超过上限（防刷爆）');

    // ⑩ 清空求聊清单（指定一个 / 全清）。
    store.noteBlocked('c', 'wechat', 'p1');
    store.noteBlocked('c', 'wechat', 'p2');
    store.clearSeen('c', 'wechat', 'p1');
    assert.equal(store.listSeen('c', 'wechat').length, 1, '按 id 清一个');
    store.clearSeen('c', 'wechat');
    assert.equal(store.listSeen('c', 'wechat').length, 0, '全清');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

// —— 网关访问闸·gateInbound（四通道共用同一判定，保证行为一致）：未接闸放行(零回归)/放行/拦下+仅首次提示。——
test('网关访问闸·gateInbound：未接闸放行(零回归)/名单外拦下且仅第一次提示一次/名单内放行', () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-gwgate-'));
  try {
    // ① 未接访问闸（access=undefined）→ 一律放行、不提示（零回归：老部署没这个 store 也照常收发）。
    const off = gateInbound(undefined, 'boss', 'wechat', '任何人', { textPreview: '在吗' });
    assert.deepEqual(off, { allowed: true, notifyStranger: false }, '没接闸→放行、不提示（零回归）');

    const access = new GatewayAccessStore(appRoot);
    // ② 默认 all：接了闸但没开 allowlist → 仍放行（零回归）。
    assert.equal(gateInbound(access, 'boss', 'wechat', '陌生人', {}).allowed, true, '默认 all：放行');

    // ③ 开 allowlist 后：名单外陌生人被拦；**只有第一次** notifyStranger=true（之后沉默，不当骚扰工具）。
    access.setMode('boss', 'wechat', 'allowlist');
    const g1 = gateInbound(access, 'boss', 'wechat', '陌生人', { name: '路人', textPreview: '你好' });
    assert.deepEqual(g1, { allowed: false, notifyStranger: true }, '名单外首次→拦下且提示一次');
    const g2 = gateInbound(access, 'boss', 'wechat', '陌生人', { textPreview: '还在吗' });
    assert.deepEqual(g2, { allowed: false, notifyStranger: false }, '同一陌生人再来→仍拦、但不再提示');
    assert.ok(access.listSeen('boss', 'wechat').some((s) => s.id === '陌生人'), '被拦者进求聊清单供审批');

    // ④ 放行名单内的人 → allowed=true、不提示。
    access.allow('boss', 'wechat', '张经理');
    assert.deepEqual(gateInbound(access, 'boss', 'wechat', '张经理', {}), { allowed: true, notifyStranger: false }, '名单内→放行');

    // ⑤ 礼貌提示语存在且不泄露内部信息（不含"主人"字样等，仅告知待确认）。
    assert.ok(typeof GATE_NOTICE === 'string' && GATE_NOTICE.length > 0, '有一次性礼貌提示语');
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

// —— 待办管理 / 会话检索·全通道对齐门禁（改一处先摸全链 / 多入口口径一致）——
//    网页对话（routes.ts）注入了未完成待办 + 会话自动召回；但 AI 还有**外部通道入口**（个人微信 / 官方钉钉·企微·飞书）。
//    这两条路径曾各自独立、此前只在知识装配上对齐过（assemble.ts）——待办 / 会话召回是后加到网页端的，极易漏在外部通道，
//    结果就是「用户在微信找 AI 却看不到自己的待办、AI 也不会翻旧对话」——功能只做了一半。此闸钉死两条外部通道也**同口径注入**：
//    ① gateway-reply.ts（官方钉钉/企微/飞书共用核心）：按 workspaceKey 从 jobs 渲染待办 + 召回，且真折进 memoryFinal 才算注入；
//    ② wechat-gateway.ts（个人微信自有 generateAndReply）：按 username(=默认角色 workspaceKey) 同样从 jobs 注入 + 折进 memoryFinal；
//    ③ bootstrap.ts：jobs / conversations 两个 store 必须接进全部四个通道；TodoStore 已退役、不得再有 todos 接线。
//    （纯扫源码·零行为改——守「同一个 AI 大脑（记忆/知识/待办/会话召回）在所有对话入口一致」这条红线）
test('待办并入定时任务 / 会话检索·全通道对齐门禁：个人微信 + 官方网关也从 jobs 注入未完成手动任务（待办）+ 会话召回（与网页端同口径），bootstrap 四通道都接 jobs/conversations 店', () => {
  const gwSrc = fs.readFileSync(new URL('../src/channels/gateway-reply.ts', import.meta.url), 'utf8');
  const wxSrc = readWechatGatewaySrc(); // T54：个人微信的装配/回写并入公共核心——合并看（wechat+engine-chat+gateway-reply）
  const bootSrc = fs.readFileSync(new URL('../src/server/bootstrap.ts', import.meta.url), 'utf8');

  // ① 官方网关共用核心 gateway-reply.ts：按 workspaceKey 从 **jobs** 渲染待办 + 会话召回，且**真折进 memoryFinal**（否则白算没喂模型）。
  assert.ok(/s\.jobs\s*\?\s*s\.jobs\.renderTodoBlock\(workspaceKey\)/.test(gwSrc), 'gateway-reply 必须按 workspaceKey 从 jobs 渲染未完成手动任务（待办）块');
  assert.ok(/s\.conversations\s*\?\s*buildConvRecallBlock\(s\.conversations\.recall\(workspaceKey/.test(gwSrc), 'gateway-reply 必须按 workspaceKey 做会话自动召回');
  assert.ok(/const historyBlock = \[[^\]]*convRecallBlock[^\]]*todoBlock[^\]]*\]/.test(gwSrc), 'gateway-reply 的 convRecallBlock + todoBlock 必须折进 historyBlock（附带状态档）');
  assert.ok(/\{ tier: 'history', text: historyBlock \}/.test(gwSrc), 'gateway-reply 的 history 预算档必须喂 historyBlock（含待办/召回）');

  // ② 个人微信自有 generateAndReply（键为 username＝默认角色 workspaceKey）：同样从 jobs 注入 + 折进 history 档。
  assert.ok(/s\.jobs\s*\?\s*s\.jobs\.renderTodoBlock\(workspaceKey\)/.test(wxSrc), '个人微信必须注入未完成待办块（T54 并入公共核心·renderTodoBlock 单源在 gateway-reply·合并读盯住）');
  assert.ok(/s\.conversations\s*\?\s*buildConvRecallBlock\(s\.conversations\.recall\(workspaceKey/.test(wxSrc), '个人微信必须做会话自动召回（T54 并入公共核心·合并读盯住）');
  assert.ok(/generateGatewayReply\(this\.replyStores\(\), username/.test(wxSrc), '个人微信的 convRecallBlock + todoBlock 折进 history 预算档（T54 并入公共核心·historyBlock 单源在 gateway-reply）');

  // ③ TodoStore 已退役：两条通道都不得再引用旧 todos（待办改走 jobs.renderTodoBlock）。
  assert.ok(!/s\.todos\b/.test(gwSrc), 'gateway-reply 不得再引用旧 s.todos（已并入 s.jobs.renderTodoBlock）');
  assert.ok(!/this\.todos\b/.test(wxSrc), '个人微信不得再引用旧 this.todos（已并入 this.jobs.renderTodoBlock）');

  // ④ bootstrap：jobs / conversations 必须接进全部四个通道——三个官方网关 store 包各一次 + 个人微信位参；且不得再有 todos 接线。
  const jobsInBags = (bootSrc.match(/jobs:\s*jobsStore/g) || []).length;
  const convInBags = (bootSrc.match(/conversations:\s*conversationStore/g) || []).length;
  assert.ok(jobsInBags >= 3, `三个官方网关 store 包都要带 jobs: jobsStore（实测 ${jobsInBags} 处，应≥3）`);
  assert.ok(convInBags >= 3, `三个官方网关 store 包都要带 conversations: conversationStore（实测 ${convInBags} 处，应≥3）`);
  assert.ok(!/todos:\s*todoStore/.test(bootSrc), 'TodoStore 已退役：bootstrap 不得再往通道注入 todos: todoStore');
  assert.ok(/new WechatGateway\([^;]*knowledgeVec,\s*conversationStore,\s*gatewayAccess,\s*toolSettingsStore(,\s*kbTaskManager,\s*bigDataStore(,\s*usageStore)?)?\)/.test(bootSrc), '个人微信 WechatGateway 构造末位接 knowledgeVec, conversationStore, gatewayAccess, toolSettingsStore（待办已并入 jobsStore·经 jobs.renderTodoBlock 注入；#437 工具/插件纳管末位追加 toolSettingsStore）');
});

// —— 网关访问闸·全通道接线门禁（06 篇 §五「配对/审批」·安全先行·改一处先摸全链）——
//    §五 访问闸只有「四个入站通道都接、且都接在正确位置」才真的挡得住白嫖与泄露：
//    ① 四个网关都 import 并调用 gateInbound(this.access, ..., '<平台>')、命中拦下就 `return`（不驱动引擎）；
//    ② 安全关键·顺序：闸必须在「补发 drain」之前——否则陌生人一条消息就把主人排队的定时早报/网页产出漏发给他；
//       个人微信更要在 rememberPeer 之前——否则会把陌生人误记成「最近聊天对象」，主人下次主动推送直接推给陌生人；
//    ③ bootstrap 建一个 GatewayAccessStore 并接进全部四个网关（否则通道 this.access 为空＝永远全放行，闸是死的）。
//    （纯扫源码·零行为改；这是把「安全护栏」钉成回归样本，防日后有人挪动闸的位置把主人产出漏出去）
test('网关访问闸·全通道接线门禁：四通道都在 drain/rememberPeer 之前挡陌生人 + bootstrap 四通道都接店（06 篇 §五）', () => {
  const wxSrc = fs.readFileSync(new URL('../src/channels/wechat-gateway.ts', import.meta.url), 'utf8');
  const dtSrc = fs.readFileSync(new URL('../src/channels/dingtalk-gateway.ts', import.meta.url), 'utf8');
  const wcSrc = fs.readFileSync(new URL('../src/channels/wecom-gateway.ts', import.meta.url), 'utf8');
  const fsSrc = fs.readFileSync(new URL('../src/channels/feishu-gateway.ts', import.meta.url), 'utf8');
  const bootSrc = fs.readFileSync(new URL('../src/server/bootstrap.ts', import.meta.url), 'utf8');

  // ① 四个网关都 import gateInbound + 命中拦下就 return（各平台字面量对号，防复制粘贴串平台）。
  for (const [name, src, platform] of [
    ['个人微信', wxSrc, 'wechat'],
    ['钉钉', dtSrc, 'dingtalk'],
    ['企业微信', wcSrc, 'wecom'],
    ['飞书', fsSrc, 'feishu'],
  ] as const) {
    assert.ok(/import \{ gateInbound, GATE_NOTICE, type GatewayAccessStore \} from '\.\/gateway-access\.js'/.test(src), `${name}网关必须 import gateInbound/GATE_NOTICE/GatewayAccessStore`);
    const gi = src.indexOf('gateInbound(this.access');
    assert.ok(gi >= 0, `${name}网关必须调用 gateInbound(this.access, ...)`);
    assert.ok(src.slice(gi, gi + 160).includes(`'${platform}'`), `${name}网关的 gateInbound 平台字面量必须是 '${platform}'`);
    assert.ok(/if \(!gate\.allowed\) \{[\s\S]*?return;\s*\}/.test(src.slice(gi)), `${name}网关拦下未授权发信人必须 return（不驱动引擎）`);
  }

  // ② 安全关键·顺序：闸在「补发 drain」之前（个人微信/钉钉/企微都有 drain）；个人微信另需在 rememberPeer 之前。
  const wxGate = wxSrc.indexOf('gateInbound(this.access');
  assert.ok(wxGate >= 0 && wxGate < wxSrc.indexOf("drainPendingDeliveries(this.pending, username, 'wechat'"), '个人微信：访问闸必须在补发 drain 之前（否则漏发主人定时产出给陌生人）');
  assert.ok(wxGate < wxSrc.indexOf('if (ctxToken) this.rememberPeer('), '个人微信：访问闸必须在 rememberPeer 之前（否则把陌生人误记成推送对象、主人产出推给陌生人）');
  const dtGate = dtSrc.indexOf('gateInbound(this.access');
  assert.ok(dtGate >= 0 && dtGate < dtSrc.indexOf("drainPendingDeliveries(this.pending, ctx.workspaceKey, 'dingtalk'"), '钉钉：访问闸必须在补发 drain 之前');
  const wcGate = wcSrc.indexOf('gateInbound(this.access');
  assert.ok(wcGate >= 0 && wcGate < wcSrc.indexOf("drainPendingDeliveries(this.pendingDelivery, ctx.workspaceKey, 'wecom'"), '企微：访问闸必须在补发 drain 之前');
  // 飞书无 drain，则至少要在「驱动引擎」之前挡住（generateGatewayReply( 带括号只出现在调用处，import 用逗号不带括号）。
  const fsGate = fsSrc.indexOf('gateInbound(this.access');
  assert.ok(fsGate >= 0 && fsGate < fsSrc.indexOf('generateGatewayReply('), '飞书：访问闸必须在驱动引擎（generateGatewayReply）之前');

  // ③ bootstrap：建一个 GatewayAccessStore 并接进全部四个网关（1 处 new + 4 处传入＝至少 5 次出现 gatewayAccess）。
  assert.ok(/new GatewayAccessStore\(roots\.appDataRoot\)/.test(bootSrc), 'bootstrap 必须建 GatewayAccessStore(roots.appDataRoot)');
  const passes = (bootSrc.match(/gatewayAccess/g) || []).length;
  assert.ok(passes >= 5, `gatewayAccess 必须接进全部四个网关（1 处声明 + 4 处传入，实测 ${passes} 次，应≥5）`);
});

// —— 网关访问闸·拥有者控制接口门禁（06 篇 §五·安全先行：权限红线钉成样本）——
//    访问闸「谁能聊」是安全关键：控制接口必须 ① 全部挂 requirePermission('channels')（只有能管通道的拥有者能改，绝不裸奔）；
//    ② 五个动作齐全（读现状 / 切模式 / 放行 / 移出 / 清求聊清单）；③ 按 a.workspaceKey 角色隔离（改的是自己角色的闸，不是别人的）；
//    ④ bootstrap 把 gatewayAccess 接进 createChannelsRouter（否则接口 access 为空→501，控制台是死的）。
test('网关访问闸·拥有者控制接口门禁：五动作齐全 + 全挂 channels 权限 + 角色隔离 + bootstrap 接店（06 篇 §五）', () => {
  const rtSrc = fs.readFileSync(new URL('../src/channels/routes.ts', import.meta.url), 'utf8');
  const bootSrc = fs.readFileSync(new URL('../src/server/bootstrap.ts', import.meta.url), 'utf8');

  // ① 路由签名接 access + 五个动作端点齐全。
  assert.ok(/access\?:\s*GatewayAccessStore/.test(rtSrc), 'createChannelsRouter 必须接 access?: GatewayAccessStore');
  const endpoints: Array<[RegExp, string]> = [
    [/r\.get\('\/access\/:platform',\s*requireAuth,\s*perm,/, 'GET /access/:platform（读现状）'],
    [/r\.put\('\/access\/:platform\/mode',\s*requireAuth,\s*perm,/, 'PUT /access/:platform/mode（切模式）'],
    [/r\.post\('\/access\/:platform\/allow',\s*requireAuth,\s*perm,/, 'POST /access/:platform/allow（放行）'],
    [/r\.post\('\/access\/:platform\/disallow',\s*requireAuth,\s*perm,/, 'POST /access/:platform/disallow（移出）'],
    [/r\.post\('\/access\/:platform\/clear-seen',\s*requireAuth,\s*perm,/, 'POST /access/:platform/clear-seen（清求聊清单）'],
  ];
  for (const [re, name] of endpoints) {
    assert.ok(re.test(rtSrc), `访问闸控制接口缺失或未挂 requireAuth+perm：${name}`);
  }
  // ② 五个端点都必须挂 perm（= requirePermission('channels')）——统计 /access/ 端点数与带 perm 的端点数相等，防漏挂权限裸奔。
  const accessRoutes = (rtSrc.match(/r\.(get|put|post)\('\/access\//g) || []).length;
  assert.ok(accessRoutes === 5, `访问闸控制接口应为 5 个（实测 ${accessRoutes}）`);
  const perOfAccess = (rtSrc.match(/r\.(get|put|post)\('\/access\/[^']*',\s*requireAuth,\s*perm,/g) || []).length;
  assert.ok(perOfAccess === 5, `访问闸 5 个控制接口必须全部挂 requireAuth+perm（实测 ${perOfAccess}）——权限红线不可裸奔`);
  // ③ 角色隔离：动作都取 a.workspaceKey（改的是自己角色的闸）。
  assert.ok(/access!\.setMode\(a\.workspaceKey/.test(rtSrc), '切模式必须按 a.workspaceKey 角色隔离');
  assert.ok(/access!\.allow\(a\.workspaceKey/.test(rtSrc), '放行必须按 a.workspaceKey 角色隔离');
  // ④ bootstrap：createChannelsRouter 末位接 gatewayAccess（2026-08-29 起倒数第二位多了 mediaStore——画布改图产物落库用·闸仍居末）。
  assert.ok(/createChannelsRouter\([^;]*feishuGateway,\s*mediaStore,\s*gatewayAccess\)/.test(bootSrc), 'bootstrap createChannelsRouter 必须末位接 gatewayAccess');
});

test('工具纳管·五处 payload 都下发 disabled_tools（#437）：网页对话/定时任务/官方网关/个人微信/接口服务一处都不能漏（漏了＝那条通道的角色开关白设）', () => {
  // 只读源码比对·不碰运行中产品·零行为改。守的是「你在插件页关掉的工具，处处都关掉」这条一致性契约——
  //   哪处 spawn 忘了把本角色的减法名单塞进 payload，那条通道就会无视用户的开关（安全/一致性回归）。
  const sites: Array<[string, string]> = [
    ['../src/chat/routes.ts', '网页对话'],
    ['../src/jobs/executor.ts', '定时任务'],
    ['../src/channels/gateway-reply.ts', '官方网关(钉钉/企微/飞书)+个人微信(T54 并入公共核心)'],
    ['../src/apiservice/routes.ts', '接口服务(/api/v1)'],
  ];
  for (const [rel, label] of sites) {
    const src = fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.ok(src.length > 500, `应读到 ${label} 的真实源码（非空）——读空了说明路径错位、本闸形同虚设`);
    assert.ok(src.includes('disabled_tools'), `${label}（${rel}）的 spawn payload 必须带 disabled_tools 字段`);
    assert.ok(src.includes('disabledEngineTools('), `${label}（${rel}）必须调用 toolSettings.disabledEngineTools(...) 把本角色减法名单摊平下发`);
  }
});

test('工具编辑·五处 payload 都下发 tool_overrides（#438 Part C）：网页对话/定时任务/官方网关/个人微信/接口服务同口径（漏一处＝那条通道用不上管理员调好的出厂参数）；引擎入口确实读它', () => {
  // 只读源码比对·不碰运行中产品。守「管理员在插件页调好的出厂参数，处处生效」这条一致性契约（与 disabled_tools 五处同口径）。
  const sites: Array<[string, string]> = [
    ['../src/chat/routes.ts', '网页对话'],
    ['../src/jobs/executor.ts', '定时任务'],
    ['../src/channels/gateway-reply.ts', '官方网关(钉钉/企微/飞书)+个人微信(T54 并入公共核心)'],
    ['../src/apiservice/routes.ts', '接口服务(/api/v1)'],
  ];
  for (const [rel, label] of sites) {
    const src = fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.ok(src.length > 500, `应读到 ${label} 的真实源码（非空）`);
    assert.ok(src.includes('tool_overrides'), `${label}（${rel}）的 spawn payload 必须带 tool_overrides 字段`);
    assert.ok(src.includes('effectiveOverrides('), `${label}（${rel}）必须调用 toolSettings.effectiveOverrides() 下发全局出厂参数覆盖`);
  }
  // 跨层契约：引擎入口 cli.py 必须真读 req 的 tool_overrides 并交给 tooloverrides.set_overrides（后端发了引擎不读＝白发）。
  const cliSrc = readEngineCliSrc();
  assert.ok(cliSrc.includes('tool_overrides') && cliSrc.includes('set_overrides'), '引擎 cli.py 必须读 req 的 tool_overrides 并调 tooloverrides.set_overrides（跨层对上口）');
});

// —— 长任务「已用时」心跳的长阶段判定 isTimedStatus（#448·用户原话痛点「死等、不知道要等多久」）——
//   长阶段（视频/图片/音乐/文档生成、PPT 配图、语音合成、转写、识图、多模型会诊/深度思考）要显示每秒跳动的「已用时」。
//   血泪：这条判定靠**关键词**认长阶段，而同一件事的状态文案常有两种词序——工具刚起时前端说「正在**生成视频**…」，
//   引擎播报进度时却说「**视频生成**中… 20%」。早先名单只写了动词在前的「生成视频/生成图片/生成音乐/生成文档」，
//   于是引擎那条「视频生成中…」认不出 → 计时器在工具刚调起时闪一下、被引擎第一条进度播报当场抹掉（markStatus 见非长阶段就清起始时刻），
//   恰在真正开始等的那刻消失；PPT 更糟——配图那几分钟的「正在生成配图 第 x/共 y 张…」一直不认、全程无计时。
//   现把判定收口到 utils/timedStatus、对**两种词序**都认、并把只由引擎播报的配图/会诊/深度思考也认上。这里真 import 真跑钉死：
//   谁把某个长阶段的词序/关键词改回单向、或漏认配图/会诊，计时器就会无声失效、用户又「死等」——当场红灯。
//   #451（2026-07-05）再补认四类同样"会让人干等"却之前无声漏认的长阶段：文档逐段翻译校对、PDF 保留版式就地翻译、
//   扫描件逐页 OCR 叠译文、长文/超长附件分段提炼汇总——见下方 ③b（都用引擎真实播报的原句钉死，谁改词谁漏认就红灯）。
//   #455/#456（2026-07-05）再补认两条对话工具的长阶段：微信资料整理（归集→抽文字稿）、微信聊天记录整理（取钥解密→逐会话精炼）——
//   见下方 ③d；这俩底层早有 on_status 富进度、这次一并接进对话工具，故把「归集/抽取文字稿/精炼/密钥」认上（"整理去重排序"那段是几秒的内存操作、刻意不认，见 ④）。
test('长任务「已用时」长阶段判定 isTimedStatus：两种词序都认·配图/会诊/深度思考/文档逐段/PDF翻译/扫描件OCR/长文提炼/知识库汇编/微信资料整理/微信聊天整理都认上·短阶段不误显（#448/#451/#452/#455/#456·真跑）', async () => {
  const { isTimedStatus } = await import('../../frontend/src/utils/timedStatus.js');

  // ① ★引擎真实播报的**名词在前**词序（早先无声失效的正主）——必须全认
  for (const s of [
    '视频生成中…',
    '视频生成中… 45%',
    '图片生成中…',
    '图片生成中… 80%',
    '音乐生成中…',
    '音乐生成中… 20%',
    '正在为你把文档生成出来…',
  ]) {
    assert.equal(isTimedStatus(s), true, `引擎名词在前的「…生成中」必须认作长阶段：${s}`);
  }

  // ② 前端 toolStatus 的**动词在前**词序（工具刚调起那句）——同样必须认（零回归，早先就靠它闪一下）
  for (const s of [
    '正在生成视频，可能要一两分钟，请稍候…',
    '正在生成音乐，可能要几十秒到一两分钟，请稍候…',
    '正在生成图片…',
    '正在生成文档…',
    '正在合成语音，请稍候…',
  ]) {
    assert.equal(isTimedStatus(s), true, `前端动词在前的「正在生成…」必须认作长阶段：${s}`);
  }

  // ③ ★只由引擎播报、没有「正在…」前置提示的长阶段（配图/会诊/深度思考/转写/识图/语音分段）——也要认上
  for (const s of [
    '正在为 PPT 生成配图（共 8 张）…',
    '正在生成配图 第 3/共 8 张…',
    '配图完成，正在排版生成文件…',
    '多模型会诊·循环深度思考：3 个模型（A、B、C）正并行各自深度思考后作答，请稍候…',
    '多模型会诊：3 个模型正并行深度思考中，已作答 1/3（刚回复：A）…',
    '循环深度思考：deepseek-chat 正在深入作答，随后会一轮轮回头自我审视…',
    '正在合成语音… 第 1/3 段',
    '正在转写音视频「会议录音.mp3」的语音…',
    '抽取文字稿中：已转写 2 个音/视频…',
    '正在下载视频并逐字转写，可能要一会儿，请稍候…',
  ]) {
    assert.equal(isTimedStatus(s), true, `引擎独有的长阶段必须认上：${s}`);
  }

  // ③b ★2026-07-05 新补认的长阶段（都由引擎 _task_status / status_cb 真播报、之前无声漏认 → 计时器全程不显、用户又"死等"）——必须认上。
  //    这些都是"逐条 / 逐页 / 逐段"的长循环；尤其扫描件 OCR 逐页在「识别→翻译→叠译文」几种措辞间来回跳，
  //    markStatus 一见非长阶段就清起始时刻——只认其中一半，等于每翻一页计时就归零、白算。故整串（识别 / 翻译 PDF / 译文）一起认住。
  for (const s of [
    // 整篇文档逐段翻译 / 校对 / 润色（engine fulldoc.transform_fulltext）
    '开始逐段处理（共 26 段、全文输出不缩水）…',
    '逐段处理中… 第 7/共 26 段',
    '已逐段处理完（26 段，其中 1 段保留原文）。正在生成文件…',
    // T175 新增的两条：缩水重做一次 / 限流退避直通（都必须带「逐段」二字，否则退避那几分钟计时器每次归零）
    '逐段处理中… 第 7/共 26 段产出偏短，正在换更严格的要求重做一次…',
    '逐段处理中… 第 7/共 26 段等配额重试中：「x-chat」暂时达到用量上限，正在等配额、自动重试（第 1 次，约 8 秒后）…绝不偷偷换别的模型',
    // PDF 保留版式就地翻译（engine pdftranslate）
    '正在翻译 PDF 文字… 第 3/共 12 批',
    // 扫描件逐页 OCR 叠译文（engine pdfocr）——"识别 / 未识别 / 已叠译文"三态与"翻译 PDF"交替播报，缺一态计时就断
    '正在识别第 5/32 页图里的文字…',
    '第 5 页未识别到可翻译文字，保留原图',
    '第 5 页已叠加 9 处译文',
    // 超长附件 / 长文喂模型前先分段浓缩（engine digest.condense_media / _map_reduce）
    '正在分段提炼「会议录音.mp3」内容（共 40 段）…',
    '正在提炼「会议录音.mp3」… 第 12/共 40 段',
    '正在汇总「会议录音.mp3」…',
  ]) {
    assert.equal(isTimedStatus(s), true, `新补的长阶段必须认上（否则该阶段无声漏计时·用户又"死等"）：${s}`);
  }

  // ③c ★2026-07-05 把资料汇编成一本「知识库」Word（engine chatlog_organizer/knowledge_base.compile_knowledge_base，
  //    经对话工具 make_knowledge_base_doc 的 on_status=_task_status 真播报）——逐份提炼→汇总→规划章节→逐章扩写，动辄几分钟。
  //    整串必须全程认住：头两段「提炼/汇总」原有关键词已覆盖，但到「规划章节 / 逐章编写」若掉出名单，markStatus 一见非长阶段
  //    就清起始时刻——恰在最长的逐章扩写那几分钟里计时归零（正是用户最恨的"死等"）。故连「章节 / 编写」一并认，这里逐字钉死。
  for (const s of [
    '正在从 8 份资料里提炼「销售」知识点…',   // 提炼（原有覆盖）
    '提炼中… 3/8 份资料',                      // 提炼（原有覆盖）
    '正在汇总知识要点…',                        // 汇总（原有覆盖）
    '正在规划知识库章节…',                      // ★新认：靠「章节」
    '正在编写：客户与需求（第 2/8 章）…',       // ★新认：靠「编写」（逐章扩写·最长的一段）
  ]) {
    assert.equal(isTimedStatus(s), true, `知识库汇编全程必须认作长阶段（尤其"规划章节/逐章编写"那几分钟·否则中途计时归零）：${s}`);
  }

  // ③d ★2026-07-05（#455/#456）两条对话工具的长阶段——都由引擎 on_status 真播报、这次一并接进对话工具的 _task_status，之前无声漏认。
  //    「微信资料整理·不靠密钥」：归集本机明文资料（几分钟）→逐份把文档抽成 markdown 文字稿（又几分钟）；
  //    「微信聊天记录整理」：取钥解密（兜底校验数据库密钥约 1~3 分钟）→去重整理→**逐会话精炼成稿（最长的那几分钟）**。
  //    底层 wechat_materials / export_chatlog / refine_conversations 早有富进度，只差接进对话工具（tool_organize_materials /
  //    tool_organize_chat_records）。故把「归集 / 抽取文字稿 / 精炼 / 密钥」一并认住——漏认就在最长的归集/抽稿/精炼/取钥那几分钟里
  //    计时归零、用户又"死等"。谁把这些词从状态文案改了、或从名单里删了，这条 + 引擎侧 test_materials_tool / test_organize_chat_records 一起红。
  for (const s of [
    // 微信资料整理·归集明文资料（engine wechat_materials.harvest_progress_text / tool_organize_materials）
    '正在归集明文资料（图片 / 文档 / 音视频原件，不需要密钥）…',
    '正在查找本机微信的明文资料并归集…',
    '归集资料中：已扫 1200 个文件、收下 340 份…',
    '已归集 340 份资料，正在抽成文字稿（markdown）…',
    // 微信资料整理·逐份把文档抽成 markdown 文字稿（engine wechat_materials.extract_progress_text）
    '抽取文字稿中：已看 120 篇、抽出 95 篇…',
    // 微信聊天记录整理·取钥解密（engine export._gather：兜底校验约 1~3 分钟 / 等密钥回内存·较新版本微信可能取不到）
    '正在用兜底法校验数据库密钥（约 1~3 分钟）…',
    '正在获取数据库密钥，剩余 45 秒…（较早版本的微信点开任意一个聊天可加快；较新版本可能取不到）',
    // 微信聊天记录整理·逐会话精炼成稿（engine export_chatlog / chatlog_refine.refine_conversations）——最长的那几分钟
    '正在把整理好的会话精炼成『成品』（逐段读、点要害，请耐心）…',
    '正在精炼成品… 第 8/共 20 个会话',
  ]) {
    assert.equal(isTimedStatus(s), true, `#455/#456 两条对话工具的长阶段必须认上（否则最长的归集/抽稿/精炼/取钥那几分钟无声漏计时·用户又"死等"）：${s}`);
  }

  // ③e ★2026-08-14 子代理编排（delegate_task）的长阶段——要 spawn 多个子引擎并行跑子任务、动辄一两分钟。
  //    「已用时」必须从调起（toolStatus 那句含「汇总」）一路跟到子代理进度播报（含「子代理」），绝不能中途归零。
  //    ★2026-08-15 补：失败自动重试的播报说的是子**任务**不是子**代理**（"N 个子任务疑似临时故障，自动重试一次…"）——
  //    漏认这个词，重试那几分钟计时被当场归零（同款词义分叉无声失效，正是本文件头警告的坑）。
  for (const s of [
    '正在派多个子代理并行处理子任务（各自产中间稿后汇总），可能要一两分钟，请稍候…',  // 调起那句（含 汇总）
    '已派出 3 个子代理并行处理：调研A、调研B、调研C…',                                // 引擎播报（含 子代理）
    '子代理进度 1/3：「调研A」已收尾',                                                  // 进度播报（含 子代理）
    '子代理进度 3/3：「调研C」已收尾',                                                  // 收尾播报（含 子代理）
    '2 个子任务疑似临时故障，自动重试一次…',                                            // ★重试播报（含 子任务·2026-08-15 补认）
  ]) {
    assert.equal(isTimedStatus(s), true, `子代理编排的长阶段必须认上（否则子任务跑一两分钟时「已用时」中途归零）：${s}`);
  }

  // ④ ★短阶段/瞬时切换绝不误显「已用时」（认了反而干扰）——必须为 false
  for (const s of [
    '正在整理文档内容…', // 出稿前的快速准备，非真正生成
    // #456 微信聊天记录整理里这段「整理」是内存里的去重/筛选/排序、几秒即完，绝非那几分钟的取钥/精炼——刻意不认，
    // 故名单里绝无裸"整理"一词（太泛、会误显）；真正长的两段靠"密钥/精炼"认（见 ③d）。谁一手滑把"整理"加进名单，这条立刻红。
    '正在整理（去重 · 按对象/时间筛选 · 分组排序）…',
    '正在切换备用模型…',
    '主模型暂时不可用，已临时换用「gpt-4o」接着答…',
    '当前模型看不了图，正在切换其它模型…',
    '当前模型额度用尽，正在切换备用模型…',
    '「某通道」当前所在地域访问受限，正在切换其它模型…',
    // ★这句含"文字"却绝不能误认——正因如此名单里绝无裸"文字"、只认"译文"（新补 译文/提炼/汇总 时最容易一手滑就带进裸"文字"，这条钉死）
    '当前模型看不了图片，已自动改为只把文字发给它接着答…',
  ]) {
    assert.equal(isTimedStatus(s), false, `短阶段/瞬时切换绝不能误显已用时：${s}`);
  }

  // ⑤ 空/未定义 → false（没状态就没计时）
  assert.equal(isTimedStatus(''), false, '空串 → false');
  assert.equal(isTimedStatus(undefined), false, 'undefined → false');

  // ⑥ 源码门禁：ChatHome.vue 走 import 用 utils/timedStatus、不再本地自定义（同一逻辑只留一处·门禁真跑的就是它）
  const home = readChatHomeSrc().replace(/\r\n/g, '\n'); // chatfmt merged read (toolStatus moved to utils/chatfmt)
  assert.ok(
    /import \{[^}]*\bisTimedStatus\b[^}]*\} from '\.\.\/utils\/timedStatus'/.test(home),
    '⑥ ChatHome 必须从 utils/timedStatus 引入 isTimedStatus（同一逻辑只留一处）',
  );
  // ★T118（2026-09-05）：等待秒表的文案/秒数真源迁进 utils/timedStatus 后，readChatHomeSrc 的合并读清单把
  //   timedStatus.ts 本身也读进来了——老写法「合并串里零个 function isTimedStatus」会被**真源自己**撞红。
  //   改成钉「整条对话链里 isTimedStatus 的定义有且只有一处」：比老写法更严——老写法只挡得住 ChatHome 本地再写一份，
  //   这条连任何一个拆出去的 utils 偷偷再定义一份也一并挡住（同一逻辑只留一处真源）。
  const timedDefs = (home.match(/function isTimedStatus\s*\(/g) || []).length;
  assert.equal(timedDefs, 1, `⑥ isTimedStatus 的定义必须有且只有一处（utils/timedStatus 真源），实测 ${timedDefs} 处——谁在 ChatHome 或别的 utils 又本地写了一份，这条当场红`);

  // ⑦ ★2026-07-05（#458 / #459）"总是要跑一阵"的对话工具在被调起那一刻，就该像 make_video/make_music 那样先给一句
  //    "正在…请稍候…"把等待预期立住、并从此刻起跳「已用时」——而不是让工具气泡干挂着、干等到引擎第一条进度才亮计时。
  //    这靠 ChatHome.toolStatus(name) 的初始提示（与媒体工具同一套）。#458 先补了微信资料整理 / 聊天记录整理 / 汇编知识库；
  //    #459 再补同类的多模型会诊 / PDF 就地翻译 / 整篇文档逐段转换（都被 isTimedStatus 认作长阶段、此前也一样落进空串）。
  //    这里源码门禁＋行为门禁双钉：①这些工具在 toolStatus 里都有非空初始提示；②每句初始提示都被 isTimedStatus 认作长阶段
  //    （否则调起那刻计时不亮、又"死等"）。谁把某句改成不含长阶段词（归集/精炼/提炼·章节·编写/会诊/翻译 PDF/逐段…）的措辞、
  //    或把某条删了，这条当场红——与上面 ③d 的引擎侧播报互为首尾。
  const toolStatusFn = home.match(/function toolStatus[\s\S]*?\n\}/);
  assert.ok(toolStatusFn, '⑦ 应能在 ChatHome 里定位 toolStatus 函数（结构变了本闸需同步）');
  for (const name of ['organize_materials', 'organize_chat_records', 'make_knowledge_base_doc',
                      'consult_models', 'translate_pdf_keep_layout', 'transform_document']) {
    const m: RegExpMatchArray | null = toolStatusFn[0].match(new RegExp(`name === '${name}'\\) return '([^']+)'`));
    assert.ok(m, `⑦ toolStatus 必须给「${name}」一句非空的"正在…请稍候…"初始提示（这仨总是要跑几分钟·别让人对着工具气泡干猜要等多久）`);
    assert.equal(isTimedStatus(m[1]), true, `⑦「${name}」的初始提示必须被 isTimedStatus 认作长阶段、从调起那刻就跳已用时（否则调起→引擎首条进度之间那段计时是黑的）：${m[1]}`);
  }
});

// ============================================================================
// 朗读第四档「微软在线嗓音」（用户 2026-07-08「朗读用的浏览器嗓音，也把所有的 edge tts 嗓音都加进去，
//   现在只有三个太少了，而且这三个的真实度很低」）——
//   真相：Chrome 网页里的 speechSynthesis 只能拿到本机 3 个系统嗓音（机械音），这是浏览器硬限制、
//   加不进神经嗓音。要真人级神经嗓音，只能后端联网走微软 Edge「大声朗读」那套服务合成 MP3 回传前端播放。
//   把这套的**协议算法**（Sec-MS-GEC 反爬令牌/SSML/二进制音频帧解析）与**整条接线**（净室 RawWebSocket
//   承接二进制帧、后端 /tts/edge 路由、前端第四档下拉+试听+自动兜底）钉成断言：谁改坏算法/漏了兜底/
//   把二进制帧扩展碰坏了企微网关的文本收发——跑一次立刻红。
//   诚实边界：微软合成端点对**数据中心 IP** 有反爬闸（测试机握手 403）；在用户本机这种家庭/公司网络
//   上是 Edge 每天在用的正常服务、可用。到不了微软时前端**自动退回浏览器系统嗓音**，朗读绝不哑火。
// ============================================================================
test('微软在线嗓音·协议纯函数真跑 + 二进制帧承接 + 整条接线在位（数据中心 403 时自动退回浏览器嗓音）', async () => {
  // ① 协议纯函数真跑（改坏任一个＝合成必失败）：动态 import 真实模块、不是读字符串
  const edge = await import('../src/media/edge-tts.js');
  // Sec-MS-GEC 令牌：固定时刻的期望值逐字节钉死（纪元偏移 11644473600 / 5 分钟向下取整 / ×1e7 成 100ns / SHA-256 大写）
  assert.equal(
    edge.secMsGec(1700000000000),
    '42301B335578FEFDAE2637DED1ABD614505D432559EC08032B82048483726AFF',
    'Sec-MS-GEC 令牌算法一旦漂移（纪元/取整/进制/大小写），微软合成握手必被拒——固定向量钉死',
  );
  assert.match(edge.secMsGec(Date.now()), /^[0-9A-F]{64}$/, 'Sec-MS-GEC 必须是 64 位大写十六进制');
  // 语速倍率 → SSML 百分比，夹在 -50%~+100%
  assert.equal(edge.rateToPercent(1.0), '+0%', '1.0× → +0%');
  assert.equal(edge.rateToPercent(1.5), '+50%', '1.5× → +50%');
  assert.equal(edge.rateToPercent(0.5), '-50%', '0.5× → -50%');
  assert.equal(edge.rateToPercent(3), '+100%', '超上限的语速必须夹到 +100%（绝不发非法 SSML）');
  assert.equal(edge.rateToPercent(NaN), '+0%', 'NaN 语速当 1.0（绝不把 NaN 塞进 SSML）');
  // SSML/XML 转义（防注入、防坏 XML）
  assert.equal(edge.escapeSsml('a<b>&"x\''), 'a&lt;b&gt;&amp;&quot;x&apos;', '五个 XML 特殊字符都要转义');
  // 语言标签识别（取不到回退 zh-CN）
  assert.equal(edge.langOfVoice('zh-CN-XiaoxiaoNeural'), 'zh-CN', '中文嗓音取 zh-CN');
  assert.equal(edge.langOfVoice('en-US-AriaNeural'), 'en-US', '英文嗓音取 en-US');
  assert.equal(edge.langOfVoice('???'), 'zh-CN', '取不到语言标签必须回退 zh-CN（绝不发空 xml:lang）');
  // speech.config 首帧：要 24khz mp3
  const cfg = edge.buildConfigMessage(new Date(0));
  assert.ok(cfg.includes('audio-24khz-48kbitrate-mono-mp3') && cfg.includes('Path:speech.config'), 'config 帧必须请求 mp3 且 Path:speech.config');
  // SSML 帧：voice/rate/转义/lang 都正确
  const ssml = edge.buildSsmlMessage('RID', '你好&<x>', 'zh-CN-YunxiNeural', '+50%', new Date(0));
  assert.ok(
    ssml.includes('Path:ssml') && ssml.includes("voice name='zh-CN-YunxiNeural'") && ssml.includes("rate='+50%'") && ssml.includes('&amp;&lt;x&gt;') && ssml.includes("xml:lang='zh-CN'"),
    'SSML 帧必须带对 voice/rate/转义正文/xml:lang',
  );
  // 二进制音频帧解析：2 字节大端头长 + 头(Path:audio) + 音频体；非音频帧回 null
  const hdr = Buffer.from('X-Foo:1\r\nPath:audio\r\n\r\n', 'utf8');
  const audioBody = Buffer.from([1, 2, 3, 4, 5]);
  const hl = Buffer.alloc(2); hl.writeUInt16BE(hdr.length, 0);
  const parsed = edge.parseAudioFrame(Buffer.concat([hl, hdr, audioBody]));
  assert.ok(parsed !== null && Buffer.compare(parsed, audioBody) === 0, 'parseAudioFrame 必须原样切出音频体');
  const nonAudio = Buffer.from('Path:turn.start', 'utf8');
  const nl = Buffer.alloc(2); nl.writeUInt16BE(nonAudio.length, 0);
  assert.equal(edge.parseAudioFrame(Buffer.concat([nl, nonAudio])), null, '非音频帧（Path 不是 audio）必须回 null');
  assert.equal(edge.parseAudioFrame(Buffer.from([0])), null, '残帧（不足 2 字节头长）必须回 null、绝不炸');
  // 目录映射：坏数据跳过、中文排最前、友好中文名
  const mapped = edge.mapVoices([{ ShortName: 'zh-CN-XiaoxiaoNeural', Locale: 'zh-CN', Gender: 'Female' }, { bad: 1 }, null, { ShortName: 'en-US-GuyNeural', Locale: 'en-US', Gender: 'Male' }]);
  assert.equal(mapped.length, 2, 'mapVoices 必须跳过坏数据（只留有 ShortName 的两条）');
  assert.equal(mapped[0].id, 'zh-CN-XiaoxiaoNeural', '中文嗓音必须排最前');
  assert.equal(mapped[0].label, '晓晓（女·普通话）', '常见中文嗓音要有友好中文名');
  // 外语嗓音显示名对中文用户可读：人名 + 性别 + 「语言·地区」中文名（en-US→英语·美国·走 Intl.DisplayNames，不再露 en-US 生码）；与内置兜底 en 标签同格式（消除"活目录/内置"两处不一致）
  assert.equal(mapped[1].label, 'Guy（男·英语·美国）', '外语嗓音显示名＝人名+性别+「语言·地区」中文名（en-US→英语·美国），且与 BUILTIN_EDGE_VOICES 的 en 标签同格式');
  assert.ok(edge.BUILTIN_EDGE_VOICES.some((v) => v.label === 'Aria（女·英语·美国）'), '内置兜底的英文嗓音标签必须与 labelFor 现生成的同格式（英语·美国·防两处漂移）');
  assert.ok(edge.BUILTIN_EDGE_VOICES.length >= 14, '内置兜底清单必须覆盖全部中文神经嗓音（联网拉不到时不空面板）');

  // ② 净室 RawWebSocket 承接二进制帧（承接 Edge 回传的 MP3 分片）——文本帧行为逐字节不变（企微网关零回归）
  const rawws = fs.readFileSync(new URL('../src/channels/raw-ws.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(rawws.includes("this.emitter.emit('message', { data: full.toString('utf-8') })"), '文本帧仍按 utf-8 字符串派发（企微网关只吃文本 JSON·此行绝不能变）');
  assert.ok(rawws.includes("this.emitter.emit('message', { data: full, binary: true })"), '二进制帧必须以 Buffer 形态派发、binary:true 区分（Edge 音频分片靠它收）');
  assert.ok(rawws.includes('this.fragOpcode === 0x2'), '二进制派发必须门在 opcode 0x2 下（只对真二进制帧生效）');
  // 企微网关只读文本、且防御性 String 强转 → 就算收到二进制帧也不会崩，证明新增二进制派发对它零影响
  const wecom = fs.readFileSync(new URL('../src/channels/wecom-gateway.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(wecom.includes("String((ev as { data?: string }).data ?? '')"), '企微网关消费消息必须 String 强转兜底（文本专用·与二进制音频路互不干扰）');

  // ③ 后端路由：/tts/edge/voices（取全部嗓音）+ /tts/edge（合成）都在、都要登录+chat 权限、失败回 502 让前端兜底
  const routesSrc = readChatFamilySrc();
  assert.ok(routesSrc.includes("import { synthEdge, listEdgeVoices } from '../media/edge-tts.js'"), 'routes 必须引入 edge-tts（synthEdge/listEdgeVoices）');
  assert.ok(routesSrc.includes("r.get('/tts/edge/voices', requireAuth, requirePermission('chat')"), '嗓音清单接口必须登录+chat 权限');
  assert.ok(routesSrc.includes("r.post('/tts/edge', requireAuth, requirePermission('chat')"), '合成接口必须登录+chat 权限');
  assert.ok(routesSrc.includes("out.error || '微软在线语音合成失败'"), '合成失败必须回 502{error}（前端据此自动退回浏览器嗓音）');
  const idxEdgePost = routesSrc.indexOf("r.post('/tts/edge'");
  assert.ok(routesSrc.indexOf('res.status(502)', idxEdgePost) > idxEdgePost, '/tts/edge 失败分支必须是 502（非 200 假装出声）');

  // ④ 前端 store：朗读引擎四选一含 'edge' + edgeVoiceName 持久化 + 恢复出厂清空
  const appStore = fs.readFileSync(new URL('../../frontend/src/stores/app.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(appStore.includes("export type SpeakEngine = 'model' | 'local' | 'edge' | 'browser'"), '朗读引擎类型必须含 edge（四选一）');
  assert.ok(appStore.includes('setEdgeVoiceName(name: string)'), 'store 必须有 setEdgeVoiceName（记住选的微软嗓音）');
  assert.ok(appStore.includes("edgeVoiceName: localStorage.getItem(LS.edgeVoiceName)"), '微软嗓音选择必须持久化（换会话仍记得）');
  assert.ok(/resetVoice[\s\S]{0,600}setEdgeVoiceName\(''\)/.test(appStore), '恢复默认必须清空微软嗓音选择');
  // 出厂默认引擎＝'edge'（用户 2026-07-08：几百个真实微软神经嗓音设为默认，新用户一上来就自然）：
  //   ① 从没选过（localStorage 空/垃圾值）→ 回退 'edge'（不是旧的 'browser'）；
  //   ② 但用户明确选过 'browser' 要原样保留（把 'browser' 也纳入白名单、别被 'edge' 兜底冲掉他的显式选择）；
  //   ③ setSpeakEngine 收到无效值同样回退 'edge'；④ resetVoice 恢复出厂＝回到 'edge'。
  assert.ok(
    appStore.includes("v === 'edge' || v === 'browser' ? v : 'edge'"),
    '出厂默认引擎必须是 edge：没选过/垃圾值回退 edge，且用户显式选过 browser 要保留（browser 在白名单里、不被 edge 冲掉）',
  );
  assert.ok(appStore.includes("this.setSpeakEngine('edge')"), 'resetVoice 恢复出厂必须回到 edge（与新出厂默认一致）');
  assert.ok(!/\?\s*v\s*:\s*'browser'/.test(appStore), "出厂默认不能再回退到 'browser'（默认已改为 edge，别留旧的 browser 兜底）");

  // ⑤ 前端朗读族：自动/手动朗读按当前档路由到 /api/chat/tts/edge（带语速+嗓音）+ 失败回 null → 自动退回浏览器嗓音
  //   （2026-08-24 朗读族拆 utils/speakrun.ts——synthOne/takeBatch/degradeToBrowser 全在 speakrun，合并读）
  const home = readChatHomeSrc().replace(/\r\n/g, '\n');
  assert.ok(home.includes("run.engine === 'edge' ? '/api/chat/tts/edge'"), 'synthOne 必须把 edge 档打到 /api/chat/tts/edge');
  assert.ok(home.includes('voice: app.edgeVoiceName || autoEdgeVoiceForText(text)'), 'edge 合成请求必须带嗓音：用户选了就用选的、没选才按内容语言自动挑（英文邮件用英文嗓音念）');
  // 微软档 + 自动配音时，合批不跨语言边界：每一批单一语言，绝不把英文并进中文批被晓晓念（bilingual 消息也各语言各嗓音）
  assert.ok(
    home.includes("const autoVoice = run.engine === 'edge' && !app.edgeVoiceName") &&
      home.includes('autoEdgeVoiceForText(run.queue[0]) !== batchVoice'),
    'takeBatch 在「微软档+自动配音」时必须按语言边界合批（下一句换了语言就断批），否则一句英文会被并进中文批、被晓晓念',
  );
  assert.ok(home.includes("app.speakEngine === 'edge' ? 'edge'"), '开一场朗读必须按当前档选 edge 引擎');
  assert.ok(home.includes('degradeToBrowser'), 'synthOne 失败（502/网络不通）回 null → 必须有 degradeToBrowser 兜底（朗读绝不哑火）');
  // edge 设为默认后的责任兜底：本会话连着 2 条都失败就判定连不通微软、后续同一会话直接走浏览器嗓音，别每条都白等一趟
  //   （尤其网络把连接闷掉时后端要等满 20 秒超时）。只省白等，绝不改变「念得出、不哑火」；刷新即重试。
  assert.ok(home.includes("if (run.engine === 'edge' && edgeSynthDown) return null"), '本会话确认连不通微软后，synthOne 必须直接跳过 edge（不再白打一趟）');
  assert.ok(home.includes('edgeFailStreak++') && home.includes('edgeFailStreak >= 2'), 'edge 必须连着 2 次失败才判定连不通（防偶发一次抖动就误伤整场 edge 本能用的用户）');
  assert.ok(/if \(ok\) \{\s*edgeFailStreak = 0/.test(home), 'edge 合成成功必须把连续失败计数清零（一次成功即认定网络恢复）');
  assert.ok(
    /else if \(!ac\.signal\.aborted\)\s*\{[\s\S]{0,160}noteEdgeOutcome\(run\.engine, false\)/.test(home),
    '用户主动停止（abort）绝不能计入 edge 失败（否则点了停止会误判连不通）',
  );
  // 微软在线嗓音「客户端超时兜底」（用户 2026-07-08 真机『开了自动朗读却不出声』根因＝edge 设为默认后本机连微软被闷住、
  //   后端要等满 20 秒才超时，头几条消息就像哑火）：客户端先设一道更短超时，连不通就尽快中止、退回浏览器嗓音出声（绝不哑火），
  //   并判定本会话别再白等——只有第一条会等这一下、其余直接走浏览器嗓音；刷新页面自动重试微软。
  assert.ok(/const EDGE_SYNTH_CLIENT_TIMEOUT_MS = \d+/.test(home), 'edge 合成必须有客户端超时常量（网络被闷住时别干等后端满 20 秒）');
  assert.ok(/if \(run\.engine === 'edge'\) \{\s*edgeTimer = window\.setTimeout\(/.test(home), '仅 edge 档挂客户端超时定时器（本地/大模型首调要起模型，不套这道以免误伤）');
  assert.ok(home.includes('edgeTimedOut = true'), '客户端超时回调必须标记 edgeTimedOut（好与用户主动 abort 区分开）');
  assert.ok(/if \(edgeTimedOut\) \{[\s\S]{0,200}edgeSynthDown = true/.test(home), '客户端超时即判本会话连不通微软（edgeSynthDown＝true，只有第一条会等这一下、其余直接走浏览器嗓音）');

  // ⑥ 前端 VoicePanel：第四档按钮 + 嗓音清单拉取/分组 + 试听走 edge + 兜底标签 + 浏览器档如实点破 3 嗓音硬限制
  const vp = fs.readFileSync(new URL('../../frontend/src/components/VoicePanel.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(vp.includes("app.setSpeakEngine('edge'); probeEdgeVoices()") && vp.includes('微软在线嗓音'), '朗读引擎必须有第四档「微软在线嗓音」按钮（点了顺手拉嗓音清单）');
  assert.ok(vp.includes("fetch('/api/chat/tts/edge/voices'") || vp.includes('/api/chat/tts/edge/voices'), '面板必须从 /api/chat/tts/edge/voices 取嗓音清单');
  assert.ok(vp.includes('edgeVoiceGroups') && vp.includes("from '../utils/edgevoices'"), '嗓音下拉必须按语言分组（groupEdgeVoices·中文一组在前·其余按语言各成一组）');
  assert.ok(vp.includes("engine === 'edge' ? '/api/chat/tts/edge'"), '试听必须能走 edge 端点');
  assert.ok(vp.includes("engine === 'edge' ? uiText('微软在线嗓音')"), '试听兜底提示必须能标出「微软在线嗓音」');
  assert.ok(vp.includes('浏览器硬限制') && vp.includes('选上面的「微软在线嗓音」'), '浏览器嗓音档必须如实点破 Chrome 只有 3 个系统嗓音的硬限制、并指路微软在线嗓音（对齐用户原诉求）');
  // ⑦ 合成慢/失败的排查提示必须「按引擎对症」（edge 已设为默认，绝不能再叫微软档用户去白名单 MiniMax 域名·用户 2026-07-08）：
  //    synthHost 单一逻辑：edge→speech.platform.bing.com、model→MiniMax 两域名、local→空（纯本机运算·不叫用户改网络）。
  assert.ok(vp.includes("if (engine === 'edge') return 'speech.platform.bing.com'"), 'synthHost 必须为 edge 档指向微软域名 speech.platform.bing.com（而非 MiniMax）');
  assert.ok(/synthHost\(engine: 'model' \| 'local' \| 'edge'\)/.test(vp), '网络排查域名必须收敛到单一 synthHost（同一逻辑只留一处）');
  assert.ok(vp.includes('slowSynthHint') && /slowSynthHint\s*=\s*computed/.test(vp), '试听超 8 秒的排查提示必须按当前引擎对症（slowSynthHint 计算属性）');
  assert.ok(/local[\s\S]{0,80}纯本机运算/.test(vp), 'local 档必须说明是纯本机运算·与网络无关（慢＝首次加载模型），绝不误导用户去改网络');
  assert.ok(vp.includes('const host = synthHost(engine)'), '合成失败的域名提示也必须复用 synthHost（edge 失败时指微软域名·local 不给网络提示）');
});

// —— 录屏创作·录完屏一键：自动转字幕 → 在时间线上生成「可编辑的字幕轨」（用户 2026-07-15「所有编辑都要能在预览实时看到」；承接逐句时间轴）——
//   旧做法把识别出的字幕一次性烧死回原视频、出一个成品文件——用户改不了、也看不到生效前后。这一轮改成：录完屏点一下，
//   服务端一条龙——抽音频（ffmpeg -vn 抽成 16k 单声道 wav）→ 火山逐句识别（recognize_with_timing 带时间轴）→
//   排版成**逐句带时间轴的字幕（cues）**回给剪辑台，在视频轨下方长出一条**可逐句编辑的字幕轨**（改字 / 改样式 / 拖动 /
//   预览实时可见 / 导出时随片一起烧）。视频只上传一次（流式落盘·绝不进内存·绝不二次上传 4GB），音频服务端本机抽取，
//   语音识别配置服务端 resolveRole('asr') 解析（apiKey 绝不经前端）。烧录能力仍在（导出时 / 「把字幕烧进视频」按钮）：
//   引擎 autosub_burn 保留、但其前半程复用 autosub_cues（DRY·同一条识别→排版管道只留一处）。
//   诚实红线：没配能出时间轴的 ASR → 前置 400；只识别出整段文字没逐句时间轴 → 引擎回 no_timing 且把识别到的整段文字如实带回
//   （让用户手动切分时间再用），绝不瞎编时间轴、绝不产假字幕；抽音频/识别任一失败都各自诚实原因。
//   本闸钉死整条接线不被静默改回：引擎前半程 autosub_cues（抽音频→注入式转写 seam→排版成可编辑 cues）+ autosub_burn 复用它
//   + CLI studio-autosub（is_volces 网关 + recognize_with_timing 包装·出 cues 不再要 outPath）+ 后端 subcmd 联合含 studio-autosub
//   + /auto-subtitle 路由（服务端 resolveRole('asr')·走共用 receiveMultiFileBody 信封流式收视频·空体/无 ASR 先 400·出 cues·no_timing 把文字带回前端）
//   + 前端 api studioAutoSubtitle 返回 cues。
//   用户 2026-07-17：抽哪一路音由「下方轨道选中的是哪个视频」定——选中即抽它；没选中就抽时间线上所有视频（含画中画）交引擎 amix 混音识别。
//   故请求体统一走信封格式（一行 JSON 头声明各段字节 + N 段视频字节）：单个视频＝一段信封；多个视频＝主视频作 srcPath、其余作 extraPaths 一起混。
test('录屏创作·录完屏一键自动字幕→可编辑字幕轨：引擎 autosub_cues 出逐句可编辑字幕（autosub_burn 复用它·DRY）+ CLI studio-autosub（火山带时间轴识别·is_volces 网关·出 cues 不再要 outPath）+ 后端 /auto-subtitle（服务端解析 ASR·流式收视频·出 cues·no_timing 把整段文字如实带回）+ 前端 api studioAutoSubtitle 返回 cues', () => {
  const cutSrc = readScreencutSrc().replace(/\r\n/g, '\n');
  assert.ok(/def\s+autosub_cues\s*\(/.test(cutSrc), 'screencut 必须有 autosub_cues（录完屏一键前半程：抽音频→转写→排版成逐句可编辑字幕·不烧录）');
  assert.ok(/def\s+autosub_burn\s*\(/.test(cutSrc), 'screencut 仍保留 autosub_burn（导出 / 「把字幕烧进视频」时把字幕硬烧回原视频）');
  const cuesFn = (cutSrc.match(/def\s+autosub_cues\([\s\S]*?\n\ndef\s/) || [''])[0];
  assert.ok(/transcribe_fn/.test(cuesFn), 'autosub_cues 必须走注入式 transcribe_fn 转写 seam（识别可离线门禁·screencut 不直接 import volcvoice）');
  assert.ok(/["']no_timing["']/.test(cuesFn), 'autosub_cues 必须有 no_timing 分支（只出整段文字没逐句时间轴时诚实回退·绝不瞎编时间轴）');
  assert.ok(/layout_subtitles\s*\(/.test(cuesFn) && /["']cues["']\s*:/.test(cuesFn) && /["']ok["']\s*:\s*True/.test(cuesFn), 'autosub_cues 必须排版后原样返回逐句 cues（供剪辑台建可编辑字幕轨·而非烧成一个文件）');
  const burnFn = (cutSrc.match(/def\s+autosub_burn\([\s\S]*$/) || [''])[0]; // autosub_burn 是本文件最后一个顶层函数，切到文件尾
  assert.ok(/autosub_cues\s*\(/.test(burnFn), 'autosub_burn 前半程必须复用 autosub_cues（识别→排版管道只留一处·DRY·别各写一套）');
  assert.ok(/burn_subtitles\s*\(/.test(burnFn), 'autosub_burn 必须复用 burn_subtitles 把排好版的字幕硬烧回原视频（烧录能力保留）');
  assert.ok(/def\s+_extract_wav_16k_mono\s*\(/.test(cutSrc), 'screencut 必须有 _extract_wav_16k_mono（ffmpeg 把视频抽成 16k 单声道 wav 喂识别）');
  assert.ok(/["']-vn["']/.test(cutSrc) && /["']-ar["']\s*,\s*["']16000["']/.test(cutSrc) && /["']-ac["']\s*,\s*["']1["']/.test(cutSrc), '抽音频必须 -vn 丢画面 + 16000Hz 单声道（ASR 标准口·别把整段视频送去识别）');
  // 多视频混音识别（用户 2026-07-17：没选中某段时把时间线上所有视频——含画中画——一起抽音混合识别）
  assert.ok(/def\s+_extract_wav_16k_mono_mix\s*\(/.test(cutSrc), 'screencut 必须有 _extract_wav_16k_mono_mix（把多个视频的声音混成一路 16k 单声道 wav 喂识别）');
  const mixFn = (cutSrc.match(/def\s+_extract_wav_16k_mono_mix\([\s\S]*?\n\ndef\s/) || [''])[0];
  assert.ok(/_extract_wav_16k_mono\s*\(/.test(mixFn), '_extract_wav_16k_mono_mix 必须复用 _extract_wav_16k_mono 逐源抽音（DRY·没音轨那路自动被跳过·绝不因一路无声整体失败）');
  assert.ok(/amix=inputs=/.test(mixFn) && /normalize=0/.test(mixFn), '_extract_wav_16k_mono_mix 必须用 amix 混音（normalize=0 不压小人声）');
  assert.ok(/def\s+autosub_cues\([^)]*extra_srcs/.test(cutSrc), 'autosub_cues 必须收 extra_srcs（额外视频·画中画等·一并混音识别）');
  assert.ok(/_extract_wav_16k_mono_mix\s*\(/.test(cuesFn), 'autosub_cues 必须用 _extract_wav_16k_mono_mix 抽音（主视频 + extra_srcs 一起混·单源即退化为抽单源·零回归）');

  const cliSrc = readCliSrc();
  const cliAutosub = (cliSrc.match(/def\s+cmd_studio_autosub\([\s\S]*?\n\ndef\s/) || [''])[0];
  assert.ok(/def\s+cmd_studio_autosub\s*\(/.test(cliSrc), 'cli 必须有 cmd_studio_autosub（读 {srcPath,asrGen,format?} 出逐句可编辑字幕）');
  assert.ok(/add_parser\(\s*["']studio-autosub["']/.test(cliSrc), 'cli 必须注册 studio-autosub 子命令');
  assert.ok(/set_defaults\(func=(?:_c\.)?cmd_studio_autosub\)/.test(cliSrc), 'studio-autosub 必须挂到 cmd_studio_autosub');
  assert.ok(/autosub_cues\s*\(/.test(cliAutosub), 'cmd_studio_autosub 必须调 autosub_cues 出可编辑字幕（不再一次性烧死一个文件）');
  assert.ok(/["']cues["']/.test(cliAutosub), 'cmd_studio_autosub 必须把逐句 cues 交回给剪辑台建可编辑字幕轨');
  assert.ok(!/outPath/.test(cliAutosub), 'cmd_studio_autosub 不再产成品文件·绝不要 outPath（否则又退回一次性烧死）');
  assert.ok(/recognize_with_timing/.test(cliSrc), 'cmd_studio_autosub 必须用 recognize_with_timing（带逐句时间轴的识别·没时间轴建不了逐句字幕）');
  assert.ok(/is_volces/.test(cliSrc), 'cmd_studio_autosub 必须用 is_volces 网关（当前只接火山方舟豆包·别家如实拒绝不假装）');
  assert.ok(/extraPaths/.test(cliAutosub) && /extra_srcs\s*=/.test(cliAutosub), 'cmd_studio_autosub 必须读 extraPaths 并作 extra_srcs 传给 autosub_cues（把主视频外的其余视频一起混音识别）');

  const runSrc = readEngineRunSrc().replace(/\r\n/g, '\n'); // 2026-08-23 语音/翻译运行族拆出 engine-voice.ts——合并读（engine-run+engine-voice）
  assert.ok(/'studio-autosub'/.test(runSrc), 'engine-run 的 studio subcmd 联合类型必须含 studio-autosub（否则后端调不到）');
  const stResult = /export\s+interface\s+StudioResult\s*\{[\s\S]*?\n\}/.exec(runSrc)?.[0] || '';
  assert.ok(/reason\?:\s*string/.test(stResult), 'StudioResult 必须带 reason?（no_timing 等机器可判原因·供路由分流）');
  assert.ok(/transcript\?:\s*string/.test(stResult), 'StudioResult 必须带 transcript?（只出整段文字没时间轴时把文字如实带回·别让用户白录一场）');

  const routesSrc = readStudioRoutesSrc().replace(/\r\n/g, '\n');
  assert.ok(/r\.post\(\s*['"]\/auto-subtitle['"]/.test(routesSrc), '后端必须有 /auto-subtitle 路由');
  const autoRoute = /r\.post\(\s*['"]\/auto-subtitle['"][\s\S]*?\n {2}\}\);/.exec(routesSrc)?.[0] || '';
  assert.ok(autoRoute, '必须能定位 /auto-subtitle 路由体');
  assert.ok(/resolveRole\(\s*a\.workspaceKey\s*,\s*['"]asr['"]\s*\)/.test(autoRoute), '/auto-subtitle 必须服务端 resolveRole(asr) 解析语音识别配置（apiKey 绝不经前端）');
  assert.ok(/'studio-autosub'/.test(autoRoute), '/auto-subtitle 必须调引擎 studio-autosub');
  assert.ok(/receiveMultiFileBody\(/.test(autoRoute), '/auto-subtitle 必须走共用的流式收字节器 receiveMultiFileBody（信封头声明各段字节·边收边写盘·内含 4GB 上限·绝不整坨进内存·与多素材导出同一逻辑只留一处）');
  assert.ok(/extraPaths/.test(autoRoute) && /srcPaths\.slice\(1\)/.test(autoRoute), '/auto-subtitle 必须把「第一段之外的其余视频」(srcPaths.slice(1)) 作 extraPaths 交引擎一起混音识别（用户没选中某段时识别时间线上所有视频·含画中画）');
  assert.ok(/srcPaths\s*\[\s*0\s*\]/.test(autoRoute), '/auto-subtitle 必须以信封第一段为主视频 srcPath');
  assert.ok(/status\(400\)/.test(autoRoute), '/auto-subtitle 必须在没配 ASR / 空视频时先 400（别白收一大坨再假装）');
  assert.ok(/\bcues\b/.test(autoRoute), '/auto-subtitle 必须把引擎的逐句 cues 转发给前端（建可编辑字幕轨·而非保存成片）');
  assert.ok(!/saveStream/.test(autoRoute), '/auto-subtitle 不再把成片保存进媒体库（改成回传可编辑字幕·别再产一次性文件）');
  // no_timing 时把识别到的整段文字如实带回前端（让用户手动切分时间再用）——路由体必须转发 out.transcript / out.reason
  assert.ok(/out\.transcript|payload\.transcript|\btranscript\b/.test(autoRoute), '/auto-subtitle 必须把引擎带回的 transcript 转发给前端（no_timing 时别把识别到的文字丢了）');
  assert.ok(/out\.reason|payload\.reason|\breason\b/.test(autoRoute), '/auto-subtitle 必须把引擎的 reason（no_timing 等）转发给前端好分流处置');

  const apiSrc = fs.readFileSync(new URL('../../../apps/frontend/src/api/studio.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/export\s+async\s+function\s+studioAutoSubtitle/.test(apiSrc), '前端 api/studio 必须导出 studioAutoSubtitle');
  assert.ok(/auto-subtitle/.test(apiSrc), '前端 api 必须打 /api/studio/auto-subtitle');
  const apiAuto = (apiSrc.match(/export\s+async\s+function\s+studioAutoSubtitle[\s\S]*?\n\}/) || [''])[0];
  assert.ok(/\bcues\b/.test(apiAuto), '前端 studioAutoSubtitle 必须解析并返回逐句 cues（供剪辑台建可编辑字幕轨）');
  // 支持一个或多个视频：多个时走「一行 JSON 头（files[].bytes）+ N 段字节」信封（与多素材导出同一条流式管道·服务端 receiveMultiFileBody 切回）
  assert.ok(/video:\s*Blob\s*\|\s*Blob\[\]/.test(apiAuto), '前端 studioAutoSubtitle 必须接受 Blob | Blob[]（没选中某段时把时间线上所有视频一起交去混音识别）');
  assert.ok(/bytes:\s*b\.size/.test(apiAuto) && /JSON\.stringify\(header\)\s*\+\s*'\\n'/.test(apiAuto), '前端 studioAutoSubtitle 必须按信封格式上传（首行 JSON 头声明各段字节 + 换行分界 + 顺序拼各段字节·与多素材导出共用一条管道）');
});

test('录屏创作·一键「转成 MP4」：把浏览器录出的 WebM 原样重编码成通吃各端的 MP4（不剪辑、不改内容），专治 PPT 插不进 / 发微信打不开 / 老播放器不认', async () => {
  // 为什么：MediaRecorder 只稳定产 WebM，而 PPT、微信、老旧播放器多半不认；一键在本机 ffmpeg 原样转成 H.264/AAC MP4 就到处能放。
  //   全链源码门禁——引擎子命令、后端路由、前端 API，任一处被静默改坏都当场红灯（面板按钮已随 Option A 退役、迁进剪辑器）。
  const engineRunSrc = fs.readFileSync(new URL('../src/core/engine-run.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/'studio-transcode'/.test(engineRunSrc), 'runEngineStudio 子命令联合类型必须含 studio-transcode（否则 spawn 引擎会被 TS 拦下）');

  const routesSrc = readStudioRoutesSrc().replace(/\r\n/g, '\n');
  assert.ok(/\/transcode/.test(routesSrc), '后端必须挂 POST /transcode 路由');
  assert.ok(/'studio-transcode'/.test(routesSrc), '/transcode 必须调引擎 studio-transcode 真跑 ffmpeg');
  assert.ok(/ndjsonHead\(res\)/.test(routesSrc), '/transcode 必须以 NDJSON 边转边推进度（长录像重编码可能好几分钟）');
  assert.ok(
    /bytes === 0/.test(routesSrc) && routesSrc.includes('没有收到录像数据（请先录制或选择一段视频再转换格式）'),
    '/transcode 空录像体仍必须在 spawn/流式之前先如实 400、且报 transcode 专属人话（2026-08-25 前言归一·守住 e2e-studio ⑩ 诚实边界）',
  );

  const studioApiSrc = fs.readFileSync(new URL('../../frontend/src/api/studio.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/export async function studioTranscode/.test(studioApiSrc), '前端必须导出 studioTranscode');
  assert.ok(/\/api\/studio\/transcode/.test(studioApiSrc), 'studioTranscode 必须打 /api/studio/transcode');
  assert.ok(/octet-stream/.test(studioApiSrc), 'studioTranscode 必须以 octet-stream 直传原始字节（绕开 JSON 体积上限）');
  assert.ok(/readNdjsonStream/.test(studioApiSrc), 'studioTranscode 必须用 readNdjsonStream 逐行读进度流');
  // 面板侧「转成 MP4」按钮已随 Option A 彻底退役、迁进剪辑器（StudioEditor 复用同一条 studioTranscode 管道）——
  //   结果页不再挂 runTranscode/transcodeStage/mp4Url，故此处不再断言面板 wiring；「结果页彻底退役（Option A）」那条门禁反向钉死它已退役。
});

// —— 录屏创作·一键「压缩变小·方便分享」把大录像缩成小 MP4（用户 2026-07-14「继续优化录屏创作」）——
test('录屏创作·一键「压缩变小」：把又大又长的屏幕录像缩到最宽 1280 + 提高压缩率重编码成小得多的 MP4（发微信/邮件更省事），不用填任何参数、点一下就压；和「转成 MP4」两回事（那个只换格式保画质、这个专为缩小体积）；只有真变小才敢说「小了百分之几」，压完反而没变小就绝不谎报', async () => {
  // 为什么：录屏动辄几百 MB 发不出去，「压缩变小」是把体积砍下来的一键出口——缩宽到 ≤1280 + CRF 提一档，够清楚又小得多。
  //   全在本机 ffmpeg（scale + libx264），无大模型不联网。全链源码门禁——引擎子命令、后端路由、前端 API，任一处被静默改坏当场红灯；诚实红线：compressSavedPct 在没变小时必须回 0、绝不假称变小。
  const engineRunSrc = fs.readFileSync(new URL('../src/core/engine-run.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/'studio-compress'/.test(engineRunSrc), 'runEngineStudio 子命令联合类型必须含 studio-compress（否则 spawn 引擎会被 TS 拦下）');

  const routesSrc = readStudioRoutesSrc().replace(/\r\n/g, '\n');
  assert.ok(/'\/compress'/.test(routesSrc), '后端必须挂 POST /compress 路由');
  assert.ok(/'studio-compress'/.test(routesSrc), '/compress 必须调引擎 studio-compress 真跑 ffmpeg 缩小重编码');
  assert.ok(/ndjsonHead\(res\)/.test(routesSrc), '/compress 必须以 NDJSON 边压边推进度');
  assert.ok(
    /bytes === 0/.test(routesSrc) && routesSrc.includes('没有收到录像数据（请先录制或选择一段视频再压缩）'),
    '/compress 空录像体仍必须在 spawn/流式之前先如实 400、且报 compress 专属人话（2026-08-25 前言归一·守住 e2e-studio ⑯ 诚实边界）',
  );
  assert.ok(/name: 'share\.mp4'[\s\S]{0,80}video\/mp4/.test(routesSrc), '/compress 压缩成片必须以 video/mp4 落媒体库（归到 videos/ 分类、同源可直接 <video src> 播放）');

  const studioApiSrc = fs.readFileSync(new URL('../../frontend/src/api/studio.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/export async function studioCompress/.test(studioApiSrc), '前端必须导出 studioCompress');
  assert.ok(/\/api\/studio\/compress/.test(studioApiSrc), 'studioCompress 必须打 /api/studio/compress');
  assert.ok(/octet-stream/.test(studioApiSrc), 'studioCompress 必须以 octet-stream 直传原始字节（绕开 JSON 体积上限）');
  assert.ok(/readNdjsonStream/.test(studioApiSrc), 'studioCompress 必须用 readNdjsonStream 逐行读进度流');
});

// —— 定时任务/外部通道·API 不稳定不再判死任务（用户 2026-08-12「大模型 API 延迟或不稳定时任务就失败」）——
//    四层防线联动：① 引擎 agent.py 终局 error 带 transient 分类（瞬时=网络断/超时/5xx/限流/挂死，终态=鉴权/参数/地区）；
//    ② 引擎无人值守耐心档（payload.unattended → 连接重试 12→24 轮、就地重连 4→8 次）；
//    ③ 定时任务 executor 对 transient 失败整轮重跑（45s/90s 两轮，产物只在成功时统一投递故绝不重复发件）；
//    ④ 外部通道 runEngineChat 同款重试（回复只在最后统一发出）。看门狗挂死杀进程也算瞬时（可重跑）。
//    本闸钉死这套链路的结构件：谁把重试删了、把 unattended 接线断了、或把 transient 字段弄丢，跑 npm test 立刻红。
test('韧性·API 不稳定不判死任务：引擎 transient 分类 + 无人值守耐心档 + 定时任务/外部通道整轮重跑 全链源码闸', () => {
  // ① 引擎 agent.py：终局 error 事件必须带 transient 字段（链尾兜底 + 各分支都标）
  const agentSrc = readAgentSrc();
  assert.match(agentSrc, /"type": "error", "error": last_err, "transient": last_transient\}/, 'run_agent 链尾 error 必须携带 last_transient 分类');
  assert.match(agentSrc, /last_transient = True\s+# 网络断\/读流中断\/连接开不了＝瞬时类/, '网络断/读流中断必须标瞬时（可整轮重跑）');
  assert.match(agentSrc, /last_transient = False\s+# 鉴权失效：重试无意义/, '鉴权失效必须标非瞬时（重跑无意义·不空烧）');
  // 「其余 HTTP 错误经统一判据分类」这件事，原先在这里用一条读源码的正则钉（钉的是写法）。
  //   现在换成**行为断言**顶上，不在这里重复钉：engine/tests/test_agent_fallback_auth.py
  //   TestErrorTransientClassification 的 501/505 两例真跑 run_agent、真看吐出来的 error 事件——
  //   谁把那一行退回 `e.code >= 500`，501 会被判成瞬时、那两条当场红（已实测：注入即红、还原即绿）。
  // ①bis T111 一错不再整轮白干：工具回合边界换家 + 交棒工作记录 + 529/408 归类 + 405 人话
  assert.match(agentSrc, /def handoff_next\(/, 'T111 交棒 helper 必须在（回退链换家时把已完成的工作记录交给下一家）');
  assert.match(agentSrc, /def can_switch\(\)/, 'T111 工具回合边界判据必须在（emitted 不等于「已吐正文」）');
  // 「这个 HTTP 码算不算瞬时」全引擎唯一判据（agentretry.is_transient_http）。
  //   原来这里钉的是一张七元素白名单，钉住了 529/408，却钉不住「白名单本身漏了一整类」——
  //   520~527（边缘网关抖动）、598/599（代理超时）、507/509 全被漏判；落到
  //   anthropic_chat.note_cache_fallback 上就是「一次网关抖动把这台主机的提示词缓存在本进程内
  //   永久关掉，还不打一个字」。
  //   本条只剩两句，是因为判据本身已被**更强的行为断言**钉住，不必在这里用文本再钉一遍：
  //   engine/tests/test_retry_visibility.py 的 test_transient_judge_says_yes_to_every_server_side_hiccup /
  //   ..._says_no_to_permanent_and_client_side / ..._never_guesses_on_garbage 逐码真判，
  //   test_gateway_hiccup_is_actually_retried_end_to_end / test_permanent_5xx_is_not_retried_end_to_end
  //   真跑 _open_with_retry，test_gateway_hiccup_does_not_permanently_kill_prompt_cache 真跑缓存分档。
  //   留在后端这两句的职责只有一个：**只跑后端时也有一根跨运行时绊线**——
  //   ① 判据必须是完备分类的那个形状（529/408 由它蕴含）；② 棘轮：不许退回白名单枚举。
  assert.match(agentSrc, /return 500 <= c <= 599 and c not in _PERMANENT_5XX/, '「这个 HTTP 码算不算瞬时」必须是完备分类（529 过载、520~527 网关、598\/599 代理超时全在内），只排除「永远不做」那三条');
  assert.doesNotMatch(agentSrc, /_RETRYABLE_CODES\s*=\s*\(/, '不许退回「枚举已知坏码」的白名单写法——没枚举到的会被整类漏判（这条棘轮就是为此立的）');
  assert.match(agentSrc, /405: "接口地址或方法不对/, '405 必须有专门人话（多半是中转地址/网关配置问题）');
  assert.doesNotMatch(agentSrc, /402: "[^"]*(额度|限流|欠费)/, '402 话术不许含前端 friendlyError 触发词（会被劫持成「过一会儿再试」，把「不会自己好」说反）');
  // ② 引擎无人值守耐心档：set_unattended + 24 轮连接重试 + 8 次就地重连
  assert.match(agentSrc, /def set_unattended\(v\)/, 'agent 必须有 set_unattended 耐心档开关');
  assert.match(agentSrc, /tries = 24 if (_ag\.)?_UNATTENDED else 12/, '无人值守连接重试 24 轮（有人 12 轮·零回归；_ag. 前缀＝agentretry 调用期宿主缝）');
  assert.match(agentSrc, /return 8 if (_ag\.)?_UNATTENDED else 4/, '无人值守就地重连 8 次（有人 4 次·零回归）');
  // ③ 引擎 cli.py：payload.unattended 真接线进 agent（断线＝耐心档永远有人档）
  const cliSrc = readEngineCliSrc();
  assert.match(cliSrc, /_agent_mod\.set_unattended\(bool\(req\.get\("unattended", False\)\)\)/, 'cli.py 必须把 payload.unattended 接进 agent.set_unattended');
  // cli.py 主对话也必须把 FatalModelTimeout 转成 recoverable_restart + 退出码 75（API 挂死可整轮重跑）
  assert.match(cliSrc, /isinstance\(e, _digest_mod\.FatalModelTimeout\)/, 'cmd_chat 必须识别 FatalModelTimeout');
  assert.match(cliSrc, /"type": "recoverable_restart"/, 'cmd_chat 必须发 recoverable_restart 事件');
  // ④ 定时任务 executor：transient 失败整轮重跑 + payload 带 unattended + 看门狗挂死算瞬时 + recoverable_restart 处理
  const execSrc = fs.readFileSync(new URL('../src/jobs/executor.ts', import.meta.url), 'utf8');
  assert.match(execSrc, /TRANSIENT_RETRY_WAITS_MS = \[45_000, 90_000\]/, '定时任务必须有 transient 重跑退避序列（45s/90s 两轮）');
  assert.match(execSrc, /r\.error && r\.transient && retryIdx < TRANSIENT_RETRY_WAITS_MS\.length/, '重跑必须只在 error 且 transient 时触发（终态失败绝不空烧）');
  assert.match(execSrc, /unattended: true,/, '定时任务 payload 必须带 unattended: true（引擎据此拉长耐心）');
  assert.match(execSrc, /ev\.type === 'recoverable_restart'/, 'executor 必须处理 recoverable_restart（引擎挂死退出码 75）');
  assert.match(execSrc, /startEngineNoProgressWatchdog\([\s\S]*?stopEngineAndWait\(child\)[\s\S]*?transient: exited/, '静默后确认旧进程退出再考虑重跑');
  assert.match(execSrc, /r\.transient && \(effects \|\| stripThink\(text\)\.trim\(\)\)/, '已执行操作或产生输出的任务不可自动重发');
  assert.match(execSrc, /done\(\{ error: err, transient: errTransient \}\)/, 'error 收尾必须把 errTransient 传出给重跑判断');
  // ⑤ 外部通道 runEngineChat：同款重试 + 通道回复只在最后统一发出（绝不重复回消息）
  const gwSrc = readWechatGatewaySrc(); // 2026-08-30 引擎对话驱动族拆 engine-chat·合并看
  assert.match(gwSrc, /WAITS_MS = \[45_000, 90_000\]/, '外部通道必须有同款 transient 重试退避序列');
  assert.match(gwSrc, /r\.error && r\.transient && i < WAITS_MS\.length/, '外部通道重试必须只在 error 且 transient 时触发');
  assert.match(gwSrc, /errorTransient = ev\.transient === true/, '外部通道必须接住引擎 error 事件的 transient 分类');
  assert.match(gwSrc, /code === 75/, '外部通道必须把退出码 75（EX_TEMPFAIL）也算瞬时（挂死可重跑）');
  assert.match(gwSrc, /unattended: true,/, '个人微信 payload 必须带 unattended: true');
  // ⑥ 官方网关（钉钉/飞书/企微/QQ）payload 也带 unattended（四通道与个微同一耐心口径）
  const greplySrc = fs.readFileSync(new URL('../src/channels/gateway-reply.ts', import.meta.url), 'utf8');
  assert.match(greplySrc, /unattended: true,/, '官方网关 payload 必须带 unattended: true（2026-08-29 极简模式在同对象追加档位压底·行尾不再是 }）');
  // ⑦ 安全红线不动摇：这套韧性改造绝不引入任何高危开关（payload 仍无 allow_shell/operate/browser）
  const execPayload = execSrc.slice(execSrc.indexOf('const payload: EnginePayload'));
  assert.doesNotMatch(execPayload, /allow_shell|allow_operate|allow_browser/, '韧性改造绝不重引入跑命令/操作电脑/浏览器等高危开关');
});

test('重跑·全链接线：两端点守卫（生成中 409·编辑只许 in）+四网关 rerunFromWeb 钩子+前端右键菜单', () => {
  const rd = (p: string) => fs.readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const routes = rd('../src/channels/routes.ts');
  assert.ok(routes.includes('/:id/regenerate') && routes.includes('/:id/edit-resend'), '两个重跑端点必须在');
  assert.ok(/ls\.active && ls\.generating/.test(routes), '生成中守卫（409·防同通道双开引擎）');
  assert.ok(/orig\.direction !== 'in'/.test(routes), '编辑重发只许 in 消息（不能改 AI 的回复）');
  assert.ok(/fromName: orig\.fromName/.test(routes), '新 in 沿用原消息来源标识（不把外部用户消息改标「网页」）');
  // 四网关钩子（个人微信 + 企微/钉钉/飞书）
  for (const g of ['../src/channels/wechat-gateway.ts', '../src/channels/wecom-gateway.ts', '../src/channels/dingtalk-gateway.ts', '../src/channels/feishu-gateway.ts']) {
    assert.ok(/rerunFromWeb\(/.test(rd(g)), `${g}：rerunFromWeb 钩子必须在（全平台同款能力）`);
  }
  const gwReply = rd('../src/channels/gateway-reply.ts');
  assert.ok(/export function rerunFromWebGateway/.test(gwReply), '官方网关路共用 rerunFromWebGateway（同一逻辑只留一处）');
  assert.ok(/bgGenerateAndRecord/.test(gwReply), '网页输入与重跑共用同一后台生成体（DRY·不各写一份各漏一截）');
  // 前端：右键菜单两项 + 就地编辑框
  const crv = rd('../../frontend/src/components/ChannelRecordsView.vue');
  assert.ok(/重新生成/.test(crv) && /regenMsg/.test(crv), '右键「↻ 重新生成」（AI 回复条目）');
  assert.ok(/编辑并重发/.test(crv) && /saveEditMsg/.test(crv), '右键「✏️ 编辑并重发」+就地编辑框（Enter 重发·Esc 取消）');
  assert.ok(/editResendChannelReply/.test(crv) && /regenerateChannelReply/.test(crv), '前端真调两接口');
  const api = rd('../../frontend/src/api/channels.ts');
  assert.ok(/regenerateChannelReply/.test(api) && /editResendChannelReply/.test(api), 'API 客户端两函数');
});

// ============================================================================
// 网页输入框附件（2026-08-28·与主对话同款·用户「外部通道要和对话窗口一样」）
//    图片 dataUrl（识图）+ 文档（提取文字/原始字节）随当轮进引擎（引擎 cli_chat/agent 原生识别·零改动）。
//    钉死：①附件只挂当轮（不进 16 轮 history 重放·防大 base64 重复发）②路由白名单收紧（音视频 2026-08-29 起放行·只认同源 mediaUrl）③记录如实标注。
// ============================================================================
test('附件·全链接线：路由白名单+挂当轮不进 history+四网关穿线+前端管线', () => {
  const rd = (p: string) => fs.readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const routes = rd('../src/channels/routes.ts');
  assert.ok(/data:image\//.test(routes) && /\.slice\(0, 8\)/.test(routes), '路由白名单：图片必须 data:image/ 前缀·图片/文档各限 8 个');
  assert.ok(/f\.mediaUrl\.startsWith\('\/api\/media\/'\)/.test(routes), '音视频只认同源 /api/media/ 引用（2026-08-29 放行·转写后端做·防外链滥用）');
  assert.ok(/（外部通道发附件请配一句话）/.test(routes), '附件必须配一句话（通道记录只存文本·当轮消息靠它落 history）');
  const gwReply = rd('../src/channels/gateway-reply.ts');
  assert.ok(/export interface ChannelAttachments/.test(gwReply), '附件类型单点定义（ChannelAttachments）');
  assert.ok(/attachments\.images\.slice\(0, 8\)/.test(gwReply), '附件挂当轮（replyFromWeb 先落本轮 in·history 末条即当轮）');
  assert.ok(/（附件：/.test(gwReply), '记录正文如实标注附件（通道记录只存文本·看图在 OwlAgent 窗口）');
  const wechat = readWechatGatewaySrc(); // 2026-08-30 引擎对话驱动族拆 engine-chat·合并看
  assert.ok(/attachments\?: ChannelAttachments/.test(wechat), '个人微信路 generateAndReply 同款穿线');
  for (const g of ['../src/channels/wecom-gateway.ts', '../src/channels/dingtalk-gateway.ts', '../src/channels/feishu-gateway.ts']) {
    assert.ok(/replyFromWeb\(workspaceKey: string, channelId: string, text: string, attachments\?/.test(rd(g)), `${g}：replyFromWeb 扩参收附件`);
  }
  const crv = rd('../../frontend/src/components/ChannelRecordsView.vue');
  assert.ok(/useAttachmentPipeline/.test(crv) && /useComposerFileDrop/.test(crv), '前端复用主对话同一附件管线（选文件/拖拽/粘贴）');
  // 2026-08-29 起音视频放行（后端转写）：上传中拦+失败拦照旧（与主对话同款口径）·mediaUrl 随发送携带。
  const api = rd('../../frontend/src/api/channels.ts');
  assert.ok(/ChannelReplyAttachments/.test(api) && /attachments\?: ChannelReplyAttachments/.test(api), 'API 客户端带附件参数');
});

// ============================================================================
// 第四轮同款收口（2026-08-29）：极简模式 ⚡（网页输入框·与主对话同一开关同一记忆）+ 单条导出 Word/Excel。
// ============================================================================
test('第四轮同款·全链接线：极简三件事+四网关穿线+⚡钮+角标+单条导出 Word/Excel', () => {
  const rd = (p: string) => fs.readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const gwReply = rd('../src/channels/gateway-reply.ts');
  // ① 极简三件事（与网页端 chat/routes.ts 同款）：跳过技能/记忆/知识库/会话召回/待办（连判定都不做）+ 推理档压底
  assert.ok(/\(I\['', '', undefined\] as const\)|\(\['', '', undefined\] as const\)/.test(gwReply.replace(/const \[memoryBlock, kbBlock, skills\] = minimal\n    \? /, 'const [memoryBlock, kbBlock, skills] = minimal ? ').replace(/\n/g, ' ')) || /minimal\n    \? \(\['', '', undefined\] as const\)/.test(gwReply), '极简跳过三路并行判定（极速直答）');
  assert.ok(/\.\.\.\(minimal \? \{ effort: 'low' \} : \{\}\)/.test(gwReply), '极简推理档压底（effort）');
  assert.ok(/!minimal && s\.conversations/.test(gwReply) && /!minimal && s\.jobs/.test(gwReply), '会话召回/待办极简同样跳过');
  assert.ok(/\{ \.\.\.\(envelopeOf\(r\) \|\| \{\}\), minimal: true \}/.test(gwReply), '极简角标落 envelope.minimal（前端显 ⚡）');
  // ② 路由收款 + 四网关穿线
  const routes = rd('../src/channels/routes.ts');
  assert.ok(/minimal = \(req\.body as \{ minimal\?: unknown \}\)\?\.minimal === true/.test(routes), '/reply 增收 minimal');
  for (const g of ['../src/channels/wechat-gateway.ts', '../src/channels/wecom-gateway.ts', '../src/channels/dingtalk-gateway.ts', '../src/channels/feishu-gateway.ts']) {
    assert.ok(/attachments\?: ChannelAttachments,\n\s*minimal\?: boolean,/.test(rd(g)) || /attachments\?: ChannelAttachments, minimal\?: boolean/.test(rd(g).replace(/\n/g, ' ')), `${g}：replyFromWeb 扩参收 minimal（全平台）`);
  }
  const wechat = readWechatGatewaySrc(); // 2026-08-30 引擎对话驱动族拆 engine-chat·合并看
  assert.ok(/\(minimal \? \{ effort: 'low' \} : \{\}\)/.test(wechat), '个人微信路 payload 档位压底同款（T54 并入公共核心·合并读盯住）');
  // ③ 前端：⚡钮（同一开关同一记忆）+发送携带+角标+单条导出
  const crv = rd('../../frontend/src/components/ChannelRecordsView.vue');
  assert.ok(/app\.setMinimalMode\(!app\.minimalMode\)/.test(crv) && /cr-minimal-btn/.test(crv), '⚡ 极简钮（与主对话同一 app 开关·分用户记忆）');
  assert.ok(/replyToChannel\(currentId\.value, text, payloadAtt, app\.minimalMode/.test(crv), '发送带当下极简态（2026-08-29 起后随 skillIds 参数）');
  assert.ok(/m\.envelope\?\.minimal/.test(crv), '极简角标（envelope.minimal 显 ⚡「极简」）');
  assert.ok(/exportChannelDoc/.test(crv) && /\/api\/chat\/export/.test(crv), '单条导出走主对话同一导出端点');
  assert.ok(/hasMarkdownTable\(m\)/.test(crv) && /'xlsx'/.test(crv), '有表格才出 ⬇Excel（真表格可计算）·其余回复全量 ⬇Word');
  // 角标样式单源：2026-12-13 起回复方式角标（编程模式/极简/已停止）统一用 .reply-mode，基础样式只住共享文件；
  // 主对话与通道记录都只挂类名、不许各自再写一份（两视图同款·改一处两处一起变）。
  const shared = rd('../../frontend/src/styles/chat-messages.css');
  assert.ok(/\.chatapp \.reply-mode\s*\{/.test(shared), '回复方式角标样式单源住共享文件');
  const thread = rd('../../frontend/src/components/chat/ChatThread.vue');
  assert.ok(!/\n\.reply-mode\s*\{/.test(thread) && !/^\.cr-mode\s*\{/m.test(crv), '主对话与通道记录都不得私藏角标样式副本（单源）');
  assert.ok(/v-if="m\.minimal" class="reply-mode minimal-badge"/.test(thread) && /v-if="m\.envelope\?\.minimal" class="reply-mode minimal-badge"/.test(crv), '两视图的极简角标必须挂同一套类名');
});

// ============================================================================
// 第五轮同款收口（2026-08-29）：手动选用技能（🎯·与主对话同一注入位）+ 画布改图（通道侧收尾）。
// ============================================================================
test('第五轮同款·全链接线：skillIds 注入位+四网关穿线+选用 UI 拆件+image-save 落库+画布挂载', () => {
  const rd = (p: string) => fs.readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const gwReply = rd('../src/channels/gateway-reply.ts');
  // ① 手动选用技能：与 chat/routes.ts 同一注入位（renderSelected 分层块拼到最后一条 user 前·极简只跳自动、手动照带）
  assert.ok(/skillIds\?: string\[\]/.test(gwReply), 'core impl 收 skillIds');
  assert.ok(/s\.skills\.renderSelected\(workspaceKey, manualIds, text\)/.test(gwReply), '走同一 renderSelected（指令+知识+模板三层·不各写一份）');
  assert.ok(/m\.content = `\$\{sel\.block\}\\n\\n\$\{m\.content\}`\.trim\(\)/.test(gwReply.replace(/\r\n/g, '\n')), '拼到最后一条 user 消息内容前（与网页端同一注入位）');
  assert.ok(/（技能：/.test(gwReply), 'in 落库带点名技能名标注（用户看得见本轮点名了什么·诚实展示）');
  const routes = rd('../src/channels/routes.ts');
  assert.ok(/skillIds = \(Array\.isArray/.test(routes), '/reply 收 skillIds（白名单 ≤10）');
  for (const g of ['../src/channels/wechat-gateway.ts', '../src/channels/wecom-gateway.ts', '../src/channels/dingtalk-gateway.ts', '../src/channels/feishu-gateway.ts']) {
    const src = rd(g);
    assert.ok(/skillIds\?: string\[\]/.test(src), `${g}：穿线收 skillIds`);
  }
  const wechat = readWechatGatewaySrc(); // 2026-08-30 引擎对话驱动族拆 engine-chat·合并看
  assert.ok(/s\.skills\.renderSelected\(workspaceKey, manualIds, text\)/.test(wechat), '个人微信路同一注入位（T54 并入公共核心·合并读盯住 renderSelected）');
  // ② 前端：选用 UI 已从通道窗口移除（2026-08-29 用户明确要求·后端 skillIds 支持保留以便未来恢复）
  const crv = rd('../../frontend/src/components/ChannelRecordsView.vue');
  assert.ok(!/<ChannelSkillPicker/.test(crv), '技能选用 UI 已从通道窗口移除（用户明确要求）');
  // ③ 画布改图：image-save 端点（b64 白名单+落媒体库+out 图片消息）+ 前端挂同一块 CanvasPanel + 右键入口
  assert.ok(routes.includes('/:id/image-save'), 'POST /channels/:id/image-save 在');
  assert.ok(/media\.save\(a\.workspaceKey, b64, mime\)/.test(routes), '改图产物落媒体库（/api/media 同源 URL）');
  assert.ok(/'\[画布改图\]'|`\[画布改图\]/.test(routes), '落 out 图片消息带「画布改图」标注');
  assert.ok(/createChannelsRouter\(channelsStore, channelMessagesStore, wechatGateway, dingtalkGateway, wecomGateway, feishuGateway, mediaStore, gatewayAccess\)/.test(rd('../src/server/bootstrap.ts')), 'bootstrap 注入 mediaStore（倒数第二位·闸仍居末）');
});

// ============================================================================
// 第十轮同款收口（2026-08-29）：云端语音识别优先档接入通道转写（与主对话/麦克风同一口径）。
// ============================================================================
// ============================================================================
// 第十一轮同款收口（2026-08-29）：外部 IM 来的文件（飞书+钉钉·引擎 enrich 就地抽字）。
// ============================================================================
// ============================================================================
// 第十二轮同款收口（2026-08-29）：停止朗读（生成继续）+ 抠图 + PPT 在线编辑（第三轮审计抓到的漏项）。
// ============================================================================
// ============================================================================
// 第十三轮同款收口（2026-08-29）：依据来源面板（模块H·mem/kb/skill 三类）+ 错误差异化指引。
// ============================================================================
// ============================================================================
// 第十四轮同款收口（2026-08-29）：web 联网来源闭环（引擎 sources 事件转发合并）+ 空态示例 chip。
// ============================================================================
// ============================================================================
// 第十六轮同款收口（2026-08-29）：方案选择卡（propose_plans·点选即答·与 IM 端打数字同语义）。
// ============================================================================
// ============================================================================
// 第十七轮同款收口（2026-08-29）：引擎事件接收器漏网彻底清点——knowledge（AI 存知识库）与 todo（AI 管待办）
// 是**后端落库类**事件，通道漏掉＝功能缺失（微信里说「存进知识库」不真落库）。与 schedules/skillWrites 同构收口。
// 注：kbtask_start（需 KbTaskManager）与 bigdata_call（需 BigDataStore）通道 stores 未注入——列入下轮（诚实注明）。
// ============================================================================
// ============================================================================
// 第十八轮同款收口（2026-08-29）：kbtask_start（AI 从通道启动知识库整理）+ bigdata_call（计费统计/缓存）——
// 引擎事件接收器漏网 9 项至此**全部处理完毕**（4 项补齐/5 项确认天然不适用）。
// ============================================================================
// ============================================================================
// 第二十轮同款收口（2026-08-29）：通道回复记用量统计（与主对话 jobs 同语义）——面板看得到通道消耗。
// ============================================================================
test('第二十轮同款·全链接线：通道回复记用量（模型/出字量/成败）·四路注入·失败也记', () => {
  const rd = (p: string) => fs.readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r?\n/g, '\n');
  const gwReply = rd('../src/channels/gateway-reply.ts');
  const wechat = readWechatGatewaySrc(); // 2026-08-30 引擎对话驱动族拆 engine-chat·合并看
  const boot = rd('../src/server/bootstrap.ts');
  // ① core impl 记账（回退链首位模型·出字量·成败·失败也记 ok=false）
  // T131 起账落到**人**头上（billTo＝usernameForWorkspaceKey 反查的拥有者账号），工作区键另存一列。
  assert.ok(/s\.usage\.record\(billTo, \{ model:/.test(gwReply), '官方网关路：通道回复记用量（模型/出字量/成败）');
  assert.ok(/usernameForWorkspaceKey\(workspaceKey, \{ personas: s\.personas \}\)/.test(gwReply), 'T131：记账先反查拥有者账号（分账按客户对账）');
  assert.ok(/workspaceKey, source: 'channel'/.test(gwReply), 'T131：工作区键与来源另存两列（角色维度照样看得出来）');
  assert.ok(/ok: !r\.error/.test(gwReply), '失败也记（ok=false）——统计不缺失败样本');
  // ② 个人微信路
  assert.ok(/s\.usage\.record\(billTo, \{ model:/.test(wechat), '个人微信路同款记账（T54 并入公共核心·合并读盯住）');
  // ③ 注入：三官方网关 store 包 + 个人微信构造末位
  assert.ok((boot.match(/usage: usageStore/g) || []).length >= 3, '三官方网关注入 usageStore');
  assert.ok(/toolSettingsStore, kbTaskManager, bigDataStore, usageStore\)/.test(boot), '个人微信构造末位注入 usageStore');
});

test('第十八轮同款·全链接线：kbtask 真启动（公开模式复核）+bigdata 记统计写缓存+三网关注入', () => {
  const rd = (p: string) => fs.readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r?\n/g, '\n');
  const wechat = readWechatGatewaySrc(); // 2026-08-30 引擎对话驱动族拆 engine-chat·合并看
  const gwReply = rd('../src/channels/gateway-reply.ts');
  const boot = rd('../src/server/bootstrap.ts');
  // ① 接收器认两事件（截断·两 resolve 都带）
  assert.ok(/ev\.type === 'kbtask_start'/.test(wechat) && /ev\.type === 'bigdata_call'/.test(wechat), '接收器认 kbtask_start/bigdata_call（漏网最后两项）');
  assert.ok(/kbTaskStarts\.length \? \{ kbTaskStarts \}/.test(wechat) && /bigdataCalls\.length \? \{ bigdataCalls \}/.test(wechat), '两 resolve 分支都带');
  // ② core impl 消费：kbtask 真启动（公开模式婉拒·与 kbtask 路由同口径；未注入给指引）；bigdata 记统计+写缓存
  assert.ok(/isPublicMode\(\)/.test(gwReply) && /云端模式不支持整理服务器上的文件夹/.test(gwReply), 'kbtask 公开模式复核婉拒（越权风险·与 kbtask 路由同口径）');
  assert.ok(/s\.kbTasks\.start\(workspaceKey/.test(gwReply), 'kbtask 真启动后台长任务（与主对话同语义）');
  assert.ok(/知识库」面板/.test(gwReply), '未注入/启动失败给人话指引（绝不静默）');
  assert.ok(/recordCall\(workspaceKey/.test(gwReply) && /cacheSet\(workspaceKey/.test(gwReply), 'bigdata 记统计+写缓存（不再绕开那层）');
  assert.ok(/s\.kbTasks\.start\(workspaceKey/.test(wechat) && /s\.bigData\.recordCall\(workspaceKey/.test(wechat), '个人微信路同款消费（第十九轮补齐·构造末位可选参·T54 并入公共核心后合并读盯住）');
  // ③ bootstrap 三网关注入 manager
  assert.ok((boot.match(/kbTasks: kbTaskManager/g) || []).length >= 3 && /new WechatGateway\([^)]*kbTaskManager, bigDataStore(, usageStore)?\)/.test(boot), '三官方网关具名注入+个人微信末位注入 kbTaskManager/bigDataStore（第十九轮补齐）');
  assert.ok((boot.match(/bigDataStore/g) || []).length >= 4, '三官方网关+个人微信注入 bigDataStore');
});

test('第十三轮同款·全链接线：来源采集（同一 buildRetrievalProvenance）+envelope 落库+前端折叠面板+errorKind 指引', () => {
  const rd = (p: string) => fs.readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r?\n/g, '\n');
  const gwReply = rd('../src/channels/gateway-reply.ts');
  // ① 采集：三路并行顺手带回来源（mem provenance/kb items/skill applied·手动点名也并入）——与网页端同一汇总函数
  assert.ok(/buildRetrievalProvenance/.test(gwReply), '与网页端共用同一 buildRetrievalProvenance（DRY·不另写一份汇总）');
  assert.ok(/const memScope = \{ scopeId: `chan:\$\{channelId\}`[^\n]*\n[\s\S]*renderBlockAuto\(workspaceKey, text, memScope, sources => \{ memProv = sources; \}\)/.test(gwReply), '记忆与来源使用本通道同一份筛选结果');
  assert.ok(/kbPick = \{ items: \(r\.items/.test(gwReply), '知识库来源：gatewayAssemble 的 items（此前被丢掉只取 block）');
  assert.ok(/appliedSkills = \(r\?\.applied/.test(gwReply), '技能来源：autoInject 的 applied（真注入那批）');
  assert.ok(/sel\.applied/.test(gwReply), '手动点名技能也进依据来源（看得见=真注入）');
  // ② 落库：envelope.sources（ref 截断防撑爆）+ errorKind
  assert.ok(/sources\?\.slice\(0, 40\)/.test(gwReply.replace(/\./g, '.')) || /sources\?\.slice/.test(gwReply), 'sources 截 40 条落 envelope');
  // ★T147：类别取值搬去 gateway-common（四网关单源）——网页记录路走单源翻译带 errorKind，取值仍在公共件里。
  const gwCommonKind = rd('../src/channels/gateway-common.ts');
  assert.ok(/errorKind/.test(gwReply) && /friendlyChannelError/.test(gwReply), '错误差异化：网页记录路走单源翻译带 errorKind');
  assert.ok(/'no-model'/.test(gwCommonKind) && /'relogin'/.test(gwCommonKind), 'T147：错误类别单源在 gateway-common（no-model/relogin 仍在，前端指引行靠它）');
  const store = rd('../src/channels/messages-store.ts');
  assert.ok(/sources\?: Array<\{ source: string/.test(store), '存储类型带 sources');
  // ③ 前端：折叠面板（分组 mem/kb/skill·ref 截断·记忆时效小标签·内部分数不给人看）+ 错误指引行+一键重试
  //   2026-09-25：原先 score<9999 就把相关度分数显示给用户——普通对话从来不显示分数，第十三轮本意是「与主对话同款」，这里对齐
  const crv = rd('../../frontend/src/components/ChannelRecordsView.vue');
  const srcPanel = rd('../../frontend/src/components/ChannelSourcesPanel.vue');
  // 2026-12-13 起面板按「引用来源 / 长期记忆」两组折叠、各带条数（不再配图标，改用文字标签）；联网与数据集来源给可点链接。
  assert.ok(/label: uiText\('引用来源'\)/.test(srcPanel) && /label: uiText\('长期记忆'\)/.test(srcPanel) && /<summary>\{\{ group\.label \}\} · \{\{ group\.items\.length \}\}<\/summary>/.test(srcPanel), '来源折叠面板：按「引用来源 / 长期记忆」分组并各带条数（ChannelSourcesPanel 子组件·UI 自包含）');
  assert.ok(/srcLabel\(sr\.source\)/.test(srcPanel) && /if \(k === 'web'\) return uiText\('联网'\)/.test(srcPanel) && /if \(k === 'mem'\) return uiText\('记忆'\)/.test(srcPanel), '分组标签（记忆/知识库/共享库/技能/联网）');
  assert.ok(/sr\.source === 'web' \|\| sr\.source === 'dataset'\) && isHttpUrl\(sr\.ref\)/.test(srcPanel) && /rel="noopener noreferrer"/.test(srcPanel), '联网与数据集来源必须是可点链接（带 rel="noopener noreferrer"）');
  assert.ok(/v-if="sr\.note"/.test(srcPanel) && !/sr\.score/.test(srcPanel), '记忆时效小标签显示、内部相关度分数不给人看（与普通对话一致）');
  assert.ok(/m\.envelope\?\.errorKind/.test(crv) && /cr-err-retry/.test(crv), '错误指引行+「↻ 重新生成」一键重试');
  // ④ 联网来源（web）诚实边界：引擎 sources 事件通道接收器未转发——本轮三类、web 后续
  assert.ok(/spawnEngineChat 转发（第十四轮闭环）/.test(gwReply), 'web 来源第十四轮已闭环（引擎事件转发合并·不再后置）');
});

test('第十一轮同款·全链接线：飞书钉钉来文件下载→dataUrl→引擎抽字→落库', () => {
  const rd = (p: string) => fs.readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r?\n/g, '\n');
  const feishu = rd('../src/channels/feishu-gateway.ts');
  // ① 飞书：file 消息分支（file_key·type=file·与语音/图片同一台下载）→ dataUrl 随附件进引擎（引擎 enrich 就地抽字）→ 落媒体库 in 文件卡
  assert.ok(/msgType === 'file'/.test(feishu), '飞书 file 消息有分支');
  assert.ok(/fetchFileMessage/.test(feishu) && /params: \{ type: 'file' \}/.test(feishu), '下载走同一台 messageResource.get(type=file)');
  assert.ok(/files: \[\{ name: inboundFile\.name, mime: inboundFile\.mime, dataUrl: inboundFile\.dataUrl \}\]/.test(feishu), 'dataUrl 随附件进引擎（引擎 enrich_attachments 就地抽字·PDF/Word/Excel）');
  assert.ok(/file: { url: inboundFileUrl/.test(feishu), '来文件落媒体库 → in 文件卡（网页端可看可下载）');
  assert.ok(/这份文件我没能取到/.test(feishu), '取不到如实回（绝不静默）');
  const dingtalk = rd('../src/channels/dingtalk-gateway.ts');
  const rich = rd('../src/channels/dingtalk-rich.ts');
  // ② 钉钉：file 分支复用同一 messageFiles API（泛化出 fetchRobotFileAsDataUrl）
  assert.ok(/msg\.msgtype === 'file'/.test(dingtalk), '钉钉 file 消息有分支');
  assert.ok(/fetchRobotFileAsDataUrl/.test(rich) && /fetchRobotFileAsDataUrl/.test(dingtalk), '泛化下载函数（与图片同一 API·按扩展名认 MIME）');
  assert.ok(/24 \* 1024 \* 1024/.test(rich), '上限 24MB（与主对话附件口径一致）');
  assert.ok(/file: { url: inboundFileUrl/.test(dingtalk), '钉钉来文件落媒体库 → in 文件卡');
  // ③ 引擎侧事实钉住：enrich 就地抽字（通道侧只管取字节·不另写抽字）
  const cliChat = rd('../../../engine/owlagent_engine/cli_chat.py');
  assert.ok(/enrich_attachments_in_messages/.test(cliChat), '引擎 enrich_attachments_in_messages 在（dataUrl 文件进主循环前就地抽字·通道只管取字节）');
});

// 语音识别配置、每文件失败计数、失败保源与断点续传在 unit/media-preprocess-recovery.test.ts 中直接调用通道转写验证。

// ============================================================================
// 第七轮同款收口（2026-08-29）：外部 IM 来图识别（飞书先通·与主对话上传图片同款）+ 灯箱 ←→ + 改图快捷钮。
// ============================================================================
test('第七轮同款·全链接线：飞书来图下载识图落记录+灯箱←→+改图钮+其余平台如实告知', () => {
  const rd = (p: string) => fs.readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const feishu = rd('../src/channels/feishu-gateway.ts');
  // ① 来图分支：下载（与语音同一台 messageResource.get·type=image）→ base64 随附件进引擎 → 落媒体库进网页记录
  assert.ok(/msgType === 'image'/.test(feishu), '飞书 image 消息有分支（不再落「正在接入」提示）');
  assert.ok(/fetchImageMessage/.test(feishu) && /params: \{ type: 'image' \}/.test(feishu), '下载走与语音同一台 im.messageResource.get(type=image)');
  assert.ok(/\(\(inboundImage \|\| extraImages\.length\) \? \{ images: \[inboundImage, \.\.\.extraImages\]\.filter\(Boolean\) \} : \{\}\)/.test(feishu), '来图随附件进引擎识图（与主对话上传图片同款·只挂当轮·2026-08-29 第十三轮起富文本多图全量）');
  // ★第十三轮（2026-08-29·对齐企微六类）：飞书 post 富文本（图文混排·多图）+ media 视频接通
  assert.ok(/msgType === 'post'/.test(feishu) && /fetchPostMessage/.test(feishu), '飞书 post 富文本有分支（文字段进正文+全部图片段下载识图·对齐企微 mixed）');
  assert.ok(/msgType === 'media'/.test(feishu) && /fetchMediaFile/.test(feishu), '飞书 media 视频有分支（下载+嗅探+文件进引擎·引擎 ASR 抽音轨）');
  // ★个人微信 type=5 视频对齐（hasVideo/extractVideoUrl·ilink 协议无文档→探直链+校准日志）
  const wechatP = rd('../src/channels/wechat-gateway.ts');
  const wechatText = rd('../src/channels/wechat-text.ts');
  assert.ok(/hasVideo\(msg\)/.test(wechatP) && /extractVideoUrl/.test(wechatP), '个人微信：type=5 视频消息有分支（探直链→下载→嗅探→文件进引擎）');
  assert.ok(/it\.type === 5 \|\| \(it\.video_item != null\)/.test(wechatText), '个人微信：hasVideo 探取（type===5 或 video_item）');
  assert.ok(/image: { url: inboundImageUrl/.test(feishu), '来图落媒体库 → in 记录图片卡（网页端看得见对方发的图）');
  assert.ok(/这张图我没能取到/.test(feishu), '取不到如实回（绝不静默）');
  assert.ok(/按魔数认 MIME/.test(feishu), '按字节魔数认 MIME（不信任平台字段）');
  // ② 钉钉来图（2026-08-29 第八轮接通·官方公开 robots/messageFiles API）；企微仍如实告知（字段需真机校准·不假装）。
  const dingtalk = rd('../src/channels/dingtalk-gateway.ts');
  const wecom = rd('../src/channels/wecom-gateway.ts');
  assert.ok(/msg\.msgtype === 'picture'/.test(dingtalk), '钉钉 picture 消息有分支（官方 API·不再落「正在接入」）');
  assert.ok(/fetchRobotImageAsDataUrl/.test(dingtalk), '钉钉来图走官方 messageFiles 换地址下载');
  assert.ok(/image: { url: inboundImageUrl/.test(dingtalk), '钉钉来图落媒体库 → in 图片卡');
  assert.ok(/inboundImage \? \{ images: \[inboundImage\] \} : \{\}/.test(dingtalk), '钉钉来图随附件进引擎识图（第十一轮起与来文件并成展开式附件）');
  // ★企微来图预接（2026-08-29 第九轮）：多字段兜底探直链（探到即识图）+ 探不到打字段校准日志如实回（media_id 形态真机一张即校准）。
  assert.ok(/msg\.msgtype === 'image'/.test(wecom) && /msg\.imageUrl/.test(wecom), '企微 image 消息有预接分支（探到直链即识图）');
  assert.ok(/pickImageUrl/.test(rd('../src/channels/wecom-stream.ts')), '直链多字段兜底探取（与 pickVoiceText 同做法）');
  assert.ok(/字段校准/.test(wecom) && /还没适配好/.test(wecom), '探不到如实回+打字段校准日志（真机一张即校准·绝不硬猜）');
  assert.ok(/image: { url: inboundImageUrl/.test(wecom), '企微来图落媒体库 → in 图片卡');
  assert.ok(/\(\(inboundImage \|\| extraImages\.length\) \? \{ images: \[inboundImage, \.\.\.extraImages\]\.filter\(Boolean\) \} : \{\}\)/.test(wecom), '企微来图随附件进引擎识图（第十三轮起多图全量·mixed 官方可含多张）');
  assert.ok(/inboundFile \? \{ files: \[\{ name: inboundFile\.name, mime: inboundFile\.mime, dataUrl: inboundFile\.dataUrl \}\] \} : \{\}/.test(wecom), '★企微来文件/来视频随附件进引擎读内容（2026-08-29 修复：此前只传 images·文件下载解密后从没进引擎）');
  // ★企微限流防护（官方 30 条/分钟/会话·上传 30 次/分钟）：产物直发加节奏 + 进度流放缓留余量
  assert.ok(/pacePhone/.test(wecom) && /< 2200/.test(wecom), '企微：产物直发节奏 ≥2.2s/条（多图多文件连发不再瞬时齐发撞限）');
  assert.ok(/minIntervalMs: 3500/.test(wecom) && /30 条\/分钟红线/.test(wecom), '企微：进度流 3.5s 节流（≈17条/分钟·红线 30 留余量给产物）');
  // ★串行排队（对齐主对话）：企微/飞书/钉钉同通道连发不再并发跑多个引擎——图文配对（2026-08-31）后，
  //   直发（无指代）与合并批次（图文凑齐）两条路径最终都进同一串行队列（batchKey/key 两种写法都算）
  for (const [f, label] of [['../src/channels/wecom-gateway.ts', '企微'], ['../src/channels/feishu-gateway.ts', '飞书'], ['../src/channels/dingtalk-gateway.ts', '钉钉']] as const) {
    const src = rd(f);
    assert.ok(/queue\.run\((gatewayConnKey|batchKey|key)/.test(src), `${label}：消息经串行队列（直发与合并批次同队）`);
  }
  // 企微（2026-08-31 图文配对后）：所有处理路径（无指代直发/聚合器合并发出）最终都进同一串行队列
  assert.ok(/queue\.run\(batchKey/.test(wecom) && /queue\.run\(key,/.test(wecom), '企微：直发与合并批次都经串行队列');
  // ★企微超长回复分段（对齐微信/钉钉/飞书）+ 历史近图回挂（连续对话不失明）
  assert.ok(/chunkText\(plain, 3000\)/.test(wecom) && /（续…）/.test(wecom), '企微：超长回复分段续发（首段替换占位·余段新流·段间 2.2s 防撞限）');
  const gwreply = rd('../src/channels/gateway-reply.ts');
  assert.ok(/近图回挂/.test(gwreply) && /reattached < 2/.test(gwreply), '共用层：历史回挂最近 2 张来图（追问「刚才那张图」答得上·当轮附件不重复挂）');
  // ★企微原生视频消息出站（≤10MB mp4 点开即播·失败退回文件形态）+ 多人不串台归因
  assert.ok(/buildRespondVideo/.test(wecom) && /原生可播/.test(wecom), '企微：AI 视频产物走原生 video 消息（点开即播·>10MB 或失败退回文件）');
  assert.ok(/按发信人归因/.test(gwreply) && /多人共用不串台/.test(gwreply), '官方网关共用层：历史按发信人归因（一个机器人多人单聊不串台·B 的「继续」不接 A 的话题）');
  assert.ok(/按发信人归因/.test(wechatP) && /多好友不串台/.test(wechatP), '个人微信：历史按发信人归因（多好友不串台·「网页」主人代发看全量）');
  // ★企微定时产出到点主动推送（官方 101463 aibot_send_msg·此前一律排队等用户下次说话）
  const streamW = rd('../src/channels/wecom-stream.ts');
  assert.ok(/aibot_send_msg/.test(streamW) && /chat_type: 1/.test(streamW), '协议层：主动推送帧（单聊 chatid=userid·markdown）');
  assert.ok(/pushScheduled\(/.test(wecom) && /lastChat/.test(wecom) && /20 \* 3600_000/.test(wecom), '网关：最近会话记录+到点直推（20h 窗口·失败/无会话退回排队·绝不假装已推）');
  const boot2 = rd('../src/server/bootstrap.ts');
  assert.ok(/wecomGateway\.pushScheduled\(username, caption\)/.test(boot2), '投递器：企微定时产出先试主动推（产物仍排队补发）');
  // ★钉钉回复 markdown 卡片（手机端原生渲染标题/加粗/列表·失败退回纯文本绝不丢回复）
  const dingStream = rd('../src/channels/dingtalk-stream.ts');
  assert.ok(/replyMarkdownToSession/.test(dingStream) && /msgtype: 'markdown'/.test(dingStream), '钉钉：markdown 卡片回复帧（title 取首行）');
  assert.ok(/replyMarkdownToSession\(webhook, chunk\)/.test(dingtalk) && /退回纯文本/.test(dingtalk), '钉钉：主回复 markdown 优先·失败自动退回纯文本');
  // ★生图路由不垫方图（最后一公里·2026-08-30）：此前 body.size||'1024x1024' 让画图面板永远方图
  const imgRoute = rd('../src/chat/image-routes.ts');
  assert.ok(!/body\.size \|\| '1024x1024'/.test(imgRoute), '生图路由不垫方图（留空交引擎自动定横竖·面板同享新规范）');
  // ★飞书 markdown 互动卡片（原生渲染·失败退回纯文本）
  assert.ok(/sendMarkdownCard/.test(feishu) && /msg_type: 'interactive'/.test(feishu), '飞书：markdown 互动卡片发送（markdown 组件）');
  assert.ok(/sendMarkdownCard\(client, chatId, chunk\)/.test(feishu), '飞书：主回复 markdown 卡片优先·失败退回纯文本');
  // ★IM 端喊停（对齐主对话停止键·分发口即时拦截绕过排队）——T54：整块收口 gateway-common.tryStopCommand，判定/中止在公共件、各网关只剩调用。
  const gwCommon = rd('../src/channels/gateway-common.ts');
  assert.ok(/isStopCommand/.test(gwCommon) && /停止\|停\|stop/.test(gwCommon), '公共件：喊停判定（精确匹配不误伤「停止内耗怎么办」）');
  assert.ok(/abortLiveSession/.test(gwCommon) && /getLiveSession/.test(gwCommon), '公共件：喊停块真调 getLiveSession/abortLiveSession（生成中才中止）');
  for (const [f, label] of [['../src/channels/wecom-gateway.ts', '企微'], ['../src/channels/feishu-gateway.ts', '飞书'], ['../src/channels/dingtalk-gateway.ts', '钉钉'], ['../src/channels/wechat-gateway.ts', '个人微信']] as const) {
    const src = rd(f);
    assert.ok(/tryStopCommand\(\{/.test(src), `${label}：IM 喊停接线（生成中发「停止」即时中止·绕过排队）`);
  }
  // ③ 前端：灯箱 ←→ 键盘翻页（与主对话同款）+ 图片「🎨 改图」快捷钮
  const crv = rd('../../frontend/src/components/ChannelRecordsView.vue');
  assert.ok(/ArrowLeft/.test(crv) && /lightboxNav\(e\.key === 'ArrowLeft' \? -1 : 1\)/.test(crv), '灯箱开着 ←→ 键盘翻页（缩略图墙打开时让给它）');
});

// ★企微六类消息全配齐 + 媒体解密官方规格对齐（2026-08-29 第十二轮·官方文档 101463「多媒体资源解密」+ 100719「接收消息」）
//   功能级防复发：此前 16 方案全败的真因＝企微 PKCS#7 按块 32 填充（pad 可达 32），Node decipher 默认 autoPadding 只认 1..16 →
//   final() 必抛 BAD_DECRYPT → 全被吞成 null。官方原文：AES-256-CBC·PKCS#7 填充至 32 字节的倍数·IV 取 AESKey 前 16 字节。
test('企微媒体解密·官方规格往返：AES-256-CBC·PKCS#7 填充至 32 字节倍数·IV=aeskey 前 16 字节', async () => {
  const { createCipheriv, randomBytes } = await import('node:crypto');
  const { WecomGateway } = await import('../src/channels/wecom-gateway.js');
  const dec = (buf: Buffer, key: string, kind: 'image' | 'file'): Buffer | null =>
    (WecomGateway as unknown as { decryptMedia: (b: Buffer, k: string, c: 'image' | 'file') => Buffer | null }).decryptMedia(buf, key, kind);
  // 官方规格加密器（微信系 SDK PKCS7Encoder block_size=32 惯例：pad ∈ 1..32）
  const encOfficial = (plain: Buffer, key: Buffer): Buffer => {
    const pad = 32 - (plain.length % 32) || 32; // len%32===0 → pad=32
    const padded = Buffer.concat([plain, Buffer.alloc(pad, pad)]);
    const c = createCipheriv('aes-256-cbc', key, key.subarray(0, 16));
    c.setAutoPadding(false);
    return Buffer.concat([c.update(padded), c.final()]);
  };
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), randomBytes(500)]); // PNG 魔数+随机体（len%32=28→pad=4）
  const raw1 = randomBytes(32);
  const key43 = raw1.toString('base64').replace(/=$/, ''); // 43 字符 EncodingAESKey 形态（官方回调密钥样式）
  const got1 = dec(encOfficial(png, raw1), key43, 'image');
  assert.ok(got1 !== null && got1.equals(png), '★43字符密钥·PNG 完整还原（pad≤16 与 pad>16 两条路都通·旧 16 方案全败正是这里被 Node 默认 autoPadding 拒掉）');
  const png32 = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), randomBytes(504)]); // 512B=32×16 → pad=32 极端
  const raw2 = randomBytes(32);
  const got2 = dec(encOfficial(png32, raw2), raw2.toString('base64').replace(/=$/, ''), 'image');
  assert.ok(got2 !== null && got2.equals(png32), 'pad=32 极端（明文恰为 32 倍数）也完整还原');
  const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), randomBytes(300)]);
  const raw3 = randomBytes(32);
  const got3 = dec(encOfficial(pdf, raw3), raw3.toString('base64').replace(/=$/, ''), 'file');
  assert.ok(got3 !== null && got3.subarray(0, 5).toString() === '%PDF-', '文件形态：PDF 魔数还原');
  assert.equal(dec(encOfficial(png, raw1), raw2.toString('base64').replace(/=$/, ''), 'image'), null, '错钥→null（图片形态严格魔数校验·绝不把乱码发引擎）');
});

// ★串行队列功能级（对齐主对话排队·2026-08-29）：同 key 严格按到达顺序、前一条异常不连累后续、队尾跑完清理。
test('外部通道串行队列：同通道连发按序处理·异常续链·不同通道并行·跑完清理', async () => {
  const { createSerialQueue } = await import('../src/channels/gateway-common.js');
  // ★IM 喊停判定（功能级）：精确匹配·正常对话绝不误伤
  const { isStopCommand } = await import('../src/channels/gateway-common.js');
  assert.equal(isStopCommand('停止'), true, '「停止」判定为喊停');
  assert.equal(isStopCommand('停'), true, '「停」判定为喊停');
  assert.equal(isStopCommand('STOP'), true, '「stop」大小写不敏感');
  assert.equal(isStopCommand('停止内耗怎么办'), false, '正常对话绝不误伤');
  assert.equal(isStopCommand('  停止  '), true, '首尾空白容忍');
  assert.equal(isStopCommand(''), false, '空串不喊停');
  // ★媒体下载超时（防挂死串行队列）：平台媒体下载 fetch 必带 4 分钟超时（用户 2026-08-29：45s 会误杀慢网大文件）
  const wSrc = fs.readFileSync(new URL('../src/channels/wecom-gateway.ts', import.meta.url), 'utf8');
  const wFetch = (wSrc.match(/await fetch\(/g) || []).length;
  const wTimed = (wSrc.match(/AbortSignal\.timeout\(240_000\)/g) || []).length;
  assert.ok(wTimed >= 4 && wFetch === wTimed, `企微：媒体下载 fetch 全部带 4 分钟超时（${wTimed}/${wFetch}·慢网大文件能下完）——挂起连接绝不堵死串行队列`);
  const q = createSerialQueue();
  const order: string[] = [];
  const slow = (ms: number) => new Promise((r) => setTimeout(r, ms));
  // ① 同 key 三连发（第二条最慢也必须排第二）：fire-and-forget 语义（不 await）
  void q.run('a', async () => { await slow(60); order.push('a1'); });
  void q.run('a', async () => { await slow(10); order.push('a2'); });
  const aDone = q.run('a', async () => { order.push('a3'); });
  // ② 不同 key 并行（互不排队）
  let bRan = false;
  const bDone = q.run('b', async () => { await slow(20); bRan = true; order.push('b1'); });
  // 等两条链真的跑完再断言（原来固定睡 150ms：整套测试并发跑、机器一忙，三连发还没排完就断言＝冤红·2026-09-16 全量实撞）。
  //   判据一个字没放松：同 key 乱序、不同 key 互相排队（b1 落到 a3 之后）照样当场红。
  await Promise.all([aDone, bDone]);
  assert.deepEqual(order, ['b1', 'a1', 'a2', 'a3'], '同 key 严格按到达顺序（a1 最慢仍第一·b 并行先完）');
  assert.ok(bRan, '不同通道并行不阻塞');
  // ③ 前一条异常不连累后续（队列续链）
  const threw = await q.run('c', async () => { throw new Error('boom'); }).then(() => false, () => true);
  assert.ok(threw, '异常会向调用方抛出（外层 catch 可见）');
  await q.run('c', async () => { order.push('c2'); });
  assert.ok(order.includes('c2'), '前一条异常后队列照常续跑');
});

// ★企微六类消息（文本/图片/图文混排/语音/文件/视频）+ quote 引用全链门禁（官方 101463 支持的消息类型表）。
test('企微六类消息全链：mixed 图文混排 / video 视频 / quote 引用（parseBotMessage 功能级 + 网关分支）', async () => {
  const mkFrame = (body: Record<string, unknown>): { cmd: string; body: Record<string, unknown> } => ({ cmd: 'aibot_msg_callback', body });
  const k43 = 'k'.repeat(43);
  const m = parseBotMessage(mkFrame({
    msgtype: 'mixed',
    mixed: { msg_item: [
      { msgtype: 'text', text: { content: '看看这张图' } },
      { msgtype: 'image', image: { url: 'https://x.example/a.jpg', aeskey: k43 } },
    ] },
  }));
  assert.ok(m?.text === '看看这张图', 'mixed：文本段进正文（botMessageText 可取）');
  assert.ok(m?.imageUrl === 'https://x.example/a.jpg' && m?.imageAesKey === k43, 'mixed：首图出直链+aeskey（与纯图片同路下载解密识图）');
  // ★mixed 多图（官方 msg_item 可含多张·2026-08-29 补齐：此前只取第一张是弱化）
  const m2 = parseBotMessage(mkFrame({
    msgtype: 'mixed',
    mixed: { msg_item: [
      { msgtype: 'text', text: { content: '这三张都要看' } },
      { msgtype: 'image', image: { url: 'https://x.example/1.jpg', aeskey: k43 } },
      { msgtype: 'image', image: { url: 'https://x.example/2.jpg', aeskey: k43 } },
      { msgtype: 'image', image: { url: 'https://x.example/3.jpg', aeskey: k43 } },
    ] },
  }));
  assert.equal(m2?.imageUrls?.length, 3, 'mixed：全部图片段都收（不只第一张）');
  const v = parseBotMessage(mkFrame({ msgtype: 'video', video: { url: 'https://x.example/v.mp4', aeskey: k43 } }));
  assert.ok(v?.videoUrl === 'https://x.example/v.mp4' && v?.videoAesKey === k43, 'video：url+aeskey 提取（官方 100719 video 结构体）');
  const q = parseBotMessage(mkFrame({ msgtype: 'text', text: { content: '接着说' }, quote: { msgtype: 'text', text: { content: '昨天说的方案' } } }));
  assert.ok(q?.quoteText === '昨天说的方案', 'quote：引用摘要提取（用户引用某条消息回复时·拼进上下文）');
  const vq = parseBotMessage(mkFrame({ msgtype: 'text', text: { content: '这个文件' }, quote: { msgtype: 'file' } }));
  assert.ok(vq?.quoteText === '一份文件', 'quote：非文本引用给类型名（不硬猜内容）');
  // ★引用图片（第十四轮）：quote.image{url,aeskey} 提取 → 网关下载解密进附件（引用图追问 AI 看得见）
  const qi = parseBotMessage(mkFrame({ msgtype: 'text', text: { content: '这图里的数据对吗' }, quote: { msgtype: 'image', image: { url: 'https://x.example/q.jpg', aeskey: k43 } } }));
  assert.ok(qi?.quoteImage?.url === 'https://x.example/q.jpg' && qi?.quoteImage?.aesKey === k43, 'quote：引用图片提取 url+aeskey');
  // 网关分支
  const wecom = fs.readFileSync(new URL('../src/channels/wecom-gateway.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/msgtype === 'mixed' && \(msg\.imageUrls\?\.length \|\| msg\.imageUrl\)/.test(wecom), '网关：mixed 带图走识图路径（官方 mixed.msg_item·多图）');
  assert.ok(/images: \[inboundImage, \.\.\.extraImages\]\.filter\(Boolean\)/.test(wecom), '网关：全部图片随附件进引擎（多图环线·≤8 张）');
  assert.ok(/msg\.msgtype === 'video'/.test(wecom) && /视频\.mp4/.test(wecom), '网关：video 消息有分支（下载+解密+文件进引擎·100MB 内）');
  assert.ok(/msg\.quoteText/.test(wecom), '网关：quote 摘要拼进上下文（AI 才知道用户在针对哪条说话）');
  assert.ok(/msg\.quoteImage/.test(wecom) && /企微引用图通过校验/.test(wecom), '网关：引用图片下载解密随附件进引擎（引用图追问 AI 看得见那张图）');
  assert.ok(/setAutoPadding\(false\)/.test(wecom) && /pad > 32/.test(wecom), '网关：解密关自动填充+手动剥 PKCS#7-32（官方规格·Node 默认只认≤16 会误杀）');
});

// ★企微来文件格式嗅探（2026-08-29 真机修复：aibot file 消息只有 {url,aeskey} 没有文件名·引擎按扩展名选解析器——
//   恒「文件/octet-stream」会让引擎认不出 docx/pptx、抽不出文字。功能级：真容器字节 → 正确 name/ext/mime）。
test('企微来文件·格式嗅探：zip 容器看内部目录定 docx/pptx/xlsx·OLE2/PDF/图片/mp4 全认', async () => {
  const { sniffIncomingFile } = await import('../src/channels/channel-products.js');
  const { deflateRawSync } = await import('node:zlib');
  // 造最小 zip 容器（local file header + 文件名明文·与真实 docx/pptx/xlsx 同构）
  const mkZip = (entry: string): Buffer => {
    const name = Buffer.from(entry, 'latin1');
    const data = Buffer.from('<?xml version="1.0"?><x/>');
    const crc = Buffer.from([0x00, 0x00, 0x00, 0x00]); // 嗅探只看文件名·CRC 无关
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); // PK\x03\x04
    head.writeUInt16LE(20, 4); head.writeUInt16LE(0, 6); head.writeUInt16LE(0, 8);
    head.writeUInt16LE(deflateRawSync(data).length & 0xffff, 18); head.writeUInt16LE(data.length & 0xffff, 22);
    head.writeUInt16LE(name.length, 26); head.writeUInt16LE(0, 28);
    return Buffer.concat([head, name, crc, deflateRawSync(data)]);
  };
  assert.equal(sniffIncomingFile(mkZip('word/document.xml')).ext, 'docx', 'zip 内含 word/ → docx（引擎走 Word 文字抽取）');
  assert.equal(sniffIncomingFile(mkZip('ppt/slides/slide1.xml')).ext, 'pptx', 'zip 内含 ppt/ → pptx（引擎走 PPT 文字抽取）');
  assert.equal(sniffIncomingFile(mkZip('xl/worksheets/sheet1.xml')).ext, 'xlsx', 'zip 内含 xl/ → xlsx');
  assert.equal(sniffIncomingFile(Buffer.from('%PDF-1.7\n%garbage', 'latin1')).ext, 'pdf', 'PDF 魔数 → pdf');
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(64)]);
  assert.deepEqual([sniffIncomingFile(png).ext, sniffIncomingFile(png).mime], ['png', 'image/png'], 'PNG → 识图路径');
  // ★图片五格式魔数一处真源（2026-08-30 收口：此前同一张魔数表在 4 个通道文件抄了 8 份、口径各自漂移）
  const { sniffImageMime } = await import('../src/channels/channel-products.js');
  assert.equal(sniffImageMime(png), 'image/png', 'sniffImageMime：PNG → image/png');
  assert.equal(sniffImageMime(Buffer.concat([Buffer.from('ffd8ffe000104a464946', 'hex'), Buffer.alloc(64)])), 'image/jpeg', 'sniffImageMime：JPEG（ffd8ff）→ image/jpeg');
  assert.equal(sniffImageMime(Buffer.concat([Buffer.from('GIF89a', 'ascii'), Buffer.alloc(32)])), 'image/gif', 'sniffImageMime：GIF → image/gif');
  assert.equal(sniffImageMime(Buffer.concat([Buffer.from('424d', 'hex'), Buffer.alloc(32)])), 'image/bmp', 'sniffImageMime：BMP → image/bmp');
  assert.equal(sniffImageMime(Buffer.concat([Buffer.from('RIFF', 'ascii'), Buffer.alloc(4), Buffer.from('WEBPVP8 ', 'ascii'), Buffer.alloc(32)])), 'image/webp', 'sniffImageMime：RIFF+WEBP → image/webp');
  assert.equal(sniffImageMime(Buffer.concat([Buffer.from('RIFF', 'ascii'), Buffer.alloc(4), Buffer.from('WAVEfmt ', 'ascii'), Buffer.alloc(32)])), '', 'sniffImageMime：RIFF 但非 WEBP（如 wav）→ \'\'（绝不硬猜·旧内联版会误当 webp）');
  assert.equal(sniffImageMime(Buffer.alloc(64, 0xff)), '', 'sniffImageMime：乱字节 → \'\'');
  assert.equal(sniffImageMime(Buffer.from('89504e47', 'hex')), '', 'sniffImageMime：<12 字节 → \'\'（企微 AES 解密成功判据口径不变）');
  const mp4 = Buffer.concat([Buffer.alloc(4), Buffer.from('ftypisom', 'latin1'), Buffer.alloc(64)]);
  assert.equal(sniffIncomingFile(mp4).ext, 'mp4', 'ftyp 盒 → mp4');
  // ★纯文本兜底（文本没魔数·按内容判：无 NUL+可打印 → txt/html/xml/json；引擎智能解编码含 GBK）
  assert.equal(sniffIncomingFile(Buffer.from('第一行内容\nsecond line\n', 'utf8')).ext, 'txt', '中英混排 UTF-8 文本 → txt');
  assert.equal(sniffIncomingFile(Buffer.from('编号,名称\n1,测试\n', 'utf8')).ext, 'txt', 'CSV → 文本路径（引擎 TEXT_EXTS 含 csv）');
  assert.equal(sniffIncomingFile(Buffer.from('<!DOCTYPE html><html><body>hi</body></html>', 'latin1')).ext, 'html', 'HTML 文档 → html');
  assert.equal(sniffIncomingFile(Buffer.from('{\n  "a": 1\n}', 'utf8')).ext, 'json', 'JSON → json');
  assert.equal(sniffIncomingFile(Buffer.from('{\\rtf1\\ansi\n', 'latin1')).ext, 'rtf', 'RTF → rtf（引擎 rtf_to_text）');
  assert.equal(sniffIncomingFile(Buffer.from('# 项目说明\n\n- 要点一\n- 要点二\n', 'utf8')).ext, 'md', 'Markdown（标题+列表）→ md');
  assert.equal(sniffIncomingFile(Buffer.from('正文一段。\n\n```\ncode\n```\n', 'utf8')).ext, 'md', 'Markdown（代码围栏）→ md');
  const bin = Buffer.concat([Buffer.from([0x00, 0x01, 0x02, 0x03]), Buffer.alloc(64, 0xff)]);
  assert.equal(sniffIncomingFile(bin).ext, 'bin', '真二进制（含 NUL）→ bin（不硬猜）');
  // 网关真接线
  const wecom = fs.readFileSync(new URL('../src/channels/wecom-gateway.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/sniffIncomingFile\(buf\)/.test(wecom) && /企微来文件嗅探/.test(wecom), '网关：来文件按解密后字节嗅探给文件名（不再恒「文件/octet-stream」）');
  // ★防再抄表（2026-08-30 收口门禁）：五格式魔数表只在 channel-products.ts 一处；谁在网关里把内联梯子加回去，当场红。
  for (const [label, path] of [
    ['企微', '../src/channels/wecom-gateway.ts'],
    ['个人微信', '../src/channels/wechat-gateway.ts'],
    ['飞书', '../src/channels/feishu-gateway.ts'],
    ['钉钉富内容', '../src/channels/dingtalk-rich.ts'],
  ] as const) {
    const src = fs.readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    assert.ok(src.includes('sniffImageMime'), `${label}：图片魔数判定走 channel-products 一处真源（sniffImageMime）`);
    assert.ok(!src.includes('89504e47'), `${label}：不得内联抄魔数表（要改口径改 sniffImageMime 一处·全通道同步）`);
  }
});

// ★铁律0 对齐主对话（2026-08-29）：来图不拒收（引擎入口统一规范化）+ 四通道文件上限 60MB + 企微欢迎语/事件。
test('铁律0·来图与大文件全通道对齐主对话：引擎统一压图 + 60MB 上限 + 企微事件回调', async () => {
  const rd = (p: string) => fs.readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  // ① 引擎入口统一图片规范化（与主对话前端 resizeImage(1568) 同口径·一处改全通道生效）
  const attachops = rd('../../../engine/owlagent_engine/attachops.py');
  assert.ok(/_CHAT_IMG_MAX_EDGE = 1568/.test(attachops), '引擎：压图口径 1568px（与前端 resizeImage 一致）');
  assert.ok(/normalize_chat_images\(user_messages\)/.test(attachops), '引擎：enrich 末尾统一规范化（用户来图+office 内嵌图一起管）');
  assert.ok(/image\/gif/.test(attachops) && /丢帧/.test(attachops), '引擎：GIF 跳过（动图重编码丢帧）');
  // ② 企微不再拒大图（原 4MB 拒收闸已拆——引擎规范化后不需要）
  const wecom = rd('../src/channels/wecom-gateway.ts');
  assert.ok(!/发张小一点/.test(wecom), '企微：大图不再让用户「发小一点」（铁律0·引擎压图后照收）');
  // ③ 四通道文件上限 60MB＝主对话（前端 MAX_FILE_MB）
  for (const [f, label] of [
    ['../src/channels/wecom-gateway.ts', '企微'],
    ['../src/channels/wechat-gateway.ts', '个人微信'],
    ['../src/channels/feishu-gateway.ts', '飞书'],
  ] as const) {
    const src = rd(f);
    assert.ok(/60 \* 1024 \* 1024/.test(src), `${label}：来文件上限 60MB（与主对话 MAX_FILE_MB 一致·原 24MB 是弱化）`);
  }
  // ④ 企微事件回调：enter_chat 欢迎语（官方专用 aibot_respond_welcome_msg）+ feedback 校准
  const stream = rd('../src/channels/wecom-stream.ts');
  assert.ok(/aibot_respond_welcome_msg/.test(stream) && /parseBotEvent/.test(stream), '协议层：欢迎语帧+事件解析');
  assert.ok(/enter_chat/.test(wecom) && /buildRespondWelcome/.test(wecom), '网关：进会话回欢迎语（5 秒窗口内）');
  assert.ok(/feedback_event/.test(wecom) && /extractFeedbackEvent/.test(wecom), '网关：反馈事件解析并写回消息记录');
});

// —— 企微回复挂 feedback.id → 用户点「有用/没用」→ feedback_event 写回通道消息记录（2026-08-30·官方 101463·通道质量信号进用户分析）——
test('企微通道赞踩闭环：回复/推送帧带 feedback.id、事件解析三态（赞/踩/未知）、按 id 写回消息记录', async () => {
  const { buildRespondText, buildSendMarkdown, extractFeedbackEvent } = await import('../src/channels/wecom-stream.js');
  // ① 帧级：feedback.id 挂进 stream / markdown 两个消息形态
  const f1 = JSON.parse(buildRespondText('答案', 'req1', 'sid1', true, undefined, 'fb-1'));
  assert.deepStrictEqual(f1.body.stream.feedback, { id: 'fb-1' }, '流式帧带 feedback.id');
  const f2 = JSON.parse(buildSendMarkdown('chat1', '内容', 'req2', 'fb-2'));
  assert.deepStrictEqual(f2.body.markdown.feedback, { id: 'fb-2' }, '主动推送 markdown 帧带 feedback.id');
  assert.ok(!JSON.parse(buildRespondText('答案', 'req1')).body.stream.feedback, '不传 id 时帧结构零变化（零回归）');
  // ② 事件解析：已见形态判赞踩、未知形态返回 null（交给校准日志·绝不硬猜）
  assert.deepStrictEqual(
    extractFeedbackEvent({ body: { event: { eventtype: 'feedback_event', feedback: { id: 'fb-1', rating: '有用' } } } } as never),
    { id: 'fb-1', rating: 'up' }, 'event.feedback 形态·赞');
  assert.deepStrictEqual(
    extractFeedbackEvent({ body: { feedback: { id: 'fb-2', result: '没用' } } } as never),
    { id: 'fb-2', rating: 'down' }, 'body.feedback 形态·踩');
  assert.strictEqual(
    extractFeedbackEvent({ body: { event: { feedback: { id: 'fb-3', weird_field: '???' } } } } as never),
    null, '未知评价字段→null（不硬猜）');
  assert.strictEqual(extractFeedbackEvent({ body: {} } as never), null, '无 feedback 对象→null');
  // ③ 落库：按 feedback.id（=out 记录 id）写回，读回断言
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-wecom-fb-'));
  try {
    const store = new ChannelMessagesStore(dir);
    store.append('admin', 'wecom-ch', { id: 'fb-1', direction: 'out', text: '答案正文', ts: Date.now() } as never);
    const ok = store.update('admin', 'wecom-ch', 'fb-1', { feedback: { rating: 'down', at: Date.now() } });
    assert.ok(ok, '按 id 写回成功');
    const back = store.list('admin', 'wecom-ch') as Array<{ id: string; feedback?: { rating: string } }>;
    assert.strictEqual(back.find((m) => m.id === 'fb-1')?.feedback?.rating, 'down', '读回：反馈态已在记录上（网页端拉取即带回）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// —— T54 通道公共层·补发消费骨架（gateway-drain.drainPendingDeliveries·2026-09-03）：四网关同一段
//    「排队产出 → 用户下次说话补发」的单一真源。真跑公共件钉死：正文按 compose 口径分段直发、out 记录口径、
//    产物引用反解直推+记送达（48h 去重窗口内绝不二次投递）、企微「收集器」形态（攒进本次回复、不直发不推送）。 ——
test('T54 补发消费骨架：分段直发+落记录+产物直推记送达+企微收集器形态（真跑公共件）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-t54-drain-'));
  try {
    const { PendingDeliveryStore } = await import('../src/jobs/pending-delivery.js');
    const { drainPendingDeliveries, composePendingItem, composePendingItemWithHint } = await import('../src/channels/gateway-drain.js');
    const pending = new PendingDeliveryStore(root);
    const media = new MediaStore(root);
    const log = createLogger('t54-drain');
    // 造一份真产物（海报图）入媒体库，拿到同源 URL 引用
    const png = Buffer.alloc(2048);
    for (let i = 0; i < png.length; i += 4) png.writeUInt32LE(0x5a5a0000 + i, i);
    const url = media.save('boss', png.toString('base64'), 'image/png');
    const { contentHash } = await import('../src/channels/channel-products.js');
    const ref = { url, kind: 'image' as const, mime: 'image/png', hash: contentHash(png) };

    // ① 直发族（钉钉/微信口径）：正文按「【任务名】+正文」分段直发；产物引用反解直推 + 记送达。
    pending.enqueue('boss', 't54', { text: '每日早报'.repeat(400), name: '每日早报' }); // 1600 字 → 2 段（chunkMax 900）
    pending.enqueue('boss', 't54', { text: '', files: [ref] }); // 只有产物没正文
    const sent: string[] = [];
    const outs: Array<{ text: string; display: string }> = [];
    const pushed: Array<{ images: number; files: number }> = [];
    await drainPendingDeliveries(pending, 'boss', 't54', '测试通道', log, {
      media,
      chunkMax: 900,
      compose: composePendingItem,
      sendChunk: async (c) => { sent.push(c); },
      recordOut: (it, display) => { outs.push({ text: it.text, display }); },
      pushProducts: async (qp) => { pushed.push({ images: qp.images.length, files: qp.files.length }); },
    });
    assert.ok(sent.length >= 3, `长正文应分段+空正文件也走一段（历史行为），实测 ${sent.length} 段`);
    assert.ok(sent[0].startsWith('【每日早报】\n'), '正文段必须带「【任务名】」头');
    assert.strictEqual(outs.length, 2, '每条补发件各落一条 out 记录');
    assert.strictEqual(outs[0].text, '每日早报'.repeat(400), 'out 记录正文口径＝it.text 原样');
    assert.deepEqual(pushed, [{ images: 1, files: 0 }], '产物引用必须反解直推一次');
    assert.strictEqual(pending.isDeliveredRecently(ref.hash), true, '推成功必须记送达（48h 去重判据）');

    // ② 去重窗口：同一份产物再排队 → filterUndelivered 拦下、绝不二次直推。
    pending.enqueue('boss', 't54', { text: '二轮补发', files: [ref] });
    const sent2: string[] = [];
    const pushed2: number[] = [];
    await drainPendingDeliveries(pending, 'boss', 't54', '测试通道', log, {
      media, chunkMax: 900, compose: composePendingItem,
      sendChunk: async (c) => { sent2.push(c); },
      pushProducts: async (qp) => { pushed2.push(qp.images.length); },
    });
    assert.deepEqual(pushed2, [], '已送达产物 48h 内绝不二次投递');

    // ③ 文件-only 来历说明（飞书口径）：正文空但有文件 → 补发文案带「早前任务的补发文件」交代。
    pending.enqueue('boss', 't54f', { text: '', files: [{ ...ref, hash: contentHash(png) + 'x' }] }); // 换哈希避开已送达
    const sent3: string[] = [];
    const outs3: string[] = [];
    await drainPendingDeliveries(pending, 'boss', 't54f', '测试通道', log, {
      media, chunkMax: 4000, compose: composePendingItemWithHint,
      sendChunk: async (c) => { sent3.push(c); },
      recordOut: (_it, display) => { outs3.push(display); },
      pushProducts: async () => {},
    });
    assert.ok(sent3[0].includes('早前任务的补发文件'), '文件-only 件必须带来历说明文案');

    // ④ 企微「收集器」形态：sendChunk 只攒不发、不传 pushProducts（引用带回由调用方处置）；skipEmpty 丢空件。
    pending.enqueue('boss', 't54w', { text: '企微补发正文' });
    pending.enqueue('boss', 't54w', { text: '企微产物件', files: [{ ...ref, hash: contentHash(png) + 'y' }] });
    const parts: string[] = [];
    const r4 = await drainPendingDeliveries(pending, 'boss', 't54w', '企业微信', log, {
      chunkMax: Number.MAX_SAFE_INTEGER,
      compose: (it) => {
        const t = (it.name ? `【${it.name}】\n` : '') + (it.text || '').trim();
        if (t.trim()) return t;
        if (it.files?.length) return '（早前任务的补发文件）';
        return '';
      },
      sendChunk: (c) => { parts.push(c); },
      skipEmpty: true,
    });
    assert.deepEqual(parts, ['企微补发正文', '企微产物件'], '收集器只攒不发、空件被 skipEmpty 丢弃');
    assert.strictEqual(r4.queuedProductRefs.length, 1, '产物引用带回给调用方（企微随回复 deliverProducts 发）');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// —— T141 先发后删（2026-09-05·真跑公共件）：一条件只有**真发出去了**才出队；发失败原位保留下轮重来；
//    产物没送到手机端绝不记送达、绝不出队；放太久的只发一句合并提示、原文进归档；用户回「补发」原样取回。
test('T141 先发后删：抛错件留队列/成功才出队/产物失败引用不丢/企微 ackProducts/过期只发合并提示/「补发」取回原文', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-t141-drain-'));
  try {
    const { PendingDeliveryStore } = await import('../src/jobs/pending-delivery.js');
    const { drainPendingDeliveries, composePendingItem } = await import('../src/channels/gateway-drain.js');
    const { contentHash } = await import('../src/channels/channel-products.js');
    const pending = new PendingDeliveryStore(root);
    const media = new MediaStore(root);
    const log = createLogger('t141-drain');
    const png = Buffer.alloc(2048);
    for (let i = 0; i < png.length; i += 4) png.writeUInt32LE(0x5a5a0000 + i, i);
    const url = media.save('boss', png.toString('base64'), 'image/png');

    // ① sendChunk 首次抛错 → 件留在队列 attempts=1、什么都没发出去；第二轮成功 → 出队，且用户**恰收 1 份**
    pending.enqueue('boss', 't141a', { text: '早报正文', name: '每日早报' });
    const sentAll: string[] = [];
    let boom = true;
    const hooksA = () => ({
      media, chunkMax: 900, compose: composePendingItem,
      sendChunk: async (c: string) => { if (boom) throw new Error('网络炸了'); sentAll.push(c); },
    });
    await drainPendingDeliveries(pending, 'boss', 't141a', '测试', log, hooksA());
    assert.strictEqual(pending.peek('boss', 't141a').length, 1, '发失败的件必须留在队列（此前 drain 已把它清掉＝永远丢了）');
    assert.strictEqual(pending.peek('boss', 't141a')[0].attempts, 1);
    boom = false;
    await drainPendingDeliveries(pending, 'boss', 't141a', '测试', log, hooksA());
    assert.strictEqual(pending.peek('boss', 't141a').length, 0, '发成功才出队');
    assert.strictEqual(sentAll.filter((c) => c.includes('早报正文')).length, 1, '两轮下来用户恰收 1 份（绝不重复刷）');

    // ② pushProducts 抛错 → 引用仍在队列、绝不记送达（下次说话重来）
    const refB = { url, kind: 'image' as const, mime: 'image/png', hash: contentHash(png) };
    pending.enqueue('boss', 't141b', { text: '带产物', files: [refB] });
    await drainPendingDeliveries(pending, 'boss', 't141b', '测试', log, {
      media, chunkMax: 900, compose: composePendingItem,
      sendChunk: async () => {},
      pushProducts: async () => { throw new Error('上传失败'); },
    });
    assert.strictEqual(pending.peek('boss', 't141b')[0]?.files?.length, 1, '产物没发出去→引用仍在队列');
    assert.strictEqual(pending.isDeliveredRecently(refB.hash), false, '没发出去绝不记送达');

    // ③ 企微收集器形态：正文攒进本次回复后**产物还没发**，这条绝不先出队；ackProducts 才出队、failProducts 则留着
    pending.enqueue('boss', 't141c', { text: '企微件', files: [{ ...refB, hash: contentHash(png) + 'c' }] });
    const parts: string[] = [];
    const rc = await drainPendingDeliveries(pending, 'boss', 't141c', '企业微信', log, {
      media, chunkMax: Number.MAX_SAFE_INTEGER, compose: composePendingItem,
      sendChunk: (c) => { parts.push(c); }, skipEmpty: true,
    });
    assert.strictEqual(rc.queuedProductRefs.length, 1);
    assert.strictEqual(pending.peek('boss', 't141c').length, 1, '产物未送达前绝不出队');
    rc.failProducts('上传失败');
    assert.strictEqual(pending.peek('boss', 't141c').length, 1, '产物发失败→引用留队列');
    assert.strictEqual(pending.peek('boss', 't141c')[0].attempts, 1);
    rc.ackProducts();
    assert.strictEqual(pending.peek('boss', 't141c').length, 0, '产物真发出去才出队');

    // ④ 过期件：只发一句合并提示（不刷原文），原文一字不少进归档；新鲜件照常全文推
    pending.enqueue('boss', 't141d', { text: '很久以前的产出原文XYZ', name: '周报', expiresAt: Date.now() - 1000 });
    pending.enqueue('boss', 't141d', { text: '新鲜的产出', name: '日报' });
    const sent4: string[] = [];
    await drainPendingDeliveries(pending, 'boss', 't141d', '测试', log, {
      media, chunkMax: 4000, compose: composePendingItem,
      sendChunk: async (c) => { sent4.push(c); },
    });
    const joined = sent4.join('\n');
    assert.ok(!joined.includes('很久以前的产出原文XYZ'), '过期件绝不自动刷原文');
    assert.ok(joined.includes('周报') && joined.includes('补发'), '合并提示要点名是哪一份 + 怎么取回');
    assert.ok(joined.includes('新鲜的产出'), '新鲜件照常全文推');
    const a4 = pending.listArchived('boss', 't141d');
    assert.strictEqual(a4.length, 1);
    assert.strictEqual(a4[0].text, '很久以前的产出原文XYZ', '过期原文一字不少地在归档里');

    // ⑤ 「补发」意图（真跑 maybeRecall）：正常提问绝不误伤；说「补发」逐条取回最老的；「全部补发」一次全给
    const { maybeRecall } = await import('../src/channels/gateway-reply.js');
    const s = { pending, media } as never;
    for (const t of ['甲', '乙', '丙']) {
      pending.enqueue('boss', 'wecom', { text: t, name: '每日早报' });
      const q = pending.peek('boss', 'wecom');
      pending.archive('boss', 'wecom', q[0].id!, 'expired');
    }
    assert.strictEqual(maybeRecall(s, 'boss', '企业微信', '今天天气怎么样'), null, '正常提问绝不误伤（不进补发分支）');
    assert.strictEqual(maybeRecall(s, 'boss', undefined, '补发'), null, '网页输入框路径（无通道标签）绝不触发');
    const firstRecall = maybeRecall(s, 'boss', '企业微信', '补发');
    assert.ok(firstRecall?.text.includes('甲'), '回「补发」拿到最老一条原文');
    firstRecall?.confirmRecalledDelivery?.();
    const secondRecall = maybeRecall(s, 'boss', '企业微信', '再发一遍');
    assert.ok(secondRecall?.text.includes('乙'), '确认上一条送达后拿到下一条');
    secondRecall?.confirmRecalledDelivery?.();
    const all = maybeRecall(s, 'boss', '企业微信', '全部补发');
    assert.ok(all?.text.includes('丙'), '「全部补发」把剩下的一次全给');
    all?.confirmRecalledDelivery?.();
    assert.ok(maybeRecall(s, 'boss', '企业微信', '补发')?.text.includes('暂时没有'), '取完了如实说没有，绝不装糊涂');

    // ⑥ 启动期一次性归档的那批**也必须跟用户交代**（此前队列被清空 → has() false → 网关根本不来 → 悄悄没了）
    pending.enqueue('boss', 't141e', { text: '启动前就放很久的产出', name: '月报', expiresAt: Date.now() - 1000 });
    const sw = pending.sweepExpired();
    assert.strictEqual(sw.archived, 1);
    assert.strictEqual(pending.has('boss', 't141e'), true, '队列虽空，但有还没交代过的归档件＝仍有活要干');
    const sent6: string[] = [];
    await drainPendingDeliveries(pending, 'boss', 't141e', '测试', log, {
      media, chunkMax: 4000, compose: composePendingItem,
      sendChunk: async (c) => { sent6.push(c); },
    });
    assert.ok(sent6.join('\n').includes('月报'), '启动期归档的那批下次说话必须如实交代（绝不悄悄没了）');
    assert.ok(!sent6.join('\n').includes('启动前就放很久的产出'), '交代归交代，绝不刷原文');
    assert.strictEqual(pending.has('boss', 't141e'), false, '交代过就不再重复说');
    const sent7: string[] = [];
    await drainPendingDeliveries(pending, 'boss', 't141e', '测试', log, {
      media, chunkMax: 4000, compose: composePendingItem,
      sendChunk: async (c) => { sent7.push(c); },
    });
    assert.deepEqual(sent7, [], '第二轮不再重复交代');
    assert.strictEqual(pending.listArchived('boss', 't141e')[0].text, '启动前就放很久的产出', '原文一字不少还在归档');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('T141 源码闸：公共件必须 peek（不许回潮成先删后发）/五处 enqueue 带 kind/TTL 与上限全可配', () => {
  const drainSrc = fs.readFileSync(new URL('../src/channels/gateway-drain.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const bootSrc2 = fs.readFileSync(new URL('../src/server/bootstrap.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const pdSrc = fs.readFileSync(new URL('../src/jobs/pending-delivery.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const body = drainSrc.slice(drainSrc.indexOf('export async function drainPendingDeliveries'));
  assert.ok(/pending\.peek\(/.test(body), '公共消费骨架必须先 peek（先发后删）');
  assert.ok(!/pending\.drain\(/.test(body), '公共消费骨架里绝不许再出现 pending.drain(（否则回潮成「取出即清空」＝发失败就丢）');
  assert.ok(/pending\.ack\(/.test(body) && /pending\.fail\(/.test(body), '公共件必须成功 ack、失败 fail');
  const withKind = (bootSrc2.match(/enqueue\(username,\s*'(wechat|feishu|wecom|dingtalk)',\s*\{[^}]*kind:/g) || []).length;
  assert.ok(withKind >= 5, `bootstrap 五处 enqueue 都必须带 kind（决定 TTL 档与折叠判据），实测 ${withKind} 处`);
  for (const env of ['OWLAGENT_PENDING_MAX', 'OWLAGENT_PENDING_ARCHIVE_MAX', 'OWLAGENT_PENDING_MAX_ATTEMPTS', 'OWLAGENT_PENDING_TTL_BRIEF']) {
    assert.ok(pdSrc.includes(env), `${env} 必须可配（只加可调项、不加不可调天花板）`);
  }
  assert.ok(/archiveInto\(/.test(pdSrc) && !/q\.splice\(0, q\.length - MAX_PER_QUEUE\)/.test(pdSrc), '超上限的旧件必须先归档再挤出，绝不直接 splice 丢弃');
});

test('T144 文档回挂·源码闸（通道里模型能看见自家产物正文 + 安全红线原样在场）', () => {
  const src = readWechatGatewaySrc(); // wechat-gateway + engine-chat + gateway-reply 合并看
  assert.match(src, /文档回挂（T144/, 'gateway-reply 必须有文档回挂分支（删了通道里就再也看不见自家刚做的文档正文）');
  assert.match(src, /【这份文件《\$\{dname\}》的正文/, '有完整正文这一档：必须拼成文本块进对应 assistant 历史');
  assert.match(src, /rec\.extractedTruncated/, '截断态必须走读盘兜底抽全文，绝不拿半截正文糊弄');
  assert.match(src, /resolveUrlToPath/, '读盘兜底那条路（原件转 dataUrl 交引擎 attachops 抽全文）不许被抽掉');
  assert.match(src, /const histSrc = rawList\.filter/, '历史与来源记录必须配对（防「收到，正在处理…」被滤掉造成的整体错位）');
  assert.ok(!/const rec = rawList\[i\];/.test(src), '回挂循环不许再用 rawList[i] 去配 history[i]（那正是错位病根）');
  assert.match(src, /allow_fs_read: false, allow_fs_write: false/, '★安全红线：外部通道两把锁字面量必须原样在场（回挂绝不是开读文件口子的理由）');
  assert.match(src, /textPreview: ev\.text_preview/, 'engine-chat 必须收下引擎随文件事件带回的成品正文');
  // 引擎那头改了键名、后端这头没跟＝正文悄悄收不到、整条回挂静默失效（不报错、只是模型又开始瞎编）——两头钉在一起。
  const dt = fs.readFileSync(new URL('../../../engine/owlagent_engine/doctools.py', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.match(dt, /ev\["text_preview"\]/, '引擎侧 doctools 必须把成品正文按 text_preview 挂上文件事件（与 engine-chat 同一把尺）');
  assert.match(dt, /ev\["text_truncated"\]/, '引擎侧截断标记键名必须是 text_truncated（后端据此改走读盘抽全文）');
});

test('T144 产物落库写 extractedText·单源（网页代发那条路也必须走公共件）', () => {
  const gp = fs.readFileSync(new URL('../src/channels/gateway-products.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.match(gp, /extractedText: f\.textPreview/, 'recordFileProductToWeb 落库必须写 extractedText（否则下一轮回挂无米下锅）');
  assert.match(gp, /extractedTruncated: true/, '引擎侧截过的要标真，回挂据此改走读盘抽全文');
  const gr = fs.readFileSync(new URL('../src/channels/gateway-reply.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.match(gr, /recordFileProductToWeb\(\{ media, messages: s\.messages/, '网页代发路径也必须走公共件（否则「网页里出 Word→再说做成 PPT」整条回挂落空）');
  assert.ok(!/kind: 'file', url, fileName: f\.name/.test(gr), '内联手写的第二处文件落库已收口，不许再各写一份（改一处先摸全链）');
});

// ★T147 源码闸：通道断线不丢回复 + 错误话术单源翻译 + 停止文案分层。
// 三条真语义各自钉死：①同一个错在四处不许再有四种说法（且原文绝不整坨甩给用户）；
// ②断线那一刻回复必须既落网页记录又排进补发队列（此前是一句 return，回复原地蒸发）；
// ③「停止」按来源分层说话，但「已停止生成」五个字必须保住（网页记录与界面对照门禁都按它判「这是停止不是失败」）。
test('T147 通道错误话术单源 + 断线兜底 + 停止文案分层（源码闸）', () => {
  const rd147 = (p: string): string => fs.readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const LITERAL = '抱歉，这条没能生成回复（${r.error}）';
  const files: Array<[string, string]> = [
    ['企微', '../src/channels/wecom-gateway.ts'],
    ['钉钉', '../src/channels/dingtalk-gateway.ts'],
    ['飞书', '../src/channels/feishu-gateway.ts'],
    ['网页记录', '../src/channels/gateway-reply.ts'],
  ];
  const srcs = new Map(files.map(([label, p]) => [label, rd147(p)] as const));
  // ① 四处原文透传字面全清零（个人微信刻意恒定的那句不在此列——它的注释里有口径说明、判据带 ${r.error} 天然避开）。
  for (const [label] of files) {
    assert.ok(!srcs.get(label)!.includes(LITERAL), `${label}：不得再把原始错误整坨甩给用户（改调 friendlyChannelError）`);
    assert.ok(/friendlyChannelError/.test(srcs.get(label)!), `${label}：必须走单源翻译 friendlyChannelError`);
  }
  // ② 单源本体：六个类别取值 + 人话/下一步/原文三件套齐全。
  const gwc = rd147('../src/channels/gateway-common.ts');
  assert.ok(/export function friendlyChannelError/.test(gwc), '单源翻译必须导出在 gateway-common');
  for (const k of ['no-model', 'relogin', 'vision-reject', 'network', 'engine-crash', 'other']) {
    assert.ok(gwc.includes(`'${k}'`), `ChannelErrorKind 必须含取值 ${k}`);
  }
  assert.ok(/原样透出/.test(gwc), '铁律 0：原文已是中文人话必须原样透出（引擎写好的准话不许被翻译盖掉）');
  // ③ 断线兜底真接线：企微那个分支不再是一句 return，且公共件里两件事都做（落记录 + 入队）。
  const wecom147 = srcs.get('企微')!;
  assert.ok(
    /if \(!ws \|\| ctx\.stopped\) \{[\s\S]{0,900}?salvageUndeliveredReply\(/.test(wecom147),
    '企微断线分支必须调 salvageUndeliveredReply（此前一句 return＝回复原地蒸发）',
  );
  const salvage = (gwc.match(/export function salvageUndeliveredReply[\s\S]*?\n\}/) || [''])[0];
  assert.ok(/messages\.append\(/.test(salvage), '断线兜底必须落网页 out 记录（OwlAgent 窗口立刻看得到）');
  assert.ok(/pending\.enqueue\(/.test(salvage), '断线兜底必须排进补发队列（用户下次说话即补发）');
  assert.ok(/r\.aborted/.test(salvage) && /(绝不刷屏|不排队|不入队)/.test(gwc), '主动停的绝不排队刷屏（判据要留在公共件里）');
  // ④ 重连补推只碰纯文本件（企微产物直发要真实 req_id·伪造＝谎称已发还会把产物永久标已送达）。
  assert.ok(/private async drainOnReconnect\(/.test(wecom147), '企微必须有重连补推');
  const reconnect = (wecom147.match(/private async drainOnReconnect[\s\S]*?\n  \}/) || [''])[0];
  assert.ok(/pick:/.test(reconnect) && /!it\.files\?\.length/.test(reconnect), '重连补推只碰无产物件（绝不伪造 req_id 发产物）');
  assert.ok(/企微通道已连接[\s\S]{0,200}drainOnReconnect/.test(wecom147), '连上就补推（别干等用户开口）');
  // ⑤ 会话对端持久化：重启后仍算得出 20h 推送窗口。
  assert.ok(/this\.store\.setLastPeer\(ctx\.workspaceKey, ctx\.channelId, msg\.fromUserId/.test(wecom147), '企微会话对端必须落盘（跨重启不丢·与飞书同款）');
  const chStore = rd147('../src/channels/store.ts');
  assert.ok(/lastPeerAt/.test(chStore) && /getLastPeerAt/.test(chStore), 'store 必须存对端记录时刻并可读（推送窗口判据）');
  // ⑥ 停止文案分层两态 + 「已停止生成」子串保住 + IM 喊停传来源。
  const gwr = srcs.get('网页记录')!;
  assert.ok(/已停止生成/.test(gwr), '停止标注必须仍含「已停止生成」（网页记录/界面门禁按它判这是停止不是失败）');
  assert.ok(/'你这边'/.test(gwr) && /'后台'/.test(gwr), '停止文案必须按来源分层两态');
  assert.ok(/再发一遍就继续/.test(gwr), '停止也要给下一步');
  assert.ok(/abortLiveSession\(o\.workspaceKey, o\.channelId, 'im'\)/.test(gwc), 'IM 喊停必须标来源 im（否则分层无从谈起）');
  const prog = rd147('../src/channels/progress.ts');
  assert.ok(/source: AbortSource = 'web'/.test(prog), '停止来源默认 web（网页 cancel 那一路一个字不用改·零回归）');
  // ⑦ 前后端错误类别一致性（单源纪律：两边联合取值必须逐字相同，且都是公共件取值的子集）。
  const pickKinds = (src: string): string[] => {
    const m = src.match(/errorKind\?:\s*([^;]+);/);
    return m ? (m[1].match(/'[a-z-]+'/g) || []).map((x) => x.replace(/'/g, '')).sort() : [];
  };
  const beKinds = pickKinds(rd147('../src/channels/messages-store.ts'));
  const feKinds = pickKinds(rd147('../../frontend/src/api/channels.ts'));
  assert.ok(beKinds.length >= 6, '后端 envelope.errorKind 联合必须扩到六类');
  assert.deepEqual(feKinds, beKinds, '前后端 errorKind 取值必须逐字一致（前端指引行按它选句·两边漂了就有错无指引）');
  for (const k of beKinds) assert.ok(gwc.includes(`'${k}'`), `errorKind 取值 ${k} 必须是 gateway-common 单源里的取值`);
  // ⑧ 原文只在网页端：四个网关里 rawError 只允许出现在落记录那一行，绝不拼进发给平台的字符串。
  for (const [label] of files) {
    for (const line of srcs.get(label)!.split('\n')) {
      const t = line.trim();
      if (!t.includes('rawError') || t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) continue; // 注释不算代码
      assert.ok(/messages\.append\(|rawError:/.test(t), `${label}：rawError 只许进网页记录，绝不发去 IM（越界行：${t}）`);
    }
  }
  const crv147 = rd147('../../frontend/src/components/ChannelRecordsView.vue');
  assert.ok(/m\.envelope\?\.rawError/.test(crv147), '网页端必须能展开原始错误（管理员排障的唯一入口）');
});

test('外部通道实际负载：Word/PPT/品牌格式与写作风格同主对话；显式移除及关闭不复活', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-channel-docfmt-'));
  try {
    const models = new ModelStore(root, new Vault(root));
    models.upsertProvider('wang', { type: 'openai-compatible', name: '测试模型', baseURL: 'http://127.0.0.1:1/v1', models: ['test-chat'], apiKey: 'TEST-KEY' });
    const memory = new MemoryStore(root);
    const media = new MediaStore(root);
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
    const logoUrl = media.saveFileB64('wang', png.toString('base64'), 'png', 'image/png', '公司 LOGO');
    memory.setBrandStyle('wang', { enabled: true, logos: [{ url: logoUrl, name: '公司 LOGO' }], colors: { brand: '#123456' } });
    memory.setDocFormat('wang', { enabled: true, sizeBody: 12, writing: { style: '用短句，先结论。' } });
    memory.setPptFormat('wang', { enabled: true, theme: 'dark', primary: '123456', dark: { logo: { url: logoUrl } } });
    const sent: Array<Record<string, unknown>> = [];
    const stores = {
      modelStore: models,
      memory,
      media,
      knowledge: new KnowledgeStore(root),
      personas: new PersonaStore(root),
      messages: new ChannelMessagesStore(root),
      runChat: async (payload: unknown) => {
        sent.push(JSON.parse(JSON.stringify(payload)) as Record<string, unknown>);
        return { text: '已完成', files: [], images: [] };
      },
    };
    const first = await generateGatewayReply(stores, 'wang', 'test-channel', '生成一份 Word 和 PPT 培训材料', '测试通道');
    assert.equal(first.error, undefined);
    assert.equal(first.text, '已完成');
    assert.equal(sent.length, 1);
    const on = sent[0]!;
    const doc = on.docFormat as Record<string, unknown>;
    const ppt = on.pptFormat as Record<string, unknown>;
    assert.equal(doc.sizeBody, 12);
    assert.ok(String(doc.backgroundB64).length > 500);
    assert.ok(String(doc.coverB64).length > 100);
    assert.equal(doc.logoB64, png.toString('base64'));
    assert.equal(ppt.theme, 'dark');
    assert.equal(ppt.darkLogoB64, png.toString('base64'));
    assert.match(String(on.system), /【写作风格】[\s\S]*用短句，先结论。/);
    assert.equal(on.allow_fs_read, false);
    assert.equal(on.allow_fs_write, false);
    assert.equal(on.allow_shell, undefined, '不得借补格式新增终端权限');

    memory.setDocFormat('wang', { background: { image: null }, cover: { image: null } });
    memory.setPptFormat('wang', { enabled: false });
    await generateGatewayReply(stores, 'wang', 'test-channel', '继续生成培训材料', '测试通道');
    const removed = sent[1]!;
    const removedDoc = removed.docFormat as Record<string, unknown>;
    assert.equal(removedDoc.backgroundB64, undefined);
    assert.equal(removedDoc.coverB64, undefined);
    assert.equal(removedDoc.logoB64, png.toString('base64'), '移除封面不回退、也不误删页眉 LOGO');
    assert.equal((removed.pptFormat as Record<string, unknown>).darkLogoB64, undefined);
    assert.equal((removed.pptFormat as Record<string, unknown>).enabled, false);

    memory.setDocFormat('wang', { enabled: false });
    await generateGatewayReply(stores, 'wang', 'test-channel', '继续生成培训材料', '测试通道');
    const off = sent[2]!.docFormat as Record<string, unknown>;
    assert.equal(off.enabled, false);
    assert.equal(off.backgroundB64, undefined);
    assert.equal(off.coverB64, undefined);
    assert.equal(off.logoB64, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
