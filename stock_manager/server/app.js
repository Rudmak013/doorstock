'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { stamp, tx } = require('./db');
const { CATEGORIES, CATEGORY_INFO, ROLES, permsFor, can } = require('./permissions');
const { hashPassword, verifyPassword, newToken, hashToken, LoginLimiter } = require('./security');
const svc = require('./services');
const reports = require('./reports');

const { HttpError } = svc;
const SESSION_COOKIE = 'ds_session';
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
const MAX_BODY = 1024 * 1024;
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function createApp({ db, dataDir, secureCookies = false }) {
  const limiter = new LoginLimiter();
  const routes = [];
  const route = (method, pattern, handler, { auth = true } = {}) => {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '$');
    routes.push({ method, re, keys, handler, auth });
  };

  // ---------- helpers ----------
  const publicUser = (u) => ({
    id: u.id,
    username: u.username,
    full_name: u.full_name,
    role: u.role,
    active: !!u.active,
    must_change_password: !!u.must_change_password,
    created_at: u.created_at,
    last_login_at: u.last_login_at,
  });
  const userFromRequest = (req) => {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (!token) return null;
    const row = db
      .prepare(
        `SELECT u.*, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ? AND u.active = 1`
      )
      .get(hashToken(token));
    if (!row || row.expires_at < Date.now()) return null;
    return row;
  };
  const cookie = (value, maxAgeSec) =>
    `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${secureCookies ? '; Secure' : ''}`;

  const listQuery = (q) => ({
    limit: Math.min(Math.max(parseInt(q.limit, 10) || 50, 1), 500),
    offset: Math.max(parseInt(q.offset, 10) || 0, 0),
  });

  // ---------- auth ----------
  route(
    'POST',
    '/api/auth/login',
    ({ body, req, res }) => {
      const username = svc.str(body.username, 'Username', { required: true, max: 60 });
      const password = String(body.password || '');
      const key = `${req.socket.remoteAddress}|${username.toLowerCase()}`;
      if (limiter.blocked(key)) throw new HttpError(429, 'Too many failed attempts. Try again in 15 minutes.');
      const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
      if (!user || !user.active || !verifyPassword(password, user.password_hash)) {
        limiter.fail(key);
        throw new HttpError(401, 'Invalid username or password');
      }
      limiter.clear(key);
      const token = newToken();
      const now = stamp();
      db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
      db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)').run(
        hashToken(token),
        user.id,
        now,
        Date.now() + SESSION_TTL_MS
      );
      db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(now, user.id);
      svc.audit(db, user, 'auth.login', { username: user.username });
      res.setHeader('Set-Cookie', cookie(token, SESSION_TTL_MS / 1000));
      return { user: publicUser(user), perms: permsFor(user.role) };
    },
    { auth: false }
  );

  route(
    'POST',
    '/api/auth/logout',
    ({ req, res }) => {
      const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
      if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token));
      res.setHeader('Set-Cookie', cookie('', 0));
      return { ok: true };
    },
    { auth: false }
  );

  route('GET', '/api/me', ({ user }) => ({
    user: publicUser(user),
    perms: permsFor(user.role),
    categories: CATEGORY_INFO,
    roles: Object.fromEntries(Object.entries(ROLES).map(([k, v]) => [k, v.label])),
    channels: svc.CHANNELS,
    payment_methods: svc.PAYMENT_METHODS,
  }));

  route('POST', '/api/me/password', ({ user, body }) => {
    const current = String(body.current_password || '');
    const next = String(body.new_password || '');
    if (!verifyPassword(current, user.password_hash)) throw new HttpError(400, 'Current password is incorrect');
    validatePassword(next);
    if (next === current) throw new HttpError(400, 'New password must be different');
    db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?').run(hashPassword(next), user.id);
    svc.audit(db, user, 'user.password_change', { id: user.id });
    return { ok: true };
  });

  // ---------- users (admin) ----------
  route('GET', '/api/users', ({ user }) => {
    svc.requirePerm(user, 'users');
    return db.prepare('SELECT * FROM users ORDER BY active DESC, full_name').all().map(publicUser);
  });

  route('POST', '/api/users', ({ user, body }) => {
    svc.requirePerm(user, 'users');
    const username = svc.str(body.username, 'Username', { required: true, max: 40 });
    if (!/^[a-zA-Z0-9._-]{3,40}$/.test(username)) throw new HttpError(400, 'Username: 3-40 letters, digits, dot, dash or underscore');
    const full_name = svc.str(body.full_name, 'Full name', { required: true, max: 80 });
    if (!ROLES[body.role]) throw new HttpError(400, 'Unknown role');
    validatePassword(String(body.password || ''));
    if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) throw new HttpError(409, 'Username already taken');
    const { lastInsertRowid } = db
      .prepare(
        'INSERT INTO users (username, full_name, role, password_hash, must_change_password, created_at) VALUES (?, ?, ?, ?, 1, ?)'
      )
      .run(username, full_name, body.role, hashPassword(body.password), stamp());
    svc.audit(db, user, 'user.create', { id: Number(lastInsertRowid), username, role: body.role });
    return publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(lastInsertRowid));
  });

  route('PUT', '/api/users/:id', ({ user, body, params }) => {
    svc.requirePerm(user, 'users');
    const target = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(params.id));
    if (!target) throw new HttpError(404, 'User not found');
    const full_name = body.full_name === undefined ? target.full_name : svc.str(body.full_name, 'Full name', { required: true, max: 80 });
    const role = body.role === undefined ? target.role : body.role;
    if (!ROLES[role]) throw new HttpError(400, 'Unknown role');
    const active = body.active === undefined ? target.active : body.active ? 1 : 0;
    return tx(db, () => {
      if (target.role === 'admin' && (role !== 'admin' || !active)) {
        const { n } = db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1 AND id <> ?").get(target.id);
        if (n === 0) throw new HttpError(409, 'At least one active administrator is required');
      }
      db.prepare('UPDATE users SET full_name = ?, role = ?, active = ? WHERE id = ?').run(full_name, role, active, target.id);
      if (body.password) {
        validatePassword(String(body.password));
        db.prepare('UPDATE users SET password_hash = ?, must_change_password = 1 WHERE id = ?').run(hashPassword(body.password), target.id);
      }
      if (!active || body.password) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(target.id);
      svc.audit(db, user, 'user.update', { id: target.id, role, active, password_reset: !!body.password });
      return publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(target.id));
    });
  });

  // ---------- items ----------
  route('GET', '/api/items', ({ user, query }) => {
    const view = reports.allowedCats(user);
    let cats = view;
    if (query.category) {
      if (!view.includes(query.category)) throw new HttpError(403, 'Your role cannot view this category');
      cats = [query.category];
    }
    if (!cats.length) return [];
    const where = [`category IN (${cats.map(() => '?').join(',')})`];
    const args = [...cats];
    if (query.include_archived !== '1') where.push('active = 1');
    if (query.q) {
      where.push('(sku LIKE ? OR name LIKE ? OR item_group LIKE ? OR specs LIKE ?)');
      const like = `%${String(query.q).slice(0, 60)}%`;
      args.push(like, like, like, like);
    }
    if (query.low === '1') where.push('qty <= reorder_level');
    return db.prepare(`SELECT * FROM items WHERE ${where.join(' AND ')} ORDER BY category, item_group, name`).all(...args);
  });

  route('GET', '/api/items/:id', ({ user, params }) => {
    const item = svc.getItem(db, params.id);
    if (!can(user, 'view', item.category)) throw new HttpError(403, 'Your role cannot view this category');
    const monthly = db
      .prepare(
        `SELECT substr(s.created_at,1,7) AS month, SUM(sl.qty) AS qty, SUM(sl.line_total) AS revenue
         FROM sale_lines sl JOIN sales s ON s.id = sl.sale_id
         WHERE sl.item_id = ? AND s.status = 'completed' AND s.created_at >= date('now','localtime','start of month','-11 months')
         GROUP BY month ORDER BY month`
      )
      .all(item.id);
    return { item, monthly };
  });

  route('POST', '/api/items', ({ user, body }) => svc.createItem(db, user, body));
  route('PUT', '/api/items/:id', ({ user, body, params }) => svc.updateItem(db, user, params.id, body));

  // ---------- stock ----------
  route('POST', '/api/stock/move', ({ user, body }) => svc.moveStock(db, user, body));

  route('GET', '/api/movements', ({ user, query }) => {
    const { where, args } = movementFilter(user, query);
    const { limit, offset } = listQuery(query);
    const rows = db
      .prepare(
        `SELECT m.*, i.sku, i.name, i.unit, i.category, u.full_name AS user_name
         FROM movements m JOIN items i ON i.id = m.item_id LEFT JOIN users u ON u.id = m.user_id
         WHERE ${where} ORDER BY m.id DESC LIMIT ? OFFSET ?`
      )
      .all(...args, limit, offset);
    const { n } = db.prepare(`SELECT COUNT(*) AS n FROM movements m JOIN items i ON i.id = m.item_id WHERE ${where}`).get(...args);
    return { rows, total: n, limit, offset };
  });

  function movementFilter(user, query) {
    const view = reports.allowedCats(user);
    let cats = view;
    if (query.category) {
      if (!view.includes(query.category)) throw new HttpError(403, 'Your role cannot view this category');
      cats = [query.category];
    }
    if (!cats.length) throw new HttpError(403, 'No categories available');
    const where = [`i.category IN (${cats.map(() => '?').join(',')})`];
    const args = [...cats];
    if (query.item_id) (where.push('m.item_id = ?'), args.push(Number(query.item_id)));
    if (query.type) (where.push('m.type = ?'), args.push(String(query.type)));
    if (query.from) (where.push('m.created_at >= ?'), args.push(String(query.from)));
    if (query.to) (where.push('m.created_at < ?'), args.push(nextDay(String(query.to))));
    if (query.q) {
      where.push('(i.sku LIKE ? OR i.name LIKE ? OR m.ref LIKE ? OR m.party LIKE ?)');
      const like = `%${String(query.q).slice(0, 60)}%`;
      args.push(like, like, like, like);
    }
    return { where: where.join(' AND '), args };
  }

  // ---------- sales ----------
  route('POST', '/api/sales', ({ user, body }) => svc.createSale(db, user, body));
  route('GET', '/api/sales', ({ user, query }) => {
    if (!can(user, 'sell') && !can(user, 'reports')) throw new HttpError(403, 'Not allowed');
    const { limit, offset } = listQuery(query);
    const where = ['1=1'];
    const args = [];
    if (query.from) (where.push('s.created_at >= ?'), args.push(String(query.from)));
    if (query.to) (where.push('s.created_at < ?'), args.push(nextDay(String(query.to))));
    if (query.q) {
      where.push('(s.invoice_no LIKE ? OR s.customer_name LIKE ? OR s.customer_phone LIKE ?)');
      const like = `%${String(query.q).slice(0, 60)}%`;
      args.push(like, like, like);
    }
    const rows = db
      .prepare(
        `SELECT s.*, u.full_name AS user_name, (SELECT COUNT(*) FROM sale_lines WHERE sale_id = s.id) AS line_count
         FROM sales s LEFT JOIN users u ON u.id = s.user_id WHERE ${where.join(' AND ')}
         ORDER BY s.id DESC LIMIT ? OFFSET ?`
      )
      .all(...args, limit, offset);
    const { n } = db.prepare(`SELECT COUNT(*) AS n FROM sales s WHERE ${where.join(' AND ')}`).get(...args);
    return { rows, total: n, limit, offset };
  });
  route('GET', '/api/sales/:id', ({ user, params }) => {
    if (!can(user, 'sell') && !can(user, 'reports')) throw new HttpError(403, 'Not allowed');
    return svc.getSale(db, params.id);
  });
  route('POST', '/api/sales/:id/void', ({ user, params, body }) => svc.voidSale(db, user, params.id, body));

  // ---------- production ----------
  route('POST', '/api/production', ({ user, body }) => svc.recordProduction(db, user, body));
  route('GET', '/api/production', ({ user, query }) => {
    svc.requirePerm(user, 'production');
    const { limit, offset } = listQuery(query);
    const runs = db
      .prepare(
        `SELECT p.*, i.sku, i.name, i.unit, u.full_name AS user_name FROM production_runs p
         JOIN items i ON i.id = p.output_item_id LEFT JOIN users u ON u.id = p.user_id
         ORDER BY p.id DESC LIMIT ? OFFSET ?`
      )
      .all(limit, offset);
    const inputs = db.prepare(
      `SELECT m.qty, i.sku, i.name, i.unit FROM movements m JOIN items i ON i.id = m.item_id WHERE m.ref = ? AND m.type = 'PROD_OUT'`
    );
    for (const r of runs) r.inputs = inputs.all(r.ref).map((x) => ({ ...x, qty: -x.qty }));
    return runs;
  });

  // ---------- reports ----------
  route('GET', '/api/dashboard', ({ user }) => reports.dashboard(db, user));
  route('GET', '/api/categories/:cat/summary', ({ user, params }) => reports.categorySummary(db, user, params.cat));
  route('GET', '/api/reports/ranking', ({ user, query }) => {
    svc.requirePerm(user, 'reports');
    return reports.rankItems(db, user, { period: query.period || 'month', offset: query.offset, category: query.category || undefined, sort: query.sort });
  });
  route('GET', '/api/reports/trend', ({ user, query }) => {
    svc.requirePerm(user, 'reports');
    return reports.trend(db, user, { period: query.period || 'month', offset: query.offset, category: query.category || undefined });
  });

  // ---------- CSV exports ----------
  route('GET', '/api/export/items.csv', ({ user, query, res }) => {
    const cats = query.category ? [svc.category(query.category)] : reports.allowedCats(user);
    for (const c of cats) if (!can(user, 'view', c)) throw new HttpError(403, 'Not allowed');
    if (!cats.length) throw new HttpError(403, 'Not allowed');
    const rows = db
      .prepare(`SELECT * FROM items WHERE active = 1 AND category IN (${cats.map(() => '?').join(',')}) ORDER BY category, item_group, name`)
      .all(...cats);
    return sendCsv(res, `stock-${query.category || 'all'}-${stamp().slice(0, 10)}.csv`, [
      ['Category', 'SKU', 'Name', 'Group', 'Specs', 'Location', 'Unit', 'Qty', 'Reorder level', 'Cost price', 'Sale price', 'Stock value'],
      ...rows.map((r) => [CATEGORY_INFO[r.category].label, r.sku, r.name, r.item_group, r.specs, r.location, r.unit, r.qty, r.reorder_level, r.cost_price, r.sale_price, svc.money(r.qty * r.cost_price)]),
    ]);
  });
  route('GET', '/api/export/movements.csv', ({ user, query, res }) => {
    const { where, args } = movementFilter(user, query);
    const rows = db
      .prepare(
        `SELECT m.*, i.sku, i.name, i.unit, i.category, u.full_name AS user_name
         FROM movements m JOIN items i ON i.id = m.item_id LEFT JOIN users u ON u.id = m.user_id
         WHERE ${where} ORDER BY m.id DESC LIMIT 100000`
      )
      .all(...args);
    return sendCsv(res, `movements-${stamp().slice(0, 10)}.csv`, [
      ['Date', 'Type', 'Category', 'SKU', 'Item', 'Qty', 'Unit', 'Balance after', 'Reference', 'Party', 'Note', 'User'],
      ...rows.map((r) => [r.created_at, r.type, CATEGORY_INFO[r.category].label, r.sku, r.name, r.qty, r.unit, r.balance_after, r.ref, r.party, r.note, r.user_name || '']),
    ]);
  });
  route('GET', '/api/export/ranking.csv', ({ user, query, res }) => {
    svc.requirePerm(user, 'reports');
    const r = reports.rankItems(db, user, { period: query.period || 'month', offset: query.offset, category: query.category || undefined, sort: query.sort });
    return sendCsv(res, `ranking-${r.range.period}-${r.range.from}.csv`, [
      ['Rank', 'SKU', 'Item', 'Category', 'Group', r.usage ? 'Qty used' : 'Qty sold', 'Unit', r.usage ? 'Value used' : 'Revenue', 'Share %', 'Previous period qty', 'Change %', 'Current stock'],
      ...r.items.map((i) => [i.rank, i.sku, i.name, CATEGORY_INFO[i.category].label, i.item_group, i.qty, i.unit, i.value, i.share, i.prev_qty, i.change_pct ?? 'new', i.stock]),
    ]);
  });

  // ---------- backup ----------
  route('GET', '/api/admin/backup', ({ user, res }) => {
    svc.requirePerm(user, 'backup');
    if (!dataDir) throw new HttpError(400, 'Backups are not available for in-memory databases');
    const dir = path.join(dataDir, 'backups');
    fs.mkdirSync(dir, { recursive: true });
    const name = `doorstock-backup-${stamp().replace(/[: ]/g, '-')}.db`;
    const file = path.join(dir, name);
    db.prepare('VACUUM INTO ?').run(file);
    svc.audit(db, user, 'backup.create', { file: name });
    const data = fs.readFileSync(file);
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${name}"`,
      'Content-Length': data.length,
      'Cache-Control': 'no-store',
    });
    res.end(data);
    return undefined;
  });

  route('GET', '/api/audit', ({ user, query }) => {
    svc.requirePerm(user, 'users');
    const { limit, offset } = listQuery(query);
    return db
      .prepare(
        'SELECT a.*, u.full_name AS user_name FROM audit_log a LEFT JOIN users u ON u.id = a.user_id ORDER BY a.id DESC LIMIT ? OFFSET ?'
      )
      .all(limit, offset);
  });

  route('GET', '/api/health', () => ({ ok: true, time: stamp() }), { auth: false });

  // ---------- request handling ----------
  async function handle(req, res) {
    setSecurityHeaders(res);
    const url = new URL(req.url, 'http://local');
    try {
      if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
      return serveStatic(req, res, url.pathname);
    } catch (err) {
      sendError(res, err);
    }
  }

  async function handleApi(req, res, url) {
    const match = routes.find((r) => r.method === req.method && r.re.test(url.pathname));
    if (!match) throw new HttpError(404, 'Not found');
    const params = {};
    const m = url.pathname.match(match.re);
    match.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1])));
    let user = null;
    if (match.auth) {
      user = userFromRequest(req);
      if (!user) throw new HttpError(401, 'Please sign in');
      const passwordFree = ['/api/me', '/api/me/password', '/api/auth/logout'];
      if (user.must_change_password && !passwordFree.includes(url.pathname)) {
        throw new HttpError(403, 'Please change your password first', { code: 'MUST_CHANGE_PASSWORD' });
      }
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      // CSRF defence in depth (cookie is SameSite=Strict): only accept JSON bodies.
      const ct = req.headers['content-type'] || '';
      if (!ct.startsWith('application/json')) throw new HttpError(415, 'Content-Type must be application/json');
    }
    const body = req.method === 'GET' ? {} : await readJson(req);
    const query = Object.fromEntries(url.searchParams);
    const result = await match.handler({ req, res, user, params, query, body });
    if (res.writableEnded || res.headersSent) return;
    const json = JSON.stringify(result === undefined ? { ok: true } : result);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(json);
  }

  function serveStatic(req, res, pathname) {
    let rel = decodeURIComponent(pathname);
    if (rel === '/' || !path.extname(rel)) rel = '/index.html';
    const file = path.normalize(path.join(PUBLIC_DIR, rel));
    if (!file.startsWith(PUBLIC_DIR + path.sep)) throw new HttpError(404, 'Not found');
    fs.stat(file, (err, st) => {
      if (err || !st.isFile()) return sendError(res, new HttpError(404, 'Not found'));
      const ext = path.extname(file);
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Content-Length': st.size,
        'Cache-Control': ext === '.html' || file.endsWith('sw.js') ? 'no-cache' : 'public, max-age=300',
      });
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(file).pipe(res);
    });
  }

  return http.createServer((req, res) => {
    handle(req, res).catch((err) => sendError(res, err));
  });
}

// ---------- utilities ----------
function validatePassword(pw) {
  if (pw.length < 8) throw new HttpError(400, 'Password must be at least 8 characters');
  if (pw.length > 200) throw new HttpError(400, 'Password is too long');
}

function nextDay(d) {
  const [y, m, day] = d.slice(0, 10).split('-').map(Number);
  if (!y || !m || !day) throw new HttpError(400, 'Invalid date');
  return stamp(new Date(y, m - 1, day + 1)).slice(0, 10);
}

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new HttpError(413, 'Request too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(v && typeof v === 'object' ? v : {});
      } catch {
        reject(new HttpError(400, 'Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function csvCell(v) {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d/.test(s)) s = `'${s}`; // spreadsheet formula injection guard
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function sendCsv(res, filename, rows) {
  const body = '﻿' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n');
  res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="${filename}"`,
    'Cache-Control': 'no-store',
  });
  res.end(body);
  return undefined;
}

function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'"
  );
}

function sendError(res, err) {
  const status = err instanceof HttpError ? err.status : 500;
  if (status === 500) console.error(err);
  if (res.headersSent) return res.end();
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ error: status === 500 ? 'Internal server error' : err.message, ...(err.details || {}) }));
}

module.exports = { createApp };
