#!/usr/bin/env node
/** At-the-time USD event indexer for launch_composer (GW9GbUmt…pD68).
 *  Fetches program tx history, decodes on-chain events, and values every token amount in USD
 *  using real historical minute candles at each event's blockTime:
 *   - WIRE (HoloWire) pool B6Jajj4s… via GeckoTerminal OHLCV
 *   - SOL/USDC pool Czfq3xZZ… via GeckoTerminal OHLCV
 *   - toroSOL/SOL pool 3m5V1Ufe… via GeckoTerminal OHLCV
 *   - USDC = $1
 *  Writes state/events_usd.json + state/ohlcv_cache.json + state/events_cache.json. */
const fs = require('fs'), path = require('path');
const BASE = __dirname, STATE = path.join(BASE, 'state');
const PROGRAM = 'GW9GbUmt39QZ7spBxMWAESjGcbZmJZccvTQ93gCBpD68';
const RPC = process.env.LAUNCH_COMPOSER_RPC || 'https://solana-rpc.publicnode.com';
const SIG_RPC = process.env.LAUNCH_COMPOSER_SIG_RPC || 'https://api.mainnet-beta.solana.com';
const OHLCV_CACHE = path.join(STATE, 'ohlcv_cache.json'), EVENTS_CACHE = path.join(STATE, 'events_cache.json');
const OUT = path.join(STATE, 'events_usd.json');
const MINT_WIRE = 'CafNJDCEJ1cBZzAt6gboYezTmW6RLE4bJr6NrVWopump', MINT_SOL = 'So11111111111111111111111111111111111111112', MINT_TORO = 'Gmd2K22WVRjhMH7eFfAWNa2y782zKSgHcgd8Gd457Mzt', MINT_USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const PRICE_POOLS = { [MINT_WIRE]: 'B6Jajj4syqdCFUNLfWL5YGknzWxBn8AqA1wHRnwXHiz8', [MINT_SOL]: 'Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE', [MINT_TORO]: '3m5V1UfeYiFUiMRQxvdZQv6kktUcSCHzbMa4HsVSt2Up' };
const QUOTE_DEC = { [MINT_WIRE]: 6, [MINT_SOL]: 9, [MINT_TORO]: 9, [MINT_USDC]: 6 };
const EV_DISC = { '3231ed734d941744cbc3541599abaefa74d81171d37b1d7d23a1f7452a59db00': null };
const DISC = {
  FeesDistributed: 'd118aec8ec5a9a37', GraphEdgeExtended: 'b2c9f87e347e24a8', LpDepthAdded: '105a54ff6b8930de',
  LpSplitAdded: '5b6537de7072e0ba', LpFeesClaimed: '6a4cf012e95ba3d7', ArbExecuted: '1463c36e216bc87b',
};
const DISCBYHEX = Object.fromEntries(Object.entries(DISC).map(([k, v]) => [v, k]));
function loadJson(p, d) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return d; } }
function u64(b, o) { return Number(b.readBigUInt64LE(o)); }
function pk(b, o) { return b.subarray(o, o + 32).toString('hex'); }
async function rpc(url, method, params, timeout = 30000) {
  for (let i = 0; i < 4; i++) {
    try { const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'toro-events-index' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(timeout) }); const j = await r.json(); if (j.error) throw new Error(JSON.stringify(j.error)); return j.result; } catch (e) { if (i === 3) throw e; await new Promise((r) => setTimeout(r, 700 * (i + 1))); }
  }
}
async function fetchCandles() {
  const cache = loadJson(OHLCV_CACHE, { ts: 0, data: {} });
  if (Date.now() - cache.ts < 120000 && Object.keys(cache.data || {}).length) return cache.data;
  const data = {};
  for (const [mint, pool] of Object.entries(PRICE_POOLS)) {
    try {
      const r = await fetch(`https://api.geckoterminal.com/api/v2/networks/solana/pools/${pool}/ohlcv/minute?aggregate=1&limit=1000`, { headers: { accept: 'application/json', 'user-agent': 'toro-events-index/1.0' }, signal: AbortSignal.timeout(20000) });
      const j = await r.json(); const list = (j.data && j.data.attributes && j.data.attributes.ohlcv_list) || [];
      data[mint] = list.map((x) => [Number(x[0]), Number(x[4])]).sort((a, b) => a[0] - b[0]);
    } catch (_) { data[mint] = (cache.data && cache.data[mint]) || []; }
  }
  fs.writeFileSync(OHLCV_CACHE, JSON.stringify({ ts: Date.now(), data }));
  return data;
}
function priceAt(candles, mint, tsSec) {
  if (mint === MINT_USDC) return 1;
  const arr = candles[mint]; if (!arr || !arr.length) return null;
  if (tsSec <= arr[0][0]) return arr[0][1];
  if (tsSec >= arr[arr.length - 1][0]) return arr[arr.length - 1][1];
  let lo = 0, hi = arr.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (arr[mid][0] <= tsSec) lo = mid; else hi = mid - 1; }
  return arr[lo][1];
}
function decodeEvent(b64) {
  let b; try { b = Buffer.from(b64, 'base64'); } catch (_) { return null; }
  if (b.length < 8) return null;
  const kind = DISCBYHEX[b.subarray(0, 8).toString('hex')]; if (!kind) return null;
  try {
    if (kind === 'FeesDistributed') return { kind, baseMintHex: pk(b, 8), total: u64(b, 40), buyback: u64(b, 48), back: u64(b, 56), graphExtend: u64(b, 64), lpAdd: u64(b, 72), bounty: u64(b, 80), treasury: u64(b, 88), burned: u64(b, 96), slot: u64(b, 136) };
    if (kind === 'LpSplitAdded') return { kind, baseMintHex: pk(b, 8), quoteMintHex: pk(b, 40), poolHex: pk(b, 72), graphShare: u64(b, 104), creatorShare: u64(b, 112), devShare: u64(b, 120), crankerTip: u64(b, 176), slot: u64(b, 192) };
    if (kind === 'LpDepthAdded') return { kind, baseMintHex: pk(b, 8), quoteMintHex: pk(b, 40), poolHex: pk(b, 72), quoteAmount: u64(b, 120), crankerTip: u64(b, 128), slot: u64(b, 144) };
    if (kind === 'GraphEdgeExtended') return { kind, baseMintHex: pk(b, 8), quoteMintHex: pk(b, 40), poolHex: pk(b, 72), tickSpacing: b.readUInt16LE(104), seedAmount: u64(b, 106), crankerTip: u64(b, 114), slot: u64(b, 130) };
    if (kind === 'LpFeesClaimed') return { kind, baseMintHex: pk(b, 8), quoteMintHex: pk(b, 40), claimKind: b[72], poolHex: pk(b, 73), feeA: u64(b, 169), feeB: u64(b, 177) };
    if (kind === 'ArbExecuted') return { kind, baseMintHex: pk(b, 8), quoteMintHex: pk(b, 40), profit: u64(b, 72), feeToGraph: u64(b, 80), slot: u64(b, 120) };
  } catch (_) { return null; }
  return null;
}
const bs58 = require('/Users/stacc/.gemini/antigravity/scratch/kash-longtail-stack/ops/pump-sdk-deps/node_modules/bs58');
const b58 = (hex) => bs58.encode(Buffer.from(hex, 'hex'));
(async () => {
  fs.mkdirSync(STATE, { recursive: true });
  const reindex = loadJson(path.join(STATE, 'reindex.json'), { launches: [], pools: [] });
  const launchByBase = new Map((reindex.launches || []).map((l) => [l.mint, l]));
  const poolMints = new Map((reindex.pools || []).map((p) => [p.pool, { mintA: p.tokenMintA, mintB: p.tokenMintB }]));
  // 1) signatures for program (paginate to cover history)
  const ACCT = PROGRAM;
  let sigs = [], before = null;
  for (let page = 0; page < 5; page++) {
    const batch = await rpc(SIG_RPC, 'getSignaturesForAddress', [ACCT, { limit: 1000, ...(before ? { before } : {}) }]);
    if (!Array.isArray(batch) || !batch.length) break;
    sigs.push(...batch); before = batch[batch.length - 1].signature; if (batch.length < 1000) break;
  }
  const cache = loadJson(EVENTS_CACHE, { txs: {} });
  const todo = sigs.filter((s) => !s.err && !cache.txs[s.signature]);
  // fetch new txs (bounded per run so launchd stays light)
  const MAX_NEW = Number(process.env.EVENTS_MAX_NEW || 120);
  for (let i = 0; i < todo.length && i < MAX_NEW; i++) {
    const s = todo[i];
    try {
      const tx = await rpc(RPC, 'getTransaction', [s.signature, { maxSupportedTransactionVersion: 0, encoding: 'json' }]);
      if (!tx || !tx.meta || tx.meta.err) { cache.txs[s.signature] = { ts: s.blockTime || 0, events: [] }; continue; }
      const ts = tx.blockTime || s.blockTime || 0; const evs = [];
      for (const line of tx.meta.logMessages || []) { const idx = line.indexOf('Program data: '); if (idx < 0) continue; const ev = decodeEvent(line.slice(idx + 14).trim()); if (ev) evs.push(ev); }
      cache.txs[s.signature] = { ts, events: evs };
    } catch (_) { /* retry next run */ }
  }
  fs.writeFileSync(EVENTS_CACHE, JSON.stringify(cache));
  const candles = await fetchCandles();
  // 2) value events at blockTime
  const events = []; const byBase = {};
  const ensure = (mint) => (byBase[mint] ||= { feesUsdAtTime: 0, burnedUsdAtTime: 0, buybackUsdAtTime: 0, lpAddedUsdAtTime: 0, claimsUsdAtTime: 0, arbProfitUsdAtTime: 0, arbFeeToGraphUsdAtTime: 0, events: 0, unpricedEvents: 0 });
  for (const [sig, rec] of Object.entries(cache.txs)) {
    for (const ev of rec.events) {
      const baseMint = b58(ev.baseMintHex); const l = launchByBase.get(baseMint) || {};
      const quoteMint = ev.quoteMintHex ? b58(ev.quoteMintHex) : l.quote; const qdec = QUOTE_DEC[quoteMint] ?? l.quoteDecimals ?? 6;
      const qp = priceAt(candles, quoteMint, rec.ts);
      const agg = ensure(baseMint); agg.events++;
      const usd = (atoms) => qp != null ? (atoms / Math.pow(10, qdec)) * qp : null;
      if (ev.kind === 'FeesDistributed') {
        const totalUsd = usd(ev.total), buybackUsd = usd(ev.buyback), backUsd = usd(ev.back), graphUsd = usd(ev.graphExtend), lpUsd = usd(ev.lpAdd), bountyUsd = usd(ev.bounty), treasuryUsd = usd(ev.treasury);
        if (totalUsd == null) agg.unpricedEvents++; else { agg.feesUsdAtTime += totalUsd; agg.buybackUsdAtTime += buybackUsd; agg.burnedUsdAtTime += buybackUsd; }
        events.push({ sig, ts: rec.ts, slot: ev.slot, kind: ev.kind, baseMint, quoteMint, quotePriceUsd: qp, totalUsd, buybackUsd, burnedUsd: buybackUsd, backUsd, graphUsd, lpUsd, bountyUsd, treasuryUsd });
      } else if (ev.kind === 'LpSplitAdded' || ev.kind === 'LpDepthAdded' || ev.kind === 'GraphEdgeExtended') {
        const atoms = ev.kind === 'LpSplitAdded' ? ev.graphShare + ev.creatorShare + ev.devShare : ev.kind === 'LpDepthAdded' ? ev.quoteAmount : ev.seedAmount;
        const lpUsd = usd(atoms); if (lpUsd == null) agg.unpricedEvents++; else agg.lpAddedUsdAtTime += lpUsd;
        events.push({ sig, ts: rec.ts, slot: ev.slot, kind: ev.kind, baseMint, quoteMint, quotePriceUsd: qp, lpUsd, atoms, tipAtoms: ev.crankerTip });
      } else if (ev.kind === 'LpFeesClaimed') {
        const pool = b58(ev.poolHex); const pm = poolMints.get(pool) || {};
        const quoteIsA = pm.mintA === quoteMint; const quoteFee = quoteIsA ? ev.feeA : ev.feeB; const baseFee = quoteIsA ? ev.feeB : ev.feeA;
        const claimUsd = usd(quoteFee); if (claimUsd == null) agg.unpricedEvents++; else agg.claimsUsdAtTime += claimUsd;
        events.push({ sig, ts: rec.ts, kind: ev.kind, claimKind: ev.claimKind, baseMint, quoteMint, quotePriceUsd: qp, quoteFeeUsd: claimUsd, quoteFeeAtoms: quoteFee, baseFeeAtoms: baseFee });
      } else if (ev.kind === 'ArbExecuted') {
        const profitUsd = usd(ev.profit), feeUsd = usd(ev.feeToGraph); if (profitUsd == null) agg.unpricedEvents++; else { agg.arbProfitUsdAtTime += profitUsd; agg.arbFeeToGraphUsdAtTime += feeUsd; }
        events.push({ sig, ts: rec.ts, slot: ev.slot, kind: ev.kind, baseMint, quoteMint, quotePriceUsd: qp, profitUsd, feeToGraphUsd: feeUsd, profitRaw: ev.profit, feeToGraphRaw: ev.feeToGraph });
      }
    }
  }
  const out = { ts: new Date().toISOString(), source: 'mainnet program events + GeckoTerminal historical minute candles at blockTime', program: PROGRAM, txIndexed: Object.keys(cache.txs).length, sigsTotal: sigs.length, todoRemaining: Math.max(0, todo.length - MAX_NEW), eventsCount: events.length, byBase, events: events.slice(-500) };
  fs.writeFileSync(OUT + '.tmp', JSON.stringify(out, null, 2)); fs.renameSync(OUT + '.tmp', OUT);
  console.log(`[events-usd] indexed=${out.txIndexed} sigs=${sigs.length} todo=${out.todoRemaining} events=${events.length} bases=${Object.keys(byBase).length} feesUsd=${Object.values(byBase).reduce((a, x) => a + x.feesUsdAtTime, 0).toFixed(6)} burnedUsd=${Object.values(byBase).reduce((a, x) => a + x.burnedUsdAtTime, 0).toFixed(6)} lpUsd=${Object.values(byBase).reduce((a, x) => a + x.lpAddedUsdAtTime, 0).toFixed(6)}`);
})().catch((e) => { console.error('[events-usd] failed', e.message || e); process.exitCode = 1; });
