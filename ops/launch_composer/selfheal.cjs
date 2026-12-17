#!/usr/bin/env node
/** Autonomous self-healer: checks live site + launchd jobs, heals what's down, clears stale locks and hashes. */
const fs = require('fs'), path = require('path'), { execFileSync, spawnSync } = require('child_process');
const BASE = __dirname, STATE = path.join(BASE, 'state'), LOG = path.join(STATE, 'selfheal.log');
const ENV = { ...process.env, PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/Users/stacc/.nvm/versions/node/v24.11.1/bin', HOME: process.env.HOME || '/Users/stacc' };
function log(m) { const l = `${new Date().toISOString()} [selfheal] ${m}`; fs.appendFileSync(LOG, l + '\n'); console.log(l); }
function curlStatus(url) { try { const r = spawnSync('/usr/bin/curl', ['-sS', '-m', '12', '-o', '/dev/null', '-w', '%{http_code}', url], { encoding: 'utf8', timeout: 15000 }); return Number((r.stdout || '0').trim()); } catch (_) { return 0; } }
function ensureJob(label, plist) {
  try { const r = spawnSync('/bin/launchctl', ['list'], { encoding: 'utf8', timeout: 5000 }); if ((r.stdout || '').includes(label)) return true; } catch (_) {}
  try { execFileSync('/bin/launchctl', ['load', path.join(process.env.HOME, 'Library/LaunchAgents', plist)], { stdio: 'pipe', timeout: 10000 }); log(`reloaded missing launchd job ${label}`); return true; } catch (e) { log(`failed to reload ${label}: ${String(e.message || e).slice(0, 120)}`); return false; }
}
(async () => {
  // 1) health of nash.trading
  const rootCode = curlStatus('https://nash.trading/'); const liveCode = curlStatus('https://nash.trading/live_data.js');
  if (rootCode !== 200 || liveCode !== 200) {
    log(`site unhealthy root=${rootCode} live=${liveCode} — forcing site_sync heal`);
    try { fs.rmSync(path.join(STATE, 'site_sync_asset_hash.txt'), { force: true }); fs.rmSync(path.join(STATE, 'site_sync_kv_hash.txt'), { force: true }); fs.rmSync(path.join(STATE, 'site_sync.lock'), { force: true }); } catch (_) {}
    try { fs.copyFileSync(path.join(STATE, 'nash-worker', 'wrangler.toml'), path.join(STATE, 'nash-worker', 'wrangler.toml')); } catch (_) {}
    spawnSync(process.execPath, [path.join(BASE, 'site_sync.cjs'), '--force'], { encoding: 'utf8', timeout: 120000, env: ENV });
    const rc2 = curlStatus('https://nash.trading/'), lc2 = curlStatus('https://nash.trading/live_data.js');
    log(`healed root=${rc2} live=${lc2}`);
    if (rc2 !== 200) { try { execFileSync('/opt/homebrew/bin/wrangler', ['deploy'], { cwd: path.join(STATE, 'nash-worker'), stdio: 'pipe', timeout: 90000, env: ENV }); log('redeployed worker after failed heal'); } catch (e) { log('worker redeploy failed ' + String(e.message || e).slice(0, 150)); } }
  } else log(`site healthy root=${rootCode} live=${liveCode}`);
  // 2) launchd jobs
  for (const [label, plist] of [['com.stacc.launch-composer.reindex', 'com.stacc.launch-composer.reindex.plist'], ['com.stacc.launch-composer.arb-crank', 'com.stacc.launch-composer.arb-crank.plist'], ['com.stacc.launch-composer.player-e2e', 'com.stacc.launch-composer.player-e2e.plist'], ['com.stacc.launch-composer.events-index', 'com.stacc.launch-composer.events-index.plist'], ['com.stacc.launch-composer.site-sync', 'com.stacc.launch-composer.site-sync.plist']]) ensureJob(label, plist);
  // 3) clear stale wrangler/node locks if older than 2 min
  for (const f of ['site_sync.lock']) { try { const p = path.join(STATE, f); if (Date.now() - fs.statSync(p).mtimeMs > 120000) { fs.unlinkSync(p); log('cleared stale ' + f); } } catch (_) {} }
  // 4) keep reindex running fresh (trigger one reindex)
  try { spawnSync(process.execPath, [path.join(BASE, 'reindex.cjs')], { timeout: 120000, env: { ...ENV, LAUNCH_COMPOSER_RPC: 'https://api.mainnet-beta.solana.com' } }); } catch (_) {}
})().catch((e) => { try { log('FATAL ' + (e.message || e)); } catch (_) {} });
