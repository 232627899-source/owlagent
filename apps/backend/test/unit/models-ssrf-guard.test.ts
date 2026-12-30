/* 2026-10-18 审查（P0-4）：/api/models/test 与 /providers/ark-test 都吃用户填的 baseURL 并把状态码原样回显——
   公开模式下不挡就是一台现成的内网端口探测器。这里钉三件事：①公开模式拒环回/内网；②有明确开关可放行内网网关；
   ③本机/局域网部署一律放行（绝不因为安全把「本机 Ollama / 内网模型服务」这块既有能力砍掉）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { guardOutboundEndpoint } from '../../src/models/routes.js';

function fakeRes() {
  const out: { status?: number; body?: unknown } = {};
  const res = {
    out,
    status(n: number) { out.status = n; return res; },
    json(b: unknown) { out.body = b; return res; },
  };
  return res;
}

test('公开模式：环回/内网 baseURL 当场拒绝（并说清怎么放行）', () => {
  const prev = process.env.OWLAGENT_PUBLIC_MODE;
  const prevAllow = process.env.OWLAGENT_ALLOW_PRIVATE_ENDPOINTS;
  process.env.OWLAGENT_PUBLIC_MODE = '1';
  delete process.env.OWLAGENT_ALLOW_PRIVATE_ENDPOINTS;
  try {
    for (const url of ['http://127.0.0.1:6379/', 'http://localhost:11434/v1', 'http://10.0.0.5:8000/v1']) {
      const res = fakeRes();
      assert.equal(guardOutboundEndpoint(url, res), false, `${url} 在公开模式必须被拒`);
      assert.equal(res.out.status, 400);
      assert.match(String((res.out.body as { error?: string }).error), /内网|本地/);
    }
    const ok = fakeRes();
    assert.equal(guardOutboundEndpoint('https://api.deepseek.com/v1', ok), true, '公网地址照常放行');
  } finally {
    if (prev === undefined) delete process.env.OWLAGENT_PUBLIC_MODE; else process.env.OWLAGENT_PUBLIC_MODE = prev;
    if (prevAllow !== undefined) process.env.OWLAGENT_ALLOW_PRIVATE_ENDPOINTS = prevAllow;
  }
});

test('公开模式：确要内网网关时用 OWLAGENT_ALLOW_PRIVATE_ENDPOINTS=1 明确放行', () => {
  const prev = process.env.OWLAGENT_PUBLIC_MODE;
  process.env.OWLAGENT_PUBLIC_MODE = '1';
  process.env.OWLAGENT_ALLOW_PRIVATE_ENDPOINTS = '1';
  try {
    assert.equal(guardOutboundEndpoint('http://10.0.0.5:8000/v1', fakeRes()), true);
  } finally {
    if (prev === undefined) delete process.env.OWLAGENT_PUBLIC_MODE; else process.env.OWLAGENT_PUBLIC_MODE = prev;
    delete process.env.OWLAGENT_ALLOW_PRIVATE_ENDPOINTS;
  }
});

test('本机部署：环回/内网一律放行（本机 Ollama、局域网模型服务不被安全误伤）', () => {
  const prev = process.env.OWLAGENT_PUBLIC_MODE;
  delete process.env.OWLAGENT_PUBLIC_MODE;
  try {
    assert.equal(guardOutboundEndpoint('http://127.0.0.1:11434/v1', fakeRes()), true);
    assert.equal(guardOutboundEndpoint('http://192.168.1.20:8000/v1', fakeRes()), true);
  } finally {
    if (prev !== undefined) process.env.OWLAGENT_PUBLIC_MODE = prev;
  }
});
