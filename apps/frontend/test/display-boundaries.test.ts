import { test } from 'node:test';
import assert from 'node:assert/strict';
import { progressLabel, toolLabel, toolStatus } from '../src/utils/chatfmt';
import { isTimedStatus, fmtElapsed } from '../src/utils/timedStatus';
import { setUiLocale } from '../src/i18n/ui';
import { JX_CAPABILITIES } from '../src/api/bigdata';
import { RELAY_MEDIA, relayMedia } from '../src/data/relayCatalog';

test('Switching language during a long task preserves timing, tool keys and remote output', async () => {
  const calls = ['organize_materials', 'organize_chat_records', 'make_knowledge_base_doc',
    'consult_models', 'translate_pdf_keep_layout', 'transform_document'];
  const original = calls.map((name) => toolStatus(name));
  const remote = '服务端原文 / user file {0} 💬';
  try {
    await setUiLocale('en', false);
    for (const [index, name] of calls.entries()) {
      const status = toolStatus(name);
      assert.equal(status, original[index]);
      assert.equal(isTimedStatus(status), true);
      assert.match(progressLabel(status), /[a-z]/i);
      assert.doesNotMatch(progressLabel(status), /[\u4e00-\u9fff]/);
      assert.notEqual(toolLabel(name), name);
    }
    assert.equal(progressLabel(remote), remote);
    assert.equal(progressLabel('搜索'), '搜索');
    assert.equal(toolLabel('constructor'), 'constructor');
    assert.equal(fmtElapsed(153000), '2:33');
    assert.match(fmtElapsed(8000), /8/);
  } finally {
    await setUiLocale('zh-CN', false);
  }
  for (const status of original) assert.equal(progressLabel(status), status);
  assert.equal(fmtElapsed(8000), '8 秒');
});

test('Provider identity and billing values remain stable while descriptions react to the language', async () => {
  const ids = () => RELAY_MEDIA.map(({ id, name, cat }) => [id, name, cat]);
  const prices = JSON.stringify(JX_CAPABILITIES);
  const original = ids();
  const chinese = relayMedia('gpt-image-2')?.desc;
  assert.ok(chinese);
  try {
    await setUiLocale('en', false);
    assert.deepEqual(ids(), original);
    assert.equal(JSON.stringify(JX_CAPABILITIES), prices);
    assert.notEqual(relayMedia('gpt-image-2')?.desc, chinese);
  } finally {
    await setUiLocale('zh-CN', false);
  }
  assert.equal(relayMedia('gpt-image-2')?.desc, chinese);
});
