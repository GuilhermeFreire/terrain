// Shared engine adapter helpers and canonical contract for Terrain.
// Every coding engine (Claude Code, Antigravity, …) implements the same adapter shape
// so Hub, Server, and the browser UI stay engine-agnostic and sessions can swap engines.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const HOME = os.homedir();

export const alive = pid => {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};
export const readJson = p => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
export function writeJsonAtomic(p, obj, mode = 0o600) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.terrain-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode });
  fs.renameSync(tmp, p);
}
export function normalizeMcpEntry(name, raw, scope, sourcePath, disabledOverride) {
  if (!raw || typeof raw !== 'object') return null;
  const url = raw.serverUrl || raw.url || raw.httpUrl || '';
  const command = raw.command || '';
  const transport = url ? 'http' : command ? 'stdio' : (raw.type || 'stdio');
  const disabled = disabledOverride != null ? !!disabledOverride : !!raw.disabled;
  const headerKeys = raw.headers && typeof raw.headers === 'object' ? Object.keys(raw.headers) : [];
  const envKeys = raw.env && typeof raw.env === 'object' ? Object.keys(raw.env) : [];
  return {
    name,
    scope,
    transport,
    url: url || null,
    command: command || null,
    args: Array.isArray(raw.args) ? raw.args.map(String) : [],
    headerKeys,
    envKeys,
    disabled,
    status: disabled ? 'disabled' : 'connected',
    sourcePath: tilde(sourcePath),
  };
}
export function validateMcpInput(body) {
  const name = String(body.name || '').trim();
  if (!name || !/^[a-zA-Z0-9._-]{1,64}$/.test(name)) {
    throw new Error('Server name must be 1–64 characters (letters, digits, ., _, -).');
  }
  const transport = body.transport === 'stdio' ? 'stdio' : 'http';
  const scope = body.scope === 'project' ? 'project' : 'global';
  if (transport === 'http') {
    const url = String(body.url || '').trim();
    if (!/^https?:\/\/\S+$/i.test(url)) throw new Error('Enter a valid http:// or https:// MCP server URL.');
    const headers = {};
    if (body.headers && typeof body.headers === 'object') {
      for (const [k, v] of Object.entries(body.headers)) {
        const kk = String(k).trim(), vv = String(v ?? '').trim();
        if (kk && vv) headers[kk] = vv;
      }
    }
    return { name, scope, transport, url, headers };
  }
  const command = String(body.command || '').trim();
  if (!command) throw new Error('Command is required for a stdio MCP server.');
  const args = Array.isArray(body.args)
    ? body.args.map(String).filter(Boolean)
    : String(body.args || '').trim() ? String(body.args).trim().split(/\s+/) : [];
  const env = {};
  if (body.env && typeof body.env === 'object') {
    for (const [k, v] of Object.entries(body.env)) {
      const kk = String(k).trim(), vv = String(v ?? '');
      if (kk) env[kk] = vv;
    }
  }
  return { name, scope, transport, command, args, env };
}
export const slug = cwd => String(cwd || '').replace(/[^a-zA-Z0-9]/g, '-');
export const hms = ms => new Date(ms).toTimeString().slice(0, 8);
export const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n) + '…' : s; };
export const tail = (s, n) => String(s ?? '').replace(/\s+$/, '').split('\n').slice(-n).map(l => clip(l, 400));
export const tilde = p => p && p.startsWith(HOME) ? '~' + p.slice(HOME.length) : p;
export const semver = v => String(v || '').split('.').map(n => parseInt(n, 10) || 0);
export const newer = (a, b) => {
  const x = semver(a), y = semver(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
};
export const textOf = c => typeof c === 'string'
  ? c
  : Array.isArray(c) ? c.map(b => b.type === 'text' ? b.text : b.type === 'image' ? '[image]' : '').join('\n') : '';
export const sleep = ms => new Promise(r => setTimeout(r, ms));

export function trimInput(i) {
  const o = {};
  for (const [k, v] of Object.entries(i || {})) o[k] = typeof v === 'string' ? clip(v, 4000) : v;
  return o;
}

export const KEYS = {
  esc: '\x1b', enter: '\r', 'shift-tab': '\x1b[Z', tab: '\t', up: '\x1b[A', down: '\x1b[B', right: '\x1b[C', left: '\x1b[D', 'ctrl-c': '\x03', 'ctrl-k': '\x0b', 'alt-j': '\x1bj',
};

// Context injected when a prompt originates from the Terrain browser console
export const CONSOLE_CONTEXT = 'This prompt was sent from the user\'s Terrain browser console, not the terminal. The console renders Markdown well, so a compact table beats a long list when comparing things. '
  + 'A table that holds a main result, or anything the user should study, opens in its own pane in the console: put a caption line **▣ Short title** directly above it (one caption per table; several tables are fine). '
  + 'Small or context-only tables stay inline in your message: leave them without a caption. '
  + 'An HTML report or visualization you write, or a local web app you start (e.g. a Python server for labeling), opens in a pane too: link it with ▣ at the start of the link text, [▣ Title](path/to/page.html) or [▣ Title](http://localhost:PORT/). '
  + 'Background jobs show live progress bars in the console: tqdm works as is, and a program you write can print lines like `PROGRESS <id> <done>/<total> <label>` (and `PROGRESS <id> done`). To watch a log the console doesn\'t know about (a nohup job, a synced remote log), link it as [▰ Title](path/to/file.log).';

// Public metadata sent to the browser so the UI never hardcodes engine names, colors, or capabilities
export function publicEngineInfo(engine) {
  return {
    id: engine.id,
    label: engine.label,
    shortLabel: engine.shortLabel,
    subtitle: engine.subtitle,
    cliHint: engine.cliHint,
    theme: engine.theme,
    capabilities: engine.capabilities,
    modes: engine.modes,
    slashCommands: engine.slashCommands,
  };
}
