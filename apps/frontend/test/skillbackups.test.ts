// skillbackups 版本备份区组合式（SkillsPanel 拆出）行为测试：
// 假 API 面 + 真 refs 真跑：恢复成新技能/回滚（原当前版存时间线·技能已删退化为恢复）、按技能过滤版本时间线
// （当前版＝活技能本体绝不在 backups 里·单一事实来源）、版本改名、多选删除、originLabel 人话、versionName 一眼能认。
import { test } from 'node:test';
import assert from 'node:assert';
import { ref } from 'vue';
import { useSkillBackups } from '../src/utils/skillbackups';
import type { Skill, SkillBackup } from '../src/api/skills';

function mkBackup(id: string, skillId: string, name: string, origin?: SkillBackup['origin'], label?: string): SkillBackup {
  return { id, skillId, name, origin, label, backedUpAt: 1724400000000 } as unknown as SkillBackup;
}

function mk(backupsInit: SkillBackup[] = []) {
  const backups = ref<SkillBackup[]>(backupsInit);
  const api = {
    listSkillBackups: async () => ({ backups: backups.value }),
    restoreSkillBackup: async (id: string) => ({ skills: [{ id: 'new-' + id, name: '恢复的技能' }] }),
    rollbackSkillBackup: async (id: string) => ({ skills: [], backups: backups.value, recoveredAsNew: id === 'gone' }),
    removeSkillBackup: async () => ({ backups: [] }),
    setSkillBackupStarred: async () => ({ backups: backups.value }),
    removeSkillBackups: async (ids: string[]) => ({ backups: [], removed: ids.length }),
    renameSkillBackup: async (id: string, label: string) => ({ backups: backups.value.map((b) => (b.id === id ? { ...b, label } : b)) }),
    previewSkillBackupCleanup: async () => ({}),
    cleanupSkillBackups: async () => ({ backups: [], removed: 0, freedApprox: 0 }),
    getSkillRetentionPolicy: async () => ({ policy: { enabled: false, keepN: 20 } }),
    setSkillRetentionPolicy: async (p: { enabled?: boolean; keepN?: number }) => ({ policy: { enabled: !!p.enabled, keepN: p.keepN ?? 20 }, backups: backups.value, removed: 0, freed: 0 }),
    compareSkillVersions: async () => ({}),
  };
  const skills = ref<Skill[]>([{ id: 's1', name: '当前技能' } as Skill]);
  const ioMsg = ref('');
  const error = ref('');
  const ctl = useSkillBackups({ skills, error, busy: ref(false), ioMsg, fmtBytes: (n) => `${n}B` }, api as never);
  return { ctl, skills, backups, ioMsg, error };
}

test('恢复旧版成新技能（不顶当前版）+ 回执人话', async () => {
  const { ctl, skills, ioMsg } = mk([mkBackup('b1', 's1', '旧版话术')]);
  await ctl.doRestore(mkBackup('b1', 's1', '旧版话术'));
  assert.equal(skills.value[0].id, 'new-b1', '恢复成一个新技能');
  assert.ok(ioMsg.value.includes('恢复成一个新技能'), '回执如实说恢复成新技能');
});

test('回滚：目标技能已删退化为「恢复成新技能」·话术如实区分', async () => {
  const { ctl, ioMsg } = mk();
  await ctl.doRollback(mkBackup('gone', 's-gone', '已删技能的版本'));
  assert.ok(ioMsg.value.includes('原技能已不在'), '技能已删如实说（绝不说成回了滚）');
});

test('按技能过滤版本时间线：只看它的历史版 + 当前版锚点（当前版＝活技能本体·绝不在 backups 里）', async () => {
  const b = [mkBackup('b1', 's1', '版本一'), mkBackup('b2', 's2', '别的技能的')];
  const { ctl } = mk(b);
  await ctl.openVersions({ id: 's1', name: '当前技能' } as Skill);
  assert.equal(ctl.visibleBackups.value.length, 1, '过滤后只剩该技能的历史版');
  assert.equal(ctl.currentAnchor.value?.id, 's1', '当前版锚点＝活技能本体');
  assert.equal(ctl.filteredVersionCount.value, 2, '历史版 1 + 当前版 1');
  ctl.clearBkFilter();
  assert.equal(ctl.visibleBackups.value.length, 2, '回跨技能总览');
});

test('版本改名：label 提交后端并清场', async () => {
  const { ctl } = mk([mkBackup('b1', 's1', '版本一')]);
  const b = mkBackup('b1', 's1', '版本一');
  ctl.startRename(b);
  ctl.renameDraft.value = '稳定版';
  await ctl.saveRename(b);
  assert.equal(ctl.renamingBackup.value, null, '改名完收单场');
});

test('originLabel/versionName：来源人话 + 用户改名最权威 + 旧数据兜底', () => {
  const { ctl } = mk();
  assert.equal(ctl.originLabel({ origin: 'import-overwrite' }), '导入覆盖前的版本');
  assert.equal(ctl.originLabel({ origin: 'rollback' }), '回滚前的版本');
  assert.equal(ctl.originLabel({ reason: 'overwrite-import' }), '导入覆盖前的版本', '旧数据机器串兜底成人话');
  assert.equal(ctl.versionName(mkBackup('b1', 's1', '版本一', 'import-overwrite', '稳定版')), '稳定版', '用户改的名最权威');
  assert.equal(ctl.versionName(mkBackup('b2', 's1', '版本二', 'rollback')), '回滚前的版本', '没改名按来源生成可区分名');
});

test('多选删除：勾一批真删并清空勾选（真删不可恢复）', async () => {
  const { ctl, ioMsg } = mk([mkBackup('b1', 's1', '甲'), mkBackup('b2', 's1', '乙')]);
  ctl.toggleSelectBackup('b1');
  ctl.toggleSelectBackup('b2');
  assert.equal(ctl.selectedBackups.value.size, 2);
  await ctl.doRemoveSelected();
  assert.equal(ctl.selectedBackups.value.size, 0, '删完清空勾选');
  assert.ok(ioMsg.value.includes('已删除 2 条'), '回执报真删了几条');
});
