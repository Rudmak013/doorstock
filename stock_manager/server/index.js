'use strict';

const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { openDb } = require('./db');
const { createApp } = require('./app');

const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));

const db = openDb(path.join(DATA_DIR, 'doorstock.db'));
const useTls = Boolean(process.env.TLS_KEY && process.env.TLS_CERT);
let server = createApp({ db, dataDir: DATA_DIR, secureCookies: useTls });
if (useTls) {
  // Optional HTTPS so phones/tablets on the LAN can install the app and keep offline copies.
  const handler = server.listeners('request')[0];
  server = https.createServer({ key: fs.readFileSync(process.env.TLS_KEY), cert: fs.readFileSync(process.env.TLS_CERT) }, handler);
}
const scheme = useTls ? 'https' : 'http';

server.listen(PORT, HOST, () => {
  const lan = Object.values(os.networkInterfaces())
    .flat()
    .filter((a) => a && a.family === 'IPv4' && !a.internal)
    .map((a) => `${scheme}://${a.address}:${PORT}`);
  console.log('\n  DoorStock is running (no internet needed)\n');
  console.log(`  On this computer:   ${scheme}://localhost:${PORT}`);
  for (const u of lan) console.log(`  On the factory LAN: ${u}`);
  console.log(`\n  Data folder: ${DATA_DIR}\n`);
});

function shutdown() {
  server.close(() => {
    db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
