import { authEnabled, passwordOk, makeToken, sessionCookie, isAuthed } from '../lib/auth.js';

// GET  /api/login -> { authRequired, loggedIn }
// POST /api/login { password } -> sets the session cookie
export default async function handler(req, res) {
  if (req.method === 'GET') {
    return res.status(200).json({ authRequired: authEnabled(), loggedIn: isAuthed(req) });
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'GET or POST only' });
  if (!authEnabled()) return res.status(200).json({ ok: true, authRequired: false });
  await new Promise(r => setTimeout(r, 600)); // slows down guessing
  if (!passwordOk((req.body || {}).password)) return res.status(401).json({ error: 'كلمة السر غلط' });
  res.setHeader('Set-Cookie', sessionCookie(makeToken()));
  return res.status(200).json({ ok: true });
}
