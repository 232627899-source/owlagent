# -*- coding: utf-8 -*-
import hashlib
import os
import shutil
import tempfile
import unittest
from pathlib import Path

from owlagent_engine import mediatools, procutil, screencut, tools, videoqa


class TestMediaToolRegistry(unittest.TestCase):
    def setUp(self):
        self.old_read = tools._ALLOW_FS_READ
        self.old_root = os.environ.get('OWLAGENT_FS_ROOT')
        self.tmp = tempfile.TemporaryDirectory(prefix='owl-media-registry-')
        self.workspace = Path(self.tmp.name) / 'workspace'
        self.workspace.mkdir()
        os.environ['OWLAGENT_FS_ROOT'] = str(self.workspace)
        tools._ALLOW_FS_READ = True

    def tearDown(self):
        tools._ALLOW_FS_READ = self.old_read
        if self.old_root is None:
            os.environ.pop('OWLAGENT_FS_ROOT', None)
        else:
            os.environ['OWLAGENT_FS_ROOT'] = self.old_root
        self.tmp.cleanup()

    def test_specs_and_execute_registration(self):
        self.assertIs(tools.TOOLS['probe_media']['execute'], mediatools.tool_probe_media)
        self.assertIs(tools.TOOLS['trim_video']['execute'], mediatools.tool_trim_video)
        openai_names = {item['function']['name'] for item in tools.tool_specs_openai()}
        response_names = {item['name'] for item in tools.tool_specs_responses()}
        self.assertIn('probe_media', openai_names)
        self.assertIn('trim_video', openai_names)
        self.assertIn('probe_media', response_names)
        self.assertIn('trim_video', response_names)

    def test_run_tool_probe_and_trim_real_six_to_five(self):
        original = Path('tests/_media_chain_artifacts/workspace/搬运机器人_6秒.mp4')
        source = self.workspace / 'source.mp4'
        if original.is_file():
            shutil.copyfile(original, source)
        else:
            # 导出的源码不带本机历史素材。用独立临时区里的真视频验探测、剪辑、读回与原片保护。
            if not videoqa.ffmpeg_tools_usable():
                self.skipTest("本机 ffmpeg/ffprobe 不可用")
            created = procutil.run([
                screencut._ffmpeg_bin(), "-nostdin", "-hide_banner", "-loglevel", "error",
                "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=10:duration=6",
                "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-an", str(source),
            ], capture_output=True, timeout=90)
            self.assertEqual(created.returncode, 0, procutil.decode_output(created.stderr)[-1000:])
        before = hashlib.sha256(source.read_bytes()).hexdigest()
        probe_text, probe_side = tools.run_tool('probe_media', {'source_path': 'source.mp4'})
        self.assertAlmostEqual(probe_side['media_probe']['duration_s'], 6.0, delta=0.2)
        self.assertIn('不代表内容或审美验收', probe_text)
        trimmed_text, trimmed_side = tools.run_tool('trim_video', {'source_path': 'source.mp4', 'seconds': 5})
        self.assertIsInstance(trimmed_text, str, trimmed_text)
        event = trimmed_side['video']
        output = Path(event['src_path'])
        self.assertTrue(output.is_file())
        probe = mediatools.tool_probe_media({'source_path': str(output)})['side']['media_probe']
        self.assertAlmostEqual(probe['duration_s'], 5.0, delta=0.25)
        self.assertEqual(hashlib.sha256(source.read_bytes()).hexdigest(), before)
        self.assertNotEqual(output, source)
        self.assertEqual(event['saved_path'], str(output))


if __name__ == '__main__':
    unittest.main()
