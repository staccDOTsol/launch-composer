#!/usr/bin/env node
/** Spawns real Orca Kingmaker pools + GraphEdges for composer routes that lack them.
 *  Uses program crank_graph_extend with commit/reveal randomness; quotes WIRE (CENTRAL) or toroSOL.
 *  Runs forever: scans state/reindex.json, fills every missing edge, sleeps, repeats.
 */
process.env.UAT_RPC = process.env.UAT_RPC || 'https://api.mainnet-beta.solana.com';
process.env.UAT_PAYER = process.env.UAT_PAYER || process.env.HOME + '/.config/holoio/vault.json';
process.env.NODE_PATH = process.env.NODE_PATH || '/Users/stacc/.gemini/antigravity/scratch/kash-longtail-stack/ops/pump-sdk-deps/node_modules';
require('module').Module._initPaths();
const fs = require('fs'), path = require('path');
const L = require('./uat_lib.cjs'); const O = require('./orca_helpers.cjs');
const { Keypair, PublicKey, SystemProgram } = require('@solana/web3.js');
const { createSyncNativeInstruction } = require('@solana/spl-token');
const STATE = path.join(__dirname, 'state');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const LOG = path.join(STATE, 'orca_pool_spawner.log');
function log(m) { const l = `${new Date().toISOString()} [spawner] ${m}`; try { fs.appendFileSync(LOG, l + '\n'); } catch (_) {} console.log(l); }
function deriveU64(seed, salt) { const x = Buffer.alloc(8); for (let i = 0; i < 8; i++) x[i] = seed[i] ^ seed[(i + 8) % 32] ^ (((salt & 0xff) + i) & 0xff); return x.readBigUInt64LE(0); }
function findSeedWithR0(desiredIdx) { for (let i = 0; i < 1000000; i++) { const seed = Buffer.alloc(32); seed.writeUInt32LE(i, 0); seed[31] = 0x5a; if (Number(deriveU64(seed, 11) & 3n) === desiredIdx) return seed; } throw new Error('no seed'); }
async function waitAcc(pk, pred = null, ms = 20000) { const end = Date.now() + ms; let a = null; while (Date.now() < end) { a = await L.getAccount(pk).catch(() => null); if (a && (!pred || pred(a))) return a; await sleep(350); } return a; }
let reqCounter = Math.floor(Date.now() % 100000000);
const WSOL = new PublicKey('So11111111111111111111111111111111111111112');
const USDC = new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
async function spawnOne(l) {
  const quote = new PublicKey(l.quote); const base = new PublicKey(l.mint);
  if (!quote.equals(L.CENTRAL) && !quote.equals(L.TOROSOL) && !quote.equals(WSOL) && !quote.equals(USDC)) return { skip: 'quote' };
  const [edge] = L.edgePda(base, quote);
  if (await L.getAccount(edge).catch(() => null)) return { skip: 'edge exists' };
  const isWsol = quote.equals(WSOL);
  const isUsdc = quote.equals(USDC);
  const qprog = (isWsol || isUsdc) ? L.TOKEN : L.TOKEN22;
  const gv = L.graphVaultPda(quote)[0];
  if (!(await L.getAccount(gv).catch(() => null))) return { skip: 'no graph vault' };
  const gvAta = await L.ensureAta(quote, gv, qprog); let gvBal = L.tokenBalance(await L.getAccount(gvAta));
  if (isWsol && gvBal < 120_000_000n) {
    const top = 200_000_000n - gvBal;
    await L.sendIxs([SystemProgram.transfer({ fromPubkey: L.payer.publicKey, toPubkey: gvAta, lamports: Number(top) }), createSyncNativeInstruction(gvAta)], [], 'fund WSOL GV');
    gvBal = L.tokenBalance(await L.getAccount(gvAta));
  }
  if (gvBal < (isUsdc ? 100_000n : isWsol ? 1_000_000n : 2_000_000n)) return { skip: 'GV quote low ' + gvBal };
  const cranker = L.payer; const payerSol = await L.conn.getBalance(cranker.publicKey).catch(() => 0); if (payerSol < 70_000_000) return { skip: 'payer SOL low' };
  const crankerAta = await L.ensureAta(quote, cranker.publicKey, qprog);
  const mintAcc = await L.getAccount(base); if (!mintAcc) return { skip: 'base mint missing' };
  const baseProg = mintAcc.owner.equals(L.TOKEN22) ? L.TOKEN22 : L.TOKEN;
  const baseBefore = base.toBuffer().compare(quote.toBuffer()) < 0;
  const mintA = baseBefore ? base : quote, mintB = baseBefore ? quote : base;
  const progA = baseBefore ? baseProg : qprog, progB = baseBefore ? qprog : baseProg;
  // Some legacy routes already have a ts=64 pool account without a GraphEdge; use ts=128 there.
  const altTs = ['A7X3','4SSU','2OJP'].includes(l.sym);
  const desiredR0 = altTs ? 2 : 3;
  const tickSpacing = altTs ? 128 : 64;
  const o = O.orcaInitPoolAccounts({ orcaConfig: L.KINGMAKER, mintA, mintB, tokenProgramA: progA, tokenProgramB: progB, funder: cranker, tickSpacing });
  const pool = o.pdas.whirlpool;
  const requestKey = Keypair.generate(); const requestId = ++reqCounter; const seed = findSeedWithR0(desiredR0); const seedHash = L.hash32(seed);
  await L.sendIxs([L.IX.commitRandomness({ requestKey: requestKey.publicKey, requestId, seedHash, mode: 0 })], [requestKey], `commit ${l.sym}`);
  await sleep(1300);
  await L.sendIxs([L.IX.revealRandomness({ requestKey: requestKey.publicKey, requestId, seed })], [], `reveal ${l.sym}`);
  const randPda = L.randomnessPda(requestKey.publicKey)[0];
  const rnd = await waitAcc(randPda, (a) => { try { return L.RandomnessSchema.read(a.data).state === 1; } catch (_) { return false; } });
  if (!rnd) throw new Error('randomness not revealed');
  const ixc = L.IX.crankGraphExtend({ cranker, requestKey: requestKey.publicKey, randomness: randPda, quoteMint: quote, quoteTokenProgram: qprog, graphVaultAta: gvAta, crankerQuoteAta: crankerAta, baseMint: base, orcaPool: pool, orcaConfig: L.KINGMAKER, orcaProgram: L.ORCA, remaining: o.accounts, requestId, sqrtPrice: O.Q64, minSeedBps: 100, maxSeedBps: isWsol ? 100 : 200 });
  const sig = await L.sendIxs([ixc], [cranker, o.vaultAKp, o.vaultBKp], `pool ${l.sym}`);
  const wpAcc = await waitAcc(pool, (a) => a.owner.equals(L.ORCA) && a.data.length >= 653);
  if (!wpAcc) throw new Error('pool account not found ' + pool.toBase58());
  const edgeAcc = await waitAcc(edge, (a) => { try { return L.GraphEdgeSchema.read(a.data).orca_pool.equals(pool); } catch (_) { return false; } });
  const e = L.GraphEdgeSchema.read(edgeAcc.data); const wp = O.parseWhirlpool(wpAcc.data);
  log(`SPAWNED ${l.sym} pool=${pool.toBase58().slice(0, 8)} ts=${wp.tickSpacing} seed=${e.seed_amount} edge=${edge.toBase58().slice(0, 8)} sig=${sig.slice(0, 10)} gv=${gvBal}`);
  return { ok: true, sig, pool: pool.toBase58(), sym: l.sym, seed: e.seed_amount.toString() };
}
async function scanOnce(max = 99) {
  let launched = 0;
  try {
    const j = JSON.parse(fs.readFileSync(path.join(STATE, 'reindex.json'), 'utf8'));
    const allowed = new Set([L.CENTRAL.toBase58(), L.TOROSOL.toBase58(), WSOL.toBase58(), USDC.toBase58()]);
    let extra = [];
    try { if (process.env.SPAWN_EXTRA_ROUTES) extra = JSON.parse(process.env.SPAWN_EXTRA_ROUTES); } catch (_) {}
    if (!Array.isArray(extra)) extra = [];
    const onlyExtra = process.env.SPAWN_ONLY_EXTRA === '1' && extra.length > 0;
    const base = onlyExtra ? [] : (j.launches || []);
    const seen = new Set();
    const routes = [...extra, ...base].filter(l => {
      if (!l || !allowed.has(l.quote)) return false;
      const k = l.mint + '|' + l.quote;
      if (seen.has(k)) return false;
      seen.add(k); return true;
    }).sort((a,b) => (a.pad === 'composer' ? 0 : 1) - (b.pad === 'composer' ? 0 : 1));
    for (const l of routes) {
      if (launched >= max) break;
      try {
        const r = await spawnOne(l);
        if (r.ok) { launched++; await sleep(1200); }
        else if (r.skip && r.skip !== 'edge exists' && r.skip !== 'quote') log(`${l.sym} skip: ${r.skip}`);
      } catch (e) { const m = String(e.message || e).replace(/\s+/g, ' '); log(`${l.sym} err ${m.slice(-460)}`); await sleep(800); }
    }
  } catch (e) { log('scan err ' + String(e.message || e)); }
  return launched;
}
const MAX = Number(process.env.SPAWN_MAX || 0);
(async () => {
  log('spawner starting — scanning composer routes for missing Orca pools');
  if (MAX > 0 || process.env.SPAWN_EXTRA_ROUTES) { const n = await scanOnce(MAX || 99); log(`single-pass done spawned=${n}`); return; }
  while (true) {
    try { const n = await scanOnce(90); if (n === 0) await sleep(20000); else await sleep(5000); }
    catch (e) { log('loop err ' + String(e.message || e)); await sleep(8000); }
  }
})().catch(e => { log('FATAL ' + String(e.message || e)); process.exit(1); });
