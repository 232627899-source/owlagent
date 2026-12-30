# -*- coding: utf-8 -*-
"""门禁（用户 2026-07-03「本地大模型按需自动启停」）：videotranscribe.ensure_asr 的全部契约——

背景：本地语音识别(SenseVoice)不再开机常驻（白占内存），改成「涉及任务时自动启动、空闲 30 秒自动关闭」。
引擎侧的开关是环境变量 OWLAGENT_MM_AUTOSTART=1（由 OwlAgent 后端注入、随 {...process.env} 传给引擎子进程）。

钉死的规矩（谁改坏当场红灯）：
  ① ASR 已在跑 → True，绝不重复拉进程；
  ② 没授权（环境变量缺席/非"1"，即独立跑引擎、跑测试）→ False 且**绝不拉进程**——测试确定性、旧行为分毫不变；
  ③ 授权 + 本机地址 + 包在 → 真拉起（隐藏、脱离、丢弃三路 IO），且必须带 ASR_IDLE_EXIT_S（空闲自退的命根），
     端口取自 OWLAGENT_ASR_URL，模型目录指向包内 sense-voice；
  ④ 非本机地址（远程 ASR）→ 绝不拉进程（不归引擎管）；
  ⑤ 拉起失败 → 记冷却，短时间内不再反复空等（防每个请求都白等一轮）；
  ⑥ 三个消费口（transcribe_link / transcribe_file / wechat_materials._default_media_transcriber）都走 ensure_asr，
     而不是只探活的 asr_up——否则「按需启动」形同虚设；
  ⑦ 识别服务全机共用，不许挂在引擎名下：停止引擎会按父子关系收掉整棵进程树，挂着就会把别人正在用的服务一起停掉；
  ⑧ 转写途中服务没了（崩溃、被停掉）→ 重新拉起来、把失败的那一段再转一次，后面各段照常。
①～⑥、⑧ 零网络、零真进程：asr_up 打桩、subprocess.Popen 打桩；⑦ 真起一个小脚本当识别服务，看它的父进程是谁。"""
import json
import os
import signal
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from owlagent_engine import procutil
from owlagent_engine import videotranscribe as vt


PYTHON = "python.exe" if os.name == "nt" else "bin/python3"


def _exited_ok():
    """中间进程的替身：马上退出、退出码 0。"""
    return mock.MagicMock(**{"wait.return_value": 0})


def _make_fake_pkg(root: str) -> None:
    """造一个最小假「本地多模态」包：本系统的语音 Python + engines/asr_gpu_server.py + 一套最小模型文件。"""
    eng = Path(root) / "engines"
    python = eng / "asr-python" / PYTHON
    python.parent.mkdir(parents=True, exist_ok=True)
    python.write_bytes(b"")
    python.chmod(0o755)
    (eng / "asr_gpu_server.py").write_text("# stub", encoding="utf-8")
    model = Path(root) / "models" / "sense-voice"
    model.mkdir(parents=True, exist_ok=True)
    for name in ("tokens.txt", "model.int8.onnx"):
        (model / name).write_text("x", encoding="utf-8")


class TestEnsureAsr(unittest.TestCase):
    def setUp(self):
        vt._ASR_SPAWN_FAILED_AT = 0.0  # 每例清冷却，互不串味

    def test_already_up_returns_true_without_spawn(self):
        """① 在跑 → True，绝不 Popen。"""
        with mock.patch.object(vt, "asr_up", lambda: True), \
             mock.patch("subprocess.Popen") as popen:
            self.assertTrue(vt.ensure_asr())
            popen.assert_not_called()

    def test_no_env_flag_never_spawns(self):
        """② 没授权（独立跑引擎/测试的常态）→ False 且绝不 Popen——旧行为分毫不变。"""
        with mock.patch.dict(os.environ):
            os.environ.pop("OWLAGENT_MM_AUTOSTART", None)
            with mock.patch.object(vt, "asr_up", lambda: False), \
                 mock.patch("subprocess.Popen") as popen:
                self.assertFalse(vt.ensure_asr())
                popen.assert_not_called()

    def test_authorized_spawns_with_idle_exit_and_waits_ready(self):
        """③ 授权+本机+包在 → 真拉起；env 必带 ASR_IDLE_EXIT_S（默认 30）/正确端口/包内模型目录；随后等到就绪 → True。"""
        with tempfile.TemporaryDirectory() as td:
            _make_fake_pkg(td)
            state = {"spawned": False}
            captured = {}

            def fake_popen(args, **kw):
                state["spawned"] = True
                captured["args"] = [str(a) for a in args]
                captured["kw"] = kw
                return _exited_ok()

            with mock.patch.dict(os.environ, {
                "OWLAGENT_MM_AUTOSTART": "1",
                "OWLAGENT_LOCAL_MM_DIR": td,
                "OWLAGENT_ASR_URL": "http://127.0.0.1:38099",
            }):
                os.environ.pop("OWLAGENT_MM_IDLE_EXIT_S", None)  # 验默认 30
                with mock.patch.object(vt, "asr_up", lambda: state["spawned"]), \
                     mock.patch("subprocess.Popen", side_effect=fake_popen):
                    self.assertTrue(vt.ensure_asr())
            self.assertTrue(state["spawned"], "必须真调用了 Popen")
            env = captured["kw"]["env"]
            self.assertEqual(env.get("ASR_GPU_PORT"), "38099", "端口必须取自 OWLAGENT_ASR_URL")
            self.assertEqual(env.get("ASR_IDLE_EXIT_S"), "30", "必须带空闲自退阈值（默认 30 秒）")
            self.assertEqual(env.get("ASR_MODELS_DIR"), ".")
            self.assertEqual(Path(captured["kw"]["cwd"]), Path(td).resolve() / "models" / "sense-voice")
            python, script = captured["args"][-2:]  # 中间进程照着最后这两项去启动真正的服务
            self.assertTrue(python.replace("\\", "/").endswith("asr-python/" + PYTHON))
            self.assertTrue(script.endswith("asr_gpu_server.py"))
            self.assertEqual(captured["args"][0], python, "中间进程用语音组件自己的 Python，不依赖别的解释器")

    def test_idle_exit_override_flows_through(self):
        """③b OWLAGENT_MM_IDLE_EXIT_S 覆盖值要原样传给子进程（后端/测试可调）。"""
        with tempfile.TemporaryDirectory() as td:
            _make_fake_pkg(td)
            state = {"spawned": False}
            captured = {}

            def fake_popen(args, **kw):
                state["spawned"] = True
                captured["kw"] = kw
                return _exited_ok()

            with mock.patch.dict(os.environ, {
                "OWLAGENT_MM_AUTOSTART": "1",
                "OWLAGENT_LOCAL_MM_DIR": td,
                "OWLAGENT_ASR_URL": "http://127.0.0.1:38099",
                "OWLAGENT_MM_IDLE_EXIT_S": "7",
            }), mock.patch.object(vt, "asr_up", lambda: state["spawned"]), \
                 mock.patch("subprocess.Popen", side_effect=fake_popen):
                self.assertTrue(vt.ensure_asr())
            self.assertEqual(captured["kw"]["env"].get("ASR_IDLE_EXIT_S"), "7")

    def test_remote_url_never_spawns(self):
        """④ 远程 ASR 地址 → 绝不拉进程（进程不归引擎管），False。"""
        with mock.patch.dict(os.environ, {
            "OWLAGENT_MM_AUTOSTART": "1",
            "OWLAGENT_ASR_URL": "http://10.0.0.8:38081",
        }), mock.patch.object(vt, "asr_up", lambda: False), \
             mock.patch("subprocess.Popen") as popen:
            self.assertFalse(vt.ensure_asr())
            popen.assert_not_called()

    def test_missing_package_cooldown(self):
        """⑤a 包不在（python.exe/脚本缺失）→ False + 记冷却；第二次调用不再摸文件系统外的任何东西。"""
        with tempfile.TemporaryDirectory() as td:  # 空目录 = 没有 engines
            with mock.patch.dict(os.environ, {
                "OWLAGENT_MM_AUTOSTART": "1",
                "OWLAGENT_LOCAL_MM_DIR": td,
                "OWLAGENT_ASR_URL": "http://127.0.0.1:38099",
            }), mock.patch.object(vt, "asr_up", lambda: False), \
                 mock.patch("subprocess.Popen") as popen:
                self.assertFalse(vt.ensure_asr())
                self.assertGreater(vt._ASR_SPAWN_FAILED_AT, 0.0, "必须记冷却")
                popen.assert_not_called()

    def test_half_installed_model_is_reported_instead_of_started(self):
        """⑤c 模型文件夹在、权重或词表缺：不拉起（拉起来每段都会失败），并说清是模型没装全。"""
        for missing in ("tokens.txt", "model.int8.onnx"):
            with self.subTest(missing=missing), tempfile.TemporaryDirectory() as td:
                _make_fake_pkg(td)
                (Path(td) / "models" / "sense-voice" / missing).write_bytes(b"")
                vt._ASR_SPAWN_FAILED_AT = 0.0
                with mock.patch.dict(os.environ, {
                    "OWLAGENT_MM_AUTOSTART": "1", "OWLAGENT_LOCAL_MM_DIR": td, "OWLAGENT_ASR_URL": "http://127.0.0.1:38099",
                }), mock.patch.object(vt, "asr_up", lambda: False), mock.patch("subprocess.Popen") as popen:
                    self.assertFalse(vt.ensure_asr())
                    popen.assert_not_called()
                    self.assertIn("没有装全", vt.asr_down_text())

    def test_spawn_failure_sets_cooldown_and_no_retry_spam(self):
        """⑤b Popen 抛错 → False + 冷却；冷却期内再调 → 直接 False、绝不再 Popen。"""
        with tempfile.TemporaryDirectory() as td:
            _make_fake_pkg(td)
            with mock.patch.dict(os.environ, {
                "OWLAGENT_MM_AUTOSTART": "1",
                "OWLAGENT_LOCAL_MM_DIR": td,
                "OWLAGENT_ASR_URL": "http://127.0.0.1:38099",
            }), mock.patch.object(vt, "asr_up", lambda: False):
                with mock.patch("subprocess.Popen", side_effect=OSError("boom")) as p1:
                    self.assertFalse(vt.ensure_asr())
                    self.assertEqual(p1.call_count, 1)
                with mock.patch("subprocess.Popen") as p2:  # 冷却期内
                    self.assertFalse(vt.ensure_asr())
                    p2.assert_not_called()

    def test_launcher_failure_is_not_reported_as_started(self):
        """⑤d 中间进程没把服务启动起来（退出码非 0）→ 当场算失败、记冷却，不空等 75 秒。"""
        with tempfile.TemporaryDirectory() as td:
            _make_fake_pkg(td)
            with mock.patch.dict(os.environ, {
                "OWLAGENT_MM_AUTOSTART": "1", "OWLAGENT_LOCAL_MM_DIR": td, "OWLAGENT_ASR_URL": "http://127.0.0.1:38099",
            }), mock.patch.object(vt, "asr_up", lambda: False), \
                 mock.patch("subprocess.Popen", return_value=mock.MagicMock(**{"wait.return_value": 1})):
                t0 = time.time()
                self.assertFalse(vt.ensure_asr())
                self.assertLess(time.time() - t0, 5)
                self.assertGreater(vt._ASR_SPAWN_FAILED_AT, 0.0)

    def test_service_is_not_in_the_engine_process_tree(self):
        """⑦ 真起一次：服务的父进程不是引擎，也不在「停止引擎时要收掉的那棵树」里，并且拿得到工作目录和环境变量。"""
        with tempfile.TemporaryDirectory() as root:
            td = os.path.join(root, "service cwd")
            os.mkdir(td)
            script, out = Path(root) / "svc.py", Path(root) / "who.json"
            script.write_text(
                "import json, os, sys, time\n"
                "me = {'pid': os.getpid(), 'cwd': os.getcwd(), 'port': os.environ.get('ASR_GPU_PORT')}\n"
                "time.sleep(0.5)\n"  # 等中间进程退干净，再看父进程是谁
                "me['ppid'] = os.getppid()\n"
                "open(sys.argv[1] + '.tmp', 'w').write(json.dumps(me)); os.replace(sys.argv[1] + '.tmp', sys.argv[1])\n"
                "time.sleep(20)\n", encoding="utf-8")
            vt._spawn_detached([sys.executable, str(script), str(out)], cwd=td, env={**os.environ, "ASR_GPU_PORT": "38099"})
            deadline = time.time() + 15
            while not out.exists() and time.time() < deadline:
                time.sleep(0.05)
            who = json.loads(out.read_text(encoding="utf-8"))
            try:
                self.assertNotEqual(who["ppid"], os.getpid(), "父进程还是引擎：点停止就会把它一起收掉")
                self.assertEqual(os.path.realpath(who["cwd"]), os.path.realpath(td))
                self.assertEqual(who["port"], "38099")
                if os.name != "nt":
                    self.assertNotIn(who["pid"], procutil._tree_members(os.getpid(), procutil.process_table()))
                    self.assertNotEqual(os.getpgid(who["pid"]), os.getpgrp(), "也不能和引擎在同一个进程组：停止时整组都会收到信号")
            finally:
                os.kill(who["pid"], signal.SIGTERM)
                if os.name == "nt":
                    # Windows 终止进程是异步的。即便桩已经退出，venv 启动器还可能短暂占用工作目录。
                    # 只等待这一个空目录解除占用；其他错误和持续占用仍让测试失败。
                    deadline = time.monotonic() + 5
                    while True:
                        try:
                            os.rmdir(td)
                            break
                        except PermissionError as exc:
                            if exc.winerror != 32 or time.monotonic() >= deadline:
                                raise
                            time.sleep(0.02)

    def test_service_lost_midway_is_restarted_and_the_segment_retried(self):
        """⑧ 第 2 段转到一半服务没了 → 重新拉起来再转这一段；一段都不缺，也不留「转写失败」的标记。"""
        state = {"up": True, "restarts": 0}

        def fake_transcribe(path, *_a, **_k):
            if path == "s2" and not state["restarts"]:
                state["up"] = False
            return "正文" + path if state["up"] else None

        def fake_ensure():
            state["restarts"] += 1
            state["up"] = True
            return True

        with mock.patch.object(vt, "_asr_transcribe", fake_transcribe), mock.patch.object(vt, "ensure_asr", fake_ensure):
            pieces, n_real, n_fail = vt._transcribe_segs(["s1", "s2", "s3"])
        self.assertEqual((pieces, n_real, n_fail), (["正文s1", "正文s2", "正文s3"], 3, 0))
        self.assertEqual(state["restarts"], 1, "只在真失败时才去管服务，转得好好的不去打扰")

    def test_service_cannot_come_back_keeps_the_honest_mark(self):
        """⑧b 服务拉不回来 → 那一段照旧如实留痕，不抛错、不假装转好了。"""
        with mock.patch.object(vt, "_asr_transcribe", lambda *_a, **_k: None), mock.patch.object(vt, "ensure_asr", lambda: False):
            pieces, n_real, n_fail = vt._transcribe_segs(["s1"])
        self.assertEqual((n_real, n_fail), (0, 1))
        self.assertIn("转写失败", pieces[0])

    def test_transcribe_file_routes_through_ensure(self):
        """⑥a transcribe_file 走 ensure_asr（拉不起 → 按「没模型、跳过」诚实返回，绝不抛）。"""
        called = {"n": 0}

        def fake_ensure():
            called["n"] += 1
            return False

        with tempfile.NamedTemporaryFile(suffix=".mp3", delete=False) as f:
            f.write(b"xx")
            p = f.name
        try:
            with mock.patch.object(vt, "ensure_asr", fake_ensure):
                text, reason = vt.transcribe_file(p)
            self.assertIsNone(text)
            self.assertIn("ASR", reason)
            self.assertEqual(called["n"], 1, "必须问过 ensure_asr（按需启动的入口）")
        finally:
            os.unlink(p)

    def test_transcribe_link_routes_through_ensure(self):
        """⑥b transcribe_link 同理：解析出直链后先 ensure_asr，拉不起 → reason=asr_down。"""
        called = {"n": 0}

        def fake_ensure():
            called["n"] += 1
            return False

        with mock.patch.object(vt.videodl, "parse_share", lambda _l: {"url": "https://example.com/v.mp4", "title": "t", "author": "a"}), \
             mock.patch.object(vt, "ensure_asr", fake_ensure):
            r = vt.transcribe_link("https://v.douyin.com/xyz/")
        self.assertFalse(r["ok"])
        self.assertEqual(r["reason"], "asr_down")
        self.assertEqual(called["n"], 1)

    def test_materials_transcriber_routes_through_ensure(self):
        """⑥c 资料整理的音视频转写探测也走 ensure_asr：拉不起 → None（跳过）；拉得起 → 返回转写器。"""
        from chatlog_organizer import wechat_materials as wm
        with mock.patch.object(vt, "ensure_asr", lambda: False):
            self.assertIsNone(wm._default_media_transcriber())
        with mock.patch.object(vt, "ensure_asr", lambda: True):
            self.assertIs(wm._default_media_transcriber(), vt.transcribe_file)


if __name__ == "__main__":
    unittest.main()
