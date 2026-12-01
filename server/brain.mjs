// Fleet Mode's feed: the whole Fleet as one restless brain. What it is doing (agents running, their latest tool
// calls and words, runs per minute, arriving events) and how frustrated it is: every task waiting on a person
// adds pressure, more the longer it waits and the higher its priority. Read-only, through the configured Fleet
// board API; cached for 8 s, transcripts read incrementally.
import { credential, fleetConfig, trpc } from './fleet.mjs';

const FRESH_MS = 8000;
const STALE_MS = 10 * 60e3;   // up to this old, an ask is answered at once while a fresh read runs behind it
const TAIL_GRACE_MS = 1500;   // how long the answer waits for transcripts once the board is in
const PRIORITY_WEIGHT = { urgent: 3, high: 2, medium: 1.2, low: 0.8 };
// 0 = calm, 1 = catastrophic: 1 - e^(-pressure/K). K puts 5 medium tasks waiting a day near 0.35.
const K = 65;
let cache = null, inflight = null;
const tails = new Map(); // run id -> { seq, lines: [] }: each running agent's newest lines

const clip = (s, n) => { s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const last2 = p => { const seg = String(p).split('/').filter(Boolean); return seg.length > 2 ? seg.slice(-2).join('/') : String(p); };
function toolLine(b) {
  const i = b.input || {};
  const what = i.command || (i.file_path && last2(i.file_path)) || i.pattern || i.url || i.query || i.description || i.prompt || '';
  return clip(`${b.name} ${String(what).split('\n')[0]}`, 110);
}
function linesOf(msg) {
  const out = [];
  const blocks = Array.isArray(msg.content) ? msg.content : [];
  if (msg.type === 'AssistantMessage') for (const b of blocks) {
    if (b && b.name) out.push({ kind: 'tool', text: toolLine(b) });
    else if (b && typeof b.text === 'string' && b.text.trim()) out.push({ kind: 'say', text: clip(b.text, 140) });
  } else if (msg.type === 'UserMessage') for (const b of blocks) {
    const c = b && b.content;
    const t = typeof c === 'string' ? c : Array.isArray(c) ? c.map(x => x && x.text).filter(Boolean).join(' ') : '';
    if (t.trim()) out.push({ kind: 'out', text: clip(t, 110) });
  } else if (/Task(Started|Notification)/.test(msg.type) && (msg.description || msg.summary)) out.push({ kind: 'task', text: clip(msg.description || msg.summary, 110) });
  return out;
}

// what one running agent is doing: its transcript since we last looked (one read per run at a time)
async function readTail(c, r) {
  const t = tails.get(r.id) || { seq: -1, lines: [], busy: false };
  tails.set(r.id, t);
  if (t.busy) return;
  t.busy = true;
  try {
    const page = await trpc(c, 'fleet.runMessages', t.seq >= 0 ? { runId: r.id, afterSeq: t.seq } : { runId: r.id });
    for (const m of page.messages || []) { t.seq = Math.max(t.seq, m.seq); for (const l of linesOf(m.message || {})) t.lines.push(Object.assign(l, { at: Date.parse(m.at) })); }
    t.lines = t.lines.slice(-40);
  } catch {} finally { t.busy = false; }
}

async function load() {
  const c = await credential();
  // The board is the slow read (~4-5 s for ~500 tasks), so transcripts start as soon as the run list is in
  // (~0.6 s) rather than after it. Transcripts still out a moment after the board land in the next answer.
  const runsP = trpc(c, 'fleet.runs');
  const tailsP = runsP.then(rs => Promise.all(rs.filter(r => r.status === 'running').slice(0, 16).map(r => readTail(c, r)))).catch(() => {});
  const [status, runs, board, sources, events] = await Promise.all([
    trpc(c, 'fleet.status'), runsP, trpc(c, 'fleet.recentBoard', { mine: false }),
    trpc(c, 'fleet.sources').catch(() => []), trpc(c, 'fleet.events', {}).catch(() => null),
  ]);
  await Promise.race([tailsP, new Promise(r => setTimeout(r, TAIL_GRACE_MS))]);
  const now = Date.now();
  const running = runs.filter(r => r.status === 'running');
  for (const id of tails.keys()) if (!running.some(r => r.id === id)) tails.delete(id);
  const snippets = [];
  for (const r of running) for (const l of (tails.get(r.id) || { lines: [] }).lines) snippets.push({ run: r.id, agent: r.agent_type, kind: l.kind, text: l.text, at: l.at });
  snippets.sort((a, b) => b.at - a.at);

  const tasks = board.tasks || [];
  const waiting = tasks.filter(t => t.status === 'needs_human_input').map(t => {
    const hours = Math.max(0, (now - Date.parse(t.status_since)) / 36e5);
    const w = PRIORITY_WEIGHT[t.priority] || 1;
    return { id: t.id, title: clip(t.title, 90), priority: t.priority || null, hours: Math.round(hours * 10) / 10,
      on: t.assignee ? t.assignee.name.split(' ')[0] : 'mission control', pressure: Math.round(w * Math.log2(1 + hours) * 10) / 10 };
  }).sort((a, b) => b.pressure - a.pressure);
  const pressure = waiting.reduce((a, w) => a + w.pressure, 0);
  const people = {};
  for (const w of waiting) people[w.on] = (people[w.on] || 0) + 1;
  const byStatus = {};
  for (const t of tasks) byStatus[t.status] = (byStatus[t.status] || 0) + 1;
  const groups = {};
  for (const s of Array.isArray(sources) ? sources : []) { const g = String(s.name).split(':')[0]; (groups[g] = groups[g] || []).push(s.name); }
  const rows = (events && (events.rows || events.events)) || [];
  const tenMin = runs.filter(r => now - Date.parse(r.started_at) < 10 * 60e3);
  return {
    ok: true, at: now,
    frustration: Math.round((1 - Math.exp(-pressure / K)) * 1000) / 1000, pressure: Math.round(pressure),
    waiting: waiting.slice(0, 60),
    waitTotals: { count: waiting.length, hours: Math.round(waiting.reduce((a, w) => a + w.hours, 0)), longestH: Math.round(Math.max(0, ...waiting.map(w => w.hours))), people },
    running: running.map(r => ({ id: r.id, agent: r.agent_type, task: clip(r.task_title, 80), taskId: r.task_id, startedAt: r.started_at, model: r.model, tokensOut: r.output_tokens || 0 })),
    recentRuns: runs.slice(0, 60).map(r => ({ agent: r.agent_type, status: r.status, startedAt: r.started_at, endedAt: r.ended_at, cost: r.cost_usd })),
    runsPer10Min: tenMin.length,
    board: { total: tasks.length, byStatus },
    sources: { total: Object.values(groups).reduce((a, g) => a + g.length, 0), groups },
    events: rows.slice(0, 80).map(e => ({ source: e.source, kind: e.kind, at: e.created_at, outcome: e.outcome || null })),
    spendToday: Math.round((status.spendToday || 0) * 100) / 100,
    paused: !!(status.pausedByHuman || status.pausedForRelease),
    snippets: snippets.slice(0, 160),
  };
}

/** The Fleet's brain as Fleet Mode draws it: fresh for 8 s; older than that (up to 10 min) it's answered at once
 *  from the last read while a new one runs, so opening Fleet Mode only waits on the very first read. */
export function fleetBrain() {
  if (!fleetConfig()) return Promise.resolve({ enabled: false, ok: false, error: 'Fleet not configured' });
  const age = cache ? Date.now() - cache.at : Infinity;
  if (age >= FRESH_MS && !inflight) inflight = load().then(view => { cache = { at: Date.now(), view }; return view; })
    .catch(e => ({ ok: false, error: e.message, signin: !!e.signin, last: cache ? cache.view : null }))
    .finally(() => { inflight = null; });
  return age < STALE_MS ? Promise.resolve(cache.view) : inflight;
}
