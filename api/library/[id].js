import { sb } from '../../lib/core.js';

// DELETE /api/library/<id>
export default async function handler(req, res) {
  if (req.method !== 'DELETE') return res.status(405).json({ error: 'DELETE only' });
  const id = String(req.query.id || '');
  if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ error: 'bad id' });
  try {
    await sb('library_files?id=eq.' + id, { method: 'DELETE' });
    return res.status(200).json({ ok: true });
  } catch (e) {
    return res.status(500).json({ error: String((e && e.message) || e).slice(0, 200) });
  }
}
