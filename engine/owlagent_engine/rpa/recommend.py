# -*- coding: utf-8 -*-
"""RPA 视觉定位推荐（用户 2026-08-16 铁律「插件为模型的能力而设计」落地）：
录制留证截图 → 视觉模型认出「被操作的那个元素是什么、上面最稳的可见文字」→ 推荐定位器。

诚实边界：
· 视觉模型认不出 / 没配识图模型 / 截图缺失 → 返回 None（调用方如实告知、绝不编造定位器）；
· 模型输出必须能解析出 JSON（带 ``` 围栏/前后废话都容错），解析不出 → None；
· 推荐只是建议：nearby_text 必须在「语义上是可见文字」，由人/流程确认后采用。
"""
import json


_PROMPT = (
    "这是一张软件操作录屏的局部截图，用户刚在里面做了一个「{action}」操作。"
    "已知线索：操作目标提示「{target}」、输入值「{value}」、所在程序「{process}」、窗口「{window}」。"
    "请仔细看图，找出**被操作的那个界面元素**（按钮/链接/输入框/下拉框/菜单项等），"
    "并给出它上面**最稳定、最适合用来定位**的可见文字（优先元素自身的标签文字；输入框给它的标签/占位提示）。"
    "只输出一个 JSON 对象，不要任何别的内容："
    '{"nearby_text": "最稳的可见文字", "role": "button|link|field|select|menu|other", "confidence": 0.0到1.0, "note": "一句话说明"}'
    "看不清或图里没有可辨认的元素就如实输出：" '{"nearby_text": "", "role": "other", "confidence": 0, "note": "看不清的原因"}'
)


def parse_recommendation(text):
    """解析视觉模型的推荐输出（去 ``` 围栏、抓第一个 JSON 对象）。解析不出/空文字 → None。"""
    if not text:
        return None
    t = str(text).strip()
    if t.startswith("```"):
        # 去代码围栏
        t = t.split("\n", 1)[-1] if "\n" in t else t.strip("`")
        if t.rstrip().endswith("```"):
            t = t.rstrip()[:-3]
    start = t.find("{")
    end = t.rfind("}")
    if start < 0 or end <= start:
        return None
    try:
        obj = json.loads(t[start:end + 1])
    except (ValueError, TypeError):
        return None
    if not isinstance(obj, dict):
        return None
    nearby = str(obj.get("nearby_text") or "").strip()
    try:
        conf = float(obj.get("confidence") or 0)
    except (TypeError, ValueError):
        conf = 0.0
    if not nearby or conf <= 0:
        return None  # 模型自己说看不清 → 诚实空手，绝不编造
    return {
        "nearby_text": nearby[:60],
        "role": str(obj.get("role") or "other"),
        "confidence": max(0.0, min(1.0, conf)),
        "note": str(obj.get("note") or "")[:120],
    }


def recommend_locator(event, vision_fn, shot_data_url=""):
    """看留证截图推荐定位器。
    event：录制事件（type/target/value/process/window）；shot_data_url：留证截图（data:image/png;base64,…）。
    vision_fn(system, user, image_data_urls) -> str：注入的视觉模型调用（与 pdfocr 同一口）。
    返回 {"nearby_text", "role", "confidence", "note"} 或 None（认不出/没图/没模型→调用方如实说）。"""
    if not shot_data_url or not vision_fn:
        return None
    action = {"click": "点击", "input": "输入", "select": "选择", "hotkey": "按键"}.get(
        (event or {}).get("type") or "", "操作")
    prompt = (_PROMPT
              .replace("{action}", action)
              .replace("{target}", (event or {}).get("target") or "（无）")
              .replace("{value}", (event or {}).get("value") or "（无）")
              .replace("{process}", (event or {}).get("process") or "（未知）")
              .replace("{window}", (event or {}).get("window") or "（未知）"))
    try:
        out = vision_fn("你是界面元素识别助手，只输出 JSON。", prompt, [shot_data_url])
    except Exception:  # noqa: BLE001 —— 视觉模型调用失败不连累录制主流程
        return None
    return parse_recommendation(out)
