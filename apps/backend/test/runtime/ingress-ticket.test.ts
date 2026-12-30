// RWR-R08 · IngressTicket 接入凭据：接受后立即崩溃 → Work 仍可发现；校验和不过的行被隔离。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IngressTicketStore } from '../../src/runtime/ingress-ticket.js';

function tmp(): { store: IngressTicketStore; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-r08-'));
  return { store: new IngressTicketStore(dir), dir };
}

test('接受→立即崩溃→重启（新实例）仍能发现 Work（凭据持久在盘）', () => {
  const { store, dir } = tmp();
  try {
    const t = store.issue({ workId: 'work-001', username: 'alice', kind: 'chat', convId: 'conv-1' });
    assert.ok(t.ticketId.startsWith('ing_'));
    assert.ok(t.checksum.length === 16);
    // 模拟崩溃后重启：新实例（不共享内存）从盘读
    const store2 = new IngressTicketStore(dir);
    const found = store2.find('work-001');
    assert.ok(found, '重启后 Work 仍可发现');
    assert.strictEqual(found!.ticketId, t.ticketId);
    assert.strictEqual(found!.username, 'alice');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('按用户查 + 多天滚动 + 损坏行计数', () => {
  const { store, dir } = tmp();
  try {
    store.issue({ workId: 'w1', username: 'bob', kind: 'chat' });
    store.issue({ workId: 'w2', username: 'bob', kind: 'scheduled' });
    store.issue({ workId: 'w3', username: 'carol', kind: 'chat' });
    const store2 = new IngressTicketStore(dir);
    const bobTickets = store2.findByUser('bob', Date.now() - 60_000);
    assert.strictEqual(bobTickets.length, 2);
    assert.strictEqual(bobTickets[0].workId, 'w2', '新的在前');
    assert.strictEqual(store2.find('nonexistent'), undefined);
    // 损坏行为 0（正常写）
    assert.strictEqual(store2.countDamaged(), 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('校验和不过的行被隔离（countDamaged 检出·find 仍能找到好行）', () => {
  const { store, dir } = tmp();
  try {
    store.issue({ workId: 'good-1', username: 'dave', kind: 'chat' });
    // 手动写一行垃圾（模拟磁盘半写）
    const dayFile = fs.readdirSync(path.join(dir, 'ingress-tickets'))[0];
    fs.appendFileSync(path.join(dir, 'ingress-tickets', dayFile), '{"ticketId":"corrupted\n');
    const store2 = new IngressTicketStore(dir);
    assert.ok(store2.countDamaged() >= 1, '损坏行被检出');
    const good = store2.find('good-1');
    assert.ok(good, '好行不受损坏行影响');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('同一毫秒里连发两条，「新的在前」也必须成立', () => {
  // 2026-09-10 全量并发跑时真撞上过：两条票的 acceptedAt 落在同一毫秒，
  //   只按时间戳排就成了并列，而稳定排序会保住「从旧到新」的读入顺序，正好把新的排到后面。
  //   这条把那个场景固定下来——把时钟钉死在同一刻，逼出并列，再断「新的在前」。
  //   （不是只为让测试稳：用户翻自己的记录时，同一毫秒的两条本来也在反着显示。）
  const { store, dir } = tmp();
  const realNow = Date.now;
  try {
    const frozen = realNow();
    Date.now = () => frozen;              // 冻结时钟：两条票必然同毫秒
    store.issue({ workId: 'same-1', username: 'erin', kind: 'chat' });
    store.issue({ workId: 'same-2', username: 'erin', kind: 'chat' });
    const got = new IngressTicketStore(dir).findByUser('erin', frozen - 60_000);
    assert.strictEqual(got.length, 2, '两条都要查得到');
    assert.strictEqual(got[0].acceptedAt, got[1].acceptedAt, '前提：这两条确实同一毫秒（不同毫秒就测不到并列）');
    assert.strictEqual(got[0].workId, 'same-2', '并列时也必须新的在前');
  } finally {
    Date.now = realNow;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('夏令时结束日：按用户查与损坏行统计都不重复读同一日档', () => {
  const { store, dir } = tmp();
  const realNow = Date.now;
  const previousTz = process.env.TZ;
  try {
    process.env.TZ = 'America/Los_Angeles';
    Date.now = () => new Date(2026, 10, 1, 12, 0, 0).getTime();
    store.issue({ workId: 'dst-1', username: 'erin', kind: 'chat' });
    store.issue({ workId: 'dst-2', username: 'erin', kind: 'chat' });
    const dayFile = fs.readdirSync(path.join(dir, 'ingress-tickets'))[0];
    fs.appendFileSync(path.join(dir, 'ingress-tickets', dayFile), '{"ticketId":"corrupted\n');
    const next = new IngressTicketStore(dir);
    assert.strictEqual(next.findByUser('erin', 0, 3).length, 2);
    assert.strictEqual(next.countDamaged(3), 1);
  } finally {
    Date.now = realNow;
    if (previousTz === undefined) delete process.env.TZ;
    else process.env.TZ = previousTz;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
