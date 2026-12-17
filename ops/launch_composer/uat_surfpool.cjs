#!/usr/bin/env node
/**
 * launch_composer surfpool UAT + adversarial UAT (mainnet fork)
 * Phase 1: config, routes/splits, graph vaults, randomness (commit-reveal + Switchboard v3),
 *          real Token-2022 crank_fees split distribution and account/auth/pause adversarial cases.
 * Run:
 *   NODE_PATH=.../ops/pump-sdk-deps/node_modules node ops/launch_composer/uat_surfpool.cjs
 */
const fs = require('fs');
const path = require('path');
const L = require('./uat_lib.cjs');
const {
  conn, payer, PROGRAM_ID, SYSTEM_PROGRAM_ID, CENTRAL, TOROSOL, ORCA, KINGMAKER, COLD, PUMP, PUMP_AMM,
  SWITCHBOARD, TOKEN, TOKEN22, ATA_PROG, sleep, u16le, u64le, u128le, hash32, defaultPk,
  configPda, routePda, creatorAuthPda, graphVaultPda, edgePda, randomnessPda,
  rpcCall, getAccount, getMultipleAccounts, setAccount, setTokenAmount, pauseClock, resumeClock,
  mk, rawIx, simulateIxs, sendIxs, extractCustomCode, extractErrorName,
  ensureAta, fundKeypair, createTestMint, mintToAta, tokenBalance,
  ConfigSchema, RouteSchema, GraphVaultSchema, GraphEdgeSchema, RandomnessSchema, IX,
} = L;
const { Keypair, PublicKey, SystemProgram, TransactionInstruction } = require('@solana/web3.js');
const {
  getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction,
  createInitializeMint2Instruction, createMintToInstruction, MINT_SIZE,
} = require('@solana/spl-token');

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
function assert(cond, msg) { if (!cond) throw new Error(msg); }
function eqBig(a, b, msg) { assert(BigInt(a) === BigInt(b), `${msg}: got ${a} expected ${b}`); }
async function test(id, name, fn) {
  try {
    const detail = await fn();
    record(id, name, true, detail || '');
  } catch (e) {
    record(id, name, false, String(e.message || e).slice(0, 500));
  }
}
async function expectErr(id, name, ixs, signers, expected) {
  const s = await simulateIxs(ixs, signers, name);
  const code = extractCustomCode(s.err, s.logs);
  const errName = extractErrorName(s.err, s.logs);
  const expectedCode = typeof expected === 'number' ? expected : (ERR[expected] ?? null);
  const ok = !!s.err && (expectedCode !== null ? code === expectedCode : true);
  record(id, name, ok, ok ? `custom=${code} (${errName || 'err'})` : `expected ${expected} (${expectedCode}), got err=${JSON.stringify(s.err)} code=${code} logs=${(s.logs || []).slice(-4).join(' | ')}`);
  return s;
}

async function ensureConfig() {
  const [cfgPda] = configPda();
  let acc = await getAccount(cfgPda);
  if (!acc) {
    await sendIxs([IX.initConfig(500, 500, 500)], [], 'init_config');
    acc = await getAccount(cfgPda);
  }
  let parsed = ConfigSchema.read(acc.data);
  if (parsed.paused !== 0) {
    await sendIxs([IX.setConfig({ graphCrankTipBps: parsed.graph_crank_tip_bps, arbFeeBps: parsed.arb_fee_bps, maxSlippageBps: parsed.max_slippage_bps, paused: 0 })], [], 'unpause config');
    acc = await getAccount(cfgPda);
    parsed = ConfigSchema.read(acc.data);
  }
  return { cfgPda, config: parsed, acc };
}
async function ensureGraphVault(quoteMint) {
  const [gv] = graphVaultPda(quoteMint);
  let acc = await getAccount(gv);
  if (!acc) {
    await sendIxs([IX.initGraphVault(quoteMint)], [], 'init_graph_vault');
    acc = await getAccount(gv);
  }
  return { gv, gvData: GraphVaultSchema.read(acc.data), acc };
}

function sbData(authority, seedSlot, revealSlot, value, opts = {}) {
  const len = opts.len ?? 408;
  const d = Buffer.alloc(len);
  const disc = opts.disc ?? [10, 66, 229, 135, 220, 239, 217, 114];
  Buffer.from(disc).copy(d, 0, 0, 8);
  if (!opts.badAuthority) authority.toBuffer().copy(d, 8);
  else Buffer.alloc(32, 9).copy(d, 8);
  d.writeBigUInt64LE(BigInt(seedSlot), 104);
  d.writeBigUInt64LE(BigInt(revealSlot), 144);
  Buffer.from(value).copy(d, 152, 0, 32);
  return d;
}
async function setSwitchboardAccount(pubkey, data, opts = {}) {
  await setAccount(pubkey, {
    lamports: 10_000_000,
    owner: (opts.owner || SWITCHBOARD).toBase58(),
    executable: false,
    rent_epoch: 0,
    data: data.toString('hex'),
  });
}

async function runPhase1() {
  console.log('\n=== FORK SANITY ===');
  await test('F01', 'mainnet-forked programs & canonical mints present/expected owners', async () => {
    const [central, toro, orca, cfgKm, cfgCold, pump, pamm, sb, prog, cfgPda] = await getMultipleAccounts([
      CENTRAL, TOROSOL, ORCA, KINGMAKER, COLD, PUMP, PUMP_AMM, SWITCHBOARD, PROGRAM_ID, configPda()[0],
    ]);
    assert(central && central.owner.equals(TOKEN22), 'central mint must be Token-2022');
    assert(central.data.readUInt8(44) === 6 && central.data.readUInt8(45) === 1, 'central decimals=6 init');
    assert(toro && toro.owner.equals(TOKEN22), 'toroSOL mint must be Token-2022');
    assert(toro.data.readUInt8(44) === 9 && toro.data.readUInt8(45) === 1, 'toroSOL decimals=9 init');
    assert(orca && orca.executable, 'Orca program executable');
    assert(pump && pump.executable, 'Pump program executable');
    assert(pamm && pamm.executable, 'Pump AMM program executable');
    assert(sb && sb.executable, 'Switchboard program executable');
    assert(cfgKm && cfgKm.owner.equals(ORCA), 'Kingmaker Orca config exists');
    assert(cfgCold && cfgCold.owner.equals(ORCA), 'Cold Orca config exists');
    assert(prog && prog.executable, 'launch_composer deployed executable');
    return `central=${central.data.length}B toroSOL=${toro.data.length}B orcaCfg=${cfgKm.data.length}B composerData=${prog.lamports} lamports`;
  });

  console.log('\n=== CONFIG ===');
  let cfgPda, config;
  await test('C01', 'init_config (or existing config) canonical constants + defaults', async () => {
    const c = await ensureConfig();
    cfgPda = c.cfgPda; config = c.config;
    assert(config.central_token_mint.equals(CENTRAL), 'central');
    assert(config.secondary_quote_mint.equals(TOROSOL), 'toroSOL');
    assert(config.orca_program.equals(ORCA), 'orca');
    assert(config.orca_kingmaker_config.equals(KINGMAKER), 'kingmaker');
    assert(config.orca_cold_config.equals(COLD), 'cold');
    assert(config.pump_program.equals(PUMP), 'pump');
    assert(config.pump_amm_program.equals(PUMP_AMM), 'pumpamm');
    assert(config.vrf_program.equals(SWITCHBOARD), 'vrf');
    assert(config.paused === 0, 'unpaused');
    return `authority=${config.authority.toBase58().slice(0, 8)} treasury=${config.treasury.toBase58().slice(0, 8)} minCrank=${config.min_crank_amount}`;
  });
  // duplicate init_config must fail
  await expectErr('C02', 'adversarial: duplicate init_config rejected', [IX.initConfig(500, 500, 500)], [], null);
  // set_config: treasury rotate + values
  const treasuryKp = Keypair.generate();
  await test('C03', 'set_config authority updates treasury/tips/arb/slippage', async () => {
    await sendIxs([IX.setConfig({ treasury: treasuryKp.publicKey, vrfAuthority: payer.publicKey, graphCrankTipBps: 500, arbFeeBps: 500, maxSlippageBps: 500, paused: 0 })], [], 'set_config');
    const acc = await getAccount(cfgPda);
    config = ConfigSchema.read(acc.data);
    assert(config.treasury.equals(treasuryKp.publicKey), 'treasury rotated');
    assert(config.graph_crank_tip_bps === 500 && config.arb_fee_bps === 500 && config.max_slippage_bps === 500, 'bps stored');
    return `treasury=${treasuryKp.publicKey.toBase58().slice(0, 8)}`;
  });
  await expectErr('C04', 'adversarial: non-authority set_config rejected', [IX.setConfig({ authority: Keypair.generate(), treasury: defaultPk(), graphCrankTipBps: 500, arbFeeBps: 500, maxSlippageBps: 500, paused: 0 })], [], 'Unauthorized');
  await expectErr('C05', 'adversarial: set_config tip > 2000bps rejected', [IX.setConfig({ graphCrankTipBps: 2001 })], [], 'InvalidBps');
  await expectErr('C06', 'adversarial: set_config arb fee > 2000bps rejected', [IX.setConfig({ arbFeeBps: 2001 })], [], 'InvalidBps');
  await expectErr('C07', 'adversarial: set_config slippage > 5000bps rejected', [IX.setConfig({ maxSlippageBps: 5001 })], [], 'InvalidBps');
  await expectErr('C08', 'adversarial: set_config paused > 1 rejected', [IX.setConfig({ paused: 2 })], [], 'InvalidBps');

  console.log('\n=== GRAPH VAULTS ===');
  let gvCentral, gvCentralData, gvToro, gvToroData;
  await test('G01', 'init_graph_vault central + toroSOL PDAs', async () => {
    const c = await ensureGraphVault(CENTRAL);
    const t = await ensureGraphVault(TOROSOL);
    gvCentral = c.gv; gvCentralData = c.gvData; gvToro = t.gv; gvToroData = t.gvData;
    const [expAuthC] = graphVaultPda(CENTRAL);
    assert(gvCentralData.authority.equals(expAuthC), 'central vault authority');
    assert(gvCentralData.quote_mint.equals(CENTRAL), 'central quote');
    assert(gvToroData.quote_mint.equals(TOROSOL), 'toroSOL quote');
    return `centralGv=${gvCentral.toBase58().slice(0, 8)} toroGv=${gvToro.toBase58().slice(0, 8)}`;
  });
  const badMint = Keypair.generate().publicKey;
  await expectErr('G02', 'adversarial: init_graph_vault with non-canonical quote rejected', [IX.initGraphVault(badMint)], [], 'InvalidQuoteMint');
  await expectErr('G03', 'adversarial: duplicate init_graph_vault rejected', [IX.initGraphVault(CENTRAL)], [], null);

  console.log('\n=== ROUTES / SPLITS ===');
  const baseA = await createTestMint(6);
  await test('R01', 'launch_route creates per-launch route with custom split + back_to', async () => {
    const backTo = Keypair.generate().publicKey;
    await sendIxs([IX.launchRoute({ baseMint: baseA.publicKey, venue: 2, buyback: 5000, back: 2000, graphExtend: 1000, lpAdd: 500, bounty: 500, treasury: 1000, backTo })], [], 'launch_route');
    const acc = await getAccount(routePda(baseA.publicKey)[0]);
    const r = RouteSchema.read(acc.data);
    assert(r.base_mint.equals(baseA.publicKey), 'base');
    assert(r.quote_mint.equals(CENTRAL) && r.secondary_quote_mint.equals(TOROSOL), 'quotes');
    assert(r.creator.equals(payer.publicKey), 'creator');
    assert(r.creator_authority.equals(creatorAuthPda(baseA.publicKey)[0]), 'creator authority PDA');
    assert(r.back_to.equals(backTo), 'back_to');
    assert(r.buyback_bps === 5000 && r.back_to_creator_bps === 2000 && r.graph_extend_bps === 1000 && r.lp_add_bps === 500 && r.bounty_bps === 500 && r.treasury_bps === 1000, 'split');
    return `route.bump=${r.bump} creatorAuth=${r.creator_authority.toBase58().slice(0, 8)}`;
  });
  await expectErr('R02', 'adversarial: launch_route duplicate base mint rejected', [IX.launchRoute({ baseMint: baseA.publicKey })], [], null);
  await expectErr('R03', 'adversarial: launch_route venue=3 rejected', [IX.launchRoute({ baseMint: Keypair.generate().publicKey, venue: 3 })], [], 'InvalidVenue');
  await expectErr('R04', 'adversarial: launch_route base=central rejected', [IX.launchRoute({ baseMint: CENTRAL })], [], 'InvalidQuoteMint');
  await expectErr('R05', 'adversarial: launch_route base=toroSOL rejected', [IX.launchRoute({ baseMint: TOROSOL })], [], 'InvalidQuoteMint');
  await expectErr('R06', 'adversarial: launch_route split sum 9999 rejected', [IX.launchRoute({ baseMint: Keypair.generate().publicKey, buyback: 4999, back: 2000, graphExtend: 1000, lpAdd: 500, bounty: 500, treasury: 1000 })], [], 'InvalidSplitSum');
  await expectErr('R07', 'adversarial: launch_route bounty 2001bps rejected', [IX.launchRoute({ baseMint: Keypair.generate().publicKey, buyback: 7999, back: 0, graphExtend: 0, lpAdd: 0, bounty: 2001, treasury: 0 })], [], 'BountyTooHigh');
  await expectErr('R08', 'adversarial: launch_route graph buckets 6001bps rejected', [IX.launchRoute({ baseMint: Keypair.generate().publicKey, buyback: 3999, back: 0, graphExtend: 6001, lpAdd: 0, bounty: 0, treasury: 0 })], [], 'GraphShareTooHigh');
  await test('R09', 'configure_split creator-only happy path', async () => {
    const backTo = Keypair.generate().publicKey;
    await sendIxs([IX.configureSplit({ baseMint: baseA.publicKey, buyback: 4000, back: 2500, graphExtend: 1500, lpAdd: 500, bounty: 500, treasury: 1000, backTo })], [], 'configure_split');
    const r = RouteSchema.read((await getAccount(routePda(baseA.publicKey)[0])).data);
    assert(r.buyback_bps === 4000 && r.back_to_creator_bps === 2500 && r.graph_extend_bps === 1500 && r.lp_add_bps === 500 && r.bounty_bps === 500 && r.treasury_bps === 1000, 'updated split');
    assert(r.back_to.equals(backTo), 'updated back_to');
  });
  const rogue = Keypair.generate();
  await fundKeypair(rogue);
  await expectErr('R10', 'adversarial: non-creator configure_split rejected', [IX.configureSplit({ creator: rogue, baseMint: baseA.publicKey })], [], 'Unauthorized');
  await expectErr('R11', 'adversarial: configure_split bad sum rejected', [IX.configureSplit({ baseMint: baseA.publicKey, buyback: 4000, back: 2500, graphExtend: 1500, lpAdd: 500, bounty: 500, treasury: 1001 })], [], 'InvalidSplitSum');
  await expectErr('R12', 'adversarial: configure_split bounty 2001 rejected', [IX.configureSplit({ baseMint: baseA.publicKey, buyback: 7999, back: 0, graphExtend: 0, lpAdd: 0, bounty: 2001, treasury: 0 })], [], 'BountyTooHigh');
  await expectErr('R13', 'adversarial: configure_split graph buckets 6001 rejected', [IX.configureSplit({ baseMint: baseA.publicKey, buyback: 3999, back: 0, graphExtend: 6001, lpAdd: 0, bounty: 0, treasury: 0 })], [], 'GraphShareTooHigh');
  await expectErr('R14', 'adversarial: non-creator set_route_paused rejected', [IX.setRoutePaused({ creator: rogue, baseMint: baseA.publicKey, paused: 1 })], [], 'Unauthorized');
  await expectErr('R15', 'adversarial: set_route_paused paused=2 rejected', [IX.setRoutePaused({ baseMint: baseA.publicKey, paused: 2 })], [], 'InvalidBps');

  console.log('\n=== RANDOMNESS: COMMIT-REVEAL ===');
  const rk1 = Keypair.generate();
  const seed1 = Buffer.alloc(32, 7);
  const rand1 = randomnessPda(rk1.publicKey)[0];
  await test('K01', 'commit_randomness mode=commit-reveal', async () => {
    await sendIxs([IX.commitRandomness({ requestKey: rk1.publicKey, requestId: 11, seedHash: hash32(seed1), mode: 0 })], [], 'commit cr');
    const r = RandomnessSchema.read((await getAccount(rand1)).data);
    assert(r.requester.equals(payer.publicKey), 'requester');
    assert(r.mode === 0 && r.state === 0 && r.used_count === 0, 'state committed');
    assert(Buffer.compare(r.seed_hash, hash32(seed1)) === 0, 'seed hash');
    return `created_slot=${r.created_slot}`;
  });
  const rkBad = Keypair.generate();
  await expectErr('K02', 'adversarial: same-slot commit+reveal in one tx rejected', [
    IX.commitRandomness({ requestKey: rkBad.publicKey, requestId: 12, seedHash: hash32(seed1), mode: 0 }),
    IX.revealRandomness({ requestKey: rkBad.publicKey, requestId: 12, seed: seed1 }),
  ], [], 'RevealTooEarly');
  await new Promise((r) => setTimeout(r, 650));
  await expectErr('K03', 'adversarial: reveal with wrong seed rejected', [IX.revealRandomness({ requestKey: rk1.publicKey, requestId: 11, seed: Buffer.alloc(32, 8) })], [], 'CommitMismatch');
  await expectErr('K04', 'adversarial: reveal wrong request_id rejected', [IX.revealRandomness({ requestKey: rk1.publicKey, requestId: 999, seed: seed1 })], [], 'InvalidAccount');
  await test('K05', 'reveal_randomness later slot happy path', async () => {
    await sendIxs([IX.revealRandomness({ requestKey: rk1.publicKey, requestId: 11, seed: seed1 })], [], 'reveal cr');
    const r = RandomnessSchema.read((await getAccount(rand1)).data);
    assert(r.state === 1 && r.revealed_slot > r.created_slot, 'revealed');
    assert(Buffer.compare(r.seed, seed1) === 0, 'seed stored');
    return `revealed_slot=${r.revealed_slot}`;
  });
  await expectErr('K06', 'adversarial: double reveal rejected', [IX.revealRandomness({ requestKey: rk1.publicKey, requestId: 11, seed: seed1 })], [], 'RandomnessNotReady');
  await expectErr('K07', 'adversarial: commit_reveal with mode=2 rejected', [IX.commitRandomness({ requestKey: Keypair.generate().publicKey, requestId: 13, seedHash: hash32(seed1), mode: 2 })], [], 'InvalidBps');

  console.log('\n=== RANDOMNESS: SWITCHBOARD V3 ===');
  const rk2 = Keypair.generate();
  const sbKey = Keypair.generate().publicKey;
  const rand2 = randomnessPda(rk2.publicKey)[0];
  await expectErr('S01', 'adversarial: switchboard commit without bound vrf_account rejected', [IX.commitRandomness({ requestKey: rk2.publicKey, requestId: 21, seedHash: Buffer.alloc(32), mode: 1, vrfAccount: defaultPk() })], [], 'InvalidAccount');
  await test('S02', 'commit_randomness mode=switchboard binds exact vrf_account', async () => {
    await sendIxs([IX.commitRandomness({ requestKey: rk2.publicKey, requestId: 21, seedHash: Buffer.alloc(32), mode: 1, vrfAccount: sbKey })], [], 'commit sb');
    const r = RandomnessSchema.read((await getAccount(rand2)).data);
    assert(r.mode === 1 && r.state === 0 && r.vrf_account.equals(sbKey), 'bound');
    return `created_slot=${r.created_slot} vrf_account=${sbKey.toBase58().slice(0, 8)}`;
  });
  // fulfill on commit-reveal request must fail NotVrfMode
  await expectErr('S03', 'adversarial: fulfill_vrf on commit-reveal request rejected', [IX.fulfillVrf({ requestKey: rk1.publicKey, requestId: 11, switchboardRandomness: sbKey })], [], 'NotVrfMode');
  // pause clock after commit is a later slot
  await new Promise((r) => setTimeout(r, 650));
  try {
    const paused = await pauseClock();
    const S = BigInt(paused.absoluteSlot ?? paused.slot ?? (await rpcCall('getSlot', [])));
    global.__SB_SLOT = S;
    const value = Buffer.alloc(32, 0x33);
    await setSwitchboardAccount(sbKey, sbData(payer.publicKey, S - 1n, S, value));
    const goodSim = await simulateIxs([IX.fulfillVrf({ requestKey: rk2.publicKey, requestId: 21, switchboardRandomness: sbKey })], [], 'fulfill sim');
    record('S04', 'real 408-byte Switchboard account simulates clean (paused slot)', !goodSim.err, goodSim.err ? `err=${JSON.stringify(goodSim.err)} logs=${goodSim.logs.slice(-3).join(' | ')}` : `slot=${S} owner=SBond`);
  } catch (e) {
    record('S04', 'paused clock setup', false, String(e.message || e));
  }
  await runSwitchboardAdversarial({ rk2, sbKey, rand2 });
  try { await resumeClock(); } catch (_) {}
  await sleep(600);

  console.log('\n=== CRANK FEES (REAL TOKEN-2022) ===');
  const cranker = Keypair.generate();
  await fundKeypair(cranker);
  const backToKp = Keypair.generate();
  const baseMain = await createTestMint(6);
  const rMain = await (async () => {
    await sendIxs([IX.launchRoute({
      baseMint: baseMain.publicKey, venue: 2, buyback: 0, back: 4000, graphExtend: 3000, lpAdd: 2000, bounty: 500, treasury: 500, backTo: backToKp.publicKey,
    })], [], 'launch main route');
    const acc = await getAccount(routePda(baseMain.publicKey)[0]);
    return { route: routePda(baseMain.publicKey)[0], data: RouteSchema.read(acc.data) };
  })();
  // Token accounts
  const feeVault = await ensureAta(CENTRAL, rMain.route, TOKEN22);
  const backAta = await ensureAta(CENTRAL, backToKp.publicKey, TOKEN22);
  const crankerAta = await ensureAta(CENTRAL, cranker.publicKey, TOKEN22);
  const graphAta = await ensureAta(CENTRAL, gvCentral, TOKEN22);
  const treasuryAta = await ensureAta(CENTRAL, treasuryKp.publicKey, TOKEN22);
  const baseBuybackVault = await ensureAta(baseMain.publicKey, rMain.route, TOKEN);
  const payerCentralAta = await ensureAta(CENTRAL, payer.publicKey, TOKEN22);

  await test('CF01', 'crank_fees splits real Token-2022 fee vault across 5 buckets (buyback=0)', async () => {
    await setTokenAmount(rMain.route, CENTRAL, 1_000_000, TOKEN22);
    await setTokenAmount(gvCentral, CENTRAL, 5_000_000, TOKEN22);
    await setTokenAmount(backToKp.publicKey, CENTRAL, 0, TOKEN22);
    await setTokenAmount(cranker.publicKey, CENTRAL, 0, TOKEN22);
    await setTokenAmount(treasuryKp.publicKey, CENTRAL, 0, TOKEN22);
    const [cfgBefore, rBefore, gvBefore, feeB, backB, crB, gvB, trB] = await Promise.all([
      getAccount(cfgPda), getAccount(rMain.route), getAccount(gvCentral),
      getAccount(feeVault), getAccount(backAta), getAccount(crankerAta), getAccount(graphAta), getAccount(treasuryAta),
    ]);
    const gvBC = GraphVaultSchema.read(gvBefore.data);
    const rBC = RouteSchema.read(rBefore.data);
    const cBC = ConfigSchema.read(cfgBefore.data);
    const ixc = IX.crankFees({
      cranker, baseMint: baseMain.publicKey, quoteMint: CENTRAL, quoteTokenProgram: TOKEN22, baseTokenProgram: TOKEN,
      feeVault, backAta, crankerAta, graphVaultAta: graphAta, treasuryAta, baseBuybackVault, graphVault: gvCentral,
    });
    await sendIxs([ixc], [cranker], 'crank_fees');
    const [cfgAfter, rAfter, gvAfter, feeA, backA, crA, gvA, trA] = await Promise.all([
      getAccount(cfgPda), getAccount(rMain.route), getAccount(gvCentral),
      getAccount(feeVault), getAccount(backAta), getAccount(crankerAta), getAccount(graphAta), getAccount(treasuryAta),
    ]);
    eqBig(tokenBalance(feeA), 0, 'fee vault zeroed');
    eqBig(tokenBalance(backA) - tokenBalance(backB), 400_000, 'back bucket');
    eqBig(tokenBalance(crA) - tokenBalance(crB), 50_000, 'cranker bounty');
    eqBig(tokenBalance(trA) - tokenBalance(trB), 50_000, 'treasury');
    eqBig(tokenBalance(gvA) - tokenBalance(gvB), 500_000, 'graph vault 30%+20%');
    const rAC = RouteSchema.read(rAfter.data);
    const gvAC = GraphVaultSchema.read(gvAfter.data);
    const cAC = ConfigSchema.read(cfgAfter.data);
    eqBig(rAC.total_fees - rBC.total_fees, 1_000_000, 'route.total_fees delta');
    eqBig(rAC.total_back - rBC.total_back, 400_000, 'route.total_back delta');
    eqBig(rAC.total_graph - rBC.total_graph, 500_000, 'route.total_graph delta');
    eqBig(rAC.total_bounty - rBC.total_bounty, 50_000, 'route.total_bounty delta');
    eqBig(rAC.total_treasury - rBC.total_treasury, 50_000, 'route.total_treasury delta');
    eqBig(rAC.buybacks - rBC.buybacks, 1, 'route.buybacks delta');
    eqBig(gvAC.total_deposited - gvBC.total_deposited, 500_000, 'gv.total_deposited delta');
    eqBig(cAC.total_fees_routed - cBC.total_fees_routed, 1_000_000, 'config.total_fees_routed delta');
    eqBig(cAC.total_graph_alloc - cBC.total_graph_alloc, 500_000, 'config.total_graph_alloc delta');
    return 'back=400k bounty=50k treasury=50k graph=500k feeVault=0';
  });

  // adversarial crank_fees cases
  await setTokenAmount(rMain.route, CENTRAL, 1000, TOKEN22);
  const baseCfOpts = () => ({
    cranker, baseMint: baseMain.publicKey, quoteMint: CENTRAL, quoteTokenProgram: TOKEN22, baseTokenProgram: TOKEN,
    feeVault, backAta, crankerAta, graphVaultAta: graphAta, treasuryAta, baseBuybackVault, graphVault: gvCentral,
  });
  await expectErr('CF02', 'adversarial: crank_fees with toroSOL graph vault for central route rejected', [IX.crankFees({ ...baseCfOpts(), graphVault: gvToro })], [cranker], 'InvalidAccount');
  await expectErr('CF03', 'adversarial: crank_fees creator_back_ata wrong owner rejected', [IX.crankFees({ ...baseCfOpts(), backAta: crankerAta })], [cranker], 'InvalidTokenAccount');
  await expectErr('CF04', 'adversarial: crank_fees fee vault wrong owner rejected', [IX.crankFees({ ...baseCfOpts(), feeVault: payerCentralAta })], [cranker], 'InvalidTokenAccount');
  await expectErr('CF05', 'adversarial: crank_fees unsupported quote token program rejected', [IX.crankFees({ ...baseCfOpts(), quoteTokenProgram: SYSTEM_PROGRAM_ID })], [cranker], 'InvalidTokenProgram');
  await expectErr('CF06', 'adversarial: crank_fees graph_vault_ata wrong owner rejected', [IX.crankFees({ ...baseCfOpts(), graphVaultAta: crankerAta })], [cranker], 'InvalidTokenAccount');
  await expectErr('CF07', 'adversarial: crank_fees base_buyback_vault wrong mint rejected', [IX.crankFees({ ...baseCfOpts(), baseBuybackVault: feeVault, baseTokenProgram: TOKEN22 })], [cranker], 'InvalidTokenAccount');
  await setTokenAmount(rMain.route, CENTRAL, 0, TOKEN22);
  await expectErr('CF08', 'adversarial: crank_fees below min_crank_amount rejected', [IX.crankFees(baseCfOpts())], [cranker], 'CrankAmountTooSmall');
  // route pause
  await test('CF09', 'set_route_paused(1) by creator pauses cranks', async () => {
    await sendIxs([IX.setRoutePaused({ baseMint: baseMain.publicKey, paused: 1 })], [], 'pause route');
    const r = RouteSchema.read((await getAccount(rMain.route)).data);
    assert(r.paused === 1, 'route paused');
  });
  await expectErr('CF10', 'adversarial: crank_fees while route paused rejected', [IX.crankFees(baseCfOpts())], [cranker], 'RoutePaused');
  await sendIxs([IX.setRoutePaused({ baseMint: baseMain.publicKey, paused: 0 })], [], 'resume route');
  // config pause
  await test('CF11', 'set_config paused=1 pauses composer', async () => {
    await sendIxs([IX.setConfig({ graphCrankTipBps: 500, arbFeeBps: 500, maxSlippageBps: 500, paused: 1 })], [], 'pause config');
    assert(ConfigSchema.read((await getAccount(cfgPda)).data).paused === 1, 'paused');
  });
  await expectErr('CF12', 'adversarial: crank_fees while composer paused rejected', [IX.crankFees(baseCfOpts())], [cranker], 'Paused');
  await expectErr('CF13', 'adversarial: non-authority set_config pause/resume rejected', [IX.setConfig({ authority: rogue, paused: 0 })], [], 'Unauthorized');
  await sendIxs([IX.setConfig({ graphCrankTipBps: 500, arbFeeBps: 500, maxSlippageBps: 500, paused: 0 })], [], 'resume config');
}

let SB_SLOT = 0n;
async function runSwitchboardAdversarial({ rk2, sbKey, rand2 }) {
  const value = Buffer.alloc(32, 0x33);
  const trySetAndSim = async (data, extra = {}) => {
    await setSwitchboardAccount(sbKey, data, extra);
    return simulateIxs([IX.fulfillVrf({ requestKey: rk2.publicKey, requestId: 21, switchboardRandomness: sbKey })], [], 'sb adv');
  };
  // Find the active slot by probing; prefer paused.absoluteSlot (outer paused value stored in SB_SLOT via test below)
  if (global.__SB_SLOT) SB_SLOT = global.__SB_SLOT;
  const S = SB_SLOT;
  if (!S) { record('S05', 'Switchboard adversarial slot discovery', false, 'no paused slot available'); return; }
  // baseline valid sim
  await setSwitchboardAccount(sbKey, sbData(payer.publicKey, S - 1n, S, value));
  const good = await simulateIxs([IX.fulfillVrf({ requestKey: rk2.publicKey, requestId: 21, switchboardRandomness: sbKey })], [], 'sb valid');
  record('S05', 'valid 408B Switchboard account validates (paused clock slot)', !good.err, good.err ? `err=${JSON.stringify(good.err)} logs=${good.logs.slice(-4).join(' | ')}` : `slot=${S}`);
  // truncated 407
  let s = await trySetAndSim(sbData(payer.publicKey, S - 1n, S, value, { len: 407 }));
  record('S06', 'adversarial: 407-byte truncated Switchboard account rejected', extractCustomCode(s.err, s.logs) === ERR.VrfNotFulfilled, `code=${extractCustomCode(s.err, s.logs)}`);
  // wrong authority
  s = await trySetAndSim(sbData(payer.publicKey, S - 1n, S, value, { badAuthority: true }));
  record('S07', 'adversarial: Switchboard authority != requester rejected', extractCustomCode(s.err, s.logs) === ERR.Unauthorized, `code=${extractCustomCode(s.err, s.logs)}`);
  // seed_slot == reveal_slot
  s = await trySetAndSim(sbData(payer.publicKey, S, S, value));
  record('S08', 'adversarial: Switchboard seed_slot == reveal_slot rejected', extractCustomCode(s.err, s.logs) === ERR.RevealTooEarly, `code=${extractCustomCode(s.err, s.logs)}`);
  // stale reveal_slot
  s = await trySetAndSim(sbData(payer.publicKey, S - 2n, S - 1n, value));
  record('S09', 'adversarial: Switchboard stale reveal_slot rejected', extractCustomCode(s.err, s.logs) === ERR.VrfNotFulfilled, `code=${extractCustomCode(s.err, s.logs)}`);
  // bad discriminator
  s = await trySetAndSim(sbData(payer.publicKey, S - 1n, S, value, { disc: [1, 2, 3, 4, 5, 6, 7, 8] }));
  record('S10', 'adversarial: Switchboard bad discriminator rejected', extractCustomCode(s.err, s.logs) === ERR.VrfNotFulfilled, `code=${extractCustomCode(s.err, s.logs)}`);
  // wrong owner
  s = await trySetAndSim(sbData(payer.publicKey, S - 1n, S, value), { owner: SystemProgram.programId });
  record('S11', 'adversarial: Switchboard account with wrong owner rejected', extractCustomCode(s.err, s.logs) === ERR.InvalidProgram, `code=${extractCustomCode(s.err, s.logs)}`);
  // wrong bound account (valid data on different pubkey)
  const otherSb = Keypair.generate().publicKey;
  await setSwitchboardAccount(otherSb, sbData(payer.publicKey, S - 1n, S, Buffer.alloc(32, 0x44)));
  s = await simulateIxs([IX.fulfillVrf({ requestKey: rk2.publicKey, requestId: 21, switchboardRandomness: otherSb })], [], 'sb unbound');
  record('S12', 'adversarial: unbound valid Switchboard account rejected', extractCustomCode(s.err, s.logs) === ERR.InvalidAccount, `code=${extractCustomCode(s.err, s.logs)}`);
  // restore valid, queue fulfill while paused, resume clock so tx lands in paused slot S
  await setSwitchboardAccount(sbKey, sbData(payer.publicKey, S - 1n, S, value));
  try {
    const { tx, signers: all } = L.buildTx([IX.fulfillVrf({ requestKey: rk2.publicKey, requestId: 21, switchboardRandomness: sbKey })]);
    tx.recentBlockhash = (await rpcCall('getLatestBlockhash', [{ commitment: 'confirmed' }])).value.blockhash;
    tx.sign(...all);
    const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 3 });
    await resumeClock();
    let st = null;
    for (let i = 0; i < 60; i++) {
      const r = await rpcCall('getSignatureStatuses', [[sig], { searchTransactionHistory: true }]);
      st = r.value && r.value[0];
      if (st) break;
      await sleep(100);
    }
    assert(st, 'fulfill tx not landed after resume');
    assert(!st.err, `fulfill tx err ${JSON.stringify(st.err)}`);
    const r = RandomnessSchema.read((await getAccount(rand2)).data);
    assert(r.state === 2 && r.fulfilled_slot === S, `state=${r.state} fulfilled_slot=${r.fulfilled_slot} S=${S}`);
    assert(Buffer.compare(r.vrf_result, value) === 0, 'vrf value stored');
    record('S13', 'fulfill_vrf stores parsed 32-byte Switchboard value (permissionless relayer)', true, `fulfilled_slot=${r.fulfilled_slot} value=0x33..33`);
  } catch (e) {
    record('S13', 'fulfill_vrf stores parsed 32-byte Switchboard value (permissionless relayer)', false, String(e.message || e).slice(0, 400));
  }
  // replay fulfill after fulfilled
  s = await simulateIxs([IX.fulfillVrf({ requestKey: rk2.publicKey, requestId: 21, switchboardRandomness: sbKey })], [], 'sb replay');
  record('S14', 'adversarial: double fulfill_vrf rejected', extractCustomCode(s.err, s.logs) === ERR.RandomnessNotReady, `code=${extractCustomCode(s.err, s.logs)}`);
}

(async () => {
  try {
    await runPhase1();
  } catch (e) {
    console.error('FATAL in phase1:', e);
    record('FATAL', 'phase1 aborted', false, String(e.stack || e).slice(0, 1000));
  }
  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  console.log(`\n=== SUMMARY: ${passed} passed, ${failed} failed (${results.length} checks) ===`);
  const report = { ts: new Date().toISOString(), rpc: L.RPC, programId: PROGRAM_ID.toBase58(), passed, failed, results };
  const outPath = path.join(__dirname, 'uat_surfpool_report.json');
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
  console.log('report:', outPath);
  process.exit(failed ? 1 : 0);
})();
