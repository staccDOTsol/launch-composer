#!/usr/bin/env node
/**
 * launch_composer surfpool UAT Phase 4: creator/dev LP shares + separate locked Orca positions.
 *  - route defaults creator_lp_share_bps=1000, dev_lp_share_bps=500 (5% floor)
 *  - set_lp_shares config + adversarial
 *  - real Orca pool/edge + 3 PDA-owned positions (GraphVault, creator_authority, dev_authority)
 *  - crank_lp_add_split (atomic 3-position real Orca increase_liquidity_v2) before lock
 *  - lock_lp_position via real Orca lock_position (LockType::Permanent) for creator + dev 331n
 *  - second crank_lp_add_split into already-locked frozen positions
 *  - adversarial split cases
 */
const fs = require('fs');
const path = require('path');
const L = require('./uat_lib.cjs');
const O = require('./orca_helpers.cjs');
const {
  conn, payer, PROGRAM_ID, CENTRAL, ORCA, KINGMAKER, MEMO_PROGRAM_ID, SYSTEM_PROGRAM_ID,
  TOKEN, TOKEN22, hash32, configPda, routePda, graphVaultPda, edgePda, randomnessPda,
  rpcCall, getAccount, setTokenAmount, mk, simulateIxs, sendIxs, extractCustomCode,
  ensureAta, fundKeypair, createTestMint, mintToAta, tokenBalance, ConfigSchema, RouteSchema,
  GraphVaultSchema, GraphEdgeSchema, IX,
} = L;
const { Keypair, PublicKey, SystemProgram, AddressLookupTableProgram, TransactionMessage, VersionedTransaction, ComputeBudgetProgram } = require('@solana/web3.js');
const { getAssociatedTokenAddressSync, createInitializeAccount3Instruction } = require('@solana/spl-token');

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
  catch (e) { record(id, name, false, String(e.message || e).slice(0, 3000)); }
}
async function expectErr(id, name, ixs, signers, expected) {
  const s = await simulateIxs(ixs, signers, name);
  const code = extractCustomCode(s.err, s.logs);
  const exp = typeof expected === 'number' ? expected : ERR[expected];
  const ok = !!s.err && code === exp;
  record(id, name, ok, ok ? `custom=${code}` : `expected ${expected}(${exp}), got err=${JSON.stringify(s.err)} code=${code} logs=${(s.logs || []).slice(-4).join(' | ')}`);
}
function deriveU64(seed, salt) {
  const x = Buffer.alloc(8);
  for (let i = 0; i < 8; i++) x[i] = seed[i] ^ seed[(i + 8) % 32] ^ (((salt & 0xff) + i) & 0xff);
  return x.readBigUInt64LE(0);
}
function findSeedWithR0(desiredIdx) {
  for (let i = 0; i < 1000000; i++) {
    const seed = Buffer.alloc(32); seed.writeUInt32LE(i, 0); seed[31] = 0x5a;
    if (Number(deriveU64(seed, 11) & 3n) === desiredIdx) return seed;
  }
  throw new Error('no seed');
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
}

async function makeLookupTable(addresses) {
  const slot = await rpcCall('getSlot', []);
  const [createIx, lutAddress] = AddressLookupTableProgram.createLookupTable({ authority: payer.publicKey, payer: payer.publicKey, recentSlot: slot });
  await sendIxs([createIx], [], 'createLUT');
  await new Promise((r) => setTimeout(r, 650));
  const uniq = [...new Map(addresses.map((a) => [a.toBase58(), a])).values()].filter((a) => !a.equals(payer.publicKey));
  for (let i = 0; i < uniq.length; i += 18) {
    const chunk = uniq.slice(i, i + 18);
    const extendIx = AddressLookupTableProgram.extendLookupTable({ lookupTable: lutAddress, authority: payer.publicKey, payer: payer.publicKey, addresses: chunk });
    await sendIxs([extendIx], [], 'extendLUT');
    await new Promise((r) => setTimeout(r, 650));
  }
  await new Promise((r) => setTimeout(r, 500));
  const acc = (await conn.getAddressLookupTable(lutAddress)).value;
  if (!acc) throw new Error('LUT not active');
  return acc;
}
function compileV0(ixs, signers, lut, blockhash) {
  const msg = new TransactionMessage({
    payerKey: payer.publicKey,
    recentBlockhash: blockhash,
    instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), ...ixs],
  }).compileToV0Message([lut]);
  const vtx = new VersionedTransaction(msg);
  const uniq = [];
  for (const k of [payer, ...signers]) if (!uniq.some((u) => u.publicKey.equals(k.publicKey))) uniq.push(k);
  vtx.sign(uniq);
  return vtx;
}
async function simulateV0(ixs, signers, lut) {
  const bh = (await rpcCall('getLatestBlockhash', [{ commitment: 'confirmed' }])).value.blockhash;
  try {
    const vtx = compileV0(ixs, signers, lut, bh);
    const res = await conn.simulateTransaction(vtx);
    return { err: res.value.err, logs: res.value.logs || [] };
  } catch (e) {
    return { err: e.message || String(e), logs: e.logs || [] };
  }
}
async function sendV0(ixs, signers, lut, label) {
  const bh = (await rpcCall('getLatestBlockhash', [{ commitment: 'confirmed' }])).value.blockhash;
  const vtx = compileV0(ixs, signers, lut, bh);
  const raw = vtx.serialize();
  let sig;
  try {
    sig = await conn.sendRawTransaction(raw, { skipPreflight: false, maxRetries: 3 });
  } catch (e) {
    throw new Error(`${label} v0 send failed: ${e.message}`);
  }
  for (let i = 0; i < 150; i++) {
    const r = await rpcCall('getSignatureStatuses', [[sig], { searchTransactionHistory: true }]);
    const st = r.value && r.value[0];
    if (st) {
      if (st.err) throw new Error(`${label} v0 failed: ${JSON.stringify(st.err)}`);
      if (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized') return sig;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`${label} v0 confirm timeout`);
}

async function main() {
  console.log('\n=== PHASE 4: CREATOR + DEV (331n) LP SHARES + SEPARATE LOCKED ORCA POSITIONS ===');
  const cfgAcc = await getAccount(configPda()[0]);
  assert(cfgAcc, 'config missing — run phase1 first');
  const config = ConfigSchema.read(cfgAcc.data);
  assert(config.paused === 0, 'config paused');
  const [gvAuth] = graphVaultPda(CENTRAL);
  const graphAta = await ensureAta(CENTRAL, gvAuth, TOKEN22);
  await setTokenAmount(gvAuth, CENTRAL, 100_000_000, TOKEN22);
  const cranker = Keypair.generate();
  await fundKeypair(cranker);
  const crankerAta = await ensureAta(CENTRAL, cranker.publicKey, TOKEN22);
  await setTokenAmount(cranker.publicKey, CENTRAL, 0, TOKEN22);

  const base = await createTestMint(6, { lessThan: CENTRAL });
  const route = routePda(base.publicKey)[0];
  const edge = edgePda(base.publicKey, CENTRAL)[0];
  await sendIxs([IX.launchRoute({ baseMint: base.publicKey, venue: 2, buyback: 5000, back: 2000, graphExtend: 1000, lpAdd: 500, bounty: 500, treasury: 1000 })], [], 'launch route p4');
  let routeData;
  await test('P401', 'launch_route defaults creator_lp_share_bps=1000 + dev_lp_share_bps=500 (5% floor)', async () => {
    routeData = RouteSchema.read((await getAccount(route)).data);
    assert(routeData.creator_lp_share_bps === 1000, `creator share ${routeData.creator_lp_share_bps}`);
    assert(routeData.dev_lp_share_bps === 500, `dev share ${routeData.dev_lp_share_bps}`);
    return `creator=${routeData.creator_lp_share_bps}bps dev=${routeData.dev_lp_share_bps}bps`;
  });
  const rogue = Keypair.generate(); await fundKeypair(rogue);
  await expectErr('P402', 'adversarial: set_lp_shares non-creator rejected', [IX.setLpShares({ creator: rogue, baseMint: base.publicKey, creatorLpShareBps: 1500, devLpShareBps: 700 })], [], 'Unauthorized');
  await expectErr('P403', 'adversarial: set_lp_shares dev share 499bps rejected (hard floor 500)', [IX.setLpShares({ baseMint: base.publicKey, creatorLpShareBps: 1000, devLpShareBps: 499 })], [], 'InvalidBps');
  await expectErr('P404', 'adversarial: set_lp_shares combined 5001bps rejected', [IX.setLpShares({ baseMint: base.publicKey, creatorLpShareBps: 4501, devLpShareBps: 500 })], [], 'InvalidBps');
  await test('P405', 'set_lp_shares creator sets 1500 creator / 700 dev (7% > 5% floor)', async () => {
    await sendIxs([IX.setLpShares({ baseMint: base.publicKey, creatorLpShareBps: 1500, devLpShareBps: 700 })], [], 'set shares');
    routeData = RouteSchema.read((await getAccount(route)).data);
    assert(routeData.creator_lp_share_bps === 1500 && routeData.dev_lp_share_bps === 700, 'shares updated');
    return 'creator=1500 dev=700';
  });

  // Entropy requests: 2 splits + 3 adversarial probes
  const seeds = [findSeedWithR0(3), Buffer.alloc(32, 0x61), Buffer.alloc(32, 0x62), Buffer.alloc(32, 0x63), Buffer.alloc(32, 0x64)];
  const rks = seeds.map(() => Keypair.generate());
  for (let i = 0; i < 5; i++) {
    await sendIxs([IX.commitRandomness({ requestKey: rks[i].publicKey, requestId: 9100 + i, seedHash: hash32(seeds[i]), mode: 0 })], [], 'commit p4');
  }
  await new Promise((r) => setTimeout(r, 700));
  for (let i = 0; i < 5; i++) {
    await sendIxs([IX.revealRandomness({ requestKey: rks[i].publicKey, requestId: 9100 + i, seed: seeds[i] })], [], 'reveal p4');
  }

  let pool, wp, edgeData;
  let creatorAuth, devAuth;
  await test('P406', 'crank_graph_extend creates real Orca pool + edge for split LP', async () => {
    const sm = base.publicKey.toBuffer().compare(CENTRAL.toBuffer()) < 0 ? { mintA: base.publicKey, mintB: CENTRAL, progA: TOKEN, progB: TOKEN22 } : { mintA: CENTRAL, mintB: base.publicKey, progA: TOKEN22, progB: TOKEN };
    const o = O.orcaInitPoolAccounts({ orcaConfig: KINGMAKER, mintA: sm.mintA, mintB: sm.mintB, tokenProgramA: sm.progA, tokenProgramB: sm.progB, funder: cranker, tickSpacing: 64 });
    pool = o.pdas.whirlpool;
    const ixc = IX.crankGraphExtend({ cranker, requestKey: rks[0].publicKey, randomness: randomnessPda(rks[0].publicKey)[0], quoteMint: CENTRAL, quoteTokenProgram: TOKEN22, graphVaultAta: graphAta, crankerQuoteAta: crankerAta, baseMint: base.publicKey, orcaPool: pool, orcaConfig: KINGMAKER, remaining: o.accounts, requestId: 9100, sqrtPrice: O.Q64, minSeedBps: 500, maxSeedBps: 1000 });
    await sendIxs([ixc], [cranker, o.vaultAKp, o.vaultBKp], 'graph extend p4');
    wp = O.parseWhirlpool((await getAccount(pool)).data); wp.key = pool;
    edgeData = GraphEdgeSchema.read((await getAccount(edge)).data);
    assert(edgeData.orca_pool.equals(pool), 'edge pool');
    return `pool=${pool.toBase58().slice(0, 8)} ts=${wp.tickSpacing} tick=${wp.tickCurrentIndex}`;
  });

  creatorAuth = routeData.creator_authority;
  devAuth = L.pda([Buffer.from('dev'), base.publicKey.toBuffer()])[0];
  const tickSpacing = 64;
  const tickLower = -2816, tickUpper = 2816;
  const sqrtL = O.sqrtPriceFromTickIndex(tickLower), sqrtU = O.sqrtPriceFromTickIndex(tickUpper);
  const owners = { graph: gvAuth, creator: creatorAuth, dev: devAuth };
  const pos = {};
  let taLower, taUpper;
  await test('P407', 'open 3 real Orca positions owned by GraphVault, creator_authority PDA, dev_authority PDA', async () => {
    await initTickArrays(pool, payer, [O.startTickIndex(tickLower, tickSpacing), O.startTickIndex(tickUpper, tickSpacing)]);
    taLower = O.deriveTickArrayPda(pool, O.startTickIndex(tickLower, tickSpacing));
    taUpper = O.deriveTickArrayPda(pool, O.startTickIndex(tickUpper, tickSpacing));
    const payerBaseAta = await ensureAta(base.publicKey, payer.publicKey, TOKEN);
    await mintToAta(base.publicKey, payerBaseAta, 500_000_000_000);
    for (const [name, owner] of Object.entries(owners)) {
      const baseAta = await ensureAta(base.publicKey, owner, TOKEN);
      await mintToAta(base.publicKey, baseAta, 20_000_000);
      const quoteAcct = await createRawTokenAccount(CENTRAL, owner, TOKEN22);
      const positionMint = Keypair.generate();
      const positionPda = O.derivePositionPda(positionMint.publicKey);
      const positionAta = getAssociatedTokenAddressSync(positionMint.publicKey, owner, true, TOKEN22);
      const openIx = O.ixOpenPositionT22({ funder: payer.publicKey, owner, position: positionPda, positionMint: positionMint.publicKey, positionTokenAccount: positionAta, whirlpool: pool, tickLower, tickUpper, withTokenMetadata: false });
      await sendIxs([openIx], [positionMint], `open ${name} position`);
      pos[name] = { owner, baseAta, quoteAcct, positionMint, positionPda, positionAta, lockConfig: PublicKey.findProgramAddressSync([Buffer.from('lock_config'), positionPda.toBuffer()], ORCA)[0] };
    }
    return `graph=${pos.graph.positionPda.toBase58().slice(0, 8)} creator=${pos.creator.positionPda.toBase58().slice(0, 8)} dev=${pos.dev.positionPda.toBase58().slice(0, 8)}`;
  });

  let lut = null;
  await test('P407b', 'create v0 Address Lookup Table for 45-account split instruction', async () => {
    const sampleAccounts = [
      configPda()[0], route, edge, randomnessPda(rks[1].publicKey)[0], rks[1].publicKey, gvAuth, CENTRAL, L.TOROSOL, TOKEN, TOKEN22, MEMO_PROGRAM_ID, ORCA, KINGMAKER,
      graphAta, crankerAta, SYSTEM_PROGRAM_ID, PROGRAM_ID,
      pool, wp.tokenMintA, wp.tokenMintB, wp.tokenVaultA, wp.tokenVaultB, taLower, taUpper,
      creatorAuth, devAuth, pos.graph.positionPda, pos.graph.positionAta, pos.creator.positionPda, pos.creator.positionAta, pos.dev.positionPda, pos.dev.positionAta,
      pos.graph.baseAta, pos.creator.baseAta, pos.dev.baseAta, pos.graph.quoteAcct, pos.creator.quoteAcct, pos.dev.quoteAcct,
    ];
    lut = await makeLookupTable(sampleAccounts);
    return `lut=${lut.key.toBase58().slice(0, 8)} addresses=${lut.state.addresses.length}`;
  });
  const quoteIsA = wp.tokenMintA.equals(CENTRAL);
  const tokenProgA = quoteIsA ? TOKEN22 : TOKEN;
  const tokenProgB = quoteIsA ? TOKEN : TOKEN22;
  function block(p) {
    return [
      mk(pool, false, true), mk(tokenProgA), mk(tokenProgB), mk(MEMO_PROGRAM_ID), mk(p.owner),
      mk(p.positionPda, false, true), mk(p.positionAta), mk(wp.tokenMintA), mk(wp.tokenMintB),
      mk(quoteIsA ? p.quoteAcct : p.baseAta, false, true), mk(quoteIsA ? p.baseAta : p.quoteAcct, false, true),
      mk(wp.tokenVaultA, false, true), mk(wp.tokenVaultB, false, true), mk(taLower, false, true), mk(taUpper, false, true),
    ];
  }
  const remBlocks = () => [...block(pos.graph), ...block(pos.creator), ...block(pos.dev)];
  function liqFor(share, baseBudget = 20_000_000) {
    const lA = O.liquidityForTokenA(BigInt(baseBudget), sqrtL, sqrtU);
    const lB = O.liquidityForTokenB(BigInt(share), sqrtL, sqrtU);
    const l = lA < lB ? lA : lB;
    return (l * 990n) / 1000n;
  }
  let firstLiqs;
  await test('P408', 'crank_lp_add_split: REAL Orca 3-position increase_liquidity_v2, exact 1500/700/7800 shares + tip', async () => {
    const quoteAmount = 10_000_000;
    const creatorShare = 1_500_000, devShare = 700_000, graphShare = 7_800_000;
    const tip = (quoteAmount * config.graph_crank_tip_bps) / 10000; // 500k
    const liqs = [liqFor(graphShare), liqFor(creatorShare), liqFor(devShare)];
    firstLiqs = liqs;
    const [gvAccC, cfgAccC, gvAtaC, crankerAtaC, edgeAccC] = await Promise.all([
      getAccount(gvAuth), getAccount(configPda()[0]), getAccount(graphAta), getAccount(crankerAta), getAccount(edge),
    ]);
    const gvC = GraphVaultSchema.read(gvAccC.data), cfgC = ConfigSchema.read(cfgAccC.data), eC = GraphEdgeSchema.read(edgeAccC.data);
    const gvBalC = tokenBalance(gvAtaC), crankerC = tokenBalance(crankerAtaC);
    const posC = await Promise.all(Object.values(pos).map((p) => getAccount(p.positionPda).then((a) => O.parsePosition(a.data).liquidity)));
    const ixc = IX.crankLpAddSplit({
      cranker, orcaProgram: ORCA, baseMint: base.publicKey, requestKey: rks[1].publicKey, randomness: randomnessPda(rks[1].publicKey)[0],
      quoteMint: CENTRAL, quoteTokenProgram: TOKEN22, graphVaultAta: graphAta, crankerQuoteAta: crankerAta, edge,
      remaining: remBlocks(), requestId: 9101, liquidityGraph: liqs[0], liquidityCreator: liqs[1], liquidityDev: liqs[2],
      quoteAmount, tokenMaxA: 20_000_000, tokenMaxB: quoteAmount,
    });
    await sendV0([ixc], [cranker], lut, 'crank_lp_add_split 1');
    const [gvAccA, cfgAccA, gvAtaA, crankerAtaA, edgeAccA] = await Promise.all([
      getAccount(gvAuth), getAccount(configPda()[0]), getAccount(graphAta), getAccount(crankerAta), getAccount(edge),
    ]);
    const gvA = GraphVaultSchema.read(gvAccA.data), cfgA = ConfigSchema.read(cfgAccA.data), eA = GraphEdgeSchema.read(edgeAccA.data);
    const posA = await Promise.all(Object.values(pos).map((p) => getAccount(p.positionPda).then((a) => O.parsePosition(a.data).liquidity)));
    eqBig(posA[0] - posC[0], liqs[0], 'graph position liquidity');
    eqBig(posA[1] - posC[1], liqs[1], 'creator position liquidity');
    eqBig(posA[2] - posC[2], liqs[2], 'dev position liquidity');
    eqBig(tokenBalance(gvAtaC) - tokenBalance(gvAtaA), quoteAmount + tip, 'graph vault spent quote+tip');
    eqBig(tokenBalance(crankerAtaA) - crankerC, tip, 'cranker tip');
    eqBig(eA.lp_adds - eC.lp_adds, 1, 'edge.lp_adds');
    eqBig(eA.total_lp_added - eC.total_lp_added, quoteAmount, 'edge.total_lp_added');
    eqBig(gvA.total_spent_lp - gvC.total_spent_lp, quoteAmount, 'gv.total_spent_lp');
    eqBig(gvA.total_crank_tips - gvC.total_crank_tips, tip, 'gv.total_crank_tips');
    eqBig(gvA.lp_adds - gvC.lp_adds, 1, 'gv.lp_adds');
    eqBig(cfgA.total_lp_adds - cfgC.total_lp_adds, 1, 'cfg.total_lp_adds');
    eqBig(cfgA.total_randomness_consumed - cfgC.total_randomness_consumed, 1, 'cfg.total_randomness_consumed');
    return `graph=${graphShare} creator=${creatorShare} dev=${devShare} tip=${tip} liqs=${liqs.join('/')}`;
  });

  await test('P409', 'lock_lp_position kind=1: REAL Orca lock_position freezes creator position token account + creates LockConfig', async () => {
    const p = pos.creator;
    const ixl = IX.lockLpPosition({ baseMint: base.publicKey, kind: 1, positionAuthority: creatorAuth, position: p.positionPda, positionMint: p.positionMint.publicKey, positionTokenAccount: p.positionAta, lockConfig: p.lockConfig, whirlpool: pool });
    await sendIxs([ixl], [], 'lock creator');
    const lockAcc = await getAccount(p.lockConfig);
    assert(lockAcc && lockAcc.owner.equals(ORCA), 'lock_config owned by Orca');
    const tok = await getAccount(p.positionAta);
    assert(tok.data[108] === 2, `creator position token frozen state=${tok.data[108]}`);
    return `lockConfig=${p.lockConfig.toBase58().slice(0, 8)} state=frozen(2)`;
  });
  await test('P410', 'lock_lp_position kind=2: REAL Orca lock_position freezes dev 331n position', async () => {
    const p = pos.dev;
    const ixl = IX.lockLpPosition({ baseMint: base.publicKey, kind: 2, positionAuthority: devAuth, position: p.positionPda, positionMint: p.positionMint.publicKey, positionTokenAccount: p.positionAta, lockConfig: p.lockConfig, whirlpool: pool });
    await sendIxs([ixl], [], 'lock dev');
    const lockAcc = await getAccount(p.lockConfig);
    assert(lockAcc && lockAcc.owner.equals(ORCA), 'dev lock_config owned by Orca');
    const tok = await getAccount(p.positionAta);
    assert(tok.data[108] === 2, `dev position token frozen state=${tok.data[108]}`);
    return `lockConfig=${p.lockConfig.toBase58().slice(0, 8)} state=frozen(2) owner=devPDA(${devAuth.toBase58().slice(0, 8)})`;
  });
  await test('P411', 'adversarial: lock_lp_position kind=0 rejected InvalidBps', async () => {
    const p = pos.creator;
    const sim = await simulateIxs([IX.lockLpPosition({ baseMint: base.publicKey, kind: 0, positionAuthority: creatorAuth, position: p.positionPda, positionMint: p.positionMint.publicKey, positionTokenAccount: p.positionAta, lockConfig: p.lockConfig, whirlpool: pool })], [], 'lock kind0');
    assert(!!sim.err && extractCustomCode(sim.err, sim.logs) === ERR.InvalidBps, `got ${extractCustomCode(sim.err, sim.logs)} ${JSON.stringify(sim.err)}`);
    return 'custom=6003';
  });
  await test('P412', 'adversarial: lock_lp_position kind=1 with dev PDA authority rejected Unauthorized', async () => {
    const p = pos.creator;
    const sim = await simulateIxs([IX.lockLpPosition({ baseMint: base.publicKey, kind: 1, positionAuthority: devAuth, position: p.positionPda, positionMint: p.positionMint.publicKey, positionTokenAccount: p.positionAta, lockConfig: p.lockConfig, whirlpool: pool })], [], 'lock wrong auth');
    assert(!!sim.err && extractCustomCode(sim.err, sim.logs) === ERR.Unauthorized, `got ${extractCustomCode(sim.err, sim.logs)} ${JSON.stringify(sim.err)}`);
    return 'custom=6004';
  });
  await test('P413', 'crank_lp_add_split into ALREADY-LOCKED frozen creator/dev positions succeeds (real Orca increase_liquidity_v2)', async () => {
    const quoteAmount = 6_000_000;
    const creatorShare = 900_000, devShare = 420_000, graphShare = 4_680_000;
    const tip = (quoteAmount * config.graph_crank_tip_bps) / 10000;
    const liqs = [liqFor(graphShare), liqFor(creatorShare), liqFor(devShare)];
    const before = await Promise.all(Object.values(pos).map((p) => getAccount(p.positionPda).then((a) => O.parsePosition(a.data).liquidity)));
    const crankerC = tokenBalance(await getAccount(crankerAta));
    const ixc = IX.crankLpAddSplit({
      cranker, orcaProgram: ORCA, baseMint: base.publicKey, requestKey: rks[2].publicKey, randomness: randomnessPda(rks[2].publicKey)[0],
      quoteMint: CENTRAL, quoteTokenProgram: TOKEN22, graphVaultAta: graphAta, crankerQuoteAta: crankerAta, edge,
      remaining: remBlocks(), requestId: 9102, liquidityGraph: liqs[0], liquidityCreator: liqs[1], liquidityDev: liqs[2],
      quoteAmount, tokenMaxA: 20_000_000, tokenMaxB: quoteAmount,
    });
    await sendV0([ixc], [cranker], lut, 'crank_lp_add_split 2 locked');
    const after = await Promise.all(Object.values(pos).map((p) => getAccount(p.positionPda).then((a) => O.parsePosition(a.data).liquidity)));
    eqBig(after[0] - before[0], liqs[0], 'graph liq +');
    eqBig(after[1] - before[1], liqs[1], 'creator locked liq +');
    eqBig(after[2] - before[2], liqs[2], 'dev locked liq +');
    eqBig(tokenBalance(await getAccount(crankerAta)) - crankerC, tip, 'tip');
    return `creatorLockedLiquidity += ${liqs[1]}, devLockedLiquidity += ${liqs[2]}`;
  });

  await test('P419', 'real Orca swap on graph pool accrues fees to 3 separate positions; collect_lp_fees claims to creator, 331n dev, and GraphVault', async () => {
    // 1) swap quote -> base on our ts=64 pool to generate fees
    await initTickArrays(pool, payer, [0, 5632, 11264]);
    const payerBaseAta = await ensureAta(base.publicKey, L.payer.publicKey, TOKEN);
    await mintToAta(base.publicKey, payerBaseAta, 10_000_000_000);
    const payerQuoteAta = await ensureAta(CENTRAL, L.payer.publicKey, TOKEN22);
    await setTokenAmount(L.payer.publicKey, CENTRAL, 1_000_000_000, TOKEN22);
    const aToB = quoteIsA; // input quote token
    const limit = aToB ? (O.MIN_SQRT_PRICE_X64 + 1n) : (O.MAX_SQRT_PRICE_X64 - 1n);
    const swapIx = O.ixSwapV2({ pool: wp, tokenProgramA: tokenProgA, tokenProgramB: tokenProgB, tokenAuthority: L.payer.publicKey, tokenOwnerAccountA: quoteIsA ? payerQuoteAta : payerBaseAta, tokenOwnerAccountB: quoteIsA ? payerBaseAta : payerQuoteAta, amount: 5_000_000n, otherAmountThreshold: 0n, sqrtPriceLimit: limit, aToB });
    await sendIxs([swapIx], [], 'direct Orca swap for fees');
    // 2) claim fees for all 3 beneficiaries
    const devWallet = new PublicKey('331nEBz4i3XjyaUHVyHnpw9xBoW7D6P1qMPnUPd76Mth');
    const vaultAcc = await getAccount(L.configPda()[0]);
    const routeNow = RouteSchema.read((await getAccount(route)).data);
    const claims = [
      { kind: 1, auth: creatorAuth, beneficiary: routeNow.creator, pos: pos.creator },
      { kind: 2, auth: devAuth, beneficiary: devWallet, pos: pos.dev },
      { kind: 0, auth: gvAuth, beneficiary: gvAuth, pos: pos.graph },
    ];
    const results = [];
    for (const c of claims) {
      const destBase = await ensureAta(base.publicKey, c.beneficiary, TOKEN);
      const destQuote = await ensureAta(CENTRAL, c.beneficiary, TOKEN22);
      const destA = quoteIsA ? destQuote : destBase;
      const destB = quoteIsA ? destBase : destQuote;
      const beforeB = tokenBalance(await getAccount(quoteIsA ? destA : destB));
      const rem = [
        mk(pool, false, true), mk(c.auth), mk(c.pos.positionPda, false, true), mk(c.pos.positionAta),
        mk(wp.tokenMintA), mk(wp.tokenMintB), mk(destA, false, true), mk(wp.tokenVaultA, false, true),
        mk(destB, false, true), mk(wp.tokenVaultB, false, true), mk(tokenProgA), mk(tokenProgB), mk(MEMO_PROGRAM_ID),
        mk(taLower), mk(taUpper),
      ];
      const ixc = IX.collectLpFees({ baseMint: base.publicKey, kind: c.kind, edge, remaining: rem });
      await sendIxs([ixc], [], `collect_lp_fees kind=${c.kind}`);
      await new Promise((r) => setTimeout(r, 350));
      const afterB = tokenBalance(await getAccount(quoteIsA ? destA : destB));
      const delta = afterB - beforeB;
      assert(delta > 0n, `kind ${c.kind} claimed 0 quote fees`);
      results.push(`kind${c.kind}(${c.beneficiary.toBase58().slice(0, 6)})=+${delta}`);
    }
    return results.join(' ');
  });

  // --- adversarial split cases ---
  await test('P414', 'adversarial: crank_lp_add_split replay consumed randomness rejected RandomnessUsed', async () => {
    const ixc = IX.crankLpAddSplit({
      cranker, orcaProgram: ORCA, baseMint: base.publicKey, requestKey: rks[1].publicKey, randomness: randomnessPda(rks[1].publicKey)[0],
      quoteMint: CENTRAL, quoteTokenProgram: TOKEN22, graphVaultAta: graphAta, crankerQuoteAta: crankerAta, edge,
      remaining: remBlocks(), requestId: 9101, liquidityGraph: firstLiqs[0], liquidityCreator: firstLiqs[1], liquidityDev: firstLiqs[2],
      quoteAmount: 1_000_000, tokenMaxA: 20_000_000, tokenMaxB: 1_000_000,
    });
    const sim = await simulateV0([ixc], [cranker], lut);
    assert(!!sim.err && extractCustomCode(sim.err, sim.logs) === ERR.RandomnessUsed, `got ${extractCustomCode(sim.err, sim.logs)} ${JSON.stringify(sim.err)}`);
    return 'custom=6014';
  });
  await test('P415', 'adversarial: crank_lp_add_split wrong block authority rejected InvalidAccount', async () => {
    const rem = remBlocks();
    rem[15 + 4] = mk(gvAuth); // creator block authority replaced with graph authority
    const ixc = IX.crankLpAddSplit({
      cranker, orcaProgram: ORCA, baseMint: base.publicKey, requestKey: rks[3].publicKey, randomness: randomnessPda(rks[3].publicKey)[0],
      quoteMint: CENTRAL, quoteTokenProgram: TOKEN22, graphVaultAta: graphAta, crankerQuoteAta: crankerAta, edge,
      remaining: rem, requestId: 9103, liquidityGraph: 1000000n, liquidityCreator: 1000000n, liquidityDev: 1000000n,
      quoteAmount: 1_000_000, tokenMaxA: 20_000_000, tokenMaxB: 1_000_000,
    });
    const sim = await simulateV0([ixc], [cranker], lut);
    assert(!!sim.err && extractCustomCode(sim.err, sim.logs) === ERR.InvalidAccount, `got ${extractCustomCode(sim.err, sim.logs)} ${JSON.stringify(sim.err)} logs=${(sim.logs || []).slice(-4).join(' | ')}`);
    return 'custom=6005';
  });
  await test('P416', 'adversarial: crank_lp_add_split fewer than 45 remaining accounts rejected MissingAccounts', async () => {
    const ixc = IX.crankLpAddSplit({
      cranker, orcaProgram: ORCA, baseMint: base.publicKey, requestKey: rks[4].publicKey, randomness: randomnessPda(rks[4].publicKey)[0],
      quoteMint: CENTRAL, quoteTokenProgram: TOKEN22, graphVaultAta: graphAta, crankerQuoteAta: crankerAta, edge,
      remaining: remBlocks().slice(0, 15), requestId: 9104, liquidityGraph: 1000000n, liquidityCreator: 1000000n, liquidityDev: 1000000n,
      quoteAmount: 1_000_000, tokenMaxA: 20_000_000, tokenMaxB: 1_000_000,
    });
    const sim = await simulateV0([ixc], [cranker], lut);
    assert(!!sim.err && extractCustomCode(sim.err, sim.logs) === ERR.MissingAccounts, `got ${extractCustomCode(sim.err, sim.logs)} ${JSON.stringify(sim.err)} logs=${(sim.logs || []).slice(-4).join(' | ')}`);
    return 'custom=6021';
  });
  await test('P417', 'adversarial: crank_lp_add_split wrong orca_program rejected InvalidProgram', async () => {
    const ixc = IX.crankLpAddSplit({
      cranker, orcaProgram: SYSTEM_PROGRAM_ID, baseMint: base.publicKey, requestKey: rks[1].publicKey, randomness: randomnessPda(rks[1].publicKey)[0],
      quoteMint: CENTRAL, quoteTokenProgram: TOKEN22, graphVaultAta: graphAta, crankerQuoteAta: crankerAta, edge,
      remaining: remBlocks(), requestId: 9101, liquidityGraph: 1n, liquidityCreator: 1n, liquidityDev: 1n,
      quoteAmount: 1_000_000, tokenMaxA: 20_000_000, tokenMaxB: 1_000_000,
    });
    const sim = await simulateV0([ixc], [cranker], lut);
    assert(!!sim.err && extractCustomCode(sim.err, sim.logs) === ERR.InvalidProgram, `got ${extractCustomCode(sim.err, sim.logs)} ${JSON.stringify(sim.err)}`);
    return 'custom=6025';
  });
  await test('P418', 'adversarial: crank_lp_add_split wrong quote_mint rejected InvalidQuoteMint', async () => {
    const ixc = IX.crankLpAddSplit({
      cranker, orcaProgram: ORCA, baseMint: base.publicKey, requestKey: rks[1].publicKey, randomness: randomnessPda(rks[1].publicKey)[0],
      quoteMint: L.TOROSOL, quoteTokenProgram: TOKEN22, graphVaultAta: graphAta, crankerQuoteAta: crankerAta, edge,
      remaining: remBlocks(), requestId: 9101, liquidityGraph: 1n, liquidityCreator: 1n, liquidityDev: 1n,
      quoteAmount: 1_000_000, tokenMaxA: 20_000_000, tokenMaxB: 1_000_000, graphVault: gvAuth,
    });
    const sim = await simulateV0([ixc], [cranker], lut);
    assert(!!sim.err && extractCustomCode(sim.err, sim.logs) === ERR.InvalidQuoteMint, `got ${extractCustomCode(sim.err, sim.logs)} ${JSON.stringify(sim.err)}`);
    return 'custom=6007';
  });
}

(async () => {
  try { await main(); }
  catch (e) { console.error('FATAL in phase4:', e); record('FATAL', 'phase4 aborted', false, String(e.stack || e).slice(0, 1500)); }
  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  console.log(`\n=== PHASE4 SUMMARY: ${passed} passed, ${failed} failed (${results.length} checks) ===`);
  const outPath = path.join(__dirname, 'uat_phase4_report.json');
  fs.writeFileSync(outPath, JSON.stringify({ ts: new Date().toISOString(), phase: 4, passed, failed, results }, null, 2));
  console.log('report:', outPath);
  process.exit(failed ? 1 : 0);
})();
