"""长任务断点。仅复用本次作业、同一模型配置和权限范围内的完整产物。"""
import hashlib
import json
import os
from pathlib import Path
import re
import time
import uuid

from .execution_state import current_run_scope


def _tag(data):
    raw = json.dumps(data, sort_keys=True, ensure_ascii=False, separators=(",", ":"), default=str)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def scope(tools, providers):
    run = current_run_scope()
    # 上游密钥、知识库访问票和提示词都不写到索引里。
    models = [{field: p.get(field) for field in ("type", "baseURL", "model", "userParams", "reasoning")}
              for p in providers]
    # 没有作业号的命令行/插件调用可能共用工作区，只在明确的同一次执行中续用。
    job = str(tools._JOB_ID or "").strip() or str(getattr(run, "run_id", "") or "").strip()
    return _tag([job or uuid.uuid4().hex, models,
                 bool(tools._ALLOW_FS_READ), bool(tools._ALLOW_FS_WRITE), tools._kbsearch._KB_GRANT])


def linked(file):
    return file.is_symlink() or (hasattr(file, "is_junction") and file.is_junction())


def _snapshot(folder):
    """防止已删除的成品或后来放进去的文件在重放时被当成本次代码产物。"""
    result = []
    for path in sorted(folder.rglob("*")):
        if linked(path):
            raise OSError("子任务工作区包含链接，不复用")
        if path.name not in (".delegate-report.md", ".delegate-done") and path.is_file():
            stat = path.stat()
            result.append((str(path.relative_to(folder)), stat.st_size, stat.st_mtime_ns))
    return result


class Draft:
    def __init__(self, root, index, title, prompt, mode, identity):
        safe = re.sub(r'[\\/:*?"<>|\n\r\t]+', " ", title).strip()[:30].rstrip(". ") or f"任务{index + 1}"
        self.base = Path(root) / "子代理工作区"
        self.stem = f"{index + 1}-{safe}"
        self.key = _tag([identity, index, title, prompt, "code-v2" if mode == "code" else mode])
        self.title = title
        self.code = mode == "code"
        self.folder = None

    def _resume(self, folder, ttl):
        marker = folder / (".delegate-done" if self.code else "中间稿.md")
        if linked(folder) or linked(marker) or not marker.is_file():
            return
        if not 0 <= time.time() - marker.stat().st_mtime < ttl:
            return
        raw = marker.read_text(encoding="utf-8")
        if self.code:
            report = folder / ".delegate-report.md"
            if linked(report):
                return
            body = report.read_text(encoding="utf-8")
            if raw != _tag([self.key, body, _snapshot(folder)]):
                return
        else:
            header, _, rest = raw.partition("\n")
            if header != f"<!-- owlagent:{_tag([self.key, rest])} -->":
                return
            body = rest.removeprefix(f"# {self.title}\n\n")
        if not body.strip():
            return
        self.folder = folder
        try:
            os.utime(marker, None)
        except OSError:
            pass
        return body.strip()

    def prepare(self, ttl):
        """已占用的目录保持原样。重试在新目录执行，不删除上次的半成品。"""
        if linked(self.base):
            raise OSError("子代理工作区不能是链接")
        self.base.mkdir(parents=True, exist_ok=True)
        for n in range(256):
            suffix = "" if not n else f"-{self.key[:10]}-{n}"
            folder = self.base / (self.stem + suffix)
            try:
                folder.mkdir()
            except FileExistsError:
                if ttl:
                    try:
                        text = self._resume(folder, ttl)
                        if text:
                            return text
                    except (OSError, UnicodeError):
                        pass
                continue
            self.folder = folder
            return
        raise OSError("同名任务的工作目录过多，请先整理工作区")

    def save(self, text):
        if not self.folder or linked(self.base) or linked(self.folder):
            raise OSError("子任务工作目录已改变")
        body = text.replace("\r\n", "\n").replace("\r", "\n")
        if self.code:
            # 只有汇报和目录清单都完整后才发布完成标记。被中断的写入不能命中。
            with (self.folder / ".delegate-report.md").open("x", encoding="utf-8", newline="\n") as f:
                f.write(body)
            marker = _tag([self.key, body, _snapshot(self.folder)])
            with (self.folder / ".delegate-done").open("x", encoding="utf-8", newline="\n") as f:
                f.write(marker)
        else:
            rest = f"# {self.title}\n\n{body}"
            with (self.folder / "中间稿.md").open("x", encoding="utf-8", newline="\n") as f:
                f.write(f"<!-- owlagent:{_tag([self.key, rest])} -->\n{rest}")
