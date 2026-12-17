#!/usr/bin/env node
/**
 * MAINNET Phase 5 full-feature UAT (real SOL + real Orca + real central quote token):
 *  - fund GraphVault with real central CafN token (bought via Jupiter; transferred on-chain)
 *  - launch route by player creator, creator/dev LP shares 1500/700 bps
 *  - crank_graph_extend -> real Orca Kingmaker pool + edge
 *  - open 3 real Orca positions owned by GraphVault PDA, creator PDA, dev 331n PDA
 *  - crank_lp_add_split (v0+ALT tx) exact shares + tip
 *  - lock_lp_position (real Orca lock_position) creator + dev positions (frozen)
 *  - second crank_lp_add_split into locked positions
 *  - real Orca swap generates fees; collect_lp_fees claims to creator, 331n, GraphVault
 *  - crank_fees venue ORCA real swap buyback + real SPL burn
 */
const fs = require('fs');
const path = require('path');
const L = require('./uat_lib.cjs');
const O = require('./orca_helpers.cjs');
const { Keypair, PublicKey, SystemProgram, AddressLookupTableProgram, TransactionMessage, VersionedTransaction, ComputeBudgetProgram } = require('/Users/stacc/.gemini/antigravity/scratch/kash-longtail-stack/ops/pump-sdk-deps/node_modules/@solana/web3.js');
const { getAssociatedTokenAddressSync, createTransferCheckedInstruction, createInitializeAccount3Instruction } = require('/Users/stacc/.gemini/antigravity/scratch/kash-longtail-stack/ops/pump-sdk-deps/node_modules/@solana/spl-token');
const {
  conn, payer, CENTRAL, TOROSOL, KINGMAKER, ORCA, TOKEN, TOKEN22, MEMO_PROGRAM_ID, SYSTEM_PROGRAM_ID,
  IX, sendIxs, getAccount, setTokenAmount, configPda, routePda, graphVaultPda, edgePda, randomnessPda,
  createTestMint, RouteSchema, ConfigSchema, GraphVaultSchema, GraphEdgeSchema, RandomnessSchema,
  hash32, ensureAta, mintToAta, tokenBalance, sleep, fundKeypair, rpcCall,
} = L;
const STATE = path.join(__dirname, 'state'); fs.mkdirSync(STATE, { recursive: true });
const results = []; function rec(id, ok, detail) { results.push({ id, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${id} — ${detail}`); }
async function test(id, fn) { try { const d = await fn(); rec(id, true, d || ''); } catch (e) { rec(id, false, String(e.message || e).slice(0, 350)); } }
async function waitAcc(pk, pred = null, ms = 20000) { const end = Date.now() + ms; let a = null; while (Date.now() < end) { a = await getAccount(pk).catch(() => null); if (a && (!pred || pred(a))) return a; await sleep(450); } return a; }
function deriveU64(seed, salt) { const x = Buffer.alloc(8); for (let i = 0; i < 8; i++) x[i] = seed[i] ^ seed[(i + 8) % 32] ^ (((salt & 0xff) + i) & 0xff); return x.readBigUInt64LE(0); }
function findSeedWithR0(desiredIdx) { for (let i = 0; i < 1000000; i++) { const seed = Buffer.alloc(32); seed.writeUInt32LE(i, 0); seed[31] = 0x5a; if (Number(deriveU64(seed, 11) & 3n) === desiredIdx) return seed; } throw new Error('no seed'); }
async function transferQuote(fromOwner, toOwner, amount) {
  const src = await ensureAta(CENTRAL, fromOwner, TOKEN22);
  const dst = await ensureAta(CENTRAL, toOwner, TOKEN22);
  const ix = createTransferCheckedInstruction(src, CENTRAL, dst, fromOwner, BigInt(amount), 6, [], TOKEN22);
  return sendIxs([ix], [], 'transfer central quote');
}
async function createRawTokenAccount(mint, owner, tokenProgram) {
  const kp = Keypair.generate();
  const lamports = await conn.getMinimumBalanceForRentExemption(165);
  const ixs = [SystemProgram.createAccount({ fromPubkey: payer.publicKey, newAccountPubkey: kp.publicKey, space: 165, lamports, programId: tokenProgram }), createInitializeAccount3Instruction(kp.publicKey, mint, owner, tokenProgram)];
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
  await sleep(900);
  const uniq = [...new Map(addresses.map((a) => [a.toBase58(), a])).values()].filter((a) => !a.equals(payer.publicKey));
  for (let i = 0; i < uniq.length; i += 18) {
    const chunk = uniq.slice(i, i + 18);
    const extendIx = AddressLookupTableProgram.extendLookupTable({ lookupTable: lutAddress, authority: payer.publicKey, payer: payer.publicKey, addresses: chunk });
    await sendIxs([extendIx], [], 'extendLUT');
    await sleep(900);
  }
  await sleep(900);
  const acc = (await conn.getAddressLookupTable(lutAddress)).value;
  if (!acc) throw new Error('LUT not active');
  return acc;
}
function compileV0(ixs, signers, lut, blockhash) {
  const msg = new TransactionMessage({ payerKey: payer.publicKey, recentBlockhash: blockhash, instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), ...ixs] }).compileToV0Message([lut]);
  const vtx = new VersionedTransaction(msg);
  const uniq = []; for (const k of [payer, ...signers]) if (!uniq.some((u) => u.publicKey.equals(k.publicKey))) uniq.push(k);
  vtx.sign(uniq); return vtx;
}
async function sendV0(ixs, signers, lut, label) {
  const bh = (await rpcCall('getLatestBlockhash', [{ commitment: 'confirmed' }])).value.blockhash;
  const vtx = compileV0(ixs, signers, lut, bh);
  let sig; try { sig = await conn.sendRawTransaction(vtx.serialize(), { skipPreflight: false, maxRetries: 3 }); } catch (e) { throw new Error(`${label} v0 send: ${e.message}`); }
  for (let i = 0; i < 200; i++) {
    const r = await rpcCall('getSignatureStatuses', [[sig], { searchTransactionHistory: true }]).catch(() => ({ value: [null] }));
    const st = r.value && r.value[0];
    if (st) { if (st.err) throw new Error(`${label} v0 err ${JSON.stringify(st.err)}`); if (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized') return sig; }
    await sleep(300);
  }
  throw new Error(label + ' v0 confirm timeout');
}

(async () => {
  console.log('MAINNET PHASE 5 program', L.PROGRAM_ID.toBase58(), 'vault', payer.publicKey.toBase58());
  const players = JSON.parse(fs.readFileSync(path.join(STATE, 'mainnet_players.json'), 'utf8')).map((s) => Keypair.fromSecretKey(Uint8Array.from(s)));
  const creator = players[0], cranker = players[4];
  const cfgAcc = await getAccount(configPda()[0]);
  if (!cfgAcc) throw new Error('config missing');
  let config = ConfigSchema.read(cfgAcc.data);
  if (config.paused) { await sendIxs([IX.setConfig({ graphCrankTipBps: config.graph_crank_tip_bps, arbFeeBps: config.arb_fee_bps, maxSlippageBps: config.max_slippage_bps, paused: 0 })], [], 'unpause'); config = ConfigSchema.read((await getAccount(configPda()[0])).data); }

  const [gvAuth] = graphVaultPda(CENTRAL);
  const graphAta = await ensureAta(CENTRAL, gvAuth, TOKEN22);
  await test('P5-01 fund GraphVault with REAL central CafN token from vault (Jupiter-bought)', async () => {
    const crankerBal = (await getAccount(cranker.publicKey))?.lamports || 0;
    if (crankerBal < 250_000_000) await sendIxs([SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: cranker.publicKey, lamports: 250_000_000 - crankerBal })], [], 'fund cranker');
    const before = tokenBalance(await getAccount(graphAta));
    const sig = await transferQuote(payer.publicKey, gvAuth, 300_000_000);
    const after = tokenBalance(await waitAcc(graphAta, (a) => tokenBalance(a) >= before + 300_000_000n));
    if (after - before !== 300_000_000n) throw new Error(`gv delta ${after - before}`);
    return `gvAta=${graphAta.toBase58().slice(0, 8)} +300,000,000 atoms sig=${sig.slice(0, 10)}`;
  });

  // launch route + entropy
  const base = await createTestMint(6, { lessThan: CENTRAL });
  const route = routePda(base.publicKey)[0];
  const edge = edgePda(base.publicKey, CENTRAL)[0];
  await test('P5-02 launch_route by creator player + set_lp_shares 1500/700', async () => {
    await sendIxs([IX.launchRoute({ creator, baseMint: base.publicKey, venue: 2, buyback: 3000, back: 2000, graphExtend: 2000, lpAdd: 2000, bounty: 500, treasury: 500, backTo: creator.publicKey })], [creator], 'launch p5');
    await sendIxs([IX.setLpShares({ creator, baseMint: base.publicKey, creatorLpShareBps: 1500, devLpShareBps: 700 })], [creator], 'shares p5');
    const r = RouteSchema.read((await waitAcc(route, (a) => { try { return RouteSchema.read(a.data).dev_lp_share_bps === 700; } catch (_) { return false; } })).data);
    return `mint=${base.publicKey.toBase58().slice(0, 8)} route=${route.toBase58().slice(0, 8)} shares=${r.creator_lp_share_bps}/${r.dev_lp_share_bps}`;
  });
  const seeds = [findSeedWithR0(3), Buffer.alloc(32, 0x91), Buffer.alloc(32, 0x92)];
  const rks = seeds.map(() => Keypair.generate());
  await test('P5-03 commit + later-slot reveal 3 real mainnet entropy requests', async () => {
    for (let i = 0; i < 3; i++) await sendIxs([IX.commitRandomness({ requestKey: rks[i].publicKey, requestId: 9500 + i, seedHash: hash32(seeds[i]), mode: 0 })], [], 'commit p5');
    await sleep(1300);
    for (let i = 0; i < 3; i++) { await sendIxs([IX.revealRandomness({ requestKey: rks[i].publicKey, requestId: 9500 + i, seed: seeds[i] })], [], 'reveal p5'); }
    for (let i = 0; i < 3; i++) { const a = await waitAcc(randomnessPda(rks[i].publicKey)[0], (x) => { try { return RandomnessSchema.read(x.data).state === 1; } catch (_) { return false; } }); if (!a) throw new Error('rand not revealed'); }
    return '3 entropy requests REVEALED';
  });

  let pool, wp, taLower, taUpper;
  await test('P5-04 crank_graph_extend REAL Orca Kingmaker pool + edge on mainnet', async () => {
    const o = O.orcaInitPoolAccounts({ orcaConfig: KINGMAKER, mintA: base.publicKey, mintB: CENTRAL, tokenProgramA: TOKEN, tokenProgramB: TOKEN22, funder: cranker, tickSpacing: 64 });
    pool = o.pdas.whirlpool;
    const ixc = IX.crankGraphExtend({ cranker, requestKey: rks[0].publicKey, randomness: randomnessPda(rks[0].publicKey)[0], quoteMint: CENTRAL, quoteTokenProgram: TOKEN22, graphVaultAta: graphAta, crankerQuoteAta: await ensureAta(CENTRAL, cranker.publicKey, TOKEN22), baseMint: base.publicKey, orcaPool: pool, orcaConfig: KINGMAKER, remaining: o.accounts, requestId: 9500, sqrtPrice: O.Q64, minSeedBps: 500, maxSeedBps: 1000 });
    await sendIxs([ixc], [cranker, o.vaultAKp, o.vaultBKp], 'graph extend mainnet');
    wp = O.parseWhirlpool((await waitAcc(pool, (a) => a.owner.equals(ORCA) && a.data.length >= 653)).data); wp.key = pool;
    const e = GraphEdgeSchema.read((await waitAcc(edge)).data);
    if (!e.orca_pool.equals(pool)) throw new Error('edge mismatch');
    return `pool=${pool.toBase58().slice(0, 8)} ts=${wp.tickSpacing} seed=${e.seed_amount} edge=${edge.toBase58().slice(0, 8)}`;
  });

  const routeData = RouteSchema.read((await getAccount(route)).data);
  const creatorAuth = routeData.creator_authority;
  const devAuth = L.pda([Buffer.from('dev'), base.publicKey.toBuffer()])[0];
  const tickSpacing = 64, tickLower = -2816, tickUpper = 2816;
  const sqrtL = O.sqrtPriceFromTickIndex(tickLower), sqrtU = O.sqrtPriceFromTickIndex(tickUpper);
  const pos = {};
  await test('P5-05 open 3 REAL Orca mainnet positions (graph PDA, creator PDA, dev 331n PDA) + funds', async () => {
    await initTickArrays(pool, payer, [O.startTickIndex(tickLower, tickSpacing), O.startTickIndex(tickUpper, tickSpacing), 0, 5632, 11264]);
    taLower = O.deriveTickArrayPda(pool, O.startTickIndex(tickLower, tickSpacing));
    taUpper = O.deriveTickArrayPda(pool, O.startTickIndex(tickUpper, tickSpacing));
    const payerBaseAta = await ensureAta(base.publicKey, payer.publicKey, TOKEN);
    await mintToAta(base.publicKey, payerBaseAta, 500_000_000_000);
    for (const [name, owner] of Object.entries({ graph: gvAuth, creator: creatorAuth, dev: devAuth })) {
      const baseAta = await ensureAta(base.publicKey, owner, TOKEN);
      await mintToAta(base.publicKey, baseAta, 40_000_000);
      const quoteAcct = await createRawTokenAccount(CENTRAL, owner, TOKEN22);
      const positionMint = Keypair.generate();
      const positionPda = O.derivePositionPda(positionMint.publicKey);
      const positionAta = getAssociatedTokenAddressSync(positionMint.publicKey, owner, true, TOKEN22);
      const openIx = O.ixOpenPositionT22({ funder: payer.publicKey, owner, position: positionPda, positionMint: positionMint.publicKey, positionTokenAccount: positionAta, whirlpool: pool, tickLower, tickUpper, withTokenMetadata: false });
      await sendIxs([openIx], [positionMint], `open ${name}`);
      pos[name] = { owner, baseAta, quoteAcct, positionMint, positionPda, positionAta, lockConfig: PublicKey.findProgramAddressSync([Buffer.from('lock_config'), positionPda.toBuffer()], ORCA)[0] };
    }
    return `graph=${pos.graph.positionPda.toBase58().slice(0, 8)} creator=${pos.creator.positionPda.toBase58().slice(0, 8)} dev=${pos.dev.positionPda.toBase58().slice(0, 8)}`;
  });
  const quoteIsA = wp.tokenMintA.equals(CENTRAL);
  const tokenProgA = quoteIsA ? TOKEN22 : TOKEN, tokenProgB = quoteIsA ? TOKEN : TOKEN22;
  function block(p) { return [L.mk(pool, false, true), L.mk(tokenProgA), L.mk(tokenProgB), L.mk(MEMO_PROGRAM_ID), L.mk(p.owner), L.mk(p.positionPda, false, true), L.mk(p.positionAta), L.mk(wp.tokenMintA), L.mk(wp.tokenMintB), L.mk(quoteIsA ? p.quoteAcct : p.baseAta, false, true), L.mk(quoteIsA ? p.baseAta : p.quoteAcct, false, true), L.mk(wp.tokenVaultA, false, true), L.mk(wp.tokenVaultB, false, true), L.mk(taLower, false, true), L.mk(taUpper, false, true)]; }
  const remBlocks = () => [...block(pos.graph), ...block(pos.creator), ...block(pos.dev)];
  function liqFor(share) { const lA = O.liquidityForTokenA(20_000_000n, sqrtL, sqrtU); const lB = O.liquidityForTokenB(BigInt(share), sqrtL, sqrtU); const l = lA < lB ? lA : lB; return (l * 980n) / 1000n; }
  let lut;
  await test('P5-06 create mainnet v0 Address Lookup Table for 45-account split tx', async () => {
    const sample = [configPda()[0], route, edge, randomnessPda(rks[1].publicKey)[0], rks[1].publicKey, gvAuth, CENTRAL, TOROSOL, TOKEN, TOKEN22, MEMO_PROGRAM_ID, ORCA, KINGMAKER, graphAta, await ensureAta(CENTRAL, cranker.publicKey, TOKEN22), SYSTEM_PROGRAM_ID, L.PROGRAM_ID, pool, wp.tokenMintA, wp.tokenMintB, wp.tokenVaultA, wp.tokenVaultB, taLower, taUpper, creatorAuth, devAuth, pos.graph.positionPda, pos.graph.positionAta, pos.creator.positionPda, pos.creator.positionAta, pos.dev.positionPda, pos.dev.positionAta, pos.graph.baseAta, pos.creator.baseAta, pos.dev.baseAta, pos.graph.quoteAcct, pos.creator.quoteAcct, pos.dev.quoteAcct];
    lut = await makeLookupTable(sample);
    return `lut=${lut.key.toBase58().slice(0, 8)} addresses=${lut.state.addresses.length}`;
  });
  let firstLiqs;
  await test('P5-07 crank_lp_add_split on mainnet: REAL Orca 3 positions, shares 1500/700/7800 + tip', async () => {
    const quoteAmount = 20_000_000, creatorShare = 3_000_000, devShare = 1_400_000, graphShare = 15_600_000;
    const tip = Math.floor(quoteAmount * config.graph_crank_tip_bps / 10000);
    const liqs = [liqFor(graphShare), liqFor(creatorShare), liqFor(devShare)]; firstLiqs = liqs;
    const crankerAta = await ensureAta(CENTRAL, cranker.publicKey, TOKEN22);
    const gvAtaBefore = tokenBalance(await getAccount(graphAta));
    const crankerBefore = tokenBalance(await getAccount(crankerAta));
    const before = await Promise.all(Object.values(pos).map((p) => getAccount(p.positionPda).then((a) => O.parsePosition(a.data).liquidity)));
    const ixc = IX.crankLpAddSplit({ cranker, orcaProgram: ORCA, baseMint: base.publicKey, requestKey: rks[1].publicKey, randomness: randomnessPda(rks[1].publicKey)[0], quoteMint: CENTRAL, quoteTokenProgram: TOKEN22, graphVaultAta: graphAta, crankerQuoteAta: crankerAta, edge, remaining: remBlocks(), requestId: 9501, liquidityGraph: liqs[0], liquidityCreator: liqs[1], liquidityDev: liqs[2], quoteAmount, tokenMaxA: 20_000_000, tokenMaxB: quoteAmount });
    const sig = await sendV0([ixc], [cranker], lut, 'crank_lp_add_split mainnet');
    await sleep(1500);
    const after = await Promise.all(Object.values(pos).map((p) => waitAcc(p.positionPda).then((a) => O.parsePosition(a.data).liquidity)));
    if (after[0] - before[0] !== liqs[0] || after[1] - before[1] !== liqs[1] || after[2] - before[2] !== liqs[2]) throw new Error('position liq deltas mismatch');
    const gvAtaAfter = tokenBalance(await getAccount(graphAta)), crankerAfter = tokenBalance(await getAccount(crankerAta));
    if (gvAtaBefore - gvAtaAfter !== BigInt(quoteAmount + tip)) throw new Error('gv spend mismatch');
    if (crankerAfter - crankerBefore !== BigInt(tip)) throw new Error('tip mismatch');
    return `sig=${sig.slice(0, 10)} graph=${graphShare} creator=${creatorShare} dev=${devShare} tip=${tip}`;
  });
  await test('P5-08 lock_lp_position REAL Orca lock_position mainnet (creator + dev 331n frozen)', async () => {
    for (const [kind, p] of [[1, pos.creator], [2, pos.dev]]) {
      const ix = IX.lockLpPosition({ baseMint: base.publicKey, kind, positionAuthority: kind === 1 ? creatorAuth : devAuth, position: p.positionPda, positionMint: p.positionMint.publicKey, positionTokenAccount: p.positionAta, lockConfig: p.lockConfig, whirlpool: pool });
      await sendIxs([ix], [], `lock mainnet kind=${kind}`);
      await sleep(1500);
      const tok = await waitAcc(p.positionAta, (a) => a.data[108] === 2, 25000);
      const lc = await waitAcc(p.lockConfig, (a) => a.owner.equals(ORCA), 25000);
      if (!tok || tok.data[108] !== 2 || !lc || !lc.owner.equals(ORCA)) throw new Error(`lock verify failed kind ${kind} state=${tok && tok.data[108]} lc=${!!lc}`);
    }
    return `creatorLock=${pos.creator.lockConfig.toBase58().slice(0, 8)} state=frozen(2) devLock=${pos.dev.lockConfig.toBase58().slice(0, 8)} state=frozen(2)`;
  });
  await test('P5-09 second crank_lp_add_split into frozen locked positions on mainnet', async () => {
    const quoteAmount = 12_000_000, graphShare = 9_360_000, creatorShare = 1_800_000, devShare = 840_000;
    const liqs = [liqFor(graphShare), liqFor(creatorShare), liqFor(devShare)];
    const before = await Promise.all(Object.values(pos).map((p) => getAccount(p.positionPda).then((a) => O.parsePosition(a.data).liquidity)));
    const ixc = IX.crankLpAddSplit({ cranker, orcaProgram: ORCA, baseMint: base.publicKey, requestKey: rks[2].publicKey, randomness: randomnessPda(rks[2].publicKey)[0], quoteMint: CENTRAL, quoteTokenProgram: TOKEN22, graphVaultAta: graphAta, crankerQuoteAta: await ensureAta(CENTRAL, cranker.publicKey, TOKEN22), edge, remaining: remBlocks(), requestId: 9502, liquidityGraph: liqs[0], liquidityCreator: liqs[1], liquidityDev: liqs[2], quoteAmount, tokenMaxA: 20_000_000, tokenMaxB: quoteAmount });
    const sig = await sendV0([ixc], [cranker], lut, 'split2 mainnet');
    await sleep(1500);
    const after = await Promise.all(Object.values(pos).map((p) => waitAcc(p.positionPda).then((a) => O.parsePosition(a.data).liquidity)));
    if (after[1] - before[1] !== liqs[1] || after[2] - before[2] !== liqs[2]) throw new Error('locked liq delta mismatch');
    return `sig=${sig.slice(0, 10)} creatorLocked+=${liqs[1]} devLocked+=${liqs[2]}`;
  });
  await test('P5-10 real Orca swap on mainnet pool generates fees; collect_lp_fees claims to creator, 331n, GraphVault', async () => {
    const payerBase = await ensureAta(base.publicKey, payer.publicKey, TOKEN);
    await mintToAta(base.publicKey, payerBase, 50_000_000_000);
    const payerQuote = await ensureAta(CENTRAL, payer.publicKey, TOKEN22);
    const aToB = quoteIsA;
    const limit = aToB ? O.MIN_SQRT_PRICE_X64 + 1n : O.MAX_SQRT_PRICE_X64 - 1n;
    const swapIx = O.ixSwapV2({ pool: wp, tokenProgramA: tokenProgA, tokenProgramB: tokenProgB, tokenAuthority: payer.publicKey, tokenOwnerAccountA: quoteIsA ? payerQuote : payerBase, tokenOwnerAccountB: quoteIsA ? payerBase : payerQuote, amount: 5_000_000n, otherAmountThreshold: 0n, sqrtPriceLimit: limit, aToB });
    await sendIxs([swapIx], [], 'mainnet swap fees');
    const devWallet = new PublicKey('331nEBz4i3XjyaUHVyHnpw9xBoW7D6P1qMPnUPd76Mth');
    const claims = [{ kind: 1, auth: creatorAuth, beneficiary: creator.publicKey, pos: pos.creator }, { kind: 2, auth: devAuth, beneficiary: devWallet, pos: pos.dev }, { kind: 0, auth: gvAuth, beneficiary: gvAuth, pos: pos.graph }];
    const outs = [];
    for (const c of claims) {
      const destBase = await ensureAta(base.publicKey, c.beneficiary, TOKEN);
      const destQuote = await ensureAta(CENTRAL, c.beneficiary, TOKEN22);
      const destA = quoteIsA ? destQuote : destBase, destB = quoteIsA ? destBase : destQuote;
      const before = tokenBalance(await getAccount(quoteIsA ? destA : destB));
      const rem = [L.mk(pool, false, true), L.mk(c.auth), L.mk(c.pos.positionPda, false, true), L.mk(c.pos.positionAta), L.mk(wp.tokenMintA), L.mk(wp.tokenMintB), L.mk(destA, false, true), L.mk(wp.tokenVaultA, false, true), L.mk(destB, false, true), L.mk(wp.tokenVaultB, false, true), L.mk(tokenProgA), L.mk(tokenProgB), L.mk(MEMO_PROGRAM_ID), L.mk(taLower), L.mk(taUpper)];
      await sendIxs([IX.collectLpFees({ baseMint: base.publicKey, kind: c.kind, edge, remaining: rem })], [], `collect_lp_fees mainnet kind=${c.kind}`);
      await sleep(1200);
      const after = tokenBalance(await getAccount(quoteIsA ? destA : destB));
      const delta = after - before;
      if (delta <= 0n) throw new Error(`kind ${c.kind} delta ${delta}`);
      outs.push(`kind${c.kind}(${c.beneficiary.toBase58().slice(0, 6)})=+${delta}`);
    }
    return outs.join(' ');
  });
  await test('P5-11 crank_fees mainnet venue=ORCA: REAL swap buyback + REAL SPL burn + splits', async () => {
    const feeVault = await ensureAta(CENTRAL, route, TOKEN22);
    await transferQuote(payer.publicKey, route, 5_000_000);
    await sleep(1200);
    const backAta = await ensureAta(CENTRAL, creator.publicKey, TOKEN22);
    const crankerAta = await ensureAta(CENTRAL, cranker.publicKey, TOKEN22);
    const treasuryAta = await ensureAta(CENTRAL, config.treasury, TOKEN22);
    const baseBuyback = await ensureAta(base.publicKey, route, TOKEN);
    await initTickArrays(pool, payer, tickArrayAccountsForSwap());
    const rem = [L.mk(tokenProgA), L.mk(tokenProgB), L.mk(MEMO_PROGRAM_ID), L.mk(route, false), L.mk(pool, false, true), L.mk(base.publicKey), L.mk(CENTRAL), L.mk(baseBuyback, false, true), L.mk(wp.tokenVaultA, false, true), L.mk(feeVault, false, true), L.mk(wp.tokenVaultB, false, true), ...swapArrays().map((s) => L.mk(O.deriveTickArrayPda(pool, s), false, true)), L.mk(O.deriveOraclePda(pool), false, true)];
    const mintBefore = (await getAccount(base.publicKey)).data.readBigUInt64LE(36);
    const backBefore = tokenBalance(await getAccount(backAta)), crankerBefore = tokenBalance(await getAccount(crankerAta)), treasBefore = tokenBalance(await getAccount(treasuryAta));
    const ixc = IX.crankFees({ cranker, baseMint: base.publicKey, quoteMint: CENTRAL, quoteTokenProgram: TOKEN22, baseTokenProgram: TOKEN, feeVault, backAta, crankerAta, graphVaultAta: graphAta, treasuryAta, baseBuybackVault: baseBuyback, graphVault: gvAuth, remaining: rem, minTokensOut: 0 });
    const sig = await sendIxs([ixc], [cranker], 'crank_fees mainnet');
    await sleep(1500);
    const r = RouteSchema.read((await waitAcc(route, (a) => { try { return RouteSchema.read(a.data).total_fees >= 5_000_000n; } catch (_) { return false; } })).data);
    const feeA = tokenBalance(await getAccount(feeVault));
    const mintAfter = (await getAccount(base.publicKey)).data.readBigUInt64LE(36);
    if (feeA !== 0n) throw new Error('fee vault not zero ' + feeA);
    if (mintBefore - mintAfter <= 0n) throw new Error('no base burned');
    const backD = tokenBalance(await getAccount(backAta)) - backBefore, crankerD = tokenBalance(await getAccount(crankerAta)) - crankerBefore, treasD = tokenBalance(await getAccount(treasuryAta)) - treasBefore;
    if (backD !== 1_000_000n || crankerD !== 250_000n || treasD !== 250_000n) throw new Error(`split mismatch back=${backD} bounty=${crankerD} treas=${treasD}`);
    return `sig=${sig.slice(0, 10)} buyback=1,500,000 burned=${mintBefore - mintAfter} back=${backD} bounty=${crankerD} treasury=${treasD} route.total_fees=${r.total_fees}`;
  });
  function swapArrays() { const s0 = O.startTickIndex(wp.tickCurrentIndex, tickSpacing); return [s0, s0 + 88 * tickSpacing, s0 + 2 * 88 * tickSpacing]; }
  function tickArrayAccountsForSwap() { return swapArrays(); }

  const passed = results.filter((r) => r.ok).length, failed = results.length - passed;
  console.log(`\n=== MAINNET PHASE 5 SUMMARY: ${passed} passed, ${failed} failed (${results.length}) ===`);
  fs.writeFileSync(path.join(STATE, 'mainnet_phase5_report.json'), JSON.stringify({ ts: new Date().toISOString(), programId: L.PROGRAM_ID.toBase58(), passed, failed, results, launch: { baseMint: base.publicKey.toBase58(), route, pool: pool.toBase58(), edge, creator: creator.publicKey.toBase58(), cranker: cranker.publicKey.toBase58(), positions: Object.fromEntries(Object.entries(pos).map(([k, v]) => [k, { position: v.positionPda.toBase58(), token: v.positionAta.toBase58(), lockConfig: v.lockConfig.toBase58() }])) } }, null, 2));
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
