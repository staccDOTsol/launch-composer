#!/usr/bin/env node
/**
 * launch_composer surfpool UAT Phase 2: REAL Orca Whirlpool CPIs on mainnet fork.
 * Covers bless_orca_pool (primary central + secondary toroSOL), adversarial pool bless cases,
 * crank_graph_extend creating real Orca pools for all 4 Kingmaker tick spacings from randomness,
 * plus replay/wrong-config/unrevealed/unfulfilled/insufficient-vault/paused adversarial cases.
 */
const fs = require('fs');
const path = require('path');
const L = require('./uat_lib.cjs');
const O = require('./orca_helpers.cjs');
const {
  conn, payer, PROGRAM_ID, CENTRAL, TOROSOL, ORCA, KINGMAKER, COLD, TOKEN, TOKEN22, hash32, defaultPk,
  configPda, routePda, graphVaultPda, edgePda, randomnessPda,
  rpcCall, getAccount, setTokenAmount, mk, simulateIxs, sendIxs, extractCustomCode,
  ensureAta, fundKeypair, createTestMint, tokenBalance, ConfigSchema, RouteSchema, GraphVaultSchema,
  GraphEdgeSchema, RandomnessSchema, IX,
} = L;
const { Keypair, PublicKey } = require('@solana/web3.js');

const ERR = {
  InvalidSplitSum: 6000, BountyTooHigh: 6001, GraphShareTooHigh: 6002, InvalidBps: 6003,
  Unauthorized: 6004, InvalidAccount: 6005, InvalidVenue: 6006, InvalidQuoteMint: 6007,
  RoutePaused: 6008, Paused: 6009, NotBlessed: 6010, AlreadyInitialized: 6011,
  CrankAmountTooSmall: 6012, RandomnessNotReady: 6013, RandomnessUsed: 6014, CommitMismatch: 6015,
  VrfNotFulfilled: 6016, NotVrfMode: 6017, NotCommitMode: 6018, RevealTooEarly: 6019,
  SlippageExceeded: 6020, MissingAccounts: 6021, MathOverflow: 6022, InvalidTokenProgram: 6023,
  InvalidTokenAccount: 6024, InvalidProgram: 6025, InsufficientGraphVault: 6026,
};
const results = [];
function record(id, name, ok, detail = '') {
  results.push({ id, name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${name}${detail ? ' — ' + detail : ''}`);
}
function assert(c, m) { if (!c) throw new Error(m); }
function eqBig(a, b, m) { assert(BigInt(a) === BigInt(b), `${m}: got ${a} expected ${b}`); }
async function test(id, name, fn) {
  try { const d = await fn(); record(id, name, true, d || ''); }
  catch (e) { record(id, name, false, String(e.message || e).slice(0, 500)); }
}
async function expectErr(id, name, ixs, signers, expected) {
  const s = await simulateIxs(ixs, signers, name);
  const code = extractCustomCode(s.err, s.logs);
  const exp = typeof expected === 'number' ? expected : ERR[expected];
  const ok = !!s.err && code === exp;
  record(id, name, ok, ok ? `custom=${code}` : `expected ${expected}(${exp}), got err=${JSON.stringify(s.err)} code=${code} logs=${(s.logs || []).slice(-3).join(' | ')}`);
}

function deriveU64(seed, salt) {
  const x = Buffer.alloc(8);
  for (let i = 0; i < 8; i++) x[i] = seed[i] ^ seed[(i + 8) % 32] ^ (((salt & 0xff) + i) & 0xff);
  return x.readBigUInt64LE(0);
}
function findSeedWithR0(desiredIdx) {
  for (let i = 0; i < 1000000; i++) {
    const seed = Buffer.alloc(32);
    seed.writeUInt32LE(i, 0);
    seed[31] = 0x5a;
    if (Number(deriveU64(seed, 11) & 3n) === desiredIdx) return seed;
  }
  throw new Error('no seed');
}
function sortMints(m1, m2, prog1, prog2) {
  if (Buffer.compare(m1.toBuffer(), m2.toBuffer()) < 0) return { mintA: m1, mintB: m2, progA: prog1, progB: prog2 };
  return { mintA: m2, mintB: m1, progA: prog2, progB: prog1 };
}
function deriveGraphEdge(data) {
  try { return GraphEdgeSchema.read(data); } catch (e) { return null; }
}

async function main() {
  console.log('\n=== REAL ORCA: BLESS POOL VIA CPI ===');
  const cfgAcc = await getAccount(configPda()[0]);
  assert(cfgAcc, 'config not initialized — run uat_surfpool.cjs first');
  let config = ConfigSchema.read(cfgAcc.data);
  assert(config.paused === 0, 'config is paused — unpause first');
  const [gvCentral] = graphVaultPda(CENTRAL);
  const graphAta = await ensureAta(CENTRAL, gvCentral, TOKEN22);
  const cranker = Keypair.generate();
  await fundKeypair(cranker);
  const crankerAta = await ensureAta(CENTRAL, cranker.publicKey, TOKEN22);

  const baseB = await createTestMint(6, { lessThan: CENTRAL });
  const routeB = routePda(baseB.publicKey)[0];
  let poolPrimary, poolSecondary;
  await test('B00', 'launch route for real Orca primary/secondary pools', async () => {
    await sendIxs([IX.launchRoute({ baseMint: baseB.publicKey, venue: 2, buyback: 5000, back: 2000, graphExtend: 1000, lpAdd: 500, bounty: 500, treasury: 1000 })], [], 'launch route B');
    const r = RouteSchema.read((await getAccount(routeB)).data);
    assert(r.blessed_primary === 0 && r.blessed_secondary === 0, 'unblessed');
    return `base=${baseB.publicKey.toBase58().slice(0, 8)}`;
  });
  await test('B01', 'bless_orca_pool primary: REAL Orca initialize_pool_v2 under Kingmaker ts=64 central quote', async () => {
    const pdas = O.deriveOrcaPdas(KINGMAKER, baseB.publicKey, CENTRAL, 64);
    const b = IX.blessOrcaPool({ baseMint: baseB.publicKey, quoteMint: CENTRAL, slotKind: 0, tickSpacing: 64, sqrtPrice: O.Q64, mintA: baseB.publicKey, mintB: CENTRAL, tokenProgramA: TOKEN, tokenProgramB: TOKEN22, feeTier: pdas.feeTier, badgeA: pdas.tokenBadgeA, badgeB: pdas.tokenBadgeB });
    await sendIxs([b.instruction], b.signers, 'bless primary');
    poolPrimary = b.pool;
    const acc = await getAccount(poolPrimary);
    assert(acc && acc.owner.equals(ORCA), 'pool owned by Orca');
    const wp = O.parseWhirlpool(acc.data);
    assert(wp.whirlpoolsConfig.equals(KINGMAKER) && wp.tickSpacing === 64, 'config/ts');
    assert(wp.sqrtPriceX64 === O.Q64, 'sqrt price');
    assert(wp.tokenMintA.equals(baseB.publicKey) && wp.tokenMintB.equals(CENTRAL), 'mints');
    assert(wp.tokenVaultA.equals(b.vaultA) && wp.tokenVaultB.equals(b.vaultB), 'vaults');
    const r = RouteSchema.read((await getAccount(routeB)).data);
    assert(r.blessed_primary === 1 && r.orca_pool_primary.equals(poolPrimary), 'route blessed');
    return `pool=${poolPrimary.toBase58().slice(0, 8)} feeRate=${wp.feeRate} (${wp.feeRate / 100}bps) vaultA=${wp.tokenVaultA.toBase58().slice(0, 8)}`;
  });
  await test('B02', 'adversarial: duplicate primary bless rejected before CPI', async () => {
    const pdas = O.deriveOrcaPdas(KINGMAKER, baseB.publicKey, CENTRAL, 128);
    const b = IX.blessOrcaPool({ baseMint: baseB.publicKey, quoteMint: CENTRAL, slotKind: 0, tickSpacing: 128, sqrtPrice: O.Q64, mintA: baseB.publicKey, mintB: CENTRAL, tokenProgramA: TOKEN, tokenProgramB: TOKEN22, feeTier: pdas.feeTier, badgeA: pdas.tokenBadgeA, badgeB: pdas.tokenBadgeB });
    const sim = await simulateIxs([b.instruction], b.signers, 'dup primary');
    assert(!!sim.err && extractCustomCode(sim.err, sim.logs) === ERR.InvalidAccount, `got ${extractCustomCode(sim.err, sim.logs)}`);
    return 'custom=6005';
  });
  await test('B03', 'bless_orca_pool secondary: REAL Orca pool under Kingmaker with toroSOL quote', async () => {
    const sm = sortMints(baseB.publicKey, TOROSOL, TOKEN, TOKEN22);
    const pdas = O.deriveOrcaPdas(KINGMAKER, sm.mintA, sm.mintB, 64);
    const b = IX.blessOrcaPool({ baseMint: baseB.publicKey, quoteMint: TOROSOL, slotKind: 1, tickSpacing: 64, sqrtPrice: O.Q64, mintA: sm.mintA, mintB: sm.mintB, tokenProgramA: sm.progA, tokenProgramB: sm.progB, feeTier: pdas.feeTier, badgeA: pdas.tokenBadgeA, badgeB: pdas.tokenBadgeB });
    await sendIxs([b.instruction], b.signers, 'bless secondary');
    poolSecondary = b.pool;
    const acc = await getAccount(poolSecondary);
    assert(acc && acc.owner.equals(ORCA), 'pool owned by Orca');
    const wp = O.parseWhirlpool(acc.data);
    assert(wp.tickSpacing === 64 && wp.whirlpoolsConfig.equals(KINGMAKER), 'config/ts');
    assert((wp.tokenMintA.equals(baseB.publicKey) && wp.tokenMintB.equals(TOROSOL)) || (wp.tokenMintA.equals(TOROSOL) && wp.tokenMintB.equals(baseB.publicKey)), 'mints');
    const r = RouteSchema.read((await getAccount(routeB)).data);
    assert(r.blessed_secondary === 1 && r.orca_pool_secondary.equals(poolSecondary), 'route secondary blessed');
    return `pool=${poolSecondary.toBase58().slice(0, 8)}`;
  });
  await test('B04', 'adversarial: duplicate secondary bless rejected', async () => {
    const sm = sortMints(baseB.publicKey, TOROSOL, TOKEN, TOKEN22);
    const pdas = O.deriveOrcaPdas(KINGMAKER, sm.mintA, sm.mintB, 128);
    const b = IX.blessOrcaPool({ baseMint: baseB.publicKey, quoteMint: TOROSOL, slotKind: 1, tickSpacing: 128, sqrtPrice: O.Q64, mintA: sm.mintA, mintB: sm.mintB, tokenProgramA: sm.progA, tokenProgramB: sm.progB, feeTier: pdas.feeTier, badgeA: pdas.tokenBadgeA, badgeB: pdas.tokenBadgeB });
    const sim = await simulateIxs([b.instruction], b.signers, 'dup secondary');
    assert(extractCustomCode(sim.err, sim.logs) === ERR.InvalidAccount, `got ${extractCustomCode(sim.err, sim.logs)}`);
    return 'custom=6005';
  });
  await test('B05', 'adversarial: secondary before primary rejected (NotBlessed)', async () => {
    const base2 = await createTestMint(6);
    await sendIxs([IX.launchRoute({ baseMint: base2.publicKey, venue: 2 })], [], 'launch route B2');
    const sm = sortMints(base2.publicKey, TOROSOL, TOKEN, TOKEN22);
    const pdas = O.deriveOrcaPdas(KINGMAKER, sm.mintA, sm.mintB, 64);
    const b = IX.blessOrcaPool({ baseMint: base2.publicKey, quoteMint: TOROSOL, slotKind: 1, tickSpacing: 64, sqrtPrice: O.Q64, mintA: sm.mintA, mintB: sm.mintB, tokenProgramA: sm.progA, tokenProgramB: sm.progB, feeTier: pdas.feeTier, badgeA: pdas.tokenBadgeA, badgeB: pdas.tokenBadgeB });
    const sim = await simulateIxs([b.instruction], b.signers, 'secondary early');
    assert(extractCustomCode(sim.err, sim.logs) === ERR.NotBlessed, `got ${extractCustomCode(sim.err, sim.logs)}`);
    return 'custom=6010';
  });
  await test('B06', 'adversarial: bless_orca_pool random orca_config rejected InvalidProgram', async () => {
    // route must be freshly launched for valid route account; use a throwaway route
    const base3 = await createTestMint(6);
    await sendIxs([IX.launchRoute({ baseMint: base3.publicKey, venue: 2 })], [], 'launch route B6');
    const pdas = O.deriveOrcaPdas(KINGMAKER, base3.publicKey, CENTRAL, 64);
    const randCfg = Keypair.generate().publicKey;
    const b = IX.blessOrcaPool({ baseMint: base3.publicKey, quoteMint: CENTRAL, slotKind: 0, tickSpacing: 64, sqrtPrice: O.Q64, mintA: base3.publicKey, mintB: CENTRAL, tokenProgramA: TOKEN, tokenProgramB: TOKEN22, orcaConfig: randCfg, feeTier: pdas.feeTier, badgeA: pdas.tokenBadgeA, badgeB: pdas.tokenBadgeB });
    const sim = await simulateIxs([b.instruction], b.signers, 'bad cfg');
    assert(extractCustomCode(sim.err, sim.logs) === ERR.InvalidProgram, `got ${extractCustomCode(sim.err, sim.logs)}`);
    return 'custom=6025';
  });
  await test('B07', 'adversarial: bless_orca_pool tick_spacing=0 rejected', async () => {
    const base3 = await createTestMint(6);
    await sendIxs([IX.launchRoute({ baseMint: base3.publicKey, venue: 2 })], [], 'launch route B7');
    const pdas = O.deriveOrcaPdas(KINGMAKER, base3.publicKey, CENTRAL, 0);
    const b = IX.blessOrcaPool({ baseMint: base3.publicKey, quoteMint: CENTRAL, slotKind: 0, tickSpacing: 0, sqrtPrice: O.Q64, mintA: base3.publicKey, mintB: CENTRAL, tokenProgramA: TOKEN, tokenProgramB: TOKEN22, feeTier: pdas.feeTier, badgeA: pdas.tokenBadgeA, badgeB: pdas.tokenBadgeB });
    const sim = await simulateIxs([b.instruction], b.signers, 'ts0');
    assert(extractCustomCode(sim.err, sim.logs) === ERR.InvalidBps, `got ${extractCustomCode(sim.err, sim.logs)}`);
    return 'custom=6003';
  });
  await test('B08', 'adversarial: bless_orca_pool slot_kind=2 rejected', async () => {
    const base3 = await createTestMint(6);
    await sendIxs([IX.launchRoute({ baseMint: base3.publicKey, venue: 2 })], [], 'launch route B8');
    const pdas = O.deriveOrcaPdas(KINGMAKER, base3.publicKey, CENTRAL, 64);
    const b = IX.blessOrcaPool({ baseMint: base3.publicKey, quoteMint: CENTRAL, slotKind: 2, tickSpacing: 64, sqrtPrice: O.Q64, mintA: base3.publicKey, mintB: CENTRAL, tokenProgramA: TOKEN, tokenProgramB: TOKEN22, feeTier: pdas.feeTier, badgeA: pdas.tokenBadgeA, badgeB: pdas.tokenBadgeB });
    const sim = await simulateIxs([b.instruction], b.signers, 'slot2');
    assert(extractCustomCode(sim.err, sim.logs) === ERR.InvalidAccount, `got ${extractCustomCode(sim.err, sim.logs)}`);
    return 'custom=6005';
  });
  await test('B09', 'adversarial: Kingmaker ts=32 (missing fee tier) reaches REAL Orca CPI and fails safely', async () => {
    const base3 = await createTestMint(6);
    await sendIxs([IX.launchRoute({ baseMint: base3.publicKey, venue: 2 })], [], 'launch route B9');
    const pdas = O.deriveOrcaPdas(KINGMAKER, base3.publicKey, CENTRAL, 32);
    const b = IX.blessOrcaPool({ baseMint: base3.publicKey, quoteMint: CENTRAL, slotKind: 0, tickSpacing: 32, sqrtPrice: O.Q64, mintA: base3.publicKey, mintB: CENTRAL, tokenProgramA: TOKEN, tokenProgramB: TOKEN22, feeTier: pdas.feeTier, badgeA: pdas.tokenBadgeA, badgeB: pdas.tokenBadgeB });
    const sim = await simulateIxs([b.instruction], b.signers, 'bad fee tier');
    const invokedOrca = (sim.logs || []).some((l) => l.includes(ORCA.toBase58()));
    assert(!!sim.err && invokedOrca, `expected Orca CPI failure, err=${JSON.stringify(sim.err)}`);
    const r = RouteSchema.read((await getAccount(routePda(base3.publicKey)[0])).data);
    assert(r.blessed_primary === 0, 'route unchanged after failed Orca CPI');
    return `orca invoked and rejected: ${(sim.logs || []).filter((l) => l.includes('failed')).slice(-1)[0] || 'err'}`;
  });

  console.log('\n=== REAL ORCA: CRANK GRAPH EXTEND (all 4 Kingmaker tick spacings from randomness) ===');
  await setTokenAmount(gvCentral, CENTRAL, 100_000_000, TOKEN22);
  await setTokenAmount(cranker.publicKey, CENTRAL, 0, TOKEN22);
  const reqs = [];
  for (let i = 0; i < 4; i++) {
    const rk = Keypair.generate();
    const seed = findSeedWithR0(i);
    reqs.push({ rk, seed, requestId: 7000 + i, idx: i });
    await sendIxs([IX.commitRandomness({ requestKey: rk.publicKey, requestId: 7000 + i, seedHash: hash32(seed), mode: 0 })], [], 'commit entropy');
  }
  const extraRk = Keypair.generate();
  const extraSeed = findSeedWithR0(3);
  await sendIxs([IX.commitRandomness({ requestKey: extraRk.publicKey, requestId: 7100, seedHash: hash32(extraSeed), mode: 0 })], [], 'commit extra');
  await new Promise((r) => setTimeout(r, 700));
  for (const q of reqs) await sendIxs([IX.revealRandomness({ requestKey: q.rk.publicKey, requestId: q.requestId, seed: q.seed })], [], 'reveal entropy');
  await sendIxs([IX.revealRandomness({ requestKey: extraRk.publicKey, requestId: 7100, seed: extraSeed })], [], 'reveal extra');
  record('GE00', 'committed+revealed 5 entropy requests across slots', true, reqs.map((q) => `idx${q.idx}`).join(','));

  const TICK_BY_IDX = [512, 256, 128, 64];
  const createdEdges = [];
  for (const q of reqs) {
    await test(`GE0${q.idx + 1}`, `crank_graph_extend real Orca pool (r0&3=${q.idx} -> ts=${TICK_BY_IDX[q.idx]})`, async () => {
      const base = await createTestMint(6);
      const ts = TICK_BY_IDX[q.idx];
      assert(Number(deriveU64(q.seed, 11) & 3n) === q.idx, 'seed maps to idx');
      const r1 = deriveU64(q.seed, 29);
      const seqBps = 500 + Number(r1 % 501n);
      const gvBeforeAta = await getAccount(graphAta);
      const gvB = tokenBalance(gvBeforeAta);
      const expectedSeed = (gvB * BigInt(seqBps)) / 10000n;
      const expectedTip = (expectedSeed * BigInt(config.graph_crank_tip_bps)) / 10000n;
      const sm = sortMints(base.publicKey, CENTRAL, TOKEN, TOKEN22);
      const o = O.orcaInitPoolAccounts({ orcaConfig: KINGMAKER, mintA: sm.mintA, mintB: sm.mintB, tokenProgramA: sm.progA, tokenProgramB: sm.progB, funder: cranker, tickSpacing: ts });
      const [gvAccC, cfgAccC, gvAtaC, crankerAtaC, randAccC] = await Promise.all([
        getAccount(gvCentral), getAccount(configPda()[0]), getAccount(graphAta), getAccount(crankerAta), getAccount(randomnessPda(q.rk.publicKey)[0]),
      ]);
      const gvC = GraphVaultSchema.read(gvAccC.data), cfgC = ConfigSchema.read(cfgAccC.data);
      const gvBalC = tokenBalance(gvAtaC), crankerBalC = tokenBalance(crankerAtaC);
      const edge = edgePda(base.publicKey, CENTRAL)[0];
      const ixc = IX.crankGraphExtend({
        cranker, requestKey: q.rk.publicKey, randomness: randomnessPda(q.rk.publicKey)[0], quoteMint: CENTRAL, quoteTokenProgram: TOKEN22,
        graphVaultAta: graphAta, crankerQuoteAta: crankerAta, baseMint: base.publicKey, orcaPool: o.pdas.whirlpool, orcaConfig: KINGMAKER,
        remaining: o.accounts, requestId: q.requestId, sqrtPrice: O.Q64, minSeedBps: 500, maxSeedBps: 1000,
      });
      await sendIxs([ixc], [cranker, o.vaultAKp, o.vaultBKp], `graph extend ts=${ts}`);
      const poolAcc = await getAccount(o.pdas.whirlpool);
      assert(poolAcc && poolAcc.owner.equals(ORCA), 'pool owned by Orca');
      const wp = O.parseWhirlpool(poolAcc.data);
      assert(wp.tickSpacing === ts && wp.whirlpoolsConfig.equals(KINGMAKER), `pool ts ${wp.tickSpacing}`);
      assert(wp.tokenMintA.equals(sm.mintA) && wp.tokenMintB.equals(sm.mintB), 'pool mints');
      const edgeAcc = await getAccount(edge);
      assert(edgeAcc && edgeAcc.owner.equals(PROGRAM_ID), 'edge PDA exists');
      const e = GraphEdgeSchema.read(edgeAcc.data);
      assert(e.base_mint.equals(base.publicKey) && e.quote_mint.equals(CENTRAL) && e.orca_pool.equals(o.pdas.whirlpool), 'edge fields');
      assert(e.tick_spacing === ts && e.seed_bps === seqBps, `edge ts/seed_bps ${e.tick_spacing}/${e.seed_bps} exp ${ts}/${seqBps}`);
      assert(e.created_by.equals(cranker.publicKey), 'edge cranker');
      eqBig(e.seed_amount, expectedSeed, 'edge seed_amount');
      assert(Buffer.compare(e.initial_sqrt_price_x64, L.u128le(O.Q64)) === 0, 'edge sqrt price');
      const [gvAccA, cfgAccA, gvAtaA, crankerAtaA, randAccA, poolVaultAAcc, poolVaultBAcc] = await Promise.all([
        getAccount(gvCentral), getAccount(configPda()[0]), getAccount(graphAta), getAccount(crankerAta), getAccount(randomnessPda(q.rk.publicKey)[0]),
        getAccount(wp.tokenVaultA), getAccount(wp.tokenVaultB),
      ]);
      const gvA = GraphVaultSchema.read(gvAccA.data), cfgA = ConfigSchema.read(cfgAccA.data);
      const gvBalA = tokenBalance(gvAtaA), crankerBalA = tokenBalance(crankerAtaA);
      const quoteVaultBal = wp.tokenMintA.equals(CENTRAL) ? tokenBalance(poolVaultAAcc) : tokenBalance(poolVaultBAcc);
      eqBig(quoteVaultBal, expectedSeed, 'real Orca pool quote vault seeded');
      eqBig(gvBalC - gvBalA, expectedSeed + expectedTip, 'graph vault spent seed+tip');
      eqBig(crankerBalA - crankerBalC, expectedTip, 'cranker tip');
      eqBig(gvA.total_spent_extend - gvC.total_spent_extend, expectedSeed, 'gv.total_spent_extend');
      eqBig(gvA.total_crank_tips - gvC.total_crank_tips, expectedTip, 'gv.total_crank_tips');
      eqBig(gvA.edges_created - gvC.edges_created, 1, 'gv.edges_created');
      eqBig(gvA.total_deposited - gvC.total_deposited, 0, 'gv.total_deposited unchanged on spend (no double-count)');
      eqBig(cfgA.total_graph_edges - cfgC.total_graph_edges, 1, 'config.total_graph_edges');
      eqBig(cfgA.total_randomness_consumed - cfgC.total_randomness_consumed, 1, 'config.total_randomness_consumed');
      const rd = RandomnessSchema.read(randAccA.data);
      assert(rd.state === 3 && rd.used_count === 1, 'randomness consumed');
      createdEdges.push({ base, edge, o, ts, seed: q.seed, requestId: q.requestId, rk: q.rk, wp });
      return `pool=${o.pdas.whirlpool.toBase58().slice(0, 8)} ts=${ts} seedBps=${seqBps} seed=${expectedSeed} tip=${expectedTip}`;
    });
  }

  // --- adversarial graph extend ---
  console.log('\n=== ADVERSARIAL GRAPH EXTEND ===');
  const q0 = createdEdges[0];
  await test('GE10', 'adversarial: replay consumed randomness rejected RandomnessUsed', async () => {
    const base = await createTestMint(6);
    const sm = sortMints(base.publicKey, CENTRAL, TOKEN, TOKEN22);
    const o = O.orcaInitPoolAccounts({ orcaConfig: KINGMAKER, mintA: sm.mintA, mintB: sm.mintB, tokenProgramA: sm.progA, tokenProgramB: sm.progB, funder: cranker, tickSpacing: 64 });
    const ixc = IX.crankGraphExtend({ cranker, requestKey: q0.rk.publicKey, randomness: randomnessPda(q0.rk.publicKey)[0], quoteMint: CENTRAL, quoteTokenProgram: TOKEN22, graphVaultAta: graphAta, crankerQuoteAta: crankerAta, baseMint: base.publicKey, orcaPool: o.pdas.whirlpool, orcaConfig: KINGMAKER, remaining: o.accounts, requestId: q0.requestId, sqrtPrice: O.Q64 });
    const sim = await simulateIxs([ixc], [cranker, o.vaultAKp, o.vaultBKp], 'replay');
    const code = extractCustomCode(sim.err, sim.logs);
    assert(!!sim.err && code === ERR.RandomnessUsed, `got ${code} ${JSON.stringify(sim.err)} logs=${(sim.logs || []).slice(-4).join(' | ')}`);
    return 'custom=6014';
  });
  const randCfg = Keypair.generate().publicKey;
  await test('GE11', 'adversarial: unnamed Orca config rejected InvalidProgram before CPI', async () => {
    const base = await createTestMint(6);
    const sm = sortMints(base.publicKey, CENTRAL, TOKEN, TOKEN22);
    const o = O.orcaInitPoolAccounts({ orcaConfig: randCfg, mintA: sm.mintA, mintB: sm.mintB, tokenProgramA: sm.progA, tokenProgramB: sm.progB, funder: cranker, tickSpacing: 64 });
    const rem = o.accounts.slice(); rem[0] = mk(randCfg);
    const ixc = IX.crankGraphExtend({ cranker, requestKey: q0.rk.publicKey, randomness: randomnessPda(q0.rk.publicKey)[0], quoteMint: CENTRAL, quoteTokenProgram: TOKEN22, graphVaultAta: graphAta, crankerQuoteAta: crankerAta, baseMint: base.publicKey, orcaPool: o.pdas.whirlpool, orcaConfig: randCfg, remaining: rem, requestId: q0.requestId, sqrtPrice: O.Q64 });
    const sim = await simulateIxs([ixc], [cranker, o.vaultAKp, o.vaultBKp], 'badcfg');
    const code = extractCustomCode(sim.err, sim.logs);
    assert(!!sim.err && code === ERR.InvalidProgram, `got ${code} ${JSON.stringify(sim.err)} logs=${(sim.logs || []).slice(-4).join(' | ')}`);
    return 'custom=6025';
  });
  await expectErr('GE12', 'adversarial: min_seed_bps < 100 rejected', [IX.crankGraphExtend({
    cranker, requestKey: q0.rk.publicKey, randomness: randomnessPda(q0.rk.publicKey)[0], quoteMint: CENTRAL, quoteTokenProgram: TOKEN22, graphVaultAta: graphAta, crankerQuoteAta: crankerAta, baseMint: Keypair.generate().publicKey, orcaPool: Keypair.generate().publicKey, orcaConfig: KINGMAKER, remaining: [], requestId: 1, sqrtPrice: O.Q64, minSeedBps: 99, maxSeedBps: 1000,
  })], [cranker], 'InvalidBps');
  await expectErr('GE13', 'adversarial: max_seed_bps > 3000 rejected', [IX.crankGraphExtend({
    cranker, requestKey: q0.rk.publicKey, randomness: randomnessPda(q0.rk.publicKey)[0], quoteMint: CENTRAL, quoteTokenProgram: TOKEN22, graphVaultAta: graphAta, crankerQuoteAta: crankerAta, baseMint: Keypair.generate().publicKey, orcaPool: Keypair.generate().publicKey, orcaConfig: KINGMAKER, remaining: [], requestId: 1, sqrtPrice: O.Q64, minSeedBps: 500, maxSeedBps: 3001,
  })], [cranker], 'InvalidBps');
  await test('GE14', 'adversarial: commit-reveal committed but NOT revealed in same tx rejected RandomnessNotReady', async () => {
    const base = await createTestMint(6);
    const sm = sortMints(base.publicKey, CENTRAL, TOKEN, TOKEN22);
    const o = O.orcaInitPoolAccounts({ orcaConfig: KINGMAKER, mintA: sm.mintA, mintB: sm.mintB, tokenProgramA: sm.progA, tokenProgramB: sm.progB, funder: cranker, tickSpacing: 64 });
    const rk = Keypair.generate();
    const seed = findSeedWithR0(0);
    const commit = IX.commitRandomness({ requestKey: rk.publicKey, requestId: 9999, seedHash: hash32(seed), mode: 0 });
    await sendIxs([commit], [], 'commit unrevealed');
    const ixc = IX.crankGraphExtend({ cranker, requestKey: rk.publicKey, randomness: randomnessPda(rk.publicKey)[0], quoteMint: CENTRAL, quoteTokenProgram: TOKEN22, graphVaultAta: graphAta, crankerQuoteAta: crankerAta, baseMint: base.publicKey, orcaPool: o.pdas.whirlpool, orcaConfig: KINGMAKER, remaining: o.accounts, requestId: 9999, sqrtPrice: O.Q64 });
    const sim = await simulateIxs([ixc], [cranker, o.vaultAKp, o.vaultBKp], 'unrevealed');
    const code = extractCustomCode(sim.err, sim.logs);
    assert(!!sim.err && code === ERR.RandomnessNotReady, `got ${code} ${JSON.stringify(sim.err)} logs=${(sim.logs || []).slice(-4).join(' | ')}`);
    return 'custom=6013';
  });
  await test('GE15', 'adversarial: Switchboard committed but NOT fulfilled rejected VrfNotFulfilled', async () => {
    const base = await createTestMint(6);
    const sm = sortMints(base.publicKey, CENTRAL, TOKEN, TOKEN22);
    const o = O.orcaInitPoolAccounts({ orcaConfig: KINGMAKER, mintA: sm.mintA, mintB: sm.mintB, tokenProgramA: sm.progA, tokenProgramB: sm.progB, funder: cranker, tickSpacing: 64 });
    const rk = Keypair.generate();
    const sbKey = Keypair.generate().publicKey;
    const commit = IX.commitRandomness({ requestKey: rk.publicKey, requestId: 9998, seedHash: Buffer.alloc(32), mode: 1, vrfAccount: sbKey });
    await sendIxs([commit], [], 'commit unfulfilled');
    const ixc = IX.crankGraphExtend({ cranker, requestKey: rk.publicKey, randomness: randomnessPda(rk.publicKey)[0], quoteMint: CENTRAL, quoteTokenProgram: TOKEN22, graphVaultAta: graphAta, crankerQuoteAta: crankerAta, baseMint: base.publicKey, orcaPool: o.pdas.whirlpool, orcaConfig: KINGMAKER, remaining: o.accounts, requestId: 9998, sqrtPrice: O.Q64 });
    const sim = await simulateIxs([ixc], [cranker, o.vaultAKp, o.vaultBKp], 'unfulfilled');
    const code = extractCustomCode(sim.err, sim.logs);
    assert(!!sim.err && code === ERR.VrfNotFulfilled, `got ${code} ${JSON.stringify(sim.err)} logs=${(sim.logs || []).slice(-4).join(' | ')}`);
    return 'custom=6016';
  });
  await test('GE16', 'adversarial: insufficient graph vault balance rejected InsufficientGraphVault', async () => {
    const balBefore = tokenBalance(await getAccount(graphAta));
    await setTokenAmount(gvCentral, CENTRAL, 1, TOKEN22);
    try {
      const base = await createTestMint(6);
      const sm = sortMints(base.publicKey, CENTRAL, TOKEN, TOKEN22);
      const o = O.orcaInitPoolAccounts({ orcaConfig: KINGMAKER, mintA: sm.mintA, mintB: sm.mintB, tokenProgramA: sm.progA, tokenProgramB: sm.progB, funder: cranker, tickSpacing: 64 });
      const ixc = IX.crankGraphExtend({ cranker, requestKey: extraRk.publicKey, randomness: randomnessPda(extraRk.publicKey)[0], quoteMint: CENTRAL, quoteTokenProgram: TOKEN22, graphVaultAta: graphAta, crankerQuoteAta: crankerAta, baseMint: base.publicKey, orcaPool: o.pdas.whirlpool, orcaConfig: KINGMAKER, remaining: o.accounts, requestId: 7100, sqrtPrice: O.Q64, minSeedBps: 500, maxSeedBps: 1000 });
      const sim = await simulateIxs([ixc], [cranker, o.vaultAKp, o.vaultBKp], 'drain');
      const code = extractCustomCode(sim.err, sim.logs);
      assert(!!sim.err && code === ERR.InsufficientGraphVault, `got ${code} ${JSON.stringify(sim.err)} logs=${(sim.logs || []).slice(-4).join(' | ')}`);
      return 'custom=6026';
    } finally {
      await setTokenAmount(gvCentral, CENTRAL, Number(balBefore), TOKEN22);
    }
  });
  await test('GE17', 'adversarial: paused composer blocks crank_graph_extend', async () => {
    const c = ConfigSchema.read((await getAccount(configPda()[0])).data);
    await sendIxs([IX.setConfig({ graphCrankTipBps: c.graph_crank_tip_bps, arbFeeBps: c.arb_fee_bps, maxSlippageBps: c.max_slippage_bps, paused: 1 })], [], 'pause');
    try {
      const base = await createTestMint(6);
      const sm = sortMints(base.publicKey, CENTRAL, TOKEN, TOKEN22);
      const o = O.orcaInitPoolAccounts({ orcaConfig: KINGMAKER, mintA: sm.mintA, mintB: sm.mintB, tokenProgramA: sm.progA, tokenProgramB: sm.progB, funder: cranker, tickSpacing: 64 });
      const ixc = IX.crankGraphExtend({ cranker, requestKey: q0.rk.publicKey, randomness: randomnessPda(q0.rk.publicKey)[0], quoteMint: CENTRAL, quoteTokenProgram: TOKEN22, graphVaultAta: graphAta, crankerQuoteAta: crankerAta, baseMint: base.publicKey, orcaPool: o.pdas.whirlpool, orcaConfig: KINGMAKER, remaining: o.accounts, requestId: q0.requestId, sqrtPrice: O.Q64 });
      const sim = await simulateIxs([ixc], [cranker, o.vaultAKp, o.vaultBKp], 'paused');
      const code = extractCustomCode(sim.err, sim.logs);
      assert(!!sim.err && code === ERR.Paused, `got ${code} ${JSON.stringify(sim.err)} logs=${(sim.logs || []).slice(-4).join(' | ')}`);
      return 'custom=6009';
    } finally {
      const c2 = ConfigSchema.read((await getAccount(configPda()[0])).data);
      await sendIxs([IX.setConfig({ graphCrankTipBps: c2.graph_crank_tip_bps, arbFeeBps: c2.arb_fee_bps, maxSlippageBps: c2.max_slippage_bps, paused: 0 })], [], 'unpause');
    }
  });
}

(async () => {
  try { await main(); }
  catch (e) { console.error('FATAL in phase2:', e); record('FATAL', 'phase2 aborted', false, String(e.stack || e).slice(0, 1200)); }
  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  console.log(`\n=== PHASE2 SUMMARY: ${passed} passed, ${failed} failed (${results.length} checks) ===`);
  const outPath = path.join(__dirname, 'uat_phase2_report.json');
  fs.writeFileSync(outPath, JSON.stringify({ ts: new Date().toISOString(), phase: 2, passed, failed, results }, null, 2));
  console.log('report:', outPath);
  process.exit(failed ? 1 : 0);
})();
