#!/usr/bin/env node
/** 24/7 PARALLEL autonomous AI-first launch loop on Cherry Servers.
 *  LANES concurrent workers each spawn ai_pump_launch.cjs 1 (discovered generative CLI invents
 *  name/symbol/desc + 1:1 art → hosted 200 → on-chain Pump create_v2 URI → real pre-bond buy/sell).
 *  Metadata deploy + state appends are lock-serialized inside ai_pump_launch.cjs so lanes never clobber. */
const fs = require('fs'), path = require('path'), { spawn } = require('child_process');
const BASE = __dirname, STATE = path.join(BASE, 'state'), LOG = path.join(STATE, 'launch_loop.log');
const INTERVAL = Number(process.env.LAUNCH_INTERVAL_MS || 15000);
const LANES = Math.max(1, Number(process.env.LAUNCH_LANES || 3));
const LAUNCH_BATCH = Math.max(1, Number(process.env.LAUNCH_BATCH || 3));
const COMPOSER_BATCH = Math.max(1, Number(process.env.COMPOSER_BATCH || 2));
const COMPOSER_INTERVAL = Number(process.env.COMPOSER_INTERVAL_MS || 180000);
const COMPOSER_PAYER = process.env.COMPOSER_PAYER || process.env.SPAWNER_PAYER || '/Users/stacc/.config/holoio/spawner_player.json';
const NODE = '/Users/stacc/.nvm/versions/node/v24.11.1/bin/node';
const NODE_PATH = process.env.NODE_PATH || '/Users/stacc/.gemini/antigravity/scratch/kash-longtail-stack/ops/pump-sdk-deps/node_modules';
function log(m) { const l = `${new Date().toISOString()} [launch-loop] ${m}`; try { fs.appendFileSync(LOG, l + '\n'); } catch (_) {} console.log(l); }
function runOne(lane, timeoutMs = 420000) {
  return new Promise((resolve) => {
    const env = { ...process.env, PATH: '/Users/stacc/.nvm/versions/node/v24.11.1/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin', HOME: process.env.HOME || '/Users/stacc', NODE_PATH, UAT_RPC: process.env.UAT_RPC || 'https://solana-rpc.publicnode.com', UAT_PAYER: process.env.UAT_PAYER || '/Users/stacc/.config/holoio/vault.json', LAUNCH_LANE: String(lane) };
    const ch = spawn(NODE, [path.join(BASE, 'ai_pump_launch.cjs'), String(LAUNCH_BATCH)], { cwd: BASE, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '', done = false;
    ch.stdout.on('data', (d) => { out += d; }); ch.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => { if (!done) { done = true; try { ch.kill('SIGKILL'); } catch (_) {} resolve({ code: -1, out, err: err + '\nTIMEOUT' }); } }, timeoutMs);
    ch.on('close', (code) => { if (done) return; done = true; clearTimeout(timer); resolve({ code, out, err }); });
    ch.on('error', (e) => { if (done) return; done = true; clearTimeout(timer); resolve({ code: -1, out, err: err + String(e.message || e) }); });
  });
}
async function lane(i) {
  log(`L${i} starting`);
  for (;;) {
    const started = Date.now();
    log(`L${i} generating AI metadata + launching new coin…`);
    try {
      const r = await runOne(i);
      const lines = (r.out || '').split('\n').filter((l) => /PASS|FAIL|SUMMARY|FATAL/.test(l)).join(' | ').slice(0, 900);
      log(`L${i} exit=${r.code} ${lines || (r.err || '').slice(-300)}`);
    } catch (e) { log(`L${i} ERR ${String(e.message || e).slice(0, 200)}`); }
    const elapsed = Date.now() - started;
    if (elapsed < INTERVAL) await new Promise((r) => setTimeout(r, INTERVAL - elapsed));
  }
}
function runComposerBatch() {
  return new Promise((resolve) => {
    const env = { ...process.env, PATH: '/Users/stacc/.nvm/versions/node/v24.11.1/bin:/usr/local/bin:/usr/bin:/bin', HOME: process.env.HOME || '/Users/stacc', NODE_PATH, UAT_RPC: process.env.UAT_RPC || 'https://solana-rpc.publicnode.com', UAT_PAYER: COMPOSER_PAYER };
    const ch = spawn(NODE, [path.join(BASE, 'composer_launch.cjs'), String(COMPOSER_BATCH)], { cwd: BASE, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '', done = false;
    ch.stdout.on('data', (d) => { out += d; }); ch.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => { if (!done) { done = true; try { ch.kill('SIGKILL'); } catch (_) {} resolve({ code: -1, out, err: err + '\nTIMEOUT' }); } }, 180000);
    ch.on('close', (code) => { if (done) return; done = true; clearTimeout(timer); resolve({ code, out, err }); });
    ch.on('error', (e) => { if (done) return; done = true; clearTimeout(timer); resolve({ code: -1, out, err: err + String(e.message || e) }); });
  });
}
async function composerLane() {
  log(`composer lane starting — WIRE/toroSOL launches batch ${COMPOSER_BATCH} every ${COMPOSER_INTERVAL}ms + immediate Orca pool spawn`);
  for (;;) {
    const started = Date.now();
    log(`C launching ${COMPOSER_BATCH} composer route(s)…`);
    try {
      const r = await runComposerBatch();
      const lines = (r.out || '').split('\n');
      const compLines = lines.filter((l) => /COMPOSER_LAUNCH|FATAL/.test(l));
      const newRoutes = [];
      for (const line of compLines) {
        const i = line.indexOf('{');
        if (i >= 0) { try { newRoutes.push(JSON.parse(line.slice(i))); } catch (_) {} }
      }
      const shown = compLines.map((l) => { const i = l.indexOf('COMPOSER_LAUNCH'); return i >= 0 ? l.slice(i) : l; }).join(' | ').slice(0, 800);
      log(`C exit=${r.code} ${shown || (r.err || '').slice(-300)}`);
      if (newRoutes.length) {
        const rr = await runPoolScan('C', {
          SPAWN_EXTRA_ROUTES: JSON.stringify(newRoutes.map((x) => ({ sym: x.sym, mint: x.mint, quote: x.quote, pad: 'composer' }))),
          SPAWN_ONLY_EXTRA: '1',
          SPAWN_MAX: String(newRoutes.length),
        });
        const sl = (rr.out || '').split('\n').filter((l) => /SPAWNED|err |skip:|single-pass/.test(l)).join(' | ').slice(0, 700);
        log(`C pool ${sl || (rr.err || '').slice(-200)}`);
      }
    } catch (e) { log('C ERR ' + String(e.message || e).slice(0, 200)); }
    const elapsed = Date.now() - started;
    if (elapsed < COMPOSER_INTERVAL) await new Promise((res) => setTimeout(res, COMPOSER_INTERVAL - elapsed));
  }
}
function runPoolScan(lane = 'P', extraEnv = {}) {
  return new Promise((resolve) => {
    const env = { ...process.env, PATH: '/Users/stacc/.nvm/versions/node/v24.11.1/bin:/usr/local/bin:/usr/bin:/bin', HOME: process.env.HOME || '/Users/stacc', NODE_PATH, UAT_RPC: process.env.UAT_RPC || 'https://solana-rpc.publicnode.com', UAT_PAYER: process.env.SPAWNER_PAYER || '/Users/stacc/.config/holoio/spawner_player.json', SPAWN_MAX: '90', ...extraEnv };
    const ch = spawn(NODE, [path.join(BASE, 'orca_pool_spawner.cjs')], { cwd: BASE, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '', done = false;
    ch.stdout.on('data', (d) => { out += d; }); ch.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => { if (!done) { done = true; try { ch.kill('SIGKILL'); } catch (_) {} resolve({ code: -1, out, err: err + '\nTIMEOUT' }); } }, 180000);
    ch.on('close', (code) => { if (done) return; done = true; clearTimeout(timer); resolve({ code, out, err }); });
    ch.on('error', (e) => { if (done) return; done = true; clearTimeout(timer); resolve({ code: -1, out, err: err + String(e.message || e) }); });
  });
}
async function poolLane() {
  log('pool spawner lane starting — every launch flow scans and fills missing composer/pump Orca pools');
  for (;;) {
    try {
      const r = await runPoolScan();
      const lines = (r.out || '').split('\n').filter((l) => /SPAWNED|skip:|err /.test(l)).join(' | ').slice(0, 600);
      if (lines) log(`P ${lines}`);
      const spawned = (r.out || '').includes('SPAWNED');
      await new Promise((res) => setTimeout(res, spawned ? 2000 : 8000));
    } catch (e) { log('P ERR ' + String(e.message || e).slice(0, 160)); await new Promise((res) => setTimeout(res, 5000)); }
  }
}
log(`parallel launcher: ${LANES} pump lane(s), batch ${LAUNCH_BATCH}/lane, interval ${INTERVAL}ms + composer lane batch ${COMPOSER_BATCH} every ${COMPOSER_INTERVAL}ms + integrated Orca pool spawner lane`);
Promise.all([poolLane(), composerLane(), ...Array.from({ length: LANES }, (_, i) => lane(i))]).catch((e) => { log('FATAL ' + String(e.message || e)); process.exit(1); });
