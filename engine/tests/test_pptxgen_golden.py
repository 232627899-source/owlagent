# -*- coding: utf-8 -*-
"""2026-10-18：给 markdown_to_pptx 加一道**结构指纹**回归闸——为后续拆分那颗 5100 行巨函数做准备。

为什么不是整份字节的 sha：实测同一输入在「全局 Python」与「受控 venv」里整份 zip 字节不同（压缩/metadata 差异），
拿整份字节当指纹会在换机器/换环境时假红——正是那种逼人「关了这道闸」的红。

所以只钉**版式本体**：`ppt/presentation.xml` ＋ `ppt/theme/theme1.xml` ＋ 全部 `ppt/slides/slideN.xml`
（按名字排序后逐段喂进 sha256）。这几份是代码真正产出的东西：少一层缩进、取错默认值、表格少根线，都会变。
实测：全局 Python 与受控 venv 两边的结构指纹**完全一致**，可以安全当基线。

口径：三份指纹是**当前行为**的快照。将来有意改版式，改指纹要写清理由（与其它棘轮同规矩）。"""
import hashlib
import io
import os
import sys
import unittest
import zipfile

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))

from owlagent_engine import pptxgen  # noqa: E402

FIXTURES = {
    'simple': (
        '季度总结',
        '# 一、产品概述\n\n这是正文段落。\n\n## 1.1 三个特点\n\n- 甲\n- 乙\n- 丙\n',
        # R22.2 第 4 页三栏卡片每侧留白从 8% 调为 5%，去掉文本框重复内边距，避免中文短句的末字单独换行。
        'd4da754ac5e2eab48a70e44e130b407849fada16bbdd79939014cb256a542077',
    ),
    'table': (
        '报价单',
        '# 一、报价\n\n| 项目 | 金额 |\n|---|---|\n| 产品 A | 1200 |\n| 产品 B | 3400 |\n\n## 1.1 说明\n\n以上为含税价。\n',
        'db28092aaf13bdce1c1b5fbd80c1d90c4c3781eefd33d00899c587bbbc874b08',
    ),
    'long': (
        '长文',
        '# 一、背景\n\n' + ('这是一段用于压测版式的正文。' * 40) + '\n\n## 1.1 子标题\n\n- 要点一\n- 要点二\n',
        '4ef23349063b5b70c6b823fe19887eba3cfd360406d851897bcaa0354339af72',
    ),
}


def structural_sha(data: bytes) -> str:
    """只对「版式本体」取指纹：presentation / theme / 全部 slide（按名字排序）。"""
    z = zipfile.ZipFile(io.BytesIO(data))
    h = hashlib.sha256()
    for name in sorted(z.namelist()):
        if name in ('ppt/presentation.xml', 'ppt/theme/theme1.xml') or (name.startswith('ppt/slides/slide') and name.endswith('.xml')):
            h.update(name.encode('utf-8'))
            h.update(z.read(name))
    return h.hexdigest()


class TestPptxStructuralGolden(unittest.TestCase):
    def test_structure_matches_fingerprint(self) -> None:
        for name, (title, md, want) in FIXTURES.items():
            with self.subTest(name=name):
                got = structural_sha(pptxgen.markdown_to_pptx(title, md, style='deep'))
                self.assertEqual(
                    got, want,
                    '版式结构变了（%s）：拆分/重构必须保持结构一致；确属有意改版，请在 test_pptxgen_golden.py 里更新指纹并写明理由' % name,
                )

    def test_structure_is_stable(self) -> None:
        title, md, _ = FIXTURES['simple']
        self.assertEqual(
            structural_sha(pptxgen.markdown_to_pptx(title, md, style='deep')),
            structural_sha(pptxgen.markdown_to_pptx(title, md, style='deep')),
            '同一输入两次必须结构一致（否则指纹不可用）',
        )


if __name__ == '__main__':
    unittest.main()
