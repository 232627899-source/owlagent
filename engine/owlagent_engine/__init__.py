"""AI业务系统 智能体引擎（OwlAgent Engine）。

净室原创实现：核心循环、记忆、工具集、回退链、网关等全部依据需求文档独立设计。
"""
import sys as _sys

__version__ = "0.1.0"
PRODUCT_NAME = "AI业务系统"

# ── 先要「挂在总表下」的模块也能加载（2026-09-28 本机自检）─────────────────────────────────────────
# 下面这些模块一开头就要引用它们的「总表」，总表加载到一半又回头要它们里面的名字：先加载总表（对话、出图等正常路径都是这样）
#   一切正常；脚本里直接 `from owlagent_engine.delegate import …` 先要它们，就撞上「互相引用、对方还没加载完」而失败
#   （自检时 AI 在终端里直接调系统函数做核对，8 条命令里唯一失败的就是这条；176 个模块里有 29 个是这样）。
#   这里只在「先要的是它们、总表还没加载」那一刻插一手：先把总表按正常顺序加载完（总表会顺带把这个模块完整加载好），
#   再把那份现成的交出去——同一个模块只执行一次；总表已经在了就一步都不多走（正常路径零开销）。
#   新加的模块若也这样绕，要登记进来（测试会在全新进程里逐个先加载全部模块）。
_TOOLS_FAMILY = (
    "attachops", "browser", "checkuptool", "cmdtools", "coding_workbench", "cutouttools", "delegate", "doctools",
    "doubao", "expertthink", "fileread", "filewrite", "kbsearch", "kbtools", "kpleads", "leads", "mcp_dynamic", "mediatoolregistry", "operate", "pdfops",
    "progressops", "rpatools", "sidetools", "webtools",
)
_LOAD_HUB_FIRST = dict([("owlagent_engine." + _m, "owlagent_engine.tools") for _m in _TOOLS_FAMILY] + [
    ("owlagent_engine.celementenum", "owlagent_engine.celement"),
    ("owlagent_engine.docgen_xlsx", "owlagent_engine.docgen"),
    ("owlagent_engine.pptxchart", "owlagent_engine.pptxgen"),
    ("owlagent_engine.pptxlayout", "owlagent_engine.pptxgen"),
    ("owlagent_engine.screenops", "owlagent_engine.screencut"),
    ("owlagent_engine.studiooneclick", "owlagent_engine.studio"),
    ("owlagent_engine.studioprompt", "owlagent_engine.studio"),
])


class _HubFirst:
    """挂在 sys.meta_path 最前面：只认上表里、总表还没加载的那一刻，别的一律放行（返回 None）。"""

    def find_spec(self, name, path=None, target=None):
        hub = _LOAD_HUB_FIRST.get(name)
        if hub is None or hub in _sys.modules:
            return None
        from importlib.machinery import ModuleSpec
        return ModuleSpec(name, self)

    def create_module(self, spec):
        return None  # 先用默认的空模块占位；exec_module 里换成总表顺带加载好的那份

    def exec_module(self, module):
        import importlib
        name = module.__name__
        _sys.modules.pop(name, None)  # 让出位置：总表加载时按正常顺序把它完整加载一遍（占位的空模块随后丢弃）
        importlib.import_module(_LOAD_HUB_FIRST[name])
        if name not in _sys.modules:  # 总表没顺带加载它（登记错了）：总表已经在了，照常加载即可
            importlib.import_module(name)


if not any(type(_f).__name__ == "_HubFirst" for _f in _sys.meta_path):
    _sys.meta_path.insert(0, _HubFirst())
