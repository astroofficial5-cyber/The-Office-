import { AGENTS, MANAGER_ID, MANAGER_NAME, providers, opusProvider, sb, toMessage } from '../lib/core.js';
import { requireAuth } from '../lib/auth.js';
import { currentModel } from './settings.js';

// GET /api/poll?since=<lastMessageId>
// since=0 returns the full initial state; otherwise only messages newer than `since`.
export default async function handler(req, res) {
  if (!requireAuth(req, res)) return;
  try {
    const since = Math.max(0, parseInt(req.query.since || '0', 10) || 0);
    let rows;
    if (since === 0) {
      rows = (await sb('messages?order=id.desc&limit=200&select=*')).reverse();
    } else {
      rows = await sb('messages?id=gt.' + since + '&order=id.asc&limit=100&select=*');
    }
    const statusRows = await sb('agent_status?select=*');
    const byId = Object.fromEntries(statusRows.map(r => [r.agent_id, r]));
    const agents = AGENTS.map(a => agentView(a, byId[a.id], a));
    agents.push(agentView({ id: MANAGER_ID, name: MANAGER_NAME, role: 'المدير', isManager: true }, byId[MANAGER_ID], null));

    const lock = (await sb('locks?name=eq.office-run&select=until'))[0];
    const orchestrating = !!(lock && new Date(lock.until).getTime() > Date.now());
    const pendingRows = await sb('messages?agent_id=eq.user&extra->>handled=eq.false&limit=1&select=id');

    const day = new Date().toISOString().slice(0, 10);
    const used = (await sb('daily_counters?name=eq.opus&day=eq.' + day + '&select=count'))[0];
    const opusCap = parseInt(process.env.OPUS_DAILY_CALLS || '150', 10) || 0;

    const opus = opusProvider(process.env);
    const opusModels = opus ? opus.models : [];
    const opusModel = opus ? await currentModel(opusModels) : null;

    const payload = {
      opusModels, opusModel,
      usage: { opusToday: used ? used.count : 0, opusCap },
      messages: rows.map(toMessage),
      agents,
      orchestrating,
      pending: pendingRows.length > 0,
      isPlaying: false,
      tasks: [],
      manager: { id: MANAGER_ID, name: MANAGER_NAME },
      providers: providers(process.env).map(p => ({ id: p.id, label: p.label, models: p.models }))
    };
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(payload);
  } catch (e) {
    res.status(500).json({ error: String((e && e.message) || e).slice(0, 200) });
  }
}

function agentView(a, s, cfg) {
  return {
    id: a.id, name: a.name, tier: a.tier, role: a.role, isManager: !!a.isManager,
    providerLabel: '', model: s ? s.model : null,
    status: s ? s.status : 'idle', typing: s ? !!s.typing : false,
    messageCount: s ? s.message_count : 0, lastError: s ? s.last_error : null
  };
}
