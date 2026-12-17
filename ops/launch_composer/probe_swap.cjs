const L=require('./uat_lib.cjs'); const O=require('./orca_helpers.cjs');
const { CENTRAL, TOROSOL, TOKEN, TOKEN22, getAccount, ensureAta, simulateIxs, sendIxs, mk, getMultipleAccounts, MEMO_PROGRAM_ID }=L;
const { PublicKey }=require('@solana/web3.js');
(async()=>{
  const poolId=process.env.POOL;
  const poolAcc=await getAccount(new PublicKey(poolId));
  const wp=O.parseWhirlpool(poolAcc.data); wp.key=new PublicKey(poolId);
  console.log('wp', {mintA: wp.tokenMintA.toBase58(), mintB: wp.tokenMintB.toBase58(), ts: wp.tickSpacing, tick: wp.tickCurrentIndex, liq: wp.liquidity.toString(), vaultA: wp.tokenVaultA.toBase58(), vaultB: wp.tokenVaultB.toBase58()});
  const base=wp.tokenMintA; // assume
  const payerBase=await ensureAta(base, L.payer.publicKey, TOKEN);
  const payerQuote=await ensureAta(CENTRAL, L.payer.publicKey, TOKEN22);
  const span=88*wp.tickSpacing; const s0=O.startTickIndex(wp.tickCurrentIndex, wp.tickSpacing);
  const arrays=[s0, s0+span, s0+2*span];
  console.log('arrays', arrays, arrays.map(s=>O.deriveTickArrayPda(wp.key,s).toBase58()));
  const accs=await getMultipleAccounts(arrays.map(s=>O.deriveTickArrayPda(wp.key,s)));
  console.log('array accs', accs.map(a=>a?`${a.owner.toBase58().slice(0,6)} len=${a.data.length}`:'null'));
  for (const [label, limit] of [['zero',0n],['max',O.MAX_SQRT_PRICE_X64],['max-1',O.MAX_SQRT_PRICE_X64-1n]]) {
    const ix=O.ixSwapV2({ pool: wp, tokenProgramA: TOKEN, tokenProgramB: TOKEN22, tokenAuthority: L.payer.publicKey, tokenOwnerAccountA: payerBase, tokenOwnerAccountB: payerQuote, amount: 1_000_000n, otherAmountThreshold: 0n, sqrtPriceLimit: limit, aToB: false });
    const sim=await simulateIxs([ix], [], 'swap '+label);
    console.log(label, 'err=', JSON.stringify(sim.err), 'logs=', (sim.logs||[]).slice(-8).join(' | '));
    if(!sim.err) { await sendIxs([ix], [], 'swap'); console.log('sent ok'); break; }
  }
})().catch(e=>{console.error(e);process.exit(1)});
