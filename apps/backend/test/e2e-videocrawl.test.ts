/**
 * 端到端真跑（7e·本地仿真抖音）：真 Chrome（系统 Edge/随附 Chromium）+ 本地仿真接口，整链真跑 runDyCrawl 两段式——
 * 视频翻页（含重复视频去重）→ 一级评论翻页（含翻页重叠区重复评论按 cid 去重）→ 逐视频落 md + 状态 json →
 * phase2 补二级回复（含重复回复去重）→ 汇总。仿真平台＝本机 http 服务（/user 主页 + /video 页 + aweme 接口翻页）。
 * 跑法：npx tsx --test test/e2e-videocrawl.test.ts（真拉起浏览器，约几十秒）
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { BrowserManager } from '../src/browser/manager.js';
import { runDyCrawl } from '../src/browser/dycrawl.js';
import { runKsCrawl } from '../src/browser/kscrawl.js';

const VIDEOS = [
  { aweme_id: 'v1', desc: '第一条视频', statistics: { comment_count: 3 } },
  { aweme_id: 'v2', desc: '第二条视频', statistics: { comment_count: 1 } },
  { aweme_id: 'v3', desc: '第三条视频', statistics: { comment_count: 0 } },
];
const COMMENTS: Record<string, unknown[][]> = {
  v1: [
    [
      { cid: 'c1', text: '讲得好', digg_count: 5, create_time: 1753000000, reply_comment_total: 2, user: { nickname: '小明' } },
      { cid: 'c2', text: '沙发', digg_count: 1, create_time: 1753000100, reply_comment_total: 0, user: { nickname: '阿红' } },
    ],
    [
      { cid: 'c2', text: '沙发', digg_count: 1, create_time: 1753000100, reply_comment_total: 0, user: { nickname: '阿红' } }, // 翻页重叠区重复（必须按 cid 去重）
      { cid: 'c3', text: '已三连', digg_count: 0, create_time: 1753000200, reply_comment_total: 0, user: { nickname: '路人' } },
    ],
  ],
  v2: [[{ cid: 'c9', text: '路过', digg_count: 0, create_time: 1753000300, reply_comment_total: 0, user: { nickname: '过客' } }]],
  v3: [[]],
};
const REPLIES = [
  { cid: 'r1', text: '同感', digg_count: 2, create_time: 1753000400, reply_comment_total: 1, user: { nickname: '乙' } },
  { cid: 'r2', text: '补充一句', digg_count: 0, create_time: 1753000500, reply_comment_total: 0, user: { nickname: '丙' } },
  { cid: 'r1', text: '同感', digg_count: 2, create_time: 1753000400, reply_comment_total: 1, user: { nickname: '乙' } }, // 重复回复（必须去重）
];
const REPLIES_L3 = [{ cid: 'rr1', text: '三级附和', digg_count: 0, create_time: 1753000600, user: { nickname: '丁' } }];

function startFakeDouyin(): Promise<{ port: number; close: () => void }> {
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://x');
    const json = (o: unknown) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(o)); };
    if (u.pathname.startsWith('/user/')) {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end('<html><head><title>测试博主</title></head><body>fake douyin</body></html>');
      return;
    }
    if (u.pathname.startsWith('/video/')) {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      // 视频页带「展开回复」按钮：点了页面自己（带签名地）发 reply/list——抓包自现接的就是这类响应
      res.end(`<html><head><title>测试博主</title></head><body>
<button id="e1">展开2条回复</button><button id="e2">展开1条回复</button>
<script>
document.getElementById('e1').addEventListener('click',()=>fetch('/aweme/v1/web/comment/list/reply/?item_id=v1&comment_id=c1&cursor=0&count=5'));
document.getElementById('e2').addEventListener('click',()=>fetch('/aweme/v1/web/comment/list/reply/?item_id=v1&comment_id=r1&cursor=0&count=5'));
</script></body></html>`);
      return;
    }
    if (u.pathname === '/aweme/v1/web/aweme/post/') {
      const cur = Number(u.searchParams.get('max_cursor') || 0);
      if (cur === 0) return json({ status_code: 0, aweme_list: VIDEOS.slice(0, 2), max_cursor: 2, has_more: 1 });
      return json({ status_code: 0, aweme_list: [VIDEOS[0], VIDEOS[2]], max_cursor: 0, has_more: 0 }); // 重复 v1（按 aweme_id 去重）
    }
    if (u.pathname === '/aweme/v1/web/comment/list/') {
      const id = String(u.searchParams.get('aweme_id') || '');
      const cur = Number(u.searchParams.get('cursor') || 0);
      const pages = COMMENTS[id] || [[]];
      const page = pages[Math.min(cur, pages.length - 1)];
      const more = cur < pages.length - 1 ? 1 : 0;
      return json({ status_code: 0, comments: cur < pages.length ? page : [], cursor: cur + 1, has_more: more });
    }
    if (u.pathname === '/aweme/v1/web/comment/list/reply/') {
      const cur = Number(u.searchParams.get('cursor') || 0);
      const parent = String(u.searchParams.get('comment_id') || '');
      if (parent === 'r1') return json({ status_code: 0, comments: cur === 0 ? REPLIES_L3 : [], cursor: 1, has_more: 0 }); // 二级 r1 的回复＝三级
      if (cur === 0) return json({ status_code: 0, comments: REPLIES, cursor: 1, has_more: 0 });
      return json({ status_code: 0, comments: [], cursor: 0, has_more: 0 });
    }
    res.statusCode = 404;
    res.end('nf');
  });
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => resolve({ port: (srv.address() as { port: number }).port, close: () => srv.close() }));
  });
}

test('e2e·仿真抖音两段式真跑：一级全量落 md→补二级→去重/断点/汇总全对', async (t) => {
  const fake = await startFakeDouyin();
  const appData = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-e2e-dy-'));
  const destDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-e2e-out-'));
  const manager = new BrowserManager(appData);
  const events: string[] = [];
  const emit = (ev: Record<string, unknown>) => { events.push(String(ev.stage || ev.type)); };
  try {
    const home = `http://127.0.0.1:${fake.port}/user/abc123`;
    // —— phase1：只抓一级 ——
    const s1 = await runDyCrawl(manager, { homeUrl: home, destDir }, emit);
    assert.ok(s1.ok, `phase1 必须成功：${s1.error}`);
    assert.strictEqual(s1.videosDone, 3, '3 个视频（重复视频已按 aweme_id 去重）');
    const mdDir = path.join(destDir, '评论-md');
    const mds = fs.readdirSync(mdDir).filter((f) => f.endsWith('.md'));
    assert.strictEqual(mds.length, 3, '每个视频各落一个 md（像批量整理知识库）');
    const v1md = fs.readFileSync(path.join(mdDir, mds.find((f) => f.includes('v1'))!), 'utf8');
    assert.strictEqual(v1md.split('**小明**').length - 1, 1, 'c1 只出现一次');
    assert.strictEqual(v1md.split('**阿红**').length - 1, 1, '翻页重叠区的 c2 必须按 cid 去重只留一条');
    assert.ok(v1md.includes('**路人**'), '第二页的 c3 也要抓到（翻页真翻完）');
    assert.ok(!v1md.includes('同感'), 'phase1 绝不含二级回复');
    const st1 = JSON.parse(fs.readFileSync(path.join(mdDir, mds.find((f) => f.includes('v1'))!.replace(/\.md$/, '.json')), 'utf8'));
    assert.strictEqual(st1.repliesDone, false, 'phase1 状态 repliesDone=false');
    assert.ok(fs.existsSync(path.join(destDir, '全部评论汇总.md')), '汇总 md 已拼');

    // —— phase2：补二级（不重抓一级） ——
    const s2 = await runDyCrawl(manager, { homeUrl: home, destDir, includeReplies: true }, emit);
    assert.ok(s2.ok, `phase2 必须成功：${s2.error}`);
    const v1md2 = fs.readFileSync(path.join(mdDir, mds.find((f) => f.includes('v1'))!), 'utf8');
    assert.strictEqual(v1md2.split('**乙**').length - 1, 1, '重复回复 r1 必须按 cid 去重');
    assert.ok(v1md2.includes('**丙**'), '二级回复 r2 已补全');
    assert.ok(v1md2.includes('**丁**'), '三级回复 rr1 也一并补全（二级的回复照同一接口翻完）');
    const st2 = JSON.parse(fs.readFileSync(path.join(mdDir, mds.find((f) => f.includes('v1'))!.replace(/\.md$/, '.json')), 'utf8'));
    assert.strictEqual(st2.repliesDone, true, 'phase2 后 repliesDone=true');

    // —— phase2 再跑：repliesDone 已全跳过（断点续抓·绝不重复抓） ——
    events.length = 0;
    const s3 = await runDyCrawl(manager, { homeUrl: home, destDir, includeReplies: true }, emit);
    assert.ok(s3.ok);
    assert.ok(events.some((s) => s.includes('二级已抓过·跳过')), 'repliesDone 已抓过的必须跳过（重复跑绝不重复抓）');
  } finally {
    await manager.close().catch(() => {});
    fake.close();
    fs.rmSync(appData, { recursive: true, force: true });
    fs.rmSync(destDir, { recursive: true, force: true });
  }
});

// ---------- 本地仿真快手：GraphQL POST 接口（页面自发请求带 pcursor 请求体→抓包摸模板→克隆翻页） ----------

const KS_VIDEOS = [
  { photoId: 'p1', caption: '快手第一条' },
  { photoId: 'p2', caption: '快手第二条' },
  { photoId: 'p3', caption: '快手第三条' },
];
const KS_COMMENTS: Record<string, unknown[][]> = {
  p1: [[
    { commentId: 'k1', content: '讲得真好', authorName: '甲', likedCount: 3, timestamp: 1753000000000, subCommentCount: 2, subComments: [{ commentId: 's1', content: '同感', authorName: '子' }] },
    { commentId: 'k2', content: '学习了', authorName: '乙', likedCount: 1, timestamp: 1753000100000, subCommentCount: 0 },
  ], [
    { commentId: 'k2', content: '学习了', authorName: '乙', likedCount: 1, timestamp: 1753000100000, subCommentCount: 0 }, // 重叠区重复
    { commentId: 'k3', content: '收藏了', authorName: '丙', likedCount: 0, timestamp: 1753000200000, subCommentCount: 0 },
  ]],
  p2: [[{ commentId: 'k9', content: '路过', authorName: '丁', likedCount: 0, timestamp: 1753000300000, subCommentCount: 0 }]],
  p3: [[]],
};
const KS_SUBS = [
  { commentId: 's2', content: '补充', authorName: '丑', timestamp: 1753000400000 },
  { commentId: 's1', content: '同感', authorName: '子', timestamp: 1753000500000 }, // 与内嵌重复（去重）
];

function ksPage(kind: 'profile' | 'video', fireSub: boolean): string {
  const fireVideoList = `window.__fireVL=()=>fetch('/graphql',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({operationName:'visionProfilePhotoList',variables:{userId:'ksuser1',pcursor:''},query:'q'})});window.__fireVL();window.addEventListener('scroll',()=>window.__fireVL());`;
  const fireComments = `fetch('/graphql',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({operationName:'commentListQuery',variables:{photoId:'p1',pcursor:''},query:'q'})});`;
  const sub = fireSub ? `document.getElementById('exp').addEventListener('click',()=>{fetch('/graphql',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({operationName:'subCommentListQuery',variables:{photoId:'p1',rootCommentId:'k1',pcursor:''},query:'q'})});});` : '';
  const btn = fireSub ? '<button id="exp">展开2条回复</button>' : '';
  const fires = kind === 'profile' ? fireVideoList : fireComments;
  return `<html><head><title>快手测试博主</title></head><body>${btn}<script>${fires}${sub}</script></body></html>`;
}

function startFakeKuaishou(): Promise<{ port: number; close: () => void }> {
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://x');
    const json = (o: unknown) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(o)); };
    if (u.pathname.startsWith('/profile/')) { res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(ksPage('profile', false)); return; }
    if (u.pathname.startsWith('/short-video/')) { res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(ksPage('video', true)); return; }
    if (u.pathname === '/graphql' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        let b: Record<string, unknown> = {};
        try { b = JSON.parse(body) as Record<string, unknown>; } catch { /* 空 */ }
        const vars = (b.variables || {}) as Record<string, unknown>;
        if (vars.rootCommentId || vars.commentId) {
          const cur = String(vars.pcursor || '');
          if (!cur) return json({ data: { sub: { comments: KS_SUBS, pcursor: '1', noMore: false } } });
          return json({ data: { sub: { comments: [], pcursor: '', noMore: true } } });
        }
        if (vars.photoId) {
          const id = String(vars.photoId);
          const cur = String(vars.pcursor || '');
          const pages = KS_COMMENTS[id] || [[]];
          const idx = cur === '' ? 0 : Math.min(Number(cur), pages.length - 1);
          const last = idx >= pages.length - 1;
          return json({ data: { commentListQuery: { comments: pages[idx] || [], pcursor: last ? '' : String(idx + 1), noMore: last } } });
        }
        if (vars.userId) {
          const cur = String(vars.pcursor || '');
          if (!cur) return json({ data: { visionProfilePhotoList: { feeds: KS_VIDEOS.slice(0, 2), pcursor: '1', noMore: false } } });
          return json({ data: { visionProfilePhotoList: { feeds: [KS_VIDEOS[0], KS_VIDEOS[2]], pcursor: '', noMore: true } } }); // 重复 p1
        }
        json({ data: {} });
      });
      return;
    }
    res.statusCode = 404;
    res.end('nf');
  });
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => resolve({ port: (srv.address() as { port: number }).port, close: () => srv.close() }));
  });
}

test('e2e·仿真快手两段式真跑：抓包摸 GraphQL 模板→一级落 md→点展开回复补二级→去重/断点全对', async (t) => {
  const fake = await startFakeKuaishou();
  const appData = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-e2e-ks-'));
  const destDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-e2e-kso-'));
  const manager = new BrowserManager(appData);
  const events: string[] = [];
  const emit = (ev: Record<string, unknown>) => { events.push(String(ev.stage || ev.type)); };
  try {
    const home = `http://127.0.0.1:${fake.port}/profile/ksuser1`;
    // —— phase1：只抓一级 ——
    const s1 = await runKsCrawl(manager, { homeUrl: home, destDir }, emit);
    assert.ok(s1.ok, `phase1 必须成功：${s1.error}`);
    assert.strictEqual(s1.videosDone, 3, '3 个视频（重复 p1 已按 photoId 去重）');
    const mdDir = path.join(destDir, '评论-md');
    const mds = fs.readdirSync(mdDir).filter((f) => f.endsWith('.md'));
    assert.strictEqual(mds.length, 3, '每个视频各落一个 md');
    const p1md = fs.readFileSync(path.join(mdDir, mds.find((f) => f.includes('p1'))!), 'utf8');
    assert.strictEqual(p1md.split('**乙**').length - 1, 1, '翻页重叠区的 k2 必须按 commentId 去重');
    assert.ok(p1md.includes('**丙**'), '第二页的 k3 也要抓到');
    assert.ok(p1md.includes('**子**'), '接口内嵌的二级回复（s1）照收');
    assert.ok(!p1md.includes('**丑**'), 'phase1 绝不做「展开回复」补抓（s2 只在 phase2 出现）');

    // —— phase2：点「展开回复」摸二级接口 → 补全 ——
    const s2 = await runKsCrawl(manager, { homeUrl: home, destDir, includeReplies: true }, emit);
    assert.ok(s2.ok, `phase2 必须成功：${s2.error}`);
    const p1md2 = fs.readFileSync(path.join(mdDir, mds.find((f) => f.includes('p1'))!), 'utf8');
    assert.ok(p1md2.includes('**丑**'), '二级回复 s2 已补全');
    assert.strictEqual(p1md2.split('**子**').length - 1, 1, '与内嵌重复的 s1 必须按 commentId 去重');
    const st2 = JSON.parse(fs.readFileSync(path.join(mdDir, mds.find((f) => f.includes('p1'))!.replace(/\.md$/, '.json')), 'utf8'));
    assert.strictEqual(st2.repliesDone, true, 'phase2 后 repliesDone=true');

    // —— phase2 再跑：全跳过 ——
    events.length = 0;
    const s3 = await runKsCrawl(manager, { homeUrl: home, destDir, includeReplies: true }, emit);
    assert.ok(s3.ok);
    assert.ok(events.some((s) => s.includes('二级已抓过·跳过')), 'repliesDone 已抓过的必须跳过');
  } finally {
    await manager.close().catch(() => {});
    fake.close();
    fs.rmSync(appData, { recursive: true, force: true });
    fs.rmSync(destDir, { recursive: true, force: true });
  }
});
