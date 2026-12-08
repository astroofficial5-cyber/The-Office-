import { sb } from '../lib/core.js';
import { requireAuth } from '../lib/auth.js';

// POST /api/control { action: 'clear' }
export default async function handler(req, res) {
  if (!requireAuth(req, res)) return;
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const action = (req.body || {}).action;
  if (action === 'clear') {
    await sb('messages?id=gt.0', { method: 'DELETE' });
    return res.status(200).json({ success: true, isPlaying: false });
  }
  // Other actions (pause/resume/...) were for the old auto-chat; they are no-ops now.
  if (['pause', 'resume', 'start', 'next', 'next_turn', 'halt', 'topic', 'mode'].includes(action)) {
    return res.status(200).json({ success: true, disabled: true, isPlaying: false });
  }
  return res.status(400).json({ error: 'Unknown action' });
}
