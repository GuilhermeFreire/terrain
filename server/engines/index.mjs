// Pluggable engine registry for Terrain.
// Adding a new coding CLI only requires adding an adapter module and registering it here.
import { claudeEngine } from './claude.mjs';
import { antigravityEngine } from './antigravity.mjs';
import { publicEngineInfo } from './base.mjs';

const ENGINES = [claudeEngine, antigravityEngine];
const BY_ID = new Map();
for (const e of ENGINES) {
  BY_ID.set(e.id, e);
  for (const a of e.aliases || []) BY_ID.set(a, e);
}

export const DEFAULT_ENGINE_ID = 'claude';

export function getEngine(id) {
  return BY_ID.get(String(id || DEFAULT_ENGINE_ID).toLowerCase()) || claudeEngine;
}

export function resolveEngineId(id) {
  const e = BY_ID.get(String(id || '').toLowerCase());
  return e ? e.id : null;
}

export function listEngines() {
  return ENGINES;
}

export function listPublicEngines() {
  return ENGINES.map(publicEngineInfo);
}

// Detect which engine sent a /hook or /status POST (explicit header first, payload shape fallback)
export function detectEngineFromRequest(body, headers) {
  const hdr = headers && headers['x-cui-engine'];
  if (hdr) {
    const e = BY_ID.get(String(hdr).toLowerCase());
    if (e) return e;
  }
  if (body && typeof body === 'object') {
    if (body.product === 'antigravity' || body.conversationId || body.hookEventName || body.conversation_id) {
      return antigravityEngine;
    }
  }
  return claudeEngine;
}
