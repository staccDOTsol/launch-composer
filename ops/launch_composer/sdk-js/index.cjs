// @staccdot/launch-composer-sdk — full Anchor v2 client + encoders (all 21 instructions).
const fs = require('fs');
const path = require('path');
const { PublicKey, TransactionInstruction, SystemProgram } = require('@solana/web3.js');
const IDL = JSON.parse(fs.readFileSync(path.join(__dirname, 'launch_composer.json'), 'utf8'));
const PROGRAM_ID = new PublicKey('GW9GbUmt39QZ7spBxMWAESjGcbZmJZccvTQ93gCBpD68');
const SYSTEM_PROGRAM_ID = SystemProgram.programId;
const RENT_SYSVAR = new PublicKey('SysvarRent111111111111111111111111111111111');
const MEMO_PROGRAM_ID = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
const CONSTANTS = Object.fromEntries((IDL.constants || []).map((c) => [c.name, c.value]));
const CENTRAL = new PublicKey(CONSTANTS.CENTRAL_TOKEN_MINT);
const TOROSOL = new PublicKey(CONSTANTS.TOROSOL_MINT);
const KINGMAKER = new PublicKey(CONSTANTS.ORCA_KINGMAKER_CONFIG);
const COLD = new PublicKey(CONSTANTS.ORCA_COLD_CONFIG);
const DEV_WALLET = new PublicKey(CONSTANTS.DEV_WALLET);
const ORCA = new PublicKey('whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc');
const PUMP = new PublicKey('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');
const PUMP_AMM = new PublicKey('pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA');
const SWITCHBOARD = new PublicKey('SBondMDrcV3K4kxZR1HNVT7osZxAHVHgYXL5Ze1oMUv');
const TOKEN = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const TOKEN22 = new PublicKey('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb');
const ATA = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
const WSOL = new PublicKey('So11111111111111111111111111111111111111112');
const USDC = new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
const DEFAULTS = new PublicKey(new Uint8Array(32));
const crypto = require('crypto');
// Quote policy (canonical):
// - Orca pool expansion: CENTRAL first for every launch exploding into Orca pools, toroSOL second,
//   then a quote selected by Nash/VRF seed from the eligible universe.
// - Pump: "if it can quote, do quote" — player/daemon strategy only: try the requested quote, let
//   Pump QuoteControl decide, fall back when rejected. The program and users accept any quote mint
//   with no restriction (launch_route_quote / launch_pump_v2 take arbitrary quote_mint pubkeys).
const VRF_QUOTE_UNIVERSE = [
  { key: 'CENTRAL', mint: 'CafNJDCEJ1cBZzAt6gboYezTmW6RLE4bJr6NrVWopump' },
  { key: 'TOROSOL', mint: 'Gmd2K22WVRjhMH7eFfAWNa2y782zKSgHcgd8Gd457Mzt' },
  { key: 'WSOL', mint: 'So11111111111111111111111111111111111111112' },
  { key: 'USDC', mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' },
];
const QUOTE_POLICY = {
  orca: [
    { order: 1, key: 'CENTRAL', mint: 'CafNJDCEJ1cBZzAt6gboYezTmW6RLE4bJr6NrVWopump', rule: 'first quote for every launch exploding into Orca pools' },
    { order: 2, key: 'TOROSOL', mint: 'Gmd2K22WVRjhMH7eFfAWNa2y782zKSgHcgd8Gd457Mzt', rule: 'second quote' },
    { order: 3, key: 'VRF_NASH_RANDOM', rule: 'sha256(seed || index) selects an eligible quote from VRF_QUOTE_UNIVERSE' },
  ],
  pump: { rule: 'if it can quote, do quote', scope: 'player/daemon launch strategy ONLY — program and users are unrestricted', candidates: VRF_QUOTE_UNIVERSE.map((q) => q.mint) },
  unrestricted: true,
  randomUniverse: VRF_QUOTE_UNIVERSE,
};
function selectOrcaQuote(index = 0, seed = null) {
  if (index === 0) return { key: 'CENTRAL', mint: VRF_QUOTE_UNIVERSE[0].mint, source: 'policy:first-orca-quote' };
  if (index === 1) return { key: 'TOROSOL', mint: VRF_QUOTE_UNIVERSE[1].mint, source: 'policy:second-orca-quote' };
  const seedBuf = Buffer.isBuffer(seed) ? seed : Buffer.from(seed || crypto.randomBytes(32));
  const d = crypto.createHash('sha256').update(seedBuf).update(Buffer.from([index & 0xff])).digest();
  const pick = VRF_QUOTE_UNIVERSE[d[0] % VRF_QUOTE_UNIVERSE.length];
  return { key: pick.key, mint: pick.mint, source: `policy:vrf-nash-random:idx=${index}:digest=${d.subarray(0, 4).toString('hex')}` };
}
function selectQuote({ requested, index = 0, seed = null } = {}) {
  if (requested && requested !== 'random') return { key: 'REQUESTED', mint: String(requested), source: 'explicit' };
  return selectOrcaQuote(index, seed);
}
function pumpQuotePlan({ requested, seed = null } = {}) {
  // "if it can quote, do quote": requested quote first (unless explicitly random), then policy order,
  // then VRF/Nash pick; caller tries each candidate on Pump create_v2 and stops on first accepted by QuoteControl.
  const base = requested && requested !== 'random' ? [{ key: 'REQUESTED', mint: String(requested), source: 'explicit' }] : [];
  const policy = [selectOrcaQuote(0, seed), selectOrcaQuote(1, seed), selectOrcaQuote(2, seed)];
  const seen = new Set(); const plan = [];
  for (const c of [...base, ...policy, ...VRF_QUOTE_UNIVERSE.map((q) => ({ key: q.key, mint: q.mint, source: 'fallback' }))]) {
    if (!seen.has(c.mint)) { seen.add(c.mint); plan.push(c); }
  }
  return { rule: QUOTE_POLICY.pump.rule, scope: QUOTE_POLICY.pump.scope, candidates: plan };
}

const u16le = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
const u32le = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
const u64le = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const u128le = (n) => { const v = BigInt(n); const b = Buffer.alloc(16); b.writeBigUInt64LE(v & ((1n << 64n) - 1n), 0); b.writeBigUInt64LE(v >> 64n, 8); return b; };
const borshString = (s) => { const b = Buffer.from(String(s), 'utf8'); return Buffer.concat([u32le(b.length), b]); };
const pk = (p) => (p instanceof PublicKey ? p : new PublicKey(p));
const pda = (seeds, programId = PROGRAM_ID) => PublicKey.findProgramAddressSync(seeds.map((s) => (typeof s === 'string' ? Buffer.from(s) : s instanceof PublicKey ? s.toBuffer() : Buffer.from(s))), programId);
const configPda = () => pda(['composer-config']);
const routePda = (baseMint) => pda(['route', pk(baseMint).toBuffer()]);
const creatorAuthPda = (baseMint) => pda(['creator', pk(baseMint).toBuffer()]);
const devAuthPda = (baseMint) => pda(['dev', pk(baseMint).toBuffer()]);
const graphVaultPda = (quoteMint) => pda(['graph-vault', pk(quoteMint).toBuffer()]);
const edgePda = (baseMint, quoteMint) => pda(['edge', pk(baseMint).toBuffer(), pk(quoteMint).toBuffer()]);
const randomnessPda = (requestKey) => pda(['randomness', pk(requestKey).toBuffer()]);
const mk = (pubkey, isSigner = false, isWritable = false) => ({ pubkey: pk(pubkey), isSigner, isWritable });
const ix = (name, disc, parts, keys) => new TransactionInstruction({ programId: PROGRAM_ID, keys, data: Buffer.concat([Buffer.from(Array.isArray(disc) ? disc : [disc]), ...parts]) });

function defaultSplitArgs(p = {}) {
  return [u16le(p.buybackBps ?? 5000), u16le(p.backToCreatorBps ?? 2000), u16le(p.graphExtendBps ?? 1000), u16le(p.lpAddBps ?? 500), u16le(p.bountyBps ?? 500), u16le(p.treasuryBps ?? 1000), (p.backTo ? pk(p.backTo) : DEFAULTS).toBuffer()];
}
function launchRouteKeys(creator, baseMint, route) {
  return [mk(creator, true, true), mk(configPda()[0], false, true), mk(baseMint), mk(route || routePda(baseMint)[0], false, true), mk(SYSTEM_PROGRAM_ID)];
}
// Instruction builders (all 21)
const builders = {
  initConfig(p = {}) { return ix('initConfig', 0, [u16le(p.defaultBountyBps ?? 500), u16le(p.graphCrankTipBps ?? 500), u16le(p.maxSlippageBps ?? 500)], [mk(p.payer, true, true), mk(configPda()[0], false, true), mk(SYSTEM_PROGRAM_ID)]); },
  launchRoute(p = {}) { return ix('launchRoute', 1, [Buffer.from([p.venue ?? 2, p.baseDecimals ?? 6, p.quoteDecimals ?? 6, p.secondaryQuoteDecimals ?? 9]), ...defaultSplitArgs(p)], launchRouteKeys(p.creator, p.baseMint)); },
  launchRouteQuote(p = {}) { return ix('launchRouteQuote', 20, [Buffer.from([p.venue ?? 2, p.baseDecimals ?? 6]), pk(p.quoteMint).toBuffer(), Buffer.from([p.quoteDecimals ?? 9, p.secondaryQuoteDecimals ?? 9]), ...defaultSplitArgs(p)], launchRouteKeys(p.creator, p.baseMint)); },
  configureSplit(p = {}) { return ix('configureSplit', 2, defaultSplitArgs(p), [mk(p.creator, true), mk(configPda()[0]), mk(routePda(p.baseMint)[0], false, true)]); },
  setLpShares(p = {}) { return ix('setLpShares', 15, [u16le(p.creatorLpShareBps ?? 1000), u16le(p.devLpShareBps ?? 500)], [mk(p.creator, true), mk(configPda()[0]), mk(routePda(p.baseMint)[0], false, true)]); },
  initGraphVault(p = {}) { return ix('initGraphVault', 3, [], [mk(p.payer, true, true), mk(configPda()[0]), mk(p.quoteMint), mk(graphVaultPda(p.quoteMint)[0], false, true), mk(SYSTEM_PROGRAM_ID)]); },
  blessOrcaPool(p = {}) { const keys = [mk(p.payer, true, true), mk(configPda()[0]), mk(routePda(p.baseMint)[0], false, true), mk(p.baseMint), mk(p.quoteMint), mk(p.orcaProgram ?? ORCA), mk(p.orcaConfig ?? KINGMAKER), mk(p.orcaPool, false, true), ...(p.remaining || [])]; return ix('blessOrcaPool', 4, [Buffer.from([p.slotKind ?? 0]), u16le(p.tickSpacing ?? 64), u128le(p.initialSqrtPriceX64 ?? (1n << 64n))], keys); },
  collectFees(p = {}) { const base = p.baseMint; return ix('collectFees', 5, [Buffer.from([p.kind ?? 0])], [mk(p.payer, true), mk(configPda()[0]), mk(routePda(base)[0], false, true), mk(p.creatorAuthority || creatorAuthPda(base)[0]), mk(p.quoteMint || CENTRAL), mk(p.quoteFeeVault, false, true), mk(p.quoteTokenProgram || TOKEN22), mk(p.orcaProgram || ORCA), ...(p.remaining || [])]); },
  crankFees(p = {}) { const q = p.quoteMint || CENTRAL; const keys = [mk(p.cranker, true, true), mk(configPda()[0], false, true), mk(routePda(p.baseMint)[0], false, true), mk(p.graphVault || graphVaultPda(q)[0], false, true), mk(q), mk(p.quoteTokenProgram || TOKEN22), mk(p.quoteFeeVault, false, true), mk(p.creatorBackAta, false, true), mk(p.crankerQuoteAta, false, true), mk(p.graphVaultAta, false, true), mk(p.treasuryAta, false, true), mk(p.baseMint, false, true), mk(p.baseTokenProgram || TOKEN), mk(p.baseBuybackVault, false, true), mk(p.orcaProgram || ORCA), ...(p.remaining || [])]; return ix('crankFees', 6, [u64le(p.minTokensOut ?? 0)], keys); },
  commitRandomness(p = {}) { return ix('commitRandomness', 7, [u64le(p.requestId ?? 0), Buffer.from(p.seedHash || new Uint8Array(32)), Buffer.from([p.mode ?? 0]), (p.vrfAccount ? pk(p.vrfAccount) : DEFAULTS).toBuffer()], [mk(p.requester, true, true), mk(p.requestKey), mk(randomnessPda(p.requestKey)[0], false, true), mk(SYSTEM_PROGRAM_ID)]); },
  revealRandomness(p = {}) { return ix('revealRandomness', 8, [u64le(p.requestId ?? 0), Buffer.from(p.seed)], [mk(p.payer || p.requester, true), mk(p.requestKey), mk(randomnessPda(p.requestKey)[0], false, true)]); },
  fulfillVrf(p = {}) { return ix('fulfillVrf', 9, [u64le(p.requestId ?? 0)], [mk(p.payer, true), mk(configPda()[0]), mk(p.requestKey), mk(randomnessPda(p.requestKey)[0], false, true), mk(p.switchboardRandomness)]); },
  crankGraphExtend(p = {}) { const q = p.quoteMint || CENTRAL; return ix('crankGraphExtend', 10, [u64le(p.requestId ?? 0), u128le(p.initialSqrtPriceX64 ?? (1n << 64n)), u16le(p.minSeedBps ?? 500), u16le(p.maxSeedBps ?? 1000)], [mk(p.cranker, true, true), mk(configPda()[0], false, true), mk(graphVaultPda(q)[0], false, true), mk(p.requestKey), mk(randomnessPda(p.requestKey)[0], false, true), mk(q), mk(p.quoteTokenProgram || TOKEN22), mk(p.graphVaultAta, false, true), mk(p.crankerQuoteAta, false, true), mk(p.baseMint), mk(p.orcaPool, false, true), mk(p.orcaProgram || ORCA), mk(p.orcaConfig || KINGMAKER), mk(p.edge || edgePda(p.baseMint, q)[0], false, true), mk(SYSTEM_PROGRAM_ID), ...(p.remaining || [])]); },
  crankLpAdd(p = {}) { const q = p.quoteMint || CENTRAL; return ix('crankLpAdd', 11, [u64le(p.requestId ?? 0), u128le(p.liquidity), u64le(p.quoteAmount), u64le(p.tokenMaxA), u64le(p.tokenMaxB)], [mk(p.cranker, true, true), mk(configPda()[0], false, true), mk(p.orcaProgram || ORCA), mk(p.requestKey), mk(randomnessPda(p.requestKey)[0], false, true), mk(graphVaultPda(q)[0], false, true), mk(q), mk(p.quoteTokenProgram || TOKEN22), mk(p.graphVaultAta, false, true), mk(p.crankerQuoteAta, false, true), mk(p.edge, false, true), ...(p.remaining || [])]); },
  crankArb(p = {}) { const q = p.quoteMint || CENTRAL; return ix('crankArb', 12, [u64le(p.amountIn), u64le(p.minProfit ?? 0), Buffer.from([p.leg1AToB ?? 0, p.leg2AToB ?? 1])], [mk(p.cranker, true, true), mk(configPda()[0]), mk(p.orcaProgram || ORCA), mk(routePda(p.baseMint)[0], false, true), mk(q), mk(p.quoteTokenProgram || TOKEN22), mk(p.crankerQuoteAta, false, true), mk(p.crankerMidAta, false, true), mk(p.graphVault || graphVaultPda(q)[0], false, true), mk(p.graphVaultAta, false, true), ...(p.remaining || [])]); },
  setConfig(p = {}) { return ix('setConfig', 13, [(p.treasury ? pk(p.treasury) : DEFAULTS).toBuffer(), (p.vrfAuthority ? pk(p.vrfAuthority) : DEFAULTS).toBuffer(), u16le(p.graphCrankTipBps ?? 500), u16le(p.arbFeeBps ?? 500), u16le(p.maxSlippageBps ?? 500), Buffer.from([p.paused ?? 0])], [mk(p.authority, true), mk(configPda()[0], false, true)]); },
  setRoutePaused(p = {}) { return ix('setRoutePaused', 14, [Buffer.from([p.paused ?? 0])], [mk(p.creator, true), mk(configPda()[0]), mk(routePda(p.baseMint)[0], false, true)]); },
  lockLpPosition(p = {}) { return ix('lockLpPosition', 16, [Buffer.from([p.kind ?? 1])], [mk(p.payer, true, true), mk(configPda()[0]), mk(routePda(p.baseMint)[0]), mk(p.positionAuthority), mk(p.position, false, true), mk(p.positionMint), mk(p.positionTokenAccount, false, true), mk(p.lockConfig, false, true), mk(p.whirlpool), mk(p.orcaProgram || ORCA), mk(p.token2022Program || TOKEN22), mk(SYSTEM_PROGRAM_ID)]); },
  crankLpAddSplit(p = {}) { const q = p.quoteMint || CENTRAL; return ix('crankLpAddSplit', 17, [u64le(p.requestId ?? 0), u128le(p.liquidityGraph), u128le(p.liquidityCreator), u128le(p.liquidityDev), u64le(p.quoteAmount), u64le(p.tokenMaxA), u64le(p.tokenMaxB)], [mk(p.cranker, true, true), mk(configPda()[0], false, true), mk(p.orcaProgram || ORCA), mk(routePda(p.baseMint)[0], false, true), mk(p.requestKey), mk(randomnessPda(p.requestKey)[0], false, true), mk(p.graphVault || graphVaultPda(q)[0], false, true), mk(q), mk(p.quoteTokenProgram || TOKEN22), mk(p.graphVaultAta, false, true), mk(p.crankerQuoteAta, false, true), mk(p.edge, false, true), ...(p.remaining || [])]); },
  collectLpFees(p = {}) { return ix('collectLpFees', 18, [Buffer.from([p.kind ?? 0])], [mk(p.payer, true), mk(configPda()[0]), mk(routePda(p.baseMint)[0]), mk(p.edge), mk(p.orcaProgram || ORCA), ...(p.remaining || [])]); },
  launchPumpV2(p = {}) { return ix('launchPumpV2', 19, [borshString(p.name), borshString(p.symbol), borshString(p.uri), pk(p.quoteMint).toBuffer(), pk(p.quoteTokenProgram || (pk(p.quoteMint).equals(WSOL) ? TOKEN : TOKEN22)).toBuffer(), Buffer.from([p.isMayhemMode ? 1 : 0, p.isCashbackEnabled ? 1 : 0]), u64le(p.creatorFeeBps ?? 0), Buffer.from([p.isHolderReward ? 1 : 0])], [mk(p.creator, true, true), mk(configPda()[0], false, true), mk(p.mint, true, true), mk(routePda(p.mint)[0], false, true), mk(SYSTEM_PROGRAM_ID), ...(p.remaining || [])]); },
};
for (const [name, fn] of Object.entries(builders)) builders[name] = fn;
const ixAliases = { init_config: 'initConfig', launch_route: 'launchRoute', launch_route_quote: 'launchRouteQuote', configure_split: 'configureSplit', set_lp_shares: 'setLpShares', init_graph_vault: 'initGraphVault', bless_orca_pool: 'blessOrcaPool', collect_fees: 'collectFees', crank_fees: 'crankFees', commit_randomness: 'commitRandomness', reveal_randomness: 'revealRandomness', fulfill_vrf: 'fulfillVrf', crank_graph_extend: 'crankGraphExtend', crank_lp_add: 'crankLpAdd', crank_arb: 'crankArb', set_config: 'setConfig', set_route_paused: 'setRoutePaused', lock_lp_position: 'lockLpPosition', crank_lp_add_split: 'crankLpAddSplit', collect_lp_fees: 'collectLpFees', launch_pump_v2: 'launchPumpV2' };

// Account decoders
const READERS = {
  ComposerConfig: [[ 'authority','pubkey'],['central_token_mint','pubkey'],['secondary_quote_mint','pubkey'],['orca_program','pubkey'],['orca_kingmaker_config','pubkey'],['orca_cold_config','pubkey'],['pump_program','pubkey'],['pump_amm_program','pubkey'],['vrf_program','pubkey'],['vrf_authority','pubkey'],['treasury','pubkey'],['min_crank_amount','u64'],['total_fees_routed','u64'],['total_buyback','u64'],['total_back_to_creator','u64'],['total_graph_alloc','u64'],['total_bounty','u64'],['total_treasury','u64'],['total_burned','u64'],['total_graph_edges','u64'],['total_lp_adds','u64'],['total_randomness_consumed','u64'],['default_buyback_bps','u16'],['default_back_bps','u16'],['default_graph_extend_bps','u16'],['default_lp_add_bps','u16'],['default_bounty_bps','u16'],['default_treasury_bps','u16'],['graph_crank_tip_bps','u16'],['arb_fee_bps','u16'],['max_slippage_bps','u16'],['paused','u8'],['bump','u8'],['_pad','bytes:4'] ],
  Route: [[ 'base_mint','pubkey'],['quote_mint','pubkey'],['secondary_quote_mint','pubkey'],['creator','pubkey'],['creator_authority','pubkey'],['back_to','pubkey'],['orca_pool_primary','pubkey'],['orca_pool_secondary','pubkey'],['launch_slot','u64'],['last_crank_slot','u64'],['last_collect_slot','u64'],['total_fees','u64'],['total_buyback','u64'],['total_back','u64'],['total_graph','u64'],['total_bounty','u64'],['total_treasury','u64'],['total_burned','u64'],['buybacks','u64'],['graph_edges','u64'],['lp_adds','u64'],['buyback_bps','u16'],['back_to_creator_bps','u16'],['graph_extend_bps','u16'],['lp_add_bps','u16'],['bounty_bps','u16'],['treasury_bps','u16'],['creator_lp_share_bps','u16'],['dev_lp_share_bps','u16'],['venue','u8'],['base_decimals','u8'],['quote_decimals','u8'],['secondary_quote_decimals','u8'],['creator_authority_bump','u8'],['bump','u8'],['blessed_primary','u8'],['blessed_secondary','u8'],['paused','u8'],['_pad','bytes:7'] ],
  GraphVault: [[ 'quote_mint','pubkey'],['authority','pubkey'],['total_deposited','u64'],['total_spent_extend','u64'],['total_spent_lp','u64'],['total_crank_tips','u64'],['edges_created','u64'],['lp_adds','u64'],['authority_bump','u8'],['bump','u8'],['_pad','bytes:6'] ],
  GraphEdge: [[ 'base_mint','pubkey'],['quote_mint','pubkey'],['orca_pool','pubkey'],['created_by','pubkey'],['initial_sqrt_price_x64','bytes:16'],['created_slot','u64'],['seed_amount','u64'],['lp_adds','u64'],['total_lp_added','u64'],['tick_spacing','u16'],['seed_bps','u16'],['bump','u8'],['_pad','bytes:3'] ],
  RandomnessState: [[ 'requester','pubkey'],['vrf_account','pubkey'],['seed_hash','bytes:32'],['seed','bytes:32'],['vrf_result','bytes:32'],['request_id','u64'],['created_slot','u64'],['revealed_slot','u64'],['fulfilled_slot','u64'],['mode','u8'],['state','u8'],['used_count','u8'],['bump','u8'],['_pad','bytes:4'] ],
};
function decodeAccount(type, data) {
  const schema = READERS[type]; if (!schema) throw new Error('unknown account type ' + type);
  const b = Buffer.from(data); let off = 8; const o = {};
  for (const [name, t] of schema) {
    if (t === 'pubkey') { o[name] = new PublicKey(b.subarray(off, off + 32)); off += 32; }
    else if (t === 'u8') { o[name] = b[off]; off += 1; }
    else if (t === 'u16') { o[name] = b.readUInt16LE(off); off += 2; }
    else if (t === 'u64') { o[name] = b.readBigUInt64LE(off); off += 8; }
    else if (t === 'u128') { o[name] = b.readBigUInt64LE(off) | (b.readBigUInt64LE(off + 8) << 64n); off += 16; }
    else if (t.startsWith('bytes:')) { const n = Number(t.split(':')[1]); o[name] = Buffer.from(b.subarray(off, off + n)); off += n; }
  }
  return o;
}
function encodeInstruction(name, args = [], accounts = []) { return new TransactionInstruction({ programId: PROGRAM_ID, keys: accounts, data: Buffer.concat([Buffer.from([(IDL.instructions.find((i) => i.name === name || i.name === ixAliases[name]) || { discriminator: [0] }).discriminator[0]]), ...args]) }); }
function buildInstruction(name, params = {}) { const key = ixAliases[name] || name; if (!builders[key]) throw new Error('unknown instruction ' + name); return builders[key](params); }
class LaunchComposerClient {
  constructor(connection, programId = PROGRAM_ID) { this.connection = connection; this.programId = programId; }
  instruction(name, params) { return buildInstruction(name, params); }
  decodeAccount(type, data) { return decodeAccount(type, data); }
  async fetchAccount(type, address) { const info = await this.connection.getAccountInfo(pk(address)); if (!info) return null; return decodeAccount(type, info.data); }
}
module.exports = { PROGRAM_ID, IDL, CONSTANTS, CENTRAL, TOROSOL, KINGMAKER, COLD, DEV_WALLET, ORCA, PUMP, PUMP_AMM, SWITCHBOARD, TOKEN, TOKEN22, ATA, WSOL, USDC, QUOTE_POLICY, VRF_QUOTE_UNIVERSE, selectOrcaQuote, selectQuote, pumpQuotePlan, configPda, routePda, creatorAuthPda, devAuthPda, graphVaultPda, edgePda, randomnessPda, buildInstruction, encodeInstruction, decodeAccount, READERS, LaunchComposerClient, builders, ixAliases };
