'use strict';

const crypto = require('node:crypto');

const SCRYPT_N = 16384;
const KEYLEN = 64;

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, KEYLEN, { N: SCRYPT_N });
  return `scrypt$${SCRYPT_N}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

function verifyPassword(password, stored) {
  try {
    const [algo, n, saltB64, hashB64] = String(stored).split('$');
    if (algo !== 'scrypt') return false;
    const expected = Buffer.from(hashB64, 'base64');
    const actual = crypto.scryptSync(String(password), Buffer.from(saltB64, 'base64'), expected.length, { N: Number(n) });
    return crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

function newToken() {
  return crypto.randomBytes(32).toString('base64url');
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

/** Simple fixed-window limiter for failed logins, keyed by IP + username. */
class LoginLimiter {
  constructor({ max = 8, windowMs = 15 * 60 * 1000 } = {}) {
    this.max = max;
    this.windowMs = windowMs;
    this.hits = new Map();
  }
  blocked(key) {
    const e = this.hits.get(key);
    if (!e) return false;
    if (Date.now() > e.reset) {
      this.hits.delete(key);
      return false;
    }
    return e.count >= this.max;
  }
  fail(key) {
    const now = Date.now();
    const e = this.hits.get(key);
    if (!e || now > e.reset) this.hits.set(key, { count: 1, reset: now + this.windowMs });
    else e.count++;
  }
  clear(key) {
    this.hits.delete(key);
  }
}

module.exports = { hashPassword, verifyPassword, newToken, hashToken, LoginLimiter };
