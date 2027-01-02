# -*- coding: utf-8 -*-
"""主对话子命令（2026-08-23 从 cli.py 等价拆出·方案 4.10 延续）：
cmd_chat——网页对话主循环入口：装配 providers/能力上下文（_wire_capability_contexts）→ 驱动 agent 主循环（run_agent）。
cmd_chat_serve——**常驻工作进程**（首响加速·阶段3·2026-08-24）：复用 Python 启动+全模块加载（每轮省 ~0.4-0.5s 冷启动），
  逐行收 payload、逐轮处理、每轮发 job_done 哨兵；**状态隔离铁律**：每轮前显式重置全部可变全局
  （allow_* 由本轮 payload 显式重设·票据清零·参考图清零·mediaAccess 每轮重装·OWLAGENT_FS_ROOT 经 payload._env 逐轮下发与回收）。
★ mock 缝：_wire_capability_contexts/run_agent 经 cli 命名空间惰性转调（函数内 import·避开 -m 子进程环形双执行），
  测试补丁钉 cli._wire_capability_contexts / cli.run_agent 的既有契约一字不变。
cli.py 在 def main 前原样再导出（build_parser 分发表与既有测试直引 cli.cmd_chat 零改动）。
"""
import argparse  # noqa: F401
import json
import os
import sys

from .cli import _emit  # 事件输出直接复用轻量 cli._emit，不再把 1600 行 cli_studio 拉进常驻对话进程


def _cli_wire_capability_contexts(*args, **kwargs):
    """能力上下文装配经 cli 运行期转调（mock 缝穿透）——惰性导入避开环形。"""
    from . import cli as _cli

    return _cli._wire_capability_contexts(*args, **kwargs)


def _cli_run_agent(*args, **kwargs):
    """agent 主循环经 cli 运行期转调（mock 缝穿透）——同上。"""
    from . import cli as _cli

    return _cli.run_agent(*args, **kwargs)


# —— 成品纪律（T22·2026-09-03；T125 2026-09-05 把「认字数」这把尺搬进 wordcount 族，此处原样再导出）——
import re as _re  # noqa: E402

from . import wordcount as _wc  # noqa: E402  纯 stdlib 族（零依赖·不为纯问答付启动税）

# 用户明确的字数要求：「不少于8000字」「至少1万字」「3000字以上」。只认明确数字，模糊词（详细点/多写点）不算。
# 正则与提取逻辑一个字没改，只是挪进 wordcount 让文档链路与聊天窗同吃**一把尺**（绝不各写一份）。
_WORD_REQ_RE = _wc.WORD_REQ_RE            # 兼容再导出（既有测试/门禁按这个名字看）
_word_count_target = _wc.word_count_target


# —— T115 空回合判定（2026-09-05·模块级纯函数·可单测）——
# 「空回合」＝这一轮既没实打实的正文，也没产物、没工具动作；或者正文只是一句「正在生成…稍候」的空承诺。
# 判宽了会把合法的短回答（「好的」「已确认」）当空回合白烧一次调用，所以三重收窄：无产物 + 无工具事件 +
#（正文为空 或 短到 _EMPTY_PROMISE_MAX 字以内且命中承诺语）。
_EMPTY_PROMISE_MAX = 60  # 承诺语判定的字数上限：超过这个长度就算「有内容」，绝不当空回合
# 只收「明摆着的空承诺」：宽了会把「我这就把三份纪要逐条核对完再交付」这类**短但有实质**的回答误判成空回合，
# 白烧一次模型调用还多一句噪音——故「这就/着手」这类可出现在实质句里的词一律不收。
_PROMISE_RE = _re.compile(r"(正在(生成|制作|处理|准备|写|做)|稍候|稍等|马上(就)?(好|来|给)|请稍|请等)")


def _is_empty_round(answer, seen=None) -> bool:
    """本轮算不算「空回合」（见上）。seen＝本轮见闻账本（products/tools 两个布尔位）。"""
    seen = seen or {}
    if seen.get("products") or seen.get("tools"):
        return False
    body = (answer or "").strip()
    if not body:
        return True
    return len(body) <= _EMPTY_PROMISE_MAX and bool(_PROMISE_RE.search(body))


def _forbidden_from_memory(memory_block):
    """从注入的记忆块里解析**用户自己声明**的禁用短语——只认交付口径段里「不要「XX」这类说辞」那一句式。
    没有交付口径段（存量用户常态）→ 空列表 → 扫描逐字节等同只扫内置清单（零回归）。"""
    out = []
    for m in _re.finditer(r"不要「(.{1,20}?)」这类说辞", memory_block or ""):
        s = (m.group(1) or "").strip()
        if s and s not in out:
            out.append(s)
    return out[:10]


def _reset_chat_round_state() -> None:
    """常驻工作进程每轮前的显式状态重置（阶段3 状态隔离铁律·与 cmd_chat 体内「payload 显式重设」互补）。

    本函数＝**两处会话级清零**（票据/参考图，它们只在 payload 带某字段时才 set，条件分支会漏设）
    ＋ 一句 `tools.reset_round_state()` 做**模块级集中清**。
    ★ 新增任何模块级可变全局，一律去 `roundreset.reset_round_state()` 登记，**别再往这里堆**——
      那边的 docstring 是唯一的「本进程跨轮状态盘点清单 + 刻意不清的白名单」。
    顺序也有讲究：LOGO 必须在 `_wire_capability_contexts` 之前清掉，本轮该推的品牌 LOGO 才推得进来。
    任何一项重置失败都只吞在自己那一组里、绝不连累本轮（宁可漏清也不可把对话打断）。
    """
    from . import tools as _tools

    try:
        _tools.reset_round_state()  # 模块级状态集中重置（清单与白名单见 roundreset.reset_round_state）
    except Exception:  # noqa: BLE001
        pass
    try:
        _tools.set_video_source(None)  # 参考图池/首帧双清（set_video_source(None) 同时清 _VIDEO_SOURCES，见其实现）
    except Exception:  # noqa: BLE001
        pass
    try:
        from .runtime import tool_authorization as _ta

        _ta.set_auth("", [], enforce=False)  # 票据清零（防上轮预授票据漏进无票轮）
    except Exception:  # noqa: BLE001
        pass


def cmd_chat_serve(_args: argparse.Namespace) -> None:
    """常驻对话工作进程（首响加速·阶段3）：stdin 逐行收 JSON payload（单行一条），逐轮处理后发 {"type":"job_done"} 哨兵。

    与一次性 cmd_chat 同一套 cmd_chat 体（run_chat_payload 共享·行为一字不差）；
    每轮：显式重置（_reset_chat_round_state）→ 应用 payload._env（如 OWLAGENT_FS_ROOT，上轮下发的键本轮没有则回收）→ 跑 → job_done。
    起就绪后发 {"type":"worker_ready"}——后端据此知道模块已加载完、可以发第一轮（不再盲等）。
    """
    # 每轮重置都要导入 tools。常驻进程预热时就加载它，让这段冷启动和后端检索并行。
    # 不预先运行重置或绑定上下文，工作区、票据和各项权限仍在收到本轮请求后设置。
    from . import tools  # noqa: F401

    _emit({"type": "worker_ready"})
    applied_env: set[str] = set()
    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except (ValueError, RecursionError):
            req = None
        if not isinstance(req, dict):
            _emit({"type": "error", "error": "请求格式错误"})
            _emit({"type": "job_done"})
            continue
        _reset_chat_round_state()
        env_patch = req.get("_env") if isinstance(req.get("_env"), dict) else {}
        for k in applied_env - set(env_patch):
            os.environ.pop(k, None)  # 上轮下发、本轮没有的键回收（防环境泄漏）
        applied_env = set(env_patch)
        for k, v in env_patch.items():
            try:
                os.environ[str(k)] = str(v)
            except Exception:  # noqa: BLE001
                pass
        try:
            run_chat_payload(req)
        except SystemExit:
            raise  # FatalModelTimeout 等要求退进程的场景（75）原样退出（后端据退出码整轮重跑·与一次性进程同口径）
        except Exception as e:  # noqa: BLE001 单轮异常绝不连累常驻进程与后续轮次
            try:
                _emit({"type": "error", "error": "本轮处理出错：" + str(e)})
            except Exception:  # noqa: BLE001
                pass
        # SystemExit 要让后端收到退出事件。提前发 job_done 会把正在退出的进程标成空闲。
        _emit({"type": "job_done"})


_RELEASE_ATEXIT = {"done": False}


def _release_pressed_keys() -> None:
    """把「还按着没放」的修饰键 / 鼠标键全松开——急停热键回调、回合收尾、进程退出**三处共用这一份**
    （同一逻辑只留一处，免得日后只改一处各漏一截）。

    只认**已加载**的执行层（sys.modules 查一下就走）：本轮压根没操作过电脑就什么都不做——
    绝不为了兜底去冷导入 cexec（首响加速的账），更绝不因为执行层出任何岔子就连累调用它的那条路
    （急停回调、回合 finally、进程退出钩子都在收尾路上，收尾时再炸一次比留着卡键更糟，一律吞掉）。"""
    try:
        ce = sys.modules.get("owlagent_engine.cexec")
        if ce is None:
            return
        ce.release_all_live()
    except Exception:  # noqa: BLE001 清场绝不再抛
        pass


def _arm_release_atexit() -> None:
    """进程退出兜底：把「还按着的键」在进程收摊前放开。装一次即可（幂等），只在本轮真授了「动手」时才装。

    诚实边界（**不夸大**）：视窗上后端 kill 走的是 TerminateProcess——**不可拦截**，atexit 与 SIGTERM
    都跑不到。那条路只有 T114 的「后端先落按轮急停旗、再 kill」这一层：引擎 run_steps 每步前都查旗，
    查到就当场清场——**但落旗与 kill 之间只有微秒级的空当，赶不赶得上不保证**，别当它是保票。
    真正把这条路的风险压到最低的是「按着不放的窗口本来就极短」：软换行的四记原语已合成一步原子发出，
    别的组合键与拖拽也只在一条动作之内按着。本钩子兜的是**正常退出 / 收到可处理信号**那一半。
    signal.signal 只能在主线程装（run_chat_payload 在 cmd_chat 与 cmd_chat_serve 里都跑在主线程）；
    装不上一律静默降级，绝不连累对话。绝不覆盖别人已装的 SIGTERM 处理器（装完仍链式回调它）。"""
    if _RELEASE_ATEXIT["done"]:
        return
    _RELEASE_ATEXIT["done"] = True
    _release_now = _release_pressed_keys              # 三处共用的那一份清场（见其注释）
    try:
        import atexit

        atexit.register(_release_now)
    except Exception:  # noqa: BLE001
        pass
    try:
        import signal
        import threading

        if threading.current_thread() is threading.main_thread():
            _prev = signal.getsignal(signal.SIGTERM)

            def _on_term(signum, frame):
                _release_now()
                if callable(_prev):
                    _prev(signum, frame)                # 绝不吞掉别人已装的处理器
                else:
                    raise SystemExit(143)               # 128+15，与外部 kill 同口径
            signal.signal(signal.SIGTERM, _on_term)
    except Exception:  # noqa: BLE001 非主线程 / 平台不支持 → 静默降级
        pass


def _capability_permit_round(fn):
    from functools import wraps

    @wraps(fn)
    def wrapped(req):
        from .capability_permit import apply_capability_permit, clear_capability_permit

        apply_capability_permit(req)
        from .net import set_model_outbound_policy
        set_model_outbound_policy(req.get("outboundPolicy"))
        try:
            return fn(req)
        except Exception as exc:  # noqa: BLE001 覆盖附件预处理与专家/工具主链的致命重启合同
            from .digest import FatalModelTimeout

            if isinstance(exc, FatalModelTimeout):
                _emit({"type": "recoverable_restart", "error": str(exc)})
                raise SystemExit(75) from exc
            raise
        finally:
            clear_capability_permit()

    return wrapped


@_capability_permit_round
def run_chat_payload(req: dict) -> None:
    """智能体对话主体（cmd_chat 与常驻 cmd_chat_serve 共用·行为一字不差）。"""
    from . import docimages as _di
    _media_ctx = req.get("mediaAccess")
    if _media_ctx is None:
        # 后端给本机/管理员的显式直通文件卡也是可信身份口径；普通公开用户没有这张卡，仍按缺省边界拒绝。
        _permit = req.get("capabilityPermit") if isinstance(req.get("capabilityPermit"), dict) else {}
        _fs = _permit.get("fs") if isinstance(_permit.get("fs"), dict) else {}
        if _fs.get("enabled") is False:
            _media_ctx = {"enforce": False}
    _di.set_media_access(_media_ctx)
    user_messages = req.get("messages") or []
    caller_system = req.get("system")  # 自定义人设(暂无)，身份由引擎三层提示注入
    providers = req.get("providers")
    if not providers:
        if not req.get("baseURL") or not req.get("model"):
            _emit({"type": "error", "error": "缺少 baseURL 或 model"})
            return
        providers = [
            {
                "type": req.get("type"),
                "baseURL": req.get("baseURL"),
                "apiKey": req.get("apiKey"),
                "model": req.get("model"),
            }
        ]

    # 专模只处理本轮引文。走实时翻译协议及同一出站策略，不初始化工具、专家和长文续写。
    spec = providers[0].get("translation") if len(providers) == 1 else None
    if isinstance(spec, dict) and spec.get("text") and spec.get("target"):
        from .cli_voice import _do_translate
        _, error = _do_translate(
            {"providers": providers, "text": spec["text"], "target": spec["target"]},
            on_delta=lambda text: _emit({"type": "delta", "text": text}),
        )
        if error:
            _emit({"type": "error", "error": error, "transient": False})
        else:
            _emit({"type": "usage", "model": providers[0]["model"], "fallback_hop": 0})
            _emit({"type": "done"})
        return

    # ★ 能力上下文装配（对话与 RPA 回放共用一份——媒体五类模型/品牌LOGO/工具覆盖/数据集/模型链）：
    #   抽成 _wire_capability_contexts，改一处两路同时生效（用户 2026-08-16「RPA 可调用全部能力」）。
    _cli_wire_capability_contexts(req, providers)
    # 本轮是不是“设计/海报会话”——据**用户本轮的实质请求**判定（用户 2026-07-05 真机：批量「设计100张…完全不同风格海报」，
    #   对话模型给个别张写的 prompt 没带「海报」字样 → 那几张漏套品牌、LOGO 中途没放上）。把“是不是设计任务”从
    #   “模型给单张的转述”上抬到“本轮用户请求”这一层：整轮是海报会话，则每张出图都稳定套品牌 / 放 LOGO（见 brandstyle.is_design_context）。
    #   「继续 / 接着画」这类承接口令会继承上一条实质请求的意图，续写批次同样不掉 LOGO；非设计会话（画只猫）逐字节零回归。
    _user_texts = [m.get("content") for m in user_messages
                   if (m.get("role") or "user") == "user" and isinstance(m.get("content"), str)]
    from . import brandstyle as _bs  # 会话级设计上下文（品牌装配本身在共用函数 _wire_capability_contexts 里已做）
    _design_session = _bs.session_design_from_texts(_user_texts)
    _bs.set_session_design(_design_session)
    # 批量出图目标张数（同一套「最新实质请求」口径）：模型做几张就停时，agent 据此自动接着做完、不必用户反复催
    #   （用户 2026-07-05 真机：让 AI 连续设计 95 张海报，做一两张就自停）。非批量出图请求＝0，agent 绝不接续＝零回归。
    #   T122 改走 batch_target_from_messages：多认「一共 67 张图片」「再来 20 张」这类**纯数量补充语**
    #   （前者绝对覆盖、后者在原目标/已产之上加 N）；没有补充语时它与 batch_design_target_from_texts 逐字节同值。
    _bt, _bts = _bs.batch_target_with_source(user_messages)   # 目标 + 「认自哪一句」（催办附出处·2026-09-30 F-10）
    _bs.set_batch_target(_bt, _bts)
    _bs.set_batch_made(0)          # 每轮显式复位「本批已出张数」共享格（缺省 0＝达标闸不生效＝零回归；常驻工作进程跨轮不污染）
    _bs.set_last_image_error("")   # 同上：上一轮的出图失败原因不带进这一轮
    # ★本会话设计约定（2026-08-30 真机痛点：同一对话里「标题居中，别被LOGO盖住」连说 5 遍——纠偏只影响眼前那张、
    #   下一张又忘）。把用户给过的设计纠偏攒起来，tool_make_image 每张 prompt 都带上：说一遍就管到本会话最后一张。
    _bs.set_design_notes(_bs.design_notes_from_texts(_user_texts))

    # ★多图角色标签（T123-c）：一次传多张图时分清哪张是哪张——「背景图 + 公司logo.png」过去会把**背景图**当 LOGO
    #   贴上去（后端 resolveLogo 取的是 images[0]）。这里按前端随消息带来的 imageNames（与 images 同下标）+ 透明底/
    #   尺寸把角色判出来，做三件事：①存进角色池供 make_image 按角色取图；②高置信的 LOGO 覆盖 payload.logo；
    #   ③把角色旁注并进正文（**只注一次、各条通道自动都带上**）。**必须在 enrich 之前**——enrich 会把 office 内嵌图
    #   追加进 images，那之后下标就跟 imageNames 对不上了。只有一张图＝今天的语义，一个字都不改。
    _last_user_msg = next(
        (m for m in reversed(user_messages) if isinstance(m, dict) and (m.get("role") or "user") == "user"), None)
    _img_roles = []
    try:
        from . import tools as _tr0

        _lu_imgs = (_last_user_msg.get("images") or []) if _last_user_msg else []
        if len(_lu_imgs) >= 2:
            _img_roles = _tr0.infer_image_roles(_last_user_msg.get("imageNames") or [], _lu_imgs)
        _tr0.set_uploaded_image_roles(_lu_imgs, _img_roles)  # 无图/单图＝置空，绝不把上一轮的角色带过来
        if _img_roles:
            # ①高置信的 LOGO 覆盖 payload.logo：后端只会把 images[0] 当 LOGO 递过来，多图时那多半是背景图。
            #   置信度不足时**不覆盖**、原样回落 payload.logo（绝不因为判不准就变成"没有 LOGO"）。
            #   外部四通道与定时任务本来 logo=null（压根没有 LOGO 能力），这一改它们也白捡「传了 LOGO 就能贴」。
            _lg = next((r for r in _img_roles if r.get("role") == "logo" and r.get("confident")), None)
            if _lg is not None:
                _li = _img_roles.index(_lg)
                _du = _lu_imgs[_li]
                if isinstance(_du, str) and _du.startswith("data:image"):
                    import base64 as _b64m

                    from . import ppt_assets as _pa

                    _pa.set_logo(_b64m.b64decode(_du.split(",", 1)[-1]))
                    _bs.mark_logo_pushed(False)  # 这是用户本轮上传的真 LOGO，不是品牌标准 LOGO
            # ②角色旁注并进正文（一次注入、各条通道全覆盖；全判不出角色就一个字都不加）
            _note = _tr0.image_roles_note(_img_roles)
            if _note and _last_user_msg is not None:
                _base = _last_user_msg.get("content") or ""
                _last_user_msg["content"] = (_base + "\n\n" + _note).strip() if _base else _note
    except Exception:  # noqa: BLE001 角色推断失败＝没有角色（回落今天的行为），绝不阻断对话
        pass

    # 各类文件都要能识别（用户 2026-06-20 真机：上传 PDF/PPT/Word/Excel/txt… 模型却说"读不到"）：
    # 对话里「只带原始字节(dataUrl)、前端没抽出 text」的文档附件，进主循环前就地补抽——
    #   · 文字 → 注入 f["text"]（各通道都吃、并参与下面 condense_media 的翻译/归纳分流）；
    #   · office 内嵌位图 → 挂到该条消息 images（各通道都当图看，用户要的「图片」一并读到）。
    # PDF 走 Anthropic 通道原生 document 块（文字+图片+版式一起读，纯抽会丢图，见 anthropic_chat）；**本轮主通道没有
    #   原生 PDF 直读能力时**（openai 兼容/ollama）才就地抽字——否则那份 PDF 到它那儿只剩一句「无法读取其内容」。
    _channel = ((providers[0] or {}).get("type") if providers else None)  # 本轮主通道类型（PDF 抽字分流用）
    try:
        from . import tools as _t0

        _t0.enrich_attachments_in_messages(user_messages, channel=_channel)
    except Exception:  # noqa: BLE001 附件兜底抽取失败绝不阻断对话（最坏退回"仅文件名"提示）
        pass

    # ★附件已读回执（T123-a）：传了文件却只看见模型开口答，没人知道它到底读到没有、读到多少字——进主循环前
    #   就把「哪几个附件读到了、各多少字」如实播报一句。四条外部通道与定时任务共用 run_chat_payload，这一处发即全通道生效。
    #   位置刻意在 condense_media（会把超长附件文字换成提炼稿、且可能真调模型）**之前**——那之后再数字数就不是"读到多少字"了，
    #   也保证这句必定出现在本轮第一次模型调用之前。
    try:
        _rcpt, _rcnt = _t0.attachment_receipt_lines(user_messages)
        if _rcpt:
            _emit({"type": "status", "text": _rcpt})
    except Exception:  # noqa: BLE001 回执渲染失败绝不阻断对话
        pass

    # 超长/多文件转写：进主循环前先"分段归纳"——把过长的附件转写压成结构化纪要，
    # 避免几十万字一股脑塞爆模型上下文导致整体失败（用户 2026-06-11）。归纳进度作 status 事件实时显示。
    try:
        from . import digest

        digest.condense_media(
            providers, user_messages, lambda t: _emit({"type": "status", "text": t})
        )
    except Exception as exc:  # noqa: BLE001 普通归纳失败退回原文；致命超时不得吞掉
        if getattr(exc, "process_restart_required", False):
            raise
        pass

    # 纯文本模型（如 DeepSeek 文本系）看不了图 → **先借回退链里配着的识图模型把每张图转成文字描述并入正文**，
    # 让任何模型都能"读懂"图片；链里没有识图模型/转不成才退回那句诚实说明。只对确定不识图的模型生效、视觉模型一律不动。
    # 借了谁必须**点名**播报（绝不让用户以为是主模型自己看的、也绝不偷偷换家计费）。
    try:
        from . import imagedesc

        _m_desc = imagedesc.describe_images_for_textonly(
            providers, user_messages, status_cb=lambda t: _emit({"type": "status", "text": t})
        )
        if _m_desc:
            _vp = None
            try:
                from . import visiondesc as _vd

                _vp = (_vd.pick_vision_providers(providers) or [None])[0]
            except Exception:  # noqa: BLE001
                _vp = None
            _vn = str(((_vp or {}).get("model")) or "").strip()
            _emit({"type": "status", "text": (
                "当前模型不识图，已借「%s」把 %d 张图转成文字描述并入正文。" % (_vn, _m_desc) if _vn
                else "当前模型不识图，已把 %d 张图转成文字描述并入正文。" % _m_desc)})
    except Exception as exc:  # noqa: BLE001 普通识图兜底失败不阻断；致命超时不得吞掉
        if getattr(exc, "process_restart_required", False):
            raise
        pass

    # 精准线索凭据（找企业老板/KP电话工具）：后端注入 payload.bigdata（仅当用户配了且启用 AI大数据）；
    #   没注入则「查企业KP联系方式」工具不暴露给模型（普通对话零影响）。
    from . import tools as _tools
    # 逐段全文转换（transform_document：整本翻译/校对/润色/逐字规整）几万几十万字慢，把每段进度作 status 实时播报。
    _tools.set_task_progress(lambda t: _emit({"type": "status", "text": t}))
    # 长任务结构化事件通道（用户 2026-08-08「彻底根治对话窗口长任务卡死」）：对话版「整理成知识库」等可断点续做的长任务
    #   在动模型前经它 emit {type:"kb_resumable",…}，让后端无进展看门狗认出「可自动有界续做」（重开引擎从盘上断点接着炼），
    #   而非把它当普通对话作业杀了报错让用户重发。原样 _emit 到 stdout（后端 handleLine 拦截、纯服务端标记、不转发前端）。
    _tools.set_task_event(lambda ev: _emit(ev))
    # 用户当前明确要的文件格式 → 注入为权威格式，模型选错（如做PPT被做成Word）时由 make_document 强制纠正（用户 2026-06-15）。
    _last_user = ""
    for _m in reversed(user_messages):
        if (_m.get("role") or "user") == "user" and (_m.get("content") or "").strip():
            _last_user = _m["content"]
            break
    # 2026-08-03 改走统一识别函数：只认指令性说法、混合批量不强制（旧全文搜 ppt 曾把 34 个表格全压成 pptx）
    _fhint = _tools.detect_user_format_hint(_last_user)
    _tools.set_user_format_hint(_fhint, _tools.detect_user_format_hint_ex(_last_user)[1] if _fhint else "")  # 带上命中的原话（回执引用）
    # 交付偏好（T127）：后端把它渲成记忆块里固定一行；这里用 prompt 的**同一把**解析器取出来，供 make_document 回执
    #   （首次提示）与收尾兜底（agentdraft._user_doc_request）当默认值。没有＝None＝逐字节零回归。
    from .prompt import parse_delivery_preference as _parse_dp

    _tools.set_delivery_preference(_parse_dp(req.get("memory")))
    _tools.set_round_memory(req.get("memory"))  # remember 回执认「已有同样一条」（每轮重设·2026-09-27 本机自检 F-11）
    # ★T125 字数/页数目标（2026-09-05）：用户原话里的「不少于 N 字」「14 页 PPT」注成本轮模块变量，
    #   供 make_document / transform_document 当**默认值**（模型自己填了 target_words/target_pages 永远优先）。
    #   ① 与下面聊天窗的自动补写层同吃 wordcount 那一把尺（绝不各写一份正则）；
    #   ② 交付口径记忆（T121）里长期写着的「不少于 N 字」经**同一入口**补进来——但它**只作文档链路的默认篇幅**，
    #      绝不参与聊天窗的自动补写判定（否则一句「今天几号」也会被逼着写一万字＝误触）。
    from .agentthink import _strip_think
    _plan_cont = req.get("plan_continuation") is True
    _tgt_now, _pages_now, _already_written = _wc.draft_targets(user_messages, plan_continuation=_plan_cont)
    _tgt_mem = _wc.word_count_target([req.get("memory") or ""])
    _tools.set_word_target(_tgt_now or _tgt_mem)
    _tools.set_page_target(_pages_now)
    _tools.clear_doc_gap()  # 本轮差额账清零（一次性进程天然干净；常驻工作进程靠 roundreset + 这一处双保险）
    # "AI 自建定时任务"工具：仅网页对话开（payload.allow_scheduling），网关侧不开——避免无法落库却谎称已安排。
    _tools.set_scheduling(bool(req.get("allow_scheduling")))
    # ★T142 已有定时任务简表（后端下发·只名/计划/去向）：让 create_scheduled_task 的回执当场说真话——
    #   已有同样任务就直说「已有」，绝不再谎称"已登记"。没下发 → 空表 → 回执逐字回到从前（零回归）。
    _tools.set_scheduled_tasks(req.get("scheduled_tasks"))
    # 无人值守耐心档（用户 2026-08-12「API 不稳定任务就失败」）：payload.unattended=true（定时任务/外部通道）→
    #   连接重试 12→24 轮、就地重连 4→8 次——没人在旁边重发，一次 API 抖动就判死＝任务失败；网页对话不传＝有人档（零回归）。
    #   只拉长重试耐心，绝不动任何安全闸。
    from . import agent as _agent_mod
    _agent_mod.set_unattended(bool(req.get("unattended", False)))
    # 首响加速⑥（《首响加速升级优化方案》主张⑤）：首事件前的连接重试不再静默——限流/抖动退避前给用户发实况状态
    #   （只在事件流上下文注入；其余引擎调用方不设钩子＝旧静默行为一字不变）。
    _agent_mod.set_retry_event_hook(lambda text: _emit({"type": "status", "text": text}))
    _tools.set_unattended(bool(req.get("unattended", False)))  # 无人值守：propose_plans 出编号文字列表而非卡片（没人点卡）
    # ★T109 篇18 §7.2「无人在场更严」接线（2026-09-05）：后端两条无人值守负载（jobs/executor.ts、
    #   channels/gateway-reply.ts）早就带着 unattended:true，引擎侧却从没有人调过 set_attended——
    #   tools._ATTENDED 于是恒为缺省 True，csafety.resolve_attendance / cplan / cmdtools / 浏览器后果闸
    #   四处写好的「无人会场直接拒」在真机上全程是死代码。本行把电源接上。
    #   与上面 set_unattended 是**两件事**、绝不合并成一个开关：unattended＝没有前端界面（卡片投不出去，是投递属性）；
    #   attended＝有没有人能当场点头（是安全属性）。
    #   零回归：网页对话不传 unattended ⇒ 恒为有人在场，今天的体验逐字节不变；受影响的只有定时任务与四条外部通道，
    #   而那两条路的 allow_shell / allow_operate_act / allow_browser 本来就全是关的——纯粹是纵深防御多加一道。
    #   每轮由本行**无条件**重设、缺省 True（＝交互会话）；常驻工作进程另有 reset_round_state 集中清，双保险
    #   （与下面 confirmed_shell / confirmed_operate 同一写法）。绝不写成 if 包裹，否则上一轮的值会串到下一轮。
    _tools.set_attended(not bool(req.get("unattended", False)))
    # "AI 自建技能"工具：全通道开（payload.allow_skill_creation）——技能落库由有用户上下文的后端据 skill 事件完成。
    _tools.set_skill_creation(bool(req.get("allow_skill_creation")))
    # 篇18·只读文件能力（列目录/读文件）：**后端按用户权限显式授予**——payload.allow_fs_read（网页对话按 files 权限；外部通道/定时一律不传＝默认 false）。
    #   **不再回落 allow_scheduling**（曾是过渡期写法）：原回落假设"外部通道不开 scheduling"，但个人微信/官方网关为开放"AI 自建定时任务"已置
    #   allow_scheduling=true → 回落会把"读文件"顺带漏给无人值守的外部通道（一条微信消息/被注入的转发内容就能让模型读任意文件回传＝泄密）。
    #   与下面的 shell 一致：必须后端显式授予才开（§7.9）。缺省 False＝安全。
    _tools.set_fs_read(bool(req.get("allow_fs_read", False)))
    # 2026-09-25 自检 F-21：本轮是不是方案卡倒计时自动补齐的（用户没亲手选）——是则要花钱的操作先问。每轮无条件重设
    _tools.set_auto_plan_turn(req.get("messages") or [])
    # 篇18·写文件能力（write_file/edit_file/delete_file）：**独立、更高的权限位**——payload.allow_fs_write（网页对话按 terminal 权限；外部通道/定时一律不传＝默认 false）。
    #   硬护栏（越界/敏感拒写、删进回收站）始终在；风险分级由模型判断、无风险自动执行——**外部通道没有确认卡兜底，更不能开**。
    #   **同样不再回落 allow_scheduling**：否则微信/网关一条消息就能让模型写/删本机文件（无人值守、可被注入），与 §7.9/§7.10「外部通道默认不授予高危工具」直接冲突。
    _tools.set_fs_write(bool(req.get("allow_fs_write", False)))
    # 篇18 §4.1·终端跑命令能力（run_command）：**最高危之一**——后端传 payload.allow_shell（默认关、仅管理员/被授予 terminal 权限的角色）。
    #   **不回落网页信号**：必须后端显式授予才开（§7.9）。无确认闭环阶段：只自动执行"只读/安全"白名单命令、其余按需确认（安全闸在 tools/fsafety）。
    _tools.set_shell(bool(req.get("allow_shell", False)))
    # ★ 自修改模式（用户 2026-07-31 明令「让 owlagent 自己改自己·带护栏」）：后端仅对**管理员**置
    #   payload.selfModify=true 时才开——开后产品代码目录可写（密钥/用户数据仍焊死），配三代备份/一键还原/
    #   改完跑测试/提示重启的护栏链。缺省 False＝产品自身仍是写红线（零回归）。
    from . import fsafety as _fs

    _fs.set_self_modify(bool(req.get("selfModify", False)))
    # ★ 中途补充（用户 2026-07-31「随时补充不打断」）：本作业 id——引擎逐轮去 steers/<id>.jsonl 读用户补充。
    _tools.set_job_id(req.get("job_id") or "")
    # 篇18 §6·操控内置浏览器（browser）：后端传 payload.allow_browser（默认关、仅管理员·网页对话）。经同机内部令牌驱动后端独立浏览器；只 open/read/scroll。
    _tools.set_browser(bool(req.get("allow_browser", False)))
    # RPA 运行汇总（rpa_run_status·纯只读）：后端显式授予才开（网页对话仅管理员；外部通道网关白名单即主人）。缺省 False＝不暴露。
    _tools.set_rpa_status(bool(req.get("allow_rpa_status", False)))
    # 篇19·操作电脑·**只读半**（看窗口 list_windows / 认控件 list_elements）：后端按用户/角色显式授予 payload.allow_operate（默认关）。
    #   这两个只看不动（绝不碰鼠标键盘）；与 shell/fs_write 同理**不回落任何网页信号**——必须显式授予才开，缺省 False＝安全（外部通道一律不传＝不暴露）。
    #   真动手（点击/打字）是另一条要走确认闸的路、日后单独授予，不在本开关里。
    _tools.set_operate(bool(req.get("allow_operate", False)))
    # 篇19·操作电脑·**动手半**（真点击/打字/按键 operate_computer）：**比只读半更高危、单独授予**——payload.allow_operate_act（默认关）。
    #   与 allow_operate（看屏幕那半）分开：授了眼睛不等于授了手。同理**不回落任何网页信号**，外部通道一律不传＝不暴露。
    #   即便开了，改动类动作仍逐个走确认闸（下面的 confirmed_operate）；硬红线（急停/敏感落点/危险快捷键/打字密钥）在安全链里拦死。
    _tools.set_operate_act(bool(req.get("allow_operate_act", False)))
    # 篇18 §7.2 确认闭环：后端"校验用户已点确认"后，把那条命令原文经 payload.confirmed_shell 带回——run_command 见到完全一致的命令就执行（灾难级仍拒）。
    #   绝不据网页/文件/外部消息内容设置（注入防护）；每轮由本行无条件重设、缺省 None
    #   （常驻工作进程亦然：reset_round_state 集中清 + 本行显式重设，双保险）。
    _tools.set_confirmed_shell(req.get("confirmed_shell"))
    # 篇19·操作电脑·动手·确认闭环：后端"校验用户已点确认"后，把确认那一步操作的**指纹**经 payload.confirmed_operate 带回——
    #   operate_computer 见到指纹一致的动作才真按（与 confirmed_shell 同一个道理；敏感/灾难落点仍拒）。同样绝不据网页/文件/外部消息设置；每轮由本行无条件重设、缺省 None（常驻进程同上双保险）。
    _tools.set_confirmed_operate(req.get("confirmed_operate"))
    # 工具/插件纳管（用户 2026-07-04）：后端按「当前角色」下发本轮要**关掉**的内置工具名（payload.disabled_tools）。
    #   缺省/空＝不关任何工具（零回归）。只做减法：把这些名字从暴露给模型的工具清单里剔除；绝不放开任何被上面 allow_*/媒体配置关着的工具（安全先行）。
    # 快通道（阶段2·固定前缀模块化·用户 2026-08-24 批准）：payload.fastLane=true → 本轮核心提示+不暴露工具。
    _tools.set_fast_lane(bool(req.get("fastLane")))
    # 后台纯文字加工（2026-09-18·payload.plainText）：技能匹配判定、知识库批量整理、群聊摘要这类系统内部调用——
    #   一件工具不给、提示词只留一句「按要求直接出结果」（prompt.PLAIN_TEXT_NOTE），每次少喂模型约 6 万字；
    #   收尾那几道给真人看的补丁（套话清洗与「自查」尾注、字数补写、空回合代答）一概不做，结果原样交回调用方。
    #   每轮随上一行无条件重设（常驻工作进程不会把上一轮的档位带进下一轮）。
    if req.get("plainText"):
        _tools.set_fast_lane("plain")
    _tools.set_disabled_tools(req.get("disabled_tools"))
    if _design_session:
        _tools.set_disabled_tools(set(_tools._DISABLED_TOOLS) | {"coding_plan"})
    from . import rpatools as _rpatools  # 对话里的 RPA 工具与面板同一个工作区（2026-09-23）：每轮无条件重设，缺省＝本机/管理员工作区
    _rpatools.set_rpa_workspace(req.get("rpa_ws"))
    from .prompt import set_on_demand_skills as _set_od_skills  # MEM-01：本轮只列了名字的技能全文（load_rules 取）

    _set_od_skills(req.get("skills_on_demand"))
    from .prompt import set_on_demand_memory as _set_od_memory  # 这一轮先没展开的敏感记忆全文（2026-09-25 自检 F-09·load_rules 取）

    _set_od_memory(req.get("memory_on_demand"))
    from .prompt import set_meta_turn as _set_meta  # 检查 / 测试系统本身的一轮：带着角色也用平实口吻（2026-09-26 自检 F-09④）

    _set_meta(req.get("messages") or [])
    _tools.set_checkup_grant(req.get("checkup_grant"))  # 系统体检的票（2026-09-27）：每轮无条件重设，只有管理员那一轮有
    _tools._kbsearch.set_kb_grant(req.get("kb_grant"))  # 干活中途查知识库的检索票（2026-09-21）：每轮无条件重设，缺省空＝两件工具不暴露
    _src_imgs = req.get("sourceImages")
    if isinstance(_src_imgs, list) and _src_imgs:
        _tools.set_video_sources(_src_imgs)
    else:
        _tools.set_video_source(req.get("sourceImage"))
    # 兜底（用户 2026-08-02 真机「右键抠图提示找不到图片」）：后端没带 sourceImage 时，从消息里翻最近一张图——
    #   用户本条消息带的图优先（前端右键抠图已把图随消息发出），cutout_image 据此拿源图。
    _all_imgs = []
    for _mi, _m in enumerate(req.get("messages") or []):
        for _im in (_m.get("images") or []):
            if isinstance(_im, str) and _im.startswith("data:image"):
                # from 标记（2026-09-01·「改刚生成的那张」）：后端会按改图意图把最近一张 AI 产出图注入
                # assistant 消息——改图源图据此可辨「用户上传图 vs AI 生成图」（edit_image 源图解析用）。
                _all_imgs.append({
                    "b64": _im.split(",", 1)[-1],
                    "mime": (_im[5:].split(";", 1)[0] or "image/png"),
                    "from": "ai" if _m.get("role") == "assistant" else "user",
                    "msg": _mi,  # 第几条消息：出图参考图「本条没带图就用上一条带图的消息」按它分组
                })
    _tools.set_conv_images(_all_imgs)  # 本对话全部图片（抠图「指定第几张」用）
    if not req.get("sourceImage") and not (isinstance(_src_imgs, list) and _src_imgs):
        for _m in reversed(req.get("messages") or []):
            _imgs = _m.get("images") or []
            if _imgs and isinstance(_imgs[-1], str) and _imgs[-1].startswith("data:image"):
                _b64 = _imgs[-1].split(",", 1)[-1]
                _mime = (_imgs[-1][5:].split(";", 1)[0] or "image/png") if _imgs[-1].startswith("data:") else "image/png"
                _tools.set_video_source({"b64": _b64, "mime": _mime})
                break
    # MCP：连接用户「已启用」的外部 MCP server（payload.mcp）、把其工具动态暴露给模型；无启用则零影响。
    #   每个 server 的连接状态/工具数经 mcp_status 事件回传后端记入面板（诚实展示连没连上）。对话结束 finally 里 stop_mcp 释放子进程。
    try:
        for _st in _tools.set_mcp_servers(req.get("mcp")) or []:
            _emit({"type": "mcp_status", **_st})
    except Exception:  # noqa: BLE001
        pass

    # 篇19·操作电脑·全局急停热键：动手半（allow_operate_act）开着的这一回合里，武装一个系统级热键（默认 Ctrl+Alt+Esc）——
    #   操作电脑时焦点在被操作的程序上、不在浏览器里，「停止生成」要先切回浏览器才点得到；全局热键无论焦点在哪按下即生效，
    #   把 csafety 急停旗标竖起来 → 真按路径（crun 闸三 + cexec 逐步）下一关即收手。安装本体在 desktop_guard（与 RPA 回放共用）；
    #   装不上会告诉用户、绝不抛、绝不连累对话；回合结束 finally 里拆除。
    # 急停按轮复位（T114）：上一轮踩下的刹车不该拦住这一轮的新指令——用户发新消息本身就是新的同意。
    #   同轮内 request_stop 之后仍判停（「踩了刹车必须人工松开」一字不改）；绝不碰任何旗文件。
    try:
        from . import csafety as _csafety_round

        _csafety_round.begin_round(req.get("job_id") or "")
    except Exception:  # noqa: BLE001 急停复位失败绝不阻断本轮
        pass
    _panic = None
    if bool(req.get("allow_operate_act", False)):
        from . import desktop_guard

        _panic = desktop_guard.arm(lambda text: _emit({"type": "status", "text": text}))  # 没装上会如实告诉用户改点网页停止

    # 把智能体事件转成前端约定的线协议：text→delta，其余原样透传。
    #   req.skills：用户「已启用技能」提示块（后端 skills.renderBlock 注入），让 AI 复用用户定义的工作流。
    # 项目说明（用户给这个项目的长期约定）：在就并进系统提示——**纯问答（本轮不调用任何工具）的轮次也照样遵守**；
    #   注过就置 _README_INJECTED（工具回执那条注入通道自动闭嘴，绝不一轮注两遍；回执通道保留作「项目根后段才认得出」的兜底）。
    try:
        _readme = _tools._project_readme_brief()
        if _readme:
            caller_system = (caller_system + "\n\n" if caller_system else "") + _readme
            _tools._README_INJECTED["done"] = True
            _emit({"type": "status", "text": "已加载「项目说明.md」（本项目的长期约定）"})  # 让用户看得见规矩生效中
    except Exception:  # noqa: BLE001 注入只是增强，绝不连累主流程
        pass
    # ⭐ 能力自知（用户 2026-08-15 目标）：payload.capabilityBrief＝九大类能力插件总览（后端按当前用户真实状态组装），
    #   并进系统提示让模型知道自己有什么、各是什么型号、主动精准使用；没配的能力如实说怎么配、绝不假装能用。
    _capbrief = req.get("capabilityBrief")
    if isinstance(_capbrief, str) and _capbrief.strip():
        caller_system = (caller_system + "\n\n" if caller_system else "") + _capbrief.strip()
    # RWR-S02 工具授权票据：payload.toolAuth = {run_id, tickets[], enforce}——把本 Run 的预授票据
    # （后端只下发摘要）与强制开关注入引擎；高风险工具在 run_tool 分派前过闸（拒绝＝不执行）。
    try:
        _ta_cfg = req.get("toolAuth")
        if isinstance(_ta_cfg, dict):
            from .runtime import tool_authorization as _ta
            _ta.set_auth(
                _ta_cfg.get("run_id") or req.get("job_id") or "",
                _ta_cfg.get("tickets") or [],
                enforce=bool(_ta_cfg.get("enforce")),
            )
    except Exception:  # noqa: BLE001 注入失败不连累对话
        pass

    try:
        # 快通道「答到一半发现要工具」自动升级（2026-09-01 云端真机：分类器把「设计一张品牌宣传海报」误判轻问答，
        #   用户收到「当前是轻量问答模式，不能生成图片」还得自己重发）：模型按 FAST_LANE_NOTE 以「这条需要完整功能」
        #   收尾时 → 本轮自动关快通道、整轮用完整功能重跑——用户无感、无需重发，误判自愈。
        #   配套：快通道的收尾标记本身**不进对话**（尾部暂扣 24 字；判定升级就丢弃标记段，只留它前面那句人话）。
        # T115 轮末守卫账本：本轮到底有没有「实打实的产出」。只记类型、绝不记内容。
        _seen = {"products": _plan_cont and req.get("plan_has_product") is True, "tools": False,
                 "error": "", "status": "", "open_plan": False}
        from . import prompt as _prompt_mod
        from . import agenttextcall as _tcx  # 快通道里模型把工具调用写成文字＝这条要用工具（2026-09-26 云端微信真机）
        _answer_parts = []            # 模型吐出来的原始草稿（字数核对/空回合判定用）
        _emitted_parts = []           # 真正发出去的（已就地清掉套话的）文本——最终成稿以它为准
        _stripped_all = []            # 本轮就地清掉的套话短语（收尾如实报）
        _plain = _tools.is_fast_lane() == "plain"  # 后台纯文字加工：结果原样交回（见 set_fast_lane 那几行）
        _fast_lane_on = bool(req.get("fastLane")) and not _plain
        from .toolheartbeat import hidden_stream_progress
        _held_progress = hidden_stream_progress()
        _hold_mark = _fast_lane_on
        _tail = ""
        _held = []
        _pending_done = None

        def _feed(s, final=False):
            """普通正文立即发。只保留可能跨块的标记、待判定的工具调用和待清洗的短语。"""
            nonlocal _tail
            if _held and not final:
                _held_progress(s)
                _held.append(s)  # 代码示例或工具参数可能很长，只在收尾时拼接一次
                return
            if final:
                s = "".join(_held) + s
                _held.clear()
            data, _tail = _tail + s, ""
            if not data:
                return
            if not final and not _plain:
                keep = _prompt_mod.pending_prefix(data, _hold_mark)
                if _hold_mark:
                    pos = data.find(_prompt_mod.FAST_LANE_ESCALATION_MARK)
                    if "<" in data:
                        tool_pos = _tcx.opener_at(data)
                        if tool_pos >= 0 and (pos < 0 or tool_pos < pos):
                            pos = tool_pos
                        keep = max(keep, _tcx.partial_len(data))
                    if pos >= 0:
                        _held.append(data[pos:])
                        data, keep = data[:pos], 0
                if keep:
                    data, _tail = data[:-keep], data[-keep:]
            out, hit = (data, ()) if _plain else _prompt_mod.strip_forbidden(data)
            for ph in hit:
                if ph not in _stripped_all:
                    _stripped_all.append(ph)
            if out:
                _emitted_parts.append(out)
                _emit({"type": "delta", "text": out})

        def _drain_tail():
            _feed("", final=True)

        def _pump_events():
            nonlocal _pending_done
            _pending_done = None
            for ev in _cli_run_agent(providers, user_messages, caller_system, req.get("memory"), req.get("skills")):
                if ev.get("type") == "text":
                    t = ev.get("text", "")
                    _answer_parts.append(t)
                    _feed(t)
                else:
                    _t0 = ev.get("type")
                    if _t0 == "usage":
                        # T146 记账事件：纯服务端信号——原样透给后端记台账，但**绝不动 _seen**
                        # （它是「有没有产物/工具/错误」的判据，记账若被当成产出，空回复兜底会当场失灵），
                        # 也不惊动正文暂扣（不 drain）：它跟用户看到的字一个都不相干。
                        _emit(ev)
                        continue
                    if _t0 == "done":
                        # 升级、补写、空答重试和成稿自查结束后，只发送最终一次完成事件。
                        _pending_done = ev
                        continue
                    if _t0 == "error" and _hold_mark:
                        # 已完成的正文（包括跨分片暂扣的尾字）必须先于中断提示送达。
                        # 未执行的升级标记、工具调用留在本轮，不能作为恢复后的回答。
                        if _held:
                            held = "".join(_held)
                            if _prompt_mod.FAST_LANE_ESCALATION_MARK in held or _tcx.interrupted_call(held):
                                _held.clear()
                        _drain_tail()
                    elif not _hold_mark:
                        _drain_tail()  # 正文先发完再发这个事件（次序不变·done 恒最后）
                    _t = ev.get("type")
                    if _t in ("file", "image", "video", "docs", "pending3d", "local_model_deploy"):
                        _seen["products"] = True
                    elif _t in ("tool", "tool_result"):
                        _seen["tools"] = True
                    elif _t == "coding_plan" and isinstance(ev.get("steps"), list):
                        # 与后端 openStepsOfPlan 保持一致。分批执行期间只更新进度，最后再核对全文。
                        _seen["open_plan"] = any(
                            isinstance(step, dict) and (step.get("status") or "") in ("", "pending", "doing", "unchecked")
                            for step in ev["steps"]
                        )
                    elif _t == "error":
                        _seen["error"] = str(ev.get("error") or ev.get("reason") or "error")
                    elif _t == "status":
                        _seen["status"] = str(ev.get("text") or "")
                    _emit(ev)

        _pump_events()
        if _fast_lane_on and not _seen["error"]:
            _ans = "".join(_answer_parts)
            from .prompt import FAST_LANE_ESCALATION_MARK as _MARK
            if _MARK in _ans or _tcx.leaked(_ans):  # 以那句话收尾，或在结尾写出了工具调用（它本轮没有工具可用）→ 都是要完整功能
                _tail = ""
                _held.clear()
                # ★Z-01（2026-09-11 真机：升级重跑把快通道的半截拒绝话术腰斩焊在成稿里——「…我这一轮没法执<think>」）：
                #   已流出去的半截是没法收回重写的，唯一干净的做法是显式发一个 turn_reset 事件——
                #   后端落库拼装（assembleAssistantReply）与前端气泡（onTurnReset）见到它就把本轮已发的正文作废重排，
                #   用户只看到这句状态提示 + 重跑后的完整答复，不再看到断头话。
                _emit({"type": "turn_reset"})
                _emit({"type": "status", "text": "这条需要完整功能，已自动切换、正在重新处理…"})
                _tools.set_fast_lane(False)
                _answer_parts.clear()
                _emitted_parts.clear()   # 升级重跑：清掉「被丢弃的那段」的成稿与自查账，绝不串到重跑稿里
                _stripped_all.clear()
                _hold_mark = False                       # 重跑即完整通道：事件前照常抢发正文
                _pump_events()
        _drain_tail()
        # ★成品纪律·自动补写（T22·2026-09-03《升级优化方案》P1，用户真机痛点：「不少于10000字」同类叮嘱累计 64 次）：
        #   用户明确要了字数（不少于N字/至少N/N字以上），而本轮是**纯文本作答**（没出文件）且没写够 92% →
        #   自动追加一轮「从断点续写、写够为止」再交——不是拒绝、不是缩水、也不是注水（提示词层同步要求用内容撑字数）。
        #   守卫：出了文件（docx/pdf/pptx/xlsx/已生成）不掺和（成品在文件里，字数由文档链路负责）；最多补 2 轮防打转。
        _sent_parts = 0

        def _remember_reply():
            # 每次补写只追加本段新交付的可见文字，早先段落已经在历史中。
            nonlocal _sent_parts
            section = _strip_think("".join(_emitted_parts[_sent_parts:]))
            _sent_parts = len(_emitted_parts)
            if section.strip() and (not user_messages or user_messages[-1].get("role") != "assistant"):
                user_messages.append({"role": "assistant", "content": section})

        for _cont_round in range(0 if _plain else 2):  # 纯文字加工不补写：资料里恰好写着「不少于 N 字」不该把提炼稿撑长
            # 字数或页数不足不代表可以重发失败的请求。每轮都要重新检查。
            if _seen["error"]:
                break
            # ★T125 文件字数/页数闭环（2026-09-05）：文件已出但**没写够/没够页** → 文档链路会在 wordcount 记一笔差额账。
            #   有账＝「从断点续写并入同一份」（绝不在聊天窗凑字、绝不另起一份、更绝不截断已交付的成品）——
            #   闭环的意思是**数出来不够就接着写**，不是数出来不够只报个数；补不齐才在回执里如实说还差多少。
            #   没账＝逐字节维持 T22 原逻辑（出了文件就 break、纯文本作答才补写）。
            _gap = _wc.doc_gap()
            if _gap:
                _wc.clear_doc_gap()  # 先清账再跑：下一轮由工具重新记账，写够了自然没账＝收工
                _emit({"type": "status", "text": (
                    "《%s》目标 %d %s、实际 %d %s，差 %d %s，正在自动续写并入同一份…"
                    % (_gap.get("name") or "成品", _gap.get("target") or 0, _gap.get("unit") or "字",
                       _gap.get("actual") or 0, _gap.get("unit") or "字",
                       _gap.get("gap") or 0, _gap.get("unit") or "字"))})
                _remember_reply()
                user_messages.append({"role": "user", "content": _wc.continue_instruction(_gap)})
                _pump_events()
                _drain_tail()
                continue
            if _seen["products"] or _seen["open_plan"]:
                break  # 计划尚未完成，或文件已交付且没有差额。聊天里的短回执不能当成正文长度。
            _tgt = _tgt_now
            if not (_tgt and _tgt >= 500):
                break
            _ans_all = _strip_think("".join(_emitted_parts))
            if any(_k in _ans_all for _k in (".docx", ".pdf", ".pptx", ".xlsx", "已生成", "已成稿", "文件已")):
                break  # 本轮交付物是文件——字数由文档生成链路负责，不在这里逼聊天窗凑字
            _char_cnt = _already_written + _wc.plain_len(_ans_all)
            if _char_cnt >= int(_tgt * _wc.SHORTFALL_RATIO):
                break
            _emit({"type": "status", "text": "成稿约 %d 字、未到目标 %d 字，正在自动补写…（不重复已写内容，写够为止）" % (_char_cnt, _tgt)})
            _remember_reply()
            user_messages.append({
                "role": "user",
                "content": "继续把成稿写完：当前约 %d 字，目标 %d 字。直接从断点接着写正文——不要重复已写内容、不要道歉、不要解释你在做什么，用新内容把字数写够。" % (_char_cnt, _tgt),
            })
            _pump_events()
            _drain_tail()
        # ★T115 空回合守卫（2026-09-05）：一轮下来模型什么都没说（没正文、没产物、没工具动作，或者只回了句
        #   「正在生成…稍候」的空承诺）→ 追加一句「请直接给出结果」再跑 **1 轮**（最多 1 次、绝不打转）；
        #   仍然空 → 落一条诚实正文说清为什么没有，绝不给用户留一条空气泡（后端据此才有正文可权威落库）。
        #   四条不掺和：① 本轮已 emit 过 error（诚实错误已送达、前端已有重试入口，再补一句只是噪音）；
        #   ② 用户按了急停；③ 出了任何产物/工具事件；④ 正文够长（>_EMPTY_PROMISE_MAX 字）。
        if not _plain and not _seen["open_plan"] and _is_empty_round("".join(_answer_parts), _seen) and not _seen["error"]:  # 纯文字加工交回空，由调用方自己的兜底接（重试 / 拼原文 / 回落）
            _stopped = False
            try:
                from . import csafety as _cs
                _stopped = _cs.is_stopped()
            except Exception:  # noqa: BLE001 判不出就按「没停」走（宁可多要一次，也不让用户对着空气泡）
                _stopped = False
            if not _stopped:
                _mark = len(_answer_parts)  # 只看补跑那一轮**自己**吐了什么（首轮那句空承诺不能算进来）
                _emit({"type": "status", "text": "这轮没拿到结果，正在直接再要一次…"})
                _remember_reply()
                user_messages.append({
                    "role": "user",
                    "content": "请直接给出结果——不要只回复「正在处理/稍候」之类的承诺，"
                               "把成品（正文或文件）现在就交出来；做不到就直说卡在哪一步。",
                })
                _pump_events()
                _drain_tail()
                if _is_empty_round("".join(_answer_parts[_mark:]), _seen) and not _seen["error"]:
                    _why = _seen["status"] or "模型返回空"
                    _emit({"type": "delta", "text": "这轮没有产出：%s。你可以再发一次，或换个说法。" % _why})
        # ★T121·禁用表达读回核对（成稿层）：可就地清除的套话已在流式里逐段清掉（_flush_clean）；
        #   剩下**不能安全删**的（如「本章主要分析了……」整句旁白）与**用户自己声明**的禁用短语，
        #   这里如实报一句——绝不偷偷删用户的字（那是缩字数）、也绝不假装干净。
        try:
            _final = _strip_think("".join(_emitted_parts))
            if not _seen["error"] and not _plain and len(_final.strip()) >= 200:  # 只核对「成稿」，一两句轻量直答不掺和（不给短问答加噪音）；纯文字加工的结果不是给人看的成稿，尾注会混进知识库 / 摘要
                _left = _prompt_mod.scan_forbidden(_final, _forbidden_from_memory(req.get("memory")))
                if _stripped_all or _left:
                    _bits = []
                    if _stripped_all:
                        _p1 = "已就地清掉 %s 等 %d 种套话（正文实义内容一字未删）" % ("、".join("「%s」" % p for p in _stripped_all[:3]), len(_stripped_all))
                        if req.get("selfcheck_note") == "aside":  # 外部通道（2026-09-26 云端微信真机）：这半句只挂在网页端记录上给主人看，不发给对方
                            _emit({"type": "selfcheck", "text": "自查：" + _p1})
                        else:
                            _bits.append(_p1)
                    if _left:
                        _bits.append("仍有 %s 等 %d 处表达按你的口径不该出现，我没有擅自删句以免缩字数——要我就地改写这几句，说一声即可" % ("、".join("「%s」" % p for p in _left[:3]), len(_left)))
                    if _bits:
                        _note = "\n\n（自查：" + "；".join(_bits) + "。）"
                        _emitted_parts.append(_note)
                        _emit({"type": "delta", "text": _note})
        except Exception:  # noqa: BLE001 自查只是加分项，绝不连累交付
            pass
    except Exception as e:  # noqa: BLE001
        # FatalModelTimeout（单次模型调用长时间没有有效进展、API 慢到挂死，用户 2026-08-12「API 不稳定任务就失败」）：
        #   urllib 线程无法保证取消，必须退出进程清掉遗留线程——发 recoverable_restart 告诉后端「这轮可整轮重跑」
        #   （定时任务据此自动重试），退出码 75＝EX_TEMPFAIL，与 cmd_knowledge_base 同口径。其余异常原样上抛、绝不吞。
        from . import digest as _digest_mod
        if isinstance(e, _digest_mod.FatalModelTimeout):
            _emit({"type": "recoverable_restart", "error": str(e)})
            raise SystemExit(75) from e
        raise
    finally:
        try:  # F-22：这一轮最后几件工具之后没再调模型（问了澄清问题 / 被按停 / 出错收尾）——剩下的工具耗时也带给后端，绝不丢
            from . import agentusage as _au

            _left = _au.leftover_event()
            if _left:
                _emit(_left)
        except Exception:  # noqa: BLE001
            pass
        try:
            _tools.stop_mcp()  # 释放 MCP 子进程，绝不泄漏
        except Exception:  # noqa: BLE001
            pass
        try:
            if _panic:
                _panic.uninstall()  # 拆除全局急停热键，绝不把系统级热键泄漏到回合之外
        except Exception:  # noqa: BLE001
            pass
        # 回合收尾清场：本轮不管怎么结束（正常 / 异常 / SystemExit），绝不把还按着的修饰键、鼠标键留给用户。
        # 只在本轮真加载过执行层时才做——没操作过电脑的轮次零开销、绝不为此冷导入 cexec（首响加速）。
        _release_pressed_keys()
    if _pending_done is not None and not _seen["error"]:
        _emit(_pending_done)


def cmd_chat(_args: argparse.Namespace) -> None:
    """智能体对话：从 stdin 读 JSON 请求，跑核心循环(工具/回退链)，逐事件写到 stdout（一次性进程）。

    请求字段：messages(必填)、system(可选人设)、providers(回退链，可选)；
    无 providers 时用单个服务商字段(type/baseURL/apiKey/model)兜底，向后兼容。
    """
    # 用户 2026-07-15：每轮对话开场先扫一遍**临时抓取台账**——上一次抓取任务若已闲置超 TTL（视作完成/放弃），
    #   连 .md 带索引整座清掉，绝不长期占磁盘（"完事就自动删、别浪费资源"）。纯本地文件操作、失败自吞，绝不拖慢对话。
    try:
        from . import fetchledger
        fetchledger.sweep_stale()
    except Exception:  # noqa: BLE001
        pass
    from .capability_permit import delegated_pipe
    raw = sys.stdin.readline() if delegated_pipe() else sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return
    run_chat_payload(req)
