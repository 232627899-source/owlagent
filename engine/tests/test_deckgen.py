# -*- coding: utf-8 -*-
"""门禁：内置《通用培训课件生成程序》的桥（2026-10-22 用户拍板「植入后再改」）。

钉三件事：
  ① 可用性判定如实（没 node / 没依赖 / 没程序 → 明确说不可用，不假装）；
  ② 真调它出稿：pptx 能打开、主题名是它那套（Training Dark/Light）、页数对得上；
  ③ PPT 格式启用时 make_document 走它（主题名是它那套）；未启用时照旧走旧渲染器（Office Theme）；
  ④ PDF 资料解析保留文字和嵌入图片，依赖版本不低于安全修复版。

跑不了的环境（没装依赖）自动跳过，不制造假红。
"""
import base64
import io
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
import zipfile

from owlagent_engine import deckgen, doctools, pptformat

MD = '# 产品与报价培训\n\n## 产品\n\n卖什么\n\n### 三条产品线\n\n- JS-M3000\n- JS-T600\n- JS-R200\n'


def _pptx(args) -> bytes:
    """让 doctools 真出一份 pptx（这条路会走内置程序；测试里只用来验结构）。"""
    r = doctools.tool_make_document(dict({'format': 'pptx', 'with_images': False}, **args))
    return base64.b64decode(r['side']['file']['b64'])


def _theme_name(data: bytes) -> str:
    z = zipfile.ZipFile(io.BytesIO(data))
    x = z.read('ppt/theme/theme1.xml').decode('utf-8', 'ignore')
    i = x.find('name="')
    return x[i + 6:i + x[i + 6:].find('"') + 6] if i >= 0 else ''


class TestDeckgen(unittest.TestCase):
    def setUp(self):
        pptformat.reset_ppt_format()
        self._old_fs = os.environ.get('OWLAGENT_FS_ROOT')
        os.environ['OWLAGENT_FS_ROOT'] = tempfile.mkdtemp(prefix='owl-deckgen-test-')

    def tearDown(self):
        pptformat.reset_ppt_format()
        # 别把测试用的文件根漏给后面的用例（真机上曾把 delegate 一串用例带红）
        if self._old_fs is None:
            os.environ.pop('OWLAGENT_FS_ROOT', None)
        else:
            os.environ['OWLAGENT_FS_ROOT'] = self._old_fs

    def test_node_found_without_path(self):
        """从桌面图标启动时 PATH 里没有 node：安装包自带的那份、后端指定的那份都要找得到，否则课件会悄悄换成旧排版。"""
        from pathlib import Path
        from unittest import mock
        from owlagent_engine import toolpaths

        with tempfile.TemporaryDirectory() as root:
            app = Path(root) / 'app'
            app.mkdir()
            exe = Path(root) / 'runtime' / 'node' / ('node.exe' if os.name == 'nt' else 'bin/node')
            exe.parent.mkdir(parents=True)
            exe.write_bytes(b'')
            exe.chmod(0o755)
            with mock.patch.object(deckgen, '_app_root', return_value=app), mock.patch.object(toolpaths, 'APP_ROOT', app), \
                    mock.patch.dict(os.environ, {'PATH': ''}):
                os.environ.pop('OWLAGENT_NODE', None)
                self.assertEqual(deckgen.node_exe(), str(exe))
                os.environ['OWLAGENT_NODE'] = os.path.realpath(sys.executable)
                self.assertEqual(deckgen.node_exe(), os.path.realpath(sys.executable))

    def _skip_if_unavailable(self):
        ok, why = deckgen.available()
        if not ok:
            self.skipTest('内置课件生成程序不可用：' + why)

    def test_sanitize_outline_drops_model_placeholders(self):
        md = ('## 客户为什么要买它\n版式：双栏\n01 …\n\n### 三个理由\n\n- 车位密\n- 通道窄\n…\n'
              '\n## 参数\n版本：xxx\nPART 05\n\n### 关键参数\n\n- 载重 2300kg\n')
        out = deckgen.sanitize_outline(md)
        for bad in ('版式', 'PART', '…', '版本：'):
            self.assertNotIn(bad, out, bad + ' 应被清掉')
        for keep in ('客户为什么要买它', '三个理由', '车位密', '载重 2300kg'):
            self.assertIn(keep, out, keep + ' 是真内容，必须保留')

    def test_plan_layouts_diversifies(self):
        """没人指定版式时，按内容挑不同的版式（同合适时挑用得最少的），整份才不单调。"""
        md = ('# 制度培训\n\n## 甲\n\n### 材料\n\n- 身份证：原件核对\n- 学历证书：原件核对\n- 离职证明：必须提供\n\n'
              '### 节奏\n\n- 第 1 周：入职引导\n- 第 1 个月：岗位培训\n- 第 3 个月：转正评估\n\n'
              '### 问答\n\n客户：忘打卡怎么办？\n我们：当天补签。\n\n'
              '### 红线\n\n- 禁止代打卡\n- 禁止虚假请假\n- 严禁泄露图纸\n\n'
              '### 请假类型\n\n- 事假：提前一天\n- 病假：当天报备\n- 年假：按工龄\n- 婚假：三天\n- 产假：按政策\n- 丧假：三天\n')
        out = deckgen.plan_layouts(md)
        names = set(re.findall(r'\{(卡片|表格|时间线|问答|清单|宫格|数字|流程|双栏|要点)\}', out))
        self.assertGreaterEqual(len(names), 4, '应挑出至少 4 种版式：%s' % names)
        self.assertIn('身份证', out)

    def test_plan_layouts_avoids_dominant(self):
        """整份只剩一两种版式时，避开花卡后要轮着用别的（要点/两栏/宫格），不是五页一个样。"""
        md = '# 培训\n\n## 甲\n\n' + ''.join(
            '### 第%d页\n\n' % i + ''.join('- 要点%d-%d：说明文字\n' % (i, j) for j in range(1, 5)) + '\n'
            for i in range(1, 6))
        out = deckgen.plan_layouts(md, avoid=('卡片',))
        names = set(re.findall(r'\{(要点|两栏要点|宫格|卡片|双栏)\}', out))
        self.assertGreaterEqual(len(names), 2, '避开花卡后应至少两种：%s' % names)
        self.assertNotIn('{卡片}', out)

    def test_page_reconciliation_uses_real_pages(self):
        """内置程序出稿时 _roles 曾一直是空表，56 页被报成「实际 0 页」——现在按成品真实页数对账。"""
        self._skip_if_unavailable()
        pptformat.set_ppt_format({'enabled': True, 'theme': 'light'})
        r = doctools.tool_make_document({'format': 'pptx', 'title': '页数对账',
                                         'content': '# 页数对账\n\n## 甲\n\n### 一\n\n- 要点\n\n### 二\n\n- 要点\n',
                                         'with_images': False, 'target_pages': 10})
        self.assertNotIn('实际 0 页', r['text'])
        m = re.search(r'实际 (\d+) 页', r['text'])
        self.assertIsNotNone(m, r['text'][:200])
        self.assertGreaterEqual(int(m.group(1) or 0), 3)

    def test_over_target_pages_says_stop(self):
        """超出目标页要明说「不要再加页」——真机 40 页的目标一路做到 56 页。"""
        self._skip_if_unavailable()
        pptformat.set_ppt_format({'enabled': True, 'theme': 'light'})
        r = doctools.tool_make_document({'format': 'pptx', 'title': '超页',
                                         'content': '# 超页\n\n## 甲\n\n### 一\n\n- 要点\n\n### 二\n\n- 要点\n',
                                         'with_images': False, 'target_pages': 2})
        self.assertIn('已超', r['text'])
        self.assertIn('不要再加页', r['text'])

    def test_image_on_table_page_moves_to_gallery(self):
        """同一页既有表格又有图时，程序只排表格、图会丢——图要挪到最后一页多图。"""
        self._skip_if_unavailable()
        from PIL import Image
        import io as _io

        b = _io.BytesIO()
        Image.new('RGB', (60, 40), (30, 90, 160)).save(b, 'PNG')
        from owlagent_engine import tools as _tools
        _tools.set_uploaded_image_roles(['data:image/png;base64,' + base64.b64encode(b.getvalue()).decode()],
                                        [{'role': 'product', 'name': '产品图'}])
        pptformat.set_ppt_format({'enabled': True, 'theme': 'dark'})
        r = doctools.tool_make_document({'format': 'pptx', 'title': '产品培训',
                                         'content': '# 产品培训\n\n## 产品\n\n### 现场与参数\n\n![现场](图1)\n\n| 机型 | 载重 |\n| --- | --- |\n| M1 | 2000kg |\n',
                                         'with_images': False})
        data = base64.b64decode(r['side']['file']['b64'])
        z = zipfile.ZipFile(io.BytesIO(data))
        texts = ''.join(z.read(n).decode('utf-8', 'ignore') for n in z.namelist() if n.startswith('ppt/slides/slide'))
        self.assertIn('更多现场与产品图', texts, '表格页上的图应挪到多图页')
        self.assertIn('机型', texts, '表格本身要保留')

    def test_unused_uploaded_images_get_a_gallery_page(self):
        """用户传了两张图、模型只用了一张：另一张要收口到最后一页多图页，不能白传。"""
        self._skip_if_unavailable()
        from PIL import Image
        import io as _io

        def _png(color):
            b = _io.BytesIO()
            Image.new('RGB', (60, 40), color).save(b, 'PNG')
            return b.getvalue()

        from owlagent_engine import tools as _tools
        a, b2 = _png((10, 80, 160)), _png((160, 60, 30))
        imgs = ['data:image/png;base64,' + base64.b64encode(a).decode(),
                'data:image/png;base64,' + base64.b64encode(b2).decode()]
        _tools.set_uploaded_image_roles(imgs, [{'role': 'product', 'name': '产品图'}, {'role': 'photo', 'name': '公司照片'}])
        pptformat.set_ppt_format({'enabled': True, 'theme': 'dark'})
        r = doctools.tool_make_document({'format': 'pptx', 'title': '产品培训',
                                         'content': '# 产品培训\n\n## 产品\n\n### 产品图\n\n![产品](图1)\n\n- 载重 2300kg\n',
                                         'with_images': False})
        data = base64.b64decode(r['side']['file']['b64'])
        z = zipfile.ZipFile(io.BytesIO(data))
        texts = ''.join(z.read(n).decode('utf-8', 'ignore') for n in z.namelist() if n.startswith('ppt/slides/slide'))
        self.assertIn('更多现场与产品图', texts, '没用上的上传图应有一页多图')

    def test_layout_triggers_need_majority(self):
        """一条里提了「禁止」不该把整页点成清单；四条红线才点。"""
        mixed = '## 甲\n\n### 普通卡片\n\n- 身份证：原件核对\n- 学历证书：原件核对\n- 离职证明：必须提供\n- 禁止代打卡\n'
        self.assertIn('{卡片}', deckgen.plan_layouts(mixed))
        self.assertNotIn('{清单}', deckgen.plan_layouts(mixed))
        red = '## 甲\n\n### 四条红线\n\n- 禁止代打卡\n- 禁止虚假请假\n- 严禁泄露图纸\n- 严禁收受回扣\n'
        self.assertIn('{清单}', deckgen.plan_layouts(red))

    def test_speaker_lines_become_bullets(self):
        """「客户：…」「我们：…」整行补成要点，程序才排得成话术对话（否则是纯文字页）。"""
        out = deckgen.sanitize_outline('客户：忘打卡怎么办？\n我们：当天找主管签字补。\n\n### 标题\n\n- 既有要点\n')
        self.assertIn('- 客户：忘打卡怎么办？', out)
        self.assertIn('- 我们：当天找主管签字补。', out)
        self.assertIn('### 标题', out)
        self.assertIn('- 既有要点', out)

    def test_sanitize_strips_bullet_numbering(self):
        """要点前自带的「1. /（2）/ 三、」编号要去掉——程序会自己加编号，不去就叠号。"""
        out = deckgen.sanitize_outline('- 1. 身份证\n- （2）学历证书\n- 三、离职证明\n- 1：银行卡\n- 交期：45 天\n- 第1步 打卡\n- 2300kg 载重\n')
        self.assertIn('- 身份证', out)
        self.assertIn('- 学历证书', out)
        self.assertIn('- 离职证明', out)
        self.assertIn('- 银行卡', out)
        self.assertIn('- 交期：45 天', out, '「交期：」是内容，不能删')
        self.assertIn('- 第1步 打卡', out, '「第1步」是内容，不能删')
        self.assertIn('- 2300kg 载重', out, '数字开头的正文不能删')

    def test_bullets_with_takeaway_get_points_layout(self):
        """有要点、只多一句「小结」时点「要点」——否则程序会优先排成大重点页，整份全是红块。"""
        md = '## 甲\n\n### 三条要点\n\n- 上班打卡\n- 下班打卡\n- 外勤定位\n\n小结：打卡是每天的事。\n'
        out = deckgen.plan_layouts(md)
        self.assertIn('{要点}', out)
        prose = '## 甲\n\n### 纯散文\n\n制度既约束员工，也约束公司怎么发工资。\n'
        self.assertNotIn('{', deckgen.plan_layouts(prose))

    def test_cover_subtitle_from_quote_or_short_line(self):
        """正文里写的 `> 副标题` 或 `## 之前的一句短话`，要真上封面（程序只认设置区的副标题）。"""
        self._skip_if_unavailable()
        for md in ('# 标题\n\n> 一句话副标题\n\n## 甲\n\n### 页\n\n- 要点\n',
                   '# 标题\n\n一句话副标题\n\n## 甲\n\n### 页\n\n- 要点\n'):
            d = deckgen.generate(md, title='标题', style='浅色科技')
            z = zipfile.ZipFile(io.BytesIO(d or b''))
            t = ''.join(re.findall(r'<a:t>([^<]*)</a:t>', z.read('ppt/slides/slide1.xml').decode('utf-8', 'ignore')))
            self.assertIn('一句话副标题', t, '封面上应看到副标题：%s' % t[:40])

    def test_short_paragraphs_become_bullets(self):
        """整页都是短句散段、没有要点时，补成要点——程序才能排要点/卡片，而不是一页纯文字。"""
        out = deckgen.sanitize_outline('### 一页散文\n\n第一句。\n第二句。\n第三句。\n\n小结：收口句不进要点。\n')
        self.assertIn('- 第一句。', out)
        self.assertIn('- 第三句。', out)
        self.assertIn('小结：收口句不进要点。', out)
        self.assertNotIn('- 小结：', out)

    def test_slide_count(self):
        """回执里的页数要读得准（读不出来返回 0，不影响交付）。"""
        self._skip_if_unavailable()
        d = deckgen.generate('# 标题\n\n## 甲\n\n### 一页\n\n- 要点\n', title='页数', style='浅色科技')
        self.assertIsNotNone(d)
        self.assertGreaterEqual(deckgen.slide_count(d or b''), 3)
        self.assertEqual(deckgen.slide_count(b'not a pptx'), 0)

    def test_rich_outline_gets_many_layouts(self):
        """一份有表/时间线/清单/话术/图/卡片的大纲，要出至少 5 种版式——防以后又把版式做单一了。"""
        self._skip_if_unavailable()
        from PIL import Image
        import io as _io

        b = _io.BytesIO()
        Image.new('RGB', (160, 100), (20, 120, 200)).save(b, 'PNG')
        md = ('# 代理商培训\n\n## 产品\n\n### 参数对照\n\n| 机型 | 载重 |\n| --- | --- |\n| M1 | 2000kg |\n| M2 | 2300kg |\n\n'
              '### 交付节点\n\n- 第 1 周：签合同\n- 第 2 周：排产\n- 第 4 周：发运\n\n'
              '### 四条红线\n\n- 禁止跨区报价\n- 禁止私改价格\n- 严禁泄露图纸\n- 严禁收受回扣\n\n'
              '### 客户常问\n\n- 客户：交期多久？\n- 我们：常规四周。\n\n'
              '### 现场图\n\n![现场](图片/pic-1.png)\n\n- 车库项目现场\n\n'
              '### 三档配置\n\n- 标准：够用\n- 增强：省人\n- 定制：按线\n')
        d = deckgen.generate(md, title='代理商培训', style='浅色科技', images={'pic-1.png': b.getvalue()})
        self.assertIsNotNone(d)
        names = {x[1] for x in deckgen.last_layouts()}
        self.assertGreaterEqual(len(names), 5, '版式应至少 5 种：%s' % names)

    def test_layout_report_parses(self):
        work = tempfile.mkdtemp(prefix='owl-deck-report-')
        os.makedirs(os.path.join(work, '输出'), exist_ok=True)
        with open(os.path.join(work, '输出', '检查报告.txt'), 'w', encoding='utf-8') as f:
            f.write('每一页用的版式：\n  第 4 页　材料　→ 表格（自动）\n  第 5 页　节奏　→ 时间线（指定）\n  第 6 页　现场　→ 图文（图在右）（指定）\n')
        rows = deckgen._read_layout_report(work)
        self.assertEqual(rows, [(4, '表格', '自动'), (5, '时间线', '指定'), (6, '图文（图在右）', '指定')])

    def test_layout_directive_attaches_to_heading(self):
        """模型写「版式：X」→ 挂到上一条标题成 `{X}`（参考程序认这个），不再被当占位符删掉。"""
        md = '## 入职与合同\n\n版式：表格\n\n### 材料清单\n\n- 身份证\n\n### 时间线\n\n版式：时间线\n\n- 第 1 周\n'
        out = deckgen.normalize_outline(md)
        self.assertIn('## 入职与合同 {表格}', out)
        self.assertIn('### 时间线 {时间线}', out)
        self.assertNotIn('版式：', out)
        self.assertIn('身份证', out)

    def test_sanitize_drops_icon_tokens(self):
        md = '- [图标 clock] 人工挪车：一人一车一趟\n- [图标bolt] 机器搬车\n- 【图标 shield】刮蹭\n'
        out = deckgen.sanitize_outline(md)
        self.assertNotIn('图标', out)
        for keep in ('人工挪车', '机器搬车', '刮蹭'):
            self.assertIn(keep, out, keep + ' 是真内容')

    def test_normalize_merges_tiny_chapters(self):
        many = '# 标题\n\n' + ''.join('## 第%d章\n\n### 页%d\n\n- 要点%d\n\n' % (i, i, i) for i in range(1, 13))
        out = deckgen.normalize_outline(many)
        parts = [l for l in out.splitlines() if l.startswith('## ')]
        self.assertLessEqual(len(parts), 6, '12 个小章应并成不超过 6 章（章节页进度条放得下）：%s' % parts)
        self.assertGreaterEqual(len(parts), 1)
        self.assertIn('要点1', out, '内容一个字都不能丢')
        self.assertIn('要点12', out)

    def test_validate_flags_placeholders_and_blank_pages(self):
        from pptx import Presentation
        from pptx.util import Inches
        prs = Presentation()
        sl = prs.slides.add_slide(prs.slide_layouts[6])
        box = sl.shapes.add_textbox(Inches(1), Inches(1), Inches(6), Inches(1))
        box.text_frame.text = '版式：双栏'
        buf = io.BytesIO()
        prs.save(buf)
        issues = deckgen.validate_pptx(buf.getvalue())
        self.assertTrue(any('占位符' in i for i in issues), issues)

        prs2 = Presentation()
        sl2 = prs2.slides.add_slide(prs2.slide_layouts[6])
        box2 = sl2.shapes.add_textbox(Inches(1), Inches(1), Inches(6), Inches(1))
        box2.text_frame.text = '正常一页'
        buf2 = io.BytesIO()
        prs2.save(buf2)
        self.assertEqual([i for i in deckgen.validate_pptx(buf2.getvalue()) if '占位符' in i], [])

    def test_pdf_ingest_keeps_text_and_embedded_image(self):
        self._skip_if_unavailable()
        lock = json.loads((deckgen.program_dir() / 'package-lock.json').read_text(encoding='utf-8'))
        for name, floor in {'pdfjs-dist': (6, 4, 299), 'sharp': (0, 35, 5), 'image-size': (2, 0, 4)}.items():
            version = lock['packages']['node_modules/' + name]['version']
            actual = tuple(int(part) for part in version.split('.'))
            self.assertGreaterEqual(actual, floor, name + ' 不得低于安全修复版')

        from PIL import Image
        from reportlab.lib.utils import ImageReader
        from reportlab.pdfgen import canvas

        work = tempfile.mkdtemp(prefix='owl-deck-pdf-ingest-')
        image = Image.new('RGB', (640, 480))
        pixels = image.load()
        for y in range(480):
            for x in range(640):
                pixels[x, y] = (x % 256, y % 256, (x + y) % 256)
        pdf = os.path.join(work, 'sample.pdf')
        writer = canvas.Canvas(pdf)
        writer.drawString(72, 720, 'PDF compatibility sentinel with enough text for extraction checks')
        writer.drawImage(ImageReader(image), 72, 220, width=320, height=240)
        writer.save()
        script = '''
const { ingest } = require(process.argv[1] + '/lib/ingest.js');
(async () => {
  const result = await ingest(process.argv[2], { log: () => {} });
  process.stdout.write(JSON.stringify(result));
})().catch((error) => { console.error(error); process.exit(1); });
'''
        run = subprocess.run([deckgen.node_exe() or 'node', '-e', script, str(deckgen.program_dir()), work],
                             check=True, capture_output=True, text=True, timeout=120)
        result = json.loads(run.stdout)
        self.assertIn('PDF compatibility sentinel', result['text'])
        self.assertEqual(result['warnings'], [])
        self.assertEqual(len(result['images']), 1, 'PDF 里的嵌入图片也要提取出来')
        self.assertTrue(os.path.isfile(os.path.join(work, result['images'][0]['file'])))

    def test_unavailable_message_is_honest(self):
        ok, why = deckgen.available()
        self.assertIsInstance(ok, bool)
        if not ok:
            self.assertTrue(why)

    def test_generate_dark_deck(self):
        self._skip_if_unavailable()
        data = deckgen.generate(MD, title='产品与报价培训', style='深色高级')
        self.assertIsNotNone(data)
        self.assertGreater(len(data), 20000)
        self.assertIn('Dark', _theme_name(data))

    def test_make_document_uses_embedded_program_when_enabled(self):
        self._skip_if_unavailable()
        pptformat.set_ppt_format({'enabled': True, 'theme': 'dark'})
        r = doctools.tool_make_document({'format': 'pptx', 'title': '产品', 'content': MD, 'with_images': False})
        data = base64.b64decode(r['side']['file']['b64'])
        self.assertIn('Dark', _theme_name(data), '启用 PPT 格式时应由内置程序出稿')

    def test_make_document_keeps_old_renderer_when_disabled(self):
        r = doctools.tool_make_document({'format': 'pptx', 'title': '产品', 'content': MD, 'with_images': False})
        data = base64.b64decode(r['side']['file']['b64'])
        self.assertNotIn('Training', _theme_name(data), '未启用时照旧走旧渲染器（零回归）')


    def test_light_logo_preserves_two_color_cutouts(self):
        """多色 LOGO 的白色负形不是白字，浅色底适配不能把负形填成深色。"""
        from PIL import Image, ImageDraw

        self._skip_if_unavailable()
        image = Image.new('RGBA', (120, 60), (0, 0, 0, 0))
        draw = ImageDraw.Draw(image)
        draw.rectangle((0, 0, 59, 59), fill=(46, 142, 170, 255))
        for y in (8, 20, 32, 44):
            draw.rectangle((0, y, 55, y + 3), fill=(255, 255, 255, 255))
        draw.rectangle((70, 10, 110, 50), fill=(12, 64, 85, 255))
        with tempfile.TemporaryDirectory(prefix='owl-light-logo-') as work:
            src = os.path.join(work, 'source.png')
            image.save(src)
            out = deckgen._logo_for_theme(src, os.path.join(work, 'light.png'), dark=False)
            with Image.open(out) as actual:
                self.assertEqual(actual.convert('RGBA').tobytes(), image.tobytes())

    def test_light_logo_still_converts_pure_white_artwork(self):
        """整张都是不透明纯白的 LOGO 在浅底上不可见，仍应转成深色而不是原样交付。"""
        from PIL import Image

        self._skip_if_unavailable()
        image = Image.new('RGBA', (80, 40), (0, 0, 0, 0))
        image.paste((250, 250, 250, 255), (10, 10, 70, 30))
        with tempfile.TemporaryDirectory(prefix='owl-white-logo-') as work:
            src = os.path.join(work, 'source.png')
            image.save(src)
            out = deckgen._logo_for_theme(src, os.path.join(work, 'light.png'), dark=False)
            with Image.open(out) as actual:
                self.assertEqual(actual.convert('RGBA').getpixel((20, 20)), (33, 43, 57, 255))
                self.assertEqual(actual.convert('RGBA').getpixel((0, 0)), (0, 0, 0, 0))

    def test_blue_logo_palette_and_cover_stay_blue(self):
        """单色 LOGO 的主题、封面背景与装饰必须跟随主色，不能另配橙红辅色。"""
        import colorsys
        from PIL import Image, ImageDraw
        from xml.etree import ElementTree as ET

        self._skip_if_unavailable()
        image = Image.new('RGBA', (120, 60), (0, 0, 0, 0))
        draw = ImageDraw.Draw(image)
        draw.rectangle((0, 0, 59, 59), fill=(46, 142, 170, 255))
        for y in (8, 20, 32, 44):
            draw.rectangle((0, y, 55, y + 3), fill=(255, 255, 255, 255))
        draw.rectangle((70, 10, 110, 50), fill=(12, 64, 85, 255))
        raw = io.BytesIO()
        image.save(raw, 'PNG')
        data = deckgen.generate(MD, title='蓝色品牌验收', style='浅色科技', logo_bytes=raw.getvalue())
        self.assertIsNotNone(data)
        with zipfile.ZipFile(io.BytesIO(data or b'')) as z:
            theme = z.read('ppt/theme/theme1.xml').decode('utf-8')
            match = re.search(r'<a:accent2>.*?<a:srgbClr val="([0-9A-Fa-f]{6})"', theme, re.S)
            primary_match = re.search(r'<a:accent1>.*?<a:srgbClr val="([0-9A-Fa-f]{6})"', theme, re.S)
            self.assertIsNotNone(match)
            self.assertIsNotNone(primary_match)
            self.assertEqual(match.group(1).upper(), primary_match.group(1).upper(), '单色 LOGO 的装饰色应直接等于主色，不再另配辅色')
            rgb = tuple(int(match.group(1)[i:i + 2], 16) / 255 for i in (0, 2, 4))
            hue = colorsys.rgb_to_hls(*rgb)[0] * 360
            self.assertTrue(175 <= hue <= 230, '蓝青 LOGO 的主色应保持蓝青同色系，实际色相 %.1f' % hue)

            pns = 'http://schemas.openxmlformats.org/presentationml/2006/main'
            ans = 'http://schemas.openxmlformats.org/drawingml/2006/main'
            rns = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
            layout = ET.fromstring(z.read('ppt/slideLayouts/slideLayout2.xml'))
            self.assertEqual(layout.find('{%s}cSld' % pns).attrib.get('name'), '封面')
            blip = layout.find('.//{%s}bg//{%s}blip' % (pns, ans))
            self.assertIsNotNone(blip)
            rid = blip.attrib['{%s}embed' % rns]
            rels = ET.fromstring(z.read('ppt/slideLayouts/_rels/slideLayout2.xml.rels'))
            target = next(rel.attrib['Target'] for rel in rels if rel.attrib.get('Id') == rid)
            bg_name = target.lstrip('/') if target.startswith('/') else os.path.normpath(os.path.join('ppt/slideLayouts', target)).replace(os.sep, '/')
            with Image.open(io.BytesIO(z.read(bg_name))) as bg:
                pixels = bg.convert('RGB').resize((320, 180)).tobytes()
        warm = sum(1 for r, g, b in zip(pixels[0::3], pixels[1::3], pixels[2::3]) if r > g + 5 and r > b + 20)
        cool = sum(1 for r, g, b in zip(pixels[0::3], pixels[1::3], pixels[2::3]) if b > r + 20 and b >= g)
        self.assertGreater(cool, 320 * 180 * 0.01, '封面应真实出现蓝色系装饰，而不只是主题里写一个颜色值')
        self.assertLess(warm, cool * 0.02, '蓝色 LOGO 的封面不应大面积偏橙红：warm=%d cool=%d' % (warm, cool))

    def _opens_without_powerpoint(self, path):
        """macOS / Linux 没有 PowerPoint 的自动化接口：用另一套独立的读取器打开，装了 LibreOffice 的再真转一次 PDF。"""
        from pathlib import Path
        from pptx import Presentation
        from owlagent_engine import office_runtime

        slides = Presentation(path).slides
        self.assertEqual(len(slides), 1)
        self.assertEqual([p.text for shape in slides[0].shapes if shape.has_text_frame for p in shape.text_frame.paragraphs],
                         ['第一段第二段'])
        if office_runtime.find_soffice():
            pdf = office_runtime.convert_to_pdf(Path(path), Path(path).parent)
            self.assertEqual(office_runtime.pdf_info(pdf)['pages'], 1)
            self.assertIn('第一段', ''.join(office_runtime.pdf_text_pages(pdf)[0]))

    def test_powerpoint_opens_normalized_deck(self):
        """PptxGenJS 多文本 run 产生重复段落属性时，规范化后须能被 PowerPoint 原生打开。"""
        from xml.etree import ElementTree as ET

        self._skip_if_unavailable()
        A = 'http://schemas.openxmlformats.org/drawingml/2006/main'
        with tempfile.TemporaryDirectory(prefix='owl-powerpoint-compat-') as work:
            raw_path = os.path.join(work, 'raw.pptx')
            script = (
                "const P=require(process.argv[1]+'/node_modules/pptxgenjs');"
                "(async()=>{const p=new P();const s=p.addSlide();"
                "s.addText([{text:'第一段'},{text:'第二段'}],{x:1,y:1,w:5,h:1});"
                "await p.writeFile({fileName:process.argv[2]});})()"
                ".catch(e=>{console.error(e);process.exit(1)});"
            )
            run = subprocess.run([deckgen.node_exe() or 'node', '-e', script, str(deckgen.program_dir()), raw_path],
                                 cwd=str(deckgen.program_dir()), capture_output=True, text=True, timeout=120)
            self.assertEqual(run.returncode, 0, run.stderr or run.stdout)
            with open(raw_path, 'rb') as f:
                raw = f.read()
            with zipfile.ZipFile(io.BytesIO(raw)) as z:
                paragraphs = ET.fromstring(z.read('ppt/slides/slide1.xml')).findall('.//{%s}p' % A)
                self.assertTrue(any(len(p.findall('{%s}pPr' % A)) > 1 for p in paragraphs), '应真实复现重复段落属性')
            data = deckgen._normalize_pptx_package(raw)
            with zipfile.ZipFile(io.BytesIO(data)) as z:
                self.assertIsNone(z.testzip())
                for name in z.namelist():
                    if name.endswith('.xml'):
                        for paragraph in ET.fromstring(z.read(name)).iter('{%s}p' % A):
                            self.assertLessEqual(len(paragraph.findall('{%s}pPr' % A)), 1, name)
                text = z.read('ppt/slides/slide1.xml').decode('utf-8')
                self.assertIn('第一段', text)
                self.assertIn('第二段', text)
            checked = os.path.join(work, 'checked.pptx')
            with open(checked, 'wb') as f:
                f.write(data)
            if os.name != 'nt':
                self._opens_without_powerpoint(checked)
                return
            command = (
                "$ErrorActionPreference='Stop';$app=$null;$p=$null;"
                # Office COM 用系统当前登录账号的配置根，临时 USERPROFILE 会导致有效文档也报 E_OUTOFMEMORY。
                # 只校正本次 PowerShell 子进程的这一项，临时文档、测试进程和 OwlAgent 的数据目录仍隔离。
                "$profileDir=[Environment]::GetFolderPath('UserProfile');"
                "if($profileDir){$env:USERPROFILE=$profileDir};"
                "$existing=@(Get-Process -Name POWERPNT -ErrorAction SilentlyContinue);"
                "try{$app=New-Object -ComObject PowerPoint.Application}catch{Write-Output '__NO_POWERPOINT__';exit 2}"
                "try{$p=$app.Presentations.Open($env:OWL_TEST_DECK,-1,0,0);"
                "Write-Output $p.Slides.Count}"
                "finally{"
                "if($p){$p.Close();[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($p)};"
                "if($app){if(!$existing.Count -and !$app.Presentations.Count -and !$app.Windows.Count){$app.Quit()};"
                "[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($app)}}"
            )
            # 文件名经环境传入，避免 PowerShell 把带空格和括号的目录解析为命令。
            # 只关闭本测试打开的文档，绝不退出原先就在运行的 PowerPoint。
            opened = subprocess.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', command],
                                    env={**os.environ, 'OWL_TEST_DECK': checked}, capture_output=True, timeout=90)
            if opened.returncode == 2:
                self.skipTest('本机没有可用的 Microsoft PowerPoint，原生打开验收未执行')
            self.assertEqual(opened.returncode, 0, (opened.stderr or opened.stdout).decode('gbk', 'replace')[-5000:])
            self.assertEqual(opened.stdout.decode('ascii', 'replace').strip(), '1', opened.stderr or opened.stdout)

    def test_oversize_probe_merges_before_first_render_without_losing_content(self):
        from unittest import mock
        from owlagent_engine import pptxgen, tools

        from PIL import Image

        pptformat.set_ppt_format({'enabled': True, 'theme': 'light'})
        image_buffer = io.BytesIO()
        Image.new('RGB', (2, 2), (0, 80, 160)).save(image_buffer, format='PNG')
        tools.set_uploaded_image_roles(['data:image/png;base64,' + base64.b64encode(image_buffer.getvalue()).decode()], [{'role': 'product', 'name': '产品图'}])
        self.addCleanup(tools.set_uploaded_image_roles, [], [])
        content = '# 标题\n\n' + ''.join('## 第%d章\n\n### 页%d\n\n- 要点%d\n\n' % (i, i, i) for i in range(1, 13))
        def probe(*_args, **kwargs):
            kwargs['role_sink'].extend(range(18))
            return b'probe'
        with mock.patch.object(pptxgen, 'markdown_to_pptx', side_effect=probe), \
             mock.patch.object(deckgen, 'available', return_value=(True, '')), \
             mock.patch.object(deckgen, 'generate', return_value=None) as generate, \
             mock.patch.object(doctools._t, 'split_sections_for_pages', side_effect=lambda text, _count: text), \
             mock.patch.object(doctools, '_save_draft_for_continue', return_value=''):
            doctools.tool_make_document({'format': 'pptx', 'title': '预算测试', 'content': content, 'target_pages': 10, 'with_images': False})
        actual = generate.call_args.args[0]
        expected = deckgen.normalize_outline(deckgen.sanitize_outline(content)).rstrip() + '\n\n### 更多现场与产品图 {多图}\n\n![产品图](图片/upload-1.png)\n'
        self.assertEqual(actual, expected)
        self.assertLessEqual(len([line for line in actual.splitlines() if line.startswith('## ')]), 6)
        self.assertIn('要点1', actual)
        self.assertIn('要点12', actual)

    def test_normal_size_probe_does_not_force_another_outline_merge(self):
        from unittest import mock
        from owlagent_engine import pptxgen

        pptformat.set_ppt_format({'enabled': True, 'theme': 'light'})
        def probe(*_args, **kwargs):
            kwargs['role_sink'].extend(range(2))
            return b'probe'
        with mock.patch.object(pptxgen, 'markdown_to_pptx', side_effect=probe), \
             mock.patch.object(deckgen, 'available', return_value=(True, '')), \
             mock.patch.object(deckgen, 'generate', return_value=None), \
             mock.patch.object(deckgen, 'normalize_outline', wraps=deckgen.normalize_outline) as normalize, \
             mock.patch.object(doctools._t, 'split_sections_for_pages', side_effect=lambda text, _count: text), \
             mock.patch.object(doctools, '_save_draft_for_continue', return_value=''):
            doctools.tool_make_document({'format': 'pptx', 'title': '预算测试', 'content': '## 短章\n\n### 短页\n\n- 要点', 'target_pages': 10, 'with_images': False})
        self.assertEqual(normalize.call_count, 0, '未明显超页时不能额外改变原有结构')


if __name__ == '__main__':
    unittest.main()