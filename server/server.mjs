#!/usr/bin/env node
// Terrain console server. Mirrors every live CLI session (Claude Code, Antigravity, …) to the
// browser and drives the ones started with `cui`.   node server/server.mjs   →   http://127.0.0.1:7878
//
// Local only. Guards against other websites open in the same browser:
//   - binds 127.0.0.1 and only answers requests whose Host is 127.0.0.1/localhost (stops DNS rebinding)
//   - every action needs the page's Origin and a random token from ~/.claude-ui/token (0600)
//   - hooks and the status line present the same token
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { Hub } from './hub.mjs';
import { detectEngineFromRequest, listPublicEngines } from './engines/index.mjs';
import { fleetView, fleetReply } from './fleet.mjs';
import { fleetBrain } from './brain.mjs';
import {
  notesSyncView, onNotesSyncChange, isNotesSyncSessionId, isNotesSyncPayload, triggerNotesSync,
} from './notes-sync.mjs';
import {
  initPad, padState, switchPadConfig, dispatchPadAction, onPadEvent, onPadState, updatePadSessions, updatePadPanes,
} from './pad.mjs';

const PORT = +(process.env.CUI_PORT || 7878);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const STATE = path.join(os.homedir(), '.claude-ui');
fs.mkdirSync(STATE, { recursive: true, mode: 0o700 });
const TOKEN_FILE = path.join(STATE, 'token');
let TOKEN;
try { TOKEN = fs.readFileSync(TOKEN_FILE, 'utf8').trim(); } catch {}
if (!TOKEN || TOKEN.length < 32) { TOKEN = crypto.randomBytes(24).toString('hex'); fs.writeFileSync(TOKEN_FILE, TOKEN, { mode: 0o600 }); }

const HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const ORIGINS = new Set([...HOSTS].map(h => 'http://' + h));
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.woff2': 'font/woff2', '.png': 'image/png', '.svg': 'image/svg+xml' };
const STATIC = { '/app/': path.join(ROOT, 'app'), '/fonts/': path.join(ROOT, 'app', 'fonts') };

const hub = new Hub(PORT, TOKEN);
initPad(PORT, hub);
const tokenOk = t => typeof t === 'string' && t.length === TOKEN.length && crypto.timingSafeEqual(Buffer.from(t), Buffer.from(TOKEN));

function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
function readBody(req, limit = 1 << 20) {
  return new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on('data', c => { n += c.length; if (n > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
function readRawBody(req, limit = 32 << 20) {
  return new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on('data', c => { n += c.length; if (n > limit) { reject(new Error('File too large (max 32 MB)')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
function saveOrResolveAttachment(buf, rawName, mtimeMs, sessionId) {
  let baseName = 'attachment';
  try { baseName = path.basename(decodeURIComponent(String(rawName || 'attachment'))); } catch { baseName = path.basename(String(rawName || 'attachment')); }
  if (!baseName || baseName === '.' || baseName === '..') baseName = 'attachment';

  // Fast O(1) lookup in session cwd + common user folders so dropped files keep their original path
  const home = os.homedir();
  const s = sessionId ? hub.get(sessionId) : null;
  const dirs = [s && s.cwd, path.join(home, 'Desktop'), path.join(home, 'Downloads'), path.join(home, 'Documents'), path.join(home, 'Pictures')].filter(Boolean);
  for (const dir of [...new Set(dirs)]) {
    const cand = path.join(dir, baseName);
    try {
      const st = fs.statSync(cand);
      if (!st.isFile() || st.size !== buf.length) continue;
      if (buf.length <= (8 << 20)) {
        if (fs.readFileSync(cand).equals(buf)) return { path: cand, matched: true, size: buf.length };
      } else if (mtimeMs && Math.abs(st.mtimeMs - mtimeMs) < 5000) {
        return { path: cand, matched: true, size: buf.length };
      }
    } catch {}
  }

  // Otherwise stage cleanly in ~/.claude-ui/attachments/ with a space-free filename
  const attachDir = path.join(STATE, 'attachments');
  fs.mkdirSync(attachDir, { recursive: true, mode: 0o700 });
  const ext = path.extname(baseName).replace(/[^a-zA-Z0-9.]/g, '').slice(0, 12);
  const stem = path.basename(baseName, path.extname(baseName)).replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48) || 'file';
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const rand = crypto.randomBytes(2).toString('hex');
  const out = path.join(attachDir, `${stamp}-${rand}-${stem}${ext}`);
  fs.writeFileSync(out, buf, { mode: 0o600 });
  return { path: out, matched: false, size: buf.length };
}
function serveFile(res, file, inject) {
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, 'not found', 'text/plain');
    if (inject) data = Buffer.from(data.toString('utf8').replace('__CUI_TOKEN__', TOKEN));
    send(res, 200, data, TYPES[path.extname(file)] || 'application/octet-stream');
  });
}

// live stream for one browser tab: the session list, plus the selected logical session's state as patches
function stream(req, res, url) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
  const out = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const sendList = () => out('list', hub.list());
  sendList();
  hub.on('list', sendList);
  const sendNotesSync = v => out('notes_sync', v || notesSyncView());
  sendNotesSync(notesSyncView());
  const offNotesSync = onNotesSyncChange(sendNotesSync);
  const sendPadState = v => out('pad_state', v || padState());
  sendPadState(padState());
  const offPadState = onPadState(sendPadState);
  const offPadEvent = onPadEvent(ev => out('pad', ev));
  const key = url.searchParams.get('id') || url.searchParams.get('pid') || '';
  const initial = key ? hub.get(key) : null;
  const subKey = initial ? initial.logicalId : key;
  let sent = [];
  let lastPid = initial ? initial.pid : null;
  const sendState = () => {
    const ss = subKey ? hub.get(subKey) : null;
    if (!ss) return hub.restartingLogicals.has(subKey) ? null : out('gone', { id: subKey });
    const view = ss.view();
    const ev = ss.allEvents();
    // If the logical session swapped to a different underlying engine process, reset diff baseline
    if (ss.pid !== lastPid) { sent = []; lastPid = ss.pid; }
    let from = 0;
    while (from < ev.length && from < sent.length && sent[from] === ev[from].key + ':' + ev[from].rev) from++;
    view.from = from;
    view.transcript = ev.slice(from);
    sent = ev.map(e => e.key + ':' + e.rev);
    out('state', view);
  };
  if (initial) { hub.on('view:' + subKey, sendState); initial.poll(); sendState(); updatePadSessions(null, initial.engine); }
  const ping = setInterval(() => res.write(': ping\n\n'), 20000);
  const tickT = initial ? setInterval(() => { const ss = hub.get(subKey); if (ss) hub.changed(ss); }, 5000) : null;
  req.on('close', () => { clearInterval(ping); clearInterval(tickT); hub.off('list', sendList); offNotesSync(); offPadState(); offPadEvent(); if (subKey) hub.off('view:' + subKey, sendState); });
}

async function handler(req, res) {
  if (!HOSTS.has(req.headers.host || '')) return send(res, 403, 'forbidden host', 'text/plain');
  const url = new URL(req.url, 'http://' + req.headers.host);
  const p = url.pathname;
  try {
    if (req.method === 'GET') {
      if (p === '/' || p === '/index.html') return serveFile(res, path.join(ROOT, 'app', 'index.html'), true);
      if (p === '/api/stream') { if (!tokenOk(url.searchParams.get('t'))) return send(res, 401, 'token'); return stream(req, res, url); }
      const fm = p.match(/^\/files\/([0-9a-f]{24})(\/.*)$/);
      if (fm) return hub.serveFile(fm[1], fm[2], res);
      if (p === '/api/probe') { if (!tokenOk(url.searchParams.get('t'))) return send(res, 401, 'token'); return send(res, 200, { up: await hub.probe(url.searchParams.get('url')) }); }
      if (p === '/api/fleet/brain') { if (!tokenOk(url.searchParams.get('t'))) return send(res, 401, 'token'); return send(res, 200, await fleetBrain()); }
      if (p === '/api/fleet') { if (!tokenOk(url.searchParams.get('t'))) return send(res, 401, 'token'); return send(res, 200, await fleetView(url.searchParams.get('fresh') === '1')); }
      if (p === '/api/notes-sync') { if (!tokenOk(url.searchParams.get('t'))) return send(res, 401, 'token'); return send(res, 200, notesSyncView()); }
      if (p === '/api/pad') { if (!tokenOk(url.searchParams.get('t'))) return send(res, 401, 'token'); return send(res, 200, padState()); }
      if (p === '/api/folders') { if (!tokenOk(url.searchParams.get('t'))) return send(res, 401, 'token'); return send(res, 200, hub.folders()); }
      if (p === '/api/sessions/closed') { if (!tokenOk(url.searchParams.get('t'))) return send(res, 401, 'token'); return send(res, 200, hub.closedSessions()); }
      if (p === '/api/engines') { if (!tokenOk(url.searchParams.get('t'))) return send(res, 401, 'token'); return send(res, 200, listPublicEngines()); }
      const gm = p.match(/^\/api\/session\/([\w-]+)\/mcp$/);
      if (gm) {
        if (!tokenOk(url.searchParams.get('t'))) return send(res, 401, 'token');
        const s = hub.get(gm[1]);
        if (!s) return send(res, 404, { error: 'That session has ended.' });
        return send(res, 200, s.mcpSummary());
      }
      if (p === '/api/image') {
        if (!tokenOk(url.searchParams.get('t'))) return send(res, 401, 'token');
        const s = hub.get(url.searchParams.get('id') || url.searchParams.get('pid')), im = s && s.imgData.get(url.searchParams.get('key'));
        if (!im) return send(res, 404, 'gone', 'text/plain');
        const type = /^image\/(png|jpe?g|gif|webp)$/.test(im.mime) ? im.mime : 'application/octet-stream';
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
        return res.end(im.buf);
      }
      if (p === '/api/file-image') {
        if (!tokenOk(url.searchParams.get('t'))) return send(res, 401, 'token');
        const s = hub.get(url.searchParams.get('id') || url.searchParams.get('pid'));
        const entry = s && s.localImages && s.localImages.get(url.searchParams.get('key'));
        if (!entry) return send(res, 404, 'gone', 'text/plain');
        let st;
        try { st = fs.statSync(entry.abs); } catch { return send(res, 404, 'not found', 'text/plain'); }
        if (!st.isFile()) return send(res, 404, 'not found', 'text/plain');
        const headers = {
          'Content-Type': entry.mime,
          'Content-Length': st.size,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        };
        if (entry.mime === 'image/svg+xml') {
          headers['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox";
        }
        res.writeHead(200, headers);
        const rs = fs.createReadStream(entry.abs);
        rs.on('error', () => { if (!res.headersSent) send(res, 404, 'not found', 'text/plain'); else res.destroy(); });
        return rs.pipe(res);
      }
      for (const [prefix, dir] of Object.entries(STATIC)) {
        if (!p.startsWith(prefix)) continue;
        const file = path.normalize(path.join(dir, decodeURIComponent(p.slice(prefix.length))));
        if (!file.startsWith(dir + path.sep)) return send(res, 403, 'forbidden', 'text/plain');
        return serveFile(res, file, file.endsWith('.html'));
      }
      return send(res, 404, 'not found', 'text/plain');
    }
    if (req.method !== 'POST') return send(res, 405, 'method', 'text/plain');

    // from cui-hook (curl): token, no browser origin
    if (p === '/hook' || p === '/status') {
      if (!tokenOk(req.headers['x-cui-token'])) return send(res, 401, '');
      const body = await readBody(req);
      const eng = detectEngineFromRequest(body, req.headers);
      const sid = p === '/status' ? eng.extractStatusSessionId(body) : eng.extractHookSessionId(body);
      if (eng.id === 'antigravity' && (isNotesSyncSessionId(sid) || isNotesSyncPayload(body))) {
        return p === '/hook' ? send(res, 200, {}) : send(res, 200, '', 'text/plain');
      }
      let s = hub.bySessionId(sid, req.headers['x-cui-wrapper'], eng.id);
      if (!s) { hub.scan(); s = hub.bySessionId(sid, req.headers['x-cui-wrapper'], eng.id); }
      if (!s) return eng.id === 'antigravity' && p === '/hook' ? send(res, 200, {}) : send(res, 200, '', 'text/plain');
      if (p === '/status') { const line = s.onStatus(body); hub.changed(s); return send(res, 200, line, 'text/plain; charset=utf-8'); }
      const reply = s.onHook(body);
      hub.changed(s); hub.listChanged();
      return reply ? send(res, 200, reply) : send(res, 200, '', 'text/plain');
    }

    if (p === '/api/pad/event') {
      if (!tokenOk(req.headers['x-cui-token'])) return send(res, 401, { error: 'token' });
      return send(res, 200, dispatchPadAction(await readBody(req)));
    }

    // from the page: same origin + token
    if (!ORIGINS.has(req.headers.origin || '') || !tokenOk(req.headers['x-cui-token'])) return send(res, 403, { error: 'forbidden' });
    if (p === '/api/attach') {
      const buf = await readRawBody(req, 32 << 20);
      const out = saveOrResolveAttachment(buf, req.headers['x-attach-name'], +(req.headers['x-attach-mtime'] || 0), req.headers['x-attach-session'] || '');
      return send(res, 200, out);
    }
    if (p === '/api/sessions/new') return send(res, 200, await hub.launch(await readBody(req)));
    if (p === '/api/fleet/reply') return send(res, 200, await fleetReply(await readBody(req)));
    if (p === '/api/notes-sync/run') {
      const body = await readBody(req);
      return send(res, 200, triggerNotesSync({ force: !!(body && body.force) }));
    }
    if (p === '/api/pad/config') {
      const body = await readBody(req);
      return send(res, 200, switchPadConfig(body && body.active));
    }
    if (p === '/api/pad/panes') {
      const body = await readBody(req);
      updatePadPanes(body && body.slots);
      return send(res, 200, { ok: true });
    }
    const m = p.match(/^\/api\/session\/([\w-]+)\/(prompt|key|answer|menu|html|file|end|swap|restart|mcp|tag|pop-queue|send-queue)$/);
    if (!m) return send(res, 404, { error: 'not found' });
    const body = await readBody(req);
    if (m[2] === 'swap') return send(res, 200, await hub.swap(m[1], body));
    if (m[2] === 'restart') return send(res, 200, await hub.restart(m[1]));
    const s = hub.get(m[1]);
    if (!s) return send(res, 404, { error: 'That session has ended.' });
    if (m[2] === 'prompt') await s.prompt(body.text);
    else if (m[2] === 'pop-queue') return send(res, 200, await s.popQueued());
    else if (m[2] === 'send-queue') return send(res, 200, await s.sendQueuedNow(body || {}));
    else if (m[2] === 'key') s.key(body.key);
    else if (m[2] === 'menu') await s.menu(body.n);
    else if (m[2] === 'html') return send(res, 200, s.page(body.target));
    else if (m[2] === 'file') return send(res, 200, s.readFile(body.target, body.baseDir));
    else if (m[2] === 'end') return send(res, 200, await s.end());
    else if (m[2] === 'mcp') { const resMcp = s.mutateMcp(body); hub.changed(s); return send(res, 200, resMcp); }
    else if (m[2] === 'tag') {
      hub.logicals.setShortTag(s.logicalId, body.tag);
      hub.changed(s);
      hub.listChanged();
      return send(res, 200, { ok: true, shortTag: s.summaryRow().shortTag });
    }
    else {
      await s.answer(body);
      hub.changedNow(s);
      hub.listChangedNow();
      return send(res, 200, { ok: true });
    }
    hub.changed(s);
    return send(res, 200, { ok: true });
  } catch (e) {
    return send(res, 400, { error: e.message });
  }
}

const FILES_PORT = +(process.env.CUI_FILES_PORT || PORT + 100);
const FILE_HOSTS = new Set([`127.0.0.1:${FILES_PORT}`, `localhost:${FILES_PORT}`]);
const files = http.createServer((req, res) => {
  if (!FILE_HOSTS.has(req.headers.host || '')) return send(res, 403, 'forbidden host', 'text/plain');
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'method', 'text/plain');
  const fm = new URL(req.url, 'http://x').pathname.match(/^\/files\/([0-9a-f]{24})(\/.*)$/);
  if (!fm) return send(res, 404, 'not found', 'text/plain');
  hub.serveFile(fm[1], fm[2], res, { sandbox: false, head: req.method === 'HEAD' });
});
files.on('error', e => console.error(`Pages port ${FILES_PORT}: ${e.code === 'EADDRINUSE' ? 'busy (CUI_FILES_PORT=… to pick another)' : e.message}`));
files.listen(FILES_PORT, '127.0.0.1');
hub.filesBase = `http://127.0.0.1:${FILES_PORT}`;

const server = http.createServer(handler);
server.on('error', e => { console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is busy. Is the console already running? (CUI_PORT=… to pick another)` : e.message); process.exit(1); });
server.listen(PORT, '127.0.0.1', () => console.log(`Terrain console · http://127.0.0.1:${PORT}\nStart sessions with ${path.join(ROOT, 'bin', 'cui')} [--engine claude|agy] to drive them from the browser; plain CLI sessions show read-only.`));
