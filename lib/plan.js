import { sb } from './core.js';

// One running plan at a time, kept in the settings table so no migration is needed.
export const PLAN_KEY = 'plan';
export const MAX_STEPS = 5;                 // hard cap: a plan never has more steps than this
export const PLAN_BUDGET_MS = 20 * 60 * 1000; // hard cap: total wall time for one plan
export const MAX_FAILS = 2;                 // two steps failing in a row stops the plan

const STOP_WORDS = /^(وقف|قف|أوقف|اوقف|بلاش|ستوب|stop)$/i;

export function isStopCommand(text) {
  const t = String(text || '').trim().replace(/[.!،,؟?\s]+$/g, '');
  return STOP_WORDS.test(t);
}

export async function readPlan() {
  const row = (await sb('settings?key=eq.' + PLAN_KEY + '&select=value'))[0];
  if (!row || row.value == null) return null;
  const v = row.value;
  if (typeof v === 'object') return v;
  try { return JSON.parse(String(v)); } catch (e) { return null; }
}

export async function writePlan(plan) {
  plan.updatedAt = Date.now();
  await sb('settings?on_conflict=key', { method: 'POST', prefer: 'resolution=merge-duplicates',
    body: { key: PLAN_KEY, value: JSON.stringify(plan), updated_at: new Date().toISOString() } });
  return plan;
}

// "الخطوة 2 من 5"
export function progressLine(plan) {
  const n = (plan && plan.steps ? plan.steps.length : 0) || 0;
  const i = Math.min((plan && plan.current ? plan.current : 0) + 1, Math.max(n, 1));
  return 'الخطوة ' + i + ' من ' + n;
}

export function planStoppedReason(plan) {
  if (!plan) return 'مفيش خطة';
  if (plan.current >= plan.steps.length) return 'خلصت كل الخطوات';
  if ((plan.failures || 0) >= MAX_FAILS) return 'خطوتين فشلوا ورا بعض';
  if (Date.now() - (plan.startedAt || 0) > PLAN_BUDGET_MS) return 'الوقت المسموح للخطة خلص';
  return 'اتوقفت بطلب من حسن';
}
