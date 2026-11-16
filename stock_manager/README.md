# DoorStock – stock, sales & analytics for a door factory

DoorStock keeps the stock of a door manufacturing business in one place, split into three categories:

| Category | What goes in it | Typical users |
|---|---|---|
| **Raw Materials** | timber, plywood, flush cores, laminates, veneer, glass, adhesives, polish, fasteners | Store / warehouse |
| **Finished Doors** | panel, flush, membrane, PVC/WPC, glass, fire-rated doors | Store, sales |
| **Showroom Hardware** | locks, handles, hinges, bolts, closers, stoppers | Showroom / sales |

## Features

- **Login with roles.** Admin, Manager, Store/Warehouse and Showroom/Sales. Each role only sees and changes the categories it is responsible for (see table below). Passwords are hashed with scrypt; new users must set their own password at first sign-in; failed logins are rate-limited.
- **Dashboards.** An overview dashboard plus one dashboard per category: stock value, retail value, low / out-of-stock alerts, this month's sales or usage, groups, and recent activity.
- **Stock in / stock out / stock count.** Every change writes a permanent ledger row (who, when, supplier or department, bill / GRN no., note) and stock can never go negative. Stock counts record the difference with a required reason.
- **Production.** Record a batch: raw materials used are deducted and finished doors are added in one atomic step.
- **Sales & invoices.** Point-of-sale style cart for doors and hardware, discounts, payment method, channel (showroom, factory, dealer, online), printable invoice, invoice search, and void (returns the stock) for admin/manager.
- **Analytics.** Best-to-worst selling items for any **week, month or year** (step back through previous periods), with revenue, units, invoices, average invoice, change vs. the previous period, share of sales, a trend chart, "best sellers" and "slowest movers" lists, and items that did not sell at all. Raw materials are ranked by how much was **used**. Everything exports to CSV (Excel).
- **Audit log** of logins, user changes, item edits, voids and backups.
- **Backups.** One click downloads a full copy of the database.
- **Works offline** (see below), installable as an app, mobile friendly, light and dark mode.

### Role permissions

| | Admin | Manager | Store / Warehouse | Showroom / Sales |
|---|---|---|---|---|
| See categories | all | all | raw, doors | doors, hardware |
| Stock in / out / count | all | all | raw, doors | hardware |
| Create / edit items | all | all | raw, doors | hardware |
| Record sales | doors, hardware | doors, hardware | – | doors, hardware |
| Production | ✓ | ✓ | ✓ | – |
| Analytics | ✓ | ✓ | ✓ (own categories) | ✓ (own categories) |
| Void sales, backups | ✓ | ✓ | – | – |
| Manage users, audit log | ✓ | – | – | – |

## Why this offline design

The factory runs DoorStock on **one computer inside the factory** (the "server"). Everyone else opens it in a browser over the factory Wi-Fi/LAN. **No internet connection is needed at any time**, not even to install it.

This was chosen over "each device keeps its own copy and syncs later" because stock counts must be exact: if two phones sell the last lock while disconnected, a sync system has to guess who wins. With one local server there is a single source of truth, every sale checks real stock, and there is nothing to merge. If a device loses the connection to the server, it still shows the last data it loaded (read-only) and tells the user changes can't be saved until it reconnects.

It has **zero third-party dependencies**: Node.js's built-in SQLite database, HTTP server and crypto. That means no `npm install`, nothing to download, and nothing to break on updates.

## Run it

1. Install **Node.js 22.13 or newer** (LTS 22 or 24) from nodejs.org on the factory computer. That is the only requirement.
2. Copy this folder to that computer.
3. Start it:
   - Windows: double-click `start-windows.bat`
   - Any OS: open a terminal in this folder and run `npm start`
4. The window prints the addresses, for example:
   ```
   On this computer:   http://localhost:8080
   On the factory LAN: http://192.168.1.20:8080
   ```
   Open the LAN address on phones, tablets and other PCs on the same network.
5. Sign in as **admin / admin123**. You will be asked to choose a new password. Then go to **Users & roles** and create a login for each person.

Want to look around with sample data first? Run `npm run seed:demo` on an empty database. It adds 40 realistic items, about 13 months of sales and production, and the logins `manager`, `store` and `sales` (password `password123`). For real use, delete the `data` folder afterwards to start clean.

### Settings

| Setting | How |
|---|---|
| Company name, address, phone, tax ID, currency on invoices | edit `public/config.js` |
| Port | `PORT=9000 npm start` (default 8080) |
| Where data is stored | `DATA_DIR=D:\doorstock-data npm start` (default `./data`) |
| HTTPS on the LAN | `TLS_KEY=key.pem TLS_CERT=cert.pem npm start` |

Allow the port through the computer's firewall the first time so other devices can connect. Give the server computer a fixed IP address in your router so the address doesn't change.

### Install as an app / offline copies on other devices

Browsers only allow app install and offline page copies on `localhost` or over HTTPS. On the server computer itself this works out of the box. For phones and tablets, run with HTTPS (a self-signed certificate made with `mkcert` works well inside a LAN), then use "Install app" / "Add to Home screen".

### Backups

Sign in as admin or manager → **My account** → **Download backup**. Copies are also kept in `data/backups/`. To restore, stop the app and replace `data/doorstock.db` with a backup file (rename it to `doorstock.db`). Keep a copy off the server computer (USB drive) at least weekly.

### Start automatically

- Windows: put a shortcut to `start-windows.bat` in the Startup folder (`Win+R` → `shell:startup`), or install it as a service with NSSM.
- Linux: a systemd unit running `node server/index.js` in this folder.

## Development

```
npm test         # API tests: auth, roles, stock, production, sales, voids, analytics, CSV
npm run seed:demo
npm start
```

```
server/
  index.js        start-up, LAN addresses, optional HTTPS
  app.js          HTTP API, sessions, static files, CSV and backup
  services.js     stock movements, sales, voids, production (all transactional)
  reports.js      dashboards, week/month/year ranking, trends
  permissions.js  roles and what each can do
  db.js           SQLite schema and migrations
  security.js     password hashing, tokens, login rate limiting
public/           the web app (no build step) and service worker
scripts/seed-demo.js
test/api.test.js
```
