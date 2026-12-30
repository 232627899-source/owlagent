// ★T143 系统健康事件总线（core/alerts.ts）离线门禁：
// 命门是「告警要送到人」——按通道可用性择优，主通道不通退次选，全都不通也要落进收件箱、绝不让告警凭空消失。
// 同时「不吵人」：同一情况 24h 只说一次，但**情况变了/恶化了照说**，抖动型故障连续够久才说（绝不永远失声）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readJsonSafe } from '../../src/core/safe-store.js';

type Pushed = { name: string; user: string; text: string };

/** 造一个假 sink：记录每一路的调用，按需让某几条通道「不可达」。 */
function fakeSink(down: string[] = []) {
  const pushes: Pushed[] = [];
  const inboxes: Array<{ ws: string; text: string; key: string }> = [];
  const queued: Array<{ user: string; platform: string; text: string }> = [];
  const mk = (name: string, platform: string) => ({
    name,
    platform,
    push: async (user: string, text: string) => {
      if (down.includes(name)) return { ok: false, error: `${name} 不可达` };
      pushes.push({ name, user, text });
      return { ok: true };
    },
  });
  return {
    pushes,
    inboxes,
    queued,
    sink: {
      channels: [mk('飞书', 'feishu'), mk('企业微信', 'wecom'), mk('个人微信', 'wechat')],
      queue: (user: string, platform: string, text: string) => { queued.push({ user, platform, text }); },
      inbox: (ws: string, issue: { text: string; key: string }) => { inboxes.push({ ws, text: issue.text, key: issue.key }); },
      admin: () => 'boss',
    },
  };
}

/** 每条用例一个干净数据根 + 干净模块态（总线是模块级单例）。 */
async function freshAlerts(dir: string) {
  const mod = await import(`../../src/core/alerts.js?t=${Math.random()}`);
  mod.initAlerts(dir);
  return mod as typeof import('../../src/core/alerts.js');
}

test('T143 「知道了」＝标已读而不是删条目：点一下绝不换来一条新推送，情况一变又重新亮起', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-alerts-ack-'));
  try {
    const alerts = await freshAlerts(dir);
    const f = fakeSink();
    alerts.setAlertSink(f.sink);

    alerts.raise('ch:wecom', 'warn', '企业微信通道连不上', { to: 'boss' });
    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(f.pushes.length, 1, '第一次该触达');
    assert.strictEqual(alerts.issues({ unackedOnly: true }).length, 1, '还没人点「知道了」→ 未读里有它');

    alerts.ack('ch:wecom');
    assert.strictEqual(alerts.issues({ unackedOnly: true }).length, 0, '点过「知道了」→ 界面列表里不再有');
    assert.strictEqual(alerts.issues().length, 1, '条目一条不少：问题还在，外部监控读的数不许因为有人点了已读就变小');

    // ★命门：问题还在，巡检照常 raise——绝不能因为「已读」把去重记忆也删了，于是又推一条微信。
    //   （把 ack 写成 clear，这里当场变 2。）
    alerts.raise('ch:wecom', 'warn', '企业微信通道连不上', { to: 'boss' });
    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(f.pushes.length, 1, '同一件事点过「知道了」之后，绝不因此再推一遍');
    assert.strictEqual(alerts.issues({ unackedOnly: true }).length, 0, '同一件事照旧算已读');

    // 原因变了（指纹变了）＝新情况：照常触达，已读作废
    alerts.raise('ch:wecom', 'warn', '企业微信通道连不上（换了个原因）', { to: 'boss' });
    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(f.pushes.length, 2, '指纹变了照常触达');
    assert.strictEqual(alerts.issues({ unackedOnly: true }).length, 1, '原因变了 → 已读作废，得让人重新看见');
    alerts.ack('ch:wecom');

    // 恶化（warn→error）＝新情况：同样照常触达、已读作废
    alerts.raise('ch:wecom', 'error', '企业微信通道连不上（换了个原因）', { to: 'boss' });
    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(f.pushes.length, 3, '级别抬高照常触达');
    assert.strictEqual(alerts.issues({ unackedOnly: true }).length, 1, '恶化了 → 已读作废');

    // 恢复＝clear：条目连去重记忆一起删掉（与「已读」分得清清楚楚）
    alerts.clear('ch:wecom');
    assert.deepEqual(alerts.issues(), [], '问题没了才是 clear：条目彻底不在了');

    // 边角：ack 空键 / 不存在的键一律无害，也绝不凭空造条目
    alerts.ack('');
    alerts.ack('没有这个键');
    assert.deepEqual(alerts.issues(), [], 'ack 不存在的键无害');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T143 告警总线：24h 去重 / 指纹变了照推 / 级别抬高照推 / clear 后立刻可再推', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-alerts-a-'));
  try {
    const alerts = await freshAlerts(dir);
    const f = fakeSink();
    alerts.setAlertSink(f.sink);

    alerts.raise('k1', 'warn', '密钥失效了', { to: 'boss' });
    alerts.raise('k1', 'warn', '密钥失效了', { to: 'boss' });
    alerts.raise('k1', 'warn', '密钥失效了', { to: 'boss' });
    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(f.pushes.length, 1, '同一情况原样重复 24h 内只触达一次');

    alerts.raise('k1', 'warn', '密钥失效了（换了个原因）', { to: 'boss' });
    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(f.pushes.length, 2, '指纹变了＝情况变了，照常触达（绝不把新情况压掉）');

    alerts.raise('k1', 'error', '密钥失效了（换了个原因）', { to: 'boss' });
    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(f.pushes.length, 3, '级别抬高（warn→error）一律放行，绝不把「恶化」压掉');

    assert.strictEqual(alerts.issues({ to: 'boss' }).length, 1);
    alerts.clear('k1');
    assert.deepEqual(alerts.issues(), [], 'clear 后台账里就没有了（恢复即消失）');
    alerts.raise('k1', 'warn', '密钥失效了', { to: 'boss' });
    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(f.pushes.length, 4, 'clear 之后再复发，立刻触达（不吃 24h 静默窗）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T143 告警择优触达：首选在线只发 1 条 / 首选不通退次选且不排队 / 全不通落收件箱+只排一次队', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-alerts-b-'));
  try {
    // ① 首选在线：只走飞书一条，收件箱照样落（网页这一路不受 IM 推送窗口限制，最可靠、绝不当备胎）
    const a1 = await freshAlerts(dir);
    const f1 = fakeSink();
    a1.setAlertSink(f1.sink);
    a1.raise('x1', 'error', '出事了', { to: 'boss' });
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(f1.pushes.map((p) => p.name), ['飞书'], '首选在线：只发 1 条，绝不每条通道各发一遍');
    assert.strictEqual(f1.inboxes.length, 1, '每次真触达都往网页收件箱落一条');
    assert.strictEqual(f1.queued.length, 0, '发成功就不排队');

    // ② 首选不可达 → 退到次选；**绝不排队**（否则次选已收到、队列里还压一份＝用户收两遍）
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-alerts-c-'));
    const a2 = await freshAlerts(dir2);
    const f2 = fakeSink(['飞书']);
    a2.setAlertSink(f2.sink);
    a2.raise('x2', 'error', '出事了', { to: 'boss' });
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(f2.pushes.map((p) => p.name), ['企业微信'], '首选不通退次选');
    assert.strictEqual(f2.queued.length, 0, '次选送到了就绝不排队（防用户收两遍）');
    fs.rmSync(dir2, { recursive: true, force: true });

    // ③ 全不可达 → 收件箱 1 条 + 只对**首选**通道排一次队（绝不每条队都排）
    const dir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-alerts-d-'));
    const a3 = await freshAlerts(dir3);
    const f3 = fakeSink(['飞书', '企业微信', '个人微信']);
    a3.setAlertSink(f3.sink);
    a3.raise('x3', 'error', '出事了', { to: 'boss' });
    await new Promise((r) => setTimeout(r, 40));
    assert.strictEqual(f3.pushes.length, 0);
    assert.strictEqual(f3.inboxes.length, 1, '全通道不可达也必须落进收件箱——告警绝不凭空消失');
    assert.deepEqual(f3.queued.map((q) => q.platform), ['feishu'], '只对首选通道排一次队');
    fs.rmSync(dir3, { recursive: true, force: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T143 告警总线：抖动型连续够久才说 / sink 未就绪先落台账后补推 / 落盘重启不重复轰炸 / 消费监督器队列', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-alerts-e-'));
  try {
    // ① notifyAfterMs：还没连续够久 → 只记不推；但**台账里有**（面板看得见），到点就推（绝不永远失声）
    const a1 = await freshAlerts(dir);
    const f1 = fakeSink();
    a1.setAlertSink(f1.sink);
    a1.raise('net1', 'warn', '够不着海外通道', { to: 'boss', notifyAfterMs: 24 * 3600_000 });
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(f1.pushes.length, 0, '抖动型故障刚出现不吵人');
    assert.strictEqual(a1.issues({ to: 'boss' }).length, 1, '但台账里有——面板/探针看得见，不是装作没事');
    {
      const j = JSON.parse(fs.readFileSync(path.join(dir, 'alerts.json'), 'utf8')) as { issues: Record<string, { firstAt: number }> };
      j.issues.net1.firstAt = Date.now() - 25 * 3600_000; // 把「首次出现」拨到 25 小时前
      fs.writeFileSync(path.join(dir, 'alerts.json'), JSON.stringify(j), 'utf8');
    }
    a1.raise('net1', 'warn', '够不着海外通道', { to: 'boss', notifyAfterMs: 24 * 3600_000 });
    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(f1.pushes.length, 1, '连续够久了必须说一句（不吵人 ≠ 永远失声）');

    // ② sink 未就绪（启动期网关还没建）：先落台账，接上通道时把没触达过的补推一遍
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-alerts-f-'));
    const a2 = await freshAlerts(dir2);
    a2.setAlertSink(null);
    a2.raise('boot1', 'warn', '启动期就发现的问题', { to: 'boss' }); // 不抛＝通过
    const f2 = fakeSink();
    a2.setAlertSink(f2.sink);
    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(f2.pushes.length, 1, '通道接上时把启动期攒的告警补推（否则那些全丢了）');

    // ③ 落盘：换一个新实例读同一个目录 → 同 key 同情况不再重复轰炸
    const a3 = await freshAlerts(dir2);
    const f3 = fakeSink();
    a3.setAlertSink(f3.sink);
    await new Promise((r) => setTimeout(r, 20));
    a3.raise('boot1', 'warn', '启动期就发现的问题', { to: 'boss' });
    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(f3.pushes.length, 0, '重启后同一情况不重推（去重记忆落盘了）');

    // ④ 消费监督器写的队列文件：坏行跳过、好行照报、文件用完即删
    const logs = path.join(dir2, 'logs');
    fs.mkdirSync(logs, { recursive: true });
    fs.writeFileSync(path.join(logs, 'alerts-queue.ndjson'),
      '{"key":"crash","level":"error","text":"⚠️ 后端异常退出，已自动重启","fp":"3221226505"}\n{坏掉的一行\n', 'utf8');
    const n = a3.consumeQueueFile(logs);
    assert.strictEqual(n, 1, '坏行跳过、好行照报（绝不因一行坏掉整个文件放弃）');
    assert.strictEqual(fs.existsSync(path.join(logs, 'alerts-queue.ndjson')), false, '消费完必须删掉队列文件');
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(f3.pushes.some((p) => p.text.includes('后端异常退出')), '监督器留的崩溃事件必须真送到人');
    fs.rmSync(dir2, { recursive: true, force: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('告警台账结构残缺时仍可接通道和探活，只读不改原件，修好后下一轮可见', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-alert-shape-'));
  const file = path.join(dir, 'alerts.json');
  try {
    for (const raw of ['null', '{}', '[]', '{"issues":null}', '{"issues":[]}', '{"issues":{"bad":null}}', '{"issues":{"bad":"?"}}', '{bad']) {
      fs.writeFileSync(file, raw);
      const before = fs.statSync(file, { bigint: true });
      const alerts = await freshAlerts(dir);
      const f = fakeSink();
      alerts.setAlertSink(f.sink);
      assert.deepEqual(alerts.issues(), []);
      assert.deepEqual(alerts.issues({ unackedOnly: true }), []);
      assert.equal(f.inboxes.length, 0);
      const after = fs.statSync(file, { bigint: true });
      assert.deepEqual([after.ino, after.size, after.mtimeNs], [before.ino, before.size, before.mtimeNs], '探活不能写回数据文件');
    }
    const alerts = await freshAlerts(dir);
    assert.deepEqual(alerts.issues(), []);
    fs.writeFileSync(file, JSON.stringify({ issues: { a: { key: 'a', text: '恢复', to: 'alice', notifiedAt: 1 } } }));
    await new Promise<void>((r) => setImmediate(r));
    assert.deepEqual(alerts.issues({ to: 'alice' }).map((i) => i.key), ['a']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('好坏告警混合时按原收件人补推，已读和已送达仍有效，第一次保存前完整留证', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-alert-mixed-'));
  const file = path.join(dir, 'alerts.json');
  try {
    const a = { key: 'a', text: '甲', level: 'warn', fp: '1', firstAt: 1, at: 3, to: 'alice' };
    const b = { ...a, key: 'b', text: '乙', to: 'bob', level: 'error', ackedAt: 2, notifiedAt: 2, at: 5 };
    const raw = JSON.stringify({ issues: { a, bad: null, b, unknown: { ...a, key: 'unknown', to: {} } } }, null, 2);
    fs.writeFileSync(file, raw);
    const alerts = await freshAlerts(dir);
    const f = fakeSink();
    assert.deepEqual(alerts.issues().map((i) => i.key), ['b', 'a']);
    assert.deepEqual(alerts.issues({ unackedOnly: true }).map((i) => i.key), ['a']);
    alerts.issues()[0].to = 'alice';
    assert.deepEqual(alerts.issues({ to: 'alice' }).map((i) => i.key), ['a']);
    assert.deepEqual(fs.readdirSync(dir), ['alerts.json']);
    alerts.setAlertSink(f.sink);
    assert.deepEqual(f.inboxes.map((i) => [i.ws, i.key]), [['alice', 'a']]);
    const copies = fs.readdirSync(dir).filter((n) => n.startsWith('alerts.json.corrupt-'));
    assert.equal(copies.length, 1);
    const evidence = path.join(dir, copies[0]);
    assert.equal(fs.statSync(evidence).size, Buffer.byteLength(raw));
    assert.deepEqual(readJsonSafe(evidence, null), JSON.parse(raw), '备份可读，坏条目也必须原样保留');
    const again = await freshAlerts(dir);
    again.setAlertSink(f.sink);
    assert.equal(f.inboxes.length, 1);
    assert.deepEqual(again.issues({ to: 'bob' }), [b]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('留证失败不覆盖原件，同轮并发读写不反复操作故障台账', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-alert-copy-'));
  const file = path.join(dir, 'alerts.json');
  try {
    const raw = '{"issues":{"bad":null,"a":{"key":"a","text":"保留","to":"alice","notifiedAt":1}}}';
    fs.writeFileSync(file, raw);
    const alerts = await freshAlerts(dir);
    const reads = t.mock.method(fs, 'readFileSync');
    const original = fs.copyFileSync;
    const copies = t.mock.method(fs, 'copyFileSync', (...args: Parameters<typeof fs.copyFileSync>) => {
      if (args[0] === file) throw new Error('留证失败');
      return original(...args);
    });
    alerts.setAlertSink(fakeSink().sink);
    await Promise.all(Array.from({ length: 16 }, async () => {
      alerts.raise('b', 'warn', '新情况');
      assert.equal(alerts.issues().length, 2);
    }));
    assert.equal(reads.mock.calls.filter((c) => c.arguments[0] === file).length, 1);
    assert.equal(copies.mock.calls.filter((c) => c.arguments[0] === file).length, 1);
    assert.deepEqual(readJsonSafe(file, null), JSON.parse(raw));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('临时读失败时不覆盖台账，同轮不重读，文件版本没变也能恢复', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-alert-read-'));
  try {
    const alerts = await freshAlerts(dir);
    const file = path.join(dir, 'alerts.json');
    const raw = '{"issues":{"a":{"key":"a","text":"保留","to":"alice","notifiedAt":1}}}';
    fs.writeFileSync(file, raw);
    const original = fs.readFileSync;
    const reads = t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
      if (args[0] === file) throw new Error('临时不可读');
      return original(...args);
    });
    alerts.setAlertSink(fakeSink().sink);
    alerts.raise('b', 'warn', '告警乙');
    assert.equal(reads.mock.calls.filter((c) => c.arguments[0] === file).length, 1);
    reads.mock.restore();
    await new Promise<void>((r) => setImmediate(r));
    assert.deepEqual(alerts.issues({ to: 'alice' }).map((i) => i.key), ['a']);
    assert.deepEqual(readJsonSafe(file, null), JSON.parse(raw));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('台账写失败时不递归发告警，恢复后下一次真实写入保留未落盘的告警', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-alert-write-'));
  try {
    const alerts = await freshAlerts(dir);
    const f = fakeSink();
    alerts.setAlertSink(f.sink);
    let first = true;
    const file = path.join(dir, 'alerts.json');
    const original = fs.renameSync;
    const writes = t.mock.method(fs, 'renameSync', (...args: Parameters<typeof fs.renameSync>) => {
      if (args[1] !== file) return original(...args);
      if (first) { first = false; alerts.raise('recursive', 'warn', '写入错误回调'); }
      throw new Error('写入失败');
    });
    alerts.raise('a', 'error', '告警甲');
    alerts.raise('b', 'warn', '告警乙');
    assert.equal(writes.mock.calls.filter((c) => c.arguments[1] === file).length, 1);
    assert.deepEqual(f.inboxes.map((i) => i.key), ['a', 'b']);
    writes.mock.restore();
    await new Promise<void>((r) => setImmediate(r));
    alerts.ack('b');
    const restarted = await freshAlerts(dir);
    assert.deepEqual(restarted.issues().map((i) => i.key).sort(), ['a', 'b']);
    assert.deepEqual(restarted.issues({ unackedOnly: true }).map((i) => i.key), ['a']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('T143 源码闸：/api/health 公开探针只报计数不报明细；明细走已鉴权的 providers.issues', () => {
  const boot = fs.readFileSync(new URL('../../src/server/bootstrap.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const health = boot.slice(boot.indexOf("app.get('/api/health'"), boot.indexOf("app.get('/api/bootstrap/state'"));
  assert.ok(health.match(/alerts\.issues\(/g)?.length === 1 && /const currentIssues = alerts\.issues\(\)/.test(health)
    && /issueCount: currentIssues\.length/.test(health), '/api/health 必须用本次唯一一次读取报全部未解决条数');
  assert.ok(!/issues: alerts\.issues\(\)[,\s]*$/m.test(health) && !/(?:^|[:,{]|\.\.\.)\s*currentIssues\s*[,}]/m.test(health),
    '/api/health 是未登录可达的公开路由，绝不能把明细（用户名/服务商名/错误原文）直接吐出去');
  assert.ok(!/i\.text/.test(health) && !/meta/.test(health), '公开探针里不得出现任何告警明细字段');
  const mroutes = fs.readFileSync(new URL('../../src/models/routes.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/alerts\.issues\(\{ to: a\.username \}\)/.test(mroutes), '明细走已鉴权、已按用户隔离的 GET /api/models/providers（云端多客户互不可见）');
  const inbox = fs.readFileSync(new URL('../../src/chat/scheduled-inbox.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/kind !== 'alert'/.test(inbox), '系统告警没有目标对话——只有它可以不带 convId');
  assert.ok(/findIndex\(\(x\) => x\.kind === 'alert'\)/.test(inbox), '收件箱超上限必须先淘汰告警，绝不让告警把任务产出挤掉');
  const sup = fs.readFileSync(new URL('../../../../scripts/supervisor.mjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/alerts-queue\.ndjson/.test(sup), '监督器崩溃归档后必须留一条告警队列记录（它自己没有通道）');
});
