"""进展档案与节奏护栏族（2026-08-24 从 tools.py 等价拆出·第十九族）：
同工具连败熔断（_FAIL_STREAK/_tool_failed_receipt——84 次浏览器空调用烧成死循环的真机病根）、
探查零收获记账（_explore_no_yield/_note_explore_hint）、读/搜节奏护栏（_browse_tick——超阈值点名「直接动手改」）、
进展档案「项目进展.md」（_note_steer/_progress_flush/_progress_brief/_project_readme_brief/_progress_restore_steers——
用户叮嘱落盘防上下文压缩后遗忘、新进程从档案读回收紧闸 _steer_tight/_steer_echo）、只读复读指纹（_read_served_key）。

跨族共享的可变全局与共享函数全留 tools.py 一处（测试重置/桩替钉 tools.X——_progress_flush/_steer_tight 等族内调用也经 _t.），
族内经 `_tools.`（from . import tools as _tools）运行期读写；tools.py 末尾原样再导出本族全部对外名字（tools.XXX 访问面不变）。
"""
import re

from . import fsafety  # 进展档案/项目根一律锚定受管根（与 tools.py 同一安全闸）
from . import tools as _tools  # 运行期读 tools 的可变全局/共享函数（别名 _tools：族内 _progress_flush 有局部 import time as _t/_t0/_t9·绝不打架）

# ★ 同工具连败熔断（用户 2026-08-18 真机：客户分析任务「操控浏览器」拿不存在的 file:/// 地址反复 open、
#   后端 502 ERR_FILE_NOT_FOUND、模型看不懂就再试——84 次浏览器调用烧成整轮死循环、被用户手动按停。
#   动手闸只管「光探查不动手」且要挂编程计划才生效，管不住这种「同一动作反复失败还反复重试」）：
#   同一工具**连续硬失败**（side.error / 引擎硬失败话术 / 命令退出码非 0）≥_FAIL_STREAK_LIMIT 次 → 对这个
#   工具熔断：接下来 _FAIL_STREAK_BLOCK_N 次直接回「换路子」的如实指引，之后放一次试探（试成即解除、
#   试败重新整段熔断）；该工具一旦成功立刻清零解除。只按「同工具」记——别的工具成功不清它的账（真机死循环里
#   模型穿插跑成功的脚本、浏览器连败却一直没断，正是要治这个）。常驻工作进程按轮由 tools.reset_round_state()
#   集中清（一次性进程则天然一清）；
#   RPA 确定性回放豁免（回放有自己的失败记账，不该被熔断拦腰打断）。
_FAIL_STREAK = {}  # name -> {"n": 连败次数, "blocked": 已熔断拦截次数}
_FAIL_STREAK_LIMIT = 8
_FAIL_STREAK_BLOCK_N = 3


def _tool_failed_receipt(out, side):
    """判定一次工具回执算不算「硬失败回执」（连败熔断记账用）。只认**确定的失败**，宁可漏判不可误判：
    side.error 为真；或以引擎统一的硬失败话术开头；或 run_command 的退出码非 0（命令本身失败）。
    「没点成/没打进/没选中」这类**换参数再试的软指引不算**——那本身就是在引导换法，计入会误伤正常试错。"""
    if isinstance(side, dict) and side.get("error"):
        return True
    if isinstance(side, dict) and side.get("ran"):  # 跑流程的回执：里面的退出码说的是其中一步，前面几步做好的文件照样要交出去
        return False
    s = (out or "").lstrip()
    if s.startswith(("工具执行出错：", "操控浏览器失败", "采集仓操作失败", "命令没能启动：", "命令跑了超过")):
        return True
    m = re.search(r"（工作目录 .{0,300}?，退出码 (\d+)）", s[:600])
    return bool(m and m.group(1) != "0")


def _note_explore_hint(arguments):
    """把探查路径记为项目根线索（排除受管工作区/应用数据目录——防把 coding_plan.json 所在工作区误当项目根）。"""
    try:
        p = (arguments.get("path") or arguments.get("dir") or arguments.get("folder") or arguments.get("base") or "").strip()
        if not p:
            return
        import os as _os

        try:
            full = str(fsafety.resolve_for_read(p))
        except Exception:  # noqa: BLE001
            return
        if _os.path.isfile(full):
            full = _os.path.dirname(full)
        if not _os.path.isdir(full):
            return
        norm = _os.path.normpath(full)
        low = _os.path.normcase(norm)
        try:
            mr = _os.path.normcase(_os.path.normpath(str(fsafety.managed_root())))
            if low.startswith(mr):
                return
        except Exception:  # noqa: BLE001
            pass
        ad = (_os.environ.get("OWLAGENT_APP_DATA") or "").strip()
        if ad and low.startswith(_os.path.normcase(_os.path.normpath(ad))):
            return
        if norm not in _tools._EXPLORE_HINTS:
            _tools._EXPLORE_HINTS.append(norm)
            del _tools._EXPLORE_HINTS[:-24]  # 只留最近 24 条线索
    except Exception:  # noqa: BLE001
        pass


def _explore_no_yield():
    """探查工具的「零收获」出口（复读短路/复搜短路/复列短路/符号猜错/文件不存在）调用：
    标记本次探查没带来新信息——有效性闸据此判「目的已达成，再做是无效动作」。"""
    _tools._EXPLORE_YIELD["v"] = False


# ★ 二十五轮·项目进展档案（用户 2026-08-02「是否有必要在项目根目录下把整个项目的信息以及进展都保存一下，
#   每次编程先看根目录的进度信息防止老是遗忘重复无效工作？」——极对症：AI 的记性是易失的（上下文压缩/新进程即忘），
#   落盘才不忘）：项目根目录维护「项目进展.md」——计划进展/素材清单/未接线素材/最近改动/用户叮嘱。
#   写：挂计划、步骤变状态、改文件、收到用户中途叮嘱时自动增量更新；读：编程开场第一次工具回执自动注入摘要。
_PROGRESS_INJECTED = {"done": False}
_README_INJECTED = {"done": False}  # 项目说明.md 每进程只注入一次（首个工具回执附上），注入过不再重复占上下文
_PROGRESS_STEERS = []  # 任务期间收到的用户中途叮嘱——落盘进档案，上下文压缩也丢不了
_PROGRESS_FLUSH_AT = {"t": 0.0}  # 探查顺带同步的节流钟（强制同步不计流）


def _progress_path():
    import os as _os

    if _os.environ.get("OWLAGENT_SUBAGENT") == "1":
        return None  # 子代理不读不写主对话的进展档案（2026-09-26 自检：读进来就在产出里问「要继续第 7 步吗」）
    if _tools._PLAN_KIND != "coding":
        # 办公 / 调研类任务（2026-09-23 自检 B3）：进展档案是机器记的账——收进受管根的系统记录夹，
        #   不写进用户正在整理的资料夹、也不和对话里的成品摆在一起；叮嘱照样落盘、照样跨进程读回、开场照样注入。
        try:
            return _os.path.join(str(fsafety.managed_root()), fsafety.SYSTEM_RECORD_DIR, "项目进展.md")
        except Exception:  # noqa: BLE001
            return None
    return _legacy_progress_path()


def _legacy_progress_path():
    """项目根里的「项目进展.md」：编程任务照旧写在这（人和 AI 都看）；办公任务 2026-09-23 前也写在这——读的时候照认。"""
    import os as _os0

    if _os0.environ.get("OWLAGENT_SUBAGENT") == "1":
        return None  # 子代理同上：主对话的进展档案一概不碰
    root = _tools._project_root()
    if not root:
        return None
    import os as _os

    return _os.path.join(root, "项目进展.md")


def _note_steer(text):
    """收到用户中途补充 → 记进「用户叮嘱」并落盘进展档案（用户 2026-08-02「我明明发了停止一切查找…为什么没有停止？
    这些信息放到哪里了？系统是否忘记了」——叮嘱落盘，新进程/上下文压缩都丢不了，开场注入时第一眼就是它）。"""
    t = (text or "").strip()[:300]
    if t and t not in _PROGRESS_STEERS:
        _PROGRESS_STEERS.append(t)
        _tools._progress_flush()


def _progress_flush(force=True):
    """把当前进展全量重写进项目根「项目进展.md」（小文件、增量覆盖；没挂计划/项目根未知 → 不写）。
    这份档案 AI 与用户双方看：AI 开场先看它（别重复探查），用户可随时打开核对进展。
    force=False 用于探查途中的顺带同步（10 秒节流，防每步都整树扫描）。"""
    try:
        if not _tools._CODING_PLAN:
            return
        if not force:
            import time as _t0

            _now = _t0.time()
            if _now - _PROGRESS_FLUSH_AT["t"] < 10:
                return
            _PROGRESS_FLUSH_AT["t"] = _now
        p = _progress_path()
        if not p:
            return
        import time as _t

        mark = {"done": "✅", "doing": "🔧", "failed": "❌", "skip": "⏭️"}
        import os as _os9

        _os9.makedirs(_os9.path.dirname(p), exist_ok=True)
        lines = [
            "# 项目进展（OwlAgent 自动维护）", "",
            "> AI 每次%s先看这份档案再动手：已盘过的点、已改过的文件、用户的叮嘱都在里面——别重复探查、别遗忘。"
            % ("编程" if _tools._PLAN_KIND == "coding" else "接着做"), "",
            "## 计划进展（更新于 %s）" % _t.strftime("%m-%d %H:%M"),
        ]
        for i, s in enumerate(_tools._CODING_PLAN):
            seg = "%s %d. %s" % (mark.get(s["status"], "⬜"), i + 1, s.get("text") or "")
            if s.get("note"):
                seg += " —— " + s["note"]
            lines.append(seg)
        mf = _tools._assets_manifest()
        if mf:
            lines += ["", "## 素材清单", mf.strip("（）")]
        try:
            orphans = _tools._unreferenced_project_assets(_tools._project_root(), fresh_only=False)
        except Exception:  # noqa: BLE001
            orphans = []
        if orphans:
            lines += ["", "## 还没接线的素材（要么接进代码、要么向用户说明）", "、".join("assets/" + f for f in orphans[:12])]
        if _tools._FILES_CHANGED_TURN:
            lines += ["", "## 最近改动"]
            for f in _tools._FILES_CHANGED_TURN[-10:]:
                lines.append("- %s（%s）" % (f.get("path"), f.get("op")))
        if _PROGRESS_STEERS:
            lines += ["", "## 用户叮嘱（必须照做，忘了就回看这里）"]
            for t in _PROGRESS_STEERS[-6:]:
                lines.append("- " + t)
        with open(p, "w", encoding="utf-8", newline="") as fh:
            fh.write(chr(10).join(lines) + chr(10))
        import time as _t9

        _PROGRESS_FLUSH_AT["t"] = _t9.time()
    except Exception:  # noqa: BLE001 档案写失败绝不连累主流程
        pass


def _progress_brief(just_set=False):
    """项目进展档案摘要（编程开场自动注入模型上下文：先看档案再动手）；没有档案 → ""。
    just_set＝这次回执就是 coding_plan 自己（刚设 / 刚改计划）：档案里若只有这份计划、没有素材 / 改动 / 叮嘱，
    就返回 None——不把模型刚写下的计划原样复述一遍（2026-09-24 自检 v2·N13）。"""
    try:
        p = _progress_path()
        if not p:
            return ""
        import os as _os

        if not _os.path.isfile(p) and _tools._PLAN_KIND != "coding":
            p = _legacy_progress_path() or p  # 办公任务的旧档案（2026-09-23 前写在项目根）照样读回叮嘱
        if not _os.path.isfile(p):
            return ""
        with open(p, "r", encoding="utf-8", errors="replace") as fh:
            txt = fh.read().strip()
        if not txt:
            return ""
        if just_set and not any(h in txt for h in ("## 素材清单", "## 还没接线的素材", "## 最近改动", "## 用户叮嘱")):
            return None
        _progress_restore_steers(txt)  # 二十六轮：新进程把档案里的用户叮嘱读回来（叮嘱跨进程持续生效）
        return ("【项目进展档案·先看这个再动手】\n%s\n（以上档案为准：已盘过的点/已改过的文件/用户叮嘱都在里面，"
                "别重复探查；进展有变它会自动更新。档案路径：%s）" % (txt[:2200], p))
    except Exception:  # noqa: BLE001
        return ""


# 项目说明（用户**亲手写给这个项目的长期约定**：背景/口径/禁忌/偏好——与机器维护的「项目进展.md」分工：
# 项目进展是 AI 记的账，项目说明是用户立的规矩）。放在对话工作区根目录「项目说明.md」，在就每轮开场注入。
def _project_readme_brief():
    """「项目说明.md」在 → 注入摘要（用户的项目级长期约定，跨轮不忘）；没有 → ""。
    查找两处：①对话工作区根（办公对话的项目）；②编程任务认定的项目根（代码项目——跨对话共享同一个项目文件夹时，
    任何对话在这项目里干活都看得到这份说明）。"""
    try:
        import os as _os

        cands = []
        root = (_os.environ.get("OWLAGENT_FS_ROOT") or "").strip()
        if root:
            cands.append(_os.path.join(root, "项目说明.md"))
        try:
            proot = _tools._project_root()
        except Exception:  # noqa: BLE001
            proot = ""
        if proot:
            p2 = _os.path.join(proot, "项目说明.md")
            if p2 not in cands:
                cands.append(p2)
        from .tooling import policy as _policy
        p = next((c for c in cands if _policy.project_note_allowed(c, _tools._ALLOW_FS_READ)), None)
        if not p:
            return ""
        # 只注入开头 4000 字。读取有界前缀，允许末尾切在 UTF-8 多字节字符之间。
        with open(p, "rb") as fh:
            raw = fh.read(16_384)
        try:
            import codecs
            txt = codecs.getincrementaldecoder("utf-8")().decode(raw, final=len(raw) < 16_384)
        except UnicodeDecodeError:
            txt = _tools._decode_text(raw)  # GBK 等老编码也读得出
        txt = (txt or "").strip()
        if not txt:
            return ""
        return ("【项目说明·用户给这个项目的长期约定，务必逐条遵守】\n%s\n（这是用户在项目里亲手写的规矩，"
                "长期有效、每轮都要照做；用户要改这些约定时，用 write_file/edit_file 更新「项目说明.md」（路径：%s）。）" % (txt[:4000], p))
    except Exception:  # noqa: BLE001 注入只是增强，绝不连累主流程
        return ""


def _progress_restore_steers(txt):
    """从进展档案正文把「用户叮嘱」一节的条目读回 _PROGRESS_STEERS（断点续做/新进程时叮嘱不丢）。"""
    try:
        sec = txt.split("## 用户叮嘱", 1)[1]
    except IndexError:
        return
    for line in sec.splitlines()[1:]:
        line = line.strip()
        if line.startswith("## "):
            break
        if line.startswith("- "):
            t = line[2:].strip()[:300]
            if t and t not in _PROGRESS_STEERS:
                _PROGRESS_STEERS.append(t)


# 二十六轮·叮嘱收紧闸的关键词（用户 2026-08-02「我明明发了停止一切查找…为什么没有停止」）：
#   用户叮嘱里带这些词 → 动手闸立刻按叮嘱收紧（零收获 1 次即拦、连探 3 次即拦）——叮嘱从「参考意见」变「硬命令」。
_STEER_TIGHT_KWS = ("停止", "别再", "不要再", "不许再", "直接改", "直接动手", "马上改", "立即改", "别查", "别搜")


def _steer_tight():
    """用户叮嘱里是否带「收紧」命令（停止查找/直接改 等）——是 → 动手闸立即按最严口径执行。"""
    return any(any(k in t for k in _STEER_TIGHT_KWS) for t in _PROGRESS_STEERS)


def _steer_echo():
    """被闸时附上的用户叮嘱原文（最近 2 条）——让模型没法装没看见。没有 → ""。"""
    if not _PROGRESS_STEERS:
        return ""
    return "用户叮嘱犹在：「" + "」「".join(_PROGRESS_STEERS[-2:]) + "」——照做。"
# ★ 二十四轮·符号连 miss 熔断（用户 2026-08-02 真机：read_file 连猜 selectShip/shoot 等符号名十几次全落空、
#   就是不带 symbol 读全文）：同文件连续猜错 ≥2 次，回执直接附该文件**真实符号清单**——照单选名，别再猜。
_SYMBOL_MISS = {}


def _browse_tick():
    """读/搜/列目录每次调用记一笔；返回节奏提醒（>40 次后每 40 次提醒一次），否则空串。软提醒、绝不硬拦。"""
    _tools._BROWSE_COUNT["n"] += 1
    n = _tools._BROWSE_COUNT["n"]
    if n >= 40 and n % 40 == 0:
        return f"（节奏提醒：本轮已经花了 {n} 次读/搜——位置信息肯定够了，请**直接动手改/写**，继续反复读搜只是在烧轮次、用户也在等。）"
    return ""


def _read_served_key(full, kind, seg):
    """构造只读读取指纹；mtime 取不到时记 -1（取不到就不当重复，宁可多读一次也绝不误挡正常读取）。"""
    import os
    try:
        mt = full.stat().st_mtime_ns
    except Exception:  # noqa: BLE001
        mt = -1
    try:
        from . import agentcompress as _ac

        epoch = _ac.COMPACT_EPOCH  # 上下文压缩裁掉过旧轮 → 之前的「刚读过」一概不算（内容已不在模型手里）
    except Exception:  # noqa: BLE001
        epoch = 0
    return (kind, os.path.normcase(os.path.normpath(str(full))), seg, mt, epoch)
