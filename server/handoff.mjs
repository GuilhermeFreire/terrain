// Logical Session Registry & Cross-Engine Handoff Pointer Store.
//
// A Logical Session is what appears as ONE entry in the UI switcher.
// Under the hood, it holds at most ONE Engine Session per engine (e.g. one Claude Code session,
// one Antigravity session). Swapping engines:
//   1. Records the swap and writes sandbox-readable mirrors + a concise Markdown digest under
//      /tmp/terrain-sessions/<logicalId>/ BEFORE spawning the target CLI (zero race window).
//   2. Passes CUI_LOGICAL_ID=<logicalId> to the spawned `cui` wrapper so Hub deterministically
//      attaches the new process to the exact same logical session.
//   3. Arms a one-shot pointer context injected via hook on the next prompt you send.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { getEngine } from './engines/index.mjs';
import { tilde, clip } from './engines/base.mjs';

const STATE_DIR = path.join(os.homedir(), '.claude-ui');
const STORE_PATH = path.join(STATE_DIR, 'logical-sessions.json');
const MIRROR_ROOT = path.join('/tmp', 'terrain-sessions');

export function buildDigestMarkdown({ logicalId, engineLabel, sessionId, cwd, branch, title, todos, touched, events }) {
  const out = [];
  out.push(`# Session Handoff Digest — ${title || 'Untitled session'}`);
  out.push('');
  out.push(`- **Logical Session:** \`${logicalId}\``);
  out.push(`- **Engine:** ${engineLabel}${sessionId ? ` (\`${sessionId}\`)` : ''}`);
  if (cwd) out.push(`- **Workspace:** \`${tilde(cwd)}\``);
  if (branch && branch !== '—') out.push(`- **Git Branch:** \`${branch}\``);
  out.push(`- **Generated:** ${new Date().toISOString()}`);

  const files = touched && touched.size ? [...touched.values()].sort((a, b) => b.last - a.last).slice(0, 30) : [];
  if (files.length) {
    out.push('', '## Files Touched');
    for (const f of files) out.push(`- \`${f.path}\` (${[...new Set(f.events)].join(', ')})`);
  }

  if (Array.isArray(todos) && todos.length) {
    out.push('', '## Current Plan / Checklist');
    for (const t of todos) {
      const mark = t.status === 'completed' ? 'x' : t.status === 'in_progress' ? '~' : ' ';
      out.push(`- [${mark}] ${t.text}`);
    }
  }

  // Include user prompts, assistant replies, and concise tool summaries (most recent ~120 turns, capped ~40 KB)
  const relevant = (events || []).filter(e => e.kind === 'user' || e.kind === 'assistant' || e.kind === 'tool' || (e.kind === 'note' && e.swap));
  const slice = relevant.slice(-160);
  if (slice.length) {
    out.push('', `## Conversation History (${slice.length} of ${relevant.length} events)`);
    let chars = 0;
    const CAP = 42000;
    const blocks = [];
    // Collect from newest backwards so the most recent context is never truncated
    for (let i = slice.length - 1; i >= 0; i--) {
      const e = slice[i];
      let blk = '';
      if (e.kind === 'user') {
        blk = `\n### [${e.ts || ''}] User\n${clip(e.text, 2000)}\n`;
      } else if (e.kind === 'assistant') {
        blk = `\n### [${e.ts || ''}] ${e.engineLabel || engineLabel}\n${clip(e.text, 3000)}\n`;
      } else if (e.kind === 'tool') {
        const inp = e.input || {};
        const what = inp.file_path || inp.command || inp.pattern || inp.description || '';
        const res = e.result && e.result.summary ? ` → ${e.result.summary}` : '';
        blk = `- [${e.ts || ''}] **${e.name}**${what ? ` \`${clip(String(what).replace(/\n/g, ' '), 120)}\`` : ''} (${e.status}${res})\n`;
      } else if (e.kind === 'note' && e.swap) {
        blk = `\n---\n*${e.text}*\n---\n`;
      }
      if (chars + blk.length > CAP) break;
      chars += blk.length;
      blocks.push(blk);
    }
    blocks.reverse();
    out.push(...blocks);
  }
  return out.join('\n');
}

export class LogicalStore {
  constructor() {
    this.logicals = new Map(); // logicalId -> record
    this.saveT = null;
    this.load();
  }

  load() {
    try {
      const raw = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
      const map = (raw && raw.logicals) || {};
      const cutoff = Date.now() - 30 * 864e5;
      for (const [id, rec] of Object.entries(map)) {
        if (!rec || !rec.id || (rec.updatedAt && rec.updatedAt < cutoff)) continue;
        this.logicals.set(id, rec);
      }
    } catch {}
  }

  scheduleSave() {
    if (this.saveT) return;
    this.saveT = setTimeout(() => { this.saveT = null; this.saveNow(); }, 250);
  }

  saveNow() {
    try {
      fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
      const obj = { version: 1, logicals: Object.fromEntries(this.logicals) };
      const tmp = STORE_PATH + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, STORE_PATH);
    } catch (e) {
      console.error('[cui] could not save logical sessions:', e.message);
    }
  }

  get(id) { return this.logicals.get(id) || null; }

  findByEngineSession(engineId, sessionId) {
    if (!engineId || !sessionId) return null;
    for (const rec of this.logicals.values()) {
      const ref = rec.engines && rec.engines[engineId];
      if (ref && ref.sessionId === sessionId) return rec;
    }
    return null;
  }

  findByWrapperPid(wrapperPid) {
    if (!wrapperPid) return null;
    const wp = String(wrapperPid);
    for (const rec of this.logicals.values()) {
      if (rec.pendingWrapperPid && String(rec.pendingWrapperPid) === wp) return rec;
      for (const ref of Object.values(rec.engines || {})) {
        if (ref && ref.wrapperPid && String(ref.wrapperPid) === wp) return rec;
      }
    }
    return null;
  }

  create({ cwd, engineId, sessionId, transcriptPath, startedAt, title, wrapperPid }) {
    const id = 'ls_' + crypto.randomBytes(6).toString('hex');
    const now = Date.now();
    const rec = {
      id,
      cwd: cwd || os.homedir(),
      startedAt: startedAt || now,
      updatedAt: now,
      title: title || null,
      activeEngine: engineId,
      engines: {},
      swapLog: [],
      pendingPointer: {},
      pendingWrapperPid: null,
    };
    rec.engines[engineId] = {
      engine: engineId,
      sessionId: sessionId || null,
      transcriptPath: transcriptPath || null,
      wrapperPid: wrapperPid || null,
      lastActiveAt: now,
    };
    this.logicals.set(id, rec);
    this.scheduleSave();
    return rec;
  }

  // Ensure an engine session is attached to a logical session.
  // Priority: explicit logicalId (from CUI_LOGICAL_ID) -> wrapperPid -> (engineId, sessionId) -> new.
  ensureFor(engineId, { logicalId, sessionId, cwd, transcriptPath, startedAt, title, wrapperPid }) {
    let rec = (logicalId && this.logicals.get(logicalId))
      || this.findByWrapperPid(wrapperPid)
      || this.findByEngineSession(engineId, sessionId);
    if (!rec) {
      rec = this.create({ cwd, engineId, sessionId, transcriptPath, startedAt, title, wrapperPid });
    } else {
      if (rec.pendingWrapperPid && wrapperPid && String(rec.pendingWrapperPid) === String(wrapperPid)) {
        rec.pendingWrapperPid = null;
      }
      rec.activeEngine = engineId;
      rec.updatedAt = Date.now();
      rec.closedAt = null;
      if (cwd && !rec.cwd) rec.cwd = cwd;
      if (title && !rec.title) rec.title = title;
      const prev = rec.engines[engineId] || { engine: engineId };
      rec.engines[engineId] = {
        engine: engineId,
        sessionId: sessionId || prev.sessionId || null,
        transcriptPath: transcriptPath || prev.transcriptPath || null,
        wrapperPid: wrapperPid || prev.wrapperPid || null,
        lastActiveAt: Date.now(),
      };
      this.scheduleSave();
    }
    return rec;
  }

  updateEngineRef(logicalId, engineId, patch) {
    const rec = this.logicals.get(logicalId);
    if (!rec) return null;
    const prev = rec.engines[engineId] || { engine: engineId };
    rec.engines[engineId] = Object.assign(prev, patch, { engine: engineId, lastActiveAt: Date.now() });
    if (patch.title) rec.title = patch.title;
    if (patch.mode) rec.mode = patch.mode;
    rec.updatedAt = Date.now();
    this.scheduleSave();
    return rec;
  }

  setShortTag(logicalId, tag) {
    const rec = this.logicals.get(logicalId);
    if (!rec) return null;
    const clean = String(tag || '').replace(/\s+/g, ' ').trim().slice(0, 24);
    rec.shortTag = clean || null;
    rec.updatedAt = Date.now();
    this.saveNow();
    return rec;
  }

  markClosed(logicalId, { engineId, sessionId, title, cwd, mode, transcriptPath } = {}) {
    const rec = this.logicals.get(logicalId);
    if (!rec) return null;
    const now = Date.now();
    rec.closedAt = now;
    rec.updatedAt = now;
    if (title) rec.title = title;
    if (cwd) rec.cwd = cwd;
    if (mode) rec.mode = mode;
    if (engineId) {
      rec.activeEngine = engineId;
      const prev = rec.engines[engineId] || { engine: engineId };
      rec.engines[engineId] = {
        engine: engineId,
        sessionId: sessionId || prev.sessionId || null,
        transcriptPath: transcriptPath || prev.transcriptPath || null,
        wrapperPid: null,
        lastActiveAt: now,
      };
    }
    this.saveNow();
    return rec;
  }

  // Record a swap BEFORE spawning the target CLI so scan() can never create a duplicate logical session.
  // Returns a snapshot that can be passed to rollbackSwap() if launching the target CLI fails.
  recordSwap(logicalId, fromEngine, toEngine, { fromSessionId, fromTranscript, digestMd } = {}) {
    const rec = this.logicals.get(logicalId);
    if (!rec) return null;
    const backup = JSON.parse(JSON.stringify(rec));
    const now = Date.now();
    const prevFrom = rec.engines[fromEngine] || { engine: fromEngine };
    rec.engines[fromEngine] = {
      engine: fromEngine,
      sessionId: fromSessionId || prevFrom.sessionId || null,
      transcriptPath: fromTranscript || prevFrom.transcriptPath || null,
      wrapperPid: null,
      lastActiveAt: now,
    };
    const prevTo = rec.engines[toEngine];
    rec.activeEngine = toEngine;
    rec.pendingWrapperPid = null;
    rec.updatedAt = now;
    rec.swapLog = (rec.swapLog || []).concat([{ at: now, from: fromEngine, to: toEngine }]);
    rec.pendingPointer = rec.pendingPointer || {};
    rec.pendingPointer[toEngine] = {
      fromEngine,
      swappedAt: now,
      sinceAt: prevTo ? prevTo.lastActiveAt : null,
      resuming: !!(prevTo && prevTo.sessionId),
    };
    this.syncMirrors(rec, digestMd ? { [fromEngine]: digestMd } : undefined);
    this.saveNow();
    return backup;
  }

  rollbackSwap(logicalId, backup) {
    if (!backup) return;
    this.logicals.set(logicalId, backup);
    this.saveNow();
  }

  setPendingWrapper(logicalId, wrapperPid) {
    const rec = this.logicals.get(logicalId);
    if (!rec) return;
    rec.pendingWrapperPid = wrapperPid || null;
    this.saveNow();
  }

  // Mirror all known engine transcripts + concise Markdown digests into /tmp/terrain-sessions/<id>/
  // so sandboxed agents (which cannot always read ~/.claude or ~/.gemini directly) can read them fast.
  syncMirrors(rec, digests) {
    const dir = path.join(MIRROR_ROOT, rec.id);
    try {
      fs.mkdirSync(MIRROR_ROOT, { recursive: true, mode: 0o700 });
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch { return { mirrors: {}, digests: {} }; }
    const mirrors = {};
    const digestPaths = {};
    const manifest = { logicalSessionId: rec.id, cwd: rec.cwd, activeEngine: rec.activeEngine, syncedAt: new Date().toISOString(), engines: {} };
    for (const [eid, ref] of Object.entries(rec.engines || {})) {
      const dst = path.join(dir, `${eid}.jsonl`);
      let mirrored = false;
      if (ref.transcriptPath && fs.existsSync(ref.transcriptPath)) {
        try {
          fs.copyFileSync(ref.transcriptPath, dst);
          fs.chmodSync(dst, 0o600);
          mirrored = true;
          mirrors[eid] = dst;
        } catch {}
      }
      const dPath = path.join(dir, `${eid}-digest.md`);
      if (digests && digests[eid]) {
        try {
          fs.writeFileSync(dPath, digests[eid], { mode: 0o600 });
          digestPaths[eid] = dPath;
        } catch {}
      } else if (fs.existsSync(dPath)) {
        digestPaths[eid] = dPath;
      }
      manifest.engines[eid] = {
        engine: eid,
        sessionId: ref.sessionId || null,
        digestPath: digestPaths[eid] || null,
        nativeTranscriptPath: ref.transcriptPath || null,
        mirrorTranscriptPath: mirrored ? dst : null,
        lastActiveAt: ref.lastActiveAt ? new Date(ref.lastActiveAt).toISOString() : null,
      };
    }
    try {
      const mf = path.join(dir, 'manifest.json');
      fs.writeFileSync(mf, JSON.stringify(manifest, null, 2), { mode: 0o600 });
    } catch {}
    return { mirrors, digests: digestPaths };
  }

  // Consume the one-shot handoff pointer for `engineId` on this logical session.
  // Returns a concise system context string the first time a prompt is sent after a swap, then clears it.
  consumePointer(logicalId, engineId) {
    const rec = this.logicals.get(logicalId);
    if (!rec || !rec.pendingPointer || !rec.pendingPointer[engineId]) return null;
    const info = rec.pendingPointer[engineId];
    delete rec.pendingPointer[engineId];
    const { mirrors, digests } = this.syncMirrors(rec);
    this.scheduleSave();

    const fromEng = getEngine(info.fromEngine);
    const curEng = getEngine(engineId);
    const lines = [];
    if (info.resuming) {
      lines.push(`[Terrain Session Handoff] You (${curEng.label}) are resuming this logical session (${rec.id}) after ${fromEng.label} worked on it.`);
      if (info.sinceAt) lines.push(`Work happened on ${fromEng.label} after ${new Date(info.sinceAt).toISOString()}.`);
    } else {
      lines.push(`[Terrain Session Handoff] ${fromEng.label} was working on this logical session (${rec.id}) before you (${curEng.label}) took over.`);
    }
    lines.push('All engine sessions belonging to this logical session are stored locally as unencrypted files you can read to catch up:');
    for (const [eid, ref] of Object.entries(rec.engines || {})) {
      const eng = getEngine(eid);
      const role = eid === engineId ? 'this engine' : eid === info.fromEngine ? 'previous engine' : 'sibling engine';
      const parts = [`- ${eng.label} (${eid}, ${role})`];
      if (ref.sessionId) parts.push(`session=${ref.sessionId}`);
      if (digests[eid]) parts.push(`digest=${digests[eid]}`);
      if (mirrors[eid]) parts.push(`raw_jsonl=${mirrors[eid]}`);
      if (ref.transcriptPath) parts.push(`native=${tilde(ref.transcriptPath)}`);
      lines.push(parts.join(' · '));
    }
    lines.push(`Index manifest: ${path.join(MIRROR_ROOT, rec.id, 'manifest.json')}`);
    const primaryFile = digests[info.fromEngine] || mirrors[info.fromEngine] || (rec.engines[info.fromEngine] && rec.engines[info.fromEngine].transcriptPath);
    lines.push(`IMPORTANT: Before answering the user's request, read ${primaryFile || 'the previous engine files above'} (start with the compact Markdown digest, and check raw_jsonl if you need verbatim tool output) so you have complete context on what ${fromEng.label} already did.`);
    return lines.join('\n');
  }
}
