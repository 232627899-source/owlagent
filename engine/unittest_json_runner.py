"""C26（2026-09-06）· 引擎测试的**机器口径**结果出口。

为什么不继续用正则去认 unittest 的尾行：
    收口前 scripts/run-engine-tests.mjs 是这么数的 ——
        const ran = /Ran (\\d+) tests?/.exec(errText);
        const failed = /FAILED \\(([^)]*)\\)/.exec(errText);   // 只累加 failures / errors
        const passed = Math.max(total - bad, 0);
    于是 `OK (skipped=281)` 这种尾行里的 281 处条件跳过**全被算成通过**，
    提交说明里那句「引擎 N/N」把跳过当成了跑过。而且要认的尾行形态不止两种
    （`OK`、`OK (skipped=N)`、`FAILED (failures=..., skipped=...)`、`NO TESTS RAN`、
    加了 -v 之后的形态…），列举永远漏一种。

所以这里不解析人话，直接从 unittest 自己的 TestResult 对象上取数：
testsRun / failures / errors / skipped / expectedFailures / unexpectedSuccesses
是 unittest 的公开面，官方口径，不随输出格式变。

用法与 `python -m unittest` **完全一致**（参数原样透传给 unittest.main）：
    python -X utf8 unittest_json_runner.py discover -s tests
    python -X utf8 unittest_json_runner.py tests.test_digest
把结果 JSON 落到哪由环境变量 OWL_UNITTEST_JSON 指定；不设就不落盘（此时行为与
`python -m unittest` 一模一样）。

铁律 0：控制台输出一字不减 —— TextTestRunner 照常把点阵、失败详情、尾行写 stderr，
调用方的实时进度、退出码语义全都不变。这个文件只是**多**落一份机器可读的账。
"""

from __future__ import annotations

import json
import os
import sys
import time
import unittest

# 只记录本解释器完成的用例，测试内启动的子进程不继承进度通道。
_PROGRESS = os.environ.pop("OWL_UNITTEST_PROGRESS", "")


def _case_id(test: object) -> str:
    """用例的稳定 id（拿不到就退回 str()，绝不因为取名失败让整趟垮掉）。"""
    try:
        return test.id()  # type: ignore[attr-defined]
    except Exception:
        return str(test)


class _JsonRecordingResult(unittest.TextTestResult):
    """仅在用例结束时报告进度。每秒最多写一个字节，无需解析点阵或普通日志。"""

    _last_report = float("-inf")

    def stopTest(self, test):
        super().stopTest(test)
        if not _PROGRESS:
            return
        now = time.monotonic()
        if now - self._last_report < 1:
            return
        self._last_report = now
        try:
            with open(_PROGRESS, "ab") as signal:
                signal.write(b".")
        except OSError:
            pass  # 进度通道不可用时，由父进程原有超时兜底。


class _JsonRecordingRunner(unittest.TextTestRunner):
    resultclass = _JsonRecordingResult

    def run(self, test):  # noqa: D102 - 覆写父类
        result = super().run(test)
        out_path = os.environ.get("OWL_UNITTEST_JSON")
        if not out_path:
            return result
        payload = {
            "schema": "owlagent.engine.unittest.v1",
            "testsRun": result.testsRun,
            "failures": len(result.failures),
            "errors": len(result.errors),
            # skipped 是 [(test, reason)]：条数与**逐条原因**都留下。
            # 只报一个总数的话，「哪几条新变成 skip」永远查不出来，基线一红就只能靠猜。
            "skipped": len(result.skipped),
            "expectedFailures": len(result.expectedFailures),
            "unexpectedSuccesses": len(result.unexpectedSuccesses),
            "skippedDetail": [
                {"id": _case_id(t), "reason": str(r)} for t, r in result.skipped
            ],
            "wasSuccessful": bool(result.wasSuccessful()),
        }
        try:
            with open(out_path, "w", encoding="utf-8") as fh:
                json.dump(payload, fh, ensure_ascii=False, indent=2)
        except OSError as exc:
            # 落盘失败只提醒、绝不改结论：附带产物出错不许污染主结果
            # （与 scripts/verify.mjs、run-engine-tests.mjs 的落盘同一条纪律）。
            print(f"[unittest-json] 结果落盘失败（不影响测试结论）：{exc}", file=sys.stderr)
        return result


if __name__ == "__main__":
    # module=None ＝ 参数按 `python -m unittest` 的 CLI 解析（discover / 模块名 / -v 全都照旧）。
    unittest.main(module=None, testRunner=_JsonRecordingRunner, argv=sys.argv, exit=True)
