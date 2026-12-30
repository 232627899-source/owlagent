# -*- coding: utf-8 -*-
"""门禁：网页页眉/页脚里的**联系方式不许再被整块丢掉**（T124e·承 feedback_leads_mobile_first）。

病灶：正文提取器把 header/footer 当"页面外壳"整块丢弃——可企业站的老板手机 / 总机 / 400 / 邮箱 / 地址
常年**只写在页脚**，整块丢＝把线索连根丢掉（手机号是用户定的第一优先，丢号＝白抓一趟）。

修法（两全解·绝不灌垃圾）：header/footer 改「软跳过」——块内文字照常成行，**逐行只留含
电话 / 邮箱 / 地址形状的行**；导航、版权、友链、备案号这类噪音仍旧剔掉。
script/style/nav/aside/form 等仍是**硬跳过**，软区里也一个字都不进。

这张门禁钉死：① 页脚里的手机 / 座机 / 400 / 邮箱 / 地址 / tel: 链接都留得住；
② 页脚里的导航、版权、备案号一律不留；③ 硬跳过在软区内仍生效；④ 普通正文零回归；
⑤ 20 组真实形态样本：含号码组命中 ≥90%、纯噪音组误留 0。
"""
import unittest

from owlagent_engine import tools  # 必须先导入 tools（webtools 与它互引，先导 webtools 会踩半初始化）
from owlagent_engine import webtools  # noqa: F401  仅为证明族模块可直接导入


def _text(html):
    return tools._html_to_text(html)


class TestFooterContactKept(unittest.TestCase):
    def test_footer_phone_kept(self):
        """页脚的座机与手机都要留住（企业站最常见的形态）。"""
        out = _text("<html><body><p>正文</p><footer>联系电话：0510-88886666 手机：13800138000</footer></body></html>")
        self.assertIn("13800138000", out)
        self.assertIn("0510-88886666", out)

    def test_footer_email_and_address_kept(self):
        """页脚的邮箱与地址（客户拜访要用）也要留住。"""
        out = _text(
            "<html><body><footer><p>邮箱：sales@example.com</p>"
            "<p>地址：江苏省无锡市新吴区某某路100号</p></footer></body></html>"
        )
        self.assertIn("sales@example.com", out)
        self.assertIn("江苏省无锡市新吴区某某路100号", out)

    def test_footer_tel_href_kept(self):
        """页脚「点击拨打」这种把真号只放在 href 里的写法，号码照样抽进正文。"""
        out = _text('<html><body><footer><a href="tel:13900139000">点击拨打</a></footer></body></html>')
        self.assertIn("13900139000", out)

    def test_footer_nav_noise_dropped(self):
        """页脚的导航 / 版权 / 备案号 / 友链——一个都不许灌进正文。"""
        out = _text(
            "<html><body><p>正文</p><footer>"
            "<p>首页 关于我们 加入我们 友情链接</p>"
            "<p>Copyright © 2026 某某公司 版权所有</p>"
            "<p>苏ICP备12345678号-1</p>"
            "</footer></body></html>"
        )
        self.assertIn("正文", out)
        self.assertNotIn("关于我们", out)
        self.assertNotIn("版权所有", out)
        self.assertNotIn("苏ICP备12345678号-1", out)

    def test_header_hotline_kept(self):
        """页眉的全国服务热线留住，同一页眉里的导航词仍剔。"""
        out = _text("<html><body><header><p>首页 产品中心 新闻中心</p><p>全国服务热线 400-800-8888</p></header><p>正文</p></body></html>")
        self.assertIn("400-800-8888", out)
        self.assertNotIn("产品中心", out)

    def test_script_inside_footer_still_dropped(self):
        """硬跳过在软区内仍生效：页脚里的 <script> 一个字都不进正文。"""
        out = _text('<html><body><footer><script>var a="13700137000"</script><p>电话：0510-11112222</p></footer></body></html>')
        self.assertIn("0510-11112222", out)
        self.assertNotIn("13700137000", out)

    def test_nav_aside_form_still_hard_dropped(self):
        """nav / aside / form 仍是硬跳过（导航噪音的老家）——里面的号码也不进正文。"""
        out = _text(
            "<html><body><nav>电话：13800138000</nav><aside>电话：13911112222</aside>"
            "<form>电话：13722223333</form><p>正文</p></body></html>"
        )
        self.assertIn("正文", out)
        self.assertNotIn("13800138000", out)
        self.assertNotIn("13911112222", out)
        self.assertNotIn("13722223333", out)

    def test_body_text_zero_regression(self):
        """普通正文（段落 + 表格）逐字零回归——软跳过只影响 header/footer。
        表格一行出成「格 | 格」一行（2026-09-25·自检 F-15：原先格与格之间只隔一个空格，列与列分不清；格里的字一个不改）。"""
        html = (
            "<html><body><h1>某某公司</h1><p>主营水产饲料。</p>"
            "<table><tr><td>张三</td><td>13800138000</td></tr>"
            "<tr><td>李四</td><td>13911112222</td></tr></table></body></html>"
        )
        self.assertEqual(
            _text(html),
            "某某公司\n主营水产饲料。\n张三 | 13800138000\n李四 | 13911112222",
        )


class TestFooterSampleHitRate(unittest.TestCase):
    """20 组真实形态样本：10 组含联系方式（必须留住）、10 组纯噪音（必须剔干净）。
    验收口径＝含号码组命中 ≥90%（≥9/10）、噪音组误留 **0**。"""

    # （页脚 HTML 片段, 必须出现在正文里的关键串）
    WITH_CONTACT = [
        ("<footer>手机：13800138000</footer>", "13800138000"),
        ("<footer>电话：0510-88886666</footer>", "0510-88886666"),
        ("<footer>全国服务热线：400-800-8888</footer>", "400-800-8888"),
        ("<footer>电话：0510-88886666 转 806</footer>", "0510-88886666"),
        ("<footer>手机：１３６００１３６０００</footer>", "１３６００１３６０００"),  # 全角数字
        ('<footer><a href="tel:13900139000">立即咨询</a></footer>', "13900139000"),
        ("<footer>邮箱：sales@example.com</footer>", "sales@example.com"),
        ("<footer>地址：江苏省无锡市新吴区某某路100号</footer>", "某某路100号"),
        ("<footer>电话:0512-12345678</footer>", "0512-12345678"),  # 冒号无空格
        ("<footer><span>联系电话</span><span>：</span><span>0519-66668888</span></footer>", "0519-66668888"),
    ]
    NOISE = [
        "<footer>Copyright © 2026 某某科技有限公司 版权所有</footer>",
        "<footer>苏ICP备12345678号-1</footer>",
        "<footer>友情链接：某某网 某某门户 某某商会</footer>",
        "<footer>首页 关于我们 产品中心 新闻资讯 加入我们</footer>",
        "<footer>关注我们：微博 公众号 视频号</footer>",
        "<footer>服务条款</footer>",
        "<footer>隐私政策</footer>",
        "<footer>网站地图 Sitemap</footer>",
        "<footer>简体中文 English 日本語</footer>",
        "<footer>回到顶部</footer>",
    ]

    def test_footer_sample_hit_rate(self):
        hit = 0
        missed = []
        for html, key in self.WITH_CONTACT:
            if key in _text("<html><body><p>正文</p>" + html + "</body></html>"):
                hit += 1
            else:
                missed.append(html)
        self.assertGreaterEqual(hit, 9, "含联系方式的页脚命中率必须 ≥90%%（漏的：%s）" % missed)

    def test_footer_noise_zero_false_keep(self):
        leaked = []
        for html in self.NOISE:
            out = _text("<html><body><p>正文</p>" + html + "</body></html>")
            body = out.replace("正文", "").strip()
            if body:
                leaked.append((html, body))
        self.assertEqual(leaked, [], "纯噪音页脚误留（别灌垃圾）：%s" % leaked)


if __name__ == "__main__":
    unittest.main()
