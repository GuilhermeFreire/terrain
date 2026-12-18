// Live multi-engine sessions for the Terrain console.
//
// Engine-agnostic orchestration layer:
//   - Discovers live sessions across all registered engine adapters (Claude Code, Antigravity, …)
//   - Maps live CLI processes into Logical Sessions (≤ 1 engine session per engine)
//   - Supports hot-swapping a logical session between engines while preserving unified history
//     and injecting cross-engine transcript pointers on the next user prompt
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import http from 'node:http';
import { StringDecoder } from 'node:string_decoder';
import { Screen } from './screen.mjs';
import { repoOf, branchPrs, prInfo, onPrUpdate } from './prs.mjs';
import { Progress } from './progress.mjs';
import {
  HOME, alive, readJson, hms, clip, tilde, newer, KEYS, sleep, publicEngineInfo,
} from './engines/base.mjs';
import { getEngine, listEngines, listPublicEngines, resolveEngineId } from './engines/index.mjs';
import { LogicalStore, buildDigestMarkdown } from './handoff.mjs';
import { isNotesSyncSessionId } from './notes-sync.mjs';

const RUN_DIR = path.join(HOME, '.claude-ui', 'run');
const CUI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'cui');
const LAUNCH_LOG = path.join(HOME, '.claude-ui', 'launches.log');
const MAX_READ = 16 << 20;

const MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json',
  '.csv': 'text/csv; charset=utf-8', '.tsv': 'text/tab-separated-values; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.jfif': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif',
  '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.apng': 'image/apng',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.wasm': 'application/wasm',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
  '.pdf': 'application/pdf', '.parquet': 'application/octet-stream', '.geojson': 'application/geo+json',
};

const IMAGE_MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.jfif': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.avif': 'image/avif',
  '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.apng': 'image/apng',
};

function detectImageMime(ext, headBuf) {
  if (IMAGE_MIME[ext]) return IMAGE_MIME[ext];
  if (!headBuf || headBuf.length < 4) return null;
  if (headBuf.length >= 8 && headBuf[0] === 0x89 && headBuf[1] === 0x50 && headBuf[2] === 0x4e && headBuf[3] === 0x47
    && headBuf[4] === 0x0d && headBuf[5] === 0x0a && headBuf[6] === 0x1a && headBuf[7] === 0x0a) return 'image/png';
  if (headBuf[0] === 0xff && headBuf[1] === 0xd8 && headBuf[2] === 0xff) return 'image/jpeg';
  if (headBuf.length >= 6 && (headBuf.subarray(0, 6).toString('ascii') === 'GIF87a' || headBuf.subarray(0, 6).toString('ascii') === 'GIF89a')) return 'image/gif';
  if (headBuf.length >= 12 && headBuf.subarray(0, 4).toString('ascii') === 'RIFF' && headBuf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (headBuf[0] === 0x42 && headBuf[1] === 0x4d) return 'image/bmp';
  return null;
}

// --- multi-terrain root discovery & directory maps (git repos, projects, and plain folders) --------
const SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.next', '.nuxt', 'dist', 'build', 'target', '.cache', '.turbo', '.idea', '.DS_Store']);
const PROJECT_MARKERS = ['package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'Makefile', 'CMakeLists.txt', 'pom.xml', 'build.gradle', 'Gemfile', 'composer.json', 'setup.py', '.agents', '.claude'];
const BROAD_PARENTS = new Set(['/', '/Users', '/home', HOME, path.join(HOME, 'Documents')]);
const IGNORE_PREFIXES = ['/dev', '/proc', '/sys', '/etc', '/usr', '/bin', '/sbin', '/var', '/System', '/Library', '/private/var', '/private/tmp', '/tmp', path.join(HOME, '.claude-ui'), path.join(HOME, '.gemini', 'antigravity-cli'), path.join(HOME, '.claude', 'projects')];

function isIgnoredPath(abs) {
  if (!abs || !abs.startsWith('/')) return true;
  const clean = abs.replace(/\/+$/, '') || '/';
  if (BROAD_PARENTS.has(clean)) return true;
  for (const pre of IGNORE_PREFIXES) {
    if (clean === pre || clean.startsWith(pre + '/')) return true;
  }
  return false;
}

function commonAncestor(a, b) {
  const pa = a.split('/').filter(Boolean), pb = b.split('/').filter(Boolean);
  const out = [];
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    if (pa[i] !== pb[i]) break;
    out.push(pa[i]);
  }
  return '/' + out.join('/');
}
function pathDepth(p) { return p.split('/').filter(Boolean).length; }

const mainlandCache = new Map();
function findMainland(absPath) {
  let startDir = absPath;
  try {
    const st = fs.statSync(absPath);
    if (!st.isDirectory()) startDir = path.dirname(absPath);
  } catch {
    startDir = path.dirname(absPath);
  }
  startDir = path.resolve(startDir);
  if (isIgnoredPath(startDir)) return null;

  const now = Date.now();
  const cached = mainlandCache.get(startDir);
  if (cached && now - cached.at < 60000) return cached.res;

  // 1) Git root is the strongest signal for the "main land" of any file path
  let cur = startDir;
  for (let i = 0; i < 14 && cur && cur !== '/' && cur !== HOME && cur !== '/Users' && cur !== '/home'; i++) {
    try {
      if (fs.existsSync(path.join(cur, '.git'))) {
        const res = { root: cur, kind: 'git' };
        mainlandCache.set(startDir, { at: now, res });
        return res;
      }
    } catch {}
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  // 2) No git root: check common project/workspace root markers
  cur = startDir;
  for (let i = 0; i < 6 && cur && !BROAD_PARENTS.has(cur); i++) {
    for (const mk of PROJECT_MARKERS) {
      try {
        if (fs.existsSync(path.join(cur, mk))) {
          const res = { root: cur, kind: 'project' };
          mainlandCache.set(startDir, { at: now, res });
          return res;
        }
      } catch {}
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  // 3) Fallback: start from the file's directory (may dynamically expand to common ancestor later)
  const res = { root: startDir, kind: 'dir' };
  mainlandCache.set(startDir, { at: now, res });
  return res;
}

async function scanDirCounts(root, maxFiles = 3500) {
  const counts = new Map();
  let seen = 0, rootFiles = 0;
  const walk = async (dir, rel, depth) => {
    if (depth > 4 || seen >= maxFiles) return;
    let ents;
    try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of ents) {
      if (seen >= maxFiles) break;
      const name = ent.name;
      if (!name || SKIP_DIRS.has(name)) continue;
      if (ent.isDirectory()) {
        if (name.startsWith('.') && depth > 1) continue;
        const subRel = rel ? `${rel}/${name}` : name;
        await walk(path.join(dir, name), subRel, depth + 1);
      } else if (ent.isFile() || ent.isSymbolicLink()) {
        seen++;
        if (!rel) rootFiles++;
        else {
          const parts = rel.split('/');
          for (let d = 1; d <= parts.length && d <= 4; d++) {
            const k = parts.slice(0, d).join('/');
            counts.set(k, (counts.get(k) || 0) + 1);
          }
        }
      }
    }
  };
  await walk(root, '', 1);
  if (rootFiles > 0 && !counts.size) counts.set('.', rootFiles);
  return counts;
}

const repoCache = new Map();
function repoInfo(cwd, kind, onReady) {
  let r = repoCache.get(cwd);
  const now = Date.now();
  if (!r) { r = { counts: null, hot: null, branch: null, at: 0, hotAt: 0, busy: false, waiters: [] }; repoCache.set(cwd, r); }
  if (onReady && !r.counts) r.waiters.push(onReady);
  const flush = () => { const ws = r.waiters.splice(0); for (const fn of ws) try { fn(); } catch {} };
  const isGit = kind === 'git' || (kind == null && (() => { try { return fs.existsSync(path.join(cwd, '.git')); } catch { return false; } })());
  if (!r.busy && now - r.at > 60000) {
    r.busy = true;
    if (isGit) {
      execFile('git', ['-C', cwd, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { maxBuffer: 256 << 20 }, (err, out) => {
        r.busy = false; r.at = Date.now();
        if (err) { scanDirCounts(cwd).then(c => { r.counts = c; flush(); }).catch(() => { r.counts = new Map(); flush(); }); return; }
        const counts = new Map();
        let rootFiles = 0;
        for (const f of out.split('\0')) {
          if (!f) continue;
          const parts = f.split('/');
          if (parts.length === 1) { rootFiles++; continue; }
          for (let d = 1; d < parts.length && d <= 4; d++) { const k = parts.slice(0, d).join('/'); counts.set(k, (counts.get(k) || 0) + 1); }
        }
        if (rootFiles > 0 && !counts.size) counts.set('.', rootFiles);
        r.counts = counts;
        flush();
      });
      execFile('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 2500 }, (err, out) => {
        if (!err && out) { r.branch = out.trim(); flush(); }
      });
    } else {
      scanDirCounts(cwd).then(counts => { r.busy = false; r.at = Date.now(); r.counts = counts; flush(); })
        .catch(() => { r.busy = false; r.at = Date.now(); r.counts = new Map(); flush(); });
    }
  }
  return r;
}

const TAG_CORE_STOP = new Set([
  'a','an','the','and','or','but','for','of','in','on','at','to','from','by','with','about','into','onto',
  'over','under','above','below','inside','outside','between','through','before','after','around','without',
  'within','across','along','out','up','down','off','as','is','are','was','were','be','been','being',
  'have','has','had','do','does','did','can','could','should','would','will','shall','may','might','must',
  'this','that','these','those','it','its','my','our','your','we','i','you','me','us','not','no','so','if',
  'when','where','why','how','what','which','who','there','here','now','just','also','still','please','pls',
  'hey','hi','hello','ok','okay','yes','yeah','right','like','some','more','very','really','actually',
  'basically','currently','seems','need','want','let','lets','make','get','got','see','look','take','give',
  'use','using','try','trying','help','check','checking','show','tell','think','know','work','working',
  'thing','things','stuff','something','anything','everything','nothing','someone','anyone','new','untitled',
  "what's","that's","it's","don't","doesn't","can't","won't","isn't","aren't","i'm","we're","you're","they're",
  "let's","there's","here's",
]);
const TAG_ACTION_STOP = new Set([
  ...TAG_CORE_STOP,
  'fix','fixes','fixed','fixing','debug','debugging','investigate','investigating','investigation',
  'explore','exploring','update','updates','updating','updated','add','adds','adding','added',
  'create','creating','implement','implementing','implementation','improve','improvements','improving',
  'refactor','refactoring','change','changes','changing','modify','modifying','build','building',
  'setup','configure','configuring','review','reviewing','analyze','analyzing','analysis',
  'support','enable','allow','handle','handling','issue','issues','problem','problems','bug','bugs',
  'error','errors','code','file','files','session','sessions','question','task','request','text',
]);

export function distillShortTag(title, fallbackPrompt) {
  const pickSource = s => {
    const t = String(s || '').trim();
    if (!t || /^(new|untitled)\s+session$/i.test(t)) return '';
    return t;
  };
  const raw = pickSource(title) || pickSource(fallbackPrompt);
  if (!raw) return 'NEW';

  const cleaned = raw
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/`+/g, ' ')
    .replace(/(?:^|\s)(?:~\/|\/)[\w./-]+/g, m => {
      const base = path.basename(m.trim()).replace(/\.[a-z0-9]{1,6}$/i, '');
      return ' ' + base + ' ';
    })
    .replace(/[’‘]/g, "'")
    .replace(/[*_~[\](){}"“”<>:;!?.,]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) return 'NEW';

  const rawTokens = cleaned.split(' ').map(w => w.replace(/^['\-–—/\\]+|['\-–—/\\]+$/g, '')).filter(Boolean);
  const tokens = [];
  for (let i = 0; i < rawTokens.length; i++) {
    const cur = rawTokens[i], nxt = rawTokens[i + 1];
    if (/^pr$/i.test(cur) && nxt && /^#?\d{1,6}$/.test(nxt)) {
      tokens.push('PR#' + nxt.replace(/^#/, ''));
      i++;
      continue;
    }
    if (cur.includes('_') && cur.length > 10) {
      tokens.push(...cur.split('_').filter(Boolean));
      continue;
    }
    tokens.push(cur);
  }

  const filterTokens = stopSet => {
    const out = [], seen = new Set();
    for (const tok of tokens) {
      const low = tok.toLowerCase();
      if (stopSet.has(low)) continue;
      if (/^\d+$/.test(tok) && tok.length < 2) continue;
      if (low.length === 1 && !/[a-z]/i.test(low)) continue;
      if (seen.has(low)) continue;
      seen.add(low);
      out.push(tok);
      if (out.length === 2) break;
    }
    return out;
  };

  let chosen = filterTokens(TAG_ACTION_STOP);
  if (!chosen.length) chosen = filterTokens(TAG_CORE_STOP);
  if (!chosen.length) chosen = tokens.slice(0, 2);
  if (!chosen.length) return 'NEW';

  const trimWord = w => (w.length > 11 ? w.slice(0, 10) + '…' : w);
  return chosen.length === 2 ? `${trimWord(chosen[0])} ${trimWord(chosen[1])}` : trimWord(chosen[0]);
}

function dirTree(counts, keep) {
  const map = new Map(counts || []);
  const need = new Set();
  for (const p of keep || []) {
    if (!p || p === '.') continue;
    const parts = p.split('/');
    for (let d = 1; d < parts.length && d <= 4; d++) {
      const k = parts.slice(0, d).join('/');
      need.add(k);
      if (!map.has(k)) map.set(k, 1);
    }
  }
  if (!map.size) return [];
  const kids = (prefix, depth) => {
    const out = [];
    for (const [k, n] of map) {
      if (k === '.') { if (depth === 1 && !prefix) out.push({ path: '.', files: n }); continue; }
      if (k.split('/').length !== depth) continue;
      if (prefix && !k.startsWith(prefix + '/')) continue;
      if (depth > 1 && !need.has(k)) continue;
      out.push({ path: k, files: n });
    }
    out.sort((a, b) => b.files - a.files);
    const list = depth === 1 ? out.filter((d, i) => i < 9 || need.has(d.path)) : out.slice(0, 5);
    for (const d of list) { if (d.path === '.') continue; const c = kids(d.path, depth + 1); if (c.length && depth < 4) d.children = c; }
    return list;
  };
  return kids('', 1);
}

function dialogSig(d) {
  if (!d) return null;
  return JSON.stringify([d.title || '', d.text || '', (d.options || []).map(o => o.label || '')]);
}

function subagentSig(sa) {
  if (!sa) return null;
  return JSON.stringify([sa.agentLabel || '', sa.tool || '', sa.preview || '']);
}

function isPermissionDialog(d) {
  if (!d || !Array.isArray(d.options) || !d.options.length) return false;
  if (/(?:^|\n)\s*Requesting permission for:/i.test(d.text || '')) return true;
  if (/^(?:Run this command|Run command|Allow|Approve|Execute|Confirm command|Permission|Sandbox)\b/i.test(d.title || '')) return true;
  return d.options.some(o => /^Yes,\s*(?:run|allow|approve|and always allow)\b/i.test(o.label || ''));
}

// --- one live engine session bound to a logical session -------------------------------------------
class Session {
  constructor(hub, reg, logicalId) {
    this.hub = hub;
    this.pid = reg.pid;
    this.reg = reg;
    this.engine = getEngine(reg.engine);
    this.logicalId = logicalId;
    this.wrapper = null;
    this.conn = null;
    this.screen = null;
    this.dialog = null;
    this.subagentApproval = null;
    this.subagentSeq = 0;
    this._subApproved = null;
    this._permDlgAnswered = null;
    this.pending = null;
    this._queueBusy = false;
    this.status = null;
    this.notice = null;
    this.consolePrompts = new Set();
    this.consoleTexts = new Set();
    this.carriedEvents = [];
    this.carriedTouched = new Map();
    this.carriedTitle = null;
    this.fileKey = crypto.createHmac('sha256', hub.secret).update('files:' + logicalId).digest('hex').slice(0, 24);
    this.fileRoots = new Set();
    this.localImages = new Map();
    this.reset(reg.sessionId);
  }

  applyCarried(carry) {
    if (!carry) return;
    this.carriedEvents = carry.events || [];
    this.carriedTouched = carry.touched || new Map();
    if (carry.title && !this.title) this.carriedTitle = carry.title;
    if (carry.linesAdded) this.linesAdded += carry.linesAdded;
    if (carry.linesRemoved) this.linesRemoved += carry.linesRemoved;
    this.rev++;
  }

  allEvents() {
    return this.carriedEvents.length ? this.carriedEvents.concat(this.events) : this.events;
  }

  reset(sessionId) {
    this.sessionId = sessionId;
    this.file = null; this.offset = 0; this.partial = '';
    this.events = []; this.toolIdx = new Map(); this.usageSeen = new Set();
    this._agyOpenTools = [];
    this.title = null; this.permissionMode = null; this.model = null; this.branch = null; this.effort = null;
    this.context = 0; this.todos = []; this.agents = []; this.bg = []; this.touched = new Map();
    this.terrains = new Map(); this._terrainSeq = 0;
    this.linesAdded = 0; this.linesRemoved = 0; this.firstMs = null; this.lastMs = null;
    this.images = []; this.imgData = new Map();
    this.prRefs = new Map();
    this.queue = [];
    this.progress = new Progress(this);
    this.changedFrom = 0; this.rev = (this.rev || 0) + 1;
    if (sessionId) {
      this.hub.logicals.updateEngineRef(this.logicalId, this.engine.id, { sessionId });
    }
  }

  setSessionId(id) {
    if (!id || id === this.sessionId) return;
    this.reset(id);
    if (this.reg) { this.reg.sessionId = id; this.reg.provisional = false; }
    this.hub.logicals.updateEngineRef(this.logicalId, this.engine.id, { sessionId: id, transcriptPath: this.file });
  }

  get cwd() { return this.reg.cwd; }
  rel(p) { return p && this.cwd && p.startsWith(this.cwd + '/') ? p.slice(this.cwd.length + 1) : p; }

  locate() {
    const f = this.engine.locateTranscript(this);
    if (f) this.hub.logicals.updateEngineRef(this.logicalId, this.engine.id, { sessionId: this.sessionId, transcriptPath: f });
    return f;
  }

  poll() {
    const f = this.locate();
    if (!f) return false;
    let size;
    try { size = fs.statSync(f).size; } catch { return false; }
    if (size < this.offset) { const id = this.sessionId; this.reset(id); this.file = f; }
    if (size === this.offset) return false;
    const len = Math.min(size - this.offset, MAX_READ);
    const buf = Buffer.alloc(len);
    const fd = fs.openSync(f, 'r');
    try { fs.readSync(fd, buf, 0, len, this.offset); } finally { fs.closeSync(fd); }
    this.offset += len;
    const text = this.partial + buf.toString('utf8');
    const parts = text.split('\n');
    this.partial = parts.pop();
    for (const line of parts) {
      if (!line) continue;
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      try { this.engine.ingestRecord(this, o); } catch (e) { console.error(`[cui:${this.engine.id}] could not read a transcript record:`, e.message); }
    }
    return true;
  }

  addImage(key, im, meta) {
    let buf;
    try { buf = Buffer.from(im.data, 'base64'); } catch { return key; }
    this.imgData.set(key, { mime: im.mime || 'image/png', buf });
    this.images.push(Object.assign({ key, w: im.w || null, h: im.h || null, bytes: buf.length }, meta));
    if (this.imgData.size > 40) this.imgData.delete(this.imgData.keys().next().value);
    return key;
  }

  notePrs(text) {
    if (!text || text.length > 2e6) return;
    for (const m of String(text).matchAll(/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/g)) this.prRefs.set(m[1] + '#' + m[2], this.events.length);
  }
  notePrCommand(cmd) {
    const repo = (cmd.match(/(?:-R|--repo)[ =]([\w.-]+\/[\w.-]+)/) || [])[1];
    for (const m of cmd.matchAll(/\bgh\s+pr\s+(?:view|checks|create|merge|edit|comment|review|diff|ready|close|reopen)\s+(\d+)\b/g)) this.prRefs.set((repo || '@') + '#' + m[1], this.events.length);
    this.notePrs(cmd);
  }
  prView() {
    const repo = repoOf(this.cwd);
    const own = branchPrs(repo, this.branch);
    const mentioned = [...this.prRefs].sort((a, b) => b[1] - a[1]).map(([r]) => r.startsWith('@#') ? (repo ? repo + r.slice(1) : null) : r).filter(Boolean).slice(0, 8);
    const week = Date.now() - 7 * 864e5;
    const rows = [...new Set([...own, ...mentioned])].map(ref => Object.assign({ source: own.includes(ref) ? 'branch' : 'mentioned', home: repo }, prInfo(ref)))
      .filter(r => r.source !== 'branch' || r.loading || r.error || r.state === 'OPEN' || Date.parse(r.updatedAt) > week);
    const rank = r => r.source === 'branch' ? 0 : r.state === 'OPEN' || r.loading ? 1 : 2;
    return rows.sort((a, b) => rank(a) - rank(b)).slice(0, 5);
  }

  push(ev) { ev.rev = 1; ev.at = ev.at || this.lastMs || Date.now(); this.events.push(ev); this.mark(this.events.length - 1); return ev; }
  mark(i) { this.changedFrom = Math.min(this.changedFrom, i); this.rev++; }

  resolveAbsPath(p) {
    if (!p) return null;
    let s = String(p).trim().replace(/^file:\/\//i, '').replace(/\\ /g, ' ');
    s = s.replace(/[.,;:'"`)\]]+$/, '');
    if (!s) return null;
    if (s === '~') s = HOME;
    else if (s.startsWith('~/')) s = path.join(HOME, s.slice(2));
    else if (!path.isAbsolute(s)) {
      if (!this.cwd) return null;
      s = path.resolve(this.cwd, s);
    }
    return path.resolve(s);
  }

  ensurePrimaryTerrain() {
    if (!this.cwd) return null;
    const absCwd = path.resolve(this.cwd);
    for (const t of this.terrains.values()) if (t.primary) return t;
    const ml = findMainland(absCwd) || { root: absCwd, kind: 'dir' };
    // Keep starting cwd itself as the primary root if it's already a git/project root or cwd
    const root = ml.kind === 'git' ? ml.root : absCwd;
    const existing = this.terrains.get(root);
    if (existing) { existing.primary = true; return existing; }
    const t = { root, kind: ml.kind, primary: true, order: ++this._terrainSeq, lastSeq: 0, ops: 0, touched: new Map() };
    this.terrains.set(root, t);
    return t;
  }

  _expandTerrainRoot(t, newRoot, newKind) {
    const oldRoot = t.root;
    if (newRoot === oldRoot) return t;
    const prefix = path.relative(newRoot, oldRoot);
    if (!prefix || prefix.startsWith('..')) return t;
    this.terrains.delete(oldRoot);
    const rekeyed = new Map();
    for (const [k, v] of t.touched) {
      const nk = k === '.' ? prefix : `${prefix}/${k}`;
      rekeyed.set(nk, Object.assign({}, v, { path: nk }));
    }
    t.root = newRoot;
    if (newKind) t.kind = newKind;
    t.touched = rekeyed;
    this.terrains.set(newRoot, t);
    return t;
  }

  ensureTerrainFor(absPath) {
    if (!absPath || isIgnoredPath(absPath)) return null;
    this.ensurePrimaryTerrain();

    // 1) Already inside an existing terrain? Pick the deepest matching one.
    let best = null;
    for (const t of this.terrains.values()) {
      if (absPath === t.root || absPath.startsWith(t.root + '/')) {
        if (!best || t.root.length > best.root.length) best = t;
      }
    }
    if (best) return best;

    // 2) Resolve mainland (git root -> project marker -> immediate dir)
    const ml = findMainland(absPath);
    if (!ml) return null;
    if (this.terrains.has(ml.root)) return this.terrains.get(ml.root);

    // 3) If a newly discovered git/project root encloses an existing plain-dir terrain, expand & absorb it
    if (ml.kind !== 'dir') {
      for (const t of [...this.terrains.values()]) {
        if (!t.primary && t.kind === 'dir' && t.root.startsWith(ml.root + '/')) {
          return this._expandTerrainRoot(t, ml.root, ml.kind);
        }
      }
    }

    // 4) Dynamic neighbor/parent expansion for plain directories:
    //    if an agent started in a specific subfolder and expands to sibling/parent folders, grow the terrain upward
    if (ml.kind === 'dir') {
      for (const t of [...this.terrains.values()]) {
        if (t.kind !== 'dir') continue;
        const lca = commonAncestor(t.root, ml.root);
        if (!lca || BROAD_PARENTS.has(lca) || isIgnoredPath(lca)) continue;
        const dOld = pathDepth(t.root) - pathDepth(lca);
        const dNew = pathDepth(ml.root) - pathDepth(lca);
        if (dOld <= 2 && dNew <= 2) {
          return this._expandTerrainRoot(t, lca, 'dir');
        }
      }
    }

    const t = { root: ml.root, kind: ml.kind, primary: false, order: ++this._terrainSeq, lastSeq: 0, ops: 0, touched: new Map() };
    this.terrains.set(ml.root, t);
    return t;
  }

  touch(p, kind, by = 'main') {
    if (!p) return;
    const abs = this.resolveAbsPath(p);
    if (abs) {
      const T = this.ensureTerrainFor(abs);
      if (T) {
        const seq = this.events.length;
        T.lastSeq = Math.max(T.lastSeq, seq);
        T.ops++;
        const rel = path.relative(T.root, abs);
        if (rel && rel !== '.' && !rel.startsWith('..')) {
          let isDir = false;
          try { isDir = fs.statSync(abs).isDirectory(); } catch {}
          if (!isDir) {
            const cur = T.touched.get(rel) || { path: rel, events: [], by, last: 0 };
            if (by !== 'main') cur.by = by;
            cur.events.push(kind);
            cur.last = seq;
            T.touched.set(rel, cur);
          }
        }
      }
    }
    // Keep primary cwd `this.touched` updated for legacy/carryover compatibility
    const r = this.rel(p);
    if (!r || r.startsWith('/') || r.startsWith('~')) return;
    const t = this.touched.get(r) || { path: r, events: [], by, last: 0 };
    if (by !== 'main') t.by = by;
    t.events.push(kind); t.last = this.events.length;
    this.touched.set(r, t);
  }

  noteCommandPaths(cmd) {
    if (!cmd) return;
    const s = String(cmd);
    const hits = new Set();
    // 1) Explicit `cd <dir>` and `git -C <dir>`
    for (const m of s.matchAll(/\b(?:cd|pushd)\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/g)) {
      const dir = m[1] || m[2] || m[3];
      if (dir && dir !== '-' && !dir.startsWith('$')) hits.add(dir);
    }
    for (const m of s.matchAll(/\bgit\s+(?:-\w+\s+)*-C\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/g)) {
      const dir = m[1] || m[2] || m[3];
      if (dir && !dir.startsWith('$')) hits.add(dir);
    }
    // 2) Absolute paths under HOME (or ~/) referenced in the command
    for (const m of s.matchAll(/(?:^|[\s"'(=:])((?:\/(?:Users|home)\/|~\/)[^\s"'`;&|<>]+)/g)) {
      hits.add(m[1]);
    }
    for (const raw of hits) {
      const abs = this.resolveAbsPath(raw);
      if (!abs || isIgnoredPath(abs)) continue;
      try {
        if (fs.existsSync(abs)) this.touch(abs, 'bash');
      } catch {}
    }
  }

  buildTerrainsView() {
    const primary = this.ensurePrimaryTerrain();
    // Merge carriedTouched into primary terrain if present (after engine hot-swap)
    const carried = this.carriedTouched;
    const list = [...this.terrains.values()];
    // Keep primary + up to 5 most recently active other terrains
    const others = list.filter(t => !t.primary).sort((a, b) => b.lastSeq - a.lastSeq || a.order - b.order).slice(0, 5);
    others.sort((a, b) => a.order - b.order);
    const kept = primary ? [primary, ...others] : others;

    let active = primary || kept[0] || null;
    for (const t of kept) {
      if (!active || t.lastSeq > active.lastSeq) active = t;
    }

    const terrains = kept.map(t => {
      const ri = repoInfo(t.root, t.kind, () => { this.rev++; this.hub.changed(this); });
      const tMap = new Map();
      if (t.primary && carried && carried.size) {
        for (const [k, v] of carried) tMap.set(k, { path: v.path, events: v.events.slice(), by: v.by, last: v.last });
      }
      for (const [k, v] of t.touched) {
        const cur = tMap.get(k);
        if (cur) { cur.events = cur.events.concat(v.events); cur.last = this.carriedEvents.length + v.last; }
        else tMap.set(k, { path: v.path, events: v.events.slice(), by: v.by, last: this.carriedEvents.length + v.last });
      }
      const recent = [...tMap.values()].sort((a, b) => b.last - a.last).slice(0, 14);
      const touched = recent.map(x => ({ path: x.path, events: x.events.slice(-6), by: x.by }));
      const dirs = dirTree(ri.counts, touched.map(x => x.path));
      const survey = null;
      return {
        id: t.root,
        name: path.basename(t.root) || t.root,
        root: tilde(t.root),
        absRoot: t.root,
        kind: t.kind,
        branch: ri.branch || (t.primary ? this.branch : null) || null,
        primary: !!t.primary,
        lastSeq: t.lastSeq,
        ops: t.ops || touched.reduce((a, x) => a + x.events.length, 0),
        dirs,
        touched,
        survey,
      };
    });

    const activeView = terrains.find(t => active && t.id === active.root) || terrains[0] || {
      id: this.cwd || '', name: path.basename(this.cwd || ''), root: tilde(this.cwd || ''), absRoot: this.cwd || '',
      kind: 'dir', branch: this.branch || null, primary: true, lastSeq: 0, ops: 0, dirs: [], touched: [], survey: null,
    };
    return { terrains, activeTerrainId: activeView.id, activeRepo: activeView };
  }

  unqueue(text) {
    const k = this.queue.findIndex(q => q.text.trim() === String(text).trim());
    if (k >= 0) { this.queue.splice(k, 1); this.rev++; }
  }

  onHook(h) {
    const ctx = {
      takeInjection: prompt => this.hub.takeInjection(this.pid, prompt),
      consumePointer: () => this.hub.logicals.consumePointer(this.logicalId, this.engine.id),
    };
    const reply = this.engine.onHook(this, h, ctx);
    if (this.file) this.hub.logicals.updateEngineRef(this.logicalId, this.engine.id, { sessionId: this.sessionId, transcriptPath: this.file });
    return reply;
  }

  clearPending() { if (this.pending) { this.pending = null; this.rev++; } }

  onStatus(j) {
    const viewers = this.hub.viewers(this.logicalId, this.pid);
    const line = this.engine.onStatus(this, j, viewers, this.hub.port);
    if (this.sessionId || this.file || this.title) {
      this.hub.logicals.updateEngineRef(this.logicalId, this.engine.id, {
        sessionId: this.sessionId, transcriptPath: this.file, title: this.title || undefined,
      });
    }
    return line;
  }

  attach(w) {
    if (this.wrapper && this.wrapper.socket === w.socket && this.conn) return;
    this.wrapper = w;
    this.screen = new Screen(40, 120, this.engine.id);
    const dec = new StringDecoder('utf8');
    const conn = net.createConnection(w.socket);
    this.conn = conn;
    let buf = '';
    conn.on('connect', () => conn.write('{"subscribe":true}\n'));
    conn.on('data', d => {
      buf += d.toString('utf8');
      const parts = buf.split('\n');
      buf = parts.pop();
      for (const p of parts) {
        if (!p) continue;
        let m; try { m = JSON.parse(p); } catch { continue; }
        if (m.size) this.screen.resize(m.size[0], m.size[1]);
        if (m.out) { this.screen.write(dec.write(Buffer.from(m.out, 'base64'))); this.screenDirty(); }
      }
    });
    const drop = () => { if (this.conn === conn) { this.conn = null; this.wrapper = null; this.dialog = null; this.subagentApproval = null; this.rev++; this.hub.changed(this); this.hub.listChanged(); } };
    conn.on('error', drop);
    conn.on('close', drop);
    this.rev++;
  }

  refreshScreen(emit = false) {
    if (!this.screen) return false;
    const d = this.screen.dialog();
    const hadDlg = !!this.dialog;
    const was = JSON.stringify(this.dialog);
    let sa = this.screen.subagentApproval ? this.screen.subagentApproval() : null;
    const hadSa = !!this.subagentApproval;
    const wasSa = JSON.stringify(this.subagentApproval);
    const now = Date.now();
    // Suppress stale-frame flash-back of a just-approved subagent banner while the CLI processes Ctrl+K,
    // but immediately surface a DIFFERENT waiting subagent banner if one replaces it.
    if (sa && this._subApproved) {
      const elapsed = now - this._subApproved.at;
      if (subagentSig(sa) === this._subApproved.sig && elapsed < 700) {
        sa = null;
        setTimeout(() => this.screenDirty(), Math.max(80, 720 - elapsed));
      } else {
        this._subApproved = null;
      }
    } else if (!sa) {
      this._subApproved = null;
    }
    const md = this.screen.mode();
    if (md && md !== this.permissionMode) { this.permissionMode = md; this.rev++; if (emit) this.hub.changed(this); }
    const sp = this.screen.spinner();
    const spKey = sp ? sp.verb + (sp.thinking ? '+' : '') + (sp.tool ? '!' : '') : '';
    if (spKey !== (this.spinKey || '')) {
      this.spinKey = spKey;
      this.spin = sp ? { verb: sp.verb, thinking: !!sp.thinking, tool: !!sp.tool, since: this.spin ? this.spin.since : Date.now() - sp.seconds * 1000 } : null;
      this.rev++; if (emit) this.hub.changed(this);
    }
    this.dialog = d;
    if (sa && !hadSa) this.subagentSeq++;
    this.subagentApproval = sa;
    let pendingChanged = false;
    const dSig = dialogSig(d);
    if (this._permDlgAnswered) {
      if (!d || (dSig !== this._permDlgAnswered.sig) || (now - this._permDlgAnswered.at > 2000)) {
        this._permDlgAnswered = null;
        pendingChanged = true;
      } else {
        setTimeout(() => this.screenDirty(), Math.max(120, 2050 - (now - this._permDlgAnswered.at)));
      }
    }
    if (this.pending) {
      if (d) {
        if (this.pending.answered) {
          // If a DIFFERENT dialog (e.g. Command #2) appeared on screen, or the dialog is still stuck >2s
          // after answering, drop the stale answered pending so the active dialog surfaces as a fresh approval.
          const sigChanged = !!(this.pending.answeredSig && dSig !== this.pending.answeredSig);
          const timedOut = now - this.pending.answered > 2000;
          if (sigChanged || timedOut) {
            this.pending = null;
            pendingChanged = true;
          } else {
            setTimeout(() => this.screenDirty(), Math.max(120, 2050 - (now - this.pending.answered)));
          }
        } else {
          this.pending.seen = true;
          this.pending.goneAt = null;
        }
      } else if (this.pending.answered) {
        this.pending.goneAt = this.pending.goneAt || now;
        if (now - this.pending.goneAt > 350) { this.clearPending(); pendingChanged = true; }
        else setTimeout(() => this.screenDirty(), 400);
      } else if (this.pending.seen) {
        this.pending.goneAt = this.pending.goneAt || now;
        if (now - this.pending.goneAt > 800) { this.clearPending(); pendingChanged = true; }
        else setTimeout(() => this.screenDirty(), 900);
      }
    }
    const dlgChanged = JSON.stringify(d) !== was;
    const saChanged = JSON.stringify(sa) !== wasSa;
    if (dlgChanged || saChanged || pendingChanged) {
      this.rev++;
      if (emit) {
        this.hub.changedNow(this);
        if (hadDlg !== !!d || hadSa !== !!sa || pendingChanged) this.hub.listChangedNow();
      }
      return true;
    }
    return false;
  }

  screenDirty() {
    if (this.dlgT) return;
    this.dlgT = setTimeout(() => {
      this.dlgT = null;
      this.refreshScreen(true);
    }, 40);
  }

  write(data) {
    if (!this.conn) throw new Error(`This session was not started with ${this.engine.cliHint}, so the console can only watch it.`);
    this.conn.write(JSON.stringify({ write: data }) + '\n');
  }

  _isBusy() {
    return this.reg.status === 'busy' || !!(this.engineSpin || this.spin);
  }

  async _clearInputBox(text) {
    const lines = String(text || '').split('\n').length;
    for (let i = 0; i < Math.min(lines + 2, 24); i++) {
      this.write('\x05\x15');
      if (i < lines) this.write('\x7f');
      await sleep(25);
    }
  }

  async _waitUntilIdle(timeoutMs = 1800) {
    const start = Date.now();
    const minWait = this.engine.capabilities.nativeQueue ? 350 : 280;
    await sleep(minWait);
    while (Date.now() - start < timeoutMs) {
      this.refreshScreen(false);
      const idle = this.engine.capabilities.nativeQueue
        ? (!this.spin && !this.dialog && !this.pending)
        : (this.reg.status !== 'busy' && !this.engineSpin && !this.spin && !this.dialog && !this.pending);
      if (idle) break;
      await sleep(60);
    }
    await sleep(140);
  }

  async prompt(text, { trackQueue = true, forceQueue = false, origin = 'console' } = {}) {
    text = String(text || '').replace(/\x1b/g, '').replace(/\r\n?/g, '\n');
    const trimmed = text.trim();
    if (!trimmed) return;
    // Never write a prompt + Enter into an open modal dialog (confirmation, question, or menu),
    // which would swallow the message and let Enter silently confirm the first highlighted option.
    // Inline subagent banners sit above an active "> " prompt box, so typing there is still allowed.
    if (this.screen) this.refreshScreen(false);
    const hasPromptBox = this.screen ? this.screen.hasPromptBox() : true;
    const liveDlg = this.dialog;
    const livePending = this.pending && !this.pending.answered ? this.pending : null;
    if (liveDlg || (livePending && !this.subagentApproval && !hasPromptBox)) {
      this.hub.changedNow(this);
      this.hub.listChangedNow();
      throw new Error('A confirmation or menu dialog is open in the terminal — answer or cancel it first so your message isn’t swallowed.');
    }
    this.hub.noteInjection(this.pid, text);
    this.consoleTexts.add(trimmed);
    // Engines that don't emit native queue-operation records in their transcript (e.g. Antigravity)
    // still queue messages in memory while busy; surface them immediately in the console's queued tray.
    const busy = forceQueue || this._isBusy();
    if (trackQueue && !this.engine.capabilities.nativeQueue && busy && !trimmed.startsWith('/')) {
      this.queue.push({ text, at: Date.now(), hidden: false, origin });
      this.rev++;
      this.hub.changed(this);
    }
    this.write('\x1b[200~' + text + '\x1b[201~');
    await sleep(150);
    this.write('\r');
  }

  key(name) {
    if (/^[1-9]$/.test(name)) return this.write(name);
    if (!KEYS[name]) throw new Error('unknown key ' + name);
    this.write(KEYS[name]);
  }

  async popQueued() {
    if (this._queueBusy) return { ok: false, busy: true, text: '' };
    const visible = this.queue.filter(q => !q.hidden);
    if (!visible.length) return { ok: true, text: '' };
    this._queueBusy = true;
    try {
      let text = '';
      if (this.engine.capabilities.nativeQueue) {
        text = visible.map(q => q.text).join('\n');
        this.queue = this.queue.filter(q => q.hidden);
      } else {
        const last = visible[visible.length - 1];
        text = last.text;
        const idx = this.queue.lastIndexOf(last);
        if (idx >= 0) this.queue.splice(idx, 1);
      }
      this.rev++;
      this.hub.changed(this);
      if (this.conn) {
        this.write(KEYS.up);
        await sleep(140);
        await this._clearInputBox(text);
      }
      return { ok: true, text };
    } finally {
      this._queueBusy = false;
    }
  }

  async sendQueuedNow({ index, at, text } = {}) {
    if (!this.conn) throw new Error(`This session was not started with ${this.engine.cliHint}, so the console can only watch it.`);
    if (this._queueBusy) return { ok: false, busy: true };
    const visible = this.queue.filter(q => !q.hidden);
    if (!visible.length) return { ok: true, sent: false };
    let target = null;
    if (at != null && text != null) {
      target = visible.find(q => q.at === at && clip(q.text, 4000) === text);
    }
    if (!target && text != null) {
      target = visible.find(q => q.text === text || clip(q.text, 4000) === text);
    }
    if (!target && Number.isInteger(index) && index >= 0 && index < visible.length) {
      target = visible[index];
    }
    if (!target) return { ok: true, sent: false };

    const remaining = visible.filter(q => q !== target);
    const wasBusy = this._isBusy() || !!(this.pending || this.dialog);
    this._queueBusy = true;
    try {
      this.queue = this.queue.filter(q => q.hidden);
      this.rev++;
      this.hub.changedNow(this);

      // Dismiss any open permission/menu dialog so Up pops the input queue rather than navigating options
      if (this.pending || this.dialog) {
        this.write(KEYS.esc);
        await sleep(200);
        this.refreshScreen(false);
      }

      // Pop and clear the CLI's terminal queue before interrupting so Esc never duplicates or drops items
      if (this.engine.capabilities.nativeQueue) {
        this.write(KEYS.up);
        await sleep(140);
        await this._clearInputBox(visible.map(q => q.text).join('\n'));
      } else {
        for (let i = visible.length - 1; i >= 0; i--) {
          this.write(KEYS.up);
          await sleep(140);
          await this._clearInputBox(visible[i].text);
        }
      }

      const didInterrupt = wasBusy || this._isBusy() || !!(this.pending || this.dialog);
      if (didInterrupt) {
        this.write(KEYS.esc);
        await this._waitUntilIdle(1800);
      }

      // Consume any popAll transcript record before sending the target and re-queuing remaining items
      this.poll();

      await this.prompt(target.text, { trackQueue: false });

      if (remaining.length) {
        const waitStart = Date.now();
        await sleep(350);
        while (Date.now() - waitStart < 900) {
          this.refreshScreen(false);
          if (this._isBusy()) break;
          await sleep(60);
        }
        for (const rem of remaining) {
          await this.prompt(rem.text, { forceQueue: !this.engine.capabilities.nativeQueue, origin: rem.origin || 'console' });
          await sleep(120);
        }
      }

      this.hub.changedNow(this);
      return { ok: true, sent: true, interrupted: didInterrupt, text: target.text, remaining: remaining.length };
    } finally {
      this._queueBusy = false;
    }
  }

  async answer({ choice, choices, text }) {
    const p = this.pending;
    if (p && p.kind === 'question') {
      const qs = p.input.questions || [];
      const qIdx = Math.min(p.qIndex || 0, Math.max(0, qs.length - 1));
      const curQ = qs[qIdx] || {};
      const curOpts = curQ.options || [];
      const isMulti = !!(curQ.multiSelect || curQ.is_multi_select);
      const cleanText = String(text || '').replace(/\x1b/g, '').replace(/\r\n?/g, ' ').trim();

      if (this.engine.id === 'antigravity') {
        const dOpts = (this.dialog && this.dialog.options) || [];
        let pos = Math.max(0, dOpts.findIndex(o => o.selected));
        const moveTo = async target => {
          const steps = target - pos;
          for (let i = 0; i < Math.abs(steps); i++) { this.write(steps > 0 ? KEYS.down : KEYS.up); await sleep(50); }
          pos = target;
        };
        if (isMulti && Array.isArray(choices) && choices.length) {
          const idxs = [...new Set(choices.map(c => +c - 1).filter(n => Number.isInteger(n) && n >= 0 && n < curOpts.length))].sort((a, b) => a - b);
          for (const idx of idxs) { await moveTo(idx); this.write(' '); await sleep(70); }
          if (cleanText) {
            await moveTo(curOpts.length); await sleep(70); this.write('\r'); await sleep(220);
            this.write(cleanText); await sleep(120); this.write('\r');
          } else {
            await sleep(80); this.write('\r');
          }
        } else if (choice === 'other') {
          await moveTo(curOpts.length); await sleep(70); this.write('\r'); await sleep(220);
          this.write(cleanText); await sleep(120); this.write('\r');
        } else {
          await moveTo(Math.max(0, (+choice || 1) - 1)); await sleep(70); this.write('\r');
        }
      } else if (choice === 'other') {
        const opts = (this.dialog && this.dialog.options) || [];
        const other = opts.find(o => /^type something/i.test(o.label));
        const n = other ? other.n : curOpts.length + 1;
        this.write(String(n));
        await sleep(250);
        this.write(cleanText);
        await sleep(120);
        this.write('\r');
      } else if (this.dialog && !this.dialog.numbered && /^\d+$/.test(String(choice))) {
        await this.menu(+choice);
      } else {
        this.write(String(choice));
      }

      if (qIdx + 1 < qs.length) { p.qIndex = qIdx + 1; this.rev++; }
      else { p.answered = Date.now(); this.rev++; }
      return;
    }

    if (choice === 'ctrl-k' || choice === 'alt-j') {
      this.key(choice);
      if (choice === 'ctrl-k') {
        if (p) { p.answered = Date.now(); p.answeredSig = dialogSig(this.dialog); }
        const curSa = this.subagentApproval || (this.screen && this.screen.subagentApproval ? this.screen.subagentApproval() : null);
        this._subApproved = curSa ? { sig: subagentSig(curSa), at: Date.now() } : null;
        this.subagentApproval = null;
        this.rev++;
        setTimeout(() => this.screenDirty(), 160);
        setTimeout(() => this.screenDirty(), 480);
      } else {
        setTimeout(() => this.screenDirty(), 160);
      }
      return;
    }
    const liveDlg = this.screen ? this.screen.dialog() : this.dialog;
    if (liveDlg) this.dialog = liveDlg;
    const answeredSig = dialogSig(liveDlg);
    const markAnswered = () => {
      const now = Date.now();
      if (p) { p.answered = now; p.answeredSig = answeredSig; }
      else if (answeredSig) { this._permDlgAnswered = { sig: answeredSig, at: now }; }
    };
    // Guard against typing bare 'y'/'n' into an open "> " prompt box when no real y/n confirmation
    // dialog is on screen. If a real numbered/cursor parent dialog or subagent banner IS on screen,
    // translate 'y'/'n' to the matching action cleanly instead of dropping or typing 'y'.
    if (choice === 'y' || choice === 'n') {
      const liveSub = (this.screen && this.screen.subagentApproval) ? this.screen.subagentApproval() : this.subagentApproval;
      const box = this.screen ? this.screen.confirmBox() : null;
      const hasExplicitYN = !!(box && box.options && box.options.some(o => o.key === choice));
      const hasDialogYN = !!(liveDlg && /\(y\/n\)|y\s+to\s+allow/i.test(liveDlg.footer || ''));
      if (!hasExplicitYN && !hasDialogYN) {
        if (liveDlg && liveDlg.options && liveDlg.options.length) {
          const isNeg = o => /^(no|deny|reject|cancel|dismiss)\b/i.test(o.label || '');
          const picked = choice === 'y'
            ? (liveDlg.options.find(o => !isNeg(o)) || liveDlg.options[0])
            : liveDlg.options.find(isNeg);
          if (picked) {
            if (liveDlg.numbered) this.write(String(picked.n));
            else await this.menu(picked.n);
          } else {
            this.key('esc');
          }
          if (text && p && p.kind === 'permission') { await sleep(700); await this.prompt(text); }
          this.dialog = null;
          markAnswered();
          this.rev++;
          setTimeout(() => this.screenDirty(), 180);
          setTimeout(() => this.screenDirty(), 500);
          return;
        }
        if (liveSub && choice === 'y') {
          this.key('ctrl-k');
          this._subApproved = { sig: subagentSig(liveSub), at: Date.now() };
          this.subagentApproval = null;
          markAnswered();
          this.rev++;
          setTimeout(() => this.screenDirty(), 160);
          setTimeout(() => this.screenDirty(), 480);
          return;
        }
        if (p) { p.answered = Date.now(); p.answeredSig = answeredSig; this.rev++; }
        throw new Error('No y/n confirmation dialog active on screen (blocked stray "' + choice + '")');
      }
    }
    if (this.dialog && !this.dialog.numbered && /^\d+$/.test(String(choice))) {
      await this.menu(+choice);
      if (text && p && p.kind === 'permission') { await sleep(700); await this.prompt(text); }
    } else {
      this.write(String(choice));
      if (text && p && p.kind === 'permission') { await sleep(700); await this.prompt(text); }
    }
    this.dialog = null;
    markAnswered();
    this.rev++;
    setTimeout(() => this.screenDirty(), 180);
    setTimeout(() => this.screenDirty(), 500);
  }

  page(target) {
    const t = String(target || '').trim();
    if (/^https?:\/\//i.test(t)) {
      let u;
      try { u = new URL(t); } catch { throw new Error('Not a valid link: ' + t); }
      if (/^(127\.0\.0\.1|localhost|\[::1\])$/.test(u.hostname) && +(u.port || 80) === this.hub.port) throw new Error('That link points at the console itself.');
      return { kind: 'url', url: u.href };
    }
    let p = t.replace(/^file:\/\//, '').replace(/[?#].*$/, '');
    try { p = decodeURIComponent(p); } catch {}
    p = p.replace(/^~(?=\/)/, HOME);
    if (!path.isAbsolute(p)) p = path.resolve(this.cwd || HOME, p);
    if (!/\.(html?|svg)$/i.test(p)) throw new Error('Only .html pages open in a pane.');
    let st;
    try { st = fs.statSync(p); } catch { throw new Error('No such file: ' + tilde(p)); }
    if (!st.isFile()) throw new Error('Not a file: ' + tilde(p));
    const dir = path.dirname(p);
    this.fileRoots.add(dir === HOME || dir === '/' ? p : dir);
    return { kind: 'file', url: `${this.hub.filesBase || ''}/files/${this.fileKey}${p.split('/').map(encodeURIComponent).join('/')}`, path: tilde(p), abs: p };
  }

  registerLocalImage(absPath, mime) {
    const key = crypto.createHash('sha256').update(absPath).digest('hex').slice(0, 16);
    this.localImages.set(key, { abs: absPath, mime });
    if (this.localImages.size > 120) this.localImages.delete(this.localImages.keys().next().value);
    return key;
  }

  // Read a local text/markdown/image file referenced by a link in a message or pane (e.g. file:///path/to/doc.md#L285-L371 or plots/fig.png)
  readFile(target, baseDir) {
    let raw = String(target || '').trim();
    if (!raw) throw new Error('No file specified.');
    if (/^https?:\/\//i.test(raw)) throw new Error('Web links open in the browser, not a file pane.');

    // Extract optional line range from #L285-L371, #L285-371, #L285, or :285-371, :285
    let lineStart = null, lineEnd = null;
    const hashM = raw.match(/#L?(\d+)(?:-L?(\d+))?$/i);
    if (hashM) {
      lineStart = +hashM[1];
      lineEnd = hashM[2] ? +hashM[2] : lineStart;
      raw = raw.slice(0, hashM.index).replace(/\?.*$/, '');
    } else {
      raw = raw.replace(/[?#].*$/, '');
      const colM = raw.match(/:(\d+)(?:-(\d+))?$/);
      if (colM) {
        lineStart = +colM[1];
        lineEnd = colM[2] ? +colM[2] : lineStart;
        raw = raw.slice(0, colM.index);
      }
    }
    if (lineStart != null && lineEnd != null && lineEnd < lineStart) [lineStart, lineEnd] = [lineEnd, lineStart];

    let p = raw.replace(/^file:\/\//i, '');
    try { p = decodeURIComponent(p); } catch {}
    p = p.replace(/^~(?=\/|$)/, HOME);
    if (!path.isAbsolute(p)) {
      const cleanBase = typeof baseDir === 'string' && path.isAbsolute(baseDir) ? path.normalize(baseDir) : null;
      if (cleanBase) {
        const fromBase = path.resolve(cleanBase, p);
        if (fs.existsSync(fromBase)) p = fromBase;
        else p = path.resolve(this.cwd || HOME, p);
      } else {
        p = path.resolve(this.cwd || HOME, p);
      }
    }
    p = path.normalize(p);

    // Guard against obvious secret/credential files
    const segs = p.split(path.sep);
    const base = path.basename(p).toLowerCase();
    if (segs.some(seg => seg === '.ssh' || seg === '.aws' || seg === '.gnupg')
      || /^\.env(\.|$)/.test(base) || base === '.netrc' || base === '.npmrc'
      || /^(id_rsa|id_ed25519|id_ecdsa)(\.pub)?$/.test(base) || /\.(pem|key|p12|pfx)$/.test(base)
      || p === path.join(HOME, '.claude-ui', 'token')) {
      throw new Error('Blocked for security: ' + tilde(p));
    }

    let st;
    try { st = fs.statSync(p); } catch { throw new Error('No such file: ' + tilde(p)); }
    if (!st.isFile()) throw new Error('Not a file: ' + tilde(p));

    const ext = path.extname(p).toLowerCase();
    let imgMime = IMAGE_MIME[ext] || null;
    if (!imgMime && st.size > 0) {
      const hdr = Buffer.alloc(Math.min(st.size, 16));
      const hfd = fs.openSync(p, 'r');
      try { fs.readSync(hfd, hdr, 0, hdr.length, 0); } finally { fs.closeSync(hfd); }
      imgMime = detectImageMime(ext, hdr);
    }

    if (imgMime) {
      const imageKey = this.registerLocalImage(p, imgMime);
      const isSvg = imgMime === 'image/svg+xml';
      let svgExtra = {};
      if (isSvg) {
        const MAX_SVG = 512 * 1024;
        const readLen = Math.min(st.size, MAX_SVG);
        const buf = Buffer.alloc(readLen);
        const fd = fs.openSync(p, 'r');
        try { fs.readSync(fd, buf, 0, readLen, 0); } finally { fs.closeSync(fd); }
        const content = buf.toString('utf8');
        svgExtra = {
          content,
          lineCount: content ? content.split('\n').length : 0,
          truncated: st.size > MAX_SVG,
        };
      }
      return Object.assign({
        path: tilde(p),
        abs: p,
        name: path.basename(p),
        ext,
        isImage: true,
        isSvg,
        mime: imgMime,
        size: st.size,
        mtimeMs: st.mtimeMs,
        imageKey,
        isMarkdown: false,
      }, svgExtra);
    }

    const MAX_BYTES = 512 * 1024;
    const readLen = Math.min(st.size, MAX_BYTES);
    const buf = Buffer.alloc(readLen);
    const fd = fs.openSync(p, 'r');
    try { fs.readSync(fd, buf, 0, readLen, 0); } finally { fs.closeSync(fd); }

    // Reject binary files (null byte in prefix)
    const sample = buf.subarray(0, Math.min(buf.length, 8192));
    if (sample.includes(0)) throw new Error('Binary file cannot be previewed as text: ' + path.basename(p));

    const content = buf.toString('utf8');
    const isMarkdown = ext === '.md' || ext === '.mdx' || ext === '.markdown';
    const lineCount = content ? content.split('\n').length : 0;
    return {
      path: tilde(p),
      abs: p,
      name: path.basename(p),
      ext,
      isMarkdown,
      lineCount,
      lineStart,
      lineEnd,
      content,
      truncated: st.size > MAX_BYTES,
    };
  }

  async end() {
    let how = 'signal';
    if (this.conn) {
      this.write('\x1b');
      await sleep(350);
      this.write('\x03');
      await sleep(250);
      this.write('\x1b[200~/exit\x1b[201~');
      await sleep(150);
      this.write('\r');
      for (let i = 0; i < 25 && alive(this.pid); i++) await sleep(160);
      if (!alive(this.pid)) how = 'exit';
    }
    if (alive(this.pid)) {
      try { process.kill(this.pid, 'SIGTERM'); } catch (e) { throw new Error('Could not stop it: ' + e.message); }
      for (let i = 0; i < 20 && alive(this.pid); i++) await sleep(150);
      if (alive(this.pid)) throw new Error('It is still running (pid ' + this.pid + ').');
    }
    this.hub.scan();
    return { how };
  }

  async menu(n) {
    const d = this.dialog;
    if (n === 'esc' || n === 'cancel') {
      this.write(KEYS.esc);
      return;
    }
    if (!d) throw new Error('That menu has closed.');
    const k = d.options.findIndex(o => o.n === +n);
    if (k < 0) throw new Error('That option is gone.');
    if (d.numbered) return this.write(String(n));
    const cur = Math.max(0, d.options.findIndex(o => o.selected));
    const fwd = d.horizontal ? KEYS.right : KEYS.down;
    const back = d.horizontal ? KEYS.left : KEYS.up;
    for (let i = 0; i < Math.abs(k - cur); i++) { this.write(k > cur ? fwd : back); await sleep(60); }
    await sleep(100);
    this.write('\r');
  }

  mergedTouched() {
    if (!this.carriedTouched.size) return this.touched;
    const m = new Map();
    for (const [k, v] of this.carriedTouched) m.set(k, { path: v.path, events: v.events.slice(), by: v.by, last: v.last });
    for (const [k, v] of this.touched) {
      const cur = m.get(k);
      if (cur) { cur.events = cur.events.concat(v.events); cur.last = this.carriedEvents.length + v.last; }
      else m.set(k, { path: v.path, events: v.events.slice(), by: v.by, last: this.carriedEvents.length + v.last });
    }
    return m;
  }

  engineSessionsMeta() {
    const rec = this.hub.logicals.get(this.logicalId);
    const refs = (rec && rec.engines) || {};
    return listEngines().map(eng => {
      const ref = refs[eng.id];
      return {
        id: eng.id,
        label: eng.label,
        shortLabel: eng.shortLabel,
        accent: eng.theme.accent,
        active: eng.id === this.engine.id,
        sessionId: (ref && ref.sessionId) || (eng.id === this.engine.id ? this.sessionId : null),
        hasSession: !!(ref && ref.sessionId) || (eng.id === this.engine.id && !!this.sessionId),
      };
    });
  }

  view() {
    const reg = this.reg, st = this.status || {};
    const cw = st.context_window || {};
    const used = cw.total_input_tokens != null ? cw.total_input_tokens + (cw.total_output_tokens || 0) : this.context;
    const win = cw.context_window_size || (/\[1m\]/.test(this.model || '') || used > 200000 ? 1000000 : 200000);
    const { terrains, activeTerrainId, activeRepo } = this.buildTerrainsView();
    const rl = st.rate_limits || {};
    const limit = (x, label) => x && x.used_percentage != null ? {
      label,
      usedPct: Math.round(x.used_percentage),
      resetsInSeconds: x.resets_at ? Math.max(0, Math.round((new Date(typeof x.resets_at === 'number' && x.resets_at < 1e12 ? x.resets_at * 1000 : x.resets_at) - Date.now()) / 1000)) : null,
    } : null;
    const now = Date.now();
    const p = this.pending && !this.pending.answered ? this.pending : null;
    const dlg = this.dialog;
    const dlgS = dialogSig(dlg);
    const dlgSuppressed = !!(dlgS && (
      (this._permDlgAnswered && this._permDlgAnswered.sig === dlgS && now - this._permDlgAnswered.at < 2000)
      || (this.pending && this.pending.answered && this.pending.answeredSig === dlgS && now - this.pending.answered < 2000)
    ));
    const permDlg = !p && dlg && isPermissionDialog(dlg) && !dlgSuppressed ? dlg : null;
    const remote = this.engine.remoteInfo(reg);
    const latestInstalled = this.engine.latestVersion();
    const evs = this.allEvents();
    const logical = this.hub.logicals.get(this.logicalId);
    const startedAtMs = (logical && logical.startedAt) || reg.startedAt || this.firstMs || now;
    return {
      meta: {
        logicalId: this.logicalId,
        sessionId: this.sessionId, pid: this.pid,
        engine: publicEngineInfo(this.engine),
        engineSessions: this.engineSessionsMeta(),
        engines: listPublicEngines(),
        title: this.title || this.carriedTitle || reg.name || 'New session', name: reg.name,
        cwd: tilde(this.cwd), absCwd: this.cwd, branch: this.branch || '—',
        model: this.engine.prettyModel(this.model), modelId: this.model, effort: this.effort || '',
        permissionMode: this.permissionMode || 'default', permissionModes: this.engine.modes,
        version: reg.version, latestVersion: latestInstalled, status: reg.status || 'idle', wrapped: !!this.conn,
        startedAt: new Date(startedAtMs).toISOString(), now: new Date(now).toISOString(),
        wallSeconds: Math.round((now - startedAtMs) / 1000),
        apiSeconds: st.cost && st.cost.total_api_duration_ms != null ? Math.round(st.cost.total_api_duration_ms / 1000) : null,
        costUsd: st.cost && st.cost.total_cost_usd != null ? st.cost.total_cost_usd : null,
        linesAdded: st.cost && st.cost.total_lines_added != null ? st.cost.total_lines_added : this.linesAdded,
        linesRemoved: st.cost && st.cost.total_lines_removed != null ? st.cost.total_lines_removed : this.linesRemoved,
        remote: remote.remote, remoteUrl: remote.remoteUrl, detached: !!(this.wrapper && this.wrapper.detached),
        surface: 'console', notice: this.notice && now - this.notice.at < 15000 ? this.notice : null,
      },
      context: { used, window: win, autocompactAt: 0.9, breakdown: [{ label: 'Conversation', tokens: used }] },
      rateLimits: {
        session: limit(rl.five_hour || rl.session, (rl.session && rl.session.label) || '5-hour window'),
        weekly: limit(rl.seven_day || rl.weekly, (rl.weekly && rl.weekly.label) || 'Weekly'),
      },
      todos: this.todos,
      subagents: this.agents.map(a => Object.assign({}, a, { seconds: a.status === 'running' && a.startMs ? Math.round((now - a.startMs) / 1000) : a.seconds })),
      backgroundTasks: this.bg.slice(-8).map(b => Object.assign({}, b, { seconds: b.startMs ? Math.round(((b.status === 'running' || b.status === 'watching' ? now : b.endMs || b.startMs)) - b.startMs) / 1000 : 0 })),
      mcpServers: this.listMcp(),
      repo: {
        name: activeRepo.name,
        root: activeRepo.root,
        absRoot: activeRepo.absRoot,
        kind: activeRepo.kind,
        branch: activeRepo.branch,
        dirs: activeRepo.dirs,
        touched: activeRepo.touched,
        survey: activeRepo.survey,
      },
      terrains,
      activeTerrainId,
      checkpoints: evs.filter(e => e.kind === 'user' && !e.slash).slice(-12).map(e => ({ ts: e.ts, at: e.at, label: clip(e.text.replace(/\s+/g, ' '), 60) })),
      permissionRequest: (() => {
        const box = this.screen ? this.screen.confirmBox() : null;
        const boxPermOpts = (box && box.options || []).filter(o => /^(allow|approve|yes|always|deny|reject|no|cancel|run)\b/i.test(o.label || ''));
        const hasParentOpts = !!(dlg && dlg.options && dlg.options.length) || (!this.subagentApproval && boxPermOpts.length > 0);
        // When a subagent approval banner is visible and there's no parent dialog/confirmBox on screen,
        // prefer the subagent approval (Ctrl+K) over Antigravity's generic defaultOptions ('y'/'n') fallback.
        const useParent = !!((p && p.kind === 'permission' && (!this.subagentApproval || hasParentOpts)) || permDlg);
        if (useParent) {
          const activeP = (p && p.kind === 'permission') ? p : null;
          let tool = activeP ? activeP.tool : 'tool_confirmation';
          let toolKind = (activeP && activeP.toolKind) || this.engine.toolKind(tool);
          let inp = (activeP && activeP.input) || {};
          const screenText = (dlg && dlg.text) || (box && box.text) || '';
          if (tool === 'tool_confirmation' || !Object.keys(inp).length) {
            const runningTools = [];
            for (let i = this.events.length - 1; i >= Math.max(0, this.events.length - 20); i--) {
              const e = this.events[i];
              if (e.kind === 'user') break;
              if (e.kind === 'tool' && e.status === 'running') runningTools.unshift(e);
            }
            const normScreen = screenText.toLowerCase().replace(/\s+/g, ' ');
            let picked = null;
            if (runningTools.length > 1 && normScreen) {
              picked = runningTools.find(e => {
                const ei = e.input || {};
                const cand = String(ei.command || ei.CommandLine || ei.file_path || ei.Path || ei.TargetFile || '').toLowerCase().replace(/\s+/g, ' ').trim();
                const head = cand.split('\n')[0].slice(0, 48).trim();
                return head.length >= 6 && normScreen.includes(head);
              }) || null;
            }
            if (!picked && runningTools.length) picked = runningTools[0];
            if (picked) {
              tool = picked.name; toolKind = picked.toolKind || this.engine.toolKind(picked.name); inp = picked.input || {};
            }
          }
          const cmd = inp.command || inp.CommandLine || inp.file_path || inp.Path || inp.TargetFile || inp.url || inp.pattern || inp.query
            || (box && box.command) || (dlg && dlg.title) || (box && box.title) || '';
          const dlgOpts = (dlg && dlg.options || []).map(o => ({ key: String(o.n), label: o.label, selected: o.selected }));
          const boxOpts = (box && box.options || []).map(o => ({ key: String(o.key || o.n), label: o.label, selected: o.selected }));
          const options = dlgOpts.length ? dlgOpts : boxOpts.length ? boxOpts : ((activeP && activeP.defaultOptions) || []);
          const bypassSandbox = !!(inp.BypassSandbox || /outside.*sandbox|bypass.*sandbox/i.test(screenText));
          const reqId = activeP ? activeP.id : ('dlg:' + crypto.createHash('sha1').update(dlgS || String(now)).digest('hex').slice(0, 10));
          return {
            id: reqId, tool, toolKind, mode: (activeP && activeP.mode) || this.permissionMode || 'default', input: inp,
            command: cmd,
            description: inp.description || inp.toolSummary || '',
            title: (dlg && dlg.title) || (box && box.title) || '',
            text: screenText,
            bypassSandbox,
            options,
            suggestions: (activeP && activeP.suggestions) || [],
            subagent: (activeP && activeP.subagent) || null,
          };
        }
        if (!dlg && this.subagentApproval) {
        const sa = this.subagentApproval;
        const pendingSubs = this.engine.inspectPendingSubagents ? this.engine.inspectPendingSubagents(this) : [];
        const norm = x => String(x || '').toLowerCase().replace(/\s+/g, ' ').trim();
        const prevNorm = norm(sa.preview);
        // Match the active banner against tracked subagents' pending tool calls
        let matched = pendingSubs.find(sub => {
          const cmd = norm(sub.command);
          if (cmd.length >= 10 && prevNorm.includes(cmd.slice(0, Math.min(28, cmd.length)))) return true;
          const toks = cmd.split(/[^a-z0-9_./:-]+/).filter(t => t.length >= 8);
          return toks.some(t => prevNorm.includes(t));
        }) || null;
        if (!matched && sa.blockedAgents.length) {
          const r0 = norm(sa.blockedAgents[0].role);
          if (r0) matched = pendingSubs.find(sub => norm(sub.role).includes(r0.replace(/…$/, '')) || r0.includes(norm(sub.role))) || null;
        }
        if (!matched && pendingSubs.length === 1 && sa.blockedCount <= 1) matched = pendingSubs[0];

        const tool = (matched && matched.tool) || sa.tool || 'tool';
        const toolKind = (matched && matched.toolKind) || this.engine.toolKind(tool);
        const command = (matched && matched.command) || sa.preview || `${sa.agentLabel} needs approval for ${tool}`;
        const description = (matched && matched.description) || '';
        const bypassSandbox = !!(matched && matched.bypassSandbox);
        const role = (matched && matched.role) || (sa.blockedAgents[0] && sa.blockedAgents[0].role) || sa.agentLabel || 'Subagent';
        const options = [];
        if (sa.canApproveFast) options.push({ key: 'ctrl-k', label: 'Approve subagent in place (Ctrl+K)' });
        options.push({ key: 'alt-j', label: 'Open subagent manager · inspect / deny / kill (Alt+J)' });
        options.push({ key: 'esc', label: 'Dismiss panel (keep waiting)' });

        // Build list of any additional waiting subagents
        const others = [];
        const usedIds = new Set(matched && matched.agentId ? [matched.agentId] : []);
        const usedRoles = new Set([norm(role)]);
        for (const sub of pendingSubs) {
          if (sub.agentId && usedIds.has(sub.agentId)) continue;
          usedIds.add(sub.agentId);
          usedRoles.add(norm(sub.role));
          others.push({ role: sub.role, tool: sub.tool, command: clip(sub.command, 140), description: sub.description });
        }
        for (const ba of sa.blockedAgents) {
          const rn = norm(ba.role);
          if (rn && [...usedRoles].some(u => u && (u.includes(rn.replace(/…$/, '')) || rn.includes(u)))) continue;
          if (ba.role) usedRoles.add(rn);
          others.push({ role: ba.role || ba.type || 'Subagent', tool: ba.tool, command: '', description: '' });
        }

        const subHash = crypto.createHash('sha1').update(`${role}\0${tool}\0${command}`).digest('hex').slice(0, 10);
        return {
          id: `sub:${this.subagentSeq}:${tool}:${subHash}`,
          tool,
          toolKind,
          mode: this.permissionMode || 'default',
          input: {},
          command,
          description,
          title: `${role} needs approval for ${tool}`,
          text: matched ? '' : (sa.preview && sa.preview !== command ? sa.preview : ''),
          bypassSandbox,
          options,
          suggestions: [],
          subagent: {
            id: matched ? matched.agentId : null,
            role,
            type: (matched && matched.type) || sa.agentLabel || '',
            banner: true,
            blockedCount: Math.max(sa.blockedCount || 1, 1 + others.length),
            others,
          },
        };
        }
        return null;
      })(),
      question: p && p.kind === 'question' ? (() => {
        const rawQs = Array.isArray(p.input.questions) ? p.input.questions : [];
        const normQs = rawQs.map((q, idx) => ({
          question: q.question || '',
          header: q.header || (rawQs.length > 1 ? `Question ${idx + 1} / ${rawQs.length}` : 'Question'),
          multiSelect: !!(q.multiSelect || q.is_multi_select),
          figure: q.figure || null,
          options: (q.options || []).map(o => typeof o === 'string'
            ? { label: o, description: '' }
            : { label: o.label || String(o), description: o.description || '', figCol: o.figCol }),
        }));
        const qIdx = Math.min(p.qIndex || 0, Math.max(0, normQs.length - 1));
        const curQ = normQs[qIdx] || { question: '', header: 'Question', multiSelect: false, options: [] };
        return Object.assign({ id: p.id + ':' + qIdx, pendingId: p.id, activeIndex: qIdx, count: normQs.length, questions: normQs }, curQ);
      })() : null,
      menu: !p && dlg && !isPermissionDialog(dlg) && !dlgSuppressed ? { id: JSON.stringify([dlg.title, dlg.text, dlg.options.map(o => o.label)]), title: dlg.title, text: dlg.text, numbered: dlg.numbered, horizontal: !!dlg.horizontal, footer: dlg.footer || '', options: dlg.options } : null,
      queued: this.queue.filter(q => !q.hidden).map(q => ({ text: clip(q.text, 4000), at: q.at, ts: hms(q.at), origin: q.origin })),
      spinner: this.engineSpin !== undefined
        ? (this.engineSpin ? (this.spin ? Object.assign({}, this.spin, { since: this.engineSpin.since }) : this.engineSpin) : null)
        : (this.spin || null),
      images: this.images.filter(im => this.imgData.has(im.key)).slice(-16),
      progress: this.progress.view(),
      prs: this.prView(),
      update: latestInstalled && reg.version && newer(latestInstalled, reg.version) ? { current: reg.version, latest: latestInstalled } : null,
      figures: {},
    };
  }

  listMcp(force = false) {
    if (!this.engine.listMcp) return [];
    const now = Date.now();
    if (!force && this._mcpCache && now - this._mcpCache.at < 3000) return this._mcpCache.items;
    let items = [];
    try { items = this.engine.listMcp(this.cwd); } catch {}
    this._mcpCache = { at: now, items };
    return items;
  }

  mcpSummary() {
    const servers = this.listMcp(true);
    const otherEngines = [];
    for (const eng of listEngines()) {
      if (eng.id === this.engine.id || !eng.listMcp) continue;
      let list = [];
      try { list = eng.listMcp(this.cwd); } catch {}
      for (const item of list) {
        otherEngines.push(Object.assign({}, item, { engineId: eng.id, engineLabel: eng.label, engineShort: eng.shortLabel, engineAccent: eng.theme.accent }));
      }
    }
    return { engine: publicEngineInfo(this.engine), cwd: tilde(this.cwd), servers, otherEngines };
  }

  mutateMcp(body) {
    const act = body && body.action;
    if (act === 'add') {
      if (!this.engine.addMcp) throw new Error(`${this.engine.label} does not support adding MCP servers here.`);
      this.engine.addMcp(this.cwd, body);
    } else if (act === 'toggle') {
      if (!this.engine.toggleMcp) throw new Error(`${this.engine.label} does not support toggling MCP servers here.`);
      this.engine.toggleMcp(this.cwd, body);
    } else if (act === 'remove') {
      if (!this.engine.removeMcp) throw new Error(`${this.engine.label} does not support removing MCP servers here.`);
      this.engine.removeMcp(this.cwd, body);
    } else {
      throw new Error('Unknown MCP action');
    }
    this._mcpCache = null;
    this.rev++;
    return this.mcpSummary();
  }

  peekTitle() {
    if (this.title || (this.peekAt && Date.now() - this.peekAt < 30000)) return;
    this.peekAt = Date.now();
    const p = this.engine.peekTitle(this);
    if (p) this.peeked = p;
  }

  summaryRow() {
    this.peekTitle();
    const st = this.status || {};
    const remote = this.engine.remoteInfo(this.reg);
    const logical = this.hub.logicals.get(this.logicalId);
    const engineIds = Object.keys((logical && logical.engines) || { [this.engine.id]: true });
    const title = this.title || this.peeked || this.carriedTitle || this.reg.name || 'New session';
    const firstUser = this.allEvents().find(e => e.kind === 'user' && !e.slash && e.text);
    const customTag = (logical && logical.shortTag) || null;
    const shortTag = customTag || distillShortTag(title, firstUser && firstUser.text);
    return {
      id: this.logicalId,
      logicalId: this.logicalId,
      pid: this.pid,
      sessionId: this.sessionId,
      engine: this.engine.id,
      engineLabel: this.engine.label,
      engineShort: this.engine.shortLabel,
      engineAccent: this.engine.theme.accent,
      engineSessions: engineIds,
      title,
      shortTag,
      customTag: !!customTag,
      repo: path.basename(this.cwd || ''),
      status: (this.pending && !this.pending.answered) || this.subagentApproval || (this.dialog && isPermissionDialog(this.dialog) && !(this._permDlgAnswered && this._permDlgAnswered.sig === dialogSig(this.dialog) && Date.now() - this._permDlgAnswered.at < 2000) && !(this.pending && this.pending.answered && this.pending.answeredSig === dialogSig(this.dialog) && Date.now() - this.pending.answered < 2000)) ? 'awaiting_permission' : this.reg.provisional ? (this.dialog ? 'awaiting_permission' : 'starting') : (this.reg.status === 'busy' ? 'running' : 'idle'),
      wrapped: !!this.conn,
      lastMs: this.lastMs || this.reg.updatedAt || 0,
      startedAt: (logical && logical.startedAt) || this.reg.startedAt || 0,
      wrapperPid: this.wrapper ? this.wrapper.wrapperPid : null,
      detached: !!(this.wrapper && this.wrapper.detached),
      remote: remote.remote,
      costUsd: st.cost ? st.cost.total_cost_usd : null,
      contextPct: st.context_window && st.context_window.used_percentage != null ? Math.round(st.context_window.used_percentage) : null,
    };
  }
}

// --- all sessions ---------------------------------------------------------------------------------
export class Hub extends EventEmitter {
  constructor(port, secret) {
    super();
    this.port = port;
    this.secret = secret;
    this.logicals = new LogicalStore();
    // Prune any previously leaked ephemeral notes-sync sessions from the persisted registry
    let prunedSync = false;
    for (const [lid, rec] of [...this.logicals.logicals.entries()]) {
      const agySid = rec && rec.engines && rec.engines.antigravity && rec.engines.antigravity.sessionId;
      if (agySid && isNotesSyncSessionId(agySid)) {
        this.logicals.logicals.delete(lid);
        prunedSync = true;
      }
    }
    if (prunedSync) this.logicals.saveNow();
    this.sessions = new Map();       // pid -> Session
    this.byLogical = new Map();      // logicalId -> active Session
    this.carriedByLogical = new Map(); // logicalId -> carried snapshot across an active swap
    this.parkingPids = new Set();    // old PIDs being gracefully stopped during a swap or restart
    this.restartingLogicals = new Set(); // logicalIds mid-restart so SSE doesn't jump away
    this.injections = [];
    this.seq = 0;
    this.timers = new Map();
    for (const eng of listEngines()) eng.scanVersions();
    onPrUpdate(() => { for (const s of this.sessions.values()) if (this.viewers(s.logicalId, s.pid)) this.changed(s); });
    this.scan();
    setInterval(() => this.scan(), 1000);
    setInterval(() => this.pollAll(), 250);
    setInterval(() => { for (const eng of listEngines()) eng.scanVersions(); }, 60000);
  }

  _registerSession(reg, wrapperPid, explicitLogicalId) {
    const engId = resolveEngineId(reg.engine) || 'claude';
    reg.engine = engId;
    const logical = this.logicals.ensureFor(engId, {
      logicalId: explicitLogicalId || null,
      sessionId: reg.sessionId,
      cwd: reg.cwd,
      startedAt: reg.startedAt,
      title: reg.name,
      wrapperPid,
    });
    const s = new Session(this, reg, logical.id);
    const carry = this.carriedByLogical.get(logical.id);
    if (carry) {
      s.applyCarried(carry);
      this.carriedByLogical.delete(logical.id);
    }
    this.sessions.set(reg.pid, s);
    this.byLogical.set(logical.id, s);
    return s;
  }

  scan() {
    const seen = new Set();

    // 1) Read wrapper files first so we know engine + wrapperPid for wrapped sessions
    const wrappersByChild = new Map();
    let runs = [];
    try { runs = fs.readdirSync(RUN_DIR).filter(f => /^\d+\.json$/.test(f)); } catch {}
    for (const f of runs) {
      const w = readJson(path.join(RUN_DIR, f));
      if (!w) continue;
      if (!alive(w.wrapperPid)) {
        for (const ext of ['.json', '.sock']) try { fs.unlinkSync(path.join(RUN_DIR, w.wrapperPid + ext)); } catch {}
        continue;
      }
      const cpid = w.childPid || w.claudePid;
      if (!cpid || !alive(cpid)) continue;
      w.childPid = cpid;
      w.engine = resolveEngineId(w.engine) || 'claude';
      wrappersByChild.set(cpid, w);
    }

    // 2) Discover live sessions across every registered engine adapter
    for (const eng of listEngines()) {
      let regs = [];
      try { regs = eng.discover(); } catch (e) { console.error(`[cui:${eng.id}] discover failed:`, e.message); }
      for (const reg of regs) {
        if (!reg || !reg.pid || !alive(reg.pid)) continue;
        if (this.parkingPids.has(reg.pid)) continue;
        seen.add(reg.pid);
        const w = wrappersByChild.get(reg.pid);
        let s = this.sessions.get(reg.pid);
        if (!s) {
          s = this._registerSession(reg, w && w.wrapperPid, w && w.logicalId);
          this.changed(s);
          this.listChanged();
        } else if (s.reg.provisional) {
          s.reg = reg;
          s.reset(reg.sessionId);
          this.changed(s);
          this.listChanged();
        } else {
          if (reg.sessionId && reg.sessionId !== s.sessionId) { s.reset(reg.sessionId); this.changed(s); }
          if (reg.status !== s.reg.status || reg.name !== s.reg.name) { s.reg = reg; this.changed(s); this.listChanged(); }
          s.reg = reg;
        }
      }
    }

    // 3) Attach wrappers (and create provisional sessions before the CLI registers itself)
    for (const [cpid, w] of wrappersByChild) {
      if (this.parkingPids.has(cpid)) continue;
      seen.add(cpid);
      let s = this.sessions.get(cpid);
      if (!s) {
        s = this._registerSession({
          pid: cpid, engine: w.engine, cwd: w.cwd, startedAt: w.startedAt, provisional: true,
        }, w.wrapperPid, w.logicalId);
        this.changed(s);
        this.listChanged();
      }
      if (!s.conn) { s.attach(w); this.changed(s); this.listChanged(); }
    }

    // 4) Prune exited processes (keep logical record intact on disk for resurrection)
    for (const [pid, s] of this.sessions) {
      if (!seen.has(pid)) {
        if (s.conn) s.conn.destroy();
        this.sessions.delete(pid);
        const wasActive = this.byLogical.get(s.logicalId) === s;
        if (wasActive) {
          this.byLogical.delete(s.logicalId);
          this.logicals.markClosed(s.logicalId, {
            engineId: s.engine.id,
            sessionId: s.sessionId,
            title: s.title || s.carriedTitle || s.peeked || s.reg.name || null,
            cwd: s.cwd,
            mode: s.permissionMode || 'default',
            transcriptPath: s.file,
          });
        }
        this.parkingPids.delete(pid);
        this.listChanged();
      }
    }
  }

  pollAll() {
    for (const s of this.sessions.values()) {
      if (!this.viewers(s.logicalId, s.pid) && !s.conn) continue;
      const read = s.poll(), moved = s.progress.poll();
      if (read || moved) this.changed(s);
    }
  }

  viewers(logicalId, pid) {
    return this.listenerCount('view:' + logicalId) + (pid ? this.listenerCount('view:' + pid) : 0);
  }

  changed(s) {
    const key = s.logicalId;
    if (this.timers.has(key)) return;
    this.timers.set(key, setTimeout(() => {
      this.timers.delete(key);
      this.emit('view:' + s.logicalId, s);
      this.emit('view:' + s.pid, s);
    }, 120));
  }

  changedNow(s) {
    const key = s.logicalId;
    const t = this.timers.get(key);
    if (t) { clearTimeout(t); this.timers.delete(key); }
    this.emit('view:' + s.logicalId, s);
    this.emit('view:' + s.pid, s);
  }

  listChanged() {
    if (this.listT) return;
    this.listT = setTimeout(() => { this.listT = null; this.emit('list'); }, 200);
  }

  listChangedNow() {
    if (this.listT) { clearTimeout(this.listT); this.listT = null; }
    this.emit('list');
  }

  // Newest first, by logical session start time (1 row per logical session)
  list() {
    return [...this.byLogical.values()]
      .sort((a, b) => {
        const la = this.logicals.get(a.logicalId), lb = this.logicals.get(b.logicalId);
        const sa = (la && la.startedAt) || a.reg.startedAt || 0;
        const sb = (lb && lb.startedAt) || b.reg.startedAt || 0;
        return sb - sa || b.pid - a.pid;
      })
      .map(s => s.summaryRow());
  }

  async launch({ cwd, prompt, mode, engine, resumeId, logicalId }) {
    const eng = getEngine(engine);
    const dir = String(cwd || '').trim().replace(/^~(?=$|\/)/, HOME).replace(/\/+$/, '') || HOME;
    if (!path.isAbsolute(dir)) throw new Error('Give the folder as a full path, like ~/code/project');
    let st;
    try { st = fs.statSync(dir); } catch { throw new Error('No such folder: ' + tilde(dir)); }
    if (!st.isDirectory()) throw new Error('Not a folder: ' + tilde(dir));
    const args = eng.buildLaunchArgs({ prompt, mode, resumeId });
    const filters = listEngines().map(e => e.envFilter).filter(Boolean);
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !filters.some(re => re.test(k))));
    env.CUI_SIZE = '50x150';
    if (logicalId) env.CUI_LOGICAL_ID = logicalId;
    fs.mkdirSync(path.dirname(LAUNCH_LOG), { recursive: true });
    const log = fs.openSync(LAUNCH_LOG, 'a');
    fs.writeSync(log, `\n[${new Date().toISOString()}] [${eng.id}] ${tilde(dir)} ${mode || 'default'}${resumeId ? ' resume:' + resumeId : ''}${logicalId ? ' logical:' + logicalId : ''}\n`);
    const child = spawn(CUI, args, { cwd: dir, env, detached: true, stdio: ['ignore', 'ignore', log] });
    fs.closeSync(log);
    child.unref();
    if (logicalId) this.logicals.setPendingWrapper(logicalId, child.pid);
    const failed = await new Promise(res => {
      child.once('error', e => res(e.message));
      child.once('exit', code => res(`it exited with code ${code}`));
      setTimeout(() => res(null), 1200);
    });
    if (failed) {
      let tailLog = '';
      try { tailLog = fs.readFileSync(LAUNCH_LOG, 'utf8').trim().split('\n').slice(-3).join(' · '); } catch {}
      throw new Error(`${eng.label} didn't start (${failed}). ${tailLog}`);
    }
    this.scan();
    return { wrapperPid: child.pid, engine: eng.id };
  }

  // Hot-swap a logical session to another engine:
  // keeps 1 logical session, ≤ 1 engine session per engine, resumes prior session if one exists,
  // writes sandbox-readable mirrors + compact Markdown digest BEFORE spawning (zero race window),
  // and arms one-shot hook pointer injection for the user's next prompt.
  async swap(idOrPid, { targetEngine }) {
    const s = this.get(idOrPid);
    if (!s) throw new Error('That session has ended.');
    const targetId = resolveEngineId(targetEngine);
    if (!targetId) throw new Error('Unknown engine: ' + targetEngine);
    if (targetId === s.engine.id) return { logicalId: s.logicalId, engine: targetId, unchanged: true };
    const target = getEngine(targetId);

    // Ensure the current transcript is fully caught up before building the digest & mirrors
    s.poll();
    const fromTranscript = s.locate() || s.file;
    const fromSessionId = s.sessionId;
    const allEvs = s.allEvents();
    const touched = s.mergedTouched();
    const title = s.title || s.carriedTitle || s.reg.name || null;
    const now = Date.now();
    const swapNote = {
      kind: 'note', key: 'swap-' + now, ts: hms(now), at: now, rev: 1,
      text: `Swapped engine · ${s.engine.label} → ${target.label}`,
      swap: { from: s.engine.id, to: target.id },
    };
    const carry = {
      events: allEvs.slice(-300).concat([swapNote]),
      touched,
      title,
      linesAdded: s.linesAdded,
      linesRemoved: s.linesRemoved,
    };
    const digestMd = buildDigestMarkdown({
      logicalId: s.logicalId,
      engineLabel: s.engine.label,
      sessionId: fromSessionId,
      cwd: s.cwd,
      branch: s.branch,
      title,
      todos: s.todos,
      touched,
      events: allEvs,
    });

    const logical = this.logicals.get(s.logicalId);
    const existingRef = logical && logical.engines && logical.engines[target.id];
    const resumeId = existingRef && existingRef.sessionId ? existingRef.sessionId : null;

    // 1) Record swap, write mirrors + digest, and park carry state BEFORE spawning so scan() binds deterministically
    const backup = this.logicals.recordSwap(s.logicalId, s.engine.id, target.id, {
      fromSessionId,
      fromTranscript,
      digestMd,
    });
    this.carriedByLogical.set(s.logicalId, carry);

    // 2) Launch (or resume) the target engine with explicit CUI_LOGICAL_ID; roll back if launch fails
    let launched;
    try {
      launched = await this.launch({
        cwd: s.cwd,
        mode: s.permissionMode || 'default',
        engine: target.id,
        resumeId,
        logicalId: s.logicalId,
      });
    } catch (e) {
      this.carriedByLogical.delete(s.logicalId);
      this.logicals.rollbackSwap(s.logicalId, backup);
      throw e;
    }

    // 3) Park the previous engine process cleanly so only 1 live CLI runs for this logical session
    const oldPid = s.pid;
    this.parkingPids.add(oldPid);
    if (this.byLogical.get(s.logicalId) === s) this.byLogical.delete(s.logicalId);
    this.sessions.delete(oldPid);
    this.scan();

    // Wait briefly for the new wrapper to register on the logical session so SSE updates immediately
    for (let i = 0; i < 15 && !this.byLogical.has(s.logicalId); i++) {
      await sleep(100);
      this.scan();
    }
    const next = this.byLogical.get(s.logicalId);
    if (next) this.changed(next);
    this.listChanged();

    // Gracefully stop the old engine process in the background
    s.end().catch(() => {}).finally(() => { this.parkingPids.delete(oldPid); });

    return {
      logicalId: s.logicalId,
      wrapperPid: launched.wrapperPid,
      pid: next ? next.pid : null,
      engine: target.id,
      resuming: !!resumeId,
    };
  }

  // Restart a live session in-place (stops the old process cleanly, then relaunches with --resume <sessionId>
  // under the same logicalId so MCP configs, CLI updates, and env changes take effect immediately).
  async restart(idOrPid) {
    const s = this.get(idOrPid);
    if (!s) throw new Error('That session has ended.');
    s.poll();
    const logicalId = s.logicalId;
    const engineId = s.engine.id;
    const cwd = s.cwd;
    const mode = s.permissionMode || 'default';
    const title = s.title || s.carriedTitle || s.peeked || s.reg.name || null;
    const logical = this.logicals.get(logicalId);
    const ref = logical && logical.engines && logical.engines[engineId];
    const resumeId = s.sessionId || (s.reg && s.reg.sessionId) || (ref && ref.sessionId) || null;
    const oldPid = s.pid;

    // Preserve any cross-engine carried history if present
    if (s.carriedEvents.length) {
      this.carriedByLogical.set(logicalId, {
        events: s.carriedEvents,
        touched: s.carriedTouched,
        title,
        linesAdded: s.linesAdded,
        linesRemoved: s.linesRemoved,
      });
    }
    this.logicals.updateEngineRef(logicalId, engineId, {
      sessionId: resumeId,
      transcriptPath: s.file,
      title: title || undefined,
      mode,
    });

    // Park old PID so scan() does not race while stopping it, then stop it so conversation locks release cleanly
    this.parkingPids.add(oldPid);
    this.restartingLogicals.add(logicalId);
    try {
      try {
        await s.end();
      } catch (e) {
        this.parkingPids.delete(oldPid);
        throw e;
      }
      if (this.byLogical.get(logicalId) === s) this.byLogical.delete(logicalId);
      this.sessions.delete(oldPid);
      this.parkingPids.delete(oldPid);
      // Brief settle so lockfiles/sockets are fully released before resuming
      await sleep(250);

      const launched = await this.launch({ cwd, mode, engine: engineId, resumeId, logicalId });
      for (let i = 0; i < 25 && !this.byLogical.has(logicalId); i++) {
        await sleep(120);
        this.scan();
      }
      const next = this.byLogical.get(logicalId);
      if (next) this.changed(next);
      this.listChanged();
      return {
        logicalId,
        wrapperPid: launched.wrapperPid,
        pid: next ? next.pid : null,
        engine: engineId,
        resumed: !!resumeId,
        sessionId: resumeId,
      };
    } finally {
      this.restartingLogicals.delete(logicalId);
    }
  }

  // Recently closed sessions that can be resurrected via --resume
  closedSessions(limit = 12) {
    const out = [];
    const seen = new Set();
    for (const rec of this.logicals.logicals.values()) {
      if (!rec || !rec.id || this.byLogical.has(rec.id)) continue;
      const engId = rec.activeEngine || Object.keys(rec.engines || {})[0];
      if (!engId) continue;
      const ref = rec.engines && rec.engines[engId];
      if (!ref || !ref.sessionId) continue;
      if (engId === 'antigravity' && isNotesSyncSessionId(ref.sessionId)) continue;
      const dedupeKey = `${engId}:${ref.sessionId}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      const cwd = rec.cwd || HOME;
      try { if (!fs.statSync(cwd).isDirectory()) continue; } catch { continue; }
      let eng;
      try { eng = getEngine(engId); } catch { continue; }
      let title = rec.title;
      if (!title && eng.peekTitle) {
        try { title = eng.peekTitle({ sessionId: ref.sessionId, cwd, file: ref.transcriptPath }); } catch {}
      }
      out.push({
        logicalId: rec.id,
        sessionId: ref.sessionId,
        engine: eng.id,
        engineLabel: eng.label,
        engineShort: eng.shortLabel,
        engineAccent: eng.theme.accent,
        title: title || path.basename(cwd) || 'Untitled session',
        cwd: tilde(cwd),
        repo: path.basename(cwd) || tilde(cwd),
        mode: rec.mode || 'default',
        closedAt: rec.closedAt || ref.lastActiveAt || rec.updatedAt || rec.startedAt || 0,
      });
    }
    out.sort((a, b) => (b.closedAt || 0) - (a.closedAt || 0));
    return out.slice(0, limit);
  }

  folders() {
    const seen = new Map();
    for (const s of this.sessions.values()) if (s.cwd) seen.set(s.cwd, Math.max(seen.get(s.cwd) || 0, Date.now()));
    for (const eng of listEngines()) {
      for (const [p, ms] of eng.folders()) {
        if (!seen.has(p) || ms > seen.get(p)) seen.set(p, ms);
      }
    }
    return [...seen].sort((a, b) => b[1] - a[1]).slice(0, 40).map(([p]) => tilde(p));
  }

  get(idOrPid) {
    if (idOrPid == null || idOrPid === '') return null;
    const byL = this.byLogical.get(String(idOrPid));
    if (byL) return byL;
    const n = +idOrPid;
    return Number.isFinite(n) ? (this.sessions.get(n) || null) : null;
  }

  serveFile(key, rel, res, { sandbox = true, head = false } = {}) {
    const s = [...this.sessions.values()].find(x => x.fileKey === key);
    const deny = (code, msg) => { res.writeHead(code, { 'Content-Type': 'text/plain' }); res.end(msg); };
    if (!s) return deny(404, 'That session has ended.');
    let p;
    try { p = path.normalize(decodeURIComponent(rel)); } catch { return deny(400, 'bad path'); }
    if (p.split('/').some(seg => /^\.(git|ssh|aws|gnupg|env|npmrc|netrc|pypirc|kube|docker)(\.|$)/i.test(seg))
      || p === path.join(HOME, '.claude-ui') || p.startsWith(path.join(HOME, '.claude-ui') + '/')) {
      return deny(403, 'hidden files are not served');
    }
    const roots = [...s.fileRoots];
    if (s.cwd && s.cwd !== HOME && s.cwd !== '/') roots.push(s.cwd);
    const matched = roots.filter(r => p === r || p.startsWith(r + '/')).sort((a, b) => b.length - a.length)[0];
    if (!matched) return deny(403, 'outside the session folder');
    const relFromRoot = path.relative(matched, p);
    if (relFromRoot && relFromRoot.split('/').some(seg => seg.startsWith('.'))) return deny(403, 'hidden files are not served');
    let st;
    try { st = fs.statSync(p); if (st.isDirectory()) { p = path.join(p, 'index.html'); st = fs.statSync(p); } } catch { return deny(404, 'not found'); }
    res.writeHead(200, Object.assign({
      'Content-Type': MIME[path.extname(p).toLowerCase()] || 'application/octet-stream',
      'Content-Length': st.size, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    }, sandbox ? {
      'Content-Security-Policy': 'sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads',
      'Access-Control-Allow-Origin': '*',
    } : {}));
    if (head) return res.end();
    fs.createReadStream(p).pipe(res);
  }

  probe(url) {
    let u;
    try { u = new URL(url); } catch { return Promise.resolve(false); }
    if (u.protocol !== 'http:' || !/^(127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0)$/.test(u.hostname)) return Promise.resolve(null);
    return new Promise(res => {
      const req = http.get(u, { timeout: 2000 }, r => { r.resume(); res(true); });
      req.on('timeout', () => { req.destroy(); res(false); });
      req.on('error', () => res(false));
    });
  }

  bySessionId(id, wrapperPid, engineId) {
    if (wrapperPid) {
      for (const s of this.sessions.values()) {
        if (s.wrapper && String(s.wrapper.wrapperPid) === String(wrapperPid)) return s;
      }
    }
    if (id) {
      for (const s of this.sessions.values()) {
        if (s.sessionId === id && (!engineId || s.engine.id === engineId)) return s;
      }
      for (const s of this.sessions.values()) if (s.sessionId === id) return s;
    }
    return null;
  }

  noteInjection(pid, text) {
    this.injections.push({ pid, text: text.trim(), at: Date.now() });
    this.injections = this.injections.filter(x => Date.now() - x.at < 600000);
  }

  takeInjection(pid, prompt) {
    const k = this.injections.findIndex(x => x.pid === pid && x.text === String(prompt || '').trim());
    if (k < 0) return false;
    this.injections.splice(k, 1);
    return true;
  }
}
