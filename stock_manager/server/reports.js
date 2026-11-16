'use strict';

const { stamp } = require('./db');
const { CATEGORIES, CATEGORY_INFO, permsFor } = require('./permissions');
const { HttpError, round, money } = require('./services');

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const ymd = (d) => stamp(d).slice(0, 10);
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);

/**
 * Calendar period helper. offset 0 = current week/month/year, -1 = previous, etc.
 * Weeks start on Monday. Returned `to` is exclusive.
 */
function periodRange(period = 'month', offset = 0, now = new Date()) {
  offset = Math.trunc(Number(offset) || 0);
  let start;
  let end;
  let label;
  const buckets = [];
  if (period === 'week') {
    const monday = addDays(now, -((now.getDay() + 6) % 7));
    start = addDays(monday, offset * 7);
    end = addDays(start, 7);
    const last = addDays(end, -1);
    label = `${start.getDate()} ${MONTHS[start.getMonth()]} – ${last.getDate()} ${MONTHS[last.getMonth()]} ${last.getFullYear()}`;
    for (let d = start; d < end; d = addDays(d, 1)) buckets.push({ key: ymd(d), label: `${DAYS[d.getDay()]} ${d.getDate()}` });
  } else if (period === 'year') {
    start = new Date(now.getFullYear() + offset, 0, 1);
    end = new Date(now.getFullYear() + offset + 1, 0, 1);
    label = String(start.getFullYear());
    for (let m = 0; m < 12; m++) buckets.push({ key: `${start.getFullYear()}-${String(m + 1).padStart(2, '0')}`, label: MONTHS[m] });
  } else if (period === 'month') {
    start = new Date(now.getFullYear(), now.getMonth() + offset, 1);
    end = new Date(start.getFullYear(), start.getMonth() + 1, 1);
    label = `${MONTHS[start.getMonth()]} ${start.getFullYear()}`;
    for (let d = start; d < end; d = addDays(d, 1)) buckets.push({ key: ymd(d), label: String(d.getDate()) });
  } else {
    throw new HttpError(400, 'Period must be week, month or year');
  }
  return { period, offset, from: ymd(start), to: ymd(end), label, buckets, bucketLen: period === 'year' ? 7 : 10 };
}

function allowedCats(user, action = 'view') {
  return (permsFor(user.role) || {})[action] || [];
}

/** Categories for a sales/usage report, after checking the user can view them. */
function reportCats(user, category) {
  const view = allowedCats(user);
  if (category) {
    if (!CATEGORIES.includes(category)) throw new HttpError(400, 'Unknown category');
    if (!view.includes(category)) throw new HttpError(403, 'Your role cannot view this category');
    return [category];
  }
  return view.filter((c) => CATEGORY_INFO[c].sellable);
}

const placeholders = (arr) => arr.map(() => '?').join(',');

/** Sales KPIs (or raw-material usage) for a date range. */
function periodTotals(db, cats, from, to) {
  if (!cats.length) return { revenue: 0, orders: 0, units: 0, avg_order: 0 };
  if (cats.length === 1 && cats[0] === 'raw') {
    const r = db
      .prepare(
        `SELECT COALESCE(SUM(-m.qty),0) AS units, COUNT(DISTINCT m.ref) AS orders, COALESCE(SUM(-m.qty * i.cost_price),0) AS revenue
         FROM movements m JOIN items i ON i.id = m.item_id
         WHERE i.category = 'raw' AND m.type IN ('OUT','PROD_OUT') AND m.created_at >= ? AND m.created_at < ?`
      )
      .get(from, to);
    return { revenue: money(r.revenue), orders: r.orders, units: round(r.units), avg_order: 0 };
  }
  const r = db
    .prepare(
      `SELECT COALESCE(SUM(sl.line_total),0) AS gross, COALESCE(SUM(sl.qty),0) AS units, COUNT(DISTINCT s.id) AS orders
       FROM sales s JOIN sale_lines sl ON sl.sale_id = s.id JOIN items i ON i.id = sl.item_id
       WHERE s.status = 'completed' AND s.created_at >= ? AND s.created_at < ? AND i.category IN (${placeholders(cats)})`
    )
    .get(from, to, ...cats);
  // Discounts are per invoice; apportion them only when every sellable category is included.
  let revenue = r.gross;
  const allSellable = CATEGORIES.filter((c) => CATEGORY_INFO[c].sellable);
  if (allSellable.every((c) => cats.includes(c))) {
    revenue = db
      .prepare(`SELECT COALESCE(SUM(total),0) AS t FROM sales WHERE status='completed' AND created_at >= ? AND created_at < ?`)
      .get(from, to).t;
  }
  return { revenue: money(revenue), orders: r.orders, units: round(r.units), avg_order: r.orders ? money(revenue / r.orders) : 0 };
}

/**
 * Best-to-worst ranking for a period. Includes items with zero movement so
 * slow / dead stock is visible at the bottom. Raw materials rank by usage.
 */
function rankItems(db, user, { period, offset, category, sort, now } = {}) {
  const cats = reportCats(user, category);
  const range = periodRange(period, offset, now);
  const prev = periodRange(period, Number(offset || 0) - 1, now);
  const usage = cats.length === 1 && cats[0] === 'raw';
  // Mixed categories have mixed units (pcs of hinges vs. doors), so rank them by value by default.
  const sortBy = sort === 'qty' || sort === 'value' ? sort : cats.length > 1 ? 'value' : 'qty';
  const { buckets, ...rangeInfo } = range;
  if (!cats.length) return { range: rangeInfo, sort: sortBy, usage, totals: periodTotals(db, [], '', ''), previous: null, items: [] };

  const qtySql = usage
    ? `SELECT m.item_id, SUM(-m.qty) AS qty, SUM(-m.qty * i.cost_price) AS value, COUNT(DISTINCT m.ref) AS orders
       FROM movements m JOIN items i ON i.id = m.item_id
       WHERE m.type IN ('OUT','PROD_OUT') AND m.created_at >= ? AND m.created_at < ? AND i.category IN (${placeholders(cats)})
       GROUP BY m.item_id`
    : `SELECT sl.item_id, SUM(sl.qty) AS qty, SUM(sl.line_total) AS value, COUNT(DISTINCT s.id) AS orders
       FROM sales s JOIN sale_lines sl ON sl.sale_id = s.id JOIN items i ON i.id = sl.item_id
       WHERE s.status = 'completed' AND s.created_at >= ? AND s.created_at < ? AND i.category IN (${placeholders(cats)})
       GROUP BY sl.item_id`;
  const stmt = db.prepare(qtySql);
  const cur = new Map(stmt.all(range.from, range.to, ...cats).map((r) => [r.item_id, r]));
  const old = new Map(stmt.all(prev.from, prev.to, ...cats).map((r) => [r.item_id, r]));

  const items = db
    .prepare(
      `SELECT id, sku, name, category, item_group, unit, qty AS stock, reorder_level, active
       FROM items WHERE category IN (${placeholders(cats)})`
    )
    .all(...cats)
    .filter((i) => i.active || cur.has(i.id))
    .map((i) => {
      const c = cur.get(i.id);
      const p = old.get(i.id);
      return {
        ...i,
        qty: round(c ? c.qty : 0),
        value: money(c ? c.value : 0),
        orders: c ? c.orders : 0,
        prev_qty: round(p ? p.qty : 0),
      };
    })
    .sort(sortBy === 'value'
      ? (a, b) => b.value - a.value || b.qty - a.qty || a.name.localeCompare(b.name)
      : (a, b) => b.qty - a.qty || b.value - a.value || a.name.localeCompare(b.name));

  const key = sortBy === 'value' ? 'value' : 'qty';
  const total = items.reduce((s, i) => s + i[key], 0);
  items.forEach((i, idx) => {
    i.rank = idx + 1;
    i.share = total ? round((i[key] / total) * 100, 1) : 0;
    i.change_pct = i.prev_qty ? round(((i.qty - i.prev_qty) / i.prev_qty) * 100, 1) : i.qty ? null : 0;
  });

  return {
    range: rangeInfo,
    sort: sortBy,
    previous: { from: prev.from, to: prev.to, label: prev.label, totals: periodTotals(db, cats, prev.from, prev.to) },
    usage,
    totals: periodTotals(db, cats, range.from, range.to),
    items,
  };
}

/** Revenue / units per day (week, month) or per month (year). */
function trend(db, user, { period, offset, category, now } = {}) {
  const cats = reportCats(user, category);
  const range = periodRange(period, offset, now);
  const usage = cats.length === 1 && cats[0] === 'raw';
  const map = new Map();
  if (cats.length) {
    const sql = usage
      ? `SELECT substr(m.created_at,1,${range.bucketLen}) AS k, SUM(-m.qty) AS units, SUM(-m.qty * i.cost_price) AS revenue
         FROM movements m JOIN items i ON i.id = m.item_id
         WHERE m.type IN ('OUT','PROD_OUT') AND i.category='raw' AND m.created_at >= ? AND m.created_at < ? GROUP BY k`
      : `SELECT substr(s.created_at,1,${range.bucketLen}) AS k, SUM(sl.qty) AS units, SUM(sl.line_total) AS revenue
         FROM sales s JOIN sale_lines sl ON sl.sale_id = s.id JOIN items i ON i.id = sl.item_id
         WHERE s.status='completed' AND s.created_at >= ? AND s.created_at < ? AND i.category IN (${placeholders(cats)}) GROUP BY k`;
    for (const r of db.prepare(sql).all(range.from, range.to, ...(usage ? [] : cats))) map.set(r.k, r);
  }
  return {
    range: { from: range.from, to: range.to, label: range.label, period: range.period, offset: range.offset },
    usage,
    points: range.buckets.map((b) => {
      const r = map.get(b.key);
      return { key: b.key, label: b.label, revenue: money(r ? r.revenue : 0), units: round(r ? r.units : 0) };
    }),
  };
}

function stockStats(db, cat) {
  return db
    .prepare(
      `SELECT COUNT(*) AS items,
              COALESCE(SUM(qty),0) AS units,
              COALESCE(SUM(qty * cost_price),0) AS stock_value,
              COALESCE(SUM(qty * sale_price),0) AS retail_value,
              COALESCE(SUM(CASE WHEN qty <= reorder_level AND qty > 0 THEN 1 ELSE 0 END),0) AS low_stock,
              COALESCE(SUM(CASE WHEN qty <= 0 THEN 1 ELSE 0 END),0) AS out_of_stock
       FROM items WHERE category = ? AND active = 1`
    )
    .get(cat);
}

function recentMovements(db, cats, limit = 10) {
  if (!cats.length) return [];
  return db
    .prepare(
      `SELECT m.*, i.sku, i.name, i.unit, i.category, u.full_name AS user_name
       FROM movements m JOIN items i ON i.id = m.item_id LEFT JOIN users u ON u.id = m.user_id
       WHERE i.category IN (${placeholders(cats)}) ORDER BY m.id DESC LIMIT ?`
    )
    .all(...cats, limit);
}

function lowStock(db, cats, limit = 50) {
  if (!cats.length) return [];
  return db
    .prepare(
      `SELECT id, sku, name, category, item_group, unit, qty, reorder_level FROM items
       WHERE active = 1 AND qty <= reorder_level AND category IN (${placeholders(cats)})
       ORDER BY (qty <= 0) DESC, (qty / CASE WHEN reorder_level > 0 THEN reorder_level ELSE 1 END) ASC LIMIT ?`
    )
    .all(...cats, limit);
}

function dashboard(db, user, now = new Date()) {
  const view = allowedCats(user);
  const categories = {};
  for (const c of view) {
    const s = stockStats(db, c);
    categories[c] = { ...s, units: round(s.units), stock_value: money(s.stock_value), retail_value: money(s.retail_value) };
  }
  const sellCats = view.filter((c) => CATEGORY_INFO[c].sellable);
  const today = ymd(now);
  const tomorrow = ymd(addDays(now, 1));
  const month = periodRange('month', 0, now);
  const ranking = sellCats.length ? rankItems(db, user, { period: 'month', offset: 0, now }) : null;
  return {
    categories,
    sales: sellCats.length
      ? {
          today: periodTotals(db, sellCats, today, tomorrow),
          month: periodTotals(db, sellCats, month.from, month.to),
          prev_month: ranking.previous.totals,
          month_label: month.label,
        }
      : null,
    top_sellers: ranking ? ranking.items.filter((i) => i.qty > 0).slice(0, 5) : [],
    trend: sellCats.length ? trend(db, user, { period: 'month', offset: 0, now }).points : [],
    low_stock: lowStock(db, view, 10),
    recent: recentMovements(db, view, 10),
  };
}

function categorySummary(db, user, cat, now = new Date()) {
  if (!allowedCats(user).includes(cat)) throw new HttpError(403, 'Your role cannot view this category');
  const s = stockStats(db, cat);
  const groups = db
    .prepare(
      `SELECT item_group AS name, COUNT(*) AS items, SUM(qty) AS units, SUM(qty * cost_price) AS stock_value
       FROM items WHERE category = ? AND active = 1 GROUP BY item_group ORDER BY stock_value DESC`
    )
    .all(cat)
    .map((g) => ({ ...g, units: round(g.units), stock_value: money(g.stock_value) }));
  const month = periodRange('month', 0, now);
  return {
    category: cat,
    label: CATEGORY_INFO[cat].label,
    stats: { ...s, units: round(s.units), stock_value: money(s.stock_value), retail_value: money(s.retail_value) },
    month: { label: month.label, ...periodTotals(db, [cat], month.from, month.to) },
    groups,
    low_stock: lowStock(db, [cat], 10),
    recent: recentMovements(db, [cat], 8),
  };
}

module.exports = { periodRange, rankItems, trend, dashboard, categorySummary, recentMovements, lowStock, allowedCats };
