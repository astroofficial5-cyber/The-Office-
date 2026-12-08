import { sb, toMessage } from '../lib/core.js';
import { requireAuth } from '../lib/auth.js';

const MEDIA_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// POST /api/message { text, to?, sender?, attachments? }
// Stores the message as unhandled; the client then calls /api/run to process it.
export default async function handler(req, res) {
  if (!requireAuth(req, res)) return;
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  try {
    const d = req.body || {};
    const text = String(d.text || d.message || '').trim();
    const attachments = (Array.isArray(d.attachments) ? d.attachments : []).slice(0, 10)
      .filter(a => a && MEDIA_ID.test(String(a.id || '')))
      .map(a => ({ id: a.id, name: String(a.name || 'file').slice(0, 160), type: String(a.type || 'application/octet-stream').slice(0, 100),
        bytes: Math.max(0, Number(a.bytes) || 0), url: '/api/media/' + a.id }));
    if (!text && !attachments.length) return res.status(400).json({ error: 'Message required' });

    const to = typeof d.to === 'string' ? d.to : '';
    const extra = { handled: false };
    const mode = String(d.mode || '').toLowerCase();
    if (mode === 'code' || mode === 'file' || mode === 'plan') extra.mode = mode;
    if (attachments.length) { extra.kind = 'media'; extra.attachments = attachments; }
    const note = attachments.length
      ? '\n\n[مرفقات أرسلها حسن: ' + attachments.map(a => a.name + ' (' + a.type + ')').join('، ') + ']' : '';

    const rows = await sb('messages', { method: 'POST', prefer: 'return=representation',
      body: { agent_id: 'user', display_name: 'حسن', content: text + note, kind: extra.kind || 'reply',
        to_id: to || null, extra } });
    res.status(200).json({ success: true, message: toMessage(rows[0]) });
  } catch (e) {
    res.status(500).json({ error: String((e && e.message) || e).slice(0, 200) });
  }
}
