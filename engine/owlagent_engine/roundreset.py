# -*- coding: utf-8 -*-
"""常驻工作进程·逐轮状态集中重置族（T114·2026-09-05）。

背景：首响加速阶段 3 之后，网页对话不再是「一轮一个新 Python 进程」——同一个 chat-serve 常驻进程按用户复用，
一轮接一轮地服务。凡是模块级可变全局，只要没人清，就会**从上一轮串到下一轮**：
上一轮的中途补充偏移、编程计划、连败熔断账、探查节奏账、LOGO、批量图角色池……
轻则「明明没搜过却说搜过了」，重则「在错误的目录里跑命令」「拿上一轮的证据把这一轮的验证步标 done」。

**判据只有一条**（不是「清得越多越好」）：
    一次性 `cli chat` 进程在这一轮开始时，这个全局是什么值，reset_round_state() 就把它设成什么值。
清多了会砸掉常驻进程存在的意义（连接池、已加载模块、跨轮协商缓存）；清少了就是跨轮串味。

★ 为什么本族单独成文件而不堆进 tools.py：tools.py 是热点文件、有封顶棘轮门禁，
  本族是一撮自洽的重置动作，正合「按功能域拆族」的既定做法。tools.py 只留一个同名薄壳再导出，
  **调用方一个字不用改**（cli_chat 照旧调 tools.reset_round_state()）。

★ 铁规矩·跨模块别名只能就地清、绝不重新赋值：
  tools.py 用 `from .progressops import (_FAIL_STREAK, _PROGRESS_INJECTED, _README_INJECTED,
  _PROGRESS_STEERS, _SYMBOL_MISS, …)` 把这几个对象**引用**搬了过去（`tools.X is progressops.X` 为真）；
  tools 那边读写的是 tools 命名空间、progressops 那边读写的是自己的命名空间。
  一旦写成 `progressops._FAIL_STREAK = {}`，两个命名空间当场脱钩、闸从此形同虚设（比不重置更糟）。
  所以容器一律 `.clear()` / `["k"] = v`，只有标量才用属性赋值。
"""


def _grp(fn):
    """逐组容错：任一组重置失败绝不连累其余组、更绝不打断本轮（宁可漏清也不可把对话打断）。

    2026-10-18 审查：原来 except 里是纯 pass——**一行日志都没有**，某组前半段抛错、后半段十几项全不清，
    跨轮串味却查不到任何线索。这里只补一行 stderr（组名＋异常类型），行为一个字不改。"""
    try:
        fn()
    except Exception as e:  # noqa: BLE001
        try:
            import sys as _sys

            _sys.stderr.write("[roundreset] 组 %s 重置失败（其余组照常）：%s: %s\n" % (getattr(fn, "__name__", "?"), type(e).__name__, e))
        except Exception:  # noqa: BLE001 连日志都写不出去时也只能认——绝不让重置把对话打断
            pass


def reset_round_state() -> None:
    """常驻工作进程逐轮状态集中重置（一处真源）。新增任何模块级可变全局，一律来这里登记。

    【本函数负责清的】
      中途补充：  tools._JOB_ID / _STEER_OFFSET（cli_chat 每轮还会再 set 一次·幂等冗余但集中真源在此）
      编程计划：  _CODING_PLAN / _PLAN_LOADED / _PLAN_KIND / _PLAN_SET_AT
                  _LAST_RAN_CMD / _LAST_OUTPUT_CHECK / _LAST_BROWSER_VERIFY（「验证证据」时间戳——
                  不清则第二轮能拿第一轮跑过的命令冒充证据把「跑验证」标 done，那道闸就被绕过了）
                  _FILES_CHANGED_TURN / _MEDIA_MADE_TURN
      节奏护栏：  _READ_SERVED / _SEARCH_SERVED（孪生·只清一个＝「明明没搜过却说搜过了」）/ _BROWSE_COUNT /
                  _EXPLORE_STREAK / _EXPLORE_DRY / _EXPLORE_BLOCKED / _EXPLORE_YIELD（★复位值是 True）/ _EXPLORE_HINTS
      资源许可：  tooling/policy._permit（P0-SEC-01：上一用户的授予根/过期时间绝不带进下一轮；随后按本轮负载重装）/
                  docimages._MEDIA_ACCESS（P0-SEC-04：媒体允许段也逐轮重置，缓存命中前再按本轮复核）
      文件族：    _USER_FORMAT_HINT / _DELIVERY_PREF（T127 本轮交付偏好·跨用户串档隐患，必清）/
                  _FOLDER_READ_CURSOR（内存高水位·不清则新任务从中间开始读＝丢产出）/ _HARVEST_EMPTY_STREAK /
                  _HARVEST_ACTIVE（T126 活动采集仓·跨对话串仓隐患，必清）/
                  wordcount 的 _WORD_TARGET/_PAGE_TARGET/_DOC_GAP（T125 字数·页数目标与差额账——不清则上一轮的
                  「还差 3000 字」会把这一轮的短问答拖进续写循环）/
                  _FILE_STATE / _LAST_CWD（进程级那份必须清——常驻进程按用户复用，不清就把 A 对话的项目目录
                  带进 B 对话的命令里）/ _UPLOADED_PDFS / _UPLOADED_FILES
      来源累加：  _PENDING_SOURCES（不清则这一轮的回答挂上一轮的依据来源＝谎报来源）
      本轮图角色：imageroles._UPLOADED_IMAGE_ROLES（T123·上一轮的「哪张是 LOGO」绝不带进这一轮）/
                  fileread._GEN_TMP（2026-09-19·读回生成图写进系统临时目录的文件：上一轮的删掉、表清空）
      检索票：    kbsearch._KB_GRANT（2026-09-21·干活中途查知识库的票——上一轮的票绝不带进这一轮；cli_chat 随后按本轮负载重设，
                  没票就没有那两件工具。不清＝上一轮的账号能借票查到这一轮账号本不该看的库）
      流程库：    rpatools._RPA_SCOPE（2026-09-23·对话里的 RPA 工具按工作区读写流程库——上一轮的工作区绝不带进这一轮；
                  cli_chat 随后按本轮负载重设。不清＝常驻进程把 A 账号的流程库带进 B 账号的对话）
      编辑提示：  fileread._EDIT_HINT_SHOWN（2026-09-23·「可以用 edit_file 按行号 / 按符号改」每轮只提一次——新一轮再提一次）
      只列名字的技能：prompt._ON_DEMAND_SKILLS（2026-09-23·MEM-01 本轮只列了名字的技能全文——上一轮的绝不带进这一轮；
                  cli_chat 随后按本轮负载重设。不清＝A 账号的技能全文被 B 账号的对话取到）
      批量出图：  brandstyle 本批已出张数 / 上次出图失败原因；kpleads 会话台账与本轮计数
      进展族：    progressops._FAIL_STREAK / _PROGRESS_INJECTED / _README_INJECTED / _PROGRESS_STEERS /
                  _SYMBOL_MISS / _PROGRESS_FLUSH_AT（**只能就地清**，见模块 docstring 的别名铁规矩）
      压缩转存：  agentcompress._SPILL_COUNT / _LAST_SPILL / _ARCHIVED_ROUNDS（转存路径 T113 起每次现算，无缓存可清）
      回合边界：  agentturn._TURN（T111 换家交棒的工作记录/正文台账。run_agent 每个 provider 开头已 reset()，
                  这里是跨轮兜底——上一轮的工具步骤绝不能被这一轮的换家交棒当成「本轮已完成的活」交给下一家）
      品牌 LOGO： ppt_assets.set_logo(None) + activate_brand(False) + brandstyle.mark_logo_pushed(False)
                  （轮 1 传了 LOGO、轮 2 没传 → 不清就会把上一轮的 LOGO 贴到这一轮的图上）
      在场档：    tools._ATTENDED（★T109「无人在场更严」·复位值 True＝交互会话）/ _UNATTENDED（复位 False）
                  ——上一轮是定时任务、这一轮是网页对话，不清就把「无人从严」串给了真人（反过来更险：
                  上一轮网页对话把 True 串给下一轮定时任务，新防线当场失灵）

    【白名单·刻意不清（清了才是弱化能力）】
      agent._IMG_REJECT_MEMO —— 同一模型「识图拒收」的协商结论，跨轮复用才对；清了每轮都要重新试错一遍。
      HTTP 连接池 / 模型客户端缓存 / 已加载模块 —— 常驻进程存在的意义本身，清了就退回一次性进程的冷启动。
      fileread 落盘断点书签 state/folder_read.json —— 设计成跨轮的（带自己的 TTL），不归本函数管。
      tools._LAST_CWD_BY_ROOT —— 「上次跑命令的目录」按**本对话工作区（受管根）**记的那本账：清了就等于把
        「项目目录一次定、后续命令免传」这条便利砍掉（弱化）。它以受管根为键，天然不跨对话串，留着才对。
    """
    from . import tools as _t

    def _steer():
        _t._JOB_ID = ""
        _t._STEER_OFFSET = 0

    def _plan():
        _t._CODING_PLAN.clear()
        _t._PLAN_LOADED = False
        _t._PLAN_KIND = "coding"
        _t._PLAN_SET_AT = 0.0
        _t._LAST_RAN_CMD = None
        _t._LAST_OUTPUT_CHECK.update(at=0.0, reads=[], checked=[])
        _t._LAST_BROWSER_VERIFY["url"] = ""
        _t._LAST_BROWSER_VERIFY["at"] = 0.0
        _t._FILES_CHANGED_TURN.clear()
        _t._MEDIA_MADE_TURN.clear()

    def _pace():
        _t._READ_SERVED.clear()
        _t._SEARCH_SERVED.clear()
        _t._BROWSE_COUNT["n"] = 0
        _t._EXPLORE_STREAK["n"] = 0
        _t._EXPLORE_DRY["n"] = 0
        _t._EXPLORE_BLOCKED["n"] = 0
        _t._EXPLORE_YIELD["v"] = True  # ★复位值是 True（本次探查默认「有收获」，零收获出口才置 False）
        _t._EXPLORE_HINTS.clear()

    def _files():
        from .capability_permit import clear_capability_permit

        clear_capability_permit()  # 上一用户的文件/网络/进程授予根绝不带进下一轮
        from .net import clear_model_outbound_policy
        clear_model_outbound_policy()
        _t._FOLDER_READ_CURSOR.clear()
        _t._HARVEST_EMPTY_STREAK.clear()
        # T126 活动采集任务：常驻进程绝不把 A 对话的采集仓带进 B 对话（就地改键·绝不重新赋值，见 tools 处注释）
        _t._HARVEST_ACTIVE.update({"task": "", "auto_since_manual": 0, "lines": 0, "chars": 0, "note": ""})
        _t._FILE_STATE.clear()
        _t._LAST_CWD = ""
        _t._UPLOADED_PDFS.clear()
        _t._UPLOADED_FILES.clear()
        _t._USER_FORMAT_HINT = None
        _t._USER_FORMAT_HINT_NOTE = {"quote": "", "corrected_from": set()}
        _t._DELIVERY_PREF = None      # T127 本轮交付偏好（不清＝常驻进程把 A 用户的「默认存桌面」漏给 B 用户）
        from . import wordcount as _wc  # T125 字数/页数目标 + 差额账（模块自有全局·经自家 setter 清，无别名之虞）

        _wc.set_word_target(0)
        _wc.set_page_target(0)
        _wc.clear_doc_gap()           # 不清＝上一轮「还差 3000 字」会把这一轮的短问答拖进续写循环
        _t._PENDING_SOURCES.clear()
        # 检索票**不在回合边界清**（2026-10-23 真机：长任务第二、三轮里查知识库全被 403 挡住）——
        #   票是按「用户这一条请求」发的，一次请求会分成好几轮工具往返；回合边界一清，后面的轮次就只剩空票。
        #   cli_chat 每个请求开头都会无条件 set_kb_grant(req.get("kb_grant"))：新请求没票自然变空，绝不会把上一请求的票带进来。
        from . import digest as _dgs  # 2026-09-27 备用模型接手的说明：上一轮的绝不带进这一轮的回执

        _dgs._FALLBACK_NOTE["note"] = ""
        from . import checkuptool as _ck  # 2026-09-27 系统体检的票：上一轮（管理员）的绝不带进这一轮（cli_chat 随后按本轮负载重设）

        _ck.set_checkup_grant(None)
        from . import webtools as _wt  # 2026-09-27 本轮同一网址撞上抓取台账的次数（新一轮头一次撞上照样给存下的正文）

        _wt._FETCH_REPEATS.clear()
        _wt._NO_HIT_STREAK["n"] = 0  # 2026-09-28 本轮连着几次「连上了、没对上」：新一轮从零数
        from . import memevents as _me  # 2026-09-28 这一轮 remember 过的：新一轮再记同一句是正常更新，不说「刚记过」

        _me._ROUND_REMEMBERED.clear()
        from . import rpatools as _rpa  # 2026-09-23 RPA 流程库的工作区：上一轮的绝不带进这一轮（cli_chat 随后按本轮负载重设）

        _rpa.set_rpa_workspace("")
        from . import prompt as _pr  # 2026-09-23 MEM-01 只列了名字的技能全文：上一轮的绝不带进这一轮（cli_chat 随后按本轮负载重设）

        _pr.set_on_demand_skills(None)
        _pr.set_on_demand_memory(None)  # 2026-09-25 自检 F-09 这一轮先没展开的敏感记忆：上一轮（可能是别的账号）的绝不带进这一轮
        _pr.set_meta_turn(None)  # 2026-09-26 自检 F-09④「这一轮在检查系统本身」标记：上一轮的绝不带进这一轮（cli_chat 随后按本轮消息重设）
        from . import agentusage as _au  # 2026-09-25 自检 F-22 工具耗时账：上一轮没来得及随记账带走的，绝不算进这一轮

        _au.drain_tools()
        from . import mediatools as _mt  # 2026-09-25 自检 F-21「本轮是方案卡自动补齐」标记：上一轮的绝不带进这一轮（cli_chat 随后按本轮消息重设）

        _mt.set_auto_plan_turn([])
        _mt._KEY_CHECK_CACHE.update(at=0.0, grant="", rows=None)  # 2026-09-27 本机自检 F-03 现取的巡检结论：上一轮（可能是别的账号）的绝不带进这一轮

    def _progress():
        from . import progressops as _p

        _p._FAIL_STREAK.clear()          # ↓ 五个都是与 tools 共用同一对象的别名：只能就地清，绝不重新赋值
        _p._PROGRESS_STEERS.clear()
        _p._SYMBOL_MISS.clear()
        _p._PROGRESS_INJECTED["done"] = False
        _p._README_INJECTED["done"] = False
        _p._PROGRESS_FLUSH_AT["t"] = 0.0

    def _compress():
        from . import agentcompress as _ac

        _ac._SPILL_COUNT = 0
        _ac._LAST_SPILL = ""
        _ac._ARCHIVED_ROUNDS = 0

    def _turn():
        from . import agentturn as _at
        from .execution_state import clear_run

        clear_run()  # 上一轮代际立即失效；迟到响应/usage 不得污染新一轮
        _at.reset()  # T111 回合边界与工作记录（模块自有全局，无别名之虞）
        _at._ZH["on"] = False  # 英文过渡话闸的「这轮用户说中文」：run_agent 开头每轮重认，跨轮不带（就地改键）

    def _images():
        from . import fileread as _fr
        from . import imageroles as _ir

        _ir._UPLOADED_IMAGE_ROLES = []  # 本轮上传图角色池（T123）：模块自有全局，无别名之虞
        _fr.drop_generated_tmp()  # 读回生成图用的临时文件（2026-09-19）：上一轮写的删掉、表清空
        _fr._EDIT_HINT_SHOWN.update({"lines": False, "symbol": False})  # 「可用 edit_file 改」提示每轮提一次（就地改键）

    def _batch():
        from . import brandstyle as _bs
        from . import kpleads as _kp

        _bs.set_batch_made(0)
        _bs.set_last_image_error("")
        _kp.kp_reset_session()

    def _logo():
        from . import brandstyle as _bs
        from . import animation3d as _a3d
        from . import ppt_assets as _pa

        _pa.set_logo(None)
        _pa.activate_brand(False)
        _bs.mark_logo_pushed(False)
        _t.set_video_format(None)
        _a3d.set_context(None)

    def _attend():
        # ★T109：在场档 / 无人值守档本轮起随 payload 逐轮变化，故必须登记进本族。
        #   按本模块判据复位：一次性 cli chat 新进程起手就是 _ATTENDED=True（交互会话）、_UNATTENDED=False。
        #   cli_chat 每轮还会按 payload 无条件重设一次（双保险·与 confirmed_shell 同款）。
        #   两个都是标量，属性赋值即可（容器才必须就地 clear）。
        _t._ATTENDED = True
        _t._UNATTENDED = False

    def _screenaudit():
        # security-19：最近读屏文本（喂 cplan 审计）——上一轮屏上的字不该去审计这一轮的动作。
        from . import operate as _op

        _op._LAST_SCREEN_TEXT[0] = ""

    def _docfmt():
        # 文档格式 / 品牌出稿令牌（2026-10-17）：标题色、字号、页眉 LOGO、页边距等一旦装配就留在模块全局上，
        # 下一轮若没重设（这一轮不生成文档），上一轮的版式会串进这一轮。复位＝出厂默认（与一次性进程起手一致）。
        from . import docformat as _df
        from . import docgen as _dg

        _df.reset_doc_format()
        _dg._reset_doc_brand()

    def _docimages():
        # 生成图别名（2026-10-18 审查发现）：docimages._GENERATED 每张存**整字节**，全仓只有测试调 reset_generated()，
        # 生产路径一次都不清——常驻进程里一批海报就是几十~几百 MB 不释放；更糟的是上一轮的别名这一轮仍有效，
        # 模型写「![](生成图1)」会取到上一轮、甚至上一个对话的那张图。清别名表，序号表保留（_GEN_SEQ 只影响命名，不清免撞号）。
        from . import docimages as _di

        _di.reset_media_access()  # 媒体允许段也是每轮身份状态，绝不留到下一请求
        _di.reset_generated()
        # 取图缓存也一并清：_resolve_asset 先查 _CACHE 再查 _GENERATED，只清后者的话上一轮已解析过的
        # 「生成图1」仍能从缓存里取回旧图（缓存本来每份文档开头会清，这里在轮边界再清一次，双保险）。
        _di.reset_ledger()

    def _deckgen():
        # PPT 版式统计（2026-10-22）：上一轮用的是哪几种版式，不能带到这一轮（否则回执与自检会看错）。
        from . import deckgen as _dgen

        _dgen._LAST_LAYOUTS = []

    for grp in (_steer, _plan, _pace, _files, _progress, _compress, _turn, _images, _batch, _logo, _attend, _screenaudit, _docfmt, _docimages, _deckgen):
        _grp(grp)
