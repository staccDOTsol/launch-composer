#!/usr/bin/env node
/** Mainnet proof for new launch_composer instructions 21 (crank_orca_fee_policy) and
 *  22 (crank_orca_collect_protocol_fees) after Orca config authority handoff to program PDA. */
const fs = require('fs');
const { createRequire } = require('module');
const req = createRequire('/Users/stacc/.gemini/antigravity/scratch/kash-longtail-stack/ops/pump-sdk-deps/package.json');
const { Keypair, Connection, PublicKey, Transaction, TransactionInstruction, ComputeBudgetProgram } = req('@solana/web3.js');
const { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID } = req('@solana/spl-token');
const conn = new Connection(process.env.MAINNET_RPC || 'https://api.mainnet-beta.solana.com', 'confirmed');
const PROGRAM = new PublicKey('GW9GbUmt39QZ7spBxMWAESjGcbZmJZccvTQ93gCBpD68');
const ORCA = new PublicKey('whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc');
const KINGMAKER = new PublicKey('7f194XfjynGkn3ayWmfzBqBssBFyUep31We6GtXfFVC');
const POOL = new PublicKey('J76dJQ19ybdXNpUJjavyR8PAkPej1m8NCduw83omchgx');
const MEMO = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
const SYSTEM = new PublicKey('11111111111111111111111111111111');
const [CONFIG] = PublicKey.findProgramAddressSync([Buffer.from('composer-config')], PROGRAM);
const [AUTH, AUTH_BUMP] = PublicKey.findProgramAddressSync([Buffer.from('orca-authority')], PROGRAM);
const [POLICY, POLICY_BUMP] = PublicKey.findProgramAddressSync([Buffer.from('orca-fee-policy'), POOL.toBuffer()], PROGRAM);
const vault = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync('/Users/stacc/.config/holoio/vault.json', 'utf8'))));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b58 = (buf) => { const A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'; let n = BigInt('0x' + Buffer.from(buf).toString('hex')); let s = ''; while (n > 0n) { s = A[Number(n % 58n)] + s; n /= 58n; } for (const x of buf) { if (x === 0) s = '1' + s; else break; } return s; };
const mk = (pubkey, isSigner, isWritable) => ({ pubkey, isSigner, isWritable });

function parseWhirlpool(data) {
  const u16 = (o) => data.readUInt16LE(o);
  const u64 = (o) => data.readBigUInt64LE(o);
  const pk = (o) => new PublicKey(data.subarray(o, o + 32));
  return {
    whirlpoolsConfig: pk(8), tickSpacing: u16(41), feeRate: u16(45), protocolFeeRate: u16(47),
    liquidity: data.readBigUInt64LE(49) | (data.readBigUInt64LE(57) << 64n), tickCurrentIndex: data.readInt32LE(81),
    protocolFeeOwedA: u64(85), protocolFeeOwedB: u64(93),
    tokenMintA: pk(101), tokenVaultA: pk(133), tokenMintB: pk(181), tokenVaultB: pk(213),
  };
}
async function send(ixs, label, signers = [vault]) {
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 800_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 50000 }), ...ixs);
  tx.feePayer = vault.publicKey; tx.recentBlockhash = (await conn.getLatestBlockhash('confirmed')).blockhash; tx.sign(...signers);
  let sig;
  try { sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 3 }); }
  catch (e) {
    let logs = e.logs || [];
    if (!logs.length) { try { const sim = await conn.simulateTransaction(tx); logs = sim.value.logs || []; } catch (_) {} }
    throw new Error(`${label} send failed: ${String(e.message || e).slice(0, 300)} logs=${JSON.stringify(logs.slice(-10))}`);
  }
  for (let i = 0; i < 80; i++) {
    const st = (await conn.getSignatureStatuses([sig], { searchTransactionHistory: true })).value[0];
    if (st) { if (st.err) throw new Error(`${label} err ${JSON.stringify(st.err)}`); if (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized') { console.log(`${label} CONFIRMED sig=${sig} slot=${st.slot}`); return sig; } }
    await sleep(600);
  }
  throw new Error(label + ' timeout ' + sig);
}
async function main() {
  console.log('PROGRAM', PROGRAM.toBase58(), 'CONFIG', CONFIG.toBase58(), 'AUTH', AUTH.toBase58(), 'bump', AUTH_BUMP, 'POLICY', POLICY.toBase58(), 'bump', POLICY_BUMP);
  const cfgAcc = await conn.getAccountInfo(KINGMAKER);
  console.log('orca config fee_auth', b58(cfgAcc.data.subarray(8, 40)), 'collect_auth', b58(cfgAcc.data.subarray(40, 72)));
  if (b58(cfgAcc.data.subarray(8, 40)) !== AUTH.toBase58()) throw new Error('handoff not active');

  // 1) crank_orca_fee_policy
  const before = parseWhirlpool((await conn.getAccountInfo(POOL)).data);
  console.log('POOL BEFORE feeRate', before.feeRate, 'protocolFeeRate', before.protocolFeeRate, 'tick', before.tickCurrentIndex, 'spacing', before.tickSpacing, 'owed', before.protocolFeeOwedA.toString(), before.protocolFeeOwedB.toString());
  const ix1 = new TransactionInstruction({
    programId: PROGRAM, data: Buffer.from([21]),
    keys: [mk(vault.publicKey, true, true), mk(CONFIG, false, false), mk(ORCA, false, false), mk(KINGMAKER, false, false), mk(POOL, false, true), mk(AUTH, false, false), mk(POLICY, false, true), mk(SYSTEM, false, false)],
  });
  const sig1 = await send([ix1], 'crank_orca_fee_policy');
  const mid = parseWhirlpool((await conn.getAccountInfo(POOL)).data);
  console.log('POOL AFTER feeRate', mid.feeRate, 'protocolFeeRate', mid.protocolFeeRate, 'tick', mid.tickCurrentIndex);
  const polInfo = await conn.getAccountInfo(POLICY);
  console.log('POLICY account', polInfo ? `len=${polInfo.data.length} owner=${polInfo.owner.toBase58().slice(0, 8)}` : 'MISSING');
  if (polInfo) {
    const d = polInfo.data; const u16 = (o) => d.readUInt16LE(o); const u64 = (o) => d.readBigUInt64LE(o);
    console.log('POLICY state: whirlpool', new PublicKey(d.subarray(8, 40)).toBase58().slice(0, 8), 'config', new PublicKey(d.subarray(40, 72)).toBase58().slice(0, 8), 'lastSlot', u64(72).toString(), 'updates', u64(88).toString(), 'colA', u64(96).toString(), 'colB', u64(104).toString(), 'lastColSlot', u64(112).toString(), 'ema', d.readUInt32LE(120), 'lastTick', d.readInt32LE(124), 'volBps', u16(128), 'lastFee', u16(130), 'lastProto', u16(132), 'bump', d[134]);
  }

  // 2) create program-authority-owned protocol vault ATAs + crank_orca_collect_protocol_fees
  const mintA = mid.tokenMintA, mintB = mid.tokenMintB;
  const mintAInfo = await conn.getAccountInfo(mintA); const progA = mintAInfo.owner;
  const mintBInfo = await conn.getAccountInfo(mintB); const progB = mintBInfo.owner;
  const progAIx = progA.equals(TOKEN_2022_PROGRAM_ID) ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
  const progBIx = progB.equals(TOKEN_2022_PROGRAM_ID) ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
  const destA = getAssociatedTokenAddressSync(mintA, AUTH, true, progAIx, ASSOCIATED_TOKEN_PROGRAM_ID);
  const destB = getAssociatedTokenAddressSync(mintB, AUTH, true, progBIx, ASSOCIATED_TOKEN_PROGRAM_ID);
  console.log('mintA', mintA.toBase58().slice(0, 8), 'prog', progA.toBase58().slice(0, 8), 'destA', destA.toBase58().slice(0, 8), 'mintB', mintB.toBase58().slice(0, 8), 'prog', progB.toBase58().slice(0, 8), 'destB', destB.toBase58().slice(0, 8));
  const hasA = await conn.getAccountInfo(destA).catch(() => null); const hasB = await conn.getAccountInfo(destB).catch(() => null);
  const prep = [];
  if (!hasA) prep.push(createAssociatedTokenAccountIdempotentInstruction(vault.publicKey, destA, AUTH, mintA, progAIx, ASSOCIATED_TOKEN_PROGRAM_ID));
  if (!hasB) prep.push(createAssociatedTokenAccountIdempotentInstruction(vault.publicKey, destB, AUTH, mintB, progBIx, ASSOCIATED_TOKEN_PROGRAM_ID));
  if (prep.length) await send(prep, 'create protocol vault ATAs');
  const cur = parseWhirlpool((await conn.getAccountInfo(POOL)).data);
  console.log('owed before collect', cur.protocolFeeOwedA.toString(), cur.protocolFeeOwedB.toString());
  const ix2 = new TransactionInstruction({
    programId: PROGRAM, data: Buffer.from([22]),
    keys: [
      mk(vault.publicKey, true, false), mk(CONFIG, false, false), mk(ORCA, false, false), mk(KINGMAKER, false, false), mk(POOL, false, true),
      mk(AUTH, false, false), mk(POLICY, false, true), mk(mintA, false, false), mk(mintB, false, false),
      mk(cur.tokenVaultA, false, true), mk(cur.tokenVaultB, false, true), mk(destA, false, true), mk(destB, false, true),
      mk(progAIx, false, false), mk(progBIx, false, false), mk(MEMO, false, false),
    ],
  });
  let sig2 = null;
  if (cur.protocolFeeOwedA > 0n || cur.protocolFeeOwedB > 0n) {
    sig2 = await send([ix2], 'crank_orca_collect_protocol_fees');
    const post = parseWhirlpool((await conn.getAccountInfo(POOL)).data);
    console.log('owed after collect', post.protocolFeeOwedA.toString(), post.protocolFeeOwedB.toString());
    const balOf = async (ata) => { const acc = await conn.getTokenAccountBalance(ata).catch(() => null); return acc ? acc.value.amount : '?'; };
    console.log('protocol vault balances destA', await balOf(destA), 'destB', await balOf(destB));
  } else console.log('owed is 0 right now — skip collect (run after player swaps accrue)');
  fs.writeFileSync(__dirname + '/state/orca_fee_crank_receipt.json', JSON.stringify({ ts: new Date().toISOString(), pool: POOL.toBase58(), policy: POLICY.toBase58(), auth: AUTH.toBase58(), before, after: mid, sigCrankFee: sig1, sigCollectProtocol: sig2, destA: destA.toBase58(), destB: destB.toBase58() }, (k, v) => typeof v === 'bigint' ? v.toString() : v, 2));
}
main().catch((e) => { console.error('FAILED', e.message || e); process.exit(1); });
