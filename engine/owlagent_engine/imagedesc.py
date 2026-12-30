"""
imagedesc —— 给"看不了图"的**纯文本模型**（如 DeepSeek）兜底：在把消息发出去前，把用户消息里的
图片块清掉、并在正文留一行诚实说明，避免纯文本模型收到图片块被忽略、或被某些中转通道整轮 400。

用户 2026-06-26：本地视觉模型(Qwen-VL)已从系统移除——识图统一走你在「模型设置」里配置的
对话/识图模型（在线视觉模型，或本地 Ollama 视觉模型）。所以这里**不再调用任何本地 VL 把图转文字**，
对纯文本模型只做「清图 + 如实告知」这一件事（绝不静默丢图、绝不把图块发给它）。

安全红线（绝不降级视觉模型）：
  - 只对**确定不支持识图**的模型生效（保守白名单：拿不准一律当作"能识图"、照常直接看图、绝不绕路）；
  - 视觉模型（gpt-5.x / glm / doubao / 本地 Ollama 视觉款 / 未知）一律原样直发图给模型，本模块不插手。
"""

import re

# 确定是纯文本、不支持识图的模型清单（**一处真源**）。写成「家族前缀 + 视觉例外」而不是逐个枚举型号：
#   DeepSeek 文本系（chat / reasoner / coder / v2 / v2.5 / v3 / r1 / v4-flash …）随版本不断更名，
#   逐个枚举必漏（真机就漏过 deepseek-v4-flash：图块照发过去、整轮 400）；
#   而 deepseek-vl / *-vision / *-ocr 这类是真识图款，必须**显式豁免**——绝不把能看图的模型误降级（铁律 0）。
# 另一重保险：即便清单误判把某个能识图的型号当成了纯文本，用户的图**内容仍会进模型**——
#   describe_images_for_textonly 会先借链里的识图模型把图转成文字并入正文，而不是"做不到 + 一句提示"。
_TEXT_ONLY_FAMILIES = ("deepseek",)
_VISION_EXCEPT_RE = re.compile(r"(vl|vision|视觉|多模态|multimodal|omni|ocr|image|img)", re.I)
_TEXT_ONLY_RE = re.compile(r"(?:%s)[-_]" % "|".join(_TEXT_ONLY_FAMILIES), re.I)


def model_lacks_vision(model) -> bool:
    s = str(model or "")
    if not s or not _TEXT_ONLY_RE.search(s):
        return False  # 不在纯文本家族里：一律当它能识图、照常直发图（保守白名单不变）
    return not _VISION_EXCEPT_RE.search(s)  # 家族里的视觉款（vl/vision/ocr…）显式豁免


def describe_images_for_textonly(providers, user_messages, force=False, status_cb=None) -> int:
    """主模型不支持识图时：**先借回退链里的识图模型把每张图转成文字描述并入正文**，转不成才清图 + 留诚实说明。
    就地修改 user_messages；视觉模型 → 原样不动、零影响。返回**真转成文字的张数 M**（一张没转成＝0）。

    纯文本模型这条铁律必须守住：**只要模型确定不识图，都绝不把图片块发给它**——把图片原样塞给纯文本
    模型，轻则被忽略、重则整轮 400 报错。
    但"不发图块"不等于"用户的图就没人看"：本地视觉模型(Qwen-VL)虽已移除，用户配的回退链里往往还有
    在线识图模型——先借它把每张图**转成文字描述并入正文**（见 visiondesc），主模型照样读得到图里的内容。
    链里一个识图模型都没有 / 转描述失败时，才退回那句诚实说明（「附带 N 张图、当前模型看不了，请换支持
    识图的模型 / 配置本地 Ollama 识图模型」）——绝不静默丢图、绝不编造描述。
    用户 2026-06-20：Word/PPT 内嵌图现在也会进 images，这条纯文本模型的清图兜底必须连它们一起兜住。

    force=True：**跳过**「保守白名单」判断、强制清图。专给「运行时被模型/中转通道当场拒收图片
    （如某些 openai 兼容中转的 gpt-5.x 收到 image_url 直接 400『unknown variant image_url, expected text』）」
    的**反应式兜底**用——那种情况无法靠白名单预判（模型本身支持识图、只是这条中转通道不收），
    只能等真被拒收后回过头来把图清掉、再重试让对话继续（见 agent.run_agent 的识图拒收处理）。"""
    prov0 = (providers[0] if providers else None) or {}
    model = prov0.get("model")
    lacks = model_lacks_vision(model)
    if not lacks and not force:
        # 能力协商缓存（一处真源合并·T123-b）：这条线路上轮被实证「识图拒收」→ 发前就当它不识图，
        #   省掉每轮一次必败的往返。**只看 providers[0] 这一条**：绝不因备用链里某条脏线路，
        #   就把主模型本来好好的识图能力也一起砍掉（铁律 0）。
        try:
            from . import agent as _agent  # 惰性 import 避环形

            lacks = _agent._known_vision_reject(prov0)
        except Exception:  # noqa: BLE001 拿不到缓存：按"能识图"走（不平白砍能力）
            lacks = False
    blind_line = False
    if not lacks and not force and any(
            isinstance(m, dict) and (m.get("role") or "user") == "user" and m.get("images") for m in user_messages or []):
        # 看图自检（2026-09-23·用户云端真机：五张图发了，AI 两次说「没看到图片、请补传」）：有的线路收到图不报错、
        #   图却在半路被丢掉（中转站把模型当纯文字转发）。第一次带图先实测一次（visioncheck·结论落盘、7 天内不再问）；
        #   确认收不到才改走下面「借链里能看图的模型转文字 / 如实说明」——拿不准一律照今天的样子直发图（铁律 0）。
        try:
            from . import visioncheck

            blind_line = lacks = visioncheck.is_blind(prov0, status_cb=status_cb)
        except Exception:  # noqa: BLE001 自检出岔子＝拿不准：照今天的样子发图
            blind_line = lacks = False
        if blind_line and status_cb:
            status_cb("「%s」这条线路收不到图片（自检：发过去的图会被丢掉，不是你没传），改为先把图转成文字再交给它…" % (model or "当前模型"))
    if not lacks and not force:
        return 0  # 视觉模型：原样直发图、本模块不插手（force=True 时跳过此闸，强制清图）
    converted = 0
    for m in user_messages:
        if (m.get("role") or "user") != "user":
            continue
        imgs = m.get("images") or []
        if not imgs:
            continue
        # ①先试「借链里的识图模型把图转成文字」——用户的图内容照样进得了模型，而不是"做不到 + 一句提示"。
        descs = None
        vname = ""
        try:
            from . import visiondesc

            descs = visiondesc.images_to_text(providers, imgs, status_cb=status_cb)
            _chain = visiondesc.pick_vision_providers(providers)  # 转完再取名：转的过程中自检刚认出的「收不到图」线路已被排除
            vname = str((_chain[0].get("model") if _chain else "") or "")
        except Exception:  # noqa: BLE001 转描述失败 → 退回下面那句诚实说明（绝不比现状差）
            descs = None
        why = ("当前模型「%s」这条线路收不到图片（系统自检：发过去的图会被丢掉）" % (model or "当前模型")
               if blind_line else "当前模型不支持识图")
        if descs and any(descs):
            lines = ["【图%d】%s" % (i + 1, d if d else "（这张没能识别出内容）") for i, d in enumerate(descs)]
            note = ("【这条消息附带 %d 张图片；%s，已借%s把它们逐张转成文字描述如下"
                    "（描述由识图模型生成、非原图；如需看原图请换用支持识图的模型）】\n%s"
                    % (len(imgs), why, ("「%s」" % vname) if vname else "链里的识图模型", "\n".join(lines)))
            converted += sum(1 for d in descs if d)
        elif blind_line:
            # ②'自检确认这条线路收不到图、链里也没有能看图的模型：写给模型看的说明必须说透——图用户**确实传了**，
            #    别再叫用户重新上传（用户云端真机：两次都被要求「补传图片」），也绝不编造图片内容。
            names = [str(x) for x in (m.get("imageNames") or []) if x]
            note = ("【系统说明：用户这条消息确实附带了 %d 张图片%s，但%s，链里也没有能看图的模型可以代看。"
                    "请如实告诉用户：图片已经收到、不用重新上传；这个模型看不了图，请在「模型」里换一个能看图的模型"
                    "（或把能看图的模型加进备用链）后再发这条。绝不要让用户重新上传，也绝不要编造图片内容。】"
                    % (len(imgs), ("（%s）" % "、".join(names[:12])) if names else "", why))
            if status_cb:
                status_cb("「%s」这条线路收不到图片，链里也没有能看图的模型——这次只能按文字回答；"
                          "想让它看图，请在「模型」里换一个能看图的模型。" % (model or "当前模型"))
        else:
            # ②转不成（链里没有识图模型 / 都失败了）：绝不发图块给纯文本模型（防 400），也绝不静默丢——
            #    如实告知有图看不了、给出两条可行路（与转描述上线前逐字一致）。
            note = (
                "【这条消息附带 %d 张图片；当前模型不支持识图，无法读取图片内容"
                "（如需读图，请改用支持识图的在线模型，或在「模型设置」里配置本地 Ollama 识图模型）】" % len(imgs)
            )
        base = m.get("content") or ""
        m["content"] = (base + "\n\n" + note).strip() if base else note
        m["images"] = []  # 纯文本模型一律清掉图片块——绝不把图块发给它。
    return converted
