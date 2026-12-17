// Shared helpers for the launch_composer surfpool UAT + adversarial UAT suite.
const fs = require('fs');
const {
  Connection, Keypair, PublicKey, Transaction, TransactionInstruction, SystemProgram,
  ComputeBudgetProgram, sendAndConfirmTransaction,
} = require('@solana/web3.js');
const {
  TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction,
  createInitializeMint2Instruction, createMintToInstruction, MINT_SIZE,
  createBurnInstruction, createTransferInstruction,
} = require('@solana/spl-token');
const crypto = require('crypto');

const RPC = process.env.UAT_RPC || 'http://127.0.0.1:8899';
const conn = new Connection(RPC, 'confirmed');
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(process.env.UAT_PAYER || `${process.env.HOME}/.config/solana/id.json`))));

const PROGRAM_ID = new PublicKey('GW9GbUmt39QZ7spBxMWAESjGcbZmJZccvTQ93gCBpD68');
const SYSTEM_PROGRAM_ID = SystemProgram.programId;
const RENT_SYSVAR = new PublicKey('SysvarRent111111111111111111111111111111111');
const MEMO_PROGRAM_ID = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
const COMPUTE_BUDGET_ID = ComputeBudgetProgram.programId;

const CENTRAL = new PublicKey('CafNJDCEJ1cBZzAt6gboYezTmW6RLE4bJr6NrVWopump');
const TOROSOL = new PublicKey('Gmd2K22WVRjhMH7eFfAWNa2y782zKSgHcgd8Gd457Mzt');
const ORCA = new PublicKey('whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc');
const KINGMAKER = new PublicKey('7f194XfjynGkn3ayWmfzBqBssBFyUep31We6GtXfFVC');
const COLD = new PublicKey('2JFwRaPCGHEaMKBqHWzAx4bZS8ZRQ9GohUzG3fKYB52Z');
const PUMP = new PublicKey('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');
const PUMP_AMM = new PublicKey('pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA');
const SWITCHBOARD = new PublicKey('SBondMDrcV3K4kxZR1HNVT7osZxAHVHgYXL5Ze1oMUv');

const TOKEN = TOKEN_PROGRAM_ID;
const TOKEN22 = TOKEN_2022_PROGRAM_ID;
const ATA_PROG = ASSOCIATED_TOKEN_PROGRAM_ID;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function u16le(n) { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; }
function u32le(n) { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; }
function i32le(n) { const b = Buffer.alloc(4); b.writeInt32LE(n); return b; }
function u64le(n) { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; }
function u128le(n) { const v = BigInt(n); const b = Buffer.alloc(16); b.writeBigUInt64LE(v & ((1n << 64n) - 1n), 0); b.writeBigUInt64LE(v >> 64n, 8); return b; }
function pk(p) { return p.toBuffer(); }
function hash32(seed) { return crypto.createHash('sha256').update(Buffer.from(seed)).digest(); }
function defaultPk() { return new PublicKey(new Uint8Array(32)); }

function pda(seeds, programId = PROGRAM_ID) {
  return PublicKey.findProgramAddressSync(seeds, programId);
}
function configPda() { return pda([Buffer.from('composer-config')]); }
function routePda(baseMint) { return pda([Buffer.from('route'), baseMint.toBuffer()]); }
function creatorAuthPda(baseMint) { return pda([Buffer.from('creator'), baseMint.toBuffer()]); }
function graphVaultPda(quoteMint) { return pda([Buffer.from('graph-vault'), quoteMint.toBuffer()]); }
function edgePda(baseMint, quoteMint) { return pda([Buffer.from('edge'), baseMint.toBuffer(), quoteMint.toBuffer()]); }
function randomnessPda(requestKey) { return pda([Buffer.from('randomness'), requestKey.toBuffer()]); }

async function rpcCall(method, params = [], timeoutMs = 45000) {
  let last;
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      const r = await fetch(RPC, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const j = await r.json();
      if (j.error) {
        const msg = JSON.stringify(j.error);
        if (j.error.code === 429 || j.error.code === -32005 || msg.includes('Too many requests')) {
          last = new Error(`${method}: ${msg}`);
          await sleep(350 * (attempt + 1));
          continue;
        }
        throw new Error(`${method}: ${msg}`);
      }
      return j.result;
    } catch (e) {
      last = e;
      if (!String(e.message || e).includes('429') && !String(e.message || e).includes('Too many requests')) throw e;
      await sleep(350 * (attempt + 1));
    }
  }
  throw last;
}

async function getAccount(pubkey) {
  const res = await rpcCall('getAccountInfo', [pubkey.toBase58(), { encoding: 'base64', commitment: 'confirmed' }]);
  const v = res.value;
  if (!v) return null;
  return {
    lamports: v.lamports,
    owner: new PublicKey(v.owner),
    executable: v.executable,
    data: Buffer.from(v.data[0], 'base64'),
  };
}
async function getMultipleAccounts(pubkeys) {
  const out = [];
  for (let i = 0; i < pubkeys.length; i += 100) {
    const chunk = pubkeys.slice(i, i + 100).map((p) => p.toBase58());
    const res = await rpcCall('getMultipleAccounts', [chunk, { encoding: 'base64', commitment: 'confirmed' }]);
    for (const v of res.value) {
      out.push(v ? { lamports: v.lamports, owner: new PublicKey(v.owner), executable: v.executable, data: Buffer.from(v.data[0], 'base64') } : null);
    }
  }
  return out;
}

async function setAccount(pubkey, update) {
  return rpcCall('surfnet_setAccount', [pubkey.toBase58(), update]);
}
async function setTokenAmount(owner, mint, amount, tokenProgram) {
  return rpcCall('surfnet_setTokenAccount', [
    owner.toBase58(), mint.toBase58(), { amount: Number(amount) }, tokenProgram.toBase58(),
  ]);
}
async function pauseClock() { return rpcCall('surfnet_pauseClock', []); }
async function resumeClock() { return rpcCall('surfnet_resumeClock', []); }
async function timeTravel(params = []) { return rpcCall('surfnet_timeTravel', params); }

function mk(pubkey, isSigner = false, isWritable = false) {
  return { pubkey, isSigner, isWritable };
}
function ix(data, keys) {
  return new TransactionInstruction({ programId: PROGRAM_ID, keys, data: Buffer.concat(data.map((d) => (Buffer.isBuffer(d) ? d : Buffer.from(d)))) });
}
function rawIx(programId, data, keys) {
  return new TransactionInstruction({ programId, keys, data });
}

function buildTx(ixs, signers = []) {
  const tx = new Transaction();
  tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }));
  tx.add(...ixs);
  tx.feePayer = payer.publicKey;
  const uniq = [];
  for (const k of [payer, ...signers]) {
    if (!uniq.some((u) => u.publicKey.equals(k.publicKey))) uniq.push(k);
  }
  return { tx, signers: uniq };
}

async function simulateIxs(ixs, signers = [], label = 'sim') {
  const { tx, signers: all } = buildTx(ixs, signers);
  tx.recentBlockhash = (await rpcCall('getLatestBlockhash', [{ commitment: 'confirmed' }])).value.blockhash;
  tx.sign(...all);
  let res;
  try {
    res = await conn.simulateTransaction(tx);
  } catch (e) {
    return { err: String(e), logs: e.logs || [], raw: e, label };
  }
  const v = res.value;
  return { err: v.err, logs: v.logs || [], units: v.unitsConsumed, label };
}

function extractCustomCode(err, logs) {
  const text = JSON.stringify(err || '') + '\n' + (logs || []).join('\n');
  let m = text.match(/Custom\((\d+)\)/);
  if (m) return Number(m[1]);
  m = text.match(/custom program error: 0x([0-9a-fA-F]+)/);
  if (m) return parseInt(m[1], 16);
  return null;
}
function extractErrorName(err, logs) {
  const text = (logs || []).join('\n');
  const m = text.match(/Error Code: (\w+)/);
  if (m) return m[1];
  const m2 = text.match(/Error Message: ([^\n"]+)/);
  if (m2) return m2[1];
  return null;
}

async function sendIxs(ixs, signers = [], label = 'tx') {
  const { tx, signers: all } = buildTx(ixs, signers);
  tx.recentBlockhash = (await rpcCall('getLatestBlockhash', [{ commitment: 'confirmed' }])).value.blockhash;
  tx.sign(...all);
  const raw = tx.serialize();
  let sig;
  try {
    sig = await conn.sendRawTransaction(raw, { skipPreflight: false, maxRetries: 3 });
  } catch (e) {
    let logs = e.logs || [];
    if (!logs.length) {
      // best-effort simulate for logs
      const s = await simulateIxs(ixs, signers, label);
      logs = s.logs;
    }
    const err = new Error(`${label} send failed: ${e.message}\nlogs: ${logs.slice(-25).join('\n')}`);
    err.logs = logs;
    throw err;
  }
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    const r = await rpcCall('getSignatureStatuses', [[sig], { searchTransactionHistory: true }]);
    const st = r.value && r.value[0];
    if (st) {
      if (st.err) {
        let logs = [];
        try {
          const t = await rpcCall('getTransaction', [sig, { maxSupportedTransactionVersion: 0, encoding: 'json' }]);
          logs = (t && t.meta && t.meta.logMessages) || [];
        } catch (_) {}
        const err = new Error(`${label} failed on-chain: ${JSON.stringify(st.err)}\nlogs: ${logs.slice(-25).join('\n')}`);
        err.logs = logs;
        err.sig = sig;
        throw err;
      }
      if (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized') return sig;
    }
    await sleep(100);
  }
  throw new Error(`${label} confirmation timeout sig=${sig}`);
}

async function ensureAta(mint, owner, tokenProgram) {
  const ata = getAssociatedTokenAddressSync(mint, owner, true, tokenProgram);
  const info = await getAccount(ata);
  if (!info) {
    await sendIxs([createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, ata, owner, mint, tokenProgram, ATA_PROG)], [], 'createAta');
  }
  return ata;
}

async function newKeypair() {
  return Keypair.generate();
}
async function fundKeypair(kp, lamports = 500_000_000) {
  const info = await getAccount(kp.publicKey);
  if (!info) {
    await sendIxs([SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: kp.publicKey, lamports })], [], 'fund');
  }
}

async function createTestMint(decimals = 6, opts = {}) {
  // SPL Token test mint with payer as mint authority. Optionally grind mint < CENTRAL.
  let mintKp;
  for (;;) {
    mintKp = Keypair.generate();
    if (!opts.lessThan || Buffer.compare(mintKp.publicKey.toBuffer(), opts.lessThan.toBuffer()) < 0) break;
  }
  const lamports = await conn.getMinimumBalanceForRentExemption(MINT_SIZE);
  const ixs = [
    SystemProgram.createAccount({
      fromPubkey: payer.publicKey,
      newAccountPubkey: mintKp.publicKey,
      space: MINT_SIZE,
      lamports,
      programId: TOKEN,
    }),
    createInitializeMint2Instruction(mintKp.publicKey, decimals, payer.publicKey, null, TOKEN),
  ];
  await sendIxs(ixs, [mintKp], 'createMint');
  return mintKp;
}

async function mintToAta(mint, destAta, amount, authority = payer) {
  await sendIxs([createMintToInstruction(mint, destAta, authority.publicKey, BigInt(amount), [], TOKEN)], [authority], 'mintTo');
}

function tokenBalance(acc) {
  if (!acc || acc.data.length < 72) return 0n;
  return acc.data.readBigUInt64LE(64);
}

// ---- account schema readers -------------------------------------------------
function makeReader(schema) {
  const fields = [];
  let off = 8;
  for (const [name, type] of schema) {
    let size;
    if (type === 'pubkey') size = 32;
    else if (type === 'u8') size = 1;
    else if (type === 'u16') size = 2;
    else if (type === 'u32' || type === 'i32') size = 4;
    else if (type === 'u64') size = 8;
    else if (type === 'u128') size = 16;
    else if (type.startsWith('bytes:')) size = Number(type.split(':')[1]);
    else throw new Error('bad schema type ' + type);
    fields.push({ name, type, off, size });
    off += size;
  }
  return {
    size: off,
    read(buf) {
      const o = {};
      for (const f of fields) {
        const b = buf.subarray(f.off, f.off + f.size);
        if (f.type === 'pubkey') o[f.name] = new PublicKey(b);
        else if (f.type === 'u8') o[f.name] = b[0];
        else if (f.type === 'u16') o[f.name] = b.readUInt16LE(0);
        else if (f.type === 'u32') o[f.name] = b.readUInt32LE(0);
        else if (f.type === 'i32') o[f.name] = b.readInt32LE(0);
        else if (f.type === 'u64') o[f.name] = b.readBigUInt64LE(0);
        else if (f.type === 'u128') o[f.name] = b.readBigUInt64LE(0) | (b.readBigUInt64LE(8) << 64n);
        else o[f.name] = Buffer.from(b);
      }
      return o;
    },
  };
}

const ConfigSchema = makeReader([
  ['authority', 'pubkey'], ['central_token_mint', 'pubkey'], ['secondary_quote_mint', 'pubkey'],
  ['orca_program', 'pubkey'], ['orca_kingmaker_config', 'pubkey'], ['orca_cold_config', 'pubkey'],
  ['pump_program', 'pubkey'], ['pump_amm_program', 'pubkey'], ['vrf_program', 'pubkey'],
  ['vrf_authority', 'pubkey'], ['treasury', 'pubkey'],
  ['min_crank_amount', 'u64'], ['total_fees_routed', 'u64'], ['total_buyback', 'u64'],
  ['total_back_to_creator', 'u64'], ['total_graph_alloc', 'u64'], ['total_bounty', 'u64'],
  ['total_treasury', 'u64'], ['total_burned', 'u64'], ['total_graph_edges', 'u64'],
  ['total_lp_adds', 'u64'], ['total_randomness_consumed', 'u64'],
  ['default_buyback_bps', 'u16'], ['default_back_bps', 'u16'], ['default_graph_extend_bps', 'u16'],
  ['default_lp_add_bps', 'u16'], ['default_bounty_bps', 'u16'], ['default_treasury_bps', 'u16'],
  ['graph_crank_tip_bps', 'u16'], ['arb_fee_bps', 'u16'], ['max_slippage_bps', 'u16'],
  ['paused', 'u8'], ['bump', 'u8'], ['_pad', 'bytes:4'],
]);

const RouteSchema = makeReader([
  ['base_mint', 'pubkey'], ['quote_mint', 'pubkey'], ['secondary_quote_mint', 'pubkey'],
  ['creator', 'pubkey'], ['creator_authority', 'pubkey'], ['back_to', 'pubkey'],
  ['orca_pool_primary', 'pubkey'], ['orca_pool_secondary', 'pubkey'],
  ['launch_slot', 'u64'], ['last_crank_slot', 'u64'], ['last_collect_slot', 'u64'],
  ['total_fees', 'u64'], ['total_buyback', 'u64'], ['total_back', 'u64'], ['total_graph', 'u64'],
  ['total_bounty', 'u64'], ['total_treasury', 'u64'], ['total_burned', 'u64'],
  ['buybacks', 'u64'], ['graph_edges', 'u64'], ['lp_adds', 'u64'],
  ['buyback_bps', 'u16'], ['back_to_creator_bps', 'u16'], ['graph_extend_bps', 'u16'],
  ['lp_add_bps', 'u16'], ['bounty_bps', 'u16'], ['treasury_bps', 'u16'],
  ['creator_lp_share_bps', 'u16'], ['dev_lp_share_bps', 'u16'],
  ['venue', 'u8'], ['base_decimals', 'u8'], ['quote_decimals', 'u8'], ['secondary_quote_decimals', 'u8'],
  ['creator_authority_bump', 'u8'], ['bump', 'u8'], ['blessed_primary', 'u8'], ['blessed_secondary', 'u8'],
  ['paused', 'u8'], ['_pad', 'bytes:7'],
]);

const GraphVaultSchema = makeReader([
  ['quote_mint', 'pubkey'], ['authority', 'pubkey'],
  ['total_deposited', 'u64'], ['total_spent_extend', 'u64'], ['total_spent_lp', 'u64'],
  ['total_crank_tips', 'u64'], ['edges_created', 'u64'], ['lp_adds', 'u64'],
  ['authority_bump', 'u8'], ['bump', 'u8'], ['_pad', 'bytes:6'],
]);

const GraphEdgeSchema = makeReader([
  ['base_mint', 'pubkey'], ['quote_mint', 'pubkey'], ['orca_pool', 'pubkey'], ['created_by', 'pubkey'],
  ['initial_sqrt_price_x64', 'bytes:16'], ['created_slot', 'u64'], ['seed_amount', 'u64'],
  ['lp_adds', 'u64'], ['total_lp_added', 'u64'], ['tick_spacing', 'u16'], ['seed_bps', 'u16'],
  ['bump', 'u8'], ['_pad', 'bytes:3'],
]);

const RandomnessSchema = makeReader([
  ['requester', 'pubkey'], ['vrf_account', 'pubkey'], ['seed_hash', 'bytes:32'], ['seed', 'bytes:32'],
  ['vrf_result', 'bytes:32'], ['request_id', 'u64'], ['created_slot', 'u64'], ['revealed_slot', 'u64'],
  ['fulfilled_slot', 'u64'], ['mode', 'u8'], ['state', 'u8'], ['used_count', 'u8'], ['bump', 'u8'],
  ['_pad', 'bytes:4'],
]);

// ---- instruction builders ---------------------------------------------------
const IX = {
  initConfig: (defaultBountyBps, graphCrankTipBps, maxSlippageBps) =>
    ix([Buffer.from([0]), u16le(defaultBountyBps), u16le(graphCrankTipBps), u16le(maxSlippageBps)], [
      mk(payer.publicKey, true, true), mk(configPda()[0], false, true), mk(SYSTEM_PROGRAM_ID),
    ]),
  launchRoute: ({ creator = payer, baseMint, venue = 2, baseDecimals = 6, quoteDecimals = 6, secondaryQuoteDecimals = 9, buyback = 8000, back = 1000, graphExtend = 300, lpAdd = 200, bounty = 300, treasury = 200, backTo = defaultPk() }) => {
    const route = routePda(baseMint)[0];
    return ix([
      Buffer.from([1]), Buffer.from([venue, baseDecimals, quoteDecimals, secondaryQuoteDecimals]),
      u16le(buyback), u16le(back), u16le(graphExtend), u16le(lpAdd), u16le(bounty), u16le(treasury),
      backTo.toBuffer(),
    ], [
      mk(creator.publicKey, true, true), mk(configPda()[0], false, true), mk(baseMint), mk(route, false, true), mk(SYSTEM_PROGRAM_ID),
    ]);
  },
  launchRouteQuote: ({ creator = payer, baseMint, venue = 2, baseDecimals = 6, quoteMint, quoteDecimals = 9, secondaryQuoteDecimals = 9, buyback = 5000, back = 2000, graphExtend = 1000, lpAdd = 500, bounty = 500, treasury = 1000, backTo = defaultPk() }) =>
    ix([
      Buffer.from([20]), Buffer.from([venue, baseDecimals]), quoteMint.toBuffer(), Buffer.from([quoteDecimals, secondaryQuoteDecimals]),
      u16le(buyback), u16le(back), u16le(graphExtend), u16le(lpAdd), u16le(bounty), u16le(treasury), backTo.toBuffer(),
    ], [
      mk(creator.publicKey, true, true), mk(configPda()[0], false, true), mk(baseMint), mk(routePda(baseMint)[0], false, true), mk(SYSTEM_PROGRAM_ID),
    ]),
  configureSplit: ({ creator = payer, baseMint, buyback = 8000, back = 1000, graphExtend = 300, lpAdd = 200, bounty = 300, treasury = 200, backTo = defaultPk() }) =>
    ix([
      Buffer.from([2]), u16le(buyback), u16le(back), u16le(graphExtend), u16le(lpAdd), u16le(bounty), u16le(treasury), backTo.toBuffer(),
    ], [
      mk(creator.publicKey, true), mk(configPda()[0]), mk(routePda(baseMint)[0], false, true),
    ]),
  initGraphVault: (quoteMint) =>
    ix([Buffer.from([3])], [
      mk(payer.publicKey, true, true), mk(configPda()[0]), mk(quoteMint), mk(graphVaultPda(quoteMint)[0], false, true), mk(SYSTEM_PROGRAM_ID),
    ]),
  blessOrcaPool: ({ payer: funder = payer, baseMint, quoteMint, slotKind, tickSpacing, sqrtPrice, orcaConfig = KINGMAKER, orcaPool, vaultA = null, vaultB = null, feeTier, badgeA, badgeB, mintA, mintB, tokenProgramA, tokenProgramB }) => {
    const pool = orcaPool || pda([Buffer.from('whirlpool'), orcaConfig.toBuffer(), mintA.toBuffer(), mintB.toBuffer(), u16le(tickSpacing)], ORCA)[0];
    const va = vaultA || Keypair.generate();
    const vb = vaultB || Keypair.generate();
    const vaPub = va.publicKey || va;
    const vbPub = vb.publicKey || vb;
    const signers = [va, vb].filter((k) => k && k.secretKey);
    const keys = [
      mk(funder.publicKey, true, true), mk(configPda()[0]), mk(routePda(baseMint)[0], false, true),
      mk(baseMint), mk(quoteMint), mk(ORCA), mk(orcaConfig), mk(pool, false, true),
      // Orca initialize_pool_v2 accounts [0..13]
      mk(orcaConfig), mk(mintA), mk(mintB), mk(badgeA), mk(badgeB), mk(funder.publicKey, true, true),
      mk(pool, false, true), mk(vaPub, true, true), mk(vbPub, true, true), mk(feeTier),
      mk(tokenProgramA), mk(tokenProgramB), mk(SYSTEM_PROGRAM_ID), mk(RENT_SYSVAR),
    ];
    const data = [
      Buffer.from([4, slotKind]), u16le(tickSpacing), u128le(sqrtPrice),
    ];
    return { instruction: ix(data, keys), signers, pool, vaultA: vaPub, vaultB: vbPub };
  },
  collectFees: ({ payer: p = payer, baseMint, kind, remaining = [] }) => {
    const base = baseMint;
    const route = routePda(base)[0];
    const [creatorAuth] = creatorAuthPda(base);
    const vault = getAssociatedTokenAddressSync(CENTRAL, route, true, TOKEN22);
    const keys = [
      mk(p.publicKey, true), mk(configPda()[0]), mk(route, false, true), mk(creatorAuth),
      mk(CENTRAL), mk(vault, false, true), mk(TOKEN22), mk(ORCA),
      ...remaining,
    ];
    return ix([Buffer.from([5, kind])], keys);
  },
  crankFees: ({ cranker, baseMint, quoteMint = CENTRAL, quoteTokenProgram = TOKEN22, baseTokenProgram = TOKEN, feeVault, backAta, crankerAta, graphVaultAta, treasuryAta, baseBuybackVault, graphVault, remaining = [], minTokensOut = 0, orcaProgram = ORCA }) => {
    const route = routePda(baseMint)[0];
    const keys = [
      mk(cranker.publicKey, true, true), mk(configPda()[0], false, true), mk(route, false, true),
      mk(graphVault || graphVaultPda(quoteMint)[0], false, true), mk(quoteMint), mk(quoteTokenProgram),
      mk(feeVault, false, true), mk(backAta, false, true), mk(crankerAta, false, true),
      mk(graphVaultAta, false, true), mk(treasuryAta, false, true), mk(baseMint, false, true),
      mk(baseTokenProgram), mk(baseBuybackVault, false, true), mk(orcaProgram),
      ...remaining,
    ];
    return ix([Buffer.from([6]), u64le(minTokensOut)], keys);
  },
  commitRandomness: ({ requester = payer, requestKey, requestId, seedHash, mode = 0, vrfAccount = defaultPk() }) => {
    const r = randomnessPda(requestKey)[0];
    return ix([Buffer.from([7]), u64le(requestId), Buffer.from(seedHash), Buffer.from([mode]), vrfAccount.toBuffer()], [
      mk(requester.publicKey, true, true), mk(requestKey), mk(r, false, true), mk(SYSTEM_PROGRAM_ID),
    ]);
  },
  revealRandomness: ({ payer: p = payer, requestKey, requestId, seed }) =>
    ix([Buffer.from([8]), u64le(requestId), Buffer.from(seed)], [
      mk(p.publicKey, true), mk(requestKey), mk(randomnessPda(requestKey)[0], false, true),
    ]),
  fulfillVrf: ({ payer: p = payer, requestKey, requestId, switchboardRandomness }) =>
    ix([Buffer.from([9]), u64le(requestId)], [
      mk(p.publicKey, true), mk(configPda()[0]), mk(requestKey), mk(randomnessPda(requestKey)[0], false, true), mk(switchboardRandomness),
    ]),
  crankGraphExtend: ({ cranker, requestKey, randomness, quoteMint = CENTRAL, quoteTokenProgram = TOKEN22, graphVaultAta, crankerQuoteAta, baseMint, orcaPool, orcaConfig = KINGMAKER, orcaProgram = ORCA, remaining = [], edge = null, requestId, sqrtPrice, minSeedBps = 500, maxSeedBps = 1000 }) => {
    const [gv] = graphVaultPda(quoteMint);
    const e = edge || edgePda(baseMint, quoteMint)[0];
    const keys = [
      mk(cranker.publicKey, true, true), mk(configPda()[0], false, true), mk(gv, false, true),
      mk(requestKey), mk(randomness, false, true), mk(quoteMint), mk(quoteTokenProgram),
      mk(graphVaultAta, false, true), mk(crankerQuoteAta, false, true), mk(baseMint),
      mk(orcaPool, false, true), mk(orcaProgram), mk(orcaConfig), mk(e, false, true), mk(SYSTEM_PROGRAM_ID),
      ...remaining,
    ];
    return ix([Buffer.from([10]), u64le(requestId), u128le(sqrtPrice), u16le(minSeedBps), u16le(maxSeedBps)], keys);
  },
  crankLpAdd: ({ cranker, orcaProgram = ORCA, requestKey, randomness, quoteMint = CENTRAL, quoteTokenProgram = TOKEN22, graphVaultAta, crankerQuoteAta, edge, remaining = [], requestId, liquidity, quoteAmount, tokenMaxA, tokenMaxB, graphVault = null }) => {
    const gv = graphVault || graphVaultPda(quoteMint)[0];
    const keys = [
      mk(cranker.publicKey, true, true), mk(configPda()[0], false, true), mk(orcaProgram),
      mk(requestKey), mk(randomness, false, true), mk(gv, false, true), mk(quoteMint), mk(quoteTokenProgram),
      mk(graphVaultAta, false, true), mk(crankerQuoteAta, false, true), mk(edge, false, true),
      ...remaining,
    ];
    return ix([Buffer.from([11]), u64le(requestId), u128le(liquidity), u64le(quoteAmount), u64le(tokenMaxA), u64le(tokenMaxB)], keys);
  },
  crankArb: ({ cranker, baseMint, quoteMint = CENTRAL, quoteTokenProgram = TOKEN22, orcaProgram = ORCA, crankerQuoteAta, crankerMidAta, graphVault, graphVaultAta, remaining = [], amountIn, minProfit = 0, leg1AToB, leg2AToB }) => {
    const keys = [
      mk(cranker.publicKey, true, true), mk(configPda()[0]), mk(orcaProgram), mk(routePda(baseMint)[0], false, true),
      mk(quoteMint), mk(quoteTokenProgram), mk(crankerQuoteAta, false, true), mk(crankerMidAta, false, true),
      mk(graphVault || graphVaultPda(quoteMint)[0], false, true), mk(graphVaultAta, false, true),
      ...remaining,
    ];
    return ix([Buffer.from([12]), u64le(amountIn), u64le(minProfit), Buffer.from([leg1AToB, leg2AToB])], keys);
  },
  setLpShares: ({ creator = payer, baseMint, creatorLpShareBps, devLpShareBps }) =>
    ix([Buffer.from([15]), u16le(creatorLpShareBps), u16le(devLpShareBps)], [
      mk(creator.publicKey, true), mk(configPda()[0]), mk(routePda(baseMint)[0], false, true),
    ]),
  lockLpPosition: ({ payer: p = payer, baseMint, kind, positionAuthority, position, positionMint, positionTokenAccount, lockConfig, whirlpool, orcaProgram = ORCA, token2022Program = TOKEN22 }) =>
    ix([Buffer.from([16, kind])], [
      mk(p.publicKey, true, true), mk(configPda()[0]), mk(routePda(baseMint)[0]),
      mk(positionAuthority), mk(position, false, true), mk(positionMint), mk(positionTokenAccount, false, true),
      mk(lockConfig, false, true), mk(whirlpool), mk(orcaProgram), mk(token2022Program), mk(SYSTEM_PROGRAM_ID),
    ]),
  crankLpAddSplit: ({ cranker, orcaProgram = ORCA, baseMint, requestKey, randomness, quoteMint = CENTRAL, quoteTokenProgram = TOKEN22, graphVaultAta, crankerQuoteAta, edge, remaining = [], requestId, liquidityGraph, liquidityCreator, liquidityDev, quoteAmount, tokenMaxA, tokenMaxB, graphVault = null }) => {
    const route = routePda(baseMint)[0];
    const gv = graphVault || graphVaultPda(quoteMint)[0];
    const keys = [
      mk(cranker.publicKey, true, true), mk(configPda()[0], false, true), mk(orcaProgram),
      mk(route, false, true), mk(requestKey), mk(randomness, false, true), mk(gv, false, true),
      mk(quoteMint), mk(quoteTokenProgram), mk(graphVaultAta, false, true), mk(crankerQuoteAta, false, true),
      mk(edge, false, true), ...remaining,
    ];
    return ix([
      Buffer.from([17]), u64le(requestId), u128le(liquidityGraph), u128le(liquidityCreator), u128le(liquidityDev),
      u64le(quoteAmount), u64le(tokenMaxA), u64le(tokenMaxB),
    ], keys);
  },
  collectLpFees: ({ payer: p = payer, baseMint, kind, edge, remaining = [], orcaProgram = ORCA }) =>
    ix([Buffer.from([18, kind])], [
      mk(p.publicKey, true), mk(configPda()[0]), mk(routePda(baseMint)[0]), mk(edge), mk(orcaProgram), ...remaining,
    ]),
  setConfig: ({ authority = payer, treasury = defaultPk(), vrfAuthority = defaultPk(), graphCrankTipBps = 500, arbFeeBps = 500, maxSlippageBps = 500, paused = 0 }) =>
    ix([Buffer.from([13]), treasury.toBuffer(), vrfAuthority.toBuffer(), u16le(graphCrankTipBps), u16le(arbFeeBps), u16le(maxSlippageBps), Buffer.from([paused])], [
      mk(authority.publicKey, true), mk(configPda()[0], false, true),
    ]),
  setRoutePaused: ({ creator = payer, baseMint, paused }) =>
    ix([Buffer.from([14]), Buffer.from([paused])], [
      mk(creator.publicKey, true), mk(configPda()[0]), mk(routePda(baseMint)[0], false, true),
    ]),
};

module.exports = {
  RPC, conn, payer, PROGRAM_ID, SYSTEM_PROGRAM_ID, RENT_SYSVAR, MEMO_PROGRAM_ID, COMPUTE_BUDGET_ID,
  CENTRAL, TOROSOL, ORCA, KINGMAKER, COLD, PUMP, PUMP_AMM, SWITCHBOARD, TOKEN, TOKEN22, ATA_PROG,
  sleep, u16le, u32le, i32le, u64le, u128le, pk, hash32, defaultPk,
  pda, configPda, routePda, creatorAuthPda, graphVaultPda, edgePda, randomnessPda,
  rpcCall, getAccount, getMultipleAccounts, setAccount, setTokenAmount, pauseClock, resumeClock, timeTravel,
  mk, ix, rawIx, buildTx, simulateIxs, sendIxs, extractCustomCode, extractErrorName,
  ensureAta, newKeypair, fundKeypair, createTestMint, mintToAta, tokenBalance,
  ConfigSchema, RouteSchema, GraphVaultSchema, GraphEdgeSchema, RandomnessSchema, IX,
};
