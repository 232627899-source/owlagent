// bytelimit 视频字节上限流（studio 八处归一）行为测试：
// 计数透传、超限报错中断（话术含上限 MB·与原来八处逐字节同口径）、.bytes 可读（调用方判空上传）、自定义上限。
import { test } from 'node:test';
import assert from 'node:assert';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { byteLimitTransform, VIDEO_MAX_BYTES } from '../../src/studio/bytelimit.js';

function sink(): { w: Writable; got: () => number } {
  let n = 0;
  const w = new Writable({
    write(chunk, _enc, cb) {
      n += chunk.length;
      cb();
    },
  });
  return { w, got: () => n };
}

test('未超限：字节原样透传·计数挂在 .bytes 上可读', async () => {
  const s = byteLimitTransform(10);
  const { w, got } = sink();
  await pipeline(Readable.from([Buffer.from('abc'), Buffer.from('defg')]), s, w);
  assert.equal(got(), 7, '内容全透传');
  assert.equal(s.bytes, 7, '.bytes 与流过字节一致（空上传判定靠它）');
});

test('超限：报错中断且话术含上限（判 413 靠「超过上限」字样的老口径）', async () => {
  const s = byteLimitTransform(5);
  await assert.rejects(
    pipeline(Readable.from([Buffer.from('abcdefgh')]), s, sink().w),
    (e: Error) => {
      assert.ok(e.message.includes('超过上限'), `话术必须含「超过上限」·实得 ${e.message}`);
      assert.ok(e.message.includes('0MB') || /视频超过上限（\d+MB）/.test(e.message), '口径与原来八处一致（视频超过上限（NMB））');
      return true;
    },
  );
});

test('出厂上限 4GB（录屏量级·与媒体上限同量级）', () => {
  assert.equal(VIDEO_MAX_BYTES, 4 * 1024 * 1024 * 1024);
});

test('空流：bytes 为 0（调用方据此 400「没有收到录像数据」）', async () => {
  const s = byteLimitTransform(10);
  await pipeline(Readable.from([]), s, sink().w);
  assert.equal(s.bytes, 0);
});
