'use strict';

const { tx, stamp, nextCounter } = require('./db');
const { CATEGORIES, CATEGORY_INFO, can } = require('./permissions');

class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

const round = (n, dp = 3) => Math.round((Number(n) + Number.EPSILON) * 10 ** dp) / 10 ** dp;
const money = (n) => round(n, 2);

// ---------- validation helpers ----------
function str(v, field, { required = false, max = 200 } = {}) {
  const s = v == null ? '' : String(v).trim();
  if (required && !s) throw new HttpError(400, `${field} is required`);
  if (s.length > max) throw new HttpError(400, `${field} is too long (max ${max} characters)`);
  return s;
}
function num(v, field, { min = 0, required = false, positive = false } = {}) {
  if ((v === '' || v == null) && !required) return 0;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new HttpError(400, `${field} must be a number`);
  if (positive && n <= 0) throw new HttpError(400, `${field} must be greater than 0`);
  if (n < min) throw new HttpError(400, `${field} must be at least ${min}`);
  return round(n);
}
function category(v) {
  if (!CATEGORIES.includes(v)) throw new HttpError(400, 'Unknown category');
  return v;
}
function requirePerm(user, action, cat) {
  if (!can(user, action, cat)) {
    const where = cat ? ` for ${CATEGORY_INFO[cat].label}` : '';
    throw new HttpError(403, `Your role is not allowed to do this${where}`);
  }
}

function audit(db, user, action, detail, at = stamp()) {
  db.prepare('INSERT INTO audit_log (user_id, action, detail, created_at) VALUES (?, ?, ?, ?)').run(
    user ? user.id : null,
    action,
    typeof detail === 'string' ? detail : JSON.stringify(detail),
    at
  );
}

// ---------- items ----------
function getItem(db, id) {
  const item = db.prepare('SELECT * FROM items WHERE id = ?').get(Number(id));
  if (!item) throw new HttpError(404, 'Item not found');
  return item;
}

function itemFields(body, existing = {}) {
  const pick = (k) => (body[k] === undefined ? existing[k] : body[k]);
  return {
    sku: str(pick('sku'), 'SKU', { required: true, max: 40 }).toUpperCase(),
    name: str(pick('name'), 'Name', { required: true, max: 120 }),
    item_group: str(pick('item_group'), 'Group', { max: 60 }),
    unit: str(pick('unit'), 'Unit', { max: 20 }) || 'pcs',
    specs: str(pick('specs'), 'Specifications', { max: 300 }),
    location: str(pick('location'), 'Location', { max: 60 }),
    cost_price: money(num(pick('cost_price'), 'Cost price')),
    sale_price: money(num(pick('sale_price'), 'Sale price')),
    reorder_level: num(pick('reorder_level'), 'Reorder level'),
  };
}

function createItem(db, user, body, { at = stamp() } = {}) {
  const cat = category(body.category);
  requirePerm(user, 'manageItems', cat);
  const f = itemFields(body);
  const opening = num(body.opening_qty, 'Opening quantity');
  return tx(db, () => {
    if (db.prepare('SELECT 1 FROM items WHERE sku = ?').get(f.sku)) throw new HttpError(409, `SKU ${f.sku} already exists`);
    const { lastInsertRowid } = db
      .prepare(
        `INSERT INTO items (category, sku, name, item_group, unit, specs, location, cost_price, sale_price, reorder_level, qty, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
      )
      .run(cat, f.sku, f.name, f.item_group, f.unit, f.specs, f.location, f.cost_price, f.sale_price, f.reorder_level, at, at);
    const id = Number(lastInsertRowid);
    if (opening > 0) applyMovement(db, user, { item_id: id, type: 'OPENING', delta: opening, note: 'Opening stock', at });
    audit(db, user, 'item.create', { id, sku: f.sku }, at);
    return getItem(db, id);
  });
}

function updateItem(db, user, id, body) {
  const item = getItem(db, id);
  requirePerm(user, 'manageItems', item.category);
  const f = itemFields(body, item);
  const active = body.active === undefined ? item.active : body.active ? 1 : 0;
  return tx(db, () => {
    const clash = db.prepare('SELECT id FROM items WHERE sku = ? AND id <> ?').get(f.sku, item.id);
    if (clash) throw new HttpError(409, `SKU ${f.sku} already exists`);
    db.prepare(
      `UPDATE items SET sku=?, name=?, item_group=?, unit=?, specs=?, location=?, cost_price=?, sale_price=?, reorder_level=?, active=?, updated_at=?
       WHERE id=?`
    ).run(f.sku, f.name, f.item_group, f.unit, f.specs, f.location, f.cost_price, f.sale_price, f.reorder_level, active, stamp(), item.id);
    audit(db, user, 'item.update', { id: item.id, sku: f.sku });
    return getItem(db, item.id);
  });
}

// ---------- stock movements ----------
/** Low-level: change an item's quantity and write the ledger row. Must run inside tx. */
function applyMovement(db, user, { item_id, type, delta, ref = '', party = '', note = '', at = stamp(), allowNegative = false }) {
  const item = getItem(db, item_id);
  const balance = round(item.qty + delta);
  if (balance < 0 && !allowNegative) {
    throw new HttpError(409, `Not enough stock for ${item.name} (${item.sku}): available ${item.qty} ${item.unit}, requested ${round(-delta)}`);
  }
  db.prepare('UPDATE items SET qty = ?, updated_at = ? WHERE id = ?').run(balance, at, item.id);
  db.prepare(
    `INSERT INTO movements (item_id, type, qty, balance_after, ref, party, note, user_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(item.id, type, round(delta), balance, ref, party, note, user ? user.id : null, at);
  return balance;
}

/** Manual stock-in, stock-out, or stock-take adjustment. */
function moveStock(db, user, body, { at = stamp() } = {}) {
  const item = getItem(db, body.item_id);
  requirePerm(user, 'stock', item.category);
  if (!item.active) throw new HttpError(409, 'Item is archived');
  const type = String(body.type || '').toUpperCase();
  const ref = str(body.ref, 'Reference', { max: 60 });
  const party = str(body.party, type === 'IN' ? 'Supplier' : 'Issued to', { max: 100 });
  const note = str(body.note, 'Note', { max: 300 });
  let delta;
  if (type === 'IN') delta = num(body.qty, 'Quantity', { positive: true, required: true });
  else if (type === 'OUT') delta = -num(body.qty, 'Quantity', { positive: true, required: true });
  else if (type === 'ADJUST') {
    const counted = num(body.qty, 'Counted quantity', { required: true });
    delta = round(counted - item.qty);
    if (delta === 0) throw new HttpError(400, 'Counted quantity equals current stock; nothing to adjust');
    if (!note) throw new HttpError(400, 'A reason is required for stock adjustments');
  } else throw new HttpError(400, 'Type must be IN, OUT or ADJUST');

  return tx(db, () => {
    const balance = applyMovement(db, user, { item_id: item.id, type, delta, ref, party, note, at });
    return { item: getItem(db, item.id), delta, balance };
  });
}

// ---------- sales ----------
const CHANNELS = ['showroom', 'factory', 'online', 'dealer'];
const PAYMENT_METHODS = ['cash', 'card', 'upi', 'bank', 'credit'];

function createSale(db, user, body, { at = stamp() } = {}) {
  const lines = Array.isArray(body.lines) ? body.lines : [];
  if (!lines.length) throw new HttpError(400, 'Add at least one item to the sale');
  if (lines.length > 200) throw new HttpError(400, 'Too many lines on one invoice');
  const channel = CHANNELS.includes(body.channel) ? body.channel : 'showroom';
  const payment = PAYMENT_METHODS.includes(body.payment_method) ? body.payment_method : 'cash';
  const customer_name = str(body.customer_name, 'Customer name', { max: 100 });
  const customer_phone = str(body.customer_phone, 'Customer phone', { max: 30 });
  const note = str(body.note, 'Note', { max: 300 });
  const discount = money(num(body.discount, 'Discount'));

  return tx(db, () => {
    const prepared = lines.map((l, i) => {
      const item = getItem(db, l.item_id);
      if (!CATEGORY_INFO[item.category].sellable) throw new HttpError(400, `${item.name} is a raw material and cannot be sold`);
      requirePerm(user, 'sell', item.category);
      if (!item.active) throw new HttpError(409, `${item.name} is archived`);
      const qty = num(l.qty, `Line ${i + 1} quantity`, { positive: true, required: true });
      const unit_price = money(l.unit_price == null || l.unit_price === '' ? item.sale_price : num(l.unit_price, `Line ${i + 1} price`));
      return { item, qty, unit_price, line_total: money(qty * unit_price) };
    });
    const subtotal = money(prepared.reduce((s, l) => s + l.line_total, 0));
    if (discount > subtotal) throw new HttpError(400, 'Discount cannot exceed the subtotal');
    const total = money(subtotal - discount);
    const ymd = at.slice(0, 10).replaceAll('-', '');
    const invoice_no = `INV-${ymd}-${String(nextCounter(db, 'invoice')).padStart(5, '0')}`;
    const { lastInsertRowid } = db
      .prepare(
        `INSERT INTO sales (invoice_no, customer_name, customer_phone, channel, payment_method, subtotal, discount, total, note, user_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(invoice_no, customer_name, customer_phone, channel, payment, subtotal, discount, total, note, user.id, at);
    const saleId = Number(lastInsertRowid);
    const ins = db.prepare('INSERT INTO sale_lines (sale_id, item_id, qty, unit_price, line_total) VALUES (?, ?, ?, ?, ?)');
    for (const l of prepared) {
      ins.run(saleId, l.item.id, l.qty, l.unit_price, l.line_total);
      applyMovement(db, user, { item_id: l.item.id, type: 'SALE', delta: -l.qty, ref: invoice_no, party: customer_name, at });
    }
    return getSale(db, saleId);
  });
}

function getSale(db, id) {
  const sale = db
    .prepare('SELECT s.*, u.full_name AS user_name FROM sales s LEFT JOIN users u ON u.id = s.user_id WHERE s.id = ?')
    .get(Number(id));
  if (!sale) throw new HttpError(404, 'Sale not found');
  sale.lines = db
    .prepare(
      `SELECT sl.*, i.sku, i.name, i.unit, i.category FROM sale_lines sl JOIN items i ON i.id = sl.item_id
       WHERE sl.sale_id = ? ORDER BY sl.id`
    )
    .all(sale.id);
  return sale;
}

function voidSale(db, user, id, body) {
  requirePerm(user, 'voidSales');
  const reason = str(body.reason, 'Reason', { required: true, max: 200 });
  return tx(db, () => {
    const sale = getSale(db, id);
    if (sale.status === 'void') throw new HttpError(409, 'Sale is already void');
    db.prepare("UPDATE sales SET status = 'void', void_reason = ? WHERE id = ?").run(reason, sale.id);
    for (const l of sale.lines) {
      applyMovement(db, user, { item_id: l.item_id, type: 'SALE_VOID', delta: l.qty, ref: sale.invoice_no, note: `Void: ${reason}` });
    }
    audit(db, user, 'sale.void', { id: sale.id, invoice_no: sale.invoice_no, reason });
    return getSale(db, sale.id);
  });
}

// ---------- production ----------
/** Consume raw materials and add finished doors in one atomic step. */
function recordProduction(db, user, body, { at = stamp() } = {}) {
  requirePerm(user, 'production');
  const output = getItem(db, body.output_item_id);
  if (output.category !== 'door') throw new HttpError(400, 'Production output must be a finished door item');
  const outputQty = num(body.output_qty, 'Output quantity', { positive: true, required: true });
  const inputs = Array.isArray(body.inputs) ? body.inputs.filter((x) => x && x.item_id) : [];
  const note = str(body.note, 'Note', { max: 300 });
  const seen = new Set();
  return tx(db, () => {
    const ref = `PRD-${at.slice(0, 10).replaceAll('-', '')}-${String(nextCounter(db, 'production')).padStart(4, '0')}`;
    for (const [i, inp] of inputs.entries()) {
      const raw = getItem(db, inp.item_id);
      if (raw.category !== 'raw') throw new HttpError(400, `${raw.name} is not a raw material`);
      if (seen.has(raw.id)) throw new HttpError(400, `${raw.name} is listed twice`);
      seen.add(raw.id);
      const q = num(inp.qty, `Material ${i + 1} quantity`, { positive: true, required: true });
      applyMovement(db, user, { item_id: raw.id, type: 'PROD_OUT', delta: -q, ref, note: `Used for ${output.sku}`, at });
    }
    applyMovement(db, user, { item_id: output.id, type: 'PROD_IN', delta: outputQty, ref, note, at });
    const { lastInsertRowid } = db
      .prepare('INSERT INTO production_runs (ref, output_item_id, output_qty, note, user_id, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(ref, output.id, outputQty, note, user.id, at);
    return { id: Number(lastInsertRowid), ref, output: getItem(db, output.id), output_qty: outputQty, inputs: inputs.length };
  });
}

module.exports = {
  HttpError,
  round,
  money,
  str,
  num,
  category,
  requirePerm,
  audit,
  getItem,
  createItem,
  updateItem,
  moveStock,
  applyMovement,
  createSale,
  getSale,
  voidSale,
  recordProduction,
  CHANNELS,
  PAYMENT_METHODS,
};
