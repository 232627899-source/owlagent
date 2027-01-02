"""引擎命令行入口（CLI 形态）。

已实现：version / ping（连通自检）、chat（流式对话）。
后续按 06 篇逐步扩充：模型、服务商、网关、会话、定时任务、技能、配置、角色、记忆、运维诊断等。
"""

import os
import re
import sys
import json
import argparse
import time
import threading

from . import __version__, PRODUCT_NAME

if __name__ == "__main__":
    # python -m owlagent_engine.cli 以 __main__ 加载本文件；提前登记包名可避免 cli_parser 反向导入时把本文件重跑第二遍
    sys.modules.setdefault("owlagent_engine.cli", sys.modules[__name__])

def _ue():
    """urllib.error 惰性取用（except 表达式用·顶层 import 会拖 urllib.request→http.client+email 一整链）。"""
    import urllib.error as _m
    return _m
# run_agent（agent 全家·含 tools/mediatools/PIL·实测 ~0.33s）改 PEP 562 惰性再导出（2026-08-30 冷启动收口）：
#   61 个子命令里只有 chat 族真用 agent（cli_chat 经 _cli.run_agent 中转·测试也钉这个契约打桩），
#   纯本地命令（pptx2pdf/md2docx/tts/字幕/剪辑…）此前每回白付 agent 全家冷启动。
#   模块 __getattr__ 首次访问才 import；测试对 cli.run_agent 赋值打桩会遮蔽 __getattr__、恢复赋值真值——完全兼容。
# image 生图族同款惰性（2026-08-30 续·~0.12s：image 顶层 urllib.request 拖 http.client+email）：
#   cli_image 经 _cli.generate_image 等中转（mock 缝契约同上）；纯本地命令不碰生图。
# docgen（markdown_to_docx/xlsx）不在顶层导入（2026-08-22 启动时延收口）：只有 /export 与文档落地用得到，
# 延迟到用点导入——纯问答消息不为文档库付启动税（约 30ms）。
# ── 视频创作台命令族：2026-08-22 等价拆出到 cli_studio.py（热点下降第三块·逐字节未动），此处原样再导出——
# build_parser 分发表与既有测试（直引 cli.cmd_studio_* / cli._emit）全部零改动。
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .cli_videoformat import cmd_video_format  # noqa: F401

_EMIT_LOCK = threading.Lock()


def _emit(payload: dict) -> None:
    line = json.dumps(payload, ensure_ascii=False)
    with _EMIT_LOCK:
        print(line, flush=True)



def _force_utf8() -> None:
    """强制 stdin/stdout/stderr 走 UTF-8（血泪第 6 条）。

    中文 Windows 控制台默认 GBK，直接读写中文会乱码或报错。
    """
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is not None:
            try:
                reconfigure(encoding="utf-8")
            except Exception:
                pass


# 一条进度/事件就是 stdout 上的一整行 JSON，后端按行解析。知识库汇编的提炼阶段会并发调模型
# （含限流「正在等配额」状态从多个 worker 线程吐出），故这里加锁，保证整行写入原子、绝不交错撑坏后端解析。




def cmd_version(_args: argparse.Namespace) -> None:
    _emit(
        {
            "product": PRODUCT_NAME,
            "engine_version": __version__,
            "python": sys.version.split()[0],
        }
    )


def cmd_ping(args: argparse.Namespace) -> None:
    _emit({"ok": True, "echo": args.message})


def _wire_capability_contexts(req, providers=None):
    """能力上下文装配（对话与 RPA 回放**共用一份**·用户 2026-08-16 铁律「RPA 可调用全部能力·不允许调用失败」）。

    装配=让引擎工具真正能跑的一切：PPT 配图的生图上下文、品牌风格与 LOGO、工具出厂参数覆盖、
    生图/生视频/3D/音乐/语音五类模型、专业数据集套餐（harness）、大数据凭据、对话模型链（AI 处理/
    知识库汇编等工具用）、专家模式。**谁在这里加能力，对话与 RPA 两路同时生效**——同一逻辑只留这一处；
    改这里必须跑全量引擎测试（chat 行为零回归是硬前提）。会话专属的装配（消息图片回看/技能注入/急停
    热键等）不在此函数、留在各调用方。
    """
    import base64
    from . import ppt_assets, brandstyle, tooloverrides
    from . import tools as _t

    # PPT 配图：生图上下文 + 进度可见（status 事件走 stdout，对话前端/RPA 后端各自消费或忽略）。
    ppt_assets.set_context(req.get("imageGen"))

    def _ppt_progress(done: int, total: int) -> None:
        if done <= 0:
            _emit({"type": "status", "text": f"正在为 PPT 生成配图（共 {total} 张）…"})
        elif done >= total:
            _emit({"type": "status", "text": "配图完成，正在排版生成文件…"})
        else:
            _emit({"type": "status", "text": f"正在为 PPT 生成配图 第 {done}/共 {total} 张…"})

    ppt_assets.set_progress(_ppt_progress)
    # LOGO（本条消息级）
    _logo = req.get("logo")
    if isinstance(_logo, dict) and _logo.get("b64"):
        try:
            ppt_assets.set_logo(base64.b64decode(_logo["b64"]))
        except Exception:  # noqa: BLE001 LOGO 解码失败不影响其余功能
            pass
    # 品牌风格 + 品牌 LOGO（用户没自己传 LOGO 且品牌启用时才推，绝覆盖用户本条的）
    brandstyle.set_brand_style(req.get("brandStyle"))
    # 文档格式（记忆面板「文档格式」页签）：每条消息重设一次；未开启 → None → 出稿全走出厂版式（零回归）。
    from . import docformat as _docfmt
    _docfmt.set_doc_format(req.get("docFormat"))
    # PPT 格式（记忆面板「PPT 格式」页签，2026-10-22）：浅色/深色两套风格 + 各自 LOGO；未开启 → None → 出稿零回归。
    from . import pptformat as _pptfmt
    _pptfmt.set_ppt_format(req.get("pptFormat"))
    if brandstyle.enabled() and not ppt_assets.has_logo() and brandstyle.has_logo():
        _blogo = brandstyle.logo_bytes()
        if _blogo:
            ppt_assets.set_logo(_blogo)
            brandstyle.mark_logo_pushed(True)
    # 工具出厂参数覆盖（管理员在插件页调过的安全项）
    tooloverrides.set_overrides(req.get("tool_overrides"))
    # 媒体五类模型上下文（没配的=注入 None=对应工具不暴露，与对话同口径）
    _t.set_image_gen(req.get("imageGen"))
    _t.set_video_gen(req.get("videoGen"))
    _t.set_video_format(req.get("videoFormat"))
    from . import animation3d as _a3d  # 三维动画格式与工作目录（记忆面板「三维动画」页签）：每条消息重设一次
    _a3d.set_context(req.get("animationFormat"))
    _t.set_threed_gen(req.get("threedGen"))
    _t.set_music_gen(req.get("musicGen"))
    _t.set_speech_gen(req.get("speechGen"))
    # 专业数据集套餐 / 大数据凭据
    _t.set_harness(req.get("harness"))
    _t.set_bigdata_context(req.get("bigdata"))
    # 对话模型链（AI 处理 / 知识库汇编 / 逐段转换等工具用）；专家模式
    if providers:
        _t.set_chat_providers(providers)
    _t.set_expert_mode(req.get("expert"))



def cmd_brand_analyze(_args: argparse.Namespace) -> None:
    """模块 E·PRD §4.3：看 LOGO 自动生成品牌风格建议（配色/字体/设计守则/禁用项），供前端填回、可人工再编辑。

    stdin JSON：{providers:[...], logo:{b64,mime}}。用所选对话模型的「看图」能力（digest._vision_describe——
    守在所选模型上限流重试、绝不偷偷换别家计费）。识别不出 / 解析不出 → 如实回 error，绝不编造假配色假字体。
    """
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return
    providers = req.get("providers") or []
    logo = req.get("logo") if isinstance(req.get("logo"), dict) else {}
    b64 = (logo or {}).get("b64")
    mime = (logo or {}).get("mime") or "image/png"
    if not isinstance(b64, str) or not b64.strip():
        _emit({"type": "error", "error": "缺少 LOGO 图片数据"})
        return
    if not providers:
        _emit({"type": "error", "error": "未配置可用模型，无法用 AI 生成；可手动填写品牌风格"})
        return

    from . import digest, brandstyle

    data_url = f"data:{mime};base64,{b64}"
    system = (
        "你是资深品牌视觉设计师。请观察用户上传的 LOGO，提炼出一套与它协调统一的品牌视觉规范。"
        "严格只输出一个 JSON 对象，不要任何解释文字、不要 markdown 代码块。"
    )
    user = (
        "请仔细观察这张 LOGO 的主体颜色、形态与气质，给出协调的品牌视觉规范。"
        "只输出如下结构的 JSON（值用中文；颜色用 #RRGGBB 十六进制、须取自或协调于 LOGO 实际配色）：\n"
        "{\n"
        '  "colors": {"brand": "#RRGGBB 品牌主色", "gold": "#RRGGBB 强调点缀色", "deep": "#RRGGBB 深色（标题/背景用）"},\n'
        '  "fonts": {"zh": "推荐中文字体名", "en": "推荐英文字体名"},\n'
        '  "shape": "形状语言一句话（圆角/留白/图标风格）",\n'
        '  "tone": "视觉调性词（如 专业、克制、有科技感）",\n'
        '  "voice": "品牌口吻语气（如 真诚、简洁、不夸大）",\n'
        '  "forbidden": ["禁用项1", "禁用项2", "禁用项3"]\n'
        "}\n"
        "只输出 JSON 本身。"
    )

    def _status(t: str) -> None:
        _emit({"type": "status", "text": t})

    try:
        out = digest._vision_describe(providers, system, user, [data_url], status_cb=_status)
    except Exception as e:  # noqa: BLE001 识图通道异常 → 如实回报，绝不假装成功
        _emit({"type": "error", "error": f"识别 LOGO 失败：{e}"})
        return
    if not out:
        _emit({"type": "error", "error": "未能识别 LOGO（所选模型可能不支持看图，或网络/额度暂不可用）。可手动填写或稍后重试。"})
        return
    sug = brandstyle.parse_brand_suggestion(out)
    if not sug:
        _emit({"type": "error", "error": "模型未按预期返回（解析不出配色/字体建议）。可手动填写或重试。"})
        return
    _emit({"type": "result", "data": sug})
    _emit({"type": "done"})




def cmd_media_schema(_args: argparse.Namespace) -> None:
    """取某灵刻媒体模型（生图/视频/语音/音乐）的**完整功能与参数定义**，给前端「选中这个多模态大模型时
    备注其所有功能和用法、并把所有功能都配置进去」用（用户 2026-07-03）。

    stdin JSON：{gen:{baseURL,apiKey,model}}；stdout：{type:result, data:{name,display_name,description,
    tags,input_hint,params:[{name,label,type,required,default?,min?,max?,options?,description}]}}。
    取不到 / 非灵刻 → data:null（前端如实退回静态一句话说明，绝不编造功能）。绝不因它失败挡住主流程。
    """
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return
    cfg = req.get("gen") if isinstance(req.get("gen"), dict) else {}
    base_url = (cfg or {}).get("baseURL")
    model = (cfg or {}).get("model")
    if not base_url or not model:
        _emit({"type": "result", "data": None})
        _emit({"type": "done"})
        return
    from . import lingke as _lingke

    try:
        data = _lingke.fetch_media_schema(base_url, cfg.get("apiKey"), model)
    except Exception:  # noqa: BLE001 兜底：任何异常都回 null，绝不让"取参数定义"这种锦上添花的事挡路
        data = None
    _emit({"type": "result", "data": data})
    _emit({"type": "done"})



def cmd_auto_extract(_args: argparse.Namespace) -> None:
    """记忆三b·会话后台自动提取：从 stdin 读 {providers, messages}，用轻量模型回顾近段对话、抽出「值得长期记住」的
    记忆候选，输出一条 {type:result, candidates:[...]} 后 done。

    候选形状与 tools.memory_event 完全一致（{kind, text, important[, category, rationale, appliesWhen]}），
    后端拿到后再过 memory.filterUncovered 去重、逐条 add——绝不重复记。这是**后台异步**任务：
    没模型 / 抽不到 / 解析不出都如实回空候选（candidates:[]），绝不编造、绝不阻断对话。
    """
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return
    providers = req.get("providers") or []
    messages = req.get("messages") or []
    # 已经记住的记忆正文清单（后端按时近排序、有界后传入）：明列给提取模型，命令它「意思相同的换个说法也别再抽」，
    # 从源头掐掉语义近重复（后端 filterUncovered 只按字面覆盖去重、拦不住换个说法的同一件事）。缺省空＝退回升级前行为。
    known = req.get("known") or []

    from . import autoextract, digest

    # 模型补全经回调注入（autoextract 是纯函数）：复用 digest._summarize 的「值守重试·绝不偷换别家计费」回退链。
    def _complete(system: str, user: str):
        return digest._summarize(providers, system, user)

    try:
        candidates = autoextract.extract_candidates(messages, _complete, existing=known)
    except Exception as e:  # noqa: BLE001 后台任务：任何异常都如实回空候选，绝不抛、绝不连累对话
        _emit({"type": "error", "error": f"记忆自动提取失败：{e}"})
        return
    _emit({"type": "result", "candidates": candidates})
    _emit({"type": "done"})


def cmd_media_poll(_args: argparse.Namespace) -> None:
    """后台媒体任务·**单次**轮询（用户 2026-07-10「3D 好了自动发回窗口」）：从 stdin 读
    {kind, baseURL, apiKey, taskId, format?}，查一次火山方舟异步任务状态、按状态吐一条 media_task 后 done：
      · 还在跑（queued/running/未知非终态）→ {type:media_task, status:"running"}；
      · 成功 → {type:media_task, status:"succeeded", file:{b64,mime,ext}}（已下载 + 按真实字节定格式）；
      · 平台终态失败/取消/过期（或已生成却没返回地址 / 非公网地址 / 过大 / 空）→
        {type:media_task, status:"failed", error:<友好中文>}（后端据此收尾并如实告知用户）；
      · 查询本身网络/权限抖动 → {type:media_task, status:"error", error, transient:true/false}
        （401/403/404＝密钥没权限 / 任务不存在，判 terminal；429/5xx/超时/连不上判 transient＝可再试）。
    只查一次、不循环、不 sleep——退避/间隔/「连续失败多少次才放弃」全交给后端扫描器持久化计数，
    绝不因一次瞬时抖动就误杀仍在后台跑的任务（与同步 generate_3d 内联轮询同一套核心 poll_3d_task_once）。"""
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return
    kind = (req.get("kind") or "threed").strip()
    base_url = (req.get("baseURL") or req.get("base") or "").strip()
    api_key = req.get("apiKey") or req.get("key") or ""
    task_id = (req.get("taskId") or req.get("task_id") or "").strip()
    fileformat = (req.get("format") or "glb").strip()
    if not base_url or not task_id:
        _emit({"type": "media_task", "status": "error", "error": "缺少 baseURL 或 taskId", "transient": False})
        _emit({"type": "done"})
        return
    if kind != "threed":
        # 目前只支持 3D 后台投递；视频/音乐等异步投递日后按同一 media_task 协议接入即可（此处如实拒、绝不假装）。
        _emit({"type": "media_task", "status": "error", "error": f"暂不支持的后台任务类型：{kind}", "transient": False})
        _emit({"type": "done"})
        return

    from .threed import poll_3d_task_once, _volces_tasks_base, _err_msg

    base = _volces_tasks_base(base_url)
    # 目标由本机扫描器单独创建，绝不采纳模型参数、请求体或外部服务返回的路径。
    staged = os.environ.get("OWLAGENT_3D_PENDING_OUTPUT")
    def progress(n):
        _emit({"type": "media_task", "status": "downloading", "bytes": n})
    try:
        extra = {"output_path": staged, "on_bytes": progress} if staged else {}
        r = poll_3d_task_once(base, api_key, task_id, fileformat, req.get("model") or "", **extra)
    except _ue().HTTPError as e:
        # 401/403/404＝密钥无 3D 权限 / 任务不存在（真不通、别再空转）判 terminal；429/5xx＝限流 / 平台抖动判 transient。
        from .net import consuming_http_error
        transient = e.code not in (401, 403, 404)
        with consuming_http_error(e):
            detail = (_err_msg(e) or f"HTTP {e.code}")[:200]
        _emit({"type": "media_task", "status": "error",
               "error": detail, "transient": transient})
        _emit({"type": "done"})
        return
    except (_ue().URLError, TimeoutError, OSError) as e:
        # 连不上 / 超时＝网络 / 代理抖动，判 transient（后端累计到阈值才放弃，任务多半仍在后台跑）。
        _emit({"type": "media_task", "status": "error",
               "error": str(getattr(e, "reason", "") or e)[:200], "transient": True})
        _emit({"type": "done"})
        return
    except RuntimeError as e:
        # 平台终态（failed/cancelled/expired）或「已生成但没返回地址 / 非公网地址 / 过大 / 空」——都当终结、如实告知。
        _emit({"type": "media_task", "status": "failed", "error": str(e)[:300]})
        _emit({"type": "done"})
        return
    if r.get("status") == "succeeded":
        if req.get("wheelRig") is True:
            from .wheel_rig import finish
            r["file"] = finish(r["file"], count=req.get("wheelCount"), staged=staged)
        _emit({"type": "media_task", "status": "succeeded", "file": r["file"]})
    else:
        _emit({"type": "media_task", "status": "running"})
    _emit({"type": "done"})


# ════════════════════════════ 智能录屏创作系统（C1–C8 的 AI 编排薄层）════════════════════════════
# 纯算法沉在 studio.py（可单测），这里只做「读 stdin → 复用现成能力 → 按 JSONL 吐事件」的编排。
# 范围（用户 2026-07-14 明令）：录屏采集、自动剪辑全部在 OwlAgent 系统里做，不外包给任何客户端——
#   采集走浏览器 getDisplayMedia+MediaRecorder（前端）、自动剪辑走本子命令 studio-autocut+ffmpeg（引擎）；
#   本 AI 编排薄层做封面/海报/字幕/对齐/剪辑决策，能力矩阵里未成的仍如实标注，绝不假装已交付。














































































# ── 主对话子命令（cli_chat.cmd_chat / cmd_chat_serve）也走下方 PEP 562 惰性再导出：
#   cli_chat 顶层 from .cli import _emit，若此处再顶层回导 cli_chat，先 import cli_chat 的一方（测试、chat-serve 子进程）
#   会撞「部分初始化模块」环形导入；惰性取用后两边谁先谁后都成立，cli.cmd_chat 访问面不变。

_STUDIO_EXPORTS = (
    "_ai_edl_decide", "_build_subtitle_correct_fn", "_emit_studio_cues",
    "_studio_aspect", "_studio_aspect_free", "_studio_make_image", "_studio_video_ratio", "_to_float",
    "cmd_studio_analyze", "cmd_studio_autocrop", "cmd_studio_autocut", "cmd_studio_autosub",
    "cmd_studio_beautify", "cmd_studio_boomerang", "cmd_studio_burn", "cmd_studio_compress",
    "cmd_studio_cover", "cmd_studio_edit", "cmd_studio_fade", "cmd_studio_frame",
    "cmd_studio_freeze", "cmd_studio_gif", "cmd_studio_illustrate", "cmd_studio_image_to_video",
    "cmd_studio_oneclick", "cmd_studio_pick_highlights", "cmd_studio_poster", "cmd_studio_progress",
    "cmd_studio_qa", "cmd_studio_sharpen", "cmd_studio_speed", "cmd_studio_storyboard",
    "cmd_studio_subtitle", "cmd_studio_textvideo", "cmd_studio_timeline_export",
    "cmd_studio_timeline_export_composite", "cmd_studio_timeline_export_multi",
    "cmd_studio_transcode", "cmd_studio_trim", "cmd_studio_vertical",
)
_PPT_EXPORTS = (
    "cmd_pptx2pdf", "cmd_ppt_source", "cmd_ppt_edit", "cmd_ppt_write",
    "cmd_ppt_redraw_inplace", "cmd_ppt_render", "_layout_has_editable_src",
)
_KB_EXPORTS = ("cmd_chatlog", "cmd_materials", "cmd_knowledge_base")
_VOICE_EXPORTS = (
    "cmd_tts", "cmd_tts_voices", "cmd_tts_clone", "cmd_asr",
    "cmd_translate", "cmd_translate_savedoc", "cmd_translate_serve", "_translate_complete",
)
_IMAGE_EXPORTS = ("cmd_image", "cmd_image_edit")
_DOC_EXPORTS = ("cmd_docgen", "cmd_docedit", "cmd_videoparse", "cmd_extractdir")

# 惰性再导出映射：cli 名 → (子模块, 该模块内的真名)。首次访问才 import，外部与单测直引/打桩 cli.XXX 完全透明兼容。
_LAZY_ATTRS = {
    "run_agent": (".agent", "run_agent"),
    "generate_image": (".image", "generate_image"),
    "edit_image": (".image", "edit_image"),
    "replace_docx_image": (".docedit", "replace_docx_image"),
    "parse_share": (".videodl", "parse_share"),
    "cmd_video_format": (".cli_videoformat", "cmd_video_format"),
    "build_parser": (".cli_parser", "build_parser"),
    "cmd_chat": (".cli_chat", "cmd_chat"),
    "cmd_chat_serve": (".cli_chat", "cmd_chat_serve"),
    **{k: (".cli_studio", k) for k in _STUDIO_EXPORTS},
    **{k: (".cli_ppt", k) for k in _PPT_EXPORTS},
    **{k: (".cli_kb", k) for k in _KB_EXPORTS},
    **{k: (".cli_voice", k) for k in _VOICE_EXPORTS},
    **{k: (".cli_image", k) for k in _IMAGE_EXPORTS},
    **{k: (".cli_doc", k) for k in _DOC_EXPORTS},
}


def __getattr__(name: str):
    """★重模块惰性再导出（PEP 562）：chat / chat-serve 启动不再白付 studio / ppt / videoformat / kb / parser 等数千行冷加载。"""
    spec = _LAZY_ATTRS.get(name)
    if spec:
        import importlib

        mod = importlib.import_module(spec[0], __package__)
        return getattr(mod, spec[1])
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


def main(argv: list[str] | None = None) -> None:
    from .procutil import arm_exit_cleanup, own_process_group, prepare_process_env, seal_internal_secrets

    seal_internal_secrets()  # 必须最先：令牌在进程环境里多留一刻，别的程序就多一刻读得到
    own_process_group()
    raw = sys.argv[1:] if argv is None else list(argv)
    prepare_process_env(raw[0] if raw else None)
    arm_exit_cleanup()
    _force_utf8()
    # 高频直通快路：chat-serve / chat / version 无附加参数时跳过 61 子命令 parser 构建与其余子模块导入
    if len(raw) == 1 and raw[0] in ("chat-serve", "chat", "version"):
        if raw[0] == "version":
            cmd_version(argparse.Namespace(command="version"))
            return
        from .pdfquiet import hush as _pdf_hush

        _pdf_hush()
        _me = sys.modules[__name__]
        if raw[0] == "chat-serve":
            _me.cmd_chat_serve(argparse.Namespace(command="chat-serve"))
        else:
            _me.cmd_chat(argparse.Namespace(command="chat"))
        return
    if len(raw) == 2 and raw[0] == "rpa":
        from .cli_parser import RPA_CATALOG_COMMANDS, cmd_rpa_catalog, serve_rpa_list

        if raw[1] == "list-serve":
            serve_rpa_list()
            return
        if raw[1] in RPA_CATALOG_COMMANDS:
            cmd_rpa_catalog(raw[1])
            return
    from .pdfquiet import hush as _pdf_hush  # pdfminer 良性 FontBBox 警告降噪（1863 次/7天·绝不吞异常）
    _pdf_hush()
    parser = sys.modules[__name__].build_parser()
    args = parser.parse_args(argv)
    if args.command.startswith("studio-") or args.command == "video-format":
        from . import media_budget
        with media_budget.report_queue(lambda msg: _emit({"type": "status", "text": msg})):
            args.func(args)
        return
    args.func(args)


if __name__ == "__main__":
    main()

