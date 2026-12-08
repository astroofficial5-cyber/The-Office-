import { sb } from '../../lib/core.js';
import { requireAuth } from '../../lib/auth.js';

// GET    /api/library/<id>  -> the file itself, as a download
// DELETE /api/library/<id>
export default async function handler(req, res) {
  if (!requireAuth(req, res)) return;
  const id = String(req.query.id || '');
  if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ error: 'bad id' });
  try {
    if (req.method === 'GET') {
      const row = (await sb('library_files?id=eq.' + id + '&select=name,content'))[0];
      if (!row) return res.status(404).json({ error: 'الملف مش موجود' });
      const name = String(row.name || 'file').split('/').pop().replace(/["\r\n]/g, '');
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="' + name + '"');
      return res.status(200).send(String(row.content || ''));
    }
    if (req.method !== 'DELETE') return res.status(405).json({ error: 'GET or DELETE only' });
    await sb('library_files?id=eq.' + id, { method: 'DELETE' });
    return res.status(200).json({ ok: true });
  } catch (e) {
    return res.status(500).json({ error: String((e && e.message) || e).slice(0, 200) });
  }
}
