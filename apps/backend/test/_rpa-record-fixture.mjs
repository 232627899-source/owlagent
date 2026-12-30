// 只由 _run-rpa-isolated.mjs 用 --import 载入隔离后端。验收脚本自己写 events.jsonl。
import cp from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

const given = new URL(import.meta.url).searchParams.get('root');
const root = given && realpathSync(given);
if (!root || path.dirname(root) !== realpathSync(tmpdir()) || !/^owl-e2e-rpa-iso-[a-z0-9]{6}$/i.test(path.basename(root))) {
  throw new Error('录制测试只能使用隔离启动器新建的临时目录');
}
const app = path.join(root, 'app');
function checkRoot(env) {
  if (!env?.OWLAGENT_APP_DATA || realpathSync(env.OWLAGENT_APP_DATA) !== app) {
    throw new Error('录制测试的数据目录与隔离启动器不一致');
  }
  for (const name of ['rpa', 'rpa/recording']) {
    if (lstatSync(path.join(app, name), { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error('录制测试目录不能是链接');
    }
  }
}
checkRoot(process.env);

// 保留 CLI、会话初始化、STOP、管道断开和收尾。模拟输入源不产生按键、点击、窗口或截图。
// 不替换 stdin，不提前读请求。引擎与后端之间的管道仍归原录制循环管理。
const fixture = String.raw`
import os, runpy
from owlagent_engine import cscreen, desktop_port
from owlagent_engine.rpa import capture

class EmptySource:
    def start(self): pass
    def stop(self): pass

class EmptyCapture:
    def __init__(self, source):
        self.events = []
    def record(self):
        if not os.path.isdir(os.environ["OWLAGENT_APP_DATA"]):
            raise SystemExit("isolated recording directory removed")
    def finish(self): pass

def status():
    ready = {key: {"ok": key == "record", "reason": "" if key == "record" else "isolated test"}
             for key in ("see", "act", "elements", "record", "panic")}
    return {"platform": desktop_port.platform_key(), "session": "isolated-test", "ready": ready,
            "permissions": [], "problems": [], "authorize_app": ""}

desktop_port.status = status
desktop_port.request_permission = lambda *args: {"ok": False, "error": "isolated test"}
cscreen.virtual_screen_bounds = lambda: (0, 0, 1280, 860)
capture._make_source = EmptySource
capture.DesktopCapture = EmptyCapture
runpy.run_module("owlagent_engine.cli", run_name="__main__", alter_sys=True)
`;

const spawn = cp.spawn;
cp.spawn = (...call) => {
  const [, args, options] = call;
  if (!Array.isArray(args) || !args.includes('owlagent_engine.cli') ||
      !(args.includes('record-loop') || args.includes('desktop-status'))) return spawn(...call);
  if (args[0] !== '-m' || args[1] !== 'owlagent_engine.cli' || args[2] !== 'rpa' ||
      !['record-loop', 'desktop-status'].includes(args[3]) || options?.shell) {
    throw new Error('无法识别录制测试的引擎命令，已拒绝启动');
  }
  checkRoot(options?.env ?? process.env);
  call[1] = ['-c', fixture, ...args.slice(2)];
  return spawn(...call);
};
syncBuiltinESMExports();

