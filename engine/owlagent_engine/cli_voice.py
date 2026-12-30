# -*- coding: utf-8 -*-
"""语音与翻译子命令族（2026-08-23 从 cli.py 等价拆出·方案 4.10 延续）：
tts（语音合成·灵刻统一协议）/ tts_voices（音色清单）/ tts_clone（克隆音色）/ asr（语音转文字）/
translate（就地翻译）/ translate_savedoc（翻译落文档）/ translate_serve（PDF 就地翻译保版式服务）。
★ mock 缝：_translate_complete 调用点经 `_cli.` 运行期读（测试补丁钉 cli._translate_complete 的契约不变）。
build_parser 分发表与既有测试（直引 cli.cmd_*）全部零改动——cli.py 头部原样再导出。
"""
import argparse  # noqa: F401
import base64
import json
import os
import sys
import urllib.error
import urllib.parse

from .cli_studio import _emit  # 事件输出同一处


def _cli_translate_complete(*args, **kwargs):
    """经 cli 命名空间运行期调 _translate_complete（mock 缝穿透）——惰性导入避开 -m 子进程的环形双执行。"""
    from . import cli as _cli

    return _cli._translate_complete(*args, **kwargs)


def cmd_tts(_args: argparse.Namespace) -> None:
    """朗读 / 文字转语音（前端「朗读」按钮默认走它）：把一条 AI 回复用**配置的语音合成大模型**念成 mp3。

    stdin JSON：{speechGen:{baseURL,apiKey,model,voiceId?,groupId?}, text, voiceId?, speed?}。
    复用 tts.generate_speech + clean_for_speech（与 make_speech 工具**同一套实现**，绝不另写一份·DRY）：
      朗读前剥 Markdown/思考块 → 长文自动分段合成再拼成整条（绝不截断丢字）。
    没配语音模型 / 合成失败 → 如实回 {type:error}（后端据此让前端退回浏览器内置嗓音，绝不假装出声）。
    """
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return
    cfg = req.get("speechGen") if isinstance(req.get("speechGen"), dict) else {}
    base_url = (cfg or {}).get("baseURL")
    model = (cfg or {}).get("model")
    if not base_url or not model:
        _emit({"type": "error", "error": "未配置语音合成模型"})
        return

    from .tts import generate_speech, clean_for_speech

    # 朗读是**呈现**不是内容删改：先把 Markdown/思考过程清成大白话，别把星号井号网址原样念出来。
    text = clean_for_speech(req.get("text") or "")
    if not text:
        _emit({"type": "error", "error": "没有可朗读的文字"})
        return
    voice_id = (req.get("voiceId") or cfg.get("voiceId") or "").strip()
    try:
        speed = float(req.get("speed")) if req.get("speed") is not None else 1.0
    except (TypeError, ValueError):
        speed = 1.0
    # 用户在「参数配置」里为该语音模型选的参数（情感/情绪强度/格式等）：本次请求带的优先、否则用模型配置里存的。
    user_params = req.get("userParams") if isinstance(req.get("userParams"), dict) else None
    if user_params is None and isinstance(cfg.get("userParams"), dict):
        user_params = cfg.get("userParams")

    def _seg_progress(done: int, total: int) -> None:
        if total > 1:
            _emit({"type": "status", "text": f"正在合成语音… 第 {done}/{total} 段"})

    try:
        res = generate_speech(
            base_url, cfg.get("apiKey"), model, text,
            voice_id=voice_id, speed=speed, group_id=(cfg.get("groupId") or ""),
            on_progress=_seg_progress, user_params=user_params,
        )
    except Exception as e:  # noqa: BLE001 合成失败不崩，如实回 error，前端退回浏览器嗓音（绝不假装出声）
        _emit({"type": "error", "error": str(e)[:300]})
        return
    if not res or not res.get("b64"):
        _emit({"type": "error", "error": "语音没生成出来"})
        return
    _emit({"type": "result", "data": {
        "b64": res["b64"],
        "mime": res.get("mime", "audio/mpeg"),
        "ext": res.get("ext", "mp3"),
    }})
    _emit({"type": "done"})


_ARK_LANGUAGES = {
    "ar": "Arabic 阿拉伯语", "cs": "Czech 捷克语", "da": "Danish 丹麦语", "de": "German 德语 德文",
    "en": "English 英语 英文", "es": "Spanish 西班牙语", "fi": "Finnish 芬兰语", "fr": "French 法语 法文",
    "hr": "Croatian 克罗地亚语", "hu": "Hungarian 匈牙利语", "id": "Indonesian 印尼语 印度尼西亚语",
    "it": "Italian 意大利语", "ja": "Japanese 日本語 日语 日文", "ko": "Korean 한국어 韩语 韩文",
    "ms": "Malay 马来语", "nb": "Norwegian 挪威语", "nl": "Dutch 荷兰语", "pl": "Polish 波兰语",
    "pt": "Portuguese 葡萄牙语", "ro": "Romanian 罗马尼亚语", "ru": "Russian 俄语 俄文",
    "sv": "Swedish 瑞典语", "th": "Thai 泰语", "tr": "Turkish 土耳其语", "uk": "Ukrainian 乌克兰语",
    "vi": "Vietnamese 越南语", "zh": "Chinese 中文 汉语 简体 简体中文 zh-hans zh-cn",
    "zh-Hant": "繁体 繁體中文 繁体中文 zh-tw zh-hk",
}
_ARK_CODES = {name.lower(): code for code, names in _ARK_LANGUAGES.items() for name in [code, *names.split()]}


def _ark_language(value):
    name = (value or "").strip().lower().replace("_", "-")
    return _ARK_CODES.get(name) or _ARK_CODES.get(name.split("-")[0])


def _translation_messages(model, user, target, source, system, message):
    """翻译专模只发一个 user 消息。通用模型使用完整的翻译提示。"""
    leaf = model.rsplit("/", 1)[-1].lower()
    if not leaf.startswith(("hy-mt", "hunyuan-mt", "qwen-mt-")):
        return {"messages": [{"role": "system", "content": system}, {"role": "user", "content": message}]}
    if not target:
        source_code = _ark_language(source)
        chinese = source_code.startswith("zh") if source_code else any("\u4e00" <= c <= "\u9fff" for c in user)
        target = "English" if chinese else "中文"
    if leaf.startswith("qwen-mt-"):
        def language(value):
            code = _ark_language(value)
            if code == "zh-Hant":
                return "Traditional Chinese"
            return _ARK_LANGUAGES[code].split()[0] if code else value
        return {"messages": [{"role": "user", "content": user}], "translation_options": {
            "source_lang": language(source) if source else "auto", "target_lang": language(target)}}
    prompt = f"请将下列原文翻译成{target}。保留编号、数值和单位，只输出译文。\n\n{user}"
    return {"messages": [{"role": "user", "content": prompt}]}


def _translate_seed(base, key, model, text, target, source, timeout):
    """方舟翻译专模只接收原文和语言选项，不发送系统提示词。"""
    import urllib.request
    from .net import build_opener

    source_code = _ark_language(source)
    if target:
        lang = _ark_language(target)
        if not lang:
            raise ValueError("当前翻译专模不支持这个目标语言，请改用通用模型。")
    else:
        is_zh = source_code.startswith("zh") if source_code else any("\u4e00" <= c <= "\u9fff" for c in text)
        lang = "en" if is_zh else "zh"
    options = {"target_language": lang}
    if source_code:
        options["source_language"] = source_code
    part = {"type": "input_text", "text": text, "translation_options": options}
    body = {"model": model, "input": [{"role": "user", "content": [part]}]}
    headers = {"Content-Type": "application/json"}
    if key:
        headers["Authorization"] = "Bearer " + key
    url = base.removesuffix("/responses") + "/responses"
    req = urllib.request.Request(url, data=json.dumps(body).encode("utf-8"), headers=headers, method="POST")
    with build_opener(url).open(req, timeout=timeout) as resp:
        obj = json.loads(resp.read().decode("utf-8"))
    if obj.get("error") or obj.get("status") not in (None, "completed"):
        return ""
    return "".join(
        part.get("text") or "" for msg in obj.get("output") or [] if msg.get("type") == "message"
        for part in msg.get("content") or [] if part.get("type") == "output_text"
    ).strip()


def _translate_complete(provs, sys_p, user, timeout=45, req_target_hint="", on_delta=None, req_source_hint=""):
    """翻译专用快速补全（用户 2026-08-05「翻译速度太慢了」实测：deepseek-v4-pro 推理型模型翻一句话要 15~49 秒）：
    与 digest 的 _summarize 不同路（那是提炼命门、刻意不动）——这里自带轻量链路：
    ①推理型模型压「低推理档」：DeepSeek 系带 reasoning_effort=low、火山方舟带 thinking=disabled（各家各的开关、
    不认识的绝不乱塞）；②按链回退（这家 4xx/网络炸就试下一家）；③任一 Provider 出字即收。
    全部失败 → ""（上层如实报错、绝不拿原文冒充译文）。"""
    import urllib.request
    from .net import build_opener, close_http_error

    for p in provs:
        try:
            base = (p.get("baseURL") or "").rstrip("/")
            model = p.get("model") or ""
            if not base or not model:
                continue
            host = (urllib.parse.urlsplit(base).hostname or "").lower()
            ark = host == "volces.com" or host.endswith(".volces.com")
            if "seed-translation" in model.lower():
                if not ark and not (host == "bytepluses.com" or host.endswith(".bytepluses.com")):
                    continue
                out = _translate_seed(base, p.get("apiKey"), model, user, req_target_hint, req_source_hint, timeout)
                if out:
                    if on_delta:
                        on_delta(out)
                    return out
                continue
            message = ("源语言：%s。" % req_source_hint if req_source_hint else "源语言：自动识别。") + "\n原文：" + user
            if p.get("type") == "anthropic":
                from .digest import _complete_anthropic
                out = (_complete_anthropic(p, sys_p, message, timeout) or "").strip()
                if out:
                    if on_delta:
                        on_delta(out)
                    return out
                continue
            payload = {
                "model": model,
                **_translation_messages(model, user, req_target_hint, req_source_hint, sys_p, message),
            }
            low = (model + " " + host).lower()
            if "deepseek" in low and not ark:
                payload["reasoning_effort"] = "low"  # DeepSeek 推理系：低推理档（翻译不需要深想）
            if ark and "seed" in model.lower():
                payload["thinking"] = {"type": "disabled"}  # 火山方舟（非翻译专模）：关思考
            headers = {"Content-Type": "application/json"}
            if p.get("apiKey"):
                headers["Authorization"] = "Bearer " + p["apiKey"]
            # ★ 流式优先（用户 2026-08-05「不要一句一句实时翻译，要流式输出」）：stream=True 逐 token 收、
            #   每片经 on_delta 即时上报（面板逐字涌现、不等整句）；流式中途炸且颗粒无收 → 退回非流式同家再试。
            payload["stream"] = True
            parts = []
            try:
                req = urllib.request.Request(base + "/chat/completions", data=json.dumps(payload).encode("utf-8"),
                                             headers=headers, method="POST")
                with build_opener(base).open(req, timeout=timeout) as resp:
                    content_type = (getattr(resp, "headers", None) or {}).get("Content-Type", "").lower()
                    if "application/json" in content_type or not hasattr(resp, "__iter__"):
                        # 有些代理忽略 stream，直接返回一份完整 JSON，避免重复扣费。
                        obj = json.loads(resp.read().decode("utf-8"))
                        out = ((obj.get("choices") or [{}])[0].get("message", {}).get("content") or "").strip()
                        if out:
                            if on_delta:
                                on_delta(out)
                            return out
                        continue
                    for raw_line in resp:
                        line = raw_line.decode("utf-8", "replace").strip()
                        if not line.startswith("data:"):
                            continue
                        data = line[5:].strip()
                        if data == "[DONE]":
                            break
                        try:
                            obj = json.loads(data)
                        except Exception:  # noqa: BLE001
                            continue
                        delta = ((obj.get("choices") or [{}])[0].get("delta") or {}).get("content")
                        if delta:
                            parts.append(delta)
                            if on_delta:
                                on_delta(delta)
                if parts:
                    return "".join(parts).strip()
                continue
            except urllib.error.HTTPError as e:
                # 只有明确不支持流式参数时才尝试非流式，避免同一无效密钥或超额请求重复提交。
                close_http_error(e)
                if e.code not in (400, 405, 406, 415, 422):
                    continue
            except Exception:  # noqa: BLE001
                if parts:
                    return "".join(parts).strip()  # 已收部分绝不丢
                # 未收到协议明确拒绝流式的响应，不能确认是否已计费。不要再发第二笔。
                continue
            # 非流式兜底（某些中转不收 stream）
            payload["stream"] = False
            req2 = urllib.request.Request(base + "/chat/completions", data=json.dumps(payload).encode("utf-8"),
                                          headers=headers, method="POST")
            with build_opener(base).open(req2, timeout=timeout) as resp:
                obj = json.loads(resp.read().decode("utf-8", "replace"))
            msg = (obj.get("choices") or [{}])[0].get("message") or {}
            out = (msg.get("content") or "").strip()
            if out:
                if on_delta:
                    on_delta(out)  # 非流式也补一次整片（面板照常上屏）
                return out
        except Exception as e:  # noqa: BLE001 这家失败 → 试回退链下一家
            close_http_error(e)
            continue
    return ""


def _do_translate(req, on_delta=None):
    """一次翻译（cmd_translate 单发 / translate-serve 常驻共用·同一逻辑只留一处）：
    返回 (译文, 错误)。providers 缺失/空文本/没出译文 → ("", 人话错误)。"""
    text = (req.get("text") or "").strip()
    if not text:
        return "", "没有要翻译的内容"
    provs = req.get("providers")
    if not provs and req.get("baseURL") and req.get("model"):
        provs = [{
            "type": req.get("type"), "baseURL": req.get("baseURL"), "apiKey": req.get("apiKey"),
            "model": req.get("model"),
        }]
    if not provs:
        return "", "还没配好对话模型，暂时翻译不了（请先在「模型」里配一个可用模型）"
    target = (req.get("target") or "").strip()
    source = (req.get("source") or "").strip()
    if target:
        goal = "把原文翻译成%s" % target
        auto = ""
    else:
        goal = "翻译原文"
        auto = "原文是中文就翻译成 English；原文不是中文就翻译成中文。"
    sys_p = ("你是专业同声传译。" + goal + "——意思准、口语自然、保留专有名词/数字/单位；"
             + auto + "只输出译文，绝不输出原文、解释、注音或引号。直接给译文、不要思考过程。")
    if target and len(provs) == 1 and "seed-translation" in (provs[0].get("model") or "").lower() and not _ark_language(target):
        return "", "当前翻译专模不支持这个目标语言，请改用通用模型。"
    hints = {"req_source_hint": source} if source else {}
    try:
        out = _cli_translate_complete(provs, sys_p, text, req_target_hint=target, on_delta=on_delta, **hints).strip().strip('"').strip()
    except Exception as e:  # noqa: BLE001
        return "", "翻译调用失败：%s" % str(e)[:200]
    if not out:
        return "", "翻译没出结果（模型暂不可用），稍后再试"
    return out, ""


def cmd_translate(_args: argparse.Namespace) -> None:
    """实时翻译（独立「实时翻译」面板用它·用户 2026-08-04 明令）：把一段文字翻成目标语言，只回译文。

    stdin JSON：{providers:[{type,baseURL,apiKey,model}], text, target?, source?}。
    target 省略＝中英互译（原文中文→English、其它语言→中文）；source 省略＝自动识别。
    providers 为注入的对话链（含回退）；翻译本体见 _do_translate（单发与常驻 translate-serve 共用一处）。
    没配模型/没出译文 → 如实回 {type:error}，面板据实提示、绝不拿原文冒充译文。
    """
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return
    out, err = _do_translate(req)
    if err:
        _emit({"type": "error", "error": err})
        return
    _emit({"type": "result", "data": {"text": out}})
    _emit({"type": "done"})


def cmd_translate_savedoc(_args: argparse.Namespace) -> None:
    """翻译记录存 Word（用户 2026-08-05「把本次翻译的所有内容保存为一整个文档」）：把一段 markdown
    转成 .docx 字节回给后端（纯排版、零模型、离线）。stdin JSON：{title, markdown}。"""
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return
    md = (req.get("markdown") or "").strip()
    if not md:
        _emit({"type": "error", "error": "没有要保存的内容"})
        return
    title = (req.get("title") or "实时翻译记录").strip() or "实时翻译记录"
    try:
        from .docgen import markdown_to_docx

        data = markdown_to_docx(title, md)
    except Exception as e:  # noqa: BLE001
        _emit({"type": "error", "error": "存 Word 失败：%s" % str(e)[:200]})
        return
    _emit({"type": "result", "data": {"b64": base64.b64encode(data).decode(), "ext": "docx"}})
    _emit({"type": "done"})


def cmd_translate_serve(_args: argparse.Namespace) -> None:
    """常驻翻译工（实时翻译提速·省掉每句一次约 2.5 秒的引擎冷启动——用户 2026-08-05「翻译速度太慢了」）：
    stdin 逐行 JSON（与 translate 同一份 {providers,text,target?,source?}），每行回一行 {type:result/error}；
    进程常驻——后端池化复用一个长工，逐句即到即翻、绝不为每句重起进程。
    ⚠️ 必须用 readline 循环、绝不用「for line in sys.stdin」——迭代器会**预读缓冲**：请求行憋在缓冲里不处理，
    下一句进来才把上一句冲出来（用户 2026-08-05 真机「不说下一句，上一句一直显示翻译中」）。

    ★ T114 逐轮 env（与 cli_chat 同一套写法·别另发明）：常驻长工起来后 spawn 时的 env 就冻住了，
      用户在设置页改了代理，不重启后端这个长工永远还用旧代理。故每行 payload 都可带 `_env`，
      逐行应用；上一行下发、这一行没有的键当场回收（防环境泄漏）。"""
    applied_env: set = set()
    while True:
        line = sys.stdin.readline()
        if not line:
            break
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except json.JSONDecodeError:
            _emit({"type": "error", "error": "请求格式错误"})
            continue
        if not isinstance(req, dict):
            _emit({"type": "error", "error": "请求格式错误"})
            continue
        tag = {"_request_id": req["_request_id"]} if isinstance(req.get("_request_id"), int) else {}
        env_patch = req.get("_env") if isinstance(req.get("_env"), dict) else {}
        for k in applied_env - set(env_patch):
            os.environ.pop(k, None)  # 上轮下发、本轮没有的键回收（防环境泄漏）
        applied_env = set(env_patch)
        for k, v in env_patch.items():
            try:
                os.environ[str(k)] = str(v)
            except Exception:  # noqa: BLE001
                pass
        # 流式：每片译文即时发 delta（后端工池→面板逐字涌现·用户 2026-08-05「要流式输出」）
        try:
            out, err = _do_translate(req, on_delta=lambda d: _emit({**tag, "type": "delta", "text": d}))
        except Exception:  # noqa: BLE001 单句失败不应结束后续对话，避免把内部异常或凭据返回客户端
            _emit({**tag, "type": "error", "error": "翻译未完成，请重试"})
            continue
        if err:
            _emit({**tag, "type": "error", "error": err})
        else:
            _emit({**tag, "type": "result", "data": {"text": out}})


def cmd_asr(_args: argparse.Namespace) -> None:
    """语音识别 / 说话转文字（麦克风语音输入用它）：把一小段录音交给**配置的火山语音识别大模型**转成文字。

    stdin JSON：{asrGen:{baseURL,apiKey,model}, audioB64:<WAV 录音的 base64，可带 data: 前缀>, format?}。
    只接火山方舟豆包；非火山地址 / 识别失败都如实回 {type:error}，后端据此**自动退回本机免费识别**（麦克风绝不哑）。
    走官方文档给的 plan WebSocket 端点 /api/v3/plan/sauc/bigmodel_nostream（资源 volc.seedasr.sauc.duration），
    与对话/语音合成**同一把火山方舟专属密钥**即可识别（引擎已用纯标准库实现该 WebSocket 客户端；早前误走非 plan 极速版 HTTP 口才 401，见 #559）。
    """
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return
    cfg = req.get("asrGen") if isinstance(req.get("asrGen"), dict) else {}
    base_url = (cfg or {}).get("baseURL")
    model = (cfg or {}).get("model")
    audio_b64 = (req.get("audioB64") or "").strip()
    if not base_url or not model:
        _emit({"type": "error", "error": "未配置云端语音识别模型"})
        return
    if not audio_b64:
        _emit({"type": "error", "error": "没有要识别的音频"})
        return
    from . import volcvoice as _volc

    from . import tokenhub
    recognize = tokenhub.recognize if tokenhub.supports(base_url, model, "asr") else _volc.recognize
    if recognize is _volc.recognize and not _volc.is_volces(base_url):
        _emit({"type": "error", "error": "该服务商的语音识别还没接入，请选择已支持的转写模型。"})
        return
    fmt = (req.get("format") or "wav").strip() or "wav"
    try:
        text = recognize(base_url, cfg.get("apiKey"), model, audio_b64, fmt=fmt)
    except Exception as e:  # noqa: BLE001 识别失败不崩，如实回 error；后端据此退回本机免费识别（麦克风绝不哑）
        _emit({"type": "error", "error": str(e)[:300]})
        return
    _emit({"type": "result", "data": {"text": text or ""}})
    _emit({"type": "done"})


def cmd_tts_voices(_args: argparse.Namespace) -> None:
    """列出当前语音合成大模型可选的朗读音色（用户 2026-07-03「使用体验里可选大模型朗读音色」）。

    stdin JSON：{speechGen:{baseURL,apiKey,model}}；stdout：{type:result, data:{source, voices:[{id,label,default?}]}}。
    复用 tts.list_speech_voices（灵刻问平台 schema / MiniMax 官方系统音色榜单 / 其它厂商如实回空列表）。
    列表取不到只回空列表、绝不报错挡朗读——音色下拉是锦上添花，朗读本身与它无关。
    """
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return
    cfg = req.get("speechGen") if isinstance(req.get("speechGen"), dict) else {}
    base_url = (cfg or {}).get("baseURL")
    model = (cfg or {}).get("model")
    if not base_url or not model:
        _emit({"type": "error", "error": "未配置语音合成模型"})
        return
    from .tts import list_speech_voices

    try:
        data = list_speech_voices(base_url, cfg.get("apiKey"), model)
    except Exception:  # noqa: BLE001 兜底再兜底：任何异常都回空列表，绝不让"列音色"这种锦上添花的事挡路
        data = {"source": "none", "voices": []}
    _emit({"type": "result", "data": data})
    _emit({"type": "done"})


def cmd_tts_clone(_args: argparse.Namespace) -> None:
    """声音克隆（用户 2026-07-03「按一下按钮开麦克风，说 10 秒就把用户音色克隆下来」）。

    stdin JSON：{speechGen:{baseURL,apiKey,groupId?}, audioB64:<WAV 录音的 base64，可带 data: 前缀>, voiceId?}。
    复用 tts.clone_voice（上传→绑定，MiniMax /v1/files/upload + /v1/voice_clone），成功输出 {type:result, data:{voiceId}}。
    平台硬约束（≥10 秒、≤5 分钟、<20MB、只支持 MiniMax）全部**如实报错**，绝不假装克隆成功。
    """
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return
    cfg = req.get("speechGen") if isinstance(req.get("speechGen"), dict) else {}
    base_url = (cfg or {}).get("baseURL")
    if not base_url:
        _emit({"type": "error", "error": "未配置语音合成模型——请先在「模型 → 声音 → 语音合成」配好 MiniMax 再来克隆。"})
        return
    from . import lingke as _lingke

    if _lingke.is_lingke(base_url):
        _emit({"type": "error", "error": (
            "灵刻平台暂不支持在线声音克隆。请把「语音合成」改配成 MiniMax（海螺）语音模型（如 speech-2.6-turbo）再来克隆；"
            "克隆好的音色也在 MiniMax 下使用。"
        )})
        return
    b64 = (req.get("audioB64") or "").strip()
    if b64.startswith("data:"):
        b64 = b64.split(",", 1)[-1]
    if not b64:
        _emit({"type": "error", "error": "没有收到录音数据，请重新录制。"})
        return
    try:
        audio = base64.b64decode(b64, validate=True)
    except ValueError:  # binascii.Error 是 ValueError 子类，一并接住
        _emit({"type": "error", "error": "录音数据解码失败（不是有效的 base64），请重新录制。"})
        return

    from .tts import clone_voice

    def _stage(stage: str) -> None:
        _emit({"type": "status", "text": "正在上传录音…" if stage == "upload" else "正在克隆音色…"})

    try:
        res = clone_voice(
            base_url, cfg.get("apiKey"), audio,
            voice_id=(req.get("voiceId") or "").strip(),
            group_id=(cfg.get("groupId") or ""),
            on_progress=_stage,
        )
    except Exception as e:  # noqa: BLE001 克隆失败如实回 error（时长不足/涉敏/平台错误原话带回），绝不假装成功
        _emit({"type": "error", "error": str(e)[:400]})
        return
    _emit({"type": "result", "data": {"voiceId": res["voice_id"]}})
    _emit({"type": "done"})
