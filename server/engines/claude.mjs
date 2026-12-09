// Claude Code engine adapter for Terrain.
// Preserves all existing Claude Code discovery, transcript parsing, hook handling, status-line,
// and screen behavior verbatim.
import fs from 'node:fs';
import path from 'node:path';
import {
  HOME, alive, readJson, writeJsonAtomic, normalizeMcpEntry, validateMcpInput,
  slug, hms, clip, tail, newer, textOf, trimInput, CONSOLE_CONTEXT,
} from './base.mjs';

const CLAUDE_JSON = path.join(HOME, '.claude.json');

const REG_DIR = path.join(HOME, '.claude', 'sessions');
const PROJ_DIR = path.join(HOME, '.claude', 'projects');
const VERSIONS_DIR = path.join(HOME, '.local', 'share', 'claude', 'versions');
const LAUNCH_MODES = ['acceptEdits', 'plan', 'auto'];
const CHILD_ENV = /^(CLAUDECODE|CLAUDE_PID|CUI_WRAPPER_PID|CUI_ENGINE|CUI_LOGICAL_ID|CLAUDE_CODE_(ENTRYPOINT|SESSION_ID|CHILD_SESSION|CHILD_NOTES_DIR|SESSION_ATTENDED|MESSAGING_SOCKET|MESSAGING_TOKEN|EXECPATH|SSE_PORT))$/;
const FILE_TOOLS = { Read: 'read', Edit: 'edit', MultiEdit: 'edit', Write: 'write', NotebookEdit: 'edit', Grep: 'grep', Glob: 'grep' };
const SKIP_HOOK = /cui-hook/;

let latestInstalled = null;

function scanVersions() {
  try {
    latestInstalled = fs.readdirSync(VERSIONS_DIR)
      .filter(v => /^\d+\.\d+\.\d+$/.test(v))
      .sort((a, b) => newer(a, b) ? 1 : -1)
      .pop() || null;
  } catch {
    latestInstalled = null;
  }
}

function prettyModel(id) {
  const m = String(id || '').match(/claude-(opus|sonnet|haiku|fable)-(\d+)-(\d+)/);
  return m ? m[1][0].toUpperCase() + m[1].slice(1) + ' ' + m[2] + '.' + m[3] : (id || '—');
}

function toolKind(name) {
  if (name === 'Read') return 'read';
  if (name === 'Grep' || name === 'Glob') return 'grep';
  if (name === 'Edit' || name === 'MultiEdit' || name === 'NotebookEdit') return 'edit';
  if (name === 'Write') return 'write';
  if (name === 'Bash') return 'bash';
  if (name === 'Agent' || name === 'Task') return 'agent';
  return 'other';
}

function extractImages(b, tur) {
  const out = [];
  if (tur && tur.type === 'image' && tur.file && tur.file.base64) {
    const d = tur.file.dimensions || {};
    out.push({ mime: tur.file.type, data: tur.file.base64, w: d.originalWidth || d.displayWidth, h: d.originalHeight || d.displayHeight });
    return out;
  }
  if (Array.isArray(b.content)) {
    for (const c of b.content) {
      if (c.type === 'image' && c.source && c.source.data) out.push({ mime: c.source.media_type, data: c.source.data });
    }
  }
  return out;
}

function summarize(ev, b, tur, s) {
  const name = ev.name, text = textOf(b.content);
  const t = tur && typeof tur === 'object' ? tur : {};
  if (b.is_error) return { summary: clip(text.split('\n').find(l => l.trim()) || 'error', 160), lines: tail(text, 10) };
  switch (name) {
    case 'Bash': {
      const out = [t.stdout, t.stderr].filter(Boolean).join('\n') || text;
      if (t.backgroundTaskId) return { summary: 'Running in background · ' + t.backgroundTaskId };
      const ls = tail(out, 10).filter(l => !/^Shell cwd was reset/.test(l));
      return { summary: t.interrupted ? 'Interrupted' : ls.length ? `${out.split('\n').length} lines of output` : 'No output', lines: ls };
    }
    case 'Read': {
      const f = t.file || {};
      if (t.type === 'image') return { summary: 'Read image' };
      return { summary: f.numLines != null ? `Read ${f.numLines} lines` : 'Read' };
    }
    case 'Edit': case 'MultiEdit': case 'Write': case 'NotebookEdit': {
      const patch = t.structuredPatch || [];
      let add = 0, del = 0;
      const lines = [];
      for (const h of patch) {
        for (const l of h.lines || []) {
          const sign = l[0] === '+' ? '+' : l[0] === '-' ? '-' : ' ';
          if (sign === '+') add++; else if (sign === '-') del++;
          if (lines.length < 80) lines.push([sign, l.slice(1)]);
        }
      }
      if (t.type === 'create') {
        const n = String(t.content || '').split('\n').length;
        s.linesAdded += n;
        return { summary: `Created · ${n} lines` };
      }
      s.linesAdded += add; s.linesRemoved += del;
      return { summary: `+${add} −${del}`, diff: lines.length ? { start: (patch[0] || {}).newStart || 1, lines } : null };
    }
    case 'Grep': case 'Glob': {
      const files = t.filenames || [];
      const n = t.numFiles != null ? t.numFiles : files.length;
      const ls = t.content ? tail(t.content, 10) : files.slice(0, 10).map(f => s.rel(f));
      return { summary: t.numLines ? `${t.numLines} matching lines` : `${n} file${n === 1 ? '' : 's'}`, lines: ls };
    }
    case 'Agent': case 'Task':
      if (t.status === 'async_launched') return { summary: 'Started in background' };
      return {
        summary: [
          t.totalToolUseCount != null ? t.totalToolUseCount + ' tool uses' : '',
          t.totalTokens ? Math.round(t.totalTokens / 100) / 10 + 'k tokens' : '',
          t.totalDurationMs ? Math.round(t.totalDurationMs / 1000) + 's' : '',
        ].filter(Boolean).join(' · ') || 'Done',
        lines: tail(text, 8),
      };
    case 'TodoWrite': return { summary: 'Plan updated' };
    case 'AskUserQuestion': {
      const a = t.answers || {};
      return { summary: Object.entries(a).map(([q, v]) => clip(q, 60) + ' → ' + v).join(' · ') || 'Answered' };
    }
    default: return { summary: clip(text.split('\n').find(l => l.trim()) || 'Done', 160), lines: tail(text, 6) };
  }
}

export const claudeEngine = {
  id: 'claude',
  aliases: ['claude-code', 'cc'],
  label: 'Claude Code',
  shortLabel: 'CLAUDE',
  subtitle: 'CLAUDE CODE · LOCAL CONSOLE',
  cliHint: 'bin/cui',
  theme: {
    accent: '#39FF88',
    accentRgb: '57,255,136',
    accentBright: '#E6FFEF',
    accentSoft: '#A8FFD2',
    accentMid: '#9DFFC6',
    hookText: '#9EDFB9',
    rainHead: '#E9FFF2',
    rainRun: '#C6FFDF',
    ansi: '\x1b[38;5;48m',
  },
  capabilities: {
    remoteControl: true,
    resume: true,
    handoff: true,
    nativeQueue: true,
  },
  modes: ['default', 'acceptEdits', 'plan', 'auto'],
  slashCommands: [
    { name: '/compact', desc: 'Summarize the conversation to free context' },
    { name: '/clear', desc: 'Start a fresh conversation' },
    { name: '/rewind', desc: 'Restore code and conversation to a checkpoint' },
    { name: '/model', desc: 'Switch model and effort' },
    { name: '/resume', desc: 'Resume a past session' },
    { name: '/context', desc: 'Show what is filling the context window' },
    { name: '/usage', desc: 'Plan usage and rate limits' },
    { name: '/permissions', desc: 'Allow / deny rules' },
    { name: '/agents', desc: 'Manage subagents' },
    { name: '/mcp', desc: 'MCP server status and auth' },
    { name: '/hooks', desc: 'Configured hooks' },
    { name: '/memory', desc: 'Edit CLAUDE.md and memory files' },
    { name: '/review', desc: 'Review a pull request' },
    { name: '/cost', desc: 'Session cost' },
    { name: '/status', desc: 'Version, model, account' },
    { name: '/help', desc: 'All commands' },
  ],
  envFilter: CHILD_ENV,
  prettyModel,
  toolKind,
  scanVersions,
  latestVersion: () => latestInstalled,

  discover() {
    const out = [];
    let files = [];
    try { files = fs.readdirSync(REG_DIR).filter(f => /^\d+\.json$/.test(f)); } catch {}
    for (const f of files) {
      const reg = readJson(path.join(REG_DIR, f));
      if (!reg || !reg.pid || !alive(reg.pid) || reg.kind === 'background') continue;
      reg.engine = 'claude';
      out.push(reg);
    }
    return out;
  },

  locateTranscript(s) {
    if (s.file && fs.existsSync(s.file)) return s.file;
    if (!s.sessionId) return null;
    const guess = path.join(PROJ_DIR, slug(s.cwd), s.sessionId + '.jsonl');
    if (fs.existsSync(guess)) return (s.file = guess);
    try {
      for (const d of fs.readdirSync(PROJ_DIR)) {
        const f = path.join(PROJ_DIR, d, s.sessionId + '.jsonl');
        if (fs.existsSync(f)) return (s.file = f);
      }
    } catch {}
    return null;
  },

  peekTitle(s) {
    const f = this.locateTranscript(s);
    if (!f) return null;
    try {
      const size = fs.statSync(f).size, len = Math.min(size, 512 << 10), buf = Buffer.alloc(len);
      const fd = fs.openSync(f, 'r');
      try { fs.readSync(fd, buf, 0, len, size - len); } finally { fs.closeSync(fd); }
      const m = [...buf.toString('utf8').matchAll(/"aiTitle":"((?:[^"\\]|\\.)*)"/g)].pop();
      if (m) return JSON.parse('"' + m[1] + '"');
    } catch {}
    return null;
  },

  remoteInfo(reg) {
    return {
      remote: !!reg.bridgeSessionId,
      remoteUrl: reg.bridgeSessionId ? 'https://claude.ai/code/' + encodeURIComponent(reg.bridgeSessionId) : null,
    };
  },

  folders() {
    const out = [];
    let projects = {};
    try { projects = JSON.parse(fs.readFileSync(path.join(HOME, '.claude.json'), 'utf8')).projects || {}; } catch {}
    for (const p of Object.keys(projects)) {
      try {
        const ms = fs.statSync(path.join(PROJ_DIR, slug(p))).mtimeMs;
        if (fs.statSync(p).isDirectory()) out.push([p, ms]);
      } catch {}
    }
    return out;
  },

  buildLaunchArgs({ prompt, mode, resumeId }) {
    const args = ['--engine', 'claude'];
    if (mode && mode !== 'default') {
      if (!LAUNCH_MODES.includes(mode)) throw new Error('Unknown permission mode ' + mode);
      args.push('--permission-mode', mode);
    }
    if (resumeId) args.push('--resume', resumeId);
    const text = String(prompt || '').replace(/\r\n?/g, '\n').trim();
    if (text) args.push('--', text);
    return args;
  },

  ingestRecord(s, o) {
    const ms = o.timestamp ? Date.parse(o.timestamp) : null;
    if (ms) { s.firstMs = s.firstMs || ms; s.lastMs = ms; }
    if (o.gitBranch) s.branch = o.gitBranch;
    switch (o.type) {
      case 'ai-title': s.title = o.aiTitle; s.rev++; return;
      case 'permission-mode': if (!s.screen) { s.permissionMode = o.permissionMode; s.rev++; } return;
      case 'user': return this._onUser(s, o, ms);
      case 'assistant': return this._onAssistant(s, o, ms);
      case 'attachment': return this._onAttachment(s, o, ms);
      case 'system': return this._onSystem(s, o, ms);
      case 'queue-operation': return this._onQueue(s, o, ms);
    }
  },

  _onQueue(s, o, ms) {
    const text = String(o.content || '');
    if (o.operation === 'enqueue') {
      const t = text.trim();
      s.queue.push({
        text, at: ms || Date.now(), hidden: !t || t.startsWith('<'),
        origin: s.consoleTexts.has(t) || s.hub.injections.some(x => x.pid === s.pid && x.text === t) ? 'console' : 'terminal',
      });
      if (text.startsWith('<task-notification>')) s.progress.onNotification(text, ms);
    } else if (o.operation === 'dequeue') s.queue.shift();
    else if (o.operation === 'popAll') s.queue = [];
    else if (o.operation === 'remove') {
      const k = s.queue.findIndex(q => q.text === text);
      if (k >= 0) s.queue.splice(k, 1);
    }
    s.rev++;
  },

  _originOf(s, o) {
    if (o.promptId && s.consolePrompts.has(o.promptId)) return 'console';
    if (o.origin && o.origin.kind && o.origin.kind !== 'human') return o.origin.kind;
    return 'terminal';
  },

  _onTaskNotification(s, c, key, ts) {
    const get = t => (c.match(new RegExp(`<${t}>([\\s\\S]*?)</${t}>`)) || [])[1] || '';
    const id = get('task-id'), status = get('status'), summary = get('summary');
    const ag = s.agents.find(a => a.agentId === id);
    if (ag) { ag.status = /fail|error|kill/i.test(status) ? 'failed' : 'done'; ag.endMs = s.lastMs; }
    const bg = s.bg.find(b => b.id === id);
    if (bg) { bg.status = /fail|error|kill/i.test(status) ? 'failed' : 'done'; bg.endMs = s.lastMs; }
    s.progress.onNotification(c);
    s.push({ kind: 'note', key, ts, text: clip(summary || `Background task ${id} ${status}`, 600) });
  },

  _onUser(s, o, ms) {
    if (o.isSidechain) return;
    const c = o.message && o.message.content;
    const ts = ms ? hms(ms) : '';
    if (typeof c === 'string') {
      if (o.isMeta || o.isCompactSummary) return;
      const cmd = c.match(/<command-name>([^<]*)<\/command-name>/);
      if (cmd) {
        const args = (c.match(/<command-args>([\s\S]*?)<\/command-args>/) || [])[1] || '';
        s.push({ kind: 'user', key: o.uuid, ts, at: ms, text: (cmd[1] + ' ' + args).trim(), slash: true, origin: this._originOf(s, o) });
        return;
      }
      const out = c.match(/<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/);
      if (out) { if (out[1].trim()) s.push({ kind: 'note', key: o.uuid, ts, at: ms, text: clip(out[1].trim(), 2000) }); return; }
      if (c.startsWith('<task-notification>')) return this._onTaskNotification(s, c, o.uuid, ts);
      if (/^<(local-command-caveat|system-reminder)>/.test(c)) return;
      s.push({ kind: 'user', key: o.uuid, ts, at: ms, text: c, origin: this._originOf(s, o) });
      s.unqueue(c);
      s.notePrs(c);
      return;
    }
    if (!Array.isArray(c)) return;
    const plain = [], imgs = [];
    for (const b of c) {
      if (b.type === 'tool_result') this._onToolResult(s, b, o, ms);
      else if (b.type === 'text' && !o.isMeta) plain.push(b.text);
      else if (b.type === 'image' && !o.isMeta) {
        plain.push('[image]');
        if (b.source && b.source.data) imgs.push(s.addImage(o.uuid + ':' + imgs.length, { mime: b.source.media_type, data: b.source.data }, { name: 'pasted image', at: ms, from: 'you' }));
      }
    }
    if (plain.length && !o.isMeta) {
      const ev = s.push({ kind: 'user', key: o.uuid, ts, at: ms, text: plain.join('\n'), origin: this._originOf(s, o) });
      if (imgs.length) ev.images = imgs;
    }
  },

  _onAssistant(s, o, ms) {
    if (o.isSidechain) return;
    const m = o.message || {};
    if (m.model && m.model !== '<synthetic>') s.model = m.model;
    if (m.usage && m.id && m.model !== '<synthetic>' && !s.usageSeen.has(m.id)) {
      s.usageSeen.add(m.id);
      const u = m.usage;
      s.context = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.output_tokens || 0);
    }
    const ts = ms ? hms(ms) : '';
    for (const b of m.content || []) {
      const last = s.events[s.events.length - 1];
      if (b.type === 'text') {
        if (!b.text || !b.text.trim()) continue;
        if (last && last.kind === 'assistant' && last.msgId === m.id) {
          last.text += '\n\n' + b.text; last.rev++; s.mark(s.events.length - 1);
        } else {
          s.push({ kind: 'assistant', key: o.uuid, msgId: m.id, ts, at: ms, text: b.text, engine: 'claude', engineLabel: 'Claude' });
        }
        s.notePrs(b.text);
        s.progress.onText(b.text, ms);
      } else if (b.type === 'thinking' || b.type === 'redacted_thinking') {
        const sec = o.thinkingDurationMs ? Math.max(1, Math.round(o.thinkingDurationMs / 1000)) : null;
        if (last && last.kind === 'thinking' && last.msgId === m.id) continue;
        s.push({ kind: 'thinking', key: o.uuid, msgId: m.id, ts, at: ms, seconds: sec, text: b.thinking || '' });
      } else if (b.type === 'tool_use') {
        this._onToolUse(s, b, ts, ms);
      }
    }
  },

  _onToolUse(s, b, ts, ms) {
    const input = Object.assign({}, b.input || {});
    if (input.file_path) input.file_path = s.rel(input.file_path);
    if (input.path) input.path = s.rel(input.path);
    if (input.notebook_path) input.notebook_path = s.rel(input.notebook_path);
    const ev = s.push({
      kind: 'tool', key: b.id, id: b.id, name: b.name, toolKind: toolKind(b.name),
      ts, at: ms, ms, status: 'running', input: trimInput(input),
    });
    s.toolIdx.set(b.id, s.events.length - 1);
    if (b.name === 'Bash' && b.input && b.input.command) { s.notePrCommand(b.input.command); s.noteCommandPaths(b.input.command); }
    const fk = FILE_TOOLS[b.name];
    if (fk) s.touch((b.input || {}).file_path || (b.input || {}).notebook_path || (b.input || {}).path, fk);
    if (b.name === 'TodoWrite' && Array.isArray(input.todos)) s.todos = input.todos.map(t => ({ text: t.content || t.activeForm || '', status: t.status }));
    if (b.name === 'Agent' || b.name === 'Task') {
      const hintTxt = String(input.prompt || input.description || '');
      const pm = hintTxt.match(/(?:^|[\s(`'"])((?:[\w.-]+\/)+[\w.-]*)/);
      const targetPath = pm ? s.rel(pm[1].replace(/[.,:;)`'"]+$/, '')) : null;
      s.agents.push({ id: 'ag' + (s.agents.length + 1), toolId: b.id, type: input.subagent_type || 'general-purpose', description: input.description || '', targetPath, status: 'running', toolUses: 0, tokens: 0, seconds: 0, startMs: ms });
    }
    if (b.name === 'Bash' && input.run_in_background) s.bg.push({ id: '…', toolId: b.id, kind: 'bash', command: input.command || '', status: 'running', startMs: ms, seconds: 0 });
    if (b.name === 'Monitor') s.bg.push({ id: '…', toolId: b.id, kind: 'monitor', command: input.command || input.description || '', status: 'watching', startMs: ms, seconds: 0 });
    return ev;
  },

  _onToolResult(s, b, o, ms) {
    const i = s.toolIdx.get(b.tool_use_id);
    if (i == null) return;
    const ev = s.events[i];
    const tur = o.toolUseResult;
    ev.status = b.is_error ? 'error' : 'ok';
    if (ev.ms && ms) ev.durationMs = ms - ev.ms;
    ev.result = summarize(ev, b, tur, s);
    s.notePrs(textOf(b.content));
    const ims = extractImages(b, tur);
    if (ims.length) ev.images = ims.map((im, k) => s.addImage(ev.key + ':' + k, im, { name: path.basename(String(ev.input.file_path || ev.input.path || '')) || ev.name, at: ms || s.lastMs, from: ev.name }));
    if (o.permissionDecision) ev.permission = { decision: o.permissionDecision.decision, source: o.permissionDecision.source };
    ev.rev++;
    s.mark(i);
    if (s.pending && s.pending.tool === ev.name) s.clearPending();
    const ag = s.agents.find(a => a.toolId === ev.id);
    if (ag && tur && typeof tur === 'object') {
      if (tur.status === 'async_launched') { ag.status = 'running'; ag.agentId = tur.agentId; }
      else { ag.status = b.is_error ? 'failed' : 'done'; ag.toolUses = tur.totalToolUseCount || 0; ag.tokens = tur.totalTokens || 0; ag.seconds = Math.round((tur.totalDurationMs || 0) / 1000); }
    }
    const bg = s.bg.find(x => x.toolId === ev.id);
    if (bg && tur && typeof tur === 'object') bg.id = tur.backgroundTaskId || tur.taskId || tur.shellId || bg.id;
    s.progress.onToolResult(ev, b, tur);
  },

  _onAttachment(s, o, ms) {
    if (o.isSidechain) return;
    const a = o.attachment || {};
    const ts = ms ? hms(ms) : '';
    if (a.type === 'queued_command' && a.commandMode === 'prompt' && typeof a.prompt === 'string' && (!a.origin || a.origin.kind === 'human')) {
      s.unqueue(a.prompt);
      s.push({ kind: 'user', key: o.uuid, ts, at: ms, text: a.prompt, midTurn: true, origin: s.consoleTexts.has(a.prompt.trim()) ? 'console' : 'terminal' });
      s.notePrs(a.prompt);
      return;
    }
    if (a.type === 'hook_success' || a.type === 'hook_non_blocking_error' || a.type === 'hook_blocking_error') {
      if (SKIP_HOOK.test(a.command || '')) return;
      const name = (a.command || a.hookName || '').split('/').pop().split(' ')[0];
      const failed = a.type !== 'hook_success';
      s.push({ kind: 'hook', key: o.uuid, ts, at: ms, event: a.hookEvent || a.hookName, name, failed, text: failed ? clip(a.stderr || a.content || 'failed', 200) : `ran in ${a.durationMs || 0} ms` });
    }
  },

  _onSystem(s, o, ms) {
    if (o.isSidechain) return;
    const ts = ms ? hms(ms) : '';
    if (o.subtype === 'compact_boundary') {
      const md = o.compactMetadata || {};
      s.push({ kind: 'note', key: o.uuid, ts, at: ms, text: `Conversation compacted (${md.trigger || 'manual'})` + (md.preTokens ? ` · ${Math.round(md.preTokens / 1000)}k → ${Math.round((md.postTokens || 0) / 1000)}k tokens` : '') });
    } else if (o.subtype === 'api_error' || (o.level === 'error' && o.content)) {
      s.push({ kind: 'note', key: o.uuid, ts, at: ms, text: clip(o.content || 'API error', 400), error: true });
    }
  },

  onHook(s, h, ctx) {
    // Subagent hooks carry agent_id or SubagentStart/SubagentStop: never let them overwrite the parent transcript or state,
    // EXCEPT PermissionRequest, which needs to bubble up so the user can approve/deny subagent tool calls from Terrain.
    const isSub = !!(h.agent_id || h.hook_event_name === 'SubagentStart' || h.hook_event_name === 'SubagentStop');
    if (isSub) {
      if (h.hook_event_name === 'SubagentStop' && h.agent_id) {
        const ag = s.agents.find(a => a.agentId === h.agent_id && a.status === 'running');
        if (ag) { ag.status = 'done'; ag.endMs = Date.now(); s.rev++; }
      }
      if (h.hook_event_name !== 'PermissionRequest') return null;
    }
    if (!isSub && h.transcript_path && h.transcript_path !== s.file) s.file = h.transcript_path;
    if (!isSub && h.effort && h.effort.level) s.effort = h.effort.level;
    if (!isSub && h.permission_mode) s.permissionMode = h.permission_mode;
    switch (h.hook_event_name) {
      case 'UserPromptSubmit': {
        s.clearPending();
        const extra = [];
        const sent = ctx.takeInjection(h.prompt);
        if (sent) {
          s.consolePrompts.add(h.prompt_id);
          const t = String(h.prompt || '').trim();
          s.consoleTexts.add(t);
          for (const q of s.queue) if (q.text.trim() === t) { q.origin = 'console'; s.rev++; }
          for (let i = s.events.length - 1; i >= Math.max(0, s.events.length - 60); i--) {
            const e = s.events[i];
            if (e.kind === 'user' && e.midTurn && e.origin !== 'console' && e.text.trim() === t) {
              e.origin = 'console'; e.rev++; s.mark(i); break;
            }
          }
          extra.push(CONSOLE_CONTEXT);
        }
        const pointer = ctx.consumePointer();
        if (pointer) extra.push(pointer);
        if (extra.length) {
          return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: extra.join('\n\n') } };
        }
        return null;
      }
      case 'PermissionRequest': {
        const subAg = h.agent_id ? s.agents.find(a => a.agentId === h.agent_id) : null;
        s.pending = {
          id: ++s.hub.seq,
          kind: h.tool_name === 'AskUserQuestion' ? 'question' : 'permission',
          tool: h.tool_name,
          input: trimInput(h.tool_input || {}),
          suggestions: h.permission_suggestions || [],
          mode: h.permission_mode,
          at: Date.now(),
          seen: false,
          subagent: h.agent_id ? {
            id: h.agent_id,
            role: (subAg && subAg.description) || h.agent_type || 'Subagent',
            type: (subAg && subAg.type) || h.agent_type || '',
          } : null,
        };
        s.rev++;
        return null;
      }
      case 'Notification':
        s.notice = { type: h.notification_type, message: h.message, at: Date.now() };
        s.rev++;
        return null;
      case 'Stop':
        s.clearPending();
        if (Array.isArray(h.background_tasks)) s.stopBg = h.background_tasks;
        s.rev++;
        return null;
      default:
        s.rev++;
        return null;
    }
  },

  onStatus(s, j, viewers, port) {
    s.status = j;
    if (j.model && j.model.id) s.model = j.model.id;
    s.rev++;
    const cw = j.context_window || {};
    const pct = cw.used_percentage != null ? Math.round(cw.used_percentage) : null;
    const cost = j.cost && j.cost.total_cost_usd != null ? '$' + j.cost.total_cost_usd.toFixed(2) : null;
    return `${this.theme.ansi}◆ terrain\x1b[0m\x1b[38;5;245m${viewers ? ' · console open' : ' · console on :' + port}${pct != null ? ' · ctx ' + pct + '%' : ''}${cost ? ' · ' + cost : ''}\x1b[0m`;
  },

  extractHookSessionId(h) { return h.session_id || null; },
  extractStatusSessionId(j) { return j.session_id || null; },

  listMcp(cwd) {
    const out = [];
    const seen = new Set();
    const cj = readJson(CLAUDE_JSON) || {};
    const proj = (cwd && cj.projects && cj.projects[cwd]) || {};
    const disabledSet = new Set(Array.isArray(proj.disabledMcpjsonServers) ? proj.disabledMcpjsonServers : []);
    const addMap = (map, scope, src) => {
      if (!map || typeof map !== 'object') return;
      for (const [name, cfg] of Object.entries(map)) {
        const key = `${scope}:${name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const dis = disabledSet.has(name) || !!cfg.disabled;
        const item = normalizeMcpEntry(name, cfg, scope, src, dis);
        if (item) out.push(item);
      }
    };
    addMap(cj.mcpServers, 'global', CLAUDE_JSON);
    if (cwd) {
      addMap(proj.mcpServers, 'project', CLAUDE_JSON);
      const mcpJson = path.join(cwd, '.mcp.json');
      const mj = readJson(mcpJson);
      if (mj) addMap(mj.mcpServers, 'project', mcpJson);
    }
    return out;
  },

  addMcp(cwd, body) {
    const spec = validateMcpInput(body);
    const entry = spec.transport === 'http'
      ? Object.assign({ type: 'http', url: spec.url }, Object.keys(spec.headers).length ? { headers: spec.headers } : {})
      : Object.assign({ type: 'stdio', command: spec.command, args: spec.args }, Object.keys(spec.env).length ? { env: spec.env } : {});
    if (spec.scope === 'project' && cwd) {
      const file = path.join(cwd, '.mcp.json');
      const cur = readJson(file) || {};
      if (!cur.mcpServers || typeof cur.mcpServers !== 'object') cur.mcpServers = {};
      cur.mcpServers[spec.name] = entry;
      writeJsonAtomic(file, cur, 0o644);
    } else {
      const cur = readJson(CLAUDE_JSON) || {};
      if (!cur.mcpServers || typeof cur.mcpServers !== 'object') cur.mcpServers = {};
      cur.mcpServers[spec.name] = entry;
      writeJsonAtomic(CLAUDE_JSON, cur, 0o600);
    }
    return this.listMcp(cwd);
  },

  toggleMcp(cwd, { name, scope, disabled }) {
    if (scope === 'project' && cwd) {
      const cur = readJson(CLAUDE_JSON) || {};
      if (!cur.projects) cur.projects = {};
      if (!cur.projects[cwd]) cur.projects[cwd] = {};
      const list = new Set(Array.isArray(cur.projects[cwd].disabledMcpjsonServers) ? cur.projects[cwd].disabledMcpjsonServers : []);
      if (disabled) list.add(name); else list.delete(name);
      cur.projects[cwd].disabledMcpjsonServers = [...list];
      writeJsonAtomic(CLAUDE_JSON, cur, 0o600);
      return this.listMcp(cwd);
    }
    const cur = readJson(CLAUDE_JSON);
    if (!cur || !cur.mcpServers || !cur.mcpServers[name]) throw new Error(`MCP server "${name}" not found.`);
    if (disabled) cur.mcpServers[name].disabled = true;
    else delete cur.mcpServers[name].disabled;
    writeJsonAtomic(CLAUDE_JSON, cur, 0o600);
    return this.listMcp(cwd);
  },

  removeMcp(cwd, { name, scope }) {
    if (scope === 'project' && cwd) {
      const file = path.join(cwd, '.mcp.json');
      const mj = readJson(file);
      if (mj && mj.mcpServers && mj.mcpServers[name]) {
        delete mj.mcpServers[name];
        writeJsonAtomic(file, mj, 0o644);
        return this.listMcp(cwd);
      }
      const cj = readJson(CLAUDE_JSON);
      if (cj && cj.projects && cj.projects[cwd] && cj.projects[cwd].mcpServers && cj.projects[cwd].mcpServers[name]) {
        delete cj.projects[cwd].mcpServers[name];
        writeJsonAtomic(CLAUDE_JSON, cj, 0o600);
        return this.listMcp(cwd);
      }
      throw new Error(`MCP server "${name}" not found in project config.`);
    }
    const cur = readJson(CLAUDE_JSON);
    if (!cur || !cur.mcpServers || !cur.mcpServers[name]) throw new Error(`MCP server "${name}" not found.`);
    delete cur.mcpServers[name];
    writeJsonAtomic(CLAUDE_JSON, cur, 0o600);
    return this.listMcp(cwd);
  },
};
