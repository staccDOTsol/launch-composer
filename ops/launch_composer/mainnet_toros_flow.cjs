#!/usr/bin/env node
/** MAINNET toroSOL-quoted full Orca flow: launch_route_quote(TOROSOL) -> crank_graph_extend ->
 * 3 PDA positions -> crank_lp_add_split -> lock creator/dev -> split2 locked -> swap fees ->
 * collect_lp_fees (creator/331n/graph) -> crank_fees venue=ORCA buyback+burn splits (toroSOL quote, 5% T22 fee). */
process.env.UAT_RPC = process.env.UAT_RPC || 'https://solana-rpc.publicnode.com';
process.env.UAT_PAYER = process.env.UAT_PAYER || process.env.HOME + '/.config/holoio/vault.json';
const fs = require('fs'), path = require('path');
const L = require('./uat_lib.cjs'); const O = require('./orca_helpers.cjs'); const IX = L.IX;
const { Keypair, PublicKey, SystemProgram, AddressLookupTableProgram, TransactionMessage, VersionedTransaction, ComputeBudgetProgram } = require('/Users/stacc/.gemini/antigravity/scratch/kash-longtail-stack/ops/pump-sdk-deps/node_modules/@solana/web3.js');
const { getAssociatedTokenAddressSync, createTransferCheckedInstruction, createInitializeAccount3Instruction, createTransferInstruction } = require('/Users/stacc/.gemini/antigravity/scratch/kash-longtail-stack/ops/pump-sdk-deps/node_modules/@solana/spl-token');
const Q = L.TOROSOL, QPROG = L.TOKEN22, QDEC = 9;
const STATE = path.join(__dirname, 'state'); const results = [];
function rec(id, ok, detail) { results.push({ id, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${id} — ${detail}`); }
async function test(id, fn) { try { const d = await fn(); rec(id, true, d || ''); } catch (e) { rec(id, false, String(e.message || e).slice(0, 2200)); } }
async function waitAcc(pk, pred = null, ms = 25000) { const end = Date.now() + ms; let a = null; while (Date.now() < end) { a = await L.getAccount(pk).catch(() => null); if (a && (!pred || pred(a))) return a; await L.sleep(450); } return a; }
function deriveU64(seed, salt) { const x = Buffer.alloc(8); for (let i = 0; i < 8; i++) x[i] = seed[i] ^ seed[(i + 8) % 32] ^ (((salt & 0xff) + i) & 0xff); return x.readBigUInt64LE(0); }
function findSeed(desired) { for (let i = 0; i < 1000000; i++) { const s = Buffer.alloc(32); s.writeUInt32LE(i, 0); s[31] = 0x5a; if (Number(deriveU64(s, 11) & 3n) === desired) return s; } throw new Error('no seed'); }
async function createRawTokenAccount(mint, owner, prog) { const kp = Keypair.generate(); const space = mint.equals(Q) ? 182 : 165; const lam = await L.conn.getMinimumBalanceForRentExemption(space); await L.sendIxs([SystemProgram.createAccount({ fromPubkey: L.payer.publicKey, newAccountPubkey: kp.publicKey, space, lamports: lam, programId: prog }), createInitializeAccount3Instruction(kp.publicKey, mint, owner, prog)], [kp], 'rawToken'); return kp.publicKey; }
async function initTA(poolKey, funder, starts) { const u = [...new Set(starts)]; const ixs = u.map((s) => O.ixInitDynamicTickArray({ whirlpool: poolKey, funder: funder.publicKey, tickArray: O.deriveTickArrayPda(poolKey, s), startTick: s })); if (ixs.length) await L.sendIxs(ixs, [], 'initTA'); }
async function makeLut(addresses) { const slot = await L.rpcCall('getSlot', []); const [createIx, lut] = AddressLookupTableProgram.createLookupTable({ authority: L.payer.publicKey, payer: L.payer.publicKey, recentSlot: slot }); await L.sendIxs([createIx], [], 'createLUT'); await L.sleep(1000); const uniq = [...new Map(addresses.map((a) => [a.toBase58(), a])).values()].filter((a) => !a.equals(L.payer.publicKey)); for (let i = 0; i < uniq.length; i += 18) { await L.sendIxs([AddressLookupTableProgram.extendLookupTable({ lookupTable: lut, authority: L.payer.publicKey, payer: L.payer.publicKey, addresses: uniq.slice(i, i + 18) })], [], 'extendLUT'); await L.sleep(1000); } await L.sleep(1000); const acc = (await L.conn.getAddressLookupTable(lut)).value; if (!acc) throw new Error('LUT inactive'); return acc; }
async function sendV0(ixs, signers, lut, label) { const bh = (await L.rpcCall('getLatestBlockhash', [{ commitment: 'confirmed' }])).value.blockhash; const msg = new TransactionMessage({ payerKey: L.payer.publicKey, recentBlockhash: bh, instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), ...ixs] }).compileToV0Message([lut]); const vtx = new VersionedTransaction(msg); const uniq = []; for (const k of [L.payer, ...signers]) if (!uniq.some((u) => u.publicKey.equals(k.publicKey))) uniq.push(k); vtx.sign(uniq); let sig; try { sig = await L.conn.sendRawTransaction(vtx.serialize(), { skipPreflight: false, maxRetries: 3 }); } catch (e) { throw new Error(`${label} v0 send: ${e.message}`); } for (let i = 0; i < 200; i++) { const r = await L.rpcCall('getSignatureStatuses', [[sig], { searchTransactionHistory: true }]).catch(() => ({ value: [null] })); const st = r.value && r.value[0]; if (st) { if (st.err) throw new Error(`${label} v0 err ${JSON.stringify(st.err)}`); if (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized') return sig; } await L.sleep(300); } throw new Error(label + ' timeout'); }

(async () => {
  const players = JSON.parse(fs.readFileSync(path.join(STATE, 'mainnet_players.json'), 'utf8')).map((s) => Keypair.fromSecretKey(Uint8Array.from(s)));
  const creator = players[0], cranker = players[4];
  const config = L.ConfigSchema.read((await L.getAccount(L.configPda()[0])).data);
  const [gvAuth] = L.graphVaultPda(Q);
  const graphAta = await L.ensureAta(Q, gvAuth, QPROG);
  const vaultToro = await L.ensureAta(Q, L.payer.publicKey, QPROG);
  console.log('vault toroSOL ATA', vaultToro.toBase58(), 'gvAta', graphAta.toBase58());
  await test('T-01 fund toroSOL GraphVault from vault (5% T22 fee)', async () => {
    const cbal = (await L.getAccount(cranker.publicKey))?.lamports || 0; if (cbal < 300_000_000) await L.sendIxs([SystemProgram.transfer({ fromPubkey: L.payer.publicKey, toPubkey: cranker.publicKey, lamports: 300_000_000 - cbal })], [], 'fund cranker');
    const before = L.tokenBalance(await L.getAccount(graphAta));
    if (before >= 40_000_000n) return `already funded gvAta=${before} (T-01 prior run)`;
    const ix = createTransferCheckedInstruction(vaultToro, Q, graphAta, L.payer.publicKey, 50_000_000n, QDEC, [], QPROG);
    const sig = await L.sendIxs([ix], [], 'fund gv toro');
    await L.sleep(1200);
    const after = L.tokenBalance(await waitAcc(graphAta, (a) => L.tokenBalance(a) > before));
    if (after <= before) throw new Error('no toro received'); return `before=${before} after=${after} delta=${after - before} sig=${sig.slice(0, 10)}`;
  });
  const base = await L.createTestMint(6);
  const route = L.routePda(base.publicKey)[0], edge = L.edgePda(base.publicKey, Q)[0];
  await test('T-02 launch_route_quote(TOROSOL 9dp) + set_lp_shares 1500/700', async () => {
    await L.sendIxs([IX.launchRouteQuote({ creator, baseMint: base.publicKey, venue: 2, baseDecimals: 6, quoteMint: Q, quoteDecimals: 9, secondaryQuoteDecimals: 9, buyback: 3000, back: 2000, graphExtend: 2000, lpAdd: 2000, bounty: 500, treasury: 500, backTo: creator.publicKey })], [creator], 'launch q toro');
    await L.sendIxs([IX.setLpShares({ creator, baseMint: base.publicKey, creatorLpShareBps: 1500, devLpShareBps: 700 })], [creator], 'shares');
    const r = L.RouteSchema.read((await waitAcc(route, (a) => { try { return L.RouteSchema.read(a.data).dev_lp_share_bps === 700; } catch (_) { return false; } })).data);
    if (!r.quote_mint.equals(Q) || r.quote_decimals !== 9) throw new Error('quote mismatch');
    return `mint=${base.publicKey.toBase58().slice(0, 8)} route=${route.toBase58().slice(0, 8)} quote=${r.quote_mint.toBase58().slice(0, 8)} dec=${r.quote_decimals}`;
  });
  const seeds = [findSeed(3), Buffer.alloc(32, 0xa1), Buffer.alloc(32, 0xa2)], rks = seeds.map(() => Keypair.generate());
  await test('T-03 commit + reveal 3 entropy requests', async () => {
    for (let i = 0; i < 3; i++) await L.sendIxs([IX.commitRandomness({ requestKey: rks[i].publicKey, requestId: 9600 + i, seedHash: L.hash32(seeds[i]), mode: 0 })], [], 'commit');
    await L.sleep(1400);
    for (let i = 0; i < 3; i++) await L.sendIxs([IX.revealRandomness({ requestKey: rks[i].publicKey, requestId: 9600 + i, seed: seeds[i] })], [], 'reveal');
    for (let i = 0; i < 3; i++) { const a = await waitAcc(L.randomnessPda(rks[i].publicKey)[0], (x) => { try { return L.RandomnessSchema.read(x.data).state === 1; } catch (_) { return false; } }); if (!a) throw new Error('not revealed'); }
    return '3 REVEALED';
  });
  let pool, wp;
  await test('T-04 crank_graph_extend REAL Orca Kingmaker pool quoted in toroSOL + edge', async () => {
    const sorted = base.publicKey.toBuffer().compare(Q.toBuffer()) < 0 ? { a: base.publicKey, b: Q, pa: L.TOKEN, pb: L.TOKEN22 } : { a: Q, b: base.publicKey, pa: L.TOKEN22, pb: L.TOKEN };
    const o = O.orcaInitPoolAccounts({ orcaConfig: L.KINGMAKER, mintA: sorted.a, mintB: sorted.b, tokenProgramA: sorted.pa, tokenProgramB: sorted.pb, funder: cranker, tickSpacing: 64 });
    pool = o.pdas.whirlpool;
    const ixc = IX.crankGraphExtend({ cranker, requestKey: rks[0].publicKey, randomness: L.randomnessPda(rks[0].publicKey)[0], quoteMint: Q, quoteTokenProgram: QPROG, graphVaultAta: graphAta, crankerQuoteAta: await L.ensureAta(Q, cranker.publicKey, QPROG), baseMint: base.publicKey, orcaPool: pool, orcaConfig: L.KINGMAKER, remaining: o.accounts, requestId: 9600, sqrtPrice: O.Q64, minSeedBps: 500, maxSeedBps: 1000 });
    await L.sendIxs([ixc], [cranker, o.vaultAKp, o.vaultBKp], 'graph extend toro');
    wp = O.parseWhirlpool((await waitAcc(pool, (a) => a.owner.equals(L.ORCA) && a.data.length >= 653)).data); wp.key = pool;
    const e = L.GraphEdgeSchema.read((await waitAcc(edge)).data); if (!e.orca_pool.equals(pool)) throw new Error('edge mismatch');
    const tzA = wp.tokenMintA.equals(Q);
    const vaultQuote = tzA ? wp.tokenVaultA : wp.tokenVaultB;
    const qb = L.tokenBalance(await L.getAccount(vaultQuote));
    return `pool=${pool.toBase58().slice(0, 8)} mintA=${wp.tokenMintA.toBase58().slice(0, 5)} poolQuoteVault=${qb} (seed=${e.seed_amount}) edge=${edge.toBase58().slice(0, 8)}`;
  });
  const rData = L.RouteSchema.read((await L.getAccount(route)).data);
  const creatorAuth = rData.creator_authority, devAuth = L.pda([Buffer.from('dev'), base.publicKey.toBuffer()])[0];
  const ts = 64, tickLower = -2816, tickUpper = 2816, sqrtL = O.sqrtPriceFromTickIndex(tickLower), sqrtU = O.sqrtPriceFromTickIndex(tickUpper);
  const pos = {}, qIsA = wp.tokenMintA.equals(Q), taLower = O.deriveTickArrayPda(pool, O.startTickIndex(tickLower, ts)), taUpper = O.deriveTickArrayPda(pool, O.startTickIndex(tickUpper, ts));
  await test('T-05 open 3 real Orca toroSOL-quoted positions (graph/creator/dev PDA)', async () => {
    const s0 = O.startTickIndex(wp.tickCurrentIndex, ts); await initTA(pool, L.payer, [O.startTickIndex(tickLower, ts), O.startTickIndex(tickUpper, ts), s0, s0 + 88 * ts, s0 + 2 * 88 * ts, s0 - 88 * ts, s0 - 2 * 88 * ts]);
    const payerBase = await L.ensureAta(base.publicKey, L.payer.publicKey, L.TOKEN); await L.mintToAta(base.publicKey, payerBase, 500_000_000_000);
    for (const [name, owner] of Object.entries({ graph: gvAuth, creator: creatorAuth, dev: devAuth })) {
      const baseAta = await L.ensureAta(base.publicKey, owner, L.TOKEN); await L.mintToAta(base.publicKey, baseAta, 30_000_000);
      const quoteAcct = await createRawTokenAccount(Q, owner, QPROG);
      const kp = Keypair.generate(), pda = O.derivePositionPda(kp.publicKey), ata = getAssociatedTokenAddressSync(kp.publicKey, owner, true, QPROG);
      await L.sendIxs([O.ixOpenPositionT22({ funder: L.payer.publicKey, owner, position: pda, positionMint: kp.publicKey, positionTokenAccount: ata, whirlpool: pool, tickLower, tickUpper, withTokenMetadata: false })], [kp], `open ${name}`);
      pos[name] = { owner, baseAta, quoteAcct, mint: kp.publicKey, pda, ata, lockConfig: PublicKey.findProgramAddressSync([Buffer.from('lock_config'), pda.toBuffer()], L.ORCA)[0] };
    }
    return `graph=${pos.graph.pda.toBase58().slice(0, 8)} creator=${pos.creator.pda.toBase58().slice(0, 8)} dev=${pos.dev.pda.toBase58().slice(0, 8)}`;
  });
  const tpa = qIsA ? L.TOKEN22 : L.TOKEN, tpb = qIsA ? L.TOKEN : L.TOKEN22;
  function blk(p) { return [L.mk(pool, false, true), L.mk(tpa), L.mk(tpb), L.mk(L.MEMO_PROGRAM_ID), L.mk(p.owner), L.mk(p.pda, false, true), L.mk(p.ata), L.mk(wp.tokenMintA), L.mk(wp.tokenMintB), L.mk(qIsA ? p.quoteAcct : p.baseAta, false, true), L.mk(qIsA ? p.baseAta : p.quoteAcct, false, true), L.mk(wp.tokenVaultA, false, true), L.mk(wp.tokenVaultB, false, true), L.mk(taLower, false, true), L.mk(taUpper, false, true)]; }
  const remBlocks = () => [...blk(pos.graph), ...blk(pos.creator), ...blk(pos.dev)];
  function liqFor(share) { const safe = BigInt(Math.floor(share * 0.85)); const lA = O.liquidityForTokenA(20_000_000n, sqrtL, sqrtU), lB = O.liquidityForTokenB(safe, sqrtL, sqrtU); const l = lA < lB ? lA : lB; return (l * 970n) / 1000n; }
  let lut;
  await test('T-06 create LUT', async () => {
    const sample = [L.configPda()[0], route, edge, L.randomnessPda(rks[1].publicKey)[0], rks[1].publicKey, gvAuth, Q, L.CENTRAL, L.TOKEN, L.TOKEN22, L.MEMO_PROGRAM_ID, L.ORCA, L.KINGMAKER, graphAta, await L.ensureAta(Q, cranker.publicKey, QPROG), L.SYSTEM_PROGRAM_ID, L.PROGRAM_ID, pool, wp.tokenMintA, wp.tokenMintB, wp.tokenVaultA, wp.tokenVaultB, taLower, taUpper, creatorAuth, devAuth, pos.graph.pda, pos.graph.ata, pos.creator.pda, pos.creator.ata, pos.dev.pda, pos.dev.ata, pos.graph.baseAta, pos.creator.baseAta, pos.dev.baseAta, pos.graph.quoteAcct, pos.creator.quoteAcct, pos.dev.quoteAcct];
    lut = await makeLut(sample); return `lut=${lut.key.toBase58().slice(0, 8)} n=${lut.state.addresses.length}`;
  });
  await test('T-07 crank_lp_add_split (toroSOL quote, 5% T22 fee accounted) shares 1500/700/7800', async () => {
    const quoteAmount = 8_000_000, graphShare = 6_240_000, creatorShare = 1_200_000, devShare = 560_000, liqs = [liqFor(graphShare), liqFor(creatorShare), liqFor(devShare)];
    const gvBefore = L.tokenBalance(await L.getAccount(graphAta));
    const before = await Promise.all(Object.values(pos).map((p) => L.getAccount(p.pda).then((a) => O.parsePosition(a.data).liquidity)));
    const ixc = IX.crankLpAddSplit({ cranker, orcaProgram: L.ORCA, baseMint: base.publicKey, requestKey: rks[1].publicKey, randomness: L.randomnessPda(rks[1].publicKey)[0], quoteMint: Q, quoteTokenProgram: QPROG, graphVaultAta: graphAta, crankerQuoteAta: await L.ensureAta(Q, cranker.publicKey, QPROG), edge, remaining: remBlocks(), requestId: 9601, liquidityGraph: liqs[0], liquidityCreator: liqs[1], liquidityDev: liqs[2], quoteAmount, tokenMaxA: 20_000_000, tokenMaxB: 16_000_000 });
    const sig = await sendV0([ixc], [cranker], lut, 'split1 toro'); await L.sleep(1500);
    const after = await Promise.all(Object.values(pos).map((p) => L.getAccount(p.pda).then((a) => O.parsePosition(a.data).liquidity)));
    if (after[0] - before[0] !== liqs[0] || after[1] - before[1] !== liqs[1] || after[2] - before[2] !== liqs[2]) throw new Error(`liq deltas ${after.map((x, i) => x - before[i])} exp ${liqs}`);
    const gvSpent = gvBefore - L.tokenBalance(await L.getAccount(graphAta)); if (gvSpent <= 0n) throw new Error('no gv spend');
    return `sig=${sig.slice(0, 10)} shares=${graphShare}/${creatorShare}/${devShare} gvSpent=${gvSpent} liqs=${liqs.join('/')}`;
  });
  await test('T-08 lock creator + dev 331n positions (real Orca LockConfig, frozen)', async () => {
    const outs = [];
    for (const [kind, p] of [[1, pos.creator], [2, pos.dev]]) {
      const pa = await waitAcc(p.pda, (a) => a && a.owner.equals(L.ORCA)); if (!pa) throw new Error('position missing ' + kind);
      const mint = new PublicKey(pa.data.subarray(40, 72)); // Orca Position layout: whirlpool(8..40), positionMint(40..72)
      let tok = await L.getAccount(p.ata);
      if (tok.data[108] !== 2) {
        const sig = await L.sendIxs([IX.lockLpPosition({ baseMint: base.publicKey, kind, positionAuthority: kind === 1 ? creatorAuth : devAuth, position: p.pda, positionMint: mint, positionTokenAccount: p.ata, lockConfig: p.lockConfig, whirlpool: pool })], [], `lock toro k${kind}`);
        outs.push(`k${kind}:sig=${sig.slice(0, 10)}`);
        tok = await waitAcc(p.ata, (a) => a.data[108] === 2);
      } else outs.push(`k${kind}:already-locked`);
      const lc = await waitAcc(p.lockConfig, (a) => a.owner.equals(L.ORCA)); if (!tok || tok.data[108] !== 2 || !lc) throw new Error('lock verify fail ' + kind);
    }
    return `${outs.join(' ')} creator=${pos.creator.lockConfig.toBase58().slice(0, 8)} dev=${pos.dev.lockConfig.toBase58().slice(0, 8)} frozen(2)`;
  });
  await test('T-09 second crank_lp_add_split into LOCKED positions (toroSOL quote)', async () => {
    const quoteAmount = 4_000_000, graphShare = 3_120_000, creatorShare = 600_000, devShare = 280_000, liqs = [liqFor(graphShare), liqFor(creatorShare), liqFor(devShare)];
    const before = await Promise.all(Object.values(pos).map((p) => L.getAccount(p.pda).then((a) => O.parsePosition(a.data).liquidity)));
    const ixc = IX.crankLpAddSplit({ cranker, orcaProgram: L.ORCA, baseMint: base.publicKey, requestKey: rks[2].publicKey, randomness: L.randomnessPda(rks[2].publicKey)[0], quoteMint: Q, quoteTokenProgram: QPROG, graphVaultAta: graphAta, crankerQuoteAta: await L.ensureAta(Q, cranker.publicKey, QPROG), edge, remaining: remBlocks(), requestId: 9602, liquidityGraph: liqs[0], liquidityCreator: liqs[1], liquidityDev: liqs[2], quoteAmount, tokenMaxA: 20_000_000, tokenMaxB: 8_000_000 });
    const sig = await sendV0([ixc], [cranker], lut, 'split2 toro'); await L.sleep(1500);
    const after = await Promise.all(Object.values(pos).map((p) => L.getAccount(p.pda).then((a) => O.parsePosition(a.data).liquidity)));
    if (after[1] - before[1] !== liqs[1] || after[2] - before[2] !== liqs[2]) throw new Error('locked liq delta fail');
    return `sig=${sig.slice(0, 10)} creatorLocked+=${liqs[1]} devLocked+=${liqs[2]}`;
  });
  await test('T-10 real Orca swap generates toroSOL fees; collect_lp_fees pays creator, 331n, GraphVault', async () => {
    const payerBase = await L.ensureAta(base.publicKey, L.payer.publicKey, L.TOKEN); await L.mintToAta(base.publicKey, payerBase, 50_000_000_000);
    wp = O.parseWhirlpool((await waitAcc(pool, (a) => a && a.owner.equals(L.ORCA))).data); wp.key = pool; // fresh tick state
    const aToB = qIsA; // input toroSOL (token B when qIsA=false)
    const limit = aToB ? O.MIN_SQRT_PRICE_X64 + 1n : O.MAX_SQRT_PRICE_X64 - 1n;
    // Keep the swap inside the initialized LP band [-2816, 2816]; beyond tickUpper liquidity is zero and
    // the price would run past the cheap dynamic tick arrays that are initialized on-chain.
    const room = Math.max(0, tickUpper - wp.tickCurrentIndex);
    const swapAmt = room > 1500 ? 2_000_000n : room > 600 ? 400_000n : room > 250 ? 150_000n : 60_000n;
    const s0 = O.startTickIndex(wp.tickCurrentIndex, ts), span = 88 * ts, dir = aToB ? -1 : 1;
    const swapIx = O.ixSwapV2({ pool: wp, tokenProgramA: tpa, tokenProgramB: tpb, tokenAuthority: L.payer.publicKey, tokenOwnerAccountA: qIsA ? vaultToro : payerBase, tokenOwnerAccountB: qIsA ? payerBase : vaultToro, amount: swapAmt, otherAmountThreshold: 0n, sqrtPriceLimit: limit, aToB });
    swapIx.keys[11] = L.mk(O.deriveTickArrayPda(pool, s0), false, true); swapIx.keys[12] = L.mk(O.deriveTickArrayPda(pool, s0 + dir * span), false, true); swapIx.keys[13] = L.mk(O.deriveTickArrayPda(pool, s0 + 2 * dir * span), false, true);
    await L.sendIxs([swapIx], [], 'toro swap'); await L.sleep(1200);
    wp = O.parseWhirlpool((await waitAcc(pool, (a) => a && a.owner.equals(L.ORCA))).data); wp.key = pool;
    const dev = new PublicKey('331nEBz4i3XjyaUHVyHnpw9xBoW7D6P1qMPnUPd76Mth');
    const claims = [{ kind: 1, auth: creatorAuth, ben: creator.publicKey, p: pos.creator }, { kind: 2, auth: devAuth, ben: dev, p: pos.dev }, { kind: 0, auth: gvAuth, ben: gvAuth, p: pos.graph }];
    const outs = [`swapAmt=${swapAmt} tick=${wp.tickCurrentIndex}`];
    for (const c of claims) {
      const db = await L.ensureAta(base.publicKey, c.ben, L.TOKEN), dq = await L.ensureAta(Q, c.ben, QPROG);
      const dA = qIsA ? dq : db, dB = qIsA ? db : dq;
      const before = L.tokenBalance(await L.getAccount(dq));
      const rem = [L.mk(pool, false, true), L.mk(c.auth), L.mk(c.p.pda, false, true), L.mk(c.p.ata), L.mk(wp.tokenMintA), L.mk(wp.tokenMintB), L.mk(dA, false, true), L.mk(wp.tokenVaultA, false, true), L.mk(dB, false, true), L.mk(wp.tokenVaultB, false, true), L.mk(tpa), L.mk(tpb), L.mk(L.MEMO_PROGRAM_ID), L.mk(taLower), L.mk(taUpper)];
      await L.sendIxs([IX.collectLpFees({ baseMint: base.publicKey, kind: c.kind, edge, remaining: rem })], [], `collect toro k${c.kind}`);
      let delta = 0n; const end = Date.now() + 20000;
      while (Date.now() < end) { delta = L.tokenBalance(await L.getAccount(dq)) - before; if (delta > 0n) break; await L.sleep(500); } // poll past stale RPC reads
      if (delta <= 0n) throw new Error(`kind ${c.kind} toro delta ${delta}`);
      outs.push(`kind${c.kind}(${c.ben.toBase58().slice(0, 6)})=+${delta}`);
    }
    return outs.join(' ');
  });
  await test('T-11 crank_fees ven=ORCA toroSOL quote: real buyback swap + base burn + splits', async () => {
    const feeVault = await L.ensureAta(Q, route, QPROG);
    await L.sendIxs([createTransferCheckedInstruction(vaultToro, Q, feeVault, L.payer.publicKey, 2_500_000n, QDEC, [], QPROG)], [], 'fund toro fee vault'); await L.sleep(1200);
    const actual = L.tokenBalance(await waitAcc(feeVault, (a) => L.tokenBalance(a) > 0n));
    const backAta = await L.ensureAta(Q, creator.publicKey, QPROG), crankerAta = await L.ensureAta(Q, cranker.publicKey, QPROG), treasAta = await L.ensureAta(Q, config.treasury, QPROG), baseBuy = await L.ensureAta(base.publicKey, route, L.TOKEN), graphBefore = L.tokenBalance(await L.getAccount(graphAta));
    const mintBefore = (await L.getAccount(base.publicKey)).data.readBigUInt64LE(36);
    wp = O.parseWhirlpool((await waitAcc(pool, (a) => a && a.owner.equals(L.ORCA))).data); wp.key = pool; // fresh tick state
    const s0 = O.startTickIndex(wp.tickCurrentIndex, ts), span = 88 * ts, aToB = qIsA, dir = aToB ? -1 : 1;
    const arrays = [s0, s0 + dir * span, s0 + 2 * dir * span].map((s) => O.deriveTickArrayPda(pool, s));
    const ownerA = qIsA ? feeVault : baseBuy, ownerB = qIsA ? baseBuy : feeVault;
    const rem = [L.mk(tpa), L.mk(tpb), L.mk(L.MEMO_PROGRAM_ID), L.mk(route, false), L.mk(pool, false, true), L.mk(wp.tokenMintA), L.mk(wp.tokenMintB), L.mk(ownerA, false, true), L.mk(wp.tokenVaultA, false, true), L.mk(ownerB, false, true), L.mk(wp.tokenVaultB, false, true), ...arrays.map((a) => L.mk(a, false, true)), L.mk(O.deriveOraclePda(pool), false, true)];
    const ixc = IX.crankFees({ cranker, baseMint: base.publicKey, quoteMint: Q, quoteTokenProgram: QPROG, baseTokenProgram: L.TOKEN, feeVault, backAta, crankerAta, graphVaultAta: graphAta, treasuryAta: treasAta, baseBuybackVault: baseBuy, graphVault: gvAuth, remaining: rem, minTokensOut: 0 });
    const sig = await L.sendIxs([ixc], [cranker], 'crank_fees toro'); await L.sleep(1500);
    const r = L.RouteSchema.read((await waitAcc(route, (a) => { try { return L.RouteSchema.read(a.data).total_fees >= BigInt(actual); } catch (_) { return false; } })).data);
    const fvEnd = await waitAcc(feeVault, (a) => L.tokenBalance(a) === 0n); if (L.tokenBalance(fvEnd) !== 0n) throw new Error('fee vault not zero');
    const mintAfter = await waitAcc(base.publicKey, (a) => a.data.readBigUInt64LE(36) < mintBefore);
    const burned = mintBefore - mintAfter.data.readBigUInt64LE(36); if (burned <= 0n) throw new Error('no burn');
    const gvDelta = L.tokenBalance(await waitAcc(graphAta, (a) => L.tokenBalance(a) > graphBefore)) - graphBefore;
    if (gvDelta <= 0n) throw new Error('graph split missing');
    return `sig=${sig.slice(0, 10)} feeVault=${actual} earned=${r.total_fees} bought=${r.total_buyback} burned=${burned} back=${r.total_back} graphDelta=${gvDelta} bounty=${r.total_bounty} treasury=${r.total_treasury}`;
  });
  const passed = results.filter((x) => x.ok).length, failed = results.length - passed;
  console.log(`\n=== MAINNET TOROSOL FLOW SUMMARY: ${passed} passed, ${failed} failed (${results.length}) ===`);
  fs.writeFileSync(path.join(STATE, 'mainnet_toros_flow_report.json'), JSON.stringify({ ts: new Date().toISOString(), passed, failed, results, launch: { baseMint: base.publicKey.toBase58(), route, pool: pool.toBase58(), edge, creator: creator.publicKey.toBase58(), positions: Object.fromEntries(Object.entries(pos).map(([k, v]) => [k, { position: v.pda.toBase58(), token: v.ata.toBase58(), lockConfig: v.lockConfig.toBase58() }])) } }, null, 2));
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
