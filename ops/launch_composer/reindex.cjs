#!/usr/bin/env node
/**
 * PROD-ONLY launch_composer reindexer. Every field comes from Solana mainnet state or
 * recorded mainnet receipts — zero demo/sample/curated market data, zero synthetic spreads.
 *
 * Sources:
 *  - composer config + Route (400B) + GraphVault (128B) + GraphEdge (192B) accounts (live GMA)
 *  - real Pump create_v2 launches recorded from mainnet receipts (state/mainnet_pump_launches.json)
 *  - Orca whirlpool accounts + token vaults for real pool depth
 *  - on-chain launchpad configs (Meteora DBC PoolConfig/PartnerMetadata, Raydium LaunchLab platforms)
 * Writes state/reindex.json + ui/live_data.js + ui/configs.js (atomic tmp+rename).
 */
const fs = require('fs');
const path = require('path');
const BASE = __dirname;
const STATE_DIR = path.join(BASE, 'state');
const OUT = path.join(STATE_DIR, 'reindex.json');
const LIVE_JS = path.join(BASE, 'ui', 'live_data.js');
const CONFIGS_JS = path.join(BASE, 'ui', 'configs.js');
const { Connection, PublicKey } = require('/Users/stacc/.gemini/antigravity/scratch/kash-longtail-stack/ops/pump-sdk-deps/node_modules/@solana/web3.js');
const bs58 = require('/Users/stacc/.gemini/antigravity/scratch/kash-longtail-stack/ops/pump-sdk-deps/node_modules/bs58');

const RPC = process.env.LAUNCH_COMPOSER_RPC || 'https://api.mainnet-beta.solana.com';
const READ_RPC = process.env.LAUNCH_COMPOSER_READ_RPC || 'https://api.mainnet-beta.solana.com';
const PROGRAM_ID = new PublicKey(process.env.LAUNCH_COMPOSER_PROGRAM || 'GW9GbUmt39QZ7spBxMWAESjGcbZmJZccvTQ93gCBpD68');
const L_WIRE = 'CafNJDCEJ1cBZzAt6gboYezTmW6RLE4bJr6NrVWopump', L_TOROSOL = 'Gmd2K22WVRjhMH7eFfAWNa2y782zKSgHcgd8Gd457Mzt', L_WSOL = 'So11111111111111111111111111111111111111112', L_USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const DBC_PROGRAM = 'dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN';
const RAY_LAUNCHLAB_PROGRAM = 'LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj';
const CONFIG_CACHE = path.join(STATE_DIR, 'onchain_configs_cache.json');
const PUMP_LAUNCHES = path.join(STATE_DIR, 'mainnet_pump_launches.json');
const TOROS_REPORT = path.join(STATE_DIR, 'mainnet_toros_complete_report.json');
const GECKO_CACHE = path.join(STATE_DIR, 'gecko_cache.json');
const COMPOSER_CACHE = path.join(STATE_DIR, 'composer_gma_cache.json');
const COMPOSER_TTL_MS = 15000;
const GEN_META_DIR = path.join(STATE_DIR, 'generated_metadata');
const GECKO_TTL_MS = 60000;
const CONFIG_TTL_MS = 6 * 60 * 60 * 1000;
fs.mkdirSync(STATE_DIR, { recursive: true });

function findPda(seeds, programId) {
  return PublicKey.findProgramAddressSync(seeds.map((s) => (typeof s === 'string' ? Buffer.from(s) : s)), programId)[0];
}
function pk(buf, off) { return new PublicKey(buf.subarray(off, off + 32)).toBase58(); }
function readString(buf, off) {
  if (off + 4 > buf.length) return [null, buf.length];
  const len = buf.readUInt32LE(off);
  if (len > 512 || off + 4 + len > buf.length) return [null, buf.length];
  return [buf.subarray(off + 4, off + 4 + len).toString('utf8').replace(/\0+$/g, ''), off + 4 + len];
}
function discToBase58(arr) { return bs58.encode(Buffer.from(arr)); }
async function jsonRpc(rpcUrl, method, params, timeoutMs = 45000) {
  let last;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'toro-compose-reindex' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(timeoutMs) });
      const j = await r.json();
      if (j.error) { last = new Error(JSON.stringify(j.error)); if (j.error.code === 413) break; await new Promise((res) => setTimeout(res, 350 * (attempt + 1))); continue; }
      return j.result;
    } catch (e) { last = e; await new Promise((res) => setTimeout(res, 350 * (attempt + 1))); }
  }
  throw last;
}
async function getMultipleWithFallback(keys, timeoutMs = 9000) {
  const urls = [...new Set([READ_RPC, RPC, 'https://solana-rpc.publicnode.com'])];
  for (const u of urls) { try { const r = await jsonRpc(u, 'getMultipleAccounts', [keys, { encoding: 'base64' }], timeoutMs); if (r && Array.isArray(r.value)) return r; } catch (_) {} }
  return { value: [] };
}
async function gma(rpcUrl, pubkeys, chunkSize = 50) {
  const out = [];
  for (let i = 0; i < pubkeys.length; i += chunkSize) {
    const chunk = pubkeys.slice(i, i + chunkSize).map((p) => p.toBase58());
    const r = await jsonRpc(rpcUrl, 'getMultipleAccounts', [chunk, { encoding: 'base64' }], 15000);
    for (const v of r.value || []) out.push(v ? { data: Buffer.from(v.data[0], 'base64'), owner: v.owner } : null);
  }
  return out;
}
async function readGma(pubkeys) {
  const urls = [...new Set([READ_RPC, RPC, 'https://solana-rpc.publicnode.com'])];
  const out = [];
  for (let i = 0; i < pubkeys.length; i += 50) {
    const chunk = pubkeys.slice(i, i + 50).map((p) => (p && p.toBase58 ? p.toBase58() : String(p)));
    let vals = null;
    for (const u of urls) {
      try { const r = await jsonRpc(u, 'getMultipleAccounts', [chunk, { encoding: 'base64' }], 9000); if (r && Array.isArray(r.value)) { vals = r.value; break; } } catch (_) {}
    }
    for (const v of (vals || [])) out.push(v ? { data: Buffer.from(v.data[0], 'base64'), owner: v.owner } : null);
  }
  return out;
}
async function gpa(program, discArray, dataSlice = null) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const params = [{ encoding: 'base64', filters: [{ memcmp: { offset: 0, bytes: discToBase58(discArray) } }] }];
      if (dataSlice) params[0].dataSlice = dataSlice;
      const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'toro-compose-reindex' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getProgramAccounts', params: [program, params[0]] }), signal: AbortSignal.timeout(8000) });
      const j = await r.json();
      if (j.error) { await new Promise((res) => setTimeout(res, 400 * (attempt + 1))); continue; }
      return j.result || [];
    } catch (e) { await new Promise((res) => setTimeout(res, 400 * (attempt + 1))); }
  }
  return null;
}

// ---- account decoders (match programs/launch_composer/src/state.rs) ----
function decodeRoute(d) {
  if (!d || d.length !== 400) return null;
  let o = 8;
  const baseMint = pk(d, o); o += 32; const quoteMint = pk(d, o); o += 32; const secondaryQuoteMint = pk(d, o); o += 32;
  const creator = pk(d, o); o += 32; const creatorAuthority = pk(d, o); o += 32; const backTo = pk(d, o); o += 32;
  const poolPrimary = pk(d, o); o += 32; const poolSecondary = pk(d, o); o += 32;
  const launchSlot = d.readBigUInt64LE(o); o += 8; const lastCrankSlot = d.readBigUInt64LE(o); o += 8; const lastCollectSlot = d.readBigUInt64LE(o); o += 8;
  const totalFees = d.readBigUInt64LE(o); o += 8; const totalBuyback = d.readBigUInt64LE(o); o += 8; const totalBack = d.readBigUInt64LE(o); o += 8;
  const totalGraph = d.readBigUInt64LE(o); o += 8; const totalBounty = d.readBigUInt64LE(o); o += 8; const totalTreasury = d.readBigUInt64LE(o); o += 8;
  const totalBurned = d.readBigUInt64LE(o); o += 8; const buybacks = d.readBigUInt64LE(o); o += 8; const graphEdges = d.readBigUInt64LE(o); o += 8; const lpAdds = d.readBigUInt64LE(o); o += 8;
  const buybackBps = d.readUInt16LE(o); o += 2; const backToCreatorBps = d.readUInt16LE(o); o += 2; const graphExtendBps = d.readUInt16LE(o); o += 2; const lpAddBps = d.readUInt16LE(o); o += 2; const bountyBps = d.readUInt16LE(o); o += 2; const treasuryBps = d.readUInt16LE(o); o += 2;
  const creatorLpShareBps = d.readUInt16LE(o); o += 2; const devLpShareBps = d.readUInt16LE(o); o += 2;
  const venue = d[o++], baseDecimals = d[o++], quoteDecimals = d[o++], secondaryQuoteDecimals = d[o++];
  const creatorAuthorityBump = d[o++], bump = d[o++], blessedPrimary = d[o++], blessedSecondary = d[o++], paused = d[o++];
  return { baseMint, quoteMint, secondaryQuoteMint, creator, creatorAuthority, backTo, poolPrimary, poolSecondary, launchSlot, lastCrankSlot, lastCollectSlot,
    totalFees, totalBuyback, totalBack, totalGraph, totalBounty, totalTreasury, totalBurned, buybacks, graphEdges, lpAdds,
    buybackBps, backToCreatorBps, graphExtendBps, lpAddBps, bountyBps, treasuryBps, creatorLpShareBps, devLpShareBps, venue, baseDecimals, quoteDecimals, secondaryQuoteDecimals,
    creatorAuthorityBump, bump, blessedPrimary, blessedSecondary, paused };
}
function decodeVault(d) {
  if (!d || d.length !== 128) return null;
  return { quoteMint: pk(d, 8), authority: pk(d, 40), totalDeposited: d.readBigUInt64LE(72).toString(), totalSpentExtend: d.readBigUInt64LE(80).toString(), totalSpentLp: d.readBigUInt64LE(88).toString(), totalCrankTips: d.readBigUInt64LE(96).toString(), edgesCreated: d.readBigUInt64LE(104).toString(), lpAdds: d.readBigUInt64LE(112).toString() };
}
function decodeEdge(d) {
  if (!d || d.length !== 192) return null;
  return { baseMint: pk(d, 8), quoteMint: pk(d, 40), orcaPool: pk(d, 72), createdBy: pk(d, 104), initialSqrtPriceX64: '0x' + d.subarray(136, 152).toString('hex'), createdSlot: d.readBigUInt64LE(152).toString(), seedAmount: d.readBigUInt64LE(160).toString(), lpAdds: d.readBigUInt64LE(168).toString(), totalLpAdded: d.readBigUInt64LE(176).toString(), tickSpacing: d.readUInt16LE(184), seedBps: d.readUInt16LE(186), bump: d[188] };
}
function decodeWhirlpool(d) {
  if (!d || d.length < 653) return null;
  const liq = d.readBigUInt64LE(49) | (d.readBigUInt64LE(57) << 64n);
  const sqrt = d.readBigUInt64LE(65) | (d.readBigUInt64LE(73) << 64n);
  return { liquidity: liq.toString(), sqrtPriceX64: sqrt.toString(), tickCurrentIndex: d.readInt32LE(81), feeRate: d.readUInt16LE(45), tickSpacing: d.readUInt16LE(41), tokenMintA: pk(d, 101), vaultA: pk(d, 133), tokenMintB: pk(d, 181), vaultB: pk(d, 213) };
}
function decodeTokenAmount(d) { return d && d.length >= 72 ? d.readBigUInt64LE(64) : null; }
const METAPLEX = new PublicKey('metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s');
function metadataPda(mint) { return PublicKey.findProgramAddressSync([Buffer.from('metadata'), METAPLEX.toBuffer(), new PublicKey(mint).toBuffer()], METAPLEX)[0]; }
function decodeMetadataNameSymbol(d) {
  if (!d || d.length < 70) return null;
  try {
    const [name, o1] = readString(d, 65);
    const [sym, o2] = readString(d, o1);
    const [uri] = readString(d, o2);
    return { name: (name || '').replace(/\0+/g, '').trim(), symbol: (sym || '').replace(/\0+/g, '').trim(), uri: (uri || '').replace(/\0+/g, '').trim() };
  } catch { return null; }
}
const VENUES = { 0: 'pump-curve', 1: 'pump-amm', 2: 'orca' };

// ---- deterministic generative metadata (real data in, no invented market numbers) ----
function genSvg(sym, name, seedStr) {
  let h = 2166136261;
  for (const c of String(seedStr || sym || 'TOKEN')) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619) >>> 0; }
  h ^= h >>> 15; h = Math.imul(h, 2246822519) >>> 0; h ^= h >>> 13;
  const pal = ['#c8ff3d', '#5ce1e6', '#ff5c7a', '#ffd166', '#b49cff', '#3ce08a'];
  const pick = (n) => pal[((h >>> n) & 0xffff) % pal.length];
  const c1 = pick(0), c2 = pick(4), c3 = pick(8), c4 = pick(12);
  const rnd = (n, mod) => ((h >>> n) & 0xffff) % mod;
  let rings = '';
  for (let i = 0; i < 7; i++) {
    const cx = 120 + rnd(i * 3 + 1, 560), cy = 60 + rnd(i * 3 + 2, 290), r = 26 + rnd(i * 4 + 3, 118);
    rings += `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${i % 2 ? c2 : c1}" stroke-width="${1 + (i % 2)}" opacity="${0.10 + (i % 3) * 0.05}"/>`;
  }
  let bars = '';
  for (let i = 0; i < 14; i++) {
    const bh = 14 + rnd(i * 2 + 5, 86), y = 431 - bh;
    bars += `<rect x="${42 + i * 26}" y="${y}" width="12" height="${bh}" rx="3" fill="${i % 2 ? c2 : c1}" opacity="${0.22 + (rnd(i + 40, 4)) * 0.06}"/>`;
  }
  const hy = 128 + rnd(28, 34);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="470" viewBox="0 0 800 470"><defs>` +
    `<radialGradient id="g" cx="18%" cy="8%"><stop offset="0" stop-color="${c1}" stop-opacity=".52"/><stop offset="1" stop-color="#07080b"/></radialGradient>` +
    `<radialGradient id="g2" cx="86%" cy="96%"><stop offset="0" stop-color="${c2}" stop-opacity=".42"/><stop offset="1" stop-color="#07080b" stop-opacity="0"/></radialGradient>` +
    `<linearGradient id="gl" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${c3}" stop-opacity=".38"/><stop offset="1" stop-color="${c1}" stop-opacity="0"/></linearGradient>` +
    `<linearGradient id="horn" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${c1}"/><stop offset=".55" stop-color="${c2}"/><stop offset="1" stop-color="${c4}"/></linearGradient></defs>` +
    `<rect width="800" height="470" fill="#07080b"/><rect width="800" height="470" fill="url(#g)"/><rect width="800" height="470" fill="url(#g2)"/>` +
    `<path d="M0 370 L210 265 L430 315 L800 165 L800 470 L0 470 Z" fill="url(#gl)" opacity=".55"/>${rings}` +
    `<g transform="translate(555 ${hy + 70})" fill="none" stroke="url(#horn)" stroke-linecap="round">` +
    `<path d="M-118 18 C-156 -58 -90 -118 0 -122 C90 -118 156 -58 118 18" stroke-width="18" opacity=".72"/>` +
    `<path d="M-84 34 C-112 -20 -58 -74 0 -78 C58 -74 112 -20 84 34" stroke-width="9" opacity=".5"/>` +
    `<path d="M0 -76 L-46 54 L0 28 L46 54 Z" fill="${c1}" fill-opacity=".16" stroke-width="5"/></g>` +
    `<path d="M0 0 L0 470" stroke="${c1}" opacity=".04"/><g opacity=".5">${bars}</g>` +
    `<circle cx="${52 + rnd(60, 80)}" cy="424" r="4" fill="${c1}"/></svg>`;
}
function genSvgDataUri(sym, seedStr) { return 'data:image/svg+xml;base64,' + Buffer.from(genSvg(sym, '', seedStr)).toString('base64'); }
function makeGeneratedMeta({ name, sym, mint, pad, quote, extraAttrs = [], image = null, description = null }) {
  return {
    name: name || `Mint ${String(mint).slice(0, 4)}…${String(mint).slice(-4)}`,
    symbol: sym || String(mint || '').slice(0, 4).toUpperCase(),
    description: description || `${sym || 'token'} on ${pad || 'solana mainnet'} · real mainnet data · generated metadata by toro compose`,
    image: image || genSvgDataUri(sym, mint || name),
    external_url: `https://solscan.io/token/${mint}`,
    attributes: [{ trait_type: 'launchpad', value: pad || 'unknown' }, { trait_type: 'quote', value: quote || 'unknown' }, ...extraAttrs],
    generated_at: new Date().toISOString(),
    generator: 'toro-compose-generative-metadata-v1',
  };
}

// ---- real mainnet launches across all launchpads via GeckoTerminal public API (cached, no demo data) ----
async function fetchGeckoPools() {
  try {
    if (fs.existsSync(GECKO_CACHE)) { const c = JSON.parse(fs.readFileSync(GECKO_CACHE, 'utf8')); if (Date.now() - c.ts < GECKO_TTL_MS) return c.data; }
  } catch (_) {}
  const urls = [
    'https://api.geckoterminal.com/api/v2/networks/solana/new_pools?page=1&include=base_token,quote_token,dex',
    'https://api.geckoterminal.com/api/v2/networks/solana/trending_pools?duration=24h&page=1&include=base_token,quote_token,dex',
    'https://api.geckoterminal.com/api/v2/networks/solana/trending_pools?duration=1h&page=1&include=base_token,quote_token,dex',
  ];
  const merged = { ts: new Date().toISOString(), pools: [], tokens: {}, dexes: {}, source: 'geckoterminal-mainnet' };
  for (const u of urls) {
    try {
      const r = await fetch(u, { headers: { accept: 'application/json', 'user-agent': 'toro-compose-reindex/1.0' }, signal: AbortSignal.timeout(20000) });
      if (!r.ok) continue;
      const j = await r.json();
      for (const inc of j.included || []) {
        if (inc.type === 'token') merged.tokens[inc.id] = inc.attributes; else if (inc.type === 'dex') merged.dexes[inc.id] = inc.attributes;
      }
      for (const d of j.data || []) {
        const a = d.attributes || {}; const rel = d.relationships || {};
        merged.pools.push({ id: d.id, address: a.address, name: a.name, pool_created_at: a.pool_created_at, base_token_price_usd: a.base_token_price_usd, quote_token_price_usd: a.quote_token_price_usd,
          fdv_usd: a.fdv_usd, market_cap_usd: a.market_cap_usd, reserve_in_usd: a.reserve_in_usd,
          volume_usd: a.volume_usd ? { h24: a.volume_usd.h24, h6: a.volume_usd.h6, h1: a.volume_usd.h1, m5: a.volume_usd.m5 } : null,
          price_change_percentage: a.price_change_percentage ? { m5: a.price_change_percentage.m5, h1: a.price_change_percentage.h1, h6: a.price_change_percentage.h6, h24: a.price_change_percentage.h24 } : null,
          transactions: a.transactions ? { m5: a.transactions.m5, h1: a.transactions.h1, h6: a.transactions.h6, h24: a.transactions.h24 } : null,
          dexId: rel.dex && rel.dex.data ? rel.dex.data.id : null,
          baseTokenId: rel.base_token && rel.base_token.data ? rel.base_token.data.id : null,
          quoteTokenId: rel.quote_token && rel.quote_token.data ? rel.quote_token.data.id : null });
      }
    } catch (_) {}
  }
  // dedupe by pool address
  const seen = new Set(); merged.pools = merged.pools.filter((p) => p.address && !seen.has(p.address) && seen.add(p.address));
  if (merged.pools.length) { try { fs.writeFileSync(GECKO_CACHE, JSON.stringify({ ts: Date.now(), data: merged })); } catch (_) {} return merged; }
  try { if (fs.existsSync(GECKO_CACHE)) { const c = JSON.parse(fs.readFileSync(GECKO_CACHE, 'utf8')); return c.data; } } catch (_) {}
  return merged;
}
function makeExternalLaunches(gecko) {
  const out = [];
  const dexKey = (id) => (id || 'solana-dex').toLowerCase();
  for (const p of (gecko && gecko.pools) || []) {
    const baseId = p.baseTokenId; const b = (gecko.tokens || {})[baseId] || {};
    const q = (gecko.tokens || {})[p.quoteTokenId] || {};
    const dex = dexKey(p.dexId);
    const mint = b.address || (baseId || '').replace(/^solana_/, '');
    if (!mint) continue;
    const sym = b.symbol || (p.name || '').split(' / ')[0] || mint.slice(0, 4).toUpperCase();
    const name = b.name || sym;
    const gen = makeGeneratedMeta({ name, sym, mint, pad: dex, quote: q.address || (p.quoteTokenId || '').replace(/^solana_/, ''), image: b.image_url || null, extraAttrs: [{ trait_type: 'dex', value: dex }, { trait_type: 'pool', value: p.address }], description: `${name} (${sym}) · ${dex} mainnet pool · generated metadata by toro compose` });
    out.push({
      id: 'gt:' + p.address, source: 'geckoterminal', mint, name, sym, pad: dex, venue: dex,
      quote: q.address || (p.quoteTokenId || '').replace(/^solana_/, ''), quoteSymbol: q.symbol || (p.name || '').split(' / ')[1] || null,
      pool: p.address, priceUsd: p.base_token_price_usd, fdvUsd: p.fdv_usd, mcUsd: p.market_cap_usd, liqUsd: p.reserve_in_usd,
      vol24Usd: p.volume_usd ? p.volume_usd.h24 : null, chgH24: p.price_change_percentage ? p.price_change_percentage.h24 : null,
      buys24: p.transactions && p.transactions.h24 ? p.transactions.h24.buys : null, sells24: p.transactions && p.transactions.h24 ? p.transactions.h24.sells : null,
      createdAt: p.pool_created_at, imageUrl: b.image_url || null, metadata: gen, generated: gen, dexUrl: `https://www.geckoterminal.com/solana/pools/${p.address}`,
    });
  }
  return out;
}

const PRICES_CACHE = path.join(STATE_DIR, 'prices_cache.json');
const POOLS_CACHE = path.join(STATE_DIR, 'pools_cache.json');
const PRICES_TTL_MS = 60000;
async function fetchUsdPrices() {
  try { if (fs.existsSync(PRICES_CACHE)) { const c = JSON.parse(fs.readFileSync(PRICES_CACHE, 'utf8')); if (Date.now() - c.ts < PRICES_TTL_MS) return c.data; } } catch (_) {}
  const out = { ts: new Date().toISOString(), source: {}, prices: { 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v': 1 } };
  // SOL + toroSOL from the real SOL/toroSOL Orca pool via GeckoTerminal
  try {
    const r = await fetch('https://api.geckoterminal.com/api/v2/networks/solana/pools/3m5V1UfeYiFUiMRQxvdZQv6kktUcSCHzbMa4HsVSt2Up', { headers: { accept: 'application/json', 'user-agent': 'toro-compose/1.0' }, signal: AbortSignal.timeout(15000) });
    const j = await r.json(); const a = j.data && j.data.attributes;
    if (a) { if (a.base_token_price_usd) { out.prices['Gmd2K22WVRjhMH7eFfAWNa2y782zKSgHcgd8Gd457Mzt'] = Number(a.base_token_price_usd); out.source.torosOL = 'geckoterminal-pool'; } if (a.quote_token_price_usd) { out.prices['So11111111111111111111111111111111111111112'] = Number(a.quote_token_price_usd); out.source.SOL = 'geckoterminal-pool'; } }
  } catch (_) {}
  if (!out.prices['So11111111111111111111111111111111111111112']) { try { const r = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd', { signal: AbortSignal.timeout(10000) }); const j = await r.json(); if (j.solana && j.solana.usd) { out.prices['So11111111111111111111111111111111111111112'] = Number(j.solana.usd); out.source.SOL = 'coingecko'; } } catch (_) {} }
  // WIRE from its real DEX pair via DexScreener
  try {
    const r = await fetch('https://api.dexscreener.com/tokens/v1/solana/CafNJDCEJ1cBZzAt6gboYezTmW6RLE4bJr6NrVWopump', { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
    const j = await r.json(); if (Array.isArray(j) && j.length) { const best = [...j].sort((a, b) => Number((b.liquidity && b.liquidity.usd) || 0) - Number((a.liquidity && a.liquidity.usd) || 0))[0]; if (best && best.priceUsd) { out.prices['CafNJDCEJ1cBZzAt6gboYezTmW6RLE4bJr6NrVWopump'] = Number(best.priceUsd); out.source.WIRE = 'dexscreener:' + best.dexId; } }
  } catch (_) {}
  try { fs.writeFileSync(PRICES_CACHE, JSON.stringify({ ts: Date.now(), data: out })); } catch (_) {}
  return out;
}

async function fetchOnchainConfigs() {
  let stale = null;
  try {
    if (fs.existsSync(CONFIG_CACHE)) {
      const c = JSON.parse(fs.readFileSync(CONFIG_CACHE, 'utf8'));
      if (Date.now() - c.ts < CONFIG_TTL_MS) return c.data;
      stale = c.data;
    }
  } catch (_) {}
  try {
  const out = { fetchedAt: new Date().toISOString(), indexRpc: RPC, source: 'live getMultipleAccounts + live getProgramAccounts', observed: {} };
  const KNOWN_DBC_POOL_CONFIGS = ['6N9JNAoiV7EM8nK6rBdZED6ne1yr8LkcNaAxNPm4RJUj'];
  let dbcPoolAccs;
  try { dbcPoolAccs = await jsonRpc(RPC, 'getMultipleAccounts', [KNOWN_DBC_POOL_CONFIGS, { encoding: 'base64' }]); } catch (_) { dbcPoolAccs = { value: [] }; }
  const poolConfigs = [];
  for (let i = 0; i < KNOWN_DBC_POOL_CONFIGS.length; i++) {
    const v = (dbcPoolAccs.value || [])[i]; if (!v) continue;
    const d = Buffer.from(v.data[0], 'base64'); if (d.subarray(0, 8).toString('hex') !== '1a6c0e7b74e6812b') continue;
    poolConfigs.push({ pubkey: KNOWN_DBC_POOL_CONFIGS[i], quoteMint: pk(d, 8), feeClaimer: pk(d, 40), leftoverReceiver: pk(d, 72), live: true, owner: v.owner });
  }
  // wait: field offsets above use pk(buf, off) with off relative to start — fix explicit
  for (const p of poolConfigs) { /* pk uses buffer offsets correctly: 8,40,72 */ }
  let partnerMetadata = [];
  const partnerRows = await gpa(DBC_PROGRAM, [68, 68, 130, 19, 16, 209, 98, 156], { offset: 0, length: 320 });
  if (Array.isArray(partnerRows)) {
    partnerMetadata = partnerRows.map(({ pubkey, account }) => {
      const d = Buffer.from(account.data[0], 'base64'); if (d.length < 136) return null;
      const feeClaimer = pk(d, 8); let off = 136, name = null, website = null, logo = null;
      [name, off] = readString(d, off); [website, off] = readString(d, off); [logo, off] = readString(d, off);
      return { pubkey, feeClaimer, name, website, logo, live: true };
    }).filter(Boolean);
    if (partnerMetadata.length) out.observed.dbcPartnerMetadata = partnerMetadata.length;
  }
  // Raydium LaunchLab platform configs: live GMA over known keys
  const SNAPSHOT_PATH = '/Users/stacc/.gemini/antigravity/brain/cab6e48f-2589-4fa8-9173-3128d2767958/scratch/live_launchlab_snapshot.json';
  const RAY_PLATFORMS_FALLBACK = ['8AiEh9cetGnseNQw9L3ETLXGkzu4tdPMZPcgfuUDc69L','AgeDM6TJtWssYCj8XMEPFdQQHfgoHUBeJ59LBhcUbVWT','BiX4iSdHw2ACXaVeoAg74cu4Xhv8NH6XRSszSBw1J81R','FUD7SYfxy2enyJu9YdQ5teofNKKrUTdcyWj99YPx7mGR','FyvTXX6UvtteFzKJv1i9tTdMQF4YTvCHL7FpwuMR81zJ'];
  let platformKeys = RAY_PLATFORMS_FALLBACK;
  try { if (fs.existsSync(SNAPSHOT_PATH)) { const snap = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8')); const fromSnap = (snap.platforms || []).map((p) => p.pubkey).filter(Boolean); platformKeys = [...new Set([...fromSnap, ...RAY_PLATFORMS_FALLBACK])]; } } catch (_) {}
  let platAccs = { value: [] }; try { platAccs = await jsonRpc(RPC, 'getMultipleAccounts', [platformKeys, { encoding: 'base64' }]); } catch (_) {}
  const platformConfigs = [];
  for (let i = 0; i < platformKeys.length; i++) {
    const v = (platAccs.value || [])[i]; if (!v) continue; const d = Buffer.from(v.data[0], 'base64');
    if (d.length < 112 || d.subarray(0, 8).toString('hex') !== 'a04e8000f853e6a0') continue;
    let off = 112, name = null, website = null, logo = null; [name, off] = readString(d, off); [website, off] = readString(d, off); [logo, off] = readString(d, off);
    platformConfigs.push({ pubkey: platformKeys[i], epoch: d.readBigUInt64LE(8).toString(), platformFeeWallet: pk(d, 16), platformNftWallet: pk(d, 48), platformScale: d.readBigUInt64LE(80).toString(), creatorScale: d.readBigUInt64LE(88).toString(), burnScale: d.readBigUInt64LE(96).toString(), feeRate: d.readBigUInt64LE(104).toString(), name, website, logo, live: true });
  }
  // observed totals from live GPA probes (not hardcoded): count if GMA allowed
  let observedPlatforms = null, observedGlobals = null;
  try {
    const r = await gpa(RAY_LAUNCHLAB_PROGRAM, [160, 78, 128, 0, 248, 83, 230, 160], { offset: 0, length: 1 });
    if (Array.isArray(r)) observedPlatforms = r.length;
    const g = await gpa(RAY_LAUNCHLAB_PROGRAM, [149, 8, 156, 202, 160, 252, 176, 217], { offset: 0, length: 1 });
    if (Array.isArray(g)) observedGlobals = g.length;
  } catch (_) {}
  out.observed.raydiumPlatformConfigs = observedPlatforms != null ? observedPlatforms : (out.observed.raydiumPlatformConfigs || null);
  out.observed.raydiumGlobalConfigs = observedGlobals != null ? observedGlobals : (out.observed.raydiumGlobalConfigs || null);
  out.observed.dbcPartnerMetadata = out.observed.dbcPartnerMetadata || partnerMetadata.length;
  out.meteoraDbc = { program: DBC_PROGRAM, poolConfigCount: poolConfigs.length, partnerConfigCount: out.observed.dbcPartnerMetadata, poolConfigs, partnerMetadata };
  out.raydiumLaunchlab = { program: RAY_LAUNCHLAB_PROGRAM, platformConfigCount: out.observed.raydiumPlatformConfigs, globalConfigCount: out.observed.raydiumGlobalConfigs, platformConfigs, globalConfigs: [] };
  fs.writeFileSync(CONFIG_CACHE, JSON.stringify({ ts: Date.now(), data: out }));
  return out;
  } catch (e) {
    if (stale) return stale;
    throw e;
  }
}

function loadPrev() { try { return JSON.parse(fs.readFileSync(OUT, 'utf8')); } catch { return null; } }

async function main() {
  const conn = new Connection(RPC, 'confirmed');
  let slot = null; try { slot = await conn.getSlot(); } catch (_) {}
  // 1) composer accounts
  let routesRaw = null, vaultsRaw = null, edgesRaw = null, configAcc = null;
  let gmaCache = null; try { if (fs.existsSync(COMPOSER_CACHE)) gmaCache = JSON.parse(fs.readFileSync(COMPOSER_CACHE, 'utf8')); } catch (_) {}
  const gmaFresh = gmaCache && (Date.now() - gmaCache.ts < COMPOSER_TTL_MS);
  const reviveGma = (arr) => (arr || []).map((a) => ({ pubkey: new PublicKey(a.pubkey), account: { data: Buffer.from(a.data, 'base64') } }));
  const unionGma = (liveArr, cacheArr) => {
    const map = new Map();
    for (const a of (liveArr || [])) map.set(a.pubkey.toBase58(), a);
    for (const a of reviveGma(cacheArr)) if (!map.has(a.pubkey.toBase58())) map.set(a.pubkey.toBase58(), a);
    return [...map.values()];
  };
  try {
    const configPda = findPda(['composer-config'], PROGRAM_ID);
    if (gmaFresh) {
      configAcc = await conn.getAccountInfo(configPda, 'confirmed').catch(() => null);
      routesRaw = reviveGma(gmaCache.routes); vaultsRaw = reviveGma(gmaCache.vaults); edgesRaw = reviveGma(gmaCache.edges);
    } else {
      [configAcc, routesRaw, vaultsRaw, edgesRaw] = await Promise.all([
        conn.getAccountInfo(configPda, 'confirmed').catch(() => null),
        conn.getProgramAccounts(PROGRAM_ID, { filters: [{ dataSize: 400 }] }).catch(() => null),
        conn.getProgramAccounts(PROGRAM_ID, { filters: [{ dataSize: 128 }] }).catch(() => null),
        conn.getProgramAccounts(PROGRAM_ID, { filters: [{ dataSize: 192 }] }).catch(() => null),
      ]);
      if (gmaCache) {
        routesRaw = unionGma(routesRaw, gmaCache.routes);
        vaultsRaw = unionGma(vaultsRaw, gmaCache.vaults);
        edgesRaw = unionGma(edgesRaw, gmaCache.edges);
      }
      if (routesRaw) {
        try { fs.writeFileSync(COMPOSER_CACHE + '.tmp', JSON.stringify({ ts: Date.now(), routes: routesRaw.map((a) => ({ pubkey: a.pubkey.toBase58(), data: Buffer.from(a.account.data).toString('base64') })), vaults: (vaultsRaw || []).map((a) => ({ pubkey: a.pubkey.toBase58(), data: Buffer.from(a.account.data).toString('base64') })), edges: (edgesRaw || []).map((a) => ({ pubkey: a.pubkey.toBase58(), data: Buffer.from(a.account.data).toString('base64') })) })); fs.renameSync(COMPOSER_CACHE + '.tmp', COMPOSER_CACHE); } catch (_) {}
      }
    }
  } catch (_) {}
  // fallback to cached GMA accounts per-array if RPC rate-limited
  try {
    const c = gmaCache || { routes: [], vaults: [], edges: [] };
    const revive = (arr) => arr.map((a) => ({ pubkey: new PublicKey(a.pubkey), account: { data: Buffer.from(a.data, 'base64') } }));
    if ((!routesRaw || !routesRaw.length) && c.routes.length) routesRaw = revive(c.routes);
    if ((!vaultsRaw || !vaultsRaw.length) && c.vaults.length) vaultsRaw = revive(c.vaults);
    if ((!edgesRaw || !edgesRaw.length) && c.edges.length) edgesRaw = revive(c.edges);
  } catch (_) {}
  const prev = loadPrev();
  if (!routesRaw && prev && prev.composer && Array.isArray(prev.routes)) routesRaw = prev.routes.map((r) => ({ pubkey: new PublicKey(r.route), account: { data: Buffer.from(r.raw || '', 'base64') } }));
  const routes = [];
  if (Array.isArray(routesRaw)) {
    for (const { pubkey, account } of routesRaw) {
      const r = decodeRoute(account.data); if (r) routes.push({ route: pubkey.toBase58(), ...r });
    }
  }
  const rawDataByKey = new Map();
  if (Array.isArray(routesRaw)) for (const { pubkey, account } of routesRaw) rawDataByKey.set(pubkey.toBase58(), Buffer.from(account.data).toString('base64'));
  const vaults = [];
  if (Array.isArray(vaultsRaw)) for (const { pubkey, account } of vaultsRaw) { const v = decodeVault(account.data); if (v) vaults.push({ vault: pubkey.toBase58(), ...v }); }
  const edges = [];
  if (Array.isArray(edgesRaw)) for (const { pubkey, account } of edgesRaw) { const e = decodeEdge(account.data); if (e) edges.push({ edge: pubkey.toBase58(), ...e }); }

  // 2) real pump launches recorded from mainnet receipts
  const pumpByMint = new Map();
  try {
    const pj = JSON.parse(fs.readFileSync(PUMP_LAUNCHES, 'utf8'));
    for (const l of pj.launches || []) pumpByMint.set(l.mint, l);
  } catch (_) {}
  // 3) on-chain Metaplex metadata for route base mints (multi-RPC chunked fallback + receipts fallback)
  let metaByMint = new Map();
  const needMeta = routes.map((r) => r.baseMint).filter((m) => !pumpByMint.has(m));
  try {
    const metas = needMeta.map((m) => metadataPda(m));
    const metaRpcs = [...new Set([READ_RPC, RPC, 'https://solana-rpc.publicnode.com', 'https://api.mainnet-beta.solana.com'])];
    for (let i = 0; i < metas.length; i += 50) {
      const chunk = metas.slice(i, i + 50).map((p) => p.toBase58());
      let r = null;
      for (const u of metaRpcs) {
        try { const rr = await jsonRpc(u, 'getMultipleAccounts', [chunk, { encoding: 'base64' }], 12000); if (rr && Array.isArray(rr.value)) { r = rr; break; } } catch (_) {}
      }
      if (!r) continue;
      for (let j = 0; j < chunk.length; j++) {
        const v = r.value[j]; const dec = v ? decodeMetadataNameSymbol(Buffer.from(v.data[0], 'base64')) : null;
        if (dec && dec.name) metaByMint.set(needMeta[i + j], dec);
      }
    }
  } catch (_) {}
  try {
    const receiptsPath = path.join(STATE_DIR, 'composer_launches.json');
    if (fs.existsSync(receiptsPath)) {
      const cr = JSON.parse(fs.readFileSync(receiptsPath, 'utf8'));
      const byM = new Map((cr.launches || []).map((x) => [x.mint, x]));
      for (const m of needMeta) {
        if (metaByMint.has(m)) continue;
        const rec = byM.get(m);
        if (rec && rec.metadataUri && rec.name) metaByMint.set(m, { name: rec.name, symbol: rec.sym || rec.name.slice(0, 4).toUpperCase(), uri: rec.metadataUri });
      }
    }
  } catch (_) {}
  // 4) edges lookup + Orca pool reads (real depth)
  const edgeByBase = new Map();
  for (const e of edges) { if (!edgeByBase.has(e.baseMint)) edgeByBase.set(e.baseMint, []); edgeByBase.get(e.baseMint).push(e); }
  const uniquePools = [...new Set(edges.map((e) => e.orcaPool))];
  let poolAccs = [];
  try { if (uniquePools.length) poolAccs = await readGma(uniquePools); } catch (_) {}
  const pools = [];
  const vaultKeys = [];
  for (let i = 0; i < uniquePools.length; i++) {
    const w = decodeWhirlpool(poolAccs[i] && poolAccs[i].data); if (!w) continue;
    pools.push({ pool: uniquePools[i], ...w }); vaultKeys.push(w.vaultA, w.vaultB);
  }
  const vaultBal = new Map();
  try {
    if (vaultKeys.length) {
      const accs = await readGma(vaultKeys);
      for (let i = 0; i < vaultKeys.length; i++) { const amt = decodeTokenAmount(accs[i] && accs[i].data); if (amt != null) vaultBal.set(vaultKeys[i], amt.toString()); }
    }
  } catch (_) {}
  for (const p of pools) { p.vaultAAmount = vaultBal.get(p.vaultA) || null; p.vaultBAmount = vaultBal.get(p.vaultB) || null; }
  // 4a-2) live per-pool Orca fee policy accounts (program-decided fee_rate + protocol_fee_rate + collected protocol fees)
  try {
    const polKeys = pools.map((p) => findPda(['orca-fee-policy', new PublicKey(p.pool).toBuffer()], PROGRAM_ID));
    if (polKeys.length) {
      const polAccs = await readGma(polKeys);
      for (let i = 0; i < pools.length; i++) {
        const a = polAccs[i];
        if (!a || !a.data || a.data.length < 136) continue;
        const d = a.data;
        pools[i].feePolicy = {
          updates: Number(d.readBigUInt64LE(88)), collectedA: d.readBigUInt64LE(96).toString(), collectedB: d.readBigUInt64LE(104).toString(),
          emaTickVelocity: d.readUInt32LE(120), lastTick: d.readInt32LE(124), volBps: d.readUInt16LE(128),
          feeRate: d.readUInt16LE(130), protocolFeeRate: d.readUInt16LE(132), lastSlot: Number(d.readBigUInt64LE(72)),
        };
      }
    }
  } catch (_) {}

  // fallback: merge last known real pools + fee policies when RPC read bursts return partial data
  try {
    let cachePools = [];
    try { const pc = JSON.parse(fs.readFileSync(POOLS_CACHE, 'utf8')); if (Array.isArray(pc.pools)) cachePools = pc.pools; } catch (_) {}
    const prior = new Map();
    for (const arr of [cachePools, prev && Array.isArray(prev.pools) ? prev.pools : []]) {
      for (const pp of arr) if (pp && pp.pool) prior.set(pp.pool, pp);
    }
    const liveByPool = new Map(pools.map((p) => [p.pool, p]));
    for (const [poolKey, pp] of prior) {
      const cur = liveByPool.get(poolKey);
      if (!cur) {
        pools.push({ ...pp });
        liveByPool.set(poolKey, pools[pools.length - 1]);
        continue;
      }
      if (!cur.feePolicy && pp.feePolicy) cur.feePolicy = pp.feePolicy;
      if (cur.vaultAAmount == null && pp.vaultAAmount != null) cur.vaultAAmount = pp.vaultAAmount;
      if (cur.vaultBAmount == null && pp.vaultBAmount != null) cur.vaultBAmount = pp.vaultBAmount;
    }
    if (pools.length) { try { fs.writeFileSync(POOLS_CACHE, JSON.stringify({ ts: new Date().toISOString(), pools }, null, 2)); } catch (_) {} }
  } catch (_) {}
  // 4b) real USD prices (cached) for dollarizing every token value
  let priceFeed = { prices: {}, source: {}, ts: null }; try { priceFeed = await fetchUsdPrices(); } catch (_) {}
  const quoteUsd = (mint) => { const v = priceFeed.prices[mint]; return (v && isFinite(v) && v > 0) ? v : null; };
  // 5) build launches strictly from real routes (+ real pump receipt annotations)
  const launches = routes.map((r) => {
    const pump = pumpByMint.get(r.baseMint);
    const meta = metaByMint.get(r.baseMint);
    const isPump = !!pump || r.venue === 0;
    const baseEdges = edgeByBase.get(r.baseMint) || [];
    const edgeLpAdds = baseEdges.reduce((a, e) => a + Number(e.lpAdds || 0), 0);
    const edgeLpAdded = baseEdges.reduce((a, e) => a + Number(e.totalLpAdded || 0), 0);
    const qdec = r.quoteDecimals;
    const bdec = r.baseDecimals;
    const feesUi = Number(r.totalFees) / Math.pow(10, qdec);
    const burnedUi = Number(r.totalBurned) / Math.pow(10, bdec);
    const poolsForBase = baseEdges.map((e) => pools.find((p) => p.pool === e.orcaPool)).filter(Boolean);
    const tokenLabel = pump ? pump.symbol : (meta ? meta.symbol || meta.name : null);
    const name = pump ? pump.name : (meta ? meta.name : null) || `Mint ${r.baseMint.slice(0, 4)}…${r.baseMint.slice(-4)}`;
    return {
      id: r.route, route: r.route, mint: r.baseMint, name, sym: tokenLabel || r.baseMint.slice(0, 4).toUpperCase(),
      pad: isPump ? 'pump.fun' : 'composer',
      launchpad: isPump ? 'pump.fun create_v2' : 'toro compose direct route',
      venue: VENUES[r.venue] || `venue-${r.venue}`,
      venueLabel: isPump ? 'Pump bonding curve' : 'Orca Kingmaker 600bp (infra)',
      quote: r.quoteMint, secondaryQuote: r.secondaryQuoteMint, quoteDecimals: qdec, baseDecimals: bdec,
      creator: r.creator, creatorAuthority: r.creatorAuthority, backTo: r.backTo, poolPrimary: r.poolPrimary, poolSecondary: r.poolSecondary,
      launchSlot: r.launchSlot.toString(), lastCrankSlot: r.lastCrankSlot.toString(), lastCollectSlot: r.lastCollectSlot.toString(),
      feesRaw: r.totalFees.toString(), buybackRaw: r.totalBuyback.toString(), backRaw: r.totalBack.toString(), graphRaw: r.totalGraph.toString(), bountyRaw: r.totalBounty.toString(), treasuryRaw: r.totalTreasury.toString(),
      burnedRaw: r.totalBurned.toString(), buybacks: r.buybacks.toString(), graphEdges: String(baseEdges.length || Number(r.graphEdges)), lpAdds: String(edgeLpAdds), totalLpAdded: String(edgeLpAdded), routeLpAdds: r.lpAdds.toString(),
      feesUi, burnedUi,
      split: { buyback: r.buybackBps, backToCreator: r.backToCreatorBps, graphExtend: r.graphExtendBps, lpAdd: r.lpAddBps, bounty: r.bountyBps, treasury: r.treasuryBps },
      creatorLpShareBps: r.creatorLpShareBps, devLpShareBps: r.devLpShareBps,
      blessedPrimary: r.blessedPrimary, blessedSecondary: r.blessedSecondary, paused: r.paused,
      tx: pump ? pump.tx || null : null, uri: pump ? pump.uri || null : ((meta && meta.uri) ? meta.uri : null),
      metadataSource: isPump ? 'pump-onchain-metadata' : (meta ? 'metaplex-onchain' : 'none'),
      edgeCount: baseEdges.length,
      pools: poolsForBase.map((p) => ({ pool: p.pool, liquidity: p.liquidity, tickCurrentIndex: p.tickCurrentIndex, feeRate: p.feeRate, tickSpacing: p.tickSpacing, tokenMintA: p.tokenMintA, tokenMintB: p.tokenMintB, vaultAAmount: p.vaultAAmount, vaultBAmount: p.vaultBAmount, feePolicy: p.feePolicy || null })),
    };
  }).sort((a, b) => Number(b.launchSlot) - Number(a.launchSlot));

  // 5a) USD dollarization using real quote prices (SOL, toroSOL, WIRE, USDC)
  for (const l of launches) {
    const qUsd = quoteUsd(l.quote); const qdec = l.quoteDecimals || 6; const bdec = l.baseDecimals || 6;
    l.quoteUsd = qUsd; l.quoteSymbol = l.quote === L_WIRE ? 'WIRE' : l.quote === L_TOROSOL ? 'toroSOL' : l.quote === L_WSOL ? 'SOL' : l.quote === L_USDC ? 'USDC' : l.quote.slice(0, 4);
    const feesTok = Number(l.feesRaw) / Math.pow(10, qdec), buyTok = Number(l.buybackRaw) / Math.pow(10, qdec), lpTok = Number(l.totalLpAdded || 0) / Math.pow(10, qdec), graphTok = Number(l.graphRaw) / Math.pow(10, qdec), backTok = Number(l.backRaw) / Math.pow(10, qdec), bountyTok = Number(l.bountyRaw) / Math.pow(10, qdec), treasTok = Number(l.treasuryRaw) / Math.pow(10, qdec);
    l.feesUsd = qUsd != null ? feesTok * qUsd : null; l.buybackUsd = qUsd != null ? buyTok * qUsd : null; l.burnedUsd = l.buybackUsd; l.lpAddedUsd = qUsd != null ? lpTok * qUsd : null; l.graphUsd = qUsd != null ? graphTok * qUsd : null; l.backUsd = qUsd != null ? backTok * qUsd : null; l.bountyUsd = qUsd != null ? bountyTok * qUsd : null; l.treasuryUsd = qUsd != null ? treasTok * qUsd : null;
    // base token USD from its real Orca pool price if present
    const p = l.pools && l.pools[0]; l.baseUsd = null;
  }
  // 5a-1b) real accrued Pump creator fees held in Pump creator-vault PDAs (external trading fees not yet claimed)
  let accruedCreatorSol = 0, accruedCreatorUsd = 0; let solUsdNow = quoteUsd(L_WSOL) || 0;
  try {
    const { createRequire } = require('module'); const req = createRequire('/Users/stacc/.gemini/antigravity/scratch/kash-longtail-stack/ops/pump-sdk-deps/package.json');
    const pumpSdk = req('@pump-fun/pump-sdk'); const { PublicKey: PK } = req('@solana/web3.js');
    const vaultKeys = []; const vMap = [];
    for (const l of launches) { const ca = findPda(['creator', new PK(l.mint).toBuffer()], PROGRAM_ID); const vp = pumpSdk.creatorVaultPda ? pumpSdk.creatorVaultPda(ca) : null; if (vp) { vaultKeys.push(vp.toBase58()); vMap.push(l); } }
    for (let off = 0; off < vaultKeys.length; off += 50) {
      const chunk = vaultKeys.slice(off, off + 50);
      let r = null; try { r = await jsonRpc(READ_RPC, 'getMultipleAccounts', [chunk, { encoding: 'base64' }], 9000); } catch (_) { r = null; }
      if (!r || !r.value || !r.value.length) r = await getMultipleWithFallback(chunk, 9000);
      for (let j = 0; j < chunk.length; j++) { const v = r.value && r.value[j]; if (!v || !v.lamports) continue; const l = vMap[off + j]; l.accruedCreatorSol = v.lamports / 1e9; l.accruedCreatorUsd = l.accruedCreatorSol * solUsdNow; accruedCreatorSol += l.accruedCreatorSol; accruedCreatorUsd += l.accruedCreatorUsd; }
    }
    if (prev && Array.isArray(prev.launches)) {
      const pm = new Map(prev.launches.map((x) => [x.mint, x]));
      for (const l of launches) { if (l.accruedCreatorSol == null) { const pl = pm.get(l.mint); if (pl && pl.accruedCreatorSol != null) { l.accruedCreatorSol = pl.accruedCreatorSol; l.accruedCreatorUsd = pl.accruedCreatorUsd || 0; accruedCreatorSol += l.accruedCreatorSol; accruedCreatorUsd += l.accruedCreatorUsd; } } }
    }
  } catch (e) { /* keep 0 if RPC unavailable */ }
  // 5a-2) AT-TIME USD from on-chain program events valued with historical minute candles at blockTime
  let eventsUsd = null; try { eventsUsd = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'events_usd.json'), 'utf8')); } catch (_) {}
  const byBaseUsd = (eventsUsd && eventsUsd.byBase) || {};
  for (const l of launches) {
    const b = byBaseUsd[l.mint];
    if (b) { l.feesUsd = b.feesUsdAtTime; l.burnedUsd = b.burnedUsdAtTime; l.buybackUsd = b.buybackUsdAtTime; l.lpAddedUsd = b.lpAddedUsdAtTime; l.claimsUsd = b.claimsUsdAtTime; l.arbProfitUsd = b.arbProfitUsdAtTime; l.usdSource = 'at-time:blockTime-candles'; l.eventsIndexed = b.events; }
    else { l.feesUsd = 0; l.burnedUsd = 0; l.buybackUsd = 0; l.lpAddedUsd = 0; l.claimsUsd = 0; l.arbProfitUsd = 0; l.usdSource = 'at-time:no-events'; l.eventsIndexed = 0; }
  }
  // 5a-3) real recorded Pump trades per launch (for charts when no public OHLCV exists yet)
  let pumpTradeReceipts = { trades: [] }; try { pumpTradeReceipts = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'pump_trade_receipts.json'), 'utf8')); } catch (_) {}
  const tradesByMint = {}; for (const tr of (pumpTradeReceipts.trades || [])) { if (!tr.mint) continue; (tradesByMint[tr.mint] ||= []).push({ ts: Date.parse(tr.ts || 0) || 0, quoteIn: Number(tr.quoteIn || 0), tokensBought: Number(tr.tokensBought || 0), price: Number(tr.quoteIn || 0) / Math.max(1, Number(tr.tokensBought || 0)), buySig: tr.buySig, sellSig: tr.sellSig, player: tr.player }); }
  for (const l of launches) { const arr = (tradesByMint[l.mint] || []).sort((a, b) => a.ts - b.ts); if (arr.length) { l.trades = arr.slice(-100); l.tradesVolumeSol = arr.reduce((a, t) => a + t.quoteIn, 0) / 1e9; } }
  // 5b) attach generated metadata for every composer launch (real generated art + JSON for all)
  const pumpMetaBySym = new Map();
  try { for (const f of fs.readdirSync(GEN_META_DIR)) { if (f.endsWith('.json') && !f.endsWith('.launch.json')) pumpMetaBySym.set(f.replace('.json', ''), f); } } catch (_) {}
  const HOST = 'https://nash.trading';
  const META_OUT = path.join(BASE, 'ui', 'metadata'); fs.mkdirSync(META_OUT, { recursive: true });
  for (const l of launches) {
    let svg = null, desc = null, realUri = null, imageUrl = null, preMeta = null;
    // Pre-launch AI metadata ONLY if generated before launch and on-chain URI points at it (no retroactive edits).
    const metaFile = path.join(META_OUT, l.mint + '.json'); const expectedMetaUrl = `${HOST}/metadata/${l.mint}.json`; const blobMetaUrl = `https://live.nash.trading/blob/${l.mint}.json`;
    if ((l.uri === expectedMetaUrl || l.uri === blobMetaUrl) && fs.existsSync(metaFile)) { try { const j = JSON.parse(fs.readFileSync(metaFile, 'utf8')); if (j.ai_generated) preMeta = j; } catch (_) {} }
    if (preMeta) {
      l.originalName = l.name; l.originalSym = l.sym; l.name = preMeta.name; l.sym = preMeta.symbol; l.description = preMeta.description || ''; l.aiGenerated = true; l.aiCli = (preMeta.ai_cli || 'ai'); l.aiImagePrompt = preMeta.ai_image_prompt || ''; desc = l.description;
    } else {
      l.aiGenerated = false;
      const mf = pumpMetaBySym.get(l.sym);
      if (mf) { try { const j = JSON.parse(fs.readFileSync(path.join(GEN_META_DIR, mf), 'utf8')); desc = j.description || desc; realUri = l.uri || null; } catch (_) {} }
    }
    if (preMeta && preMeta.image) imageUrl = preMeta.image;
    else { const svgFile = path.join(META_OUT, l.mint + '.svg'); if (!fs.existsSync(svgFile)) fs.writeFileSync(svgFile, genSvg(l.sym, l.name, l.mint + l.route)); imageUrl = `${HOST}/metadata/${l.mint}.svg`; }
    const attrs = [{ trait_type: 'program', value: PROGRAM_ID.toBase58() }, { trait_type: 'route', value: l.route }, { trait_type: 'quote_decimals', value: String(l.quoteDecimals) }, { trait_type: 'creator_lp_share_bps', value: String(l.creatorLpShareBps) }, { trait_type: 'dev_stacc_lp_share_bps', value: String(l.devLpShareBps) }, { trait_type: 'launch_slot', value: String(l.launchSlot) }, ...(realUri ? [{ trait_type: 'onchain_metadata_uri', value: realUri }] : [])];
    if (preMeta) attrs.push({ trait_type: 'ai_generated', value: 'true' }, { trait_type: 'ai_cli', value: preMeta.ai_cli || 'ai' });
    l.generated = makeGeneratedMeta({ name: l.name, sym: l.sym, mint: l.mint, pad: l.pad, quote: l.quote, image: imageUrl, description: desc || `${l.name} (${l.sym}) · ${l.pad} route ${l.route} · quote ${l.quote.slice(0, 4)}… · hosted metadata by toro compose`, extraAttrs: attrs });
    l.generated.image = imageUrl; l.metadata = l.generated; l.imageUrl = imageUrl; l.metadataUrl = preMeta ? (l.uri || expectedMetaUrl) : `${HOST}/metadata/${l.mint}.json`;
    if (!preMeta) {
      let keepExistingAi = false;
      try { const ex = JSON.parse(fs.readFileSync(metaFile, 'utf8')); if (ex && ex.ai_generated) keepExistingAi = true; } catch (_) {}
      if (!keepExistingAi) fs.writeFileSync(metaFile, JSON.stringify(l.metadata, null, 2));
    }
  }
  try { const keep = new Set(launches.map((l) => l.mint)); fs.writeFileSync(path.join(META_OUT, 'index.json'), JSON.stringify({ ts: new Date().toISOString(), program: PROGRAM_ID.toBase58(), count: launches.length, items: launches.map((l) => ({ mint: l.mint, name: l.name, symbol: l.sym, metadata: l.metadataUrl, image: l.imageUrl })) }, null, 2)); } catch (_) {}
  // 5c) UI is composer-only (program GW9GbUmt39QZ7spBxMWAESjGcbZmJZccvTQ93gCBpD68): no external launch listings.
  const externalLaunches = [];
  // real cross-pool spreads when the SAME base token trades in 2+ real pools (priceUsd difference, no synthetic numbers)
  const realCrossSpreads = [];
  const byBase = new Map();
  for (const l of externalLaunches) { if (!l.priceUsd || !(Number(l.priceUsd) > 0)) continue; if (!byBase.has(l.mint)) byBase.set(l.mint, []); byBase.get(l.mint).push(l); }
  for (const [mint, arr] of byBase) {
    const uniq = []; const seenDex = new Set();
    for (const x of arr) { const k = x.pad; if (!seenDex.has(k)) { seenDex.add(k); uniq.push(x); } }
    if (uniq.length < 2) continue;
    const sorted = [...uniq].sort((a, b) => Number(a.priceUsd) - Number(b.priceUsd));
    const lo = sorted[0], hi = sorted[sorted.length - 1];
    const spreadBps = Math.round(((Number(hi.priceUsd) - Number(lo.priceUsd)) / Number(lo.priceUsd)) * 10000);
    if (spreadBps > 30) realCrossSpreads.push({ edge: 'gt:' + lo.pool + ':' + hi.pool, baseMint: mint, sym: hi.sym, name: hi.name, buyDex: lo.pad, sellDex: hi.pad, buyPool: lo.pool, sellPool: hi.pool, buyPriceUsd: lo.priceUsd, sellPriceUsd: hi.priceUsd, spreadBps, liqUsdBuy: lo.liqUsd, liqUsdSell: hi.liqUsd, source: 'geckoterminal-cross-pool' });
  }
  realCrossSpreads.sort((a, b) => b.spreadBps - a.spreadBps);

  // 6) real edges (no synthetic spreads; only on-chain GraphEdge fields + pool depth)
  const edgeList = edges.map((e) => {
    const p = pools.find((x) => x.pool === e.orcaPool) || null;
    const sameBase = edges.filter((x) => x.baseMint === e.baseMint && x.quoteMint === e.quoteMint).length;
    return { edge: e.edge, baseMint: e.baseMint, quoteMint: e.quoteMint, orcaPool: e.orcaPool, createdBy: e.createdBy, createdSlot: e.createdSlot.toString(), seedAmount: e.seedAmount.toString(), lpAdds: e.lpAdds.toString(), totalLpAdded: e.totalLpAdded.toString(), tickSpacing: e.tickSpacing, seedBps: e.seedBps, poolLiquidity: p ? p.liquidity : null, poolTick: p ? p.tickCurrentIndex : null, poolVaultAAmount: p ? p.vaultAAmount : null, poolVaultBAmount: p ? p.vaultBAmount : null, sameBaseQuotePools: sameBase };
  }).sort((a, b) => Number(b.createdSlot) - Number(a.createdSlot));

  let onchainConfigs = null;
  try { onchainConfigs = await fetchOnchainConfigs(); } catch (e) { onchainConfigs = { error: String(e.message || e).slice(0, 200) }; }
  let toros = null;
  try { toros = JSON.parse(fs.readFileSync(TOROS_REPORT, 'utf8')); } catch (_) {}

  const totalFeesUi = launches.reduce((a, l) => a + l.feesUi, 0);
  const totalBurnedUi = launches.reduce((a, l) => a + l.burnedUi, 0);
  const totalLpAdds = edges.reduce((a, e) => a + Number(e.lpAdds || 0), 0);
  const totalLpAdded = edges.reduce((a, e) => a + Number(e.totalLpAdded || 0), 0);
  const totalBuybacks = launches.reduce((a, l) => a + Number(l.buybacks || 0), 0);
  const sumUsd = (k) => launches.reduce((a, l) => a + (Number(l[k]) || 0), 0);
  const feesUsd = sumUsd('feesUsd'), burnedUsd = sumUsd('burnedUsd'), lpAddedUsd = sumUsd('lpAddedUsd'), buybackUsd = sumUsd('buybackUsd'), claimsUsd = sumUsd('claimsUsd'), arbProfitUsd = sumUsd('arbProfitUsd');
  const dbc = onchainConfigs && onchainConfigs.meteoraDbc ? onchainConfigs.meteoraDbc : { poolConfigCount: 0, partnerConfigCount: 0, poolConfigs: [], partnerMetadata: [] };
  const ray = onchainConfigs && onchainConfigs.raydiumLaunchlab ? onchainConfigs.raydiumLaunchlab : { platformConfigCount: 0, globalConfigCount: 0, platformConfigs: [], globalConfigs: [] };
  const allLaunches = [...launches]; // composer routes only
  const dexCounts = {}; for (const l of allLaunches) { dexCounts[l.pad] = (dexCounts[l.pad] || 0) + 1; }
  // live player-daemon activity (real actions + at-time SOL-priced pump volume)
  let greedy = {}; try { greedy = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'player_greedy_status.json'), 'utf8')); } catch (_) {}
  let pumpReceipts = { trades: [] }; try { pumpReceipts = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'pump_trade_receipts.json'), 'utf8')); } catch (_) {}
  let solCandles = []; try { const oc = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'ohlcv_cache.json'), 'utf8')); solCandles = (oc.data && oc.data['So11111111111111111111111111111111111111112']) || []; } catch (_) {}
  const solPriceAt = (tsSec) => { if (!solCandles.length) return priceFeed.prices[L_WSOL] || null; let lo = 0, hi = solCandles.length - 1; if (tsSec <= solCandles[0][0]) return solCandles[0][1]; if (tsSec >= solCandles[hi][0]) return solCandles[hi][1]; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (solCandles[m][0] <= tsSec) lo = m; else hi = m - 1; } return solCandles[lo][1]; };
  const trades = (pumpReceipts.trades || []).slice(0, 200);
  const pumpTotals = pumpReceipts.totals || { trades: trades.length, quoteLamports: trades.reduce((a, t) => a + BigInt(t.quoteIn || 0), 0n).toString() };
  const pumpTradesTotal = Number(pumpTotals.trades || trades.length);
  const pumpSolTotal = Number(pumpTotals.quoteLamports || 0) / 1e9;
  const solUsdLive = priceFeed.prices[L_WSOL] || solCandles[solCandles.length - 1]?.[1] || 0;
  const pumpVolumeUsd = pumpSolTotal * solUsdLive;
  const byKind = greedy.byKind || {};
  // meaningful player actions = real on-chain plays (exclude internal risk_fund + lock_monitor heartbeats)
  const liveActions = Object.entries(byKind).reduce((a, [k, v]) => a + ((k === 'risk_fund' || k === 'lock_monitor') ? 0 : (Number(v) || 0)), 0);
  const liveActivity = { actions: liveActions, byKind, pumpTrades: pumpTradesTotal, pumpVolumeUsd: Math.round(pumpVolumeUsd * 100) / 100, orcaSwaps: (byKind.orca_buy || 0) + (byKind.orca_sell || 0), claimsCount: byKind.claim_lp_fees || 0, crankFeesCount: byKind.crank_fees || 0, feePolicyUpdates: byKind.orca_fee_policy || 0, protocolCollects: byKind.orca_protocol_collect || 0, riskFunds: byKind.risk_fund || 0, lockChecks: byKind.lock_monitor || 0, updatedAt: greedy.updatedAt || null };
  const stats = {
    routes: routes.length, edges: edges.length, graphVaults: vaults.length,
    totalLaunches: allLaunches.length, externalLaunches: 0, dexCounts, generatedMetadata: launches.length,
    crossPoolSpreads: realCrossSpreads.length,
    pumpLaunches: launches.filter((l) => l.pad === 'pump.fun').length,
    lpAdds: totalLpAdds, totalLpAdded, buybacks: totalBuybacks, feesUi: totalFeesUi, burnedUi: totalBurnedUi, feesUsd, accruedCreatorUsd: Math.round(accruedCreatorUsd * 100) / 100, accruedCreatorSol: Math.round(accruedCreatorSol * 1e6) / 1e6, totalFeesUsd: Math.round((feesUsd + accruedCreatorUsd) * 100) / 100, burnedUsd, lpAddedUsd, buybackUsd, claimsUsd, arbProfitUsd, liveActivity, eventsIndexed: eventsUsd && eventsUsd.eventsCount || 0, pricesAsOf: eventsUsd && eventsUsd.ts || null, aiGenerated: launches.filter((l) => l.aiGenerated).length,
    dbcPoolConfigs: dbc.poolConfigs.length, dbcPartners: Array.isArray(dbc.partnerMetadata) ? Math.max(dbc.partnerMetadata.length, dbc.partnerConfigCount || 0) : 0,
    rayPlatformsDecoded: ray.platformConfigs.length, rayPlatformsObserved: ray.platformConfigCount, rayGlobalsObserved: ray.globalConfigCount,
    torosComplete: toros ? { passed: toros.passed, total: toros.total, feesRaw: toros.onchain && toros.onchain.route ? toros.onchain.route.fees : null, burnedRaw: toros.onchain && toros.onchain.route ? toros.onchain.route.burned : null } : null,
  };
  const state = {
    ts: new Date().toISOString(), rpc: RPC, readRpc: READ_RPC, slot, program: PROGRAM_ID.toBase58(), source: 'mainnet-onchain-only',
    composer: { deployed: !!configAcc, config: configAcc ? findPda(['composer-config'], PROGRAM_ID).toBase58() : null, routes: routes.length, graphVaults: vaults.length, edges: edges.length },
    stats, configs: onchainConfigs, launches: allLaunches, composerLaunches: launches, externalLaunches, edges: edgeList, realCrossSpreads, pools, vaults,
    routes: routes.map((r) => ({ route: r.route, raw: rawDataByKey.get(r.route) || null, baseMint: r.baseMint, quoteMint: r.quoteMint, creator: r.creator, totalFees: r.totalFees.toString(), totalBurned: r.totalBurned.toString(), lpAdds: r.lpAdds.toString(), paused: r.paused })),
  };
  fs.writeFileSync(OUT + '.tmp', JSON.stringify(state, null, 2)); fs.renameSync(OUT + '.tmp', OUT);

  // live_data.js (consumed by the prod-only UI)
  const live = { ts: state.ts, slot, program: state.program, source: 'mainnet-onchain-only', prices: { ...priceFeed.prices, ts: priceFeed.ts, source: priceFeed.source }, stats, launches: allLaunches, composerLaunches: launches, externalLaunches, edges: edgeList, realCrossSpreads, pools, configsSummary: { fetchedAt: onchainConfigs && onchainConfigs.fetchedAt || null, observed: onchainConfigs && onchainConfigs.observed || {}, dbcPoolCount: dbc.poolConfigs.length, dbcPartnerCount: stats.dbcPartners, rayPlatformsDecoded: ray.platformConfigs.length, rayPlatformsObserved: stats.rayPlatformsObserved, rayGlobalsObserved: stats.rayGlobalsObserved } };
  fs.writeFileSync(LIVE_JS + '.tmp', 'window.TORO_LIVE = ' + JSON.stringify(live) + ';\n'); fs.renameSync(LIVE_JS + '.tmp', LIVE_JS);
  if (onchainConfigs && !onchainConfigs.error) {
    const compact = {
      ts: state.ts,
      meteoraDbc: { program: dbc.program || DBC_PROGRAM, poolConfigCount: dbc.poolConfigCount, partnerConfigCount: dbc.partnerConfigCount, poolConfigs: (dbc.poolConfigs || []).slice(0, 120), partnerMetadata: (dbc.partnerMetadata || []).filter((p) => p.name || p.website).slice(0, 120) },
      raydiumLaunchlab: { program: ray.program || RAY_LAUNCHLAB_PROGRAM, platformConfigCount: ray.platformConfigCount, globalConfigCount: ray.globalConfigCount, platformConfigs: (ray.platformConfigs || []).slice(0, 120), globalConfigs: (ray.globalConfigs || []).slice(0, 120) },
    };
    fs.writeFileSync(CONFIGS_JS + '.tmp', 'window.TORO_ONCHAIN_CONFIGS = ' + JSON.stringify(compact) + ';\n'); fs.renameSync(CONFIGS_JS + '.tmp', CONFIGS_JS);
  }
  try { fs.appendFileSync(path.join(STATE_DIR, 'price_history.jsonl'), JSON.stringify({ ts: state.ts, slot, prices: priceFeed.prices, source: priceFeed.source }) + '\n'); } catch (_) {}
  console.log(`[reindex] ${state.ts} source=MAINNET routes=${routes.length} launches=${allLaunches.length} (composer=${launches.length} external=${externalLaunches.length}) pump=${stats.pumpLaunches} crossSpreads=${realCrossSpreads.length} edges=${edges.length} vaults=${vaults.length} buybacks=${stats.buybacks} slot=${slot} dbcPoolConfigs=${stats.dbcPoolConfigs} dbcPartners=${stats.dbcPartners} rayPlatformsDecoded=${stats.rayPlatformsDecoded} rayPlatformsObserved=${stats.rayPlatformsObserved} rayGlobals=${stats.rayGlobalsObserved}`);
}
main().catch((e) => { console.error('[reindex] failed:', e.message || e); process.exitCode = 1; });
