'use strict';
/**
 * Fills the database with realistic demo data: staff accounts, items in all three
 * categories, and ~13 months of sales, production runs and deliveries, so the
 * dashboards and best/worst-seller analytics have something to show.
 *
 *   npm run seed:demo            (refuses if items already exist)
 *   npm run seed:demo -- --force (adds demo data anyway)
 */
const path = require('node:path');
const { openDb, tx, stamp } = require('../server/db');
const { hashPassword } = require('../server/security');
const svc = require('../server/services');

function seedDemo(db, { now = new Date(), days = 400 } = {}) {
  let s = 42;
  const rand = () => ((s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296);
  const pick = (weighted) => {
    const total = weighted.reduce((a, w) => a + w.weight, 0);
    let r = rand() * total;
    for (const w of weighted) if ((r -= w.weight) <= 0) return w;
    return weighted[weighted.length - 1];
  };

  return tx(db, () => {
    const addUser = (username, full_name, role) => {
      const ex = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
      if (ex) return ex;
      db.prepare(
        'INSERT INTO users (username, full_name, role, password_hash, must_change_password, created_at) VALUES (?, ?, ?, ?, 0, ?)'
      ).run(username, full_name, role, hashPassword('password123'), stamp());
      return db.prepare('SELECT * FROM users WHERE username = ?').get(username);
    };
    const admin = db.prepare("SELECT * FROM users WHERE role = 'admin' ORDER BY id LIMIT 1").get();
    const manager = addUser('manager', 'Priya Mehta', 'manager');
    const store = addUser('store', 'Ramesh Patel', 'store');
    const sales = addUser('sales', 'Anjali Shah', 'sales');

    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - days, 9, 0, 0);
    const at0 = stamp(start);
    const mk = (category, rows) =>
      rows.map(([sku, name, item_group, unit, cost, price, reorder, opening, specs = '', weight = 1]) => ({
        ...svc.createItem(db, admin, { category, sku, name, item_group, unit, cost_price: cost, sale_price: price, reorder_level: reorder, opening_qty: opening, specs, location: category === 'hardware' ? 'Showroom' : category === 'door' ? 'Finished goods bay' : 'Raw store' }, { at: at0 }),
        weight,
      }));

    const raw = mk('raw', [
      ['RM-TEAK-PL', 'Teak wood plank', 'Timber', 'cft', 3200, 0, 40, 220, 'Grade A, seasoned'],
      ['RM-PINE-PL', 'Pine wood plank', 'Timber', 'cft', 1100, 0, 60, 300, 'Kiln dried'],
      ['RM-PLY-19', 'Plywood 19 mm', 'Boards', 'sheet', 2400, 0, 30, 150, '8x4 ft, BWP'],
      ['RM-PLY-12', 'Plywood 12 mm', 'Boards', 'sheet', 1650, 0, 30, 120, '8x4 ft, MR'],
      ['RM-FLUSH-CORE', 'Flush door core block', 'Boards', 'pcs', 1350, 0, 40, 160, '32 mm block board'],
      ['RM-LAM-1MM', 'Decorative laminate 1 mm', 'Surface', 'sheet', 950, 0, 50, 260, '8x4 ft, assorted'],
      ['RM-VENEER', 'Teak veneer sheet', 'Surface', 'sheet', 1800, 0, 25, 90, '0.5 mm natural'],
      ['RM-PVC-SHEET', 'PVC sheet 6 mm', 'Surface', 'sheet', 1200, 0, 30, 140],
      ['RM-WPC-BOARD', 'WPC board 30 mm', 'Boards', 'sheet', 4200, 0, 15, 60],
      ['RM-GLASS-TGH', 'Toughened glass 8 mm', 'Glass', 'sqft', 160, 0, 120, 600],
      ['RM-ADH-PVA', 'PVA wood adhesive', 'Consumables', 'kg', 210, 0, 50, 220],
      ['RM-PU-POLISH', 'PU polish', 'Consumables', 'ltr', 640, 0, 40, 160],
      ['RM-PRIMER', 'Wood primer', 'Consumables', 'ltr', 260, 0, 40, 150],
      ['RM-SCREW-BOX', 'Wood screws (box of 200)', 'Fasteners', 'box', 180, 0, 25, 120],
      ['RM-NAIL', 'Wire nails', 'Fasteners', 'kg', 95, 0, 25, 100],
      ['RM-SANDPAPER', 'Sandpaper 120 grit', 'Consumables', 'pcs', 12, 0, 300, 1500],
    ]);
    const R = Object.fromEntries(raw.map((r) => [r.sku, r]));

    const doorDefs = [
      ['DR-TEAK-PNL-7x3', 'Teak panel door 7x3 ft', 'Solid wood', 'pcs', 14500, 23500, 6, 18, '35 mm, 4 panel', 5, { 'RM-TEAK-PL': 3.5, 'RM-ADH-PVA': 0.5, 'RM-PU-POLISH': 1, 'RM-SANDPAPER': 6 }],
      ['DR-FLUSH-LAM-7x3', 'Flush door laminated 7x3 ft', 'Flush', 'pcs', 4200, 7200, 15, 40, '32 mm, both sides laminate', 12, { 'RM-FLUSH-CORE': 1, 'RM-LAM-1MM': 2, 'RM-ADH-PVA': 0.8 }],
      ['DR-FLUSH-VNR-7x3', 'Flush door teak veneer 7x3 ft', 'Flush', 'pcs', 5600, 9400, 10, 25, '32 mm, polished veneer', 7, { 'RM-FLUSH-CORE': 1, 'RM-VENEER': 2, 'RM-PU-POLISH': 0.8, 'RM-ADH-PVA': 0.6 }],
      ['DR-MEMB-7x3', 'Membrane door 7x3 ft', 'Membrane', 'pcs', 5100, 8600, 10, 22, 'Pressed design, matt', 6, { 'RM-PLY-19': 0.6, 'RM-PRIMER': 0.5 }],
      ['DR-PVC-BATH', 'PVC bathroom door 6.5x2.5 ft', 'PVC / WPC', 'pcs', 2600, 4300, 15, 35, 'Waterproof', 10, { 'RM-PVC-SHEET': 1.2, 'RM-SCREW-BOX': 0.2 }],
      ['DR-WPC-7x3', 'WPC door 7x3 ft', 'PVC / WPC', 'pcs', 6400, 10500, 8, 16, 'Termite proof', 4, { 'RM-WPC-BOARD': 1.1, 'RM-SCREW-BOX': 0.3 }],
      ['DR-GLASS-PNL', 'Glass panel door 7x3 ft', 'Glass', 'pcs', 9800, 16800, 4, 8, 'Pine frame, 8 mm toughened', 2, { 'RM-PINE-PL': 2, 'RM-GLASS-TGH': 12, 'RM-PU-POLISH': 0.6 }],
      ['DR-MAIN-DBL', 'Main entrance double door', 'Solid wood', 'set', 38000, 62000, 2, 5, 'Carved teak, 8x5 ft', 1, { 'RM-TEAK-PL': 9, 'RM-PU-POLISH': 2.5, 'RM-ADH-PVA': 1 }],
      ['DR-FIRE-60', 'Fire rated door 60 min', 'Special', 'pcs', 16500, 27500, 3, 6, 'Certified, with vision panel', 1, { 'RM-PLY-19': 1.5, 'RM-GLASS-TGH': 2, 'RM-PRIMER': 1 }],
      ['DR-SLIDE-WARD', 'Sliding wardrobe shutter', 'Flush', 'pcs', 3100, 5400, 8, 20, '6x2 ft, laminate', 3, { 'RM-PLY-12': 0.8, 'RM-LAM-1MM': 1.5 }],
    ];
    const doors = mk('door', doorDefs.map((d) => d.slice(0, 10)));
    const bom = Object.fromEntries(doorDefs.map((d) => [d[0].toUpperCase(), d[10]]));

    const hardware = mk('hardware', [
      ['HW-MORT-LOCK', 'Mortise lock set with handles', 'Locks', 'set', 1450, 2650, 10, 40, 'SS satin, 3 keys', 9],
      ['HW-CYL-LOCK', 'Cylindrical knob lock', 'Locks', 'pcs', 520, 990, 10, 35, '', 6],
      ['HW-SMART-LOCK', 'Digital smart lock', 'Locks', 'pcs', 9200, 15500, 3, 8, 'Fingerprint + PIN + app', 2],
      ['HW-HANDLE-SS', 'SS pull handle 12 in', 'Handles', 'pcs', 380, 750, 15, 60, '', 7],
      ['HW-HANDLE-BRS', 'Brass lever handle', 'Handles', 'pair', 1250, 2350, 6, 20, 'Antique finish', 3],
      ['HW-HINGE-SS4', 'SS butt hinge 4 in', 'Hinges', 'pcs', 65, 140, 100, 400, '', 14],
      ['HW-HINGE-HYD', 'Hydraulic soft-close hinge', 'Hinges', 'pcs', 160, 320, 40, 150, '', 6],
      ['HW-TOWER-BOLT', 'Tower bolt 6 in', 'Bolts', 'pcs', 70, 150, 60, 200, '', 8],
      ['HW-ALDROP', 'Aldrop 10 in', 'Bolts', 'pcs', 240, 480, 20, 70, '', 4],
      ['HW-STOPPER', 'Magnetic door stopper', 'Accessories', 'pcs', 110, 260, 30, 120, '', 7],
      ['HW-CLOSER', 'Hydraulic door closer', 'Accessories', 'pcs', 1350, 2450, 5, 15, '60 kg rating', 2],
      ['HW-VIEWER', 'Door viewer 200°', 'Accessories', 'pcs', 140, 320, 15, 50, '', 3],
      ['HW-KICK-PLATE', 'SS kick plate', 'Accessories', 'pcs', 520, 990, 4, 10, '', 1],
      ['HW-SEAL-STRIP', 'Weather seal strip 7 ft', 'Accessories', 'pcs', 90, 210, 30, 100, '', 0.5],
    ]);

    const users = { admin, manager, store, sales };
    const customers = ['Shah Constructions', 'Mehul Interiors', 'Walk-in customer', 'Green Valley Builders', 'R K Developers', 'Walk-in customer', 'Patel Residency', 'Sunrise Homes', 'Walk-in customer'];

    const restockRaw = (item, at) =>
      svc.moveStock(db, store, { item_id: item.id, type: 'IN', qty: Math.max(item.reorder_level * 4, 20), party: 'Regular supplier', ref: `GRN-${at.slice(2, 10).replaceAll('-', '')}`, note: 'Purchase delivery' }, { at });
    const produce = (door, qty, at) => {
      const inputs = Object.entries(bom[door.sku]).map(([sku, per]) => {
        const r = svc.getItem(db, R[sku].id);
        const need = Math.round(per * qty * 100) / 100;
        if (r.qty < need) restockRaw(r, at);
        return { item_id: r.id, qty: need };
      });
      svc.recordProduction(db, store, { output_item_id: door.id, output_qty: qty, inputs, note: 'Batch' }, { at });
    };

    let saleCount = 0;
    for (let d = 1; d <= days; d++) {
      const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + d);
      if (day > now) break;
      const season = 1 + 0.35 * Math.sin((day.getMonth() / 12) * 2 * Math.PI) + (d / days) * 0.4; // growth + seasonality
      const n = Math.floor(rand() * 5 * season) + (day.getDay() === 0 ? 0 : 1);
      for (let k = 0; k < n; k++) {
        const t = new Date(day.getFullYear(), day.getMonth(), day.getDate(), 10 + Math.floor(rand() * 9), Math.floor(rand() * 60));
        if (t > now) continue;
        const at = stamp(t);
        const isShowroom = rand() < 0.65;
        const lines = [];
        const pool = isShowroom ? [...hardware, ...doors.filter((x) => x.weight >= 4)] : [...doors, ...hardware];
        const nLines = 1 + Math.floor(rand() * 3);
        for (let j = 0; j < nLines; j++) {
          const it = pick(pool);
          if (lines.some((l) => l.item_id === it.id)) continue;
          const cur = svc.getItem(db, it.id);
          const qty = it.category === 'hardware' ? 1 + Math.floor(rand() * (it.unit === 'pcs' && it.sale_price < 300 ? 12 : 3)) : 1 + Math.floor(rand() * (isShowroom ? 2 : 6));
          if (cur.qty < qty) {
            if (it.category === 'door') produce(cur, Math.max(cur.reorder_level * 2, qty), at);
            else svc.moveStock(db, sales, { item_id: it.id, type: 'IN', qty: Math.max(cur.reorder_level * 3, qty), party: 'Hardware distributor', note: 'Showroom replenishment' }, { at });
          }
          lines.push({ item_id: it.id, qty, unit_price: rand() < 0.2 ? Math.round(cur.sale_price * 0.95) : cur.sale_price });
        }
        if (!lines.length) continue;
        const sub = lines.reduce((a, l) => a + l.qty * l.unit_price, 0);
        const seller = isShowroom ? sales : rand() < 0.5 ? manager : admin;
        svc.createSale(
          db,
          seller,
          {
            lines,
            customer_name: customers[Math.floor(rand() * customers.length)],
            channel: isShowroom ? 'showroom' : rand() < 0.7 ? 'factory' : 'dealer',
            payment_method: ['cash', 'upi', 'card', 'bank', 'credit'][Math.floor(rand() * 5)],
            discount: sub > 20000 && rand() < 0.4 ? Math.round(sub * 0.03) : 0,
          },
          { at }
        );
        saleCount++;
      }
      // weekly production top-up on Saturdays
      if (day.getDay() === 6) {
        for (const door of doors) {
          const cur = svc.getItem(db, door.id);
          if (cur.qty <= cur.reorder_level) produce(cur, cur.reorder_level * 2, stamp(new Date(day.getFullYear(), day.getMonth(), day.getDate(), 17)));
        }
      }
    }
    // leave a few items below reorder level so alerts show
    const lowAt = stamp(new Date(now.getTime() - 3600 * 1000));
    for (const sku of ['RM-VENEER', 'RM-GLASS-TGH']) {
      const it = svc.getItem(db, R[sku].id);
      const target = Math.round(it.reorder_level * 0.5);
      if (it.qty > target) svc.moveStock(db, store, { item_id: it.id, type: 'OUT', qty: it.qty - target, party: 'Production floor', note: 'Issued to line 2' }, { at: lowAt });
    }
    return { users: Object.keys(users).length, items: raw.length + doors.length + hardware.length, sales: saleCount };
  });
}

if (require.main === module) {
  const dataDir = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
  const db = openDb(path.join(dataDir, 'doorstock.db'));
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM items').get();
  if (n > 0 && !process.argv.includes('--force')) {
    console.error('The database already has items. Use "npm run seed:demo -- --force" to add demo data anyway.');
    process.exit(1);
  }
  const r = seedDemo(db);
  console.log(`Demo data added: ${r.items} items, ${r.sales} sales.`);
  console.log('Demo logins (password "password123"): manager, store, sales. Admin keeps its own password.');
  db.close();
}

module.exports = { seedDemo };
