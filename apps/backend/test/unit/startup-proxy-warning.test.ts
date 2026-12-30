// 启动时「反向代理」那条警示按真实行为写（2026-09-27 云端自检 F-09：旧句说「来源 IP/协议将取自不可信的 X-Forwarded-* 头」，
//   和代码正相反——没声明时这些头一律不认；随包 HTTPS 域名版经 PROXY 协议递真实来源，本就不该出这条）。钉死：
//   ① 公开模式没声明：照旧警示，写明「一律不认」与该设的环境变量；
//   ② 随包 HTTPS 域名版（PROXY 协议）不再出这条；
//   ③ 本机模式照旧一条都没有；拒绝启动的判据一个字不动。
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkStartupPolicy } from '../../src/config/startup-policy.js';

test('公开模式没声明可信反代：警示写明转发头一律不认、该怎么设', () => {
  const r = checkStartupPolicy({ host: '0.0.0.0', publicMode: true, passwordLengths: [12] });
  assert.equal(r.ok, true);
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /X-Forwarded-\* 头当前一律不认/);
  assert.match(r.warnings[0], /OWLAGENT_TRUST_PROXY=1/);
  assert.doesNotMatch(r.warnings[0], /将取自不可信/);
});

test('随包 HTTPS 域名版经 PROXY 协议递来源：不再出这条', () => {
  const r = checkStartupPolicy({ host: '0.0.0.0', publicMode: true, passwordLengths: [12], proxyProtocol: true });
  assert.deepEqual(r.warnings, []);
  assert.equal(r.ok, true);
});

test('本机模式照旧一条都没有；弱口令照旧拒绝启动', () => {
  assert.deepEqual(checkStartupPolicy({ host: '127.0.0.1', publicMode: false }).warnings, []);
  const weak = checkStartupPolicy({ host: '0.0.0.0', publicMode: true, passwordLengths: [5], proxyProtocol: true });
  assert.equal(weak.ok, false);
  assert.equal(weak.refusals.length, 1);
});
