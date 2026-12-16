// Optional guis-notes auto-sync integration for Terrain.
// Reads live state & token metrics from ~/.local/state/guis-notes-sync/
// (written atomically by guis-notes/automation/sync.py) and detects active
// headless sync worker `agy` processes so they never pollute the Sessions pane.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { alive } from './engines/base.mjs';

const HOME = os.homedir();
const STATE_DIR = process.env.GUIS_NOTES_STATE_DIR || path.join(HOME, '.local', 'state', 'guis-notes-sync');
const STATUS_FILE = path.join(STATE_DIR, 'status.json');
const STATE_FILE = path.join(STATE_DIR, 'state.json');
const TOKEN_FILE = path.join(STATE_DIR, 'token_usage.jsonl');
const DEFAULT_REPO_DIR = process.env.GUIS_NOTES_REPO || path.join(HOME, 'Documents', 'Slingshot', 'guis-notes');
export const NOTES_SYNC_MARKER = '[GUIS-NOTES-SYNC-AGENT]';

const bus = new EventEmitter();
bus.setMaxListeners(64);

let cachedState = { mtimeMs: 0, data: null, ignored: new Set() };
let cachedStatus = { mtimeMs: 0, data: null };
let cachedTokens = { mtimeMs: 0, size: 0, stats: null, recentRuns: [] };
let liveWorkers = []; // [{ pid, sessionId, startedAt }]
let lastSig = '';
let watcher = null;
let watchDebounce = null;

function readJsonCached(filePath, cache, onParsed) {
  let st;
  try { st = fs.statSync(filePath); } catch {
    cache.mtimeMs = 0;
    cache.data = null;
    if (onParsed) onParsed(null);
    return null;
  }
  if (st.mtimeMs === cache.mtimeMs && cache.data) return cache.data;
  try {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    cache.mtimeMs = st.mtimeMs;
    cache.data = data;
    if (onParsed) onParsed(data);
    return data;
  } catch {
    return cache.data;
  }
}

function readState() {
  return readJsonCached(STATE_FILE, cachedState, data => {
    cachedState.ignored = new Set((data && Array.isArray(data.ignored_conversation_ids)) ? data.ignored_conversation_ids : []);
  });
}

function readStatus() {
  return readJsonCached(STATUS_FILE, cachedStatus, null);
}

function emptyBucket() {
  return {
    runs: 0, input_tokens: 0, cache_read_tokens: 0, output_tokens: 0,
    thinking_tokens: 0, total_tokens: 0, notes: 0, skips: 0, no_change: 0,
  };
}

function addToBucket(b, r) {
  b.runs += 1;
  b.input_tokens += Number(r.input_tokens || 0);
  b.cache_read_tokens += Number(r.cache_read_tokens || 0);
  b.output_tokens += Number(r.output_tokens || 0);
  b.thinking_tokens += Number(r.thinking_tokens || 0);
  b.total_tokens += Number(r.total_tokens || 0);
  const d = String(r.decision || '').toUpperCase();
  if (d === 'NOTE') b.notes += 1;
  else if (d === 'SKIP') b.skips += 1;
  else if (d === 'NO_CHANGE') b.no_change += 1;
}

function computeTokensFromDisk(state) {
  let st = null;
  try { st = fs.statSync(TOKEN_FILE); } catch {}
  const gatedDaily = (state && state.gated_daily) || {};
  const gatedTotal = Number((state && state.gated_total) || 0);
  const now = new Date();
  const isoDay = d => d.toISOString().slice(0, 10);
  const todayStr = isoDay(now);
  const dailyDates = [];
  for (let i = 13; i >= 0; i--) {
    const d = new Date(now.getTime() - i * 86400e3);
    dailyDates.push(isoDay(d));
  }
  const cutoff7d = dailyDates[7];

  if (!st) {
    return {
      stats: {
        today: { ...emptyBucket(), gated_skips: Number(gatedDaily[todayStr] || 0) },
        last_7d: { ...emptyBucket(), gated_skips: dailyDates.slice(-7).reduce((a, d) => a + Number(gatedDaily[d] || 0), 0) },
        all_time: { ...emptyBucket(), gated_skips: gatedTotal },
        daily: dailyDates.map(d => ({ ...emptyBucket(), date: d, gated_skips: Number(gatedDaily[d] || 0) })),
        last_run: null,
      },
      recentRuns: [],
    };
  }

  if (cachedTokens.stats && cachedTokens.mtimeMs === st.mtimeMs && cachedTokens.size === st.size && cachedTokens.day === todayStr && cachedTokens.gatedTotal === gatedTotal) {
    return { stats: cachedTokens.stats, recentRuns: cachedTokens.recentRuns };
  }

  const todayB = emptyBucket();
  const weekB = emptyBucket();
  const allB = emptyBucket();
  const byDay = new Map(dailyDates.map(d => [d, { ...emptyBucket(), date: d, gated_skips: Number(gatedDaily[d] || 0) }]));
  const recs = [];
  try {
    const raw = fs.readFileSync(TOKEN_FILE, 'utf8');
    for (const line of raw.split('\n')) {
      const t = line.trim();
      if (!t) continue;
      let r;
      try { r = JSON.parse(t); } catch { continue; }
      recs.push(r);
      const day = String(r.ts || '').slice(0, 10);
      addToBucket(allB, r);
      if (day === todayStr) addToBucket(todayB, r);
      if (day >= cutoff7d) addToBucket(weekB, r);
      const db = byDay.get(day);
      if (db) addToBucket(db, r);
    }
  } catch {}

  const recentRuns = recs.slice(-10).reverse().map(r => ({
    ts: r.ts || null,
    session_id: r.session_id || null,
    short_id: String(r.session_id || '').slice(0, 8),
    title: r.session_title || 'Untitled',
    decision: r.decision || '?',
    model: r.model || '',
    duration_seconds: Math.round(Number(r.duration_seconds || 0) * 10) / 10,
    input_tokens: Number(r.input_tokens || 0),
    cache_read_tokens: Number(r.cache_read_tokens || 0),
    output_tokens: Number(r.output_tokens || 0),
    thinking_tokens: Number(r.thinking_tokens || 0),
    total_tokens: Number(r.total_tokens || 0),
    dirty_reason: r.dirty_reason || '',
  }));

  const stats = {
    today: { ...todayB, gated_skips: Number(gatedDaily[todayStr] || 0) },
    last_7d: { ...weekB, gated_skips: dailyDates.slice(-7).reduce((a, d) => a + Number(gatedDaily[d] || 0), 0) },
    all_time: { ...allB, gated_skips: gatedTotal },
    daily: dailyDates.map(d => byDay.get(d)),
    last_run: recentRuns[0] || null,
  };
  cachedTokens = { mtimeMs: st.mtimeMs, size: st.size, day: todayStr, gatedTotal, stats, recentRuns };
  return { stats, recentRuns };
}

export function isNotesSyncSessionId(sessionId) {
  if (!sessionId) return false;
  readState();
  if (cachedState.ignored.has(sessionId)) return true;
  if (liveWorkers.some(w => w.sessionId === sessionId && alive(w.pid))) return true;
  return false;
}

export function isNotesSyncPayload(body) {
  if (!body || typeof body !== 'object') return false;
  if (typeof body.lastUserInput === 'string' && body.lastUserInput.includes(NOTES_SYNC_MARKER)) return true;
  if (typeof body.prompt === 'string' && body.prompt.includes(NOTES_SYNC_MARKER)) return true;
  const sid = body.conversationId || body.conversation_id || body.session_id;
  if (sid && isNotesSyncSessionId(sid)) return true;
  return false;
}

export function isNotesSyncProcess({ pid, ppid, command, sessionId, preview } = {}) {
  if (command && String(command).includes(NOTES_SYNC_MARKER)) return true;
  if (preview && String(preview).includes(NOTES_SYNC_MARKER)) return true;
  const st = readStatus();
  if (st) {
    const syncPid = Number(st.sync_pid || 0);
    const agyPid = Number(st.active_agy_pid || 0);
    if (agyPid && pid === agyPid && alive(agyPid)) return true;
    if (syncPid && ppid === syncPid && alive(syncPid)) return true;
  }
  if (sessionId && isNotesSyncSessionId(sessionId)) return true;
  return false;
}

function emitIfChanged() {
  const view = notesSyncView();
  const sig = JSON.stringify(view);
  if (sig !== lastSig) {
    lastSig = sig;
    bus.emit('change', view);
  }
}

export function reportLiveSyncWorkers(workers) {
  const clean = (Array.isArray(workers) ? workers : [])
    .filter(w => w && w.pid && alive(w.pid))
    .map(w => ({ pid: w.pid, sessionId: w.sessionId || null, startedAt: w.startedAt || Date.now() }));
  const prevKey = liveWorkers.map(w => `${w.pid}:${w.sessionId || ''}`).join(',');
  const nextKey = clean.map(w => `${w.pid}:${w.sessionId || ''}`).join(',');
  liveWorkers = clean;
  if (prevKey !== nextKey) emitIfChanged();
}

export function notesSyncView() {
  const state = readState();
  const st = readStatus();
  const hasDir = !!(state || st || fs.existsSync(STATE_DIR));
  if (!hasDir) return { enabled: false };

  const activeLive = liveWorkers.filter(w => alive(w.pid));
  liveWorkers = activeLive;

  const syncPid = st && Number(st.sync_pid || 0);
  const agyPid = st && Number(st.active_agy_pid || 0);
  const syncPidAlive = !!(syncPid && alive(syncPid));
  const agyPidAlive = !!(agyPid && alive(agyPid));

  // Derive real running state (never stay stuck on "syncing" if sync.py died unexpectedly)
  const fileSaysRunning = !!(st && st.running);
  const isRunning = (fileSaysRunning && syncPidAlive) || agyPidAlive || activeLive.length > 0;

  let phase = (st && st.phase) || 'idle';
  if (!isRunning && (phase === 'syncing' || phase === 'checking' || phase === 'pushing' || phase === 'merging')) {
    phase = 'idle';
  }
  if (isRunning && (agyPidAlive || activeLive.length > 0) && phase !== 'merging' && phase !== 'pushing') {
    phase = 'syncing';
  }

  let activeWorker = null;
  if (isRunning && (phase === 'syncing' || agyPidAlive || activeLive.length > 0)) {
    const w0 = activeLive[0] || null;
    const as = (st && st.active_session) || null;
    activeWorker = {
      pid: (w0 && w0.pid) || (agyPidAlive ? agyPid : null),
      sessionId: (w0 && w0.sessionId) || null,
      startedAt: (as && as.started_at ? Date.parse(as.started_at) : null) || (w0 && w0.startedAt) || (st && st.started_at ? Date.parse(st.started_at) : Date.now()),
      targetSessionId: (as && as.id) || null,
      targetShortId: (as && as.short_id) || null,
      targetTitle: (as && as.title) || null,
      index: (as && as.index) || 1,
      total: (as && as.total) || 1,
      reason: (as && as.reason) || '',
      model: (as && as.model) || '',
    };
  }

  const sessionsMap = (state && state.sessions) || {};
  const sessionSyncTimes = Object.values(sessionsMap).map(r => r && r.last_synced_at).filter(Boolean).sort();
  const fallbackLastSync = sessionSyncTimes.length ? sessionSyncTimes[sessionSyncTimes.length - 1] : null;
  const trackedNotesCount = (st && st.tracked_notes_count != null)
    ? st.tracked_notes_count
    : Object.values(sessionsMap).filter(r => r && r.decision === 'NOTE').length;

  const diskTokens = computeTokensFromDisk(state);
  const tokenStats = diskTokens.stats;
  const recentRuns = diskTokens.recentRuns;

  let message = (st && st.message) || '';
  if (activeWorker) {
    message = activeWorker.targetTitle
      ? `Analyzing ${activeWorker.targetTitle}${activeWorker.total > 1 ? ` (${activeWorker.index}/${activeWorker.total})` : ''}`
      : 'Sync agent running…';
  } else if (isRunning && !message) {
    message = phase === 'merging' ? 'Squash-merging sync PR…'
      : phase === 'pushing' ? 'Pushing updates to sync PR…'
      : 'Checking for dirty sessions…';
  } else if (!isRunning && (st && st.running) && !syncPidAlive) {
    message = (st && st.last_summary) || 'Idle';
  }

  return {
    enabled: true,
    phase,
    running: isRunning,
    activeWorker,
    message: message || (st && st.last_summary) || 'Idle',
    lastCheckAt: (st && st.last_check_at) || null,
    nextCheckAt: (st && st.next_check_at) || null,
    lastSyncAt: (st && st.last_sync_at) || fallbackLastSync,
    lastCommitAt: (st && st.last_commit_at) || null,
    lastMergeAt: (st && st.last_merge_at) || null,
    lastOutcome: (st && st.last_outcome) || (fallbackLastSync ? 'synced' : 'idle'),
    lastSummary: (st && st.last_summary) || (fallbackLastSync ? `${trackedNotesCount} note(s) tracked` : 'Waiting for first check'),
    lastError: (st && st.last_error) || null,
    openPr: (st && st.open_pr) || null,
    repoDir: (st && st.repo_dir) || DEFAULT_REPO_DIR,
    repoSlug: (st && st.repo_slug) || 'slingshot-ai/guis-notes',
    syncBranch: (st && st.sync_branch) || 'sync/auto',
    syncIntervalSecs: Number((st && st.sync_interval_secs) || 600),
    trackedNotesCount,
    waitingSessions: Array.isArray(st && st.waiting_sessions) ? st.waiting_sessions : [],
    tokenStats,
    recentRuns,
  };
}

export function triggerNotesSync({ force = false } = {}) {
  const st = readStatus();
  const repoDir = (st && st.repo_dir) || DEFAULT_REPO_DIR;
  const script = path.join(repoDir, 'automation', 'sync.py');
  if (!fs.existsSync(script)) throw new Error('sync.py not found at ' + script);
  const view = notesSyncView();
  if (view.running) return { alreadyRunning: true, view };
  const py = fs.existsSync('/opt/homebrew/bin/python3') ? '/opt/homebrew/bin/python3' : 'python3';
  const args = ['-u', script, 'run'];
  if (force) args.push('--force');
  const logFile = path.join(STATE_DIR, 'sync.log');
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const fd = fs.openSync(logFile, 'a');
  const env = Object.assign({}, process.env, {
    PYTHONUNBUFFERED: '1',
    PYTHONDONTWRITEBYTECODE: '1',
    PATH: `${HOME}/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${process.env.PATH || ''}`,
  });
  const child = spawn(py, args, { detached: true, stdio: ['ignore', fd, fd], env });
  fs.closeSync(fd);
  child.unref();
  return { started: true, pid: child.pid, force };
}

function ensureWatching() {
  if (watcher) return;
  try {
    if (!fs.existsSync(STATE_DIR)) return;
    watcher = fs.watch(STATE_DIR, { persistent: false }, (_ev, fname) => {
      if (fname && !/^(status|state)\.json$|token_usage\.jsonl$/.test(String(fname))) return;
      if (watchDebounce) clearTimeout(watchDebounce);
      watchDebounce = setTimeout(() => { watchDebounce = null; emitIfChanged(); }, 150);
    });
    watcher.on('error', () => {
      try { watcher.close(); } catch {}
      watcher = null;
    });
  } catch {}
}

setInterval(() => {
  if (!watcher && fs.existsSync(STATE_DIR)) ensureWatching();
  if (bus.listenerCount('change') > 0) emitIfChanged();
}, 10000).unref();

ensureWatching();

export function onNotesSyncChange(fn) {
  ensureWatching();
  bus.on('change', fn);
  return () => bus.off('change', fn);
}
