"""Lightweight schema for the Office inspection tool.

Keep the model-facing metadata independent from the renderer.  Importing the
renderer pulls in NumPy and Office helpers, which are unnecessary for ordinary
text-only conversations.
"""

INSPECT_DOCUMENT_SPEC = {
    "description": (
        "只读检查已有 Word/PPT 成品：用「文档转换与预览」组件的 LibreOffice 转 PDF，再用 Poppler 或项目内置备用读取器读实际页数和逐页文字/图片。"
        "检查目录页码、空白页、疑似孤行页、小字号、低对比文字和 LOGO 与底色过近。"
        "刚生成的文件需要核对页数或版式时优先用它，不要自己写 python-docx 脚本或反复启动 Word，"
        "也不要只用 where soffice 判断工具是否存在，或凭猜测拼接 .pptx.pdf 等输出文件名。"
        "结果是自动核对证据，不等同于人工逐页审美验收；无法确定的字体属性会明确标为待复核。"
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "path": {"type": "string", "description": "要检查的 .docx / .pptx 文件（相对受管根或本机绝对路径）"},
        },
        "required": ["path"],
    },
    "danger": "low",
    "side_effect": False,
    "terminal": False,
    "gated": "fs_read",
}
