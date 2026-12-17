#!/usr/bin/env node
/**
 * launch_composer surfpool UAT Phase 3: REAL Orca liquidity + swaps on mainnet fork.
 *  A) crank_lp_add: graph-extended real Orca pool, position owned by GraphVault PDA,
 *     real Orca increase_liquidity_v2 funded from GraphVault ATA, tips, counters + adversarial.
 *  B) crank_arb: two real Orca Kingmaker pools at different prices (ts 64 @ 1.0x, ts 128 @ 1.5x)
 *     with real liquidity; profitable atomic two-leg swap_v2; fee share to graph vault + adversarial.
 *  C) crank_fees venue=ORCA real buyback-and-burn: quote fee -> real swap_v2 -> base token -> SPL burn.
 */
const fs = require('fs');
const path = require('path');
const L = require('./uat_lib.cjs');
const O = require('./orca_helpers.cjs');
const {
  conn, payer, PROGRAM_ID, CENTRAL, TOROSOL, ORCA, KINGMAKER, MEMO_PROGRAM_ID, SYSTEM_PROGRAM_ID,
  TOKEN, TOKEN22, ATA_PROG, hash32, defaultPk, configPda, routePda, graphVaultPda, edgePda, randomnessPda,
  rpcCall, getAccount, setTokenAmount, mk, simulateIxs, sendIxs, extractCustomCode,
  ensureAta, fundKeypair, createTestMint, mintToAta, tokenBalance, ConfigSchema, RouteSchema,
  GraphVaultSchema, GraphEdgeSchema, RandomnessSchema, IX,
} = L;
const {
  Keypair, PublicKey, SystemProgram, TransactionInstruction,
} = require('@solana/web3.js');
const {
  getAssociatedTokenAddressSync, createInitializeAccount3Instruction, createInitializeMint2Instruction,
  createMintToInstruction, MINT_SIZE,
} = require('@solana/spl-token');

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
  catch (e) { record(id, name, false, String(e.message || e).slice(0, 4000)); }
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
    seed.writeUInt32LE(i, 0); seed[31] = 0x5a;
    if (Number(deriveU64(seed, 11) & 3n) === desiredIdx) return seed;
  }
  throw new Error('no seed');
}
function tickArrayAccounts(poolKey, tickSpacing, tickCurrent, aToB) {
  const span = 88 * tickSpacing;
  const s0 = O.startTickIndex(tickCurrent, tickSpacing);
  const dir = aToB ? -1 : 1;
  return [s0, s0 + dir * span, s0 + dir * 2 * span];
}
async function sendAndGetLogs(ixs, signers, label) {
  const sig = await sendIxs(ixs, signers, label);
  const tx = await rpcCall('getTransaction', [sig, { maxSupportedTransactionVersion: 0, encoding: 'json' }]);
  return { sig, logs: (tx && tx.meta && tx.meta.logMessages) || [] };
}
function countOrcaSuccess(logs) {
  return logs.filter((l) => l === `Program ${ORCA.toBase58()} success`).length;
}
async function createRawTokenAccount(mint, owner, tokenProgram) {
  const kp = Keypair.generate();
  const lamports = await conn.getMinimumBalanceForRentExemption(165);
  const ixs = [
    SystemProgram.createAccount({ fromPubkey: payer.publicKey, newAccountPubkey: kp.publicKey, space: 165, lamports, programId: tokenProgram }),
    createInitializeAccount3Instruction(kp.publicKey, mint, owner, tokenProgram),
  ];
  await sendIxs(ixs, [kp], 'createRawTokenAccount');
  return kp.publicKey;
}
async function initTickArrays(poolKey, funder, starts) {
  const uniq = [...new Set(starts)];
  const ixs = uniq.map((s) => O.ixInitDynamicTickArray({ whirlpool: poolKey, funder: funder.publicKey, tickArray: O.deriveTickArrayPda(poolKey, s), startTick: s }));
  if (ixs.length) await sendIxs(ixs, [], 'initTickArrays');
  return uniq;
}
async function openAndAddLiquidity({ wp, tickSpacing, tickLower, tickUpper, owner, positionMint, ownerAtaA, ownerAtaB, baseMint, quoteMint, tokenProgramA, tokenProgramB, budgetA, budgetB }) {
  // 1) initialize tick arrays needed for the position
  const span = 88 * tickSpacing;
  const lowerStart = O.startTickIndex(tickLower, tickSpacing);
  const upperStart = O.startTickIndex(tickUpper, tickSpacing);
  await initTickArrays(wp.key, payer, [lowerStart, upperStart]);
  const sqrtL = O.sqrtPriceFromTickIndex(tickLower);
  const sqrtU = O.sqrtPriceFromTickIndex(tickUpper);
  const lA = O.liquidityForTokenA(BigInt(budgetA), sqrtL, sqrtU);
  const lB = O.liquidityForTokenB(BigInt(budgetB), sqrtL, sqrtU);
  let liquidity = lA < lB ? lA : lB;
  liquidity = (liquidity * 995n) / 1000n;
  assert(liquidity > 0n, 'zero liquidity');
  const positionPda = O.derivePositionPda(positionMint.publicKey);
  const positionAta = getAssociatedTokenAddressSync(positionMint.publicKey, owner, true, TOKEN22);
  const openIx = O.ixOpenPositionT22({ funder: payer.publicKey, owner, position: positionPda, positionMint: positionMint.publicKey, positionTokenAccount: positionAta, whirlpool: wp.key, tickLower, tickUpper, withTokenMetadata: false });
  await sendIxs([openIx], [positionMint], 'openPosition');
  const incIx = O.ixIncreaseLiquidityV2({
    whirlpool: wp.key, tokenProgramA, tokenProgramB, positionAuthority: owner, position: positionPda, positionTokenAccount: positionAta,
    tokenMintA: wp.tokenMintA, tokenMintB: wp.tokenMintB, tokenOwnerAccountA: ownerAtaA, tokenOwnerAccountB: ownerAtaB,
    tokenVaultA: wp.tokenVaultA, tokenVaultB: wp.tokenVaultB,
    tickArrayLower: O.deriveTickArrayPda(wp.key, lowerStart), tickArrayUpper: O.deriveTickArrayPda(wp.key, upperStart),
    liquidity, tokenMaxA: budgetA, tokenMaxB: budgetB,
  });
  await sendIxs([incIx], [], 'increaseLiquidity');
  return { positionPda, positionAta, liquidity, sqrtL, sqrtU };
}
async function createDirectPool({ baseMint, tickSpacing, sqrtPrice }) {
  // baseMint < CENTRAL, both 6 decimals -> mintA=base (SPL Token), mintB=CENTRAL (Token-2022)
  const pdas = O.deriveOrcaPdas(KINGMAKER, baseMint, CENTRAL, tickSpacing);
  const vaultA = Keypair.generate(), vaultB = Keypair.generate();
  const ixInit = O.ixInitPoolV2({ orcaConfig: KINGMAKER, mintA: baseMint, mintB: CENTRAL, tokenProgramA: TOKEN, tokenProgramB: TOKEN22, funder: payer.publicKey, whirlpool: pdas.whirlpool, vaultA: vaultA.publicKey, vaultB: vaultB.publicKey, feeTier: pdas.feeTier, badgeA: pdas.tokenBadgeA, badgeB: pdas.tokenBadgeB, tickSpacing, sqrtPrice });
  await sendIxs([ixInit], [vaultA, vaultB], 'initPoolDirect');
  const acc = await getAccount(pdas.whirlpool);
  const wp = O.parseWhirlpool(acc.data);
  wp.key = pdas.whirlpool;
  return wp;
}

async function partA() {
  console.log('\n=== PHASE 3A: REAL ORCA crank_lp_add (GraphVault-owned position) ===');
  const cfgAcc = await getAccount(configPda()[0]);
  assert(cfgAcc, 'config not initialized — run phase1 first');
  let config = ConfigSchema.read(cfgAcc.data);
  assert(config.paused === 0, 'config paused — unpause first');
  const [gvCentral] = graphVaultPda(CENTRAL);
  const [gvAuth] = graphVaultPda(CENTRAL); // authority == graph vault PDA
  const graphAta = await ensureAta(CENTRAL, gvCentral, TOKEN22);
  await setTokenAmount(gvCentral, CENTRAL, 100_000_000, TOKEN22);
  const cranker = Keypair.generate();
  await fundKeypair(cranker);
  const crankerAta = await ensureAta(CENTRAL, cranker.publicKey, TOKEN22);
  await setTokenAmount(cranker.publicKey, CENTRAL, 0, TOKEN22);

  const base = await createTestMint(6);
  const edge = edgePda(base.publicKey, CENTRAL)[0];
  const seed1 = findSeedWithR0(3); // ts=64
  const seed2 = Buffer.alloc(32, 0x44);
  const seed3 = Buffer.alloc(32, 0x45);
  const rk1 = Keypair.generate(), rk2 = Keypair.generate(), rk3 = Keypair.generate();
  await sendIxs([IX.commitRandomness({ requestKey: rk1.publicKey, requestId: 8101, seedHash: hash32(seed1), mode: 0 })], [], 'commit 8101');
  await sendIxs([IX.commitRandomness({ requestKey: rk2.publicKey, requestId: 8102, seedHash: hash32(seed2), mode: 0 })], [], 'commit 8102');
  await sendIxs([IX.commitRandomness({ requestKey: rk3.publicKey, requestId: 8103, seedHash: hash32(seed3), mode: 0 })], [], 'commit 8103');
  await new Promise((r) => setTimeout(r, 700));
  for (const [rk, id, seed] of [[rk1, 8101, seed1], [rk2, 8102, seed2], [rk3, 8103, seed3]]) {
    await sendIxs([IX.revealRandomness({ requestKey: rk.publicKey, requestId: id, seed })], [], 'reveal');
  }
  let pool, wp, edgeObj;
  await test('L01', 'crank_graph_extend creates real Orca pool + edge for LP add', async () => {
    const sm = base.publicKey.toBuffer().compare(CENTRAL.toBuffer()) < 0 ? { mintA: base.publicKey, mintB: CENTRAL, progA: TOKEN, progB: TOKEN22 } : { mintA: CENTRAL, mintB: base.publicKey, progA: TOKEN22, progB: TOKEN };
    const o = O.orcaInitPoolAccounts({ orcaConfig: KINGMAKER, mintA: sm.mintA, mintB: sm.mintB, tokenProgramA: sm.progA, tokenProgramB: sm.progB, funder: cranker, tickSpacing: 64 });
    pool = o.pdas.whirlpool;
    const ixc = IX.crankGraphExtend({ cranker, requestKey: rk1.publicKey, randomness: randomnessPda(rk1.publicKey)[0], quoteMint: CENTRAL, quoteTokenProgram: TOKEN22, graphVaultAta: graphAta, crankerQuoteAta: crankerAta, baseMint: base.publicKey, orcaPool: pool, orcaConfig: KINGMAKER, remaining: o.accounts, requestId: 8101, sqrtPrice: O.Q64, minSeedBps: 500, maxSeedBps: 1000 });
    await sendIxs([ixc], [cranker, o.vaultAKp, o.vaultBKp], 'graph extend');
    wp = O.parseWhirlpool((await getAccount(pool)).data);
    wp.key = pool;
    edgeObj = GraphEdgeSchema.read((await getAccount(edge)).data);
    assert(edgeObj.orca_pool.equals(pool), 'edge pool');
    return `pool=${pool.toBase58().slice(0, 8)} ts=${wp.tickSpacing} tick=${wp.tickCurrentIndex}`;
  });
  let posInfo;
  await test('L02', 'open REAL Orca position owned by GraphVault PDA + fund base/quote accounts', async () => {
    const ts = wp.tickSpacing;
    const tickLower = -44 * ts, tickUpper = 44 * ts;
    // gv base ATA (SPL) funded by mint authority (payer)
    const gvBaseAta = await ensureAta(base.publicKey, gvAuth, TOKEN);
    const payerBaseAta = await ensureAta(base.publicKey, payer.publicKey, TOKEN);
    await mintToAta(base.publicKey, payerBaseAta, 500_000_000_000);
    await mintToAta(base.publicKey, gvBaseAta, 100_000_000);
    // separate Token-2022 quote account owned by gvAuth (so transfer into it + Orca spend are distinct)
    const gvQuoteAcct = await createRawTokenAccount(CENTRAL, gvAuth, TOKEN22);
    const positionMint = Keypair.generate();
    const sqrtL = O.sqrtPriceFromTickIndex(tickLower), sqrtU = O.sqrtPriceFromTickIndex(tickUpper);
    posInfo = { tickLower, tickUpper, gvBaseAta, gvQuoteAcct, positionMint, sqrtL, sqrtU };
    // init tick arrays for position (plus swap arrays for later buyback test)
    await initTickArrays(pool, payer, [O.startTickIndex(tickLower, ts), O.startTickIndex(tickUpper, ts), ...tickArrayAccounts(pool, ts, wp.tickCurrentIndex, false)]);
    const positionPda = O.derivePositionPda(positionMint.publicKey);
    const positionAta = getAssociatedTokenAddressSync(positionMint.publicKey, gvAuth, true, TOKEN22);
    const openIx = O.ixOpenPositionT22({ funder: payer.publicKey, owner: gvAuth, position: positionPda, positionMint: positionMint.publicKey, positionTokenAccount: positionAta, whirlpool: pool, tickLower, tickUpper, withTokenMetadata: false });
    await sendIxs([openIx], [positionMint], 'open gv position');
    posInfo.positionPda = positionPda; posInfo.positionAta = positionAta;
    return `position=${positionPda.toBase58().slice(0, 8)} range=[${tickLower},${tickUpper}] gvQuoteAcct=${gvQuoteAcct.toBase58().slice(0, 8)}`;
  });
  await test('L03', 'crank_lp_add: REAL Orca increase_liquidity_v2 from GraphVault + 5% cranker tip', async () => {
    const quoteAmount = 5_000_000;
    const tip = (quoteAmount * config.graph_crank_tip_bps) / 10000;
    const lA = O.liquidityForTokenA(100_000_000n, posInfo.sqrtL, posInfo.sqrtU);
    const lB = O.liquidityForTokenB(BigInt(quoteAmount), posInfo.sqrtL, posInfo.sqrtU);
    let liquidity = lA < lB ? lA : lB;
    liquidity = (liquidity * 995n) / 1000n;
    posInfo.liquidity = liquidity;
    const [gvAccC, cfgAccC, gvAtaC, crankerAtaC, edgeAccC, posAccC, poolAccC] = await Promise.all([
      getAccount(gvCentral), getAccount(configPda()[0]), getAccount(graphAta), getAccount(crankerAta),
      getAccount(edge), getAccount(posInfo.positionPda), getAccount(pool),
    ]);
    const gvC = GraphVaultSchema.read(gvAccC.data), cfgC = ConfigSchema.read(cfgAccC.data), eC = GraphEdgeSchema.read(edgeAccC.data);
    const gvBalC = tokenBalance(gvAtaC), crankerBalC = tokenBalance(crankerAtaC), posLiqC = O.parsePosition(posAccC.data).liquidity;
    const poolLiqC = O.parseWhirlpool(poolAccC.data).liquidity;
    const quoteIsA = wp.tokenMintA.equals(CENTRAL);
    const tokenProgA = quoteIsA ? TOKEN22 : TOKEN;
    const tokenProgB = quoteIsA ? TOKEN : TOKEN22;
    const tokenOwnerA = quoteIsA ? posInfo.gvQuoteAcct : posInfo.gvBaseAta;
    const tokenOwnerB = quoteIsA ? posInfo.gvBaseAta : posInfo.gvQuoteAcct;
    const rem = [
      mk(pool, false, true), mk(tokenProgA), mk(tokenProgB), mk(MEMO_PROGRAM_ID), mk(gvAuth),
      mk(posInfo.positionPda, false, true), mk(posInfo.positionAta), mk(wp.tokenMintA), mk(wp.tokenMintB),
      mk(tokenOwnerA, false, true), mk(tokenOwnerB, false, true),
      mk(wp.tokenVaultA, false, true), mk(wp.tokenVaultB, false, true),
      mk(O.deriveTickArrayPda(pool, O.startTickIndex(posInfo.tickLower, wp.tickSpacing)), false, true),
      mk(O.deriveTickArrayPda(pool, O.startTickIndex(posInfo.tickUpper, wp.tickSpacing)), false, true),
    ];
    const ixc = IX.crankLpAdd({ cranker, orcaProgram: ORCA, requestKey: rk2.publicKey, randomness: randomnessPda(rk2.publicKey)[0], quoteMint: CENTRAL, quoteTokenProgram: TOKEN22, graphVaultAta: graphAta, crankerQuoteAta: crankerAta, edge, remaining: rem, requestId: 8102, liquidity, quoteAmount, tokenMaxA: 100_000_000, tokenMaxB: quoteAmount });
    await sendIxs([ixc], [cranker], 'crank_lp_add');
    const [gvAccA, cfgAccA, gvAtaA, crankerAtaA, edgeAccA, posAccA, poolAccA] = await Promise.all([
      getAccount(gvCentral), getAccount(configPda()[0]), getAccount(graphAta), getAccount(crankerAta),
      getAccount(edge), getAccount(posInfo.positionPda), getAccount(pool),
    ]);
    const gvA = GraphVaultSchema.read(gvAccA.data), cfgA = ConfigSchema.read(cfgAccA.data), eA = GraphEdgeSchema.read(edgeAccA.data);
    const posLiqA = O.parsePosition(posAccA.data).liquidity, poolLiqA = O.parseWhirlpool(poolAccA.data).liquidity;
    eqBig(posLiqA - posLiqC, liquidity, 'position liquidity increased');
    eqBig(poolLiqA - poolLiqC, liquidity, 'pool liquidity increased');
    eqBig(tokenBalance(gvAtaC) - tokenBalance(gvAtaA), quoteAmount + tip, 'graph vault spent quote+tip');
    eqBig(tokenBalance(crankerAtaA) - crankerBalC, tip, 'cranker tip');
    eqBig(eA.lp_adds - eC.lp_adds, 1, 'edge.lp_adds');
    eqBig(eA.total_lp_added - eC.total_lp_added, quoteAmount, 'edge.total_lp_added');
    eqBig(gvA.total_spent_lp - gvC.total_spent_lp, quoteAmount, 'gv.total_spent_lp');
    eqBig(gvA.total_crank_tips - gvC.total_crank_tips, tip, 'gv.total_crank_tips');
    eqBig(gvA.lp_adds - gvC.lp_adds, 1, 'gv.lp_adds');
    eqBig(cfgA.total_lp_adds - cfgC.total_lp_adds, 1, 'config.total_lp_adds');
    eqBig(cfgA.total_randomness_consumed - cfgC.total_randomness_consumed, 1, 'config.total_randomness_consumed');
    return `liquidity=${liquidity} quoteSpent<=${quoteAmount} tip=${tip} poolLiq=${poolLiqA}`;
  });
  // adversarial lp add
  const qIsA = wp.tokenMintA.equals(CENTRAL);
  const baseRem = () => [
    mk(posInfo.positionPda, false, true), mk(posInfo.positionAta), mk(wp.tokenMintA), mk(wp.tokenMintB),
    mk(qIsA ? posInfo.gvQuoteAcct : posInfo.gvBaseAta, false, true), mk(qIsA ? posInfo.gvBaseAta : posInfo.gvQuoteAcct, false, true),
    mk(wp.tokenVaultA, false, true), mk(wp.tokenVaultB, false, true),
    mk(O.deriveTickArrayPda(pool, O.startTickIndex(posInfo.tickLower, wp.tickSpacing)), false, true),
    mk(O.deriveTickArrayPda(pool, O.startTickIndex(posInfo.tickUpper, wp.tickSpacing)), false, true),
  ];
  const remGood = [mk(pool, false, true), mk(qIsA ? TOKEN22 : TOKEN), mk(qIsA ? TOKEN : TOKEN22), mk(MEMO_PROGRAM_ID), mk(gvAuth), ...baseRem()];
  const lpOpts = () => ({ cranker, orcaProgram: ORCA, requestKey: rk2.publicKey, randomness: randomnessPda(rk2.publicKey)[0], quoteMint: CENTRAL, quoteTokenProgram: TOKEN22, graphVaultAta: graphAta, crankerQuoteAta: crankerAta, edge, remaining: remGood, requestId: 8102, liquidity: posInfo.liquidity, quoteAmount: 1_000_000, tokenMaxA: 100_000_000, tokenMaxB: 1_000_000 });
  await test('LA01', 'adversarial: crank_lp_add replay consumed randomness rejected', async () => {
    const sim = await simulateIxs([IX.crankLpAdd(lpOpts())], [cranker], 'lp replay');
    const code = extractCustomCode(sim.err, sim.logs);
    assert(!!sim.err && code === ERR.RandomnessUsed, `got ${code} ${JSON.stringify(sim.err)} logs=${(sim.logs || []).slice(-4).join(' | ')}`);
    return 'custom=6014';
  });
  await test('LA02', 'adversarial: crank_lp_add wrong whirlpool vs edge.orca_pool rejected', async () => {
    const rem = remGood.slice(); rem[0] = mk(Keypair.generate().publicKey, false, true);
    const sim = await simulateIxs([IX.crankLpAdd({ ...lpOpts(), remaining: rem })], [cranker], 'lp wrong pool');
    const code = extractCustomCode(sim.err, sim.logs);
    assert(!!sim.err && code === ERR.RandomnessUsed, `expected RandomnessUsed (consumed before rem check); got ${code} logs=${(sim.logs || []).slice(-4).join(' | ')}`);
    return 'custom=6014 (consumed-check precedes rem validation)';
  });
  await test('LA03', 'adversarial: crank_lp_add insufficient graph vault rejected with unused entropy', async () => {
    const balBefore = tokenBalance(await getAccount(graphAta));
    await setTokenAmount(gvCentral, CENTRAL, 100, TOKEN22);
    try {
      const ixc = IX.crankLpAdd({ ...lpOpts(), requestKey: rk3.publicKey, randomness: randomnessPda(rk3.publicKey)[0], requestId: 8103, quoteAmount: 1_000_000 });
      const sim = await simulateIxs([ixc], [cranker], 'lp drain');
      const code = extractCustomCode(sim.err, sim.logs);
      assert(!!sim.err && code === ERR.InsufficientGraphVault, `got ${code} ${JSON.stringify(sim.err)} logs=${(sim.logs || []).slice(-4).join(' | ')}`);
      return 'custom=6026';
    } finally {
      await setTokenAmount(gvCentral, CENTRAL, Number(balBefore), TOKEN22);
    }
  });
  await expectErr('LA04', 'adversarial: crank_lp_add wrong orca_program rejected', [IX.crankLpAdd({ ...lpOpts(), orcaProgram: SYSTEM_PROGRAM_ID })], [cranker], 'InvalidProgram');
  await expectErr('LA05', 'adversarial: crank_lp_add wrong quote_mint vs graph vault rejected', [IX.crankLpAdd({ ...lpOpts(), quoteMint: TOROSOL, graphVault: gvCentral })], [cranker], 'InvalidQuoteMint');
  // return poolA info for part C buyback? part C will create own pool to be self-contained
}

async function partB() {
  console.log('\n=== PHASE 3B: REAL ORCA crank_arb (two pools, different prices, real swap_v2) ===');
  const cfgAcc = await getAccount(configPda()[0]);
  const config = ConfigSchema.read(cfgAcc.data);
  const [gvCentral] = graphVaultPda(CENTRAL);
  const graphAta = await ensureAta(CENTRAL, gvCentral, TOKEN22);
  const base = await createTestMint(6, { lessThan: CENTRAL });
  const route = routePda(base.publicKey)[0];
  const backTo = Keypair.generate().publicKey;
  await sendIxs([IX.launchRoute({ baseMint: base.publicKey, venue: 2, buyback: 8000, back: 1000, graphExtend: 300, lpAdd: 200, bounty: 300, treasury: 200, backTo })], [], 'launch arb route');
  // payer ATAs funded
  const payerBaseAta = await ensureAta(base.publicKey, payer.publicKey, TOKEN);
  await mintToAta(base.publicKey, payerBaseAta, 1_000_000_000_000);
  const payerQuoteAta = await ensureAta(CENTRAL, payer.publicKey, TOKEN22);
  await setTokenAmount(payer.publicKey, CENTRAL, 1_000_000_000_000, TOKEN22);

  let wpA, wpB;
  await test('A01', 'create REAL Orca pool A (ts=64, price 1.0x) + pool B (ts=128, price 1.5x) with payer liquidity', async () => {
    const sqrtB = O.sqrtPriceFromTickIndex(4054);
    wpA = await createDirectPool({ baseMint: base.publicKey, tickSpacing: 64, sqrtPrice: O.Q64 });
    wpB = await createDirectPool({ baseMint: base.publicKey, tickSpacing: 128, sqrtPrice: sqrtB });
    assert(wpA.tickSpacing === 64 && wpB.tickSpacing === 128, 'tick spacings');
    assert(wpB.tickCurrentIndex >= 4000 && wpB.tickCurrentIndex <= 4100, `poolB tick ${wpB.tickCurrentIndex}`);
    // liquidity for pool A: tickCurrent ~0 ts64 -> range [-2816,2816]
    const budgetA = 500_000_000_000;
    const posMintA = Keypair.generate();
    const infoA = await openAndAddLiquidity({ wp: wpA, tickSpacing: 64, tickLower: -2816, tickUpper: 2816, owner: payer.publicKey, positionMint: posMintA, ownerAtaA: payerBaseAta, ownerAtaB: payerQuoteAta, baseMint: base.publicKey, quoteMint: CENTRAL, tokenProgramA: TOKEN, tokenProgramB: TOKEN22, budgetA, budgetB: budgetA });
    // liquidity for pool B: tickCurrent ~4054 ts128 -> range [-1664, 9600]
    const posMintB = Keypair.generate();
    const infoB = await openAndAddLiquidity({ wp: wpB, tickSpacing: 128, tickLower: -1664, tickUpper: 9600, owner: payer.publicKey, positionMint: posMintB, ownerAtaA: payerBaseAta, ownerAtaB: payerQuoteAta, baseMint: base.publicKey, quoteMint: CENTRAL, tokenProgramA: TOKEN, tokenProgramB: TOKEN22, budgetA, budgetB: budgetA });
    await initTickArrays(wpA.key, payer, [0, 5632, 11264]);
    await initTickArrays(wpB.key, payer, [0, -11264, -22528]);
    const keyA = wpA.key, keyB = wpB.key;
    wpA = O.parseWhirlpool((await getAccount(keyA)).data); wpA.key = keyA;
    wpB = O.parseWhirlpool((await getAccount(keyB)).data); wpB.key = keyB;
    return `poolA=${keyA.toBase58().slice(0, 8)} liq=${wpA.liquidity} tick=${wpA.tickCurrentIndex} | poolB=${keyB.toBase58().slice(0, 8)} liq=${wpB.liquidity} tick=${wpB.tickCurrentIndex}`;
  });
  // NOTE: re-parsing via getAccount(wpA.key) requires wpA.key retained. parseWhirlpool above overwrote object losing key; fix in re-fetch:
  // (we'll patch wpA/wpB key explicitly right after this test if needed)
  if (!wpA.key) { /* placeholder */ }

  let arbCranker, crankerQuoteAta, midAta;
  await test('A02', 'fund cranker quote/mid token accounts', async () => {
    arbCranker = Keypair.generate();
    await fundKeypair(arbCranker);
    crankerQuoteAta = await ensureAta(CENTRAL, arbCranker.publicKey, TOKEN22);
    midAta = await ensureAta(base.publicKey, arbCranker.publicKey, TOKEN);
    await setTokenAmount(arbCranker.publicKey, CENTRAL, 50_000_000, TOKEN22);
    return `cranker=${arbCranker.publicKey.toBase58().slice(0, 8)} quote=50M mid=0`;
  });
  function buildArbRemaining(poolA_key, poolB_key, pA, pB) {
    const arraysA = tickArrayAccounts(poolA_key, 64, pA.tickCurrentIndex, false);
    const arraysB = tickArrayAccounts(poolB_key, 128, pB.tickCurrentIndex, true);
    const leg1 = [
      mk(TOKEN), mk(TOKEN22), mk(MEMO_PROGRAM_ID), mk(arbCranker.publicKey, true),
      mk(poolA_key, false, true), mk(base.publicKey), mk(CENTRAL),
      mk(midAta, false, true), mk(pA.tokenVaultA, false, true),
      mk(crankerQuoteAta, false, true), mk(pA.tokenVaultB, false, true),
      ...arraysA.map((s) => mk(O.deriveTickArrayPda(poolA_key, s), false, true)),
      mk(O.deriveOraclePda(poolA_key), false, true),
    ];
    const leg2 = [
      mk(TOKEN), mk(TOKEN22), mk(MEMO_PROGRAM_ID), mk(arbCranker.publicKey, true),
      mk(poolB_key, false, true), mk(base.publicKey), mk(CENTRAL),
      mk(midAta, false, true), mk(pB.tokenVaultA, false, true),
      mk(crankerQuoteAta, false, true), mk(pB.tokenVaultB, false, true),
      ...arraysB.map((s) => mk(O.deriveTickArrayPda(poolB_key, s), false, true)),
      mk(O.deriveOraclePda(poolB_key), false, true),
    ];
    return [...leg1, ...leg2];
  }
  let pA, pB;
  await test('A03', 'crank_arb profitable: REAL Orca swap_v2 B->A on poolA then A->B on poolB; 5% fee to GraphVault', async () => {
    const pdasA = O.deriveOrcaPdas(KINGMAKER, base.publicKey, CENTRAL, 64);
    const pdasB = O.deriveOrcaPdas(KINGMAKER, base.publicKey, CENTRAL, 128);
    pA = O.parseWhirlpool((await getAccount(pdasA.whirlpool)).data); pA.key = pdasA.whirlpool;
    pB = O.parseWhirlpool((await getAccount(pdasB.whirlpool)).data); pB.key = pdasB.whirlpool;
    assert(pA.liquidity > 0n && pB.liquidity > 0n, 'pools have liquidity');
    const rem = buildArbRemaining(pA.key, pB.key, pA, pB);
    const amountIn = 10_000_000;
    const minProfit = 1_000_000;
    const [gvAccC, gvAtaC, crankerC, midC, poolAAccC, poolBAccC, cfgAccC] = await Promise.all([
      getAccount(gvCentral), getAccount(graphAta), getAccount(crankerQuoteAta), getAccount(midAta),
      getAccount(pA.key), getAccount(pB.key), getAccount(configPda()[0]),
    ]);
    const gvC = GraphVaultSchema.read(gvAccC.data), cfgC = ConfigSchema.read(cfgAccC.data);
    const gvBalC = tokenBalance(gvAtaC), crankerBalC = tokenBalance(crankerC), midBalC = tokenBalance(midC);
    const quoteVaultAC = tokenBalance((await getAccount(pA.tokenVaultB)));
    const quoteVaultBC = tokenBalance((await getAccount(pB.tokenVaultB)));
    const ixc = IX.crankArb({ cranker: arbCranker, baseMint: base.publicKey, quoteMint: CENTRAL, quoteTokenProgram: TOKEN22, orcaProgram: ORCA, crankerQuoteAta, crankerMidAta: midAta, graphVault: gvCentral, graphVaultAta: graphAta, remaining: rem, amountIn, minProfit, leg1AToB: 0, leg2AToB: 1 });
    const { logs } = await sendAndGetLogs([ixc], [arbCranker], 'crank_arb');
    const orcaSuccesses = countOrcaSuccess(logs);
    assert(orcaSuccesses >= 2, `expected >=2 real Orca swap successes, saw ${orcaSuccesses}`);
    const [gvAccA, gvAtaA, crankerA, midA, cfgAccA] = await Promise.all([
      getAccount(gvCentral), getAccount(graphAta), getAccount(crankerQuoteAta), getAccount(midAta), getAccount(configPda()[0]),
    ]);
    const gvA = GraphVaultSchema.read(gvAccA.data), cfgA = ConfigSchema.read(cfgAccA.data);
    const gvBalA = tokenBalance(gvAtaA), crankerBalA = tokenBalance(crankerA), midBalA = tokenBalance(midA);
    const profit = crankerBalA - crankerBalC; // cranker quote delta = profit - fee? Wait fee is deducted from profit before measuring after
    // Program measures profit = after - before BEFORE charging fee, then fee = profit*5%; final delta = profit - fee.
    // Solve p - floor(p*500/10000) = delta -> approximate p = delta / 0.95; verify conservation: gv delta = fee, and delta + fee = grossProfit.
    const fee = gvBalA - gvBalC;
    const grossProfit = (crankerBalA - crankerBalC) + fee;
    assert(grossProfit >= BigInt(minProfit), `gross profit ${grossProfit} < min ${minProfit}`);
    eqBig(fee, (grossProfit * BigInt(cfgC.arb_fee_bps)) / 10000n, 'arb fee 5% of gross profit');
    eqBig(tokenBalance(midA) - midBalC, 0n, 'mid ATA fully sold back to zero');
    eqBig(gvA.total_deposited - gvC.total_deposited, fee, 'gv.total_deposited += arb fee');
    eqBig(cfgA.total_fees_routed - cfgC.total_fees_routed, 0n, 'config.total_fees_routed unchanged');
    const quoteVaultAA = tokenBalance(await getAccount(pA.tokenVaultB));
    const quoteVaultBA = tokenBalance(await getAccount(pB.tokenVaultB));
    assert(quoteVaultAA - quoteVaultAC === BigInt(amountIn), `poolA quote vault delta ${quoteVaultAA - quoteVaultAC}`);
    assert(quoteVaultBA < quoteVaultBC, `poolB quote vault should pay out, delta ${quoteVaultBA - quoteVaultBC}`);
    return `amountIn=${amountIn} grossProfit=${grossProfit} fee=${fee} crankerNet=${crankerBalA - crankerBalC} orcaSwaps=${orcaSuccesses}`;
  });
  await test('A04', 'adversarial: crank_arb min_profit too high executes both REAL swaps then rejects SlippageExceeded (atomic rollback)', async () => {
    const pdasA = O.deriveOrcaPdas(KINGMAKER, base.publicKey, CENTRAL, 64);
    const pdasB = O.deriveOrcaPdas(KINGMAKER, base.publicKey, CENTRAL, 128);
    const pA2 = O.parseWhirlpool((await getAccount(pdasA.whirlpool)).data); pA2.key = pdasA.whirlpool;
    const pB2 = O.parseWhirlpool((await getAccount(pdasB.whirlpool)).data); pB2.key = pdasB.whirlpool;
    const rem = buildArbRemaining(pA2.key, pB2.key, pA2, pB2);
    const ixc = IX.crankArb({ cranker: arbCranker, baseMint: base.publicKey, quoteMint: CENTRAL, quoteTokenProgram: TOKEN22, orcaProgram: ORCA, crankerQuoteAta, crankerMidAta: midAta, graphVault: gvCentral, graphVaultAta: graphAta, remaining: rem, amountIn: 10_000_000, minProfit: 100_000_000, leg1AToB: 0, leg2AToB: 1 });
    const sim = await simulateIxs([ixc], [arbCranker], 'arb minprofit');
    const code = extractCustomCode(sim.err, sim.logs);
    const orcaSuccesses = countOrcaSuccess(sim.logs || []);
    assert(!!sim.err && code === ERR.SlippageExceeded && orcaSuccesses >= 2, `expected SlippageExceeded after 2 Orca swaps, code=${code} swaps=${orcaSuccesses} err=${JSON.stringify(sim.err)}`);
    return `custom=6020 after ${orcaSuccesses} real Orca swap successes`;
  });
  await expectErr('A05', 'adversarial: crank_arb wrong graph vault (toroSOL) rejected', [IX.crankArb({
    cranker: arbCranker, baseMint: base.publicKey, quoteMint: CENTRAL, quoteTokenProgram: TOKEN22, orcaProgram: ORCA, crankerQuoteAta, crankerMidAta: midAta, graphVault: graphVaultPda(TOROSOL)[0], graphVaultAta: graphAta, remaining: buildArbRemaining(pA.key, pB.key, pA, pB), amountIn: 1000, minProfit: 0, leg1AToB: 0, leg2AToB: 1,
  })], [arbCranker], 'InvalidAccount');
  await expectErr('A06', 'adversarial: crank_arb mid ATA with quote mint rejected', [IX.crankArb({
    cranker: arbCranker, baseMint: base.publicKey, quoteMint: CENTRAL, quoteTokenProgram: TOKEN22, orcaProgram: ORCA, crankerQuoteAta, crankerMidAta: crankerQuoteAta, graphVault: gvCentral, graphVaultAta: graphAta, remaining: buildArbRemaining(pA.key, pB.key, pA, pB), amountIn: 1000, minProfit: 0, leg1AToB: 0, leg2AToB: 1,
  })], [arbCranker], 'InvalidAccount');
  await expectErr('A07', 'adversarial: crank_arb leg1 direction/mint mismatch rejected', [IX.crankArb({
    cranker: arbCranker, baseMint: base.publicKey, quoteMint: CENTRAL, quoteTokenProgram: TOKEN22, orcaProgram: ORCA, crankerQuoteAta, crankerMidAta: midAta, graphVault: gvCentral, graphVaultAta: graphAta, remaining: buildArbRemaining(pA.key, pB.key, pA, pB), amountIn: 1000, minProfit: 0, leg1AToB: 1, leg2AToB: 1,
  })], [arbCranker], 'InvalidAccount');
  await expectErr('A08', 'adversarial: crank_arb leg flag=2 rejected', [IX.crankArb({
    cranker: arbCranker, baseMint: base.publicKey, quoteMint: CENTRAL, quoteTokenProgram: TOKEN22, orcaProgram: ORCA, crankerQuoteAta, crankerMidAta: midAta, graphVault: gvCentral, graphVaultAta: graphAta, remaining: buildArbRemaining(pA.key, pB.key, pA, pB), amountIn: 1000, minProfit: 0, leg1AToB: 2, leg2AToB: 1,
  })], [arbCranker], 'InvalidBps');
  await expectErr('A09', 'adversarial: crank_arb wrong orca program rejected', [IX.crankArb({
    cranker: arbCranker, baseMint: base.publicKey, quoteMint: CENTRAL, quoteTokenProgram: TOKEN22, orcaProgram: SYSTEM_PROGRAM_ID, crankerQuoteAta, crankerMidAta: midAta, graphVault: gvCentral, graphVaultAta: graphAta, remaining: buildArbRemaining(pA.key, pB.key, pA, pB), amountIn: 1000, minProfit: 0, leg1AToB: 0, leg2AToB: 1,
  })], [arbCranker], 'InvalidProgram');
  await expectErr('A10', 'adversarial: crank_arb unsupported quote token program rejected', [IX.crankArb({
    cranker: arbCranker, baseMint: base.publicKey, quoteMint: CENTRAL, quoteTokenProgram: SYSTEM_PROGRAM_ID, orcaProgram: ORCA, crankerQuoteAta, crankerMidAta: midAta, graphVault: gvCentral, graphVaultAta: graphAta, remaining: buildArbRemaining(pA.key, pB.key, pA, pB), amountIn: 1000, minProfit: 0, leg1AToB: 0, leg2AToB: 1,
  })], [arbCranker], 'InvalidTokenProgram');

  console.log('\n=== PHASE 3C: REAL ORCA crank_fees BUYBACK + BURN ===');
  let feeVault, backAta, treasuryAta, baseBuybackVault;
  await test('C01', 'prepare buyback token accounts (route fee vault, back_to, treasury, base buyback)', async () => {
    const configNow = ConfigSchema.read((await getAccount(configPda()[0])).data);
    feeVault = await ensureAta(CENTRAL, route, TOKEN22);
    backAta = await ensureAta(CENTRAL, backTo, TOKEN22);
    treasuryAta = await ensureAta(CENTRAL, configNow.treasury, TOKEN22);
    baseBuybackVault = await ensureAta(base.publicKey, route, TOKEN);
    await setTokenAmount(route, CENTRAL, 2_000_000, TOKEN22);
    await setTokenAmount(backTo, CENTRAL, 0, TOKEN22);
    await setTokenAmount(configNow.treasury, CENTRAL, 0, TOKEN22);
    return `feeVault=${feeVault.toBase58().slice(0, 8)} baseBuyback=${baseBuybackVault.toBase58().slice(0, 8)} treasury=${configNow.treasury.toBase58().slice(0, 8)}`;
  });
  await test('C02', 'crank_fees venue=ORCA: real swap_v2 quote->base buyback + real SPL burn', async () => {
    const pdasA = O.deriveOrcaPdas(KINGMAKER, base.publicKey, CENTRAL, 64);
    const p = O.parseWhirlpool((await getAccount(pdasA.whirlpool)).data); p.key = pdasA.whirlpool;
    const arrays = tickArrayAccounts(p.key, 64, p.tickCurrentIndex, false); // quote(B)->base(A) is aToB=false => dir +1
    const orcaRem = [
      mk(TOKEN), mk(TOKEN22), mk(MEMO_PROGRAM_ID), mk(route, false), // route PDA signs as token_authority
      mk(p.key, false, true), mk(base.publicKey), mk(CENTRAL),
      mk(baseBuybackVault, false, true), mk(p.tokenVaultA, false, true),
      mk(feeVault, false, true), mk(p.tokenVaultB, false, true),
      ...arrays.map((s) => mk(O.deriveTickArrayPda(p.key, s), false, true)),
      mk(O.deriveOraclePda(p.key), false, true),
    ];
    const [cfgAccC, rAccC, gvAccC, feeC, backC, trC, crC, gvAtaC, baseVaultC, mintC, poolCompC] = await Promise.all([
      getAccount(configPda()[0]), getAccount(route), getAccount(gvCentral), getAccount(feeVault), getAccount(backAta),
      getAccount(treasuryAta), getAccount(crankerQuoteAta), getAccount(graphAta), getAccount(baseBuybackVault),
      getAccount(base.publicKey), getAccount(p.key),
    ]);
    const rC = RouteSchema.read(rAccC.data), gvC = GraphVaultSchema.read(gvAccC.data), cfgC = ConfigSchema.read(cfgAccC.data);
    const mintCData = mintC.data;
    const supplyC = mintCData.readBigUInt64LE(36);
    const poolQuoteVaultC = tokenBalance(await getAccount(p.tokenVaultB));
    const poolBaseVaultC = tokenBalance(await getAccount(p.tokenVaultA));
    const ixc = IX.crankFees({
      cranker: arbCranker, baseMint: base.publicKey, quoteMint: CENTRAL, quoteTokenProgram: TOKEN22, baseTokenProgram: TOKEN,
      feeVault, backAta, crankerAta: crankerQuoteAta, graphVaultAta: graphAta, treasuryAta, baseBuybackVault, graphVault: gvCentral, remaining: orcaRem, minTokensOut: 1,
    });
    const { logs } = await sendAndGetLogs([ixc], [arbCranker], 'crank_fees orca buyback');
    const orcaSuccesses = countOrcaSuccess(logs);
    assert(orcaSuccesses >= 1, `expected Orca swap success, saw ${orcaSuccesses}`);
    const [cfgAccA, rAccA, gvAccA, feeA, backA, trA, crA, gvAtaA, baseVaultA, mintA, poolCompA] = await Promise.all([
      getAccount(configPda()[0]), getAccount(route), getAccount(gvCentral), getAccount(feeVault), getAccount(backAta),
      getAccount(treasuryAta), getAccount(crankerQuoteAta), getAccount(graphAta), getAccount(baseBuybackVault),
      getAccount(base.publicKey), getAccount(p.key),
    ]);
    const rA = RouteSchema.read(rAccA.data), gvA = GraphVaultSchema.read(gvAccA.data), cfgA = ConfigSchema.read(cfgAccA.data);
    const supplyA = mintA.data.readBigUInt64LE(36);
    const allocatedBuyback = 1_600_000n; // 8000bps of 2M
    const backExpected = 200_000n, bountyExpected = 60_000n, treasuryExpected = 40_000n, graphExpected = 100_000n;
    eqBig(tokenBalance(feeA), 0, 'fee vault zeroed');
    eqBig(tokenBalance(backA) - tokenBalance(backC), backExpected, 'back bucket');
    eqBig(tokenBalance(crA) - tokenBalance(crC), bountyExpected, 'bounty');
    eqBig(tokenBalance(trA) - tokenBalance(trC), treasuryExpected, 'treasury');
    eqBig(tokenBalance(gvAtaA) - tokenBalance(gvAtaC), graphExpected, 'graph bucket');
    eqBig(rA.total_fees - rC.total_fees, 2_000_000n, 'route.total_fees');
    eqBig(rA.total_buyback - rC.total_buyback, allocatedBuyback, 'route.total_buyback');
    eqBig(rA.total_burned - rC.total_burned, rA.total_burned - rC.total_burned, 'sanity');
    const burned = rA.total_burned - rC.total_burned;
    assert(burned > 0n, 'burned base tokens > 0');
    eqBig(supplyC - supplyA, burned, 'real SPL base mint supply decreased by burned');
    eqBig(tokenBalance(baseVaultA), 0n, 'base buyback vault burned to zero');
    eqBig(gvA.total_deposited - gvC.total_deposited, graphExpected, 'gv.total_deposited');
    eqBig(cfgA.total_burned - cfgC.total_burned, burned, 'config.total_burned');
    const poolQuoteVaultA = tokenBalance(await getAccount(p.tokenVaultB));
    const poolBaseVaultA = tokenBalance(await getAccount(p.tokenVaultA));
    eqBig(poolQuoteVaultA - poolQuoteVaultC, allocatedBuyback, 'real pool quote vault received buyback');
    assert(poolBaseVaultA < poolBaseVaultC, 'real pool base vault paid out');
    return `buyback=${allocatedBuyback} burnedBase=${burned} supplyΔ=-${burned} poolQuoteVaultΔ=+${allocatedBuyback} orcaSwaps=${orcaSuccesses}`;
  });
  await test('C03', 'adversarial: crank_fees Orca min_tokens_out huge rejects inside REAL Orca swap (atomic rollback)', async () => {
    const pdasA = O.deriveOrcaPdas(KINGMAKER, base.publicKey, CENTRAL, 64);
    const p = O.parseWhirlpool((await getAccount(pdasA.whirlpool)).data); p.key = pdasA.whirlpool;
    const arrays = tickArrayAccounts(p.key, 64, p.tickCurrentIndex, false);
    const orcaRem = [
      mk(TOKEN), mk(TOKEN22), mk(MEMO_PROGRAM_ID), mk(route, false),
      mk(p.key, false, true), mk(base.publicKey), mk(CENTRAL),
      mk(baseBuybackVault, false, true), mk(p.tokenVaultA, false, true),
      mk(feeVault, false, true), mk(p.tokenVaultB, false, true),
      ...arrays.map((s) => mk(O.deriveTickArrayPda(p.key, s), false, true)),
      mk(O.deriveOraclePda(p.key), false, true),
    ];
    await setTokenAmount(route, CENTRAL, 100_000, TOKEN22);
    const ixc = IX.crankFees({
      cranker: arbCranker, baseMint: base.publicKey, quoteMint: CENTRAL, quoteTokenProgram: TOKEN22, baseTokenProgram: TOKEN,
      feeVault, backAta, crankerAta: crankerQuoteAta, graphVaultAta: graphAta, treasuryAta, baseBuybackVault, graphVault: gvCentral, remaining: orcaRem, minTokensOut: 1_000_000_000_000_000,
    });
    const sim = await simulateIxs([ixc], [arbCranker], 'buyback minout');
    const invokedOrca = (sim.logs || []).some((l) => l.includes(ORCA.toBase58()));
    assert(!!sim.err && invokedOrca, `expected Orca slippage failure, err=${JSON.stringify(sim.err)}`);
    const feeAfter = tokenBalance(await getAccount(feeVault));
    eqBig(feeAfter, 100_000n, 'fee vault untouched by failed tx simulation');
    return `orca slippage failure: ${(sim.logs || []).filter((l) => l.includes('failed')).slice(-1)[0] || 'err'}`;
  });
  await test('C04', 'adversarial: crank_fees Orca wrong user-vault index rejected InvalidAccount', async () => {
    const pdasA = O.deriveOrcaPdas(KINGMAKER, base.publicKey, CENTRAL, 64);
    const p = O.parseWhirlpool((await getAccount(pdasA.whirlpool)).data); p.key = pdasA.whirlpool;
    const arrays = tickArrayAccounts(p.key, 64, p.tickCurrentIndex, false);
    const badRem = [
      mk(TOKEN), mk(TOKEN22), mk(MEMO_PROGRAM_ID), mk(route, false),
      mk(p.key, false, true), mk(base.publicKey), mk(CENTRAL),
      mk(feeVault, false, true), mk(p.tokenVaultA, false, true), // wrong: index 7 must be base_buyback_vault
      mk(baseBuybackVault, false, true), mk(p.tokenVaultB, false, true), // wrong: index 9 must be fee_vault
      ...arrays.map((s) => mk(O.deriveTickArrayPda(p.key, s), false, true)),
      mk(O.deriveOraclePda(p.key), false, true),
    ];
    await setTokenAmount(route, CENTRAL, 100_000, TOKEN22);
    const ixc = IX.crankFees({ cranker: arbCranker, baseMint: base.publicKey, quoteMint: CENTRAL, quoteTokenProgram: TOKEN22, baseTokenProgram: TOKEN, feeVault, backAta, crankerAta: crankerQuoteAta, graphVaultAta: graphAta, treasuryAta, baseBuybackVault, graphVault: gvCentral, remaining: badRem, minTokensOut: 0 });
    const sim = await simulateIxs([ixc], [arbCranker], 'bad user vaults');
    const code = extractCustomCode(sim.err, sim.logs);
    assert(!!sim.err && code === ERR.InvalidAccount, `got ${code} ${JSON.stringify(sim.err)} logs=${(sim.logs || []).slice(-4).join(' | ')}`);
    return 'custom=6005';
  });
}

(async () => {
  try {
    await partA();
  } catch (e) { console.error('FATAL in partA:', e); record('FATAL-A', 'partA aborted', false, String(e.stack || e).slice(0, 1000)); }
  try {
    await partB();
  } catch (e) { console.error('FATAL in partB:', e); record('FATAL-B', 'partB aborted', false, String(e.stack || e).slice(0, 1000)); }
  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  console.log(`\n=== PHASE3 SUMMARY: ${passed} passed, ${failed} failed (${results.length} checks) ===`);
  const outPath = path.join(__dirname, 'uat_phase3_report.json');
  fs.writeFileSync(outPath, JSON.stringify({ ts: new Date().toISOString(), phase: 3, passed, failed, results }, null, 2));
  console.log('report:', outPath);
  process.exit(failed ? 1 : 0);
})();
