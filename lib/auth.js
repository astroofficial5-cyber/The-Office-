import crypto from 'node:crypto';

// Password gate. If OFFICE_PASSWORD is not set, the site stays open (old behavior),
// but anything that can write code requires the password to be set (see requireStrict).
const COOKIE = 'office_session';
const WEEK_MS = 7 * 24 * 3600 * 1000;

function secret() { return process.env.OFFICE_SESSION_SECRET || process.env.OFFICE_PASSWORD || ''; }
export function authEnabled() { return !!process.env.OFFICE_PASSWORD; }

function sign(payload) { return crypto.createHmac('sha256', secret()).update(payload).digest('hex'); }

export function makeToken() {
  const exp = String(Date.now() + WEEK_MS);
  return exp + '.' + sign(exp);
}

export function verifyToken(token) {
  if (!token || !secret()) return false;
  const [exp, sig] = String(token).split('.');
  if (!exp || !sig || !(Number(exp) > Date.now())) return false;
  const want = sign(exp);
  const a = Buffer.from(sig), b = Buffer.from(want);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function passwordOk(input) {
  const want = process.env.OFFICE_PASSWORD || '';
  if (!want) return false;
  const a = crypto.createHash('sha256').update(String(input || '')).digest();
  const b = crypto.createHash('sha256').update(want).digest();
  return crypto.timingSafeEqual(a, b);
}

function readCookie(req, name) {
  const raw = String(req.headers.cookie || '');
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return '';
}

export function isAuthed(req) {
  if (!authEnabled()) return true;
  return verifyToken(readCookie(req, COOKIE));
}

// Returns true when the request may continue. Otherwise it has already answered.
export function requireAuth(req, res) {
  if (isAuthed(req)) return true;
  res.status(401).json({ error: 'unauthorized' });
  return false;
}

// For anything that writes code: the password must be configured AND the caller logged in.
export function requireStrict(req, res) {
  if (!authEnabled()) {
    res.status(403).json({ error: 'اضبط OFFICE_PASSWORD على Vercel قبل استخدام مهام الكود' });
    return false;
  }
  return requireAuth(req, res);
}

export function sessionCookie(token) {
  return `${COOKIE}=${encodeURIComponent(token)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${WEEK_MS / 1000}`;
}
