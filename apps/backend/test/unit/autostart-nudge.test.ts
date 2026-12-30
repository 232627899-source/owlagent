// 「开机自启没打开」提醒（2026-09-20 用户真机：凌晨 2:30 关机、2:39 开机，OwlAgent 没自己回来，
//   一直停到上午 10:35 有人手动拉起——8 小时里外部通道收不到消息、定时任务一次没跑，而没有任何东西告诉他）。
// 本文件钉死：
//   ①判定：只在桌面版上提醒；任务确实没装（false）才提醒，**未知（null）一律不吭声**；刚起来那 10 分钟不打扰；
//   ②真发提醒：接住告警总线的 raise，正文说清「会怎样 + 怎么办」；装上了当场 clear；未知时既不提醒也不收回；
//   ③探针登记口：没人登记时回 null（未知），登记后按登记的那一处答（「计划任务在不在」只留一处真源）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  shouldNudgeAutostart,
  checkAutostartNudge,
  autostartNudgeText,
  AUTOSTART_NUDGE_KEY,
  NUDGE_AFTER_MS,
} from '../../src/runtime/autostart-nudge.js';
import { registerAutostartProbe, autostartTaskState } from '../../src/runtime/autostart-probe.js';

const base = { platform: 'win32', publicMode: false, taskRegistered: false as boolean | null, uptimeMs: NUDGE_AFTER_MS };

test('①判定：桌面版 + 确实没装 + 起够 10 分钟才提醒；未知一律不吭声', () => {
  assert.equal(shouldNudgeAutostart(base), true, '正常情形该提醒');
  for (const platform of ['darwin', 'linux']) assert.equal(shouldNudgeAutostart({ ...base, platform }), true, `${platform} 也支持开机自启，没开同样要提醒`);
  assert.equal(shouldNudgeAutostart({ ...base, platform: 'freebsd' }), false, '不支持开机自启的系统不提醒');
  assert.equal(shouldNudgeAutostart({ ...base, publicMode: true }), false, '云端版是服务器，自有运维');
  assert.equal(shouldNudgeAutostart({ ...base, taskRegistered: true }), false, '已经装上了当然不提醒');
  assert.equal(shouldNudgeAutostart({ ...base, taskRegistered: null }), false, '查不成＝未知，绝不当「没装」去打扰');
  assert.equal(shouldNudgeAutostart({ ...base, uptimeMs: NUDGE_AFTER_MS - 1 }), false, '刚起来那会儿不打扰');
});

test('②真发提醒：说清会怎样 + 怎么办；装上了当场收回；未知时既不提醒也不收回', () => {
  const raised: Array<{ key: string; level: string; text: string }> = [];
  const cleared: string[] = [];
  const deps = {
    raise: (key: string, level: 'info' | 'warn' | 'error', text: string) => { raised.push({ key, level, text }); },
    clear: (key: string) => { cleared.push(key); },
  };
  assert.equal(checkAutostartNudge(base, deps), 'raised');
  assert.equal(raised.length, 1);
  assert.equal(raised[0].key, AUTOSTART_NUDGE_KEY);
  assert.equal(raised[0].level, 'warn');
  assert.match(raised[0].text, /不会自己回来/, '说清会怎样');
  assert.match(raised[0].text, /收不到|不会跑/, '说清代价');
  assert.match(raised[0].text, /设置\s*→\s*开机自启/, '说清怎么办');
  assert.equal(checkAutostartNudge({ ...base, taskRegistered: true }, deps), 'cleared');
  assert.deepEqual(cleared, [AUTOSTART_NUDGE_KEY], '装上了把提醒收回');
  assert.equal(checkAutostartNudge({ ...base, taskRegistered: null }, deps), 'skip');
  assert.equal(raised.length, 1, '未知时不提醒');
  assert.equal(cleared.length, 1, '未知时也不收回（上次的判断原样留着）');
});

test('②b 提醒出岔绝不影响后端本职：raise 抛了也只当这一轮没提醒', () => {
  const r = checkAutostartNudge(base, {
    raise: () => { throw new Error('告警总线坏了'); },
    clear: () => { /* 不会走到 */ },
  });
  assert.equal(r, 'skip');
});

test('③探针登记口：没人登记＝未知（null）；登记后按那一处答', async () => {
  assert.equal(await autostartTaskState(), null, '没人登记时是「未知」，绝不假称没装');
  try {
    registerAutostartProbe(() => Promise.resolve(true));
    assert.equal(await autostartTaskState(), true);
    registerAutostartProbe(() => Promise.resolve(false));
    assert.equal(await autostartTaskState(), false);
    registerAutostartProbe(() => Promise.resolve(null));
    assert.equal(await autostartTaskState(), null, '那一处说查不成，这里照样是未知');
  } finally {
    registerAutostartProbe(null);
  }
  assert.equal(await autostartTaskState(), null, '摘掉探针回到未知');
});

test('③b 正文是给人看的一段话（不带代码/路径/英文缩写）', () => {
  for (const platform of ['win32', 'darwin', 'linux'] as const) {
    const t = autostartNudgeText(platform);
    assert.ok(t.length > 40 && t.length < 400, `长度要像一句人话（实际 ${t.length}）`);
    const noBrand = t.replace(/OwlAgent/g, ''); // 产品名本来就该出现，剔掉它再看还有没有别的英文 / 路径
    assert.ok(!/[a-zA-Z]{4,}|\\\\|\.cmd|schtasks/.test(noBrand), `别往里塞代码或路径：${t}`);
  }
});

test('③c 说法跟着系统走：Mac、Linux 上没有「启动 OwlAgent」可以双击', () => {
  const said = (platform: string): string => {
    let text = '';
    checkAutostartNudge({ ...base, platform }, { raise: (_key, _level, t) => { text = t; }, clear: () => {} });
    return text;
  };
  assert.match(said('win32'), /要有人手动双击「启动 OwlAgent」才行。/, 'Windows 原话不动');
  assert.match(said('darwin'), /要有人手动把 OwlAgent 打开才行。/);
  assert.match(said('linux'), /要有人手动把 OwlAgent 启动起来才行。/);
  for (const platform of ['darwin', 'linux']) assert.doesNotMatch(said(platform), /双击/);
});
