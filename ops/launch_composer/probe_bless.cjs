const L = require('./uat_lib.cjs');
const O = require('./orca_helpers.cjs');
const { CENTRAL, TOROSOL, KINGMAKER, TOKEN, TOKEN22, IX, sendIxs, getAccount, simulateIxs } = L;
(async()=>{
  const base = await L.createTestMint(6, { lessThan: CENTRAL });
  console.log('base', base.publicKey.toBase58(), 'central', CENTRAL.toBase58(), 'base<central', Buffer.compare(base.publicKey.toBuffer(), CENTRAL.toBuffer()) < 0);
  await sendIxs([IX.launchRoute({ baseMint: base.publicKey, venue: 2, buyback: 5000, back: 2000, graphExtend: 1000, lpAdd: 500, bounty: 500, treasury: 1000 })], [], 'launch');
  const tickSpacing = 64;
  const mintA = base.publicKey, mintB = CENTRAL;
  const o = O.orcaInitPoolAccounts({ orcaConfig: KINGMAKER, mintA, mintB, tokenProgramA: TOKEN, tokenProgramB: TOKEN22, funder: L.payer, tickSpacing });
  const b = IX.blessOrcaPool({ baseMint: base.publicKey, quoteMint: CENTRAL, slotKind: 0, tickSpacing, sqrtPrice: O.Q64, mintA, mintB, tokenProgramA: TOKEN, tokenProgramB: TOKEN22, feeTier: o.pdas.feeTier, badgeA: o.pdas.tokenBadgeA, badgeB: o.pdas.tokenBadgeB, vaultA: o.vaultAKp, vaultB: o.vaultBKp });
  console.log('pool', b.pool.toBase58(), 'feeTier', o.pdas.feeTier.toBase58());
  const sim = await simulateIxs([b.instruction], b.signers, 'bless');
  console.log('sim err', JSON.stringify(sim.err)); console.log((sim.logs||[]).slice(-18).join('\n'));
  if (!sim.err) {
    const sig = await sendIxs([b.instruction], b.signers, 'bless');
    console.log('bless sig', sig);
    const acc = await getAccount(b.pool);
    console.log('pool owner', acc.owner.toBase58(), 'len', acc.data.length);
    const wp = O.parseWhirlpool(acc.data);
    console.log('parsed pool', {cfg: wp.whirlpoolsConfig.toBase58(), ts: wp.tickSpacing, sqrt: wp.sqrtPriceX64.toString(), mintA: wp.tokenMintA.toBase58(), mintB: wp.tokenMintB.toBase58(), vaultA: wp.tokenVaultA.toBase58(), vaultB: wp.tokenVaultB.toBase58()});
    const r = require('./uat_lib.cjs').RouteSchema.read((await getAccount(L.routePda(base.publicKey)[0])).data);
    console.log('route blessed', r.blessed_primary, 'pool', r.orca_pool_primary.toBase58());
  }
})().catch(e=>{console.error(e);process.exit(1)});
