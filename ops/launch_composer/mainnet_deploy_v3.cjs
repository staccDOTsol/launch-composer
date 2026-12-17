#!/usr/bin/env node
/**
 * Mainnet SBPFv3 deployer for launch_composer using vault.json.
 * Bypasses Solana CLI 3.x local ELF version check by writing the buffer + calling
 * BPFLoaderUpgradeable DeployWithMaxDataLen directly.
 * Usage: node mainnet_deploy_v3.cjs /path/to/launch_composer.so
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const {
  Connection, Keypair, PublicKey, Transaction, TransactionInstruction, SystemProgram,
  SYSVAR_RENT_PUBKEY, SYSVAR_CLOCK_PUBKEY,
} = require('/Users/stacc/.gemini/antigravity/scratch/kash-longtail-stack/ops/pump-sdk-deps/node_modules/@solana/web3.js');

const RPC = process.env.MAINNET_RPC || 'https://api.mainnet-beta.solana.com';
const conn = new Connection(RPC, { commitment: 'confirmed', fetch: (url, opts) => fetch(url, { ...opts, headers: { ...(opts && opts.headers ? opts.headers : {}), ...(process.env.RPC_BEARER ? { authorization: 'Bearer ' + process.env.RPC_BEARER } : {}) } }) });
const LOADER = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const PROGRAM_KP_PATH = '/Users/stacc/.gemini/antigravity/scratch/kash-longtail-stack/programs/launch_composer/target/deploy/launch_composer-keypair.json';
const VAULT_PATH = process.env.HOLOIO_VAULT || `${os.homedir()}/.config/holoio/vault.json`;
const STATE_DIR = path.join(__dirname, 'state');
const STATE_PATH = path.join(STATE_DIR, 'deploy_v3.json');
const SO_PATH = process.argv[2] || '/tmp/sbfv3lc/launch_composer.so';
fs.mkdirSync(STATE_DIR, { recursive: true });

const vault = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(VAULT_PATH, 'utf8'))));
const programKp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(PROGRAM_KP_PATH, 'utf8'))));
const so = fs.readFileSync(SO_PATH);
const flags = so.readUInt32LE(48);
console.log(`deploy: ${so.length}B e_flags=${flags} program=${programKp.publicKey.toBase58()} vault=${vault.publicKey.toBase58()}`);

function u32(n) { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; }
function u64(n) { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function rpcCall(method, params) {
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json', ...(process.env.RPC_BEARER ? { authorization: 'Bearer ' + process.env.RPC_BEARER } : {}) }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(30000) });
      const j = await r.json();
      if (j.error) {
        if (j.error.code === 429 || j.error.code === -32005) { await sleep(500 * (attempt + 1)); continue; }
        throw new Error(JSON.stringify(j.error));
      }
      return j.result;
    } catch (e) {
      if (attempt === 7) throw e;
      await sleep(400 * (attempt + 1));
    }
  }
}

async function waitConfirmed(sig, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await rpcCall('getSignatureStatuses', [[sig], { searchTransactionHistory: true }]);
    const st = r.value && r.value[0];
    if (st) {
      if (st.err) return { err: st.err };
      if (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized') return { ok: true, slot: st.slot };
    }
    await sleep(250);
  }
  return { timeout: true };
}

async function sendAndConfirm(tx, signers, label, opts = {}) {
  tx.feePayer = vault.publicKey;
  tx.recentBlockhash = (await rpcCall('getLatestBlockhash', [{ commitment: 'confirmed' }])).value.blockhash;
  tx.sign(...signers);
  const raw = tx.serialize();
  if (raw.length > 1232) throw new Error(`${label}: tx too large ${raw.length}`);
  let sig;
  try { sig = await conn.sendRawTransaction(raw, { skipPreflight: opts.skipPreflight ?? false, maxRetries: 3 }); }
  catch (e) {
    // extract logs if available
    const sim = opts.skipPreflight ? null : await conn.simulateTransaction(tx).catch(() => null);
    throw new Error(`${label} send: ${e.message}${sim ? ' logs=' + JSON.stringify(sim.value?.logs?.slice(-8)) : ''}`);
  }
  const st = await waitConfirmed(sig, opts.timeoutMs || 90000);
  if (st.err) {
    const sim = await conn.simulateTransaction(tx).catch(() => null);
    throw new Error(`${label} on-chain err=${JSON.stringify(st.err)} logs=${JSON.stringify(sim?.value?.logs?.slice(-10) || [])}`);
  }
  if (st.timeout) throw new Error(`${label} timeout sig=${sig}`);
  return sig;
}

async function main() {
  const existingProg = await getAccountInfo(programKp.publicKey);
  const upgrading = !!(existingProg && existingProg.executable);
  if (!upgrading && existingProg) { console.log('program account exists but not executable — aborting'); return; }
  const statePath = upgrading ? STATE_PATH.replace('.json', '_upgrade.json') : STATE_PATH;
  console.log(upgrading ? 'UPGRADE mode on existing mainnet program' : 'FRESH deploy mode');
  let state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : null;
  let bufferKp;
  if (state && state.bufferSecretKey) {
    bufferKp = Keypair.fromSecretKey(Uint8Array.from(state.bufferSecretKey));
    console.log('resuming buffer', bufferKp.publicKey.toBase58(), 'offset', state.offset || 0);
  } else {
    bufferKp = Keypair.generate();
    state = { bufferSecretKey: Array.from(bufferKp.secretKey), offset: 0 };
    fs.writeFileSync(statePath, JSON.stringify(state), { mode: 0o600 });
    const rentBuf = await conn.getMinimumBalanceForRentExemption(37 + so.length);
    const tx = new Transaction().add(
      SystemProgram.createAccount({ fromPubkey: vault.publicKey, newAccountPubkey: bufferKp.publicKey, lamports: rentBuf, space: 37 + so.length, programId: LOADER }),
      new TransactionInstruction({ programId: LOADER, keys: [{ pubkey: bufferKp.publicKey, isSigner: false, isWritable: true }, { pubkey: vault.publicKey, isSigner: false, isWritable: false }], data: u32(0) }),
    );
    const sig = await sendAndConfirm(tx, [vault, bufferKp], 'create+init buffer');
    console.log('buffer created', bufferKp.publicKey.toBase58(), 'sig', sig.slice(0, 12));
  }
  // Write chunks in parallel batches. Each tx carries 3 Write instructions of 280 bytes (840B).
  const CHUNK = 280, PER_TX = 3;
  const total = so.length;
  const PER_TX_BYTES = CHUNK * PER_TX;
  const txSpecs = [];
  for (let off = 0; off < total; off += PER_TX_BYTES) {
    const writes = [];
    for (let j = 0; j < PER_TX; j++) {
      const o = off + j * CHUNK;
      if (o >= total) break;
      const chunk = so.subarray(o, Math.min(total, o + CHUNK));
      const data = Buffer.concat([u32(1), u32(o), u64(chunk.length), chunk]);
      writes.push(new TransactionInstruction({ programId: LOADER, keys: [{ pubkey: bufferKp.publicKey, isSigner: false, isWritable: true }, { pubkey: vault.publicKey, isSigner: true, isWritable: false }], data }));
    }
    txSpecs.push({ off, writes });
  }
  const startSpec = Math.floor((state.offset || 0) / PER_TX_BYTES);
  console.log(`writing ${total}B via ${txSpecs.length} txs (${PER_TX_BYTES}B/tx), starting at ${startSpec}`);
  const BATCH = 12;
  for (let bi = startSpec; bi < txSpecs.length; bi += BATCH) {
    const batch = txSpecs.slice(bi, bi + BATCH);
    const bh = (await rpcCall('getLatestBlockhash', [{ commitment: 'confirmed' }])).value.blockhash;
    const prepared = [];
    for (const spec of batch) {
      const tx = new Transaction().add(...spec.writes);
      tx.feePayer = vault.publicKey;
      tx.recentBlockhash = bh;
      tx.sign(vault);
      const raw = tx.serialize();
      if (raw.length > 1232) throw new Error(`write tx too large ${raw.length}`);
      prepared.push({ spec, tx, raw });
    }
    // send all quickly
    const sent = [];
    for (const p of prepared) {
      let sig;
      for (let attempt = 0; attempt < 4; attempt++) {
        try { sig = await conn.sendRawTransaction(p.raw, { skipPreflight: true, maxRetries: 0 }); break; }
        catch (e) { await sleep(200 * (attempt + 1)); }
      }
      if (sig) sent.push({ ...p, sig });
    }
    // confirm all
    const deadline = Date.now() + 90000;
    let pending = sent;
    while (pending.length && Date.now() < deadline) {
      const r = await rpcCall('getSignatureStatuses', [pending.map((p) => p.sig), { searchTransactionHistory: true }]);
      const next = [];
      for (let i = 0; i < pending.length; i++) {
        const st = r.value[i];
        if (st && st.err) throw new Error(`write tx failed ${JSON.stringify(st.err)} at offset ${pending[i].spec.off}`);
        if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) {
          state.offset = Math.max(state.offset || 0, pending[i].spec.off + PER_TX_BYTES);
        } else next.push(pending[i]);
      }
      pending = next;
      if (pending.length) await sleep(300);
    }
    fs.writeFileSync(statePath, JSON.stringify(state), { mode: 0o600 });
    if (pending.length) {
      // resend pending with fresh blockhash
      console.log(`batch ${bi}/${txSpecs.length}: ${pending.length} pending, retrying...`);
      const bh2 = (await rpcCall('getLatestBlockhash', [{ commitment: 'confirmed' }])).value.blockhash;
      for (const p of pending) {
        const tx = new Transaction().add(...p.spec.writes);
        tx.feePayer = vault.publicKey; tx.recentBlockhash = bh2; tx.sign(vault);
        const sig2 = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 3 });
        const st = await waitConfirmed(sig2, 60000);
        if (st.err || st.timeout) throw new Error(`write retry failed at ${p.spec.off} ${JSON.stringify(st)}`);
        state.offset = Math.max(state.offset || 0, p.spec.off + PER_TX_BYTES);
      }
      fs.writeFileSync(statePath, JSON.stringify(state), { mode: 0o600 });
    }
    console.log(`written ${Math.min(state.offset, total)}/${total}B (batch ${Math.min(bi + BATCH, txSpecs.length)}/${txSpecs.length})`);
  }
  const [programDataPda] = PublicKey.findProgramAddressSync([programKp.publicKey.toBuffer()], LOADER);
  if (upgrading) {
    // Extend ProgramData if new binary is larger
    const pdInfo = await getAccountInfo(programDataPda);
    const oldBinaryLen = pdInfo.data.length - 45;
    const diff = so.length - oldBinaryLen;
    console.log(`upgrade: oldBinary=${oldBinaryLen} newBinary=${so.length} diff=${diff}`);
    if (diff > 0) {
      const extendBytes = Math.max(diff, 10240);
      const extIx = new TransactionInstruction({
        programId: LOADER,
        keys: [
          { pubkey: programDataPda, isSigner: false, isWritable: true },
          { pubkey: programKp.publicKey, isSigner: false, isWritable: true },
          { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
          { pubkey: vault.publicKey, isSigner: true, isWritable: true },
        ],
        data: Buffer.concat([u32(6), u32(extendBytes)]),
      });
      const sigExt = await sendAndConfirm(new Transaction().add(extIx), [vault], 'extend programdata');
      console.log('EXTEND_OK sig=', sigExt);
      await sleep(1800);
    }
    const upIx = new TransactionInstruction({
      programId: LOADER,
      keys: [
        { pubkey: programDataPda, isSigner: false, isWritable: true },
        { pubkey: programKp.publicKey, isSigner: false, isWritable: true },
        { pubkey: bufferKp.publicKey, isSigner: false, isWritable: true },
        { pubkey: vault.publicKey, isSigner: false, isWritable: true },
        { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
        { pubkey: SYSVAR_CLOCK_PUBKEY, isSigner: false, isWritable: false },
        { pubkey: vault.publicKey, isSigner: true, isWritable: false },
      ],
      data: u32(3),
    });
    const sigUp = await sendAndConfirm(new Transaction().add(upIx), [vault], 'upgrade', { timeoutMs: 120000 });
    console.log('UPGRADE_OK sig=', sigUp);
    const info2 = await getAccountInfo(programKp.publicKey);
    const pd2 = await getAccountInfo(programDataPda);
    console.log('program executable=', info2?.executable, 'programDataBinaryLen=', pd2.data.length - 45);
    state.upgradedSig = sigUp;
    fs.writeFileSync(statePath, JSON.stringify(state), { mode: 0o600 });
    return;
  }
  // Deploy: CreateAccount(program, 36, loader) + DeployWithMaxDataLen in SAME tx.
  const rentProg = await conn.getMinimumBalanceForRentExemption(36);
  console.log('deploying program', programKp.publicKey.toBase58(), 'programdata', programDataPda.toBase58(), 'maxDataLen', so.length);
  const deployData = Buffer.concat([u32(2), u64(so.length)]);
  const tx = new Transaction().add(
    SystemProgram.createAccount({ fromPubkey: vault.publicKey, newAccountPubkey: programKp.publicKey, lamports: rentProg, space: 36, programId: LOADER }),
    new TransactionInstruction({
      programId: LOADER,
      keys: [
        { pubkey: vault.publicKey, isSigner: true, isWritable: true },
        { pubkey: programDataPda, isSigner: false, isWritable: true },
        { pubkey: programKp.publicKey, isSigner: false, isWritable: true },
        { pubkey: bufferKp.publicKey, isSigner: false, isWritable: true },
        { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
        { pubkey: SYSVAR_CLOCK_PUBKEY, isSigner: false, isWritable: false },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        { pubkey: vault.publicKey, isSigner: true, isWritable: false },
      ],
      data: deployData,
    }),
  );
  const sig = await sendAndConfirm(tx, [vault, programKp], 'deploy', { timeoutMs: 120000 });
  console.log('DEPLOY_OK sig=', sig);
  const info = await getAccountInfo(programKp.publicKey);
  console.log('program account executable=', info?.executable, 'owner=', info?.owner?.toBase58?.() || info?.owner);
  state.deployedSig = sig;
  fs.writeFileSync(statePath, JSON.stringify(state), { mode: 0o600 });
}

async function getAccountInfo(pubkey) {
  const r = await rpcCall('getAccountInfo', [pubkey.toBase58(), { encoding: 'base64', commitment: 'confirmed' }]);
  return r.value ? { lamports: r.value.lamports, owner: new PublicKey(r.value.owner), executable: r.value.executable, data: Buffer.from(r.value.data[0], 'base64') } : null;
}

main().catch((e) => { console.error('DEPLOY_FAILED:', e.message || e); process.exit(1); });
