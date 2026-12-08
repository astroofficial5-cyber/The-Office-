// Minimal GitHub client for the target repo. Needs GITHUB_TOKEN (fine-grained, this repo only)
// and TARGET_REPO ("owner/name"). Optional TARGET_BRANCH (default main).
const API = 'https://api.github.com';

export function ghConfig() {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.TARGET_REPO || '';
  if (!token || !repo.includes('/')) throw new Error('GITHUB_TOKEN أو TARGET_REPO غير مضبوط');
  const [owner, name] = repo.split('/');
  return { token, owner, name, base: process.env.TARGET_BRANCH || 'main' };
}
export function ghConfigured() {
  return !!process.env.GITHUB_TOKEN && (process.env.TARGET_REPO || '').includes('/');
}

async function gh(path, { method = 'GET', body, accept } = {}) {
  const c = ghConfig();
  const res = await fetch(API + '/repos/' + c.owner + '/' + c.name + path, {
    method,
    headers: {
      Authorization: 'Bearer ' + c.token,
      Accept: accept || 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'office-app',
      ...(body ? { 'Content-Type': 'application/json' } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  });
  if (!res.ok) {
    const t = (await res.text().catch(() => '')).slice(0, 300);
    throw new Error('GitHub ' + res.status + ' ' + method + ' ' + path.slice(0, 60) + ': ' + t);
  }
  const ct = res.headers.get('content-type') || '';
  if (accept && accept.includes('raw')) return res.text();
  if (ct.includes('json')) return res.json();
  return res.text();
}

const SKIP_DIRS = /^(corpus|log|logs|assets|target|node_modules|\.git|dist|build|vendor|docs\/brand)\//;
const TEXT_EXT = /\.(rs|toml|md|txt|json|js|mjs|ts|tsx|jsx|py|sh|yml|yaml|html|css|sql|c|h|cpp|go|java|kt|swift|lock)$/i;

// Text/code files that are small enough to be worth showing a model.
export async function listFiles(ref) {
  const c = ghConfig();
  const tree = await gh('/git/trees/' + encodeURIComponent(ref || c.base) + '?recursive=1');
  return (tree.tree || []).filter(t => t.type === 'blob' && TEXT_EXT.test(t.path) && !SKIP_DIRS.test(t.path) && (t.size || 0) <= 400000)
    .map(t => ({ path: t.path, size: t.size || 0 }));
}

function encPath(p) { return p.split('/').map(encodeURIComponent).join('/'); }

// Returns file text, or null when the file does not exist on that ref.
export async function readFile(path, ref) {
  try {
    return await gh('/contents/' + encPath(path) + '?ref=' + encodeURIComponent(ref || ghConfig().base), { accept: 'application/vnd.github.raw+json' });
  } catch (e) {
    if (/GitHub 404/.test(e.message)) return null;
    throw e;
  }
}

export async function branchSha(branch) {
  const r = await gh('/git/ref/heads/' + encodeURIComponent(branch).replace(/%2F/g, '/'));
  return r.object.sha;
}

export async function createBranch(name, fromSha) {
  await gh('/git/refs', { method: 'POST', body: { ref: 'refs/heads/' + name, sha: fromSha } });
}

// Commits whole-file contents to a branch; returns the new head sha.
export async function commitFiles(branch, files, message) {
  const head = await branchSha(branch);
  const commit = await gh('/git/commits/' + head);
  const tree = await gh('/git/trees', { method: 'POST', body: {
    base_tree: commit.tree.sha,
    tree: files.map(f => ({ path: f.path, mode: '100644', type: 'blob', content: f.content }))
  } });
  const nc = await gh('/git/commits', { method: 'POST', body: { message, tree: tree.sha, parents: [head] } });
  await gh('/git/refs/heads/' + encodeURIComponent(branch).replace(/%2F/g, '/'), { method: 'PATCH', body: { sha: nc.sha } });
  return nc.sha;
}

export async function openPR(head, title, body) {
  const c = ghConfig();
  const pr = await gh('/pulls', { method: 'POST', body: { title, head, base: c.base, body } });
  return { number: pr.number, url: pr.html_url };
}

// Latest workflow run for this exact commit, with its failed-job log tail when it failed.
export async function runForCommit(branch, sha) {
  const r = await gh('/actions/runs?branch=' + encodeURIComponent(branch) + '&per_page=10');
  const run = (r.workflow_runs || []).find(x => x.head_sha === sha);
  if (!run) return { state: 'none' };
  if (run.status !== 'completed') return { state: 'running', url: run.html_url };
  if (run.conclusion === 'success') return { state: 'success', url: run.html_url };
  const jobs = await gh('/actions/runs/' + run.id + '/jobs');
  let logs = '';
  for (const j of (jobs.jobs || []).filter(x => x.conclusion === 'failure').slice(0, 2)) {
    try { logs += '\n== ' + j.name + ' ==\n' + (await gh('/actions/jobs/' + j.id + '/logs')); } catch (e) { logs += '\n[logs unavailable: ' + e.message.slice(0, 80) + ']'; }
  }
  const clean = logs.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /gm, '').replace(/\x1b\[[0-9;]*m/g, '');
  return { state: 'failure', url: run.html_url, logs: clean.slice(-6000) };
}
