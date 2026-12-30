import { test } from 'node:test';
import assert from 'node:assert/strict';
import { missingRelayModels, relayCat, RELAY_CHAT_IDS, RELAY_MEDIA } from '../src/data/relayCatalog';

const preset = { type: 'openai-compatible', baseURL: 'https://api.lk888.ai/v1', models: ['custom', 'gem-3.8-tts'] };

test('灵刻增量同步只补入官网新清单，保留用户型号并且可重复执行', () => {
  assert.equal(RELAY_CHAT_IDS.length, 91);
  const current = RELAY_MEDIA.filter(m => !m.legacy);
  assert.deepEqual(['image', 'video', 'voice', 'music'].map(cat => current.filter(m => m.cat === cat).length),
    [28, 87, 9, 4]);
  const added = missingRelayModels(preset);
  assert.equal(new Set(added).size, 218);
  assert.ok(added.includes('banana-3-token'));
  assert.ok(!added.includes('gem-3.8-tts'));
  assert.ok(!added.includes('sora-2'));
  assert.deepEqual(missingRelayModels({ ...preset, models: [...preset.models, ...added] }), []);
  assert.deepEqual(preset.models, ['custom', 'gem-3.8-tts']);
  assert.equal(relayCat('tt-image-2.6-guan'), 'image');
  assert.equal(relayCat('suno-v6'), 'music');
  assert.equal(relayCat('omni-flash-1.2'), 'video');
  assert.equal(relayCat('gem-3.8-tts'), 'voice');
});

test('共享服务商和无关域名不能同步灵刻清单', () => {
  assert.deepEqual(missingRelayModels({ ...preset, shared: true }), []);
  assert.deepEqual(missingRelayModels({ ...preset, baseURL: 'https://api.lk888.ai.example.org/v1' }), []);
  assert.equal(missingRelayModels({ ...preset, baseURL: 'https://api.lk666.ai/v1/' }).length, 218);
});
