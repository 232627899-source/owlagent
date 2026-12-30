# -*- coding: utf-8 -*-
"""流程暂停时，续跑要用的凭据怎么存：加密后再进运行记录，绝不落明文。

· 密钥就是后端保险库的主密钥（数据根里的 .vault-key，见 apps/backend/src/core/vault.ts）。这里只读，绝不新建、绝不改写。
· 算法 AES-256-GCM。格式：v1:随机数:校验码:密文（后三段都是十六进制）。以后换算法就换版本号，不认识的版本按解不开处理。
· 每条密文绑定运行编号和变量名：挪到别的运行、别的变量上都解不开。
· 密钥读不到时不加密也不落明文，只把变量名交还给调用方，由它请用户续跑前重新填。
"""
import json
import os
import re
from pathlib import Path

VERSION = "v1"
_KEY_HEX = re.compile(r"[0-9a-fA-F]{64}")


def _read_key(file):
    text = file.read_text(encoding="utf-8").strip()
    return bytes.fromhex(text) if _KEY_HEX.fullmatch(text) else None


def _root_key(root):
    """一个数据根的主密钥，没有就是 None。口径与 vault.ts 相同：文件不在＝没有；文件在但读不了或内容坏了，才用备份。"""
    main = Path(root) / ".vault-key"
    try:
        key = _read_key(main)
        if key:
            return key
    except FileNotFoundError:
        return None
    except (OSError, ValueError):
        pass
    try:
        return _read_key(Path(root) / ".vault-key.bak")
    except (OSError, ValueError):
        return None


def _keys(root):
    """可用的密钥，先用流程库所在的数据根。便携版直接启动后端时，保险库在后端下发的那个数据根里，所以也看一眼。"""
    told = (os.environ.get("OWLAGENT_DATA_ROOTS") or "").split(os.pathsep)[0].strip()
    out = []
    for r in [root] + ([told] if told else []):
        key = _root_key(r)
        if key and key not in out:
            out.append(key)
    return out


def _cipher(key, nonce, run_id, name):
    from Cryptodome.Cipher import AES  # 用到才加载：列流程、看历史不为它多花时间

    c = AES.new(key, AES.MODE_GCM, nonce=nonce)
    c.update(json.dumps(["owlagent-rpa-resume", VERSION, str(run_id or ""), str(name)], ensure_ascii=False).encode("utf-8"))
    return c


def seal(root, run_id, secrets):
    """加密一批凭据。返回 (密文 {名字: 串}, 没能加密的名字)。"""
    keys = _keys(root) if secrets else []
    if not keys:
        return {}, sorted(secrets)
    sealed = {}
    for name, value in secrets.items():
        try:
            nonce = os.urandom(12)
            body, tag = _cipher(keys[0], nonce, run_id, name).encrypt_and_digest(
                json.dumps(value, ensure_ascii=False).encode("utf-8"))
            sealed[name] = ":".join((VERSION, nonce.hex(), tag.hex(), body.hex()))
        except Exception:  # noqa: BLE001 加不了密就当没有留底，绝不退回明文
            continue
    return sealed, sorted(n for n in secrets if n not in sealed)


def unseal(root, run_id, sealed):
    """解开一批密文。返回 (值 {名字: 值}, 解不开的名字)。"""
    values, lost = {}, []
    sealed = sealed if isinstance(sealed, dict) else {}
    keys = _keys(root) if sealed else []
    for name, text in sealed.items():
        for key in keys:
            try:
                version, nonce, tag, body = str(text).split(":")
                if version != VERSION:
                    break
                raw = _cipher(key, bytes.fromhex(nonce), run_id, name).decrypt_and_verify(
                    bytes.fromhex(body), bytes.fromhex(tag))
                values[name] = json.loads(raw.decode("utf-8"))
                break
            except Exception:  # noqa: BLE001 这把钥匙解不开就试下一把
                continue
        if name not in values:
            lost.append(name)
    return values, sorted(lost)
