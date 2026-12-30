import test from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns';
import http from 'node:http';
import net, { type LookupFunction } from 'node:net';
import type { AddressInfo } from 'node:net';
import { Headers, ProxyAgent, Response, type RequestInit } from 'undici';
import {
  assertPublicEndpoint,
  outboundFetch,
  outboundPolicyFor,
  type OutboundFetchOptions,
} from '../../src/core/outbound.js';
import { smartFetch } from '../../src/core/proxy.js';
import { assertPublicEndpoint as bigdataAssertPublicEndpoint } from '../../src/bigdata/store.js';

async function inPublicMode(run: () => void | Promise<void>): Promise<void> {
  const previousPublic = process.env.OWLAGENT_PUBLIC_MODE;
  const previousAllow = process.env.OWLAGENT_ALLOW_PRIVATE_ENDPOINTS;
  process.env.OWLAGENT_PUBLIC_MODE = '1';
  delete process.env.OWLAGENT_ALLOW_PRIVATE_ENDPOINTS;
  try {
    await run();
  } finally {
    if (previousPublic === undefined) delete process.env.OWLAGENT_PUBLIC_MODE;
    else process.env.OWLAGENT_PUBLIC_MODE = previousPublic;
    if (previousAllow === undefined) delete process.env.OWLAGENT_ALLOW_PRIVATE_ENDPOINTS;
    else process.env.OWLAGENT_ALLOW_PRIVATE_ENDPOINTS = previousAllow;
  }
}

function lookupReturning(addresses: Array<{ address: string; family: number }>, onCall?: () => void): LookupFunction {
  return (_hostname, options, callback) => {
    onCall?.();
    if (options.all) callback(null, addresses);
    else callback(null, addresses[0]?.address ?? '', addresses[0]?.family ?? 4);
  };
}

const publicLookup = lookupReturning([{ address: '93.184.216.34', family: 4 }]);

async function serve(handler: http.RequestListener) {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    server,
    port: (server.address() as AddressInfo).port,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

test('P1-03 私网字面在 DNS 与 fetch 前同步拒绝，smartFetch 使用同一策略', async () => {
  await inPublicMode(async () => {
    for (const request of [outboundFetch, smartFetch]) {
      let fetches = 0;
      let lookups = 0;
      const fetchImpl: OutboundFetchOptions['fetchImpl'] = async () => {
        fetches++;
        return new Response('{}');
      };
      await assert.rejects(
        request('http://127.0.0.1:6379/', {}, {
          fetchImpl,
          lookup: lookupReturning([{ address: '127.0.0.1', family: 4 }], () => { lookups++; }),
        }),
        /内网|本地/,
      );
      assert.equal(fetches, 0, '私网字面不得进入 fetch');
      assert.equal(lookups, 0, 'IP 字面不得再做 DNS');
    }
  });
});

test('P1-03 DNS 私网与公网/私网混合结果均在 fetch 前拒绝', async () => {
  await inPublicMode(async () => {
    for (const addresses of [
      [{ address: '127.0.0.1', family: 4 }],
      [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.8', family: 4 }],
      [{ address: '2606:4700:4700::1111', family: 6 }, { address: '::1', family: 6 }],
    ]) {
      let fetches = 0;
      await assert.rejects(
        outboundFetch('http://public.example/', {}, {
          lookup: lookupReturning(addresses),
          fetchImpl: async () => { fetches++; return new Response('{}'); },
        }),
        /内网|本地/,
      );
      assert.equal(fetches, 0, `混合结果必须整组拒绝：${JSON.stringify(addresses)}`);
    }
  });
});

test('P1-03 公网重定向到私网时第二跳零请求', async () => {
  await inPublicMode(async () => {
    const seen: string[] = [];
    await assert.rejects(
      outboundFetch('https://public.example/start', {}, {
        lookup: publicLookup,
        fetchImpl: async (url) => {
          seen.push(String(url));
          return new Response(null, { status: 302, headers: { Location: 'http://169.254.169.254/latest/meta-data/' } });
        },
      }),
      /内网|本地/,
    );
    assert.deepEqual(seen, ['https://public.example/start']);
  });
});

test('P1-03 HTTPS 重定向不得降级为 HTTP', async () => {
  await inPublicMode(async () => {
    let calls = 0;
    await assert.rejects(
      outboundFetch('https://public.example/start', {}, {
        lookup: publicLookup,
        fetchImpl: async () => {
          calls++;
          return new Response(null, { status: 302, headers: { Location: 'http://public.example/insecure' } });
        },
      }),
      /HTTPS|降级/,
    );
    assert.equal(calls, 1);
  });
});

test('P1-03 跨源重定向的秘密头为 0，安全协议头保留', async () => {
  await inPublicMode(async () => {
    let second: Headers | undefined;
    const response = await outboundFetch('https://public.example/start', {
      headers: {
        Accept: 'application/json',
        Authorization: 'Bearer secret',
        'Proxy-Authorization': 'Basic secret',
        Cookie: 'session=secret',
        'X-Api-Key': 'secret',
        'X-Account-ID': 'account-secret',
        'Mcp-Session-Id': 'session-secret',
        'X-Custom-Secret': 'secret',
      },
    }, {
      lookup: publicLookup,
      fetchImpl: async (url, init) => {
        if (String(url).endsWith('/start')) {
          return new Response(null, { status: 302, headers: { Location: 'https://other.example/final' } });
        }
        second = new Headers(init?.headers);
        return new Response('ok');
      },
    });
    assert.equal(response.status, 200);
    assert.ok(second);
    for (const name of ['authorization', 'proxy-authorization', 'cookie', 'x-api-key', 'x-account-id', 'mcp-session-id', 'x-custom-secret']) {
      assert.equal(second.get(name), null, `${name} 不得跨源转发`);
    }
    assert.equal(second.get('accept'), 'application/json');
  });
});

test('P1-03 同源 307 保留方法、请求体与会话/密钥头', async () => {
  await inPublicMode(async () => {
    let second: { headers: Headers; init?: RequestInit } | undefined;
    const response = await outboundFetch('https://public.example/start', {
      method: 'POST',
      headers: { Authorization: 'Bearer secret', 'Mcp-Session-Id': 'same-origin', 'Content-Type': 'application/json' },
      body: '{"jsonrpc":"2.0"}',
    }, {
      lookup: publicLookup,
      fetchImpl: async (url, init) => {
        if (String(url).endsWith('/start')) {
          return new Response(null, { status: 307, headers: { Location: '/final' } });
        }
        second = { headers: new Headers(init?.headers), init };
        return new Response('ok');
      },
    });
    assert.equal(response.status, 200);
    assert.equal(second?.init?.method, 'POST');
    assert.equal(second?.init?.body, '{"jsonrpc":"2.0"}');
    assert.equal(second?.headers.get('authorization'), 'Bearer secret');
    assert.equal(second?.headers.get('mcp-session-id'), 'same-origin');
  });
});

test('P1-03 直连在 HTTP 请求字节前核验真实 socket.remoteAddress', async () => {
  await inPublicMode(async () => {
    let requests = 0;
    const s = await serve((_req, res) => { requests++; res.end('must not arrive'); });
    try {
      await assert.rejects(
        outboundFetch(`http://public.example:${s.port}/`, {}, {
          lookup: publicLookup,
          connector: (options, callback) => {
            const socket = net.connect({ host: '127.0.0.1', port: Number(options.port) });
            let done = false;
            socket.once('connect', () => {
              if (done) return;
              done = true;
              callback(null, socket);
            });
            socket.once('error', (error) => {
              if (done) return;
              done = true;
              callback(error, null);
            });
          },
        }),
        /内网|本地/,
      );
      assert.equal(requests, 0, '真实连接落到环回时不得发出 HTTP 请求');
    } finally {
      await s.close();
    }
  });
});

test('P1-03 代理分支保留分流，代理的环回 socket 不被误当目标', async () => {
  await inPublicMode(async () => {
    let target = '';
    const s = await serve((req, res) => {
      target = req.url ?? '';
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('through proxy');
    });
    const proxy = new ProxyAgent(`http://127.0.0.1:${s.port}`);
    try {
      const response = await outboundFetch('http://public.example/resource?q=1', {}, {
        lookup: publicLookup,
        proxyDispatcher: proxy,
      });
      assert.equal(await response.text(), 'through proxy');
      assert.equal(target, 'http://public.example/resource?q=1');
    } finally {
      await proxy.close();
      await s.close();
    }
  });
});

test('P1-03 本机、管理员与显式环境开关保留私网；公开普通用户默认拒绝', async () => {
  const previousPublic = process.env.OWLAGENT_PUBLIC_MODE;
  const previousAllow = process.env.OWLAGENT_ALLOW_PRIVATE_ENDPOINTS;
  try {
    delete process.env.OWLAGENT_PUBLIC_MODE;
    delete process.env.OWLAGENT_ALLOW_PRIVATE_ENDPOINTS;
    assert.equal(outboundPolicyFor('user').allowPrivate, true);
    process.env.OWLAGENT_PUBLIC_MODE = '1';
    assert.equal(outboundPolicyFor('user').allowPrivate, false);
    assert.equal(outboundPolicyFor('admin').allowPrivate, true);
    process.env.OWLAGENT_ALLOW_PRIVATE_ENDPOINTS = '0';
    assert.equal(outboundPolicyFor('user').allowPrivate, false);
    process.env.OWLAGENT_ALLOW_PRIVATE_ENDPOINTS = '1';
    assert.equal(outboundPolicyFor('user').allowPrivate, true);
  } finally {
    if (previousPublic === undefined) delete process.env.OWLAGENT_PUBLIC_MODE;
    else process.env.OWLAGENT_PUBLIC_MODE = previousPublic;
    if (previousAllow === undefined) delete process.env.OWLAGENT_ALLOW_PRIVATE_ENDPOINTS;
    else process.env.OWLAGENT_ALLOW_PRIVATE_ENDPOINTS = previousAllow;
  }
});

test('P1-03 bigdata assertPublicEndpoint 兼容再导出同一个实现', async () => {
  assert.equal(bigdataAssertPublicEndpoint, assertPublicEndpoint);
  const original = dns.lookup;
  void original;
  assert.equal(bigdataAssertPublicEndpoint('http://127.0.0.1/').ok, false);
  assert.equal(bigdataAssertPublicEndpoint('https://example.com/').ok, true);
});
