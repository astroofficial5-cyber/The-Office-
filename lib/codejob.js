import { AGENTS, managerSystem, workerSystem, extractJson, sb, rpc } from './core.js';
import { rawModel } from './run.js';
import { listFiles, readFile, branchSha, createBranch, commitFiles, openPR, runForCommit, ghConfig } from './github.js';
import { parseBlocks, applyBlocks } from './patch.js';

export const ACTIVE = ['planning', 'patching', 'review', 'committing', 'ci', 'fixing'];
const MAX_FIX = 3;            // CI failures we try to repair before giving up
const WAIT_CI_MS = 8 * 60000; // no workflow run after this long: stop waiting
const FILE_SHOW = 40000;      // characters of one file shown to a model
const TOTAL_SHOW = 90000;

const engineer = () => AGENTS.find(a => a.id === 'alphacode');

async function save(job, patch) {
  Object.assign(job, patch);
  await sb('code_jobs?id=eq.' + job.id, { method: 'PATCH', body: { ...patch, updated_at: new Date().toISOString() } });
}
async function note(job, step, msg, extra) {
  const log = (job.log || []).concat([{ t: new Date().toISOString(), step, msg: String(msg).slice(0, 400), ...(extra || {}) }]).slice(-40);
  await save(job, { log });
}

// Runs ONE step of a job under a lock. Safe to call repeatedly; it returns quickly when waiting.
export async function stepJob(env, id) {
  const got = await rpc('try_lock', { lock_name: 'code-' + id, secs: 240 });
  if (got !== true) return { busy: true };
  try {
    const job = (await sb('code_jobs?id=eq.' + encodeURIComponent(id) + '&select=*'))[0];
    if (!job) return { error: 'المهمة مش موجودة' };
    if (!ACTIVE.includes(job.status)) return { job: brief(job) };
    let result = {};
    try {
      result = (await STEPS[job.status](env, job)) || {};
    } catch (e) {
      await note(job, job.status, 'خطأ: ' + String((e && e.message) || e));
      await save(job, { status: 'failed', last_error: String((e && e.message) || e).slice(0, 500) });
    }
    return { job: brief(job), ...result };
  } finally {
    await rpc('release_lock', { lock_name: 'code-' + id });
  }
}

export function brief(j) {
  return { id: j.id, title: j.title, status: j.status, pr_url: j.pr_url, branch: j.branch, attempts: j.attempts,
    last_error: j.last_error, updated_at: j.updated_at, files: j.files };
}

function fileBlock(path, text) {
  const body = text.length > FILE_SHOW ? text.slice(0, FILE_SHOW) + '\n[...الملف أطول من هذا، عدّل داخل الجزء الظاهر فقط]' : text;
  return '--- ' + path + ' ---\n' + body;
}

const FORMAT = `اكتب التعديلات بصيغة SEARCH/REPLACE فقط، كل تعديل بهذا الشكل بالظبط:
<<<<<<< SEARCH path/to/file
(نص قديم منسوخ حرفيًا من الملف، كافٍ ليكون فريدًا في الملف)
=======
(النص الجديد)
>>>>>>> REPLACE
القواعد: انسخ النص القديم حرفيًا بمسافاته. لا تعيد كتابة ملف كامل. لملف جديد اترك قسم SEARCH فاضيًا. لا تكتب شرحًا خارج هذه الكتل ولا تستخدم code fences.`;

async function readMany(paths, ref) {
  const out = [];
  let total = 0;
  for (const p of paths) {
    const t = await readFile(p, ref);
    if (t == null) continue;
    if (total + Math.min(t.length, FILE_SHOW) > TOTAL_SHOW) break;
    total += Math.min(t.length, FILE_SHOW);
    out.push({ path: p, text: t });
  }
  return out;
}

async function applyFrom(blocks, ref) {
  const cache = new Map();
  const getFile = async p => { if (!cache.has(p)) cache.set(p, await readFile(p, ref)); return cache.get(p); };
  return applyBlocks(blocks, getFile);
}

const STEPS = {
  async planning(env, job) {
    const c = ghConfig();
    const files = await listFiles(c.base);
    const list = files.slice(0, 1800).map(f => f.path + ' ' + f.size).join('\n');
    const prompt = `طلب Hassan لتعديل الكود في ${c.owner}/${c.name}:\n"""${job.request}"""\n\nالملفات المتاحة (المسار والحجم بالبايت):\n${list}\n\nاختر أقل عدد من الملفات تحتاجه (حتى 6) واكتب خطة قصيرة.\nأخرج JSON فقط: {"title":"عنوان قصير بالإنجليزية","plan":"خطة من 3-6 أسطر","files":["path1","path2"]}\nالمسارات لازم تكون من القايمة بالظبط.`;
    const r = await rawModel(env, 'manager', null, managerSystem(), prompt, 1500);
    if (!r.ok) throw new Error('المدير ما ردش: ' + r.error);
    const j = extractJson(r.text) || {};
    const valid = new Set(files.map(f => f.path));
    const picked = (Array.isArray(j.files) ? j.files : []).map(String).filter(p => valid.has(p)).slice(0, 6);
    if (!picked.length) throw new Error('المدير ما اختارش ملفات صالحة من الريبو');
    await save(job, { title: String(j.title || job.title).slice(0, 80), plan: String(j.plan || '').slice(0, 2000), files: picked, status: 'patching' });
    await note(job, 'planning', 'الملفات: ' + picked.join(', '));
  },

  async patching(env, job) {
    const c = ghConfig();
    const files = await readMany(job.files || [], c.base);
    if (!files.length) throw new Error('مقدرتش أقرا الملفات المختارة');
    const prompt = `المطلوب من Hassan:\n"""${job.request}"""\n\nالخطة:\n${job.plan || ''}\n\nالملفات الحالية:\n${files.map(f => fileBlock(f.path, f.text)).join('\n\n')}\n\n${FORMAT}`;
    let r = await rawModel(env, 'worker', engineer(), workerSystem(engineer()), prompt, 4000);
    if (!r.ok) throw new Error('الوكيل ما ردش: ' + r.error);
    let parsed = parseBlocks(r.text);
    let applied = parsed.error ? { files: new Map(), errors: [parsed.error] } : await applyFrom(parsed.blocks, c.base);
    if (!parsed.blocks.length && !parsed.error) applied.errors.push('مفيش أي كتلة SEARCH/REPLACE في الرد');
    if (applied.errors.length) {
      const retry = prompt + '\n\nمحاولتك السابقة فشلت:\n' + applied.errors.join('\n') + '\n\nأعد كتابة التعديلات كلها صح بنفس الصيغة.';
      r = await rawModel(env, 'worker', engineer(), workerSystem(engineer()), retry, 4000);
      if (!r.ok) throw new Error('الوكيل ما ردش: ' + r.error);
      parsed = parseBlocks(r.text);
      applied = parsed.error ? { files: new Map(), errors: [parsed.error] } : await applyFrom(parsed.blocks, c.base);
      if (!parsed.blocks.length && !parsed.error) applied.errors.push('مفيش أي كتلة SEARCH/REPLACE في الرد');
      if (applied.errors.length) throw new Error('التعديلات ما اتطبقتش: ' + applied.errors.slice(0, 3).join(' | '));
    }
    await save(job, { blocks: r.text.slice(0, 200000), status: 'review' });
    await note(job, 'patching', 'تعديلات على: ' + [...applied.files.keys()].join(', '));
  },

  async review(env, job) {
    const prompt = `راجع هذا التعديل المقترح.\nالطلب: """${job.request}"""\nالخطة: ${job.plan || ''}\n\nالتعديلات:\n${String(job.blocks || '').slice(0, 20000)}\n\nهل يحقق الطلب بدون كسر واضح؟ أخرج JSON فقط: {"approve":true|false,"notes":"سطرين كحد أقصى"}`;
    const r = await rawModel(env, 'manager', null, managerSystem(), prompt, 600);
    const j = r.ok ? (extractJson(r.text) || { approve: true }) : { approve: true, notes: 'المراجعة تخطّت لعدم رد المدير' };
    const rejectedBefore = (job.log || []).some(l => l.step === 'review' && l.rejected);
    if (j.approve === false && !rejectedBefore) {
      await note(job, 'review', 'المدير رفض: ' + (j.notes || ''), { rejected: true });
      await save(job, { plan: (job.plan || '') + '\nملاحظات المراجعة: ' + String(j.notes || '').slice(0, 400), status: 'patching' });
      return;
    }
    await note(job, 'review', 'اتقبل' + (j.notes ? ': ' + j.notes : ''));
    await save(job, { status: 'committing' });
  },

  async committing(env, job) {
    const c = ghConfig();
    const parsed = parseBlocks(job.blocks);
    const applied = await applyFrom(parsed.blocks, c.base);
    if (applied.errors.length) throw new Error('التعديلات ما اتطبقتش على الفرع الرئيسي: ' + applied.errors.slice(0, 2).join(' | '));
    const slug = String(job.title).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30);
    const branch = 'office/' + job.id.slice(0, 8) + (slug ? '-' + slug : '');
    await createBranch(branch, await branchSha(c.base));
    await commitFiles(branch, [...applied.files].map(([path, content]) => ({ path, content })), job.title + '\n\nOffice job ' + job.id);
    const pr = await openPR(branch, job.title, 'طلب Hassan:\n\n' + job.request + '\n\nالخطة:\n' + (job.plan || '') + '\n\n(اتعمل من مكتب الوكلاء، راجعه قبل الدمج.)');
    await save(job, { branch, pr_number: pr.number, pr_url: pr.url, status: 'ci' });
    await note(job, 'commit', 'PR #' + pr.number);
    await note(job, 'committed', branch);
  },

  async ci(env, job) {
    const sha = await branchSha(job.branch);
    const run = await runForCommit(job.branch, sha);
    if (run.state === 'running') return { waiting: true };
    if (run.state === 'none') {
      const last = [...(job.log || [])].reverse().find(l => l.step === 'committed' || l.step === 'fix-commit');
      if (last && Date.now() - new Date(last.t).getTime() > WAIT_CI_MS) {
        await note(job, 'ci', 'ما ظهرش أي Workflow على الفرع، التعديل جاهز للمراجعة بدون اختبار آلي');
        await save(job, { status: 'done' });
      }
      return { waiting: true };
    }
    if (run.state === 'success') {
      await note(job, 'ci', 'البناء والاختبارات عدّت ✅');
      await save(job, { status: 'done', last_error: null });
      return;
    }
    const attempts = (job.attempts || 0) + 1;
    if (attempts > MAX_FIX) {
      await note(job, 'ci', 'البناء فشل بعد ' + MAX_FIX + ' محاولات إصلاح');
      await save(job, { status: 'failed', attempts, last_error: String(run.logs || '').slice(-800) });
      return;
    }
    await note(job, 'ci', 'البناء فشل، محاولة إصلاح ' + attempts);
    await save(job, { attempts, last_error: String(run.logs || '').slice(-6000), status: 'fixing' });
  },

  async fixing(env, job) {
    const files = await readMany(job.files || [], job.branch);
    const prompt = `بناء الاختبارات فشل على الفرع. سجل الخطأ:\n${job.last_error || ''}\n\nالطلب الأصلي: """${job.request}"""\n\nالملفات الحالية على الفرع:\n${files.map(f => fileBlock(f.path, f.text)).join('\n\n')}\n\nأصلح الخطأ بأقل تعديل. ${FORMAT}`;
    const r = await rawModel(env, 'worker', engineer(), workerSystem(engineer()), prompt, 4000);
    if (!r.ok) throw new Error('الوكيل ما ردش: ' + r.error);
    const parsed = parseBlocks(r.text);
    if (parsed.error || !parsed.blocks.length) throw new Error('الإصلاح مش بصيغة صح: ' + (parsed.error || 'مفيش كتل'));
    const applied = await applyFrom(parsed.blocks, job.branch);
    if (applied.errors.length) throw new Error('الإصلاح ما اتطبقش: ' + applied.errors.slice(0, 2).join(' | '));
    await commitFiles(job.branch, [...applied.files].map(([path, content]) => ({ path, content })), 'Fix CI failure (attempt ' + job.attempts + ')');
    await note(job, 'fix-commit', 'اتعمل commit إصلاح ' + job.attempts);
    await save(job, { status: 'ci' });
  }
};
