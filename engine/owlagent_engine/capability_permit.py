# -*- coding: utf-8 -*-
"""对话与 RPA 共用的 CapabilityPermit 安装、校验和轮末清理。"""
import os

from .tooling import policy


class CapabilityPermitError(ValueError):
    pass


def apply_capability_permit(req):
    permit = req.get("capabilityPermit") if isinstance(req, dict) else None
    permit = permit if isinstance(permit, dict) else None
    policy.set_permit(permit)
    return permit


def clear_capability_permit():
    policy.set_permit(None)


def apply_rpa_capability_permit(req):
    """公开 RPA 缺有效文件卡即拒；本机无卡及显式 fs.enabled=false 保持原语义。"""
    permit = apply_capability_permit(req)
    if os.environ.get("OWLAGENT_PUBLIC_MODE") != "1":
        return permit
    fs = permit.get("fs") if isinstance(permit, dict) else None
    if isinstance(fs, dict) and fs.get("enabled") is False:
        return permit
    if not isinstance(fs, dict) or fs.get("enabled") is not True:
        raise CapabilityPermitError("公开模式缺少有效文件许可，本次 RPA 未执行。")
    try:
        active = policy.permit_active()
    except (TypeError, ValueError, OverflowError):
        active = False
    if not active:
        raise CapabilityPermitError("文件许可无效或已过期，本次 RPA 未执行。")
    return permit
