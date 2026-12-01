// Optional Fleet board adapter: reads its configuration from ~/.claude-ui/fleet.json
// (or env vars FLEET_BASE_URL / FLEET_CREDENTIALS_PATH). When unconfigured, the Fleet
// panel stays hidden so Terrain works standalone with zero external dependencies.
//
// Example ~/.claude-ui/fleet.json:
//   {
//     "baseUrl": "<fleet-board-origin>",
//     "credentialsPath": "~/.config/your-cli/credentials.json",
//     "loginCommand": "your-cli login",
//     "label": "Fleet"
//   }
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CONFIG_PATH = path.join(os.homedir(), '.claude-ui', 'fleet.json');
const RENEW_BEFORE_MS = 5 * 60e3;
const FRESH_MS = 30e3;
const RETRY_MS = 15e3;
const OPEN = new Set(['todo', 'in_progress', 'needs_human_input', 'blocked', 'pending_release', 'backlog']);

let cache = null, inflight = null;
const questions = new Map();

function expandHome(p) {
  return p && p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p;
}

export function fleetConfig() {
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch {}
  const base = String(process.env.FLEET_BASE_URL || cfg.baseUrl || '').replace(/\/$/, '');
  const cred = expandHome(process.env.FLEET_CREDENTIALS_PATH || cfg.credentialsPath || '');
  const login = String(process.env.FLEET_LOGIN_COMMAND || cfg.loginCommand || '');
  const label = String(cfg.label || 'Fleet');
  if (!base || !cred) return null;
  return { base, cred, login, label };
}

class SignInError extends Error { constructor(m) { super(m); this.signin = true; } }
const claims = t => { try { return JSON.parse(Buffer.from(String(t).split('.')[1], 'base64url').toString()); } catch { return {}; } };

function readCred(cfg) {
  let file;
  try { file = JSON.parse(fs.readFileSync(cfg.cred, 'utf8')); } catch { throw new SignInError(`No ${cfg.label} sign-in on this machine yet.`); }
  const c = file.apps && file.apps[cfg.base];
  if (!c || !c.access_token) throw new SignInError(`No ${cfg.label} sign-in on this machine yet.`);
  return { file, c };
}

export async function credential() {
  const cfg = fleetConfig();
  if (!cfg) throw new Error('Fleet integration is not configured.');
  const { c } = readCred(cfg);
  const exp = (claims(c.access_token).exp || 0) * 1000 || c.expires_at || 0;
  if (exp - Date.now() > RENEW_BEFORE_MS) return c;
  if (!c.refresh_token) throw new SignInError(`Your ${cfg.label} sign-in has expired.`);
  const res = await fetch(c.token_endpoint, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: c.refresh_token, client_id: c.client_id }).toString(),
    signal: AbortSignal.timeout(15000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) throw new SignInError(`${cfg.label} could not renew sign-in (${body.error_description || body.error || 'HTTP ' + res.status}).`);
  const next = Object.assign({}, c, {
    access_token: body.access_token, refresh_token: body.refresh_token || c.refresh_token,
    expires_at: Date.now() + (body.expires_in || 3600) * 1000, email: claims(body.access_token).email || c.email,
  });
  const { file } = readCred(cfg);
  file.apps[cfg.base] = next;
  const tmp = cfg.cred + '.terrain-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(file, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, cfg.cred);
  return next;
}

function trpcError(proc, j, status) {
  let m = j && j.error && j.error.json && j.error.json.message;
  try { const issues = JSON.parse(m); if (Array.isArray(issues) && issues[0] && issues[0].message) m = issues[0].message; } catch {}
  return new Error(m || `${proc}: HTTP ${status}`);
}

async function mutate(c, proc, input) {
  const cfg = fleetConfig();
  const r = await fetch(`${cfg.base}/api/trpc/${proc}`, {
    method: 'POST', body: JSON.stringify({ json: input }), signal: AbortSignal.timeout(20000),
    headers: { authorization: 'Bearer ' + c.access_token, 'content-type': 'application/json', 'x-trpc-source': 'terrain-console' },
  });
  const j = await r.json().catch(() => null);
  if (r.status === 401) throw new SignInError(`${cfg.label} no longer accepts the sign-in.`);
  if (!r.ok || !j || !j.result) throw trpcError(proc, j, r.status);
  return j.result.data.json;
}

export async function trpc(c, proc, input) {
  const cfg = fleetConfig();
  const url = `${cfg.base}/api/trpc/${proc}` + (input === undefined ? '' : '?input=' + encodeURIComponent(JSON.stringify({ json: input })));
  const r = await fetch(url, { headers: { authorization: 'Bearer ' + c.access_token, 'x-trpc-source': 'terrain-console' }, signal: AbortSignal.timeout(20000) });
  const j = await r.json().catch(() => null);
  if (r.status === 401) throw new SignInError(`${cfg.label} no longer accepts the sign-in.`);
  if (!r.ok || !j || !j.result) throw new Error(`${proc}: ${(j && j.error && j.error.json && j.error.json.message) || 'HTTP ' + r.status}`);
  return j.result.data.json;
}

const firstPara = s => String(s || '').trim().replace(/^#{1,6}\s+/gm, '').split(/\n\s*\n/)[0].replace(/\s+/g, ' ').slice(0, 420);

async function questionOf(c, t) {
  const key = t.status + '|' + t.status_since;
  const hit = questions.get(t.id);
  if (hit && hit.key === key) return hit.q;
  let u = null;
  if (t.mission_owner_user_id) u = await trpc(c, 'fleetMissions.question', { missionId: t.id });
  else {
    const d = await trpc(c, 'fleet.task', { id: t.id });
    const ups = d.updates || [];
    const settled = new Set(ups.map(x => x.answers_update_id).filter(Boolean));
    u = ups.filter(x => x.kind === 'question' && !settled.has(x.id)).sort((a, b) => b.id - a.id)[0] || null;
  }
  const q = u ? { text: firstPara(u.body), full: String(u.body || '').trim().slice(0, 8000), kind: u.request_kind || null, at: u.at, author: u.author } : null;
  questions.set(t.id, { key, q });
  return q;
}

function shape(t, me, base) {
  const mission = !!t.mission_owner_user_id;
  const needsYou = t.status === 'needs_human_input' && (t.assignee_user_id === me || (mission && t.mission_owner_user_id === me && !t.assignee_user_id));
  return {
    id: t.id, title: t.title, status: t.status, open: OPEN.has(t.status), summary: firstPara(t.description).slice(0, 420),
    priority: t.priority || null, priorityReason: t.priority_reason || null,
    mission, ownedMission: mission && t.mission_owner_user_id === me, missionId: t.mission_id,
    needsYou, withYou: !needsYou && OPEN.has(t.status) && t.assignee_user_id === me,
    waitingOn: t.status === 'needs_human_input' && t.assignee ? t.assignee.name : null,
    since: t.status_since, updatedAt: t.updated_at, createdAt: t.created_at,
    running: !!t.running, checkAgainAt: t.check_again_at || null, agent: t.agent_type,
    changes: (t.changes || []).map(ch => ({ repo: ch.repo, number: ch.number, url: ch.url, state: ch.state })),
    from: t.origin ? { where: t.origin.where, source: t.origin.source, url: t.origin.url, who: (t.origin.person && t.origin.person.name) || t.origin.personName || null } : null,
    url: `${base}/fleet/tasks/${t.id}`,
  };
}

async function load() {
  const cfg = fleetConfig();
  if (!cfg) return { enabled: false, ok: false, items: [] };
  try {
    const c = await credential();
    const me = claims(c.access_token).sub;
    const [board, reqs] = await Promise.all([
      trpc(c, 'fleet.recentBoard', { mine: true }),
      trpc(c, 'fleet.requests', { who: 'me' }).catch(() => []),
    ]);
    const items = board.tasks.map(t => shape(t, me, cfg.base));
    const raw = new Map(board.tasks.map(t => [t.id, t]));
    await Promise.all(items.filter(i => i.needsYou).map(async i => { try { i.question = await questionOf(c, raw.get(i.id)); } catch { i.question = null; } }));
    await Promise.all(items.filter(i => i.ownedMission && i.open).map(async i => {
      try {
        const ts = await trpc(c, 'fleetMissions.tasks', { missionId: i.id });
        i.tasks = ts.reduce((m, t) => (m[t.status] = (m[t.status] || 0) + 1, m), {});
        i.tasksNeedYou = ts.filter(t => t.status === 'needs_human_input' && t.assignee_user_id === me).length;
        i.tasksRunning = ts.filter(t => t.running).length;
      } catch { i.tasks = null; }
    }));
    const view = {
      enabled: true, ok: true, at: Date.now(), base: cfg.base, label: cfg.label,
      email: c.email || claims(c.access_token).email || null, items,
      closedTotals: board.closedTotals || null,
      requests: reqs.filter(r => !r.outcome).map(r => ({ id: r.id, title: r.title || firstPara(r.text).slice(0, 80), at: r.created_at })),
    };
    cache = { at: Date.now(), view };
    return view;
  } catch (e) {
    const last = cache && cache.view.ok !== false ? cache.view : cache && cache.view.last;
    const view = { enabled: true, ok: false, at: Date.now(), base: cfg.base, label: cfg.label, signin: !!e.signin, error: e.message, login: e.signin ? cfg.login : null, last: last || null };
    cache = { at: Date.now() - FRESH_MS + RETRY_MS, view };
    return view;
  }
}

export async function fleetReply({ taskId, text, mode }) {
  const id = Number(taskId), body = String(text || '').trim();
  if (!Number.isInteger(id) || id <= 0) throw new Error('Which task?');
  if (!body) throw new Error('Write something first.');
  if (mode !== 'answer' && mode !== 'message') throw new Error('Unknown kind of reply');
  const c = await credential();
  await mutate(c, mode === 'answer' ? 'fleet.answer' : 'fleet.sendMessage', { taskId: id, text: body });
  questions.delete(id);
  return { ok: true, view: await fleetView(true) };
}

export function fleetView(fresh) {
  if (!fleetConfig()) return Promise.resolve({ enabled: false, ok: false, items: [] });
  if (!fresh && cache && Date.now() - cache.at < FRESH_MS) return Promise.resolve(cache.view);
  if (!inflight) inflight = load().finally(() => { inflight = null; });
  return inflight;
}
