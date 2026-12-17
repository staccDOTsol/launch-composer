// nash-trading edge: serves static UI + proxies Atlas live API, Solana RPC, and GeckoTerminal OHLCV.
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const jsonHeaders = (extra = {}) => ({ 'content-type': 'application/json', 'access-control-allow-origin': '*', ...extra });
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
          if (r.ok && !t.includes('"error"')) return new Response(t, { status: 200, headers: jsonHeaders({ 'cache-control': 'no-store' }) });
          if (r.ok) return new Response(t, { status: 200, headers: jsonHeaders({ 'cache-control': 'no-store' }) });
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
