#!/usr/bin/env node
/** Create a SECOND Orca pool for the Phase 5 base 4NwYP… / CENTRAL on the Cold config at a
 *  different tick (+2500 ticks ≈ 28% higher) with real seeded liquidity, then execute the armed
 *  composer crank_arb (discrim 12) two-leg swap: buy base on Kingmaker J76dJQ19… → sell base on Cold.
 *  Cranker = player4, real mainnet tx. Writes state/arb_pair.json + appends receipt. */
process.env.UAT_RPC = process.env.UAT_RPC || 'https://solana-rpc.publicnode.com';
process.env.UAT_PAYER = process.env.UAT_PAYER || process.env.HOME + '/.config/holoio/vault.json';
const fs = require('fs'), path = require('path');
const L = require('./uat_lib.cjs'); const O = require('./orca_helpers.cjs'); const IX = L.IX;
const { Keypair, PublicKey } = require('../pump-sdk-deps/node_modules/@solana/web3.js');
const { getAssociatedTokenAddressSync } = require('../pump-sdk-deps/node_modules/@solana/spl-token');
const STATE = path.join(__dirname, 'state');
const BASE = new PublicKey('4NwYP7vqniMFqPYWYW7sygySMHRVWHvpBLx4nmCrCGG5');
const Q = L.CENTRAL, QPROG = L.TOKEN22, BPROG = L.TOKEN, TS = 64, SPAN = 88 * TS;
const KING_POOL = new PublicKey('J76dJQ19ybdXNpUJjavyR8PAkPej1m8NCduw83omchgx');
const ROUTE = new PublicKey('57wBBy7beVzfVsgmBM5DYeqPgLFxa4fFdjmpfyK78ipp');
async function waitAcc(pk, pred = null, ms = 30000) { const end = Date.now() + ms; let a = null; while (Date.now() < end) { a = await L.getAccount(pk).catch(() => null); if (a && (!pred || pred(a))) return a; await L.sleep(450); } return a; }
async function initTA(poolKey, starts) { const ixs = []; for (const s of [...new Set(starts)]) { const pda = O.deriveTickArrayPda(poolKey, s); const a = await L.getAccount(pda); if (!a) ixs.push(O.ixInitDynamicTickArray({ whirlpool: poolKey, funder: L.payer.publicKey, tickArray: pda, startTick: s })); } if (ixs.length) { await L.sendIxs(ixs, [], 'initTA'); await L.sleep(1200); } }

(async () => {
  const players = JSON.parse(fs.readFileSync(path.join(STATE, 'mainnet_players.json'), 'utf8')).map((s) => Keypair.fromSecretKey(Uint8Array.from(s)));
  const cranker = players[4];
  const kingAcc = await waitAcc(KING_POOL, (a) => a && a.owner.equals(L.ORCA)); const king = O.parseWhirlpool(kingAcc.data); king.key = KING_POOL;
  const targetTick = Math.round((king.tickCurrentIndex + 2500) / TS) * TS;
  const cold = O.orcaInitPoolAccounts({ orcaConfig: L.COLD, mintA: BASE, mintB: Q, tokenProgramA: BPROG, tokenProgramB: QPROG, funder: L.payer, tickSpacing: TS });
  const coldPool = cold.pdas.whirlpool;
  console.log('king tick', king.tickCurrentIndex, '→ cold targetTick', targetTick, 'coldPool', coldPool.toBase58());
  let coldAcc = await L.getAccount(coldPool);
  if (!coldAcc) {
    const sqrt = O.sqrtPriceFromTickIndex(targetTick);
    const ix = O.ixInitPoolV2({ orcaConfig: L.COLD, mintA: BASE, mintB: Q, tokenProgramA: BPROG, tokenProgramB: QPROG, funder: L.payer.publicKey, whirlpool: coldPool, vaultA: cold.vaultAKp.publicKey, vaultB: cold.vaultBKp.publicKey, feeTier: cold.pdas.feeTier, badgeA: cold.pdas.tokenBadgeA, badgeB: cold.pdas.tokenBadgeB, tickSpacing: TS, sqrtPrice: sqrt });
    const sig = await L.sendIxs([ix], [cold.vaultAKp, cold.vaultBKp], 'init cold pool');
    console.log('init cold pool sig', sig.slice(0, 12));
    coldAcc = await waitAcc(coldPool, (a) => a && a.owner.equals(L.ORCA));
  }
  let coldWp = O.parseWhirlpool(coldAcc.data); coldWp.key = coldPool;
  console.log('cold pool tick', coldWp.tickCurrentIndex, 'liq', coldWp.liquidity.toString(), 'tokenA', coldWp.tokenMintA.toBase58().slice(0, 6), 'tokenB', coldWp.tokenMintB.toBase58().slice(0, 6));
  const tickLower = Math.floor((targetTick - 3000) / TS) * TS, tickUpper = Math.ceil((targetTick + 3000) / TS) * TS;
  const sC = O.startTickIndex(coldWp.tickCurrentIndex, TS);
  await initTA(coldPool, [sC, sC - SPAN, sC - 2 * SPAN, sC + SPAN, sC + 2 * SPAN, O.startTickIndex(tickLower, TS), O.startTickIndex(tickUpper, TS)]);
  // vault ATAs + seed mint base (vault is mint authority of Phase 5 base mint)
  const vaultB = await L.ensureAta(BASE, L.payer.publicKey, BPROG), vaultQ = await L.ensureAta(Q, L.payer.publicKey, QPROG);
  const vbBal = L.tokenBalance(await L.getAccount(vaultB)); if (vbBal < 40_000_000n) await L.mintToAta(BASE, vaultB, 40_000_000n);
  const vqBal = L.tokenBalance(await L.getAccount(vaultQ)); if (vqBal < 40_000_000n) throw new Error('vault CENTRAL low ' + vqBal);
  coldWp = O.parseWhirlpool((await L.getAccount(coldPool)).data); coldWp.key = coldPool;
  // open position + add liquidity if none exists
  let posInfo = null;
  try { posInfo = JSON.parse(fs.readFileSync(path.join(STATE, 'arb_pair.json'), 'utf8')); } catch (_) {}
  if (!posInfo || !posInfo.coldPosition || !(await L.getAccount(new PublicKey(posInfo.coldPosition)))) {
    const kp = Keypair.generate(); const posPda = O.derivePositionPda(kp.publicKey); const posAta = getAssociatedTokenAddressSync(kp.publicKey, L.payer.publicKey, false, QPROG);
    const openIx = O.ixOpenPositionT22({ funder: L.payer.publicKey, owner: L.payer.publicKey, position: posPda, positionMint: kp.publicKey, positionTokenAccount: posAta, whirlpool: coldPool, tickLower, tickUpper, withTokenMetadata: false });
    const sOpen = await L.sendIxs([openIx], [kp], 'open cold position'); console.log('open cold pos', posPda.toBase58().slice(0, 8), sOpen.slice(0, 10));
    await L.sleep(1000);
    const sqrtL = O.sqrtPriceFromTickIndex(tickLower), sqrtU = O.sqrtPriceFromTickIndex(tickUpper);
    const lA = O.liquidityForTokenA(15_000_000n, sqrtL, sqrtU), lB = O.liquidityForTokenB(20_000_000n, sqrtL, sqrtU); const liq = ((lA < lB ? lA : lB) * 95n) / 100n;
    const taLo = O.deriveTickArrayPda(coldPool, O.startTickIndex(tickLower, TS)), taHi = O.deriveTickArrayPda(coldPool, O.startTickIndex(tickUpper, TS));
    const incIx = O.ixIncreaseLiquidityV2({ whirlpool: coldPool, tokenProgramA: BPROG, tokenProgramB: QPROG, positionAuthority: L.payer.publicKey, position: posPda, positionTokenAccount: posAta, tokenMintA: BASE, tokenMintB: Q, tokenOwnerAccountA: vaultB, tokenOwnerAccountB: vaultQ, tokenVaultA: coldWp.tokenVaultA, tokenVaultB: coldWp.tokenVaultB, tickArrayLower: taLo, tickArrayUpper: taHi, liquidity: liq, tokenMaxA: 20_000_000n, tokenMaxB: 25_000_000n });
    const sInc = await L.sendIxs([incIx], [], 'add cold liquidity'); console.log('add cold liquidity', liq.toString(), sInc.slice(0, 10));
    await L.sleep(1200);
    posInfo = { ...(posInfo || {}), coldPosition: posPda.toBase58(), coldPositionMint: kp.publicKey.toBase58(), coldLiquidity: liq.toString() };
  }
  const coldReady = await waitAcc(coldPool, (a) => { try { return a && O.parseWhirlpool(a.data).liquidity > 0n; } catch (_) { return false; } }, 30000);
  coldWp = O.parseWhirlpool(coldReady.data); coldWp.key = coldPool;
  console.log('cold pool liquidity', coldWp.liquidity.toString(), 'tick', coldWp.tickCurrentIndex);

  // prepare cranker ATAs + working capital
  const crankerQ = await L.ensureAta(Q, cranker.publicKey, QPROG), crankerB = await L.ensureAta(BASE, cranker.publicKey, BPROG);
  let cq = L.tokenBalance(await L.getAccount(crankerQ));
  if (cq < 2_000_000n) { const { createTransferCheckedInstruction } = require('../pump-sdk-deps/node_modules/@solana/spl-token'); await L.sendIxs([createTransferCheckedInstruction(vaultQ, Q, crankerQ, L.payer.publicKey, 3_000_000n, 6, [], QPROG)], [], 'fund cranker CENTRAL'); await waitAcc(crankerQ, (a) => L.tokenBalance(a) >= 2_000_000n); }

  const amountIn = 1_000_000n;
  const gvAuth = L.graphVaultPda(Q)[0], gvAta = await L.ensureAta(Q, gvAuth, QPROG);
  const kS = O.startTickIndex(king.tickCurrentIndex, TS), cS = O.startTickIndex(coldWp.tickCurrentIndex, TS);
  const kArr = [kS, kS + SPAN, kS + 2 * SPAN].map((s) => O.deriveTickArrayPda(KING_POOL, s));
  const cArr = [cS, cS - SPAN, cS - 2 * SPAN].map((s) => O.deriveTickArrayPda(coldPool, s));
  for (const a of [...kArr, ...cArr]) await waitAcc(a);
  const leg1 = [L.mk(BPROG), L.mk(QPROG), L.mk(L.MEMO_PROGRAM_ID), L.mk(cranker.publicKey), L.mk(KING_POOL, false, true), L.mk(BASE), L.mk(Q), L.mk(crankerB, false, true), L.mk(king.tokenVaultA, false, true), L.mk(crankerQ, false, true), L.mk(king.tokenVaultB, false, true), ...kArr.map((a) => L.mk(a, false, true)), L.mk(O.deriveOraclePda(KING_POOL), false, true)];
  const leg2 = [L.mk(BPROG), L.mk(QPROG), L.mk(L.MEMO_PROGRAM_ID), L.mk(cranker.publicKey), L.mk(coldPool, false, true), L.mk(BASE), L.mk(Q), L.mk(crankerB, false, true), L.mk(coldWp.tokenVaultA, false, true), L.mk(crankerQ, false, true), L.mk(coldWp.tokenVaultB, false, true), ...cArr.map((a) => L.mk(a, false, true)), L.mk(O.deriveOraclePda(coldPool), false, true)];
  const ixc = IX.crankArb({ cranker, baseMint: BASE, quoteMint: Q, quoteTokenProgram: QPROG, crankerQuoteAta: crankerQ, crankerMidAta: crankerB, graphVault: gvAuth, graphVaultAta: gvAta, remaining: [...leg1, ...leg2], amountIn, minProfit: 1n, leg1AToB: 0, leg2AToB: 1 });
  let sim = null; let lastSimErr = null;
  for (let attempt = 0; attempt < 8; attempt++) { sim = await L.simulateIxs([ixc], [cranker], 'crank_arb'); lastSimErr = sim.err; if (!sim.err) break; if (String(JSON.stringify(sim.err)).includes('BlockhashNotFound')) { await L.sleep(1200); continue; } break; }
  console.log('crank_arb sim err', JSON.stringify(lastSimErr), (lastSimErr ? (sim.logs || []).slice(-6).join(' | ').slice(0, 500) : ''));
  if (lastSimErr) { fs.writeFileSync(path.join(STATE, 'arb_pair.json'), JSON.stringify({ ts: new Date().toISOString(), coldPool: coldPool.toBase58(), coldTick: coldWp.tickCurrentIndex, targetTick, kingTick: king.tickCurrentIndex, coldPosition: posInfo.coldPosition, status: 'sim_failed', simErr: sim.err, logs: sim.logs || [] }, null, 2)); process.exit(1); }
  const before = L.tokenBalance(await L.getAccount(crankerQ));
  const sig = await L.sendIxs([ixc], [cranker], 'crank_arb');
  let after = before; const end = Date.now() + 15000; while (Date.now() < end) { after = L.tokenBalance(await L.getAccount(crankerQ)); if (after > before) break; await L.sleep(500); }
  const profit = after - before;
  const receipt = { ts: new Date().toISOString(), status: 'executed', sig, baseMint: BASE.toBase58(), quoteMint: Q.toBase58(), coldPool: coldPool.toBase58(), kingPool: KING_POOL.toBase58(), coldTick: coldWp.tickCurrentIndex, targetTick, kingTick: king.tickCurrentIndex, amountIn: amountIn.toString(), profit: profit.toString(), feeToGraph: ((profit * BigInt(L.ConfigSchema.read((await L.getAccount(L.configPda()[0])).data).arb_fee_bps)) / 10000n).toString(), coldPosition: posInfo.coldPosition };
  fs.writeFileSync(path.join(STATE, 'arb_pair.json'), JSON.stringify({ ...posInfo, ...receipt }, null, 2));
  console.log('PASS crank_arb', JSON.stringify(receipt));
})().catch((e) => { console.error('FAIL', e.message || e, '\n', (e.stack || '').split('\n').slice(0, 6).join('\n')); process.exit(1); });
