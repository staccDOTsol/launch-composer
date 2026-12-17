#!/usr/bin/env node
/** Site pipeline: nash.trading is a thin edge proxy to the Cherry live origin, which serves ui/
 *  directly (live_data.js every 8s from reindex, static index.html, metadata, blobs).
 *  No Cloudflare KV and no Cloudflare asset deploys — this only mirrors UI into state/nash-worker/ui
 *  for local backup and logs when the bundle hash changes. */
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const BASE = __dirname, UI = path.join(BASE, 'ui'), WORK = path.join(BASE, 'state', 'nash-worker'), WUI = path.join(WORK, 'ui');
const HASH = path.join(BASE, 'state', 'site_sync_hash.txt'), LOG = path.join(BASE, 'state', 'site_sync.log');
function log(m) { const l = `${new Date().toISOString()} [site-sync] ${m}`; try { fs.appendFileSync(LOG, l + '\n'); } catch (_) {} }
try {
  const h = crypto.createHash('sha256');
  for (const f of ['index.html', 'favicon.svg']) { const p = path.join(UI, f); if (fs.existsSync(p)) h.update(f).update(fs.readFileSync(p)); }
  try { for (const f of fs.readdirSync(path.join(UI, 'metadata')).sort()) { if (!/\.(jpg|jpeg|png|webp|gif|svg)$/i.test(f)) continue; const st = fs.statSync(path.join(UI, 'metadata', f)); h.update(f + ':' + st.size); } } catch (_) {}
  const ah = h.digest('hex'); let prev = ''; try { prev = fs.readFileSync(HASH, 'utf8'); } catch (_) {}
  if (ah !== prev) {
    fs.mkdirSync(path.join(WUI, 'metadata'), { recursive: true });
    for (const f of ['index.html', 'configs.js', 'live_data.js', 'favicon.svg']) { const p = path.join(UI, f); if (fs.existsSync(p)) fs.copyFileSync(p, path.join(WUI, f)); }
    try { fs.cpSync(path.join(UI, 'metadata'), path.join(WUI, 'metadata'), { recursive: true }); } catch (_) {}
    fs.writeFileSync(HASH, ah); log(`ui mirrored hash=${ah.slice(0, 10)} (served live by Cherry origin)`);
  }
} catch (e) { log(`sync failed: ${String(e.message || e).slice(0, 200)}`); }
