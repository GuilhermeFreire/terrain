// Idle-cost profiler for a page: how hard does the browser work while the page just sits there?
//
//   node tools/perf_probe.mjs <file.html | http://… URL> [state=running] [traceSeconds=4] [growthSeconds=0]
//
// Launches headless Brave (or $BROWSER) with a throwaway profile at 1440x900 @2x and opens
// <file>#state=<state>. Reports, as one JSON line:
//   browserCpuPct      CPU of every browser process over 10 s (headless composites on the CPU,
//                      so this over-states compositing cost compared with a real GPU)
//   mainThreadBusyPct  share of wall time the page's main thread was busy
//   styleRecalcsPerSec ~60+ means something forces a main-thread frame on every vsync
//   msPerSec           trace breakdown (Paint, Layerize, UpdateLayoutTree, FunctionCall, …)
//   animsRunning       every running CSS animation: name [animated properties] target
//   growth             DOM nodes / JS heap / listeners sampled every 15 s (leak check)
// Needs Node 22+ (global WebSocket).
import { spawn, execSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const [file, state = 'running', traceS = '4', growthS = '0'] = process.argv.slice(2);
if (!file) { console.error('usage: node perf_probe.mjs <file.html> [state] [traceSeconds] [growthSeconds]'); process.exit(2); }
const BROWSER = process.env.BROWSER || '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser';
const port = 9300 + Math.floor(Math.random() * 600);
const profile = mkdtempSync(path.join(tmpdir(), 'perf-probe-'));
const br = spawn(BROWSER, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
  '--window-size=1440,900', '--force-device-scale-factor=2', '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: 'ignore' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const cleanup = () => { try { br.kill(); } catch {} try { rmSync(profile, { recursive: true, force: true }); } catch {} };
process.on('exit', cleanup);

// CPU seconds of every process launched with our throwaway profile (renderer, GPU, network, …)
const cpuSeconds = () => {
  let tot = 0;
  for (const l of execSync('ps -A -o time=,command=', { maxBuffer: 1 << 24 }).toString().split('\n')) {
    if (!l.includes(profile)) continue;
    const p = l.trim().split(/\s+/)[0].split(':').map(Number);
    tot += p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1];
  }
  return tot;
};

let targets;
for (let i = 0; i < 50; i++) {
  try { targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); if (targets.some(t => t.type === 'page')) break; } catch {}
  await sleep(200);
}
const ws = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r));
let id = 0; const pending = new Map(); const listeners = [];
ws.addEventListener('message', ev => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result ?? m.error); pending.delete(m.id); }
  else listeners.forEach(f => f(m));
});
const send = (method, params = {}) => new Promise(r => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const metrics = async () => Object.fromEntries((await send('Performance.getMetrics')).metrics.map(m => [m.name, m.value]));

await send('Performance.enable');
await send('Runtime.enable');
const consoleErrors = [];
listeners.push(m => { if (m.method === 'Runtime.exceptionThrown') consoleErrors.push(m.params.exceptionDetails.text); });
await send('Page.navigate', { url: /^https?:/.test(file) ? file : `file://${path.resolve(file)}#state=${state}` });
await sleep(2500);
// PROBE_EVAL: JS to run once the page is up, before measuring (e.g. open Fleet Mode); then let it settle
if (process.env.PROBE_EVAL) { await send('Runtime.evaluate', { expression: process.env.PROBE_EVAL }); await sleep(+(process.env.PROBE_SETTLE_MS || 8000)); }

const c0 = cpuSeconds(); await sleep(10000);
const browserCpuPct = +(100 * (cpuSeconds() - c0) / 10).toFixed(1);

const animExpr = `(() => { const out = {}; for (const a of document.getAnimations()) { if (a.playState !== 'running') continue;
  const t = a.effect && a.effect.target; const el = t && t.nodeType === 1 ? t : null; const pe = (a.effect && a.effect.pseudoElement) || '';
  const desc = (el ? el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (typeof el.className === 'string' && el.className ? '.' + el.className.trim().split(/\\s+/).join('.') : '') : '?') + pe;
  const props = a.effect && a.effect.getKeyframes ? [...new Set(a.effect.getKeyframes().flatMap(k => Object.keys(k).filter(x => !['offset', 'easing', 'composite', 'computedOffset'].includes(x))))].join(',') : '';
  const key = (a.animationName || a.constructor.name) + ' [' + props + '] ' + desc; out[key] = (out[key] || 0) + 1; } return out; })()`;
const animsRunning = (await send('Runtime.evaluate', { expression: animExpr, returnByValue: true })).result.value;

// trace window: where does the time go?
const events = [];
listeners.push(m => { if (m.method === 'Tracing.dataCollected') events.push(...m.params.value); });
const traced = new Promise(r => listeners.push(m => { if (m.method === 'Tracing.tracingComplete') r(); }));
const m0 = await metrics();
await send('Tracing.start', { categories: 'devtools.timeline,disabled-by-default-devtools.timeline', transferMode: 'ReportEvents' });
await sleep(+traceS * 1000);
await send('Tracing.end'); await traced;
const m1 = await metrics();
const dt = m1.Timestamp - m0.Timestamp;
const byName = {};
for (const e of events) if (e.ph === 'X' && e.dur) byName[e.name] = (byName[e.name] || 0) + e.dur / 1000;
const pick = ['Layout', 'UpdateLayoutTree', 'PrePaint', 'Paint', 'Layerize', 'RasterTask', 'FunctionCall', 'TimerFire', 'FireAnimationFrame'];
const msPerSec = Object.fromEntries(pick.filter(k => byName[k]).map(k => [k, +(byName[k] / dt).toFixed(1)]));

// growth window: leak check
const growth = [];
const g0 = await metrics();
growth.push({ t: 0, nodes: g0.Nodes, heapMB: +(g0.JSHeapUsedSize / 1e6).toFixed(1), listeners: g0.JSEventListeners });
for (let i = 1; i <= Math.round(+growthS / 15); i++) {
  await sleep(15000);
  const g = await metrics();
  growth.push({ t: i * 15, nodes: g.Nodes, heapMB: +(g.JSHeapUsedSize / 1e6).toFixed(1), listeners: g.JSEventListeners,
    mainBusyPct: +(100 * (g.TaskDuration - g0.TaskDuration) / (g.Timestamp - g0.Timestamp)).toFixed(1) });
}

console.log(JSON.stringify({
  file: path.basename(file), state, browserCpuPct,
  mainThreadBusyPct: +(100 * (m1.TaskDuration - m0.TaskDuration) / dt).toFixed(1),
  styleRecalcsPerSec: +((m1.RecalcStyleCount - m0.RecalcStyleCount) / dt).toFixed(1),
  msPerSec, animsRunning, growth, consoleErrors,
}));
ws.close();
process.exit(0);
