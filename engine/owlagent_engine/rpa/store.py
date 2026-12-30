# -*- coding: utf-8 -*-
"""RPA 流程存储：CRUD·版本·生命周期。
走 OwlAgent D05 修订式安全存储（原子替换·空文件不静默回退·并发不丢更新）。

生命周期：draft → testing → review → published → disabled → archived
只有 published 状态可被生产调度。
"""
import contextlib
import json
import os
import re
import time
from pathlib import Path

# 列流程每次都会启动新进程。删除、运行、凭据处理的依赖留到实际使用时再加载。
from .dsl import validate_flow, flow_from_json, DslError

# 状态转移合法表（从→可到）
TRANSITIONS = {
    "draft": {"testing", "archived"},
    "testing": {"review", "draft"},
    "review": {"published", "draft"},
    "published": {"disabled"},
    "disabled": {"published", "archived"},
    "archived": set(),
}


def until_saved(write):
    """写运行记录。Windows 上那个文件正被另一个查询读着时换不掉，等一下再试；一直不成，最后一次的结果或报错原样交出去。"""
    for _ in range(10):
        with contextlib.suppress(PermissionError):
            if done := write():
                return done
        time.sleep(0.1)
    return write()


class FlowStoreError(Exception):
    pass


# 同一条流程已经在跑（可能在面板、对话或定时任务里），这次没有执行
RUN_BUSY = "这个流程正在执行中，等它跑完或先停止"


# 生命周期状态的中文名：给模型 / 给人看的回执一律用它（别把 draft / published 这些英文枚举原样念给用户·2026-09-23 自检方案 LANG-01）。
STATUS_CN = {"draft": "草稿", "testing": "测试中", "review": "待复核", "published": "已发布",
             "disabled": "已停用", "archived": "已归档"}


class FlowRefAmbiguous(FlowStoreError):
    """按名字找流程时同名不止一条（2026-09-23 自检方案 RPA-01）：此前四处调用口（对话执行 / 失败分析 / 子流程 / 干跑）
    都是「悄悄取第一条」——同名的草稿和已发布版混在一起时，跑的是哪条全凭文件排序。现在一律交出候选、由调用方如实说清。"""

    def __init__(self, ref, candidates):
        self.ref = ref
        self.candidates = list(candidates)
        brief = "、".join(f"{c.get('id')}（{STATUS_CN.get(c.get('status'), c.get('status'))}·v{c.get('version', 1)}）"
                         for c in self.candidates[:6])
        super().__init__(f"流程名「{ref}」对应 {len(self.candidates)} 条流程，说不清是哪一条——请改用流程 ID：{brief}")


def check_flow_name(name):
    """流程名门禁（用户 2026-08-16 真机「◆◆◆◆◆◆◆◆」教训）：
    含 U+FFFD 替换字符（复制乱码的典型痕迹）或没有可见字符的名字一律拒——
    与其存进去变成一串方块，不如当场请用户重新键入。返回净化后的名字。"""
    s = str(name or "").strip()
    if not s:
        raise FlowStoreError("流程必须提供名称（不能为空）")
    if chr(0xFFFD) in s:
        raise FlowStoreError("流程名称里有无法识别的字符（多半是从别处复制时乱码了）——请直接键入中文或英文名称再保存。")
    visible = "".join(ch for ch in s if ch.isprintable() and ch not in "​‌‍﻿")
    if not visible:
        raise FlowStoreError("流程名称里没有可见字符——请换成中文或英文名称。")
    return s


def _migrate_legacy(flow):
    """旧数据归一（黑盒报告 P2-01 兼容条款）：新规上线前存下的流程不因新校验被当损坏。
    目前一条：wait.timeout 秒数 > 上限 → 收进上限（与旧运行时静默截断同结果，但落成明示值）。"""
    from .dsl import WAIT_TIMEOUT_MAX
    if not isinstance(flow, dict) or not isinstance(flow.get("steps"), list):
        return flow  # 交给 validate_flow 统一报格式错误
    for st in flow["steps"]:
        if not isinstance(st, dict):
            continue
        if st.get("kind") == "wait.timeout":
            p = st.get("params")
            if isinstance(p, dict):
                try:
                    v = float(p.get("seconds", 1))
                    if v > WAIT_TIMEOUT_MAX:
                        p["seconds"] = WAIT_TIMEOUT_MAX
                except (TypeError, ValueError, OverflowError):
                    pass  # 非数字交给校验器报中文错
    return flow


def _read_flow(path):
    """单独打开和列目录都先兼容旧格式，再校验。文件读不到的系统错误留给调用方处理。"""
    try:
        text = path.read_text(encoding="utf-8").removeprefix("\ufeff")
        flow = _migrate_legacy(json.loads(text))
        validate_flow(flow)
        return flow
    except (ValueError, RecursionError, DslError) as exc:
        # 无效 UTF-8、JSON 语法错误和超长整数都属于 ValueError，嵌套过深会触发 RecursionError。
        raise FlowStoreError(f"流程 {path.stem} 数据损坏：{exc}") from exc


GROUP_MAX = 64


def _clean_group(value):
    """分组名归一（2026-08-18·流程分组）：去首尾空白、限长 64；空值/纯空白 → None（＝未分组）。
    老流程没有 group 字段一律按「未分组」展示——兼容不迁移，读到盘上也不补写。"""
    s = str(value or "").strip()
    if not s:
        return None
    if chr(0xFFFD) in s:
        raise FlowStoreError("分组名里有无法识别的字符（多半是复制乱码了）——请直接键入中文或英文名称。")
    return s[:GROUP_MAX]


# ── 凭据形状巡检（T163·2026-09-05）────────────────────────────────────────
# 分两档，安全与能力谁也不牺牲：
#   A 档「高置信」——步骤自带 secret（录制期按密码框识别），或字段语义证据（locator / 窗口名的字面像
#       「密码 / 口令 / 验证码」，判据复用 csafety.looks_like_secret_field_label 这一处真源）。
#       **只有 A 档才自动改写值。**
#   B 档「仅形状像」——大小写数字符号混排 ≥8 位。csafety.py 已写明「裸密码形状上与普通文字无异、
#       内容上无从可靠区分」，所以 B 档**永远只提示、绝不改值**：否则 Report-2026Q3! 这类正常值
#       会被静默改坏，导出件到了对方那儿跑出来不是原来的事。
_CRED_PARAM_KEYS = ("value", "text")   # desktop.type 用 value、browser.input 用 text
_CRED_SCAN_KINDS = ("desktop.type", "browser.input")


def _looks_like_secret_context(step):
    """步骤的字段语义证据：定位器 / 窗口名里像不像「密码 / 口令 / 验证码」框。复用 csafety 唯一真源。"""
    try:
        from .. import csafety
    except Exception:  # noqa: BLE001 判据取不到 → 按「没有证据」处理，绝不误改
        return False
    bag = []
    loc = step.get("locator")
    if isinstance(loc, dict):
        bag.extend(str(v) for v in loc.values())
    p = step.get("params")
    if isinstance(p, dict):
        bag.append(str(p.get("window") or ""))
    for c in (step.get("locator_candidates") or []):
        if isinstance(c, dict):
            bag.append(str(c.get("value") or ""))
    return any(csafety.looks_like_secret_field_label(s) for s in bag if s)


def _looks_like_password_shape(s):
    """大小写数字符号混排 ≥8 位且不含空白（B 档·仅提示）。已是 ${} 引用的一律跳过。"""
    if not isinstance(s, str) or len(s) < 8 or "${" in s:
        return False
    kinds = sum([any(c.islower() for c in s), any(c.isupper() for c in s),
                 any(c.isdigit() for c in s), any((not c.isalnum()) and (not c.isspace()) for c in s)])
    return kinds >= 3 and not any(c.isspace() for c in s)


def _attach_credential_hints(flow):
    """把巡检结果挂到 flow["credential_hints"]（**只提示、不改值、不拒收**——老流程照常打开照常跑）。
    这是派生字段，`_write` / `_snapshot_version` 落盘前会统一摘掉，绝不写进任何文件。"""
    try:
        h = scan_credential_shapes(flow)
    except Exception:  # noqa: BLE001 巡检出岔子绝不连累读流程
        return flow
    if h:
        flow["credential_hints"] = h
    return flow


def _drop_hints(flow):
    """摘掉派生字段 credential_hints（落盘专用·绝不让提示沉淀进文件）。"""
    return {k: v for k, v in flow.items() if k != "credential_hints"} if isinstance(flow, dict) else flow


def scan_credential_shapes(flow):
    """巡检流程里疑似明文口令的步骤。返回 [{step_id, key, hint, confident}]；**只读，绝不改 flow**。"""
    out = []
    for st in (flow.get("steps") or []):
        if not isinstance(st, dict) or st.get("kind") not in _CRED_SCAN_KINDS:
            continue
        p = st.get("params")
        if not isinstance(p, dict):
            continue
        for k in _CRED_PARAM_KEYS:
            v = p.get(k)
            if not isinstance(v, str) or not v or "${" in v:
                continue
            if st.get("secret") or p.get("secret") or _looks_like_secret_context(st):
                out.append({"step_id": st.get("id"), "key": k, "confident": True,
                            "hint": "这一步往密码 / 验证码框打字，值是明文——导出、存模板、留版本快照时会自动换成凭据变量"})
            elif _looks_like_password_shape(v):
                out.append({"step_id": st.get("id"), "key": k, "confident": False,
                            "hint": "这一步的值形状像口令（大小写数字符号混排）——确认是密码的话，建议转成凭据变量"})
        # 同一步的 value 与 text **两个键都得看全**：browser.input 的口令装在 text 上，而录制转出来的
        # 密码步骤两个键都写——头一个键看完就收手，等于把另一个键上的明文原样放进导出件 / 模板 / 快照。
    return out


def redact_credentials(flow):
    """把高置信的明文口令步骤改写成 ${凭据N}，**同一次**补齐对应的 credential 变量声明。
    返回 (新流程, redacted)；redacted=[{step_id, key, var}]。低置信（仅形状像）一律不动值。
    ★ 改值与补变量必须原子成对：只改值不补变量的话，回滚 / 导入后 ${凭据N} 没人解析，
      runner.substitute 会把这串字面量当密码打进登录框——比失败更糟（静默错误）。"""
    hits = [h for h in scan_credential_shapes(flow) if h.get("confident")]
    if not hits:
        return flow, []
    new = json.loads(json.dumps(flow, ensure_ascii=False))  # 深拷贝：绝不就地改调用方的对象
    variables = new.get("variables")
    if not isinstance(variables, dict):
        variables = {}
    by_id = {s.get("id"): s for s in (new.get("steps") or []) if isinstance(s, dict)}
    redacted = []
    n = 0
    seen = {}   # (步骤 id, 原文) → 变量名：同一步里装着同一串明文的两个键（browser.input 的 value 与 text）
                # 共用一个变量——各给一个的话，同一个输入框要用户填两遍密码，那是白添麻烦。
    for h in hits:
        st = by_id.get(h["step_id"])
        if not isinstance(st, dict) or not isinstance(st.get("params"), dict):
            continue
        plain = st["params"].get(h["key"])
        var = seen.get((h["step_id"], plain))
        if var is None:
            n += 1
            var = "凭据" if n == 1 else "凭据%d" % n
            while var in variables:  # 重名一律另起（绝不覆盖用户已有的同名变量——那是丢数据）
                n += 1
                var = "凭据%d" % n
            variables[var] = {"type": "credential",
                              "desc": "自动脱敏：原值是明文口令，已从导出件 / 模板 / 版本快照中移除，运行前请填写",
                              "default": ""}
            seen[(h["step_id"], plain)] = var
        st["params"][h["key"]] = "${%s}" % var
        redacted.append({"step_id": h["step_id"], "key": h["key"], "var": var})
    if variables:
        new["variables"] = variables
    return new, redacted


class FlowStore:
    """流程存储——文件在 <数据根>/rpa/flows/ 下，每流程一个 JSON 文件。

    工作区隔离（2026-08-18·黑盒报告 BUG-17）：缺省（本机/管理员工作区 "admin"）沿用原目录——
    存量流程零迁移、本机单人体验分毫不变；其余工作区落到 rpa/workspaces/<工作区>/flows，
    跨工作区「猜 ID」只得到同形「流程不存在」，绝不越权读写。"""

    def __init__(self, app_data_root, workspace=""):
        self.root = app_data_root  # 保险库密钥在这里（续跑用的凭据要加密，见 resume_seal）
        ws = "".join(c for c in str(workspace or "") if c.isalnum() or c in "-_")[:64]
        if ws and ws != "admin":
            self.dir = Path(app_data_root) / "rpa" / "workspaces" / ws / "flows"
        else:
            self.dir = Path(app_data_root) / "rpa" / "flows"
        self.dir.mkdir(parents=True, exist_ok=True)

    def _file(self, flow_id):
        safe = "".join(c for c in str(flow_id) if c.isalnum() or c in "-_")[:64]
        if not safe:
            raise FlowStoreError("流程 ID 无效")
        return self.dir / f"{safe}.json"

    def create(self, flow, by_model=False):
        """创建新流程：名字门禁 → 校验 DSL → 分配 ID → 落盘。返回完整流程 dict。
        by_model＝步骤是模型写的。只认这个参数，传进来的流程里自带的同名字段一律不作数。"""
        flow.pop("steps_by_model", None)
        if by_model:
            flow["steps_by_model"] = True
        flow["name"] = check_flow_name(flow.get("name"))
        validate_flow(flow)
        flow["id"] = f"rpa_{int(time.time()*1000):x}_{os.urandom(3).hex()}"
        flow["status"] = "draft"
        flow["version"] = 1
        flow["created_at"] = int(time.time() * 1000)
        flow["updated_at"] = flow["created_at"]
        self._write(flow["id"], flow)
        return _attach_credential_hints(flow)

    def get(self, flow_id):
        """读取流程（含校验——从盘读出必须过 DSL 校验，杜绝脏数据）。"""
        try:
            flow = _read_flow(self._file(flow_id))
        except FileNotFoundError:
            return None
        return _attach_credential_hints(flow)

    def find_by_ref(self, ref):
        """按 ID 或名称找流程，返回**全部**匹配（主列表口径·未归档）。ID 精确命中只回那一条（含已归档——能不能跑由调用方判）。"""
        ref = str(ref or "").strip()
        if not ref:
            return []
        if ref.startswith("rpa_"):
            try:
                hit = self.get(ref)
            except FlowStoreError:
                hit = None  # 数据损坏按找不到处理（下面还有按名兜底）
            if hit:
                return [hit]
        return [f for f in self.list_all() if f.get("name") == ref or f.get("id") == ref]

    def resolve_ref(self, ref, prefer_published=False):
        """按 ID 或名称定位**唯一**一条流程：找不到回 None；同名多条抛 FlowRefAmbiguous（绝不悄悄取第一条）。
        prefer_published=True 给子流程 / 干跑这类没人可问的场合：同名里恰好一条已发布就用它（生产调度认的本来就是已发布版），
        老流程里按名字引用的子流程不因为多了一条同名草稿就被打断。"""
        hits = self.find_by_ref(ref)
        if len(hits) <= 1:
            return hits[0] if hits else None
        if prefer_published:
            pub = [f for f in hits if f.get("status") == "published"]
            if len(pub) == 1:
                return pub[0]
        raise FlowRefAmbiguous(ref, hits)

    VERSIONS_KEEP = 10

    def _versions_dir(self, flow_id):
        safe = "".join(c for c in str(flow_id) if c.isalnum() or c in "-_")[:64]
        d = self.dir / "_versions" / safe
        d.mkdir(parents=True, exist_ok=True)
        return d

    def _snapshot_version(self, flow):
        """把当前版本存进版本库（v<N>.json·保最近 VERSIONS_KEEP 版）。
        T163：落盘前过一次凭据脱敏——明文口令换成 ${凭据N} **并同步补上 credential 变量声明**
        （成对做，回滚出来的流程照样跑得起来，只是跑前在填参卡填一次密码，是等价路径不是能力削减）。"""
        try:
            snap, _ = redact_credentials(flow)
            snap = _drop_hints(snap)
            d = self._versions_dir(snap["id"])
            (d / f"v{snap['version']}.json").write_text(json.dumps(snap, ensure_ascii=False, indent=1), encoding="utf-8")
            vs = sorted(d.glob("v*.json"), key=lambda f: int(f.stem[1:]))
            for old in vs[:-self.VERSIONS_KEEP]:
                old.unlink(missing_ok=True)
        except Exception:  # noqa: BLE001 快照失败不连累保存
            pass

    def list_versions(self, flow_id):
        """版本清单（新→旧·当前版标 current）。"""
        flow = self.get(flow_id)
        if not flow:
            return []
        d = self._versions_dir(flow_id)
        out = []
        for vf in sorted(d.glob("v*.json"), key=lambda f: -int(f.stem[1:])):
            try:
                v = json.loads(vf.read_text(encoding="utf-8"))
                out.append({"version": v.get("version"), "updated_at": v.get("updated_at"),
                            "name": v.get("name"), "step_count": len(v.get("steps") or [])})
            except (json.JSONDecodeError, OSError, ValueError):
                continue
        if not out or out[0].get("version") != flow.get("version"):
            out.insert(0, {"version": flow.get("version"), "updated_at": flow.get("updated_at"),
                           "name": flow.get("name"), "step_count": len(flow.get("steps") or []), "current": True})
        else:
            out[0]["current"] = True
        return out

    def get_version(self, flow_id, version):
        """读某版快照全文（版本对比用·只读）。"""
        vf = self._versions_dir(flow_id) / f"v{int(version)}.json"
        if not vf.exists():
            # 当前版没快照过也能对比（拿现行文件）
            flow = self.get(flow_id)
            if flow and flow.get("version") == int(version):
                return flow
            return None
        try:
            return json.loads(vf.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, OSError):
            return None

    def rollback(self, flow_id, version):
        """回滚到指定版本：当前版先快照（回滚错了还能滚回来），目标版内容写回、版本号继续递增。"""
        flow = self.get(flow_id)
        if not flow:
            raise FlowStoreError(f"流程 {flow_id} 不存在")
        vf = self._versions_dir(flow_id) / f"v{int(version)}.json"
        if not vf.exists():
            raise FlowStoreError(f"没有版本 v{version} 的快照（版本库只保最近 {self.VERSIONS_KEEP} 版）")
        target = json.loads(vf.read_text(encoding="utf-8"))
        self._snapshot_version(flow)
        restored = {**target, "id": flow_id, "status": flow["status"],
                    "version": flow["version"] + 1, "updated_at": int(time.time() * 1000)}
        validate_flow(restored)
        self._write(flow_id, restored)
        return restored

    CHAIN_MAX_DEPTH = 3  # 链式触发最多自动串 3 层（防失控·与后端/引擎运行时同一上限：A 手动，B/C/D 自动）

    def _check_on_success(self, flow_id, target_id):
        """链式触发设置门禁（2026-08-18）：目标必须真实存在；不许绕圈（A→B→A 当场拒）；
        整条链不许超过 3 层自动触发（加上手动那个流程最多 4 个）。拒都拒中文，讲清是哪一环出的问题。"""
        try:
            target = self.get(target_id)
        except FlowStoreError:
            target = None
        if not target:
            raise FlowStoreError("要链到的流程不存在（可能已被删除）——请重新选一个")
        if target_id == flow_id:
            raise FlowStoreError("流程不能链到它自己（成功后再跑自己会停不下来）")
        if target.get("archived"):
            raise FlowStoreError(
                "要链到的流程「{}」已归档——归档的流程不会被自动触发；先到「已归档」里恢复它，或换一个目标".format(
                    target.get("name") or target_id))

        def _chain_len_from(fid):
            """从 fid 沿 on_success_flow 向后数这条链有几个流程（含 fid）。"""
            n = 0
            cur = fid
            seen_local = set()
            while cur and cur not in seen_local:
                seen_local.add(cur)
                n += 1
                try:
                    f = self.get(cur)
                except FlowStoreError:
                    f = None
                if not f:
                    break
                cur = f.get("on_success_flow") or ""
            return n

        # 来路深度（往上游最长走几步）。★2026-09-14 断案：旧写法是「按文件序第一个能走到 flow_id 的候选就当链头」——
        #   流程 id 带随机段（rpa_<毫秒>_<随机 hex>），文件序与链序无关：半路节点排在真链头前面时来路被算短，
        #   超深链就此漏过去（远端 3.12 腿两次实证：test_chain_depth_max_3「第 4 层该拒没拒」）。
        #   改成逆着「谁指到我」一步步往上游走到底（带 seen 防环），来路深度才不受 id 排序摆布。
        def _upstream_len(fid, seen=frozenset()):
            best = 0
            for cand in self.list_all():
                cid = cand.get("id")
                if (cand.get("on_success_flow") or "") == fid and cid not in seen:
                    sub = 1 + _upstream_len(cid, seen | {cid})
                    if sub > best:
                        best = sub
            return best

        # 设完这条后整链＝来路 + 自己 + 目标链（与旧口径等价且不再受 id 排序影响）
        total = _upstream_len(flow_id) + 1 + _chain_len_from(target_id)
        # 绕圈检测：从 target 向后走若回到 flow_id（或任何已在链上的）＝循环链
        _walk, _seen = target_id, set()
        names = []
        while _walk and _walk not in _seen:
            _seen.add(_walk)
            try:
                _f = self.get(_walk)
            except FlowStoreError:
                _f = None
            if not _f:
                break
            names.append(_f.get("name"))
            if _f.get("on_success_flow") == flow_id:
                raise FlowStoreError(
                    "这样设会绕成循环链（{}）——链式触发绝不许绕圈，请换一个目标或先断开其中一环".format(
                        " → ".join(names + [_f.get("name", "")])))
            _walk = _f.get("on_success_flow") or ""
        if total > self.CHAIN_MAX_DEPTH + 1:
            raise FlowStoreError(
                "这条链设上会有 {} 个流程串起来（最多 {} 层自动触发）——链太长容易失控，请精简后再设".format(
                    total, self.CHAIN_MAX_DEPTH))
        return target_id

    def update(self, flow_id, patch, by_model=False):
        """更新流程：读旧 → 合并 → 校验 → 版本+1 → 落盘。by_model＝这次的步骤是模型写的；用户在面板里改过步骤就算他自己的。"""
        flow = self.get(flow_id)
        if not flow:
            raise FlowStoreError(f"流程 {flow_id} 不存在")
        if flow["status"] == "archived":
            raise FlowStoreError("已归档的流程不能修改（复制为新流程再改）")
        if flow.get("archived"):
            raise FlowStoreError("这个流程已归档（收进「已归档」里了）——先恢复它再修改")
        # 不允许直接改 id/status/version/archived（归档走专用 archive/unarchive 口）
        for k in ("id", "status", "version", "archived", "steps_by_model"):
            patch.pop(k, None)
        # 步骤算谁写的：没动步骤（面板改名、整份写回）就照旧；动了就看这次是模型写的还是用户改的
        written_by_model = by_model or bool(flow.get("steps_by_model")) if patch.get("steps", flow.get("steps")) == flow.get("steps") else by_model
        # 分组字段归一（空串＝移出分组回「未分组」；脏值当场拒）
        if "group" in patch:
            g = _clean_group(patch.get("group"))
            if g:
                patch["group"] = g
            else:
                patch.pop("group")
                flow.pop("group", None)  # 清组：把旧值一并摘掉（merged 才不会带着旧组名回来）
        # 链式触发字段（2026-08-18·可选·老流程没有＝无链，兼容不迁移）：空值＝取消链；设值过三道门禁（存在/不绕圈/不超 3 层）
        if "on_success_flow" in patch:
            tgt = str(patch.get("on_success_flow") or "").strip()
            if tgt:
                patch["on_success_flow"] = self._check_on_success(flow_id, tgt)
            else:
                patch.pop("on_success_flow")
                flow.pop("on_success_flow", None)  # 取消链：旧值一并摘掉（merged 才不会带着旧链回来）
        # 输入变量的 patch 合同（2026-09-05 T161·前端编排器三处「整份写回」全靠这条）：
        #   带 variables      → 整块覆盖（用户在编排器里增/改/删变量，靠这一块落盘）
        #   带 variables: {}  → 清空（用户确实一个变量都不要了）
        #   不带 variables    → **原样保留旧值**（改名/分组/节奏/链式那些局部 patch 绝不误伤变量）
        # 改这条语义之前先改前端 RpaPanel.vue 的三处 apiPut，否则两头对不上。
        # dsl.validate_flow 不看 variables，脏值没人拦——这里当场拒，绝不让坏客户端把流程写脏。
        if "variables" in patch and not isinstance(patch["variables"], dict):
            raise FlowStoreError("输入变量必须是对象（变量名 → {desc/type/default}）")
        merged = {**flow, **patch, "updated_at": int(time.time() * 1000)}
        merged.pop("steps_by_model", None)
        if written_by_model:
            merged["steps_by_model"] = True
        merged["name"] = check_flow_name(merged.get("name"))
        validate_flow(merged)
        self._snapshot_version(flow)  # 先留底再改（版本历史·可回滚）
        merged["version"] = flow["version"] + 1
        self._write(flow_id, merged)
        return _attach_credential_hints(_drop_hints(merged))

    def transition(self, flow_id, new_status):
        """状态转移（走合法转移表·非法跳转拒绝）。"""
        flow = self.get(flow_id)
        if not flow:
            raise FlowStoreError(f"流程 {flow_id} 不存在")
        old = flow["status"]
        if new_status not in TRANSITIONS.get(old, set()):
            raise FlowStoreError(f"不允许从「{old}」直接跳到「{new_status}」（合法：{', '.join(TRANSITIONS.get(old, set())) or '终态不可再变'}）")
        flow["status"] = new_status
        flow["updated_at"] = int(time.time() * 1000)
        self._write(flow_id, flow)
        return flow

    def delete(self, flow_id):
        """删除流程（2026-08-19 用户定调放宽：没在正式跑的状态都能一步删——
        draft/testing/review/disabled/archived 皆可删，删前界面弹确认；
        唯独 published 必须先停用再删，防误删正在定时/链式跑的正式流程。
        收进「已归档」的流程无论生命周期状态都可删——归档本就是退出主列表的整理动作）。"""
        import shutil
        flow = self.get(flow_id)
        if not flow:
            return False
        if flow["status"] == "published" and not flow.get("archived"):
            raise FlowStoreError("已发布的流程不能直接删除——先停用（防误删正在定时/链式跑的正式流程），停用后即可删")
        self._file(flow_id).unlink(missing_ok=True)
        # 连带清干净这流程的运行账与版本底（2026-08-19：删了定义却留孤儿数据＝用户看不见也找不回，不是干净删除）
        try:
            shutil.rmtree(self._versions_dir(flow_id), ignore_errors=True)
        except Exception:  # noqa: BLE001 清底失败不拦删除
            pass
        for leftover in (self._runs_file, self._run_lock_file):
            try:
                leftover(flow_id).unlink(missing_ok=True)
            except Exception:  # noqa: BLE001
                pass
        return True

    # ── 流程归档（2026-08-18·整理用）：可选 archived 字段，与生命周期 status 互不相干。
    #    归档＝从主列表收进「已归档」，不删数据、随时可恢复；归档流程绝不被链式触发/
    #    运行/体检/概览统计波及。老流程没有该字段一律当「未归档」（兼容不迁移）。──
    def archive(self, flow_id):
        """归档流程：还被人链式指向时先拒（提示先解链或换目标），其余一键收进「已归档」。"""
        flow = self.get(flow_id)
        if not flow:
            raise FlowStoreError(f"流程 {flow_id} 不存在")
        if flow.get("archived"):
            raise FlowStoreError("这个流程已经在「已归档」里了")
        holders = [f.get("name") or f.get("id") for f in self.list_all()
                   if f.get("on_success_flow") == flow_id]
        if holders:
            raise FlowStoreError(
                "还有流程链式指向它（{}）——先把链解开或换个目标，再归档这个流程".format(
                    "、".join(str(h) for h in holders[:3])))
        flow["archived"] = True
        flow["updated_at"] = int(time.time() * 1000)
        self._write(flow_id, flow)
        return flow

    def unarchive(self, flow_id):
        """恢复归档：一键回主列表（只摘 archived 标，其余原样）。"""
        flow = self.get(flow_id)
        if not flow:
            raise FlowStoreError(f"流程 {flow_id} 不存在")
        if not flow.get("archived"):
            raise FlowStoreError("这个流程没被归档（就在主列表里）")
        flow.pop("archived", None)
        flow["updated_at"] = int(time.time() * 1000)
        self._write(flow_id, flow)
        return flow

    def list_all(self, status=None, archived=False):
        """列出流程（可按生命周期状态筛选）。缺省只列未归档（主列表口径）；
        archived=True 只列归档的（「已归档」筛选口径）。老流程没有 archived 字段＝未归档。"""
        out = []
        # Path.glob 可能把没有权限读取目录当成一个空列表。只跳过坏文件和扫描后被删掉的流程。
        with os.scandir(self.dir) as entries:
            files = sorted(self.dir / e.name for e in entries if os.path.normcase(e.name).endswith(".json") and e.is_file())
        for f in files:
            try:
                flow = _read_flow(f)
            except (FileNotFoundError, FlowStoreError):
                continue
            if bool(flow.get("archived")) == bool(archived) and (status is None or flow.get("status") == status):
                out.append(flow)
        return out

    def _write(self, flow_id, flow):
        """原子写：临时文件 → rename（走 D05 安全存储模式）。"""
        f = self._file(flow_id)
        tmp = f.with_suffix(".tmp")
        flow = _drop_hints(flow)  # T163：credential_hints 是派生提示，绝不落盘
        tmp.write_text(json.dumps(flow, ensure_ascii=False, indent=1), encoding="utf-8")
        tmp.replace(f)

    # ── 流程分享：导出 .owlflow.json / 导入（2026-08-18）──
    # 导出只带 name/variables/steps（+风险级别），不带 id/状态/运行账——分享的是「流程本身」；
    # 凭据型变量的 default 绝不导出（防密码随文件外泄），置空并在说明里注明。
    OWLFLOW_HEADER = "OwlAgent 流程文件·可直接导入"

    def export_owlflow(self, flow_id):
        """导出成可分享的 owlflow dict（凭据默认值置空）。"""
        flow = self.get(flow_id)
        if not flow:
            raise FlowStoreError(f"流程 {flow_id} 不存在")
        out = {
            "_owlflow": self.OWLFLOW_HEADER,
            "name": flow.get("name"),
            "risk_level": flow.get("risk_level", "low"),
        }
        variables = flow.get("variables")
        if isinstance(variables, dict) and variables:
            v2 = {}
            for k, spec in variables.items():
                s = dict(spec) if isinstance(spec, dict) else {"desc": str(spec)}
                if s.get("type") == "credential" and str(s.get("default") or ""):
                    s["default"] = ""  # 凭据默认值绝不外发
                    note = "（凭据默认值不随文件导出，导入后请重新填写）"
                    s["desc"] = (str(s.get("desc") or "") + note) if note not in str(s.get("desc") or "") else s.get("desc")
                v2[k] = s
            out["variables"] = v2
        out["steps"] = flow.get("steps")
        # T163：既有「凭据 default 置空」之后，再过一遍步骤里的明文口令（高置信才改·改值与补变量成对）
        out, redacted = redact_credentials(out)
        if redacted:
            out["_redacted"] = redacted  # 下划线前缀＝元信息；import_owlflow 的键白名单天然滤掉，不会进对方流程
        return out

    def import_owlflow(self, data):
        """导入一份 owlflow dict：先过 DSL 严格校验（不过抛中文错，绝不硬塞），
        名字与既有流程冲突自动加「（导入）」后缀，落成新草稿。返回新流程 dict。"""
        if not isinstance(data, dict):
            raise FlowStoreError("导入的内容必须是 JSON 对象（含 name 和 steps）")
        flow = {k: v for k, v in data.items() if k in ("name", "risk_level", "variables", "steps")}
        try:
            flow["name"] = check_flow_name(flow.get("name"))
        except FlowStoreError:
            raise FlowStoreError("导入的流程缺少有效名称（name）")
        try:
            validate_flow(flow)
        except DslError as e:
            raise FlowStoreError(f"导入的流程没过校验：{e}")
        names = {f.get("name") for f in self.list_all()}
        if flow["name"] in names:
            flow["name"] = flow["name"] + "（导入）"
        return self.create(flow)

    # ── 一键存为模板（2026-08-18·团队模板）：任何流程可存成模板，进「从模板创建」列表 ──
    # 与 .owlflow.json 导出互补：导出是发外人（文件），模板是留团队（库）。
    # 同一道安全闸：凭据型变量的 default 绝不进模板（防密码在模板库里沉淀），置空并在说明里注明。
    # 模板只带 name/variables/steps（+risk_level），不带分组/状态/运行账——模板讲「流程长什么样」不讲「它归哪搁哪」。
    CUSTOM_TPL_PREFIX = "tpl_custom_"

    @property
    def _tpl_dir(self):
        d = self.dir.parent / "templates"
        d.mkdir(parents=True, exist_ok=True)
        return d

    def _tpl_file(self, tpl_id):
        safe = "".join(c for c in str(tpl_id) if c.isalnum() or c in "-_")[:80]
        if not safe.startswith(self.CUSTOM_TPL_PREFIX):
            raise FlowStoreError("内置模板不能在这里改（只支持删除自定义模板）")
        return self._tpl_dir / f"{safe}.json"

    TPL_VISIBILITIES = ("all", "admin")

    @classmethod
    def _check_tpl_visibility(cls, visibility):
        """模板可见性只认 all（全员）/admin（仅管理员）——别的值一律中文如实拒。"""
        if visibility not in cls.TPL_VISIBILITIES:
            raise FlowStoreError("模板可见性只能是 all（全员可见）或 admin（仅管理员可见）")
        return visibility

    def save_as_template(self, flow_id, visibility="all", flow=None):
        """把流程存成团队模板：DSL 严格校验 → 抽 name/variables/steps → 凭据 default 置空 → 落盘。
        visibility：all=全员可见（默认）｜admin=仅管理员可见。返回模板 dict。
        flow 可由调用方传入（流程在工作区库、模板在团队库时两边不是同一个 store）。"""
        visibility = self._check_tpl_visibility(visibility)
        if flow is None:
            flow = self.get(flow_id)
        if not flow:
            raise FlowStoreError(f"流程 {flow_id} 不存在")
        tpl = {
            "id": f"{self.CUSTOM_TPL_PREFIX}{int(time.time()*1000):x}_{os.urandom(3).hex()}",
            "visibility": visibility,
            "name": flow.get("name"),
            "desc": f"由流程「{flow.get('name')}」存为模板（2026-08-18）",
            "risk_level": flow.get("risk_level", "low"),
            "created_at": int(time.time() * 1000),
        }
        variables = flow.get("variables")
        if isinstance(variables, dict) and variables:
            v2 = {}
            for k, spec in variables.items():
                s = dict(spec) if isinstance(spec, dict) else {"desc": str(spec)}
                if s.get("type") == "credential" and str(s.get("default") or ""):
                    s["default"] = ""  # 凭据默认值绝不进模板（防密码在模板库里沉淀）
                    note = "（凭据默认值不随模板保存，用模板创建后请重新填写）"
                    s["desc"] = (str(s.get("desc") or "") + note) if note not in str(s.get("desc") or "") else s.get("desc")
                v2[k] = s
            tpl["variables"] = v2
        tpl["steps"] = flow.get("steps")
        tpl, redacted = redact_credentials(tpl)  # T163：明文口令绝不在模板库里沉淀（改值与补变量成对）
        validate_flow(tpl)  # 模板同样过引擎 DSL 严格校验——存不进去的绝不收
        f = self._tpl_file(tpl["id"])
        f.write_text(json.dumps(tpl, ensure_ascii=False, indent=1), encoding="utf-8")
        return {**tpl, "redacted": redacted} if redacted else tpl

    def list_custom_templates(self, viewer_is_admin=False):
        """自定义模板清单（摘要·与内置模板同一摘要口径，多带 custom: True）。
        viewer_is_admin=False（普通用户）时，仅管理员可见（visibility=admin）的模板**整条不出现**
        （不是灰掉·是根本不给）；老模板没有 visibility 字段＝全员可见（兼容不迁移·读盘不补写）。"""
        out = []
        for f in sorted(self._tpl_dir.glob(f"{self.CUSTOM_TPL_PREFIX}*.json")):
            try:
                t = json.loads(f.read_text(encoding="utf-8"))
                if t.get("visibility", "all") == "admin" and not viewer_is_admin:
                    continue  # 仅管理员可见的模板对普通用户不存在
                out.append(self._tpl_summary(t))
            except (json.JSONDecodeError, OSError, DslError):
                continue  # 损坏文件跳过（不连累列表）
        return out

    @staticmethod
    def _tpl_summary(t):
        validate_flow(t)
        return {"id": t["id"], "name": t["name"], "desc": t.get("desc", ""),
                "risk_level": t.get("risk_level", "low"), "step_count": len(t.get("steps") or []),
                "variables": list((t.get("variables") or {}).keys()), "custom": True,
                "visibility": t.get("visibility", "all")}

    def get_custom_template(self, tpl_id, viewer_is_admin=False):
        """取自定义模板详情。仅管理员可见的模板对普通用户直接中文拒（防拿 ID 猜模板）。"""
        f = self._tpl_file(tpl_id)
        if not f.exists():
            return None
        try:
            t = json.loads(f.read_text(encoding="utf-8"))
            if t.get("visibility", "all") == "admin" and not viewer_is_admin:
                raise FlowStoreError("这个模板仅管理员可见")
            validate_flow(t)
            return t
        except (json.JSONDecodeError, DslError) as e:
            raise FlowStoreError(f"模板 {tpl_id} 数据损坏：{e}")

    def set_template_visibility(self, tpl_id, visibility):
        """改模板可见性（管理员专用口·权限闸在后端）：只改 visibility 一个字段，原子写，返回改后摘要。"""
        visibility = self._check_tpl_visibility(visibility)
        f = self._tpl_file(tpl_id)
        if not f.exists():
            raise FlowStoreError(f"模板 {tpl_id} 不存在")
        try:
            t = json.loads(f.read_text(encoding="utf-8"))
            validate_flow(t)
        except (json.JSONDecodeError, DslError) as e:
            raise FlowStoreError(f"模板 {tpl_id} 数据损坏：{e}")
        t["visibility"] = visibility
        tmp = f.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(t, ensure_ascii=False, indent=1), encoding="utf-8")
        tmp.replace(f)
        return self._tpl_summary(t)

    def delete_custom_template(self, tpl_id, viewer_is_admin=False):
        """删模板只删模板，绝不碰原流程。返回是否删到。
        仅管理员可见的模板普通用户删不得（看不见的更删不得·防猜 ID）。"""
        f = self._tpl_file(tpl_id)
        if not f.exists():
            return False
        try:
            t = json.loads(f.read_text(encoding="utf-8"))
            if t.get("visibility", "all") == "admin" and not viewer_is_admin:
                raise FlowStoreError("这个模板仅管理员可见")
        except json.JSONDecodeError as e:
            raise FlowStoreError(f"模板 {tpl_id} 数据损坏：{e}")
        f.unlink(missing_ok=True)
        return True

    # ── 同一条流程同时只跑一份：面板、对话、定时任务各在自己的进程里跑，靠这把文件锁互相知道 ──
    RUN_LOCK_WAIT_S = 3.0  # 刚点了停止，上一趟还要一两秒才退干净：等一等，不马上说「正在执行中」

    def _run_lock_file(self, flow_id):
        # 不放进工作区目录：账号改名要把那个目录整个搬走，Windows 上里面有文件开着就搬不动。流程编号不会重复，改名以后认的还是同一把锁。
        # 放在叫 logs 的目录里：备份和恢复都跳过这个名字（apps/backend/src/core/zip.ts）。Windows 上读正锁着的文件会出错，整份备份会跟着失败。
        return Path(self.root) / "rpa" / "logs" / "running" / (self._file(flow_id).stem + ".lock")

    @contextlib.contextmanager
    def running(self, flow_id):
        """执行期间占住这条流程。给出 True＝可以跑；False＝正在别处跑。只在执行的入口用，流程里调用子流程不经过这里。"""
        from .. import filelock
        ticket, free, give_up = None, True, time.monotonic() + self.RUN_LOCK_WAIT_S
        try:
            file = self._run_lock_file(flow_id)
            file.parent.mkdir(parents=True, exist_ok=True)
            while (ticket := filelock.try_lock(file)) is None and time.monotonic() < give_up:
                time.sleep(0.1)
            free = ticket is not None
        except OSError:
            pass  # 写不进、盘不支持文件锁：查不出有没有在跑，照常执行，不能因此跑不了流程
        with ticket or contextlib.nullcontext():
            yield free

    # ── 运行历史（对话侧 rpa_analyze_failure / 面板查最近执行 都靠它）──
    # 每流程一份 <数据根>/rpa/runs/<flow_id>.json，追加式、保最近 RUNS_KEEP 条、原子写、损坏重开新账绝不丢新记录。
    RUNS_KEEP = 20

    def _runs_file(self, flow_id, create=True):
        safe = "".join(c for c in str(flow_id) if c.isalnum() or c in "-_")[:64]
        if not safe:
            raise FlowStoreError("流程 ID 无效")
        runs_dir = self.dir.parent / "runs"
        if create:  # 只读的路子（查最近运行）不建目录：读就是读，不顺手改盘
            runs_dir.mkdir(parents=True, exist_ok=True)
        return runs_dir / f"{safe}.json"

    def _receipts_file(self, flow_id, create=False):
        safe = "".join(c for c in str(flow_id) if c.isalnum() or c in "-_")[:64]
        if not safe:
            raise FlowStoreError("流程 ID 无效")
        receipts_dir = self.dir.parent / "receipts"
        if create:
            receipts_dir.mkdir(parents=True, exist_ok=True)
        return receipts_dir / f"{safe}.json"

    @staticmethod
    def _receipt_key(node_id, idempotency_key):
        return json.dumps([str(node_id or ""), str(idempotency_key or "")], ensure_ascii=False)

    def successful_receipt(self, flow_id, node_id, idempotency_key):
        if not str(idempotency_key or "").strip():
            return None
        f = self._receipts_file(flow_id)
        if not f.exists():
            return None
        try:
            data = json.loads(f.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, OSError) as exc:
            raise FlowStoreError("成功回执读取失败，禁止自动重放") from exc
        if not isinstance(data, dict):
            raise FlowStoreError("成功回执格式损坏，禁止自动重放")
        receipt = data.get(self._receipt_key(node_id, idempotency_key))
        return dict(receipt) if isinstance(receipt, dict) and receipt.get("status") == "succeeded" else None

    def record_success_receipt(self, flow_id, node_id, idempotency_key, receipt):
        if not str(idempotency_key or "").strip():
            raise FlowStoreError("成功回执缺少 idempotency_key")
        if not isinstance(receipt, dict) or receipt.get("status") != "succeeded":
            raise FlowStoreError("只有核实成功的步骤才能写成功回执")
        f = self._receipts_file(flow_id, create=True)
        data = {}
        if f.exists() and f.stat().st_size:
            try:
                loaded = json.loads(f.read_text(encoding="utf-8"))
            except (json.JSONDecodeError, OSError) as exc:
                raise FlowStoreError("已有成功回执读取失败，禁止覆盖或自动重放") from exc
            if not isinstance(loaded, dict):
                raise FlowStoreError("已有成功回执格式损坏，禁止覆盖或自动重放")
            data = loaded
        slim = json.loads(json.dumps(receipt, ensure_ascii=False))
        for output in slim.get("outputs") or []:
            if isinstance(output, dict):
                output.pop("b64", None)
        slim["recorded_at"] = int(time.time() * 1000)
        data[self._receipt_key(node_id, idempotency_key)] = slim
        tmp = f.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        tmp.replace(f)

    def run_history_names(self):
        """有运行账的流程（按运行账文件名）：一次扫完运行账目录；目录还没有＝空集。只读、不建目录。
        流程列表逐条附「上次执行」时先拿它（2026-09-19）——没账的直接跳过，不再每个流程各建一次目录、各查一次盘
        （200 个流程＝400 次多余的磁盘操作，机器一忙列表就跟着慢）。"""
        try:
            with os.scandir(self.dir.parent / "runs") as it:
                return {e.name[:-5] for e in it if e.name.endswith(".json")}
        except OSError:
            return set()

    # 续跑要用的凭据不进 resume_vars：resume_sealed＝加密后的；resume_refill＝没能加密、续跑前要用户重新填的名字。
    # 旧版本把凭据明文也放在 resume_vars 里，照样能续跑。
    def resume_variables(self, run, flow=None, blank=True):
        """取出续跑要用的变量。返回 (变量, 还要填的变量名)。没有留底的凭据和这次问的 input，只有暂停处往后还用得到的才要填。
        不传 flow 就按 run 里的流程编号去取。blank＝开跑时就空着没填的凭据，后面用得到的也列上。"""
        from . import resume_seal
        values = dict(run.get("resume_vars") or {})
        opened, lost = resume_seal.unseal(self.root, run.get("run_id"), run.get("resume_sealed"))
        values.update(opened)
        refill = set(lost) | set(run.get("resume_refill") or [])
        if blank and self._asked_secret(run) is not None:
            # 老版本可能留下上一问的答案。必须由本人回答当前这一问，不能沿用旧值。
            values.pop("input", None)
            refill.add("input")
        if not refill and not (blank and run.get("paused_node_index") is not None):
            return values, []
        try:
            from .runner import _credential_names, refs_after  # 局部引用：绝大多数读记录的场合用不到
            flow = flow or self.get(run.get("flow_id"))
            used = refs_after(flow, run.get("paused_node_index"), values, self._sub_flow, run.get("paused_in"))
        except Exception:  # noqa: BLE001 流程没了或读不出来：说不准用不用得到，全都请用户填
            used = None
        if used is None:
            return values, sorted(refill)
        never = {n for n in _credential_names(flow) if values.get(n) in (None, "")} if blank else set()
        return values, sorted((refill | never) & used)

    def _sub_flow(self, ref):
        return self.resolve_ref(ref, prefer_published=True)

    @staticmethod
    def _asked_secret(run):
        """这条记录是不是停在「请人输入」：不是就返回 None；是就返回要的是不是密码、验证码。"""
        from .runner import asks_secret
        last = (run.get("steps") or [None])[-1]
        if not isinstance(last, dict) or last.get("kind") != "input.request":
            return None
        return last["input_secret"] if isinstance(last.get("input_secret"), bool) else asks_secret(last.get("detail"))

    def resume_secret_names(self, run):
        """这条记录里按凭据存的变量名（加密了的，和没有留底的）。续跑时接着当凭据，不靠重新猜。"""
        names = set(run.get("resume_sealed") or {}) | set(run.get("resume_refill") or [])
        asked = self._asked_secret(run)
        if asked is not None:
            names.discard("input")  # 旧记录里可能还存着上一问的密码
            if asked:
                names.add("input")
        return sorted(names)

    def _mask_vars(self, flow_id, runs, found=()):
        """旧记录里凭据变量可能是明文：换成 ***。只动 input_vars 和 resume_vars，别的内容一个字不改。
        found（见 record_run）里的，写下记录时还不知道它是凭据：填了同一个密码的别的变量、步骤说明和报错里的原文，也一起换。"""
        from . import hide
        from .runner import secret_names
        runs = [r for r in runs if isinstance(r, dict)]
        seen = {k for r in runs for key in ("input_vars", "resume_vars") for k in (r.get(key) or {})}
        if not seen:
            return
        try:
            names = secret_names(self.get(flow_id) or {}, seen, None, self._sub_flow)
        except Exception:  # noqa: BLE001 流程读不出来：没有声明可看，只认名字，不耽误记账
            names = secret_names({}, seen, None, None)
        names |= set(found)
        asked = {}  # 运行编号 → 最近一次停下来请人输入，要的是不是密码（同一趟续跑几次，编号不变）
        for run in runs:
            mine = names | {"input"} if asked.get(run.get("run_id")) else names
            words = {w for key in ("input_vars", "resume_vars") for k, v in (run.get(key) or {}).items() if k in found
                     for w in hide.words(v) if len(w) >= hide.SHORT}
            for key in ("input_vars", "resume_vars"):
                if isinstance(run.get(key), dict):
                    run[key] = {k: hide.MARK if (k in mine or str(v) in words) and v not in (None, "") else v for k, v in run[key].items()}
            if words:
                for step in run.get("steps") or []:
                    hide.record(step, words)
                run["error"] = hide.scrub(run.get("error") or "", words)
            if self._asked_secret(run) is not None:
                asked[run.get("run_id")] = self._asked_secret(run)

    def public_runs(self, flow_id, n):
        """给界面看的运行记录：凭据的明文和密文都不给出去。还等着续跑、又有凭据要重新填的，带上 resume_refill，界面据此弹填参卡。"""
        runs = [dict(r) for r in self.last_runs(flow_id, n=self.RUNS_KEEP) if isinstance(r, dict)]
        paused = self._really_ran(runs)
        for run in runs:
            waiting = run is paused and run.get("status") == "waiting"
            asked = self._asked_secret(run) if waiting else None
            flow = None
            if asked is False:  # 旧记录没写是否要遮挡，流程里还可能声明了 input 是凭据。
                from .runner import _credential_names
                try:
                    flow = self.get(flow_id)
                    asked = not flow or "input" in _credential_names(flow)
                except (FlowStoreError, OSError):
                    asked = True
            refill = self.resume_variables(run, flow, blank=waiting)[1]
            if asked is not None:
                # 流程可能在暂停后改过，按现在的步骤重查。人工输入单独问，不能混进密码补填卡。
                run["steps"][-1].update(input_secret=asked, input_required="input" in refill)
                refill = [name for name in refill if name != "input"]
            run.pop("resume_sealed", None)
            run.pop("resume_refill", None)
            if refill:
                run["resume_refill"] = refill
        self._mask_vars(flow_id, runs)
        return runs[-n:]

    def record_run(self, flow_id, run_dict, secrets=None, found=()):
        """把一次运行结果（RunResult.to_dict()）追加进运行历史，保最近 RUNS_KEEP 条。
        run_dict 里补记 flow_name（防流程被删后历史成无名账）。返回当前历史条数。
        secrets＝续跑要用的凭据（RunResult.resume_secrets()）：加密后才写；不传或加不了密，记录里只剩要重新填的名单。
        found＝进了子流程才认出来的凭据名（RunResult.found_secrets）：以前没认出来，旧记录里可能写着明文，这次一起换掉。"""
        f = self._runs_file(flow_id)
        runs = []
        try:
            if f.exists() and f.stat().st_size:
                data = json.loads(f.read_text(encoding="utf-8"))
                if isinstance(data, list):
                    runs = data
        except (json.JSONDecodeError, OSError):
            runs = []  # 历史账损坏 → 重开新账（新记录绝不丢）
        entry = dict(run_dict)
        entry.setdefault("flow_id", flow_id)
        entry.setdefault("recorded_at", int(time.time() * 1000))
        if secrets and entry.get("resume_refill"):
            from . import resume_seal
            entry["resume_sealed"], unsealed = resume_seal.seal(self.root, entry.get("run_id"), secrets)
            entry["resume_refill"] = sorted(set(entry["resume_refill"]) - set(secrets) | set(unsealed))
        if not entry.get("not_started"):  # 又真跑了一趟，前面的断点就都作废了（见 latest_run）：续跑用的凭据不再留
            olds = [r for r in runs if isinstance(r, dict)]
            for old in olds:
                for key in ("resume_sealed", "resume_refill", "ran_again"):
                    old.pop(key, None)
            self._mask_vars(flow_id, olds, found)
        runs.append(entry)
        runs = runs[-self.RUNS_KEEP:]
        self._save_runs(f, runs)
        return len(runs)

    @staticmethod
    def _save_runs(f, runs):
        tmp = f.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(runs, ensure_ascii=False), encoding="utf-8")
        tmp.replace(f)

    def leave_breakpoint(self, flow_id):
        """马上要跑第一步了，先在停着的那条记录上写明「又跑过了」，续跑用的凭据也不留。正常跑完记账时会去掉。
        引擎跑到一半没了就来不及记账：没有这一笔，再点继续会从老地方开始，把做过的步骤重做一遍。"""
        runs = self.last_runs(flow_id, n=self.RUNS_KEEP)
        ran = self._really_ran(runs)
        if ran and ran.get("status") == "waiting":
            ran["ran_again"] = True
            ran.pop("resume_sealed", None)
            ran.pop("resume_refill", None)
            self._save_runs(self._runs_file(flow_id), runs)

    def last_runs(self, flow_id, n=5, have=None):
        """最近 n 次运行记录（新的在后）。文件不存在/损坏 → []，绝不抛错连累调用方。
        have：run_history_names() 一次扫出的集合（批量列表用）——不在里面的直接回 []，不再逐个查盘。"""
        try:
            f = self._runs_file(flow_id, create=False)
            if have is not None and f.stem not in have:
                return []
            if not f.exists():
                return []
            data = json.loads(f.read_text(encoding="utf-8"))
            return data[-n:] if isinstance(data, list) else []
        except (json.JSONDecodeError, OSError, FlowStoreError):
            return []

    @staticmethod
    def _really_ran(runs):
        """最后一条真跑起来过的记录。带 not_started 的（不存在、已归档、续跑被拦下……）不算。"""
        return next((r for r in reversed(runs) if not r.get("not_started")), None)

    def cannot_resume(self, run, flow):
        """这次暂停为什么怎么点继续都接不上，只能重新执行。接得上返回空串。
        等着核对、等着重新填密码的，处理完还能接着跑，不算在这里。"""
        if run.get("paused_node_index") is None:
            return "上次暂停没留断点信息，请重新执行"
        if run.get("ran_again"):
            return "上次停下来以后又跑过，跑到一半断了。从原来的地方接着跑会把做过的步骤重做一遍，请核对做到了哪里，再重新执行"
        if run.get("paused_in") is None and self._lost_in_sub_flow(run):
            return "上次停在子流程里，旧版本没有记下停在子流程的第几步，请重新执行"
        changed = "上次停下来以后流程改过，原来停的位置对不上了，请重新执行"
        flows = [flow]
        for call in run.get("paused_in") or []:
            step = self._step_at(flows[-1], call["node"])
            ref = str((step.get("params") or {}).get("flow") or (step.get("params") or {}).get("name") or "").strip()
            now = self._find_sub_flow(ref)  # 改过名、重名分不清的查不到，不算改了：记录里有编号，照样接得上
            if step.get("kind") != "subprocess.call" or step.get("disabled") or str(step.get("id") or "") != call["id"] \
                    or (now and now.get("id") != call["flow"]):
                return changed
            flows.append(self._find_sub_flow(call["flow"]))
            if not flows[-1]:
                return "上次停在子流程里，那个子流程找不到了，请重新执行"
        i, last = int(run["paused_node_index"]), (run.get("steps") or [None])[-1]
        if i > len(flows[-1].get("steps") or []):
            return changed
        if isinstance(last, dict):  # 停下来的那一步：高危动作等批准的，批准后还要做它自己；其余的已经过去了
            here = i if last.get("status") == "waiting" and last.get("kind") not in ("approval.request", "input.request") else i - 1
            step = self._step_at(flows[-1], here)
            if (step.get("id", ""), step.get("kind")) != (last.get("id", ""), last.get("kind")):
                return changed
        if any((s or {}).get("kind") in ("loop.forEach", "loop.while") for f in flows for s in f.get("steps") or []):
            return "含「循环」的流程暂停后暂不支持续跑（循环语义会乱）——请把人工审批放在循环之外，或重新执行整个流程"
        return ""

    @staticmethod
    def _step_at(flow, i):
        steps = flow.get("steps") or []
        return steps[i] if 0 <= i < len(steps) and isinstance(steps[i], dict) else {}

    def _find_sub_flow(self, ref):
        try:
            return self._sub_flow(ref) if ref and "${" not in ref else None
        except FlowStoreError:
            return None

    @staticmethod
    def _lost_in_sub_flow(run):
        """旧版本停在子流程里时，记下的是子流程的步号，却没写明是子流程的。拿它当外层的步号接着跑，会漏掉步骤还报成功。
        旧记录里每步一条，调用子流程的那条写着它有几步，照着往后数，看最后一条是不是还在子流程里。数不清的也算是。"""
        left, inner = [], False  # left＝还没数完的每一层子流程各剩几步
        for step in run.get("steps") or []:
            while left and not left[-1]:
                left.pop()
            inner = bool(left)
            if inner:
                left[-1] -= 1
            if step.get("kind") == "subprocess.call" and step.get("status") == "succeeded":
                count = re.search(r"（(\d+) 步内联执行）$", str(step.get("detail") or ""))
                if not count:
                    return True
                left.append(int(count.group(1)))
        return inner

    def archived_inside(self, run):
        """停在子流程里、那个子流程后来归档了的，返回它的名字。恢复以后还能接着跑。"""
        subs = [self._find_sub_flow(call["flow"]) for call in run.get("paused_in") or []]
        return next((s.get("name") for s in subs if s and s.get("archived")), "")

    def last_shown(self, flow, have=None):
        """流程列表的「上次执行」：返回 (用哪条记录, 续跑被拦下的原因)。没跑过返回 (None, "")。
        续跑被拦下一次，流程还停在原处等着，也还接得上：仍按暂停的那条显示，不然「继续执行」就没了。其余照旧用最后一条。"""
        runs = self.last_runs(flow.get("id", ""), n=self.RUNS_KEEP, have=have)
        ran = self._really_ran(runs)
        if ran and ran is not runs[-1] and ran.get("status") == "waiting" and not self.cannot_resume(ran, flow):
            return ran, str(runs[-1].get("error") or "")
        return (runs[-1] if runs else None), ""

    def clear_runs(self, flow_id):
        """清空某流程的运行历史（流程本身不动）。返回是否清到。"""
        try:
            f = self._runs_file(flow_id)
            if f.exists():
                f.unlink()
                return True
            return False
        except (OSError, FlowStoreError):
            return False

    def last_failed_run(self, flow_id):
        """最近一次需要人看的运行（failed / waiting / timeout——等审批、等人工、长时间无进展被中断都算）。全成功 → None。
        T130：timeout 是新终态，漏了它＝流程被中断在半路却没人被提示去看，比「失败」还容易被忽略。"""
        for run in reversed(self.last_runs(flow_id, n=self.RUNS_KEEP)):
            if run.get("status") in ("failed", "waiting", "timeout"):
                return run
        return None

    def latest_run(self, flow_id):
        """最新一条**真跑起来过**的运行账（没有 → None）。续跑断点必须只认它（防旧 waiting 断点被重放·BUG-31）。
        T130：引擎级失败的账带 not_started（流程压根没起跑：不存在 / 已归档 / 权限不够 / 续跑被拒…）——
        它只进历史备查，绝不顶掉还等着续跑的暂停断点；否则「点了继续被拒一次」就把本来能接着跑的活埋了。"""
        return self._really_ran(self.last_runs(flow_id, n=self.RUNS_KEEP))

    def verify_pending(self, flow_id, action="confirm", started_at=None):
        """人工核对运行账的「待核对」步骤（诚实标记的人工收口·2026-08-18）。
        action=confirm：pending_check → verified（已核对）；action=reset：verified → pending_check（退回重核）。
        started_at 指定则只处理那一条运行账（单条核对入口·批量走同一方法不另造口径）；缺省处理该流程全部运行账。
        每条账的 unverified/verified 计数同步重算。返回 {"runs": 改动条数, "steps": 改动步数}。"""
        if action not in ("confirm", "reset"):
            raise FlowStoreError(f"未知核对动作「{action}」（合法：confirm / reset）")
        f = self._runs_file(flow_id)
        runs = []
        try:
            if f.exists() and f.stat().st_size:
                data = json.loads(f.read_text(encoding="utf-8"))
                if isinstance(data, list):
                    runs = data
        except (json.JSONDecodeError, OSError):
            runs = []
        changed_runs = 0
        changed_steps = 0
        for run in runs:
            if started_at is not None and run.get("started_at") != started_at:
                continue
            steps = run.get("steps") or []
            hit = False
            for st in steps:
                if not isinstance(st, dict):
                    continue
                if action == "confirm" and st.get("status") == "pending_check":
                    st["status"] = "verified"
                    st["verified_at"] = int(time.time() * 1000)
                    hit = True
                    changed_steps += 1
                elif action == "reset" and st.get("status") == "verified":
                    st["status"] = "pending_check"
                    st.pop("verified_at", None)
                    hit = True
                    changed_steps += 1
            if hit:
                changed_runs += 1
                pend = sum(1 for st in steps if isinstance(st, dict) and st.get("status") == "pending_check")
                verd = sum(1 for st in steps if isinstance(st, dict) and st.get("status") == "verified")
                if pend:
                    run["unverified"] = pend
                else:
                    run.pop("unverified", None)
                if verd:
                    run["verified"] = verd
                else:
                    run.pop("verified", None)
        if changed_steps:
            self._save_runs(f, runs)
        return {"runs": changed_runs, "steps": changed_steps}

    def annotate_last_run(self, flow_id, files):
        """给最近一次运行记录补记产物下载链接（后端把 b64 落盘成媒体文件后回填 url）。
        只改最后一条；任何失败都不抛（补记失败不连累主流程）。"""
        try:
            f = self._runs_file(flow_id)
            runs = []
            if f.exists() and f.stat().st_size:
                data = json.loads(f.read_text(encoding="utf-8"))
                if isinstance(data, list):
                    runs = data
            if not runs:
                return False
            runs[-1]["files"] = files
            self._save_runs(f, runs)
            return True
        except (json.JSONDecodeError, OSError, FlowStoreError):
            return False
