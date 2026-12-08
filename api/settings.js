import { sb, opusProvider } from '../lib/core.js';
import { requireAuth } from '../lib/auth.js';

// GET  /api/settings -> { opusModels, opusModel }
// POST /api/settings { opusModel } -> saves the manager model (must be one from OPUS_MODEL)
export default async function handler(req, res) {
  if (!requireAuth(req, res)) return;
  try {
    const opus = opusProvider(process.env);
    const models = opus ? opus.models : [];
    if (req.method === 'GET') {
      return res.status(200).json({ opusModels: models, opusModel: await currentModel(models) });
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'GET or POST only' });
    const pick = String((req.body || {}).opusModel || '').trim();
    if (!models.includes(pick)) return res.status(400).json({ error: 'الموديل مش ضمن الموديلات المسموحة' });
    await sb('settings?on_conflict=key', { method: 'POST', prefer: 'resolution=merge-duplicates',
      body: { key: 'opus_model', value: pick, updated_at: new Date().toISOString() } });
    return res.status(200).json({ ok: true, opusModel: pick });
  } catch (e) {
    return res.status(500).json({ error: String((e && e.message) || e).slice(0, 200) });
  }
}

export async function currentModel(models) {
  const row = (await sb('settings?key=eq.opus_model&select=value'))[0];
  if (row && models.includes(row.value)) return row.value;
  return models[0] || null;
}
