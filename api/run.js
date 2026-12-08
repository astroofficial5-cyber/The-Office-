import { processQueue } from '../lib/run.js';
import { requireAuth } from '../lib/auth.js';

// POST /api/run: processes unanswered messages. Long-running; see vercel.json maxDuration.
export default async function handler(req, res) {
  if (!requireAuth(req, res)) return;
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  try {
    const out = await processQueue(process.env);
    res.status(200).json({ success: true, ...out });
  } catch (e) {
    res.status(500).json({ error: String((e && e.message) || e).slice(0, 200) });
  }
}
