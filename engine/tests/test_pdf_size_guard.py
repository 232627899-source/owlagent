# -*- coding: utf-8 -*-
"""2026-10-18 审查（P2-6）：保留版式翻译原先把整份 PDF read_bytes 进内存，没有大小闸（read_file 那条路有 300MB 尺）。

本闸钉三件事：①默认上限 300MB 与 read_file 同口径；②超限给的是**人话＋两条等价路子**（拆页翻 / 抬上限），不是冷冰冰的拒绝；
③上限可由 OWLAGENT_PDF_MAX_MB 明确调整（能力不砍，只要求有意识）。"""
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))

from owlagent_engine import pdfops  # noqa: E402


class TestPdfSizeGuard(unittest.TestCase):
    def setUp(self) -> None:
        self._old = os.environ.get('OWLAGENT_PDF_MAX_MB')

    def tearDown(self) -> None:
        if self._old is None:
            os.environ.pop('OWLAGENT_PDF_MAX_MB', None)
        else:
            os.environ['OWLAGENT_PDF_MAX_MB'] = self._old

    def _file_of_mb(self, mb: float) -> Path:
        d = tempfile.mkdtemp(prefix='oa_pdfguard_')
        p = Path(d) / 'x.pdf'
        with open(p, 'wb') as f:
            f.write(b'%PDF-1.4\n')
            f.seek(int(mb * 1024 * 1024) - 1)
            f.write(b'\0')
        return p

    def test_default_limit_is_300mb(self) -> None:
        os.environ.pop('OWLAGENT_PDF_MAX_MB', None)
        self.assertEqual(pdfops._pdf_max_mb(), 300.0)

    def test_small_file_passes(self) -> None:
        p = self._file_of_mb(0.5)
        self.assertEqual(pdfops._pdf_size_guard(p), '')

    def test_oversize_is_told_how_to_continue(self) -> None:
        os.environ['OWLAGENT_PDF_MAX_MB'] = '1'
        p = self._file_of_mb(2)
        msg = pdfops._pdf_size_guard(p)
        self.assertIn('超过单次处理上限', msg)
        self.assertIn('拆成几份', msg, '必须给等价路子，不能只拒绝')
        self.assertIn('OWLAGENT_PDF_MAX_MB', msg, '抬升口要写清楚')

    def test_limit_can_be_raised(self) -> None:
        os.environ['OWLAGENT_PDF_MAX_MB'] = '5'
        p = self._file_of_mb(2)
        self.assertEqual(pdfops._pdf_size_guard(p), '')

    def test_bad_env_falls_back_to_default(self) -> None:
        os.environ['OWLAGENT_PDF_MAX_MB'] = 'not-a-number'
        self.assertEqual(pdfops._pdf_max_mb(), 300.0)


if __name__ == '__main__':
    unittest.main()
