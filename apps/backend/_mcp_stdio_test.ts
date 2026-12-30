/* 离线回归测试：probeStdioMcp（MCP stdio 真实客户端）——锁定 JSON-RPC 握手成功 + 列工具、
   超时兜底、崩溃/不存在命令兜底，且子进程必被清理无泄漏。
   运行：cd apps/backend && npx tsx _mcp_stdio_test.ts  （临时脚本，跑完即删，不进 dist） */
import { execSync } from 'node:child_process';
import { probeStdioMcp } from './src/mcp/stdio-client.js';

let ok = true;
function check(name: string, cond: boolean) {
  if (!cond) ok = false;
  console.log((cond ? 'PASS ' : 'FAIL ') + name);
}

/** 数当前残留的子进程数（用 node 跑 mock/无响应脚本时的进程），用于侦测泄漏。 */
function countLeakedChildren(): number {
  const needles = ['_mock_mcp_server.mjs', '__no_response__', '__hang__'];
  const matchLines = (out: string): number =>
    out.split(/\r?\n/).filter((l) => needles.some((n) => l.includes(n))).length;
  if (process.platform === 'win32') {
    // wmic 在新版 Windows 已弃用，改用 PowerShell CIM 清点命令行。
    try {
      const out = execSync(
        'powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \\"Name=\'node.exe\'\\" | Select-Object -ExpandProperty CommandLine"',
        { encoding: 'utf8' },
      );
      return matchLines(out);
    } catch {
      return -1;
    }
  }
  try {
    return matchLines(execSync('ps -eo args 2>/dev/null', { encoding: 'utf8' }));
  } catch {
    return -1;
  }
}

async function main() {
  // 1) ★ 成功路径：mock MCP server 握手成功、列出 3 个工具、serverInfo 正确。
  const good = await probeStdioMcp('node', ['_mock_mcp_server.mjs'], {}, 10000);
  check('★ stdio handshake ok', good.ok === true);
  check('toolCount = 3', good.toolCount === 3);
  check(
    'tool names correct',
    JSON.stringify(good.tools) === JSON.stringify(['echo', 'add', 'now']),
  );
  check(
    'serverInfo.name = mock-mcp',
    !!good.serverInfo && (good.serverInfo as { name?: string }).name === 'mock-mcp',
  );
  check('no error on success', good.error === undefined);

  // 2) 超时兜底：启动一个 node 进程但永不响应 stdin（挂起），短超时应返回 ok:false。
  const t0 = Date.now();
  const hang = await probeStdioMcp(
    'node',
    ['-e', 'process.stdin.resume(); /* __hang__ 永不响应，保持存活 */ setInterval(()=>{}, 1e9);'],
    {},
    1200,
  );
  const elapsed = Date.now() - t0;
  check('timeout → ok:false', hang.ok === false);
  check('timeout has error msg', !!hang.error && hang.error.includes('超时'));
  check('timeout respected (<5s)', elapsed < 5000);

  // 3) 崩溃/退出兜底：进程立刻退出且不走协议，应返回 ok:false。
  const crash = await probeStdioMcp(
    'node',
    ['-e', 'process.stderr.write("__no_response__ boom\\n"); process.exit(7);'],
    {},
    5000,
  );
  check('crash → ok:false', crash.ok === false);
  check('crash has error', !!crash.error);

  // 4) 不存在的命令兜底：spawn error，应返回 ok:false 不抛异常。
  const missing = await probeStdioMcp('this_command_does_not_exist_owlagent_xyz', [], {}, 3000);
  check('missing command → ok:false', missing.ok === false);
  check('missing command has error', !!missing.error);

  // 5) ★ 子进程无泄漏：等待潜在 SIGKILL 宽限后清点。
  await new Promise((r) => setTimeout(r, 1500));
  const leaked = countLeakedChildren();
  if (leaked < 0) {
    console.log('SKIP child-leak check (无法清点进程)');
  } else {
    check('★ no leaked child processes', leaked === 0);
  }

  console.log('ALL', ok ? 'PASS' : 'FAIL');
  process.exit(ok ? 0 : 1);
}

main().catch((e) => {
  console.error('test crashed', e);
  process.exit(1);
});
