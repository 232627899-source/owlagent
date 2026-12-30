// skillimpexp 技能包导入导出族（SkillsPanel 第四族下沉）行为测试：
// 全量/选择导出（下载话术+退出选择模式）、选择模式勾选/全选/反选（只针对搜索看得见的）、体量预估非零、
// 导入两路（无冲突直导回执翻译 / 有冲突弹裁决·整批与逐条·确认带 resolution·覆盖刷新备份区）、非法包人话报错。
// API 面整面注入假实现（家规：绝不静默回落真网络）；downloadJsonFile 走真 DOM 桩。
import { mock, test } from 'node:test';
import assert from 'node:assert';
import { ref, nextTick, type Ref } from 'vue';
import { useSkillImpExp, type SkillImpExpApi } from '../src/utils/skillimpexp';
import type { Skill, SkillsPackage, SkillImportResult, SkillImportPreview } from '../src/api/skills';

mock.timers.enable({ apis: ['setTimeout'] }); // 下载的临时地址 8 秒后才收回，别让测试跟着等

function mkSkill(name: string, over: Partial<Skill> = {}): Skill {
  return { id: 'id-' + name, name, prompt: '指令' + name, enabled: true, createdAt: 1, updatedAt: 1, ...over } as Skill;
}

function mkPkg(names: string[]): SkillsPackage {
  return { kind: 'owlagent-skills-package', version: 1, exportedAt: 0, count: names.length, items: names.map((n) => ({ name: n, prompt: 'p' })) } as unknown as SkillsPackage;
}

/** DOM 桩：抓 downloadJsonFile 的 a.download；Blob size 给 selectedSize 用。 */
function mkDom() {
  const downloads: string[] = [];
  (globalThis as { document?: unknown }).document = {
    createElement: () => ({ href: '', download: '', click() { downloads.push(this.download); }, remove() {} }),
    body: { appendChild: () => {} },
  };
  (globalThis as { URL?: unknown }).URL = { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} };
  (globalThis as { Blob?: unknown }).Blob = class {
    size: number;
    constructor(parts: unknown[]) { this.size = String(parts[0]).length; }
  };
  return downloads;
}

interface Fx {
  api: SkillImpExpApi;
  calls: string[];
  ctl: ReturnType<typeof useSkillImpExp>;
  // 写 Ref<T> 而不是 ReturnType<typeof ref<T>>：后者取的是「不带初值」那条重载，值类型带上 undefined，
  // 于是每次读 f.skills.value 都要先判空——而夹具里它一定有初值。这不是放宽，是把类型写准。
  skills: Ref<Skill[]>;
  error: Ref<string>;
  ioMsg: Ref<string>;
  backupsLoaded: { n: number };
}

function mkFx(over: Partial<SkillImpExpApi> = {}, list: Skill[] = [mkSkill('甲'), mkSkill('乙'), mkSkill('丙')], q = '') {
  const skills = ref(list);
  const error = ref('');
  const ioMsg = ref('');
  const calls: string[] = [];
  const backupsLoaded = { n: 0 };
  const api: SkillImpExpApi = {
    exportAll: async () => { calls.push('exportAll'); return mkPkg(list.map((s) => s.name)); },
    exportSelected: async (ids) => { calls.push('exportSelected:' + ids.join(',')); return mkPkg(ids); },
    previewImport: async () => ({ items: [], counts: { new: 1, identical: 0, conflict: 0, invalid: 0 }, conflictNames: [] }) as SkillImportPreview,
    runImport: async () => ({ skills: skills.value, imported: 1 }) as unknown as SkillImportResult,
    loadBackups: () => { backupsLoaded.n++; },
    ...over,
  };
  const matchQ = (s: Partial<Skill>) => !q || (s.name || '').includes(q);
  const ctl = useSkillImpExp({ skills, error, ioMsg }, matchQ, api);
  return { api, calls, ctl, skills, error, ioMsg, backupsLoaded } as Fx;
}

function fileEvt(name: string, text: string): Event {
  const file = { name, text: async () => text };
  return { target: { files: [file], value: 'x' } } as unknown as Event;
}

test('全部导出：调 exportAll·触发下载·话术带上个数·ioMsg/error 先清场', async () => {
  mkDom();
  const f = mkFx();
  await f.ctl.doExport();
  assert.deepEqual(f.calls, ['exportAll']);
  assert.equal(f.ioMsg.value, '已导出全部 3 个技能为技能包文件');
  assert.equal(f.error.value, '');
  assert.equal(f.ctl.exporting.value, false, '收尾放闸');
});

test('选择导出：勾选→全选(只选搜索看得见的)→反选→导出所选带 ids·成功退出选择模式', async () => {
  mkDom();
  const f = mkFx({}, [mkSkill('销售话术'), mkSkill('客服'), mkSkill('销售复盘')], '销售');
  f.ctl.enterSelect();
  assert.equal(f.ctl.selectMode.value, true);
  f.ctl.selectAllVisible();
  assert.equal(f.ctl.selectedCount.value, 2, '全选只针对搜索「销售」看得见的两条');
  f.ctl.invertVisible();
  assert.equal(f.ctl.selectedCount.value, 0, '反选只在看得见集合内翻（两条都被翻掉）');
  assert.ok(f.ctl.selectedSize.value >= 0, '体量预估可算');
  f.ctl.invertVisible();
  assert.equal(f.ctl.selectedCount.value, 2, '再反选翻回两条');
  assert.ok(f.ctl.selectedSize.value > 0, '体量预估非零');
  await f.ctl.doExportSelected();
  assert.deepEqual(f.calls, ['exportSelected:id-销售话术,id-销售复盘']);
  assert.equal(f.ioMsg.value, '已导出所选 2 个技能为技能包文件');
  assert.equal(f.ctl.selectMode.value, false, '导出成功自动退出选择模式');
});

test('导入·无冲突直导：preview 空冲突→runImport 无 resolution·回执翻译中文提示', async () => {
  mkDom();
  const f = mkFx({
    runImport: async () => ({ skills: [], result: { added: 2, overwritten: 0, skipped: 0, kept: 0, identicalSkipped: 1, invalid: 1 } }) as unknown as SkillImportResult,
  });
  await f.ctl.onImportPkg(fileEvt('pkg.json', '{"kind":"x"}'));
  assert.equal(f.ctl.pendingImport.value, null, '无冲突不弹裁决');
  assert.equal(f.ioMsg.value, '新增 2 个，1 个完全相同、自动略过，1 个格式不符已跳过');
});

test('导入·有冲突弹裁决：默认全 skip·整批改写·确认带 resolution 与 perName·覆盖回执刷新备份区', async () => {
  mkDom();
  let gotRes: unknown = null;
  const f = mkFx({
    previewImport: async () => ({
      items: [
        { name: 'A', status: 'conflict', existingLen: 10, incomingLen: 20 },
        { name: 'A', status: 'conflict', existingLen: 10, incomingLen: 20 }, // 同名第二条·明细去重
        { name: 'B', status: 'conflict', existingLen: 5, incomingLen: 8 },
      ],
      counts: { new: 0, identical: 0, conflict: 3, invalid: 0 },
      conflictNames: ['A', 'B'],
    }) as SkillImportPreview,
    runImport: async (_pkg, res) => {
      gotRes = res;
      return { skills: [], result: { added: 0, overwritten: 2, skipped: 0, kept: 0, identicalSkipped: 0, invalid: 0 } } as unknown as SkillImportResult;
    },
  });
  await f.ctl.onImportPkg(fileEvt('pkg.json', '{}'));
  assert.ok(f.ctl.pendingImport.value, '有冲突弹裁决');
  assert.equal(f.ctl.resolveDefault.value, 'skip', '默认最稳全跳过');
  assert.equal(f.ctl.conflictDetails.value.length, 2, '冲突明细按名去重');
  assert.deepEqual(f.ctl.conflictDetails.value[0], { name: 'A', existingLen: 10, incomingLen: 20 });
  f.ctl.setAllResolution('overwrite');
  assert.equal(f.ctl.perName['A'], 'overwrite');
  assert.equal(f.ctl.perName['B'], 'overwrite');
  await f.ctl.confirmImport();
  assert.deepEqual(gotRes, { default: 'overwrite', perName: { A: 'overwrite', B: 'overwrite' } }, '裁决如实带给后端');
  assert.equal(f.ioMsg.value, '覆盖 2 个（旧版已备份，可回滚）');
  assert.equal(f.backupsLoaded.n, 1, '有覆盖发生→刷新备份区');
  assert.equal(f.ctl.pendingImport.value, null, '确认后收场');
});

test('导入·非法包给中文人话·取消裁决清场·空回执兜底话术', async () => {
  mkDom();
  const f = mkFx();
  await f.ctl.onImportPkg(fileEvt('bad.json', '{不是JSON'));
  assert.equal(f.error.value, '这个文件不是有效的技能包（JSON 解析失败）');
  // 取消裁决：pendingImport 与 perName 清干净
  const g = mkFx({
    previewImport: async () => ({ items: [], counts: { new: 0, identical: 0, conflict: 1, invalid: 0 }, conflictNames: ['X'] }) as SkillImportPreview,
  });
  await g.ctl.onImportPkg(fileEvt('p.json', '{}'));
  g.ctl.setAllResolution('keep');
  g.ctl.cancelImport();
  assert.equal(g.ctl.pendingImport.value, null);
  assert.equal(Object.keys(g.ctl.perName).length, 0);
  // 空回执兜底
  const h = mkFx({ runImport: async () => ({ skills: [] }) as unknown as SkillImportResult });
  await h.ctl.onImportPkg(fileEvt('p.json', '{}'));
  assert.equal(h.ioMsg.value, '这个技能包里没有可导入的技能');
});

test('applyImportReceipt 直调：旧版回执形（imported/skippedDup/skippedInvalid）也翻译人话·清单换血', () => {
  mkDom();
  const f = mkFx();
  f.ctl.applyImportReceipt({ skills: [mkSkill('新')], imported: 3, skippedDup: 1, skippedInvalid: 2 } as never);
  assert.equal(f.ioMsg.value, '成功导入并安装 3 个技能，1 个完全相同的已存在、跳过，2 个格式不符已跳过');
  assert.equal(f.skills.value.length, 1, '技能清单整体换成回执带来的');
  assert.equal(f.skills.value[0].name, '新');
});
