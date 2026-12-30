import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net, { type AddressInfo, type LookupFunction } from 'node:net';
import { Response } from 'undici';
import {
  assertPublicEndpoint,
  outboundFetch,
  type OutboundFetchOptions,
} from '../../src/core/outbound.js';

const blockedV6 = ['fe90::1', 'feb0::1', 'ff02::1'];

function lookupReturning(addresses: Array<{ address: string; family: number }>): LookupFunction {
  return (_hostname, options, callback) => {
    if (options.all) callback(null, addresses);
    else callback(null, addresses[0].address, addresses[0].family);
  };
}

test('IPv6 URL 分类覆盖完整链路本地与组播 CIDR，并保留 ULA、映射地址和公网对照', () => {
  for (const host of ['fe80::1', ...blockedV6, 'fc00::1', 'fd12:3456::1', '::ffff:127.0.0.1']) {
    assert.equal(assertPublicEndpoint(`http://[${host}]/`).ok, false, host);
  }
  for (const host of ['2606:4700:4700::1111', '2001:4860:4860::8888']) {
    assert.equal(assertPublicEndpoint(`http://[${host}]/`).ok, true, host);
  }
});

test('IPv6 mock DNS 在 fetch 前拒绝完整 CIDR，公网与显式内网能力保持可用', async () => {
  for (const address of [...blockedV6, 'fc00::1', '::ffff:127.0.0.1']) {
    let fetches = 0;
    await assert.rejects(outboundFetch('http://public.example/', {}, {
      allowPrivate: false,
      lookup: lookupReturning([{ address, family: 6 }]),
      fetchImpl: async () => { fetches++; return new Response('must not arrive'); },
    }), /内网|本地/);
    assert.equal(fetches, 0, address);
  }

  let publicFetches = 0;
  const publicResponse = await outboundFetch('http://public.example/', {}, {
    allowPrivate: false,
    lookup: lookupReturning([{ address: '2606:4700:4700::1111', family: 6 }]),
    fetchImpl: async () => { publicFetches++; return new Response('public'); },
  });
  assert.equal(await publicResponse.text(), 'public');
  assert.equal(publicFetches, 1);

  const privateResponse = await outboundFetch('http://private.example/', {}, {
    allowPrivate: true,
    lookup: lookupReturning([{ address: 'fe90::1', family: 6 }]),
    fetchImpl: async () => new Response('administrator allowed'),
  });
  assert.equal(await privateResponse.text(), 'administrator allowed');
});

test('IPv6 真实本地 socket 在 HTTP 字节前按 remoteAddress 拒绝，公网和管理员对照可用', async () => {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url || '');
    res.end('local socket');
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = (server.address() as AddressInfo).port;
  const run = (remoteAddress: string, allowPrivate = false): Promise<Response> => {
    const connector: NonNullable<OutboundFetchOptions['connector']> = (options, callback) => {
      const socket = net.connect({ host: '127.0.0.1', port: Number(options.port) });
      let settled = false;
      socket.once('connect', () => {
        if (settled) return;
        settled = true;
        Object.defineProperty(socket, 'remoteAddress', { configurable: true, value: remoteAddress });
        callback(null, socket);
      });
      socket.once('error', (error) => {
        if (settled) return;
        settled = true;
        callback(error, null);
      });
    };
    return outboundFetch(`http://public.example:${port}/`, {}, {
      allowPrivate,
      lookup: lookupReturning([{ address: '93.184.216.34', family: 4 }]),
      connector,
    });
  };

  try {
    for (const address of blockedV6) {
      await assert.rejects(run(address), /内网|本地/);
      assert.equal(requests.length, 0, `${address} 不得发出 HTTP 请求`);
    }
    const publicResponse = await run('2606:4700:4700::1111');
    assert.equal(await publicResponse.text(), 'local socket');
    assert.deepEqual(requests, ['/']);

    const privateResponse = await run('fe90::1', true);
    assert.equal(await privateResponse.text(), 'local socket');
    assert.deepEqual(requests, ['/', '/']);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
