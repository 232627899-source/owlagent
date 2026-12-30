/* 离线回归测试：企业微信智能机器人长连接协议客户端的纯函数（建帧/解析/分类/消息提取）。
   只测不碰网络的纯逻辑——真机只需验「活连接收发」，基础解析先离线锁死。
   运行：cd apps/backend && npx tsx _wecom_stream_test.ts  （临时脚本，跑完即删，不进 dist） */
import {
  buildSubscribe,
  buildPing,
  buildRespondText,
  parseFrame,
  isSubscribeOk,
  isMsgCallback,
  isEventCallback,
  parseBotMessage,
  botMessageText,
} from './src/channels/wecom-stream.js';

let ok = true;
function check(name: string, cond: boolean) {
  if (!cond) ok = false;
  console.log((cond ? 'PASS ' : 'FAIL ') + name);
}

// 1) 建帧
const sub = JSON.parse(buildSubscribe('B1', 'S1', 'r1')) as { cmd: string; headers: { req_id: string }; body: { bot_id: string; secret: string } };
check('subscribe cmd', sub.cmd === 'aibot_subscribe');
check('subscribe body', sub.body.bot_id === 'B1' && sub.body.secret === 'S1' && sub.headers.req_id === 'r1');
const ping = JSON.parse(buildPing('r2')) as { cmd: string };
check('ping cmd', ping.cmd === 'ping');
// 回复帧现在走**流式**（body.msgtype='stream' + body.stream.{id,content,finish}），不再是早期的
// body.text.content。这条断言当初被隔离就是因为它还在断旧形态——按规矩**改断言、不改产品文案/协议**
// （scripts/run-legacy-tests.mjs 文件头把这条规矩写死了）。
const resp = JSON.parse(buildRespondText('你好', 'r3')) as {
  cmd: string; headers: { req_id: string };
  body: { msgtype: string; stream: { id: string; content: string; finish: boolean } };
};
check('respond cmd', resp.cmd === 'aibot_respond_msg');
check('respond 回传 req_id', resp.headers.req_id === 'r3');
check('respond 走流式帧', resp.body.msgtype === 'stream');
check('respond 正文', resp.body.stream.content === '你好');
check('respond 默认 finish=true（单帧一次说完）', resp.body.stream.finish === true);
check('respond 自带 stream id（不传就自动生成）', typeof resp.body.stream.id === 'string' && resp.body.stream.id.length > 0);
// finish=false ＝还没说完，用于分片续写；id 由调用方指定时必须原样带出（同一条消息的多帧要能拼起来）
const resp2 = JSON.parse(buildRespondText('未完', 'r4', 'sid-1', false)) as {
  body: { stream: { id: string; content: string; finish: boolean } };
};
check('respond 分片帧 finish=false 且沿用同一个 stream id', resp2.body.stream.id === 'sid-1' && resp2.body.stream.finish === false);

// 2) parseFrame
check('parseFrame ok', parseFrame('{"cmd":"ping"}')?.cmd === 'ping');
check('parseFrame bad → null', parseFrame('nope') === null);

// 3) 分类
check('isSubscribeOk', isSubscribeOk({ errcode: 0, errmsg: 'ok', headers: { req_id: 'r1' } }) === true);
check('isSubscribeOk false (带cmd)', isSubscribeOk({ errcode: 0, cmd: 'aibot_msg_callback' }) === false);
check('isMsgCallback', isMsgCallback({ cmd: 'aibot_msg_callback' }) === true && isMsgCallback({ cmd: 'ping' }) === false);
check('isEventCallback', isEventCallback({ cmd: 'aibot_event_callback' }) === true);

// 4) 提取机器人消息
const cb: ReturnType<typeof parseFrame> = {
  cmd: 'aibot_msg_callback',
  headers: { req_id: 'r9' },
  body: { msgid: 'm1', aibotid: 'a1', chatid: 'c1', chattype: 'single', from: { userid: 'u1' }, msgtype: 'text', text: { content: '在吗' } },
};
const m = parseBotMessage(cb!);
check('parseBotMessage ok', !!m && m.msgid === 'm1' && m.chattype === 'single' && m.fromUserId === 'u1');
check('botMessageText text', !!m && botMessageText(m) === '在吗');
check('parseBotMessage 非回调 → null', parseBotMessage({ cmd: 'ping' }) === null);
check('botMessageText 非text → 空', botMessageText({ msgtype: 'image' }) === '');

console.log('ALL', ok ? 'PASS' : 'FAIL');
process.exit(ok ? 0 : 1);
