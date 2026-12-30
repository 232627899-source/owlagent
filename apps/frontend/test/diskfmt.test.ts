/* T133 · 磁盘低水位的前端判据与界面接线（升级方案 W13·2026-09-05）。
   前一半是**真跑纯函数**（判据下沉到 src/utils/diskfmt.ts 就是为了能真跑，而不是只扫字面）；
   后一半是源码闸（前端测试跑在 tsx --test、import 不了 .vue，只能按源码文本钉住 UI 不许悄悄消失）。 */
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gbText, diskBannerText, shouldShowDiskBanner, dataRootLine } from '../src/utils/diskfmt';

const src = (p: string): string =>
  fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', p), 'utf8');

test('T133 gbText：拿不到数字回空串（绝不显示 NaN / 未知糊弄）', () => {
  assert.strictEqual(gbText(5_000_000_000), '5.0 GB');
  assert.strictEqual(gbText(1_021_600_000_000), '1021.6 GB');
  assert.strictEqual(gbText(undefined), '');
  assert.strictEqual(gbText(-1), '');
  assert.strictEqual(gbText(Number.NaN), '');
});

test('T133 diskBannerText：说清剩多少、怎么办，且指路 OWLAGENT_APP_DATA', () => {
  const t = diskBannerText({ tier: 'low', freeBytes: 5e9, totalBytes: 5e11 });
  assert.ok(t.includes('磁盘空间不足'));
  assert.ok(t.includes('5.0 GB') && t.includes('500.0 GB'));
  assert.ok(t.includes('OWLAGENT_APP_DATA'));
  assert.ok(t.includes('源目录别删'), '换盘指路必须提醒别删源目录（绝不丢数据）');
});

test('T133 没数字也要提醒：云端非管理员拿不到数字，也绝不许因此失声', () => {
  const t = diskBannerText({ tier: 'low' });
  assert.ok(!t.includes('undefined') && !t.includes('NaN'), '云端非管理员拿不到数字，也绝不许因此失声');
  assert.ok(t.includes('磁盘空间不足'), '云端非管理员拿不到数字，也绝不许因此失声');
  assert.ok(t.includes('OWLAGENT_APP_DATA'), '没数字也得给出换盘的路');
});

test('T133 critical 文案更急：以「磁盘快满了」开头', () => {
  assert.ok(diskBannerText({ tier: 'critical', freeBytes: 8e8, totalBytes: 5e11 }).startsWith('磁盘快满了'));
});

test('T133 shouldShowDiskBanner：✕ 关的是「那个档位」，恶化必须再弹一次', () => {
  assert.strictEqual(shouldShowDiskBanner(null, ''), false);
  assert.strictEqual(shouldShowDiskBanner({ tier: 'low' }, ''), true);
  assert.strictEqual(shouldShowDiskBanner({ tier: 'low' }, 'low'), false, '同档位关过就不再打扰');
  assert.strictEqual(
    shouldShowDiskBanner({ tier: 'critical' }, 'low'),
    true,
    '剩 9GB 时点了 ✕，掉到 800MB 必须再弹——绝不因一次 ✕ 从此失声',
  );
});

test('T133 dataRootLine：数字拿不到就整行不显示（绝不显示「未知」糊弄）', () => {
  const line = dataRootLine('C:\\x', 43e9, 1021.6e9);
  assert.ok(line.includes('C:\\x') && line.includes('43.0 GB') && line.includes('1021.6 GB'));
  assert.strictEqual(dataRootLine('C:\\x', undefined, undefined), '');
  assert.strictEqual(dataRootLine('', 43e9, 1021.6e9), '');
});

test('T133 界面接线：横幅在 ChatHome、关于页多一行数据目录，都不许悄悄消失', () => {
  const ch = src('src/views/ChatHome.vue');
  assert.ok(ch.includes('data-testid="disk-low-banner"'), 'ChatHome 必须有磁盘低水位横幅');
  assert.ok(ch.includes('shouldShowDiskBanner(diskLow, diskLowDismissedTier)'), '显隐必须走纯函数按档位判定');
  assert.ok(/diskLowDismissedTier\s*=\s*diskLow!?\.tier/.test(ch), '✕ 关的是当前档位，不是「本次启动已提示过」');
  const dl = src('src/utils/chatDeliveries.ts');
  assert.ok(dl.includes('j.disk.known && j.disk.low'), '健康轮询必须 known 且 low 才亮（探不到绝不误报）');
  const sp = src('src/components/SettingsPanel.vue');
  assert.ok(sp.includes('data-testid="about-data-root"'), '关于页必须显示数据目录与所在盘余量');
  assert.ok(sp.includes('dataRootLine('), '关于页那一行必须走纯函数（拿不到数字整行不显示）');
});
