import { libraryContext, libraryFiles, libraryPieces, DIGEST_MAX_CHUNKS } from './library.js';
import { AGENTS, MANAGER_ID, MANAGER_NAME, MANAGER_PROMPT, WORKER_PROMPT, managerSystem, workerSystem, workerLane, freeProvider,
  opusProvider, agentProvider, modelFor, cleanOutput, cleanReview, extractJson, rosterText, looksLikeToolCall,
  callModel, sb, rpc, pushMessage, setStatus, bumpCount } from './core.js';

const LOCK = 'office-run';
const LOCK_SECS = 280;      // lock expires on its own if the function dies
const STOP_AFTER_MS = 200000; // do not start a new queued message after this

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
      const to = row.to_id;
      if (to && to !== MANAGER_ID && AGENTS.some(a => a.id === to)) await direct(env, to, row.content);
      else await orchestrate(env, row.content);
      await sb('messages?id=eq.' + row.id, { method: 'PATCH', body: { extra: Object.assign({}, row.extra || {}, { handled: true }) } });
      handled++;
    }
  } finally {
    await rpc('release_lock', { lock_name: LOCK });
  }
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

async function managerCall(env, system, prompt, maxTokens) {
  const opus = opusProvider(env);
  if (opus && await opusBudgetLeft(env)) {
    const model = await chosenOpusModel(opus);
    const r = await callModel(opus, model, system, prompt, maxTokens || 700, 60000);
    if (r.ok && cleanOutput(r.text)) return { ok: true, text: r.text, provider: 'opus', model };
  }
  const lane = workerLane(env);
  if (!lane.length) return { ok: false, status: 0, error: 'no provider configured' };
  let last = { ok: false, status: 0, error: 'no provider configured' };
  for (const p of lane) {
    const model = modelFor(env, { id: MANAGER_ID }, p);
    const r = await callModel(p, model, system, prompt, maxTokens || 700, 90000);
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
