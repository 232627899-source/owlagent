"""按轮选择模型要读的工具参数。这里只控制发送量，实际执行仍由 tools.run_tool 鉴权。"""
import json
import os
import re

from .prompt import _msg_text, _RULE_PACKS
from .routing_zh import routing_zh


# 提示命中只决定先展开哪些参数。没命中的工具仍可通过 load_tools 一次取回多份。
_BASE = {"clarify", "load_rules", "web_search", "web_fetch", "search_knowledge", "read_knowledge_entry"}
_ROUTES = (
    (r"文件|目录|文件夹|路径|附件|[.](?:txt|md|csv|docx?|xlsx?|pptx?|pdf)|files?|folder|directory", "list_dir read_folder read_file search_files send_file"),
    (r"代码|编程|程序|脚本|源码|项目|仓库|命令|测试|调试|开发|构建|重构|打包|bug|code|script|debug|repo|terminal|python|npm|git ", "list_dir read_file search_files write_file edit_file run_command coding_plan"),
    (r"写入|新建|保存|复制|移动|删除|改名|重命名|rename|save|delete|copy", "list_dir read_file write_file edit_file copy_file delete_file"),
    (r"文档|表格|报告|材料|公文|课件|简历|演示|幻灯|纪要|生成文件|word|excel|ppt|[.]doc|xlsx|pdf|document|spreadsheet|slides?", "make_document send_file read_file inspect_document edit_document"),
    (r"转换|转成|合并|拆分|分页|翻译|格式转|convert|merge|split|translate", "transform_document merge_documents split_document translate_pdf_keep_layout read_file send_file"),
    (r"网页|网站|浏览器|爬取|抓取|采集|browser|crawl|scrape", "browser harvest"),
    (r"图片|绘图|图像|海报|插画|画一|画个|照片|生图|配图|抠图|去背景|透明背景|image|photo|draw|poster", "make_image edit_image cutout_image cutout_batch send_file"),
    (r"音乐|歌曲|音频|配乐|BGM|[.]mp3|[.]wav|配音|朗读|语音|音效|转写|music|song|voice|speech|audio", "make_music make_speech probe_media trim_video fetch_media_task"),
    (r"三维|3D|[.]glb|轮轴|车轮|轮胎|底盘|搬运车|搬运机器人|叉车|牵引车|举升车|转向架|悬挂动画|AGV|AMR", "make_3d rig_vehicle showcase_animation"),
    (r"视频|短片|动画|剪辑|电影|video|movie|animation", "make_video parse_video_link trim_video probe_media fetch_media_task video_comments"),
    (r"记住|记忆|偏好|忘掉|忘记|以后|习惯|remember|forget|preference", "remember update_profile forget"),
    (r"知识库|知识条目|knowledge", "add_to_knowledge cancel_knowledge_task organize_folder_to_knowledge make_knowledge_base_doc"),
    (r"定时|日程|待办|提醒|schedule|todo|remind", "create_scheduled_task manage_todo"),
    (r"流程|自动化|rpa|workflow", "rpa_list_flows rpa_run_flow rpa_generate_flow rpa_analyze_failure rpa_run_status"),
    (r"电脑|桌面|窗口|屏幕|点击|鼠标|键盘|screen|desktop|click", "observe_screen list_windows list_elements operate_computer"),
    (r"并行|委派|分工|多模型|会诊|子代理|智能体|delegate|parallel|agents", "delegate_task consult_models"),
    (r"计划|方案|规划|plan", "propose_plans coding_plan"),
)
_ROUTES = tuple((re.compile(pattern, re.I), names.split()) for pattern, names in _ROUTES)


def _recent(messages):
    # 短追问带上上一条需求，不把整段历史或附件中的 base64 带进路由。
    texts = []
    for msg in reversed(messages):
        if not isinstance(msg, dict) or msg.get("role") != "user":
            continue
        text = _msg_text(msg)
        texts.append(text[:2000])
        if len(text.strip()) > 48 or len(texts) == 2:
            break
    return "\n".join(texts)


def _initial(catalog, messages, packs, files, skills):
    from . import tools
    text = routing_zh(_recent(messages))
    if files:
        text += "\n附件 " + " ".join(str(f.get("name") or "") for f in files[:3] if isinstance(f, dict))
    wanted = _BASE.copy()
    for pattern, names in _ROUTES:
        if pattern.search(text):
            wanted.update(names)
    for pack in packs:
        wanted.update(_RULE_PACKS.get(pack, {}).get("tools", ()))
    # 用户/技能点名的工具优先，外接 MCP 工具保留其真实描述以免模型无法发现其用途。
    wanted.update(re.findall(r"[a-zA-Z][a-zA-Z0-9_-]+", text + "\n" + (skills or "")))
    wanted.update(name for name in catalog if name not in tools.TOOLS)
    return wanted.intersection(catalog)


class ToolMenu:
    """请求私有，跨工具往返复用。旧模型和显式 full 模式保留完整工具列表。"""
    def __init__(self, catalog, *, adaptive, messages, packs, files, skills):
        from . import tools
        self.catalog = catalog
        self.adaptive = adaptive
        mode = os.environ.get("OWLAGENT_TOOL_MODE", "").strip().lower()
        self.names = set(catalog)
        self.discover = (adaptive and mode != "full" and len(catalog) > 8
                         and "load_tools" not in catalog and "load_tools" not in tools._DISABLED_TOOLS)
        if self.discover:
            self.names = _initial(catalog, messages, packs, files, skills)
            self.discover = len(self.names) < len(catalog)
        self._wire = {}

    @property
    def has_remaining(self):
        return self.discover and len(self.names) < len(self.catalog)

    @property
    def exposed(self):
        return self.names | {"load_tools"} if self.has_remaining else self.names.copy()

    def specs(self, anthropic=False):
        if anthropic in self._wire:
            return self._wire[anthropic]
        if anthropic:
            from .anthropic_chat import tools_anthropic
            specs = tools_anthropic(self.specs())
        else:
            from . import tools
            specs = tools.tool_specs_openai(self.catalog, self.names)
            if self.adaptive:
                for spec in specs:
                    fn = spec["function"]
                    if fn["name"] == "load_rules":
                        fn["description"] = "按 name 取详细操作规则（如 ppt、coding、scrape），或取本轮只列名的「技能：技能名」「记忆：名称」。摘要足够时无需重复取。"
                    elif fn["name"] == "coding_plan":
                        fn["description"] = "需要向用户展示复杂任务的计划时使用。按实际进度更新，完成后核验结果。"
            if self.has_remaining:
                remaining = [name for name in self.catalog if name not in self.names]
                specs.append({"type": "function", "function": {
                    "name": "load_tools",
                    "description": "按需加载一个或多个工具的参数，下次调用即可使用。可选名称：" + ", ".join(remaining),
                    "parameters": {"type": "object", "properties": {
                        "names": {"type": "array", "items": {"type": "string"}, "minItems": 1}
                    }, "required": ["names"], "additionalProperties": False},
                }})
        self._wire[anthropic] = specs
        return specs

    def load(self, arguments):
        try:
            args = json.loads(arguments) if isinstance(arguments, str) else arguments
            names = args.get("names") if isinstance(args, dict) else None
        except (ValueError, RecursionError):
            names = None
        if not self.discover or not isinstance(names, list) or not names or any(
                not isinstance(n, str) or n not in self.catalog for n in names):
            return "请用 names 数组指定当前可用的工具名称。", {"error": True}
        requested = list(dict.fromkeys(names))
        if not self.names.issuperset(requested):
            self.names.update(requested)
            self._wire.clear()
        return "已加载：" + ", ".join(requested), {}
