import { sb } from './core.js';

export const LIB_MAX_BYTES = 4 * 1024 * 1024; // Vercel request body limit is about 4.5 MB
export const LIB_MAX_FILES = 100;
export const LIB_CONTEXT_CHARS = 24000; // max characters of library text sent to one model call
export const LIB_TREE_MAX = 300;
export const DIGEST_CHUNK = 20000; // characters per piece of a big file
export const DIGEST_MAX_CHUNKS = 5; // pieces read per request, to stay inside the function time limit

// Names of secret-looking files are refused, same rule as the original.
const DENY_NAME = /^(\.env(\..*)?|\.git|\.ssh|\.gnupg|id_rsa|id_ed25519|id_ecdsa|credentials(\..*)?|secrets?(\..*)?|\.npmrc|\.netrc|\.pypirc)$/i;
const DENY_EXT = /\.(pem|key|p12|pfx|crt|cer|jks|keystore|kdbx|env)$/i;

export function checkName(raw) {
  const name = String(raw || '').normalize('NFC').trim();
  if (!name || name.length > 120) return { error: 'اسم الملف غير صالح أو طويل' };
  if (/[\u0000-\u001f\u007f\\]/.test(name)) return { error: 'اسم الملف فيه رموز تحكم أو backslash' };
  if (name.startsWith('/')) return { error: 'المسار لازم يكون نسبي' };
  const parts = name.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..') return { error: 'مسار غير صالح' };
    if (DENY_NAME.test(part) || DENY_EXT.test(part)) return { error: 'ملف حساس، مرفوض' };
  }
  return { name };
}

// A versioned name for the same file: calc.js -> "calc v2.js". Nothing is ever overwritten.
export function versionName(name, n) {
  const slash = name.lastIndexOf('/');
  const dot = name.lastIndexOf('.');
  const hasExt = dot > slash + 1;
  return hasExt ? name.slice(0, dot) + ' v' + n + name.slice(dot) : name + ' v' + n;
}

// "calc v2.js" and "calc.js" are the same file; this is the name they share.
export function baseName(name) {
  const slash = name.lastIndexOf('/');
  const dot = name.lastIndexOf('.');
  const hasExt = dot > slash + 1;
  const stem = hasExt ? name.slice(0, dot) : name;
  const ext = hasExt ? name.slice(dot) : '';
  return stem.replace(/ v\d+$/, '') + ext;
}

// Every stored row that is a version of this file, oldest first.
export async function versionsOf(name) {
  const base = baseName(name);
  const rows = await sb('library_files?order=created_at.asc&select=id,name,bytes,content');
  return (rows || []).filter(r => baseName(String(r.name)) === base);
}

// Next free version number, so a new version can never collide with an old one.
export async function nextVersion(name) {
  const rows = await versionsOf(name);
  let max = 0; // first snapshot becomes v1
  for (const r of rows) {
    const m = / v(\d+)(?=\.[^./]*$|$)/.exec(String(r.name));
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max + 1;
}

// Whole library, or just a tree when it is too big for one prompt.
export async function libraryContext(opts) {
  const budget = (opts && opts.budget) || LIB_CONTEXT_CHARS;
  const rows = await sb('library_files?order=created_at.asc&select=name,bytes,content');
  if (!rows.length) return { text: '', tree: '', names: [], fits: true };
  const total = rows.reduce((n, r) => n + r.content.length, 0);
  const tree = rows.slice(0, LIB_TREE_MAX).map(r => r.name + ' (' + r.bytes + ' بايت)').join('\n')
    + (rows.length > LIB_TREE_MAX ? '\n... و' + (rows.length - LIB_TREE_MAX) + ' ملف آخر' : '');
  const names = rows.map(r => r.name);
  if (total <= budget) return { text: formatFiles(rows, budget), tree, names, fits: true };
  return { text: '', tree, names, fits: false, rows };
}

// Every file split into pieces, in order. Used to read big libraries piece by piece.
export async function libraryPieces() {
  const rows = await sb('library_files?order=created_at.asc&select=name,content');
  const pieces = [];
  for (const r of rows) {
    const of = Math.ceil(r.content.length / DIGEST_CHUNK);
    for (let i = 0; i < of; i++) {
      pieces.push({ name: r.name, part: i + 1, of, text: r.content.slice(i * DIGEST_CHUNK, (i + 1) * DIGEST_CHUNK) });
    }
  }
  return pieces;
}

// Contents of the named files, up to the budget.
export async function libraryFiles(names, budget) {
  const want = (names || []).slice(0, 5);
  if (!want.length) return '';
  const rows = await sb('library_files?name=in.(' + want.map(n => '"' + n.replace(/"/g, '') + '"').join(',') + ')&select=name,content');
  return formatFiles(rows, budget || LIB_CONTEXT_CHARS);
}

function formatFiles(rows, budget) {
  let left = budget;
  const parts = [];
  for (const r of rows) {
    if (left <= 0) break;
    const body = String(r.content).slice(0, left);
    parts.push('--- ملف: ' + r.name + ' ---\n' + body + (body.length < r.content.length ? '\n[...تم اقتطاع الملف]' : ''));
    left -= body.length;
  }
  return parts.length ? 'ملفات المكتبة المرجعية (من Hassan):\n' + parts.join('\n\n') : '';
}

export async function readRawBody(req) {
  if (typeof req.body === 'string') return req.body;
  if (Buffer.isBuffer(req.body)) return req.body.toString('utf8');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > LIB_MAX_BYTES + 1024) throw new Error('الملف أكبر من 200 كيلوبايت');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}
