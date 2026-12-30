# -*- coding: utf-8 -*-
"""Y-05（2026-09-12 审查发现）：跨轮状态集中重置（roundreset）的登记完整性——此前只有注释里的口头约定
「新增模块级可变全局一律去 roundreset 登记」，没有任何自动检查；而这个功能本身就是从跨轮串味的真事故里长出来的。

本闸的做法（与超大文件门禁 HOTSPOT_CAPS 同型——基线即在本文件、每条带理由）：
  ① 扫全部引擎模块的模块级 `_X` 变量，只留「有运行期写入痕迹」的（容器方法/下标写/del/global 重赋值）——纯常量不搅进来；
  ② 已被覆盖的免登记：名字出现在 roundreset.py，或所在模块被 roundreset 触及（经模块自家 setter 清，如 kpleads/ppt_assets）；
  ③ 其余必须在下方 _KNOWN 基线里逐条写清「为什么它跨轮/按轮自清/不归这里管」——理由是给人看的，不是凑数；
  ④ 新冒出的未登记状态全局 → 当场红，并把「去哪登记 / 怎么进基线」写进报错。
  基线里引用了代码里已经不存在的名字 → 也红（基线不许藏尸）。
"""
import os
import re
import unittest
from pathlib import Path

ENGINE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "owlagent_engine")

# 不归 roundreset 管的既有状态全局——每条写清为什么（新增必须在这里登记理由，否则红）。
_KNOWN = {
    # —— 协商/结果缓存：跨轮复用才对（清了每轮都要重新试错/重新拉，是弱化能力）——
    "attachops._IMG_VISION_CACHE": "识图结果缓存：同一图片识过的结论跨轮复用（与白名单 _IMG_REJECT_MEMO 同族）",
    "kbsearch._LAST_QUERY": "知识库短追问的「上一句」缓存：按检索票（grant）记账、票每请求一换就不串；跨轮复用正是为了让「电话呢」这类追问查得准，清了是弱化能力",
    "mediatools._VOICE_LIST_CACHE": "音色清单缓存（TTL 自管）：每轮重拉是浪费",
    "mediatools._VOICE_FETCHING": "音色清单「正在拉」在飞标记：进程期在飞状态，跨轮共享才对（防并发重拉）",
    "net._FAKE_IP_STATE": "fake-IP 形态探测缓存（60s TTL）：探测一次管一分钟，跨轮复用才对",
    "webtools._SEARCH_BLOCKED_UNTIL": "搜索引擎被拦（验证码 / 限流）后的两分钟冷却（TTL 自管）：跨轮才对，冷却期里直接跳过不白等（2026-09-27 本机自检 F-01）",
    "celementenum._CHILD_API_READY": "UIA 子接口可用性探测（进程期一次性）",
    "cexec._SEND_API_READY": "SendInput 可用性探测（进程期一次性）",
    "cexec._INPUT_TYPES": "输入事件类型表（初始化期定型，之后只读）",
    "cscreen._DPI_READY": "DPI 感知设置（进程期一次性）",
    "cscreen._WINAPI_READY": "WinAPI 可用性探测（进程期一次性）",
    "cparse._CALL": "调用记账探测（进程期一次性）",
    "cinput._KEY_VK": "键位映射表（仅模块初始化期补 f1-f12，之后只读）",
    "desktop_mac_input._VK_TO_MAC": "键位映射表（仅模块初始化期补齐，之后只读）",
    "desktop_linux_input._VK_TO_KEYSYM": "键位映射表（仅模块初始化期补齐，之后只读）",
    "cscreen._WINDOWS_PROBLEM": "最近一次取窗口列表的失败原因：每次 list_windows 都会覆盖，只在紧跟着的那句回话里用",
    "celementenum._ENUM_PROBLEM": "最近一次认控件的失败原因：三个入口一进来就清空，同上",
    "chotkey._LAST": "最近一次装急停热键的结果：每次安装都会覆盖，提示文案据此如实说",
    # —— 进程期生命周期：与「第几轮」无关 ——
    "cli_chat._RELEASE_ATEXIT": "atexit 释放注册标记（进程期）",
    "cexec._LIVE_SINKS": "活体 sink 注册表（执行层生命周期，随进程收尾）",
    "procutil._JOB_HANDLE": "专用后台进程共用 Job Object 句柄（进程期，父死子随）",
    "procutil._INTERNAL_SECRETS": "启动时从进程环境里收走的内部令牌（进程期：每个引擎进程一把，换令牌后端会换进程）",
    "digest._DIGEST_PRUNED": "用量日志已修剪标记（进程期一次）",
    "fileread._DOC_TEXT_CACHE": "搜内容时抽出的文档文字（2026-09-27 本机自检 F-05）：跨轮复用才对——按路径+大小+修改时间认，文件改过自然对不上；总量封顶、最久没用的先丢；每次搜都先过读权限闸才取缓存",
    "fileread._DOC_TEXT_CACHE_CHARS": "上一条缓存的总字数计数（与它同生同灭）",
    "userpy._READY": "用户库目录已铺好的记号（进程期：小壳与 pyvenv.cfg 按目录铺一次即可，与第几轮无关）",
    "videotranscribe._ASR_SPAWN_FAILED_AT": "本地 ASR 起不来的熔断时刻（TTL 自管，跨轮才对）",
    # —— 急停：刻意粘住 ——
    "csafety._STOP": "急停状态带 round 字段分轮隔离，且用户急停就该粘住——绝不随轮自动清",
    # —— 序号/唯一性：清零即撞名（铁律 0 反向：清了才是弱化）——
    "docgen._DOC_MEDIA_N": "文档图片出场序号（docPr id 必须逐个不同，清零会让同进程两份文档撞 id）",
    "docgen._DOC_REL_N": "文档关系序号（同上）",
    "docimages._GEN_SEQ": "生成图序号（清零即撞名）",
    "docimages._SRC_SEQ": "源图序号（同上）",
    "mediaassets._ASSET_SEQ": "素材台账序号（同上）",
    # —— 按次构建/按轮由 setter 无条件覆盖（自清，无需 roundreset 管）——
    "docgen._ACTIVE_LOGO": "每份文档构建时 set_active 覆盖（无 LOGO 即置 None）",
    "pdfgen._ACTIVE_HEAD": "每份 PDF 构建时 set 覆盖",
    "pptxgen._ACTIVE_FONT": "每份 PPT 构建时 set 覆盖",
    "fsafety._SELF_MODIFY": "每轮由 cli_chat 按 payload 无条件重设",
    "memevents._ROUND_MEMORY": "每轮由 cli_chat 按请求无条件重设（remember 回执认「已有同样一条」用·2026-09-27 本机自检 F-11）",
    # —— 只读查找表 ——
    "pptxlayout._LAYOUT_ALIASES": "版式别名表（初始化后只读）",
    "docgen_xlsx._THOU_STYLE": "千分位样式表（按小数位键幂等重建，无轮语义）",
    "docextract._DOCX_TAGS": "docx 标签集（只读）",
    # —— 配置装载：面板写盘后重载，非轮状态 ——
    "tooloverrides._CFG": "工具覆盖配置（读盘装载；面板改了走写盘重载，不归轮重置）",
    # —— 2026-10-18 P2-3 收严后现形的一批（原先被「带注解的全局不扫」「模块在 roundreset 里就整模块豁免」两个洞漏掉）：
    #    逐条确认都是「跨轮缓存/一次性探测」，清了反而重复试错，故登记为不归 roundreset 管 ——
    "agentreceipts._NO_REASONING_URLS": "不支持推理参数的通道缓存：试过一次就知道，跨轮保留避免每轮白试；agent 再导出同一集合对象",
    "agentreceipts._REASONING_NOTIFIED": "推理不支持提示的去重集合：同一通道只提示一次，跨轮才对；agent 再导出同一集合对象",
    "agentretry._HTTPX_CLIENTS": "连接池缓存（按代理/超时键复用）：跨轮复用才对，清了每轮重连",
    "anthropic_chat._CACHE_SUSPECT_HOSTS": "「这个家缓存不可信」的协商缓存：跨轮记住才不再白等",
    "anthropic_chat._NO_CACHE_HOSTS": "「这个家不支持缓存」的协商缓存：与上一条同族，跨轮保留是刻意的",
    "pdfocr._FONT_CACHE": "找字体结果缓存：按字体名幂等，跨轮复用避免重复扫盘",
    "screencut._FF_MAJOR": "ffmpeg 大版本号探测：进程期一次即可，跨轮保留避免每条命令都跑 -version",
    "toolpaths._LACKS": "某份 ffmpeg 缺哪些编码器 / 滤镜：按文件和修改时间记，换了文件自动重探",
    # —— 钩子/统计 ——
    "agentretry._RETRY_EVENT_HOOK": "重试事件钩子（注册一次；测试桩换它是刻意的）",
    "agentretry._NO_DRAIN_HOSTS": "「终态之后不收尾的家」能力协商缓存（进程级·与 anthropic_chat._NO_CACHE_HOSTS 同款；跨轮保留是刻意的：记住了才不再每轮白等 _DRAIN_MAX_S）",
    "image._LAST_CALL": "生图限速的「上次调用」时刻——跨轮才算得出间隔（清了限速失灵）",
    "prompt._RULE_PACKS": "按需规则包登记表（导入期由 prompt 与 tools 各登记一次、之后只读；与第几轮无关）",
    "showcase._VARIANTS": "内置模板清单缓存：只来自随包 JSON、不含用户数据；每次返回深拷贝，调用方改不到缓存",
}


def _module_sources():
    """引擎全部模块源码：键＝相对 owlagent_engine 的点分模块名（含 rpa/runtime/tooling/gateway 等子包）。

    2026-10-18 审查 P2-3：原先只 os.listdir 顶层——四个子包永远不被检查，第 2 条的 _GENERATED 正是从这儿漏过去的。"""
    srcs = {}
    for root, dirs, files in os.walk(ENGINE):
        dirs[:] = [d for d in dirs if d != '__pycache__']
        for fn in files:
            if not fn.endswith('.py'):
                continue
            full = os.path.join(root, fn)
            rel = os.path.relpath(full, ENGINE)[:-3].replace(os.sep, '.')
            srcs[rel] = Path(full).read_text(encoding='utf-8')
    return srcs


def _writes(text):
    """先收集四类写入，避免每个候选都把全部源码扫四遍。"""
    # 方法与下标原本允许后缀命中。只消费第一个下划线，让 _GROUP_ITEM 同时覆盖 _ITEM。
    members = re.finditer(r'_(?=([A-Z][A-Z0-9_]*)(?:\.(?:clear|append|update|pop|extend|add)\(|\[[^\]]+\]\s*=))', text)
    names = {'_' + m.group(1) for m in members}
    names.update(re.findall(r'del\s+(_[A-Z][A-Z0-9_]*)\[', text))
    names.update(re.findall(r'global\s+(_[A-Z][A-Z0-9_]*)\b', text))
    return names


def _scan():
    """扫引擎：模块级 `_X = ...` / `_X: 类型 = ...`（容器与标量都算）→ 有运行期写入痕迹的 → roundreset 一点没沾的。"""
    srcs = _module_sources()
    rr = (Path(ENGINE) / 'roundreset.py').read_text(encoding='utf-8')
    mods_in_rr = set(re.findall(r'from \. import (\w+)', rr)) | set(re.findall(r'from \.(\w+) import', rr))
    allsrc = '\n'.join(srcs.values())

    cands = {}
    for mod, src in srcs.items():
        # 2026-10-18 P2-3：带类型注解的全局也要算（`_GENERATED: dict = {}` 原先前缀带冒号，被漏掉）
        for m in re.finditer(r'^(_[A-Z][A-Z0-9_]*)\s*(?::[^\n=]+)?=', src, re.M):
            cands.setdefault(m.group(1), mod)

    written = _writes(allsrc)
    uncovered = {}
    for name, mod in cands.items():
        if name not in written:
            continue
        if name in rr:
            continue
        if mod.split('.')[-1] in mods_in_rr:  # 所在模块被 roundreset 触及（经模块自家 setter 清）
            continue
        uncovered[f'{mod}.{name}'] = True
    return sorted(uncovered), set(srcs)


class TestRoundResetRegistry(unittest.TestCase):
    def test_write_kinds_and_overlapping_names(self):
        sample = (
            "_A.clear(); _B.append(0); _C.update({}); _D.pop(); _E.extend([]); _F.add(0)\n"
            "_GROUP_ITEM[0] = 1\ndel  _DEL[1]\nglobal\t_GLOB\n_AREA_ROW.clear()\n"
            "_READ[0]\n_SKIP.get(1)\n_N.append\nglobal _BADword\ndel _GONE\n"
        )
        self.assertEqual(_writes(sample), {
            '_A', '_B', '_C', '_D', '_E', '_F', '_GROUP_ITEM', '_ITEM', '_DEL', '_GLOB', '_AREA_ROW', '_ROW',
        })

    def test_no_unregistered_stateful_globals(self):
        uncovered, modules = _scan()
        known = set(_KNOWN)
        new_ones = [k for k in uncovered if k not in known]
        self.assertEqual(
            new_ones, [],
            "发现未登记的跨轮状态全局：%s——要么去 roundreset.reset_round_state 登记清理，"
            "要么在 test_roundreset_registry.py 的 _KNOWN 里写清它为什么跨轮/自清（理由是给人看的）" % new_ones,
        )

    def test_baseline_has_no_carcasses(self):
        _uncov, modules = _scan()
        stale = []
        for key in _KNOWN:
            mod, name = key.rsplit(".", 1)
            srcf = os.path.join(ENGINE, mod.replace(".", os.sep) + ".py")
            if not os.path.exists(srcf) or name not in Path(srcf).read_text(encoding="utf-8"):
                stale.append(key)
        self.assertEqual(stale, [], "基线里引用的名字在代码里已不存在（基线不许藏尸）：%s" % stale)


if __name__ == "__main__":
    unittest.main()
