#!/usr/bin/env node
/** E2E mainnet proof with ONLY our 5 player daemons on the Kingmaker pool J76dJQ19… (Phase 5 launch):
 *  creator agent (p0) · buyer (p1) · seller (p2) · sniper/copytrader (p3) · fee/LP cranker (p4).
 *  Every action is a real mainnet tx signed by the acting player (players are fee payers).
 *  Cascade: player trades → Kingmaker fees → locked creator/stacc + graph LP claims → player0 fee
 *  transfer → p4 crank_fees buyback swap + burn + splits. Writes state/player_e2e_receipts.json. */
process.env.UAT_RPC = process.env.UAT_RPC || 'https://solana-rpc.publicnode.com';
process.env.UAT_PAYER = process.env.UAT_PAYER || process.env.HOME + '/.config/holoio/vault.json';
const fs = require('fs'), path = require('path');
const L = require('./uat_lib.cjs'); const O = require('./orca_helpers.cjs'); const IX = L.IX;
const { Keypair, PublicKey, Transaction, ComputeBudgetProgram } = require('../pump-sdk-deps/node_modules/@solana/web3.js');
const { createTransferCheckedInstruction } = require('../pump-sdk-deps/node_modules/@solana/spl-token');
const STATE = path.join(__dirname, 'state');
const LAUNCH = { baseMint: '4NwYP7vqniMFqPYWYW7sygySMHRVWHvpBLx4nmCrCGG5', route: '57wBBy7beVzfVsgmBM5DYeqPgLFxa4fFdjmpfyK78ipp', pool: 'J76dJQ19ybdXNpUJjavyR8PAkPej1m8NCduw83omchgx', edge: '6oGweFKzarhEx3pfamp7dZbdmaMra7ybvtX6qLFJQzwr' };
const BASE = new PublicKey(LAUNCH.baseMint), ROUTE = new PublicKey(LAUNCH.route), POOL = new PublicKey(LAUNCH.pool), EDGE = new PublicKey(LAUNCH.edge);
const Q = L.CENTRAL, QPROG = L.TOKEN22, BPROG = L.TOKEN, TS = 64, TICK_LO = -2816, TICK_HI = 2816;
const DEV = new PublicKey('331nEBz4i3XjyaUHVyHnpw9xBoW7D6P1qMPnUPd76Mth');

async function waitAcc(pk, pred = null, ms = 30000) { const end = Date.now() + ms; let a = null; while (Date.now() < end) { a = await L.getAccount(pk).catch(() => null); if (a && (!pred || pred(a))) return a; await L.sleep(450); } return a; }
async function sendPlayer(player, ixs, label) {
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 900_000 }), ...ixs);
  tx.feePayer = player.publicKey; tx.recentBlockhash = (await L.rpcCall('getLatestBlockhash', [{ commitment: 'confirmed' }])).value.blockhash; tx.sign(player);
  let sig; try { sig = await L.conn.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 3 }); } catch (e) { let logs = e.logs || []; if (!logs.length) { try { logs = (await L.conn.simulateTransaction(tx)).value.logs || []; } catch (_) {} } throw new Error(`${label} send failed: ${e.message} | ${logs.slice(-8).join(' | ').slice(0, 1200)}`); }
  for (let i = 0; i < 120; i++) { const r = await L.rpcCall('getSignatureStatuses', [[sig], { searchTransactionHistory: true }]).catch(() => ({ value: [null] })); const st = r.value && r.value[0]; if (st) { if (st.err) throw new Error(`${label} on-chain err ${JSON.stringify(st.err)} sig=${sig}`); if (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized') return sig; } await L.sleep(350); }
  throw new Error(label + ' timeout ' + sig);
}
function swapIx(wp, player, baseAta, quoteAta, amount, buy, taStarts) {
  const aToB = !buy; // buy: CENTRAL (mintB) -> base (mintA) = B->A => aToB false; sell: A->B => aToB true
  const limit = aToB ? O.MIN_SQRT_PRICE_X64 + 1n : O.MAX_SQRT_PRICE_X64 - 1n;
  const ix = O.ixSwapV2({ pool: wp, tokenProgramA: BPROG, tokenProgramB: QPROG, tokenAuthority: player.publicKey, tokenOwnerAccountA: baseAta, tokenOwnerAccountB: quoteAta, amount, otherAmountThreshold: 0n, sqrtPriceLimit: limit, aToB });
  ix.keys[11] = L.mk(O.deriveTickArrayPda(POOL, taStarts[0]), false, true);
  ix.keys[12] = L.mk(O.deriveTickArrayPda(POOL, taStarts[1]), false, true);
  ix.keys[13] = L.mk(O.deriveTickArrayPda(POOL, taStarts[2]), false, true);
  return ix;
}

async function runE2E({ log = console.log } = {}) {
  const players = JSON.parse(fs.readFileSync(path.join(STATE, 'mainnet_players.json'), 'utf8')).map((s) => Keypair.fromSecretKey(Uint8Array.from(s)));
  const creator = players[0], buyer = players[1], seller = players[2], sniper = players[3], cranker = players[4];
  const config = L.ConfigSchema.read((await L.getAccount(L.configPda()[0])).data);
  const vaultQ = await L.ensureAta(Q, L.payer.publicKey, QPROG);
  const wp0 = O.parseWhirlpool((await waitAcc(POOL, (a) => a && a.owner.equals(L.ORCA))).data); wp0.key = POOL;
  const s0 = O.startTickIndex(wp0.tickCurrentIndex, TS), span = 88 * TS;
  // make sure cheap dynamic tick arrays cover both directions (idempotent init is cheap & dynamic)
  const needStarts = [s0 - 2 * span, s0 - span, s0, s0 + span, s0 + 2 * span];
  const initIxs = [];
  for (const st of needStarts) { const pda = O.deriveTickArrayPda(POOL, st); const a = await L.getAccount(pda); if (!a) initIxs.push(O.ixInitDynamicTickArray({ whirlpool: POOL, funder: L.payer.publicKey, tickArray: pda, startTick: st })); }
  if (initIxs.length) { await L.sendIxs(initIxs, [], 'init dynamic tick arrays'); await L.sleep(1200); }
  // fund players with CENTRAL working capital from the player treasury (vault) + ensure ATAs
  const accts = {};
  for (const [name, p] of Object.entries({ creator, buyer, seller, sniper, cranker })) {
    const qAta = await L.ensureAta(Q, p.publicKey, QPROG), bAta = await L.ensureAta(BASE, p.publicKey, BPROG);
    let qb = L.tokenBalance(await L.getAccount(qAta));
    if (name !== 'creator' && name !== 'cranker' && qb < 2_000_000n) {
      await L.sendIxs([createTransferCheckedInstruction(vaultQ, Q, qAta, L.payer.publicKey, 3_000_000n, 6, [], QPROG)], [], `fund ${name} CENTRAL`);
      await waitAcc(qAta, (a) => L.tokenBalance(a) > qb);
    }
    accts[name] = { player: p, qAta, bAta };
  }
  const receipts = [];
  const rec = (actor, action, detail) => { receipts.push({ ts: new Date().toISOString(), actor, action, ...detail }); log(`PASS ${actor}:${action} — ${JSON.stringify(detail)}`); };

  // 1) buyer buys base with CENTRAL (real Kingmaker swap, player1 pays fee)
  const wpA = O.parseWhirlpool((await L.getAccount(POOL)).data); wpA.key = POOL; const sA = O.startTickIndex(wpA.tickCurrentIndex, TS);
  const buyAmt = 1_200_000n;
  const buyerBaseBefore = L.tokenBalance(await L.getAccount(accts.buyer.bAta));
  const sigBuy = await sendPlayer(buyer, [swapIx(wpA, buyer, accts.buyer.bAta, accts.buyer.qAta, buyAmt, true, [sA, sA + span, sA + 2 * span])], 'buyer buy');
  const buyerBaseAfter = await waitAcc(accts.buyer.bAta, (a) => L.tokenBalance(a) > buyerBaseBefore);
  const bought = L.tokenBalance(buyerBaseAfter) - buyerBaseBefore; if (bought <= 0n) throw new Error('buyer got 0 base');
  rec('buyer', 'buy_orca_swap', { sig: sigBuy, quoteIn: buyAmt.toString(), baseOut: bought.toString(), pool: POOL.toBase58() });

  // 2) buyer transfers half base to seller (player1 signs) — seller then sells on the pool
  const half = bought / 2n;
  const sigXfer = await sendPlayer(buyer, [createTransferCheckedInstruction(accts.buyer.bAta, BASE, accts.seller.bAta, buyer.publicKey, half, 6, [], BPROG)], 'buyer->seller transfer');
  await waitAcc(accts.seller.bAta, (a) => L.tokenBalance(a) >= half);
  rec('buyer', 'transfer_base_to_seller', { sig: sigXfer, amount: half.toString(), to: seller.publicKey.toBase58() });

  // 3) seller sells received base back into CENTRAL (player2 signs)
  const wpB = O.parseWhirlpool((await L.getAccount(POOL)).data); wpB.key = POOL; const sB = O.startTickIndex(wpB.tickCurrentIndex, TS);
  const sellerQBefore = L.tokenBalance(await L.getAccount(accts.seller.qAta));
  const sigSell = await sendPlayer(seller, [swapIx(wpB, seller, accts.seller.bAta, accts.seller.qAta, half, false, [sB, sB - span, sB - 2 * span])], 'seller sell');
  const sellerQAfter = await waitAcc(accts.seller.qAta, (a) => L.tokenBalance(a) > sellerQBefore);
  const sold = L.tokenBalance(sellerQAfter) - sellerQBefore; if (sold <= 0n) throw new Error('seller got 0 CENTRAL');
  rec('seller', 'sell_orca_swap', { sig: sigSell, baseIn: half.toString(), quoteOut: sold.toString() });

  // 4) sniper / copytrader (player3) copies the buyer at smaller size and round-trips
  const buy2 = 600_000n;
  const wpC = O.parseWhirlpool((await L.getAccount(POOL)).data); wpC.key = POOL; const sC = O.startTickIndex(wpC.tickCurrentIndex, TS);
  const snB0 = L.tokenBalance(await L.getAccount(accts.sniper.bAta));
  const sigSnBuy = await sendPlayer(sniper, [swapIx(wpC, sniper, accts.sniper.bAta, accts.sniper.qAta, buy2, true, [sC, sC + span, sC + 2 * span])], 'sniper copy buy');
  const snB1 = L.tokenBalance(await waitAcc(accts.sniper.bAta, (a) => L.tokenBalance(a) > snB0)) - snB0; if (snB1 <= 0n) throw new Error('sniper got 0');
  rec('sniper_copytrader', 'copy_buy', { sig: sigSnBuy, copiedActor: 'buyer', quoteIn: buy2.toString(), baseOut: snB1.toString() });
  const wpD = O.parseWhirlpool((await L.getAccount(POOL)).data); wpD.key = POOL; const sD = O.startTickIndex(wpD.tickCurrentIndex, TS);
  const snQ0 = L.tokenBalance(await L.getAccount(accts.sniper.qAta));
  const sigSnSell = await sendPlayer(sniper, [swapIx(wpD, sniper, accts.sniper.bAta, accts.sniper.qAta, snB1, false, [sD, sD - span, sD - 2 * span])], 'sniper sell');
  const snQ1 = await waitAcc(accts.sniper.qAta, (a) => L.tokenBalance(a) > snQ0);
  rec('sniper_copytrader', 'copy_sell', { sig: sigSnSell, baseIn: snB1.toString(), quoteOut: (L.tokenBalance(snQ1) - snQ0).toString() });

  // 5) creator agent (player0) buyback-small roundtrip to add creator flow
  const wpE = O.parseWhirlpool((await L.getAccount(POOL)).data); wpE.key = POOL; const sE = O.startTickIndex(wpE.tickCurrentIndex, TS);
  const crB0 = L.tokenBalance(await L.getAccount(accts.creator.bAta));
  const sigCr = await sendPlayer(creator, [swapIx(wpE, creator, accts.creator.bAta, accts.creator.qAta, 400_000n, true, [sE, sE + span, sE + 2 * span])], 'creator buy');
  const crB1 = L.tokenBalance(await waitAcc(accts.creator.bAta, (a) => L.tokenBalance(a) > crB0)) - crB0; if (crB1 <= 0n) throw new Error('creator got 0 base');
  rec('creator_agent', 'buy_orca_swap', { sig: sigCr, quoteIn: '400000', baseOut: crB1.toString() });

  // 6) claim fees generated by OUR players' trades: creator + stacc + GraphVault positions (player4 cranker pays)
  const rData = L.RouteSchema.read((await L.getAccount(ROUTE)).data);
  const gvAuth = L.graphVaultPda(Q)[0]; const creatorAuth = rData.creator_authority; const devAuth = L.pda([Buffer.from('dev'), BASE.toBuffer()])[0];
  const positions = {
    graph: { pda: new PublicKey('7QYum9JYxjSQucduaenoVEA7R29TErGNEz5tFm1MbiPN'), ata: new PublicKey('BmQag5csCqp5t1MxSVrattSd5Gdz3tn2P3ePfAzN3DZp') },
    creator: { pda: new PublicKey('9BdLSD2t3wDHYFMnro6sxZGwCNvPxFRPtHUw4RXMAkZd'), ata: new PublicKey('625bgXaP7n2se3Upjx7MhCckJ73hiGTNQYy2pDqJ635i') },
    dev: { pda: new PublicKey('31jwKCExBq6i6t2FJ7r8rJ8hW2V2rF1eF3n2QyW4Xb9z') },
  };
  // resolve dev position pda/token from phase5 report if above placeholder differs
  const p5 = JSON.parse(fs.readFileSync(path.join(STATE, 'mainnet_phase5_report.json'), 'utf8'));
  for (const k of ['graph', 'creator', 'dev']) { if (p5.launch.positions[k]) { positions[k].pda = new PublicKey(p5.launch.positions[k].position); positions[k].ata = new PublicKey(p5.launch.positions[k].token); } }
  const taLo = O.deriveTickArrayPda(POOL, O.startTickIndex(TICK_LO, TS)), taHi = O.deriveTickArrayPda(POOL, O.startTickIndex(TICK_HI, TS));
  const wpF = O.parseWhirlpool((await L.getAccount(POOL)).data); wpF.key = POOL;
  const claims = [{ kind: 1, auth: creatorAuth, ben: creator.publicKey, p: positions.creator }, { kind: 2, auth: devAuth, ben: DEV, p: positions.dev }, { kind: 0, auth: gvAuth, ben: gvAuth, p: positions.graph }];
  for (const c of claims) {
    const db = await L.ensureAta(BASE, c.ben, BPROG), dq = await L.ensureAta(Q, c.ben, QPROG);
    const before = L.tokenBalance(await L.getAccount(dq));
    const rem = [L.mk(POOL, false, true), L.mk(c.auth), L.mk(c.p.pda, false, true), L.mk(c.p.ata), L.mk(wpF.tokenMintA), L.mk(wpF.tokenMintB), L.mk(db, false, true), L.mk(wpF.tokenVaultA, false, true), L.mk(dq, false, true), L.mk(wpF.tokenVaultB, false, true), L.mk(BPROG), L.mk(QPROG), L.mk(L.MEMO_PROGRAM_ID), L.mk(taLo), L.mk(taHi)];
    const sig = await sendPlayer(cranker, [IX.collectLpFees({ baseMint: BASE, kind: c.kind, edge: EDGE, remaining: rem, payer: cranker })], `collect_lp_fees k${c.kind}`);
    let delta = 0n; const end = Date.now() + 15000; while (Date.now() < end) { delta = L.tokenBalance(await L.getAccount(dq)) - before; if (delta > 0n) break; await L.sleep(500); }
    if (delta <= 0n) throw new Error(`claim kind ${c.kind} delta 0`);
    rec('lp_cranker_harvest', 'collect_lp_fees', { kind: c.kind, beneficiary: c.ben.toBase58(), sig, quoteDelta: delta.toString() });
  }

  // 7) creator transfers a small real fee into route fee vault; cranker runs crank_fees buyback+burn+split
  const feeVault = await L.ensureAta(Q, ROUTE, QPROG);
  const fv0 = L.tokenBalance(await L.getAccount(feeVault)); if (fv0 > 0n) await waitAcc(feeVault, (a) => L.tokenBalance(a) === 0n);
  const r0 = L.RouteSchema.read((await L.getAccount(ROUTE)).data);
  const mintBefore = (await L.getAccount(BASE)).data.readBigUInt64LE(36);
  const gvAta = await L.ensureAta(Q, gvAuth, QPROG), gv0 = L.tokenBalance(await L.getAccount(gvAta));
  // keep the creator agent capitalized for 24/7 grid runs from the player treasury
  const crBal = L.tokenBalance(await L.getAccount(accts.creator.qAta));
  if (crBal < 300_000n) { await L.sendIxs([createTransferCheckedInstruction(vaultQ, Q, accts.creator.qAta, L.payer.publicKey, 1_000_000n, 6, [], QPROG)], [], 'fund creator CENTRAL'); await waitAcc(accts.creator.qAta, (a) => L.tokenBalance(a) >= 300_000n); }
  const sigFee = await sendPlayer(creator, [createTransferCheckedInstruction(accts.creator.qAta, Q, feeVault, creator.publicKey, 250_000n, 6, [], QPROG)], 'creator fee transfer');
  const fvGot = await waitAcc(feeVault, (a) => L.tokenBalance(a) > 0n); const actual = L.tokenBalance(fvGot);
  rec('creator_agent', 'fund_route_fee_vault', { sig: sigFee, gross: '250000', feeVaultReceived: actual.toString() });

  const wpG = O.parseWhirlpool((await L.getAccount(POOL)).data); wpG.key = POOL; const sG = O.startTickIndex(wpG.tickCurrentIndex, TS);
  const arrays = [sG, sG + span, sG + 2 * span].map((s) => O.deriveTickArrayPda(POOL, s));
  const backAta = await L.ensureAta(Q, creator.publicKey, QPROG), crankerAta = accts.cranker.qAta, treasAta = await L.ensureAta(Q, config.treasury, QPROG), baseBuy = await L.ensureAta(BASE, ROUTE, BPROG);
  const rem = [L.mk(BPROG), L.mk(QPROG), L.mk(L.MEMO_PROGRAM_ID), L.mk(ROUTE, false), L.mk(POOL, false, true), L.mk(wpG.tokenMintA), L.mk(wpG.tokenMintB), L.mk(baseBuy, false, true), L.mk(wpG.tokenVaultA, false, true), L.mk(feeVault, false, true), L.mk(wpG.tokenVaultB, false, true), ...arrays.map((a) => L.mk(a, false, true)), L.mk(O.deriveOraclePda(POOL), false, true)];
  const ixc = IX.crankFees({ cranker, baseMint: BASE, quoteMint: Q, quoteTokenProgram: QPROG, baseTokenProgram: BPROG, feeVault, backAta, crankerAta, graphVaultAta: gvAta, treasuryAta: treasAta, baseBuybackVault: baseBuy, graphVault: gvAuth, remaining: rem, minTokensOut: 0 });
  const sigCrank = await sendPlayer(cranker, [ixc], 'crank_fees');
  const r1 = L.RouteSchema.read((await waitAcc(ROUTE, (a) => { try { return L.RouteSchema.read(a.data).total_fees >= r0.total_fees + BigInt(actual); } catch (_) { return false; } })).data);
  await waitAcc(feeVault, (a) => L.tokenBalance(a) === 0n);
  const mintAfter = await waitAcc(BASE, (a) => a.data.readBigUInt64LE(36) < mintBefore);
  const burned = mintBefore - mintAfter.data.readBigUInt64LE(36);
  const gvAfter = await waitAcc(gvAta, (a) => L.tokenBalance(a) > gv0);
  rec('fee_arb_cranker', 'crank_fees_orca_buyback_burn_split', { sig: sigCrank, feeVaultReceived: actual.toString(), dFees: (r1.total_fees - r0.total_fees).toString(), dBought: (r1.total_buyback - r0.total_buyback).toString(), burned: burned.toString(), graphDelta: (L.tokenBalance(gvAfter) - gv0).toString(), bounty: (r1.total_bounty - r0.total_bounty).toString(), treasury: (r1.total_treasury - r0.total_treasury).toString(), back: (r1.total_back - r0.total_back).toString() });

  // verify creator/stacc positions remain frozen + locked (lock manager actor)
  const lockCheck = {};
  for (const k of ['creator', 'dev']) { const tok = await L.getAccount(positions[k].ata); lockCheck[k] = tok ? tok.data[108] : null; }
  if (lockCheck.creator !== 2 || lockCheck.dev !== 2) throw new Error('locked position check failed ' + JSON.stringify(lockCheck));
  rec('lock_manager', 'verify_permanent_locks', { creatorState: lockCheck.creator, devState: lockCheck.dev, poolTick: wpG.tickCurrentIndex });

  const out = { ts: new Date().toISOString(), source: 'mainnet-players-only-e2e', launch: LAUNCH, players: players.map((p) => p.publicKey.toBase58()), receipts };
  const allPath = path.join(STATE, 'player_e2e_receipts.json'); let prev = []; try { prev = JSON.parse(fs.readFileSync(allPath, 'utf8')).runs || []; } catch (_) {}
  fs.writeFileSync(allPath, JSON.stringify({ ts: out.ts, latest: out, runs: [out, ...prev].slice(0, 30) }, null, 2));
  return out;
}

module.exports = { runE2E };
if (require.main === module) runE2E({ log: (m) => console.log(m) }).then((o) => console.log(`\n=== PLAYER E2E COMPLETE: ${o.receipts.length} real mainnet actions by 5 players, zero external users ===`)).catch((e) => { console.error('FAIL', e.message || e); process.exit(1); });
