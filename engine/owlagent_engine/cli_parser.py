"""argparse 全命令登记族（2026-08-24 从 cli.py 等价拆出）：build_parser——全部子命令/参数/默认值登记表。
逐字节平移（仅把被引用的 cmd_* handler 改成 `_c.` 运行期读：handler 本体在 cli.py 与各 cli_* 族、由 cli.py 尾部再导出）。
★ mock 缝与 cli_chat 同一条：`_c` 在函数内 import（绝不顶格 from . import cli）——`-m owlagent_engine.cli` 子进程入口下
模块是以 __main__ 身份跑的，顶格 import 会触发环形双执行把 cli_parser 卡在半成品（真机现形即修）；
函数内 import 推迟到 main() 调 build_parser 时，彼时 cli 已就绪（惰性转调·避开 -m 环形双执行）。
cli.py 原样再导出 build_parser（main/测试访问面不变）。
"""
import argparse
import contextlib
import json
import os
import re
import sys
import time


# 纯流程目录操作只读写本地 FlowStore。运行、单步执行等命令仍走完整的权限与网络策略检查。
RPA_CATALOG_COMMANDS = ("list", "create")


def _rpa_emit(obj):
    # 换行和内容一次写出去：心跳在另一个线程里报，分两次写会和别的行搅成一行，后端就读不出来
    print(json.dumps(obj, ensure_ascii=False) + "\n", end="", flush=True)


def _rpa_root():
    return os.environ.get("OWLAGENT_APP_DATA") or os.path.expanduser(os.path.join("~", ".owlagent", "app"))


def _hand_over(rec):
    """一步做完，把它做好的文件写进交接目录，记录里只留文件名（handoff），由后端收进媒体库再删掉（后端 rpa/outbox.ts，两边目录要一致）。
    不随结果那一行 JSON 交：几 MB 的图片、PPT 会把那行撑得很长，而且中途被停下时就来不及交了。写不进去的记下原因（lost）。
    就地改 rec["outputs"]：最后的结果和运行记录用的是同一份，不用再各剥一遍文件内容。"""
    import base64

    box = os.path.join(_rpa_root(), "rpa", "logs", "outputs")  # 放在 logs 下面，备份不会打进去
    for o in rec.get("outputs") or []:
        data = o.pop("b64", None)
        if not data:  # 复用上次结果的步骤：文件上次已经交过了
            continue
        o["kind"] = o.get("type") or "file"  # 交接用媒体库的叫法（后端 chat/file-delivery.ts 的 ProducedFileRaw）
        name = os.urandom(16).hex()
        try:
            os.makedirs(box, exist_ok=True)
            with open(os.path.join(box, name), "wb") as fh:
                fh.write(base64.b64decode(data))
            o["handoff"] = name
        except (OSError, ValueError) as e:
            with contextlib.suppress(OSError):
                os.remove(os.path.join(box, name))
            o["lost"] = "写文件没成功：%s" % (getattr(e, "strerror", None) or e)
    return rec


def cmd_rpa_catalog(sub_cmd, req=None):
    from .rpa.store import FlowStore

    try:
        if req is None:
            req = json.loads(sys.stdin.read() or "{}")
        if not isinstance(req, dict) or sub_cmd not in RPA_CATALOG_COMMANDS:
            raise ValueError("流程目录请求无效")
        os.environ["OWLAGENT_JOB_ID"] = str(req.get("job_id") or "")
        st = FlowStore(_rpa_root(), workspace=str(req.get("ws") or ""))
        if sub_cmd == "create":
            _rpa_emit({"type": "result", "data": st.create(req)})
            return
        flows = st.list_all(status=req.get("status"), archived=bool(req.get("archived")))
        have = st.run_history_names()
        # 当前工作区没有运行账，就不再给每个流程计算一次文件路径。每次请求都会重新扫描。
        for flow in (flows if have else ()):
            try:
                last, refused = st.last_shown(flow, have=have)
                if not last:
                    continue
                badge = {"status": last.get("status"), "at": last.get("finished_at") or last.get("started_at")}
                if last.get("unverified"):
                    badge["unverified"] = last["unverified"]
                for key in ("duration_ms", "step_count", "vision_calls", "model_calls"):
                    if last.get(key) is not None:
                        badge[key] = last[key]
                flow["last_run"] = badge
                if refused:
                    flow["last_refused"] = refused  # 点过「继续执行」、被拦下了：为什么
            except Exception:  # noqa: BLE001 单条历史损坏不影响其余流程
                continue
        _rpa_emit({"type": "result", "data": flows})
    except Exception as exc:
        _rpa_emit({"type": "error", "error": str(exc)[:300]})


def serve_rpa_list():
    """工作区在启动时绑定。每行只收归档筛选位，每次重新打开目录和运行账，管道关闭就退出。"""
    ws = os.environ.pop("OWLAGENT_RPA_LIST_WS", "")
    if not ws or "/" in ws or "\\" in ws or not any(c.isalnum() or c in "-_" for c in ws):
        _rpa_emit({"type": "error", "error": "缺少有效的流程工作区"})
        return
    for line in sys.stdin:
        if line not in ("0\n", "1\n"):
            _rpa_emit({"type": "error", "error": "流程列表筛选条件无效"})
            return
        cmd_rpa_catalog("list", {"ws": ws, "archived": line == "1\n"})


def build_parser() -> argparse.ArgumentParser:
    from . import cli as _c  # 运行期读 cli 的 cmd_* handler（函数内 import·避开 -m 子进程环形双执行·见模块 docstring）
    parser = argparse.ArgumentParser(prog="owlagent-engine", description="AI业务系统 智能体引擎")
    sub = parser.add_subparsers(dest="command", required=True)

    p_ver = sub.add_parser("version", help="输出引擎版本信息")
    p_ver.set_defaults(func=_c.cmd_version)

    p_ping = sub.add_parser("ping", help="连通性自检")
    p_ping.add_argument("--message", "-m", default="pong", help="回显内容")
    p_ping.set_defaults(func=_c.cmd_ping)

    p_chat = sub.add_parser("chat", help="流式对话（从 stdin 读 JSON 请求）")
    p_chat.set_defaults(func=_c.cmd_chat)

    p_chat_serve = sub.add_parser("chat-serve", help="常驻对话工作进程（stdin 逐行收 JSON payload·每轮发 job_done）")
    p_chat_serve.set_defaults(func=_c.cmd_chat_serve)

    p_image = sub.add_parser("image", help="生成图片（从 stdin 读 JSON 请求）")
    p_image.set_defaults(func=_c.cmd_image)

    p_imgedit = sub.add_parser("image-edit", help="按标注/参考图改图（从 stdin 读 {baseURL,model,prompt,image:{b64,mime},…}）")
    p_imgedit.set_defaults(func=_c.cmd_image_edit)

    p_doc = sub.add_parser("docgen", help="生成文档（Word 等，从 stdin 读 JSON 请求）")
    p_doc.set_defaults(func=_c.cmd_docgen)

    p_p2p = sub.add_parser("pptx2pdf", help="把已有 PPT 真转成幻灯版 PDF（从 stdin 读 {pptx_b64}）")
    p_p2p.set_defaults(func=_c.cmd_pptx2pdf)

    p_pptsrc = sub.add_parser("ppt-source", help="取 PPT 可编辑源：把已有 .pptx 还原成可编辑大纲（从 stdin 读 {pptx_b64|path}）")
    p_pptsrc.set_defaults(func=_c.cmd_ppt_source)

    p_pptedit = sub.add_parser("ppt-edit", help="PPT 在线编辑·重渲染回填：从改后的大纲 + 整份选项重新生成 .pptx（从 stdin 读 JSON）")
    p_pptedit.set_defaults(func=_c.cmd_ppt_edit)

    p_pptrender = sub.add_parser("ppt-render", help="PPT 在线编辑·所见即所得预览：把大纲真渲染后反读成版面清单 JSON（从 stdin 读 JSON）")
    p_pptrender.set_defaults(func=_c.cmd_ppt_render)

    p_pptwrite = sub.add_parser("ppt-write", help="PPT 在线编辑·按框写回：把文本编辑就地打进真 pptx、保留原样式（从 stdin 读 {base,edits}）")
    p_pptwrite.set_defaults(func=_c.cmd_ppt_write)

    p_pptbg = sub.add_parser("ppt-redraw-bg", help="PPT 在线编辑·重绘背景就地换：在成品上只换被点页的满幅背景图、其余分毫不动（从 stdin 读 {base,edits?,regen_*,imageGen}）")
    p_pptbg.set_defaults(func=_c.cmd_ppt_redraw_inplace)

    p_docedit = sub.add_parser("docedit", help="原地编辑已有文档（如替换 LOGO，从 stdin 读 JSON 请求）")
    p_docedit.set_defaults(func=_c.cmd_docedit)

    p_vparse = sub.add_parser("videoparse", help="短视频无水印解析（从 stdin 读 {link}）")
    p_vparse.set_defaults(func=_c.cmd_videoparse)

    p_ext = sub.add_parser("extractdir", help="批量提取本机文件夹的文字、按上下文切批流式输出（从 stdin 读 {dir}）")
    p_ext.set_defaults(func=_c.cmd_extractdir)

    p_clog = sub.add_parser("chatlog", help="聊天记录整理：取数→整理→出 Word 原始档案，流式输出（从 stdin 读 {platform,…}）")
    p_clog.set_defaults(func=_c.cmd_chatlog)

    p_mat = sub.add_parser("materials", help="微信资料整理（不靠密钥·归集硬盘明文资料→抽 markdown），流式输出（从 stdin 读 {dest,source_roots?,with_md?}）")
    p_mat.set_defaults(func=_c.cmd_materials)

    p_kb = sub.add_parser("knowledge-base", help="把已归集的「微信资料整理」汇编成销售/产品知识库 Word，流式输出（从 stdin 读 {dir,kb_type?,target_words?,providers}）")
    p_kb.set_defaults(func=_c.cmd_knowledge_base)

    p_banalyze = sub.add_parser("brand-analyze", help="看 LOGO 自动生成品牌风格建议（配色/字体/守则/禁用项，从 stdin 读 {providers,logo:{b64,mime}}）")
    p_banalyze.set_defaults(func=_c.cmd_brand_analyze)

    p_tts = sub.add_parser("tts", help="朗读/文字转语音：用配置的语音合成大模型把文字念成 mp3（从 stdin 读 {speechGen,text,voiceId?,speed?}）")
    p_tts.set_defaults(func=_c.cmd_tts)

    p_ttsv = sub.add_parser("tts-voices", help="列出当前语音合成大模型可选的朗读音色（从 stdin 读 {speechGen}，输出 {source,voices:[...]}）")
    p_ttsv.set_defaults(func=_c.cmd_tts_voices)

    p_asr = sub.add_parser("asr", help="语音识别/说话转文字：用配置的火山语音识别大模型把录音转成文字（从 stdin 读 {asrGen,audioB64,format?}）")
    p_asr.set_defaults(func=_c.cmd_asr)

    p_translate = sub.add_parser("translate", help="实时翻译：把一段文字翻成目标语言、只回译文（从 stdin 读 {providers,text,target?,source?}）")
    p_translate.set_defaults(func=_c.cmd_translate)

    p_translate_serve = sub.add_parser("translate-serve", help="常驻翻译工：stdin 逐行 JSON 逐行回译文（后端池化复用，省每句冷启动）")
    p_translate_serve.set_defaults(func=_c.cmd_translate_serve)

    p_tl_doc = sub.add_parser("translate-savedoc", help="翻译记录存 Word：markdown→docx（从 stdin 读 {title,markdown}，纯排版零模型）")
    p_tl_doc.set_defaults(func=_c.cmd_translate_savedoc)

    p_msch = sub.add_parser("media-schema", help="取某灵刻媒体模型的完整功能与参数定义（从 stdin 读 {gen:{baseURL,apiKey,model}}，输出 {name,display_name,description,tags,input_hint,params:[...]}）")
    p_msch.set_defaults(func=_c.cmd_media_schema)

    p_ttsc = sub.add_parser("tts-clone", help="声音克隆：用一段用户录音克隆专属朗读音色（从 stdin 读 {speechGen,audioB64,voiceId?}，输出 {voiceId}）")
    p_ttsc.set_defaults(func=_c.cmd_tts_clone)

    p_autoext = sub.add_parser("auto-extract", help="会话后台自动提取记忆候选（从 stdin 读 {providers,messages}，输出 {candidates:[...]}）")
    p_autoext.set_defaults(func=_c.cmd_auto_extract)

    p_mpoll = sub.add_parser("media-poll", help="后台媒体任务单次轮询（3D 好了自动发回窗口，从 stdin 读 {kind,baseURL,apiKey,taskId,format?}，输出一条 media_task）")
    p_mpoll.set_defaults(func=_c.cmd_media_poll)

    # —— 智能录屏创作系统（C1–C8 的 AI 编排薄层，纯算法在 studio.py）——
    p_scover = sub.add_parser("studio-cover", help="C1 智能封面：融合标题/摘要/代表帧+品牌规范生成封面（从 stdin 读 {baseURL,model,title,summary?,frameDesc?,aspect?,brandStyle?}）")
    p_scover.set_defaults(func=_c.cmd_studio_cover)

    p_sposter = sub.add_parser("studio-poster", help="C8 智能背景海报：生成中央耐脏低对比、供覆盖的品牌化衬底（入参同 studio-cover）")
    p_sposter.set_defaults(func=_c.cmd_studio_poster)

    p_sillus = sub.add_parser("studio-illustrate", help="字幕一键配图：据一句字幕的意思生成一张可当视频画面用的配图（画面内不出文字·不贴 LOGO/水印·从 stdin 读 {baseURL,model,text,aspect?}）")
    p_sillus.set_defaults(func=_c.cmd_studio_illustrate)

    p_sitv = sub.add_parser("studio-image-to-video", help="字幕配图一键图生视频：把一张配图作首帧、连同它对应的字幕文字一起交给视频大模型生成一小段视频（从 stdin 读 {baseURL,model,imageB64,imageMime?,text?,seconds?}）")
    p_sitv.set_defaults(func=_c.cmd_studio_image_to_video)

    p_ssub = sub.add_parser("studio-subtitle", help="C2 智能字幕：带时间的 segments→cues+SRT+VTT；只给录音→识别整段文字但如实无逐句时间轴（从 stdin 读 {segments?|audioB64+asrGen}）")
    p_ssub.set_defaults(func=_c.cmd_studio_subtitle)

    p_sana = sub.add_parser("studio-analyze", help="C3 前置·多模态对齐：durationMs→抽帧计划；frames→逐帧识图+语音对齐；asrSentences→仅语音对齐（从 stdin 读 JSON）")
    p_sana.set_defaults(func=_c.cmd_studio_analyze)

    p_sedit = sub.add_parser("studio-edit", help="C3 智能剪辑：对齐上下文+EDL Schema→对话模型→解析+安全校验；不合法/没模型→降级光标空闲段自动剪辑（从 stdin 读 {providers,totalMs,alignment?,cursorTelemetry?}）")
    p_sedit.set_defaults(func=_c.cmd_studio_edit)

    p_sauto = sub.add_parser("studio-autocut", help="录屏自动剪辑执行层：真跑 ffmpeg 把「静音且静止」的停顿废片剪掉、拼成成片（从 stdin 读 {srcPath,outPath,minIdleMs?,maxCutRatio?,noiseDb?,freezeDb?,padMs?}）")
    p_sauto.set_defaults(func=_c.cmd_studio_autocut)

    p_sqa = sub.add_parser("studio-qa", help="视频成片技术验收：ffprobe+全解码+字幕/章节/WAV/风险提示；从 stdin 读 {srcPath,srtPath?,chapters?,scenePath?,wavPaths?,reportPath?,framesOut?}")
    p_sqa.set_defaults(func=_c.cmd_studio_qa)

    p_sexport = sub.add_parser("studio-timeline-export", help="录屏创作「按时间线导出成片」执行层 v1：真跑 ffmpeg 把视频轨各片段的素材区间逐段 trim+concat 拼成成片（单轨顺拼·空档不产黑场·多轨叠加/画面变换不纳入·从 stdin 读 {srcPath,outPath,segments=[[start,end],…]}）")
    p_sexport.set_defaults(func=_c.cmd_studio_timeline_export)

    p_sexportm = sub.add_parser("studio-timeline-export-multi", help="录屏创作「按时间线导出成片·多素材版」执行层：真跑 ffmpeg 把取自多个不同素材的片段逐段归一到同一画布后顺序拼成成片（各素材尺寸/帧率/有声无声可不同·再共用同一收尾烧字幕/套整片效果·从 stdin 读 {srcPaths=[…],outPath,segments=[[source,start,end],…],canvas,cues?,cueStyle?,outputEffects?}）")
    p_sexportm.set_defaults(func=_c.cmd_studio_timeline_export_multi)

    p_sexportc = sub.add_parser("studio-timeline-export-composite", help="录屏创作「按时间线导出成片·画中画合成版」执行层：真跑 ffmpeg 把底轨多素材顺拼成底面、各叠加层（画中画）按成片时间轴定时叠到底面上、带声叠加层原声延迟对齐后混入（再共用同一收尾烧字幕/套整片效果·从 stdin 读 {srcPaths=[…],outPath,segments=[[source,start,end],…],overlays=[{source,s,e,t,x,y,w,h},…],canvas,cues?,cueStyle?,outputEffects?}）")
    p_sexportc.set_defaults(func=_c.cmd_studio_timeline_export_composite)

    p_vfmt = sub.add_parser("video-format", help="按记忆里的视频格式输出：画幅、帧率、MP4/MOV、质量与默认 LOGO；从 stdin 读 {srcPath,outPath,format,logoB64?,applyDimensions?}")
    p_vfmt.set_defaults(func=_c.cmd_video_format)

    p_sone = sub.add_parser("studio-oneclick", help="4.1 一键成片编排：按序驱动 剪辑→字幕→解说→配乐→封面海报→画中画、步间传工程、逐步回报、单步降级重试后诚实跳过；无模型也用『原片直通/自动剪辑』出可导出基础草稿（给 outPath 则顺带真跑合成导出）·从 stdin 读 {srcPaths,durations,canvas?,outPath?,capabilities?,providers?,totalMs?,cursorTelemetry?,alignment?}")
    p_sone.set_defaults(func=_c.cmd_studio_oneclick)

    p_stx = sub.add_parser("studio-transcode", help="录屏「转成 MP4」执行层：真跑 ffmpeg 把 WebM 原样重编码成通吃各端的 H.264/AAC MP4（不剪辑、不改内容·从 stdin 读 {srcPath,outPath}）")
    p_stx.set_defaults(func=_c.cmd_studio_transcode)

    p_sgif = sub.add_parser("studio-gif", help="录屏「转成 GIF」执行层：真跑 ffmpeg 把短录屏降帧+缩宽+自适应调色板转成到处能自动循环播放的 GIF（从 stdin 读 {srcPath,outPath}）")
    p_sgif.set_defaults(func=_c.cmd_studio_gif)

    p_strim = sub.add_parser("studio-trim", help="录屏「裁掉片头片尾」执行层：真跑 ffmpeg 按秒数掐掉开头/结尾（帧级精确切·重编码成通吃各端的 MP4·从 stdin 读 {srcPath,outPath,headSec,tailSec}）")
    p_strim.set_defaults(func=_c.cmd_studio_trim)

    p_sspd = sub.add_parser("studio-speed", help="录屏「变速快进/慢放」执行层：真跑 ffmpeg 按倍率变速（2×/4× 快进·0.5× 慢放·音频 atempo 同步且保持音调·从 stdin 读 {srcPath,outPath,speed}）")
    p_sspd.set_defaults(func=_c.cmd_studio_speed)

    p_sframe = sub.add_parser("studio-frame", help="录屏「截取封面图」执行层：真跑 ffmpeg 在指定秒处截一张静帧 PNG（原生分辨率无损·用作封面/缩略图/文档配图·从 stdin 读 {srcPath,outPath,atSec}）")
    p_sframe.set_defaults(func=_c.cmd_studio_frame)

    p_scmp = sub.add_parser("studio-compress", help="录屏「压缩变小·方便分享」执行层：真跑 ffmpeg 缩到≤1280宽+提高压缩率重编码成更小的 MP4（发微信/邮件更省事·和「转成 MP4」两回事·从 stdin 读 {srcPath,outPath}）")
    p_scmp.set_defaults(func=_c.cmd_studio_compress)

    p_sboard = sub.add_parser("studio-storyboard", help="录屏「视频概览图」执行层：真跑 ffmpeg 把整段录像等距抽 9 帧（3×3）拼成一张缩略图墙 PNG（贴进文档/工单一眼看懂全片·和「截取封面图」两回事·从 stdin 读 {srcPath,outPath}）")
    p_sboard.set_defaults(func=_c.cmd_studio_storyboard)

    p_sfade = sub.add_parser("studio-fade", help="录屏「首尾淡入淡出」执行层：真跑 ffmpeg 给片头从黑场淡入、片尾淡出到黑场（有声音则声音同步淡化·分享时更像成片·片子太短自动缩短淡化时长如实报 fade_s·从 stdin 读 {srcPath,outPath}）")
    p_sfade.set_defaults(func=_c.cmd_studio_fade)

    p_sautocrop = sub.add_parser("studio-autocrop", help="录屏「去黑边」执行层：真跑 ffmpeg cropdetect 自动认出四周均匀黑边后裁掉、只留有画面那块重编码（录竖屏/带黑底窗口常见·压根没黑边则如实报 no_bars 不产假片·从 stdin 读 {srcPath,outPath}）")
    p_sautocrop.set_defaults(func=_c.cmd_studio_autocrop)

    p_svertical = sub.add_parser("studio-vertical", help="录屏「转竖屏」执行层：真跑 ffmpeg 把横屏录像重排成 9:16 手机竖屏（画面居中按宽铺满·上下留白拿同一画面放大模糊铺底·不留黑边不变形·发抖音/视频号短视频专用·源本就竖屏则如实报 already_vertical 不产假片·从 stdin 读 {srcPath,outPath}）")
    p_svertical.set_defaults(func=_c.cmd_studio_vertical)

    p_sprogress = sub.add_parser("studio-progress", help="录屏「加进度条」执行层：真跑 ffmpeg 在画面最底部压一条随播放从左往右填满的细进度条（品牌蓝进度+半透明底轨·overlay 逐帧按 t/总时长位移长条·画面尺寸内容声音一律不动·录教程/演示专用·从 stdin 读 {srcPath,outPath}）")
    p_sprogress.set_defaults(func=_c.cmd_studio_progress)

    p_sbeautify = sub.add_parser("studio-beautify", help="录屏「美化衬底」执行层：真跑 ffmpeg 把生录像按原比例缩进居中、四周补一圈柔和深色衬底裱成演示卡（成片尺寸不变·内容不裁切不变形·发朋友圈/贴 PPT 更精致·从 stdin 读 {srcPath,outPath}）")
    p_sbeautify.set_defaults(func=_c.cmd_studio_beautify)

    p_sfreeze = sub.add_parser("studio-freeze", help="录屏「定格结尾」执行层：真跑 ffmpeg 在片尾把最后一帧克隆着多停几秒·让观众看清/截图最终结果·只在尾部加时长·画面尺寸内容前段每帧不变·声音照旧补等长静音·从 stdin 读 {srcPath,outPath}")
    p_sfreeze.set_defaults(func=_c.cmd_studio_freeze)

    p_sboom = sub.add_parser("studio-boomerang", help="录屏「来回循环」执行层：真跑 ffmpeg 把画面正放一遍再倒放一遍拼成来回循环短片·网页/朋友圈自动循环无硬跳接缝·成片一律无声·尺寸不变·时长≈2×源·倒放需缓存整段故只对短录像开放·从 stdin 读 {srcPath,outPath}")
    p_sboom.set_defaults(func=_c.cmd_studio_boomerang)

    p_ssharp = sub.add_parser("studio-sharpen", help="录屏「锐化增清」执行层：真跑 ffmpeg unsharp 给偏软/被压过的录屏做适度锐化让文字边缘更清楚·尺寸不变·声音原样保留·逐帧滤镜任意时长·从 stdin 读 {srcPath,outPath}")
    p_ssharp.set_defaults(func=_c.cmd_studio_sharpen)

    p_sburn = sub.add_parser("studio-burn", help="录屏「把字幕烧进视频」执行层：真跑 ffmpeg 的 subtitles(libass) 滤镜把 SRT 逐句硬烧进画面·出一份带永久字幕的成片·任意时长·从 stdin 读 {srcPath,outPath,srtPath}")
    p_sburn.set_defaults(func=_c.cmd_studio_burn)

    p_sauto = sub.add_parser("studio-autosub", help="录屏一键字幕（自动转字幕→烧回这段录像）：抽音频→火山逐句识别→排版成带时间轴字幕→libass 硬烧回原视频·单次上传服务端一条龙·从 stdin 读 {srcPath,outPath,asrGen,format?}")
    p_sauto.set_defaults(func=_c.cmd_studio_autosub)

    p_spick = sub.add_parser("studio-pick-highlights", help="重点句挑选：对话模型从逐句字幕里挑出最值得配图/配生成视频的字幕句编号·从 stdin 读 {cues,wantImages?,wantVideos?,providers}")
    p_spick.set_defaults(func=_c.cmd_studio_pick_highlights)

    p_stv = sub.add_parser("studio-textvideo", help="4.2 图文成片：文章→分镜→逐镜配图/配音→合成出片·从 stdin 读 {text,imageGen?,voiceGen?,canvas?,outPath?,title?}")
    p_stv.set_defaults(func=_c.cmd_studio_textvideo)

    # ── RPA 插件（第十大类·用户 2026-08-16）──
    def cmd_rpa(args):
        """RPA 子命令：list/create/get/update/delete/transition/run/validate/recording。
        stdin 喂 JSON 负载，stdout 吐 {type:'result',data} 或 {type:'error',error}。"""
        sub_cmd = getattr(args, "rpa_sub", "")
        # 后端启动的录制器用标准输入感知连接断开。独立调用仍从标准输入读请求。
        linked = sub_cmd == "record-loop" and os.environ.pop("OWLAGENT_RECORD_LINK", "") == "1"
        req = {} if linked else json.loads(sys.stdin.read() or "{}")
        sub_cmd = sub_cmd or req.get("sub", "")
        if sub_cmd in RPA_CATALOG_COMMANDS:
            return cmd_rpa_catalog(sub_cmd, req)
        from .rpa import store as rpa_store, runner as rpa_runner, recorder as rpa_recorder, dsl as rpa_dsl
        data_root = _rpa_root()
        st = rpa_store.FlowStore(data_root, workspace=str(req.get("ws") or ""))
        # 团队模板库（2026-08-19·模板可见性）：自定义模板固定放管理员工作区（team 库·全员共用），
        # 流程仍按各自工作区隔离——「模板留团队」与「流程归自己」分开算。
        # admin＝后端随负载下发的「当前请求者是不是管理员」（模板可见性过滤/越权闸全靠它）。
        st_team = rpa_store.FlowStore(data_root, workspace=str(req.get("tpl_ws") or "admin"))
        req_admin = bool(req.get("admin"))
        # T105：这趟 RPA 活归谁——后端随负载下发 job_id，引擎回调 /api/browser/* 时带上它（browser.py/leads.py
        #   的 X-OwlAgent-Job 头），后端据此判采集仓归谁与浏览器实例占用者（公开模式）；本地模式后端根本不看这个头。
        #   不接这一行，RPA 的 browser.* 步骤在云端会整片被占用者约束挡住（弱化能力）。
        # ★2026-09-13 修法换轨：只写环境变量、不再 import tools 设号——tools 的导入链（mediatools→PIL→urllib）
        #   约 330ms，原先连 `rpa list` 这种纯清单调用都被迫买单（性能基线 rpaFlows200Ms 由此从 513 漂到 860）。
        #   tools._JOB_ID 首次 import 时从本环境变量读初值，语义逐字不变。
        os.environ["OWLAGENT_JOB_ID"] = str(req.get("job_id") or "")

        held = contextlib.ExitStack()  # 执行期间占着的流程，收尾时放开
        try:
            from .net import set_model_outbound_policy
            set_model_outbound_policy(req.get("outboundPolicy"))
            if sub_cmd in ("run", "run-step"):
                # 与对话共用同一安装入口；链式运行也走这里。公开模式缺有效文件卡时在动作前 fail-closed。
                from .capability_permit import apply_rpa_capability_permit

                apply_rpa_capability_permit(req)
            if sub_cmd == "export":
                # 流程分享导出（凭据默认值置空·防密码随文件外泄）
                _rpa_emit({"type": "result", "data": st.export_owlflow(req.get("id", ""))})
            elif sub_cmd == "import":
                # 导入 .owlflow.json 成新草稿（先过 DSL 严格校验·名字冲突自动加「（导入）」）
                _rpa_emit({"type": "result", "data": st.import_owlflow(req.get("flow"))})
            elif sub_cmd == "get":
                flow = st.get(req.get("id", ""))
                if flow:
                    _rpa_emit({"type": "result", "data": flow})
                else:
                    _rpa_emit({"type": "error", "error": "流程不存在"})
            elif sub_cmd == "update":
                flow = st.update(req.get("id", ""), req.get("patch", {}))
                _rpa_emit({"type": "result", "data": flow})
            elif sub_cmd == "delete":
                ok = st.delete(req.get("id", ""))
                _rpa_emit({"type": "result", "data": {"deleted": ok}})
            elif sub_cmd == "transition":
                flow = st.transition(req.get("id", ""), req.get("status", ""))
                _rpa_emit({"type": "result", "data": flow})
            elif sub_cmd == "archive":
                # 归档/恢复（2026-08-18·整理用）：从主列表收进「已归档」·一键恢复。归档流程不被链式/运行波及。
                _rpa_emit({"type": "result", "data": st.archive(req.get("id", ""))})
            elif sub_cmd == "unarchive":
                _rpa_emit({"type": "result", "data": st.unarchive(req.get("id", ""))})
            elif sub_cmd == "run":
                # 链式触发运行时深度闸（2026-08-18）：后端链式自动起流程时带 chain_depth（1=第一层自动触发），
                # 超过 3 层上限当场拒——设置门禁之外的第二道防线（数据被手改也能拦住）。
                if int(req.get("chain_depth") or 0) > 3:
                    _rpa_emit({"type": "error", "error": "链式自动触发超过 3 层上限，已拒绝执行（防失控）"})
                    return
                flow = st.get(req.get("id", ""))
                if not flow:
                    _rpa_emit({"type": "error", "error": "流程不存在"})
                    return
                if flow.get("archived"):
                    _rpa_emit({"type": "error", "error": "这个流程已归档（收进「已归档」里了）——先恢复它才能执行"})
                    return
                if not held.enter_context(st.running(flow["id"])):
                    _rpa_emit({"type": "error", "error": rpa_store.RUN_BUSY})
                    return
                # 急停按轮复位（T114）：本次回放的"轮次"＝流程 id——后端点急停时落的按轮旗
                #   `operate_stop.<流程id>.flag` 据此被本进程认出（别人那一条流程的旗绝不误伤本次）。
                try:
                    from . import csafety as _cs_round

                    _cs_round.begin_round(str(flow.get("id") or ""))
                except Exception:  # noqa: BLE001 急停复位失败绝不阻断回放
                    pass
                # ★ 能力对等（用户 2026-08-16 铁律「RPA 可调用全部能力·不允许调用失败」）：
                #   与对话**同一份**上下文装配（providers 模型链/五类媒体模型/专业数据集/大数据凭据/品牌LOGO/
                #   工具出厂覆盖）——凡对话里能用的能力，RPA 流程里同样能用，新能力自动对等。
                _c._wire_capability_contexts(req, req.get("providers"))
                # 面板执行授权（2026-08-16 真机「browser 未开启或未授权」根治）：
                # 后端按**当前用户权限**算好 allow_* 位随负载下发（与对话负载同一套口径·chat/routes.ts），
                # 引擎在此接线——缺省全 False＝安全（独立跑 CLI 不开任何高危）。
                # 操作电脑两位（allow_operate/allow_operate_act）原先刻意不开（以为回放给不了确认闭环）——
                # 2026-08-19 真机改判：寻常点击/打字早已免逐次确认、高危动作在安全链照拦，管理员按步骤所需补齐。
                from . import tools as _t
                _t.set_browser(bool(req.get("allow_browser", False)))
                _t.set_fs_read(bool(req.get("allow_fs_read", False)))
                _t.set_fs_write(bool(req.get("allow_fs_write", False)))
                _t.set_shell(bool(req.get("allow_shell", False)))
                # ★ 管理员 RPA 默认全权（用户 2026-08-19 真机「RPA 流程自动化要默认全权授权的，否则运行就会失败」）：
                # 后端 RPA 执行口对**管理员**按流程步骤所需 kind 自动补齐 allow_operate / allow_operate_act 随负载
                # 下发，引擎在此接线——录制出的 desktop.* 步骤不再步步被「未开启或未授权」拦死。
                # 普通用户不带这两位＝照旧权限闸拒+指路（actions._PERM_GUIDE）；独立跑 CLI 缺省 False＝安全。
                # 硬红线一条没松：操作电脑安全链（敏感落点/危险快捷键/打字密钥/急停热键）照走，
                # 无人值守（set_unattended）下需当场确认的高危动作照旧在 cplan 拦死。
                _t.set_operate(bool(req.get("allow_operate", False)))
                _t.set_operate_act(bool(req.get("allow_operate_act", False)))
                _t.set_disabled_tools(req.get("disabled_tools"))
                _t.set_unattended(True)  # 回放没有方案卡界面：propose_plans 走编号文字列表（与通道同口径）
                # ★T109：在场档按**负载**定，与上面那行写死的 unattended 是两件事（那行是投递属性、刻意写死，别改成读 payload）——
                #   面板手动点「执行」（后端不带 unattended）＝有人就在屏幕前，行为逐字节不变；
                #   链式自动触发（A 成功自动跑 B）或调用方显式声明 → attended=False：危险但合法的 shell.exec 当场诚实拒绝，
                #   不再挂一张永远没人点的确认卡（那张卡今天还会被 success_check.not_empty 误判成「成功」＝假成功）。
                #   桌面步骤不受影响：operate.py 对确定性回放（_RPA_REPLAY）另有「编排时已预授权」豁免，见该处注释。
                _t.set_attended(not bool(req.get("unattended", False)))
                # 审批/人工输入暂停后的「继续执行」（用户 2026-08-16）：resume=true → 取最近一次 waiting 运行账
                # 的断点与变量，从下一个节点接着跑（审批视为已通过）。含循环的流程语义不精确，v1 如实拒绝续跑。
                resume = None
                if req.get("resume"):
                    # 断点只认**最新一条**运行账（黑盒报告 BUG-31）：原先 last_failed_run 会翻旧账——
                    # 续跑成功后历史里那条旧 waiting 还在，再次被 resume 就会从老断点重放后续步骤（重复副作用）。
                    last = st.latest_run(flow["id"])
                    if not last or last.get("status") != "waiting":
                        _rpa_emit({"type": "error", "error": "这个流程没有暂停中的运行可继续（先点「执行」跑一次）"})
                        return
                    stuck = st.cannot_resume(last, flow)
                    if stuck:
                        _rpa_emit({"type": "error", "error": stuck})
                        return
                    shut = st.archived_inside(last)
                    if shut:
                        _rpa_emit({"type": "error", "error": "上次停在子流程「%s」里，它已经归档了。先恢复它，再点「继续执行」" % shut})
                        return
                    if last.get("unverified") or any(
                            isinstance(s, dict) and s.get("status") == "pending_check" for s in last.get("steps") or []):
                        _rpa_emit({"type": "error", "error": "上次运行还有结果未知的步骤，请先人工核对；核对后再继续，绝不自动重放"})
                        return
                    # 后面还要用、又没有留底的凭据，这次也没带上来：先请用户填，不往下跑。在这里拦下，暂停的断点还在，填好照样接着跑
                    saved, refill = st.resume_variables(last, flow)
                    given = req.get("input") or req.get("variables") or {}
                    if "input" in refill and st._asked_secret(last) is not None:
                        answer = given.get("input")
                        if answer is None or not str(answer).strip():
                            _rpa_emit({"type": "error", "error": "后面的步骤需要这次的回答。请先填写「input」，再点「提交并继续」。流程仍停在原处。"})
                            return
                    refill = [n for n in refill if given.get(n) in (None, "")]
                    if refill:
                        _rpa_emit({"type": "error", "error": "续跑前请重新填写" + "、".join("「%s」" % n for n in refill)
                                   + "：上次填的没有留底，或者密钥换过、解不开了。到「RPA 流程自动化」面板点「继续执行」，在填参卡里填好，就从暂停的地方接着跑"})
                        return
                    approval = dict(last.get("approval") or {})
                    if approval:
                        approval["approved"] = True
                    resume = {"from_node": int(last.get("paused_node_index")),
                              "inside": last.get("paused_in"),
                              "run_id": last.get("run_id"),
                              "variables": saved,
                              "secret_names": st.resume_secret_names(last),
                              "approval": approval}
                # 实时进度（面板右栏逐步点亮）：每步落定吐一行 step 事件（最终 result 仍是最后一行，后端照常解析）
                def _on_step(rec):
                    _rpa_emit({"type": "step", "step": _hand_over(rec)})

                def _flow_loader(ref):
                    # 先按 id、再按名称；同名多条时只认恰好一条已发布的，否则抛歧义（runner 如实判这一步失败、绝不悄悄挑一条）
                    return st.resolve_ref(ref, prefer_published=True)
                # ★长步不再"安静半小时"（T130 配套）：回放期间把工具心跳接到 stdout——一张图跑五分钟、
                #   一批跑半小时，工具执行期每 30 秒吭一声（T122 heartbeat_scope），后端「连续无进展才判死」
                #   的看门狗就认得出「它正在真干活」，绝不误杀。与对话链 cli_chat 同一把尺，不新造第二套判据。
                #   前端零影响：SSE 只转 step/step_start，heartbeat 天然被忽略。
                try:
                    from . import tools as _t_hb

                    _t_hb.set_task_event(lambda ev: _rpa_emit(ev))
                except Exception:  # noqa: BLE001 心跳接不上绝不阻断回放（最坏退回今天的"长步不吭声"）
                    pass
                # 会动鼠标键盘的流程：装上全局急停和退出松键（与对话同一处），键盘焦点被流程占着时也停得下来
                from . import desktop_guard
                _guard = desktop_guard.arm(lambda text: _rpa_emit({"type": "notice", "text": text})) \
                    if req.get("allow_operate_act") and desktop_guard.needs_desktop(flow.get("steps")) else None
                # 变量是不是用户本人这次填的：面板上手动点「执行」才算；链式自动触发、声明无人在场的都不算（凭据步骤据此决定能不能填密码框）
                by_user = not (req.get("unattended") or req.get("triggered_by") or int(req.get("chain_depth") or 0))
                try:
                    result = rpa_runner.run_flow(flow, variables=req.get("input") or req.get("variables") or {}, resume=resume,
                                                 filled_by_user=by_user,
                                                 on_step=_on_step,
                                                 on_step_start=lambda rec: _rpa_emit({"type": "step_start", "step": rec}),
                                                 flow_loader=_flow_loader, receipt_store=st)
                finally:
                    if _guard:
                        _guard.uninstall()
                out_dict = result.to_dict()
                # 链式运行如实标注（2026-08-18）：由「上游流程」成功后自动触发的运行，账上和回执都带 triggered_by
                if req.get("triggered_by"):
                    out_dict["triggered_by"] = str(req["triggered_by"])[:120]
                slim = dict(out_dict)  # 记进运行历史的那份：多一项预检结果
                try:
                    # 预检结果写进运行账（2026-08-19 回放稳定三件套·无人值守路径不弹卡——定时/链式/手动
                    # 跑的账上都留一份「当时窗口齐不齐、分辨率变没变」，复盘有凭据）。只读检查·失败不连累运行。
                    from .rpa import precheck as rpa_precheck
                    slim["precheck"] = rpa_precheck.precheck(flow.get("steps") or [], flow.get("recording_metadata") or {})
                except Exception:  # noqa: BLE001 预检失败不连累记账
                    pass
                try:
                    rpa_store.until_saved(lambda: st.record_run(flow["id"], slim, secrets=result.resume_secrets(), found=result.found_secrets))  # 运行历史（面板查账/对话侧失败分析共用）
                except Exception as e:  # noqa: BLE001 记账失败不连累执行结果返回
                    _rpa_emit({"type": "notice", "text": f"这次的运行记录没有保存下来，运行历史里查不到：{e}"})
                out_dict.pop("resume_refill", None)  # 能不能加密要记账时才知道，要不要重新填以运行历史为准
                _rpa_emit({"type": "result", "data": out_dict})
            elif sub_cmd == "precheck":
                # 就绪预检（2026-08-19·回放稳定三件套）：跑前只读检查——窗口齐不齐/分辨率变没变。
                # 两种形态：{id}＝预检已存流程（分辨率对照它的 recording_metadata）；
                # {steps:[...], screen_w?, screen_h?}＝预检内联步骤（编排器单步试跑用·没带分辨率就跳过那项）。
                # 全程只读：不执行任何动作、不写任何文件。
                from .rpa import precheck as rpa_precheck
                steps = req.get("steps")
                rec_meta = None
                if isinstance(steps, list):
                    rec_meta = {"screen_w": req.get("screen_w"), "screen_h": req.get("screen_h")}
                else:
                    _pf = st.get(req.get("id", ""))
                    if not _pf:
                        _rpa_emit({"type": "error", "error": "流程不存在"})
                        return
                    steps = _pf.get("steps") or []
                    rec_meta = _pf.get("recording_metadata") or {}
                _rpa_emit({"type": "result", "data": rpa_precheck.precheck(steps, rec_meta)})
            elif sub_cmd == "validate":
                # 支持两种形态：{id}＝校验已存流程；{flow}＝内联校验**未保存草稿**（可视化编排器即时校验用）。
                flow = st.get(req.get("id", "")) if req.get("id") else req.get("flow")
                if not flow:
                    _rpa_emit({"type": "error", "error": "流程不存在（也没提供内联 flow）"})
                    return
                try:
                    rpa_dsl.validate_flow(flow)
                    _rpa_emit({"type": "result", "data": {"valid": True}})
                except rpa_dsl.DslError as e:
                    _rpa_emit({"type": "result", "data": {"valid": False, "errors": str(e)}})
            elif sub_cmd == "dry-run":
                # 干跑（2026-08-18）：按执行顺序推演但绝不真执行任何动作——不装能力上下文、
                # 不联网、不落任何副作用；支持 {id}=已存流程 / {flow}=未保存草稿（编排器即时干跑）。
                from .rpa import dryrun as rpa_dryrun
                flow = st.get(req.get("id", "")) if req.get("id") else req.get("flow")
                if not flow:
                    _rpa_emit({"type": "error", "error": "流程不存在（也没提供内联 flow）"})
                    return

                def _dry_loader(ref):
                    return st.resolve_ref(ref, prefer_published=True)  # 与真跑同一把尺（歧义交给 dryrun 如实标问题）

                report = rpa_dryrun.dry_run(flow, variables=req.get("variables") or {}, flow_loader=_dry_loader)
                _rpa_emit({"type": "result", "data": report})
            elif sub_cmd == "tools":
                # 全量引擎工具清单（可视化编排「能力模块」的参数 schema 单一真源）——**不经授权过滤**：
                # 目录要列全量，可用性由运行时授权闸判定；每条带 gated 标注（如 image/video/browser＝需配模型/权限）。
                from . import tools as _t_tools
                data = []
                for name, t in _t_tools.TOOLS.items():
                    data.append({
                        "name": name,
                        "description": str(t.get("description") or "")[:600],
                        "parameters": t.get("parameters") or {"type": "object", "properties": {}},
                        "gated": t.get("gated") or "",
                        "danger": t.get("danger") or "low",
                        "side_effect": bool(t.get("side_effect")),
                    })
                _rpa_emit({"type": "result", "data": data})
            elif sub_cmd == "modules":
                from .rpa import modules as rpa_modules
                _rpa_emit({"type": "result", "data": rpa_modules.primitive_modules()})
            elif sub_cmd == "recording":
                events = req.get("events") or []
                name = req.get("name", "录制的流程")
                flow = rpa_recorder.create_flow_from_recording(events, name)
                _rpa_emit({"type": "result", "data": flow})
            elif sub_cmd == "weekly-stats":
                # 使用周报统计（2026-08-18）：上周一 00:00 ～ 本周一 00:00 全部运行账真计量聚合（后端排版中文简报）
                from .rpa import weekly as rpa_weekly
                _rpa_emit({"type": "result", "data": rpa_weekly.weekly_stats(st)})
            elif sub_cmd == "runs":
                runs = st.public_runs(req.get("id", ""), n=int(req.get("n", 5) or 5))
                _rpa_emit({"type": "result", "data": runs})
            elif sub_cmd == "run-step":
                # 单步试跑（编排器「试跑此步」·调参数不用整跑）：与 run 同一份能力上下文+授权位。
                _c._wire_capability_contexts(req, req.get("providers"))
                from . import tools as _t2
                _t2.set_browser(bool(req.get("allow_browser", False)))
                _t2.set_fs_read(bool(req.get("allow_fs_read", False)))
                _t2.set_fs_write(bool(req.get("allow_fs_write", False)))
                _t2.set_shell(bool(req.get("allow_shell", False)))
                # 与 run 同口径：管理员由后端按步骤 kind 自动补齐操作电脑授权位（普通用户缺省 False＝照旧拒+指路）。
                _t2.set_operate(bool(req.get("allow_operate", False)))
                _t2.set_operate_act(bool(req.get("allow_operate_act", False)))
                _t2.set_disabled_tools(req.get("disabled_tools"))
                # ★T109：单步试跑恒是面板上的手动动作（后端不带 unattended）＝有人在场，与今天缺省一字不差；
                #   这里显式接线是防未来漏设（万一哪天有调用方声明了无人值守，闸能真生效）。
                _t2.set_attended(not bool(req.get("unattended", False)))
                step = req.get("step") or {}
                if not isinstance(step, dict) or not step.get("kind"):
                    _rpa_emit({"type": "error", "error": "必须提供 step（单个步骤节点）"})
                    return
                import hashlib as _hashlib

                ctx = {"last_output": "", "page_text": ""}
                ctx.update(req.get("variables") or {})
                subbed = rpa_runner.substitute(step, ctx)
                canonical = json.dumps(subbed, ensure_ascii=False, sort_keys=True, default=str)
                step_flow_id = "step_" + _hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:32]
                step_flow = {"id": step_flow_id, "name": "单步试跑", "steps": [subbed]}
                resume = None
                if req.get("resume"):
                    last = st.latest_run(step_flow_id)
                    if not last or last.get("status") != "waiting":
                        _rpa_emit({"type": "error", "error": "这个步骤没有暂停中的运行可继续"})
                        return
                    stuck = st.cannot_resume(last, step_flow)
                    if stuck:
                        _rpa_emit({"type": "error", "error": stuck})
                        return
                    if last.get("unverified") or any(
                            isinstance(s, dict) and s.get("status") == "pending_check" for s in last.get("steps") or []):
                        _rpa_emit({"type": "error", "error": "结果未知，请先人工核对；核对后再继续，绝不自动重放"})
                        return
                    approval = dict(last.get("approval") or {})
                    if approval:
                        approval["approved"] = True
                    resume = {"from_node": int(last.get("paused_node_index")),
                              "run_id": last.get("run_id"),
                              "variables": last.get("resume_vars") or {},
                              "approval": approval}
                from . import desktop_guard
                _guard = desktop_guard.arm() if req.get("allow_operate_act") and desktop_guard.needs_desktop([subbed]) else None
                _t2.set_task_event(_rpa_emit)  # 长步骤的心跳，与 run 一样：不报的话，生成视频这类步骤会被后端当成卡死
                try:
                    result = rpa_runner.run_flow(
                        step_flow, variables=req.get("variables") or {}, resume=resume, receipt_store=st)
                finally:
                    if _guard:
                        _guard.uninstall()
                out_dict = result.to_dict()
                slim = json.loads(json.dumps(out_dict, ensure_ascii=False))
                for _s in slim.get("steps", []):
                    for _o in _s.get("outputs") or []:
                        if isinstance(_o, dict):
                            _o.pop("b64", None)
                st.record_run(step_flow_id, slim)
                r = dict(result.steps[-1]) if result.steps else {
                    "status": result.status, "detail": result.error or "续跑完成，无剩余步骤"}
                r.pop("output", None)
                r["run_id"] = result.run_id
                if result.paused_node_index is not None:
                    r["paused_node_index"] = result.paused_node_index
                if result.approval:
                    r["approval"] = dict(result.approval)
                if result.error:
                    r["error"] = result.error
                if isinstance(r.get("outputs"), list):
                    r["outputs"] = [{k: v for k, v in o.items() if k != "b64"} for o in r["outputs"] if isinstance(o, dict)]
                _rpa_emit({"type": "result", "data": r})
            elif sub_cmd == "versions":
                _rpa_emit({"type": "result", "data": st.list_versions(req.get("id", ""))})
            elif sub_cmd == "get-version":
                _rpa_emit({"type": "result", "data": st.get_version(req.get("id", ""), req.get("version"))})
            elif sub_cmd == "rollback":
                flow = st.rollback(req.get("id", ""), req.get("version"))
                _rpa_emit({"type": "result", "data": flow})
            elif sub_cmd == "runs-clear":
                _rpa_emit({"type": "result", "data": {"cleared": st.clear_runs(req.get("id", ""))}})
            elif sub_cmd == "record-loop":
                # 录制主循环（后端以独立子进程拉起·见到 STOP 旗标即退）
                from .rpa import capture as rpa_capture
                sess = os.path.join(data_root, "rpa", "recording")
                gone = rpa_capture.watch_backend(0) if linked else None
                n = rpa_capture.run_capture_loop(sess, parent_gone=gone.is_set if gone is not None else None)
                _rpa_emit({"type": "result", "data": {"events": n}})
            elif sub_cmd == "desktop-status":
                # 桌面能力现状（只查询，绝不弹授权窗）；request＝用户点了「去授权」，才让系统弹窗并打开设置页
                from . import desktop_port
                if req.get("request"):
                    _rpa_emit({"type": "result", "data": desktop_port.request_permission(str(req["request"]))})
                else:
                    _rpa_emit({"type": "result", "data": desktop_port.status()})
            elif sub_cmd == "record-status":
                from .rpa import capture as rpa_capture
                sess = os.path.join(data_root, "rpa", "recording")
                evs = rpa_capture.read_events(sess)
                data = {"events": len(evs)}
                _meta = rpa_capture.read_meta(sess)
                for _k in ("error", "stop_click_removed"):   # 录不了的原因 / 已自动去掉「停止」那一下，面板如实显示
                    if _meta.get(_k):
                        data[_k] = _meta[_k]
                if req.get("preview"):
                    # 动作一个不少全给：前端确认后把这份交回来生成流程，这里少给几个，流程就少几步。
                    # 点击带上当时的截图，只带前 500 个动作的，再多那一行太大
                    import base64 as _b64
                    prev = []
                    for i, ev in enumerate(evs):
                        e = dict(ev)
                        shot = e.pop("shot", "")
                        if shot:
                            e["shot"] = shot  # 文件名保留给「AI 认元素」（recommend-locator 按它找留证图）
                        if shot and i < 500:
                            sp = os.path.join(sess, "shots", shot)
                            try:
                                with open(sp, "rb") as fh:
                                    e["shot_url"] = "data:image/png;base64," + _b64.b64encode(fh.read()).decode("ascii")
                            except OSError:
                                pass
                        prev.append(e)
                    data["preview"] = prev
                _rpa_emit({"type": "result", "data": data})
            elif sub_cmd == "record-convert":
                # 读最近录制的事件 → 转 DSL 草稿（不去重/不落库·返回给后端走 create 校验）
                from .rpa import capture as rpa_capture
                sess = os.path.join(data_root, "rpa", "recording")
                evs = req.get("events") if isinstance(req.get("events"), list) and req.get("events") else rpa_capture.read_events(sess)
                if not evs:
                    _why = rpa_capture.read_meta(sess).get("error")
                    _rpa_emit({"type": "error", "error": _why or "没有录制到任何操作（录的时候动一动鼠标点几下）"})
                    return
                draft = rpa_recorder.create_flow_from_recording(
                    evs, req.get("name") or "录制的流程",
                    meta=rpa_capture.read_meta(sess))  # 录制时的屏幕分辨率随流程落库（回放预检对照用）
                _rpa_emit({"type": "result", "data": draft})
            elif sub_cmd == "recommend-locator":
                # 视觉定位推荐（2026-08-17）：录制留证截图 → 视觉模型认元素 → 推荐最稳定位文字。
                # 与对话同一口视觉模型（_c._wire_capability_contexts 装配方能识图）；认不出/没模型/没图 → 诚实 ok=False，绝不编造。
                import base64 as _b64rec
                from .rpa import recommend as rpa_recommend
                _c._wire_capability_contexts(req, req.get("providers"))
                ev = req.get("event") if isinstance(req.get("event"), dict) else {}
                shot = str(req.get("shot") or ev.get("shot") or "")
                sess = os.path.join(data_root, "rpa", "recording")
                data_url = ""
                if shot:
                    try:
                        with open(os.path.join(sess, "shots", shot), "rb") as fh:
                            data_url = "data:image/png;base64," + _b64rec.b64encode(fh.read()).decode("ascii")
                    except OSError:
                        data_url = ""
                from . import digest as _dig
                from . import tools as _trec

                def _vision(system, user, imgs):
                    return _dig._vision_describe(_trec._CHAT_PROVIDERS, system, user, imgs)

                rec = rpa_recommend.recommend_locator(ev, _vision if data_url else None, data_url)
                if rec:
                    _rpa_emit({"type": "result", "data": {"ok": True, "recommendation": rec}})
                else:
                    _rpa_emit({"type": "result", "data": {"ok": False, "error": "没认出来（截图缺失/看不清/未配识图模型）——请手动确认这步操作的是哪个元素"}})
            elif sub_cmd == "repair-step":
                # 失败步骤修复闭环（2026-08-18）：失败步骤定义+错误回执 → 对话模型产出修复版
                # → 安全闸（风险只降不升/幂等字段拒改）→ validate_node 校验。不过就 ok=False 如实拒，绝不硬造。
                from .rpa import repair as rpa_repair
                _c._wire_capability_contexts(req, req.get("providers"))
                from . import digest as _digrep
                from . import tools as _trep

                def _llm(system, prompt):
                    return _digrep._summarize(_trep._CHAT_PROVIDERS, system, prompt) or ""

                step = req.get("step") if isinstance(req.get("step"), dict) else None
                if not step or not step.get("kind"):
                    _rpa_emit({"type": "error", "error": "必须提供 step（失败的步骤定义）"})
                    return
                r = rpa_repair.repair_step(step, req.get("error") or "", _llm)
                _rpa_emit({"type": "result", "data": r})
            elif sub_cmd == "record-stopped":
                # P1-01：手动停止被硬杀后引擎写不了账——后端把收拢到的部分步骤送来，这里如实落终态账。
                # T130：终态不再写死「stopped」——后端还会送来 timeout（连续无进展被中断）与 failed（引擎级失败，
                # 一步都没跑起来）。按**白名单**认这三种，别的一律按 stopped 归口（白名单优于黑名单）。
                run = req.get("run") if isinstance(req.get("run"), dict) else {}
                _st = str(run.get("status") or "").strip()
                run["status"] = _st if _st in ("stopped", "timeout", "failed") else "stopped"
                run.setdefault("error", {"timeout": "长时间没有任何进展，已中断", "failed": "执行失败"}.get(run["status"], "已被手动停止"))
                run.setdefault("finished_at", int(time.time() * 1000))
                run.setdefault("steps", [])
                n = rpa_store.until_saved(lambda: st.record_run(req.get("id", ""), run))
                _rpa_emit({"type": "result", "data": {"recorded": True, "runs": n}})
            elif sub_cmd == "runs-annotate":
                # 后端把做好的文件收进媒体库后，把下载链接补进这一次的运行记录。最后一条不是这一次的就不补：
                # 这一次没记成时，最后一条是更早那次的，补上去会把那次的下载链接盖掉
                fid, at = req.get("id", ""), req.get("started_at")
                ok = rpa_store.until_saved(lambda: (st.last_runs(fid, n=1) or [{}])[-1].get("started_at") == at
                                  and st.annotate_last_run(fid, req.get("files") or []))
                _rpa_emit({"type": "result", "data": {"annotated": ok}})
            elif sub_cmd == "runs-verify":
                # 运行账「待核对」步骤的人工收口（confirm=标记已核对 / reset=退回重核）——单条/批量同一方法
                _rpa_emit({"type": "result", "data": st.verify_pending(
                    req.get("id", ""), action=str(req.get("action") or "confirm"),
                    started_at=req.get("started_at"))})
            elif sub_cmd == "templates":
                from .rpa import templates as rpa_templates
                tid = req.get("id", "")
                if tid:
                    # 先内置后自定义（「一键存为模板」的团队模板与内置同一列表·同一实例化链路）
                    tpl = rpa_templates.get_template(tid)
                    if tpl is None and tid.startswith("tpl_custom_"):
                        tpl = st_team.get_custom_template(tid, viewer_is_admin=req_admin)
                    if tpl:
                        # 模板预览（OA-20260819-05）：逐步中文名+「这步做什么」+ 风险摘要（站点/产物/是否调用模型），
                        # 引擎算好（单一真源），前端只渲染；内部 kind 由前端收进「高级信息」折叠。
                        data = dict(tpl)
                        data["preview"] = rpa_templates.template_preview(tpl)
                        _rpa_emit({"type": "result", "data": data})
                    else:
                        _rpa_emit({"type": "error", "error": f"模板不存在「{tid}」"})
                else:
                    data = rpa_templates.list_templates() + st_team.list_custom_templates(viewer_is_admin=req_admin)
                    _rpa_emit({"type": "result", "data": data})
            elif sub_cmd == "save-template":
                # 一键存为模板（2026-08-18）：流程 → 团队模板（凭据默认值不进模板）。
                # 可见性（2026-08-19）：默认全员可见；「仅管理员可见」只有管理员能设（双闸·引擎侧也拒）。
                vis = str(req.get("visibility") or "all")
                if vis == "admin" and not req_admin:
                    _rpa_emit({"type": "error", "error": "仅管理员可设「仅管理员可见」——去掉该选项即可存成全员可见模板"})
                    return
                flow = st.get(req.get("id", ""))
                if not flow:
                    _rpa_emit({"type": "error", "error": f"流程 {req.get('id', '')} 不存在"})
                    return
                _rpa_emit({"type": "result", "data": st_team.save_as_template(req.get("id", ""), visibility=vis, flow=flow)})
            elif sub_cmd == "delete-template":
                ok = st_team.delete_custom_template(req.get("id", ""), viewer_is_admin=req_admin)
                _rpa_emit({"type": "result", "data": {"deleted": ok}})
            elif sub_cmd == "set-template-visibility":
                # 改模板可见性（2026-08-19·管理员专用口）：权限闸在后端（非管理员 403），引擎侧再校验参数。
                if not req_admin:
                    _rpa_emit({"type": "error", "error": "改模板可见性仅管理员可操作"})
                    return
                _rpa_emit({"type": "result", "data": st_team.set_template_visibility(
                    req.get("id", ""), str(req.get("visibility") or ""))})
            elif sub_cmd == "instantiate":
                from .rpa import templates as rpa_templates
                tid = req.get("id", "")
                if not tid:
                    _rpa_emit({"type": "error", "error": "必须提供模板 ID"})
                    return
                tpl = rpa_templates.get_template(tid)
                if tpl is None and tid.startswith("tpl_custom_"):
                    tpl = st_team.get_custom_template(tid, viewer_is_admin=req_admin)  # 仅管理员可见的模板普通用户实例化＝中文拒
                if not tpl:
                    _rpa_emit({"type": "error", "error": f"模板不存在「{tid}」"})
                    return
                flow = rpa_templates.instantiate_from(
                    tpl, variables=req.get("variables") or {},
                    name_suffix=req.get("name_suffix", ""))
                saved = st.create(flow)  # 流程落在**请求者自己的工作区**（模板共用·流程归自己）
                _rpa_emit({"type": "result", "data": saved})
            else:
                _rpa_emit({"type": "error", "error": f"未知 RPA 子命令「{sub_cmd}」"})
        except Exception as e:
            if getattr(e, "process_restart_required", False):
                _rpa_emit({"type": "recoverable_restart", "error": str(e)[:300]})
                raise SystemExit(75) from e
            _rpa_emit({"type": "error", "error": str(e)[:300]})
        finally:
            held.close()
            if sub_cmd in ("run", "run-step"):
                from .capability_permit import clear_capability_permit

                clear_capability_permit()  # 一次性调用与同进程连续请求都不把许可带给下一位用户
                from .net import clear_model_outbound_policy
                clear_model_outbound_policy()

    p_rpa = sub.add_parser("rpa", help="RPA 插件子命令：list/create/get/update/delete/transition/run/validate/recording/templates/instantiate")
    p_rpa.add_argument("rpa_sub", nargs="?", default="", help="子命令名（也可在 stdin JSON 里给 sub）")
    p_rpa.set_defaults(func=cmd_rpa)

    return parser


