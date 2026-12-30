# -*- coding: utf-8 -*-
"""脱机验证「收尾兜底交付文档」的触发判定 _user_doc_request：不连网、不碰文件，只断言纯判定逻辑。

最重要的不回归点（用户 2026-06-18 亲遇的 BUG）：
  新对话里只问了句"你是什么大模型"，模型答里列了能力"生成 Word/PPT/Excel/PDF 文档"，
  结果被误判成"已交付文档"，把上一个对话遗留的十万字旧成稿错误发了出来。
修复：整段对话里【用户确实要过 Word/PDF】才谈得上"该交付文档"——纯介绍能力不算。
"""
from owlagent_engine.agent import _user_doc_request, _doc_requested_earlier


def _u(*texts):
    return [{"role": "user", "content": t} for t in texts]


def _check(label, cond, detail=""):
    print(("[OK]  " if cond else "[FAIL]") + " " + label + (("  -> " + detail) if (detail and not cond) else ""))
    return 0 if cond else 1


# 截图里那条答案的关键片段：列能力时出现"生成 Word/PPT/Excel/PDF 文档"。
_CAP_ANSWER = (
    "我使用的底层大模型是 Claude（Anthropic 的 Claude Opus 系列）。\n"
    "我能帮你：招商邀约/电话话术设计；品牌定位、产品定位、文案创作；"
    "整理资料、生成 Word/PPT/Excel/PDF 文档；联网查资料、抓取信息；"
    "把文件夹资料整理成知识库。有什么我可以帮你做的吗？"
)


def main():
    fails = 0

    # ① 核心回归：只问"你是什么大模型"、模型答里仅【介绍会生成文档】→ 绝不兜底交付（这正是 BUG）。
    fails += _check(
        "问'你是什么大模型'不应触发文档交付",
        _user_doc_request(_u("你是什么大模型"), _CAP_ANSWER) is None,
        repr(_user_doc_request(_u("你是什么大模型"), _CAP_ANSWER)),
    )
    # ②（更狠）哪怕模型答里直白说"我可以为你生成 Word 文档"，用户没要过文档也不兜。
    fails += _check(
        "用户没要过文档时，能力描述不触发",
        _user_doc_request(_u("讲个笑话"), "好的。另外我可以为你生成 Word 文档、PDF 文档。") is None,
    )

    # ③ 真·欺骗场景仍要兜：用户明确要了 Word 存桌面、模型自称已交付却没真出文件。
    r3 = _user_doc_request(
        _u("帮我做个 Word 文档保存到桌面"),
        "好的，已生成 Word 文档并保存到桌面，请在上方下载卡片查看。",
    )
    fails += _check("真要过Word+自称已交付→应兜底", isinstance(r3, dict), repr(r3))
    fails += _check("格式判为 docx", isinstance(r3, dict) and r3.get("fmt") == "docx", repr(r3))
    fails += _check("识别出要存桌面", isinstance(r3, dict) and r3.get("save_to") == "桌面", repr(r3))

    # ④ 追问场景仍要兜：早先要过 word 文档，末句还在追"下载/桌面"。
    r4 = _user_doc_request(
        _u("把这些资料整理成 word 文档", "桌面上没有啊，下载不了"),
        "我已经整理好了。",
    )
    fails += _check("早先要过文档+末句在追→应兜底", isinstance(r4, dict), repr(r4))

    # ⑤ 用户要了 PDF、模型自称已生成 → 出 PDF。
    r5 = _user_doc_request(
        _u("生成一份 pdf 报告"),
        "已生成 PDF 文档，请查看下载卡片。",
    )
    fails += _check("要 PDF → fmt=pdf", isinstance(r5, dict) and r5.get("fmt") == "pdf", repr(r5))

    # ⑥ 纯 PPT 诉求（无 Word/PDF 等长文词）→ 不兜（PPT 不在此通道）。
    fails += _check(
        "纯 PPT 不兜",
        _user_doc_request(_u("做个 PPT 介绍产品"), "已生成 PPT 文件，请下载。") is None,
    )

    # ⑦ 空答案 + 用户没要文档 → None。
    fails += _check("空答案不触发", _user_doc_request(_u("你好"), "") is None)

    # —— 兜底取草稿的「跨对话防串档」护栏 _doc_requested_earlier（纯判定，不碰文件）——
    # 深层根因：工作区所有对话共用，"7天内旧稿"退路可能抓到别的对话的旧成稿（#144 只堵了"压根没要过文档"）。
    # 加固：旧稿退路只对【用户在更早一轮就要过文档】＝真·跨轮追问开放；本轮头一次提文档则不退旧稿（只认本轮新写）。

    # ⑧ 本轮头一次要文档（单轮）→ 不算追问历史成稿，不开旧稿退路（防串到别的对话旧稿）。
    fails += _check(
        "单轮头一次要文档→不开旧稿退路",
        _doc_requested_earlier(_u("帮我写一份光伏储能的方案书保存到桌面")) is False,
    )
    # ⑨ 上一轮要过 word、这一轮在追"桌面没有/下载不了"→ 跨轮追问，开旧稿退路（合法兜底前几轮的稿）。
    fails += _check(
        "跨轮追问历史成稿→开旧稿退路",
        _doc_requested_earlier(_u("把这些资料整理成 word 文档", "桌面上没有啊，下载不了")) is True,
    )
    # ⑩ 文档诉求只在最后一条（前面是闲聊）→ 仍属本轮头一次提，不开旧稿退路。
    fails += _check(
        "文档诉求只在末轮→不开旧稿退路",
        _doc_requested_earlier(_u("你好", "帮我写个 word")) is False,
    )
    # ⑪ 早先要过 pdf、末句无关追问→ 仍属跨轮追问，开旧稿退路。
    fails += _check(
        "早先要过pdf+末轮追问→开旧稿退路",
        _doc_requested_earlier(_u("生成一份 pdf 报告", "怎么还没好")) is True,
    )

    print("\n失败项：%d" % fails)
    return fails


if __name__ == "__main__":
    raise SystemExit(1 if main() else 0)
