// speakrun 朗读控制器（ChatHome 拆出·第七片状态下沉）行为测试：
// 纯函数 clampTtsSpeed（语速夹 0.5~2·非法回 1）与 ttsIsZh（中文嗓音识别）钉死；
// 控制器接线行为：手动朗读点亮/再点停止、空内容不起场、自动朗读开关关着不念、停止生成连朗读一起停。
import { test } from 'node:test';
import assert from 'node:assert';
import { ref } from 'vue';
import { clampTtsSpeed, ttsIsZh, createSpeakController, type SpeakRunDeps } from '../src/utils/speakrun';

test('clampTtsSpeed：夹 0.5~2.0·非法值回 1', () => {
  assert.equal(clampTtsSpeed(1), 1, '正常语速原样');
  assert.equal(clampTtsSpeed(1.5), 1.5, '区间内的值原样');
  assert.equal(clampTtsSpeed(0.3), 0.5, '低于下限夹到 0.5');
  assert.equal(clampTtsSpeed(3), 2, '高于上限夹到 2.0');
  assert.equal(clampTtsSpeed(NaN), 1, 'NaN 回 1');
  assert.equal(clampTtsSpeed(Infinity), 1, 'Infinity 回 1');
});

function fakeVoice(lang: string, name: string, localService = true): SpeechSynthesisVoice {
  return { lang, name, localService } as SpeechSynthesisVoice;
}

test('ttsIsZh：中文嗓音各线索都认·英文嗓音不认', () => {
  assert.ok(ttsIsZh(fakeVoice('zh-CN', 'Microsoft Xiaoxiao')), 'lang=zh-CN 认');
  assert.ok(ttsIsZh(fakeVoice('', '中文 普通话')), 'name 含中文认');
  assert.ok(ttsIsZh(fakeVoice('cmn-Hans-CN', 'X')), 'cmn（国语代码）认');
  assert.ok(ttsIsZh(fakeVoice('yue-HK', 'X')), 'yue（粤语代码）认');
  assert.ok(!ttsIsZh(fakeVoice('en-US', 'Microsoft Aria')), '英文嗓音不认');
  assert.ok(!ttsIsZh(fakeVoice('ja-JP', 'Nanami')), '日文嗓音不认');
});

/** 最小可用依赖（只喂控制器真会读到的字段；类型按真 store 形状强转）。 */
function fakeDeps(overrides: Record<string, unknown> = {}): SpeakRunDeps {
  const app = {
    autoSpeak: false,
    speakEngine: 'model',
    edgeVoiceName: '',
    localVoiceName: '',
    modelVoiceId: '',
    voiceRate: 1,
    voicePitch: 1,
    voiceVolume: 1,
    voiceName: '',
    ...overrides,
  };
  return {
    app: app as unknown as SpeakRunDeps['app'],
    auth: { token: null } as unknown as SpeakRunDeps['auth'],
    currentId: ref('c1'),
    mdToPlainText: (s: string) => s, // 测试里 markdown 原样当纯文本
  };
}

test('控制器：手动朗读点亮该条·再点同一条停止回落·空内容不起场', () => {
  const ctl = createSpeakController(fakeDeps());
  const msg = { content: '你好，这是一句话。' } as never;
  ctl.speakMsg(msg, 3);
  assert.equal(ctl.speakingIdx.value, 3, '点朗读 → 该条点亮');
  ctl.speakMsg(msg, 3);
  assert.equal(ctl.speakingIdx.value, -1, '再点同一条 → 停止回落');
  ctl.speakMsg({ content: '   ' } as never, 5);
  assert.equal(ctl.speakingIdx.value, -1, '空白内容不起场（不假装在读）');
});

test('控制器：自动朗读开关关着不念·开着才起场·停止生成连朗读一起停', () => {
  const off = createSpeakController(fakeDeps({ autoSpeak: false }));
  const msg = { content: '第一句。' } as never;
  off.autoSpeakOnDelta(msg, [msg], 'c1');
  assert.equal(off.speakingIdx.value, -1, '开关关着 → delta 不起场');

  const on = createSpeakController(fakeDeps({ autoSpeak: true }));
  on.autoSpeakOnDelta(msg, [msg], 'c1');
  assert.equal(on.speakingIdx.value, 0, '开关开着 → 自动跟读点亮该条');
  on.stopSpeakForConv('c1');
  assert.equal(on.speakingIdx.value, -1, '停止生成 → 这条对话的跟读一起停（安静要真安静）');

  const other = createSpeakController(fakeDeps({ autoSpeak: true }));
  other.autoSpeakOnDelta(msg, [msg], 'c2'); // 当前窗是 c1，事件来自 c2
  assert.equal(other.speakingIdx.value, -1, '别的对话的 delta 不念（只念眼前这窗）');
});
