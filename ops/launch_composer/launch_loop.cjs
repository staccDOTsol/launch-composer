#!/usr/bin/env node
/** 24/7 autonomous AI-first launch loop: every LAUNCH_INTERVAL_MS spawns ai_pump_launch.cjs 1
 *  (generative CLI invents name/symbol/desc + 1:1 art → hosted 200 → on-chain URI → real buy/sell),
 *  then reindexes + syncs site. Logs state/launch_loop.log. */
const fs = require('fs'), path = require('path'), { spawnSync } = require('child_process');
const BASE = __dirname, STATE = path.join(BASE, 'state'), LOG = path.join(STATE, 'launch_loop.log');
const INTERVAL = Number(process.env.LAUNCH_INTERVAL_MS || 200000);
const ENV = { ...process.env, PATH: '/Users/stacc/.nvm/versions/node/v24.11.1/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin', HOME: process.env.HOME || '/Users/stacc', NODE_PATH: '/Users/stacc/.gemini/antigravity/scratch/kash-longtail-stack/ops/pump-sdk-deps/node_modules', UAT_RPC: process.env.UAT_RPC || 'https://solana-rpc.publicnode.com', UAT_PAYER: process.env.UAT_PAYER || '/Users/stacc/.config/holoio/vault.json' };
function log(m) { const l = `${new Date().toISOString()} [launch-loop] ${m}`; fs.appendFileSync(LOG, l + '\n'); console.log(l); }
(async () => { for (;;) {
  try {
    log('generating AI metadata + launching new coin…');
    const r = spawnSync('/Users/stacc/.nvm/versions/node/v24.11.1/bin/node', [path.join(BASE, 'ai_pump_launch.cjs'), '1'], { cwd: BASE, env: ENV, encoding: 'utf8', timeout: 420000 });
    const out = ((r.stdout || '').trim().split('\n').filter(l => /PASS|FAIL|SUMMARY|FATAL/.test(l)).join(' | ') || (r.stderr || '').slice(-300)).slice(0, 600);
    log(`cycle exit=${r.status} ${out}`);
    try { spawnSync('/Users/stacc/.nvm/versions/node/v24.11.1/bin/node', [path.join(BASE, 'reindex.cjs')], { cwd: BASE, env: ENV, timeout: 120000 }); } catch (_) {}
    try { spawnSync('/Users/stacc/.nvm/versions/node/v24.11.1/bin/node', [path.join(BASE, 'site_sync.cjs'), '--force'], { cwd: BASE, env: ENV, timeout: 120000 }); } catch (_) {}
  } catch (e) { log('ERR ' + String(e.message || e).slice(0, 300)); }
  await new Promise((r) => setTimeout(r, INTERVAL));
} })();
