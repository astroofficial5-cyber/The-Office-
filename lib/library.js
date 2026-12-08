import { sb } from './core.js';

export const LIB_MAX_BYTES = 200 * 1024;
export const LIB_MAX_FILES = 100;
export const LIB_CONTEXT_CHARS = 24000;

// Names of secret-looking files are refused, same rule as the original.
const DENY_NAME = /^(\.env(\..*)?|\.git|\.ssh|\.gnupg|id_rsa|id_ed25519|id_ecdsa|credentials(\..*)?|secrets?(\..*)?|\.npmrc|\.netrc|\.pypirc)$/i;
const DENY_EXT = /\.(pem|key|p12|pfx|crt|cer|jks|keystore|kdbx|env)$/i;

export function checkName(raw) {
  const name = String(raw || '').normalize('NFC').trim();
  if (!name || name.length > 120) return { error: 'اسم الملف غير صالح أو طويل' };
  if (/[\u0000-\u001f\u007f\/\\]/.test(name)) return { error: 'اسم الملف لا يقبل / أو \\ أو رموز تحكم' };
  if (name === '.' || name === '..') return { error: 'اسم غير صالح' };
  if (DENY_NAME.test(name) || DENY_EXT.test(name)) return { error: 'ملف حساس، مرفوض' };
  return { name };
}

// Text that the manager and workers see: every library file, up to LIB_CONTEXT_CHARS in total.
export async function libraryContext(maxChars) {
  const rows = await sb('library_files?order=created_at.asc&select=name,content');
  if (!rows.length) return { text: '', names: [] };
  let budget = maxChars || LIB_CONTEXT_CHARS;
  const parts = [];
  for (const r of rows) {
    if (budget <= 0) break;
    const body = String(r.content).slice(0, budget);
    parts.push('--- ملف: ' + r.name + ' ---\n' + body + (body.length < r.content.length ? '\n[...تم اقتطاع الملف]' : ''));
    budget -= body.length;
  }
  return { text: 'ملفات المكتبة المرجعية (من Hassan):\n' + parts.join('\n\n'), names: rows.map(r => r.name) };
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
