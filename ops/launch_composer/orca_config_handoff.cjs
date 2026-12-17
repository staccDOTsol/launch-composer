#!/usr/bin/env node
/** One-time Orca WhirlpoolsConfig authority handoff from 12Nqk2jy (mac2 default key) to the
 *  launch_composer program PDA [b"orca-authority"]. Signs the tx message on mac2 via ssh
 *  (key never leaves mac2), fee-payer/co-signer is our vault keypair on this machine. */
const fs = require('fs'), { execFileSync } = require('child_process');
const { createRequire } = require('module');
const req = createRequire('/Users/stacc/.gemini/antigravity/scratch/kash-longtail-stack/ops/pump-sdk-deps/package.json');
const { Keypair, Connection, PublicKey, Transaction, TransactionInstruction } = req('@solana/web3.js');
const RPC = process.env.MAINNET_RPC || 'https://api.mainnet-beta.solana.com';
const conn = new Connection(RPC, 'confirmed');
const ORCA = new PublicKey('whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc');
const PROGRAM = new PublicKey('GW9GbUmt39QZ7spBxMWAESjGcbZmJZccvTQ93gCBpD68');
const OLD_AUTH = new PublicKey('12Nqk2jyA3XNe3rPxAaLFixytmohnMrBfCsdwrCfWNm2');
const [NEW_AUTH, BUMP] = PublicKey.findProgramAddressSync([Buffer.from('orca-authority')], PROGRAM);
const CONFIGS = ['7f194XfjynGkn3ayWmfzBqBssBFyUep31We6GtXfFVC', '2JFwRaPCGHEaMKBqHWzAx4bZS8ZRQ9GohUzG3fKYB52Z'].map((s) => new PublicKey(s));
const vault = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(process.env.HOLOIO_VAULT || '/Users/stacc/.config/holoio/vault.json', 'utf8'))));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b58 = (buf) => { const A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'; let n = BigInt('0x' + Buffer.from(buf).toString('hex')); let s = ''; while (n > 0n) { s = A[Number(n % 58n)] + s; n /= 58n; } for (const x of buf) { if (x === 0) s = '1' + s; else break; } return s; };
const SET_FEE_AUTH = Buffer.from([31, 1, 50, 87, 237, 101, 97, 132]);
const SET_COLLECT_AUTH = Buffer.from([34, 150, 93, 244, 139, 225, 233, 67]);

async function main() {
  console.log('program', PROGRAM.toBase58(), 'orca_authority PDA', NEW_AUTH.toBase58(), 'bump', BUMP, 'old', OLD_AUTH.toBase58());
  const cfg0 = await conn.getAccountInfo(CONFIGS[0]);
  console.log('before cfg0 fee_auth', b58(cfg0.data.subarray(8, 40)), 'collect_auth', b58(cfg0.data.subarray(40, 72)));
  const ixs = [];
  for (const cfg of CONFIGS) {
    ixs.push(new TransactionInstruction({ programId: ORCA, keys: [{ pubkey: cfg, isSigner: false, isWritable: true }, { pubkey: OLD_AUTH, isSigner: true, isWritable: false }, { pubkey: NEW_AUTH, isSigner: false, isWritable: false }], data: SET_FEE_AUTH }));
    ixs.push(new TransactionInstruction({ programId: ORCA, keys: [{ pubkey: cfg, isSigner: false, isWritable: true }, { pubkey: OLD_AUTH, isSigner: true, isWritable: false }, { pubkey: NEW_AUTH, isSigner: false, isWritable: false }], data: SET_COLLECT_AUTH }));
  }
  const tx = new Transaction().add(...ixs);
  tx.feePayer = vault.publicKey; tx.recentBlockhash = (await conn.getLatestBlockhash('confirmed')).blockhash;
  tx.sign(vault);
  const msgB64 = tx.serializeMessage().toString('base64');
  const out = execFileSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', 'mac2', `python3 /tmp/mac2_ed25519_sign.py ${msgB64}`], { encoding: 'utf8', timeout: 60000 }).trim();
  const [pub58, sigB64] = out.split(':');
  if (pub58 !== OLD_AUTH.toBase58()) throw new Error('mac2 signer pubkey mismatch: ' + pub58);
  tx.addSignature(OLD_AUTH, Buffer.from(sigB64, 'base64'));
  const raw = tx.serialize();
  console.log('tx bytes', raw.length, 'signers', tx.signatures.map((s) => s.publicKey.toBase58().slice(0, 8)));
  let sig;
  try { sig = await conn.sendRawTransaction(raw, { skipPreflight: false, maxRetries: 3 }); }
  catch (e) { console.log('SEND ERR', String(e.message || e).slice(0, 800), JSON.stringify((e.logs || []).slice(-8))); throw e; }
  console.log('sent sig', sig);
  for (let i = 0; i < 60; i++) { const st = (await conn.getSignatureStatuses([sig], { searchTransactionHistory: true })).value[0]; if (st) { if (st.err) throw new Error('tx err ' + JSON.stringify(st.err)); if (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized') { console.log('CONFIRMED slot', st.slot, 'status', st.confirmationStatus); break; } } await sleep(700); }
  for (const cfg of CONFIGS) {
    const a = await conn.getAccountInfo(cfg);
    console.log('AFTER', cfg.toBase58(), 'fee_auth', b58(a.data.subarray(8, 40)), 'collect_auth', b58(a.data.subarray(40, 72)), 'default_proto', a.data.readUInt16LE(104));
  }
  fs.writeFileSync(__dirname + '/state/orca_handoff_receipt.json', JSON.stringify({ ts: new Date().toISOString(), sig, newAuthority: NEW_AUTH.toBase58(), bump: BUMP, configs: CONFIGS.map((c) => c.toBase58()) }, null, 2));
}
main().catch((e) => { console.error('HANDOFF FAILED', e.message || e); process.exit(1); });
