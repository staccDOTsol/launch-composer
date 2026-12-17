#!/usr/bin/env node
/** LIVE site pipeline (NO static market snapshot): reindex writes ui/live_data.js every 8s;
 *  this daemon pushes it straight into Cloudflare KV (served live at /live_data.js by the worker),
 *  and only runs wrangler deploy when UI assets/metadata files actually change (new AI coin art etc). */
const fs = require('fs'), path = require('path'), crypto = require('crypto'), { execFileSync } = require('child_process');
const BASE = __dirname, UI = path.join(BASE, 'ui'), WORK = path.join(BASE, 'state', 'nash-worker'), WUI = path.join(WORK, 'ui');
const KV_ID = 'b04cc936c9fd49d995c135f10ffeddad';
const KV_HASH = path.join(BASE, 'state', 'site_sync_kv_hash.txt'), ASSET_HASH = path.join(BASE, 'state', 'site_sync_asset_hash.txt'), LOG = path.join(BASE, 'state', 'site_sync.log');
const ENV = { ...process.env, PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/Users/stacc/.nvm/versions/node/v24.11.1/bin', HOME: process.env.HOME || '/Users/stacc' };
function log(m) { const l = `${new Date().toISOString()} [site-sync] ${m}`; fs.appendFileSync(LOG, l + '\n'); console.log(l); }
function sha(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function kvPut(key, file) {
  execFileSync('/opt/homebrew/bin/wrangler', ['kv', 'key', 'put', '--namespace-id=' + KV_ID, '--remote', key, '--path', file], { cwd: WORK, stdio: 'pipe', timeout: 30000, env: ENV });
}
// 1) push live market data to KV (every run if changed)
try {
  const livePath = path.join(UI, 'live_data.js');
  if (fs.existsSync(livePath)) {
    const buf = fs.readFileSync(livePath); const h = sha(buf); let prev = ''; try { prev = fs.readFileSync(KV_HASH, 'utf8'); } catch (_) {}
    if (h !== prev || process.argv.includes('--force')) { kvPut('live_data', livePath); kvPut('configs', path.join(UI, 'configs.js')); fs.writeFileSync(KV_HASH, h); log(`KV live_data pushed ${buf.length}B hash=${h.slice(0, 10)}`); }
  }
} catch (e) { log(`KV push failed: ${String(e.message || e).slice(0, 200)}`); }
// 2) deploy worker assets only when UI/metadata files changed
try {
  const h = crypto.createHash('sha256');
  for (const f of ['index.html', 'favicon.svg']) { const p = path.join(UI, f); if (fs.existsSync(p)) h.update(f).update(fs.readFileSync(p)); }
  try { for (const f of fs.readdirSync(path.join(UI, 'metadata')).sort()) { if (!/\.(jpg|jpeg|png|webp|gif|svg)$/i.test(f)) continue; const st = fs.statSync(path.join(UI, 'metadata', f)); h.update(f + ':' + st.size); } } catch (_) {}
  const ah = h.digest('hex'); let prevA = ''; try { prevA = fs.readFileSync(ASSET_HASH, 'utf8'); } catch (_) {}
  const LOCK = path.join(BASE, 'state', 'site_sync.lock'); let locked = false; try { if (Date.now() - fs.statSync(LOCK).mtimeMs < 90000) locked = true; } catch (_) {}
  if ((ah !== prevA || process.argv.includes('--force')) && !locked) {
    fs.writeFileSync(LOCK, String(Date.now()));
    fs.mkdirSync(path.join(WUI, 'metadata'), { recursive: true });
    for (const f of ['index.html', 'configs.js', 'live_data.js', 'favicon.svg']) { const p = path.join(UI, f); if (fs.existsSync(p)) fs.copyFileSync(p, path.join(WUI, f)); }
    execFileSync('rsync', ['-a', '--delete', path.join(UI, 'metadata') + '/', path.join(WUI, 'metadata') + '/']);
    execFileSync('/opt/homebrew/bin/wrangler', ['deploy'], { cwd: WORK, stdio: 'pipe', timeout: 90000, env: ENV });
    fs.writeFileSync(ASSET_HASH, ah); log(`assets deployed hash=${ah.slice(0, 10)}`);
  }
} catch (e) { log(`asset deploy failed: ${String(e.message || e).slice(0, 300)}`); }
