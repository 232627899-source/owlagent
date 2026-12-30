"""在同一个测试进程里运行一次性 RPA 命令，返回后恢复调用前的会话状态。"""
from contextlib import contextmanager
from unittest import mock

from owlagent_engine import csafety, tools


@contextmanager
def isolated_rpa_cli():
    # 保留真实 setter 和回放中的权限变化。急停状态是原地更新的字典，单独恢复内容。
    names = (
        "_UNATTENDED", "_ATTENDED", "_TASK_EVENT", "_DISABLED_TOOLS",
        "_ALLOW_BROWSER", "_ALLOW_FS_READ", "_ALLOW_FS_WRITE", "_ALLOW_SHELL",
        "_ALLOW_OPERATE", "_ALLOW_OPERATE_ACT",
    )
    state = {name: getattr(tools, name) for name in names}
    with mock.patch.multiple(tools, **state), mock.patch.dict(csafety._STOP):
        yield
