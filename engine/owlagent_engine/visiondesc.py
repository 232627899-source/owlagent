"""visiondesc —— 「当前模型看不了图」时，**借回退链里真能识图的那个模型**把图转成文字描述并入正文。

为什么要有这一层（铁律 0）：过去纯文本模型（如 DeepSeek 文本系）碰到图，只能清掉图块 + 留一句
「当前模型不支持识图」——那是把「本来能做到的事」换成「做不到 + 一句提示」。用户的图明明还在，链里
往往也确实配着一个能识图的模型，只是它不是首选。这里把图先转成文字，内容照样进得了模型。

三条纪律：
  ① **明着借、不偷偷换家**（用户 2026-06-20 甲方案「你选的那个模型撞限流时绝不偷偷换别家」）：
     这不是"换别家干同一件活"，是"补主模型压根做不到的一件事"（先例：扫描件 PDF 的 OCR 也是这么借的）。
     但必须点名——调用方把借用的模型名播报给用户，绝不让用户以为是主模型自己看的。
  ② **链里一个识图模型都没有 → 返回 None**，调用方原样保留今天那句诚实说明，绝不静默丢图、绝不编造描述。
  ③ **逐张转**：某张失败该位为 None，不连累其余张（一张读不出不该毁掉整条消息）。

单开这个模块而不写进 imagedesc.py，是因为后端有一条常驻门禁（regression-media）盯着 imagedesc.py
里不许再出现本地 VL 客户端的残留符号（其中就有 `_describe` 这个子串）——借用 digest 的识图调用要写
那个名字，写在 imagedesc.py 里会当场撞红灯；防回潮的原意与本模块并不冲突，故分文件放置。
"""

_SYS = (
    "你是图片转文字助手。把用户给的这张图，**原样转录出图中全部文字**（标题、正文、表格、数字、编号、金额、"
    "日期、单位、联系方式一字不改、不合并、不省略），再客观描述画面里有什么（主体、场景、布局、颜色、图表趋势）。"
    "看不清的地方就写「（此处看不清）」——**绝不猜测、绝不编造、绝不脑补图里没有的内容**。只输出转录与描述本身，"
    "不要写「这张图片显示了」之类的开场白，也不要评价或发挥。"
)
_USER = "请把这张图里的全部文字原样转录出来，并客观描述画面内容。"


def pick_vision_providers(providers):
    """从回退链里挑出「能识图」的那些（保序）——纯函数，便于门禁。

    三种排除：① 型号本身就是纯文本款（imagedesc.model_lacks_vision，判定只有那一处真源）；
    ② 这条线路**已被实证识图拒收**（agent 的能力协商缓存）——反应式兜底正是因为它拒收才走到这里，
       再拿它去转描述必然又是一次 400，白撞。拿不到 agent（测试/裁剪环境）就只按 ① 判；
    ③ 看图自检**已确认收不到图**的线路（visioncheck·只看已有结论、这里不发起自检）——借它转描述，
       拿回来的只会是一句「看不到图片」。"""
    return [p for p in (providers or []) if isinstance(p, dict) and p.get("baseURL") and p.get("model") and not skip_reason(p)]


def skip_reason(p) -> str:
    """这条线路为什么不拿来看图（三种排除的唯一判定处·挑线路与回执写原因共用）；能看图 → ""。
    拿不到判定函数时保守当作「能识图」（宁可试一次，也不平白砍掉能力）。"""
    try:
        from . import imagedesc as _idesc

        if _idesc.model_lacks_vision(p.get("model")):
            return "是纯文本款、看不了图"
    except Exception:  # noqa: BLE001
        pass
    try:
        from . import agent as _agent

        if _agent._known_vision_reject(p):
            return "这条线路之前试过、不收图片"
    except Exception:  # noqa: BLE001
        pass
    try:
        from . import visioncheck as _vc

        if _vc.needs_check(p) and _vc.cached(p) == "blind":
            return "看图自检发现这条线路收不到图"
    except Exception:  # noqa: BLE001
        pass
    return ""


def images_to_text(providers, image_data_urls, status_cb=None):
    """把图逐张交给链里第一条能识图的模型转成文字描述。

    返回与入参**等长**的描述列表（某张失败该位为 None）；链里一条识图模型都没有 → 返回 None
    （调用方据此保留现有诚实说明，绝不静默丢图）。任何异常都不外抛——最坏退回"没转成"，绝不比现状差。"""
    imgs = [u for u in (image_data_urls or [])]
    if not imgs:
        return None
    chain = pick_vision_providers(providers)
    try:
        from . import visioncheck as _vc

        # 借之前先确认排头那条真看得到图（没自检过就实测一次·结论落盘）：确认收不到就往后挪一位，拿不准照常借。
        while chain and _vc.is_blind(chain[0], status_cb=status_cb):
            chain = chain[1:]
    except Exception:  # noqa: BLE001 自检出岔子＝拿不准：照常借
        _vc = None
    if not chain:
        return None
    from . import digest as _d  # 惰性 import：digest 自带限流值守（守着主模型退避重试）与备用链

    out = []
    for du in imgs:
        one = None
        if isinstance(du, str) and du:
            try:
                one = _d._vision_describe(chain, _SYS, _USER, [du], status_cb=status_cb)
            except Exception:  # noqa: BLE001 单张失败不连累其余张
                one = None
        if isinstance(one, str) and _vc is not None and _vc.looks_blind_reply(one, short_only=True):
            one = None  # 借来的模型回了一句「看不到图片」——那不是描述，当这张没转成（绝不把这句当图的内容写进正文）
        out.append(one.strip() if isinstance(one, str) and one.strip() else None)
    return out
