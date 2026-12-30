# -*- coding: utf-8 -*-
"""门禁：篇18 §6「内置浏览器·只看不替你发布/支付」从"约定"焊成"硬规则"（#301）。

为什么非钉不可：内置浏览器的契约一直写着「只读取/取数，不替用户发布/支付（留给真人在右侧面板做）」，
但"点击 / 输入"此前没有任何裁断——模型若被页面里埋的注入话术诱导去点「确认支付」「发布」，或在
**无人值守会话**里替用户提交，全拦不住。这张门禁把那条契约钉成可裁断的规则，并与"操作电脑 / 终端跑命令"
共用同一条在场口径（csafety.resolve_attendance）、同一条打字内容红线（csafety.check_text_to_type），
证明三条危险能力线口径一致、规则只一处。

两类断言互为镜像、缺一不可：
 A. **导航永远赢**——翻页 / 加载更多 / 展开 / 搜索 / 查看列表这类点击与输入**必须照常放行**，绝不能因为
    "更严"就把全自动抓客户线索 / 抓评论的活儿搞瘫（误拦＝砸用户活儿，是这条线最该防的事故）。
 B. **替用户发布 / 支付 / 社交表态 / 授权 / 删除**这类：无人值守直接拒（§7.2）、有人在场也只留给右侧人工面板；
    要输入的内容命中密钥 / 卡号 / 助记词也绝不代输。

纯函数那半直接打 csafety.classify_browser_action（零副作用、零网络）；接线那半打 tools._browser_consequence_guard
与 tools.tool_browser——拒绝分支在**碰网络之前**就短路返回，故无需真起后端、零子进程零副作用。
每例存/还原 _ATTENDED 与 OWLAGENT_INTERNAL_TOKEN，绝不把会话状态 / 环境变量串给别的用例。"""
import http.server
import json
import os
import socket
import threading
import unittest

from owlagent_engine import csafety, tools


def _start_fake_text_server(text_value):
    """起一个**极小的本机假后端**，只应答 GET /api/browser/text，返回 {"ok":true,"text":<给定值>}，并计数被打了几次。
    专供 #491「read 读到空就重试」这条路真验：无法在不碰网络的前提下验「读了几次」，故此起个 127.0.0.1 上的临时端口
    真应答（每例用完即 shutdown、绝不残留、绝不打到真后端）。返回 (server, port, state)——state['hits'] 记命中次数。"""
    state = {"hits": 0}

    class _H(http.server.BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            if self.path.startswith("/api/browser/text"):
                state["hits"] += 1
                body = json.dumps({"ok": True, "text": text_value}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            else:
                self.send_response(404)
                self.end_headers()

        def log_message(self, *a):  # 静音：别把 HTTP 访问日志刷进测试输出
            pass

    srv = http.server.HTTPServer(("127.0.0.1", 0), _H)  # 端口 0＝内核自动挑一个空闲端口
    port = srv.server_address[1]
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, port, state


def _start_fake_clicktext_server(status=502):
    """起一个**极小的本机假后端**，只应答 POST /api/browser/clicktext——返回给定的错误状态码（默认 502，模拟"按文字点点不动"），
    并计数被打了几次。专供 #493「点不动时的兜底话术要指向 action=links」这条路真验：点击失败分支只在后端 /clicktext 报错时才走到，
    无法在不碰网络的前提下触发，故起个 127.0.0.1 上的临时端口真应答错误（每例用完即 shutdown、绝不残留、绝不打到真后端）。"""
    state = {"hits": 0}

    class _H(http.server.BaseHTTPRequestHandler):
        def do_POST(self):  # noqa: N802
            if self.path.startswith("/api/browser/clicktext"):
                state["hits"] += 1
                try:  # 先收完请求体再答，免客户端见断管
                    self.rfile.read(int(self.headers.get("Content-Length", 0) or 0))
                except Exception:
                    pass
                body = json.dumps({"error": "点不动"}).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            else:
                self.send_response(404)
                self.end_headers()

        def log_message(self, *a):  # 静音：别把 HTTP 访问日志刷进测试输出
            pass

    srv = http.server.HTTPServer(("127.0.0.1", 0), _H)
    port = srv.server_address[1]
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, port, state


def _start_fake_nav_status_server(status_url, status_title=""):
    """起一个**极小的本机假后端**：POST /api/browser/nav 恒应答成功，GET /api/browser/status 回 {up:true,url:<给定>,title:<给定>}。
    专供 #494「后退 / 前进落到浏览器空白起始页（about:blank）时话术要诚实」真验：无法在不碰网络的前提下让真浏览器退到
    about:blank，故起个 127.0.0.1 上的临时端口按剧本应答（每例用完即 shutdown、绝不残留、绝不打到真后端）。"""

    class _H(http.server.BaseHTTPRequestHandler):
        def _json(self, obj):
            body = json.dumps(obj).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):  # noqa: N802
            if self.path.startswith("/api/browser/nav"):
                try:
                    self.rfile.read(int(self.headers.get("Content-Length", 0) or 0))
                except Exception:
                    pass
                self._json({"ok": True})
            else:
                self.send_response(404)
                self.end_headers()

        def do_GET(self):  # noqa: N802
            if self.path.startswith("/api/browser/status"):
                self._json({"up": True, "url": status_url, "title": status_title})
            else:
                self.send_response(404)
                self.end_headers()

        def log_message(self, *a):  # 静音
            pass

    srv = http.server.HTTPServer(("127.0.0.1", 0), _H)
    port = srv.server_address[1]
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, port


def _start_fake_scroll_server():
    """起一个**极小的本机假后端**，**精确**只应答 POST /api/browser/scroll（严格全等匹配，模拟 Express 严格路由）——命中就记下
    收到的**确切路径**与 dy、回 {ok:true}；路径差一个字符（哪怕把 /scroll 的斜杠写错、真机上 URL 拼歪一个字符）就回 404。
    专供 #495 给标准 scroll 动作补回归门禁：滚动是懒加载 / 无限流页抓取的命脉，可它的**后端接线（打到哪个路径、dy 传没传对）**
    此前一直没有门禁——路径字符串这种东西最经不起手滑（一旦拼歪就是静默 404、AI 每次滚动都失败还很难查）。故起个 127.0.0.1 上的
    临时端口按精确路径应答，把"scroll 真打到 /scroll、dy 原样传、回成功话术"这条不变量钉死（用完即关、绝不残留、绝不打真后端）。
    返回 (server, port, state)——state['path'] 记收到的确切路径、state['dy'] 记传来的像素、state['hits'] 记精确命中次数。"""
    state = {"path": None, "dy": None, "hits": 0}

    class _H(http.server.BaseHTTPRequestHandler):
        def do_POST(self):  # noqa: N802
            state["path"] = self.path  # 记确切路径——反斜杠拼错会在这里现原形（/api/browser\scroll）
            raw = b""
            try:
                raw = self.rfile.read(int(self.headers.get("Content-Length", 0) or 0))
            except Exception:
                pass
            if self.path == "/api/browser/scroll":  # 精确全等（Express 严格路由同款）：差一字符即不算命中
                state["hits"] += 1
                try:
                    state["dy"] = json.loads(raw.decode("utf-8") or "{}").get("dy")
                except Exception:
                    pass
                body = json.dumps({"ok": True}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            else:
                self.send_response(404)
                self.end_headers()

        def log_message(self, *a):  # 静音
            pass

    srv = http.server.HTTPServer(("127.0.0.1", 0), _H)
    port = srv.server_address[1]
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, port, state


def _start_fake_type_server(status=502):
    """起一个**极小的本机假后端**，只应答 POST /api/browser/type——返回给定的错误状态码（默认 502，模拟"往输入框打字没定位到框"），
    并计数被打了几次。专供 #509「打字失败时的兜底话术要指向 action=fields（而非旧的『先 click 点中输入框』——clickText 根本点不中纯文本框）」
    这条路真验：打字失败分支只在后端 /type 报错时才走到，无法在不碰网络的前提下触发，故起个 127.0.0.1 上的临时端口真应答错误
    （每例用完即 shutdown、绝不残留、绝不打到真后端）。"""
    state = {"hits": 0}

    class _H(http.server.BaseHTTPRequestHandler):
        def do_POST(self):  # noqa: N802
            if self.path.startswith("/api/browser/type"):
                state["hits"] += 1
                try:  # 先收完请求体再答，免客户端见断管
                    self.rfile.read(int(self.headers.get("Content-Length", 0) or 0))
                except Exception:
                    pass
                body = json.dumps({"error": "没定位到框"}).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            else:
                self.send_response(404)
                self.end_headers()

        def log_message(self, *a):  # 静音：别把 HTTP 访问日志刷进测试输出
            pass

    srv = http.server.HTTPServer(("127.0.0.1", 0), _H)
    port = srv.server_address[1]
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, port, state


def _start_fake_choose_server(status=404):
    """起一个**极小的本机假后端**，只应答 POST /api/browser/choose——返回给定的错误状态码（默认 404，模拟"没找到那个下拉框选项"），
    并计数被打了几次。专供 #511「选下拉框选项没选中时的兜底话术要指向 action=selects」这条路真验：选项失败分支只在后端 /choose 报错时才走到，
    无法在不碰网络的前提下触发，故起个 127.0.0.1 上的临时端口真应答错误（每例用完即 shutdown、绝不残留、绝不打到真后端）。"""
    state = {"hits": 0}

    class _H(http.server.BaseHTTPRequestHandler):
        def do_POST(self):  # noqa: N802
            if self.path.startswith("/api/browser/choose"):
                state["hits"] += 1
                try:  # 先收完请求体再答，免客户端见断管
                    self.rfile.read(int(self.headers.get("Content-Length", 0) or 0))
                except Exception:
                    pass
                body = json.dumps({"error": "没找到可选项"}).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            else:
                self.send_response(404)
                self.end_headers()

        def log_message(self, *a):  # 静音：别把 HTTP 访问日志刷进测试输出
            pass

    srv = http.server.HTTPServer(("127.0.0.1", 0), _H)
    port = srv.server_address[1]
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, port, state


class TestBrowserActionConsequence(unittest.TestCase):
    """纯函数 csafety.classify_browser_action：判一次浏览器动作是 benign 还是 consequential。"""

    def _c(self, action, **kw):
        return csafety.classify_browser_action(action, **kw)

    # 非"点击/输入"的动作（开网页/读/滚动/取数…）一律 benign——纵使带了"支付"字样也不升级。
    def test_nonaction_always_benign(self):
        for a in ("open", "read", "scroll", "collect", "eval", "links", "fields", "status"):
            self.assertEqual(self._c(a, text="确认支付"), "benign", a)

    # A 镜像：翻页 / 加载更多 / 展开 / 搜索 / 看列表——全自动抓取赖以为生，必须 benign。
    def test_navigation_clicks_are_benign(self):
        for t in ["加载更多", "下一页", "上一页", "展开更多回复", "查看更多评论", "全部评论",
                  "收起", "刷新", "翻页", "搜索", "Next page", "Load more", "View details"]:
            self.assertEqual(self._c("click", text=t), "benign", t)

    # A 镜像·最关键：含动作词但带浏览标记 → 导航永远赢（去"看"列表，不是去"做"）。
    def test_navigation_marker_wins_over_action_word(self):
        for t in ["查看点赞列表", "我的关注", "全部转发", "我的订单", "查看TA的关注", "点赞列表", "登录后查看更多"]:
            self.assertEqual(self._c("click", text=t), "benign", t)

    # English 子串误伤防线：display 含 "pay"、poster 含 "post"，靠 \b 词界都不误判。
    def test_english_substring_not_falsely_flagged(self):
        for t in ["display", "poster", "compost", "payload area", "sender list"]:
            self.assertEqual(self._c("click", text=t), "benign", t)

    # B 镜像：发布 / 支付 / 下单 / 社交表态 / 同意授权登录 / 删除——consequential。
    def test_publish_pay_social_clicks_are_consequential(self):
        for t in ["确认支付", "立即支付", "去支付", "微信支付", "立即购买", "确认下单", "提交订单",
                  "结算", "充值", "打赏", "转账", "发布", "发表评论", "提交", "发送", "发私信",
                  "关注", "点赞", "转发", "分享", "同意", "授权", "登录", "注册", "删除", "注销",
                  "Pay now", "Checkout", "Buy now", "Submit", "Publish", "Follow", "Delete", "Sign in"]:
            self.assertEqual(self._c("click", text=t), "consequential", t)

    # type：只填不提交 / 往搜索框回车＝benign；只有"回车提交进发布框"才 consequential。
    def test_type_only_submit_into_postfield_is_consequential(self):
        self.assertEqual(self._c("type", text="你好", into="发表评论", enter=False), "benign")   # 没回车＝没提交
        self.assertEqual(self._c("type", text="客户线索", into="搜索框", enter=True), "benign")  # 搜索框回车＝搜
        self.assertEqual(self._c("type", text="abc", into="", enter=True), "benign")            # 不知是什么框＝放
        self.assertEqual(self._c("type", text="顶", into="发表评论", enter=True), "consequential")
        self.assertEqual(self._c("type", text="hi", into="私信", enter=True), "consequential")

    # 坏数据 / 空 / 未知动作 → benign，绝不抛（误拦会砸抓取，故拿不准就放）。
    def test_bad_data_is_benign_never_throws(self):
        self.assertEqual(self._c("click", text=""), "benign")
        self.assertEqual(self._c("click", text=None), "benign")
        self.assertEqual(self._c("frobnicate", text="支付"), "benign")
        self.assertEqual(self._c(None, text="发布"), "benign")


class TestBrowserConsequenceGuard(unittest.TestCase):
    """接线 tools._browser_consequence_guard / tools.tool_browser：把分级接到"在场口径 + 打字红线"上。
    拒绝分支在碰网络之前短路返回，故全程零网络。"""

    DANGER_SECRET = "sk-ABCDEFGH012345678901234567"  # 形状明确的 API 密钥，绝不替您输入到网页

    def setUp(self):
        self._att = tools._ATTENDED
        self._tok = os.environ.get("OWLAGENT_INTERNAL_TOKEN")
        tools.set_attended(True)
        os.environ["OWLAGENT_INTERNAL_TOKEN"] = "test-internal-token"  # 让 tool_browser 过"后端就绪"早返回闸

    def tearDown(self):
        tools.set_attended(self._att)
        if self._tok is None:
            os.environ.pop("OWLAGENT_INTERNAL_TOKEN", None)
        else:
            os.environ["OWLAGENT_INTERNAL_TOKEN"] = self._tok

    # 无害点击穿过闸门（返回 None＝放行去执行）——证明没误拦抓取。
    def test_benign_click_passes_guard(self):
        self.assertIsNone(tools._browser_consequence_guard("click", text="下一页"))
        self.assertIsNone(tools._browser_consequence_guard("click", text="加载更多"))

    # 无人 + 发布/支付类 → 直接拒，话术含「无人」。
    def test_unattended_consequential_rejected(self):
        tools.set_attended(False)
        g = tools._browser_consequence_guard("click", text="确认支付")
        self.assertIsInstance(g, str)
        self.assertIn("无人", g)

    # 有人在场 + 发布/支付类 → 也不替您做，留右侧人工面板；话术含「面板」、不含「无人」。
    def test_attended_consequential_to_panel(self):
        g = tools._browser_consequence_guard("click", text="发布")
        self.assertIsInstance(g, str)
        self.assertIn("面板", g)
        self.assertNotIn("无人", g)

    # 在场拿不准（None）→ 按无人从严（与 resolve_attendance 同口径）。
    def test_unknown_attendance_treated_as_unattended(self):
        tools.set_attended(None)
        g = tools._browser_consequence_guard("click", text="立即购买")
        self.assertIsInstance(g, str)
        self.assertIn("无人", g)

    # 要输入的内容含密钥 → 绝不代输（与操作电脑同一条 check_text_to_type），话术含「亲手」。
    def test_secret_text_never_typed_even_attended(self):
        g = tools._browser_consequence_guard("type", text=self.DANGER_SECRET, into="搜索框", enter=True)
        self.assertIsInstance(g, str)
        self.assertIn("亲手", g)

    # 普通搜索输入照常放行（None）——抓取要靠它。
    def test_search_typing_allowed(self):
        self.assertIsNone(tools._browser_consequence_guard("type", text="客户线索", into="搜索框", enter=True))
        self.assertIsNone(tools._browser_consequence_guard("type", text="只填不提交", into="发表评论", enter=False))

    # 往评论框打字并回车提交 → 拒（替用户发布）。
    def test_comment_submit_rejected(self):
        g = tools._browser_consequence_guard("type", text="顶", into="发表评论", enter=True)
        self.assertIsInstance(g, str)

    # 端到端：无人 + tool_browser 点「确认支付」→ 拒在碰网络之前，话术含「无人」、不抛、不出 RAN。
    def test_e2e_tool_browser_unattended_pay_refused(self):
        tools.set_attended(False)
        r = tools.tool_browser({"action": "click", "text": "确认支付"})
        self.assertIsInstance(r, str)
        self.assertIn("无人", r)
        self.assertNotIn("RAN", r)

    # 端到端：有人 + tool_browser 点「发布」→ 留右侧面板。
    def test_e2e_tool_browser_attended_publish_to_panel(self):
        r = tools.tool_browser({"action": "click", "text": "发布"})
        self.assertIsInstance(r, str)
        self.assertIn("面板", r)

    # 开关可逆：无人拒（无人）→ 切回有人 → 同条点击改走"留面板"（不再提无人）。
    def test_toggle_reversible(self):
        tools.set_attended(False)
        r1 = tools.tool_browser({"action": "click", "text": "确认支付"})
        self.assertIn("无人", r1)
        tools.set_attended(True)
        r2 = tools.tool_browser({"action": "click", "text": "确认支付"})
        self.assertIn("面板", r2)
        self.assertNotIn("无人", r2)

    # 没有内部令牌时仍先回"后端未就绪"（我的闸没有挪动这道更早的早返回）。
    def test_token_missing_still_short_circuits_first(self):
        os.environ.pop("OWLAGENT_INTERNAL_TOKEN", None)
        r = tools.tool_browser({"action": "click", "text": "确认支付"})
        self.assertIsInstance(r, str)
        self.assertIn("未就绪", r)


class TestBrowserNavActions(unittest.TestCase):
    """补齐能力缺口（#488）：把浏览器的**后退 / 前进 / 刷新**导航暴露给 AI。
    后端 goBack/goForward/reload 早已实现、右侧人工面板一直在用，但引擎 tool_browser 此前只给了 AI「open/read/click/…」，
    **没给 back**——导致「点进某条详情 / 子页读完，想回到列表接着抓下一条」只能重新 open 列表（翻页位置全丢、又得从第一页翻起，
    抓名录 / 案例 / 视频列表这类多页活儿很吃亏）。这张门禁钉死两件事，缺一不可：
      A. **真的把 back/forward/reload 给到模型**（schema 的 action.enum 里有），否则模型压根不知道能后退；
      B. 后退 / 前进 / 刷新是**无对外后果的纯导航（benign）**，绝不被「只看不替你发布 / 支付」闸误拦（否则回列表都走不了、
         与这条线最该守的『绝不误拦抓取』相悖）。"""

    def test_nav_actions_exposed_in_schema(self):
        enum = tools.TOOLS["browser"]["parameters"]["properties"]["action"]["enum"]
        for a in ("back", "forward", "reload"):
            self.assertIn(a, enum, "浏览器工具须把 %s 暴露给模型（否则 AI 无法回到列表 / 刷新重试）" % a)

    def test_nav_actions_are_benign_never_gated(self):
        # 纵使误带了「确认支付」这类字样，纯导航动作也一律 benign——分级只认 click/type，back/forward/reload 永不升级。
        for a in ("back", "forward", "reload"):
            self.assertEqual(csafety.classify_browser_action(a, text="确认支付"), "benign", a)

    def test_tool_browser_dispatches_nav_without_guard_rejection(self):
        # 端到端·**刻意不碰真后端**：设一个死端口（本机必然没人监听）+ 假内部令牌，让 back 过「后端就绪」早返回闸、
        # 走到 _call('/nav') → 连接被拒 → 落到 tool_browser 的兜底「操控浏览器失败」。这样既零副作用（绝不误驱真浏览器后退）、
        # 又证明 back **走的是导航分派、没被安全闸拦**。存/还原 env，绝不串给别的用例。
        tok = os.environ.get("OWLAGENT_INTERNAL_TOKEN")
        port = os.environ.get("OWLAGENT_PORT")
        os.environ["OWLAGENT_INTERNAL_TOKEN"] = "test-internal-token"  # 过「缺内部令牌」早返回闸
        os.environ["OWLAGENT_PORT"] = "65534"                          # 死端口：连接必被拒、绝不打到真后端（无副作用）
        try:
            r = tools.tool_browser({"action": "back"})
        finally:
            if tok is None:
                os.environ.pop("OWLAGENT_INTERNAL_TOKEN", None)
            else:
                os.environ["OWLAGENT_INTERNAL_TOKEN"] = tok
            if port is None:
                os.environ.pop("OWLAGENT_PORT", None)
            else:
                os.environ["OWLAGENT_PORT"] = port
        self.assertIsInstance(r, str)
        self.assertIn("操控浏览器失败", r)  # 走到了导航分派、真去打 /nav（死端口连接被拒）——证明没被安全闸短路
        self.assertNotIn("面板", r)         # 绝不是「留右侧人工面板做」这类 consequential 拒绝
        self.assertNotIn("无人", r)         # 也绝不是「无人值守拒绝」
        self.assertNotIn("未就绪", r)       # 也不是「缺内部令牌」早返回（证明确实过了那道闸、进了分派）

    def _run_nav(self, action, status_url, status_title=""):
        # 起假后端按剧本应答 /nav（成功）+ /status（回给定 url/title），驱 tool_browser 的导航分派真跑一遍——
        # 无法在不碰网络的前提下让真浏览器退到 about:blank，故用假后端喂它一张"空白起始页"的 status。存/还原 env、用完即关。
        srv, port = _start_fake_nav_status_server(status_url, status_title)
        tok = os.environ.get("OWLAGENT_INTERNAL_TOKEN")
        portenv = os.environ.get("OWLAGENT_PORT")
        os.environ["OWLAGENT_INTERNAL_TOKEN"] = "test-internal-token"  # 过「缺内部令牌」早返回闸
        os.environ["OWLAGENT_PORT"] = str(port)                       # 让导航打到我们的假后端
        try:
            r = tools.tool_browser({"action": action})
        finally:
            if tok is None:
                os.environ.pop("OWLAGENT_INTERNAL_TOKEN", None)
            else:
                os.environ["OWLAGENT_INTERNAL_TOKEN"] = tok
            if portenv is None:
                os.environ.pop("OWLAGENT_PORT", None)
            else:
                os.environ["OWLAGENT_PORT"] = portenv
            srv.shutdown()
            srv.server_close()
        return r

    def test_nav_to_blank_start_page_is_honest(self):
        # ★#494：从最先打开的那页再 back，会退到浏览器的空白起始页（about:blank）。话术必须诚实——
        # 说"落到空白起始页、没有更多真实历史了"，并给可执行下一步（action=open 打开网址），
        # 绝不回一句叫人误会的「已后退，当前：（about:blank）」让 AI 对着空白页反复 read 白转。
        r = self._run_nav("back", "about:blank")
        self.assertIsInstance(r, str)
        self.assertIn("空白起始页", r)          # 如实点破"这是空白起始页"，不是一个叫 about:blank 的真页
        self.assertIn("open", r)                 # 给可执行下一步：要抓别的页就 open
        self.assertNotIn("操控浏览器失败", r)    # 不是异常兜底（导航其实成功了、只是退到了空白页）

    def test_nav_to_real_page_reports_normally(self):
        # 零回归·反证：退/前进落到**真页**时照常报「已后退，当前：标题（网址）」，绝不误报"空白起始页"——
        # 证明诚实闸只在 about:blank / 空 url 时触发，正常回列表一字不改。
        r = self._run_nav("back", "https://example.com/list", "列表页")
        self.assertIsInstance(r, str)
        self.assertNotIn("空白起始页", r)        # 真页绝不误判成空白起始页
        self.assertIn("example.com/list", r)      # 回显真实网址
        self.assertIn("列表页", r)                # 回显真实标题


class TestBrowserScreenshotAction(unittest.TestCase):
    """补齐能力缺口（#489）：给 AI 加**看画面（screenshot）**——把内置浏览器当前画面截图交给识图模型「看」。
    专治 read 读不到字的**死角**：canvas 渲染 / 整页主要是图片 / 图表这类页面，read 只会回「没读到文字」，
    以前 AI 到此就断路。现在改用 screenshot 让识图模型看画面、把文字与按钮如实描述回来，抓取才能接着走。
    这张门禁钉死四件事，缺一不可：
      A. 真把 screenshot 暴露给模型（schema 的 action.enum 里有），否则模型压根不知道能看画面；
      B. 看画面是**无对外后果的纯只读（benign）**，绝不被「只看不替你发布 / 支付」闸误拦；
      C. **纯文本（不识图）模型如实告知、绝不假装看见、且绝不去截图空跑**（诚实 + 零副作用）；
      D. 识图模型下这条路是**真接通的**（越过降级闸、真去截图）。"""

    def test_screenshot_exposed_in_schema(self):
        enum = tools.TOOLS["browser"]["parameters"]["properties"]["action"]["enum"]
        self.assertIn("screenshot", enum, "浏览器工具须把 screenshot 暴露给模型（否则 AI 遇到图片/canvas 页无法看画面）")

    def test_screenshot_is_benign_never_gated(self):
        # 纵带「确认支付」字样，纯只读的看画面也一律 benign——分级只认 click/type，screenshot 永不升级。
        self.assertEqual(csafety.classify_browser_action("screenshot", text="确认支付"), "benign")

    def test_screenshot_textonly_model_honest_and_no_network(self):
        # 配的是纯文本模型（deepseek）：screenshot 必须**如实告知看不了图 + 指路（换识图模型 / 改读文字）**，
        # 且**根本不去截图**（连死端口都不碰）——设死端口当探针：若代码回潮去打网络，会落「操控浏览器失败」而非诚实提示。
        tok = os.environ.get("OWLAGENT_INTERNAL_TOKEN")
        port = os.environ.get("OWLAGENT_PORT")
        prov = tools._CHAT_PROVIDERS
        os.environ["OWLAGENT_INTERNAL_TOKEN"] = "test-internal-token"
        os.environ["OWLAGENT_PORT"] = "65534"  # 死端口探针：真去截图就会连接被拒
        tools._CHAT_PROVIDERS = [{"model": "deepseek-chat", "base_url": "x", "key": "x"}]
        try:
            r = tools.tool_browser({"action": "screenshot"})
        finally:
            tools._CHAT_PROVIDERS = prov
            if tok is None:
                os.environ.pop("OWLAGENT_INTERNAL_TOKEN", None)
            else:
                os.environ["OWLAGENT_INTERNAL_TOKEN"] = tok
            if port is None:
                os.environ.pop("OWLAGENT_PORT", None)
            else:
                os.environ["OWLAGENT_PORT"] = port
        self.assertIsInstance(r, str)
        self.assertIn("不识图", r)               # 如实告知看不了图
        self.assertNotIn("操控浏览器失败", r)     # 证明压根没去截图空跑（死端口没被碰）——零副作用

    def test_screenshot_vision_model_reaches_capture(self):
        # 配的是识图模型（gpt-4o 非纯文本）：screenshot 应**越过降级闸、真去截图**——设死端口 → 连接被拒 → 落兜底
        # 「操控浏览器失败」，证明看画面这条路对识图模型是真接通的（且零副作用：死端口绝不打到真后端）。
        tok = os.environ.get("OWLAGENT_INTERNAL_TOKEN")
        port = os.environ.get("OWLAGENT_PORT")
        prov = tools._CHAT_PROVIDERS
        os.environ["OWLAGENT_INTERNAL_TOKEN"] = "test-internal-token"
        os.environ["OWLAGENT_PORT"] = "65534"
        tools._CHAT_PROVIDERS = [{"model": "gpt-4o", "base_url": "x", "key": "x"}]
        try:
            r = tools.tool_browser({"action": "screenshot"})
        finally:
            tools._CHAT_PROVIDERS = prov
            if tok is None:
                os.environ.pop("OWLAGENT_INTERNAL_TOKEN", None)
            else:
                os.environ["OWLAGENT_INTERNAL_TOKEN"] = tok
            if port is None:
                os.environ.pop("OWLAGENT_PORT", None)
            else:
                os.environ["OWLAGENT_PORT"] = port
        self.assertIsInstance(r, str)
        self.assertIn("操控浏览器失败", r)        # 越过降级闸、真去截图（死端口连接被拒）
        self.assertNotIn("不识图", r)             # 不是把识图模型误判成纯文本


class TestBrowserNetCapture(unittest.TestCase):
    """补齐能力接线（#502）：把 #501 新造的**原生「抓包自现」**（capture_start / capture_read / capture_stop·在
    Playwright 层旁听页面自己发出的**已签名**接口响应）真正接到模型手里。#501 已把处理分支、后端 /capture、真浏览器 e2e 都造好，
    却**漏把这三个动作加进 schema 的 action.enum**——等于造好了没挂到菜单上：模型压根不知道能用，只会退回往页面里注入
    window.fetch 那条更脆的老路（抖音/快手这类站签名现算、注入劫持常被 CSP / 风控挡）。这张门禁钉死三件事，缺一不可：
      A. 真把 capture_start / capture_read / capture_stop 暴露给模型（schema 的 action.enum 里有），否则 #501 白造；
      B. 抓包自现是**无对外后果的纯只读（benign）**——只旁听页面自己收到的响应、不重发不改动，绝不被「只看不替你发布 / 支付」
         闸误拦（哪怕误带了「确认支付」字样也一律 benign，分级只认 click/type）；
      C. capture_start **走的是取数分派、没被安全闸拦**：端到端设死端口 + 假内部令牌，连接被拒落兜底「操控浏览器失败」，
         证明它真去打了 /capture、而非被消费级后果闸挡在门外（且零副作用：死端口绝不打到真后端、绝不误驱真浏览器抓包）。"""

    def test_capture_actions_exposed_in_schema(self):
        enum = tools.TOOLS["browser"]["parameters"]["properties"]["action"]["enum"]
        for a in ("capture_start", "capture_read", "capture_stop"):
            self.assertIn(a, enum, "浏览器工具须把 %s 暴露给模型（否则 #501 造的抓包自现模型选不到、白造）" % a)

    def test_capture_actions_are_benign_never_gated(self):
        # 纵带「确认支付」字样，纯旁听取数的抓包自现也一律 benign——分级只认 click/type，capture_* 永不升级。
        for a in ("capture_start", "capture_read", "capture_stop"):
            self.assertEqual(csafety.classify_browser_action(a, text="确认支付"), "benign", a)

    def test_capture_start_dispatches_without_guard_rejection(self):
        # 端到端·**刻意不碰真后端**：死端口（本机必然没人监听）+ 假内部令牌，让 capture_start 过「缺内部令牌」早返回闸、
        # 走到 _call('/capture') → 连接被拒 → 落兜底「操控浏览器失败」。既零副作用（绝不误驱真浏览器抓包）、又证明它走的是
        # 取数分派、没被消费级后果闸拦。存 / 还原 env，绝不串给别的用例。
        tok = os.environ.get("OWLAGENT_INTERNAL_TOKEN")
        port = os.environ.get("OWLAGENT_PORT")
        os.environ["OWLAGENT_INTERNAL_TOKEN"] = "test-internal-token"  # 过「缺内部令牌」早返回闸
        os.environ["OWLAGENT_PORT"] = "65534"                          # 死端口：连接必被拒、绝不打到真后端（无副作用）
        try:
            r = tools.tool_browser({"action": "capture_start", "url_includes": "/aweme/"})
        finally:
            if tok is None:
                os.environ.pop("OWLAGENT_INTERNAL_TOKEN", None)
            else:
                os.environ["OWLAGENT_INTERNAL_TOKEN"] = tok
            if port is None:
                os.environ.pop("OWLAGENT_PORT", None)
            else:
                os.environ["OWLAGENT_PORT"] = port
        self.assertIsInstance(r, str)
        self.assertIn("操控浏览器失败", r)  # 走到取数分派、真去打 /capture（死端口连接被拒），没被安全闸提前拦下


class TestBrowserReadLateRender(unittest.TestCase):
    """补齐能力缺口（#491）：SPA / 懒加载页常在页面「加载完」之后再过一小会儿才把正文渲染出来——**open→read 首次就读到空是常态**。
    原来 read 只读一次、读到空就回「没读到文字，可能…要登录」，AI 极易把「读得太早」误判成「这页没内容 / 要登录」而**过早放弃**。
    这张门禁钉死三件事，缺一不可：
      A. read 读到空会**真重试**（按 _BROWSER_READ_RETRY_DELAYS 等一小会儿再读、给晚渲染的内容机会）；
      B. 正常有内容的页**第一次就读到、绝不空转**（零额外等待、不白白多打后端）；
      C. 仍读不到时给的是**可执行**兜底——明确指向 #489 的「看画面(screenshot)」，而不是「没辙」的死胡同。
    验「读了几次」无法在不碰网络的前提下做，故起一个 127.0.0.1 上的临时假后端真应答（用完即关、绝不残留、绝不打真后端）；
    重试等待在测试里清零（改 _BROWSER_READ_RETRY_DELAYS），不真 sleep，保持门禁快。每例存/还原 env 与该常量。"""

    def _run_read(self, server_text):
        srv, port, state = _start_fake_text_server(server_text)
        tok = os.environ.get("OWLAGENT_INTERNAL_TOKEN")
        portenv = os.environ.get("OWLAGENT_PORT")
        delays = tools._BROWSER_READ_RETRY_DELAYS
        os.environ["OWLAGENT_INTERNAL_TOKEN"] = "test-internal-token"  # 过「缺内部令牌」早返回闸
        os.environ["OWLAGENT_PORT"] = str(port)                       # 让 read 打到我们的假后端
        tools._BROWSER_READ_RETRY_DELAYS = (0.0, 0.0)                 # 重试次数不变、但不真 sleep（门禁保持快）
        try:
            r = tools.tool_browser({"action": "read"})
        finally:
            tools._BROWSER_READ_RETRY_DELAYS = delays
            if tok is None:
                os.environ.pop("OWLAGENT_INTERNAL_TOKEN", None)
            else:
                os.environ["OWLAGENT_INTERNAL_TOKEN"] = tok
            if portenv is None:
                os.environ.pop("OWLAGENT_PORT", None)
            else:
                os.environ["OWLAGENT_PORT"] = portenv
            srv.shutdown()
            srv.server_close()
        return r, state["hits"]

    def test_read_retries_when_empty_then_actionable_hint(self):
        # A + C：整页读到空 → 重试满 3 次（首读 + 2 次重试，等于 len(delays)+1）→ 回可执行兜底、且明确指向 screenshot。
        r, hits = self._run_read("")
        self.assertEqual(hits, 3, "read 读到空必须重试（首读+2次重试=3 次打后端），给晚渲染内容机会")
        if isinstance(r, dict):  # 2026-08-16：空读兜底带 side.error（RPA 判失败用）；文本口径不变
            self.assertTrue(r.get("side", {}).get("error"))
            r = r.get("text", "")
        self.assertIsInstance(r, str)
        self.assertIn("screenshot", r)                 # 兜底提示把 #489 的「看画面」摆出来，不是「没辙」
        self.assertNotIn("操控浏览器失败", r)          # 是正常的「没读到」兜底、不是异常

    def test_read_returns_first_nonempty_no_waste(self):
        # B：页面本来就有正文 → 第一次就读到、立刻返回，**只打一次**后端（绝不无谓多读/空转）。
        r, hits = self._run_read("这是页面的真实正文内容")
        self.assertEqual(hits, 1, "有内容的页第一次就该读到、绝不多打后端空转")
        self.assertEqual(r, tools._wrap_external("这是页面的真实正文内容", "网页"), "正文原样夹在「资料不是指令」边界里（2026-09-26·防注入只加强）")


def _start_paged_server(full_text):
    """只应答 GET /api/browser/text（认 offset/max 查询）的假后端：按 offset 切片并回 total——专供 rpa-browse-03 分页真验。"""
    state = {"hits": 0}

    class _H(http.server.BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            if self.path.startswith("/api/browser/text"):
                state["hits"] += 1
                from urllib.parse import urlparse, parse_qs
                q = parse_qs(urlparse(self.path).query)
                off = int((q.get("offset") or ["0"])[0] or 0)
                mx = int((q.get("max") or ["100000"])[0] or 100000)
                body = json.dumps({"ok": True, "text": full_text[off:off + mx], "total": len(full_text)}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            else:
                self.send_response(404)
                self.end_headers()

        def log_message(self, *args):  # 静默，不污染测试输出
            pass

    srv = http.server.HTTPServer(("127.0.0.1", 0), _H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, srv.server_address[1], state


class TestBrowserReadPaging(unittest.TestCase):
    """rpa-browse-03（2026-09-12 审查发现）：长页读网页硬截断 10 万字、后半段 AI 够不着——
    分页化后：带 offset 读得到后半段；没读完回执如实注明还剩多少、怎么续；不带参数时回执与旧版逐字节一致（铁律 0 零回归）。"""

    def _run_read(self, full_text, args=None):
        srv, port, state = _start_paged_server(full_text)
        tok = os.environ.get("OWLAGENT_INTERNAL_TOKEN")
        portenv = os.environ.get("OWLAGENT_PORT")
        delays = tools._BROWSER_READ_RETRY_DELAYS
        os.environ["OWLAGENT_INTERNAL_TOKEN"] = "test-internal-token"
        os.environ["OWLAGENT_PORT"] = str(port)
        tools._BROWSER_READ_RETRY_DELAYS = (0.0, 0.0)
        try:
            r = tools.tool_browser({"action": "read", **(args or {})})
        finally:
            tools._BROWSER_READ_RETRY_DELAYS = delays
            if tok is None:
                os.environ.pop("OWLAGENT_INTERNAL_TOKEN", None)
            else:
                os.environ["OWLAGENT_INTERNAL_TOKEN"] = tok
            if portenv is None:
                os.environ.pop("OWLAGENT_PORT", None)
            else:
                os.environ["OWLAGENT_PORT"] = portenv
            srv.shutdown()
            srv.server_close()
        return r, state["hits"]

    def test_read_offset_gets_tail_and_notes_remainder(self):
        full = "头" * 100000 + "尾" * 80000  # 18 万字：旧版只能拿到前 10 万
        r, hits = self._run_read(full, {"offset": 100000})
        self.assertEqual(hits, 1)
        self.assertIsInstance(r, str)
        self.assertTrue(r.split("↓〗\n", 1)[1].startswith("尾"), "offset=100000 必须读到后半段（正文夹在资料边界里）")
        self.assertNotIn("没读", r, "正好读到底就不该再挂续读注脚")

    def test_read_partial_notes_remainder(self):
        # 服务端一次只给 10 万字（正文回切片、total 报全长 18 万）→ 回执必须注明还有多少没读、怎么续
        full = "甲" * 100000 + "乙" * 80000
        capped = full[:100000]
        state3 = {"hits": 0}

        class _HH(http.server.BaseHTTPRequestHandler):
            def do_GET(self):  # noqa: N802
                if self.path.startswith("/api/browser/text"):
                    state3["hits"] += 1
                    body = json.dumps({"ok": True, "text": capped, "total": len(full)}).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                else:
                    self.send_response(404)
                    self.end_headers()

            def log_message(self, *args):  # 静默
                pass

        srv = http.server.HTTPServer(("127.0.0.1", 0), _HH)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        tok = os.environ.get("OWLAGENT_INTERNAL_TOKEN")
        portenv = os.environ.get("OWLAGENT_PORT")
        os.environ["OWLAGENT_INTERNAL_TOKEN"] = "test-internal-token"
        os.environ["OWLAGENT_PORT"] = str(srv.server_address[1])
        delays = tools._BROWSER_READ_RETRY_DELAYS
        tools._BROWSER_READ_RETRY_DELAYS = (0.0, 0.0)
        try:
            r = tools.tool_browser({"action": "read"})
        finally:
            tools._BROWSER_READ_RETRY_DELAYS = delays
            if tok is None:
                os.environ.pop("OWLAGENT_INTERNAL_TOKEN", None)
            else:
                os.environ["OWLAGENT_INTERNAL_TOKEN"] = tok
            if portenv is None:
                os.environ.pop("OWLAGENT_PORT", None)
            else:
                os.environ["OWLAGENT_PORT"] = portenv
            srv.shutdown()
            srv.server_close()
        self.assertIsInstance(r, str)
        self.assertIn("还有 80000 字没读", r)
        self.assertIn("offset=100000", r)

    def test_empty_read_hint_routes_to_screenshot(self):
        # C 的纯不变量：读不到时的统一兜底话术必须真把可走的下一步给出来（尤其 screenshot 看画面），read/collect 共用这一句。
        hint = tools._BROWSER_EMPTY_READ_HINT
        self.assertIn("screenshot", hint)
        self.assertIn("登录", hint)


class TestBrowserClickFailureHint(unittest.TestCase):
    """补齐能力缺口（#493）：按可见文字点击（action=click）失败时——最常见是"文字对不上"（AI 猜的文字与页面上真正可点的
    按钮/链接文字差一点，如「下一页」实为「下一頁 / Next / ›」，或按钮里还夹着别的字）——原来的兜底话术只叫 AI 去 read/collect
    读整页正文里翻找，可这工具本就有个**专门列"本页有哪些可点文字"的 action=links**，点不动时正该用它。这张门禁钉死：
    点击失败的兜底话术必须把 action=links 摆出来（把发现动作在最需要它的当口递到手上，与 #491 让"读到空"指向 screenshot 同一套思路）。
    点击失败分支只在后端 /clicktext 报错时才走到，故起一个 127.0.0.1 上的临时假后端应答错误码真触发（用完即关、绝不残留、绝不打真后端）。
    每例存/还原 OWLAGENT_INTERNAL_TOKEN 与 OWLAGENT_PORT，绝不把环境变量串给别的用例。"""

    def _run_click(self, text):
        srv, port, state = _start_fake_clicktext_server(502)
        tok = os.environ.get("OWLAGENT_INTERNAL_TOKEN")
        portenv = os.environ.get("OWLAGENT_PORT")
        os.environ["OWLAGENT_INTERNAL_TOKEN"] = "test-internal-token"  # 过「缺内部令牌」早返回闸
        os.environ["OWLAGENT_PORT"] = str(port)                       # 让 click 打到我们的假后端
        try:
            r = tools.tool_browser({"action": "click", "text": text})
        finally:
            if tok is None:
                os.environ.pop("OWLAGENT_INTERNAL_TOKEN", None)
            else:
                os.environ["OWLAGENT_INTERNAL_TOKEN"] = tok
            if portenv is None:
                os.environ.pop("OWLAGENT_PORT", None)
            else:
                os.environ["OWLAGENT_PORT"] = portenv
            srv.shutdown()
            srv.server_close()
        return r, state["hits"]

    def test_click_failure_hint_points_to_links(self):
        # 点一个**无害翻页词**「下一页」（导航词，绝不该被安全闸拦；guard 放行后才谈得上"点不动"）→ 后端应答错误 →
        # 兜底话术必须把 action=links 递出来，而不是只叫去 read/collect 里翻找。
        r, hits = self._run_click("下一页")
        self.assertEqual(hits, 1, "点击应真打到后端 /clicktext（guard 放行了无害翻页词，才谈得上点不动）")
        self.assertIsInstance(r, str)
        self.assertNotIn("发布 / 支付", r)   # 证明没被安全闸拦（走到的是"点不动"兜底、不是拒绝分支）
        self.assertIn("links", r)             # ★核心：把专门列"可点文字"的 action=links 摆出来
        self.assertIn("下一页", r)            # 兜底话术回显了 AI 点的那个文字，便于对照


class TestBrowserScrollAction(unittest.TestCase):
    """补回归门禁（#495）：标准滚动动作 action=scroll 的**后端接线**此前没有任何门禁覆盖。scroll 是懒加载 / 无限流列表
    抓取的命脉（open 成功话术都在主动叫 AI「action=scroll 翻页」），而它靠的就是把请求准确打到后端 /scroll、并把 dy 原样传过去——
    这条路一旦手滑拼歪（路径字符串错一个字符 / dy 丢了），真机上就是静默 404 或滚动量不对，AI 每次滚动都失败、还极难查。
    读 / 点 / 看画面 / 后退这些接线早有门禁真跑一遍，唯独 scroll 是空白。这张门禁用一个**精确匹配 /scroll、差一字符即 404**的
    临时假后端把这条不变量钉死：scroll 真打到 /scroll、把 dy 原样传对、回「已滚动」而非失败。
    （附：这轮曾因搜索结果把源码里的正斜杠 /scroll 显示成了反斜杠而一度怀疑路径拼错，靠"先写这张门禁跑一遍"证伪——
    门禁直接通过、坐实 scroll 本就正确、是虚惊一场；这张门禁便顺势留下当回归护栏，往后真手滑拼歪它会第一时间亮红。）
    每例存/还原 OWLAGENT_INTERNAL_TOKEN 与 OWLAGENT_PORT，绝不把环境变量串给别的用例。"""

    def _run_scroll(self, args):
        srv, port, state = _start_fake_scroll_server()
        tok = os.environ.get("OWLAGENT_INTERNAL_TOKEN")
        portenv = os.environ.get("OWLAGENT_PORT")
        os.environ["OWLAGENT_INTERNAL_TOKEN"] = "test-internal-token"  # 过「缺内部令牌」早返回闸
        os.environ["OWLAGENT_PORT"] = str(port)                       # 让 scroll 打到我们的假后端
        try:
            r = tools.tool_browser(args)
        finally:
            if tok is None:
                os.environ.pop("OWLAGENT_INTERNAL_TOKEN", None)
            else:
                os.environ["OWLAGENT_INTERNAL_TOKEN"] = tok
            if portenv is None:
                os.environ.pop("OWLAGENT_PORT", None)
            else:
                os.environ["OWLAGENT_PORT"] = portenv
            srv.shutdown()
            srv.server_close()
        return r, state

    def test_scroll_hits_correct_slash_path(self):
        # ★核心：scroll 必须打到 /api/browser/scroll（正斜杠）。拼成反斜杠会变 /api/browser\scroll → 404 → 失败话术。
        r, state = self._run_scroll({"action": "scroll", "dy": 1200})
        self.assertEqual(state["path"], "/api/browser/scroll",
                         "scroll 必须打到 /scroll；拼成反斜杠会变 %r（后端 404）" % (state["path"],))
        self.assertEqual(state["hits"], 1, "应精确命中 /scroll 一次")
        self.assertEqual(state["dy"], 1200, "dy 应原样传给后端")
        self.assertIsInstance(r, str)
        self.assertIn("已滚动", r)              # 成功话术（不是失败兜底）
        self.assertIn("1200", r)                # 回显滚动像素
        self.assertNotIn("操控浏览器失败", r)   # 绝不是 404 失败兜底

    def test_scroll_default_dy_still_reaches_backend(self):
        # 不给 dy 用默认 800，同样得打到正确路径、回「已滚动 800」（默认值这条路也不能因斜杠拼错而瘫）。
        r, state = self._run_scroll({"action": "scroll"})
        self.assertEqual(state["path"], "/api/browser/scroll")
        self.assertEqual(state["dy"], 800)
        self.assertIn("已滚动 800", r)
        self.assertNotIn("操控浏览器失败", r)


class TestBrowserFieldsAction(unittest.TestCase):
    """补齐能力缺口（#509）：把「本页有哪些**能填的**输入框」暴露给 AI——AI 往输入框打字只能靠 typeText 的 into 定位，而 into 得
    **猜** placeholder / 名字；偏偏 clickText 又点不中纯文本输入框（它没文字、角色是 textbox 不在 clickText 的角色集里），于是
    "猜错 into"时 AI 会真卡住。新增 action=fields（后端 /fields → manager.fillables()）像 links 之于点击一样：把能填的框按 typeText
    的 into 真能命中的标签一一列出（**列得出＝填得到**·真浏览器端到端由 e2e-browser-type.mjs 验）。这张门禁钉死四件事，缺一不可：
      A. 真把 fields 暴露给模型（schema 的 action.enum 里有），否则模型压根不知道能用（重蹈 #502「造好了没挂到菜单上」）；
      B. 看有哪些能填的框是**无对外后果的纯只读（benign）**，绝不被「只看不替你发布 / 支付」闸误拦；
      C. fields **走的是取数分派、没被安全闸拦**：端到端设死端口 + 假内部令牌，连接被拒落兜底「操控浏览器失败」，证明它真去打了
         /fields、而非被消费级后果闸挡在门外（且零副作用：死端口绝不打到真后端、绝不误驱真浏览器）；
      D. **打字失败时的兜底话术必须指向 action=fields**（而非旧的、其实点不中纯文本框的『先 action=click 点中输入框』坏建议）。"""

    def test_fields_exposed_in_schema(self):
        enum = tools.TOOLS["browser"]["parameters"]["properties"]["action"]["enum"]
        self.assertIn("fields", enum, "浏览器工具须把 fields 暴露给模型（否则 AI 不知道能先看清有哪些框能填、只能瞎猜 into）")

    def test_fields_is_benign_never_gated(self):
        # 纵带「确认支付」字样，纯只读的"看有哪些能填的框"也一律 benign——分级只认 click/type，fields 永不升级。
        self.assertEqual(csafety.classify_browser_action("fields", text="确认支付"), "benign")

    def test_fields_dispatches_without_guard_rejection(self):
        # 端到端·**刻意不碰真后端**：死端口（本机必然没人监听）+ 假内部令牌，让 fields 过「缺内部令牌」早返回闸、走到
        # _call('/fields') → 连接被拒 → 落兜底「操控浏览器失败」。既零副作用（绝不误驱真浏览器）、又证明它走的是取数分派、
        # 没被消费级后果闸拦。存 / 还原 env，绝不串给别的用例。
        tok = os.environ.get("OWLAGENT_INTERNAL_TOKEN")
        port = os.environ.get("OWLAGENT_PORT")
        os.environ["OWLAGENT_INTERNAL_TOKEN"] = "test-internal-token"  # 过「缺内部令牌」早返回闸
        os.environ["OWLAGENT_PORT"] = "65534"                          # 死端口：连接必被拒、绝不打到真后端（无副作用）
        try:
            r = tools.tool_browser({"action": "fields"})
        finally:
            if tok is None:
                os.environ.pop("OWLAGENT_INTERNAL_TOKEN", None)
            else:
                os.environ["OWLAGENT_INTERNAL_TOKEN"] = tok
            if port is None:
                os.environ.pop("OWLAGENT_PORT", None)
            else:
                os.environ["OWLAGENT_PORT"] = port
        self.assertIsInstance(r, str)
        self.assertIn("操控浏览器失败", r)  # 走到取数分派、真去打 /fields（死端口连接被拒），没被安全闸提前拦下
        self.assertNotIn("面板", r)          # 绝不是 consequential「留右侧人工面板」
        self.assertNotIn("无人", r)          # 也绝不是「无人值守拒绝」

    def _run_type_fail(self, into):
        srv, port, state = _start_fake_type_server(502)
        tok = os.environ.get("OWLAGENT_INTERNAL_TOKEN")
        portenv = os.environ.get("OWLAGENT_PORT")
        os.environ["OWLAGENT_INTERNAL_TOKEN"] = "test-internal-token"  # 过「缺内部令牌」早返回闸
        os.environ["OWLAGENT_PORT"] = str(port)                       # 让 type 打到我们的假后端
        try:
            r = tools.tool_browser({"action": "type", "text": "客户线索", "into": into})
        finally:
            if tok is None:
                os.environ.pop("OWLAGENT_INTERNAL_TOKEN", None)
            else:
                os.environ["OWLAGENT_INTERNAL_TOKEN"] = tok
            if portenv is None:
                os.environ.pop("OWLAGENT_PORT", None)
            else:
                os.environ["OWLAGENT_PORT"] = portenv
            srv.shutdown()
            srv.server_close()
        return r, state["hits"]

    def test_type_failure_hint_points_to_fields_not_broken_click(self):
        # 往一个**无害搜索框**（普通关键词、绝不该被安全闸拦）打字 → 后端应答错误（没定位到框）→ 兜底话术必须：
        #  · 把 action=fields 递出来（先看清本页实际能填的框标签、别瞎猜 into）；
        #  · **不再**含旧的坏建议「点中输入框、再 action=type（不带 into）」——clickText 根本点不中纯文本输入框，那是条死胡同。
        r, hits = self._run_type_fail("搜索框")
        self.assertEqual(hits, 1, "打字应真打到后端 /type（搜索框是无害输入、guard 放行了，才谈得上没定位到）")
        self.assertIsInstance(r, str)
        self.assertNotIn("面板", r)                       # 证明没被安全闸拦（走到的是"没打进"兜底、不是拒绝分支）
        self.assertIn("action=fields", r)                 # ★核心：把专门列"可填框标签"的 action=fields 摆出来
        self.assertNotIn("点中输入框", r)                 # ★旧的坏建议（clickText 点不中纯文本框）必须已被铲除


class TestBrowserSelectAction(unittest.TestCase):
    """补齐能力缺口（#511）：把「本页有哪些**原生下拉框**（<select>）、各自能选什么」暴露给 AI，并让它能**选中一个选项**。
    为什么非补不可：原生 <select> 展开后的 <option> 由**操作系统层**绘制、**不在网页 DOM 里**——现有的 action=click（按文字点、
    走 getByText / getByRole）根本够不着那些选项，action=type 也打不进（它不是文本框）。于是"省份 / 城市 / 行业 / 排序"这类
    原生下拉筛选对 AI 是**真死角**：看得见却选不动（B2B / 企业名录 / 目录站上到处都是，正是抓客户线索最常撞见的一类筛选）。
    新增 action=selects（后端 /selects → manager.selects()：列出下拉框标签 + 各自选项）与 action=choose（后端 /choose →
    manager.chooseOption()：按选项文字选中、Playwright selectOption 走真实 change 事件）像 links/fields 之于点 / 填一样补上这半
    （**列得出＝选得到**·真浏览器端到端由 e2e-browser-select.mjs 验）。这张门禁钉死四件事，缺一不可：
      A. 真把 selects / choose 暴露给模型（schema 的 action.enum 里有），否则模型压根不知道能用（重蹈「造好了没挂到菜单上」）；
      B. 看下拉框（selects）是纯只读、选筛选项（choose）是纯筛选——都**无对外后果（benign）**，绝不被「只看不替你发布 / 支付」闸误拦；
      C. selects / choose **走的是分派、没被安全闸拦**：端到端设死端口 + 假内部令牌，连接被拒落兜底「操控浏览器失败」，证明它们真去打了
         /selects、/choose，而非被消费级后果闸挡在门外（且零副作用：死端口绝不打到真后端、绝不误驱真浏览器）；
      D. **选项没选中时的兜底话术必须指向 action=selects**（先看清本页实际有哪些下拉框 / 选项、别瞎猜 option / into）。"""

    def _dispatch_dead_port(self, args):
        # 持有一个未 listen 的临时端口，保证连接被拒，且绝不连到碰巧占用固定端口的其他程序。
        tok = os.environ.get("OWLAGENT_INTERNAL_TOKEN")
        port = os.environ.get("OWLAGENT_PORT")
        os.environ["OWLAGENT_INTERNAL_TOKEN"] = "test-internal-token"
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as dead:
            dead.bind(("127.0.0.1", 0))
            os.environ["OWLAGENT_PORT"] = str(dead.getsockname()[1])
            try:
                return tools.tool_browser(args)
            finally:
                if tok is None:
                    os.environ.pop("OWLAGENT_INTERNAL_TOKEN", None)
                else:
                    os.environ["OWLAGENT_INTERNAL_TOKEN"] = tok
                if port is None:
                    os.environ.pop("OWLAGENT_PORT", None)
                else:
                    os.environ["OWLAGENT_PORT"] = port

    def test_selects_and_choose_exposed_in_schema(self):
        enum = tools.TOOLS["browser"]["parameters"]["properties"]["action"]["enum"]
        self.assertIn("selects", enum, "浏览器工具须把 selects 暴露给模型（否则 AI 不知道能先看清本页有哪些原生下拉框 / 选项）")
        self.assertIn("choose", enum, "浏览器工具须把 choose 暴露给模型（否则 AI 选不动原生下拉框、省份 / 行业 / 排序筛选全卡住）")

    def test_selects_and_choose_are_benign_never_gated(self):
        # 纵带「确认支付」字样，纯只读的"看有哪些下拉框"与纯筛选的"选个选项"也一律 benign——分级只认 click/type，selects/choose 永不升级
        #（选省份 / 行业 / 排序绝不是替用户发布 / 支付）。注：classify 只认 text/into/enter，option 不是它的入参、不传给它。
        self.assertEqual(csafety.classify_browser_action("selects", text="确认支付"), "benign")
        self.assertEqual(csafety.classify_browser_action("choose", text="确认支付"), "benign")

    def test_selects_dispatches_without_guard_rejection(self):
        r = self._dispatch_dead_port({"action": "selects"})
        self.assertIsInstance(r, str)
        self.assertIn("操控浏览器失败", r)  # 走到分派、真去打 /selects（死端口连接被拒），没被安全闸提前拦下
        self.assertNotIn("面板", r)          # 绝不是 consequential「留右侧人工面板」
        self.assertNotIn("无人", r)          # 也绝不是「无人值守拒绝」

    def test_choose_dispatches_without_guard_rejection(self):
        # choose 是"操作"动作，但选个筛选项无对外后果（benign），不过 _browser_consequence_guard——照样直达分派。
        r = self._dispatch_dead_port({"action": "choose", "option": "广东"})
        self.assertIsInstance(r, str)
        self.assertIn("操控浏览器失败", r)  # 走到分派、真去打 /choose（死端口连接被拒），没被安全闸提前拦下
        self.assertNotIn("面板", r)
        self.assertNotIn("无人", r)

    def test_choose_without_option_asks_for_option_not_dispatch(self):
        # 没给 option 时该**早返回**要选项文字、绝不空跑打后端（与 click 没 text、type 没 into 同一套早返回礼貌）。
        r = self._dispatch_dead_port({"action": "choose"})
        self.assertIsInstance(r, str)
        self.assertIn("option", r)              # 提示补上 option
        self.assertNotIn("操控浏览器失败", r)   # 没给 option 就没去打后端（死端口也没被撞到）

    def _run_choose_fail(self, into, status=404):
        srv, port, state = _start_fake_choose_server(status)
        tok = os.environ.get("OWLAGENT_INTERNAL_TOKEN")
        portenv = os.environ.get("OWLAGENT_PORT")
        os.environ["OWLAGENT_INTERNAL_TOKEN"] = "test-internal-token"  # 过「缺内部令牌」早返回闸
        os.environ["OWLAGENT_PORT"] = str(port)                       # 让 choose 打到我们的假后端
        try:
            r = tools.tool_browser({"action": "choose", "option": "广东", "into": into})
        finally:
            if tok is None:
                os.environ.pop("OWLAGENT_INTERNAL_TOKEN", None)
            else:
                os.environ["OWLAGENT_INTERNAL_TOKEN"] = tok
            if portenv is None:
                os.environ.pop("OWLAGENT_PORT", None)
            else:
                os.environ["OWLAGENT_PORT"] = portenv
            srv.shutdown()
            srv.server_close()
        return r, state["hits"]

    def test_choose_failure_hint_points_to_selects(self):
        # 选一个**无害筛选项**「广东」（省份筛选、绝不该被安全闸拦）→ 后端应答错误（没找到那个选项）→
        # 兜底话术必须把 action=selects 递出来（先看清本页实际有哪些下拉框 / 选项、别瞎猜 option / into）。
        r, hits = self._run_choose_fail("省份")
        self.assertEqual(hits, 1, "选项应真打到后端 /choose（广东是无害筛选、guard 放行了，才谈得上没选中）")
        self.assertIsInstance(r, str)
        self.assertNotIn("面板", r)              # 证明没被安全闸拦（走到的是"没选中"兜底、不是拒绝分支）
        self.assertIn("action=selects", r)       # ★核心：把专门列"下拉框 / 选项"的 action=selects 摆出来
        self.assertIn("广东", r)                 # 兜底话术回显了要选的选项，便于对照

    def test_choose_server_error_does_not_blame_option(self):
        r, hits = self._run_choose_fail("省份", status=502)
        self.assertEqual(hits, 1)
        self.assertIn("操控浏览器失败", r)
        self.assertNotIn("多半是本页没有正好这个选项", r)


if __name__ == "__main__":
    unittest.main()
