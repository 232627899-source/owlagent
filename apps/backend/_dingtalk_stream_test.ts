/* 离线回归测试：钉钉 Stream 协议客户端的纯函数（帧解析/ACK/ping/消息提取）。
   只测不碰网络的纯逻辑——真机只需验「活连接收发」，这些基础解析先离线锁死。
   运行：cd apps/backend && npx tsx _dingtalk_stream_test.ts  （临时脚本，跑完即删，不进 dist） */
import {
  parseFrame,
  isPing,
  isDisconnect,
  isRobotMessage,
  buildAck,
  buildPong,
  parseBotMessage,
  botMessageText,
  streamWsUrl,
  type DingtalkFrame,
} from './src/channels/dingtalk-stream.js';

let ok = true;
function check(name: string, cond: boolean) {
  if (!cond) ok = false;
  console.log((cond ? 'PASS ' : 'FAIL ') + name);
}

// 1) parseFrame：合法 JSON → 帧；坏 JSON → null
const f = parseFrame('{"type":"SYSTEM","headers":{"topic":"ping","messageId":"m1"},"data":"{}"}');
check('parseFrame ok', !!f && f.type === 'SYSTEM' && f.headers?.topic === 'ping');
check('parseFrame bad → null', parseFrame('not json') === null);

// 2) 帧分类
const ping: DingtalkFrame = { type: 'SYSTEM', headers: { topic: 'ping', messageId: 'm1' }, data: '{"k":1}' };
const disc: DingtalkFrame = { type: 'SYSTEM', headers: { topic: 'disconnect', messageId: 'm2' } };
const robot: DingtalkFrame = {
  type: 'CALLBACK',
  headers: { topic: '/v1.0/im/bot/messages/get', messageId: 'm3' },
  data: '{"msgtype":"text","text":{"content":"你好"},"senderStaffId":"u1","sessionWebhook":"https://oapi.dingtalk.com/robot/sendBySession?session=abc"}',
};
check('isPing', isPing(ping) && !isPing(robot));
check('isDisconnect', isDisconnect(disc) && !isDisconnect(ping));
check('isRobotMessage', isRobotMessage(robot) && !isRobotMessage(ping));

// 3) ACK 帧结构
const ackStr = buildAck('m3', {});
const ack = JSON.parse(ackStr) as { code: number; headers: { messageId: string; contentType: string }; message: string; data: string };
check('buildAck code=200', ack.code === 200);
check('buildAck messageId 回填', ack.headers.messageId === 'm3');
check('buildAck contentType', ack.headers.contentType === 'application/json');
check('buildAck data 是 JSON 字符串', ack.data === '{}');

// 4) pong 回填 data + messageId
const pong = JSON.parse(buildPong(ping)) as { headers: { messageId: string }; data: string };
check('buildPong messageId 回填', pong.headers.messageId === 'm1');
check('buildPong 原样回 data', JSON.parse(pong.data).k === 1);

// 5) 机器人消息提取
const m = parseBotMessage(robot);
check('parseBotMessage ok', !!m && m.senderStaffId === 'u1' && m.sessionWebhook!.includes('sendBySession'));
check('parseBotMessage 非机器人帧 → null', parseBotMessage(ping) === null);
check('botMessageText 取 content', !!m && botMessageText(m) === '你好');
check('botMessageText 非text类型 → 空', botMessageText({ msgtype: 'richText' }) === '');

// 6) WS URL 拼接（? 与 & 两种 endpoint）
check('streamWsUrl 无?用?', streamWsUrl({ endpoint: 'wss://x.dingtalk.com/connect', ticket: 'T K' }) === 'wss://x.dingtalk.com/connect?ticket=T%20K');
check('streamWsUrl 有?用&', streamWsUrl({ endpoint: 'wss://x.dingtalk.com/connect?a=1', ticket: 'tk' }) === 'wss://x.dingtalk.com/connect?a=1&ticket=tk');

console.log('ALL', ok ? 'PASS' : 'FAIL');
process.exit(ok ? 0 : 1);
