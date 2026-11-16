'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../server/db');
const { createApp } = require('../server/app');
const { periodRange } = require('../server/reports');

let server;
let base;

before(async () => {
  const db = openDb(':memory:');
  server = createApp({ db });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

function client() {
  let cookie = '';
  return async (path, { method = 'GET', body } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const sc = res.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0];
    const type = res.headers.get('content-type') || '';
    return { status: res.status, data: type.includes('json') ? await res.json() : await res.text() };
  };
}

const admin = client();
const store = client();
const sales = client();
const ids = {};

test('default admin must change password before using the app', async () => {
  assert.equal((await admin('/api/auth/login', { method: 'POST', body: { username: 'admin', password: 'wrong' } })).status, 401);
  const login = await admin('/api/auth/login', { method: 'POST', body: { username: 'admin', password: 'admin123' } });
  assert.equal(login.status, 200);
  assert.equal(login.data.user.must_change_password, true);
  assert.equal((await admin('/api/items')).status, 403);
  const ch = await admin('/api/me/password', { method: 'POST', body: { current_password: 'admin123', new_password: 'Factory#2026' } });
  assert.equal(ch.status, 200);
  assert.equal((await admin('/api/items')).status, 200);
});

test('admin creates role-based users', async () => {
  for (const [username, role] of [['ravi', 'store'], ['neha', 'sales']]) {
    const r = await admin('/api/users', { method: 'POST', body: { username, full_name: username, role, password: 'temp-pass-1' } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
  }
  for (const [c, u] of [[store, 'ravi'], [sales, 'neha']]) {
    await c('/api/auth/login', { method: 'POST', body: { username: u, password: 'temp-pass-1' } });
    assert.equal((await c('/api/me/password', { method: 'POST', body: { current_password: 'temp-pass-1', new_password: 'new-pass-22' } })).status, 200);
  }
  assert.equal((await store('/api/users')).status, 403);
});

test('items are created per category with opening stock and role checks', async () => {
  const ply = await store('/api/items', { method: 'POST', body: { category: 'raw', sku: 'rm-ply', name: 'Plywood 19mm', unit: 'sheet', cost_price: 2400, reorder_level: 10, opening_qty: 50 } });
  assert.equal(ply.status, 200, JSON.stringify(ply.data));
  assert.equal(ply.data.sku, 'RM-PLY');
  assert.equal(ply.data.qty, 50);
  ids.ply = ply.data.id;
  const door = await store('/api/items', { method: 'POST', body: { category: 'door', sku: 'DR-FL', name: 'Flush door', cost_price: 4000, sale_price: 7000, reorder_level: 2 } });
  ids.door = door.data.id;
  // store staff cannot create showroom hardware
  assert.equal((await store('/api/items', { method: 'POST', body: { category: 'hardware', sku: 'HW-X', name: 'x' } })).status, 403);
  const hinge = await sales('/api/items', { method: 'POST', body: { category: 'hardware', sku: 'HW-HINGE', name: 'Hinge', cost_price: 60, sale_price: 140, reorder_level: 20, opening_qty: 100 } });
  ids.hinge = hinge.data.id;
  const lock = await sales('/api/items', { method: 'POST', body: { category: 'hardware', sku: 'HW-LOCK', name: 'Lock', cost_price: 900, sale_price: 1500, opening_qty: 5 } });
  ids.lock = lock.data.id;
  assert.equal((await sales('/api/items', { method: 'POST', body: { category: 'hardware', sku: 'hw-hinge', name: 'dup' } })).status, 409);
  // sales staff cannot see raw materials
  assert.equal((await sales('/api/items?category=raw')).status, 403);
  const visible = await sales('/api/items');
  assert.ok(visible.data.every((i) => i.category !== 'raw'));
});

test('stock in / out / count adjust keep a ledger and block negative stock', async () => {
  let r = await store('/api/stock/move', { method: 'POST', body: { item_id: ids.ply, type: 'IN', qty: 10, party: 'Supplier A', ref: 'GRN-1' } });
  assert.equal(r.data.balance, 60);
  r = await store('/api/stock/move', { method: 'POST', body: { item_id: ids.ply, type: 'OUT', qty: 100 } });
  assert.equal(r.status, 409);
  r = await store('/api/stock/move', { method: 'POST', body: { item_id: ids.ply, type: 'ADJUST', qty: 58 } });
  assert.equal(r.status, 400, 'adjust needs a reason');
  r = await store('/api/stock/move', { method: 'POST', body: { item_id: ids.ply, type: 'ADJUST', qty: 58, note: 'Damaged 2 sheets' } });
  assert.equal(r.data.delta, -2);
  const ledger = await store(`/api/movements?item_id=${ids.ply}`);
  assert.deepEqual(ledger.data.rows.map((m) => m.type), ['ADJUST', 'IN', 'OPENING']);
  assert.equal((await sales('/api/stock/move', { method: 'POST', body: { item_id: ids.ply, type: 'IN', qty: 1 } })).status, 403);
});

test('production consumes raw materials and adds finished doors atomically', async () => {
  let r = await store('/api/production', { method: 'POST', body: { output_item_id: ids.door, output_qty: 5, inputs: [{ item_id: ids.ply, qty: 1000 }] } });
  assert.equal(r.status, 409, 'not enough plywood -> nothing changes');
  assert.equal((await store(`/api/items/${ids.door}`)).data.item.qty, 0);
  r = await store('/api/production', { method: 'POST', body: { output_item_id: ids.door, output_qty: 5, inputs: [{ item_id: ids.ply, qty: 3 }] } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.match(r.data.ref, /^PRD-/);
  assert.equal((await store(`/api/items/${ids.door}`)).data.item.qty, 5);
  assert.equal((await store(`/api/items/${ids.ply}`)).data.item.qty, 55);
  assert.equal((await sales('/api/production', { method: 'POST', body: { output_item_id: ids.door, output_qty: 1 } })).status, 403);
});

test('sales reduce stock, rank best to worst, and can be voided', async () => {
  let r = await sales('/api/sales', { method: 'POST', body: { customer_name: 'Shah', lines: [{ item_id: ids.hinge, qty: 30 }, { item_id: ids.door, qty: 2 }], discount: 100 } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.match(r.data.invoice_no, /^INV-\d{8}-00001$/);
  assert.equal(r.data.subtotal, 30 * 140 + 2 * 7000);
  assert.equal(r.data.total, r.data.subtotal - 100);
  const saleId = r.data.id;
  r = await sales('/api/sales', { method: 'POST', body: { lines: [{ item_id: ids.lock, qty: 10 }] } });
  assert.equal(r.status, 409, 'not enough locks');
  r = await sales('/api/sales', { method: 'POST', body: { lines: [{ item_id: ids.ply, qty: 1 }] } });
  assert.equal(r.status, 400, 'raw materials are not sellable');
  await sales('/api/sales', { method: 'POST', body: { lines: [{ item_id: ids.lock, qty: 1 }] } });

  const rank = await admin('/api/reports/ranking?period=week&category=hardware');
  assert.deepEqual(rank.data.items.map((i) => [i.sku, i.qty]), [['HW-HINGE', 30], ['HW-LOCK', 1]]);
  const all = await admin('/api/reports/ranking?period=month');
  assert.equal(all.data.sort, 'value');
  assert.equal(all.data.items[0].sku, 'DR-FL');
  assert.equal(all.data.totals.orders, 2);
  const usage = await admin('/api/reports/ranking?period=year&category=raw');
  assert.equal(usage.data.usage, true);
  assert.equal(usage.data.items[0].qty, 3);
  const trend = await admin('/api/reports/trend?period=year');
  assert.equal(trend.data.points.length, 12);

  assert.equal((await sales(`/api/sales/${saleId}/void`, { method: 'POST', body: { reason: 'x' } })).status, 403);
  r = await admin(`/api/sales/${saleId}/void`, { method: 'POST', body: { reason: 'Customer returned' } });
  assert.equal(r.data.status, 'void');
  assert.equal((await admin(`/api/items/${ids.hinge}`)).data.item.qty, 100);
  const after = await admin('/api/reports/ranking?period=week&category=hardware');
  assert.equal(after.data.items.find((i) => i.sku === 'HW-HINGE').qty, 0);
});

test('dashboards respect role visibility', async () => {
  const s = await sales('/api/dashboard');
  assert.deepEqual(Object.keys(s.data.categories).sort(), ['door', 'hardware']);
  const st = await store('/api/dashboard');
  assert.deepEqual(Object.keys(st.data.categories).sort(), ['door', 'raw']);
  assert.equal((await sales('/api/categories/raw/summary')).status, 403);
  const a = await admin('/api/categories/raw/summary');
  assert.equal(a.data.stats.items, 1);
});

test('CSV export works and guards against formula injection', async () => {
  await admin('/api/items', { method: 'POST', body: { category: 'raw', sku: 'RM-EVIL', name: '=HYPERLINK("x")' } });
  const r = await admin('/api/export/items.csv?category=raw');
  assert.equal(r.status, 200);
  assert.match(r.data, /'=HYPERLINK/);
});

test('rejects non-JSON writes and unauthenticated access', async () => {
  const res = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'x' });
  assert.equal(res.status, 415);
  assert.equal((await client()('/api/dashboard')).status, 401);
  assert.equal((await fetch(base + '/../server/db.js')).status, 404);
});

test('period ranges are calendar based', () => {
  const now = new Date(2026, 10, 16, 12); // Mon 16 Nov 2026
  assert.deepEqual([periodRange('week', 0, now).from, periodRange('week', 0, now).to], ['2026-11-16', '2026-11-23']);
  assert.deepEqual([periodRange('week', -1, now).from, periodRange('week', -1, now).to], ['2026-11-09', '2026-11-16']);
  assert.deepEqual([periodRange('month', -11, now).from, periodRange('month', -11, now).to], ['2025-12-01', '2026-01-01']);
  assert.equal(periodRange('year', 0, now).buckets.length, 12);
});
