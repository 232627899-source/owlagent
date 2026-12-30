"""子代理编排族（2026-08-24 从 tools.py 等价拆出·第十八族）：
delegate_task 并发子任务——只产 markdown 中间稿（关掉一切产文件/副作用/递归工具）、最多 3 并发、各带超时、
Windows Job Object 随父进程死亡自动终止（绝不留孤儿空转烧额度）、中间稿 15 分钟断点复用（带指纹·不重复烧额度）、
code 模式放宽 write_file/edit_file 到隔离子工作区（合并由编排层统一做）、收口定格式交主代理。

跨族共享的可变全局与共享函数全留 tools.py 一处（测试重置/桩替钉 tools.X——如 _run_delegate_subtask、_progress_flush），
族内经 `_tools.`（from . import tools as _tools）运行期读写；tools.py 末尾原样再导出本族全部对外名字（tools.XXX 访问面不变）。
"""
import re

from .procutil import engine_env as _engine_env, kill_tree as _kill_tree, link_child as _link_child_to_parent, track_child as _track_child, untrack_child as _untrack_child
from . import fsafety  # 系统文件夹清单（合并子代理工作区时不搬它们）
from .agentthink import _strip_think  # 子代理产出剥思考块（与交付物各出口同一口径）
from .execution_state import execution_complete, mark_error, mark_terminal, reset_execution_state
from . import tools as _tools  # 运行期读 tools 的可变全局/共享函数（别名 _tools：族内 tool_delegate_task 有同名局部循环变量 _t·绝不打架）

# ============== 子代理编排（用户 2026-08-14·并发子任务产 markdown 中间稿、收口定格式）==============
# 设计铁律（working_rules 5h）：子代理**只产 markdown 中间稿**（关掉一切产文件工具），最终格式由主代理收口统一转
# （make_document 等）。绝不让各子任务各自产用户格式文件再汇总——那是「同一文件重复/格式错乱」的来源。
# 资源红线：子代理**最多 3 个并发**、各带超时、互不递归（子代理的工具表里禁用 delegate_task）。
_DELEGATE_MAX = 3
_DELEGATE_TIMEOUT_S = 600  # 单个子代理墙钟上限（超时杀子进程、如实记失败，绝不连累其它子任务）
_DELEGATE_DRAFT_RESUME_S = 900  # 中间稿断点复用窗口（秒）：15 分钟内的同名新鲜中间稿直接沿用，不重复烧额度
# 子代理能用的工具＝白名单（2026-09-28 本机自检 F-01）：原先只列了 20 件禁用的，后来加的记忆、画像、入库、流程、方案卡、
#   出 PDF / Word 的工具全漏了——子代理手上一度有 32 件，其中 21 件会改用户数据、花钱、出文件或去找用户（子代理没人盯着，
#   主对话也看不到它的过程；流程工具在子代理里还默认读管理员的流程库）。现在只给查资料的这几件：读 / 搜本地文件、查知识库、
#   联网查、看短视频链接、取规则全文、步骤计划；别的一律关。**新加的工具默认不给子代理**，要给得在这里登记。
#   编程子代理（mode=code）另外放开写 / 改文件（只写它自己的隔离子工作区，合并由编排层统一做）。
_DELEGATE_ALLOWED_TOOLS = (
    "list_dir", "read_file", "read_folder", "search_files", "search_knowledge", "read_knowledge_entry",
    "web_search", "web_fetch", "doubao_search", "search_pro_dataset", "parse_video_link", "load_rules", "coding_plan",
)
_DELEGATE_CODE_ALLOWED_TOOLS = _DELEGATE_ALLOWED_TOOLS + ("write_file", "edit_file")
# 底线：白名单以后怎么改，下面这些都绝不能到子代理手上（产文件 / 有副作用 / 可递归·测试钉着两边不相交）。
_DELEGATE_BANNED_TOOLS = [
    "make_document", "transform_document", "merge_documents", "split_document", "edit_document",
    "make_image", "make_video", "make_music", "make_speech", "make_3d", "send_file",
    "write_file", "edit_file", "copy_file", "delete_file", "run_command", "browser", "operate_computer",
    "create_scheduled_task", "delegate_task",
]
# 编程子代理（mode=code）：放宽 write_file/edit_file（只在各自的**隔离子工作区**里写，合并由编排层统一做），
#   其余高危照旧全禁（无 shell/浏览器/操作电脑/产成品文件/递归派代理——与无人值守授权面一致）。
_DELEGATE_CODE_BANNED_TOOLS = [t for t in _DELEGATE_BANNED_TOOLS if t not in ("write_file", "edit_file")]


def _delegate_disabled_tools(allowed):
    """白名单之外的内置工具一律关掉——按此刻的工具总表现算，后来加的工具自动在关掉之列。"""
    return sorted(n for n in _tools.TOOLS if n not in allowed)


def _engine_dir():
    """引擎包所在目录（`python -m owlagent_engine.cli` 的工作目录）：engine/ 这一级。"""
    import os as _os
    return _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__)))


def _run_delegate_subtask(providers, prompt, timeout, on_status=None, workspace=None, on_source=None, _state=None):
    """跑一个子代理（子引擎进程·受限载荷·只产 markdown）。返回 (正文, None) 或 (None, 失败原因)。
    on_status：可选回调——子代理内部的实时进展（status 事件原文）逐条上抛，供工作台子任务卡实时显示它在做什么。
    on_source：可选回调——子代理读过的资料（文件/网页/聊天记录）逐条上抛 (工具名, 目标)，供卡片留「读了：…」溯源。
    workspace：给了就是**编程子代理**（mode=code）——该路径是它的隔离子工作区（OWLAGENT_FS_ROOT 指过去 +
    放开 write_file/edit_file），它在里面写代码，互不串、绝不碰主工作区；合并由编排层统一做。
    _state：可选执行状态字典，记录 done_seen / error / exit_code / partial，供恢复与审计复用。"""
    import json as _json
    import os as _os
    import subprocess as _sp
    import sys as _sys
    import threading as _th
    import time as _tm

    _state = reset_execution_state(_state)

    def _fail(message):
        mark_error(_state, message)
        return None, str(message)

    if workspace:
        _req = (
            prompt
            + "\n\n（产出要求：你是编程子代理——把代码/文件用 write_file/edit_file 写进你的工作区（**一律用相对路径**），"
              "不要写工作区之外的位置；最后回复一段精炼 markdown：做了哪几个文件、各自干什么、怎么运行/验证。"
              "不要寒暄、不要复述任务、不要过程话。）"
        )
        _banned = _delegate_disabled_tools(_DELEGATE_CODE_ALLOWED_TOOLS)
    else:
        _req = (
            prompt
            + "\n\n（产出要求：直接给精炼的 markdown 正文——不要寒暄、不要复述任务、不要「我将/我会/接下来」这类过程话；"
              "你的产出会作为最终成品的一个章节被直接采用，按章节正文的标准写：层次用 ##/### 标题、要点用列表、数据用表格。"
              "只做上面这件事：别去翻本地的档案、计划或别的文件夹（任务点名要读的除外）；联网查了两三轮还找不到可靠来源，"
              "就停下、如实写「没找到可靠来源」，别换着词硬凑。你手上只有查资料的工具（读文件、查知识库、联网查），"
              "系统说明里讲到的出文件、记东西、建技能、出方案卡、向用户追问这些工具你都没有，也不需要——只交正文，"
              "别写「已生成文档 / 请在上方下载卡片查看 / 已保存到」这类话；说明、过程话一律用中文。）"
        )
        _banned = _delegate_disabled_tools(_DELEGATE_ALLOWED_TOOLS)
    payload = {
        "providers": providers,
        "messages": [{"role": "user", "content": _req}],
        "unattended": True,  # 无人值守耐心档：连接重试/就地重连拉长（子任务没人盯着重发）
        # 只读文件权限**跟随父会话授权面**（安全先行）：父会话被授予了读文件，子代理才能读（整理文件夹类子任务必需）；
        #   父会话没授读，子代理一样不能读——绝不借子代理绕道越权。写权限同理（编程子代理在 tool_delegate_task 里硬闸）。
        "allow_fs_read": bool(_tools._ALLOW_FS_READ),
        "kb_grant": _tools._kbsearch._KB_GRANT,  # 干活中途查知识库的票沿用父会话（作用域跟随父会话，与读文件权限同口径）
        "disabled_tools": _banned,  # 白名单之外一律关（只查资料、产 markdown；编程子代理多放开写/改文件）
        # 不下发 allow_shell/allow_browser/allow_operate——默认全关（安全）。
    }
    if workspace:
        payload["allow_fs_write"] = True  # 编程子代理可写——但 OWLAGENT_FS_ROOT 已指向它的隔离子工作区
    env = _engine_env()
    # 子代理进程标记（2026-09-26 自检）：它和主对话共用工作区时，别把主对话的步骤计划 / 进展档案读进来（读进来就会在产出里
    #   问「要继续第 7 步吗」），更不能把自己的计划存回去盖掉主对话那份——见 coding_workbench._plan_store_path / progressops._progress_path。
    env["OWLAGENT_SUBAGENT"] = "1"
    # 打包版嵌入式 Python 靠 python3xx._pth（xx＝随包版本号）控制模块路径——仅设 cwd 不足以保证子进程 import 到引擎。
    # 显式把引擎目录写进子进程 PYTHONPATH，开发/打包运行时都能稳 import owlagent_engine（子代理不会因路径问题崩）。
    _eng = _engine_dir()
    env["PYTHONPATH"] = _eng + (_os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")
    if workspace:
        import pathlib as _pl

        _ws = _pl.Path(str(workspace))
        _ws.mkdir(parents=True, exist_ok=True)
        # 项目说明随隔离区走（用户立的项目规矩对编程子代理同样生效）：主工作区有「项目说明.md」而隔离区还没有 → 拷一份进去
        _parent_root = (env.get("OWLAGENT_FS_ROOT") or "").strip()
        if _parent_root:
            _readme_src = _pl.Path(_parent_root) / "项目说明.md"
            _readme_dst = _ws / "项目说明.md"
            try:
                if _readme_src.is_file() and not _readme_dst.exists():
                    import shutil as _sh

                    _sh.copy2(_readme_src, _readme_dst)
            except OSError:
                pass  # 拷不进只是少了项目规矩注入，绝不连累子代理启动
        env["OWLAGENT_FS_ROOT"] = str(_ws)  # 隔离子工作区：它的相对路径读写都落这里
    _popen_kw = {}
    if _os.name == "nt":
        # 主引擎是 windowsHide 无窗口跑的（vbs→node→python）——子代理再不隐藏，Windows 会给它新配一个
        # 控制台窗口：用户桌面上一闪一个黑窗（还一闪好几个）。CREATE_NO_WINDOW 静默（Job Object 随父死不受影响）。
        _popen_kw["creationflags"] = getattr(_sp, "CREATE_NO_WINDOW", 0x08000000)
    proc = _sp.Popen(
        [_sys.executable, "-m", "owlagent_engine.cli", "chat"],
        stdin=_sp.PIPE, stdout=_sp.PIPE, stderr=_sp.PIPE,  # 接住 stderr：子代理崩溃时能给真实原因（不再只丢「没产出内容」）
        cwd=_eng, env=env, **_popen_kw,
    )
    _link_child_to_parent(proc)
    _track_child(proc)  # macOS / Linux：引擎被结束时一起收走（Windows 由上面的作业对象管）

    def _close_pipe(pipe):
        try:
            pipe.close()
        except Exception:  # noqa: BLE001 收尾失败不能覆盖子任务的结果或原始错误
            pass

    def _stop_child():
        try:
            if proc.poll() is None:
                _kill_tree(proc)
        except Exception:  # noqa: BLE001
            try:
                proc.kill()
            except Exception:  # noqa: BLE001
                pass

    try:
        proc.stdin.write(_json.dumps(payload).encode("utf-8"))
        proc.stdin.close()
    except BaseException as e:
        _stop_child()
        # 此时读取线程还没启动，三条管道都由当前线程收尾。
        for pipe in (proc.stdin, proc.stdout, proc.stderr):
            _close_pipe(pipe)
        _untrack_child(proc)
        if not isinstance(e, Exception):
            raise
        return _fail(f"子任务启动失败：{e}")
    # 逐行流式读子代理 stdout（communicate 一次性等到底就拿不到中途进展）：
    #   读入行进队列、本线程带总 deadline 消费——子代理沉默/卡死也能按超时杀掉，绝不干等。
    import queue as _q

    lines = _q.Queue()

    def _reader():
        try:
            for raw in proc.stdout:
                lines.put(raw)
        except Exception:  # noqa: BLE001
            pass
        finally:
            _close_pipe(proc.stdout)
            lines.put(None)  # 收尾哨兵
            _untrack_child(proc)  # 输出口关了＝它已经结束：进程号可能很快被别的程序用上，不能再记着

    # ★2026-10-18 审查 P1-18：stderr 也必须有**持续消费者**。子代理是完整引擎进程，会往 stderr 打 [agent]/[ffmpeg]/traceback；
    #   Windows 匿名管道只有 4~64KB，写满子进程就阻塞在 write 上——而父进程这时正等 stdout，双方互等到 deadline，
    #   用户只看到「超过 N 分钟未完成（已中止）」，子进程还残留。这里起第二个线程只留**尾部 64KB**（失败时够看原因），
    #   既不阻塞子进程，也不让 stderr 无界占内存。
    _err_tail: list = []
    _err_bytes = [0]

    def _err_reader():
        try:
            for raw in proc.stderr:
                _err_tail.append(raw)
                _err_bytes[0] += len(raw)
                while _err_bytes[0] > 64 * 1024 and len(_err_tail) > 1:
                    _err_bytes[0] -= len(_err_tail.pop(0))
        except Exception:  # noqa: BLE001
            pass
        finally:
            _close_pipe(proc.stderr)

    # 每条管道由读取它的线程关闭，避免跨线程 close 等待阻塞中的 read 或截掉最后一行。
    out_thread = _th.Thread(target=_reader, daemon=True)
    err_thread = _th.Thread(target=_err_reader, daemon=True)
    try:
        out_thread.start()
        err_thread.start()
    except BaseException:
        _stop_child()
        if out_thread.ident is None:
            _close_pipe(proc.stdout)
        if err_thread.ident is None:
            _close_pipe(proc.stderr)
        _untrack_child(proc)
        raise

    def _stderr_tail() -> bytes:
        # 进程退出时读取线程可能还没拿到尾行。在原总时限内等它排空，不因后代持有写端而一直等。
        err_thread.join(timeout=min(1.0, max(0.0, deadline - _tm.time())))
        return b"".join(_err_tail)

    def _timeout_failure():
        _stop_child()
        _tail = ""
        try:
            _sl = _stderr_tail().decode("utf-8", "replace").strip().splitlines()
            _tail = _sl[-1][:120] if _sl else ""
        except Exception:  # noqa: BLE001
            pass
        return _fail(f"超过 {int(timeout / 60)} 分钟未完成（已中止）" + (f"：{_tail}" if _tail else ""))

    deadline = _tm.time() + timeout
    text_parts = []
    err = ""
    while True:
        remaining = deadline - _tm.time()
        if remaining <= 0:
            return _timeout_failure()
        try:
            raw = lines.get(timeout=min(remaining, 1.0))
        except _q.Empty:
            # 子进程退出时，管道中仍可能有尚未入队的事件。以读取线程的收尾哨兵为准。
            continue
        if raw is None:  # stdout 关闭（子代理正常结束）
            break
        line = raw.decode("utf-8", "replace").strip() if isinstance(raw, (bytes, bytearray)) else str(raw).strip()
        if not line:
            continue
        try:
            ev = _json.loads(line)
        except Exception:  # noqa: BLE001
            continue
        t = ev.get("type")
        if t in ("delta", "text") and ev.get("text"):
            text_parts.append(ev["text"])
            _state["answered"] = True
            _state["partial"] = _state.get("partial", "") + str(ev["text"])
        elif t == "usage":
            # T146：子代理烧的钱是父作业的账——记账事件原样上抛父进程，绝不在这里吞掉少记一笔。
            # 打个 sub 标记便于报表区分「这笔是子代理花的」，数字一个不改。
            ev["sub"] = True
            _tools._task_event(ev)
        elif t == "error" and ev.get("error"):
            err = str(ev["error"])
            mark_error(_state, err)
        elif t == "done":
            mark_terminal(_state, "done")
        elif t == "status" and ev.get("text") and on_status:
            try:
                on_status(str(ev["text"]))
            except Exception:  # noqa: BLE001 进展上抛只是锦上添花，绝不能影响子任务本身
                pass
        elif t == "tool" and on_source:
            # 溯源：子代理读了什么（文件/目录/网页/聊天记录）——卡片收尾留「读了：…」，用户能核对依据
            try:
                nm = str(ev.get("name") or "")
                if nm in ("read_file", "list_dir", "search_files", "read_folder", "fetch_url", "web_search", "read_chat"):
                    raw_args = ev.get("args")
                    target = ""
                    if isinstance(raw_args, str) and raw_args.strip():
                        try:
                            raw_args = _json.loads(raw_args)
                        except Exception:  # noqa: BLE001
                            target = raw_args.strip()[:120]
                    if isinstance(raw_args, dict):
                        target = str(raw_args.get("path") or raw_args.get("folder") or raw_args.get("dir")
                                     or raw_args.get("url") or raw_args.get("query") or "")[:120]
                    if target:
                        on_source(nm, target)
            except Exception:  # noqa: BLE001 溯源只是锦上添花
                pass
    try:
        _state["exit_code"] = proc.wait(timeout=max(0.001, deadline - _tm.time()))
    except AttributeError:
        _state["exit_code"] = proc.poll()  # 轻量测试替身没有 wait 时沿用其真实 poll 结果
    except _sp.TimeoutExpired:
        return _timeout_failure()
    except Exception:  # noqa: BLE001
        try:
            _state["exit_code"] = proc.poll()
        except Exception:  # noqa: BLE001
            _state["exit_code"] = None
    try:
        serr = _stderr_tail()
    except Exception:  # noqa: BLE001
        serr = b""
    raw = "".join(text_parts)
    # 子代理的推理流是包在 <think> 里一起吐出来的（前端「深度思考」卡要看），收回来当正文用之前必须剥掉——
    #   2026-09-26 云端自检：十几段英文 <think> 原样进了主代理上下文、也落进了「子代理工作区」的中间稿。
    text = (_strip_think(raw) or "").strip()
    _state["partial"] = text  # 清理后的半截可留底审计/恢复，但以下完成谓词绝不会只凭它判成功
    if err:
        return _fail(err)  # error 优先于正文：delta→error→EOF 绝不能把半截当成功
    serr_txt = (serr or b"").decode("utf-8", "replace").strip()
    if _state.get("exit_code") != 0:
        _detail = ("：" + serr_txt.splitlines()[-1][:160]) if serr_txt else ""
        return _fail(f"子任务异常退出（退出码 {_state.get('exit_code')}）{_detail}")
    if not _state.get("done_seen"):
        return _fail("子任务异常：未收到完成标记（可能连接中断）")
    if raw.strip() and not text:
        return _fail("子任务只写出了思考过程、没写出成品（可能被截断）")
    if not text:
        if serr_txt:
            return _fail("子任务异常：" + serr_txt.splitlines()[-1][:160])
        return _fail("没产出内容")
    if execution_complete(_state, require_product=True, require_exit_zero=True):
        return text, None
    return _fail("子任务未完成")


def _merge_delegate_workspaces(root, subdirs):
    """把各编程子代理的隔离子工作区**确定性**合并回主工作区（编排层统一收口，子代理互不碰主工作区）。
    subdirs：[(子任务序号idx, 子工作区Path)]；返回 [(合并后绝对路径str, idx, 是否因冲突改名)]。
    冲突铁律：目标已存在且内容相同 → 跳过（幂等·重跑不翻倍）；内容不同 → 改名加「（子任务N）」保留两份——
    绝不覆盖主工作区已有文件、绝不丢任何一份产出。
    滤镜文件（编排元数据/上下文副本）绝不合并进项目：.delegate-done（完成标记）、.delegate-report.md（汇报底稿）、
    项目说明.md（注入用的上下文副本——不是产出，合并进去就是污染）、_context_archive/（上下文压缩归档·T113）、
    子代理自己的系统文件夹（版本备份 / _回收站 / _搜索结果 / _系统记录）与旧位置的 coding_plan.json（2026-09-23：
    子代理的计划存档合并进来，主对话还没挂计划时会被当成自己的计划读回；改前留底合并进来就是工作区里凭空多出旧版本）。"""
    import pathlib as _pl
    import shutil as _sh

    _SKIP_NAMES = {".delegate-done", ".delegate-report.md", "项目说明.md"}
    merged = []
    root = _pl.Path(str(root))
    for idx, sd in subdirs:
        sd = _pl.Path(str(sd))
        if not sd.exists():
            continue
        for fp in sorted(sd.rglob("*")):
            if not fp.is_file():
                continue
            if fp.name in _SKIP_NAMES:
                continue  # 编排元数据/上下文副本不进主工作区
            rel = fp.relative_to(sd)
            if rel.parts and rel.parts[0] == "_context_archive":
                continue  # 上下文压缩归档＝编排元数据（T113），绝不合并进项目——与 _SKIP_NAMES 同一口径
            if any(part in fsafety.SYSTEM_DIRS for part in rel.parts[:-1]) or rel.parts == ("coding_plan.json",):
                continue  # 子代理自己的改前留底 / 回收站 / 搜索结果 / 任务记录＝它的编排元数据，同上口径
            dest = root / rel
            renamed = False
            if dest.exists():
                try:
                    if dest.read_bytes() == fp.read_bytes():
                        continue  # 内容一模一样 → 幂等跳过
                except OSError:
                    pass
                cand = dest.with_name(f"{dest.stem}（子任务{idx + 1}）{dest.suffix}")
                n = 2
                while cand.exists():
                    cand = dest.with_name(f"{dest.stem}（子任务{idx + 1}-{n}）{dest.suffix}")
                    n += 1
                dest = cand
                renamed = True
            dest.parent.mkdir(parents=True, exist_ok=True)
            _sh.copy2(fp, dest)
            merged.append((str(dest), idx, renamed))
    return merged


# 子任务产出里「冒充交付」的句子：只认我们界面上的说法（下载卡片 / 上方下载…），正文里讲「某文件已发布」这类事实不碰。
_FAKE_DELIVERY_RE = re.compile(r"[^\n。！？!?]*(?:下载卡片|下载卡|(?:在|于)(?:上方|下方)(?:的)?下载|点(?:击)?(?:上方|下方)(?:的)?(?:卡片|按钮)下载)[^\n。！？!?]*[。！？!?]?")
_EN_PROCESS_RE = re.compile(r"^(?=[^\u4e00-\u9fff]*$)[A-Za-z][^\n]{8,}$")
_EN_PROCESS_MARK = re.compile(r"\b(?:I'll|I will|I'm going to|Let me|I need to|so I|I've|I have to|First,|Next,|Now,)", re.I)


# 否定 / 引述不算冒充交付（2026-09-28 本机自检 F-02）：子代理照实说「我出不了文件，所以这里没有下载卡片」、或复述要求
#   「别写『请在上方下载卡片查看』」——原先整句删掉还记一笔「自称生成了文件」，5 个子代理冤枉了 4 个。关键词前 10 个字里有否定词，
#   或关键词落在引号里，就不删不记。只认真否定（没 / 无法 / 别 / 未 / 不会 / 不能 / 不提供…）：「不妨」「内容不少」「非常详细」「无论如何」
#   后面跟着「请在上方下载卡片查看」的照样是冒充交付，照删。
_FAKE_KEY_RE = re.compile(r"下载卡|(?:在|于)(?:上方|下方)(?:的)?下载|点(?:击)?(?:上方|下方)(?:的)?(?:卡片|按钮)下载")
_FAKE_NEG_RE = re.compile(r"没|无(?!论)|别|未|不(?:会|能|用|需|必|再|是|给|出|带|提供|生成|附)|(?:出|做|给)不了|用不着")
_FAKE_QUOTES = (("「", "」"), ("『", "』"), ("“", "”"), ('"', '"'))


def _fake_delivery_claim(sentence):
    """这一句真是在冒充交付（不是否定、不是引述）？"""
    m = _FAKE_KEY_RE.search(sentence)
    if not m:
        return False
    if _FAKE_NEG_RE.search(sentence[max(0, m.start() - 10):m.start()]):
        return False
    head = sentence[:m.start()]
    return not any(head.count(a) > head.count(b) if a != b else head.count(a) % 2 == 1 for a, b in _FAKE_QUOTES)


def _scrub_subtask_detail(text):
    """→ (新正文, 删掉的交付话原句列表, 删了几行英文过程话)。"""
    gone = []

    def _drop(m):
        s = m.group(0)
        if _fake_delivery_claim(s):
            gone.append(s.strip())
            return ""
        return s

    t = _FAKE_DELIVERY_RE.sub(_drop, text or "")
    out, n_eng = _scrub_en_head(t)
    out = re.sub(r"\n{3,}", "\n\n", out).strip() if (gone or n_eng) else out
    return out, gone, n_eng


def _scrub_subtask_text(text):
    """删掉「文档已生成，请在上方下载卡片查看」这类冒充交付的句子，和开头几行英文过程话。→ (新正文, 删了几句交付话, 删了几行英文过程话)。"""
    out, gone, n_eng = _scrub_subtask_detail(text)
    return out, len(gone), n_eng


def _fake_quote(sentence):
    """回执里引删掉的那句：只引关键词前面那截（最多 20 字）——让主代理自己判断删得对不对，又不把「去下载卡片看」的说法原样带回主对话。"""
    m = _FAKE_KEY_RE.search(sentence)
    head = (sentence[:m.start()] if m else sentence).strip()
    return (head[-20:] if len(head) > 20 else head) + "…"


def _scrub_en_head(t):
    """开头几行英文过程话（整行没有中文、带「I'll / Let me」这类口头禅，且后面是中文正文）删掉，最多 3 行。"""
    lines = t.split("\n")
    n_eng = 0
    while lines and n_eng < 3:
        head = lines[0].strip()
        if not head:
            lines.pop(0)
            continue
        if _EN_PROCESS_RE.match(head) and _EN_PROCESS_MARK.search(head) and re.search(r"[\u4e00-\u9fff]", "\n".join(lines[1:])):
            lines.pop(0)
            n_eng += 1
            continue
        break
    return ("\n".join(lines) if n_eng else t), n_eng


def tool_delegate_task(args):
    """子代理编排：把若干个**相互独立**的子任务分派给子代理**并行**执行，各自产 markdown 中间稿、
    汇总后由主代理收口（再统一转成用户要的格式）。
    适用：「帮我把这三个客户文件夹各自整理成一份要点」「分头调研 A 行业政策、B 竞品、C 客户名单再汇总」
    这类**彼此独立、可并行**的子任务。子代理**只产 markdown**（关掉了产文件工具），绝不各自产成品文件。
    mode=code 时是**编程子代理**：各自在隔离子工作区里写代码（只放开写/改文件，无 shell），
    跑完由编排层把各隔离区**确定性合并**回主工作区（同名冲突改名保留两份·绝不覆盖、绝不丢产出）。
    传了 deliver_as（docx/xlsx/pptx/pdf）时，汇总由编排层**确定性地**直接转成成品文件发下载卡，
    不再依赖主代理事后记得调 make_document（从根上杜绝「子任务跑完、成品没做」）。
    最多 3 个并行子任务、失败互不连累（某个失败如实标注、其余照常）。**相互独立才用**——有先后依赖的别拆。"""
    tasks = args.get("tasks") or args.get("subtasks") or []
    # 子代理模式：research（默认·只产 markdown 中间稿）/ code（编程·各自在隔离子工作区写代码、编排层统一合并回主工作区）。
    mode = (args.get("mode") or "research").strip().lower()
    if mode in ("code", "coding", "编程", "代码"):
        mode = "code"
    elif mode in ("research", "调研", "研究", ""):
        mode = "research"
    else:
        return f"mode 只支持 research（调研·只产中间稿）/ code（编程·隔离工作区写代码再合并），你给的是「{mode}」。"
    # 汇总交付格式（用户 5h 铁律：子任务只产 markdown，最后由**编排层**确定性地汇总成用户指定格式——
    #   不再依赖主代理事后记得调 make_document，从根上杜绝「子任务跑完了、成品文件却没做出来」）。
    deliver_as = (args.get("deliver_as") or args.get("output_format") or "").strip().lower()
    deliver_title = (args.get("deliver_title") or args.get("doc_title") or "").strip()
    _auto_note = ""
    _DELIVER_FMTS = {"word": "docx", "doc": "docx", "docx": "docx",
                     "excel": "xlsx", "xls": "xlsx", "xlsx": "xlsx", "表格": "xlsx",
                     "ppt": "pptx", "pptx": "pptx", "幻灯片": "pptx",
                     "pdf": "pdf"}
    if deliver_as:
        if deliver_as not in _DELIVER_FMTS:
            return f"deliver_as 只支持 docx（Word）/ xlsx（Excel）/ pptx（PPT）/ pdf，你给的是「{deliver_as}」。"
        deliver_as = _DELIVER_FMTS[deliver_as]
    elif _tools._USER_FORMAT_HINT:
        # 用户原话已明确要了格式（_tools._USER_FORMAT_HINT 与 make_document 同一来源）而模型漏传 deliver_as →
        # 按用户要求自动兜底交付（一开始就不要犯错：不让「子任务跑完、成品没做」取决于模型记没记得传参）。
        #   回执写明依据的那句原话（2026-09-27 自检 F-02：以前只说「已汇总生成 pdf」，看不出为什么没要也出了成品）。
        deliver_as = _tools._USER_FORMAT_HINT
        _q = (getattr(_tools, "_USER_FORMAT_HINT_NOTE", None) or {}).get("quote") or ""
        _auto_note = f"（没传 deliver_as：用户原话{('「' + _q + '」') if _q else ''}点名了 {deliver_as}，已按它汇总交付）"
    if isinstance(tasks, dict):
        tasks = [tasks]
    if not isinstance(tasks, list) or not tasks:
        return "请给要并行处理的子任务列表 tasks（每个含 title 标题 + prompt 该子任务要做什么），相互独立的才适合并行。"
    if len(tasks) > _DELEGATE_MAX:
        return f"一次最多并行 {_DELEGATE_MAX} 个子任务（额度与稳定性考虑）——请拆成几批，或合并成更少的子任务。"
    providers = _tools._moa_distinct_providers(_tools._CHAT_PROVIDERS) or ([_tools._CHAT_PROVIDERS[0]] if _tools._CHAT_PROVIDERS else [])
    if not providers:
        return "现在没有可用的对话模型，没法派子代理。请先在「模型 → 对话」里配置好对话模型。"
    # 子代理带**整条回退链**（与主对话同一条）——主模型抖动/不可用时子代理也能像主对话一样切备用模型，
    #   而不是只给第一个模型、主模型一挂子任务就整个失败（用户 2026-08-12「API 不稳定任务就失败」同理）。
    primary = providers
    norm = []
    for i, t in enumerate(tasks):
        if isinstance(t, str):
            t = {"title": t, "prompt": t}
        if not isinstance(t, dict):
            continue
        title = str(t.get("title") or f"子任务{i + 1}").strip()
        prompt = str(t.get("prompt") or t.get("task") or title).strip()
        if prompt:
            norm.append((title, prompt))
    if not norm:
        return "每个子任务都要写清它要做什么（prompt）——内容为空没法派。"

    # —— 编程子代理（mode=code）：每个子代理配一个隔离子工作区（主工作区/子代理工作区/<序号-标题>），
    #    写盘只发生在各自隔离区；跑完由编排层 _merge_delegate_workspaces 统一合并回主工作区。——
    _ws_list = []  # idx -> 隔离子工作区 Path（research 模式恒为空）
    if mode == "code":
        import os as _os
        import pathlib as _pl

        # 授权面一致（安全先行）：编程子代理要写代码文件——父会话自己都没被授予写文件权限时，
        # 绝不能借子代理绕道越权（外部通道/定时任务等不授写的场景一样拦）。
        if not _tools._ALLOW_FS_WRITE:
            return ("编程子代理（mode=code）要在工作区里写代码文件，但当前会话没有写文件权限——"
                    "请先在「插件」里授予写文件能力再派；或者改用默认 research 模式（只产中间稿、不写文件）。")
        _root_env = (_os.environ.get("OWLAGENT_FS_ROOT") or "").strip()
        if not _root_env:
            return "编程子代理（mode=code）需要当前对话有工作区才能隔离写代码再合并——这个会话没有分配工作区，请改用默认 research 模式或在网页对话里用。"
        _ws_base = _pl.Path(_root_env) / "子代理工作区"
        for i, (title, _p) in enumerate(norm):
            _safe = re.sub(r'[\\/:*?"<>|\n\r\t]+', " ", title).strip()[:30] or f"任务{i + 1}"
            _ws_list.append(_ws_base / f"{i + 1}-{_safe}")

    # —— 断点复用（research 专属）：刚才已跑完的子任务，中间稿新鲜（15 分钟内）就直接沿用、不再花额度重跑——
    #    模型抖动触发整轮重试 / 用户接着追问时，已完成的子任务绝不白跑。
    #    只认同一工作区、同名子任务、**且 prompt 逐字一致**（草稿带 prompt 指纹，不一致=换了任务内容，绝不错拿旧稿）。——
    import hashlib as _hl

    def _draft_fingerprint(prompt):
        return _hl.md5((prompt or "").encode("utf-8")).hexdigest()[:12]

    _resume = {}
    if mode == "research":
        import os as _os
        import pathlib as _pl
        import time as _tmr

        _root_env = (_os.environ.get("OWLAGENT_FS_ROOT") or "").strip()
        if _root_env:
            for i, (title, prompt) in enumerate(norm):
                _safe = re.sub(r'[\\/:*?"<>|\n\r\t]+', " ", title).strip()[:30] or f"任务{i + 1}"
                _f = _pl.Path(_root_env) / "子代理工作区" / f"{i + 1}-{_safe}" / "中间稿.md"
                try:
                    if not (_f.is_file() and (_tmr.time() - _f.stat().st_mtime) < _DELEGATE_DRAFT_RESUME_S):
                        continue
                    _txt = _f.read_text(encoding="utf-8", errors="replace")
                    # 校验 prompt 指纹（首行 <!-- prompt:xxx -->）：对不上 = 同名不同任务，绝不沿用
                    _m = re.match(r"^<!-- prompt:([0-9a-f]{12}) -->\n", _txt or "")
                    if not _m or _m.group(1) != _draft_fingerprint(prompt):
                        continue
                    rest = _txt[_m.end():]
                    # 剥掉「# 标题」行，剩下的才是正文
                    body = rest.split("\n", 1)[1].lstrip("\n") if rest.startswith("# ") and "\n" in rest else rest
                    if body.strip():
                        _resume[i] = body.strip()
                except OSError:
                    pass
    elif mode == "code" and _ws_list:
        # 编程子代理断点复用：隔离区里有「完成标记」（.delegate-done 带 prompt 指纹 + .delegate-report.md 汇报底稿）
        # 且新鲜 → 该子任务直接沿用（隔离区已有代码文件照合并），不重复烧额度。指纹对不上=换了任务内容，绝不错拿。
        import time as _tmr

        for i, (title, prompt) in enumerate(norm):
            _done = _ws_list[i] / ".delegate-done"
            _rep = _ws_list[i] / ".delegate-report.md"
            try:
                if not (_done.is_file() and _rep.is_file()):
                    continue
                if (_tmr.time() - _done.stat().st_mtime) >= _DELEGATE_DRAFT_RESUME_S:
                    continue
                if _done.read_text(encoding="utf-8", errors="replace").strip() != _draft_fingerprint(prompt):
                    continue
                _txt = _rep.read_text(encoding="utf-8", errors="replace").strip()
                if _txt:
                    _resume[i] = _txt
                    try:
                        import os as _os2

                        _os2.utime(_done, None)  # 复用即刷新标记时间（滑动窗口：连着用不会过期，与调研草稿每轮重写同口径）
                    except OSError:
                        pass
            except OSError:
                pass

    _tools._task_status(f"已派出 {len(norm)} 个子代理并行处理：{'、'.join(t for t, _ in norm)}…")
    # 结构化子任务进度（工作台里按子任务分条实时展示；kind 让卡片分得清调研/编程子代理）
    import time as _tm

    _t0 = _tm.time()
    _prog = [{"title": t, "status": "doing", "note": ""} for t, _ in norm]

    def _emit_prog():
        _tools._task_event({"type": "delegate_progress", "kind": mode, "tasks": [dict(x) for x in _prog]})

    _emit_prog()
    import concurrent.futures as _cf

    _last_push = {}  # idx -> 上次进度上抛时间（子代理内部进展逐条上抛，1.5s 节流防刷屏）

    def _make_status_cb(i):
        def _cb(s):
            note = (s or "").strip()[:80]
            if not note:
                return
            _prog[i]["note"] = note
            now = _tm.time()
            if now - _last_push.get(i, 0.0) >= 1.5:
                _last_push[i] = now
                _emit_prog()
        return _cb

    results = {}  # idx -> (text, err)
    _sources = {i: [] for i in range(len(norm))}  # idx -> 该子任务读过的资料（去重·收尾卡片留「读了：…」）

    def _make_source_cb(i):
        def _cb(nm, target):
            lst = _sources[i]
            if target and target not in lst and len(lst) < 6:
                lst.append(target)
        return _cb

    for i, _txt in _resume.items():  # 断点复用的直接记成已完成（卡片上如实标注「沿用」，不假装重跑）
        results[i] = (_txt, None)
        _prog[i]["status"] = "done"
        _prog[i]["note"] = "沿用刚才已完成的中间稿"
    if _resume:
        _emit_prog()
    def _settle(i, retried=False):
        """把 results[i] 落进进度卡（成功留「读了：…」溯源；失败留原因；重试过的如实标注）。"""
        _text_i, _err_i = results[i]
        _prog[i]["status"] = "done" if _text_i else "failed"
        _prog[i]["elapsed"] = round(_tm.time() - _t0, 1)  # 该子任务实际耗时（秒），卡片上给用户看
        if _err_i and not _text_i:
            _prog[i]["note"] = ("重试后仍未跑成：" + str(_err_i))[:80] if retried else str(_err_i)[:80]
        else:
            _src = _sources.get(i) or []
            _tail = ("读了：" + "、".join(_src[:3]) + (f" 等{len(_src)}处" if len(_src) > 3 else "")) if _src else ""
            _prog[i]["note"] = (("重试成功·" if retried else "") + _tail)[:80]
        _emit_prog()  # 实时更新该子任务状态

    with _cf.ThreadPoolExecutor(max_workers=_DELEGATE_MAX) as ex:
        futs = {ex.submit(_tools._run_delegate_subtask, primary, prompt, _DELEGATE_TIMEOUT_S, _make_status_cb(i),
                          _ws_list[i] if _ws_list else None, on_source=_make_source_cb(i)): i
                for i, (_t, prompt) in enumerate(norm) if i not in _resume}
        done_ct = len(_resume)
        for fut in _cf.as_completed(futs):
            i = futs[fut]
            try:
                results[i] = fut.result()
            except Exception as e:  # noqa: BLE001
                results[i] = (None, f"子任务异常：{e}")
            done_ct += 1
            _settle(i)
            _tools._task_status(f"子代理进度 {done_ct}/{len(norm)}：「{norm[i][0]}」已收尾")

    # —— 失败子任务自动重试一次（用户「API 不稳定任务就失败」：子代理内部虽有耐心档+整条回退链，
    #    但进程级崩溃/超时仍可能漏网——疑似临时故障就再给一次机会；确定性错误不白跑、不双倍烧额度）。——
    _TRANSIENT = ("超时", "已中止", "连接", "网络", "限流", "429", "502", "503", "timed out", "不可用", "没产出内容", "异常")
    _retry_ids = [i for i in range(len(norm))
                  if i not in _resume and not results.get(i, (None,))[0]
                  and any(k in str(results.get(i, (None, ""))[1] or "") for k in _TRANSIENT)]
    if _retry_ids:
        _tools._task_status(f"{len(_retry_ids)} 个子任务疑似临时故障，自动重试一次…")
        # 重试两招提成功率：①回退链轮换（主模型正抖就先试备用，别在同一条链上再撞一次）；
        # ②把上次失败原因告诉重试的子代理（超时/没产出类→提示拆小任务先保核心产出）。
        _retry_providers = (primary[1:] + primary[:1]) if len(primary) > 1 else primary
        for i in _retry_ids:
            _prog[i]["status"] = "doing"
            _prog[i]["note"] = "第一次没跑成（疑似临时故障），自动重试中…"
            if _ws_list:
                # 编程子代理重试前清空隔离区：第一次失败留下的半成品绝不混进最终合并（只认重跑后的干净产出）
                import shutil as _sh

                _sh.rmtree(str(_ws_list[i]), ignore_errors=True)
        _emit_prog()
        with _cf.ThreadPoolExecutor(max_workers=_DELEGATE_MAX) as ex:
            def _retry_prompt(i):
                _prev = str((results.get(i) or (None, ""))[1] or "")[:60]
                return norm[i][1] + (f"\n\n（提示：上一次尝试因「{_prev}」没完成——这次请把任务拆小、先保核心内容产出，确保能完成。）" if _prev else "")

            futs = {ex.submit(_tools._run_delegate_subtask, _retry_providers, _retry_prompt(i), _DELEGATE_TIMEOUT_S, _make_status_cb(i),
                              _ws_list[i] if _ws_list else None, on_source=_make_source_cb(i)): i for i in _retry_ids}
            for fut in _cf.as_completed(futs):
                i = futs[fut]
                try:
                    results[i] = fut.result()
                except Exception as e:  # noqa: BLE001
                    results[i] = (None, f"子任务异常：{e}")
                _settle(i, retried=True)

    _merged_note = ""
    if mode == "code" and _ws_list:
        # 给跑成的子任务写「完成标记」（指纹 + 汇报底稿）——下次同名同 prompt 直接断点复用，不重复烧额度。
        for i, (title, prompt) in enumerate(norm):
            if i in _resume:
                continue  # 沿用的标记本来就在
            text, _e = results.get(i, (None, ""))
            if not text:
                continue
            try:
                _ws_list[i].mkdir(parents=True, exist_ok=True)
                (_ws_list[i] / ".delegate-report.md").write_text(text, encoding="utf-8")
                (_ws_list[i] / ".delegate-done").write_text(_draft_fingerprint(prompt), encoding="utf-8")
            except OSError:
                pass  # 标记写失败只是少了下次复用，绝不连累本次合并
        # 编程子代理收尾：把各隔离子工作区确定性合并回主工作区（冲突改名保留两份·绝不覆盖、绝不丢产出），
        # 合并结果逐个发 files_changed——工作台「文件改动」卡里看得见、可溯源是哪个子任务产出的。
        import os as _os

        _root_env = (_os.environ.get("OWLAGENT_FS_ROOT") or "").strip()
        merged = _merge_delegate_workspaces(_root_env, [(i, w) for i, w in enumerate(_ws_list)])
        if merged:
            lines = []
            for path_s, idx, renamed in merged:
                rel_ev = _os.path.relpath(path_s, _root_env)
                _tools._task_event({"type": "files_changed", "path": rel_ev[:300], "op": "write", "at": _tm.time()})
                _tools.record_changed_file(rel_ev[:300], "write", _tm.time())
                tag = f"（与子任务{idx + 1}同名冲突·已改名保留两份）" if renamed else f"（子任务{idx + 1}）"
                lines.append(f"- {rel_ev} {tag}")
            _tools._progress_flush()  # 合并落账同步进展档案（「项目进展.md」的最近改动不漏这批文件）
            _merged_note = ("\n\n编程子代理产出已合并回主工作区（隔离区原件仍在「子代理工作区」子夹、相当于各留一份底稿）：\n"
                            + "\n".join(lines)
                            + "\n（按铁律逐个读回核对 / 真跑一遍验证后再交付；有同名改名保留两份的，先看看该留哪份再定。）")
            _tools._task_status(f"已把 {len(merged)} 个文件合并回主工作区")
        else:
            _merged_note = "\n\n（编程子代理没有在工作区里写出任何文件——如果本该产出代码文件，请告知我，我让它们补上。）"

    # 子代理出不了文件，却照主对话的收尾话术写「文档已生成（Word），请在上方下载卡片查看」（2026-09-27 本机自检 F-03）——
    #   这种话删掉、回执里点名；开头的英文过程话（「Two file names have typos, so I'll…」）也删。正文别的一个字不动。
    _scrub_notes = []
    if mode != "code":
        for i, (title, _p) in enumerate(norm):
            text, err = results.get(i, (None, ""))
            if text:
                clean, gone, n_eng = _scrub_subtask_detail(text)
                if gone or n_eng:
                    results[i] = (clean if clean.strip() else "（这个子任务只回了一句「文件已生成」，没有正文内容）", err)
                if gone:
                    _scrub_notes.append("子任务「%s」自称生成了文件（子任务出不了文件、其实没有），那句已删掉：%s" % (
                        title, "、".join("「%s」" % _fake_quote(s) for s in gone[:2]) + ("等 %d 句" % len(gone) if len(gone) > 2 else "")))
    _scrub_note = ("\n\n（" + "；".join(_scrub_notes) + "。）") if _scrub_notes else ""

    parts = []
    ok_ct = 0
    _done = "已并行处理完" if len(norm) > 1 else "已处理完"  # 只派 1 个（一件长活单独交出去）时不说「并行」
    for i, (title, _prompt) in enumerate(norm):
        text, err = results.get(i, (None, "没跑"))
        if text:
            ok_ct += 1
            parts.append(f"## 子任务：{title}\n\n{text}")
        else:
            parts.append(f"## 子任务：{title}\n\n（这个子任务没完成：{err}）")
    if ok_ct == 0:
        return "几个子任务都没跑成（可能模型暂时不可用），请稍后再试一次。"
    # 调研子代理的中间稿落盘备查（research 专属）：中途崩了底稿还在、用户想核对某个子任务的原始产出也能随时翻。
    #   与对话工作区镜像成品同一性质（自己工作区内的存档，不占写文件授权）；code 模式不重复写（隔离区原件已是底稿）。
    _drafts_note = ""
    if mode == "research" and ok_ct:
        import os as _os
        import pathlib as _pl

        _root_env = (_os.environ.get("OWLAGENT_FS_ROOT") or "").strip()
        if _root_env:
            try:
                _base = _pl.Path(_root_env) / "子代理工作区"
                saved = 0
                for i, (title, _p) in enumerate(norm):
                    text, _e = results.get(i, (None, ""))
                    if not text:
                        continue
                    _safe = re.sub(r'[\\/:*?"<>|\n\r\t]+', " ", title).strip()[:30] or f"任务{i + 1}"
                    _d = _base / f"{i + 1}-{_safe}"
                    _d.mkdir(parents=True, exist_ok=True)
                    # 首行 prompt 指纹：断点复用据此核对「同名是不是同一个任务」，绝不错拿旧稿
                    (_d / "中间稿.md").write_text(
                        f"<!-- prompt:{_draft_fingerprint(_p)} -->\n# {title}\n\n{text}", encoding="utf-8")
                    saved += 1
                if saved:
                    _drafts_note = "\n\n（各子任务的中间稿已存进工作区「子代理工作区」子夹备查——想核对某个子任务的原始产出可以随时翻。）"
            except OSError:
                pass  # 落盘失败只是少了备查件，绝不连累主流程
    _resume_frag = f"，其中 {len(_resume)} 个沿用了刚才的中间稿没重跑" if _resume else ""
    # —— 汇总交付：指定了 deliver_as 就由编排层**确定性**把中间稿汇总转成成品文件（走 make_document 同一条下载管道），
    #    成品必然产出、不再依赖主代理事后记得收口；生成失败也绝不丢中间稿（退回全文 + 如实说明）。——
    if deliver_as:
        # 成品用的章节结构：章节名就是子任务名本身（绝不把内部口径「子任务：」写进交付物）；
        # 子代理若自带了一级大标题则剥掉（章节头由这里统一给，避免「标题套标题」）。
        def _strip_h1(md):
            ls = (md or "").lstrip().splitlines()
            if ls and re.match(r"^#\s+\S", ls[0]):
                return "\n".join(ls[1:]).lstrip("\n")
            return md

        sections = []
        for i, (title, _p) in enumerate(norm):
            text, err = results.get(i, (None, "没跑"))
            if text:
                sections.append(f"## {title}\n\n{_strip_h1(text)}")
            else:
                sections.append(f"## {title}\n\n（这个子任务没完成：{err}）")
        # 溯源进成品：各子任务读过的资料汇成「资料来源」小节附在成品末尾（报告类交付物有据可查）。
        _src_lines = []
        for i, (title, _p) in enumerate(norm):
            for s in (_sources.get(i) or []):
                _src_lines.append(f"- {s}（{title}）")
        if _src_lines:
            sections.append("## 资料来源\n\n" + "\n".join(_src_lines[:20]))
        merged = "\n\n".join(sections)
        if not deliver_title:  # 没给标题：用各子任务名拼一个（以前取正文第一个小标题＝第一个子任务名，三件事的成品叫《口语说法》）
            _names = [t for t, _p in norm][:3]
            deliver_title = ("、".join(_names) + (f"等 {len(norm)} 项" if len(norm) > 3 else ""))[:60] if len(norm) > 1 else ""
        if deliver_title:
            merged = f"# {deliver_title}\n\n" + merged
        mk = {"format": deliver_as, "content": merged}
        if deliver_title:
            mk["title"] = deliver_title
        doc = _tools.tool_make_document(mk)  # 收口定格式（doctools 族·经 tools 再导出面运行期读）
        if isinstance(doc, dict):  # 成品已产出（side.file 下载卡随之发出）
            summary = (f"{len(norm)} 个子任务{_done}（{ok_ct} 个成功{_resume_frag}"
                       + (f"、{len(norm) - ok_ct} 个未完成" if ok_ct < len(norm) else "")
                       + f"），中间稿已直接汇总生成 {deliver_as} 成品并发出下载卡片。{_auto_note}")
            doc["text"] = summary + "\n" + str(doc.get("text") or "") + _merged_note + _drafts_note + _scrub_note
            return doc
        # 生成失败：绝不丢内容——退回完整中间稿 + 如实说明，主代理可改用其它方式交付
        return (f"{len(norm)} 个子任务{_done}（{ok_ct} 个成功{_resume_frag}），但汇总生成 {deliver_as} 成品时没成功：{doc}\n\n"
                "以下是为用户产出的完整中间稿（markdown），内容都在、一份不丢：\n\n" + "\n\n".join(parts) + _merged_note + _drafts_note + _scrub_note)
    head = f"{len(norm)} 个子任务{_done}（{ok_ct} 个成功{_resume_frag}" + (f"、{len(norm) - ok_ct} 个未完成" if ok_ct < len(norm) else "") + "）。以下是各子任务产出的中间稿（markdown），请据它们收口整理成用户要的成品：\n\n"
    return head + "\n\n".join(parts) + _merged_note + _drafts_note + _scrub_note
