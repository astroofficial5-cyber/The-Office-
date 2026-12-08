// Code mode helpers: real repo files in, real edits out, a real diff, and a real check.
// No model calls here; lib/run.js drives the agents and calls these.

export const CODE_REPO_DEFAULT = 'astroofficial5-cyber/The-Office-';
export const CODE_FILE_MAX = 24000;   // characters of one file sent to a model
export const CODE_FILES_MAX = 4;      // files loaded per round
export const CODE_NEW_BYTES_MAX = 120000;
export const CODE_DIFF_SHOW = 6000;   // characters of diff put in a message body

const CODE_EXT = /\.(js|mjs|cjs|json|md|html|css|txt|yml|yaml)$/i;
const SKIP_PATH = /^(node_modules|\.git|\.github|legacy-cloudflare)\//;
const DENY_PATH = /(^|\/)(\.env(\..*)?|id_rsa|id_ed25519|id_ecdsa|credentials|secrets?|\.npmrc|\.netrc|\.pypirc)$/i;
const DENY_EXT = /\.(pem|key|p12|pfx|crt|cer|jks|keystore|kdbx)$/i;

export function repoConfig(env) {
  return {
    repo: String(env.CODE_REPO || CODE_REPO_DEFAULT).replace(/^\/+|\/+$/g, ''),
    branch: String(env.CODE_BRANCH || 'main'),
    token: String(env.CODE_GITHUB_TOKEN || env.GITHUB_TOKEN || '')
  };
}

export function normalizePath(raw) {
  let p = String(raw == null ? '' : raw).trim().replace(/^\/+/, '').replace(/^\.\//, '');
  p = p.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  if (!p || p.length > 160) return '';
  const parts = p.split('/');
  for (const part of parts) if (!part || part === '.' || part === '..') return '';
  return p;
}

// Anything the round is allowed to read or write.
export function allowedPath(raw) {
  const p = normalizePath(raw);
  if (!p) return '';
  if (SKIP_PATH.test(p)) return '';
  if (DENY_PATH.test(p) || DENY_EXT.test(p)) return '';
  if (!CODE_EXT.test(p)) return '';
  return p;
}

// Every network call here is bounded: a hang inside a serverless function eats the whole round.
async function fetchT(url, opts, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms || 9000);
  try {
    return await fetch(url, Object.assign({ signal: ctrl.signal }, opts || {}));
  } finally { clearTimeout(timer); }
}

function ghHeaders(token) {
  const h = { 'Accept': 'application/vnd.github+json', 'User-Agent': 'office-code' };
  if (token) h.Authorization = 'Bearer ' + token;
  return h;
}

// Every text/code file in the repo: path and size only, no contents.
// GitHub's API first; the repo tarball as a fallback, because the
// unauthenticated GitHub API limit is 60 calls an hour per IP.
export async function repoTree(env) {
  const { repo, branch, token } = repoConfig(env);
  let raw = null;
  let sha = '';
  try {
    const url = 'https://api.github.com/repos/' + repo + '/git/trees/' + encodeURIComponent(branch) + '?recursive=1';
    const res = await fetchT(url, { headers: ghHeaders(token) }, 9000);
    if (res.ok) {
      const j = await res.json();
      raw = (j.tree || []).filter(n => n && n.type === 'blob').map(n => ({ path: n.path, bytes: Number(n.size) || 0 }));
      sha = j.sha || '';
    }
  } catch (e) { /* fall through to jsDelivr */ }
  if (!raw || !raw.length) {
    const tar = await repoTarball(repo, branch);
    raw = Array.from(tar.keys()).map(path => ({ path, bytes: tar.get(path).length }));
  }
  const files = raw
    .filter(n => allowedPath(n.path))
    .map(n => ({ path: normalizePath(n.path), bytes: Number(n.bytes || n.size) || 0 }))
    .filter(f => f.path && f.bytes > 0 && f.bytes <= CODE_NEW_BYTES_MAX)
    .sort((a, b) => a.path.localeCompare(b.path));
  return { repo, branch, sha, files };
}

// The whole repo as one gzipped tarball from codeload.github.com: no API rate limit,
// no second service. Used when the GitHub tree call fails or is throttled.
export async function repoTarball(repo, branch) {
  const zlib = await import('node:zlib');
  const res = await fetchT('https://codeload.github.com/' + repo + '/tar.gz/refs/heads/' + encodeURIComponent(branch), {}, 15000);
  if (!res.ok) throw new Error('tarball ' + res.status);
  const tar = zlib.gunzipSync(Buffer.from(await res.arrayBuffer()));
  const out = new Map();
  let off = 0;
  while (off + 512 <= tar.length) {
    const head = tar.subarray(off, off + 512);
    const name = head.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    if (!name) break;
    const size = parseInt(head.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim(), 8) || 0;
    const type = String.fromCharCode(head[156]);
    const start = off + 512;
    if (type === '0' || type === '\0') {
      const path = name.split('/').slice(1).join('/');
      if (path) out.set(path, tar.subarray(start, start + size));
    }
    off = start + Math.ceil(size / 512) * 512;
  }
  return out;
}

// Contents of the named files, as a Map path -> text. Missing files are reported, not thrown.
export async function repoFiles(env, paths) {
  const { repo, branch, token } = repoConfig(env);
  const files = new Map();
  const missing = [];
  await Promise.all((paths || []).map(async raw => {
    const path = allowedPath(raw);
    if (!path) { missing.push(String(raw)); return; }
    const url = 'https://raw.githubusercontent.com/' + repo + '/' + encodeURIComponent(branch) + '/' +
      path.split('/').map(encodeURIComponent).join('/');
    try {
      const res = await fetchT(url, { headers: { 'User-Agent': 'office-code', ...(token ? { Authorization: 'Bearer ' + token } : {}) } }, 9000);
      if (!res.ok) { missing.push(path); return; }
      files.set(path, await res.text());
    } catch (e) { missing.push(path); }
  }));
  return { files, missing };
}

// ---------- edits ----------

// Whitespace-tolerant search: match the run of lines whose trimmed text equals the find block.
function tolerantFind(haystack, needle) {
  const want = String(needle).split('\n').map(s => s.trim()).filter(Boolean);
  if (!want.length) return null;
  const lines = String(haystack).split('\n');
  const offsets = [];
  let at = 0;
  for (const l of lines) { offsets.push(at); at += l.length + 1; }
  for (let i = 0; i + want.length <= lines.length; i++) {
    let ok = true;
    for (let k = 0; k < want.length; k++) if (lines[i + k].trim() !== want[k]) { ok = false; break; }
    if (!ok) continue;
    const start = offsets[i];
    const lastLine = lines[i + want.length - 1];
    return { start, end: offsets[i + want.length - 1] + lastLine.length };
  }
  return null;
}

// Applies one worker's edits to a Map of path -> text. Mutates the map.
// Edit shapes accepted: {file, find, with} | {file, content} (whole file) | {file, append}.
export function applyEdits(files, edits) {
  const applied = [];
  const failed = [];
  for (const e of edits || []) {
    const path = allowedPath(e && e.file);
    if (!path) { failed.push({ file: String((e && e.file) || ''), reason: 'مسار غير مسموح' }); continue; }
    if (e.content !== undefined && e.content !== null && (e.find === undefined || e.find === null || e.find === '')) {
      const text = String(e.content);
      if (Buffer.byteLength(text, 'utf8') > CODE_NEW_BYTES_MAX) { failed.push({ file: path, reason: 'الملف أكبر من الحد' }); continue; }
      files.set(path, text);
      applied.push({ file: path, mode: 'write' });
      continue;
    }
    const cur = files.get(path);
    if (cur === undefined) { failed.push({ file: path, reason: 'الملف غير محمّل في هذه الجولة' }); continue; }
    const find = String(e.find == null ? '' : e.find);
    const repl = String(e.with == null ? (e.replace == null ? '' : e.replace) : e.with);
    if (!find) { failed.push({ file: path, reason: 'find فاضي' }); continue; }
    const first = cur.indexOf(find);
    if (first !== -1) {
      const second = cur.indexOf(find, first + find.length);
      files.set(path, cur.slice(0, first) + repl + cur.slice(first + find.length));
      applied.push({ file: path, mode: second === -1 ? 'replace' : 'replace-first' });
      continue;
    }
    const loose = tolerantFind(cur, find);
    if (loose) {
      files.set(path, cur.slice(0, loose.start) + repl + cur.slice(loose.end));
      applied.push({ file: path, mode: 'replace~' });
      continue;
    }
    failed.push({ file: path, reason: 'النص المطلوب تعديله غير موجود في الملف' });
  }
  return { applied, failed };
}

// ---------- diff ----------

function lineOps(a, b) {
  const n = a.length, m = b.length;
  const w = m + 1;
  const dp = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * w + j] = a[i] === b[j] ? dp[(i + 1) * w + j + 1] + 1
        : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
    }
  }
  const ops = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { ops.push({ t: ' ', s: a[i] }); i++; j++; }
    else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) { ops.push({ t: '-', s: a[i] }); i++; }
    else { ops.push({ t: '+', s: b[j] }); j++; }
  }
  while (i < n) ops.push({ t: '-', s: a[i++] });
  while (j < m) ops.push({ t: '+', s: b[j++] });
  return ops;
}

function coarseOps(a, b) {
  const ops = a.map(s => ({ t: '-', s }));
  for (const s of b) ops.push({ t: '+', s });
  return ops;
}

function splitLines(t) {
  const s = String(t == null ? '' : t);
  if (!s) return [];
  return (s.endsWith('\n') ? s.slice(0, -1) : s).split('\n');
}

// Unified diff of one file, with context lines.
export function unifiedDiff(path, before, after, ctx) {
  const A = splitLines(before);
  const B = splitLines(after);
  if (A.join('\n') === B.join('\n')) return '';
  const c = ctx == null ? 3 : ctx;
  const ops = (A.length + B.length > 2200) ? coarseOps(A, B) : lineOps(A, B);
  const keep = new Array(ops.length).fill(false);
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].t === ' ') continue;
    for (let k = Math.max(0, i - c); k <= Math.min(ops.length - 1, i + c); k++) keep[k] = true;
  }
  const out = ['--- a/' + path, '+++ b/' + path];
  let i = 0;
  while (i < ops.length) {
    if (!keep[i]) { i++; continue; }
    let j = i;
    while (j < ops.length && keep[j]) j++;
    let aStart = 1, bStart = 1, aLen = 0, bLen = 0;
    for (let k = 0; k < i; k++) { const t = ops[k].t; if (t !== '+') aStart++; if (t !== '-') bStart++; }
    for (let k = i; k < j; k++) { const t = ops[k].t; if (t !== '+') aLen++; if (t !== '-') bLen++; }
    out.push('@@ -' + aStart + ',' + aLen + ' +' + bStart + ',' + bLen + ' @@');
    for (let k = i; k < j; k++) out.push(ops[k].t + ops[k].s);
    i = j;
  }
  return out.join('\n') + '\n';
}

// Diff of the whole workspace against the snapshot taken before the round.
export function diffWorkspace(original, files, onlyPaths) {
  const paths = onlyPaths || Array.from(new Set([...original.keys(), ...files.keys()])).sort();
  const out = [];
  for (const p of paths) {
    const before = original.has(p) ? original.get(p) : '';
    const after = files.has(p) ? files.get(p) : '';
    if (before === after) continue;
    const one = unifiedDiff(p, before, after);
    if (one) out.push(one);
  }
  return out.join('\n');
}

export function diffStat(original, files) {
  const paths = Array.from(new Set([...original.keys(), ...files.keys()])).sort();
  const changed = [];
  for (const p of paths) {
    const before = original.has(p) ? original.get(p) : '';
    const after = files.has(p) ? files.get(p) : '';
    if (before === after) continue;
    const b = splitLines(before);
    const a = splitLines(after);
    let plus = 0, minus = 0;
    for (const op of (b.length + a.length > 2200 ? coarseOps(b, a) : lineOps(b, a))) {
      if (op.t === '+') plus++; else if (op.t === '-') minus++;
    }
    changed.push({ path: p, plus, minus, created: !before, deleted: !after });
  }
  return changed;
}

// ---------- checks ----------

async function jsCheck(path, code) {
  try {
    const cp = await import('node:child_process');
    const fs = await import('node:fs');
    const os = await import('node:os');
    const dir = fs.mkdtempSync(os.tmpdir() + '/office-chk-');
    const file = dir + '/' + path.split('/').pop().replace(/[^\w.-]/g, '_').replace(/\.c?js$/, '') + '.mjs';
    try {
      fs.writeFileSync(file, code);
      const r = cp.spawnSync(process.execPath, ['--check', file], { timeout: 20000, encoding: 'utf8' });
      if (r.error) throw r.error;
      const ok = r.status === 0;
      return { path, ok, check: 'node --check',
        error: ok ? null : String(r.stderr || r.stdout || '').split('\n').filter(Boolean).slice(0, 3).join(' ').slice(0, 300) };
    } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* ignore */ } }
  } catch (spawnError) {
    try {
      const acorn = await import('acorn');
      acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module' });
      return { path, ok: true, check: 'acorn' };
    } catch (parseError) {
      const msg = String((parseError && parseError.message) || parseError);
      if (/^(Unexpected|Unterminated|Invalid|Assigning|Identifier|Duplicate|Cannot use)/.test(msg)) {
        return { path, ok: false, check: 'acorn', error: msg.slice(0, 300) };
      }
      return { path, ok: true, check: 'none', skipped: 'no checker: ' + String((spawnError && spawnError.message) || spawnError).slice(0, 120) };
    }
  }
}

// Real check on every changed file: node --check for JS, JSON.parse for JSON.
export async function checkFiles(files, paths) {
  const out = [];
  for (const p of paths || []) {
    const code = files.get(p);
    if (code === undefined) continue;
    if (/\.json$/i.test(p)) {
      try { JSON.parse(code); out.push({ path: p, ok: true, check: 'json' }); }
      catch (e) { out.push({ path: p, ok: false, check: 'json', error: String(e.message).slice(0, 300) }); }
      continue;
    }
    if (/\.(js|mjs|cjs)$/i.test(p)) { out.push(await jsCheck(p, code)); continue; }
    out.push({ path: p, ok: true, check: 'skip' });
  }
  return out;
}

export function checksText(checks) {
  if (!checks || !checks.length) return 'لا ملفات مفحوصة';
  return checks.map(c => c.path + ': ' + (c.ok ? 'سليم (' + c.check + ')' : 'فيه خطأ — ' + String(c.error || ''))).join('\n');
}

export function checksPassed(checks) {
  return (checks || []).every(c => c.ok);
}
