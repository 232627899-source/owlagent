import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { outboundFetch } from '../../src/core/outbound.js';

test('启动时不载入 npm undici，首次出站调用才加载，直连不重复解析同一连接', async (t) => {
  const require = createRequire(import.meta.url);
  const loaded = () => require.cache[require.resolve('undici')]?.loaded === true;
  await import('../../src/server/bootstrap.js');
  assert.equal(loaded(), false);

  const server = createServer((_req, res) => res.end('ok'));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => { server.close(); server.closeAllConnections(); });
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  let queries = 0;
  const response = await outboundFetch(`http://model.test:${addr.port}/`, {}, {
    allowPrivate: true,
    lookup: (hostname, options, callback) => {
      assert.equal(hostname, 'model.test');
      queries++;
      if (options.all) callback(null, [{ address: '127.0.0.1', family: 4 }]);
      else callback(null, '127.0.0.1', 4);
    },
  });
  assert.equal(await response.text(), 'ok');
  assert.ok(loaded());
  assert.equal(queries, 1);
});

test('限制内网时，重定向仍逐跳预检 DNS，拒绝访问私网目标', async () => {
  const { Response } = await import('undici');
  const checked: string[] = [];
  const fetched: string[] = [];
  await assert.rejects(outboundFetch('https://model.test/', {}, {
    allowPrivate: false,
    lookup: (hostname, _options, callback) => {
      checked.push(hostname);
      callback(null, [{ address: hostname === 'model.test' ? '93.184.216.34' : '10.0.0.8', family: 4 }]);
    },
    fetchImpl: async (url) => {
      fetched.push(url);
      return new Response(null, { status: 302, headers: { location: 'https://next.test/' } });
    },
  }), /内网/);
  assert.deepEqual(checked, ['model.test', 'next.test']);
  assert.deepEqual(fetched, ['https://model.test/']);
});
