# -*- coding: utf-8 -*-
"""门禁：工具注册表声明完备（第二份升级方案发布前检查表「高风险与动态能力均有声明」·2026-08-22 收口）。

每个注册工具都必须显式声明五要素：description / parameters / execute / danger / side_effect——
缺省值会被下游静默当成「无副作用·低风险」（能力目录/RPA 组装都按这份表展示与判定），
漏标副作用等于对使用者撒谎。本闸钉死：五要素一个不缺、danger 取值合法、side_effect 是布尔、
gated 若声明必须落在已知授权位里（写错授权位名＝该工具永远拿不到授权·悄悄不可用）。
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from owlagent_engine import tools  # noqa: E402


class TestToolRegistryCompleteness(unittest.TestCase):
    REQUIRED = ('description', 'parameters', 'execute', 'danger', 'side_effect')
    # 已知授权位全集（2026-08-22 实盘）：新增授权位必须有意识地加进这里（并接上对应的后端授予/引擎开关链），
    # 写错/生造授权位名＝该工具永远拿不到授权·悄悄不可用——本闸当场红。
    KNOWN_GATES = {
        '', None,
        'shell', 'browser', 'fs_read', 'fs_write', 'operate', 'operate_act',
        'sched', 'skill', 'bigdata', 'pro_dataset', 'doubao_search', 'rpa_status',
        'image', 'video', 'threed', 'music', 'speech',
        'media_fetch',  # 2026-09-25 取回成品（fetch_media_task）：四类媒体里有一路是能凭任务号取回的服务商才暴露（原 media_any「任一已配即暴露」·自检 F-05）
        'kb_search',  # 2026-09-21 干活中途查知识库：后端每轮随负载发检索票 kb_grant（cli_chat → kbsearch.set_kb_grant），票在才暴露两件工具
        'checkup',  # 2026-09-27 系统体检：后端只给管理员那一轮发体检的票 checkup_grant（cli_chat → set_checkup_grant），票在才暴露 system_checkup
    }

    def test_all_tools_declare_five_fields(self):
        missing = []
        for name, spec in tools.TOOLS.items():
            for field in self.REQUIRED:
                if field not in spec:
                    missing.append(f'{name} 缺 {field}')
        self.assertEqual(missing, [], '每个工具都必须显式声明五要素：\n' + '\n'.join(missing))

    def test_field_shapes(self):
        bad = []
        for name, spec in tools.TOOLS.items():
            if spec.get('danger') not in ('low', 'medium', 'high'):
                bad.append(f'{name} danger 取值非法：{spec.get("danger")!r}')
            if not isinstance(spec.get('side_effect'), bool):
                bad.append(f'{name} side_effect 必须是布尔（缺省会静默当 False·漏标副作用＝对使用者撒谎）')
            if spec.get('gated') not in self.KNOWN_GATES:
                bad.append(f'{name} gated 授权位未知：{spec.get("gated")!r}（写错名＝永远拿不到授权）')
            params = spec.get('parameters') or {}
            if params.get('type') != 'object':
                bad.append(f'{name} parameters.type 必须是 object')
        self.assertEqual(bad, [], '工具声明形状校验失败：\n' + '\n'.join(bad))

    def test_browser_side_effect_honest(self):
        """browser 能点击/提交表单——副作用必须诚实标 True（只读浏览动作照常是工具内部分流）。"""
        self.assertTrue(tools.TOOLS['browser']['side_effect'], 'browser 有写动作（点击/提交），side_effect 必须 True')
        self.assertEqual(tools.TOOLS['browser']['danger'], 'medium')


if __name__ == '__main__':
    unittest.main()
