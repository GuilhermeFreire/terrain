// Antigravity (`agy`) engine adapter for Terrain.
// Discovers both plain `agy` sessions (via presence locks + conversation_summaries.db)
// and `cui --engine agy` sessions, tails transcript.jsonl, handles statusLine JSON,
// and processes Antigravity hooks (SessionStart, PreInvocation, Stop).
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import {
  HOME, alive, hms, clip, tail, trimInput, CONSOLE_CONTEXT,
  readJson, writeJsonAtomic, normalizeMcpEntry, validateMcpInput,
} from './base.mjs';
import { isNotesSyncProcess, reportLiveSyncWorkers } from '../notes-sync.mjs';

const AGY_DIR = path.join(HOME, '.gemini', 'antigravity-cli');
const AGY_MCP_GLOBAL = path.join(HOME, '.gemini', 'config', 'mcp_config.json');
const PRESENCE_DIR = path.join(AGY_DIR, 'presence');
const BRAIN_DIR = path.join(AGY_DIR, 'brain');
const ANNOT_DIR = path.join(AGY_DIR, 'annotations');
const SUMMARIES_DB = path.join(AGY_DIR, 'conversation_summaries.db');
const SETTINGS_PATH = path.join(AGY_DIR, 'settings.json');
const CHILD_ENV = /^(ANTIGRAVITY_CONVERSATION_ID|ANTIGRAVITY_PROJECT_ID|CUI_WRAPPER_PID|CUI_ENGINE|CUI_LOGICAL_ID)$/;

const MODE_TO_CLI = { acceptEdits: 'accept-edits', plan: 'plan', auto: 'auto' };
const MODE_FROM_CLI = { 'accept-edits': 'acceptEdits', acceptEdits: 'acceptEdits', plan: 'plan', auto: 'auto', default: 'default' };

const FILE_TOOLS = {
  read_file: 'read', view_file: 'read', view_file_outline: 'read', view_code_item: 'read',
  edit_file: 'edit', replace_file_content: 'edit', multi_replace_file_content: 'edit',
  write_file: 'write', write_to_file: 'write',
  grep_search: 'grep', find_by_name: 'grep', list_dir: 'grep',
};

function toolKind(name) {
  if (name === 'read_file' || name === 'view_file' || name === 'view_file_outline' || name === 'view_code_item') return 'read';
  if (name === 'grep_search' || name === 'find_by_name' || name === 'list_dir') return 'grep';
  if (name === 'edit_file' || name === 'replace_file_content' || name === 'multi_replace_file_content') return 'edit';
  if (name === 'write_file' || name === 'write_to_file') return 'write';
  if (name === 'run_command' || name === 'command_status' || name === 'send_command_input') return 'bash';
  if (name === 'invoke_subagent' || name === 'swarm' || name === 'run_workflow') return 'agent';
  return 'other';
}

function prettyModel(id) {
  if (!id) return '—';
  const s = String(id);
  // Already human-readable (e.g. "Gemini 4 Neon (High)")
  if (/[A-Z]/.test(s) && s.includes(' ')) return s;
  const m = s.match(/^gemini-(\d+(?:\.\d+)?)-([a-z0-9-]+?)(?:-(low|medium|high|xhigh|max))?$/i);
  if (m) {
    const name = m[2].split('-').map(w => w ? w[0].toUpperCase() + w.slice(1) : '').join(' ');
    const eff = m[3] ? ` (${m[3][0].toUpperCase() + m[3].slice(1)})` : '';
    return `Gemini ${m[1]} ${name}${eff}`;
  }
  return s;
}

// Antigravity's transcript.jsonl sometimes JSON-encodes string values inside tool_calls.args
function unwrapArg(v) {
  if (typeof v !== 'string') return v;
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith('[') && v.endsWith(']')) || (v.startsWith('{') && v.endsWith('}'))) {
    try { return JSON.parse(v); } catch {}
  }
  return v;
}

function unwrapArgs(args) {
  const out = {};
  for (const [k, v] of Object.entries(args || {})) out[k] = unwrapArg(v);
  return out;
}

function extractUserRequest(content) {
  const s = String(content || '');
  const m = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  if (m) return m[1].trim();
  // Strip metadata blocks if present without USER_REQUEST wrapper
  return s.replace(/<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SYSTEM_NOTIFICATION)>[\s\S]*?<\/(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SYSTEM_NOTIFICATION)>/g, '').trim();
}

function preferFullTranscript(p) {
  if (!p) return null;
  const candidates = [];
  const addPair = base => {
    if (!base) return;
    if (base.endsWith(path.sep + 'transcript.jsonl')) {
      candidates.push(base.slice(0, -'transcript.jsonl'.length) + 'transcript_full.jsonl');
    }
    candidates.push(base);
  };
  addPair(p);
  // Antigravity's statusLine sometimes emits ~/.gemini/antigravity/brain/... instead of antigravity-cli/brain/...
  if (p.includes(`${path.sep}.gemini${path.sep}antigravity${path.sep}brain${path.sep}`)) {
    addPair(p.replace(`${path.sep}.gemini${path.sep}antigravity${path.sep}brain${path.sep}`, `${path.sep}.gemini${path.sep}antigravity-cli${path.sep}brain${path.sep}`));
  }
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

function switchTranscript(s, tp) {
  if (!tp || !fs.existsSync(tp)) return;
  if (s.file) {
    if (tp === s.file) return;
    // Never downgrade from an existing transcript_full.jsonl to compact transcript.jsonl
    if (s.file.endsWith(path.sep + 'transcript_full.jsonl') && tp.endsWith(path.sep + 'transcript.jsonl') && fs.existsSync(s.file)) return;
    try { if (fs.realpathSync(s.file) === fs.realpathSync(tp)) return; } catch {}
  }
  const hadData = s.offset > 0 || s.events.length > 0;
  s.file = tp;
  if (hadData) {
    s.offset = 0;
    s.partial = '';
    s.events = [];
    s.toolIdx.clear();
    s._agyOpenTools = [];
    s.changedFrom = 0;
    s.rev++;
  }
}

function readAnnotationTitle(convId) {
  if (!convId) return null;
  try {
    const txt = fs.readFileSync(path.join(ANNOT_DIR, convId + '.pbtxt'), 'utf8');
    const m = txt.match(/title\s*:\s*"((?:[^"\\]|\\.)*)"/);
    if (m) return JSON.parse('"' + m[1] + '"');
  } catch {}
  return null;
}

function diffLines(oldStr, newStr) {
  const a = String(oldStr ?? '').split('\n');
  const b = String(newStr ?? '').split('\n');
  const lines = [];
  let add = 0, del = 0;
  // Find common prefix & suffix for a clean compact diff preview
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let sa = a.length - 1, sb = b.length - 1;
  while (sa >= p && sb >= p && a[sa] === b[sb]) { sa--; sb--; }
  const ctxBefore = Math.max(0, p - 1);
  for (let i = ctxBefore; i < p; i++) if (lines.length < 80) lines.push([' ', a[i]]);
  for (let i = p; i <= sa; i++) { del++; if (lines.length < 80) lines.push(['-', a[i]]); }
  for (let i = p; i <= sb; i++) { add++; if (lines.length < 80) lines.push(['+', b[i]]); }
  const ctxAfter = Math.min(a.length - 1, sa + 1);
  for (let i = sa + 1; i <= ctxAfter; i++) if (lines.length < 80) lines.push([' ', a[i]]);
  return { add, del, lines };
}

function summarizeResult(ev, rawContent, s) {
  const raw = String(rawContent || '');
  // Strip Antigravity command header boilerplate
  const body = raw.replace(/^(?:Created At:.*\n|Completed At:.*\n)+/gm, '');
  const exitM = body.match(/Command exited with code (\d+)/);
  const exitCode = exitM ? +exitM[1] : null;
  const isErr = (exitCode != null && exitCode !== 0) || /^Error:/m.test(body) || /^Tool call failed/m.test(body);

  // Extract duration if Created At / Completed At timestamps are present
  let durationMs = null;
  const crM = raw.match(/Created At:\s*(\S+)/);
  const coM = raw.match(/Completed At:\s*(\S+)/);
  if (crM && coM) {
    const a = Date.parse(crM[1]), b = Date.parse(coM[1]);
    if (!Number.isNaN(a) && !Number.isNaN(b) && b >= a) durationMs = b - a;
  }

  if (isErr) {
    const cleaned = body.replace(/^Command exited with code \d+\s*/m, '').trim();
    return {
      isErr: true, durationMs,
      result: { summary: clip(cleaned.split('\n').find(l => l.trim()) || (exitCode != null ? `Exit ${exitCode}` : 'Error'), 160), lines: tail(cleaned, 10) },
    };
  }

  const kind = ev.toolKind;
  if (kind === 'bash') {
    const outM = body.match(/Command output:\s*\n([\s\S]*)/);
    const out = (outM ? outM[1] : body.replace(/^Command exited with code \d+\s*/m, '')).trim();
    const ls = tail(out, 10);
    return { isErr: false, durationMs, result: { summary: ls.length ? `${out.split('\n').length} lines of output` : 'No output', lines: ls } };
  }
  if (kind === 'read') {
    const lm = body.match(/Showing lines (\d+)-(\d+) of (\d+)/);
    if (lm) return { isErr: false, durationMs, result: { summary: `Read ${+lm[2] - +lm[1] + 1} lines` } };
    return { isErr: false, durationMs, result: { summary: 'Read' } };
  }
  if (kind === 'edit') {
    const rawArgs = ev._rawArgs || {};
    if (rawArgs.Target != null || rawArgs.Replacement != null) {
      const d = diffLines(rawArgs.Target, rawArgs.Replacement);
      s.linesAdded += d.add; s.linesRemoved += d.del;
      return { isErr: false, durationMs, result: { summary: `+${d.add} −${d.del}`, diff: d.lines.length ? { start: 1, lines: d.lines } : null } };
    }
    return { isErr: false, durationMs, result: { summary: 'Edited' } };
  }
  if (kind === 'write') {
    const rawArgs = ev._rawArgs || {};
    const n = rawArgs.Content != null ? String(rawArgs.Content).split('\n').length : 0;
    if (n) s.linesAdded += n;
    return { isErr: false, durationMs, result: { summary: n ? `Created · ${n} lines` : 'Written' } };
  }
  if (ev.name === 'update_steps') return { isErr: false, durationMs, result: { summary: 'Plan updated' } };
  return { isErr: false, durationMs, result: { summary: clip(body.split('\n').find(l => l.trim()) || 'Done', 160), lines: tail(body, 6) } };
}

// --- Async cached discovery for live `agy` processes (non-blocking) -------------------------------
let cachedLive = [];
let cachedSummaries = new Map();
let cachedVersion = null;
let refreshBusy = false;
let lastRefresh = 0;
let versionChecked = false;
const branchCache = new Map();

function checkVersion() {
  if (versionChecked) return;
  versionChecked = true;
  const bin = fs.existsSync(path.join(HOME, '.local', 'bin', 'agy')) ? path.join(HOME, '.local', 'bin', 'agy') : 'agy';
  execFile(bin, ['--version'], { timeout: 3000 }, (err, out) => {
    if (!err && out) cachedVersion = out.trim().split(/\s+/).pop() || null;
  });
}

function getBranchAsync(cwd) {
  if (!cwd) return null;
  const now = Date.now();
  const c = branchCache.get(cwd);
  if (c && now - c.at < 10000) return c.branch;
  if (!c || !c.busy) {
    const entry = c || { branch: null, at: 0, busy: false };
    entry.busy = true;
    branchCache.set(cwd, entry);
    execFile('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 2000 }, (err, out) => {
      entry.busy = false;
      entry.at = Date.now();
      entry.branch = !err && out ? out.trim() : null;
    });
  }
  return c ? c.branch : null;
}

function refreshSummaries(cb) {
  if (!fs.existsSync(SUMMARIES_DB)) return cb();
  execFile('sqlite3', ['-json', SUMMARIES_DB, 'SELECT conversation_id, title, preview, status, workspace_uris, last_modified_time FROM conversation_summaries ORDER BY last_modified_time DESC LIMIT 100;'], { timeout: 2500 }, (err, out) => {
    if (!err && out) {
      try {
        const rows = JSON.parse(out);
        const m = new Map();
        for (const r of rows) m.set(r.conversation_id, r);
        cachedSummaries = m;
      } catch {}
    }
    cb();
  });
}

function refreshDiscovery() {
  const now = Date.now();
  if (refreshBusy || now - lastRefresh < 1500) return;
  refreshBusy = true;
  lastRefresh = now;
  checkVersion();

  let lockFiles = [];
  try {
    lockFiles = fs.readdirSync(PRESENCE_DIR).filter(f => f.endsWith('.lock')).map(f => path.join(PRESENCE_DIR, f));
  } catch {}

  if (!lockFiles.length) {
    cachedLive = [];
    reportLiveSyncWorkers([]);
    refreshBusy = false;
    return;
  }

  // 1) Find which PIDs hold which presence/*.lock files
  execFile('lsof', ['-F', 'pn', '--', ...lockFiles], { timeout: 3000 }, (err, out) => {
    const byPid = new Map();
    if (out) {
      let curPid = null;
      for (const line of out.split('\n')) {
        if (line.startsWith('p')) curPid = +line.slice(1) || null;
        else if (line.startsWith('n') && curPid) {
          const base = path.basename(line.slice(1));
          if (base.endsWith('.lock')) {
            const convId = base.slice(0, -5);
            byPid.set(curPid, { pid: curPid, sessionId: convId });
          }
        }
      }
    }
    const pids = [...byPid.keys()].filter(alive);
    if (!pids.length) {
      cachedLive = [];
      reportLiveSyncWorkers([]);
      refreshBusy = false;
      return;
    }

    // 2) Resolve cwd, start time + ppid + command, and conversation_summaries in parallel
    let pending = 3;
    const cwds = new Map();
    const starts = new Map();
    const ppids = new Map();
    const cmds = new Map();
    const done = () => {
      if (--pending > 0) return;
      const regs = [];
      const syncWorkers = [];
      for (const pid of pids) {
        const item = byPid.get(pid);
        const sum = cachedSummaries.get(item.sessionId);
        if (isNotesSyncProcess({
          pid,
          ppid: ppids.get(pid) || 0,
          command: cmds.get(pid) || '',
          sessionId: item.sessionId,
          preview: sum && sum.preview,
        })) {
          syncWorkers.push({
            pid,
            sessionId: item.sessionId,
            startedAt: starts.get(pid) || Date.now(),
          });
          continue;
        }
        let cwd = cwds.get(pid);
        if (!cwd && sum && sum.workspace_uris) {
          try {
            const uris = JSON.parse(sum.workspace_uris);
            if (Array.isArray(uris) && uris[0]) cwd = decodeURIComponent(uris[0].replace(/^file:\/\//, ''));
          } catch {}
        }
        const title = (sum && sum.title) || readAnnotationTitle(item.sessionId) || null;
        const status = sum && sum.status === 'CASCADE_RUN_STATUS_RUNNING' ? 'busy' : 'idle';
        const updatedAt = sum && sum.last_modified_time ? Date.parse(sum.last_modified_time) || Date.now() : Date.now();
        regs.push({
          pid,
          engine: 'antigravity',
          sessionId: item.sessionId,
          cwd: cwd || HOME,
          startedAt: starts.get(pid) || Date.now(),
          status,
          name: title || null,
          version: cachedVersion,
          updatedAt,
        });
      }
      reportLiveSyncWorkers(syncWorkers);
      cachedLive = regs;
      refreshBusy = false;
    };

    execFile('lsof', ['-F', 'pn', '-a', '-p', pids.join(','), '-d', 'cwd'], { timeout: 2500 }, (e2, o2) => {
      if (o2) {
        let curPid = null;
        for (const line of o2.split('\n')) {
          if (line.startsWith('p')) curPid = +line.slice(1) || null;
          else if (line.startsWith('n') && curPid) cwds.set(curPid, line.slice(1));
        }
      }
      done();
    });

    execFile('ps', ['-ww', '-o', 'pid=,ppid=,lstart=,command=', '-p', pids.join(',')], { timeout: 2500 }, (e3, o3) => {
      if (o3) {
        for (const line of o3.split('\n')) {
          const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\S+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+([\s\S]*)$/);
          if (m) {
            const pid = +m[1];
            ppids.set(pid, +m[2]);
            const ms = Date.parse(m[3]);
            if (!Number.isNaN(ms)) starts.set(pid, ms);
            cmds.set(pid, m[4] || '');
          }
        }
      }
      done();
    });

    refreshSummaries(done);
  });
}

function closeStaleOpenTools(s, ms) {
  if (!s._agyOpenTools || !s._agyOpenTools.length) return;
  while (s._agyOpenTools.length) {
    const toolId = s._agyOpenTools.shift();
    const i = s.toolIdx.get(toolId);
    if (i == null) continue;
    const ev = s.events[i];
    if (!ev || ev.status !== 'running') continue;
    ev.status = 'ok';
    if (ev.ms && ms && ms >= ev.ms) ev.durationMs = ms - ev.ms;
    ev.result = ev.result || { summary: 'Done' };
    delete ev._rawArgs;
    ev.rev++;
    s.mark(i);
    const ag = s.agents.find(a => a.toolId === ev.id);
    if (ag && ag.status === 'running' && !ag.agentId) { ag.status = 'done'; ag.endMs = ms || s.lastMs; }
  }
}

export const antigravityEngine = {
  id: 'antigravity',
  aliases: ['agy', 'neon'],
  label: 'Antigravity',
  shortLabel: 'AGY',
  subtitle: 'ANTIGRAVITY · LOCAL CONSOLE',
  cliHint: 'bin/cui --engine agy',
  theme: {
    accent: '#FF2E97',
    accentRgb: '255,46,151',
    accentBright: '#FFE8F4',
    accentSoft: '#FFA8D6',
    accentMid: '#FF7EC2',
    hookText: '#F5A6CE',
    rainHead: '#FFF0F8',
    rainRun: '#FFC2E2',
    ansi: '\x1b[38;5;198m',
  },
  capabilities: {
    remoteControl: false,
    resume: true,
    handoff: true,
    nativeQueue: false,
  },
  modes: ['default', 'acceptEdits', 'plan', 'auto'],
  slashCommands: [
    { name: '/compact', desc: 'Summarize the conversation into a checkpoint to free context' },
    { name: '/clear', desc: 'Start a fresh conversation' },
    { name: '/model', desc: 'Switch reasoning model' },
    { name: '/effort', desc: 'Set reasoning effort level (low–max)' },
    { name: '/resume', desc: 'Resume a previous conversation' },
    { name: '/context', desc: 'Open context usage visualization' },
    { name: '/diff', desc: 'Open interactive diff viewer' },
    { name: '/agents', desc: 'Manage custom agents and background subagents' },
    { name: '/mcp', desc: 'Manage MCP servers' },
    { name: '/hooks', desc: 'Browse active lifecycle hooks' },
    { name: '/config', desc: 'Open interactive settings panel' },
    { name: '/credits', desc: 'View AI credits and quota' },
    { name: '/fork', desc: 'Clone current conversation into a parallel thread' },
    { name: '/goal', desc: 'Run autonomously until the goal is verified complete' },
    { name: '/grill-me', desc: 'Interview you one question at a time to align on a plan' },
    { name: '/boost', desc: 'Run multi-agent deep reasoning loop' },
    { name: '/learn', desc: 'Capture corrections as persistent rules or skills' },
    { name: '/help', desc: 'Show all commands and shortcuts' },
  ],
  envFilter: CHILD_ENV,
  prettyModel,
  toolKind,
  scanVersions: () => { versionChecked = false; checkVersion(); },
  latestVersion: () => null, // agy auto-updates separately; no local versions dir comparison

  discover() {
    refreshDiscovery();
    return cachedLive.filter(r => alive(r.pid));
  },

  locateTranscript(s) {
    if (s.file) {
      const upgraded = preferFullTranscript(s.file);
      if (upgraded && upgraded !== s.file) switchTranscript(s, upgraded);
      if (fs.existsSync(s.file)) return s.file;
    }
    if (!s.sessionId) return null;
    const logsDir = path.join(BRAIN_DIR, s.sessionId, '.system_generated', 'logs');
    const full = path.join(logsDir, 'transcript_full.jsonl');
    if (fs.existsSync(full)) return (s.file = full);
    const compact = path.join(logsDir, 'transcript.jsonl');
    if (fs.existsSync(compact)) return (s.file = compact);
    return null;
  },

  peekTitle(s) {
    if (!s.sessionId) return null;
    const sum = cachedSummaries.get(s.sessionId);
    if (sum && sum.title) return sum.title;
    return readAnnotationTitle(s.sessionId);
  },

  remoteInfo() {
    return { remote: false, remoteUrl: null };
  },

  folders() {
    const out = [];
    try {
      const st = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
      for (const p of st.trustedWorkspaces || []) {
        try { if (fs.statSync(p).isDirectory()) out.push([p, Date.now() - 86400000]); } catch {}
      }
    } catch {}
    for (const r of cachedSummaries.values()) {
      try {
        const uris = JSON.parse(r.workspace_uris || '[]');
        for (const u of uris) {
          const p = decodeURIComponent(String(u).replace(/^file:\/\//, ''));
          if (fs.existsSync(p) && fs.statSync(p).isDirectory()) out.push([p, Date.parse(r.last_modified_time) || 0]);
        }
      } catch {}
    }
    return out;
  },

  buildLaunchArgs({ prompt, mode, resumeId }) {
    const args = ['--engine', 'antigravity'];
    if (mode && mode !== 'default') {
      const m = MODE_TO_CLI[mode];
      if (!m) throw new Error('Unknown permission mode ' + mode);
      args.push('--mode', m);
    }
    if (resumeId) args.push('--resume', resumeId);
    const text = String(prompt || '').replace(/\r\n?/g, '\n').trim();
    if (text) args.push('-i', text);
    return args;
  },

  ingestRecord(s, o) {
    const ms = o.created_at ? Date.parse(o.created_at) : null;
    if (ms) { s.firstMs = s.firstMs || ms; s.lastMs = ms; }
    if (!s.branch) {
      const b = getBranchAsync(s.cwd);
      if (b) s.branch = b;
    }
    if (!s._agyOpenTools) s._agyOpenTools = [];

    const ts = ms ? hms(ms) : '';
    const idx = o.step_index != null ? o.step_index : s.events.length;

    if (o.type === 'USER_INPUT' || o.type === 'SYSTEM_MESSAGE') {
      const rawContent = String(o.content || '');
      for (const sm of rawContent.matchAll(/sender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi)) {
        const ag = s.agents.find(a => a.agentId === sm[1] && a.status === 'running');
        if (ag) { ag.status = 'done'; ag.endMs = ms || s.lastMs; s.rev++; }
      }
      if (o.type === 'SYSTEM_MESSAGE') return;
      closeStaleOpenTools(s, ms);
      const text = extractUserRequest(o.content);
      if (!text) return;
      const origin = s.consoleTexts.has(text.trim()) ? 'console' : 'terminal';
      s.push({ kind: 'user', key: 'agy-u-' + idx, ts, at: ms, text, origin });
      s.unqueue(text);
      s.notePrs(text);
      return;
    }

    if (o.type === 'PLANNER_RESPONSE') {
      // Any tool calls from a previous PLANNER_RESPONSE batch have necessarily completed before the model responds again
      closeStaleOpenTools(s, ms);
      if (o.model && (!s.model || !s.model.includes(' '))) s.model = o.model;
      const tot = (o.input_tokens || 0) + (o.cache_read_tokens || 0) + (o.output_tokens || 0);
      if (tot > 0) s.context = tot;

      if (o.thinking && String(o.thinking).trim()) {
        s.push({ kind: 'thinking', key: 'agy-th-' + idx, msgId: 'agy-' + idx, ts, at: ms, seconds: null, text: String(o.thinking).trim() });
      }
      if (o.content && String(o.content).trim()) {
        const text = String(o.content).trim();
        s.push({ kind: 'assistant', key: 'agy-a-' + idx, msgId: 'agy-' + idx, ts, at: ms, text, engine: 'antigravity', engineLabel: 'Antigravity' });
        s.notePrs(text);
        s.progress.onText(text, ms);
      }
      if (Array.isArray(o.tool_calls)) {
        o.tool_calls.forEach((tc, k) => {
          const name = tc.name || 'tool';
          const rawArgs = unwrapArgs(tc.args);
          const input = {};
          for (const [ak, av] of Object.entries(rawArgs)) input[ak] = av;
          // Normalize canonical fields so Terrain's feed, map, rain, and diff UI work uniformly
          const fp = rawArgs.Path || rawArgs.TargetFile || rawArgs.DirectoryPath || rawArgs.SearchPath;
          if (fp) input.file_path = s.rel(String(fp));
          if (rawArgs.CommandLine) input.command = String(rawArgs.CommandLine);
          if (rawArgs.Query) input.pattern = String(rawArgs.Query);
          if (rawArgs.Pattern) input.pattern = String(rawArgs.Pattern);
          if (rawArgs.toolSummary) input.description = String(rawArgs.toolSummary);

          const id = `agy-tc-${idx}-${k}`;
          const tk = toolKind(name);
          const ev = s.push({
            kind: 'tool', key: id, id, name, toolKind: tk, ts, at: ms, ms, status: 'running', input: trimInput(input),
          });
          ev._rawArgs = rawArgs;
          s.toolIdx.set(id, s.events.length - 1);
          s._agyOpenTools.push(id);

          if (tk === 'bash' && input.command) { s.notePrCommand(input.command); s.noteCommandPaths(input.command); }
          const fk = FILE_TOOLS[name];
          if (fk && fp) s.touch(String(fp), fk);
          if (name === 'update_steps' && Array.isArray(rawArgs.steps)) {
            s.todos = rawArgs.steps.map(st => ({
              text: st.title || '',
              status: st.status === 'done' ? 'completed' : st.status === 'in_progress' ? 'in_progress' : 'pending',
            }));
          }
          if (name === 'ask_question' && Array.isArray(rawArgs.questions) && rawArgs.questions.length && s.hub) {
            s.pending = {
              id: ++s.hub.seq, kind: 'question', tool: 'ask_question', toolId: id,
              input: { questions: rawArgs.questions }, qIndex: 0, at: ms || Date.now(), seen: false,
            };
          }
          if (name === 'invoke_subagent' || (name === 'swarm' && rawArgs.action === 'add')) {
            const hintTxt = String(rawArgs.Prompt || rawArgs.brief || rawArgs.Role || '');
            const pm = hintTxt.match(/(?:^|[\s(`'"])((?:[\w.-]+\/)+[\w.-]*)/);
            const targetPath = pm ? s.rel(pm[1].replace(/[.,:;)`'"]+$/, '')) : null;
            s.agents.push({
              id: 'ag' + (s.agents.length + 1), toolId: id,
              type: rawArgs.TypeName || rawArgs.name || 'subagent',
              description: rawArgs.Role || rawArgs.name || clip(rawArgs.Prompt || rawArgs.brief || '', 60),
              targetPath,
              status: 'running', toolUses: 0, tokens: 0, seconds: 0, startMs: ms,
            });
          }
        });
      }
      return;
    }

    if (o.type === 'GENERIC' || o.type === 'TOOL_RESULT') {
      const toolId = s._agyOpenTools.shift();
      if (!toolId) return;
      const i = s.toolIdx.get(toolId);
      if (i == null) return;
      const ev = s.events[i];
      const { isErr, durationMs, result } = summarizeResult(ev, o.content, s);
      ev.status = isErr ? 'error' : 'ok';
      if (durationMs != null) ev.durationMs = durationMs;
      else if (ev.ms && ms && ms >= ev.ms) ev.durationMs = ms - ev.ms;
      ev.result = result;
      delete ev._rawArgs;
      s.notePrs(o.content);
      ev.rev++;
      s.mark(i);
      if (s.pending) {
        if (s.pending.toolId) {
          if (s.pending.toolId === ev.id) s.clearPending();
        } else if (s.pending.tool === ev.name) {
          // Only clear generic tool-name match if no other running call of the same tool is still open
          const stillOpen = (s._agyOpenTools || []).some(tid => {
            const ti = s.toolIdx.get(tid);
            const te = ti != null ? s.events[ti] : null;
            return te && te.status === 'running' && te.name === ev.name;
          });
          if (!stillOpen) s.clearPending();
        }
      }
      const ag = s.agents.find(a => a.toolId === ev.id);
      if (ag) {
        const cidM = !isErr && ev.name === 'invoke_subagent' && String(o.content || '').match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
        if (cidM) {
          ag.agentId = cidM[1];
        } else {
          ag.status = isErr ? 'failed' : 'done';
          ag.endMs = ms || s.lastMs;
        }
      }
    }
  },

  onHook(s, h, ctx) {
    // Subagents spawned inside the same `agy` process inherit CUI_WRAPPER_PID but have their own
    // conversationId. Never let a subagent hook hijack the parent session's sessionId, transcript, or busy/idle state!
    if (s.sessionId && h.conversationId && h.conversationId !== s.sessionId) {
      if (h.hookEventName === 'Stop') {
        const ag = s.agents.find(a => a.agentId === h.conversationId && a.status === 'running');
        if (ag) { ag.status = 'done'; ag.endMs = Date.now(); s.rev++; }
      }
      return {};
    }
    if (!s.sessionId && h.conversationId) s.setSessionId(h.conversationId);
    const tp = preferFullTranscript(h.transcriptPath);
    if (tp && tp !== s.file) switchTranscript(s, tp);
    if (h.modelName && h.modelName !== 'auto' && (!s.model || !s.model.includes(' '))) s.model = h.modelName;
    if (h.cwd && !s.branch) { const b = getBranchAsync(h.cwd); if (b) s.branch = b; }

    switch (h.hookEventName) {
      case 'SessionStart':
        s.rev++;
        return {};
      case 'PreInvocation': {
        s.clearPending();
        if (s.reg) s.reg.status = 'busy';
        s.engineSpin = { verb: 'Thinking', thinking: true, tool: false, since: (s.engineSpin && s.engineSpin.since) || Date.now() };
        const extra = [];
        const userText = String(h.lastUserInput || '').trim();
        if (userText) s.unqueue(userText);
        if (userText && ctx.takeInjection(userText)) {
          s.consoleTexts.add(userText);
          // Retag if already parsed from transcript before hook fired
          for (let i = s.events.length - 1; i >= Math.max(0, s.events.length - 20); i--) {
            const e = s.events[i];
            if (e.kind === 'user' && e.origin !== 'console' && e.text.trim() === userText) {
              e.origin = 'console'; e.rev++; s.mark(i); break;
            }
          }
          extra.push(CONSOLE_CONTEXT);
        }
        const pointer = ctx.consumePointer();
        if (pointer) extra.push(pointer);
        s.rev++;
        if (extra.length) {
          return { injectSteps: [{ systemMessage: { systemMessage: extra.join('\n\n') } }] };
        }
        return {};
      }
      case 'Stop':
        s.clearPending();
        closeStaleOpenTools(s, Date.now());
        s.engineSpin = null;
        if (s.reg) s.reg.status = 'idle';
        s.rev++;
        return {};
      default:
        s.rev++;
        return {};
    }
  },

  onStatus(s, j, viewers, port) {
    const cid = j.conversation_id || j.session_id;
    if (cid && cid !== s.sessionId) s.setSessionId(cid);
    const tp = preferFullTranscript(j.transcript_path);
    if (tp && tp !== s.file) switchTranscript(s, tp);
    if (j.conversation_title) s.title = j.conversation_title;
    if (j.version && s.reg) s.reg.version = j.version;
    if (j.model) {
      if (j.model.display_name || j.model.id) s.model = j.model.display_name || j.model.id;
      if (j.model.effort) s.effort = j.model.effort;
    }
    if (j.cycle_mode !== undefined) {
      s.permissionMode = MODE_FROM_CLI[j.cycle_mode] || 'default';
    } else if (!s.screen) {
      s.permissionMode = 'default';
    }
    if (j.agent_state && s.reg) {
      const nextSt = (j.agent_state === 'working' || j.agent_state === 'tool_use' || j.agent_state === 'reviewing') ? 'busy' : 'idle';
      const changedSt = s.reg.status !== nextSt;
      s.reg.status = nextSt;
      s.reg.provisional = false;
      if (j.agent_state === 'working') {
        s.engineSpin = { verb: 'Thinking', thinking: true, tool: false, since: (s.engineSpin && s.engineSpin.since) || Date.now() };
      } else if (j.agent_state === 'tool_use') {
        s.engineSpin = { verb: 'Running tool', thinking: false, tool: true, since: (s.engineSpin && s.engineSpin.since) || Date.now() };
      } else {
        s.engineSpin = null;
        if (j.agent_state === 'idle') closeStaleOpenTools(s, Date.now());
      }
      if (changedSt && s.hub) s.hub.listChanged();
    }
    // Reconcile locally-tracked queued messages once Antigravity is idle with zero pending inputs
    if (j.agent_state === 'idle' && !j.pending_input_count && s.queue.length) {
      const now = Date.now();
      const kept = s.queue.filter(q => now - q.at < 3000);
      if (kept.length !== s.queue.length) { s.queue = kept; s.rev++; }
    }
    if (!s.branch) { const b = getBranchAsync(s.cwd); if (b) s.branch = b; }

    // Surface tool confirmation / ask_question prompts via statusLine (enriched with transcript tool call + screen box)
    const hadPending = !!(s.pending && !s.pending.answered);
    if (j.tool_confirmation_pending) {
      s.poll();
      if (s.refreshScreen) s.refreshScreen(false);
      // Collect all running tools in the current turn (chronological order)
      const runningTools = [];
      for (let i = s.events.length - 1; i >= Math.max(0, s.events.length - 20); i--) {
        const e = s.events[i];
        if (e.kind === 'user') break;
        if (e.kind === 'tool' && e.status === 'running') runningTools.unshift(e);
      }
      // Match against on-screen dialog text when multiple parallel tool calls are running
      const scrText = String((s.dialog && s.dialog.text) || '').toLowerCase().replace(/\s+/g, ' ');
      let liveTool = null;
      if (runningTools.length > 1 && scrText) {
        liveTool = runningTools.find(e => {
          const inp = e.input || {};
          const cand = String(inp.command || inp.CommandLine || inp.file_path || inp.Path || inp.TargetFile || '').toLowerCase().replace(/\s+/g, ' ').trim();
          if (!cand) return false;
          const firstLine = cand.split('\n')[0].slice(0, 48).trim();
          return firstLine.length >= 6 && scrText.includes(firstLine);
        }) || null;
      }
      if (!liveTool && runningTools.length) {
        liveTool = runningTools.find(e => e.name === 'ask_question')
          || runningTools.find(e => e._rawArgs && (e._rawArgs.BypassSandbox === true || e._rawArgs.BypassSandbox === 'true'))
          || runningTools[0];
      }
      if (liveTool && liveTool.name === 'ask_question') {
        const qs = (liveTool._rawArgs && liveTool._rawArgs.questions) || (liveTool.input && liveTool.input.questions) || [];
        if ((!s.pending || s.pending.kind !== 'question' || s.pending.toolId !== liveTool.id) && qs.length) {
          s.pending = {
            id: ++s.hub.seq, kind: 'question', tool: 'ask_question', toolId: liveTool.id,
            input: { questions: qs }, qIndex: 0, at: liveTool.at || Date.now(), seen: false,
          };
        }
      } else {
        // Re-arm pending if the previous one was already answered and a SECOND command (or stuck dialog)
        // is now waiting for confirmation.
        const curDlgSig = s.dialog ? JSON.stringify([s.dialog.title, s.dialog.text, (s.dialog.options || []).map(o => o.label)]) : null;
        const answeredStale = !!(s.pending && s.pending.answered && (
          (liveTool && s.pending.toolId && liveTool.id !== s.pending.toolId)
          || (curDlgSig && s.pending.answeredSig && curDlgSig !== s.pending.answeredSig)
          || (Date.now() - s.pending.answered > 2000)
        ));
        if (!s.pending || answeredStale) {
          s.pending = {
            id: ++s.hub.seq,
            kind: 'permission',
            tool: liveTool ? liveTool.name : 'tool_confirmation',
            toolId: liveTool ? liveTool.id : null,
            toolKind: liveTool ? liveTool.toolKind : null,
            input: liveTool ? Object.assign({}, liveTool.input) : {},
            suggestions: [],
            mode: s.permissionMode || 'default',
            at: Date.now(),
            seen: !!s.dialog,
            defaultOptions: [{ key: 'y', label: 'Allow (y)' }, { key: 'n', label: 'Deny (n)' }],
          };
        } else if (s.pending.kind === 'permission' && !s.pending.answered && liveTool && (s.pending.tool === 'tool_confirmation' || !Object.keys(s.pending.input || {}).length || (s.pending.toolId && liveTool.id !== s.pending.toolId))) {
          s.pending.tool = liveTool.name;
          s.pending.toolId = liveTool.id;
          s.pending.toolKind = liveTool.toolKind;
          s.pending.input = Object.assign({}, liveTool.input);
        }
      }
    } else if (s.pending && s.pending.defaultOptions) {
      s.clearPending();
      if (s.refreshScreen) s.refreshScreen(false);
    }
    const hasPending = !!(s.pending && !s.pending.answered);
    if (hadPending !== hasPending && s.hub) {
      s.hub.changedNow(s);
      s.hub.listChangedNow();
    }

    // Normalize Antigravity statusLine into Terrain's canonical status shape
    const cw = j.context_window || {};
    const rateLimits = {};
    if (j.quota && typeof j.quota === 'object') {
      const valid = Object.entries(j.quota).filter(([, v]) => v && !v.disabled && v.remaining_fraction != null);
      const modelStr = String((j.model && (j.model.id || j.model.display_name)) || s.model || '');
      const wantPrefix = /claude|anthropic|gpt|openai|\bo[134]\b/i.test(modelStr) ? '3p' : 'gemini';
      const isActive = ([, v]) => v.remaining_fraction < 1 || (v.reset_in_seconds != null && v.reset_in_seconds > 0);
      const pick = (winRe) => {
        const pref = valid.find(([k]) => k.toLowerCase().startsWith(wantPrefix) && winRe.test(k));
        if (pref && isActive(pref)) return pref;
        const anyAct = valid.find(([k, v]) => winRe.test(k) && isActive([k, v]));
        if (anyAct) return anyAct;
        return pref || valid.find(([k]) => winRe.test(k)) || null;
      };
      const fmtQuota = (entry, fallbackLabel) => {
        if (!entry) return null;
        const [key, q] = entry;
        const fam = key.toLowerCase().startsWith('gemini') ? 'Gemini' : key.toLowerCase().startsWith('3p') ? '3P' : '';
        const win = /5h|session/i.test(key) ? '5h' : /week|7d/i.test(key) ? '7d' : fallbackLabel;
        const resetMs = q.reset_in_seconds > 0
          ? Date.now() + q.reset_in_seconds * 1000
          : (q.reset_time && !/^1970-01-01/.test(String(q.reset_time)) ? Date.parse(q.reset_time) : null);
        return {
          label: fam ? `${fam} ${win}` : fallbackLabel,
          used_percentage: Math.max(0, Math.min(100, (1 - q.remaining_fraction) * 100)),
          resets_at: resetMs && Number.isFinite(resetMs) ? resetMs : null,
        };
      };
      const sPick = pick(/5h|session|hour/i);
      const wPick = pick(/week|7d/i);
      const sLim = fmtQuota(sPick || valid[0], '5-hour window');
      const wLim = fmtQuota(wPick || (valid[1] !== sPick ? valid[1] : null), 'Weekly');
      if (sLim) rateLimits.session = sLim;
      if (wLim) rateLimits.weekly = wLim;
    }
    s.status = {
      model: j.model,
      context_window: cw,
      cost: j.cost && j.cost.total_usd != null ? { total_cost_usd: j.cost.total_usd } : undefined,
      rate_limits: rateLimits,
      raw: j,
    };
    s.rev++;

    const pct = cw.used_percentage != null ? Math.round(cw.used_percentage) : null;
    const cost = j.cost && j.cost.total_usd != null ? '$' + j.cost.total_usd.toFixed(2) : null;
    return `${this.theme.ansi}◆ terrain\x1b[0m\x1b[38;5;245m${viewers ? ' · console open' : ' · console on :' + port}${pct != null ? ' · ctx ' + pct + '%' : ''}${cost ? ' · ' + cost : ''}\x1b[0m`;
  },

  extractHookSessionId(h) { return h.conversationId || h.session_id || null; },
  extractStatusSessionId(j) { return j.conversation_id || j.session_id || null; },

  listMcp(cwd) {
    const out = [];
    const readFile = (p, scope) => {
      const j = readJson(p);
      const map = (j && j.mcpServers && typeof j.mcpServers === 'object') ? j.mcpServers : {};
      for (const [name, cfg] of Object.entries(map)) {
        const item = normalizeMcpEntry(name, cfg, scope, p);
        if (item) out.push(item);
      }
    };
    readFile(AGY_MCP_GLOBAL, 'global');
    if (cwd) readFile(path.join(cwd, '.agents', 'mcp_config.json'), 'project');
    return out;
  },

  addMcp(cwd, body) {
    const spec = validateMcpInput(body);
    const file = spec.scope === 'project' && cwd ? path.join(cwd, '.agents', 'mcp_config.json') : AGY_MCP_GLOBAL;
    const cur = readJson(file) || {};
    if (!cur.mcpServers || typeof cur.mcpServers !== 'object') cur.mcpServers = {};
    if (spec.transport === 'http') {
      const entry = { serverUrl: spec.url };
      if (Object.keys(spec.headers).length) entry.headers = spec.headers;
      cur.mcpServers[spec.name] = entry;
    } else {
      const entry = { command: spec.command, args: spec.args };
      if (Object.keys(spec.env).length) entry.env = spec.env;
      cur.mcpServers[spec.name] = entry;
    }
    writeJsonAtomic(file, cur, spec.scope === 'project' ? 0o644 : 0o600);
    return this.listMcp(cwd);
  },

  toggleMcp(cwd, { name, scope, disabled }) {
    const file = scope === 'project' && cwd ? path.join(cwd, '.agents', 'mcp_config.json') : AGY_MCP_GLOBAL;
    const cur = readJson(file);
    if (!cur || !cur.mcpServers || !cur.mcpServers[name]) throw new Error(`MCP server "${name}" not found.`);
    if (disabled) cur.mcpServers[name].disabled = true;
    else delete cur.mcpServers[name].disabled;
    writeJsonAtomic(file, cur, scope === 'project' ? 0o644 : 0o600);
    return this.listMcp(cwd);
  },

  removeMcp(cwd, { name, scope }) {
    const file = scope === 'project' && cwd ? path.join(cwd, '.agents', 'mcp_config.json') : AGY_MCP_GLOBAL;
    const cur = readJson(file);
    if (!cur || !cur.mcpServers || !cur.mcpServers[name]) throw new Error(`MCP server "${name}" not found.`);
    delete cur.mcpServers[name];
    writeJsonAtomic(file, cur, scope === 'project' ? 0o644 : 0o600);
    return this.listMcp(cwd);
  },

  // Inspect tracked subagents' transcript tails (cached by mtimeMs) to recover the exact full
  // command/args for any subagent whose last step is an unanswered tool call waiting for approval.
  inspectPendingSubagents(s) {
    if (!s || !Array.isArray(s.agents) || !s.agents.length) return [];
    if (!this._subTailCache) this._subTailCache = new Map();
    const out = [];
    for (const ag of s.agents) {
      if (!ag.agentId || ag.status === 'killed') continue;
      const logsDir = path.join(BRAIN_DIR, ag.agentId, '.system_generated', 'logs');
      const full = path.join(logsDir, 'transcript_full.jsonl');
      const compact = path.join(logsDir, 'transcript.jsonl');
      const file = fs.existsSync(full) ? full : (fs.existsSync(compact) ? compact : null);
      if (!file) continue;
      let st;
      try { st = fs.statSync(file); } catch { continue; }
      const cached = this._subTailCache.get(ag.agentId);
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        if (cached.pending) out.push(cached.pending);
        continue;
      }
      let pending = null;
      try {
        const readLen = Math.min(st.size, 32768);
        const buf = Buffer.alloc(readLen);
        const fd = fs.openSync(file, 'r');
        try { fs.readSync(fd, buf, 0, readLen, Math.max(0, st.size - readLen)); } finally { fs.closeSync(fd); }
        const lines = buf.toString('utf8').split('\n').filter(Boolean);
        let last = null;
        for (let k = lines.length - 1; k >= 0; k--) {
          try { last = JSON.parse(lines[k]); break; } catch {}
        }
        if (last && last.type === 'PLANNER_RESPONSE' && Array.isArray(last.tool_calls) && last.tool_calls.length) {
          const tc = last.tool_calls.find(c => {
            const a = unwrapArgs(c.args);
            return a.BypassSandbox === true || a.BypassSandbox === 'true';
          }) || last.tool_calls[last.tool_calls.length - 1];
          const raw = unwrapArgs(tc.args);
          const name = tc.name || 'tool';
          pending = {
            agentId: ag.agentId,
            role: ag.description || ag.type || 'Subagent',
            type: ag.type || '',
            tool: name,
            toolKind: toolKind(name),
            command: String(raw.CommandLine || raw.Path || raw.TargetFile || raw.Url || ''),
            description: String(raw.toolSummary || raw.Description || ''),
            bypassSandbox: raw.BypassSandbox === true || raw.BypassSandbox === 'true',
            at: last.created_at ? Date.parse(last.created_at) : st.mtimeMs,
          };
        }
      } catch {}
      this._subTailCache.set(ag.agentId, { mtimeMs: st.mtimeMs, size: st.size, pending });
      if (pending) out.push(pending);
    }
    return out;
  },
};
