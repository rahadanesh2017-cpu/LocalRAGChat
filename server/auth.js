import { randomUUID, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import db from './db.js';

const SESSION_DAYS = 7;
const attempts = new Map();

export function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(password, stored) {
  const [salt, hash] = String(stored).split(':');
  if (!salt || !hash) return false;
  const candidate = scryptSync(password, salt, 64);
  const expected = Buffer.from(hash, 'hex');
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

export function userCount() {
  return db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
}

export function createUser(username, password, role = 'user') {
  const id = randomUUID();
  db.prepare('INSERT INTO users (id, username, pass_hash, role, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, username, hashPassword(password), role, Date.now());
  return id;
}

export function findUser(username) {
  return db.prepare('SELECT * FROM users WHERE username = ?').get(username);
}

export function getUser(id) {
  return db.prepare('SELECT id, username, role, created_at FROM users WHERE id = ?').get(id);
}

export function createSession(userId) {
  const id = randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)')
    .run(id, userId, Date.now() + SESSION_DAYS * 86400000);
  return id;
}

export function sessionUser(token) {
  if (!token) return null;
  const row = db.prepare('SELECT user_id, expires_at FROM sessions WHERE id = ?').get(token);
  if (!row) return null;
  if (row.expires_at < Date.now()) {
    db.prepare('DELETE FROM sessions WHERE id = ?').run(token);
    return null;
  }
  return getUser(row.user_id);
}

export function destroySession(token) {
  if (token) db.prepare('DELETE FROM sessions WHERE id = ?').run(token);
}

export function cleanSessions() {
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
}

export function parseCookie(req) {
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === 'gapyar_session') return v.join('=');
  }
  return null;
}

export function sessionCookie(token, clear = false) {
  return `gapyar_session=${clear ? '' : token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${clear ? 0 : SESSION_DAYS * 86400}`;
}

export function loginAllowed(key) {
  const now = Date.now();
  if (attempts.size > 500) {
    for (const [k, rec] of attempts) if (rec.until <= now) attempts.delete(k);
  }
  const rec = attempts.get(key);
  if (rec && rec.until > now) return false;
  return true;
}

export function recordFailure(key) {
  const now = Date.now();
  const rec = attempts.get(key) || { count: 0, until: 0 };
  rec.count = rec.until > now ? rec.count + 1 : 1;
  if (rec.count >= 5) { rec.until = now + 60000; rec.count = 0; }
  attempts.set(key, rec);
}

export function claimOrphanedData(userId) {
  db.prepare('UPDATE conversations SET user_id = ? WHERE user_id IS NULL').run(userId);
  db.prepare('UPDATE documents SET user_id = ? WHERE user_id IS NULL').run(userId);
}