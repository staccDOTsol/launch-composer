// nash-trading edge: serves static UI + proxies Atlas live API, Solana RPC, and GeckoTerminal OHLCV.
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/favicon.ico' || url.pathname === '/favicon.svg') {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#c8ff3d"/><path d="M13 15h38v9H38v26H26V24H13z" fill="#070809"/><circle cx="49" cy="49" r="4" fill="#070809"/></svg>`;
      return new Response(svg, { headers: { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=86400' } });
    }
    const jsonHeaders = (extra = {}) => ({ 'content-type': 'application/json', 'access-control-allow-origin': '*', ...extra });
    if (url.pathname === '/live_data.js' && env.LAUNCH_DATA) {
      const live = await env.LAUNCH_DATA.get('live_data');
      if (live) return new Response(live, { headers: { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': '*' } });
    }
    if (url.pathname === '/configs.js' && env.LAUNCH_DATA) {
      const cfg = await env.LAUNCH_DATA.get('configs');
      if (cfg) return new Response(cfg, { headers: { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': '*' } });
    }
    if (url.pathname.startsWith('/metadata/')) {
      const r = await env.ASSETS.fetch(request); const h = new Headers(r.headers); h.set('cache-control', 'public, max-age=86400'); h.set('access-control-allow-origin', '*');
      return new Response(r.body, { status: r.status, headers: h });
    }
    if (url.pathname.startsWith('/api/atlas/')) {
      try {
        const target = 'https://atlas.holosol.xyz' + url.pathname.slice('/api/atlas'.length) + url.search;
        const r = await fetch(target, { method: request.method, headers: { accept: 'application/json', 'user-agent': 'nash-trading-proxy/1.0' } });
        return new Response(r.body, { status: r.status, headers: jsonHeaders({ 'cache-control': 'no-store' }) });
      } catch (e) { return new Response(JSON.stringify({ error: 'atlas_unavailable', detail: String(e) }), { status: 502, headers: jsonHeaders() }); }
    }
    if (url.pathname === '/api/rpc') {
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'POST, OPTIONS' } });
      const body = await request.text();
      for (const rpc of ['https://solana-rpc.publicnode.com', 'https://api.mainnet-beta.solana.com']) {
        try {
          const r = await fetch(rpc, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'nash-trading-rpc/1.0' }, body });
          const t = await r.text();
          let parsed = null; try { parsed = JSON.parse(t); } catch (_) {}
          if (r.ok && parsed && !parsed.error) return new Response(t, { status: 200, headers: jsonHeaders({ 'cache-control': 'no-store' }) });
          if (r.ok && !parsed) return new Response(t, { status: 200, headers: jsonHeaders({ 'cache-control': 'no-store' }) });
        } catch (_) {}
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'rpc unavailable' }, id: 1 }), { status: 502, headers: jsonHeaders() });
    }
    if (url.pathname.startsWith('/api/gecko/')) {
      try {
        const target = 'https://api.geckoterminal.com/api/v2/' + url.pathname.slice('/api/gecko/'.length) + url.search;
        const r = await fetch(target, { headers: { accept: 'application/json', 'user-agent': 'nash-trading/1.0' } });
        return new Response(r.body, { status: r.status, headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=30', 'access-control-allow-origin': '*' } });
      } catch (e) { return new Response(JSON.stringify({ error: 'gecko_unavailable' }), { status: 502, headers: jsonHeaders() }); }
    }
    return env.ASSETS.fetch(request);
  },
};
