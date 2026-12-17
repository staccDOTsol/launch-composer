#!/usr/bin/env node
/** Cherry Servers persistent live origin for nash.trading.
 *  - serves /live_data.js, /configs.js, /metadata/* from disk (UI dir kept fresh by reindex/events/site_sync)
 *  - streams every live_data change to the frontend over SSE at /events (full live JSON payload)
 *  - streams player daemon activity JSON over SSE as `event: activity`
 *  No Cloudflare KV anywhere: all persistence + streaming lives here. TLS via nginx cert. */
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const BASE = __dirname, UI = path.join(BASE, 'ui'), META = path.join(UI, 'metadata');
const PORT = Number(process.env.LIVE_PORT || 8090);
const clients = new Set();
let lastLiveHash = '', lastActHash = '';
function log(m) { const l = `${new Date().toISOString()} [live-server] ${m}`; console.log(l); }
function sha(s) { return crypto.createHash('sha256').update(s).digest('hex'); }
function currentLiveRaw() { try { return fs.readFileSync(path.join(UI, 'live_data.js'), 'utf8'); } catch (_) { return ''; } }
function extractLive(raw) { try { const i = raw.indexOf('{'); const j = raw.lastIndexOf('}'); return JSON.parse(raw.slice(i, j + 1)); } catch (_) { return null; } }
function sendAll(msg) { for (const res of clients) { try { res.write(msg); } catch (_) { try { clients.delete(res); } catch (_) {} } } }
function broadcastLive(force = false) {
  const raw = currentLiveRaw(); if (!raw) return;
  const h = sha(raw); if (!force && h === lastLiveHash) return; lastLiveHash = h;
  const j = extractLive(raw); if (!j) return;
  const msg = `event: live\ndata: ${JSON.stringify(j)}\n\n`;
  sendAll(msg);
  if (clients.size) log(`broadcast live ts=${j.ts} launches=${(j.launches || []).length} clients=${clients.size}`);
}
function broadcastActivity(force = false) {
  try {
    const raw = fs.readFileSync(path.join(BASE, 'state', 'player_greedy_status.json'), 'utf8');
    const h = sha(raw); if (!force && h === lastActHash) return; lastActHash = h;
    sendAll(`event: activity\ndata: ${raw}\n\n`);
  } catch (_) {}
}
// stream every live file change within ~500ms and player activity within ~400ms
setInterval(() => broadcastLive(), 500);
setInterval(() => broadcastActivity(), 400);
setInterval(() => { for (const res of clients) { try { res.write(': ping\n\n'); } catch (_) {} } }, 15000);

const BLOB_DIR = path.join(BASE, 'state', 'blobs'); fs.mkdirSync(BLOB_DIR, { recursive: true });
function blobToken() { if (process.env.BLOB_TOKEN) return process.env.BLOB_TOKEN; try { return fs.readFileSync(path.join(BASE, 'state', 'blob_token.txt'), 'utf8').trim(); } catch (_) { return ''; } }
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET,PUT,POST,HEAD,OPTIONS' };
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://origin');
  if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
  if (u.pathname === '/healthz') { res.writeHead(200, { ...CORS, 'content-type': 'text/plain' }); return res.end('ok\n'); }
  if (u.pathname === '/events' || u.pathname === '/stream' || u.pathname === '/sse') {
    res.writeHead(200, { ...CORS, 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', 'connection': 'keep-alive', 'x-accel-buffering': 'no' });
    res.write('retry: 1200\n\n');
    const raw = currentLiveRaw(); const j = extractLive(raw);
    if (j) res.write(`event: live\ndata: ${JSON.stringify(j)}\n\n`);
    try { const a = fs.readFileSync(path.join(BASE, 'state', 'player_greedy_status.json'), 'utf8'); res.write(`event: activity\ndata: ${a}\n\n`); } catch (_) {}
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }
  if (u.pathname === '/live_data.js' || u.pathname === '/live_data.json') {
    const raw = currentLiveRaw(); if (!raw) { res.writeHead(503, { ...CORS, 'content-type': 'text/plain' }); return res.end('warming up'); }
    if (u.pathname === '/live_data.json') { res.writeHead(200, { ...CORS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); return res.end(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)); }
    res.writeHead(200, { ...CORS, 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' }); return res.end(raw);
  }
  if (u.pathname === '/api/fleet') {
    (async () => {
      try {
        const r = await fetch('https://torosol.fun/api/fleet', { headers: { accept: 'application/json', 'user-agent': 'nash-fleet-proxy/1.0' }, signal: AbortSignal.timeout(15000) });
        const t = await r.text();
        res.writeHead(r.status, { ...CORS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=15' });
        res.end(t);
      } catch (e) { res.writeHead(502, { ...CORS, 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'fleet_unavailable' })); }
    })();
    return;
  }
  if (u.pathname.startsWith('/api/jup/') || u.pathname.startsWith('/api/gecko/')) {
    if (req.method !== 'GET' && req.method !== 'POST') { res.writeHead(405, { ...CORS, 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: 'method_not_allowed' })); }
    const chunks = []; let sz = 0;
    req.on('data', (c) => { sz += c.length; if (sz <= 512 * 1024) chunks.push(c); });
    req.on('end', async () => {
      const isJup = u.pathname.startsWith('/api/jup/');
      const target = isJup ? ('https://lite-api.jup.ag/' + u.pathname.slice('/api/jup/'.length) + u.search) : ('https://api.geckoterminal.com/api/v2/' + u.pathname.slice('/api/gecko/'.length) + u.search);
      try {
        const r = await fetch(target, { method: req.method, headers: { accept: 'application/json', 'content-type': req.headers['content-type'] || 'application/json', 'user-agent': 'nash-live-proxy/1.0' }, body: req.method === 'POST' ? Buffer.concat(chunks) : undefined, signal: AbortSignal.timeout(20000) });
        const t = await r.text();
        res.writeHead(r.status, { ...CORS, 'content-type': r.headers.get('content-type') || 'application/json', 'cache-control': r.status === 200 && req.method === 'GET' ? 'public, max-age=15' : 'no-store' });
        return res.end(t);
      } catch (e) { res.writeHead(502, { ...CORS, 'content-type': 'application/json', 'cache-control': 'no-store' }); return res.end(JSON.stringify({ error: isJup ? 'jup_unavailable' : 'gecko_unavailable', detail: String(e.message || e).slice(0, 120) })); }
    });
    return;
  }
  if (u.pathname === '/api/rpc') {
    if (req.method !== 'POST') { res.writeHead(405, { ...CORS, 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: 'method_not_allowed' })); }
    const chunks = []; let sz = 0;
    req.on('data', (c) => { sz += c.length; if (sz <= 512 * 1024) chunks.push(c); });
    req.on('end', async () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const rpcs = [process.env.LIVE_RPC || 'https://solana-rpc.publicnode.com', 'https://api.mainnet-beta.solana.com', 'https://solana.leorpc.com/?api_key=FREE'];
      for (const rpc of rpcs) {
        try {
          const r = await fetch(rpc, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'nash-live-rpc/1.0' }, body, signal: AbortSignal.timeout(12000) });
          const t = await r.text(); let parsed = null; try { parsed = JSON.parse(t); } catch (_) {}
          if (r.ok && parsed && !parsed.error) { res.writeHead(200, { ...CORS, 'content-type': 'application/json', 'cache-control': 'no-store' }); return res.end(t); }
          if (r.ok && !parsed) { res.writeHead(200, { ...CORS, 'content-type': 'application/json', 'cache-control': 'no-store' }); return res.end(t); }
        } catch (_) {}
      }
      res.writeHead(502, { ...CORS, 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'rpc unavailable' }, id: 1 }));
    });
    return;
  }
  if (u.pathname === '/configs.js') {
    try { const raw = fs.readFileSync(path.join(UI, 'configs.js')); res.writeHead(200, { ...CORS, 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' }); return res.end(raw); } catch (_) { res.writeHead(404, CORS); return res.end('not found'); }
  }
  if (req.method === 'GET' || req.method === 'HEAD') {
    if (u.pathname === '/' || u.pathname === '/index.html') {
      try { const raw = fs.readFileSync(path.join(UI, 'index.html')); res.writeHead(200, { ...CORS, 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); return res.end(req.method === 'HEAD' ? undefined : raw); } catch (_) { res.writeHead(503, CORS); return res.end('ui warming up'); }
    }
    if (u.pathname === '/favicon.svg' || u.pathname === '/favicon.ico') {
      const fav = fs.existsSync(path.join(UI, 'favicon.svg')) ? fs.readFileSync(path.join(UI, 'favicon.svg')) : Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#c8ff3d"/><path d="M13 15h38v9H38v26H26V24H13z" fill="#070809"/><circle cx="49" cy="49" r="4" fill="#070809"/></svg>`);
      res.writeHead(200, { ...CORS, 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=86400' }); return res.end(req.method === 'HEAD' ? undefined : fav);
    }
  }
  if (u.pathname.startsWith('/blob/')) {
    const key = u.pathname.slice('/blob/'.length);
    if (!/^[A-Za-z0-9._-]+$/.test(key) || key.includes('..')) { res.writeHead(400, CORS); return res.end('bad key'); }
    const f = path.join(BLOB_DIR, key);
    const ext = path.extname(key).toLowerCase();
    const ct = ext === '.json' ? 'application/json' : ext === '.svg' ? 'image/svg+xml' : (ext === '.jpg' || ext === '.jpeg') ? 'image/jpeg' : ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'application/octet-stream';
    if (req.method === 'PUT' || req.method === 'POST') {
      const tok = req.headers['x-blob-token'] || u.searchParams.get('token') || '';
      if (!blobToken() || tok !== blobToken()) { res.writeHead(401, { ...CORS, 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: 'unauthorized' })); }
      const chunks = []; let size = 0; let tooBig = false;
      req.on('data', (c) => { size += c.length; if (size > 12 * 1024 * 1024) { tooBig = true; try { req.destroy(); } catch (_) {} } else chunks.push(c); });
      req.on('end', () => {
        if (tooBig) { res.writeHead(413, { ...CORS, 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: 'too_large' })); }
        try { const body = Buffer.concat(chunks); const tmp = f + '.tmp.' + process.pid; fs.writeFileSync(tmp, body); fs.renameSync(tmp, f); log(`blob PUT ${key} ${body.length}B`); res.writeHead(200, { ...CORS, 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, key, size: body.length, url: `https://live.nash.trading/blob/${key}` })); }
        catch (e) { res.writeHead(500, { ...CORS, 'content-type': 'application/json' }); res.end(JSON.stringify({ error: String(e.message || e) })); }
      });
      return;
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (!fs.existsSync(f)) { res.writeHead(404, CORS); return res.end('not found'); }
      const st = fs.statSync(f);
      res.writeHead(200, { ...CORS, 'content-type': ct, 'content-length': st.size, 'cache-control': 'public, max-age=300' });
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(f).pipe(res);
    }
    res.writeHead(405, CORS); return res.end('method not allowed');
  }
  if (u.pathname.startsWith('/metadata/')) {
    const f = path.join(META, path.basename(u.pathname));
    if (fs.existsSync(f)) {
      const ext = path.extname(f).toLowerCase();
      const ct = ext === '.json' ? 'application/json' : ext === '.svg' ? 'image/svg+xml' : (ext === '.jpg' || ext === '.jpeg') ? 'image/jpeg' : ext === '.png' ? 'image/png' : 'application/octet-stream';
      res.writeHead(200, { ...CORS, 'content-type': ct, 'cache-control': 'public, max-age=60' });
      return fs.createReadStream(f).pipe(res);
    }
    res.writeHead(404, CORS); return res.end('not found');
  }
  res.writeHead(404, { ...CORS, 'content-type': 'text/plain' }); res.end('not found\n');
});
server.listen(PORT, '127.0.0.1', () => log(`listening on 127.0.0.1:${PORT} (SSE /events, /live_data.js, /configs.js, /metadata/*)`));
