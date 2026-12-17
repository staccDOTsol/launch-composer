#!/usr/bin/env node
/**
 * Mainnet smoke UAT for launch_composer (real SOL, real Orca Kingmaker pools).
 * 5 separate funded players: creators, buyer, seller, cranker.
 * Generates real art + metadata JSON for launches in state/generated_metadata/.
 * Run: UAT_RPC=https://api.mainnet-beta.solana.com UAT_PAYER=~/.config/holoio/vault.json node mainnet_uat_smoke.cjs
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const L = require('./uat_lib.cjs');
const O = require('./orca_helpers.cjs');
const { Keypair, PublicKey, SystemProgram } = require('/Users/stacc/.gemini/antigravity/scratch/kash-longtail-stack/ops/pump-sdk-deps/node_modules/@solana/web3.js');
const {
  CENTRAL, TOROSOL, KINGMAKER, ORCA, TOKEN, TOKEN22, IX, sendIxs, getAccount, getMultipleAccounts,
  configPda, routePda, graphVaultPda, createTestMint, RouteSchema, ConfigSchema, GraphVaultSchema,
  RandomnessSchema, randomnessPda, hash32, simulateIxs, extractCustomCode, fundKeypair, sleep, defaultPk,
} = L;
const STATE = path.join(__dirname, 'state'); fs.mkdirSync(STATE, { recursive: true });
const results = []; function rec(id, ok, detail) { results.push({ id, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${id} — ${detail}`); }
async function test(id, fn) { try { const d = await fn(); rec(id, true, d || ''); } catch (e) { rec(id, false, String(e.message || e).slice(0, 300)); } }
async function waitAcc(pk, pred = null, ms = 15000) {
  const end = Date.now() + ms; let a = null;
  while (Date.now() < end) {
    a = await getAccount(pk).catch(() => null);
    if (a && (!pred || pred(a))) return a;
    await sleep(450);
  }
  return a;
}

function makeMetadata(sym, name, desc, quote) {
  const dir = path.join(STATE, 'generated_metadata'); fs.mkdirSync(dir, { recursive: true });
  const c1 = ['#b8ff3d', '#48e6ff', '#ff4fd8', '#ffd166'][sym.length % 4];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="470"><rect width="800" height="470" fill="#08090c"/><circle cx="640" cy="90" r="150" fill="${c1}" opacity=".25"/><text x="46" y="120" fill="#fff" font-family="monospace" font-size="20">toro compose · mainnet UAT asset</text><text x="46" y="230" fill="#fff" font-family="Arial Black,sans-serif" font-weight="900" font-size="92">$${sym}</text><text x="48" y="290" fill="${c1}" font-family="monospace" font-size="30">${name}</text><text x="48" y="350" fill="#b8ff3d" font-family="monospace" font-size="22">quote ${quote.slice(0, 8)}… · creator+331n locked LP</text></svg>`;
  const image = 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64');
  const meta = { name, symbol: sym, description: desc, image, external_url: 'https://torosol.fun/explore', attributes: [{ trait_type: 'launchpad', value: 'pump.fun create_v2 / orca kingmaker' }, { trait_type: 'quote', value: quote }, { trait_type: 'dev_331n_lp_share_bps', value: 500 }], generated_at: new Date().toISOString() };
  fs.writeFileSync(path.join(dir, sym + '.svg'), svg);
  fs.writeFileSync(path.join(dir, sym + '.json'), JSON.stringify(meta, null, 2));
  return { image, meta, uri: `file://${path.join(dir, sym + '.json')}` };
}

(async () => {
  console.log('mainnet UAT program', L.PROGRAM_ID.toBase58(), 'payer/vault', L.payer.publicKey.toBase58());
  // 5 separate funded players
  const pfile = path.join(STATE, 'mainnet_players.json');
  let players;
  if (fs.existsSync(pfile)) players = JSON.parse(fs.readFileSync(pfile, 'utf8')).map((s) => Keypair.fromSecretKey(Uint8Array.from(s)));
  else {
    players = Array.from({ length: 5 }, () => Keypair.generate());
    fs.writeFileSync(pfile, JSON.stringify(players.map((k) => Array.from(k.secretKey))), { mode: 0o600 });
  }
  const roles = ['creatorA', 'creatorB', 'buyer', 'seller', 'cranker'];
  await test('M01 fund 5 separate players', async () => {
    const infos = await getMultipleAccounts(players.map((p) => p.publicKey));
    const details = [];
    for (let i = 0; i < players.length; i++) {
      if (!infos[i] || infos[i].lamports < 20_000_000) {
        await sendIxs([SystemProgram.transfer({ fromPubkey: L.payer.publicKey, toPubkey: players[i].publicKey, lamports: 40_000_000 })], [], 'fund player');
      }
      details.push(`${roles[i]}=${players[i].publicKey.toBase58().slice(0, 8)}`);
    }
    return details.join(' ');
  });
  // Config
  const cfgPda = configPda()[0];
  await test('M02 init_config mainnet (vault authority/treasury)', async () => {
    let acc = await getAccount(cfgPda);
    if (!acc) { await sendIxs([IX.initConfig(500, 500, 500)], [], 'init_config mainnet'); acc = await getAccount(cfgPda); }
    const c = ConfigSchema.read(acc.data);
    if (c.paused) await sendIxs([IX.setConfig({ graphCrankTipBps: c.graph_crank_tip_bps, arbFeeBps: c.arb_fee_bps, maxSlippageBps: c.max_slippage_bps, paused: 0 })], [], 'unpause');
    return `cfg=${cfgPda.toBase58().slice(0, 8)} authority=${c.authority.toBase58().slice(0, 8)}`;
  });
  // Real metadata + 5 launches (creators + role signers)
  const launchSpecs = [
    { idx: 0, sym: 'SENDIT', name: 'Toro Sendit', quote: CENTRAL, split: [5000, 2000, 1000, 500, 500, 1000], lp: [1500, 700] },
    { idx: 1, sym: 'METCAT', name: 'Meteora Cat', quote: CENTRAL, split: [4000, 2500, 1500, 500, 500, 1000], lp: [1000, 500] },
    { idx: 2, sym: 'KMWIF', name: 'Kingmaker Wif', quote: CENTRAL, split: [3000, 3000, 2000, 1000, 500, 500], lp: [2000, 800] },
    { idx: 3, sym: 'CHADQ', name: 'PumpSwap Chad', quote: TOROSOL, split: [6000, 1000, 1000, 500, 500, 1000], lp: [1200, 500] },
    { idx: 4, sym: 'GNOME', name: 'Graph Gnome', quote: CENTRAL, split: [5000, 1500, 1500, 500, 500, 1000], lp: [2500, 1000] },
  ];
  const created = [];
  for (const spec of launchSpecs) {
    await test(`M1${spec.idx} launch_route+set_lp_shares [${roles[spec.idx]} ${spec.sym} quote=${(spec.quote === CENTRAL ? 'CENTRAL CafN' : 'toroSOL Gmd2')}]`, async () => {
      const creator = players[spec.idx];
      const meta = makeMetadata(spec.sym, spec.name, `Mainnet UAT launch ${spec.sym} with generated metadata and locked creator/dev LP`, spec.quote.toBase58());
      const mint = await createTestMint(6, { lessThan: CENTRAL });
      const ix = IX.launchRoute({ creator, baseMint: mint.publicKey, venue: 2, buyback: spec.split[0], back: spec.split[1], graphExtend: spec.split[2], lpAdd: spec.split[3], bounty: spec.split[4], treasury: spec.split[5], backTo: creator.publicKey, baseDecimals: 6, quoteDecimals: 6, secondaryQuoteDecimals: 9 });
      await sendIxs([ix], [creator], 'launch_route mainnet');
      await sendIxs([IX.setLpShares({ creator, baseMint: mint.publicKey, creatorLpShareBps: spec.lp[0], devLpShareBps: spec.lp[1] })], [creator], 'set_lp_shares mainnet');
      const routeAcc = await waitAcc(routePda(mint.publicKey)[0], (a) => { try { const r = RouteSchema.read(a.data); return r.creator_lp_share_bps === spec.lp[0] && r.dev_lp_share_bps === spec.lp[1]; } catch (_) { return false; } });
      if (!routeAcc) throw new Error('route account not found');
      const r = RouteSchema.read(routeAcc.data);
      if (r.creator_lp_share_bps !== spec.lp[0] || r.dev_lp_share_bps !== spec.lp[1] || r.creator_lp_share_bps + r.dev_lp_share_bps > 5000 || r.dev_lp_share_bps < 500) throw new Error('route mismatch');
      fs.writeFileSync(path.join(STATE, 'generated_metadata', spec.sym + '.launch.json'), JSON.stringify({ ...meta.meta, mint: mint.publicKey.toBase58(), creator: creator.publicKey.toBase58(), route: routePda(mint.publicKey)[0].toBase58(), lpSharesBps: { creator: spec.lp[0], dev331n: spec.lp[1] }, splitBps: spec.split }, null, 2));
      created.push({ ...spec, mint: mint.publicKey, creator, route: routePda(mint.publicKey)[0] });
      return `mint=${mint.publicKey.toBase58().slice(0, 8)} route=${routePda(mint.publicKey)[0].toBase58().slice(0, 8)} lp=${spec.lp[0]}/${spec.lp[1]} metadata=${spec.sym}.json`;
    });
  }
  // Real Orca primary pool bless on mainnet for creatorA launch
  let primaryPool, secondaryPool;
  await test('M20 bless_orca_pool primary REAL Orca mainnet (Kingmaker 600bp ts=64)', async () => {
    const c = created[0];
    const pdas = O.deriveOrcaPdas(KINGMAKER, c.mint, CENTRAL, 64); // c.mint < CENTRAL due to grind
    const b = IX.blessOrcaPool({ baseMint: c.mint, quoteMint: CENTRAL, slotKind: 0, tickSpacing: 64, sqrtPrice: O.Q64, mintA: c.mint, mintB: CENTRAL, tokenProgramA: TOKEN, tokenProgramB: TOKEN22, feeTier: pdas.feeTier, badgeA: pdas.tokenBadgeA, badgeB: pdas.tokenBadgeB });
    await sendIxs([b.instruction], b.signers, 'bless primary mainnet');
    primaryPool = b.pool;
    const acc = await waitAcc(primaryPool, (a) => a.owner.equals(ORCA) && a.data.length >= 653);
    if (!acc || !acc.owner.equals(ORCA)) throw new Error('primary pool not found');
    const wp = O.parseWhirlpool(acc.data);
    if (wp.feeRate !== 60000) throw new Error('pool mismatch');
    return `pool=${primaryPool.toBase58().slice(0, 8)} feeRate=${wp.feeRate} (600bps)`;
  });
  await test('M21 bless_orca_pool secondary REAL Orca mainnet (toroSOL quote)', async () => {
    const c = created[0];
    const sm = c.mint.toBuffer().compare(TOROSOL.toBuffer()) < 0 ? { mintA: c.mint, mintB: TOROSOL, progA: TOKEN, progB: TOKEN22 } : { mintA: TOROSOL, mintB: c.mint, progA: TOKEN22, progB: TOKEN };
    const pdas = O.deriveOrcaPdas(KINGMAKER, sm.mintA, sm.mintB, 64);
    const b = IX.blessOrcaPool({ baseMint: c.mint, quoteMint: TOROSOL, slotKind: 1, tickSpacing: 64, sqrtPrice: O.Q64, mintA: sm.mintA, mintB: sm.mintB, tokenProgramA: sm.progA, tokenProgramB: sm.progB, feeTier: pdas.feeTier, badgeA: pdas.tokenBadgeA, badgeB: pdas.tokenBadgeB });
    await sendIxs([b.instruction], b.signers, 'bless secondary mainnet');
    secondaryPool = b.pool;
    const acc = await waitAcc(secondaryPool, (a) => a.owner.equals(ORCA) && a.data.length >= 653);
    if (!acc || !acc.owner.equals(ORCA)) throw new Error('secondary not orca');
    return `pool=${secondaryPool.toBase58().slice(0, 8)} quote=toroSOL`;
  });
  await test('M22 init_graph_vault central + toroSOL on mainnet', async () => {
    for (const q of [CENTRAL, TOROSOL]) {
      const gv = graphVaultPda(q)[0];
      if (!(await getAccount(gv))) await sendIxs([IX.initGraphVault(q)], [], 'init_graph_vault mainnet');
      const gAcc = await waitAcc(gv, (a) => a.data.length >= 120);
      if (!gAcc) throw new Error('graph vault missing');
      const g = GraphVaultSchema.read(gAcc.data);
      if (!g.quote_mint.equals(q)) throw new Error('gv mismatch');
    }
    return `gvCentral=${graphVaultPda(CENTRAL)[0].toBase58().slice(0, 8)} gvToroSOL=${graphVaultPda(TOROSOL)[0].toBase58().slice(0, 8)}`;
  });
  await test('M23 commit-reveal randomness mainnet (later-slot reveal)', async () => {
    const rk = Keypair.generate(); const seed = Buffer.alloc(32, 0x77); const rid = 424242;
    await sendIxs([IX.commitRandomness({ requester: players[4], requestKey: rk.publicKey, requestId: rid, seedHash: hash32(seed), mode: 0 })], [players[4]], 'commit mainnet');
    await sleep(900);
    await sendIxs([IX.revealRandomness({ payer: players[4], requestKey: rk.publicKey, requestId: rid, seed })], [players[4]], 'reveal mainnet');
    const rAcc = await waitAcc(randomnessPda(rk.publicKey)[0], (a) => { try { return RandomnessSchema.read(a.data).state === 1; } catch (_) { return false; } });
    if (!rAcc) throw new Error('randomness account missing');
    const r = RandomnessSchema.read(rAcc.data);
    if (r.state !== 1 || r.revealed_slot <= r.created_slot) throw new Error('randomness mismatch');
    return `request=${rk.publicKey.toBase58().slice(0, 8)} created=${r.created_slot} revealed=${r.revealed_slot} state=REVEALED`;
  });
  const passed = results.filter((r) => r.ok).length, failed = results.length - passed;
  console.log(`\n=== MAINNET SMOKE SUMMARY: ${passed} passed, ${failed} failed (${results.length}) ===`);
  fs.writeFileSync(path.join(STATE, 'mainnet_uat_report.json'), JSON.stringify({ ts: new Date().toISOString(), rpc: L.RPC, programId: L.PROGRAM_ID.toBase58(), passed, failed, results, launches: created.map((c) => ({ sym: c.sym, mint: c.mint.toBase58(), route: c.route.toBase58(), creator: c.creator.publicKey.toBase58() })), pools: { primary: primaryPool?.toBase58(), secondary: secondaryPool?.toBase58() } }, null, 2));
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
