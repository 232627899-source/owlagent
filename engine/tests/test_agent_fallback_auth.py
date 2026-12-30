# -*- coding: utf-8 -*-
"""门禁：回退链遇到「鉴权失效(401/403)」的那条通道时——**跳过它、用回退链里下一个本可用的模型把活干完**，
绝不让"一条通道掉线"把整轮顶成错（用户 2026-06-25 真机踩坑）。

用户那次的真实链路（已从 conversations.json + app 日志逐条核实）：
  · 配了 5 个能用的模型 + 1 条**密钥已失效的 Claude（API Key）通道**。
  · "这个企业的品牌定位 word 文档保存桌面"这类**做文档**的活，因为挂着「品牌定位」技能、技能长提示词被并进
    用户消息，触发了"编程任务"自动识别 → 走**编程链**。编程链把两条海外通道排在最前：首选 gpt 通道(rank0，
    显式指定) → Claude(rank1) → DeepSeek/火山/GLM(rank2)。
  · 首选通道**偶发抖一下**(_Recoverable，没吐正文) → 回退到下一个 = 密钥失效的 Claude → Claude 返
    **HTTP 401**(Anthropic 鉴权错) → 旧逻辑把"非 429 的 HTTPError"当**终止错**直接报出，还笼统说成
    "密钥失效…"却不点名是哪条——于是用户看到自己**明明好好的首选通道**被说失效。

修复后铁律（本门禁钉死）：
  ① 401/403 也可回退——链里后面还有模型就跳过这条、接着试，DeepSeek/火山/GLM 照样把文档做完，用户根本不该见错；
  ② 真要报（已输出过正文 / 已到链尾）时**点名是哪条通道**失效（Claude 通道 ≠ gpt 通道），
     且用纯中文友好句、不带 401/密钥 等字样，让前端原样透出、绝不再套用会误导的泛化密钥话术；
  ③ 单条通道（就它一个）401 → 如实报该通道失效，不静默吞、不假装成功（诚实铁律）。

全程离线：monkeypatch 掉 run_agent 唯一的"跑一个 provider"出口 `_run_one`，按 provider 上的测试标记扮演
「瞬时抖动 / 401 掉线 / 正常出活」，其余 run_agent 回退编排全是真生产码。
"""
import io
import os
import unittest
import urllib.error

from owlagent_engine import agent


def _http(code, body, url="https://api.anthropic.com/v1/messages"):
    """造一个真 urllib.error.HTTPError（run_agent 会对它 .read()/.code，与真线上一致）。"""
    return urllib.error.HTTPError(url, code, "Auth", {}, io.BytesIO(body.encode("utf-8")))


# 一条逼真的 Anthropic 鉴权错正文（形状取自用户真机 errorDetail：{"type":"error","error":{"type":
# "authentication_error",...},"request_id":"req_011Cc…"}——这正是"明明用的是别家却报 Claude 错"的铁证）。
ANTHROPIC_401 = (
    '{"type":"error","error":{"type":"authentication_error",'
    '"message":"Invalid authentication credentials"},"request_id":"req_011CcPDDBMNWNRsaJ3X53hf2"}'
)


# OpenAI「所在国家/地区/区域不被支持」的真实 403 正文（用户本机真踩：本仓只让少数几家海外大模型走代理，
# 代理没连上/线路不对时，OpenAI 直接以 403 + unsupported_country_region_territory 拒答）。根因是**网络/代理**、
# 绝不是密钥失效——必须与鉴权失效分开，否则会把「该查代理／VPN」误导成「去『模型』里重扫密钥」，白折腾还找不到病根。
OPENAI_REGION_403 = (
    '{"error":{"code":"unsupported_country_region_territory",'
    '"message":"Country, region, or territory not supported","param":null,"type":"request_forbidden"}}'
)


def _fake_run_one(provider, system_text, user_messages, system_parts=None):
    """扮演「跑一个 provider」：按 provider['_test'] 决定行为。函数体里有 yield → 它是生成器，
    raise 分支在第一次 next() 时抛出，正好落进 run_agent 对应的 except。"""
    b = provider.get("_test")
    if b == "recoverable":
        raise agent._Recoverable("瞬时失败：response.failed（模型暂时不可用）")
    if b == "capacity":
        # 上游抢不到最新旗舰模型容量时的真实原话——用户真机所见。
        raise agent._Recoverable("Selected model is at capacity. Please try a different model.")
    # http<任意码>：通用分派（原先是 401/403/429/500 四条枚举，每加一个码都要改量具一次）。
    #   常见码保留各自逼真的正文，其余用一句通用错正文——扮演什么码由用例说了算。
    if b and b.startswith("http") and b[4:].isdigit():
        code = int(b[4:])
        body = provider.get("_body") or {
            401: ANTHROPIC_401,
            403: ANTHROPIC_401,
            429: '{"error":{"message":"Rate limit reached","type":"rate_limit_error"}}',
            500: '{"error":{"message":"Internal server error"}}',
        }.get(code, '{"error":{"message":"upstream error %d"}}' % code)
        raise _http(code, body)
    # success：像真流式那样吐一句正文，然后正常结束（run_agent 据此收 done）
    yield {"type": "text", "text": "已生成《品牌定位方案》Word 文档，并已保存到桌面。"}


def _P(ptype, model, test, **extra):
    p = {"type": ptype, "baseURL": "http://stub.invalid", "apiKey": "k", "model": model, "_test": test}
    p.update(extra)
    return p


class TestAgentFallbackAuth(unittest.TestCase):
    def setUp(self):
        # 隔离 app 数据区，避免 build_system_prompt / 工具读到真实环境（与其它门禁同款做法）。
        self._snap = {k: os.environ.get(k) for k in ("OWLAGENT_APP_DATA", "OWLAGENT_FS_ROOT")}
        import tempfile
        self.tmp = tempfile.mkdtemp(prefix="owlagent_fbauth_")
        os.environ["OWLAGENT_APP_DATA"] = os.path.join(self.tmp, "appdata")
        os.environ["OWLAGENT_FS_ROOT"] = self.tmp
        self._orig = agent._run_one
        agent._run_one = _fake_run_one

    def tearDown(self):
        agent._run_one = self._orig
        for k, v in self._snap.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        import shutil
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _run(self, providers):
        return list(agent.run_agent(providers, [{"role": "user", "content": "这个企业的品牌定位word文档保存桌面"}]))

    # ① 用户那条真实链路：首选抖一下 → 密钥失效的 Claude 401 → 不该报错，应跳过两者由 DeepSeek 把活干完。
    def test_dead_claude_in_chain_is_skipped_request_succeeds(self):
        events = self._run([
            _P("openai", "gpt-5.5", "recoverable"),               # 首选 gpt 通道：偶发抖动（rank0）
            _P("anthropic", "claude-opus-4-8", "http401"),        # Claude（API Key）：密钥失效、返 401（rank1）
            _P("openai", "deepseek-v4-pro", "success"),           # DeepSeek：把文档做出来（rank2）
        ])
        types = [e.get("type") for e in events]
        self.assertNotIn("error", types, "链里有可用模型，绝不该把整轮顶成错")
        self.assertEqual(events[-1].get("type"), "done", "应由 DeepSeek 正常出活、以 done 收尾")
        self.assertTrue(
            any(e.get("type") == "text" and "已生成" in (e.get("text") or "") for e in events),
            "应真的把文档正文产出（由回退链里下一个可用模型完成）",
        )
        # 切换 Claude 那条时，状态提示要**点名 Claude 通道**、不能张冠李戴成别家。
        statuses = [e.get("text", "") for e in events if e.get("type") == "status"]
        self.assertTrue(
            any("Claude·claude-opus-4-8" in s and "登录失效" in s for s in statuses),
            f"应有一条状态点名 Claude 通道登录失效并切走，实际状态={statuses}",
        )

    # ② 401 即便是链里**第一个**也照样跳过（不是只在"前面抖过"时才跳）。
    def test_first_provider_401_still_falls_through(self):
        events = self._run([
            _P("anthropic", "claude-opus-4-8", "http401"),
            _P("openai", "deepseek-v4-pro", "success"),
        ])
        types = [e.get("type") for e in events]
        self.assertNotIn("error", types)
        self.assertEqual(events[-1].get("type"), "done")

    # ③ 403 同样按"通道不可用"回退（403 可能是鉴权/封禁，能换就换、绝不卡死）。
    def test_403_also_recoverable(self):
        events = self._run([
            _P("openai", "gpt-5.5", "http403"),
            _P("openai", "deepseek-v4-pro", "success"),
        ])
        self.assertNotIn("error", [e.get("type") for e in events])
        self.assertEqual(events[-1].get("type"), "done")

    # ④ 就这一条掉线的 Claude（没有后备）→ 必须**如实报**，且：点名 Claude 通道、不误伤别家、
    #    不留 401/密钥 等会被前端泛化话术劫持的字样、绝不静默吞或假装成功。
    def test_sole_dead_channel_reports_honestly_and_names_the_channel(self):
        events = self._run([_P("anthropic", "claude-opus-4-8", "http401")])
        self.assertEqual(events[-1].get("type"), "error", "唯一通道掉线必须如实报错，绝不静默/假装")
        err = events[-1].get("error") or ""
        self.assertIn("Claude·claude-opus-4-8", err, "要点名是 Claude 通道失效")
        self.assertNotIn("gpt", err, "绝不把锅甩给好好的别家通道")
        # 纯中文友好句、不带这些会触发前端泛化"密钥/登录失效"话术或被其它分支劫持的字样。
        for bad in ("HTTP 401", "401", "密钥", "unauthorized", "api key"):
            self.assertNotIn(bad, err, f"surfaced 文案不该含「{bad}」（会被前端 friendlyError 误劫持/泄技术原文）")
        self.assertIn("失效", err)

    # ⑤ 全链皆 401（极端）→ 如实报最后一条通道失效，不假装成功。
    def test_all_channels_401_reports_last(self):
        events = self._run([
            _P("openai", "gpt-5.5", "http401", _body=ANTHROPIC_401),
            _P("anthropic", "claude-opus-4-8", "http401"),
        ])
        self.assertEqual(events[-1].get("type"), "error")
        self.assertIn("Claude·claude-opus-4-8", events[-1].get("error") or "")

    # ⑥ 通道点名 helper：按 type 精确归名，绝不张冠李戴。
    def test_channel_label_maps_by_type(self):
        self.assertEqual("Claude·claude-opus-4-8", agent._provider_channel_label(_P("anthropic", "claude-opus-4-8", "x")))
        self.assertEqual("Claude（API Key）", agent._provider_channel_label(_P("anthropic", "", "x")))
        self.assertIn("gpt-5.5", agent._provider_channel_label(_P("openai", "gpt-5.5", "x")))
        self.assertIn("deepseek-v4-pro", agent._provider_channel_label(_P("openai", "deepseek-v4-pro", "x")))

    # ⑦ 「模型满负荷(at capacity)」要**点名真因**：是这个模型被官方限流、非额度问题——别再笼统说"主模型暂时不可用"
    #    让用户以为"明明有额度却用不了"是自己配置坏了（抢不到 gpt-5.5 旗舰容量的真机困惑）。
    def test_capacity_status_names_real_reason_then_switches(self):
        events = self._run([
            _P("openai", "gpt-5.5", "capacity"),             # 旗舰满负荷、被官方限流
            _P("openai", "deepseek-v4-flash", "success"),    # 自动换备用把活干完
        ])
        self.assertNotIn("error", [e.get("type") for e in events], "有备用模型就别把整轮顶成错")
        self.assertEqual(events[-1].get("type"), "done")
        statuses = [e.get("text", "") for e in events if e.get("type") == "status"]
        hit = [s for s in statuses if "限流" in s or "满负荷" in s]
        self.assertTrue(hit, f"切换提示要点名「满负荷/被官方限流」，实际={statuses}")
        self.assertTrue(any("非额度" in s or "不是" in s for s in hit), f"要点明这不是额度问题，实际={hit}")
        # 绝不把生硬英文 'at capacity' 原文甩给用户。
        self.assertFalse(any("at capacity" in s.lower() for s in statuses), "别把英文原文甩给用户")

    # ⑧ 就这一个满负荷模型（没有备用）→ 如实报，纯中文友好句、点名满负荷/非用量问题，绝不甩英文原文。
    #    **且这条 error 要原样透给用户**：故话术里绝不能出现「限流/额度」——那是 friendlyError 的触发词，含了会被
    #    前端「翻人话」误劫持成「被限流或额度不足、过会儿再试」，正好把「满负荷·不是额度问题」说反（本轮 #445 根治）。
    def test_sole_capacity_reports_friendly_chinese(self):
        events = self._run([_P("openai", "gpt-5.5", "capacity")])
        self.assertEqual(events[-1].get("type"), "error")
        err = events[-1].get("error") or ""
        self.assertIn("满负荷", err)  # 点名是「满负荷」（'满负荷' 不是 friendlyError 触发词、可原样透出）
        self.assertIn("不是", err)    # “并不是你的用量或套餐的问题”
        # 中文触发词（会被 friendlyError 劫持）+ 英文原文（技术噪音）都不许出现。
        for bad in ("限流", "额度", "网络", "密钥", "at capacity", "try a different model", "Selected model"):
            self.assertNotIn(bad, err, f"surfaced 文案不该含「{bad}」（中文触发词会被 friendlyError 误劫持、英文原文是技术噪音）")

    # ⑨ 满负荷分类器：上游各种"模型忙/满负荷/过载"原话都判 True；普通网络抖动/其它失败判 False。
    def test_is_at_capacity_classifier(self):
        for s in ("Selected model is at capacity. Please try a different model.",
                  "Our servers are currently overloaded.", "the model is busy right now"):
            self.assertTrue(agent._is_at_capacity(s), s)
        for s in ("瞬时失败：response.failed（模型暂时不可用）", "读取模型响应时连接中断：timed out",
                  "connection reset by peer", ""):
            self.assertFalse(agent._is_at_capacity(s), s)

    # ⑩ 地区受限分类器：明确的「国家/地区/区域不支持」措辞都判 True；真·鉴权失效(401 authentication_error)
    #    与普通抖动判 False——绝不拿裸 'region' 之类弱信号误伤真密钥失效。
    def test_is_region_block_classifier(self):
        for s in (OPENAI_REGION_403,
                  '403 Forbidden: unsupported_country_region_territory',
                  'Country, region, or territory not supported',
                  'This model is not available in your country.',
                  'region not supported'):
            self.assertTrue(agent._is_region_block(s), s)
        for s in (ANTHROPIC_401, 'Invalid authentication credentials', 'invalid api key',
                  'Selected model is at capacity.', 'timed out', ''):
            self.assertFalse(agent._is_region_block(s), s)

    # ⑪ 地区受限(403)必须当「网络/地区问题」**可回退**：跳过这条、由回退链里下一个（国产模型直连）把活干完，
    #    绝不把它误当「密钥失效」卡死；切换状态要说「地域/受限」，绝不冒出「登录失效」误导用户去重扫密钥。
    def test_region_block_falls_through_as_network_not_auth(self):
        events = self._run([
            _P("openai", "gpt-5.5", "http403", _body=OPENAI_REGION_403),            # 代理没连上→OpenAI 403 地区不支持
            _P("openai", "deepseek-v4-pro", "success"),                              # 国产模型直连把文档做完
        ])
        types = [e.get("type") for e in events]
        self.assertNotIn("error", types, "地区受限有备用（国产直连）就别把整轮顶成错")
        self.assertEqual(events[-1].get("type"), "done", "应由国产模型正常出活、以 done 收尾")
        statuses = [e.get("text", "") for e in events if e.get("type") == "status"]
        hit = [s for s in statuses if "地域" in s or "受限" in s]
        self.assertTrue(hit, f"切换提示要点名「地域/受限」，实际={statuses}")
        self.assertFalse(any("登录失效" in s for s in statuses), f"绝不说成「登录失效」误导去重扫密钥，实际={statuses}")

    # ⑫ 就这一条 403 地区受限（没有后备）→ 必须**如实报**，且说清是「地域/代理」问题、**不是**账号密钥，
    #    并把话术里的 friendlyError 触发词（网络/密钥/地区/区域/401/403）全避开，让前端原样透出、绝不被泛化分支劫持。
    def test_sole_region_block_reports_network_reason_not_key(self):
        events = self._run([_P("openai", "gpt-5.5", "http403", _body=OPENAI_REGION_403)])
        self.assertEqual(events[-1].get("type"), "error", "唯一通道地区受限必须如实报，绝不静默/假装")
        err = events[-1].get("error") or ""
        self.assertIn("地域", err, "要说清是「地域」访问受限")
        self.assertIn("不是", err)  # “并不是账号本身的问题”——点明非密钥
        self.assertIn("gpt-5.5", err, "点名是哪条通道所在地域受限")
        # 避开 friendlyError 触发词 & 不甩英文原文，保证前端原样透出、不被「密钥/地区」等分支劫持。
        for bad in ("网络", "密钥", "地区", "区域", "HTTP 403", "403", "unsupported_country", "request_forbidden"):
            self.assertNotIn(bad, err, f"surfaced 文案不该含「{bad}」（会被 friendlyError 误劫持/泄技术原文）")


class TestErrorTransientClassification(unittest.TestCase):
    """门禁（用户 2026-08-12「API 不稳定任务就失败」）：run_agent 终局 error 事件必须带 transient 分类——
    无人值守路径（定时任务/外部通道）据此决定**整轮自动重跑**（网络断/超时/5xx/限流/满负荷＝瞬时，过会儿多半能成）
    还是**一次即收尾**（鉴权失效/地区受限＝重跑无意义）。标错了后果双向都坏：
      · 瞬时标成非瞬时 → API 抖几分钟任务就被判死（本门禁要根治的痛点）；
      · 非瞬时标成瞬时 → 密钥失效还空烧 3 轮（45s+90s 白等、多记两条失败日志）。
    离线、确定：monkeypatch _run_one 扮演各类失败，断言收尾 error 的 transient 字段。"""

    def setUp(self):
        self._snap = {k: os.environ.get(k) for k in ("OWLAGENT_APP_DATA", "OWLAGENT_FS_ROOT")}
        import tempfile
        self.tmp = tempfile.mkdtemp(prefix="owlagent_transient_")
        os.environ["OWLAGENT_APP_DATA"] = os.path.join(self.tmp, "appdata")
        os.environ["OWLAGENT_FS_ROOT"] = self.tmp
        self._orig = agent._run_one
        agent._run_one = _fake_run_one

    def tearDown(self):
        agent._run_one = self._orig
        for k, v in self._snap.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        import shutil
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _run(self, providers):
        return list(agent.run_agent(providers, [{"role": "user", "content": "查一下今天的新闻"}]))

    # ① 瞬时类：网络抖动/满负荷/限流/5xx → transient=True（可整轮重跑）
    def test_transient_failures_flagged_true(self):
        cases = [
            ([_P("openai", "deepseek-v4-pro", "recoverable")], "网络抖动(_Recoverable)"),
            ([_P("openai", "gpt-5.5", "capacity")], "模型满负荷"),
            ([_P("openai", "deepseek-v4-pro", "http429")], "429 限流"),
            ([_P("openai", "deepseek-v4-pro", "http500")], "500 服务端抖动"),
            ([_P("openai", "deepseek-v4-pro", "http520")], "520 边缘网关抖动"),
            ([_P("openai", "deepseek-v4-pro", "http599")], "599 代理侧连接超时"),
        ]
        for providers, label in cases:
            with self.subTest(case=label):
                events = self._run(providers)
                self.assertEqual(events[-1].get("type"), "error", f"{label}：唯一模型失败应报错收尾")
                self.assertIs(events[-1].get("transient"), True,
                              f"{label}：瞬时类失败必须标 transient=True，无人值守路径才能自动重跑")

    # ② 非瞬时类：鉴权失效/地区受限 → transient=False（重跑无意义，绝不空烧）
    def test_terminal_failures_flagged_false(self):
        cases = [
            ([_P("anthropic", "claude-opus-4-8", "http401")], "401 鉴权失效"),
            ([_P("openai", "gpt-5.5", "http403", _body=OPENAI_REGION_403)], "403 地区受限"),
            # ★501/505/510 的语义是「我永远不做这件事」——整轮重跑一样撞，绝不能标瞬时。
            #   这一条同时是「HTTP 分支确实走了统一判据 agentretry.is_transient_http」的**行为证据**：
            #   谁把这一行退回成 `e.code >= 500`，501 就会被判成瞬时，这条当场红
            #   （此前这件事只有后端一条读源码的文本匹配在钉，量的是写法不是行为）。
            ([_P("openai", "deepseek-v4-pro", "http501")], "501 对方不实现这个方法"),
            ([_P("openai", "deepseek-v4-pro", "http505")], "505 HTTP 版本不支持"),
        ]
        for providers, label in cases:
            with self.subTest(case=label):
                events = self._run(providers)
                self.assertEqual(events[-1].get("type"), "error", f"{label}：唯一模型失败应报错收尾")
                self.assertIs(events[-1].get("transient"), False,
                              f"{label}：重跑无意义的失败必须标 transient=False，绝不让无人值守路径空烧")

    # ③ 回退链尽头：最后一个失败是瞬时类 → 链尾 error 也 transient=True（全程没有可用模型时才报）
    def test_chain_tail_error_carries_last_failure_transient(self):
        events = self._run([
            _P("openai", "deepseek-v4-pro", "recoverable"),
            _P("openai", "glm-5-pro", "http429"),
        ])
        self.assertEqual(events[-1].get("type"), "error")
        self.assertIs(events[-1].get("transient"), True, "链尾最后一个失败是限流（瞬时）→ 链尾 error 也该可重跑")

        events2 = self._run([
            _P("openai", "deepseek-v4-pro", "recoverable"),
            _P("anthropic", "claude-opus-4-8", "http401"),
        ])
        self.assertEqual(events2[-1].get("type"), "error")
        self.assertIs(events2[-1].get("transient"), False, "链尾最后一个失败是鉴权失效（非瞬时）→ 链尾 error 不该重跑")

    # ④ 成功路径绝不受影响：正常出活没有 transient 字段、以 done 收尾（零回归）
    def test_success_path_untouched(self):
        events = self._run([_P("openai", "deepseek-v4-pro", "success")])
        self.assertEqual(events[-1].get("type"), "done")
        self.assertFalse(any("transient" in e for e in events if e.get("type") != "error"),
                         "非 error 事件绝不多出 transient 字段")


if __name__ == "__main__":
    unittest.main()
