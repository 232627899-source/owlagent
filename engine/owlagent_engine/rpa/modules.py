# -*- coding: utf-8 -*-
"""RPA 可视化编排·原语模块目录（用户 2026-08-16「模块拖拽搭流程」）。

这里只定义 **DSL 原语/专属动作模块**（不走 run_tool 的那批：等待/校验/循环/审批 + 浏览器开页滚动/
文件/命令的专属表单体验）。**全能力模块**（做文档/出图/搜索/找线索……任意引擎工具）由后端把
插件能力目录 × 引擎工具 schema 组装成 plugin.call 模块（见 apps/backend/src/rpa/routes.ts 的
GET /modules）——两边的字段定义同一种形状（fields），前端表单生成器通吃。

字段形状：{"key": 参数名（params 下）, "label": 中文, "type": text|number|textarea|boolean|select,
          "required": bool, "placeholder": str, "help": str, "options": [..]（select 用）}
"""
from ..desktop_port import platform_key
from .dsl import NODE_KINDS

# 示例写法跟着本机系统走：照着 D 盘的路径去填，在 Mac 和 Linux 上一定找不到
_WIN = platform_key() == "win"
_DOC_EXAMPLE = {"win": "D:/资料/报告.docx", "mac": "/Users/用户名/Documents/报告.docx"}.get(platform_key(), "/home/用户名/文档/报告.docx")

# ── 原语模块（kind + 表单字段 + 默认参数 + 默认成功条件）──
PRIMITIVE_MODULES = [
    # 浏览器（内置浏览器·只读族）
    {
        "kind": "browser.navigate", "category": "操作浏览器", "label": "打开网页并读正文",
        "desc": "打开指定网址并读取页面文字（配合「点击页面元素 / 填写输入框 / 滚动页面」做整站操作）",
        "default_risk": "low",
        "fields": [
            {"key": "url", "label": "网址", "type": "text", "required": True, "placeholder": "https://…"},
        ],
        "params_template": {"url": "https://"},
        "success_template": {"not_empty": True},
    },
    {
        "kind": "browser.scroll", "category": "操作浏览器", "label": "滚动页面",
        "desc": "把当前页面向下（或向上）滚动一段，配合「读正文」翻页采集",
        "default_risk": "low",
        "fields": [
            {"key": "direction", "label": "方向", "type": "select", "options": ["down", "up"], "default": "down"},
            {"key": "amount", "label": "滚动量（像素）", "type": "number", "default": 800},
            {"key": "locator.nearby_text", "label": "在哪个元素附近（页面即可）", "type": "text", "default": "页面"},
        ],
        "params_template": {"direction": "down", "amount": 800},
        "locator_template": {"nearby_text": "页面"},
        "success_template": {"not_empty": True},
    },
    # —— 浏览器动作链（2026-08-17 上线）：点/填/选。安全三道：browser 授权闸 + 引擎后果闸（发布/支付/提交类文字照样拦）+ 默认中风险建议配人工审批 ——
    {
        "kind": "browser.click", "category": "操作浏览器", "label": "点击页面元素",
        "desc": "点页面上指定文字的按钮/链接（如「下一页」「展开更多」）；发布/支付/提交类动作会被安全闸拦下",
        "default_risk": "medium",
        "fields": [
            {"key": "text", "label": "要点元素上的文字", "type": "text", "required": True, "placeholder": "下一页"},
        ],
        "params_template": {"text": ""},
        "success_template": {"not_empty": True},
    },
    {
        "kind": "browser.input", "category": "操作浏览器", "label": "填写输入框",
        "desc": "往页面输入框里填内容（可按框标签锁定哪个框；可选填完回车提交）",
        "default_risk": "medium",
        "fields": [
            {"key": "text", "label": "要填的内容", "type": "text", "required": True},
            {"key": "into", "label": "哪个输入框（框标签·可空）", "type": "text", "required": False, "placeholder": "搜索"},
            {"key": "enter", "label": "填完按回车", "type": "checkbox", "default": False},
        ],
        "params_template": {"text": "", "into": "", "enter": False},
        "success_template": {"not_empty": True},
    },
    {
        "kind": "browser.select", "category": "操作浏览器", "label": "选择下拉项",
        "desc": "在页面下拉框里选一个选项（省份/排序/筛选等；纯筛选无对外后果）",
        "default_risk": "low",
        "fields": [
            {"key": "option", "label": "选项文字", "type": "text", "required": True, "placeholder": "按最新排序"},
            {"key": "into", "label": "哪个下拉框（标签·可空）", "type": "text", "required": False},
        ],
        "params_template": {"option": "", "into": ""},
        "success_template": {"not_empty": True},
    },
    # 文件
    {
        "kind": "file.read", "category": "本机文件", "label": "读文件",
        "desc": "读取一个文件的内容（文本/Word/Excel/PPT/PDF 自动抽正文）",
        "default_risk": "low",
        "fields": [{"key": "path", "label": "文件路径", "type": "text", "required": True, "placeholder": _DOC_EXAMPLE}],
        "params_template": {},
        "success_template": {"not_empty": True},
    },
    {
        "kind": "file.write", "category": "本机文件", "label": "写文件",
        "desc": "把内容写到一个文件（新建或覆盖，覆盖前自动备份）",
        "default_risk": "medium",
        "fields": [
            {"key": "path", "label": "目标路径", "type": "text", "required": True},
            {"key": "content", "label": "写入内容（支持 ${last_output} 引用上一步）", "type": "textarea", "required": True},
        ],
        "params_template": {},
        "success_template": {"not_empty": True},
    },
    {
        "kind": "file.copy", "category": "本机文件", "label": "复制文件",
        "desc": "把一个文件复制到新位置", "default_risk": "low",
        "fields": [
            {"key": "source", "label": "源文件", "type": "text", "required": True},
            {"key": "dest", "label": "目标位置", "type": "text", "required": True},
        ],
        "params_template": {},
        "success_template": {"not_empty": True},
    },
    {
        "kind": "file.delete", "category": "本机文件", "label": "删除文件（进回收站）",
        "desc": "删除一个文件（先进回收站可找回；属高风险，建议流程里配「人工审批」）",
        "default_risk": "high",
        "fields": [{"key": "path", "label": "要删除的文件", "type": "text", "required": True}],
        "params_template": {},
        "success_template": {"not_empty": True},
        "needs_idempotency": True,
    },
    # 命令
    {
        "kind": "shell.exec", "category": "命令与桌面", "label": "运行命令",
        "desc": "在本机跑一条命令行（安全命令自动执行；会改删的命令需人工确认——批量回放里会如实停下）",
        "default_risk": "medium",
        "fields": [{"key": "command", "label": "命令", "type": "text", "required": True, "placeholder": "dir D:\\资料" if _WIN else "ls ~/Documents"}],
        "params_template": {},
        "success_template": {"not_empty": True},
    },
    # 等待
    {
        "kind": "wait.timeout", "category": "控制流", "label": "等待 N 秒",
        "desc": "让流程停一会儿再往下走（等页面加载/等文件生成）",
        "default_risk": "low",
        "fields": [{"key": "seconds", "label": "秒数（上限 30）", "type": "number", "default": 1, "min": 0, "max": 30}],
        "params_template": {"seconds": 1},
        "success_template": {"not_empty": True},
    },
    {
        "kind": "wait.condition", "category": "控制流", "label": "等待条件",
        "desc": "轮询上一步结果直到条件成立（超时如实失败）——如「上一步抓到了再往下」",
        "default_risk": "low",
        "fields": [{"key": "condition", "label": "条件说明", "type": "text", "default": "not_empty"}],
        "params_template": {"condition": "not_empty"},
        "success_template": {"not_empty": True},
    },
    # 校验
    {
        "kind": "assert.text", "category": "控制流", "label": "校验：文本包含",
        "desc": "检查「实际内容」里是否包含「期望词」（实际内容常填 ${last_output} 引用上一步）",
        "default_risk": "low",
        "fields": [
            {"key": "expected", "label": "期望包含的词", "type": "text", "required": True},
            {"key": "actual", "label": "实际内容", "type": "textarea", "default": "${last_output}"},
        ],
        "params_template": {"actual": "${last_output}"},
        "success_template": {"not_empty": True},
    },
    {
        "kind": "assert.state", "category": "控制流", "label": "校验：完全相等",
        "desc": "检查「实际内容」与「期望值」是否完全一致", "default_risk": "low",
        "fields": [
            {"key": "expected", "label": "期望值", "type": "text", "required": True},
            {"key": "actual", "label": "实际内容", "type": "textarea", "default": "${last_output}"},
        ],
        "params_template": {"actual": "${last_output}"},
        "success_template": {"not_empty": True},
    },
    {
        "kind": "assert.count", "category": "控制流", "label": "校验：数量相等",
        "desc": "检查「实际数量」是否等于「期望数量」", "default_risk": "low",
        "fields": [
            {"key": "expected", "label": "期望数量", "type": "number", "required": True},
            {"key": "actual", "label": "实际数量", "type": "text", "default": "${last_output}"},
        ],
        "params_template": {"actual": "${last_output}"},
        "success_template": {"not_empty": True},
    },
    # 循环与人工
    {
        "kind": "loop.forEach", "category": "控制流", "label": "循环（逐项）",
        "desc": "对其后的全部步骤逐项循环执行（列表有几项就跑几轮）——拖入它之后的所有步骤自动成为循环体",
        "default_risk": "low",
        "fields": [
            {"key": "list", "label": "循环列表（逗号分隔或 JSON 数组·支持 ${变量}）", "type": "textarea", "required": True,
             "placeholder": "https://a.com, https://b.com 或 ${网址清单}"},
            {"key": "var", "label": "每项的变量名（步骤里用 ${变量名} 引用）", "type": "text", "default": "item"},
        ],
        "params_template": {"var": "item"},
        "success_template": {"not_empty": True},
        "on_error_default": "skip",
    },
    {
        "kind": "approval.request", "category": "控制流", "label": "人工审批（暂停）",
        "desc": "流程运行到这里暂停，等人确认后才继续（高风险步骤必配）",
        "default_risk": "low",
        "fields": [
            {"key": "reason", "label": "审批说明（暂停时显示给确认人看）", "type": "textarea",
             "placeholder": "如：即将删除 3 个旧文件，请确认"},
        ],
        "params_template": {},
        "success_template": {"not_empty": True},
    },
    {
        "kind": "input.request", "category": "控制流", "label": "人工输入（暂停）",
        "desc": "流程运行到这里暂停，等人提供输入后才继续",
        "default_risk": "low",
        "fields": [
            {"key": "prompt", "label": "要人提供什么（暂停时显示）", "type": "text",
             "placeholder": "如：请填今天的确价"},
        ],
        "params_template": {},
        "success_template": {"not_empty": True},
    },
    {
        "kind": "subprocess.call", "category": "控制流", "label": "调用子流程",
        "desc": "把另一个流程整段内联进来跑（复用——如「登录」流程一处维护多处引用；最多嵌 3 层·循环引用会拒）",
        "default_risk": "low",
        "fields": [{"key": "flow", "label": "子流程名称", "type": "text", "required": True, "placeholder": "填目标流程的名字"}],
        "params_template": {},
        "success_template": {"not_empty": True},
    },
    {
        "kind": "condition.if", "category": "控制流", "label": "条件守卫",
        "desc": "条件满足才执行紧跟的下一步、不满足就跳过它（常对 ${last_output} 上一步结果判定）",
        "default_risk": "low",
        "fields": [
            {"key": "actual", "label": "判定内容", "type": "text", "default": "${last_output}"},
            {"key": "check", "label": "条件", "type": "select", "options": ["contains", "not_contains", "equals", "not_empty"], "default": "contains"},
            {"key": "value", "label": "比较值（not_empty 不用填）", "type": "text"},
        ],
        "params_template": {"actual": "${last_output}", "check": "contains"},
        "success_template": {"not_empty": True},
    },
    {
        "kind": "checkpoint", "category": "控制流", "label": "检查点",
        "desc": "在流程里打一个检查点标记（留痕用）", "default_risk": "low",
        "fields": [], "params_template": {}, "success_template": {"not_empty": True},
    },
    # AI（对话模型链·输出进 ${last_output}）
    {
        "kind": "ai.generate", "category": "AI 处理", "label": "AI 生成内容",
        "desc": "让 AI（当前对话模型）按指令生成一段文字——输出自动存为 ${last_output}，供后续步骤引用（如写进文档）",
        "default_risk": "low",
        "fields": [
            {"key": "prompt", "label": "要 AI 做什么（支持 ${} 引用上一步）", "type": "textarea", "required": True,
             "placeholder": "把下面的网页内容总结成三行要点：${last_output}"},
            {"key": "system", "label": "角色设定（可选）", "type": "text", "placeholder": "你是一名资深市场分析师"},
        ],
        "params_template": {},
        "success_template": {"not_empty": True},
    },
]


def primitive_modules():
    """原语模块目录（给 CLI `rpa modules` / 后端 /modules 组装用）。字段形状与能力模块一致。"""
    out = []
    for m in PRIMITIVE_MODULES:
        assert m["kind"] in NODE_KINDS, f"原语模块 kind 不在 DSL 白名单: {m['kind']}"
        entry = {k: v for k, v in m.items() if not k.endswith("_template")}
        entry["id"] = "prim:" + m["kind"]
        entry["builtin"] = True
        entry["paramsTemplate"] = m.get("params_template", {})
        if m.get("locator_template"):
            entry["locatorTemplate"] = m["locator_template"]
        entry["successTemplate"] = m.get("success_template", {"not_empty": True})
        if m.get("on_error_default"):
            entry["onErrorDefault"] = m["on_error_default"]
        if m.get("needs_idempotency"):
            entry["needsIdempotency"] = True
        out.append(entry)
    return out


# ── kind → 中文名/一句话说明（模板预览「这步做什么」用·黑盒 OA-20260819-05：内部 kind 不再直接甩给用户）──
# 单一真源：优先复用上面原语模块目录里已有的 label/desc；目录覆盖不到的 kind
# （桌面动作三兄弟/loop.while/compensate/通用 plugin.call）补在这里。未知 kind 由 kind_info 如实兜底。
KIND_INFO = {m["kind"]: {"label": m["label"], "desc": m["desc"]} for m in PRIMITIVE_MODULES}
KIND_INFO.update({
    "plugin.call": {"label": "调用能力插件",
                    "desc": "调用 OwlAgent 的一项能力（做文档/出图/搜索/找线索……具体做哪件事看参数里的工具名）"},
    "desktop.click": {"label": "点击屏幕位置",
                      "desc": "在桌面指定位置/窗口元素上点一下（坐标类定位换分辨率/挪窗口可能点偏）"},
    "desktop.type": {"label": "键盘打字",
                     "desc": "在当前焦点处输入一段文字"},
    "desktop.hotkey": {"label": "按快捷键",
                       "desc": "按一组键盘快捷键（如 %s 保存）" % ("Command+S" if platform_key() == "mac" else "Ctrl+S")},
    "loop.while": {"label": "循环（按条件）",
                   "desc": "条件成立期间反复执行其后的步骤（默认最多 10 轮 / 60 秒，顶到 100 轮 / 300 秒强制停，防失控死循环）"},
    "compensate": {"label": "补偿动作",
                   "desc": "流程失败收尾时执行的补救步骤（把做到一半的事如实退回/留痕）"},
})


def kind_info(kind):
    """kind → {"label": 中文名, "desc": 一句话「这步做什么"}；未知 kind 如实兜底（label=kind 原文），绝不空着。"""
    info = KIND_INFO.get(kind)
    if info:
        return {"label": info["label"], "desc": info["desc"]}
    return {"label": str(kind or "未知步骤"), "desc": "（该步骤类型暂无中文说明——以内部类型名为准）"}

