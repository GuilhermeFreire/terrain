// Live progress for the console's progress pane (進捗): bars parsed from what a session's programs print, and live
// counts for the subagents it runs.
//
// It reads only files the session itself points at, each from where it last stopped, a bounded amount per tick, and
// only while the hub polls the session (someone is viewing it, or the console can drive it):
//   a background shell's output   its tool result says "Output is being written to: <path>" (stdout and stderr
//                                 together); the same for background shells a subagent starts
//   a log Claude links            [▰ Title](path/to/run.log) in a reply, for a job the console didn't see start
//   a subagent's transcript       <transcript dir>/<session id>/subagents/agent-<id>.jsonl: by the agent's id, or,
//                                 while a foreground agent runs, by the toolUseId in its .meta.json
//
// What counts as progress in a file:
//   tqdm's own lines   " 45%|████▌     | 450/1000 [00:12<00:15, 36.5it/s]" and "Epoch 2: 450it [00:12, 36.5it/s]",
//                      including the carriage-return redraws tqdm writes between newlines
//   the line protocol  "PROGRESS [id] <done>/<total> [label…]", "PROGRESS [id] <pct>% [label…]" and
//                      "PROGRESS [id] done|failed [message…]"; total may be "?", anything may come before PROGRESS
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { StringDecoder } from 'node:string_decoder';

const HOME = os.homedir();
const TAIL = 256 << 10;          // a first read (or one that fell far behind) starts this far from the end
const CHUNK = 1 << 20;           // bytes read from one output file per tick
const AGENT_CHUNK = 4 << 20;     // a subagent's transcript is read whole, to count its tool calls
const LINE_MAX = 1 << 20;        // longer transcript lines (big tool results) are skipped
const MAX_SOURCES = 12, MAX_BARS = 8, REPORT_MS = 1000, QUIET_MS = 120000;
const ANSI = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
const SI = { '': 1, k: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15 };
const TQ = /^(?:(.*?):\s+)?\s*(\d{1,3})%\|[^|]*\|\s*([\d.]+[kMGTP]?)\/([\d.]+[kMGTP]?)\s*\[([\d:]+)<([\d:]+|\?),\s*([^,\]]*)(?:,\s*([^\]]*))?\]/;
const TQN = /^(?:(.*?):\s+)?\s*([\d.]+[kMGTP]?)([A-Za-z]*)\s+\[([\d:]+),\s*([^,\]]*\/[^,\]]*)(?:,\s*([^\]]*))?\]\s*$/;
const LINK_RE = /\[▰\s*([^\]]+?)\s*\]\(([^)\s]+)\)/g;
const OUT_RE = /Output is being written to:\s*(\S+)/;
const VAL_RE = /^(?:(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?|\?)|(\d+(?:\.\d+)?)%|(done|failed))$/i;

const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n) + '…' : s; };
const tilde = p => p && p.startsWith(HOME) ? '~' + p.slice(HOME.length) : p;
const si = s => { const m = String(s).match(/^([\d.]+)([kMGTP]?)$/); return m ? parseFloat(m[1]) * SI[m[2]] : NaN; };
const secs = s => /^\d+(:\d+){1,2}$/.test(s || '') ? s.split(':').reduce((a, x) => a * 60 + +x, 0) : null;
const textOf = c => typeof c === 'string' ? c : Array.isArray(c) ? c.map(b => b.type === 'text' ? b.text : '').join('\n') : '';
const readJson = p => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
const parse = l => { try { return JSON.parse(l); } catch { return null; } };
const fmtRate = r => r >= 1 ? (r >= 100 ? Math.round(r) : r.toFixed(r >= 10 ? 1 : 2)) + 'it/s' : (1 / r).toFixed(1 / r >= 10 ? 0 : 2) + 's/it';
function readAt(file, from, len) {
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(file, 'r');
  try { return buf.subarray(0, fs.readSync(fd, buf, 0, len, from)); } finally { fs.closeSync(fd); }
}
// quoted code is shown, not meant: fenced blocks and inline code spans
const stripCode = t => String(t).replace(/^\s*```[\s\S]*?(^\s*```|(?![\s\S]))/gm, '').replace(/`[^`\n]*`/g, '');
const toolLabel = b => {
  const i = b.input || {};
  const what = i.description || (i.file_path && path.basename(String(i.file_path))) || i.pattern || i.url || i.query || (i.command && String(i.command).split('\n')[0]) || '';
  return clip(b.name + (what ? ' · ' + what : ''), 80);
};

// one progress line, or null: { kind: 'tqdm'|'line', id, label, done, total, pct, status, … }
export function parseLine(raw) {
  const s = String(raw).replace(ANSI, '').trim();
  if (!s || s.length > 2000) return null;
  const k = s.indexOf('PROGRESS');
  if (k >= 0 && (k === 0 || /[\s\]>|:]/.test(s[k - 1])) && /^\s/.test(s.slice(k + 8))) {
    const t = s.slice(k + 8).trim().replace(/(\d)\s*\/\s*(\d|\?)/, '$1/$2').split(/\s+/);
    const hasId = !VAL_RE.test(t[0]);
    const v = ((hasId ? t[1] : t[0]) || '').match(VAL_RE);
    if (v) {
      const id = hasId ? t[0] : '', label = t.slice(hasId ? 2 : 1).join(' ');
      if (v[4]) return { kind: 'line', id, label, status: v[4].toLowerCase() };
      if (v[3] != null) return { kind: 'line', id, label, done: +v[3], total: 100, pct: Math.min(100, +v[3]), pctOnly: true, status: 'running' };
      const done = +v[1], total = v[2] === '?' ? null : +v[2];
      return { kind: 'line', id, label, done, total, pct: total ? Math.min(100, done / total * 100) : null, status: 'running' };
    }
  }
  if (s.includes('%|')) {
    const m = s.match(TQ);
    if (m) {
      const done = si(m[3]), total = si(m[4]);
      return { kind: 'tqdm', id: m[1] || '', label: m[1] || '', done, total, pct: total ? Math.min(100, done / total * 100) : +m[2],
        elapsed: secs(m[5]), eta: secs(m[6]), rate: /^\?/.test(m[7]) ? null : m[7].trim(), note: m[8] ? m[8].trim() : '', status: 'running' };
    }
  }
  if (s.includes(' [')) {
    const m = s.match(TQN);
    if (m) return { kind: 'tqdm', id: m[1] || '', label: m[1] || '', done: si(m[2]), total: null, pct: null, unit: m[3],
      elapsed: secs(m[4]), eta: null, rate: /^\?/.test(m[5]) ? null : m[5].trim(), note: m[6] ? m[6].trim() : '', status: 'running' };
  }
  return null;
}

// what one session's programs and subagents are showing; every entry point is guarded, so a surprise in a file
// can never take the console down
export class Progress {
  constructor(session) {
    this.s = session;
    this.sources = new Map();   // file -> source
    this.tails = new Map();     // subagent tool-use id -> its transcript tail
    this.metas = new Map();     // subagents/*.meta.json name -> toolUseId
    this.metaAt = 0; this.seq = 0; this.dirty = 0; this.reportedAt = 0;
  }

  guard(name, fn) {
    try { return fn(); } catch (e) { if (!this.warned) { this.warned = true; console.error(`[cui] progress (${name}):`, e.message); } return false; }
  }

  // --- what the hub tells it ---
  onToolResult(ev, b, tur) {
    this.guard('tool result', () => {
      if (ev.name !== 'Bash' || b.is_error) return;
      const m = textOf(b.content).match(OUT_RE);
      if (!m) return;
      const input = ev.input || {};
      this.addSource({ file: m[1].replace(/\.$/, ''), kind: 'bash', title: input.description || String(input.command || '').split('\n')[0], command: input.command,
        toolId: ev.id, taskId: tur && tur.backgroundTaskId, startMs: ev.ms });
    });
  }

  onText(text, at) {
    this.guard('link', () => {
      if (!text || text.indexOf('▰') < 0) return;
      for (const m of stripCode(text).matchAll(LINK_RE)) {
        let p = m[2].replace(/^file:\/\//, '');
        if (/^[a-z]+:/i.test(p)) continue;
        try { p = decodeURIComponent(p); } catch {}
        p = p.replace(/^~(?=\/)/, HOME);
        if (!path.isAbsolute(p)) p = path.resolve(this.s.cwd || HOME, p);
        this.addSource({ file: p, kind: 'log', title: m[1].replace(/\*\*|`/g, ''), startMs: at });
      }
    });
  }

  // a <task-notification>: a background shell or a subagent finished (or a subagent paused on its own background work)
  onNotification(text, atMs) {
    this.guard('notification', () => {
      const get = t => (String(text).match(new RegExp(`<${t}>([\\s\\S]*?)</${t}>`)) || [])[1] || '';
      const id = get('task-id'), toolId = get('tool-use-id'), status = get('status'), summary = get('summary');
      if (!status) return;
      const st = /fail|error|kill/i.test(status) ? 'failed' : /waiting on its own background work/i.test(summary) ? 'waiting' : 'done';
      const at = atMs || this.s.lastMs || Date.now();
      const ag = this.s.agents.find(a => (id && a.agentId === id) || (toolId && a.toolId === toolId));
      if (ag) {
        if (ag.status !== st) { ag.status = st; this.dirty = 2; }
        if (st === 'waiting') ag.waitAt = at; else ag.endMs = ag.endMs || at;
        const n = t => { const v = get(t); return v && /^\d+$/.test(v) ? +v : null; };
        if (n('subagent_tokens') != null) ag.tokens = n('subagent_tokens');
        if (n('tool_uses') != null) ag.toolUses = n('tool_uses');
        if (n('duration_ms') != null) ag.seconds = Math.round(n('duration_ms') / 1000);
      }
      const bg = this.s.bg.find(x => (id && x.id === id) || (toolId && x.toolId === toolId));
      if (bg && bg.status !== (st === 'failed' ? 'failed' : 'done')) { bg.status = st === 'failed' ? 'failed' : 'done'; bg.endMs = bg.endMs || at; }
      for (const src of this.sources.values()) {
        if (!((id && src.taskId === id) || (toolId && src.toolId === toolId))) continue;
        const ss = st === 'failed' ? (/kill/i.test(status) ? 'killed' : 'failed') : 'done';
        if (src.status !== ss) { src.status = ss; src.endMs = src.endMs || at; this.dirty = 2; }
      }
    });
  }

  addSource(o) {
    if (!o.file || !path.isAbsolute(o.file)) return;
    const src = this.sources.get(o.file);
    if (src) {
      if (o.title) src.title = clip(o.title, 120);
      if (o.kind === 'log' && o.startMs > src.startMs) src.startMs = o.startMs;
      Object.assign(src, { toolId: src.toolId || o.toolId, taskId: src.taskId || o.taskId });
      this.dirty = 2;
      return;
    }
    this.sources.set(o.file, { file: o.file, kind: o.kind, title: clip(o.title || path.basename(o.file), 120), command: clip(o.command || '', 300),
      toolId: o.toolId || null, taskId: o.taskId || null, owner: o.owner || null, startMs: o.startMs || Date.now(), endMs: null, status: null,
      offset: -1, reads: 0, late: false, partial: '', dec: null, bars: new Map(), last: '', mtime: 0, missing: false, seq: ++this.seq });
    this.dirty = 2;
    // keep the newest few: finished sources that never showed progress go first, then the oldest finished ones
    if (this.sources.size > MAX_SOURCES) {
      const all = [...this.sources.values()];
      const drop = all.filter(x => x.status && !x.bars.size)[0] || all.filter(x => x.status)[0] || all[0];
      this.sources.delete(drop.file);
    }
  }

  // --- reading ---
  poll() {
    return this.guard('poll', () => {
      const now = Date.now();
      for (const src of this.sources.values()) this.read(src);
      const live = this.s.agents.filter(a => a.status === 'running' || a.status === 'waiting');
      if (live.some(a => !a.agentId && !(this.tails.get(a.toolId) || {}).file) && now - this.metaAt > 1500) { this.metaAt = now; this.scanMetas(); }
      for (const a of live) this.tailAgent(a);
      for (const id of this.tails.keys()) if (!live.some(a => a.toolId === id)) this.tails.delete(id);
      if (this.dirty === 2 || (this.dirty && now - this.reportedAt >= REPORT_MS)) { this.dirty = 0; this.reportedAt = now; return true; }
      return false;
    });
  }

  read(src) {
    if (src.settled) return;
    let st;
    try { st = fs.statSync(src.file); } catch { if (!src.missing) { src.missing = true; this.dirty = 2; } return; }
    if (src.missing) { src.missing = false; this.dirty = 2; }
    if (!st.isFile()) return;
    if (st.mtimeMs !== src.mtime) { src.mtime = st.mtimeMs; if (src.kind === 'log') this.dirty = this.dirty || 1; }
    if (st.size < src.offset) src.offset = -1;  // rewritten from the start
    // a finished job read to its end is never read again
    if (st.size === src.offset) { if (src.kind !== 'log' && this.statusOf(src) !== 'running') src.settled = true; return; }
    let from = src.offset, skipFirst = false;
    // only the latest state matters: a first read, or a reader far behind, starts near the end
    if (from < 0 || st.size - from > CHUNK * 4) { from = Math.max(0, st.size - TAIL); skipFirst = from > 0; src.partial = ''; src.dec = null; }
    const buf = readAt(src.file, from, Math.min(st.size - from, CHUNK));
    src.offset = from + buf.length;
    if (!src.dec) src.dec = new StringDecoder('utf8');
    const segs = (src.partial + src.dec.write(buf)).split(/\r\n|\r|\n/);
    if (skipFirst) segs.shift();
    src.partial = segs.pop().slice(-8192);
    // bars already there when the console first reads a job it saw start a while ago: when they began is unknown
    src.late = src.reads++ === 0 && Date.now() - src.startMs > 5000;
    for (const seg of segs) this.feed(src, seg, st.mtimeMs, false);
    // tqdm writes each redraw as "\r" + the bar, so the text after the last \r is the bar as it stands now
    if (src.partial) this.feed(src, src.partial, st.mtimeMs, true);
  }

  feed(src, seg, at, tentative) {
    const p = parseLine(seg);
    if (!p) {
      const raw = seg.replace(ANSI, '');
      // tqdm clears a bar it doesn't leave (leave=False) by overwriting it with spaces; the console drops it too
      if (!tentative && raw.length >= 4 && !raw.trim()) {
        if (src.bars.delete(src.lastTq)) this.dirty = 2;
        return;
      }
      const l = tentative ? '' : raw.trim();
      if (l && l !== src.last) { src.last = clip(l, 200); if (src.bars.size || src.kind === 'log') this.dirty = this.dirty || 1; }
      return;
    }
    if (tentative && p.kind !== 'tqdm') return;
    const key = (p.kind === 'tqdm' ? 't:' : 'p:') + p.id;
    if (p.kind === 'tqdm') src.lastTq = key;
    let b = src.bars.get(key);
    if (!b) {
      b = { key, kind: p.kind, label: '', done: 0, total: null, pct: null, firstAt: at, seenAt: at, samples: [], status: 'running', note: '', late: src.late, seq: ++this.seq };
      src.bars.set(key, b);
      this.dirty = 2;
      if (src.bars.size > MAX_BARS) { const old = [...src.bars.values()].sort((x, y) => (x.status === 'running') - (y.status === 'running') || x.seq - y.seq)[0]; src.bars.delete(old.key); }
    }
    const was = b.status;
    if (p.status === 'done' || p.status === 'failed') {
      if (p.label) b.note = p.label;
      if (p.status === 'done') { if (b.total) b.done = b.total; b.pct = 100; }
      b.status = p.status;
    } else {
      if (p.label) b.label = p.label;
      if (p.done < b.done) b.samples = [];
      Object.assign(b, { done: p.done, total: p.total, pct: p.pct, pctOnly: !!p.pctOnly, unit: p.unit || '' });
      b.status = b.total && b.done >= b.total ? 'done' : 'running';
      if (p.kind === 'tqdm') Object.assign(b, { elapsed0: p.elapsed, eta0: p.eta, rate: p.rate, note: p.note });
      else {
        const last = b.samples[b.samples.length - 1];
        if (!last || at > last[0]) b.samples.push([at, p.done]);
        while (b.samples.length > 2 && (b.samples.length > 30 || at - b.samples[0][0] > 60000)) b.samples.shift();
      }
    }
    b.seenAt = at;
    this.dirty = b.status !== was ? 2 : this.dirty || 1;
  }

  // a subagent's own transcript: its tool calls so far, its context size, what it's doing now, and background
  // shells it starts (shown as its jobs)
  subDir() { return this.s.file && this.s.sessionId ? path.join(path.dirname(this.s.file), this.s.sessionId, 'subagents') : null; }
  scanMetas() {
    const dir = this.subDir();
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return; }
    for (const n of names) if (n.endsWith('.meta.json') && !this.metas.has(n)) { const m = readJson(path.join(dir, n)); if (m) this.metas.set(n, m.toolUseId || null); }
  }
  agentFile(ag) {
    const dir = this.subDir();
    if (!dir) return null;
    if (ag.agentId) { const f = path.join(dir, `agent-${ag.agentId}.jsonl`); return fs.existsSync(f) ? f : null; }
    for (const [n, id] of this.metas) if (id === ag.toolId) return path.join(dir, n.slice(0, -'.meta.json'.length) + '.jsonl');
    return null;
  }

  tailAgent(ag) {
    let t = this.tails.get(ag.toolId);
    if (!t) this.tails.set(ag.toolId, (t = { file: null, offset: 0, partial: '', skip: false, dec: new StringDecoder('utf8'), tools: 0, tokens: 0, last: '', inputs: new Map() }));
    if (!t.file && !(t.file = this.agentFile(ag))) return;
    let size;
    try { size = fs.statSync(t.file).size; } catch { return; }
    if (size <= t.offset) return;
    const buf = readAt(t.file, t.offset, Math.min(size - t.offset, AGENT_CHUNK));
    t.offset += buf.length;
    let text = t.partial + t.dec.write(buf);
    if (t.skip) { const nl = text.indexOf('\n'); if (nl < 0) { t.partial = ''; return; } text = text.slice(nl + 1); t.skip = false; }
    const lines = text.split('\n');
    t.partial = lines.pop();
    if (t.partial.length > LINE_MAX) { t.partial = ''; t.skip = true; }
    let seen = 0;
    for (const line of lines) if (line && line.length <= LINE_MAX) seen = Math.max(seen, this.agentLine(ag, t, line) || 0);
    // an agent that paused on its own background work carries on by itself once that work reports
    if (ag.status === 'waiting' && seen > (ag.waitAt || 0)) { ag.status = 'running'; this.dirty = 2; }
    if (seen && ag.status === 'running') {
      Object.assign(ag, { toolUses: t.tools, tokens: t.tokens, lastTool: t.last });
      this.dirty = this.dirty || 1;
    }
  }

  // an assistant record returns its time, so the caller knows the agent was working then
  agentLine(ag, t, line) {
    // request records carry whole conversations (earlier replies too): skip them unread
    if (line.startsWith('{"type":"api-request') || line.startsWith('{"type":"data-flow')) return 0;
    if (line.slice(0, 800).includes('"role":"assistant"')) {
      const o = parse(line);
      if (!o || o.type !== 'assistant') return 0;
      const m = o.message || {};
      for (const b of m.content || []) {
        if (b.type !== 'tool_use') continue;
        t.tools++;
        if (b.name !== 'SubagentHandback') t.last = toolLabel(b);
        t.inputs.set(b.id, b.input || {});
        if (t.inputs.size > 300) t.inputs.delete(t.inputs.keys().next().value);
      }
      const u = m.usage;
      if (u && m.model !== '<synthetic>') t.tokens = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.output_tokens || 0);
      return (o.timestamp && Date.parse(o.timestamp)) || 1;
    }
    if (!line.includes('Output is being written to:') && !line.includes('<task-notification>')) return 0;
    const o = parse(line);
    if (!o) return 0;
    const c = o.message && o.message.content;
    if (o.type === 'user' && Array.isArray(c)) for (const b of c) {
      const inp = b.type === 'tool_result' && !b.is_error && t.inputs.get(b.tool_use_id), m = inp && inp.command && textOf(b.content).match(OUT_RE);
      if (m) this.addSource({ file: m[1].replace(/\.$/, ''), kind: 'bash', title: inp.description || String(inp.command).split('\n')[0], command: inp.command,
        toolId: b.tool_use_id, taskId: o.toolUseResult && o.toolUseResult.backgroundTaskId, owner: ag.id, startMs: o.timestamp ? Date.parse(o.timestamp) : Date.now() });
    }
    const note = o.type === 'queue-operation' ? o.content : o.type === 'user' && typeof c === 'string' ? c : '';
    if (typeof note === 'string' && note.startsWith('<task-notification>')) this.onNotification(note, o.timestamp && Date.parse(o.timestamp));
    return 0;
  }

  // --- for the page ---
  statusOf(src) {
    if (src.status) return src.status;
    if (src.kind === 'log') return src.bars.size && [...src.bars.values()].every(b => b.status !== 'running') ? 'done' : src.mtime && Date.now() - src.mtime > QUIET_MS ? 'quiet' : 'running';
    const bg = src.toolId && this.s.bg.find(x => x.toolId === src.toolId);
    if (bg && (bg.status === 'done' || bg.status === 'failed')) return bg.status;
    const ag = src.owner && this.s.agents.find(a => a.id === src.owner);
    return ag && (ag.status === 'done' || ag.status === 'failed') ? 'stopped' : 'running';
  }

  view() {
    return this.guard('view', () => {
      const now = Date.now(), jobs = [];
      for (const src of this.sources.values()) {
        if (!src.bars.size && src.kind !== 'log') continue;
        const st = this.statusOf(src), on = st === 'running' || st === 'quiet';
        const end = on ? now : src.endMs || src.mtime || now;
        jobs.push({ key: src.file, title: src.title, kind: src.kind, owner: src.owner, command: src.command, file: tilde(src.file), status: st, at: src.startMs,
          elapsed: src.kind === 'log' ? null : Math.max(0, Math.round((end - src.startMs) / 1000)), last: src.last, missing: src.missing,
          quiet: on && src.mtime ? Math.round((now - src.mtime) / 1000) : null,
          bars: [...src.bars.values()].sort((x, y) => x.seq - y.seq).map(b => {
            // a bar still running when its job ended: failed with it, done with it if it had no total, or stopped short
            const bs = b.status !== 'running' ? b.status : on ? 'running' : st === 'failed' || st === 'killed' ? 'failed' : b.total == null ? 'done' : 'stopped';
            const run = bs === 'running', since = Math.max(0, (now - b.seenAt) / 1000);
            let elapsed, eta, rate;
            if (b.kind === 'tqdm') { elapsed = b.elapsed0 != null ? b.elapsed0 + (run ? since : 0) : null; eta = run && b.eta0 != null ? Math.max(0, b.eta0 - since) : null; rate = b.rate; }
            else {
              const S = b.samples, r = S.length > 1 && S[S.length - 1][0] - S[0][0] >= 2000 ? (S[S.length - 1][1] - S[0][1]) / ((S[S.length - 1][0] - S[0][0]) / 1000) : null;
              elapsed = b.late ? null : ((run ? now : b.seenAt) - b.firstAt) / 1000;
              rate = r > 0 && !b.pctOnly ? fmtRate(r) : null;
              eta = run && r > 0 && b.total ? Math.max(0, (b.total - b.done) / r - since) : null;
            }
            return { key: b.key, id: b.key.slice(2), kind: b.kind, label: b.label, done: b.done, total: b.total, pct: b.pct, pctOnly: !!b.pctOnly, unit: b.unit || '', status: bs,
              note: b.note, rate, elapsed: elapsed == null ? null : Math.round(elapsed), eta: eta == null ? null : Math.round(eta), ago: Math.round(since) };
          }) });
      }
      return { jobs };
    }) || { jobs: [] };
  }
}
