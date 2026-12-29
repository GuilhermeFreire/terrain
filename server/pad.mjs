// Macropad bridge for Terrain (Work Louder x Figma Creator Micro, VID 0x574c PID 0xe6e3).
//
// - Loads & hot-reloads versioned layout configs from macropad/config.json -> macropad/configs/<name>.json
// - Supervises the zero-dep macOS IOKit exclusive HID bridge (macropad/micropad.py listen)
// - Brings the Terrain browser window/tab to focus on macOS when a binding has focusWindow: true
// - Broadcasts decoded pad actions to connected browser tabs over SSE (`event: pad`)
// - Optionally syncs the diffuse underglow RGB LED around the pad with session/approval status
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PAD_DIR = path.join(ROOT, 'macropad');
const CONFIGS_DIR = path.join(PAD_DIR, 'configs');
const ACTIVE_FILE = path.join(PAD_DIR, 'config.json');
const BRIDGE_SCRIPT = path.join(PAD_DIR, 'micropad.py');

const bus = new EventEmitter();
bus.setMaxListeners(64);

let activeName = 'v1-default';
let activeConfig = null;
let availableConfigs = [];
let hwStatus = {
  connected: false,
  model: null,
  kbdOpen: false,
  seized: false,
  via: false,
  ledCapable: false,
  perKeyRgb: false,
  needsInputMonitoring: false,
};
let recentEvents = [];
let lastFocusResult = '';
let child = null;
let restartTimer = null;
let stopped = false;
let serverPort = 7878;
let lastLedSig = '';
let lastSessions = [];
let lastSelectedEngine = 'antigravity';
let lastPaneSlots = [{ id: 'map', isMap: true, isMain: true }];
let focusBusy = false;

function readJsonSafe(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function loadConfigs(notify = true) {
  let names = [];
  try {
    names = fs.readdirSync(CONFIGS_DIR)
      .filter(f => f.endsWith('.json'))
      .map(f => f.slice(0, -5))
      .sort();
  } catch {}
  availableConfigs = names;

  const ptr = readJsonSafe(ACTIVE_FILE);
  const want = (ptr && typeof ptr.active === 'string' && ptr.active) || names[0] || 'v1-default';
  const cfg = readJsonSafe(path.join(CONFIGS_DIR, `${want}.json`));
  if (cfg) {
    activeName = want;
    activeConfig = cfg;
  } else if (names.length) {
    activeName = names[0];
    activeConfig = readJsonSafe(path.join(CONFIGS_DIR, `${names[0]}.json`));
  }
  if (notify) {
    bus.emit('state', padState());
    syncLed();
  }
}

export function padState() {
  return {
    active: activeName,
    configs: availableConfigs,
    config: activeConfig,
    hardware: hwStatus,
    lastFocusResult,
    recentEvents: recentEvents.slice(-12),
  };
}

export function switchPadConfig(name) {
  if (!name || typeof name !== 'string' || !/^[\w.-]+$/.test(name)) {
    throw new Error('Invalid config name');
  }
  const target = path.join(CONFIGS_DIR, `${name}.json`);
  if (!fs.existsSync(target)) throw new Error(`Config '${name}' not found`);
  const parsed = readJsonSafe(target);
  if (!parsed) throw new Error(`Config '${name}' contains invalid JSON`);
  fs.writeFileSync(ACTIVE_FILE, JSON.stringify({ active: name }, null, 2) + '\n');
  loadConfigs(true);
  return padState();
}

let cachedBrowser = '';

function buildBrowserFocusScript(browser, port) {
  const p = String(port);
  const isSafari = browser === 'Safari';
  const selectTab = isSafari ? 'set current tab of w to t' : 'set active tab index of w to idx';
  return `
tell application "${browser}"
  repeat with w in windows
    set idx to 0
    repeat with t in tabs of w
      set idx to idx + 1
      set u to URL of t
      if u contains "127.0.0.1:${p}" or u contains "localhost:${p}" then
        ${selectTab}
        set index of w to 1
        set wName to name of w
        activate
        tell application "System Events"
          tell process "${browser}"
            set frontmost to true
            try
              perform action "AXRaise" of (first window whose name is wName)
            end try
          end tell
        end tell
        return "ok"
      end if
    end repeat
  end repeat
end tell
return "not_found"
`;
}

function runOsa(script) {
  return new Promise(resolve => {
    execFile('osascript', ['-e', script], { timeout: 2500 }, (err, stdout, stderr) => {
      if (err) {
        if (stderr && stderr.trim()) console.error('[macropad] osascript:', stderr.trim());
        resolve('');
        return;
      }
      resolve((stdout || '').trim());
    });
  });
}

export async function focusTerrainWindow(port = serverPort) {
  if (process.platform !== 'darwin' || focusBusy) return;
  focusBusy = true;
  try {
    // Fast path: try the browser where Terrain was last found
    if (cachedBrowser) {
      const res = await runOsa(buildBrowserFocusScript(cachedBrowser, port));
      if (res === 'ok') { lastFocusResult = `ok:${cachedBrowser}`; return; }
      cachedBrowser = '';
    }
    const runningRaw = await runOsa('tell application "System Events" to get name of every application process');
    const running = new Set(runningRaw.split(',').map(s => s.trim()).filter(Boolean));
    const candidates = ['Brave Browser', 'Google Chrome', 'Arc', 'Dia', 'Vivaldi', 'Microsoft Edge', 'Safari'];
    for (const browser of candidates) {
      if (!running.has(browser)) continue;
      const res = await runOsa(buildBrowserFocusScript(browser, port));
      if (res === 'ok') {
        cachedBrowser = browser;
        lastFocusResult = `ok:${browser}`;
        return;
      }
    }
    lastFocusResult = 'not_found';
  } finally {
    focusBusy = false;
  }
}

function sendToBridge(obj) {
  if (!child || !child.stdin || child.killed || !child.stdin.writable) return;
  try { child.stdin.write(JSON.stringify(obj) + '\n'); } catch {}
}

function configModel(cfg) {
  if (cfg && cfg.device && cfg.device.model) return cfg.device.model;
  return 'gen1';
}

function autoMatchConfigForModel(model) {
  if (!model) return false;
  if (activeConfig && configModel(activeConfig) === model) return false;
  const preferred = model === 'cm2' ? 'cm2-default' : 'v1-default';
  const order = [preferred, ...availableConfigs.filter(n => n !== preferred)];
  for (const name of order) {
    const cfg = readJsonSafe(path.join(CONFIGS_DIR, `${name}.json`));
    if (cfg && configModel(cfg) === model) {
      activeName = name;
      activeConfig = cfg;
      lastLedSig = '';
      return true;
    }
  }
  return false;
}

function syncLed() {
  const canLed = !!(hwStatus.ledCapable || hwStatus.via);
  if (!canLed || !activeConfig || !activeConfig.led || activeConfig.led.syncStatus === false) return;
  const led = activeConfig.led;
  const colors = led.colors || {};
  const hasAlert = lastSessions.some(s => s && s.status === 'awaiting_permission');
  let hue, sat, effect, brightness;
  if (hasAlert) {
    [hue, sat] = colors.alert || [0, 255];
    effect = 2; // breathing
    brightness = Math.min(200, (led.brightness || 110) + 40);
  } else if (lastSelectedEngine === 'claude') {
    [hue, sat] = colors.claude || [96, 240];
    effect = led.effect != null ? led.effect : 1;
    brightness = led.brightness != null ? led.brightness : 110;
  } else if (lastSelectedEngine === 'antigravity') {
    [hue, sat] = colors.antigravity || [224, 240];
    effect = led.effect != null ? led.effect : 1;
    brightness = led.brightness != null ? led.brightness : 110;
  } else {
    [hue, sat] = colors.idle || [140, 180];
    effect = led.effect != null ? led.effect : 1;
    brightness = led.brightness != null ? led.brightness : 110;
  }
  let keysPayload = null;
  let ambientOverrides = null;
  if (hwStatus.perKeyRgb) {
    const kc = led.keyColors || {};
    const pc = led.paneColors || {};
    const terrainColor = pc.terrain || '0x00e676';
    const activePaneColor = pc.active || '0xffab00';
    const bindings = activeConfig.bindings || {};
    const baseBri = Math.max(0.15, Math.min(1, (led.brightness != null ? led.brightness : 110) / 220));
    keysPayload = [];
    for (let i = 0; i < 13; i++) {
      const kName = `K${i + 1}`;
      const b = bindings[kName];
      const action = b && b.action;
      if (hasAlert && (action === 'approve' || action === 'jump_alert_or_last')) {
        keysPayload.push({ id: i, c: '0xff1744', b: 0.95, e: 4, s: 0.65 });
      } else if (action === 'focus_pane' && b && b.slot >= 1 && b.slot <= 4) {
        const slotInfo = lastPaneSlots[b.slot - 1];
        if (slotInfo) {
          const color = slotInfo.isMap ? terrainColor : activePaneColor;
          const bri = slotInfo.isMain ? 0.92 : 0.48;
          keysPayload.push({ id: i, c: color, b: bri, e: 1, s: 0.5 });
        } else {
          keysPayload.push({ id: i, c: 0, b: 0, e: 0, s: 0.5 });
        }
      } else if (kc[kName]) {
        keysPayload.push({ id: i, c: kc[kName], b: baseBri, e: 1, s: 0.5 });
      } else {
        keysPayload.push({ id: i, c: 0, b: 0, e: 0, s: 0.5 });
      }
    }
    if (hasAlert) {
      ambientOverrides = {
        ambientRgb: '0xff1744',
        ambientEffect: 4,
        ambientBrightness: 0.9,
        ambientSpeed: 0.65,
        ambientMagic: 1.0,
      };
    } else if (led.ambient && typeof led.ambient === 'object') {
      ambientOverrides = {
        ambientRgb: led.ambient.color || '0x00e676',
        ambientEffect: led.ambient.effect != null ? led.ambient.effect : 5,
        ambientBrightness: led.ambient.brightness != null ? led.ambient.brightness : 0.65,
        ambientSpeed: led.ambient.speed != null ? led.ambient.speed : 0.35,
        ambientMagic: led.ambient.magic != null ? led.ambient.magic : 0.8,
      };
    }
  }
  const sig = `${hwStatus.model}:${hue}:${sat}:${brightness}:${effect}:${ambientOverrides ? JSON.stringify(ambientOverrides) : ''}:${keysPayload ? JSON.stringify(keysPayload) : ''}`;
  if (sig === lastLedSig) return;
  lastLedSig = sig;
  const msg = Object.assign({ type: 'led', hue, sat, brightness, effect }, ambientOverrides || {});
  if (keysPayload) msg.keys = keysPayload;
  sendToBridge(msg);
}

export function updatePadPanes(slots) {
  if (!Array.isArray(slots)) return;
  lastPaneSlots = slots.slice(0, 4).map(s => (s && typeof s === 'object' ? {
    id: String(s.id || ''),
    isMap: !!s.isMap,
    isMain: !!s.isMain,
  } : null)).filter(Boolean);
  syncLed();
}

export function updatePadSessions(sessions, selectedEngine) {
  if (Array.isArray(sessions)) lastSessions = sessions;
  if (selectedEngine) lastSelectedEngine = selectedEngine;
  syncLed();
}

export function dispatchPadControl(control, extra = {}) {
  const held = Array.isArray(extra.held) ? extra.held : [];
  const combos = (activeConfig && activeConfig.combos) || {};
  const bindings = (activeConfig && activeConfig.bindings) || {};
  let binding = null;
  let matchedCombo = null;
  for (const h of held) {
    const key = `${h}+${control}`;
    if (combos[key] && combos[key].action) {
      binding = combos[key];
      matchedCombo = key;
      break;
    }
  }
  if (!binding) binding = bindings[control];
  if (!binding || !binding.action) {
    const payload = Object.assign({}, extra, {
      control,
      action: null,
      unmapped: true,
      config: activeName,
      ts: Date.now(),
    });
    bus.emit('event', payload);
    return { handled: false, control, held };
  }
  const payload = Object.assign({}, binding, extra, {
    control,
    combo: matchedCombo,
    config: activeName,
    ts: Date.now(),
  });
  recentEvents.push({ control, combo: matchedCombo, action: payload.action, focusWindow: !!payload.focusWindow, ts: payload.ts });
  if (recentEvents.length > 20) recentEvents = recentEvents.slice(-20);
  if (payload.focusWindow) focusTerrainWindow(serverPort);
  bus.emit('event', payload);
  return { handled: true, payload };
}

export function dispatchPadAction(actionPayload) {
  if (!actionPayload || typeof actionPayload !== 'object') throw new Error('Invalid pad payload');
  if (actionPayload.control && !actionPayload.action) {
    return dispatchPadControl(actionPayload.control, actionPayload);
  }
  if (!actionPayload.action) throw new Error('Missing action or control');
  const payload = Object.assign({ ts: Date.now(), config: activeName }, actionPayload);
  recentEvents.push({ control: payload.control || null, action: payload.action, focusWindow: !!payload.focusWindow, ts: payload.ts });
  if (recentEvents.length > 20) recentEvents = recentEvents.slice(-20);
  if (payload.focusWindow) focusTerrainWindow(serverPort);
  bus.emit('event', payload);
  return { handled: true, payload };
}

export function onPadEvent(fn) {
  bus.on('event', fn);
  return () => bus.off('event', fn);
}

export function onPadState(fn) {
  bus.on('state', fn);
  return () => bus.off('state', fn);
}

function startBridge() {
  if (stopped || process.platform !== 'darwin' || process.env.TERRAIN_PAD === '0') return;
  if (!fs.existsSync(BRIDGE_SCRIPT)) return;
  if (child && !child.killed) return;

  const proc = spawn('python3', [BRIDGE_SCRIPT, 'listen'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    cwd: ROOT,
  });
  child = proc;

  let buf = '';
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', chunk => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.type === 'status') {
        const wasLed = !!(hwStatus.ledCapable || hwStatus.via);
        const prevModel = hwStatus.model;
        hwStatus = {
          connected: !!msg.connected,
          model: msg.model || null,
          kbdOpen: !!msg.kbdOpen,
          seized: !!msg.seized,
          via: !!msg.via,
          ledCapable: !!(msg.ledCapable || msg.via),
          perKeyRgb: !!msg.perKeyRgb,
          needsInputMonitoring: !!msg.needsInputMonitoring,
          ...(msg.firmware ? { firmware: msg.firmware } : {}),
          ...(msg.battery != null ? { battery: msg.battery } : {}),
        };
        if (hwStatus.model && hwStatus.model !== prevModel) {
          autoMatchConfigForModel(hwStatus.model);
        }
        if (hwStatus.needsInputMonitoring) {
          console.log('[macropad] Creator Micro detected, but macOS blocked exclusive HID capture. Grant Input Monitoring to your terminal/node app in System Settings -> Privacy & Security -> Input Monitoring for global (unfocused) shortcuts.');
        }
        if ((hwStatus.ledCapable || hwStatus.via) && !wasLed) lastLedSig = '';
        bus.emit('state', padState());
        syncLed();
      } else if (msg.type === 'control' && msg.control) {
        dispatchPadControl(msg.control, msg.held ? { held: msg.held } : {});
      }
    }
  });

  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', d => {
    const s = d.trim();
    if (s) console.error('[macropad]', s);
  });

  proc.on('exit', () => {
    if (child === proc) child = null;
    hwStatus = {
      connected: false,
      model: null,
      kbdOpen: false,
      seized: false,
      via: false,
      ledCapable: false,
      perKeyRgb: false,
      needsInputMonitoring: false,
    };
    lastLedSig = '';
    bus.emit('state', padState());
    if (!stopped) {
      clearTimeout(restartTimer);
      restartTimer = setTimeout(startBridge, 3000);
    }
  });
}

function watchConfigs() {
  let debounce = null;
  const reload = () => {
    clearTimeout(debounce);
    debounce = setTimeout(() => loadConfigs(true), 120);
  };
  try { fs.watch(PAD_DIR, { persistent: false }, reload); } catch {}
  try { fs.watch(CONFIGS_DIR, { persistent: false }, reload); } catch {}
}

export function initPad(port, hub) {
  serverPort = port || 7878;
  loadConfigs(false);
  watchConfigs();
  startBridge();

  if (hub) {
    const pushList = () => {
      try { updatePadSessions(hub.list()); } catch {}
    };
    hub.on('list', pushList);
    pushList();
  }

  const cleanup = sig => {
    stopped = true;
    clearTimeout(restartTimer);
    if (child && !child.killed) {
      try { child.kill('SIGTERM'); } catch {}
    }
    if (sig === 'SIGTERM' || sig === 'SIGINT') process.exit(0);
  };
  process.once('exit', () => cleanup('exit'));
  process.once('SIGTERM', () => cleanup('SIGTERM'));
  process.once('SIGINT', () => cleanup('SIGINT'));
}
