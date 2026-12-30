// RPA 操作审计（2026-08-18）：写口留痕·凭据打码·轮转·只读查询——纯存储层单测（HTTP 写口覆盖见 headless-rpa-archive-audit）。
import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, rmSync, readFileSync, existsSync, renameSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { recordRpaAudit, listRpaAudit, maskSecrets, auditFilePath, AUDIT_MAX_BYTES, templateHeatFromAudit } from '../../src/rpa/audit.js';

test('记一条：时间·操作人·动作·流程名·摘要逐字段落盘（JSONL·一行一条）', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rpa-audit-'));
  try {
    recordRpaAudit(dir, { user: '张三', action: 'create', flow: '日报抓取', summary: '新建流程（3 步）' });
    const line = readFileSync(auditFilePath(dir), 'utf8').trim();
    const j = JSON.parse(line);
    assert.equal(j.user, '张三');
    assert.equal(j.action, 'create');
    assert.equal(j.flow, '日报抓取');
    assert.ok(j.summary.includes('3 步'));
    assert.equal(typeof j.at, 'number');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('凭据打码：已知凭据值在摘要里逐个换成 ***，绝不明文进审计；短值（<4 位）不动', () => {
  assert.equal(maskSecrets('用密码 hunter2 登录', ['hunter2']), '用密码 *** 登录');
  assert.equal(maskSecrets('abc 与 abc', ['abc']), 'abc 与 abc'); // 太短的值不打码（会把摘要打花）
  const dir = mkdtempSync(path.join(tmpdir(), 'rpa-audit-'));
  try {
    recordRpaAudit(dir, { user: '李四', action: 'run', flow: '带密流程', summary: '执行成功（密码=Pa55w0rd!）（2 步）', secrets: ['Pa55w0rd!'] });
    const line = readFileSync(auditFilePath(dir), 'utf8');
    assert.ok(!line.includes('Pa55w0rd!'), '凭据明文绝不落盘');
    assert.ok(line.includes('***'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('只读查询：最新在前·跨轮转两份拼接取尾部·损坏行跳过不连累', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rpa-audit-'));
  try {
    for (let i = 1; i <= 5; i++) recordRpaAudit(dir, { user: `u${i}`, action: 'update', flow: `F${i}`, summary: `第${i}条` });
    const top = listRpaAudit(dir, 3);
    assert.equal(top.length, 3);
    assert.equal(top[0].flow, 'F5', '最新在前');
    assert.equal(top[2].flow, 'F3');
    // 手塞一行损坏 + 一份轮转旧档，查询照常
    renameSync(auditFilePath(dir), auditFilePath(dir) + '.1');
    writeFileSync(auditFilePath(dir), '不是json\n', 'utf8');
    appendFileSync(auditFilePath(dir) + '.1', JSON.stringify({ at: 1, user: 'old', action: 'delete', flow: '旧档', summary: '' }) + '\n', 'utf8');
    const all = listRpaAudit(dir, 30);
    assert.equal(all[0].flow, '旧档', '轮转旧档里最新追加的排最前（新→旧）');
    assert.ok(!all.some((e) => Number.isNaN(e.at)), '损坏行被跳过');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('轮转：超过上限把当前文件转成 .1（旧 .1 让位）·绝不丢新记录', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rpa-audit-'));
  try {
    recordRpaAudit(dir, { user: 'u', action: 'create', flow: 'A', summary: '旧档' }, 1); // maxBytes=1 → 一定触发轮转
    recordRpaAudit(dir, { user: 'u', action: 'update', flow: 'B', summary: '新档' }, 1);
    assert.ok(existsSync(auditFilePath(dir)), '当前文件仍在');
    assert.ok(existsSync(auditFilePath(dir) + '.1'), '旧内容轮转成 .1');
    const all = listRpaAudit(dir, 30);
    assert.ok(all.some((e) => e.summary.includes('新档')), '新记录绝不丢');
    assert.equal(AUDIT_MAX_BYTES, 5 * 1024 * 1024, '默认轮转阈值 5MB');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('写失败绝不抛（审计是附加能力·不能拖垮正常操作）：坏路径静默吞', () => {
  assert.doesNotThrow(() => {
    recordRpaAudit(path.join(tmpdir(), 'rpa-audit-不存在的盘符><', 'x'), { user: 'u', action: 'run', flow: 'X', summary: 's' });
  });
});

// ── 模板热度（2026-08-18）：从审计账真算每个模板被实例化多少次 ──
test('模板热度：只数 instantiate·按次数降序取 TOP·别的动作绝不混进来', () => {
  const entries = [
    { at: 1, user: 'a', action: 'instantiate', flow: '竞品价格采集', summary: '' },
    { at: 2, user: 'a', action: 'instantiate', flow: '竞品价格采集', summary: '' },
    { at: 3, user: 'b', action: 'instantiate', flow: '日报汇总', summary: '' },
    { at: 4, user: 'b', action: 'run', flow: '日报汇总', summary: '' },       // 运行不算模板使用
    { at: 5, user: 'b', action: 'create', flow: '日报汇总', summary: '' },    // 手建也不算
    { at: 6, user: 'b', action: 'instantiate', flow: '', summary: '' },        // 空名跳过
  ];
  const top = templateHeatFromAudit(entries);
  assert.equal(top.length, 2);
  assert.deepEqual(top[0], { name: '竞品价格采集', count: 2 }, '次数多的在前');
  assert.deepEqual(top[1], { name: '日报汇总', count: 1 });
  assert.equal(templateHeatFromAudit([]).length, 0, '没有记录返回空（前端整块不显示·绝不编造）');
  assert.equal(templateHeatFromAudit(entries, 1).length, 1, 'TOP N 截断');
});

test('模板热度：同次数按名字稳定排（结果可复现）·与审计文件全链打通（record→list→heat）', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rpa-audit-'));
  try {
    recordRpaAudit(dir, { user: 'a', action: 'instantiate', flow: '乙模板', summary: '' });
    recordRpaAudit(dir, { user: 'a', action: 'instantiate', flow: '甲模板', summary: '' });
    const top = templateHeatFromAudit(listRpaAudit(dir, 100));
    assert.equal(top.length, 2);
    assert.equal(top[0].count, 1);
    assert.equal(top[1].count, 1);
    assert.equal(top[0].name.localeCompare(top[1].name, 'zh') <= 0, true, '同次数名字稳定排');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
