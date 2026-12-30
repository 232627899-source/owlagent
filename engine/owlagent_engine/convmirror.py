# -*- coding: utf-8 -*-
"""
convmirror —— 对话工作区·产出镜像与清单族（2026-08-25 从 tools.py 等价拆出）：
_MIRROR_DOC_EXTS（可镜像的办公产出扩展名白名单）、_mirror_output_docs_to_workspace（把交付事件里的文档/音视频产出
按「安全闸 fsafety 锚定」镜像进对话工作区·同名以最新交付为准覆盖）、list_conversation_files（列工作区文件喂给
「按名读取」指引——AI 知道那份文件就在工作区）。自足零 _t. 缝（os 函数内局部 import·fsafety/base64/re 直引）；
tools.py 原样再导出（run_tool 调用与 tests 的 tools._mirror_output_docs_to_workspace/list_conversation_files 直引零改动）。
"""
import base64
import re

from . import fsafety


_MIRROR_DOC_EXTS = {
    "docx", "pptx", "xlsx", "pdf", "doc", "ppt", "xls",
    "txt", "md", "csv", "html", "htm", "rtf", "json",
}
_MIRROR_AUDIO_EXTS = {"mp3", "wav", "m4a", "aac", "ogg", "oga", "opus", "flac", "wma"}
_MIRROR_VIDEO_EXTS = {"mp4", "mov", "m4v", "webm", "mkv", "avi", "mpg", "mpeg", "wmv", "ts"}
_MIRROR_MEDIA_EXTS = _MIRROR_AUDIO_EXTS | _MIRROR_VIDEO_EXTS | {"glb"}
_MIRROR_WORKSPACE_EXTS = _MIRROR_DOC_EXTS | _MIRROR_MEDIA_EXTS
_MEDIA_EXT_BY_MIME = {
    "audio/mpeg": "mp3", "audio/mp3": "mp3", "audio/wav": "wav", "audio/x-wav": "wav",
    "audio/mp4": "m4a", "audio/aac": "aac", "audio/ogg": "ogg", "audio/opus": "opus",
    "audio/flac": "flac", "audio/x-ms-wma": "wma", "video/mp4": "mp4",
    "video/quicktime": "mov", "video/webm": "webm", "video/x-matroska": "mkv",
    "video/x-msvideo": "avi", "video/mpeg": "mpeg", "video/x-ms-wmv": "wmv",
    "video/mp2t": "ts", "model/gltf-binary": "glb",
}
# 工作区根里的系统记录（2026-09-23）：计划存档、进展档案（旧版与编程任务写在根上）、旧式搜索结果——不是用户的文稿，
#   列进「本对话已有文件」只会每轮白占提示、还可能被当成要接着加工的资料。
_NOT_CONV_DOCS = {"coding_plan.json", "项目进展.md"}


# 存进对话工作区子文件夹的成品（2026-09-27 第三份本机自检 F-06）：以前存好了照样在工作区根目录再留一份同名的，
#   列目录、搜文件、整理知识库全吃重复（读整夹还标成「疑似重复拷贝」）。现在那一份就是它，根目录不再另留；
#   在系统记录夹里登记「名字 → 存在哪」，按名读、本对话已有文件清单、计划核对都照样找得到（找不到的——文件被挪走了——当没有）。
_SAVED_INDEX = "存放位置.json"


def _ws_sub_rel(path):
    """path 落在对话工作区的某个子文件夹里（不是根上、也不是系统文件夹）→ 相对位置（/ 分隔）；否则 None。"""
    from pathlib import Path as _P

    try:
        rel = _P(path).resolve().relative_to(fsafety.managed_root().resolve())
    except Exception:  # noqa: BLE001
        return None
    parts = rel.parts
    if len(parts) < 2 or parts[0] in fsafety.SYSTEM_DIRS or parts[0] == "_pending_uploads":
        return None
    return rel.as_posix()


def _saved_index():
    import json as _json

    try:
        d = _json.loads((fsafety.managed_root() / fsafety.SYSTEM_RECORD_DIR / _SAVED_INDEX).read_text(encoding="utf-8"))
        return d if isinstance(d, dict) else {}
    except Exception:  # noqa: BLE001 没登记过 / 读坏了：当没有（只是少一条线索，文件本身一个不动）
        return {}


def _note_saved(name, rel):
    import json as _json
    import os as _os

    try:
        d = _saved_index()
        d[name] = rel
        f = fsafety.managed_root() / fsafety.SYSTEM_RECORD_DIR / _SAVED_INDEX
        f.parent.mkdir(parents=True, exist_ok=True)
        tmp = f.with_name(f.name + ".tmp")
        tmp.write_text(_json.dumps(d, ensure_ascii=False), encoding="utf-8")
        _os.replace(tmp, f)
    except Exception:  # noqa: BLE001 登记失败：不影响成品本身（它已经存好了）
        pass


def saved_entries():
    """登记过、文件还在且未逃出工作区的：[(相对位置, 绝对路径)]，最近改动的在前。"""
    out = []
    try:
        root = fsafety.managed_root().resolve()
        for _name, rel in _saved_index().items():
            try:
                p = (root / str(rel)).resolve()
                p.relative_to(root)
                if p.is_file() and not fsafety.is_sensitive(p):
                    out.append((p.stat().st_mtime, p.relative_to(root).as_posix(), p))
            except Exception:  # noqa: BLE001 登记被篡改 / 链接越界：这一条不读不列
                continue
    except Exception:  # noqa: BLE001
        return []
    out.sort(key=lambda t: t[0], reverse=True)
    return [(rel, p) for _mt, rel, p in out]


def saved_in_workspace(name):
    """按显示名（带不带扩展名都认；给了扩展名就要对上）找存进子文件夹的那一份 → 绝对路径；找不到 → None。"""
    import os as _os

    base = _os.path.basename(str(name or "").replace("\\", "/")).strip()
    if not base:
        return None
    stem, ext = _os.path.splitext(base)
    best = None
    for rel, p in saved_entries():
        k = _os.path.basename(rel)
        if k == base or (not ext and _os.path.splitext(k)[0] == stem):
            best = best or p  # 最近改动的在前：先碰到的就是最新那份
    return best


def _workspace_path(path):
    from pathlib import Path as _P

    try:
        full = _P(path).resolve()
        full.relative_to(fsafety.managed_root().resolve())
        return full
    except Exception:  # noqa: BLE001
        return None


def _media_event_ext(ev):
    ext = str(ev.get("ext") or "").lower().lstrip(".")
    if ext in _MIRROR_MEDIA_EXTS:
        return ext
    if ext:
        return ""
    mime = str(ev.get("mime") or "").lower().split(";", 1)[0].strip()
    from pathlib import Path as _P

    by_name = _P(str(ev.get("name") or "")).suffix.lower().lstrip(".")
    ext = _MEDIA_EXT_BY_MIME.get(mime) or by_name
    return ext if ext in _MIRROR_MEDIA_EXTS else ""


def _set_media_paths(ev, path):
    old_saved = ev.get("saved_path")
    ev["src_path"] = str(path)
    if not old_saved or _workspace_path(old_saved) is not None:
        ev["saved_path"] = str(path)


def _note_media_state(path):
    from . import tools as _t

    _t._note_file_state(path)


def _write_media_bytes(dest, data):
    import os as _os
    import tempfile as _tempfile

    dest.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = _tempfile.mkstemp(prefix="." + fsafety.fit_name(dest.name, "..12345678.tmp") + ".", suffix=".tmp", dir=str(dest.parent))
    try:
        with _os.fdopen(fd, "wb") as handle:
            handle.write(data)
        _os.replace(tmp, dest)
    finally:
        try:
            _os.unlink(tmp)
        except OSError:
            pass
    if not dest.is_file() or dest.stat().st_size != len(data) or dest.read_bytes() != data:
        raise OSError("音视频镜像读回校验失败")


def _media_saved_note(path, display):
    if str(path).lower().endswith(".glb"):
        return "模型已保存到对话工作区，后续可按「%s」继续装配或拍摄" % display
    import os
    if os.environ.get("OWLAGENT_PUBLIC_MODE") == "1":
        return "音视频已保存到对话工作区，后续可按「%s」继续处理" % display
    return "音视频源文件已保存到：%s（后续可按「%s」继续处理）" % (path, display)


def _mirror_output_docs_to_workspace(side):
    """把交付事件里的文档与音视频源文件镜像进当前对话工作区，保留原下载事件。

    文档沿用同名有效覆盖、子目录不重复留根拷贝的原有语义。音视频还会写回真实
    saved_path/src_path、刷新文件状态并进入按名清单；图片不镜像。无 OWLAGENT_FS_ROOT 时不创建
    任何兜底目录。镜像失败只回实话，绝不动 b64，也不阻断原有下载。
    """
    import os as _os

    if not isinstance(side, dict):
        return ""
    evs = []
    if isinstance(side.get("file"), dict):
        evs.append(side["file"])
    if isinstance(side.get("files"), list):
        evs.extend(e for e in side["files"] if isinstance(e, dict))
    if isinstance(side.get("video"), dict):
        evs.append(side["video"])
    if not (_os.environ.get("OWLAGENT_FS_ROOT") or "").strip():
        if any(ev.get("b64") and _media_event_ext(ev) for ev in evs):
            return "本轮没有对话工作区，媒体源文件未镜像；下载仍可用"
        return ""
    notes = []
    for ev in evs:
        is_media = False
        base = ""
        try:
            b64 = ev.get("b64")
            ext = str(ev.get("ext") or "").lower().lstrip(".")
            media_ext = _media_event_ext(ev)
            is_media = bool(media_ext)
            if is_media and not ext:
                ext = media_ext
            if not b64 or ext not in _MIRROR_WORKSPACE_EXTS:
                continue
            fallback = ("生成视频" if ext in _MIRROR_VIDEO_EXTS else "生成音频") if is_media else "成稿"
            if ext == "glb":
                fallback = "三维模型"
            base = _os.path.basename(str(ev.get("name") or "").replace("\\", "/")).strip() or fallback
            if not base.lower().endswith("." + ext):
                base += "." + ext
            if is_media:
                ev.setdefault("name", base[:-len(ext) - 1])
                ev.setdefault("ext", ext)
                data = base64.b64decode(b64, validate=True)
                if not data:
                    raise ValueError("空音视频")
            source = ev.get("saved_path") or ev.get("src_path") or ""
            rel = _ws_sub_rel(source)
            if rel:
                if not is_media:
                    _note_saved(base, rel)
                    continue
                try:
                    full = fsafety.resolve_for_read(str(source))
                    if _ws_sub_rel(full) != rel or not full.is_file() or full.stat().st_size <= 0:
                        raise OSError("工作区子目录源文件不存在")
                    if full.read_bytes() != data:
                        raise OSError("工作区子目录源文件与交付字节不一致")
                except Exception:  # noqa: BLE001 原位置不可用则退回根目录镜像，绝不读工作区外路径
                    pass
                else:
                    _set_media_paths(ev, full)
                    _note_saved(base, rel)
                    _note_media_state(full)
                    notes.append(_media_saved_note(full, rel))
                    continue
            dest = fsafety.resolve_in_root(base)
            if _workspace_path(dest) is None:
                raise fsafety.SafetyError("镜像落点逃出对话工作区")
            if not is_media:
                data = base64.b64decode(b64)
            try:
                same = dest.is_file() and dest.stat().st_size == len(data) and dest.read_bytes() == data
            except OSError:
                same = False
            if same:
                if is_media:
                    _set_media_paths(ev, dest)
                    _note_media_state(dest)
                    notes.append(_media_saved_note(dest, base))
                continue
            if ext == "glb":
                # 对话里的原模型和旧装配结果都要保留。独占创建以免同名任务相互覆盖。
                dest.parent.mkdir(parents=True, exist_ok=True)
                for _ in range(8):
                    dest = _unique_target(dest.parent, base)
                    if _workspace_path(dest) is None:
                        raise fsafety.SafetyError("模型工作区不可用")
                    try:
                        with dest.open("xb") as handle:
                            handle.write(data)
                        break
                    except FileExistsError:
                        continue
                else:
                    raise FileExistsError("已有同名模型")
                ev["name"] = dest.stem
                base = dest.name
            elif is_media:
                _write_media_bytes(dest, data)
            else:
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(data)
            if is_media:
                _set_media_paths(ev, dest)
            _note_media_state(dest)
            if is_media:
                notes.append(_media_saved_note(dest, base))
        except Exception:  # noqa: BLE001 镜像失败绝不拖累正经出文件与下载
            if is_media:
                notes.append("仅源文件镜像失败，下载仍可用")
    return "；".join(notes)


_DESKTOP_WORD_RE = re.compile(r"桌面|desktop", re.I)
_ABS_PATH_RE = re.compile(r"^(?:[a-zA-Z]:[\\/]|\\\\|/|~)")


def _unique_target(folder, name):
    """folder 里放 name：同名已在就另起「名 (2).ext」……绝不覆盖用户原有的文件。"""
    from pathlib import Path as _P

    cand, stem, suf, n = folder / name, _P(name).stem, _P(name).suffix, 2
    while cand.exists() and n < 1000:
        cand, n = folder / f"{stem} ({n}){suf}", n + 1
    return cand


def deliver_save_to(side, allow_write=False):
    """save_to 真落地（2026-09-26 两份自检：存到工作区子文件夹 / D 盘项目夹都落不下、回执一个字不提，用户和模型都以为存好了）。
    只处理出文件事件里带着 save_to 的（出文档 / 转换 / 合并 / 拆分 / 译 PDF / 聊天记录整理 / 知识库成稿……都在这一处收口），
    返回接在回执末尾的实话（没有 save_to、也没有音视频镜像回执时为空串）：
      · 「桌面」（不是路径）→ 照旧交给系统：本机落桌面、文件卡片上写实际位置；云端存进用户专属文件夹；
      · 相对位置 → 本对话工作区里的这个文件夹（没有就建）；绝对路径 → 本机那个位置（「~」＝用户主目录；
        这台电脑上没有那个盘 → 安全闸直接按 C 盘同样的位置办）；与 write_file 同一道安全闸：密钥凭据 / 系统目录 / 本系统自身的位置一律不写，
        对话工作区以外要有写本机文件的权限（没有就交给系统按原来的规矩办、回执写明）；
      · 同名不覆盖（另起「名 (2).ext」）；落好把真实路径交给文件卡片（saved_path）、回执写明存到哪；
      · 落不了 → 回执明说没存到哪、为什么；下载卡片照发、对话工作区根照旧留一份。"""
    import os as _os

    evs = []
    if isinstance(side.get("file"), dict):
        evs.append(side["file"])
    if isinstance(side.get("files"), list):
        evs.extend(e for e in side["files"] if isinstance(e, dict))
    saved, notes, desktop = [], [], False
    cloud = _os.environ.get("OWLAGENT_PUBLIC_MODE") == "1"
    for ev in evs:
        st = str(ev.get("save_to") or "").strip()
        if not st or not ev.get("b64"):
            continue
        is_abs = bool(_ABS_PATH_RE.match(st))
        if not is_abs and _DESKTOP_WORD_RE.search(st):
            desktop = True  # 交给系统（本机落桌面、云端落专属文件夹）——后端原样处理
            continue
        if not is_abs and not (_os.environ.get("OWLAGENT_FS_ROOT") or "").strip():
            ev.pop("save_to", None)
            notes.append(f"没存到「{st}」：这一轮没有对话工作区，相对位置没处落")
            continue
        ext = str(ev.get("ext") or "").lower().lstrip(".")
        name = _os.path.basename(str(ev.get("name") or "").replace("\\", "/")).strip() or ("成稿." + ext if ext else "成稿")
        if ext and not name.lower().endswith("." + ext):
            name += "." + ext
        try:
            full = fsafety.resolve_in_root(st)
            as_file = bool(ext and full.suffix.lower() == "." + ext) or full.is_file()
            folder, fname = (full.parent, full.name) if as_file else (full, name)
            root = fsafety.managed_root()
            if not allow_write and folder != root and root not in folder.parents:
                if cloud:
                    ev.pop("save_to", None)
                    notes.append(f"没存到「{st}」：云端只能存进本对话的工作区（写相对位置，如「报告」）")
                else:
                    ev["save_to"] = str(folder)  # 交给系统按原来的规矩办：用户主目录里的普通文件夹能存，别处只给下载卡片
                    notes.append(f"「{st}」在对话工作区以外、这一轮没有写本机文件的权限：交给系统按原来的规矩办——用户主目录里的普通文件夹能存，别处只给下载卡片")
                continue
            folder.mkdir(parents=True, exist_ok=True)
            target = fsafety.resolve_in_root(str(_unique_target(folder, fname)))  # 最终文件名再过一遍闸（名字里带密钥类字样也拦）
            target.write_bytes(base64.b64decode(ev["b64"]))
        except Exception as e:  # noqa: BLE001 落不了就如实说，下载卡片照发
            ev.pop("save_to", None)
            notes.append(f"没存到「{st}」：{e}")
            continue
        ev.pop("save_to", None)
        ev["saved_path"] = str(target)
        saved.append(str(target))
    if saved:
        notes.insert(0, "已存到：" + "；".join(saved))
        if any(_ws_sub_rel(x) is None and _os.path.splitext(x)[1].lower().lstrip(".") in _MIRROR_DOC_EXTS for x in saved):
            notes.insert(1, "对话工作区里另留了一份，后面按名字接着用")  # 存到工作区外的文稿：工作区根目录照旧留一份（F-06）
    if desktop:
        notes.append("存到桌面由系统来做" + ("：云端不往服务器桌面放，存进了用户的专属文件夹，用户从下载卡片取" if cloud else "，文件卡片上会写实际存到哪"))
    mirror_note = _mirror_output_docs_to_workspace(side)
    if mirror_note:
        notes.append(mirror_note)
    return ("\n\n（" + "；".join(notes) + "）") if notes else ""


def docs_changed_since(ts):
    """对话工作区根里有没有 ts 之后生成 / 改过的文稿成品（口径同 list_conversation_files：文档类、去掉系统记账文件与旧搜索结果）。
    没分配对话工作区 / 认不出 → None（调用方按「认不出」处理，别当成「没有」）。"""
    import os as _os

    try:
        if not (_os.environ.get("OWLAGENT_FS_ROOT") or "").strip():
            return None
        for p in fsafety.managed_root().iterdir():
            if not p.is_file() or p.name.startswith(".") or p.name in _NOT_CONV_DOCS or fsafety.OLD_SEARCH_RESULT_RE.match(p.name):
                continue
            if p.suffix.lower().lstrip(".") in _MIRROR_DOC_EXTS and p.stat().st_mtime >= ts:
                return True
        return any(p.suffix.lower().lstrip(".") in _MIRROR_DOC_EXTS and p.stat().st_mtime >= ts
                   for _rel, p in saved_entries())  # 只按文稿口径；音视频镜像不算文稿变更
    except Exception:  # noqa: BLE001
        return None


def list_conversation_files(limit=20):
    """列出当前对话工作区里跨轮还在、可继续处理的文档、GLB 与音视频，最近改动的在前。

    根目录、历史上传与工作区子目录使用同一显示名口径；音视频可供探测/裁剪，图片仍不列入。
    同显示名只留最新那份。没有 OWLAGENT_FS_ROOT 或读取异常时返回空清单，不影响正常对话。
    返回 [{"name": 显示名, "ext": 小写扩展名}]。
    """
    import os as _os

    out = []
    try:
        if not (_os.environ.get("OWLAGENT_FS_ROOT") or "").strip():
            return out
        root = fsafety.managed_root().resolve()
    except Exception:  # noqa: BLE001
        return out
    cands = []
    try:
        for p in root.iterdir():
            if not p.is_file() or p.name.startswith("."):
                continue
            if p.name in _NOT_CONV_DOCS or fsafety.OLD_SEARCH_RESULT_RE.match(p.name):
                continue
            try:
                p.resolve().relative_to(root)
            except (OSError, ValueError):
                continue
            ext = p.suffix.lower().lstrip(".")
            if ext not in _MIRROR_WORKSPACE_EXTS:
                continue
            try:
                mt = p.stat().st_mtime
            except OSError:
                continue
            cands.append((mt, p.name, ext))
    except Exception:  # noqa: BLE001
        pass
    try:
        d = root / "_pending_uploads"
        if d.is_dir():
            for p in d.iterdir():
                if not p.is_file() or p.name.startswith("."):
                    continue
                ext = p.suffix.lower().lstrip(".")
                if ext not in _MIRROR_WORKSPACE_EXTS:
                    continue
                stem = _os.path.splitext(p.name)[0]
                m = re.fullmatch(r"(.+)_[0-9a-f]{12}", stem)
                disp = (m.group(1) if m else stem) + p.suffix
                try:
                    mt = p.stat().st_mtime
                except OSError:
                    continue
                cands.append((mt, disp, ext))
    except Exception:  # noqa: BLE001
        pass
    try:
        for rel, p in saved_entries():
            ext = p.suffix.lower().lstrip(".")
            if ext in _MIRROR_WORKSPACE_EXTS:
                cands.append((p.stat().st_mtime, rel, ext))
    except Exception:  # noqa: BLE001
        pass
    cands.sort(key=lambda t: t[0], reverse=True)
    seen = set()
    try:
        cap = max(1, int(limit or 20))
    except (TypeError, ValueError):
        cap = 20
    for _mt, nm, ext in cands:
        k = (nm or "").strip().lower()
        if not k or k in seen:
            continue
        seen.add(k)
        out.append({"name": nm, "ext": ext})
        if len(out) >= cap:
            break
    return out


