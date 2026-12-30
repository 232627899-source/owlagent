'use strict';
// OwlAgent HTTPS front. The packaged backend must understand PROXY v1.
// Always preserve the original address for HTTP, WebSocket and SSE.
// Use OWLAGENT_HTTPS_NO_SPAWN=1 only with an existing PROXY-enabled backend.
const fs = require('fs');
const path = require('path');
const net = require('net');
const tls = require('tls');
const http = require('http');
const { spawn } = require('child_process');

const HERE = __dirname;
const BIND = process.env.OWLAGENT_HTTPS_BIND || '0.0.0.0';
const BACKEND_PORT = parseInt(process.env.OWLAGENT_PORT || '8787', 10);
const HTTPS_PORT = parseInt(process.env.OWLAGENT_HTTPS_PORT || '443', 10);
const HTTP_PORT = parseInt(process.env.OWLAGENT_HTTP_PORT || '80', 10);
const CERT_DIR = process.env.OWLAGENT_CERT_DIR || path.join(HERE, 'cert');
const CERT_CHECK_MS = Math.max(1000, parseInt(process.env.OWLAGENT_CERT_CHECK_MS || '30000', 10) || 30000);
const NODE = process.execPath;

const SUPERVISOR = path.join(HERE, 'app', 'scripts', 'supervisor.mjs');
const APP_DATA = process.env.OWLAGENT_APP_DATA || path.join(HERE, 'data', 'app');
const STOP_FLAG = path.join(APP_DATA, 'backend.stop');
const NO_SPAWN = String(process.env.OWLAGENT_HTTPS_NO_SPAWN || '') === '1';
const CERT_NAMES = ['fullchain.pem', 'cert.pem', 'certificate.pem', 'server.crt'];
const KEY_NAMES = ['privkey.pem', 'key.pem', 'private.key', 'private.pem', 'server.key'];

function log(m) { console.log('   ' + m); }

function pick(names) {
  for (let i = 0; i < names.length; i++) {
    const p = path.join(CERT_DIR, names[i]);
    try { if (fs.existsSync(p) && fs.statSync(p).size > 0) return p; } catch (e) {}
  }
  return null;
}

// createServer / setSecureContext validate cert and key together.
function loadCreds() {
  const certFile = pick(CERT_NAMES);
  const keyFile = pick(KEY_NAMES);
  if (!certFile || !keyFile) return null;
  const cert = fs.readFileSync(certFile);
  const key = fs.readFileSync(keyFile);
  return { certFile, cert, key };
}

// Certificate renewal: look at the cert folder now and then; swap in a new pair only when it is complete and valid.
function certSignature() {
  return CERT_NAMES.concat(KEY_NAMES).map(function (n) {
    try { const st = fs.statSync(path.join(CERT_DIR, n)); return n + ':' + st.size + ':' + st.mtimeMs; } catch (e) { return n + ':-'; }
  }).join('|');
}
const loadedSignature = certSignature();
let creds, server;
try {
  creds = loadCreds();
  if (creds) server = tls.createServer({ cert: creds.cert, key: creds.key }, forward);
} catch (e) {
  log('[cert] the certificate / private key could not be used: ' + e.message);
  log('[cert] make sure privkey.pem is the key that belongs to fullchain.pem.');
  process.exit(2);
}
if (!creds) {
  console.log('');
  log('[cert] No SSL certificate found in: ' + CERT_DIR);
  log('[cert] Put your certificate files there, named:');
  log('[cert]     fullchain.pem   (certificate / full chain)');
  log('[cert]     privkey.pem     (private key)');
  log('[cert] See cert/README.txt.');
  process.exit(2);
}

function startBackend() {
  if (NO_SPAWN) return;
  if (!fs.existsSync(SUPERVISOR)) {
    log('[backend] missing app/scripts/supervisor.mjs');
    process.exit(3);
  }
  if (process.env.OWLAGENT_HTTPS_MANUAL === '1') fs.rmSync(STOP_FLAG, { force: true });
  if (fs.existsSync(STOP_FLAG)) process.exit(0);
  setInterval(() => { if (fs.existsSync(STOP_FLAG)) process.exit(0); }, 1000).unref();
  if (process.env.OWLAGENT_HTTPS_REUSE_BACKEND === '1') return;
  const env = {
    ...process.env, OWLAGENT_HOST: '127.0.0.1', OWLAGENT_PORT: String(BACKEND_PORT),
    OWLAGENT_LAUNCHER: 'https', OWLAGENT_PUBLIC_MODE: '1', OWLAGENT_APP_DATA: APP_DATA,
    OWLAGENT_PROXY_PROTOCOL: '1', OWLAGENT_SECURE_COOKIES: '1',
  };
  const sup = spawn(NODE, [SUPERVISOR], { env, stdio: 'ignore', windowsHide: true });
  sup.once('error', err => { log('[backend] ' + err.message); process.exit(3); });
  sup.once('exit', code => { if (code !== 0) process.exit(1); });
}

function realClientLine(client) {
  const src = client.remoteAddress;
  const dst = client.localAddress;
  const fam = net.isIP(src);
  if (!fam || fam !== net.isIP(dst)) return null;
  return 'PROXY ' + (fam === 6 ? 'TCP6' : 'TCP4') + ' ' + src + ' ' + dst + ' ' + client.remotePort + ' ' + client.localPort + '\r\n';
}

// During a brief loss of the loopback listener, keep only untouched requests.
// TLS sockets stay paused, so request bodies are never copied into a JS queue.
const pending = new Map();
let recoveryTimer;
function releasePending(available) {
  clearTimeout(recoveryTimer);
  recoveryTimer = undefined;
  for (const [client, resume] of pending) {
    pending.delete(client);
    client.off('close', discard);
    if (!client.destroyed && !client.writableEnded) {
      if (available) resume();
      else unavailable(client);
    }
  }
}

function discard() { pending.delete(this); }

function awaitRecovery(client, resume) {
  // During startup or a sustained outage, tell clients to try again.
  if (!recoveryTimer || pending.size >= 64) return unavailable(client);
  pending.set(client, resume);
  client.once('close', discard);
}

// One health loop per outage, even when many browsers reconnect at once.
// Keep existing streams alive. Never replay a request that may have reached the app.
let readyGeneration = null;
async function waitForBackend(starting) {
  readyGeneration = null;
  if (!starting) recoveryTimer = setTimeout(() => releasePending(false), 1450);
  const deadline = Date.now() + 60000;
  while (!await probeBackend()) {
    if (starting && Date.now() >= deadline) {
      log('[https] no compatible backend on 127.0.0.1:' + BACKEND_PORT);
      process.exit(1);
    }
    await new Promise(resolve => setTimeout(resolve, starting ? 100 : 500));
  }
  readyGeneration = Symbol('ready'); // ignore late failures from earlier outages
  releasePending(true);
  log('[https] READY   https://' + BIND + ':' + HTTPS_PORT + '   ->   127.0.0.1:' + BACKEND_PORT);
}

function unavailable(client) {
  if (client.destroyed || client.writableEnded) return;
  client.resume();
  client.end('HTTP/1.1 503 Service Unavailable\r\nRetry-After: 1\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
    () => client.destroy());
}

function forward(client) {
  client.setNoDelay(true);
  client.on('error', () => client.destroy());
  // Browsers often preconnect without sending HTTP. Do not allocate a backend
  // socket until there are bytes to forward. This deadline never applies to SSE.
  const idle = () => client.destroy();
  client.setTimeout(60000, idle);
  client.once('readable', () => {
    client.setTimeout(0);
    client.off('timeout', idle);
    if (!client.readableLength || client.destroyed) return client.destroy();
    const line = realClientLine(client);
    if (!line) return client.destroy();
    function connect(canRetry) {
      if (client.destroyed || client.writableEnded) return;
      const current = readyGeneration;
      if (!current) return awaitRecovery(client, () => connect(canRetry));
      const up = net.connect(BACKEND_PORT, '127.0.0.1');
      const timer = setTimeout(() => up.destroy(new Error('backend connect timeout')), 750);
      const abort = () => up.destroy();
      let forwarding = false;
      client.once('close', abort);
      up.once('close', () => {
        clearTimeout(timer);
        client.off('close', abort);
      });
      up.once('error', error => {
        if (client.destroyed) return;
        // Never replay after handing even the first byte to the backend. A POST may be billable.
        if (forwarding || up.bytesWritten) return client.destroy();
        if (readyGeneration === current) {
          log('[https] backend connection failed before forwarding (' + (error.code || 'timeout') + '), rechecking');
          void waitForBackend(false);
        }
        if (!canRetry) return unavailable(client);
        connect(false);
      });
      up.once('connect', () => {
        clearTimeout(timer);
        if (client.destroyed || up.destroyed) return up.destroy();
        client.setKeepAlive(true, 60000);
        up.setNoDelay(true);
        forwarding = true;
        up.write(line);
        client.pipe(up).pipe(client);
      });
    }
    connect(true);
  });
}

server.on('error', e => {
  log('[https] cannot listen on :' + HTTPS_PORT + ' -> ' + e.message);
  process.exit(e.code === 'EADDRINUSE' || e.code === 'EACCES' ? 3 : 1);
});
// Reserve the public port first. A failed bind must not clear the manual
// stop flag, launch a detached backend, or leave a redirect behind.
server.listen(HTTPS_PORT, BIND, async () => {
  startBackend();
  await waitForBackend(true);
  log('[https] certificate: ' + creds.certFile);
  if (process.platform === 'win32') log('[https] keep this window open = running.');

  let lastSig = loadedSignature, failedSig;
  setInterval(function () {
    const sig = certSignature();
    if (sig === lastSig) return;
    try {
      const next = loadCreds();
      if (!next) throw new Error('incomplete certificate pair');
      server.setSecureContext({ cert: next.cert, key: next.key });
      lastSig = sig;
      failedSig = undefined;
      creds = next;
      log('[cert] certificate reloaded (no restart needed): ' + next.certFile);
    } catch (e) {
      // Retry transient read failures but log a given broken pair only once.
      if (sig === failedSig) return;
      failedSig = sig;
      log('[cert] new certificate files are not usable yet (' + e.message + ') - keeping the current certificate.');
    }
  }, CERT_CHECK_MS);

  if (HTTP_PORT > 0) {
    const red = http.createServer(function (req, res) {
      const host = String(req.headers.host || '').replace(/:\d+$/, '');
      if (!/^(?:[a-z0-9.-]+|\[[\da-f:]+\])$/i.test(host) || !req.url.startsWith('/')) {
        res.writeHead(400);
        return res.end();
      }
      const port = HTTPS_PORT === 443 ? '' : ':' + HTTPS_PORT;
      res.writeHead(301, { Location: 'https://' + host + port + req.url });
      res.end();
    });
    red.on('error', e => log('[http] redirect unavailable: ' + e.message));
    red.listen(HTTP_PORT, BIND, function () {
      log('[http]  :' + HTTP_PORT + ' -> 301 redirect to https');
    });
  }
});

// Use the HTTP parser after the PROXY line so fragmented and chunked responses
// are handled identically. A nested "alive" or an unrelated app is not a match.
function probeBackend() {
  return new Promise(resolve => {
    let alive = false;
    const request = http.get({
      host: '127.0.0.1', port: BACKEND_PORT, path: '/api/health',
      createConnection() {
        const socket = net.connect(BACKEND_PORT, '127.0.0.1');
        socket.write('PROXY TCP4 127.0.0.1 127.0.0.1 1 ' + BACKEND_PORT + '\r\n');
        return socket;
      },
    }, response => {
      response.on('error', () => request.destroy());
      if (response.statusCode !== 200) return request.destroy();
      let body = '';
      response.setEncoding('utf8');
      response.on('data', part => {
        body += part;
        if (body.length > 1048576) request.destroy();
      });
      response.on('end', () => {
        try {
          const health = JSON.parse(body);
          alive = health.product === 'OwlAgent' && health.alive === true;
        } catch { /* malformed response; retry until the startup deadline */ }
      });
    });
    // Windows can take seconds to reject a connection to an empty local port.
    let timer = setTimeout(() => request.destroy(), 250);
    request.on('socket', socket => socket.once('connect', () => {
      clearTimeout(timer);
      timer = setTimeout(() => request.destroy(), 1500);
    }));
    request.on('error', () => request.destroy());
    request.on('close', () => { clearTimeout(timer); resolve(alive); });
  });
}
