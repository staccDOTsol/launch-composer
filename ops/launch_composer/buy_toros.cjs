#!/usr/bin/env node
/** Buy real toroSOL on mainnet via direct Orca swap_v2 on SOL/toroSOL pool 3m5V1Ufe… (config 2JFwRaPC). */
process.env.UAT_RPC = process.env.UAT_RPC || 'https://solana-rpc.publicnode.com';
process.env.UAT_PAYER = process.env.UAT_PAYER || process.env.HOME + '/.config/holoio/vault.json';
const fs = require('fs');
const L = require('./uat_lib.cjs');
const O = require('./orca_helpers.cjs');
const { PublicKey, SystemProgram, Keypair } = require('/Users/stacc/.gemini/antigravity/scratch/kash-longtail-stack/ops/pump-sdk-deps/node_modules/@solana/web3.js');
const { createSyncNativeInstruction, getAssociatedTokenAddressSync } = require('/Users/stacc/.gemini/antigravity/scratch/kash-longtail-stack/ops/pump-sdk-deps/node_modules/@solana/spl-token');
const WSOL = new PublicKey('So11111111111111111111111111111111111111112');
const TORO = L.TOROSOL;
(async () => {
  const poolKey = new PublicKey('3m5V1UfeYiFUiMRQxvdZQv6kktUcSCHzbMa4HsVSt2Up');
  const poolAcc = await L.getAccount(poolKey);
  const wp = O.parseWhirlpool(poolAcc.data); wp.key = poolKey;
  const aIsWsol = wp.tokenMintA.equals(WSOL);
  const aIsToro = wp.tokenMintA.equals(TORO);
  if (!((aIsWsol && wp.tokenMintB.equals(TORO)) || (aIsToro && wp.tokenMintB.equals(WSOL)))) throw new Error('pool mints mismatch');
  console.log('pool', { ts: wp.tickSpacing, fee: wp.feeRate, tick: wp.tickCurrentIndex, liq: wp.liquidity.toString(), mintA: wp.tokenMintA.toBase58(), mintB: wp.tokenMintB.toBase58() });
  const lamports = BigInt(process.env.BUY_LAMPORTS || '250000000'); // 0.25 SOL
  const wsolAta = await L.ensureAta(WSOL, L.payer.publicKey, L.TOKEN);
  const toroAta = await L.ensureAta(TORO, L.payer.publicKey, L.TOKEN22);
  // wrap SOL
  await L.sendIxs([
    SystemProgram.transfer({ fromPubkey: L.payer.publicKey, toPubkey: wsolAta, lamports: Number(lamports) }),
    createSyncNativeInstruction(wsolAta, L.TOKEN),
  ], [], 'wrap SOL');
  const aToB = aIsWsol; // WSOL(A) -> toroSOL(B) if A=WSOL
  const s0 = O.startTickIndex(wp.tickCurrentIndex, wp.tickSpacing);
  const span = 88 * wp.tickSpacing;
  const dir = aToB ? -1 : 1;
  const arrays = [s0, s0 + dir * span, s0 + 2 * dir * span].map((s) => O.deriveTickArrayPda(poolKey, s));
  const limit = aToB ? O.MIN_SQRT_PRICE_X64 + 1n : O.MAX_SQRT_PRICE_X64 - 1n;
  const ownerA = aToB ? wsolAta : toroAta;
  const ownerB = aToB ? toroAta : wsolAta;
  const ta = O.deriveTickArrayPda(poolKey, O.startTickIndex(wp.tickCurrentIndex, wp.tickSpacing));
  const swapIx = O.ixSwapV2({ pool: wp, tokenProgramA: aToB ? L.TOKEN : L.TOKEN22, tokenProgramB: aToB ? L.TOKEN22 : L.TOKEN, tokenAuthority: L.payer.publicKey, tokenOwnerAccountA: ownerA, tokenOwnerAccountB: ownerB, amount: lamports, otherAmountThreshold: 0n, sqrtPriceLimit: limit, aToB });
  // replace tick arrays with our derived arrays
  swapIx.keys[11] = L.mk(arrays[0], false, true); swapIx.keys[12] = L.mk(arrays[1], false, true); swapIx.keys[13] = L.mk(arrays[2], false, true);
  const before = L.tokenBalance(await L.getAccount(toroAta));
  const sig = await L.sendIxs([swapIx], [], 'swap WSOL->toroSOL');
  await L.sleep(1000);
  const after = L.tokenBalance(await L.getAccount(toroAta));
  console.log('toroSOL delta', (after - before).toString(), 'balance', after.toString(), 'sig', sig);
  fs.writeFileSync('state/buy_toros.json', JSON.stringify({ ts: new Date().toISOString(), sig, pool: poolKey.toBase58(), lamports: lamports.toString(), toroDelta: (after - before).toString(), toroBalance: after.toString(), toroAta: toroAta.toBase58() }, null, 2));
  if (after <= before) throw new Error('no toroSOL received');
})().catch((e) => { console.error('FAILED', e.message || e); process.exit(1); });
