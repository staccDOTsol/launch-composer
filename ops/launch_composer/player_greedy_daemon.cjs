#!/usr/bin/env node
/** Greedy 24/7 player daemon: no rigid E2E cycle. Independent async loops each grab EVERY real
 *  opportunity as soon as possible with our 5 player keypairs:
 *   - pumpLoop: real Pump curve buy+sell roundtrips (0.015 SOL size) on live program launches
 *   - orcaLoop: real Kingmaker buy/sell swaps on the 4Nw/WIRE pool (alternating, bigger size)
 *   - claimsLoop: real collect_lp_fees for creator / stacc / GraphVault every ~12s
 *   - feeLoop: creator tops up route fee vault, cranker greedily executes crank_fees (buyback+burn+split)
 *   - lockLoop: verifies creator + stacc positions stay frozen; risk checks player balances
 *  Auto-funds players from the player treasury (vault) under budget guardrails. */
process.env.UAT_RPC = process.env.UAT_RPC || 'https://solana-rpc.publicnode.com';
process.env.UAT_PAYER = process.env.UAT_PAYER || process.env.HOME + '/.config/holoio/vault.json';
process.env.NODE_PATH = process.env.NODE_PATH || '/Users/stacc/.gemini/antigravity/scratch/kash-longtail-stack/ops/pump-sdk-deps/node_modules';
require('module').Module._initPaths();
const fs = require('fs'), path = require('path');
const L = require('./uat_lib.cjs'); const O = require('./orca_helpers.cjs'); const IX = L.IX;
const { pumpBuySell, WSOL } = require('./pump_trade.cjs');
const { Keypair, PublicKey, Transaction, ComputeBudgetProgram, SystemProgram } = require('../pump-sdk-deps/node_modules/@solana/web3.js');
const { createTransferCheckedInstruction } = require('../pump-sdk-deps/node_modules/@solana/spl-token');
const STATE = path.join(__dirname, 'state');
const BASE = new PublicKey('4NwYP7vqniMFqPYWYW7sygySMHRVWHvpBLx4nmCrCGG5'), Q = L.CENTRAL, QPROG = L.TOKEN22, BPROG = L.TOKEN;
const ROUTE = new PublicKey('57wBBy7beVzfVsgmBM5DYeqPgLFxa4fFdjmpfyK78ipp'), POOL = new PublicKey('J76dJQ19ybdXNpUJjavyR8PAkPej1m8NCduw83omchgx'), EDGE = new PublicKey('6oGweFKzarhEx3pfamp7dZbdmaMra7ybvtX6qLFJQzwr');
const DEV = new PublicKey('331nEBz4i3XjyaUHVyHnpw9xBoW7D6P1qMPnUPd76Mth'), TS = 64, SPAN = 88 * TS, TICK_LO = -2816, TICK_HI = 2816;
const LOG = path.join(STATE, 'player_greedy.log'), STATUS = path.join(STATE, 'player_greedy_status.json');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function log(m) { const l = `${new Date().toISOString()} [greedy] ${m}`; fs.appendFileSync(LOG, l + '\n'); console.log(l); }
const STATS = { startedAt: new Date().toISOString(), actions: 0, byKind: {}, last: {} };
function bump(kind, detail) { STATS.actions++; STATS.byKind[kind] = (STATS.byKind[kind] || 0) + 1; STATS.last[kind] = { ts: new Date().toISOString(), ...detail }; STATS.updatedAt = new Date().toISOString(); try { fs.writeFileSync(STATUS, JSON.stringify(STATS, null, 2)); } catch (_) {} }
const players = JSON.parse(fs.readFileSync(path.join(STATE, 'mainnet_players.json'), 'utf8')).map((s) => Keypair.fromSecretKey(Uint8Array.from(s)));
const creator = players[0], buyer = players[1], seller = players[2], sniper = players[3], cranker = players[4];
const accts = {};
async function waitAcc(pk, pred = null, ms = 25000) { const end = Date.now() + ms; let a = null; while (Date.now() < end) { a = await L.getAccount(pk).catch(() => null); if (a && (!pred || pred(a))) return a; await sleep(400); } return a; }
async function sendPlayer(player, ixs, label) {
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 900_000 }), ...ixs);
  tx.feePayer = player.publicKey; tx.recentBlockhash = (await L.rpcCall('getLatestBlockhash', [{ commitment: 'confirmed' }])).value.blockhash; tx.sign(player);
  let sig; try { sig = await L.conn.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 3 }); } catch (e) { let logs = e.logs || []; if (!logs.length) { try { logs = (await L.conn.simulateTransaction(tx)).value.logs || []; } catch (_) {} } throw new Error(`${label}: ${String(e.message).slice(0, 120)} | ${logs.slice(-4).join(' | ').slice(0, 400)}`); }
  for (let i = 0; i < 100; i++) { const r = await L.rpcCall('getSignatureStatuses', [[sig], { searchTransactionHistory: true }]).catch(() => ({ value: [null] })); const st = r.value && r.value[0]; if (st) { if (st.err) throw new Error(`${label} on-chain ${JSON.stringify(st.err)} sig=${sig}`); if (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized') return sig; } await sleep(300); }
  throw new Error(label + ' timeout ' + sig);
}
async function setup() {
  const config = L.ConfigSchema.read((await L.getAccount(L.configPda()[0])).data);
  const vaultQ = await L.ensureAta(Q, L.payer.publicKey, QPROG);
  for (const [name, p] of Object.entries({ creator, buyer, seller, sniper, cranker })) { accts[name] = { player: p, qAta: await L.ensureAta(Q, p.publicKey, QPROG), bAta: await L.ensureAta(BASE, p.publicKey, BPROG) }; }
  return { config, vaultQ };
}
// ---------- funding + risk loop ----------
async function fundLoop(ctx) {
  while (true) {
    try {
      const vaultSol = await L.conn.getBalance(L.payer.publicKey);
      for (const [name, a] of Object.entries(accts)) {
        const sol = await L.conn.getBalance(a.player.publicKey);
        if (sol < 250_000_000 && vaultSol > 1_000_000_000) { const top = 500_000_000 - sol; if (top > 10_000_000) { await L.sendIxs([SystemProgram.transfer({ fromPubkey: L.payer.publicKey, toPubkey: a.player.publicKey, lamports: top })], [], `fund ${name} SOL`); log(`funded ${name} SOL +${(top / 1e9).toFixed(3)}`); } }
        const qb = L.tokenBalance(await L.getAccount(a.qAta));
        if (qb < 10_000_000n) { const need = 50_000_000n - qb; await L.sendIxs([createTransferCheckedInstruction(ctx.vaultQ, Q, a.qAta, L.payer.publicKey, need, 6, [], QPROG)], [], `fund ${name} WIRE`); log(`funded ${name} WIRE +${need}`); }
      }
      const vq = L.tokenBalance(await L.getAccount(ctx.vaultQ)); bump('risk_fund', { vaultSol: vaultSol / 1e9, vaultWire: Number(vq) });
    } catch (e) { log(`fundLoop err ${String(e.message || e).slice(0, 160)}`); }
    await sleep(6000);
  }
}
// ---------- greedy pump curve trading loop ----------
async function pumpLoop() {
  let i = 0;
  while (true) {
    try {
      const pj = JSON.parse(fs.readFileSync(path.join(STATE, 'mainnet_pump_launches.json'), 'utf8'));
      const list = (pj.launches || []).filter((l) => l.quoteMint === WSOL.toBase58());
      if (list.length) {
        const target = list[(i++) % list.length]; const trader = players[1 + ((i) % 4)];
        const solBal = await L.conn.getBalance(trader.publicKey); const budget = Math.max(0, solBal - 40_000_000); const atoms = BigInt(Math.floor(budget * 0.18)); if (atoms < 2_000_000n) { await sleep(400); continue; }
        const tr = await pumpBuySell({ user: trader, mint: target.mint, quoteMint: WSOL, quoteAtoms: atoms, slippage: 40 });
        log(`pump_buy_sell ${target.symbol || target.mint.slice(0, 6)} ${tr.actor ? '' : trader.publicKey.toBase58().slice(0, 8)} buy=${tr.buySig.slice(0, 10)} sell=${tr.sellSig.slice(0, 10)} quoteIn=${tr.quoteIn} tokens=${tr.tokensBought}`);
        bump('pump_buy_sell', { mint: target.mint, symbol: target.symbol, buySig: tr.buySig, sellSig: tr.sellSig, quoteAtoms: tr.quoteIn });
      }
    } catch (e) { log(`pumpLoop err ${String(e.message || e).slice(0, 180)}`); }
    await sleep(150);
  }
}
// ---------- greedy Kingmaker Orca market loop ----------
function makeSwapIx(wp, player, baseAta, quoteAta, amount, buy) {
  const aToB = !buy; const limit = aToB ? O.MIN_SQRT_PRICE_X64 + 1n : O.MAX_SQRT_PRICE_X64 - 1n;
  const s = O.startTickIndex(wp.tickCurrentIndex, TS), dir = aToB ? -1 : 1;
  const ix = O.ixSwapV2({ pool: wp, tokenProgramA: BPROG, tokenProgramB: QPROG, tokenAuthority: player.publicKey, tokenOwnerAccountA: baseAta, tokenOwnerAccountB: quoteAta, amount, otherAmountThreshold: 0n, sqrtPriceLimit: limit, aToB });
  ix.keys[11] = L.mk(O.deriveTickArrayPda(POOL, s), false, true); ix.keys[12] = L.mk(O.deriveTickArrayPda(POOL, s + dir * SPAN), false, true); ix.keys[13] = L.mk(O.deriveTickArrayPda(POOL, s + 2 * dir * SPAN), false, true);
  return ix;
}
async function orcaLoop() {
  let n = 0;
  while (true) {
    try {
      const wp = O.parseWhirlpool((await waitAcc(POOL, (x) => x && x.owner.equals(L.ORCA), 8000)).data); wp.key = POOL;
      const tick = wp.tickCurrentIndex;
      // mechanism-aware direction: stay inside the active LP band [-2816, 2816] so swaps never run out of liquidity/arrays
      let doSell = tick > 1400 ? true : tick < -1400 ? false : (n % 2 === 0);
      const names = doSell ? ['buyer', 'seller', 'sniper', 'creator'] : ['buyer', 'seller', 'sniper', 'creator'];
      // choose the player with the most base (sell) or most WIRE (buy)
      const cands = names.map((nm) => accts[nm]);
      const bals = await Promise.all(cands.map(async (a) => ({ a, base: L.tokenBalance(await L.getAccount(a.bAta)), quote: L.tokenBalance(await L.getAccount(a.qAta)) })));
      const baseIsA = wp.tokenMintA.equals(BASE); const baseVaultB = L.tokenBalance(await L.getAccount(baseIsA ? wp.tokenVaultA : wp.tokenVaultB)); const quoteVaultB = L.tokenBalance(await L.getAccount(baseIsA ? wp.tokenVaultB : wp.tokenVaultA));
      if (doSell) {
        bals.sort((x, y) => (y.base > x.base ? 1 : -1)); const best = bals[0];
        if (best.base < 150_000n) { doSell = false; } else {
          // size off real pool depth: keep sell <= 6% of pool base reserves, <= 85% of player's bag
          const byPool = baseVaultB / 16n; const amt = (best.base * 85n) / 100n < byPool ? (best.base * 85n) / 100n : byPool;
          if (amt < 100_000n) { await sleep(120); continue; }
          const a = best.a;
          const sig = await sendPlayer(a.player, [makeSwapIx(wp, a.player, a.bAta, a.qAta, amt, false)], 'orca sell');
          log(`orca_sell ${a.player.publicKey.toBase58().slice(0, 6)} tick=${tick} baseIn=${amt} sig=${sig.slice(0, 10)}`); bump('orca_sell', { actor: a.player.publicKey.toBase58(), tick, sig, baseIn: amt.toString() }); n++; await sleep(120); continue;
        }
      }
      bals.sort((x, y) => (y.quote > x.quote ? 1 : -1)); const best = bals[0];
      const available = best.quote;
      if (available < 100_000n) { await sleep(150); continue; }
      // size off real pool depth: buy 25% of wallet bag or <= 5% of pool quote reserves (no price-band blowout)
      const byPool = quoteVaultB / 20n; const amt = (available * 25n) / 100n < byPool ? (available * 25n) / 100n : byPool;
      if (amt < 100_000n) { await sleep(120); continue; }
      const sig = await sendPlayer(best.a.player, [makeSwapIx(wp, best.a.player, best.a.bAta, best.a.qAta, amt, true)], 'orca buy');
      log(`orca_buy ${best.a.player.publicKey.toBase58().slice(0, 6)} tick=${tick} quoteIn=${amt} sig=${sig.slice(0, 10)}`); bump('orca_buy', { actor: best.a.player.publicKey.toBase58(), tick, sig, quoteIn: amt.toString() }); n++;
    } catch (e) { log(`orcaLoop err ${String(e.message || e).slice(0, 180)}`); }
    await sleep(150);
  }
}
// ---------- greedy claims loop ----------
async function claimsLoop(ctx) {
  const rData = L.RouteSchema.read((await L.getAccount(ROUTE)).data); const creatorAuth = rData.creator_authority, devAuth = L.pda([Buffer.from('dev'), BASE.toBuffer()])[0], gvAuth = L.graphVaultPda(Q)[0];
  const p5 = JSON.parse(fs.readFileSync(path.join(STATE, 'mainnet_phase5_report.json'), 'utf8'));
  const pos = { graph: { pda: new PublicKey(p5.launch.positions.graph.position), ata: new PublicKey(p5.launch.positions.graph.token) }, creator: { pda: new PublicKey(p5.launch.positions.creator.position), ata: new PublicKey(p5.launch.positions.creator.token) }, dev: { pda: new PublicKey(p5.launch.positions.dev.position), ata: new PublicKey(p5.launch.positions.dev.token) } };
  const taLo = O.deriveTickArrayPda(POOL, O.startTickIndex(TICK_LO, TS)), taHi = O.deriveTickArrayPda(POOL, O.startTickIndex(TICK_HI, TS));
  const claims = [{ kind: 1, auth: creatorAuth, ben: creator.publicKey, p: pos.creator }, { kind: 2, auth: devAuth, ben: DEV, p: pos.dev }, { kind: 0, auth: gvAuth, ben: gvAuth, p: pos.graph }];
  while (true) {
    try {
      const wp = O.parseWhirlpool((await waitAcc(POOL, (x) => x && x.owner.equals(L.ORCA), 8000)).data); wp.key = POOL;
      for (const c of claims) {
        try {
          const db = await L.ensureAta(BASE, c.ben, BPROG), dq = await L.ensureAta(Q, c.ben, QPROG);
          const before = L.tokenBalance(await L.getAccount(dq));
          const rem = [L.mk(POOL, false, true), L.mk(c.auth), L.mk(c.p.pda, false, true), L.mk(c.p.ata), L.mk(wp.tokenMintA), L.mk(wp.tokenMintB), L.mk(db, false, true), L.mk(wp.tokenVaultA, false, true), L.mk(dq, false, true), L.mk(wp.tokenVaultB, false, true), L.mk(BPROG), L.mk(QPROG), L.mk(L.MEMO_PROGRAM_ID), L.mk(taLo), L.mk(taHi)];
          const sig = await sendPlayer(cranker, [IX.collectLpFees({ baseMint: BASE, kind: c.kind, edge: EDGE, remaining: rem, payer: cranker })], `claim k${c.kind}`);
          await sleep(350); const after = L.tokenBalance(await L.getAccount(dq)); const delta = after - before;
          if (delta > 0n) { log(`claim kind${c.kind} +${delta} WIRE sig=${sig.slice(0, 10)}`); bump('claim_lp_fees', { kind: c.kind, sig, quoteDelta: delta.toString() }); }
        } catch (_) {}
      }
    } catch (e) { log(`claimsLoop err ${String(e.message || e).slice(0, 160)}`); }
    await sleep(1500);
  }
}
// ---------- greedy fee crank loop (creator funds vault; cranker instantly cranks) ----------
async function feeLoop(ctx) {
  const feeVault = await L.ensureAta(Q, ROUTE, QPROG); const gvAuth = L.graphVaultPda(Q)[0], gvAta = await L.ensureAta(Q, gvAuth, QPROG);
  const backAta = await L.ensureAta(Q, creator.publicKey, QPROG), treasAta = await L.ensureAta(Q, ctx.config.treasury, QPROG), baseBuy = await L.ensureAta(BASE, ROUTE, BPROG);
  let ticks = 0;
  while (true) {
    try {
      const fv = L.tokenBalance(await L.getAccount(feeVault));
      if (fv < BigInt(ctx.config.min_crank_amount)) {
        if (ticks % 2 === 0) { const cbal = L.tokenBalance(await L.getAccount(accts.creator.qAta)); const amt = cbal > 2_000_000n ? (cbal / 10n) : 1_000_000n; await sendPlayer(creator, [createTransferCheckedInstruction(accts.creator.qAta, Q, feeVault, creator.publicKey, amt, 6, [], QPROG)], 'creator fee topup'); log(`creator topped route fee vault +${amt} WIRE`); }
        ticks++; await sleep(200); continue;
      }
      ticks++;
      const wp = O.parseWhirlpool((await waitAcc(POOL, (x) => x && x.owner.equals(L.ORCA), 8000)).data); wp.key = POOL;
      const r0 = L.RouteSchema.read((await L.getAccount(ROUTE)).data);
      const s = O.startTickIndex(wp.tickCurrentIndex, TS); const arrays = [s, s + SPAN, s + 2 * SPAN].map((x) => O.deriveTickArrayPda(POOL, x));
      const ownerA = wp.tokenMintA.equals(Q) ? feeVault : baseBuy, ownerB = wp.tokenMintA.equals(Q) ? baseBuy : feeVault;
      const rem = [L.mk(wp.tokenMintA.equals(Q) ? QPROG : BPROG), L.mk(wp.tokenMintA.equals(Q) ? BPROG : QPROG), L.mk(L.MEMO_PROGRAM_ID), L.mk(ROUTE, false), L.mk(POOL, false, true), L.mk(wp.tokenMintA), L.mk(wp.tokenMintB), L.mk(ownerA, false, true), L.mk(wp.tokenVaultA, false, true), L.mk(ownerB, false, true), L.mk(wp.tokenVaultB, false, true), ...arrays.map((a) => L.mk(a, false, true)), L.mk(O.deriveOraclePda(POOL), false, true)];
      const ixc = IX.crankFees({ cranker, baseMint: BASE, quoteMint: Q, quoteTokenProgram: QPROG, baseTokenProgram: BPROG, feeVault, backAta, crankerAta: accts.cranker.qAta, graphVaultAta: gvAta, treasuryAta: treasAta, baseBuybackVault: baseBuy, graphVault: gvAuth, remaining: rem, minTokensOut: 0 });
      const sig = await sendPlayer(cranker, [ixc], 'greedy crank_fees');
      const r1 = L.RouteSchema.read((await waitAcc(ROUTE, (a) => { try { return L.RouteSchema.read(a.data).total_fees > r0.total_fees; } catch (_) { return false; } }, 12000)).data);
      log(`crank_fees sig=${sig.slice(0, 10)} fees+=${r1.total_fees - r0.total_fees} burned+=${r1.total_burned - r0.total_burned}`);
      bump('crank_fees', { sig, feesRaw: Number(fv), dFees: String(r1.total_fees - r0.total_fees), dBurned: String(r1.total_burned - r0.total_burned) });
    } catch (e) { log(`feeLoop err ${String(e.message || e).slice(0, 160)}`); }
    await sleep(200);
  }
}
// ---------- lock / safety monitor ----------
async function lockLoop() {
  const p5 = JSON.parse(fs.readFileSync(path.join(STATE, 'mainnet_phase5_report.json'), 'utf8'));
  while (true) {
    try {
      const lc = {}; for (const k of ['creator', 'dev']) { const a = await L.getAccount(new PublicKey(p5.launch.positions[k].token)); lc[k] = a ? a.data[108] : null; }
      bump('lock_monitor', lc); if (lc.creator !== 2 || lc.dev !== 2) log(`WARN lock state changed ${JSON.stringify(lc)}`);
    } catch (_) {}
    await sleep(20000);
  }
}
(async () => { const ctx = await setup(); log('greedy player daemon starting — independent loops: pump/orca/claims/fees/funding/locks'); await Promise.all([fundLoop(ctx), pumpLoop(), orcaLoop(), claimsLoop(ctx), feeLoop(ctx), lockLoop()]); })().catch((e) => { log('FATAL ' + (e.message || e)); process.exit(1); });
