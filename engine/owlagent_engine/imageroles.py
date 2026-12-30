"""本轮上传图的角色族（T123-c·多图角色标签）——从 tools.py 拆出（2026-09-05）。

拆的理由：tools.py 是热点文件、有封顶棘轮门禁（regression-packaging「超大文件门禁」），
本族是自洽的一小撮状态 + 三个纯读写函数，正合「按功能域拆族」的既定做法。
tools.py 原样再导出这三个名字，**调用方一个字不用改**（tools.set_uploaded_image_roles / tools.role_image_bytes 照旧可用）。
状态只此一份（真源在本模块），绝不出现第二份。
"""
import base64

# ★本轮上传图的角色（T123-c·多图角色标签）：[{b64,mime,role,name,confident}]，与用户那条消息的 images **同下标**。
#   传「背景图 + 公司logo.png」时靠它把真 LOGO 挑出来贴（后端 resolveLogo 取的是 images[0]＝背景图，会贴错）。
#   每轮由 cli_chat 无条件重置（没图就置空）——绝不把上一轮的角色带到这一轮。
_UPLOADED_IMAGE_ROLES = []


def set_uploaded_image_roles(images, roles):
    """cli 注入：本轮上传图 + 与之同下标的角色推断结果（attachops.infer_image_roles 的返回）。"""
    global _UPLOADED_IMAGE_ROLES
    out = []
    for i, du in enumerate(images or []):
        # 非 data URL 的图（外部通道的 /api/media/… 链接）也占一个位——**下标必须与 images 严格对齐**，
        # 否则模型按【图N】给的 image_roles 覆盖表会指错张。取不到字节的那位 b64 留空，取图时自然跳过。
        _isdu = isinstance(du, str) and du.startswith("data:image")
        r = roles[i] if isinstance(roles, list) and i < len(roles) and isinstance(roles[i], dict) else {}
        out.append({
            "b64": du.split(",", 1)[-1] if _isdu else "",
            "mime": (du[5:].split(";", 1)[0] or "image/png") if _isdu else "",
            "role": str(r.get("role") or ""),
            "name": str(r.get("name") or ""),
            "confident": bool(r.get("confident")),
        })
    _UPLOADED_IMAGE_ROLES = out


def uploaded_image_roles():
    """本轮上传图的角色表（只读副本）。"""
    return list(_UPLOADED_IMAGE_ROLES)


def role_image_bytes(role, override=None):
    """按角色取本轮上传图的原始 bytes；没有该角色的图 → None（调用方回落今天的取图方式，绝不变成"没有图"）。

    override＝模型在 make_image 里给的 image_roles 覆盖表（{"1":"logo","2":"product"}，键是 1 起的图序号）——
    **以模型为准**：系统按文件名/像素判错时，模型（或用户明说「第2张才是LOGO」）能一句话纠正过来。"""
    want = str(role or "").strip().lower()
    if not want or not _UPLOADED_IMAGE_ROLES:
        return None
    ov = {}
    if isinstance(override, dict):
        for k, v in override.items():
            try:
                idx = int(str(k).strip()) - 1
            except (TypeError, ValueError):
                continue
            if idx >= 0:
                ov[idx] = str(v or "").strip().lower()
    for i, it in enumerate(_UPLOADED_IMAGE_ROLES):
        if ov.get(i, it.get("role") or "") != want or not it.get("b64"):
            continue  # 角色对上但这位拿不到字节（外部通道的链接图）→ 往后找，绝不返回半截
        try:
            return base64.b64decode(it["b64"])
        except Exception:  # noqa: BLE001 坏 base64：当作没这张（回落今天的取图）
            return None
    return None
