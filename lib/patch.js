// SEARCH/REPLACE blocks, the format the workers use to propose code changes:
//
// <<<<<<< SEARCH path/to/file.rs
// exact old text (empty to create a new file)
// =======
// new text
// >>>>>>> REPLACE

export function parseBlocks(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const m = /^<{5,9}\s*SEARCH\s+(\S.*?)\s*$/.exec(lines[i]);
    if (!m) { i++; continue; }
    const path = m[1].replace(/^`|`$/g, '');
    const search = [], replace = [];
    i++;
    while (i < lines.length && !/^={5,9}\s*$/.test(lines[i])) search.push(lines[i++]);
    i++;
    while (i < lines.length && !/^>{5,9}\s*REPLACE\s*$/.test(lines[i])) replace.push(lines[i++]);
    if (i >= lines.length) return { blocks, error: 'block for ' + path + ' is not closed with >>>>>>> REPLACE' };
    i++;
    blocks.push({ path, search: search.join('\n'), replace: replace.join('\n') });
  }
  return { blocks };
}

const norm = s => s.split('\n').map(l => l.replace(/[ \t]+$/, '')).join('\n');

function findOnce(content, search) {
  let idx = content.indexOf(search);
  if (idx !== -1) return { idx, len: search.length, count: content.split(search).length - 1 };
  // Fall back to trailing-whitespace-insensitive matching, line by line.
  const cl = content.split('\n'), sl = norm(search).split('\n');
  const hits = [];
  for (let s = 0; s + sl.length <= cl.length; s++) {
    let ok = true;
    for (let k = 0; k < sl.length; k++) if (cl[s + k].replace(/[ \t]+$/, '') !== sl[k]) { ok = false; break; }
    if (ok) hits.push(s);
  }
  if (!hits.length) return { count: 0 };
  const start = cl.slice(0, hits[0]).join('\n').length + (hits[0] ? 1 : 0);
  const len = cl.slice(hits[0], hits[0] + sl.length).join('\n').length;
  return { idx: start, len, count: hits.length };
}

// getFile(path) -> text or null. Returns { files: Map(path -> new text), errors: [string] }.
export async function applyBlocks(blocks, getFile) {
  const files = new Map();
  const errors = [];
  for (const b of blocks) {
    if (/\.\.|^\//.test(b.path)) { errors.push(b.path + ': مسار غير مسموح'); continue; }
    let cur = files.has(b.path) ? files.get(b.path) : await getFile(b.path);
    if (b.search.trim() === '') {
      if (cur != null && cur.trim() !== '' && !files.has(b.path)) { errors.push(b.path + ': الملف موجود، استخدم SEARCH بنص موجود فيه'); continue; }
      files.set(b.path, (cur || '') + b.replace);
      continue;
    }
    if (cur == null) { errors.push(b.path + ': الملف مش موجود'); continue; }
    const f = findOnce(cur, b.search);
    if (f.count === 0) { errors.push(b.path + ': نص SEARCH مش موجود حرفيًا في الملف'); continue; }
    if (f.count > 1) { errors.push(b.path + ': نص SEARCH متكرر ' + f.count + ' مرات، زوّد سطور حواليه'); continue; }
    files.set(b.path, cur.slice(0, f.idx) + b.replace + cur.slice(f.idx + f.len));
  }
  return { files, errors };
}
