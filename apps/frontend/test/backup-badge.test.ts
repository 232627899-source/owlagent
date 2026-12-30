/* T96 · 每日自动备份的前端判据与界面接线（升级方案 W9·2026-09-05）。
   前一半是**真跑纯函数**（判据下沉到 src/utils/backupfmt.ts 就是为了能真跑，而不是只扫字面）；
   后一半是源码闸（前端测试跑在 tsx --test、import 不了 .vue，只能按源码文本钉住 UI 不许悄悄消失）。 */
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { daysAgoOf, isOverdue, badgeClass, lastBackupText, sizeText, backupTotal, deleteConfirmText } from '../src/utils/backupfmt';

const src = (p: string): string =>
  fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', p), 'utf8');

const DAY = 86_400_000;

test('T96 daysAgoOf：从没备过是 null（绝不用 0 冒充「今天刚备过」）', () => {
  const now = Date.UTC(2026, 8, 20, 10, 0);
  assert.strictEqual(daysAgoOf(0, now), null);
  assert.strictEqual(daysAgoOf(now - 8 * DAY, now), 8);
  assert.strictEqual(daysAgoOf(now - 1000, now), 0);
});

test('T96 isOverdue：从没备过一律超期；恰好 overdueDays 天不算，超了才算', () => {
  assert.strictEqual(isOverdue(null, 7), true);
  assert.strictEqual(isOverdue(8, 7), true);
  assert.strictEqual(isOverdue(7, 7), false);
  assert.strictEqual(isOverdue(0, 7), false);
  // 天数可调（卡面写死 7 天，这里是可调项——只加可调，不加新的天花板）
  assert.strictEqual(isOverdue(8, 30), false);
  assert.strictEqual(isOverdue(31, 30), true);
});

test('T96 badgeClass：超期红 / 临期黄 / 正常绿', () => {
  assert.strictEqual(badgeClass(8, 7), 'bk-badge red');
  assert.strictEqual(badgeClass(null, 7), 'bk-badge red');
  assert.strictEqual(badgeClass(6, 7), 'bk-badge warn');
  assert.strictEqual(badgeClass(5, 7), 'bk-badge warn');
  assert.strictEqual(badgeClass(1, 7), 'bk-badge ok');
});

test('T96 lastBackupText / sizeText：人话', () => {
  assert.ok(lastBackupText(null).includes('还没有过自动备份'));
  assert.strictEqual(lastBackupText(0), '上次备份：今天');
  assert.strictEqual(lastBackupText(3), '上次备份：3 天前');
  assert.strictEqual(sizeText(0), '0 MB');
  assert.strictEqual(sizeText(38), '38 B');
  assert.strictEqual(sizeText(4096), '4 KB');
  assert.strictEqual(sizeText(1536), '1.5 KB');
  assert.strictEqual(sizeText(1.5 * 1024 * 1024), '1.5 MB');
  assert.strictEqual(sizeText(3 * 1024 * 1024 * 1024), '3.00 GB');
});

test('T96 SettingsPanel：自动备份的六个入口一个不少，且整块在「仅管理员」段里', () => {
  const v = src('src/components/SettingsPanel.vue');
  for (const id of ['backup-auto-toggle', 'backup-hour', 'backup-minute', 'backup-dir', 'backup-keep', 'backup-run-now']) {
    assert.ok(v.includes(`data-testid="${id}"`), `缺入口：${id}`);
  }
  assert.ok(/data-testid="backup-badge"/.test(v) && /:class="bkBadge"[^>]*data-testid="backup-badge"/.test(v),
    '徽章必须绑在 bkBadge 上（判据与配色同一处真源）');
  // 自动备份块必须在 v-if="isAdmin" 的那个「数据与备份」段之内
  const secStart = v.indexOf('<section v-if="isAdmin" class="sec">');
  const blockAt = v.indexOf('class="bk-block"');
  const secEnd = v.indexOf('</section>', secStart);
  assert.ok(secStart > 0 && blockAt > secStart && blockAt < secEnd, '自动备份块必须整块落在仅管理员的段里');
});

test('T96 SettingsPanel：旧包只提供「一键修复」且如实说明「内容完好」——绝不许改回「包坏了、重打一份」', () => {
  const v = src('src/components/SettingsPanel.vue');
  const at = v.indexOf('data-testid="backup-repair"');
  assert.ok(at > 0, '必须有一键修复按钮');
  const guard = v.lastIndexOf('v-if="f.legacyBroken"', at);
  assert.ok(guard > 0 && at - guard < 600, '修复按钮整块必须挂在 f.legacyBroken 下（好包不许出现这个按钮）');
  assert.ok(v.includes('内容完好'), '话术必须如实说明老包内容完好（钉死诚实话术，防日后被改成「包坏了、重打一份今天的」）');
  assert.ok(v.includes('包里的数据一个字节都不动'), '要说清修复到底动了什么');
});

test('T96 SettingsPanel：默认备份目录要如实标明是「未指定前的默认位置」', () => {
  const v = src('src/components/SettingsPanel.vue');
  assert.ok(/v-if="bk\?\.targetDirIsDefault"/.test(v), '用默认目录时必须给一句提示');
  assert.ok(v.includes('备份目录还没指定'), '要如实说这是默认位置，别让人以为是他自己定的');
});

test('T96 api/admin：五个封装齐备且路径正确', () => {
  const a = src('src/api/admin.ts');
  for (const p of ['/api/admin/backup/status', '/api/admin/backup/settings', '/api/admin/backup/run-now', '/api/admin/backup/files', '/api/admin/backup/repair']) {
    assert.ok(a.includes(`'${p}'`), `缺接口封装：${p}`);
  }
  assert.ok(a.includes('impersonate') && a.includes('exitImpersonation'), '既有两个封装一个字不许动');
});

// —— 2026-09-19 用户：自动备份默认关闭；「使用体验」里能删旧备份；唯一备份 ——

test('默认关闭之后：自动备份关着＝灰色「已关闭」，不算超期、不报红；开着的判据一个字不变', () => {
  assert.strictEqual(isOverdue(null, 7, false), false, '关着从没备过也不算超期（那是用户的选择）');
  assert.strictEqual(isOverdue(30, 7, false), false);
  assert.strictEqual(isOverdue(null, 7, true), true, '开着照旧：从没备过一律超期');
  assert.strictEqual(isOverdue(8, 7), true, '不传开关＝开着（老调用方行为不变）');
  assert.strictEqual(badgeClass(null, 7, false), 'bk-badge off');
  assert.strictEqual(badgeClass(40, 7, false), 'bk-badge off');
  assert.strictEqual(badgeClass(8, 7, true), 'bk-badge red');
  assert.strictEqual(lastBackupText(null, false), '自动备份已关闭');
  assert.strictEqual(lastBackupText(3, false), '自动备份已关闭（上次备份：3 天前）', '关着也如实带上上次备份是哪天');
  assert.strictEqual(lastBackupText(0, false), '自动备份已关闭（上次备份：今天）');
  assert.strictEqual(lastBackupText(null, true), '还没有过自动备份');
});

test('备份总占用：个数与字节数如实相加（坏值按 0 算，不把总数算成 NaN）', () => {
  assert.deepStrictEqual(backupTotal([]), { count: 0, bytes: 0 });
  const GB = 1024 * 1024 * 1024;
  const t = backupTotal([{ size: 77 * GB }, { size: 120 * 1024 * 1024 }, { size: Number.NaN }, { size: -5 }]);
  assert.strictEqual(t.count, 4);
  assert.strictEqual(t.bytes, 77 * GB + 120 * 1024 * 1024);
  assert.strictEqual(sizeText(t.bytes), '77.12 GB');
});

test('删除确认：说清删哪个、多大、删了恢复不了；删最新那份数据备份多提醒一句，删完一份不剩就直说', () => {
  const GB = 1024 * 1024 * 1024;
  const old = { name: 'OwlAgent自动备份-20260913-0317-ff49c6c65023.zip', size: 77 * GB, mtimeMs: 1, kind: 'auto' };
  const newest = { name: 'OwlAgent自动备份-20260918-0449-ff49c6c65023.zip', size: 77 * GB, mtimeMs: 5, kind: 'auto' };
  const bundle = { name: 'repo-20260918-ff49c6c65023.bundle', size: 120 * 1024 * 1024, mtimeMs: 9, kind: 'bundle' };
  const all = [newest, old, bundle];
  const t1 = deleteConfirmText(old, all);
  assert.ok(t1.includes(old.name) && t1.includes('77.00 GB') && t1.includes('删除后无法恢复'), t1);
  assert.ok(!t1.includes('最新'), '旧的那份不该说成最新');
  const t2 = deleteConfirmText(newest, all);
  assert.ok(t2.includes('这是最新的一份数据备份'), '删最新那份要多提醒一句');
  assert.ok(!t2.includes('一份数据备份都没有了'), '还剩旧的一份，不能吓人说一份不剩');
  const t3 = deleteConfirmText(newest, [newest, bundle]);
  assert.ok(t3.includes('一份数据备份都没有了'), '删了就一份数据备份都不剩，要直说');
  const t4 = deleteConfirmText(bundle, all);
  assert.ok(t4.includes('删除后无法恢复') && !t4.includes('最新'), '代码快照不算数据备份，不说「最新那份数据备份」');
});
