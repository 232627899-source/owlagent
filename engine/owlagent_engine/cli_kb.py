# -*- coding: utf-8 -*-
"""资料/知识库子命令族（2026-08-23 从 cli.py 等价拆出·方案 4.10 延续）：
chatlog（微信记录整理·解密链路产出归集）/ materials（资料归集→统一目录）/ knowledge_base（知识库大文档编译·
逐章装配十万字 Word）。build_parser 分发表与既有测试（直引 cli.cmd_*）全部零改动——cli.py 头部原样再导出。
"""
import argparse  # noqa: F401
import base64
import json
import os
import sys

from .cli_studio import _emit  # 事件输出同一处（cli_studio/cli/cli_ppt 共享·测试直引面不变）


def cmd_chatlog(_args: argparse.Namespace) -> None:
    """聊天记录整理（篇·聊天记录整理）：从 stdin 读 {platform, since?, until?, chat?, sender?, target_words?, base_title?, with_handbook?, providers?, wait?, restart_client?}，
    定位→取钥→解密→提取→整理→出 Word「原始档案」，**流式**把 status 进度逐条吐出，再每本 Word 一条 {type:file,b64}，
    最后一条 {type:chatlog_stats} + {type:done}。失败（微信没开/取不到钥/平台未接入）吐 {type:error, error}。
    与 extractdir 同样线协议，供后端长任务边收边落盘/入库。解密明文用完即弃、绝不落盘。"""
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return
    # chatlog_organizer 与 owlagent_engine 同级同在 engineDir；后端 spawn 时 cwd=engineDir，-m 已把它放进 sys.path。
    try:
        from chatlog_organizer.export import export_chatlog
    except Exception as e:  # noqa: BLE001
        _emit({"type": "error", "error": f"聊天整理模块加载失败：{e}"})
        return

    platform = (req.get("platform") or "wechat").strip()

    def _status(text: str) -> None:
        _emit({"type": "status", "text": text})

    def _text(chunk: str) -> None:
        _emit({"type": "text", "content": chunk})

    # 成品精炼器：仅当请求带了对话模型配置（providers 或 baseURL+model）才组装——把整理好的会话炼成「成品」
    #（全局速览+各会话分节+目录）。后端暂未给本接口下发模型配置时 refine_fn=None → 平稳退回逐条「原始档案」、不报错；
    # 一旦下发即自动升级为成品。精炼内部失败由 export 自动回退，绝不假装、绝不空手。
    _provs = req.get("providers")
    if not _provs and req.get("baseURL") and req.get("model"):
        _provs = [{
            "type": req.get("type"), "baseURL": req.get("baseURL"), "apiKey": req.get("apiKey"),
            "model": req.get("model"),
        }]
    refine_fn = None
    if _provs:
        from . import digest as _digest
        _tw = req.get("target_words")

        def _chatlog_complete(system, user):
            return _digest._summarize(_provs, system, user) or ""

        def _chatlog_refine(convs, _title):
            from chatlog_organizer.chatlog_refine import refine_conversations
            return refine_conversations(
                convs, complete_fn=_chatlog_complete, target_words=_tw,
                base_title=_title, on_status=_status,
            )

        refine_fn = _chatlog_refine

    try:
        files, stats = export_chatlog(
            platform,
            since=req.get("since"),
            until=req.get("until"),
            chat=(req.get("chat") or None),
            sender=(req.get("sender") or None),
            target_words=req.get("target_words"),
            base_title=(req.get("base_title") or None),
            refine_fn=refine_fn,
            with_handbook=bool(req.get("with_handbook")),
            on_status=_status,
            on_text=_text,
            wait_seconds=float(req.get("wait") or 90.0),
            restart_client=bool(req.get("restart_client")),
        )
    except RuntimeError as e:  # 友好原因（微信没开 / 取不到钥 / 平台未接入）
        _emit({"type": "error", "error": str(e)})
        return
    except Exception as e:  # noqa: BLE001
        _emit({"type": "error", "error": f"整理出错：{e}"})
        return

    docx_mime = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    for name, data in files:
        base = name[:-5] if name.lower().endswith(".docx") else name
        _emit({
            "type": "file",
            "name": base,
            "mime": docx_mime,
            "ext": "docx",
            "b64": base64.b64encode(data).decode("ascii"),
        })
    _emit({
        "type": "chatlog_stats",
        "platform": stats.platform,
        "conversations": stats.conversations,
        "messages": stats.after_filter,
        "contacts": stats.contacts,
        "span_from": stats.span_from,
        "span_to": stats.span_to,
        "refined": stats.refined,
        "archived_ok": stats.archived_ok,
        "expected": stats.archived_expected,
        "readback": stats.archived_readback,
        "files": len(files),
        "warnings": stats.warnings,
    })
    _emit({"type": "done"})


def cmd_materials(_args: argparse.Namespace) -> None:
    """微信资料整理（不靠密钥·硬盘明文资料）：从 stdin 读 {dest, source_roots?, with_md?, max_file_mb?}，
    把硬盘上的明文附件（图片/Word/PDF/PPT/Excel/音视频…）分类、去重归集到 <dest>/微信资料整理/，再把文档类
    抽成 markdown（音视频探到本地 ASR 才转、没探到如实跳过、绝不报错）。**流式**把各阶段 start/progress 事件
    逐条吐出（带 phase 标签），最后一条 {type:materials_stats} + {type:done}。失败吐 {type:error,error}。
    与 extractdir/chatlog 同线协议，供后端长任务边收边汇报。只读源、只拷出，绝不移动/删除原件；完全不碰密钥。

    source_roots 给了就拿它当源根（如用户指明某文件夹）；没给就自动定位本机微信账号目录。"""
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return
    dest = (req.get("dest") or req.get("dir") or "").strip()
    if not dest:
        _emit({"type": "error", "error": "没给归集目标目录（dest）"})
        return
    try:
        from chatlog_organizer.wechat_materials import harvest_materials, harvest_from_wechat, extract_to_markdown
    except Exception as e:  # noqa: BLE001
        _emit({"type": "error", "error": f"微信资料整理模块加载失败：{e}"})
        return

    def _fwd(phase: str):
        # 各阶段内部的 done 不外传——统一在最后发一个总 done；其余 start/progress 加 phase 标签转发
        def f(e: dict) -> None:
            if e.get("type") == "done":
                return
            _emit({**e, "phase": phase})
        return f

    src = req.get("source_roots")
    with_md = req.get("with_md", True)
    max_mb = int(req.get("max_file_mb") or 300)
    try:
        roots = [r for r in src if (r or "").strip()] if isinstance(src, list) else []
        if roots:
            h = harvest_materials(roots, dest, on_event=_fwd("harvest"))
        else:
            h = harvest_from_wechat(dest, on_event=_fwd("harvest"))
        # 图片→markdown（用户 2026-07-22）：payload 带 providers 就造识图器（走用户选的对话模型）；
        # 没带/造不出 → 图片如实计 pending、跳过（绝不报错卡住，与音视频同一条铁律）。
        from chatlog_organizer.wechat_materials import make_image_describer

        _img_desc, _img_why = make_image_describer(req.get("providers"))
        m = extract_to_markdown(h.dest_dir, on_event=_fwd("extract"), max_file_mb=max_mb,
                                image_describer=_img_desc) \
            if (with_md and h.collected) else None
    except Exception as e:  # noqa: BLE001
        _emit({"type": "error", "error": f"微信资料整理出错：{e}"})
        return

    stats = {
        "type": "materials_stats", "dest_dir": h.dest_dir,
        "scanned": h.scanned, "collected": h.collected, "duplicates": h.duplicates,
        "skipped_junk": h.skipped_junk, "skipped_sensitive": h.skipped_sensitive,
        "copy_failed": h.copy_failed, "dat_images": h.dat_images,
        "dat_recovered": h.dat_recovered, "dat_undecodable": h.dat_undecodable,
        "bytes_collected": h.bytes_collected, "by_category": dict(h.by_category),
        "notes": list(h.notes),
    }
    if m is not None:
        stats.update({
            "docs_seen": m.docs_seen, "md_written": m.md_written, "doc_skipped": m.doc_skipped,
            "media_seen": m.media_seen, "media_transcribed": m.media_transcribed,
            "media_pending": m.media_pending,
            "img_seen": m.img_seen, "img_described": m.img_described, "img_pending": m.img_pending,
        })
        stats["notes"] = list(h.notes) + list(m.notes)
    _emit(stats)
    _emit({"type": "done"})


def cmd_knowledge_base(_args: argparse.Namespace) -> None:
    """微信资料整理·第③步「整理成知识库 Word」：从 stdin 读
    {dir|dest|folder, kb_type?, target_words?, title?, providers? / baseURL+model+…}，把已归集好的
    「微信资料整理」文件夹（其下『提取文字/』里的 markdown）汇编成一本可下载的「<kb_type>知识库」Word
    （销售/产品…·按 target_words 撑篇幅，十万字靠「多章×每章数千字」）。**流式**把进度 status 逐条吐出，
    成稿后吐 {type:file,name,mime,ext,b64} + 一条 {type:kb_stats} + {type:done}。没配对话模型 / 没料 /
    找不到『提取文字』都吐友好 {type:error,error}，绝不编造空知识库。只读资料文件夹、绝不改不删；
    与 chatlog/materials 同线协议，供后端长任务边跑边汇报、产出回后端给用户下载。

    folder 既可直接给归集根（其下含「提取文字/」），也可给上一层（其下嵌「微信资料整理/提取文字/」），自动认。"""
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        _emit({"type": "error", "error": "请求格式错误"})
        return
    folder = (req.get("dir") or req.get("dest") or req.get("folder") or "").strip()
    if not folder:
        _emit({"type": "error", "error": "没给资料文件夹（dir）——汇编知识库要先有归集好的「微信资料整理」文件夹"})
        return
    if not os.path.isdir(folder):
        _emit({"type": "error", "error": f"没找到这个文件夹：{folder}。请确认路径，或先做一遍「微信资料整理」"})
        return

    run_id = str(req.get("run_id") or "")
    checkpoint_dir = (req.get("checkpoint_dir") or "").strip() or None

    def _event(payload: dict) -> None:
        if run_id:
            payload["run_id"] = run_id
        _emit(payload)

    def _status(text: str) -> None:
        _event({"type": "status", "text": text})

    # 用户 2026-06-19：「整理成知识库 Word」一个按钮先归集、再汇编——harvest=True 时先把明文资料归集起来、
    # 抽成 markdown，再走下面那套汇编。让用户一键成稿，不必先手点一遍「开始整理」。归集是幂等的（重跑即续传、
    # 已收的认出来不重收），所以每点一次都安全：补收新增、不翻倍。
    if req.get("harvest"):
        try:
            from chatlog_organizer.wechat_materials import (
                harvest_materials, harvest_from_wechat, extract_to_markdown,
                extract_materials_to_markdown,
                harvest_progress_text, extract_progress_text,
            )
        except Exception as e:  # noqa: BLE001
            _emit({"type": "error", "error": f"微信资料整理组件没装好（{e}）"})
            return
        _src = req.get("source_roots")
        _roots = [r for r in _src if (r or "").strip()] if isinstance(_src, list) else []
        # extract_only＝「批量整理知识库」面板（用户 2026-06-19 实机点明「两个功能不要共用同一条流」）：
        # 只从源夹抽 md 进导出夹的「提取文字/」，绝不把原件分类拷进导出夹、绝不建「微信资料整理」子夹、不写清单。
        _extract_only = bool(req.get("extract_only")) and bool(_roots)

        # 归集/抽取进度文案取自 wechat_materials 的单一真源（与对话工具 make_knowledge_base_doc 共用，别两处各写各的）
        def _hfwd(e: dict) -> None:
            t = harvest_progress_text(e)
            if t:
                _status(t)

        def _efwd(e: dict) -> None:
            t = extract_progress_text(e)
            if t:
                _status(t)

        try:
            # 图片→markdown（用户 2026-07-22）：用本次请求的 providers 造识图器（走用户选的对话模型）；
            # 没配/纯文本 → 造不出（_img_why 是人话原因），图片如实计 pending、跳过，绝不报错卡住。
            from chatlog_organizer.wechat_materials import make_image_describer

            _img_desc, _img_why = make_image_describer(req.get("providers"))
            _xm = None  # 本次抽取的统计（两条流共用·把图片/扫描PDF战果透给完成话术）
            if _extract_only:
                _status("正在从你选的文件夹抽取文字稿（markdown）——只抽文字、不拷原件、不另建文件夹…")
                _xm = extract_materials_to_markdown(_roots, folder, on_event=_efwd, image_describer=_img_desc)
                _status(f"已抽出 {_xm.md_written + _xm.media_transcribed + _xm.img_described} 篇文字稿，正在汇编成知识库…")
            else:
                _status("正在归集明文资料（图片 / 文档 / 音视频原件，不需要密钥）…")
                _h = (harvest_materials(_roots, folder, on_event=_hfwd) if _roots
                      else harvest_from_wechat(folder, on_event=_hfwd))
                if _h.copy_failed and not _h.collected:
                    _event({"type": "error", "error": f"{_h.copy_failed} 份资料一份都没拷过来，多半是磁盘满了，"
                                                      "或者文件正被别的程序占用。处理好后点「继续整理」"})
                    return
                if _h.collected:
                    _status(f"已归集 {_h.collected} 份资料，正在抽成文字稿（markdown）…")
                    _xm = extract_to_markdown(_h.dest_dir, on_event=_efwd, image_describer=_img_desc)
                # 把归集时从微信 .dat 还原的战果透出，供后端在「知识库已生成」那句里如实告诉用户：
                # 救回的图已收进资料夹的「图片」；「暂未能还原」只数真认不出图片头的（去重的绝不误报）。
                # 只归集流（非 extract_only）才有 _h；批量整理知识库那条只抽 md、不归集不还原，自然不报。
                # 没拷成的份数也要报：成品里没有它们，不说用户不知道
                if _h.dat_recovered or _h.dat_undecodable or _h.copy_failed:
                    _emit({"type": "materials_stats",
                           "copy_failed": _h.copy_failed,
                           "dat_recovered": _h.dat_recovered,
                           "dat_undecodable": _h.dat_undecodable})
            # 图片识别 / 扫描PDF转录战果透出（完成话术如实报「图片 N 张、扫描PDF M 份也进了知识库」；都是 0 就不发）
            if _xm is not None:
                _scanpdf = int(_xm.skip_reasons.get("扫描PDF已识别", 0))
                if _xm.img_described or _scanpdf:
                    _emit({"type": "materials_stats",
                           "img_described": _xm.img_described,
                           "scanpdf_recognized": _scanpdf})
        except Exception as e:  # noqa: BLE001
            from . import digest as _harvest_digest
            if isinstance(e, _harvest_digest.FatalModelTimeout):
                _event({"type": "recoverable_restart", "error": str(e)})
                raise SystemExit(75)
            _event({"type": "error", "error": f"整理资料出错：{e}"})
            return

    # 资料目录：与对话工具同口径——文件夹名取自归集端单一真源常量，绝不两端各写各的字面量致静默断链
    try:
        from chatlog_organizer.wechat_materials import BASE_FOLDER as _mat_base, MD_FOLDER as _mat_md
    except Exception:  # noqa: BLE001 — 取不到常量也不更脆：退回与归集端一致的字面量
        _mat_base, _mat_md = "微信资料整理", "提取文字"
    cand = [folder, os.path.join(folder, _mat_base)]
    materials_dir = next((d for d in cand if os.path.isdir(os.path.join(d, _mat_md))), None)
    if not materials_dir:
        _emit({"type": "error",
               "error": f"这个文件夹里没找到『{_mat_md}』那一层（{folder}）——汇编知识库要先有抽好的 markdown 资料，"
                        "请先做一遍「微信资料整理」（把明文资料归集起来、抽成 markdown），再来汇编"})
        return

    # 对话模型补全口：与 chatlog 同源——请求带 providers 或单服务商字段(baseURL+model)即组装；没配则友好告知、绝不假装
    _provs = req.get("providers")
    if not _provs and req.get("baseURL") and req.get("model"):
        _provs = [{
            "type": req.get("type"), "baseURL": req.get("baseURL"), "apiKey": req.get("apiKey"),
            "model": req.get("model"),
        }]
    if not _provs:
        _emit({"type": "error", "error": "还没配好对话模型，暂时汇编不了知识库（请先在「模型」里配一个可用模型）"})
        return

    from . import digest as _digest
    import threading as _threading

    heartbeat_interval = max(0.01, float(req.get("heartbeat_interval_s") or 20.0))

    # 一个任务只开一条心跳线程；所有模型活动共享 activity 状态，避免每次调用创建/销毁线程。
    # 用**在飞计数器**而非 bool（用户 2026-08-11）：并行提炼/扩写有 8 路并发调用共享这个状态，
    #   若用 bool，某一路先结束就把它置 False，而其余 7 路仍在跑——会出现「调用在途但 active=False」的窗口、心跳漏发、
    #   前端误判停滞。改成进入 +1、退出 -1，>0（还有任一路在跑）即活跃；加锁保证并发增减不丢更新。
    heartbeat_stop = _threading.Event()
    _hb_lock = _threading.Lock()
    heartbeat_state = {"inflight": 0}
    def _heartbeat_loop():
        while not heartbeat_stop.wait(heartbeat_interval):
            if heartbeat_state["inflight"] > 0:
                _event({"type": "heartbeat"})
    heartbeat_thread = _threading.Thread(target=_heartbeat_loop, daemon=True)
    heartbeat_thread.start()

    def _complete(system, user):
        with _hb_lock:
            heartbeat_state["inflight"] += 1
        try:
            result = _digest._summarize(_provs, system, user, status_cb=_status,
                                        raise_fatal_timeout=True) or ""
            return result
        finally:
            with _hb_lock:
                heartbeat_state["inflight"] -= 1

    kb_type = (req.get("kb_type") or "销售").strip() or "销售"
    target_words = req.get("target_words")
    title = (req.get("title") or "").strip() or None

    try:
        from chatlog_organizer.knowledge_base import compile_knowledge_base
    except Exception as e:  # noqa: BLE001
        _emit({"type": "error", "error": f"知识库汇编组件没装好（{e}）"})
        return

    _kb_md = {"text": ""}  # 成品整本正文 markdown（成稿时由 compile 回吐，供「一键导入知识库」切条入库）

    def _on_md(t: str) -> None:
        _kb_md["text"] = t or ""

    def _on_progress(stage: str, completed: int, total: int, checkpoint_seq: int, generation: str) -> None:
        _event({"type": "progress", "stage": stage, "completed": completed, "total": total,
                "checkpoint_seq": checkpoint_seq, "generation": generation})

    try:
        files = compile_knowledge_base(
            materials_dir, complete_fn=_complete, kb_type=kb_type,
            target_words=target_words, title=title, on_status=_status, on_markdown=_on_md,
            checkpoint_dir=checkpoint_dir, on_progress=_on_progress, run_id=run_id,
        )
    except _digest.FatalModelTimeout as e:
        _event({"type": "recoverable_restart", "error": str(e)})
        raise SystemExit(75)
    except Exception as e:  # noqa: BLE001
        _event({"type": "error", "error": f"汇编知识库出错：{e}"})
        return
    finally:
        heartbeat_stop.set()
        heartbeat_thread.join(min(heartbeat_interval, 0.2))

    if not files:
        _emit({"type": "error",
               "error": f"这批资料里没提炼出能成「{kb_type}知识库」的内容，所以没有编造一本空知识库——"
                        f"可能是『{_mat_md}』里还没有有效资料，或资料与该知识库主题关系不大，"
                        "换个知识库类型（销售/产品）、或先补充些资料再汇编一次"})
        return

    docx_mime = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    for name, data in files:
        base = name[:-5] if name.lower().endswith(".docx") else name
        _emit({
            "type": "file",
            "name": base,
            "mime": docx_mime,
            "ext": "docx",
            "b64": base64.b64encode(data).decode("ascii"),
            "text": _kb_md["text"],  # 成品正文 markdown：供后端「一键导入知识库」切条入库（绝不另跑模型）
        })
    _emit({
        "type": "kb_stats",
        "kb_type": kb_type,
        "target_words": target_words,
        "title": title or f"{kb_type}知识库",
        "materials_dir": materials_dir,
        "files": len(files),
    })
    _emit({"type": "done"})
