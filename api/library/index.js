import { sb } from '../../lib/core.js';
import { checkName, readRawBody, versionsOf, nextVersion, versionName, LIB_MAX_BYTES, LIB_MAX_FILES } from '../../lib/library.js';
import { requireAuth } from '../../lib/auth.js';

// GET  /api/library            -> { files: [{ id, name, bytes }] }
// POST /api/library (raw text) header X-File-Name -> stores the file
export default async function handler(req, res) {
  if (!requireAuth(req, res)) return;
  try {
    if (req.method === 'GET') {
      const rows = await sb('library_files?order=created_at.asc&select=id,name,bytes');
      return res.status(200).json({ files: rows });
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'GET or POST only' });

    const name = checkName(decodeURIComponent(String(req.headers['x-file-name'] || '')));
    if (name.error) return res.status(400).json({ error: name.error });
    const text = await readRawBody(req);
    const bytes = Buffer.byteLength(text, 'utf8');
    if (!bytes) return res.status(400).json({ error: 'الملف فاضي' });
    if (bytes > LIB_MAX_BYTES) return res.status(413).json({ error: 'الملف أكبر من 200 كيلوبايت' });
    if (text.includes('\u0000')) return res.status(400).json({ error: 'الملف ليس نصًا' });

    const count = (await sb('library_files?select=id')).length;
    const existing = (await sb('library_files?name=eq.' + encodeURIComponent(name.name) + '&select=id,content'))[0];
    // Re-uploading the same name keeps the old content as its own version first.
    if (existing && String(existing.content) !== text) {
      await sb('library_files', { method: 'POST', prefer: 'return=representation',
        body: { name: versionName(name.name, await nextVersion(name.name)),
          bytes: Buffer.byteLength(String(existing.content), 'utf8'), content: String(existing.content) } });
    }
    if (!existing && count >= LIB_MAX_FILES) return res.status(400).json({ error: 'وصلت المكتبة للحد الأقصى من الملفات' });

    await sb('library_files?on_conflict=name', { method: 'POST', prefer: 'resolution=merge-duplicates',
      body: { name: name.name, bytes, content: text } });
    return res.status(200).json({ ok: true, name: name.name, bytes });
  } catch (e) {
    return res.status(500).json({ error: String((e && e.message) || e).slice(0, 200) });
  }
}
