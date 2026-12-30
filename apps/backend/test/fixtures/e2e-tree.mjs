import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [mode, reportDir, leafMode] = process.argv.slice(2);
const write = (name, value) => {
  const dest = path.join(reportDir, name);
  fs.writeFileSync(dest + '.tmp', JSON.stringify(value), 'utf8');
  fs.renameSync(dest + '.tmp', dest);
};
const identity = () => ({ pid: process.pid, ppid: process.ppid, reportedAt: Date.now() });

if (mode === 'root' || mode === 'middle') {
  write(`${mode}.json`, identity());
  const next = mode === 'root' ? 'middle' : leafMode;
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), next, reportDir, leafMode], {
    stdio: 'ignore',
    shell: false,
    windowsHide: true,
  });
  child.on('error', (error) => write(`${mode}-spawn-error.json`, { message: String(error) }));
  child.on('exit', (code, signal) => write(`${mode}-child-exit.json`, { code, signal }));
  setInterval(() => {}, 1000);
} else if (mode === 'http') {
  const server = http.createServer((_req, res) => res.end('p2-05'));
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    if (!address || typeof address === 'string') process.exit(2);
    write('http.json', { ...identity(), port: address.port });
  });
} else if (mode === 'chromium') {
  let server;
  try {
    const { chromium } = await import('playwright');
    const executablePath = process.env.OWLAGENT_TEST_CHROME?.trim() || undefined;
    server = await chromium.launchServer({ executablePath, headless: true, host: '127.0.0.1', port: 0 });
    write('browser-started.json', { ...identity(), browserPid: server.process().pid });
    const browser = await chromium.connect(server.wsEndpoint());
    const page = await browser.newPage();
    await page.setContent('<title>P2-05 real Chromium</title><p>real browser</p>');
    write('browser.json', {
      ...identity(),
      browserPid: server.process().pid,
      port: Number(new URL(server.wsEndpoint()).port),
      title: await page.title(),
      userAgent: await page.evaluate(() => navigator.userAgent),
    });
    setInterval(() => {}, 1000);
  } catch (error) {
    const message = String(error?.message ?? error);
    let stopError = '';
    if (server) {
      try { await server.kill(); } catch (err) { stopError = String(err); }
    }
    write('browser-error.json', {
      ...identity(), missingExecutable: !server && /Executable doesn't exist at/i.test(message),
      message: stopError ? message + ' / 清理浏览器失败：' + stopError : message,
    });
    process.exit(2);
  }
} else {
  process.exit(2);
}
