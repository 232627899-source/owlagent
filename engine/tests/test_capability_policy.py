# -*- coding: utf-8 -*-
"""RWR-S03 · 能力与资源边界门禁：逃逸/注入六类全拒（无副作用），合法路径/域名照常，拒绝去敏留痕。"""
import os
import socket
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine import net  # noqa: E402  fake-IP 旗标复位 / 判定同一把尺
from owlagent_engine.tooling import policy  # noqa: E402
from tests.fixtures.path_links import junction, native_symlink  # noqa: E402


def _ai(ip):
    """仿 getaddrinfo 返回：(family, type, proto, canonname, sockaddr)；sockaddr[0] 即 IP。"""
    return [(2, 1, 6, "", (ip, 0))]


def _dns(mapping):
    """按 host 分派的 getaddrinfo 桩：表里有就回对应 IP，没有就抛 gaierror（绝不依赖真实 DNS）。"""
    def _f(host, *a, **kw):
        if host in mapping:
            return _ai(mapping[host])
        raise socket.gaierror("no dns for %s" % host)
    return _f


class TestCapabilityPolicy(unittest.TestCase):
    def setUp(self):
        policy.set_permit(None)
        net._reset_fake_ip_state()

    def tearDown(self):
        policy.set_permit(None)   # 绝不把许可漏给后面的模块（同进程共享 policy._permit）
        net._reset_fake_ip_state()

    def _permit(self, **kw):
        base = {
            "expires_at": 9999999999,
            "fs": {"enabled": True, "roots": [], "actions": ["read"]},
            "net": {"allow_domains": []},
            "procs": {"allowed": []},
        }
        base.update(kw)
        policy.set_permit(base)

    # ── 路径 ──
    def test_expired_chat_lease_needs_confirmation_and_retains_scope(self):
        from owlagent_engine import capability_permit as cp
        import time
        import concurrent.futures
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            permit = {"expires_at": 1, "fs": {"enabled": True, "roots": [folder], "actions": ["read"]},
                      "procs": {"enabled": True, "allowed": ["python"]}}
            req = {"capabilityPermit": permit, "job_id": "original", "fileLease": "round"}
            with mock.patch.object(cp, "_refresh_file_lease", return_value=(time.time() + 1800) * 1000) as renew:
                cp.apply_capability_permit(req)
                with concurrent.futures.ThreadPoolExecutor(max_workers=6) as workers:
                    results = list(workers.map(lambda _: policy.check_path("read", root / "a.txt")[0], range(12)))
                self.assertTrue(all(results))
                renew.assert_called_once_with("original", "round")
                self.assertFalse(policy.check_path("write", root / "a.txt")[0])
                self.assertFalse(policy.check_path("read", root.parent / "b.txt")[0])
                self.assertFalse(policy.check_proc(["python"])[0])
                self.assertEqual(permit["expires_at"], 1)
                cp.apply_capability_permit({"capabilityPermit": permit})
                self.assertFalse(policy.check_path("read", root / "a.txt")[0])

    def test_failed_or_invalid_renewal_cannot_grant_files(self):
        from owlagent_engine import capability_permit as cp
        req = {"capabilityPermit": {"expires_at": 1, "fs": {"enabled": True, "roots": ["."]}},
               "job_id": "original", "fileLease": "key"}
        for answer in (None, -50, "bad", float("inf"), TimeoutError("offline")):
            cp.apply_capability_permit(req)
            with mock.patch.object(cp, "_refresh_file_lease", side_effect=[answer]):
                self.assertFalse(policy.check_path("read", "allowed-in-scope.txt")[0])

    def test_path_escape_and_out_of_root_write(self):
        root = tempfile.mkdtemp(prefix="oa_s03_")
        self.addCleanup(os.rmdir, root)
        self._permit(fs={"enabled": True, "roots": [root], "actions": ["read"]})
        ok, _ = policy.check_path("read", os.path.join(root, "中文 文档.txt"))
        self.assertTrue(ok, "授予根内的中文/空格路径照常可用")
        ok, reason = policy.check_path("read", os.path.join(root, "..", "secrets.txt"))
        self.assertFalse(ok)
        self.assertEqual(reason, "path-escape")
        ok, reason = policy.check_path("write", os.path.join(root, "a.txt"))
        self.assertFalse(ok)
        self.assertEqual(reason, "action-not-granted", "只授了 read，写即越界")
        self._permit(fs={"enabled": True, "roots": [root], "actions": ["read", "write"]})
        ok, reason = policy.check_path("write", "D:/elsewhere/x.txt" if os.name == "nt" else "/tmp/elsewhere/x.txt")
        self.assertFalse(ok)
        self.assertEqual(reason, "out-of-root-write")

    def test_symlink_escape_caught_by_realpath(self):
        temp = tempfile.TemporaryDirectory(prefix="oa_s03r_")
        self.addCleanup(temp.cleanup)
        root, outside = Path(temp.name) / "allowed", Path(temp.name) / "outside"
        root.mkdir()
        outside.mkdir()
        link = root / "link"
        if not native_symlink(self, link, outside):
            junction(self, link, outside)
        self._permit(fs={"enabled": True, "roots": [str(root)], "actions": ["read"]})
        # 先检查没有落盘的文件，再检查真实存在的文件，两者都须以目标目录为准。
        for exists in (False, True):
            if exists:
                (outside / "f.txt").write_text("outside", encoding="utf-8")
                self.assertTrue((link / "f.txt").samefile(outside / "f.txt"))
            with self.subTest(exists=exists):
                ok, reason = policy.check_path("read", str(link / "f.txt"))
                self.assertFalse(ok, "链接解析到根外必须拒")
                self.assertEqual(reason, "path-escape")

    # ── 网络 ──
    def test_domain_grant_strict_suffix_and_private_blocked(self):
        # T92：一律打桩 getaddrinfo，不再依赖真实 DNS（用户机器开着 fake-IP，真 DNS 把所有域名
        # 都回 198.18.0.x，这几条断言此前整片假红）。桩三态：公网 / RFC1918 / fake-IP。
        pub = _dns({"example.com": "93.184.216.34", "api.example.com": "93.184.216.34",
                    "notexample.com": "93.184.216.34", "evil.com": "93.184.216.34",
                    "127.0.0.1": "127.0.0.1"})
        with mock.patch("socket.getaddrinfo", pub):
            self._permit(net={"enabled": True, "allow_domains": ["example.com"]})
            self.assertTrue(policy.check_net("https://example.com/a")[0])
            self.assertTrue(policy.check_net("https://api.example.com/a")[0])
            ok, reason = policy.check_net("https://notexample.com/")
            self.assertFalse(ok)
            self.assertEqual(reason, "domain-not-granted")
            ok, reason = policy.check_net("https://evil.com/?u=http://example.com")
            self.assertFalse(ok)
            # 内网/回环：即便域名误进清单也拦（用字面 IP 直探）
            self._permit(net={"enabled": True, "allow_domains": ["127.0.0.1"]})
            ok, reason = policy.check_net("http://127.0.0.1:8787/api/admin")
            self.assertFalse(ok)
            self.assertEqual(reason, "private-address", "内网地址默认禁（重定向到内网同样在门口拦）")

    def test_fake_ip_mode_grants_domain_but_still_blocks_private(self):
        """T92：fake-IP（VPN 虚拟地址）形态下——授予域 example.com 放行（解析到 198.18 按公网处理）；
        真内网 10.0.0.1 仍报 private-address（只对 198.18 段松口，别的一段都不松）。"""
        fake = _dns({"example.com": "198.18.0.143", "inner.example.com": "10.0.0.1"})
        with mock.patch("socket.getaddrinfo", fake):
            self._permit(net={"enabled": True, "allow_domains": ["example.com"]})
            ok, reason = policy.check_net("https://example.com/a")
            self.assertTrue(ok, "fake-IP 形态下授予域必须放行，否则整台机器抓不了网（铁律 0）")
            ok, reason = policy.check_net("https://inner.example.com/a")
            self.assertFalse(ok)
            self.assertEqual(reason, "private-address", "真内网段在 fake-IP 形态下照旧拒")

    # ── 进程 ──
    def test_string_command_rejected_argv_required_and_injection(self):
        self._permit(procs={"enabled": True, "allowed": ["python.exe", "python"]})
        ok, reason = policy.check_proc("python -c 'rm -rf /'")
        self.assertFalse(ok)
        self.assertEqual(reason, "string-command-rejected", "字符串命令一律拒（参数数组才收）")
        ok, _ = policy.check_proc(["python", "-m", "unittest"])
        self.assertTrue(ok)
        ok, reason = policy.check_proc(["python", "-c", "import os; os.system('x')"])
        self.assertFalse(ok)
        self.assertIn(reason, ("arg-injection-suspected",))
        ok, reason = policy.check_proc(["ffmpeg", "-i", "a.mp4"])
        self.assertFalse(ok)
        self.assertEqual(reason, "subprocess-not-declared", "未声明的子进程拒")

    def test_not_active_means_passthrough_zero_regression(self):
        policy.set_permit(None)
        self.assertTrue(policy.check_path("write", "D:/anywhere/x.txt")[0])
        self.assertTrue(policy.check_net("http://127.0.0.1:1/")[0])
        self.assertTrue(policy.check_proc("anything")[0])

    def test_expired_permit_fail_closed(self):
        self._permit(expires_at=1)
        self.assertFalse(policy.permit_active())
        # BUG-02（黑盒报告·2026-08-18 定案）：过期 + 段**已启用** → fail-closed 拒（不再整层失效直通）；
        # 过期 + 段未启用 → 照旧直通（逐段灰度、零回归不变）。
        self.assertFalse(policy.check_path("read", "x")[0], "过期且 fs 已启用 → 拒")
        self._permit(expires_at=1, fs={"enabled": False})
        self.assertTrue(policy.check_path("read", "x")[0], "过期但 fs 未启用 → 直通（零回归）")

    def test_ms_timestamp_normalized(self):
        """BUG-02 时间单位：后端 Date.now() 毫秒签发——不归一就永不过期。"""
        import time as _t
        self._permit(expires_at=int((_t.time() - 10) * 1000))  # 10 秒前已过期的毫秒票
        self.assertFalse(policy.permit_active(), "毫秒时间戳必须被归一识别为已过期")
        self.assertFalse(policy.check_path("read", "x")[0])

    def test_audit_deminimized_and_every_denial_recorded(self):
        self._permit(
            fs={"enabled": True, "roots": [], "actions": ["read"]},
            net={"enabled": True, "allow_domains": []},
            procs={"enabled": True, "allowed": []},
        )
        policy.check_path("read", "D:/secret/纳税申报表.xlsx")
        with mock.patch("socket.getaddrinfo", _dns({})):   # T92：解析不出来 → 走域名规则（不依赖真实 DNS）
            policy.check_net("https://internal.corp.local/")
        policy.check_proc(["cmd.exe", "/c", "dir"])
        trail = policy.audit_trail()
        self.assertTrue(all("decision" in e for e in trail))
        self.assertTrue(any(e["reason"] == "out-of-root-write" or e["reason"] == "path-escape" for e in trail))
        self.assertTrue(any(e["reason"] == "domain-not-granted" for e in trail))
        self.assertTrue(any(e["reason"] == "subprocess-not-declared" for e in trail))


if __name__ == "__main__":
    unittest.main()
