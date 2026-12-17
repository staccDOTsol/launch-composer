#!/usr/bin/env node
/** Resume MAINNET toroSOL flow on the existing launch from mainnet_toros_flow_report.json:
 *  R-08 lock creator + dev positions (positionMint derived from account data) -> R-10 larger Orca swap
 *  + collect_lp_fees for creator / dev 331n / GraphVault -> R-11 crank_fees with fresh pool state and
 *  polling for fee vault == 0. Writes state/mainnet_toros_resume_report.json. */
process.env.UAT_RPC = process.env.UAT_RPC || 'https://solana-rpc.publicnode.com';
process.env.UAT_PAYER = process.env.UAT_PAYER || process.env.HOME + '/.config/holoio/vault.json';
const fs = require('fs'), path = require('path');
const L = require('./uat_lib.cjs'); const O = require('./orca_helpers.cjs'); const IX = L.IX;
const { Keypair, PublicKey } = require('/Users/stacc/.gemini/antigravity/scratch/kash-longtail-stack/ops/pump-sdk-deps/node_modules/@solana/web3.js');
const { createTransferCheckedInstruction } = require('/Users/stacc/.gemini/antigravity/scratch/kash-longtail-stack/ops/pump-sdk-deps/node_modules/@solana/spl-token');
const Q = L.TOROSOL, QPROG = L.TOKEN22, QDEC = 9;
const STATE = path.join(__dirname, 'state'); const results = [];
function rec(id, ok, detail) { results.push({ id, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${id} — ${detail}`); }
async function test(id, fn) { try { const d = await fn(); rec(id, true, d || ''); } catch (e) { rec(id, false, String(e.message || e).slice(0, 2200)); } }
async function waitAcc(pk, pred = null, ms = 30000) { const end = Date.now() + ms; let a = null; while (Date.now() < end) { a = await L.getAccount(pk).catch(() => null); if (a && (!pred || pred(a))) return a; await L.sleep(500); } return a; }

(async () => {
  const reportPath = path.join(STATE, 'mainnet_toros_flow_report.json');
  const rep = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  const launch = rep.launch;
  const players = JSON.parse(fs.readFileSync(path.join(STATE, 'mainnet_players.json'), 'utf8')).map((s) => Keypair.fromSecretKey(Uint8Array.from(s)));
  const creator = players[0], cranker = players[4];
  const base = new PublicKey(launch.baseMint), route = new PublicKey(launch.route), pool = new PublicKey(launch.pool), edge = new PublicKey(launch.edge);
  const config = L.ConfigSchema.read((await L.getAccount(L.configPda()[0])).data);
  const rData = L.RouteSchema.read((await L.getAccount(route)).data);
  const creatorAuth = rData.creator_authority, devAuth = L.pda([Buffer.from('dev'), base.toBuffer()])[0];
  const gvAuth = L.graphVaultPda(Q)[0];
  const graphAta = await L.ensureAta(Q, gvAuth, QPROG);
  const vaultToro = await L.ensureAta(Q, L.payer.publicKey, QPROG);
  const getPool = async () => { const a = await waitAcc(pool, (x) => x.owner.equals(L.ORCA) && x.data.length >= 653); const w = O.parseWhirlpool(a.data); w.key = pool; return w; };
  let wp = await getPool();
  const qIsA = wp.tokenMintA.equals(Q), ts = 64, tickLower = -2816, tickUpper = 2816;
  const tpa = qIsA ? L.TOKEN22 : L.TOKEN, tpb = qIsA ? L.TOKEN : L.TOKEN22;
  const taLower = O.deriveTickArrayPda(pool, O.startTickIndex(tickLower, ts)), taUpper = O.deriveTickArrayPda(pool, O.startTickIndex(tickUpper, ts));
  const pos = {};
  for (const [name, lp] of Object.entries(launch.positions)) pos[name] = { pda: new PublicKey(lp.position), ata: new PublicKey(lp.token), lockConfig: new PublicKey(lp.lockConfig), owner: name === 'graph' ? gvAuth : name === 'creator' ? creatorAuth : devAuth };
  console.log(`resume launch base=${base.toBase58().slice(0, 8)} pool=${pool.toBase58().slice(0, 8)} qIsA=${qIsA} tick=${wp.tickCurrentIndex} vaultToro=${L.tokenBalance(await L.getAccount(vaultToro))}`);

  await test('R-08 lock creator + dev 331n positions (real Orca LockConfig, frozen)', async () => {
    const out = [];
    for (const [kind, name] of [[1, 'creator'], [2, 'dev']]) {
      const p = pos[name];
      const pa = await waitAcc(p.pda, (a) => a && a.owner.equals(L.ORCA));
      if (!pa) throw new Error('position missing ' + name);
      const mint = new PublicKey(pa.data.subarray(40, 72));
      let tok = await L.getAccount(p.ata);
      if (tok.data[108] !== 2) {
        const sig = await L.sendIxs([IX.lockLpPosition({ baseMint: base, kind, positionAuthority: p.owner, position: p.pda, positionMint: mint, positionTokenAccount: p.ata, lockConfig: p.lockConfig, whirlpool: pool })], [], `lock toro k${kind}`);
        tok = await waitAcc(p.ata, (a) => a.data[108] === 2);
        out.push(`${name}:mint=${mint.toBase58().slice(0, 6)}:sig=${sig.slice(0, 10)}`);
      } else out.push(`${name}:already-locked`);
      const lc = await waitAcc(p.lockConfig, (a) => a.owner.equals(L.ORCA));
      if (!tok || tok.data[108] !== 2 || !lc) throw new Error('lock verify fail ' + name + ' state=' + (tok && tok.data[108]));
    }
    return out.join(' ') + ' frozen(2)+LockConfig verified';
  });

  await test('R-10 real Orca swap (adaptive in-range toroSOL atoms) generates fees; collect_lp_fees pays creator, dev 331n, GraphVault', async () => {
    wp = await getPool();
    const payerBase = await L.ensureAta(base, L.payer.publicKey, L.TOKEN);
    const vBefore = L.tokenBalance(await L.getAccount(vaultToro));
    // Stay inside the active LP tick range [-2816, 2816] so the swap never exits the only
    // initialized liquidity band (beyond 2816 liquidity drops to zero and price runs out of
    // initialized dynamic tick arrays). Tick impact ~0.64 ticks per 1k atoms.
    const room = Math.max(0, tickUpper - wp.tickCurrentIndex);
    const want = room > 1500 ? 2_000_000n : room > 600 ? 400_000n : room > 250 ? 150_000n : 60_000n;
    if (room < 120) throw new Error('tick too close to upper LP bound: ' + wp.tickCurrentIndex);
    const swapAmt = want < vBefore ? want : (vBefore * 3n) / 10n;
    const aToB = qIsA;
    const limit = aToB ? O.MIN_SQRT_PRICE_X64 + 1n : O.MAX_SQRT_PRICE_X64 - 1n;
    const s0 = O.startTickIndex(wp.tickCurrentIndex, ts), span = 88 * ts, dir = aToB ? -1 : 1;
    const swapIx = O.ixSwapV2({ pool: wp, tokenProgramA: tpa, tokenProgramB: tpb, tokenAuthority: L.payer.publicKey, tokenOwnerAccountA: qIsA ? vaultToro : payerBase, tokenOwnerAccountB: qIsA ? payerBase : vaultToro, amount: swapAmt, otherAmountThreshold: 0n, sqrtPriceLimit: limit, aToB });
    swapIx.keys[11] = L.mk(O.deriveTickArrayPda(pool, s0), false, true); swapIx.keys[12] = L.mk(O.deriveTickArrayPda(pool, s0 + dir * span), false, true); swapIx.keys[13] = L.mk(O.deriveTickArrayPda(pool, s0 + 2 * dir * span), false, true);
    const swapSig = await L.sendIxs([swapIx], [], 'toro swap'); await L.sleep(1500);
    wp = await getPool();
    const dev = new PublicKey('331nEBz4i3XjyaUHVyHnpw9xBoW7D6P1qMPnUPd76Mth');
    const claims = [{ kind: 1, auth: creatorAuth, ben: creator.publicKey, p: pos.creator }, { kind: 2, auth: devAuth, ben: dev, p: pos.dev }, { kind: 0, auth: gvAuth, ben: gvAuth, p: pos.graph }];
    const outs = [`swap=${swapSig.slice(0, 10)} amt=${swapAmt} tick=${wp.tickCurrentIndex}`];
    for (const c of claims) {
      const db = await L.ensureAta(base, c.ben, L.TOKEN), dq = await L.ensureAta(Q, c.ben, QPROG);
      const dA = qIsA ? dq : db, dB = qIsA ? db : dq;
      const before = L.tokenBalance(await L.getAccount(dq));
      const rem = [L.mk(pool, false, true), L.mk(c.auth), L.mk(c.p.pda, false, true), L.mk(c.p.ata), L.mk(wp.tokenMintA), L.mk(wp.tokenMintB), L.mk(dA, false, true), L.mk(wp.tokenVaultA, false, true), L.mk(dB, false, true), L.mk(wp.tokenVaultB, false, true), L.mk(tpa), L.mk(tpb), L.mk(L.MEMO_PROGRAM_ID), L.mk(taLower), L.mk(taUpper)];
      await L.sendIxs([IX.collectLpFees({ baseMint: base, kind: c.kind, edge, remaining: rem })], [], `collect toro k${c.kind}`);
      let delta = 0n; const end = Date.now() + 20000;
      while (Date.now() < end) { delta = L.tokenBalance(await L.getAccount(dq)) - before; if (delta > 0n) break; await L.sleep(500); }
      if (delta <= 0n) throw new Error(`kind ${c.kind} toro delta ${delta}`);
      outs.push(`kind${c.kind}(${c.ben.toBase58().slice(0, 6)})=+${delta}`);
    }
    return outs.join(' ');
  });

  await test('R-11 crank_fees ven=ORCA toroSOL quote: real buyback swap + base burn + splits', async () => {
    wp = await getPool();
    const feeVault = await L.ensureAta(Q, route, QPROG);
    const fv0 = L.tokenBalance(await L.getAccount(feeVault));
    if (fv0 > 0n) await waitAcc(feeVault, (a) => L.tokenBalance(a) === 0n);
    const r0 = L.RouteSchema.read((await L.getAccount(route)).data);
    const mintBefore = (await L.getAccount(base)).data.readBigUInt64LE(36);
    const graphBefore = L.tokenBalance(await L.getAccount(graphAta));
    const fund = 1_200_000n;
    await L.sendIxs([createTransferCheckedInstruction(vaultToro, Q, feeVault, L.payer.publicKey, fund, QDEC, [], QPROG)], [], 'fund toro fee vault');
    const got = await waitAcc(feeVault, (a) => L.tokenBalance(a) > 0n);
    const actual = L.tokenBalance(got);
    const backAta = await L.ensureAta(Q, creator.publicKey, QPROG), crankerAta = await L.ensureAta(Q, cranker.publicKey, QPROG), treasAta = await L.ensureAta(Q, config.treasury, QPROG), baseBuy = await L.ensureAta(base, route, L.TOKEN);
    const s0 = O.startTickIndex(wp.tickCurrentIndex, ts), span = 88 * ts, aToB = qIsA, dir = aToB ? -1 : 1;
    const arrays = [s0, s0 + dir * span, s0 + 2 * dir * span].map((s) => O.deriveTickArrayPda(pool, s));
    const ownerA = qIsA ? feeVault : baseBuy, ownerB = qIsA ? baseBuy : feeVault;
    const rem = [L.mk(tpa), L.mk(tpb), L.mk(L.MEMO_PROGRAM_ID), L.mk(route, false), L.mk(pool, false, true), L.mk(wp.tokenMintA), L.mk(wp.tokenMintB), L.mk(ownerA, false, true), L.mk(wp.tokenVaultA, false, true), L.mk(ownerB, false, true), L.mk(wp.tokenVaultB, false, true), ...arrays.map((a) => L.mk(a, false, true)), L.mk(O.deriveOraclePda(pool), false, true)];
    const ixc = IX.crankFees({ cranker, baseMint: base, quoteMint: Q, quoteTokenProgram: QPROG, baseTokenProgram: L.TOKEN, feeVault, backAta, crankerAta, graphVaultAta: graphAta, treasuryAta: treasAta, baseBuybackVault: baseBuy, graphVault: gvAuth, remaining: rem, minTokensOut: 0 });
    const sig = await L.sendIxs([ixc], [cranker], 'crank_fees toro');
    const r1 = L.RouteSchema.read((await waitAcc(route, (a) => { try { return L.RouteSchema.read(a.data).total_fees >= r0.total_fees + BigInt(actual); } catch (_) { return false; } })).data);
    const fvEnd = await waitAcc(feeVault, (a) => L.tokenBalance(a) === 0n);
    if (L.tokenBalance(fvEnd) !== 0n) throw new Error('fee vault not zero: ' + L.tokenBalance(fvEnd));
    const mintAfter = await waitAcc(base, (a) => a.data.readBigUInt64LE(36) < mintBefore);
    const burned = mintBefore - mintAfter.data.readBigUInt64LE(36); if (burned <= 0n) throw new Error('no burn');
    const gvAfter = await waitAcc(graphAta, (a) => L.tokenBalance(a) > graphBefore);
    const gvDelta = L.tokenBalance(gvAfter) - graphBefore; if (gvDelta <= 0n) throw new Error('graph split missing');
    return `sig=${sig.slice(0, 10)} feeVaultReceived=${actual} dFees=${r1.total_fees - r0.total_fees} dBought=${r1.total_buyback - r0.total_buyback} burned=${burned} back+=${r1.total_back - r0.total_back} graphDelta=${gvDelta} bounty+=${r1.total_bounty - r0.total_bounty} treasury+=${r1.total_treasury - r0.total_treasury} tick=${wp.tickCurrentIndex}`;
  });

  const passed = results.filter((x) => x.ok).length, failed = results.length - passed;
  console.log(`\n=== MAINNET TOROSOL RESUME: ${passed} passed, ${failed} failed (${results.length}) ===`);
  fs.writeFileSync(path.join(STATE, 'mainnet_toros_resume_report.json'), JSON.stringify({ ts: new Date().toISOString(), passed, failed, results, launch: { baseMint: launch.baseMint, route: launch.route, pool: launch.pool, edge: launch.edge } }, null, 2));
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
