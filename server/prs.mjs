// Pull requests for the console's PR panel, read with the gh CLI (your gh login). Each PR is cached and
// refreshed only while a session that references it is on screen: every 60 s, every 20 s while checks run.
import { execFile } from 'node:child_process';

const FIELDS = 'number,title,state,isDraft,mergeable,mergeStateStatus,reviewDecision,headRefName,baseRefName,url,updatedAt,statusCheckRollup';
const prs = new Map();      // 'owner/repo#123' -> { data, err, at, busy }
const branches = new Map(); // 'owner/repo@branch' -> { refs, at, busy }
const remotes = new Map();  // cwd -> { repo, at, busy }
let notify = () => {};
export const onPrUpdate = fn => { notify = fn; };

const gh = (args, cb) => execFile('gh', args, { timeout: 20000, maxBuffer: 16 << 20 }, cb);

// owner/repo of the session's origin remote (resolves on a later call: git runs in the background)
export function repoOf(cwd) {
  if (!cwd) return null;
  let r = remotes.get(cwd);
  if (!r) { r = { repo: null, at: 0, busy: false }; remotes.set(cwd, r); }
  if (!r.busy && Date.now() - r.at > 600000) {
    r.busy = true;
    execFile('git', ['-C', cwd, 'remote', 'get-url', 'origin'], (err, out) => {
      r.busy = false; r.at = Date.now();
      const m = !err && out.trim().match(/github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?$/);
      const repo = m ? m[1] : null;
      if (repo !== r.repo) { r.repo = repo; notify(); }
    });
  }
  return r.repo;
}

// PRs whose head is this branch (newest first)
export function branchPrs(repo, branch) {
  if (!repo || !branch || /^(HEAD|main|master|—)$/.test(branch)) return [];
  const k = repo + '@' + branch;
  let b = branches.get(k);
  if (!b) { b = { refs: [], at: 0, busy: false }; branches.set(k, b); }
  if (!b.busy && Date.now() - b.at > 120000) {
    b.busy = true;
    gh(['pr', 'list', '-R', repo, '--head', branch, '--state', 'all', '--limit', '2', '--json', 'number'], (err, out) => {
      b.busy = false; b.at = Date.now();
      if (err) return;
      try { const refs = JSON.parse(out).map(p => repo + '#' + p.number); if (refs.join() !== b.refs.join()) { b.refs = refs; notify(); } } catch {}
    });
  }
  return b.refs;
}

export function prInfo(ref) {
  let c = prs.get(ref);
  if (!c) { c = { data: null, err: null, at: 0, busy: false }; prs.set(ref, c); }
  const running = c.data && c.data.state === 'OPEN' && c.data.checks.pending > 0;
  // GitHub computes mergeability lazily: the first answer is often UNKNOWN, so ask again soon
  const unknown = c.data && c.data.state === 'OPEN' && (c.data.mergeable === 'UNKNOWN' || c.data.mergeState === 'UNKNOWN');
  const ttl = !c.data ? 0 : c.data.state !== 'OPEN' ? 600000 : unknown ? 5000 : running ? 20000 : 60000;
  if (!c.busy && Date.now() - c.at > ttl) {
    c.busy = true;
    const [repo, n] = ref.split('#');
    gh(['pr', 'view', n, '-R', repo, '--json', FIELDS], (err, out) => {
      c.busy = false; c.at = Date.now();
      if (err) { c.err = String(err.message || err).split('\n').find(l => l.trim() && !/^Command failed/.test(l)) || 'gh failed'; notify(); return; }
      try {
        const next = shape(repo, JSON.parse(out));
        if (JSON.stringify(next) !== JSON.stringify(c.data)) { c.data = next; c.err = null; notify(); }
      } catch {}
    });
  }
  return c.data ? c.data : { ref, loading: !c.err, error: c.err };
}

function shape(repo, p) {
  const checks = { pass: 0, fail: 0, pending: 0, skipped: 0, runs: [] };
  for (const c of p.statusCheckRollup || []) {
    let st;
    if (c.__typename === 'StatusContext') st = c.state === 'SUCCESS' ? 'pass' : c.state === 'PENDING' || c.state === 'EXPECTED' ? 'pending' : 'fail';
    else if (c.status !== 'COMPLETED') st = 'pending';
    else st = c.conclusion === 'SUCCESS' || c.conclusion === 'NEUTRAL' ? 'pass' : c.conclusion === 'SKIPPED' ? 'skipped' : 'fail';
    checks[st]++;
    checks.runs.push({ name: c.name || c.context || '?', st });
  }
  return {
    ref: repo + '#' + p.number, repo, number: p.number, title: p.title, url: p.url, state: p.state, draft: p.isDraft,
    mergeable: p.mergeable, mergeState: p.mergeStateStatus, review: p.reviewDecision || '', head: p.headRefName,
    base: p.baseRefName, updatedAt: p.updatedAt, checks,
  };
}
