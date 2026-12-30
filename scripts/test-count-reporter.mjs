#!/usr/bin/env node
/**
 * T92 · node 测试运行器的「计数旁路」reporter：把这一趟真跑出来的通过数/总数落一份 json，
 * 供 verify 报告与提交说明三段对账用。
 *
 * 为什么要它：三支运行器都是 stdio:'inherit'（跑十几分钟的全量套件时进度实时可见），
 * 改成 pipe 去抓 stdout 里的「pass N」就等于把实时进度砍掉——那是弱化既有能力。
 * node 的测试运行器支持**多个 reporter 配对**，于是 spec 照旧进 stdout（一个字不少），
 * 这一支把数字写进文件，仅在测试文件的子进程异常退出时补一行退出信息。
 *
 * 事实与前提（都实测过，别当成推论）：
 *   · tsx 会把 --test-reporter / --test-reporter-destination 透传给 node；
 *   · node 内置 reporter 名里**没有** json（`--test-reporter=json` 会报 Cannot find package 'json'），
 *     所以这里自带一支；
 *   · 一趟跑里每个测试文件各发一次 test:summary，最后再发一次不带 file 字段的**总**summary，
 *     计数取的就是那一次。若没等到总 summary（进程被杀等），退回把各文件的 summary 加起来，
 *     并在 json 里标 `partial: true`。
 *
 * `partial` 的两个消费者（2026-09-07 补上——在那之前它只有生产者没有消费者，等于没写）：
 *   · scripts/verify.mjs 落报告时打「（残缺·未跑完）」；
 *   · scripts/git-hooks/commit-msg.mjs 对账时不拿 partial 的那一面当完整结果比，并如实说一句。
 *
 * **pass 的口径**：这里是「跳过不算通过」（pass＝counts.passed）。
 * 引擎那支（scripts/run-engine-tests.mjs）不一样，它是「跳过算进通过」（pass＝testsRun−失败−错误）。
 * 两个数进的是同一个 `counts.<面>.pass` 字段、被同一段代码拿去跟手写 N/N 比，所以两边都落一个
 * `passCountsSkipped` 说明自己是哪一种，钩子按两种读法都对一遍——不这么做，只要后端有一条条件跳过，
 * 诚实的机器数就永远写不出 N/N，天天往 logs/commit-counts-mismatch.log 灌噪音。
 *
 * 面的判定：OWL_COUNTS_FACE > 当前工作目录名（apps/backend → backend）> 'unknown'。
 * 落盘路径：OWL_COUNTS_OUT（整条路径，供单测注入）> <仓库根>/qa_reports/_counts-<面>.json
 *   （qa_reports/_* 已在 .gitignore 里，天然不入库）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function outPath() {
  const explicit = String(process.env.OWL_COUNTS_OUT || '').trim();
  if (explicit) return path.resolve(explicit);
  const envFace = String(process.env.OWL_COUNTS_FACE || '').trim();
  const cwdFace = path.basename(process.cwd());
  const face = envFace || (['backend', 'frontend', 'engine'].includes(cwdFace) ? cwdFace : 'unknown');
  return path.join(root, 'qa_reports', `_counts-${face}.json`);
}

export default async function* countReporter(source) {
  let root0 = null;                                        // 不带 file 的总 summary
  const acc = { tests: 0, passed: 0, failed: 0, skipped: 0, todo: 0, cancelled: 0 };
  for await (const ev of source) {
    // spec 对文件级异常退出只打印 'test failed'。只补进程结果，不输出工作目录或错误对象。
    if (ev.type === 'test:fail') {
      const data = ev.data;
      const error = data?.details?.error;
      if (data?.nesting === 0 && data.line === 1 && data.column === 1 && typeof data.file === 'string'
          && error?.code === 'ERR_TEST_FAILURE' && error.failureType === 'testCodeFailure') {
        const exitCode = Number.isInteger(error.exitCode) ? error.exitCode : null;
        const signal = typeof error.signal === 'string' && /^SIG[A-Z0-9]+$/.test(error.signal) ? error.signal : null;
        if (exitCode || signal) {
          const file = path.win32.basename(data.file); // 同时识别正斜杠和反斜杠
          yield `[test:process] ${JSON.stringify({ file, exitCode, signal })}\n`;
        }
      }
      continue;
    }
    if (ev.type !== 'test:summary') continue;
    const c = (ev.data && ev.data.counts) || {};
    if (ev.data && ev.data.file) {
      for (const k of Object.keys(acc)) acc[k] += Number(c[k] || 0);
    } else {
      root0 = c;
    }
  }
  const c = root0 || acc;
  const payload = {
    generatedAt: new Date().toISOString(),
    // pass/total 就是这一趟的原始数字：pass＝真正跑过且通过的条数，total＝发现的条数。
    // 跳过的用例算进 total 不算进 pass，所以 pass 比 total 少一条时先看 skipped，别急着当成失败。
    pass: Number(c.passed || 0),
    total: Number(c.tests || 0),
    failed: Number(c.failed || 0),
    skipped: Number(c.skipped || 0),
    todo: Number(c.todo || 0),
    cancelled: Number(c.cancelled || 0),
    passCountsSkipped: false, // 见文件头：这里跳过不算通过；引擎那支是 true，对账两种读法都认
    ...(root0 ? {} : { partial: true }),
  };
  try {
    const file = outPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  } catch {
    /* 写不成计数文件绝不影响测试结论——它是附带产物，不是判据 */
  }
}
