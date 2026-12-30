# -*- coding: utf-8 -*-
"""知识库收编三件套（2026-08-23 从 tools.py 等价拆出·方案 4.10/7.7 第十六族·引擎尾巴最后一片）：
add_to_knowledge（单条入库·全文提交由后端分块）/ organize_folder_to_knowledge（文件夹整理入库·
断点续跑在面板）/ cancel_knowledge_task（中止但保留已入库内容）。★ 状态口径：入库上限常量留 tools.py 一处
（fileread 拆出时曾漏再导出、本轮补上），族内经 `_t.`（from . import tools）运行期读取。
"""
from . import tools as _t  # 运行期读 tools 的可变全局/共享常量（见模块 docstring）


def tool_add_to_knowledge(args):
    """把整理好的内容**真正存入用户的知识库**（经用户确认后导入）。返回 side.knowledge 让后端落库+向量索引。
    **只在用户已看过整理结果、且在对话里明确确认要导入之后才调用**；没确认就别调。"""
    title = (args.get("title") or "").strip()
    content = args.get("content")
    content = "" if content is None else (content if isinstance(content, str) else str(content))
    if not title:
        return {"text": "（还没有条目标题，没法入库——请先和用户定个标题再导入。）"}
    if not content.strip():
        return {"text": "（要入库的内容是空的，没有执行导入。）"}
    needs_chunks = len(content) > _t._KB_CONTENT_MAX
    tags = args.get("tags")
    if isinstance(tags, str):
        tags = [s.strip() for s in tags.replace("，", ",").split(",") if s.strip()]
    if not isinstance(tags, list):
        tags = []
    tags = [str(t).strip() for t in tags if str(t).strip()][:20]
    source = (args.get("source") or "").strip() or "对话整理导入"
    note = "（长文由后端分块入库）" if needs_chunks else ""
    # 改口径（2026-09-27 本机自检 F-15「定位一改先改知识库」）：新版照常新增，旧条目不删、标「已被取代」——检索时排在新版后面、注明以新版为准
    sup = str(args.get("supersedes") or "").strip()[:80]
    import uuid as _uuid

    # 新条目号先在这里定好、随请求带过去，后端就用它落库（2026-09-28 本机自检 F-15：回执不给号，要改口径还得先 search_knowledge 查一次）
    eid = str(_uuid.uuid4())
    side = {"id": eid, "title": title, "content": content, "tags": tags, "source": source}
    if sup:
        side["supersedes"] = sup
    sup_note = ("旧的那条（%s）不删，标成「已被这条取代」：以后检索时排在这条后面、注明以新版为准；想撤销就在面板里删掉这条新的。" % sup) if sup else ""
    return {
        "text": f"已把「{title}」（约 {len(content)} 字）提交导入知识库{note}。可在「知识库」面板看到这条，之后对话检索就能用到它。{sup_note}"
                f"这条存好后的 entry_id 是 {eid}（以后要改它的口径，supersedes 就填这个）。",
        "side": {"knowledge": side},
    }


def tool_organize_folder_to_knowledge(args):
    """从对话启动「本机文件夹批量整理→知识库」后台长任务（适合文件多/大的整个文件夹）。返回 side.kbtask_start 让后端开跑。
    调用前应与用户确认要整理的**文件夹路径**与**知识库名**（及可选的重点/字数）。"""
    folder = (args.get("folder") or args.get("path") or "").strip().strip('\'"“”').strip()
    kb_title = (args.get("kb_title") or args.get("kbTitle") or "").strip()
    if not folder:
        return {"text": "（还没给要整理的文件夹路径，没法开始——先和用户确认是哪个文件夹。）"}
    if not kb_title:
        return {"text": "（还没定知识库名，先和用户定个名字，比如「销售知识库」，再开始。）"}
    focus = (args.get("focus") or "").strip()
    tw = args.get("target_words", args.get("targetWords"))
    try:
        target_words = int(tw) if tw else 0
    except (TypeError, ValueError):
        target_words = 0
    payload = {"folder": folder, "kbTitle": kb_title}
    if focus:
        payload["focus"] = focus
    if target_words > 0:
        payload["targetWords"] = target_words
    extra = f"，重点放在「{focus}」" if focus else ""
    return {
        "text": (
            f"已开始在后台把「{folder}」整理成知识库「{kb_title}」{extra}。它会边读边**并发整理**、"
            f"**整理完自动入库**；文件多会跑一阵，你忙别的就行。想看进度 / 随时中止 / 续跑，"
            f"可在「文件夹整理成知识库」面板（命令面板搜『文件夹整理』），或直接让我帮你停。"
        ),
        "side": {"kbtask_start": payload},
    }


def tool_cancel_knowledge_task(args):
    """中止当前正在跑的「文件夹整理→知识库」后台任务（用户说"停掉整理/别整理了"时用）。返回 side.kbtask_cancel。"""
    return {
        "text": "好，正在中止文件夹整理任务——已整理入库的内容都保留，想接着整理可在面板点「续跑」从断点继续。",
        "side": {"kbtask_cancel": {}},
    }
