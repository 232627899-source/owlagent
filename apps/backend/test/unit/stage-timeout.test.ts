// verify 每一关的时限（2026-09-15 优化盘点·第一批）：只抓卡死不抓慢——时限都在历次通过耗时的 2 倍以上；
//   超时后收拾整棵进程树（spawnSync 到点只杀得掉直接子进程，孙子进程会留成孤儿把后面几关拖垮）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { stageTimeoutMs, killStageTree } from '../../../../scripts/stage-timeout.mjs';

const MIN = 60_000;

test('每一关的时限：按关名定、比历次通过的最长耗时宽出一倍以上；托管机整体放大；0＝整体关闭', () => {
  const env = {};
  // 历次通过耗时（qa_reports 统计·2026-09-15）：e2e 最长 23 分钟、性能基线 37 分钟、后端全量 16.5 分钟、引擎 15.7 分钟、构建 72 秒
  assert.equal(stageTimeoutMs('e2e 并行门禁（含串行档·含界面对照 4 支）', env), 150 * MIN);
  assert.equal(stageTimeoutMs('性能基线（五项·只许改善）', env), 75 * MIN);
  assert.equal(stageTimeoutMs('后端全量套件 + 覆盖率门禁（同一趟 npm test·带 V8 插桩）', env), 60 * MIN);
  assert.equal(stageTimeoutMs('引擎', env), 60 * MIN);
  assert.equal(stageTimeoutMs('引擎静态检查（致命档）', env), 10 * MIN, '「引擎」按整名匹配，不许把引擎静态检查也算成 60 分钟');
  assert.equal(stageTimeoutMs('构建（前端+后端·e2e 打 dist 必须新鲜）', env), 20 * MIN, '构建的关名里带「前端」也按构建算');
  assert.equal(stageTimeoutMs('前端类型检查', env), 20 * MIN);
  assert.equal(stageTimeoutMs('前端', env), 15 * MIN);
  assert.equal(stageTimeoutMs('源码门禁（T151·grep 级秒跑·项数见脚本自报）', env), 10 * MIN);
  assert.equal(stageTimeoutMs('没见过的新关', env), 60 * MIN, '认不出的关按 60 分钟兜底（没登记也照样有时限、也不设太紧）');
  assert.equal(stageTimeoutMs('e2e 并行门禁', { OWL_VERIFY_TIMEOUT_SCALE: '6' }), 900 * MIN, '托管机整体放大');
  assert.equal(stageTimeoutMs('e2e 并行门禁', { OWL_VERIFY_STAGE_TIMEOUT: '0' }), 0, '0＝不设时限（排障逃生口）');
  assert.equal(stageTimeoutMs('引擎', { OWL_VERIFY_TIMEOUT_SCALE: 'abc' }), 60 * MIN, '放大倍数写坏了按 1 倍算');
});

test(
  '一关超时：经 shell 起的关，spawnSync 到点只杀得掉外壳 cmd.exe，真干活的进程成了孤儿——killStageTree 按「父进程链 + 开跑之后才创建」收干净',
  { skip: process.platform !== 'win32' ? '只在 Windows 上有意义（本产品与远端 CI 都跑在 Windows）' : false, timeout: 90_000 },
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-stage-timeout-'));
    // verify 里 npm / npx 这类关都经 shell 起：直接子进程是 cmd.exe，真干活的 node 由 cmd.exe 拉起。
    //   node 自己直接拉起的子进程会随它一起结束（Windows 上 node 把子进程放进「父进程一退就全灭」的作业对象，实测如此）；
    //   cmd.exe 拉起的不在那里面——外壳一被杀，它就成了孤儿继续跑，这正是要收拾的那一类。
    //   干活的进程把自己的进程号写成文件名（<pid>.pid）报上来。
    const workerCode = "require('fs').writeFileSync(require('path').join(process.argv[1], process.pid + '.pid'), ''); setInterval(() => {}, 1000)";
    const command = `"${process.execPath}" -e "${workerCode}" "${dir}"`;
    const alive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    let worker = 0;
    try {
      const t0 = Date.now();
      const r = spawnSync(command, { shell: true, timeout: 5000, stdio: 'ignore', windowsHide: true });
      const code = r.error && 'code' in r.error ? r.error.code : undefined;
      assert.equal(code, 'ETIMEDOUT', '这一关到点被 spawnSync 结束');
      const pidNames = fs.readdirSync(dir).filter((n) => n.endsWith('.pid'));
      assert.equal(pidNames.length, 1, '干活的进程起来了');
      worker = Number(pidNames[0].slice(0, -'.pid'.length));
      assert.ok(worker > 0);
      assert.equal(alive(worker), true, '前提成立：外壳被杀了，真干活的进程成了孤儿、还活着（这正是要收拾的）');
      const killed = killStageTree(r.pid, t0);
      assert.ok(killed >= 1, `应收拾掉孤儿（实际 ${killed}）`);
      const deadline = Date.now() + 10_000;
      while (alive(worker) && Date.now() < deadline) await new Promise((res) => setTimeout(res, 200));
      assert.equal(alive(worker), false, '孤儿被收拾干净');
    } finally {
      if (worker && alive(worker)) {
        try {
          process.kill(worker);
        } catch {
          /* 已经退了 */
        }
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

test('killStageTree 尽力而为：没有根进程号就什么都不做（不抛）', () => {
  assert.equal(killStageTree(undefined, Date.now()), 0);
  assert.equal(killStageTree(0, Date.now()), 0);
});
