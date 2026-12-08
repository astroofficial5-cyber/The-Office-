import { libraryContext, libraryFiles, libraryPieces, versionsOf, nextVersion, versionName, DIGEST_MAX_CHUNKS } from './library.js';
import { AGENTS, MANAGER_ID, MANAGER_NAME, MANAGER_PROMPT, WORKER_PROMPT, managerSystem, workerSystem, workerLane, freeProvider,
  opusProvider, agentProvider, modelFor, cleanOutput, cleanReview, extractJson, rosterText, looksLikeToolCall,
  callModel, sb, rpc, pushMessage, setStatus, bumpCount } from './core.js';
import { MAX_STEPS, PLAN_BUDGET_MS, MAX_FAILS, isStopCommand, readPlan, writePlan, progressLine } from './plan.js';
import { repoConfig, repoTree, repoFiles, applyEdits, diffWorkspace, diffStat, checkFiles, checksText, checksPassed,
  normalizePath, allowedPath, CODE_FILE_MAX, CODE_DIFF_SHOW } from './codework.js';

const LOCK = 'office-run';
const NL = String.fromCharCode(10);
const LOCK_SECS = 280;      // lock expires on its own if the function dies
const ROUND_TOKEN_CAP = Number(process.env.ROUND_TOKEN_CAP || 120000); // one code round
const PLAN_TOKEN_CAP = Number(process.env.PLAN_TOKEN_CAP || 400000);   // a whole plan
let ROUND_TOKENS = 0;   // every model call in the current round, provider usage when it comes back

// Kill switch: the office can be paused from the chat, and no new round starts while it is.
const PAUSE_ON = /^(ايقاف|إيقاف)(\s+(المكتب|كله))?$|^pause$/i;
const PAUSE_OFF = /^(تشغيل|شغل)(\s+(المكتب|كله))$|^resume$/i;

async function readPaused() {
  try {
    const row = (await sb('settings?key=eq.paused&select=value'))[0];
    if (!row || row.value == null) return false;
    const v = row.value;
    if (typeof v === 'object') return !!(v && v.on);
    return /^\s*\{?\s*"?on"?\s*:?\s*true/i.test(String(v)) || /true/i.test(String(v));
  } catch (e) { return false; }
}

async function setPaused(on) {
  await sb('settings?on_conflict=key', { method: 'POST', prefer: 'resolution=merge-duplicates',
    body: { key: 'paused', value: JSON.stringify({ on: !!on }), updated_at: new Date().toISOString() } });
}

function addTokens(usage, system, prompt, text) {
  let n = usage && (usage.total_tokens || ((usage.prompt_tokens || 0) + (usage.completion_tokens || 0)));
  if (!n) n = Math.round(((String(system || '').length + String(prompt || '').length + String(text || '').length) / 4));
  ROUND_TOKENS += Number(n) || 0;
  return ROUND_TOKENS;
}
function tokenLine() { return 'التوكنز: ' + ROUND_TOKENS.toLocaleString('en-US') + ' توكن في الجولة دي'; }
const STOP_AFTER_MS = 200000; // do not start a new queued message after this

// Turns one big goal into an ordered plan, then runs the steps with nobody watching.
export async function startPlan(env, goal) {
  const prompt = 'حسن عايز خطة شغل كبيرة تتنفّذ لوحدها، خطوة ورا خطوة، من غير ما يبعت حاجة تانية.\n\n' +
    'الهدف:\n"""' + goal + '"""\n\n' +
    'قسّمه لـ 2-5 خطوات مرتبة. كل خطوة لازم تكون قابلة للتنفيذ لوحدها على الكود، وتكمّل اللي قبلها.\n' +
    'ممنوع خطوات عامة زي "حسّن الكود" — كل خطوة تعديل محدد.\n' +
    'أخرج JSON فقط بدون أي نص قبله أو بعده:\n' +
    '{"steps":[{"title":"سطر قصير","task":"تعليمة كاملة للخطوة دي"}]}';
  let steps = [];
  for (let attempt = 0; attempt < 2 && !steps.length; attempt++) {
    const p2 = attempt
      ? prompt + '\n\nمهم: مخرجك السابق مالوش لازمة. أخرج JSON فقط بالشكل ده بالظبط: {"steps":[{"title":"سطر","task":"تعليمة"}]}'
      : prompt;
    const r = await managerCall(env, managerSystem(), p2, 1200);
    const j = r.ok && r.text ? extractJson(r.text) : null;
    steps = (j && Array.isArray(j.steps) ? j.steps : [])
      .map(x => ({ title: String((x && x.title) || '').trim().slice(0, 140), task: String((x && x.task) || '').trim() }))
      .filter(x => x.task)
      .slice(0, MAX_STEPS);
  }
  // Never fail the request because the split call came back empty: run the goal as one step.
  const fallback = !steps.length;
  if (fallback) steps = [{ title: String(goal || '').slice(0, 140), task: String(goal || '').trim() }];
  const plan = { goal, steps, current: 0, status: 'running', failures: 0, results: [], startedAt: Date.now(), fallback };
  await writePlan(plan);
  await pushMessage(MANAGER_ID, MANAGER_NAME,
    (fallback ? 'مقدرتش أقسم الهدف لخطوات، فهنفّذه كخطوة واحدة:\n' : 'الخطة (' + steps.length + ' خطوات) — هتنفّذ لوحدها:\n') +
    steps.map((x, i) => (i + 1) + '. ' + x.title).join('\n') +
    '\n\nللإيقاف اكتب: وقف',
    { role: 'plan', kind: 'plan', steps: steps.map(x => x.title), goal });
  return plan;
}

// Runs plan steps until the plan ends, the budget runs out, or this invocation runs short of time.
async function planLoop(env, until) {
  for (;;) {
    const plan = await readPlan();
    if (!plan || plan.status !== 'running') return plan;

    if (await readPaused()) {
      plan.status = 'stopped';
      await writePlan(plan);
      await pushMessage(MANAGER_ID, MANAGER_NAME,
        'المكتب متوقف مؤقتًا، فوقفت الخطة عند ' + progressLine(plan) + '. الخطوات اللي خلصت محفوظة في الشات.',
        { role: 'plan', kind: 'plan' });
      return plan;
    }
    const queued = await sb('messages?agent_id=eq.user&extra->>handled=eq.false&order=id.asc&limit=1&select=*');
    if (queued.length && isStopCommand(queued[0].content)) {
      await sb('messages?id=eq.' + queued[0].id, { method: 'PATCH', body: { extra: Object.assign({}, queued[0].extra || {}, { handled: true }) } });
      plan.status = 'stopped';
      await writePlan(plan);
      await pushMessage(MANAGER_ID, MANAGER_NAME,
        'وقفت الخطة عند ' + progressLine(plan) + (plan.steps[plan.current] ? ' — ' + plan.steps[plan.current].title : '') +
        '. الخطوات اللي خلصت محفوظة في الشات.', { role: 'plan', kind: 'plan' });
      return plan;
    }

    if (plan.current >= plan.steps.length) {
      plan.status = 'done';
      await writePlan(plan);
      const doneN = (plan.results || []).filter(x => x.ok).length;
      await pushMessage(MANAGER_ID, MANAGER_NAME,
        'خلصت الخطة كلها: ' + plan.steps.length + ' خطوات، ' + doneN + ' نجحوا.',
        { role: 'plan', kind: 'plan', final: true });
      return plan;
    }
    if (Date.now() - plan.startedAt > PLAN_BUDGET_MS) {
      plan.status = 'failed';
      await writePlan(plan);
      await pushMessage(MANAGER_ID, MANAGER_NAME, 'وقفت الخطة: الوقت المسموح (' + Math.round(PLAN_BUDGET_MS / 60000) + ' دقيقة) خلص عند ' + progressLine(plan) + '.', { role: 'plan', kind: 'plan' });
      return plan;
    }
    if ((plan.tokens || 0) > PLAN_TOKEN_CAP) {
      plan.status = 'failed';
      await writePlan(plan);
      await pushMessage(MANAGER_ID, MANAGER_NAME,
        'وقفت الخطة: عدّت حد التوكنز (' + Number(plan.tokens).toLocaleString('en-US') + ' من ' + PLAN_TOKEN_CAP.toLocaleString('en-US') + ') عند ' + progressLine(plan) + '.',
        { role: 'plan', kind: 'plan' });
      return plan;
    }
    if ((plan.failures || 0) >= MAX_FAILS) {
      plan.status = 'failed';
      await writePlan(plan);
      await pushMessage(MANAGER_ID, MANAGER_NAME, 'وقفت الخطة: خطوتين فشلوا ورا بعض عند ' + progressLine(plan) + '.', { role: 'plan', kind: 'plan' });
      return plan;
    }
    if (Date.now() > until) return plan;

    const step = plan.steps[plan.current];
    await pushMessage(MANAGER_ID, MANAGER_NAME, progressLine(plan) + ': ' + step.title, { role: 'plan', kind: 'plan' });
    const res = await codeRound(env, step.task, 'repo');
    plan.tokens = (plan.tokens || 0) + ROUND_TOKENS;
    const ok = !!(res && res.verdict === 'pass' && res.stat && res.stat.length);
    plan.failures = ok ? 0 : (plan.failures || 0) + 1;
    plan.results = (plan.results || []).concat([{ index: plan.current, title: step.title, ok,
      verdict: res && res.verdict, files: res && res.stat ? res.stat.map(x => x.path) : [] }]);
    plan.current += 1;
    await writePlan(plan);
    const next = plan.steps[plan.current];
    await pushMessage(MANAGER_ID, MANAGER_NAME,
      'الخطوة ' + plan.current + ' من ' + plan.steps.length + ' ' + (ok ? 'خلصت تمام' : 'فشلت') +
      (next ? ' · الجاي: ' + next.title : ' · دي آخر خطوة'),
      { role: 'plan', kind: 'plan' });
  }
}

// Keeps a running plan moving after this function returns: a fresh invocation picks it up.
async function triggerNext(env) {
  const host = env.VERCEL_PROJECT_PRODUCTION_URL || env.VERCEL_URL || '';
  if (!host) return false;
  try {
    await fetch('https://' + host + '/api/run', { method: 'POST', signal: AbortSignal.timeout(2500) });
    return true;
  } catch (e) { return false; }
}

// One model, no workers: the manager itself edits the file, checks it, and hands it back.
const SOLO_WORDS = /^(لوحدك|لوحده|solo)(\s|:|،|,|$)/i;

export async function soloRound(env, text) {
  const started = Date.now();
  const deadline = started + 180000;
  ROUND_TOKENS = 0;
  const cfg = repoConfig(env);
  let tree = { files: [] };
  try { tree = await repoTree(env); } catch (e) {
    await pushMessage(MANAGER_ID, MANAGER_NAME, 'تعذّر قراءة المستودع: ' + String((e && e.message) || e).slice(0, 140), { role: 'manager-error', kind: 'code' });
    return;
  }
  const paths = Array.from(new Set((String(text).match(/[A-Za-z0-9_\/.-]+\.(?:js|jsx|ts|tsx|html|css|json|md)/g) || [])
    .map(q => allowedPath(q)).filter(q => q && tree.files.some(f => f.path === q)))).slice(0, 2);
  if (!paths.length) {
    await pushMessage(MANAGER_ID, MANAGER_NAME, 'اكتب اسم الملف اللي عايز المدير يشتغل عليه لوحده.', { role: 'manager-error', kind: 'code' });
    return;
  }
  const read = await repoFiles(env, paths);
  const files = new Map(read.files);
  const original = new Map(read.files);
  const schema = '{"edits":[{"file":"' + paths[0] + '","find":"<سطر منسوخ من الملف بالحرف>","with":"<النص الجديد>"}],"notes":"سطر واحد: عملت إيه"}';
  const prompt = 'شغل كود حقيقي على ' + cfg.repo + '، وانت اللي بتنفّذه بنفسك من غير وكلاء.\n\n' +
    'طلب حسن:\n"""' + text + '"""\n\n' +
    'محتوى الملف الحقيقي (اقرأه كله):\n\n' + filesBlock(files, paths) + '\n\n' +
    (anchorHints(files, paths, text) ? anchorHints(files, paths, text) + '\n\n' : '') +
    'أخرج JSON فقط، مفيش أي كلام قبله أو بعده:\n' + schema + '\n' +
    'find لازم يكون منسوخ من الملف بالحرف وظاهر مرة واحدة بس. ملف موجود = find/with، ممنوع content.';

  const opus = opusProvider(env);
  const cands = [];
  if (opus) {
    const models = Array.from(new Set(['fable'].concat(opus.models || [])));
    for (const m of models) cands.push({ provider: opus, model: m, lane: 'opus' });
  }
  for (const p2 of workerLane(env)) cands.push({ provider: p2, model: modelFor(env, { id: MANAGER_ID }, p2), lane: p2.id });

  const errs = [];
  let used = null, out = null;
  for (const c of cands) {
    if (Date.now() > deadline) break;
    const r = await callModel(c.provider, c.model, managerSystem(), prompt, 2200, 90000);
    addTokens(r.usage, managerSystem(), prompt, r.text);
    if (r.ok && r.text) {
      const j = extractJson(r.text);
      if (j && Array.isArray(j.edits)) { used = c; out = j; break; }
      errs.push(c.lane + '/' + c.model + ': رد مش JSON');
    } else {
      errs.push(c.lane + '/' + c.model + ': ' + String(r.error || r.status || 'empty reply').replace(/\s+/g, ' ').slice(0, 140));
    }
  }
  if (!out) {
    await pushMessage(MANAGER_ID, MANAGER_NAME, 'المدير لوحده مردّش بتعديل ينفع. المسارات اللي جرّبتها:\n' + errs.join('\n'),
      { role: 'manager-error', kind: 'code' });
    return;
  }
  const parsed = parseEdits(JSON.stringify(out), files) || { edits: [], notes: '' };
  const res = applyEdits(files, parsed.edits);
  const checks = await checkFiles(files, paths);
  const stat = diffStat(original, files);
  const diff = diffWorkspace(original, files);
  const secs = Math.round((Date.now() - started) / 1000);
  const notes = String(out.notes || '').slice(0, 600);
  const problems = res.failed.map(f => f.file + ': ' + f.reason)
    .concat(checks.filter(c => !c.ok).map(c => c.path + ': ' + String(c.error || '')));
  let links = '';
  for (const s2 of stat) {
    try {
      const cur = files.get(s2.path);
      const before = await versionsOf(s2.path);
      const old = before.find(r => r.name === s2.path);
      if (old && typeof old.content === 'string' && old.content !== cur) {
        await sb('library_files', { method: 'POST', prefer: 'return=representation',
          body: { name: versionName(s2.path, await nextVersion(s2.path)), bytes: Buffer.byteLength(old.content, 'utf8'), content: old.content } });
      }
      const rows = await sb('library_files?on_conflict=name', { method: 'POST', prefer: 'resolution=merge-duplicates,return=representation',
        body: { name: s2.path, bytes: Buffer.byteLength(cur, 'utf8'), content: cur } });
      const id = rows && rows[0] ? rows[0].id : '';
      if (id) links += '\n- ' + s2.path + ': /api/library/' + id;
    } catch (e) { /* the file is in the message anyway */ }
  }
  const body = (notes || 'تم.') +
    (problems.length ? '\n\nمشاكل: ' + problems.join(' | ') : '\n\nالفحص: ' + (checksPassed(checks) ? 'سليم' : 'فيه مشكلة')) +
    '\n\nالملفات اللي اتغيرت: ' + (stat.length ? stat.map(x => x.path + ' (+' + x.plus + '/-' + x.minus + ')').join('، ') : 'مفيش') +
    '\n\nالفرق:\n```diff\n' + clampText(diff || '(مفيش فروق)', 6000) + '\n```' +
    (stat.length ? '\n\nالملف النهائي: ' + stat[0].path + '\n```' + (/\.json$/i.test(stat[0].path) ? 'json' : 'js') + '\n' + clampText(files.get(stat[0].path) || '', 6000) + '\n```' : '') +
    (links ? '\n\nنسخ للتنزيل:' + links : '') +
    '\n\nالموديل: ' + used.lane + '/' + used.model + ' · الوقت: ' + secs + ' ثانية · ' + tokenLine();
  await pushMessage(MANAGER_ID, MANAGER_NAME, body,
    { role: 'review', kind: 'review', code: true, final: true, verdict: stat.length ? 'pass' : 'fail',
      check: checks, stat, diff, files: stat.map(x => ({ path: x.path, content: files.get(x.path) || '' })), repo: cfg.repo, branch: cfg.branch,
      model: used.model, provider: used.lane });
  await setStatus(MANAGER_ID, { status: 'online', typing: false, model: used.model });
  await bumpCount(MANAGER_ID, used.model);
  return { verdict: stat.length ? 'pass' : 'fail', stat };
}

// Handles every unanswered message from Hassan, one at a time, under a lock.
export async function processQueue(env) {
  const got = await rpc('try_lock', { lock_name: LOCK, secs: LOCK_SECS });
  if (got !== true) return { busy: true, handled: 0 };
  const started = Date.now();
  let handled = 0;
  try {
    while (Date.now() - started < STOP_AFTER_MS) {
      const rows = await sb('messages?agent_id=eq.user&extra->>handled=eq.false&order=id.asc&limit=1&select=*');
      if (!rows.length) break;
      const row = rows[0];
      const cmd = String(row.content || '').trim();
      if (PAUSE_ON.test(cmd)) {
        await setPaused(true);
        await sb('messages?id=eq.' + row.id, { method: 'PATCH', body: { extra: Object.assign({}, row.extra || {}, { handled: true }) } });
        await pushMessage(MANAGER_ID, MANAGER_NAME, 'المكتب متوقف مؤقتًا: مفيش جولة جديدة هتبدأ ولا الخطة هتكمّل. اكتب "تشغيل المكتب" لما نرجع.', { role: 'manager-error' });
        handled++;
        continue;
      }
      if (PAUSE_OFF.test(cmd)) {
        await setPaused(false);
        await sb('messages?id=eq.' + row.id, { method: 'PATCH', body: { extra: Object.assign({}, row.extra || {}, { handled: true }) } });
        await pushMessage(MANAGER_ID, MANAGER_NAME, 'المكتب رجع يشتغل. ابعتها تاني لما تحب.', { role: 'manager-error' });
        handled++;
        continue;
      }
      if (await readPaused()) break;   // paused: leave everything else queued
      const attempts = Number((row.extra && row.extra.attempts) || 0);
      if (attempts >= 2) {
        // Two runs already died on this message; stop looping on it and say so.
        await sb('messages?id=eq.' + row.id, { method: 'PATCH', body: { extra: Object.assign({}, row.extra || {}, { handled: true, attempts }) } });
        await pushMessage(MANAGER_ID, MANAGER_NAME, 'توقفت بعد محاولتين على الرسالة دي. ابعتها تاني لو لسه محتاجها.', { role: 'manager-error' });
        handled++;
        continue;
      }
      if (attempts) await sb('messages?id=eq.' + row.id, { method: 'PATCH', body: { extra: Object.assign({}, row.extra || {}, { attempts: attempts + 1 }) } });
      const to = row.to_id;
      const mode = row.extra && row.extra.mode;
      const isCode = mode === 'code' || mode === 'file';
      if (isStopCommand(row.content)) {
        const plan = await readPlan();
        if (plan && plan.status === 'running') {
          plan.status = 'stopped';
          await writePlan(plan);
          await pushMessage(MANAGER_ID, MANAGER_NAME, 'وقفت الخطة عند ' + progressLine(plan) + (plan.steps[plan.current] ? ' — ' + plan.steps[plan.current].title : '') + '.', { role: 'plan', kind: 'plan' });
        } else {
          await pushMessage(MANAGER_ID, MANAGER_NAME, 'مفيش خطة شغالة دلوقتي.', { role: 'plan', kind: 'plan' });
        }
      } else if (SOLO_WORDS.test(String(row.content || '').trim())) {
        await soloRound(env, String(row.content || '').trim());
      } else if (mode === 'plan') {
        await startPlan(env, row.content);
        await sb('messages?id=eq.' + row.id, { method: 'PATCH', body: { extra: Object.assign({}, row.extra || {}, { handled: true }) } });
        handled++;
        await planLoop(env, started + STOP_AFTER_MS);
        continue;
      } else if (to && to !== MANAGER_ID && AGENTS.some(a => a.id === to)) await direct(env, to, row.content);
      else if (isCode) await codeRound(env, row.content, mode === 'file' ? 'library' : 'repo');
      else await orchestrate(env, row.content);
      await sb('messages?id=eq.' + row.id, { method: 'PATCH', body: { extra: Object.assign({}, row.extra || {}, { handled: true }) } });
      handled++;
    }
    await planLoop(env, started + STOP_AFTER_MS);
  } finally {
    await rpc('release_lock', { lock_name: LOCK });
  }
  const left = await readPlan().catch(() => null);
  if (left && left.status === 'running') await triggerNext(env);
  return { busy: false, handled };
}

// Model picked from the site (stored in settings), if it is still in OPUS_MODEL; otherwise the first one.
async function chosenOpusModel(opus) {
  try {
    const { currentModel } = await import('../api/settings.js');
    return await currentModel(opus.models);
  } catch (e) { return opus.models[0]; }
}

// Daily cap on manager (Opus) calls. Counter lives in Supabase so it survives across requests.
async function opusBudgetLeft(env) {
  const cap = parseInt(env.OPUS_DAILY_CALLS || '150', 10);
  if (!(cap > 0)) return false;
  try { return (await rpc('take_budget', { counter_name: 'opus', cap })) === true; }
  catch (e) { return false; }
}

// The opus key serves one request at a time on its free plan, so never let two of our
// calls overlap on it: every opus call goes through this queue.
let OPUS_QUEUE = Promise.resolve();
function serialOpus(fn) {
  const run = OPUS_QUEUE.then(fn, fn);
  OPUS_QUEUE = run.then(() => {}, () => {});
  return run;
}

// Raw model call for code work: no output flattening or truncation (cleanOutput would destroy code).
// kind 'manager' tries the manager model first (within the daily budget); both fall back to the worker lane.
export async function rawModel(env, kind, agent, system, prompt, maxTokens) {
  const tries = [];
  const opus = opusProvider(env);
  if (kind === 'manager' && opus && await opusBudgetLeft(env)) tries.push({ provider: opus, model: await chosenOpusModel(opus) });
  for (const p of workerLane(env)) {
    const first = modelFor(env, agent || { id: MANAGER_ID }, p);
    tries.push({ provider: p, model: first });
    for (const m of p.models) if (m !== first) tries.push({ provider: p, model: m });
  }
  if (!tries.length) return { ok: false, error: 'no provider configured' };
  let last = null;
  for (const t of tries) {
    const r = await callModel(t.provider, t.model, system, prompt, maxTokens || 3000, 100000);
    if (r.ok && String(r.text).trim()) return { ok: true, text: r.text, model: t.model, provider: t.provider.id };
    last = r;
  }
  return { ok: false, error: String((last && (last.error || last.status)) || 'empty reply').slice(0, 200) };
}

async function managerCall(env, system, prompt, maxTokens) {
  const opus = opusProvider(env);
  if (opus && await opusBudgetLeft(env)) {
    const model = await chosenOpusModel(opus);
    const r = await serialOpus(() => callModel(opus, model, system, prompt, maxTokens || 700, 60000));
    addTokens(r.usage, system, prompt, r.text);
    if (r.ok && cleanOutput(r.text)) return { ok: true, text: r.text, provider: 'opus', model };
  }
  const lane = workerLane(env);
  if (!lane.length) return { ok: false, status: 0, error: 'no provider configured' };
  let last = { ok: false, status: 0, error: 'no provider configured' };
  for (const p of lane) {
    const model = modelFor(env, { id: MANAGER_ID }, p);
    const r = await callModel(p, model, system, prompt, maxTokens || 700, 90000);
    addTokens(r.usage, system, prompt, r.text);
    if (r.ok && cleanOutput(r.text)) return { ok: true, text: r.text, provider: p.id, model };
    last = r;
  }
  return last;
}

async function workerCall(env, agent, system, prompt, maxTokens) {
  const own = agentProvider(env, agent);
  const lane = own ? [own].concat(workerLane(env)) : workerLane(env);
  const models = lane.map(p => ({ provider: p, model: modelFor(env, agent, p) }))
    .concat(lane.flatMap(p => p.models.filter(m => m !== modelFor(env, agent, p)).map(m => ({ provider: p, model: m }))));
  for (const cand of models) {
    let r = await callModel(cand.provider, cand.model, system, prompt, maxTokens, 75000);
    let text = r.ok ? cleanOutput(r.text) : '';
    if (r.ok && !text) {
      r = await callModel(cand.provider, cand.model, system,
        prompt + '\n\nمهم: اكتب الإجابة نفسها كنص عادي فقط. ممنوع أي وسوم أو أدوات أو أكواد.', maxTokens, 75000);
      text = r.ok ? cleanOutput(r.text) : '';
    }
    if (text) return { text, model: cand.model, provider: cand.provider };
  }
  return { text: '', model: models[0] ? models[0].model : null, provider: models[0] ? models[0].provider : null };
}

export async function direct(env, agentId, text) {
  const agent = AGENTS.find(a => a.id === agentId);
  if (!agent) return;
  const free = agentProvider(env, agent) || freeProvider(env);
  if (!free) {
    await pushMessage(agentId, agent.name, 'لا يوجد مزود متاح الآن، حاول لاحقًا.', { role: 'worker-error', failed: true });
    return;
  }
  await setStatus(agentId, { status: 'running', typing: true });
  const past = (await sb('messages?or=(agent_id.eq.' + agentId + ',to_id.eq.' + agentId + ')&order=id.desc&limit=6&select=agent_id,content'))
    .reverse().map(m => (m.agent_id === 'user' ? 'حسن' : agent.name) + ': ' + (m.content || '')).join('\n');
  const prompt = (past ? 'آخر الرسائل بينك وبين حسن:\n' + past + '\n\n' : '') +
    'رسالة حسن الآن:\n' + text + '\n\nردّ عليه مباشرة بصفتك ' + agent.name + ' (' + agent.role + ')، ' +
    'دون أن تتقمص دور المدير أو توزّع مهامًا.';
  const w = await workerCall(env, agent, workerSystem(agent), prompt, 900);
  if (w.text) {
    await pushMessage(agentId, agent.name, w.text, { model: w.model, provider: w.provider ? w.provider.id : null, direct: true });
    await bumpCount(agentId, w.model);
  } else {
    await pushMessage(agentId, agent.name, 'تعذّر الرد من الموديل الآن.', { role: 'worker-error', failed: true });
    await setStatus(agentId, { status: 'offline', typing: false, lastError: 'empty reply' });
  }
  await setStatus(agentId, { typing: false });
}

// Reads a big library one piece at a time. The notes are rewritten after each piece,
// so they keep what matters for this request and stay short.
async function digestLibrary(env, userText, startedAt) {
  const pieces = await libraryPieces();
  const picked = pieces.slice(0, DIGEST_MAX_CHUNKS);
  let notes = '';
  let read = 0;
  for (const c of picked) {
    if (Date.now() - startedAt > 150000) break;
    const prompt = `طلب Hassan: """${userText}"""

الملاحظات المجمّعة حتى الآن من ملفات المكتبة:
"""${notes || '(لا يوجد بعد)'}"""

الجزء ${c.part} من ${c.of} من الملف "${c.name}":
"""
${c.text}
"""

حدّث الملاحظات المجمّعة: أضف ما في هذا الجزء يخص طلب Hassan فقط (أسماء الدوال والكلاسات والإعدادات والمنطق المهم، مع أرقام الأسطر إن ظهرت)، واحذف ما صار غير مهم، واكتب النسخة المحدّثة كاملة في حدود 2000 حرف. إن لم يوجد شيء يخص الطلب، اكتب الملاحظات كما هي. نص عادي بدون markdown ولا مقدمات.`;
    const r = await managerCall(env, managerSystem(), prompt, 700);
    if (r.ok && cleanReview(r.text)) { notes = cleanReview(r.text).slice(0, 2000); read++; }
  }
  return { notes, read, total: pieces.length };
}

export async function orchestrate(env, userText) {
  await setStatus(MANAGER_ID, { status: 'running', typing: true });
  const lib = await libraryContext().catch(() => ({ text: '', tree: '', names: [], fits: true }));
  // Small library: everything goes to the manager and every worker. Big library: the manager sees a tree
  // and picks up to 3 files in its plan; only those go to the workers.
  const libBlock = lib.fits && lib.text ? '\n\n' + lib.text : '';
  const treeBlock = !lib.fits ? '\n\nملفات المكتبة (أسماء فقط، المحتوى كبير):\n' + lib.tree : '';
  let digest = { notes: '', read: 0, total: 0 };
  if (!lib.fits) digest = await digestLibrary(env, userText, Date.now()).catch(() => digest);
  const digestBlock = digest.notes
    ? '\n\nملاحظات مجمّعة من ملفات المكتبة الكبيرة (قُرئت ' + digest.read + ' من ' + digest.total + ' جزء):\n' + digest.notes : '';

  const planPrompt = `طلب Hassan الآن:

"""${userText}"""

الوكلاء المتاحون:
${rosterText()}${libBlock}${treeBlock}${digestBlock}

قسّم الطلب إلى 2-3 مهام كحد أقصى، مهمة واحدة لكل وكيل، وكل مهمة بتعليمة دقيقة (المخرج المطلوب، الصيغة، ومعنى "تم").
أخرج JSON فقط بهذا الشكل، بدون أي نص قبله أو بعده:
{"assignments":[{"agent":"opencode","task":"..."},{"agent":"qwen","task":"..."}],"read":[]}
"read": أسماء ملفات من المكتبة تحتاجها الوكلاء (حتى 3، بالاسم كما في القائمة)، أو فاضية.`;

  const plan = await managerCall(env, managerSystem(), planPrompt, 500);
  if (!plan.ok) {
    await pushMessage(MANAGER_ID, MANAGER_NAME, 'تعذر الوصول للمدير الآن. ' + String(plan.error || plan.status || '').slice(0, 120), { role: 'manager-error' });
    await setStatus(MANAGER_ID, { status: 'offline', typing: false, lastError: String(plan.error || '').slice(0, 200) });
    return;
  }

  const parsed = extractJson(plan.text) || {};
  let workerLib = libBlock;
  if (!lib.fits) {
    const wanted = (Array.isArray(parsed.read) ? parsed.read : []).map(x => String(x)).filter(n => lib.names.includes(n)).slice(0, 3);
    const text = await libraryFiles(wanted, 24000).catch(() => '');
    workerLib = (digestBlock ? digestBlock + '\n' : '') + (text ? '\n\n' + text : '');
  }
  let assignments = (Array.isArray(parsed.assignments) ? parsed.assignments : [])
    .map(a => ({ agent: String(a.agent || '').trim().toLowerCase(), task: String(a.task || '').trim() }))
    .filter(a => a.task && AGENTS.some(x => x.id === a.agent))
    .slice(0, 3);
  if (!assignments.length) {
    assignments = [{ agent: 'alphacode', task: userText }, { agent: 'qwen', task: `راجع الطلب واذكر أهم نقطة ناقصة: ${userText}` }];
  }
  if (assignments.length === 1) {
    const usedId = assignments[0].agent;
    const spare = AGENTS.find(x => x.id !== usedId && x.id !== 'qwen') || AGENTS.find(x => x.id !== usedId);
    if (spare) assignments.push({ agent: spare.id, task: `راجع مخرج ${usedId} على هذا الطلب واذكر أهم نقطة ناقصة أو تحسين واحد: ${userText}` });
  }

  const planLine = assignments.map((a, i) => `${i + 1}. ${a.agent}: ${a.task}`).join('\n');
  await pushMessage(MANAGER_ID, MANAGER_NAME, `خطة التنفيذ:\n${planLine}`, { role: 'plan', kind: 'plan',
    assignments: assignments.map(a => ({ agentId: a.agent, task: a.task })), model: plan.model, provider: plan.provider });
  await setStatus(MANAGER_ID, { status: 'online', typing: false, model: plan.model });
  await bumpCount(MANAGER_ID, plan.model);

  const results = [];
  for (const a of assignments) {
    const agent = AGENTS.find(x => x.id === a.agent);
    await setStatus(agent.id, { status: 'running', typing: true });
    const workerPrompt = `تعليمة المدير لك (${agent.name} — ${agent.role}):\n\n${a.task}\n\nسياق الطلب الأصلي من Hassan:\n"""${userText}"""${workerLib}`;
    const w = await workerCall(env, agent, workerSystem(agent), workerPrompt, 450);
    await setStatus(agent.id, { typing: false });
    if (w.text) {
      await pushMessage(agent.id, agent.name, w.text, { model: w.model, provider: w.provider ? w.provider.id : null });
      await bumpCount(agent.id, w.model);
      results.push({ agent: agent.name, id: agent.id, text: w.text });
    } else {
      await setStatus(agent.id, { status: 'offline', lastError: 'empty reply' });
      await pushMessage(agent.id, agent.name, 'تعذر الرد من الموديل الآن.', { role: 'worker-error', failed: true });
      results.push({ agent: agent.name, id: agent.id, text: '[لا يوجد رد]' });
    }
  }

  await setStatus(MANAGER_ID, { status: 'running', typing: true });
  const reviewPrompt = `طلب Hassan: """${userText}"""

مخرجات الوكلاء:
${results.map(r => `### ${r.agent} (${r.id})\n${r.text}`).join('\n\n')}

راجع كل مخرج. اكتب بالعربية الفصحى المبسطة:
1) سطر تقييم لكل وكيل: مقبول أم يحتاج تعديل، وسبب محدد.
2) إن كان هناك خلل، اكتب التعديل المطلوب في سطر واحد لكل وكيل يحتاج تعديل.
3) ثم ملخص نهائي في سطرين لـ Hassan: النتيجة أولاً. لا تكرر كلام الوكلاء.
بدون markdown وبدون مقدمات.`;
  let review = await managerCall(env, managerSystem(), reviewPrompt, 600);
  if (review.ok && looksLikeToolCall(review.text)) {
    review = await managerCall(env, managerSystem(), reviewPrompt + '\n\nممنوع استخدام أي أدوات أو بحث. اكتب مراجعتك كنص عربي عادي فقط.', 700);
  }
  await setStatus(MANAGER_ID, { typing: false });

  if (review.ok && !cleanReview(review.text)) {
    await pushMessage(MANAGER_ID, MANAGER_NAME, 'تعذر الحصول على مراجعة نصية من المدير. المخرجات محفوظة كما هي.', { role: 'review', model: review.model, provider: review.provider });
    await bumpCount(MANAGER_ID, review.model);
  } else if (review.ok) {
    const reviewText = cleanReview(review.text);
    await pushMessage(MANAGER_ID, MANAGER_NAME, reviewText, { role: 'review', model: review.model, provider: review.provider });
    const flagged = results.filter(r => reviewText.includes(r.agent) || reviewText.includes(r.id)).slice(0, 2);
    for (const f of flagged) {
      const agent = AGENTS.find(x => x.id === f.id);
      await setStatus(agent.id, { status: 'running', typing: true });
      const fixPrompt = 'المدير راجع شغلك وطلب تعديل. مخرجك السابق:\n"""' + f.text + '"""\n\nملاحظة المدير:\n"""' + reviewText + '"""\n\nأعد التنفيذ مع تعديل ما طلبه المدير فقط. نص عادي فقط، بدون وسوم أو أدوات.';
      const fixed = await workerCall(env, agent, workerSystem(agent), fixPrompt, 450);
      await setStatus(agent.id, { typing: false });
      if (fixed.text) {
        await pushMessage(agent.id, agent.name, fixed.text, { role: 'revision', model: fixed.model, provider: fixed.provider ? fixed.provider.id : null });
        await bumpCount(agent.id, fixed.model);
      }
    }
    await bumpCount(MANAGER_ID, review.model);
  } else {
    await setStatus(MANAGER_ID, { status: 'offline', lastError: String(review.error || review.status || '').slice(0, 200) });
  }
}

// ======================================================================
// Code rounds: real files from the repo, real edits, a real diff, a real check.
// The manager reads the code, decides the split itself, and tells each worker
// what to do. The workers patch real files, then the manager collects their
// work, reviews it, fixes what is wrong, and the final file comes out in the
// chat. Nothing is pushed to the repo.
// ======================================================================

const CODE_BUDGET_MS = 190000;
const CODE_CTX_FILES = 3;          // files the manager reads before planning
const CODE_CTX_FILE_MAX = 6000;    // characters of one file in the manager's context
const CODE_CTX_TOTAL = 18000;      // characters of code in the manager's context
const CODE_FINAL_SHOW = 9000;      // characters of a final file shown in the message

const CODE_WORKER_RULES = `وضع الكود: أنت بتشتغل على ملفات حقيقية من المستودع، ومخرجك بيتطبّق على الملفات فعلًا.

مخرجك لازم يكون JSON فقط، من غير أي نص قبله أو بعده، ومن غير \`\`\`:
{"edits":[{"file":"lib/core.js","find":"نص موجود حرفيًا في الملف","with":"النص الجديد"}],"notes":"سطر واحد: عملت إيه"}

شروط:
- find منقول حرفيًا من الملف، بالمسافات زي ما هي، ولازم يظهر مرة واحدة بس في الملف.
- خلّي التعديل موضعي وصغير. عشان تضيف كود جديد، خُد سطرًا موجودًا كمرساة.
- ملف جديد مش موجود: {"file":"api/x.js","content":"..."} من غير find. ده للملفات الجديدة بس.
- ملف موجود: find/with إجباريًا. content على ملف موجود بيترفض.
- الكود لازم يكون JavaScript سليم، وبنفس أسلوب الملف الموجود.
- لو المطلوب مش واضح، اكتب في notes إيه الناقص، وسيب edits فاضية.
- ممنوع شرح أو اعتذار أو خطط. التعديلات بس.`;

function agentName(id) { const a = AGENTS.find(x => x.id === id); return a ? a.name : String(id || ''); }

function clampText(s, n) {
  const t = String(s == null ? '' : s);
  return t.length > n ? t.slice(0, n) + '\n[...مقتطع]' : t;
}

// Big files: show the top and the bottom, so an anchor near either end is still visible
// and the worker is not handed 59KB it will never read.
function windowBlock(files, paths, budget) {
  const parts = [];
  const per = budget || 6000;
  for (const p of paths || []) {
    const c = files.get(p);
    if (c === undefined) continue;
    if (c.length <= per) { parts.push('--- ملف: ' + p + ' ---\n' + c); continue; }
    const half = Math.floor((per - 200) / 2);
    parts.push('--- ملف: ' + p + ' --- (أول ' + half + ' وآخر ' + half + ' حرف من ' + c.length + ')\n' +
      c.slice(0, half) + '\n[...وسط الملف مقتطع...]\n' + c.slice(-half));
  }
  return parts.join('\n\n');
}

// Exact anchor candidates: the lines of the file that mention what the task is about.
// Cheap (a few hundred chars) and it stops the worker from inventing markup.
function anchorHints(files, paths, text) {
  const words = String(text || '').split(/[^A-Za-z0-9_\u0600-\u06FF]+/).filter(w => w.length >= 4).slice(0, 40);
  const out = [];
  for (const p of paths || []) {
    const c = files.get(p);
    if (!c) continue;
    const lines = c.split('\n');
    const hits = [];
    for (let i = 0; i < lines.length && hits.length < 3; i++) {
      const low = lines[i].toLowerCase();
      if (!words.some(w => low.includes(w.toLowerCase()))) continue;
      if (lines[i].trim().length < 4) continue;
      const from = Math.max(0, i - 2), to = Math.min(lines.length - 1, i + 2);
      hits.push(lines.slice(from, to + 1).join('\n'));
    }
    if (hits.length) out.push('--- أقرب أسطر في ' + p + ' لموضوع المهمة (انسخ منها بالحرف) ---\n' + hits.join('\n...\n'));
  }
  return out.join('\n\n');
}

function compactDiff(diff) {
  const t = String(diff || '(مفيش تغيير)');
  if (t.length <= 4000) return t;
  const keep = [];
  for (const line of t.split('\n')) {
    if (/^(---|\+\+\+|@@)/.test(line) || /^[+-]/.test(line)) keep.push(line);
    if (keep.join('\n').length > 3800) { keep.push('[...باقي الفرق مقتطع]'); break; }
  }
  return keep.join('\n') || t.slice(0, 3800);
}

function filesBlock(files, paths) {
  const parts = [];
  for (const p of paths || []) {
    const c = files.get(p);
    if (c === undefined) continue;
    parts.push('--- ملف: ' + p + ' ---\n' + clampText(c, CODE_FILE_MAX));
  }
  return parts.join('\n\n');
}

function codeBudget(deadline, want) {
  return Math.max(12000, Math.min(want || 50000, deadline - Date.now()));
}

// JSON edit payload from a worker or the manager. Tolerates a bare array or prose around the object.
function parseEdits(raw, files) {
  const j = extractJson(raw);
  if (!j) return null;
  const list = Array.isArray(j) ? j : (Array.isArray(j.edits) ? j.edits : null);
  if (!list) return null;
  const edits = list.map(e => ({
    file: normalizePath(e && (e.file || e.path)),
    find: e && (e.find !== undefined ? e.find : (e.old !== undefined ? e.old : e.search)),
    with: e && (e.with !== undefined ? e.with : (e.replace !== undefined ? e.replace : (e.to !== undefined ? e.to : e.new))),
    content: e && (e.content !== undefined ? e.content : e.full)
  })).filter(e => {
    if (!e.file || !allowedPath(e.file)) return false;
    if (files && files.has(e.file)) return true;
    return /^(lib|api|public)\//.test(e.file) || /^[a-z0-9_-]+\.(js|json|md)$/i.test(e.file);
  });
  return { edits, notes: String((j && j.notes) || '').trim().slice(0, 500) };
}

// One model call for code work: own key first, then the shared worker lane. Raw text, never cleaned.
async function codeCall(env, agent, system, prompt, maxTokens, timeoutMs, passes) {
  const own = agentProvider(env, agent);
  const lane = own ? [own].concat(workerLane(env)) : workerLane(env);
  const cands = [];
  for (const p of lane.slice(0, own ? 3 : 2)) cands.push({ provider: p, model: modelFor(env, agent, p) });
  let last = { text: '', model: null, provider: null };
  // An empty or failed reply is not the end of the worker's turn: the same instruction goes
  // out again, and the later candidates are the worker's fallback providers.
  const rounds = Math.max(1, Number(passes) || 2);
  for (let pass = 0; pass < rounds; pass++) {
    for (const c of cands) {
      const r = await callModel(c.provider, c.model, system, prompt, maxTokens, timeoutMs);
      addTokens(r.usage, system, prompt, r.text);
      if (r.ok && String(r.text || '').trim()) return { text: String(r.text), model: c.model, provider: c.provider };
      last = { text: '', model: c.model, provider: c.provider, error: r.error || String(r.status || '') };
    }
  }
  return last;
}

// One worker turn: reads the files, emits edits, applies them, checks, and repairs once if broken.
async function codeAgentTurn(env, agent, task, userText, repo, work, deadline, contextLine, knownPaths, pieceFiles) {
  const before = new Map(work);
  await setStatus(agent.id, { status: 'running', typing: true });
  const allPaths = Array.from(work.keys());
  const focus = (Array.isArray(pieceFiles) ? pieceFiles : []).filter(q => work.has(q));
  const paths = focus.length ? focus : allPaths;
  const system = workerSystem(agent) + '\n\n' + CODE_WORKER_RULES;
  const target = paths.slice(0, 8);
  const schema = '{"edits":[{"file":"' + (target[0] || 'lib/core.js') + '","find":"<سطر منسوخ من الملف بالحرف>","with":"<النص الجديد>"}],"notes":"سطر واحد: عملت إيه"}';
  const prompt = 'تعليمة المدير لك (' + agent.name + ' — ' + agent.role + '):\n\n' + task +
    '\n\nطلب حسن الأصلي:\n"""' + userText + '"""' +
    (contextLine ? '\n\n' + contextLine : '') +
    '\n\nالملفات الحقيقية من المستودع ' + repo + ' (محدّثة بعد شغل اللي قبلك):\n\n' + windowBlock(work, paths, 6000) +
    (anchorHints(work, paths, task + ' ' + userText) ? '\n\n' + anchorHints(work, paths, task + ' ' + userText) : '') +
    '\n\nمخرجك لازم يكون JSON بالشكل ده بالظبط، ومفيش أي كلام قبله أو بعده:\n' + schema +
    '\n\nأي رد كلام (شرح، اعتذار، "تم") مش هيتطبّق وهيتحسب فشل صيغة. تعديلات فعلية على الملفات بس.';

  // A reply that is prose, or JSON with no edits, is a format failure: one repair turn that
  // quotes the exact shape and the real file content, before anyone else is tried.
  const repair = async (why) => {
    const rep = 'المهمة اللي المدير كلّفك بيها:\n\n' + task +
      '\n\nردك السابق مرفوض: ' + why +
      '\nالشكل المطلوب بالظبط (JSON فقط، مفيش كلام قبله أو بعده):\n' + schema +
      '\n\nمحتوى الملف الحقيقي اللي هتعدّله:\n\n' + windowBlock(work, target, 6000) +
      '\n\nرجّع JSON بس. find لازم يكون منسوخ من الملف اللي فوق بالحرف، وwith هو النص الجديد مكانه.';
    return await codeCall(env, agent, system, rep, 1800, codeBudget(deadline, 40000), 1);
  };

  let r = await codeCall(env, agent, system, prompt, 1800, codeBudget(deadline, 50000));
  let parsed = r.text ? parseEdits(r.text, work) : null;
  let formatFails = 0;
  if ((!parsed || !parsed.edits.length) && Date.now() < deadline) {
    formatFails++;
    const r2 = await repair(!r.text ? 'مفيش رد خالص' : (!parsed ? 'رد كلام مش JSON' : 'JSON من غير أي تعديل (edits فاضية)'));
    const p2t = r2.text ? parseEdits(r2.text, work) : null;
    if (p2t && p2t.edits.length) { r = r2; parsed = p2t; }
    else formatFails++;
  }
  let edits = parsed ? parsed.edits : [];
  let notes = parsed ? parsed.notes : '';
  let applied = [], failed = [];
  if (parsed && edits.length) {
    // A worker may edit a real repo file the manager did not list. Load it first, so a
    // whole-file write can never replace a file nobody has read.
    const need = Array.from(new Set(edits.map(e => e.file))).filter(p => p && !work.has(p) && knownPaths && knownPaths.has(p));
    if (need.length) {
      const got = await repoFiles(env, need);
      for (const [p, c] of got.files) work.set(p, c);
    }
  }
  if (parsed) {
    // A whole-file write over a file we already have is the 59KB payload we are trying to kill.
    const blocked = edits.filter(e => e && e.content !== undefined && (e.find === undefined || e.find === null || e.find === '') && work.has(e.file));
    const usable = edits.filter(e => !blocked.includes(e));
    const out = applyEdits(work, usable);
    applied = out.applied;
    failed = out.failed.concat(blocked.map(e => ({ file: e.file, reason: 'الملف موجود بالفعل — لازم find/with، ممنوع content' })));
  }
  else notes = r.text ? 'الرد مش JSON مفهوم' : 'مفيش رد من الموديل';
  let checks = await checkFiles(work, Array.from(new Set(applied.map(x => x.file))));

  const broken = () => failed.length > 0 || checks.some(c => !c.ok);
  if (broken() && Date.now() < deadline && !r.error) {
    const problems = failed.map(f => f.file + ': ' + f.reason)
      .concat(checks.filter(c => !c.ok).map(c => c.path + ': ' + String(c.error || '')))
      .join('\n');
    const bad = Array.from(new Set(failed.map(f => f.file).concat(checks.filter(c => !c.ok).map(c => c.path))))
      .filter(p => work.has(p));
    const fixPrompt = 'المهمة اللي المدير كلّفك بيها:\n\n' + task +
      '\n\nمحاولتك السابقة فيها مشاكل:\n' + problems +
      '\n\nالملفات الحالية بعد التطبيق:\n\n' + windowBlock(work, bad.length ? bad : paths, 12000) +
      '\n\nأخرج JSON فقط بتعديلات تصحّح المشاكل. find لازم يكون منقولًا حرفيًا من الملف الحالي.';
    const fix = await codeCall(env, agent, system, fixPrompt, 1800, codeBudget(deadline, 40000));
    const p2 = fix.text ? parseEdits(fix.text, work) : null;
    if (p2 && p2.edits.length) {
      const out2 = applyEdits(work, p2.edits);
      edits = edits.concat(p2.edits);
      applied = applied.concat(out2.applied);
      failed = out2.failed;
      if (p2.notes) notes = (notes ? notes + ' — ' : '') + p2.notes;
      checks = await checkFiles(work, Array.from(new Set(applied.map(x => x.file))));
      if (!r.model && fix.model) r = fix;
    }
  }
  await setStatus(agent.id, { typing: false });
  let reason = null;
  if (!r.text) reason = 'مفيش رد من الموديل';
  else if (!parsed) reason = 'رد كلام مش JSON' + (formatFails > 1 ? ' (بعد محاولة إصلاح)' : '');
  else if (!edits.length) reason = 'JSON من غير تعديلات' + (formatFails > 1 ? ' (بعد محاولة إصلاح)' : '');
  else if (failed.some(f => String(f.reason || '').includes('ممنوع content')))
    reason = 'رد بملف كامل بدل find/with: ' + failed.filter(f => String(f.reason || '').includes('ممنوع content')).map(f => f.file).join('، ');
  else if (failed.length) reason = 'التعديل ملقاش مكانه في ' + failed.map(f => f.file).join('، ');
  else if (checks.some(c => !c.ok)) reason = 'الفحص فشل في ' + checks.filter(c => !c.ok).map(c => c.path).join('، ');
  return { notes, edits, applied, failed, checks, diff: diffWorkspace(before, work), reason, formatFails,
    model: r.model, provider: r.provider, error: r.error || null, ok: !broken() };
}

function codeBody(notes, diff, checks) {
  const head = notes || 'تم التعديل.';
  const stat = checks && checks.length
    ? '\n\nالفحص: ' + checks.map(c => c.path + ' ' + (c.ok ? 'سليم' : 'فيه خطأ')).join('، ')
    : '';
  const body = diff ? '\n\n```diff\n' + clampText(diff, CODE_DIFF_SHOW) + '\n```' : '\n\n(مفيش تغيير في الملفات)';
  return head + stat + body;
}

// The code the manager reads before it decides anything: every small text file, code first.
function contextPaths(tree) {
  const rank = p => (/^lib\//.test(p) ? 0 : /^api\//.test(p) ? 1 : /^public\/.*\.js$/.test(p) ? 2 : /^public\//.test(p) ? 3 : 4);
  const sorted = tree.files.slice().sort((a, b) => (rank(a.path) - rank(b.path)) || (a.bytes - b.bytes));
  const out = [];
  let total = 0;
  for (const f of sorted) {
    if (out.length >= CODE_CTX_FILES) break;
    const take = Math.min(f.bytes, CODE_CTX_FILE_MAX);
    if (total + take > CODE_CTX_TOTAL) continue;
    out.push(f.path);
    total += take;
  }
  return out;
}

// source: 'repo' (default) works on the repository, 'library' works on the files Hassan uploaded.
export async function codeRound(env, userText, source) {
  const deadline = Date.now() + CODE_BUDGET_MS;
  ROUND_TOKENS = 0;
  const cfg = repoConfig(env);
  const fromLibrary = source === 'library';
  const where = fromLibrary ? 'الملفات اللي رفعها حسن للمكتبة' : 'مستودع ' + cfg.repo;
  await setStatus(MANAGER_ID, { status: 'running', typing: true });

  let tree = { files: [] };
  let read = { files: new Map() };
  if (fromLibrary) {
    const rows = await sb('library_files?order=created_at.asc&select=name,bytes,content');
    for (const r of (rows || []).slice(0, CODE_CTX_FILES)) read.files.set(r.name, String(r.content));
    if (!read.files.size) {
      await pushMessage(MANAGER_ID, MANAGER_NAME, 'المكتبة فاضية. ارفع الملف اللي عايز الشغل عليه الأول.', { role: 'manager-error', kind: 'code' });
      await setStatus(MANAGER_ID, { status: 'offline', typing: false, lastError: 'empty library' });
      return;
    }
    tree.files = (rows || []).map(r => ({ path: r.name, bytes: Number(r.bytes) || 0 }));
  } else {
    try { tree = await repoTree(env); }
    catch (e) {
      await pushMessage(MANAGER_ID, MANAGER_NAME, 'تعذّر قراءة المستودع ' + cfg.repo + ': ' + String((e && e.message) || e).slice(0, 160),
        { role: 'manager-error', kind: 'code' });
      await setStatus(MANAGER_ID, { status: 'offline', typing: false, lastError: 'repo read failed' });
      return;
    }
    // The manager reads the real code first, but only what the request points at.
    const namedCtx = Array.from(new Set((String(userText).match(/[A-Za-z0-9_\/.-]+\.(?:js|jsx|ts|tsx|html|css|json|md)/g) || [])
      .map(q => allowedPath(q)).filter(q => q && tree.files.some(f => f.path === q)))).slice(0, 3);
    read = await repoFiles(env, namedCtx.length ? namedCtx : contextPaths(tree));
    if (!read.files.size) {
      await pushMessage(MANAGER_ID, MANAGER_NAME, 'مقدرتش أقرأ ملفات من المستودع ' + cfg.repo + '.', { role: 'manager-error', kind: 'code' });
      await setStatus(MANAGER_ID, { status: 'offline', typing: false, lastError: 'no files read' });
      return;
    }
  }
  const fileList = tree.files.map(f => '- ' + f.path + ' (' + f.bytes + ' بايت)').join('\n');
  const knownPaths = fromLibrary ? new Set() : new Set(tree.files.map(f => f.path));

  const planPrompt = 'طلب حسن الآن — شغل كود حقيقي على ' + where + ':\n\n"""' + userText + '"""\n\n' +
    'دي كل ملفات المستودع:\n' + fileList + '\n\n' +
    'ودي محتويات الملفات المهمة، اقرأها الأول:\n\n' + filesBlock(read.files, Array.from(read.files.keys())) + '\n\n' +
    'اقرأ الكود، وبعدين قرّر بنفسك:\n' +
    '1) أنهي ملفات هتتغير (من اللي فوق، أو ملفات جديدة تسميها).\n' +
    '2) إزاي تقسّم الشغل. التقسيم قرارك انت، مفيش شكل ثابت: ممكن وكيل واحد، أو اتنين، أو 4، وممكن اتنين على نفس الملف.\n' +
    '   كل وكيل بتديه تعليمة واحدة محددة: "انت اعمل كذا" — الملف، والتغيير بالتفصيل، والشكل النهائي، ومعنى "تم".\n' +
    '3) ممنوع كلام عام زي "حسّن الكود". التعليمة لازم تتنفّذ بتعديل محدد (find/with).\n' +
    '4) لو محتاج ملف جديد، سمّيه بوضوح.\n\n' +
    'الوكلاء المتاحون:\n' + rosterText() + '\n\n' +
    'أخرج JSON فقط بدون أي نص قبله أو بعده:\n' +
    '{"goal":"سطر واحد","files":["lib/core.js"],"assignments":[{"agent":"opencode","files":["lib/core.js"],"task":"..."},{"agent":"qwen","task":"..."}]}';

  const plan = await managerCall(env, managerSystem(), planPrompt, 1400);
  if (!plan.ok) {
    await pushMessage(MANAGER_ID, MANAGER_NAME, 'تعذر الوصول للمدير الآن. ' + String((plan.error || plan.status || '')).slice(0, 120), { role: 'manager-error', kind: 'code' });
    await setStatus(MANAGER_ID, { status: 'offline', typing: false, lastError: String(plan.error || '').slice(0, 200) });
    return;
  }
  const parsed = extractJson(plan.text) || {};

  // Files the round works on: what the manager named, plus everything it already read.
  let wanted = (Array.isArray(parsed.files) ? parsed.files : []).map(p => allowedPath(p)).filter(Boolean);
  wanted = Array.from(new Set(wanted)).slice(0, 6);
  const extra = await repoFiles(env, wanted.filter(p => !read.files.has(p)));
  const original = new Map(read.files);
  for (const [p, c] of extra.files) original.set(p, c);
  const files = new Map(original);

  let assignments = (Array.isArray(parsed.assignments) ? parsed.assignments : [])
    .map(a => ({
      agent: String((a && a.agent) || '').trim().toLowerCase(),
      files: (Array.isArray(a && a.files) ? a.files : []).map(p => allowedPath(p)).filter(Boolean),
      task: String((a && a.task) || '').trim()
    }))
    .filter(a => a.task && AGENTS.some(x => x.id === a.agent))
    .slice(0, 4);
  if (!assignments.length) assignments = [{ agent: 'alphacode', files: wanted, task: userText }];

  // Every file an assignment names must be in the working set before its worker runs.
  const named = new Set();
  for (const a of assignments) {
    for (const p of a.files) named.add(p);
    for (const m of String(a.task).match(/[A-Za-z0-9_\/.-]+\.(?:js|jsx|ts|tsx|html|css|json|md)/g) || []) {
      const q = allowedPath(m);
      if (q && (!knownPaths.size || knownPaths.has(q))) named.add(q);
    }
  }
  const notLoaded = Array.from(named).filter(q => !files.has(q));
  if (notLoaded.length) {
    const got = await repoFiles(env, notLoaded.slice(0, 4));
    for (const [q, c] of got.files) { original.set(q, c); files.set(q, c); }
  }

  const goal = String(parsed.goal || '').slice(0, 300);
  const planLine = assignments.map((a, i) => (i + 1) + '. ' + agentName(a.agent) + ': ' + a.task).join('\n');
  await pushMessage(MANAGER_ID, MANAGER_NAME,
    'خطة الشغل على الكود (' + (fromLibrary ? 'ملفات المكتبة' : cfg.repo) + '):\n' + planLine + '\n\nالملفات: ' + Array.from(files.keys()).join('، '),
    { role: 'plan', kind: 'plan', code: true, goal, files: Array.from(files.keys()),
      assignments: assignments.map(a => ({ agentId: a.agent, task: a.task })), model: plan.model, provider: plan.provider });
  await setStatus(MANAGER_ID, { status: 'online', typing: false, model: plan.model });
  await bumpCount(MANAGER_ID, plan.model);

  // The workers run one after another on the same files, so each sees what came before it.
  const done = [];
  const used = new Set(assignments.map(a => a.agent));
  const filesOfPiece = a => (a.files.length ? a.files : Array.from(named).filter(q => String(a.task).includes(q)));
  const pieceSets = assignments.map(filesOfPiece);
  // Different files, no overlap: the pieces run at the same time. Same file: one after another.
  const disjoint = assignments.length > 1 && pieceSets.every(x => x.length) &&
    pieceSets.every((x, i) => pieceSets.every((y, j) => i === j || !x.some(q => y.includes(q))));
  if (disjoint) {
    const started = Date.now();
    const outs = await Promise.all(assignments.map(async (a, i) => {
      const mine = new Map(files);
      const res = await codeAgentTurn(env, a.agent, a.task, userText, where, mine, deadline, '', knownPaths, pieceSets[i]);
      return { a, i, res, mine };
    }));
    for (const o of outs) {
      const nm = agentName(o.a.agent);
      await pushMessage(o.a.agent, nm, codeBody(o.res.notes, o.res.diff, o.res.checks),
        { kind: 'code', code: true, diff: o.res.diff, check: o.res.checks, notes: o.res.notes,
          model: o.res.model, provider: o.res.provider ? o.res.provider.id : null });
      await bumpCount(o.a.agent, o.res.model);
      for (const q of pieceSets[o.i]) if (o.mine.has(q)) files.set(q, o.mine.get(q));
      done.push({ agent: o.a.agent, name: nm, notes: o.res.notes, diff: o.res.diff, checks: o.res.checks, reason: o.res.reason || null });
      if (!o.res.applied.length) {
        await pushMessage(MANAGER_ID, MANAGER_NAME,
          'الملف ' + (pieceSets[o.i].join('، ')) + ' مااتعدّلش: ' + (o.res.reason || 'مفيش تعديل') + '.',
          { role: 'plan', kind: 'code' });
      }
    }
    await pushMessage(MANAGER_ID, MANAGER_NAME, 'الشغل اتوزّع بالتوازي على ' + outs.length + ' وكلاء (ملفات مختلفة) في ' + Math.round((Date.now() - started) / 1000) + ' ثانية.',
      { role: 'plan', kind: 'code' });
  } else
  for (const a of assignments) {
    if (Date.now() > deadline) { done.push({ agent: a.agent, name: agentName(a.agent), notes: 'الوقت خلص قبل ما يبدأ', diff: '', reason: 'الوقت خلص' }); break; }
    if (ROUND_TOKENS > ROUND_TOKEN_CAP) {
      await pushMessage(MANAGER_ID, MANAGER_NAME, 'وقفت الجولة: عدّيت حد التوكنز (' + ROUND_TOKENS.toLocaleString('en-US') + ' من ' + ROUND_TOKEN_CAP.toLocaleString('en-US') + ').',
        { role: 'manager-error', kind: 'code' });
      break;
    }
    let agent = AGENTS.find(x => x.id === a.agent);
    const prior = done.length
      ? 'قبلك ' + done[done.length - 1].name + ' عدّل الملفات. الملفات اللي تحت محدّثة بشغله، اكمّل عليها من غير ما تعيده.'
      : '';
    const pieceFiles = (a.files.length ? a.files : Array.from(named).filter(q => String(a.task).includes(q)));
    let res = await codeAgentTurn(env, agent, a.task, userText, where, files, deadline, prior, knownPaths, pieceFiles);
    await pushMessage(agent.id, agent.name, codeBody(res.notes, res.diff, res.checks),
      { kind: 'code', code: true, diff: res.diff, check: res.checks, notes: res.notes,
        model: res.model, provider: res.provider ? res.provider.id : null });
    await bumpCount(agent.id, res.model);
    let reason = res.reason || null;
    // One bad reply never ends the piece: it goes to another worker who has not been used yet.
    if (!res.applied.length && Date.now() < deadline) {
      const next = AGENTS.filter(x => x.id !== agent.id && !used.has(x.id))[0];
      if (next) {
        await pushMessage(MANAGER_ID, MANAGER_NAME,
          'مردّش ' + agent.name + ' برد ينفع (' + (res.reason || 'مفيش تعديل') + '). بحوّل المهمة لـ ' + next.name + '.',
          { role: 'plan', kind: 'code' });
        used.add(next.id);
        const res2 = await codeAgentTurn(env, next, a.task, userText, where, files, deadline, prior, knownPaths, pieceFiles);
        await pushMessage(next.id, next.name, codeBody(res2.notes, res2.diff, res2.checks),
          { kind: 'code', code: true, diff: res2.diff, check: res2.checks, notes: res2.notes,
            model: res2.model, provider: res2.provider ? res2.provider.id : null });
        await bumpCount(next.id, res2.model);
        if (res2.applied.length) { res = res2; agent = next; reason = res2.reason || null; }
        else reason = (res.reason || 'مفيش تعديل') + '، وبعد التحويل لـ ' + next.name + ': ' + (res2.reason || 'مفيش تعديل');
      }
    }
    done.push({ agent: agent.id, name: agent.name, notes: res.notes, diff: res.diff, checks: res.checks, reason });
    // Say it once, clearly, instead of bouncing the same task round the roster.
    if (!res.applied.length) {
      const targets = (a.files.length ? a.files : Array.from(files.keys()).slice(0, 3)).join('، ');
      await pushMessage(MANAGER_ID, MANAGER_NAME,
        'الملف ' + targets + ' مااتعدّلش: ' + (res.reason || 'مفيش تعديل') +
        '. حاولت إصلاح واحد وبعدها وكيل تاني — مش هدوّر على وكيل تالت.',
        { role: 'plan', kind: 'code' });
    }
  }

  // The manager reviews the combined result, fixes what is wrong, and hands over the final file.
  const changedPaths = diffStat(original, files).map(c => c.path);
  let checks = await checkFiles(files, changedPaths);
  const fullDiff = diffWorkspace(original, files);
  await setStatus(MANAGER_ID, { status: 'running', typing: true });
  const reviewPrompt = 'راجع شغل الوكلاء على ' + where + '.\n\nطلب حسن:\n"""' + userText + '"""\n\n' +
    'خطتك كانت:\n' + planLine + '\n\n' +
    'الفرق المختصر بعد شغلهم (ملفات وأسطر متغيرة، مش الملف كله):\n```diff\n' + clampText(compactDiff(fullDiff), 4000) + '\n```\n\n' +
    'نتيجة الفحص:\n' + checksText(checks) + '\n\n' +
    'راجع الشغل بنفسك: هل بيعمل اللي طلبه حسن فعلًا، وهل الكود سليم؟\n' +
    'مهم: انت المسؤول إن الشغل يطلع كامل. أي نقص (سطر توثيق، ملف، حالة حدودية، تفصيلة في الطلب) انت اللي تصلحه دلوقتي بـ edits، مش تسيبه مكتوب في الملاحظات. متسيبش حاجة للمراجعة الجاية.\n' +
    'أخرج JSON فقط:\n' +
    '{"verdict":"pass" أو "fail","notes":"3 أسطر بالعربي: أهم حاجة صح، وأهم حاجة غلط، والقرار","edits":[{"file":"...","find":"...","with":"..."}]}\n' +
    '- edits: التصحيحات اللي تخلّي الشغل كامل وسليم، ولو كل حاجة تمام سيبه [].\n' +
    '- verdict=fail بس لو حاجة جوهرية لسه ناقصة بعد تصحيحاتك أو الفحص لسه فيه خطأ.';

  // A second model call is only worth it when something is wrong or the change is big.
  const preStat = diffStat(original, files);
  const preLines = preStat.reduce((n, x) => n + x.plus + x.minus, 0);
  const reviewSkipped = preStat.length > 0 && checksPassed(checks) && preLines <= 6;
  let rj = null;
  let review = null;
  if (!reviewSkipped) {
    review = await managerCall(env, managerSystem(), reviewPrompt, 1600);
    rj = review.ok && review.text ? extractJson(review.text) : null;
    if (!rj && Date.now() < deadline) {
      review = await managerCall(env, managerSystem(), reviewPrompt + '\n\nمهم: أخرج JSON فقط بدون أي كلام قبله أو بعده.', 1600);
      rj = review.ok && review.text ? extractJson(review.text) : null;
    }
  } else {
    await pushMessage(MANAGER_ID, MANAGER_NAME,
      'المراجعة اتخطّت: التغيير ' + preLines + ' سطر بس والفحص سليم، فمفيش داعي لنداء مراجعة زيادة.',
      { role: 'plan', kind: 'code' });
  }

  let verdict = null;
  if (rj && /fail/i.test(String(rj.verdict || ''))) verdict = 'fail';
  else if (rj && /pass/i.test(String(rj.verdict || ''))) verdict = 'pass';
  if (!verdict) verdict = checksPassed(checks) ? 'pass' : 'fail';
  let notes = reviewSkipped
    ? 'المراجعة اتخطّت: التغيير صغير (' + preLines + ' سطر) والفحص سليم.'
    : String((rj && rj.notes) || '').trim().slice(0, 1500);
  if (!notes) notes = (rj ? '' : 'المدير مردّش بصيغة مفهومة، فالقرار من الفحص. ') + (checksPassed(checks) ? 'الفحص سليم.' : 'الفحص فيه خطأ.');

  let fixDiff = '';
  const fixEdits = rj && Array.isArray(rj.edits) ? parseEdits(JSON.stringify({ edits: rj.edits }), files) : null;
  if (fixEdits && fixEdits.edits.length) {
    const beforeFix = new Map(files);
    const out = applyEdits(files, fixEdits.edits);
    fixDiff = diffWorkspace(beforeFix, files);
    const touched = Array.from(new Set(out.applied.map(x => x.file)));
    if (touched.length) {
      const recheck = await checkFiles(files, touched);
      checks = checks.filter(c => !touched.includes(c.path)).concat(recheck);
      if (checksPassed(recheck) && fixDiff) verdict = 'pass';
    }
  }

  const stat = diffStat(original, files);
  if (!stat.length) verdict = 'fail'; // nothing changed is never a pass
  const finalDiff = diffWorkspace(original, files);
  const finalFiles = stat.map(s => ({ path: s.path, content: files.get(s.path) || '', created: s.created, plus: s.plus, minus: s.minus }));
  const verdictLine = verdict === 'pass' ? 'مقبول' : 'أُعيد للتعديل';
  let failureNote = '';
  if (!stat.length) {
    const why = done.length
      ? done.map(d => '- ' + d.name + ' (' + d.agent + '): ' + (d.reason || 'مفيش تعديل')).join(NL)
      : '- مفيش وكيل اشتغل أصلًا';
    failureNote = NL + NL + 'مفيش ملف اتغيّر في الدورة دي. المحاولات كلها:' + NL + why;
  }

  // Upload path: put the reviewed file back in the library so he can download it.
  let savedNote = '';
  if (fromLibrary && finalFiles.length) {
    const saved = [];
    for (const f of finalFiles) {
      try {
        // Never lose what he uploaded: snapshot the current content as its own version first,
        // then write the reviewed result into the working copy.
        const before = await versionsOf(f.path);
        const cur = before.find(r => r.name === f.path);
        if (cur && typeof cur.content === 'string' && cur.content !== f.content) {
          await sb('library_files', { method: 'POST', prefer: 'return=representation',
            body: { name: versionName(f.path, await nextVersion(f.path)),
              bytes: Buffer.byteLength(cur.content, 'utf8'), content: cur.content } });
        }
        const rows = await sb('library_files?on_conflict=name', { method: 'POST', prefer: 'resolution=merge-duplicates,return=representation',
          body: { name: f.path, bytes: Buffer.byteLength(f.content, 'utf8'), content: f.content } });
        const id = rows && rows[0] ? rows[0].id : '';
        if (id) saved.push({ path: f.path, id });
      } catch (e) { /* the file is still in the message */ }
    }
    if (saved.length) {
      const lines = [];
      for (const s2 of saved) {
        const all = await versionsOf(s2.path);
        lines.push('الملف: ' + s2.path);
        for (const v of all) {
          const tag = v.name === s2.path ? ' (النسخة المعدّلة، شغّالة دلوقتي)' : ' (نسخة سابقة محفوظة)';
          lines.push('  - ' + v.name + tag + ' — /api/library/' + v.id);
        }
      }
      savedNote = '\n\nالملف في المكتبة ونسخه (الأصل محفوظ ومش بيضيع):\n' + lines.join('\n');
    }
  }

  const fileBlocks = finalFiles.slice(0, 2).map(f =>
    '\n\nالملف النهائي: ' + f.path + (f.created ? ' (جديد)' : '') + '\n```' + (/\.json$/i.test(f.path) ? 'json' : 'js') + '\n' +
    clampText(f.content, CODE_FINAL_SHOW) + '\n```').join('');

  await pushMessage(MANAGER_ID, MANAGER_NAME,
    'النتيجة: ' + verdictLine + '\n' + notes + failureNote +
    '\n\nالملفات اللي اتغيرت: ' + (stat.length ? stat.map(s => s.path + ' (+' + s.plus + '/-' + s.minus + ')').join('، ') : 'مفيش') +
    '\nالفحص: ' + (checksPassed(checks) ? 'سليم' : 'فيه مشكلة') +
    (fixDiff ? '\n\nتصحيحاتي:\n```diff\n' + clampText(fixDiff, 4000) + '\n```' : '') +
    '\n\nالفرق الكامل:\n```diff\n' + clampText(finalDiff || '(مفيش فروق)', CODE_DIFF_SHOW) + '\n```' +
    fileBlocks +
    (fromLibrary ? '\n\nده الملف المعدّل النهائي.' + savedNote : '\n\nالتغييرات دي على نسخة شغل في المكتب، مش على المستودع.') +
    '\n\n' + tokenLine(),
    { role: 'review', kind: 'review', code: true, final: true, verdict, notes, check: checks, stat,
      diff: finalDiff, fixDiff, files: finalFiles, repo: cfg.repo, branch: cfg.branch,
      model: review ? review.model : null, provider: review ? review.provider : null });
  await setStatus(MANAGER_ID, { status: 'online', typing: false });
  if (review && review.model) await bumpCount(MANAGER_ID, review.model);
  return { verdict, stat, files: finalFiles };
}
