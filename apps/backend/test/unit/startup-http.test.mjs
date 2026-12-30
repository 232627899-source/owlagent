import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('后台先启动时自检页等待完整的网页资源，补齐后用同一服务提供首页，锁文件为 null 也能探活', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-start-http-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^OWLAGENT_/i.test(k)));
  const dist = path.join(base, '.隐藏目录', '网页 (1)');
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'test/fixtures/startup-http.mjs', base], {
    cwd: fileURLToPath(new URL('../../', import.meta.url)), windowsHide: true, timeout: 80_000, encoding: 'utf8',
    env: {
      ...clean, HOME: base, USERPROFILE: base, LOCALAPPDATA: base, APPDATA: base, OWLAGENT_PUBLIC_MODE: '0',
      OWLAGENT_APP_DATA: path.join(base, 'app'), OWLAGENT_AGENT_DATA: path.join(base, 'agent'),
      OWLAGENT_FRONTEND_DIST: dist, OWLAGENT_AUTOSTART_DRYRUN: '1', OWLAGENT_NO_NANNY: '1', OWLAGENT_AUTOSTART_MM: '0',
    },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr.slice(-1200));
  assert.match(result.stdout, /^STARTUP_HTTP_OK$/m);
});
