import { requireStrict } from '../lib/auth.js';
import { sb } from '../lib/core.js';
import { ghConfigured } from '../lib/github.js';
import { stepJob, brief, ACTIVE } from '../lib/codejob.js';

// GET  /api/code            -> { configured, repo, jobs: [...] }
// GET  /api/code?id=<uuid>  -> { job } (with log)
// POST /api/code { action: 'create', request } | { action: 'step', id } | { action: 'cancel', id }
export default async function handler(req, res) {
  if (!requireStrict(req, res)) return;
  try {
    if (req.method === 'GET') {
      if (req.query.id) {
        const job = (await sb('code_jobs?id=eq.' + encodeURIComponent(req.query.id) + '&select=*'))[0];
        return job ? res.status(200).json({ job }) : res.status(404).json({ error: 'مش موجودة' });
      }
      const jobs = await sb('code_jobs?order=created_at.desc&limit=20&select=*');
      return res.status(200).json({ configured: ghConfigured(), repo: process.env.TARGET_REPO || null, active: ACTIVE, jobs: jobs.map(brief) });
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'GET or POST only' });
    const d = req.body || {};
    if (d.action === 'create') {
      if (!ghConfigured()) return res.status(400).json({ error: 'اضبط GITHUB_TOKEN وTARGET_REPO على Vercel الأول' });
      const request = String(d.request || '').trim();
      if (request.length < 10) return res.status(400).json({ error: 'اكتب وصف أوضح للتعديل' });
      const rows = await sb('code_jobs', { method: 'POST', prefer: 'return=representation',
        body: { title: request.slice(0, 60), request: request.slice(0, 8000) } });
      return res.status(200).json({ job: brief(rows[0]) });
    }
    if (d.action === 'step') return res.status(200).json(await stepJob(process.env, String(d.id || '')));
    if (d.action === 'cancel') {
      await sb('code_jobs?id=eq.' + encodeURIComponent(String(d.id || '')) + '&status=in.(' + ACTIVE.join(',') + ')',
        { method: 'PATCH', body: { status: 'cancelled', updated_at: new Date().toISOString() } });
      return res.status(200).json({ ok: true });
    }
    return res.status(400).json({ error: 'action مجهول' });
  } catch (e) {
    return res.status(500).json({ error: String((e && e.message) || e).slice(0, 300) });
  }
}
