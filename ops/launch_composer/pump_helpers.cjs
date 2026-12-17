// Helpers to build launch_composer launch_pump_v2 (discrim 19) instructions using @pump-fun/pump-sdk
// for exact Pump create_v2 remaining accounts, while encoding our own instruction data.
const path = require('path');
const { createRequire } = require('module');
const req = createRequire('/Users/stacc/.gemini/antigravity/scratch/kash-longtail-stack/ops/pump-sdk-deps/package.json');
const { PublicKey, TransactionInstruction } = req('@solana/web3.js');
const PUMP_SDK = req('@pump-fun/pump-sdk');
const L = require('./uat_lib.cjs');

const WSOL = new PublicKey('So11111111111111111111111111111111111111112');
const TOKEN = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const TOKEN22 = new PublicKey('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb');

function u32(n) { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; }
function u64(n) { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; }
function borshString(s) { const b = Buffer.from(s, 'utf8'); return Buffer.concat([u32(b.length), b]); }

async function buildLaunchPumpV2Ix({
  player, mint, name, symbol, uri, quoteMint, quoteTokenProgram = null,
  isMayhemMode = false, isCashbackEnabled = false, creatorFeeBps = 0, isHolderReward = false,
}) {
  const prog = L.PROGRAM_ID;
  const config = L.configPda()[0];
  const route = L.routePda(mint)[0];
  const [creatorAuthority] = L.pda([Buffer.from('creator'), mint.toBuffer()]);
  // pump-sdk builds exact create_v2 accounts for this quote/creator/user/mint
  const sdkIx = await PUMP_SDK.PUMP_SDK.createV2Instruction({
    mint, name, symbol, uri, creator: creatorAuthority, user: player,
    mayhemMode: isMayhemMode, cashback: isCashbackEnabled, quoteMint,
    quoteTokenProgram: quoteMint.equals(WSOL) ? TOKEN : (quoteTokenProgram || (quoteMint.equals(TOKEN22) ? TOKEN22 : TOKEN)),
    creatorFeeBps, holderReward: isHolderReward,
  });
  // sdk accounts: [0 mint, 1 mint_authority, 2 bonding_curve, 3 assoc_bonding_curve, 4 global, 5 user, 6 system, ...]
  const remaining = sdkIx.keys.filter((_, i) => i !== 0 && i !== 5).map((k) => ({ pubkey: k.pubkey, isSigner: k.isSigner, isWritable: k.isWritable }));
  const tp = quoteMint.equals(WSOL) ? TOKEN : (quoteTokenProgram || (quoteMint.equals(L.CENTRAL) || quoteMint.equals(L.TOROSOL) ? TOKEN22 : TOKEN));
  const data = Buffer.concat([
    Buffer.from([19]),
    borshString(name), borshString(symbol), borshString(uri),
    quoteMint.toBuffer(), tp.toBuffer(),
    Buffer.from([isMayhemMode ? 1 : 0, isCashbackEnabled ? 1 : 0]),
    u64(creatorFeeBps),
    Buffer.from([isHolderReward ? 1 : 0]),
  ]);
  const keys = [
    { pubkey: player, isSigner: true, isWritable: true },
    { pubkey: config, isSigner: false, isWritable: true },
    { pubkey: mint, isSigner: true, isWritable: true },
    { pubkey: route, isSigner: false, isWritable: true },
    { pubkey: L.SYSTEM_PROGRAM_ID, isSigner: false, isWritable: false },
    ...remaining,
  ];
  const ix = new TransactionInstruction({ programId: prog, keys, data });
  return { ix, route, creatorAuthority, sdkKeys: sdkIx.keys.length, remaining: remaining.length, tp };
}

module.exports = { buildLaunchPumpV2Ix, WSOL, TOKEN, TOKEN22 };
