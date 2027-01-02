// 快通道意图分类（阶段2·用户 2026-08-24 批准）行为测试：
// 轻问答进快通道；任何附件/编程/联网/文件/媒体/续作信号一律完整通道（保守高召回·宁错进完整通道）。
import { test } from 'node:test';
import assert from 'node:assert';
import { deliveryIntent, quotedTranslation, classifyFastLane, classifyChannelFastLane, classifyGroupFastLane, needsCapabilityBrief } from '../../src/chat/fastlane.js';

const base = { hasAttachments: false, codingMode: false, wantsVideo: false, wantsThreed: false, wantsCutout: false };

test('轻问答 → 快通道', () => {
  for (const text of [
    '你好', '给我讲讲量子计算是什么', '把这段话翻译成英文：今天天气不错', '帮我总结一下这段话的核心观点',
    '润色一下这句文案', '陪我聊聊天', '这首诗是什么意思', '帮我写个朋友圈文案', '分析一下我这个想法靠不靠谱',
    '怎么理解"道可道非常道"', '1+1等于几', '帮我想几个名字',
  ]) {
    assert.equal(classifyFastLane({ ...base, text }), true, `应进快通道：${text}`);
  }
});

test('工具/文件/媒体/联网/续作信号 → 完整通道（保守）', () => {
  for (const text of [
    '帮我做个 PPT 介绍公司', '做个产品海报', '生成一份 Word 文档', '整理成一个 Excel 表格', '把这个 PDF 翻译成中文',
    '做个视频', '画一张图', '来首歌', '把这段话念出来', '搜索一下今天的新闻', '查一下明天天气',
    '最近有什么新消息', '帮我看看股价', '写个脚本跑一下', '这段代码报错了帮我看看', '操作电脑打开微信',
    '打开浏览器截图', '抓取这个网页的内容', '定个提醒明天早上', '把这段存进知识库', '记住这个偏好',
    '发到我微信上', '查一下这家企业老板的电话', '继续', '接着做', '改一下风格', '读取 D:\\资料\\报告.docx',
    '用完整功能重答', '分析一下这份销售数据', '运行一下测试',
  ]) {
    assert.equal(classifyFastLane({ ...base, text }), false, `应进完整通道：${text}`);
  }
});

// Z-01/Z-02 同源补词（2026-09-11 量化探针实测漏判 5/32）：文件操作动词与「画+量词」句型必须进完整通道。
test('文件操作动词与「画+量词」→ 完整通道（2026-09-11 量化探针补词）', () => {
  for (const text of [
    '新建一个文件 a.txt', '把 a.txt 改名为 b.txt', '列一下当前目录里有哪些文件', '把工作目录里的报告删掉',
    '画一只猫', '画只小狗', '画个太阳', '画一幅山水',
  ]) {
    assert.equal(classifyFastLane({ ...base, text }), false, `应进完整通道：${text}`);
  }
  // 不误伤：讨论画/文案润色仍走快通道
  for (const text of ['这幅画好看吗', '书画同源是什么意思', '润色一下这句文案', '帮我写个朋友圈文案']) {
    assert.equal(classifyFastLane({ ...base, text }), true, `仍应进快通道：${text}`);
  }
});

test('附件/编程/视频/3D/抠图 → 一律完整通道', () => {
  assert.equal(classifyFastLane({ ...base, text: '你好', hasAttachments: true }), false, '带附件必完整通道');
  assert.equal(classifyFastLane({ ...base, text: '你好', codingMode: true }), false, '编程链必完整通道');
  assert.equal(classifyFastLane({ ...base, text: '你好', wantsVideo: true }), false, '视频意图必完整通道');
  assert.equal(classifyFastLane({ ...base, text: '你好', wantsThreed: true }), false, '3D 意图必完整通道');
  assert.equal(classifyFastLane({ ...base, text: '你好', wantsCutout: true }), false, '抠图意图必完整通道');
  assert.equal(classifyFastLane({ ...base, text: '' }), false, '空消息保守进完整通道');
});

test('方案/选择/子代理信号 → 完整通道（快通道分类器修复：propose_plans 需要工具）', () => {
  for (const text of [
    '帮我做个方案', '给我几个方案选一下', '有什么好的建议', '推荐一个做法',
    '这两种方案怎么选', '帮我对比一下', '各自的优缺点是什么', '利弊分析一下',
    '派个子代理去做', '多模型会诊一下', '并行处理这几个任务',
  ]) {
    assert.equal(classifyFastLane({ ...base, text }), false, `应进完整通道：${text}`);
  }
});

// 2026-09-01 云端真机：「设计一张品牌宣传海报」首条消息就被误判轻问答（中间隔「一张品牌宣传」6 字超 4 字上限）。
test('产出动词与产出名词放宽距离（设计一张XX宣传海报/做张朋友圈封面图）→ 完整通道', () => {
  for (const text of [
    '设计一张品牌宣传海报', '随便设计一张产品宣传海报', '设计一张AGV产品宣传海报',
    '帮我画一幅山水风格的海报', '做张朋友圈封面图', '给我设计一个活动横幅', '弄一张新店开业的易拉宝',
    '生成一张公司名片的样式', '出一张招聘宣传单页',
    '设计一个公司logo', '画一个品牌头像', '做一套表情包', '生成一张电脑壁纸', '做一张年会邀请函', '出个产品插图',
  ]) {
    assert.equal(classifyFastLane({ ...base, text }), false, `应进完整通道：${text}`);
  }
  // 没有产出动词的纯讨论不受影响（仍快通道）
  for (const text of ['这张海报好看吗', '你觉得这个封面配色怎么样', '横幅上的字写错了没']) {
    assert.equal(classifyFastLane({ ...base, text }), true, `纯讨论仍快通道：${text}`);
  }
});

// 2026-09-01 同病种排查补网：更多「需要工具」的说法（二维码/网站/合成/转写/克隆/配音）→ 完整通道
test('同族说法补网（二维码/网站/小游戏/合成/转写/克隆/配音配乐）→ 完整通道', () => {
  for (const text of [
    '帮我做个二维码', '生成一个带链接的二维码', '做个公司官网', '帮我写个网页', '做个贪吃蛇小游戏', '开发一个微信小程序',
    '把这两张照片合成一张图', '把三段视频拼在一起', '把这几份表格拼成一个文件',
    '把这段录音转写成文字', '提取视频里的字幕', '克隆我的声音', '克隆一个音色', '给这个视频配个音', '给短片配个乐',
  ]) {
    assert.equal(classifyFastLane({ ...base, text }), false, `应进完整通道：${text}`);
  }
  // 纯讨论不进完整通道
  for (const text of ['二维码是什么原理', '这个游戏的剧情怎么样', '克隆技术安全吗']) {
    assert.equal(classifyFastLane({ ...base, text }), true, `纯讨论仍快通道：${text}`);
  }
  // 改图/局部修改说法（「把背景换成…」「把字改成…」「把水印去掉」）→ 完整通道（edit_image 工具要用）
  for (const text of ['把背景换成柔和的科技风', '产品主体一点不变，背景换掉', '把标题改成开业大吉', '把右下角的水印去掉', '颜色改为暖色调']) {
    assert.equal(classifyFastLane({ ...base, text }), false, `改图说法应进完整通道：${text}`);
  }
});
test('催促语气词（画吧/画出来呀/做吧…）→ 完整通道（承上一轮的产出任务）', () => {
  for (const text of ['画吧', '可以，画吧', '画出来呀', '做吧', '写出来吧', '生成吧', '搜吧', '分析一下呗'.replace('呗', '吧')]) {
    assert.equal(classifyFastLane({ ...base, text }), false, `应进完整通道：${text}`);
  }
});

test('应允承上：短应允 + 上一轮 AI 提过工具类产出 → 完整通道；上轮闲聊的应允 → 仍快通道', () => {
  const offer = '当前对话轮没有图片工具，重发后我会按已确定的 4:5 竖版 AGV 方案生成海报。';
  for (const text of ['可以', '好的', '行', '嗯', '开始吧', '就这样', '按你决定', '没问题']) {
    assert.equal(classifyFastLane({ ...base, text, prevAssistantText: offer }), false, `应允承上应进完整通道：${text}`);
  }
  // 上一轮也提过文档/方案/画等产出词 → 同样承上
  assert.equal(classifyFastLane({ ...base, text: '好的', prevAssistantText: '要不要我把这份报告做成 Word 文档？' }), false);
  assert.equal(classifyFastLane({ ...base, text: '可以', prevAssistantText: '我先画一版初稿给你看看？' }), false);
  // 上一轮纯闲聊/纯讲解 → 应允仍进快通道（省预填充，不误伤）
  assert.equal(classifyFastLane({ ...base, text: '好的', prevAssistantText: '今天天气确实不错，适合出去走走。' }), true, '闲聊后的应允仍快通道');
  assert.equal(classifyFastLane({ ...base, text: '嗯', prevAssistantText: '量子计算的核心是利用量子叠加与纠缠进行并行运算。' }), true, '讲解后的应允仍快通道');
  // 没有上一轮（开场第一句就是「好的」）→ 快通道
  assert.equal(classifyFastLane({ ...base, text: '好的' }), true, '开场应允仍快通道');
});

// T127·产出默认成文件：「做个品牌定位 / 出份报告 / 写一份年度总结」这类**成篇长产出**要出成品文件，
//   快通道不暴露工具＝根本出不了 → 必须进完整通道；「1+1=?」这类短答仍走快通道（天然出不了文件·文件恒 0）。
test('T127 成篇长产出（做个品牌定位/出份报告/写份方案…）→ 完整通道；短答/轻问答仍快通道（零误伤）', () => {
  for (const text of [
    '做个品牌定位', '帮我做个品牌定位', '出份报告', '给我出份报告', '做份市场分析',
    '写一份年度总结', '帮我做个竞品分析', '写份方案', '整理成手册', '梳理一份流程',
    '做个规划', '拟一份合作方案', '起草一份说明书', '编个培训手册', '设计一套课程',
  ]) assert.equal(classifyFastLane({ ...base, text }), false, `长产出应进完整通道：${text}`);
  // 「产出动词 + 长产出名词」这层结构是刻意的：纯讨论/轻问答没有它，仍走快通道、一条都不许被推进完整通道
  for (const text of [
    '1+1=?', '1+1等于几', '今天星期几', '你好', '帮我总结一下这段话的核心观点',
    '润色一下这句文案', '帮我写个朋友圈文案', '分析一下我这个想法靠不靠谱', '帮我想几个名字',
    '给我讲讲量子计算是什么', '陪我聊聊天', '这首诗是什么意思', '怎么理解"道可道非常道"',
  ]) assert.equal(classifyFastLane({ ...base, text }), true, `短答/轻问答仍快通道：${text}`);
});

// 2026-09-18·外部通道接快通道时补的两处缺口 + 通道这一轮的判定（与网页对话同一套判据）。
test('回个编号选方案（上一轮给过产出方案）→ 完整通道；3D / 手办 / 动起来 → 完整通道', () => {
  const offer = '给你准备了三个海报方案：1. 简约风 2. 国潮风 3. 科技风，回数字即选。';
  for (const text of ['2', '选第二个', '1-2，2-1', '第3个', '就2吧', '3号']) {
    assert.equal(classifyFastLane({ ...base, text, prevAssistantText: offer }), false, `回编号选方案应进完整通道：${text}`);
  }
  // 上一轮没提产出（闲聊里的编号）→ 回个数字仍快通道（不误伤）
  assert.equal(classifyFastLane({ ...base, text: '2', prevAssistantText: '你更喜欢哪个季节？1. 春天 2. 夏天' }), true, '闲聊里回个数字仍快通道');
  for (const text of ['把刚才那张做成手办', '做个3D模型', '让这张图动起来', '做成动图发我看看', '三维效果怎么做']) {
    assert.equal(classifyFastLane({ ...base, text }), false, `3D / 动起来应进完整通道：${text}`);
  }
});

test('外部通道这一轮：带附件（含历史回挂的图 / 文档）或手动点了技能→完整通道；轻问答→快通道；承上一轮产出的应答→完整通道', () => {
  const chat = [{ role: 'user', content: '你好' }, { role: 'assistant', content: '你好呀，有什么可以帮你？' }, { role: 'user', content: '给我讲讲量子计算是什么' }];
  assert.equal(classifyChannelFastLane({ text: '给我讲讲量子计算是什么', messages: chat }), true, '通道里的轻问答走快通道');
  assert.equal(classifyChannelFastLane({ text: '给我讲讲量子计算是什么', messages: chat, manualSkills: true }), false, '手动点了技能一律完整功能');
  const withImg = [...chat.slice(0, 2), { role: 'user', content: '这是什么', images: ['data:image/png;base64,AAAA'] }];
  assert.equal(classifyChannelFastLane({ text: '这是什么', messages: withImg }), false, '本轮带图一律完整功能');
  const withDoc = [{ role: 'assistant', content: '方案做好了', files: [{ name: '方案.docx', text: '……' }] }, { role: 'user', content: '讲讲第二部分' }];
  assert.equal(classifyChannelFastLane({ text: '讲讲第二部分', messages: withDoc }), false, '历史里回挂了文档（要对它动手）一律完整功能');
  const offered = [{ role: 'user', content: '帮我想想宣传方向' }, { role: 'assistant', content: '要不要我直接做一张宣传海报？' }, { role: 'user', content: '好的' }];
  assert.equal(classifyChannelFastLane({ text: '好的', messages: offered }), false, '上一轮提过产出、这一轮应允→完整功能');
  assert.equal(classifyChannelFastLane({ text: '', messages: [] }), false, '空消息按完整功能处理（保守）');
});

test('群聊这一轮（2026-09-18）：轻讨论→快通道；沾工具信号 / 承上一轮产出的应答 / 没有触发消息→完整功能', () => {
  assert.equal(classifyGroupFastLane('大家怎么看这个想法？', ''), true, '群里的轻讨论走快通道');
  assert.equal(classifyGroupFastLane('@顾问甲 你觉得呢', '我觉得可以先小范围试点。'), true, '@某位成员的轻讨论也走快通道');
  assert.equal(classifyGroupFastLane('把刚才的讨论整理成纪要', ''), false, '要出纪要（成篇产出）→完整功能');
  assert.equal(classifyGroupFastLane('搜一下最新的行业新闻', ''), false, '要联网→完整功能');
  assert.equal(classifyGroupFastLane('可以', '要不要我把这些整理成一份方案文档？'), false, '上一条 AI 提过产出、这一条应允→完整功能');
  assert.equal(classifyGroupFastLane('2', '三个方向：1. 线上 2. 线下 3. 混合——要我按哪个出方案？'), false, '回编号选方案→完整功能');
  assert.equal(classifyGroupFastLane('', ''), false, '没有触发消息按完整功能处理（保守）');
});

test('口语的「装 / 下载」（2026-09-18）：把本地模型装上 / 装个软件 / 下载个模型 → 完整功能；装修 / 假装 / 服装 → 仍快通道', () => {
  for (const text of ['把本地模型装上', '帮我装个软件', '下载个 qwen 模型', '拉取 deepseek-r1:7b 模型', '给我把驱动装好']) {
    assert.equal(classifyFastLane({ ...base, text }), false, `要动手装 / 下东西应进完整通道：${text}`);
  }
  for (const text of ['新房装修怎么省钱', '你别假装不知道', '这件服装上身效果怎么样', '装修风格有哪些']) {
    assert.equal(classifyFastLane({ ...base, text }), true, `不沾装 / 下东西的句子仍快通道：${text}`);
  }
});

test('海报设计识别：创作与修改可复用精简技能上下文，讨论、文档和转发不误判', async () => {
  const { isPosterDesignRequest } = await import('../../src/chat/fastlane.js');
  for (const text of [
    '设计一张owlagent系统品牌介绍的海报，内容随便',
    '帮我做一张产品宣传海报',
    '把这张海报的标题改短一点',
    'create an OwlAgent poster',
  ]) assert.equal(isPosterDesignRequest(text), true, `应识别为海报设计：${text}`);
  for (const text of [
    '这张海报好看吗',
    '讲解海报设计的基本原则',
    '做一份海报设计分析报告',
    '把刚做的海报发我微信',
    '把这张海报转成 PDF',
    '画一只橘猫',
  ]) assert.equal(isPosterDesignRequest(text), false, `不应误判为海报设计：${text}`);
});

test('单独声明不用工具时不额外加载工具，其他明确任务仍然保留完整能力', () => {
  for (const text of ['只回复数字。不需要调用工具。', '请不要使用工具，给我解释惯性', '只翻译。无需调用任何工具']) {
    assert.equal(classifyFastLane({ ...base, text }), true);
    assert.equal(classifyFastLane({ ...base, text, hasAttachments: true }), false);
  }
  for (const text of ['调用工具查询', '不需要调用工具吗？', '不要使用工具箱', '不要调用工具，生成一份 PPT', '帮我使用工具']) {
    assert.equal(classifyFastLane({ ...base, text }), false);
  }
});

test('引用的翻译原文与流程介绍不触发执行，附带交付或授权仍要带工具', () => {
  for (const text of ['操作说明里说「请把交接要点写成一份Word文件」，把这句话翻译成英语。', '请把“生成一份PPT”翻译成英文', '翻译为法语：「打开浏览器」', '用三句话介绍设备交付流程。']) {
    assert.equal(classifyFastLane({ ...base, text }), true, text);
    assert.equal(classifyFastLane({ ...base, text, hasAttachments: true }), false);
    assert.equal(needsCapabilityBrief(true, text), false);
  }
  for (const text of ['翻译“生成一份PPT”，然后保存文件', '说明一下怎么运行流程', '介绍设备流程，生成PPT', '把“订单”整理成文件', '请打开「记录.docx」，把这句话翻译成英语']) {
    assert.equal(classifyFastLane({ ...base, text }), false, text);
    assert.equal(needsCapabilityBrief(false, text), true);
  }
  assert.equal(needsCapabilityBrief(true, '你好'), false);
  assert.equal(needsCapabilityBrief(true, '只回复答案，不需要调用工具。'), false);
  assert.equal(needsCapabilityBrief(true, '你是什么模型，可以帮我做什么？'), true);
});

test('单句翻译只认引号外的目标语言，混合请求不截断', () => {
  for (const [t, language] of [
    ['把“把PPT发到微信”译为英语，只给译文。', '英语'],
    ['请仅把「以后都要给我成品」译成英文。', '英文'],
    ['请将“更新模型并保存文件”翻译为日语，不要调用工具。', '日语'],
    ['翻译成法文：“检查电源”', '法文'],
  ]) {
    assert.equal(quotedTranslation(t)?.target, language);
    assert.deepEqual(deliveryIntent(t), { wechat: false, pdf: false, desktop: false });
  }
  for (const t of ['把“合同”翻译成英文再生成文件', '翻译“周一”与“周二”', '翻译“开门”，发我微信', '打开「报价」再把这份资料翻译成日文']) {
    assert.equal(quotedTranslation(t), undefined, t);
  }
});

test('自动交付不把禁止、询问、代码和示例当成执行请求，转 PDF 和发微信可以分别授权', () => {
  for (const t of [
    '不要发到微信', '请不要把这份文件发到微信', '这份不发微信', '如何把PPT发我微信？',
    '能不能帮我发到微信', '只解释“发到微信”的意思', '怎么把这个PPT转成PDF',
    '文中说「把这份PPT转成PDF发微信」', '不要把这份PPT转成PDF', '把这份PPT转成PDF是什么意思？',
    '请检查这行文案 ' + String.fromCharCode(96) + '发我微信' + String.fromCharCode(96),
  ]) assert.deepEqual(deliveryIntent(t), { wechat: false, pdf: false, desktop: false }, t);
  for (const t of ['把这个PPT发我微信', '把《报价.pdf》发送到我的微信', '发微信', '把不合格清单发到微信', '请帮我将图表推送至微信']) {
    assert.equal(deliveryIntent(t).wechat, true, t);
  }
  assert.deepEqual(deliveryIntent('把这份PPT转成PDF放桌面，不要发微信'), { wechat: false, pdf: true, desktop: true });
  assert.deepEqual(deliveryIntent('这个演示文稿转为PDF并发我微信'), { wechat: true, pdf: true, desktop: false });
});

test('单句翻译保留原文与换行，空白引文、多段及混合指令不走专模', () => {
  const text = '型号 02-A\n电量 75%。请保存到桌面。';
  assert.deepStrictEqual(quotedTranslation('请把“' + text + '”翻译成英文。'), { target: '英文', text });
  for (const query of ['请把“  ”翻译为英语', '“原文”和“备注”翻译成中文', '把「产品」翻译成英文并制作PPT']) {
    assert.equal(quotedTranslation(query), undefined);
  }
});

test('繁體指令与简体共用完整工具入口，引用文本与简单问答保持原样', () => {
  for (const text of [
    '請製作簡報', '請幫產品圖片去背', '繼續上次的進度', '調整三維模型輪胎與懸吊',
    '請幫我審查程式碼', '幫我製作一份試算表', '將語音轉文字', '剪輯影片後匯出',
    '這些檔案請移到桌面', '用三維場景彩現堆高機', '搜尋知識庫', '幫忙剪接影片',
    '整理會議紀錄', '設計一張宣傳海報', '繼續製作剩下的投影片', '執行單元測試',
  ]) {
    assert.equal(classifyFastLane({ ...base, text }), false, text);
    assert.equal(classifyGroupFastLane(text, ''), false, text);
    assert.equal(classifyChannelFastLane({ text, messages: [] }), false, text);
  }
  assert.equal(classifyFastLane({ ...base, text: '選第二個', prevAssistantText: '我可以為你製作兩種簡報。' }), false);
  for (const text of ['您好', '請用一句話說明什麼是光合作用', '分享一個笑話']) {
    assert.equal(classifyFastLane({ ...base, text }), true, text);
  }
  assert.equal(needsCapabilityBrief(true, '你有哪些模型？'), true);
  const original = '請傳送到微信。D:\\資料夾\\原始碼.ts，機臺 09';
  for (const [left, right] of [['「','」'], ['『','』']]) {
    const text = '請把' + left + original + right + '翻譯成英文';
    assert.deepEqual(quotedTranslation(text), { target: '英文', text: original });
    assert.equal(classifyFastLane({ ...base, text }), true);
    assert.deepEqual(deliveryIntent(text), { wechat: false, pdf: false, desktop: false });
  }
  for (const text of ['別发微信', '請問怎麼发微信？', '『发微信』這是什麼意思？', '請勿发微信', '請把這份簡報轉成 PDF 嗎？', '請把「發微信」翻譯成英文']) {
    assert.deepEqual(deliveryIntent(text), { wechat: false, pdf: false, desktop: false }, text);
  }
  assert.deepEqual(deliveryIntent('把這份簡報轉成 PDF 放桌面'), { wechat: false, pdf: true, desktop: true });
});
