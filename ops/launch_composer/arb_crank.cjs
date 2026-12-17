#!/usr/bin/env node
/**
 * launch_composer arb crank with REAL on-chain discovery (GraphEdge -> Orca pool -> vaults -> spread).
 * - discovers GraphEdge accounts (state edge keys + optional GPA)
 * - parses real Orca Whirlpool accounts/vault reserves
 * - finds two-pool pairs for same base/quote and computes net arb bps after 2x600bp fees
 * - dry-run by default; LAUNCH_COMPOSER_ARMED=1 + LAUNCH_COMPOSER_KEYPAIR submits crank_arb
 */
const fs = require('fs');
const path = require('path');
const BASE = __dirname;
const STATE = path.join(BASE, 'state', 'reindex.json');
const EDGES_OUT = path.join(BASE, 'state', 'arb_edges.json');
const LOG = path.join(BASE, 'state', 'arb_crank.log');
const RPC = process.env.LAUNCH_COMPOSER_RPC || 'https://solana-rpc.publicnode.com';
const bs58 = require('/Users/stacc/.gemini/antigravity/scratch/kash-longtail-stack/ops/pump-sdk-deps/node_modules/bs58').default || require('/Users/stacc/.gemini/antigravity/scratch/kash-longtail-stack/ops/pump-sdk-deps/node_modules/bs58');
const U64 = (b, o) => Number(b.readBigUInt64LE(o));
const BIG = (b, o) => b.readBigUInt64LE(o) | (b.readBigUInt64LE(o + 8) << 64n);
function log(line) { fs.mkdirSync(path.dirname(LOG), { recursive: true }); const msg = `${new Date().toISOString()} ${line}\n`; fs.appendFileSync(LOG, msg); process.stdout.write(msg); }
async function rpc(method, params) {
  let last;
  for (let i = 0; i < 5; i++) {
    try {
      const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'toro-arb-crank' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(30000) });
      const j = await r.json();
      if (j.error) { last = new Error(JSON.stringify(j.error)); await new Promise((res) => setTimeout(res, 600 * (i + 1))); continue; }
      return j.result;
    } catch (e) { last = e; await new Promise((res) => setTimeout(res, 600 * (i + 1))); }
  }
  throw last;
}
async function getMultiple(pubkeys) {
  if (!pubkeys.length) return [];
  const r = await rpc('getMultipleAccounts', [pubkeys, { encoding: 'base64', commitment: 'confirmed' }]);
  return (r.value || []).map((v) => (v ? { lamports: v.lamports, owner: v.owner, executable: v.executable, data: Buffer.from(v.data[0], 'base64') } : null));
}
function parseEdge(data) {
  return {
    baseMint: new PublicKeyLike(data.subarray(8, 40)), quoteMint: new PublicKeyLike(data.subarray(40, 72)), orcaPool: new PublicKeyLike(data.subarray(72, 104)),
    createdBy: new PublicKeyLike(data.subarray(104, 136)), sqrtPriceX64: BIG(data, 136), createdSlot: U64(data, 152), seedAmount: U64(data, 160),
    lpAdds: U64(data, 168), totalLpAdded: U64(data, 176), tickSpacing: data.readUInt16LE(184), seedBps: data.readUInt16LE(186),
  };
}
class PublicKeyLike { constructor(buf) { this.buf = Buffer.from(buf); this.b58 = bs58.encode(this.buf); } toBase58() { return this.b58; } equals(o) { return this.b58 === (o && o.b58 ? o.b58 : o); } }
function parsePool(data) {
  return {
    ts: data.readUInt16LE(41), feeRate: data.readUInt16LE(45), liquidity: BIG(data, 49), sqrtPrice: BIG(data, 65), tick: data.readInt32LE(81),
    mintA: new PublicKeyLike(data.subarray(101, 133)), vaultA: new PublicKeyLike(data.subarray(133, 165)),
    mintB: new PublicKeyLike(data.subarray(181, 213)), vaultB: new PublicKeyLike(data.subarray(213, 245)),
  };
}

(async () => {
  if (!fs.existsSync(STATE)) { log('[arb-crank] no reindex state yet'); return; }
  const st = JSON.parse(fs.readFileSync(STATE, 'utf8'));
  let edgeKeys = (st.composer && st.composer.edgeKeys) || (st.edges || []).map((e) => e.edge || e);
  // Also support direct GPA discovery from env/flag (RPC-permitting)
  if (process.env.LAUNCH_COMPOSER_GPA === '1') {
    try {
      const disc = require('crypto').createHash('sha256').update('account:GraphEdge').digest().subarray(0, 8);
      const g = await rpc('getProgramAccounts', [st.program, { encoding: 'base64', filters: [{ memcmp: { offset: 0, bytes: bs58.encode(disc) } }, { dataSize: 192 }] }]);
      edgeKeys = [...new Set([...edgeKeys, ...g.map((x) => x.pubkey)])];
    } catch (e) { log(`[arb-crank] GPA discovery failed (${String(e.message || e).slice(0, 80)}), using reindex edgeKeys`); }
  }
  if (!edgeKeys.length) { log('[arb-crank] no GraphEdge keys discovered yet'); return; }
  const edgeAccs = await getMultiple(edgeKeys);
  const edges = [];
  for (let i = 0; i < edgeKeys.length; i++) {
    const a = edgeAccs[i]; if (!a || a.data.length < 192) continue;
    const e = parseEdge(a.data); e.key = edgeKeys[i]; edges.push(e);
  }
  const poolKeys = [...new Set(edges.map((e) => e.orcaPool.b58))];
  const poolAccs = await getMultiple(poolKeys);
  const pools = {};
  for (let i = 0; i < poolKeys.length; i++) { const a = poolAccs[i]; if (!a || a.data.length < 653) continue; const p = parsePool(a.data); p.key = poolKeys[i]; pools[poolKeys[i]] = p; }
  // vault balances
  const vaultKeys = [...new Set(Object.values(pools).flatMap((p) => [p.vaultA.b58, p.vaultB.b58]))];
  const vaultAccs = await getMultiple(vaultKeys);
  const vaultBal = {};
  vaultKeys.forEach((k, i) => { const a = vaultAccs[i]; vaultBal[k] = a && a.data.length >= 72 ? U64(a.data, 64) : 0; });
  const rows = [];
  for (const e of edges) {
    const p = pools[e.orcaPool.b58]; if (!p) continue;
    // raw price B per A = sqrt^2 / 2^128 (token raw units); adjust by decimals unknown -> use raw price ratio across pools with same mints
    const priceRaw = Number(p.sqrtPrice * p.sqrtPrice) / Math.pow(2, 128);
    const quoteIsA = p.mintA.b58 === e.quoteMint.b58;
    const quoteVault = quoteIsA ? p.vaultA.b58 : p.vaultB.b58;
    rows.push({ edge: e.key, baseMint: e.baseMint.b58, quoteMint: e.quoteMint.b58, pool: p.key, tick: p.tick, ts: p.ts, liquidity: p.liquidity.toString(), priceRaw, quoteReserve: vaultBal[quoteVault], feeBps: Math.round(p.feeRate / 100) || 0, seedBps: e.seedBps, lpAdds: e.lpAdds });
  }
  // include configured second Orca pool (state/arb_pair.json) for same base/quote
  try {
    const extra = JSON.parse(fs.readFileSync(path.join(BASE, 'state', 'arb_pair.json'), 'utf8'));
    if (extra && extra.coldPool && extra.baseMint && extra.quoteMint) {
      const acks = await getMultiple([extra.coldPool]);
      if (acks[0] && acks[0].data.length >= 653) {
        const p = parsePool(acks[0].data); p.key = extra.coldPool; pools[extra.coldPool] = p;
        const vks = [p.vaultA.b58, p.vaultB.b58]; const vacks = await getMultiple(vks);
        vks.forEach((k, i) => { const a = vacks[i]; vaultBal[k] = a && a.data.length >= 72 ? U64(a.data, 64) : 0; });
        const priceRaw = Number(p.sqrtPrice * p.sqrtPrice) / Math.pow(2, 128);
        const quoteIsA = p.mintA.b58 === extra.quoteMint;
        const quoteVault = quoteIsA ? p.vaultA.b58 : p.vaultB.b58;
        rows.push({ edge: 'cold-pool:' + extra.coldPool.slice(0, 8), baseMint: extra.baseMint, quoteMint: extra.quoteMint, pool: p.key, tick: p.tick, ts: p.ts, liquidity: p.liquidity.toString(), priceRaw, quoteReserve: vaultBal[quoteVault], feeBps: Math.round(p.feeRate / 100), source: 'arb_pair.json' });
      }
    }
  } catch (_) {}
  // pair edges by base/quote
  const pairs = [];
  for (let i = 0; i < rows.length; i++) for (let j = i + 1; j < rows.length; j++) {
    if (rows[i].baseMint !== rows[j].baseMint || rows[i].quoteMint !== rows[j].quoteMint) continue;
    const a = rows[i], b = rows[j];
    const cheap = a.priceRaw < b.priceRaw ? a : b, rich = a.priceRaw < b.priceRaw ? b : a;
    const spreadBps = Math.abs(rich.priceRaw / cheap.priceRaw - 1) * 10000;
    const feeBps = (a.feeBps ?? 600) + (b.feeBps ?? 600);
    const netBps = spreadBps - feeBps;
    const profit = Math.min(cheap.quoteReserve, rich.quoteReserve) * Math.max(0, netBps) / 10000 * 0.01;
    pairs.push({ baseMint: a.baseMint, quoteMint: a.quoteMint, buyPool: cheap.pool, sellPool: rich.pool, spreadBps: Math.round(spreadBps), feeBps, netBps: Math.round(netBps), estProfitQuote: Math.round(profit), edgeBuy: cheap.edge, edgeSell: rich.edge });
  }
  pairs.sort((x, y) => y.netBps - x.netBps);
  const armed = process.env.LAUNCH_COMPOSER_ARMED === '1';
  fs.writeFileSync(EDGES_OUT, JSON.stringify({ ts: new Date().toISOString(), rpc: RPC, armed, edges: rows, pairs }, null, 2));
  log(`[arb-crank] realEdges=${rows.length} pools=${Object.keys(pools).length} pairs=${pairs.length} armed=${armed} mode=${armed ? 'ARMED' : 'DRY_RUN'}`);
  for (const r of rows.slice(0, 4)) log(`  edge ${r.edge.slice(0, 8)} base=${r.baseMint.slice(0, 8)} quote=${r.quoteMint.slice(0, 8)} pool=${r.pool.slice(0, 8)} tick=${r.tick} liq=${r.liquidity} quoteReserve=${r.quoteReserve}`);
  for (const p of pairs.slice(0, 3)) log(`  pair ${p.baseMint.slice(0, 8)} spread=${p.spreadBps}bps net=${p.netBps}bps estProfit=${p.estProfitQuote}`);
  if (!pairs.length) { log('  no two-pool same-base edge pair yet (need 2 pools for one base/quote to arb)'); return; }
  if (!armed) return;
  const best = pairs.find((p) => p.netBps > 50);
  if (!best) { log('[arb-crank] ARMED — no net-positive pair above threshold'); return; }
  const lastPath = path.join(BASE, 'state', 'arb_last_exec.json');
  try { const le = JSON.parse(fs.readFileSync(lastPath, 'utf8')); if (Date.now() - Date.parse(le.ts) < 12000) { log('[arb-crank] cooldown'); return; } } catch (_) {}
  log(`[arb-crank] ARMED executing pair base=${best.baseMint.slice(0, 8)} net=${best.netBps}bps — real crank_arb`);
  const { spawnSync } = require('child_process');
  const r = spawnSync(process.execPath, [path.join(BASE, 'mainnet_arb_pair.cjs')], { cwd: BASE, env: { ...process.env, UAT_RPC: process.env.LAUNCH_COMPOSER_EXEC_RPC || 'https://solana-rpc.publicnode.com', UAT_PAYER: process.env.UAT_PAYER || (process.env.HOME || '/Users/stacc') + '/.config/holoio/vault.json', NODE_PATH: '/Users/stacc/.gemini/antigravity/scratch/kash-longtail-stack/ops/pump-sdk-deps/node_modules' }, encoding: 'utf8', timeout: 150000 });
  const lastLine = ((r.stdout || '').trim().split('\n').filter(Boolean).pop() || (r.stderr || '').trim().split('\n').filter(Boolean).pop() || '').slice(0, 260);
  fs.writeFileSync(lastPath, JSON.stringify({ ts: new Date().toISOString(), exit: r.status, out: (r.stdout || '').slice(-900), err: (r.stderr || '').slice(-400) }, null, 2));
  log(`[arb-crank] exec exit=${r.status} ${lastLine}`);
})().catch((e) => { log(`[arb-crank] error ${e.message || e}`); process.exitCode = 1; });
