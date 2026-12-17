// Orca Whirlpool v2 raw instruction helpers for the launch_composer UAT suite.
const {
  PublicKey, TransactionInstruction, SystemProgram, Keypair,
} = require('@solana/web3.js');
const {
  TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction,
} = require('@solana/spl-token');
const L = require('./uat_lib.cjs');

const { ORCA, SYSTEM_PROGRAM_ID, RENT_SYSVAR, MEMO_PROGRAM_ID, TOKEN, TOKEN22 } = L;
const Q64 = 1n << 64n;
const MIN_TICK_INDEX = -443636;
const MAX_TICK_INDEX = 443636;
const MIN_SQRT_PRICE_X64 = 4295048016n;
const MAX_SQRT_PRICE_X64 = 79226673515401279992447579055n;
const ORCA_NFT_UPDATE_AUTH = new PublicKey('3axbTs2z5GBy6usVbNVoqEgZMng3vZvMnAoX29BFfwhr');

const DISC = {
  initializePoolV2: Buffer.from([207, 45, 87, 242, 27, 63, 204, 67]),
  initializeDynamicTickArray: Buffer.from([41, 33, 165, 200, 120, 231, 142, 50]),
  openPositionWithTokenExtensions: Buffer.from([212, 47, 95, 92, 114, 102, 131, 250]),
  increaseLiquidityV2: Buffer.from([133, 29, 89, 223, 69, 238, 176, 10]),
  swapV2: Buffer.from([43, 4, 237, 11, 26, 201, 30, 98]),
  lockPosition: Buffer.from([227, 62, 2, 55, 73, 79, 47, 45]), // verify from IDL if used
};

function u16le(n) { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; }
function i32le(n) { const b = Buffer.alloc(4); b.writeInt32LE(n); return b; }
function u64le(n) { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; }
function u128le(n) { const v = BigInt(n); const b = Buffer.alloc(16); b.writeBigUInt64LE(v & ((1n << 64n) - 1n), 0); b.writeBigUInt64LE(v >> 64n, 8); return b; }

function deriveOrcaPdas(config, mintA, mintB, tickSpacing) {
  const [configExt] = PublicKey.findProgramAddressSync([Buffer.from('config_extension'), config.toBuffer()], ORCA);
  const [feeTier] = PublicKey.findProgramAddressSync([Buffer.from('fee_tier'), config.toBuffer(), u16le(tickSpacing)], ORCA);
  const [tokenBadgeA] = PublicKey.findProgramAddressSync([Buffer.from('token_badge'), config.toBuffer(), mintA.toBuffer()], ORCA);
  const [tokenBadgeB] = PublicKey.findProgramAddressSync([Buffer.from('token_badge'), config.toBuffer(), mintB.toBuffer()], ORCA);
  const [whirlpool] = PublicKey.findProgramAddressSync([Buffer.from('whirlpool'), config.toBuffer(), mintA.toBuffer(), mintB.toBuffer(), u16le(tickSpacing)], ORCA);
  return { configExt, feeTier, tokenBadgeA, tokenBadgeB, whirlpool };
}
function deriveOraclePda(whirlpool) {
  return PublicKey.findProgramAddressSync([Buffer.from('oracle'), whirlpool.toBuffer()], ORCA)[0];
}
function derivePositionPda(positionMint) {
  return PublicKey.findProgramAddressSync([Buffer.from('position'), positionMint.toBuffer()], ORCA)[0];
}
function startTickIndex(tick, tickSpacing) {
  const step = 88 * tickSpacing;
  return Math.floor(tick / step) * step;
}
function deriveTickArrayPda(whirlpool, startTick) {
  return PublicKey.findProgramAddressSync([Buffer.from('tick_array'), whirlpool.toBuffer(), Buffer.from(String(startTick), 'utf8')], ORCA)[0];
}
function sqrtPriceFromTickIndex(tick) {
  if (tick < MIN_TICK_INDEX || tick > MAX_TICK_INDEX) throw new Error(`Tick out of bounds: ${tick}`);
  if (tick >= 0) {
    let ratio = (tick & 1) !== 0 ? 79232123823359799118286999567n : 79228162514264337593543950336n;
    const mul96 = (a, b) => (a * b) >> 96n;
    if ((tick & 2) !== 0) ratio = mul96(ratio, 79236085330515764027303304731n);
    if ((tick & 4) !== 0) ratio = mul96(ratio, 79244008939048815603706035061n);
    if ((tick & 8) !== 0) ratio = mul96(ratio, 79259858533276714757314932305n);
    if ((tick & 16) !== 0) ratio = mul96(ratio, 79291567232598584799939703904n);
    if ((tick & 32) !== 0) ratio = mul96(ratio, 79355022692464371645785046466n);
    if ((tick & 64) !== 0) ratio = mul96(ratio, 79482085999252804386437311141n);
    if ((tick & 128) !== 0) ratio = mul96(ratio, 79736823300114093921829183326n);
    if ((tick & 256) !== 0) ratio = mul96(ratio, 80248749790819932309965073892n);
    if ((tick & 512) !== 0) ratio = mul96(ratio, 81282483887344747381513967011n);
    if ((tick & 1024) !== 0) ratio = mul96(ratio, 83390072131320151908154831281n);
    if ((tick & 2048) !== 0) ratio = mul96(ratio, 87770609709833776024991924138n);
    if ((tick & 4096) !== 0) ratio = mul96(ratio, 97234110755111693312479820773n);
    if ((tick & 8192) !== 0) ratio = mul96(ratio, 119332217159966728226237229890n);
    if ((tick & 16384) !== 0) ratio = mul96(ratio, 179736315981702064433883588727n);
    if ((tick & 32768) !== 0) ratio = mul96(ratio, 407748233172238350107850275304n);
    if ((tick & 65536) !== 0) ratio = mul96(ratio, 2098478828474011932436660412517n);
    if ((tick & 131072) !== 0) ratio = mul96(ratio, 55581415166113811149459800483533n);
    if ((tick & 262144) !== 0) ratio = mul96(ratio, 38992368544603139932233054999993551n);
    return ratio >> 32n;
  } else {
    const abs = -tick;
    let ratio = (abs & 1) !== 0 ? 18445821805675392311n : 18446744073709551616n;
    const mul64 = (a, b) => (a * b) >> 64n;
    if ((abs & 2) !== 0) ratio = mul64(ratio, 18444899583751176498n);
    if ((abs & 4) !== 0) ratio = mul64(ratio, 18443055278223354162n);
    if ((abs & 8) !== 0) ratio = mul64(ratio, 18439367220385604838n);
    if ((abs & 16) !== 0) ratio = mul64(ratio, 18431993317065449817n);
    if ((abs & 32) !== 0) ratio = mul64(ratio, 18417254355718160513n);
    if ((abs & 64) !== 0) ratio = mul64(ratio, 18387811781193591352n);
    if ((abs & 128) !== 0) ratio = mul64(ratio, 18329067761203520168n);
    if ((abs & 256) !== 0) ratio = mul64(ratio, 18212142134806087854n);
    if ((abs & 512) !== 0) ratio = mul64(ratio, 17980523815641551639n);
    if ((abs & 1024) !== 0) ratio = mul64(ratio, 17526086738831147013n);
    if ((abs & 2048) !== 0) ratio = mul64(ratio, 16651378430235024244n);
    if ((abs & 4096) !== 0) ratio = mul64(ratio, 15030750278693429944n);
    if ((abs & 8192) !== 0) ratio = mul64(ratio, 12247334978882834399n);
    if ((abs & 16384) !== 0) ratio = mul64(ratio, 8131365268884726200n);
    if ((abs & 32768) !== 0) ratio = mul64(ratio, 3584323654723342297n);
    if ((abs & 65536) !== 0) ratio = mul64(ratio, 696457651847595233n);
    if ((abs & 131072) !== 0) ratio = mul64(ratio, 26294789957452057n);
    if ((abs & 262144) !== 0) ratio = mul64(ratio, 37481735321082n);
    return ratio;
  }
}
function tickIndexFromSqrtPrice(sqrtPriceX64) {
  // sufficient for positive prices around 1.0
  const ratio = Number(sqrtPriceX64) / Number(Q64);
  return Math.floor(Math.log(ratio * ratio) / Math.log(1.0001));
}
function liquidityForTokenA(netA, sqrtLower, sqrtUpper) {
  const diff = sqrtUpper - sqrtLower;
  const prod = sqrtLower * sqrtUpper;
  const liq = (netA * prod) / (diff * Q64);
  return liq > 2n ? liq - 2n : liq;
}
function liquidityForTokenB(netB, sqrtLower, sqrtUpper) {
  const diff = sqrtUpper - sqrtLower;
  const liq = (netB * Q64) / diff;
  return liq > 2n ? liq - 2n : liq;
}

// Decode Whirlpool account data (Anchor disc 8 bytes first).
function parseWhirlpool(buf) {
  if (!buf || buf.length < 653) throw new Error('not a whirlpool account');
  return {
    whirlpoolsConfig: new PublicKey(buf.subarray(8, 40)),
    bump: buf[40],
    tickSpacing: buf.readUInt16LE(41),
    feeTierIndexSeed: buf.subarray(43, 45),
    feeRate: buf.readUInt16LE(45),
    protocolFeeRate: buf.readUInt16LE(47),
    liquidity: buf.readBigUInt64LE(49) | (buf.readBigUInt64LE(57) << 64n),
    sqrtPriceX64: buf.readBigUInt64LE(65) | (buf.readBigUInt64LE(73) << 64n),
    tickCurrentIndex: buf.readInt32LE(81),
    protocolFeeOwedA: buf.readBigUInt64LE(85),
    protocolFeeOwedB: buf.readBigUInt64LE(93),
    tokenMintA: new PublicKey(buf.subarray(101, 133)),
    tokenVaultA: new PublicKey(buf.subarray(133, 165)),
    feeGrowthGlobalA: buf.readBigUInt64LE(165) | (buf.readBigUInt64LE(173) << 64n),
    tokenMintB: new PublicKey(buf.subarray(181, 213)),
    tokenVaultB: new PublicKey(buf.subarray(213, 245)),
    feeGrowthGlobalB: buf.readBigUInt64LE(245) | (buf.readBigUInt64LE(253) << 64n),
    rewardLastUpdatedTimestamp: buf.readBigUInt64LE(261),
  };
}
function parsePosition(buf) {
  if (!buf || buf.length < 216) throw new Error('not a position account');
  return {
    whirlpool: new PublicKey(buf.subarray(8, 40)),
    positionMint: new PublicKey(buf.subarray(40, 72)),
    liquidity: buf.readBigUInt64LE(72) | (buf.readBigUInt64LE(80) << 64n),
    tickLowerIndex: buf.readInt32LE(88),
    tickUpperIndex: buf.readInt32LE(92),
  };
}

function ixInitPoolV2({ orcaConfig, mintA, mintB, tokenProgramA, tokenProgramB, funder, whirlpool, vaultA, vaultB, feeTier, badgeA, badgeB, tickSpacing, sqrtPrice }) {
  return new TransactionInstruction({
    programId: ORCA,
    keys: [
      L.mk(orcaConfig), L.mk(mintA), L.mk(mintB), L.mk(badgeA), L.mk(badgeB),
      L.mk(funder, true, true), L.mk(whirlpool, false, true), L.mk(vaultA, true, true), L.mk(vaultB, true, true),
      L.mk(feeTier), L.mk(tokenProgramA), L.mk(tokenProgramB), L.mk(SYSTEM_PROGRAM_ID), L.mk(RENT_SYSVAR),
    ],
    data: Buffer.concat([DISC.initializePoolV2, u16le(tickSpacing), u128le(sqrtPrice)]),
  });
}
function ixInitDynamicTickArray({ whirlpool, funder, tickArray, startTick }) {
  return new TransactionInstruction({
    programId: ORCA,
    keys: [
      L.mk(whirlpool), L.mk(funder, true, true), L.mk(tickArray, false, true), L.mk(SYSTEM_PROGRAM_ID),
    ],
    data: Buffer.concat([DISC.initializeDynamicTickArray, i32le(startTick), Buffer.from([1])]),
  });
}
function ixOpenPositionT22({ funder, owner, position, positionMint, positionTokenAccount, whirlpool, tickLower, tickUpper, withTokenMetadata = false }) {
  return new TransactionInstruction({
    programId: ORCA,
    keys: [
      L.mk(funder, true, true), L.mk(owner), L.mk(position, false, true), L.mk(positionMint, true, true),
      L.mk(positionTokenAccount, false, true), L.mk(whirlpool), L.mk(TOKEN22),
      L.mk(SYSTEM_PROGRAM_ID), L.mk(ASSOCIATED_TOKEN_PROGRAM_ID), L.mk(ORCA_NFT_UPDATE_AUTH),
    ],
    data: Buffer.concat([DISC.openPositionWithTokenExtensions, i32le(tickLower), i32le(tickUpper), Buffer.from([withTokenMetadata ? 1 : 0])]),
  });
}
function ixIncreaseLiquidityV2({ whirlpool, tokenProgramA, tokenProgramB, positionAuthority, position, positionTokenAccount, tokenMintA, tokenMintB, tokenOwnerAccountA, tokenOwnerAccountB, tokenVaultA, tokenVaultB, tickArrayLower, tickArrayUpper, liquidity, tokenMaxA, tokenMaxB }) {
  return new TransactionInstruction({
    programId: ORCA,
    keys: [
      L.mk(whirlpool, false, true), L.mk(tokenProgramA), L.mk(tokenProgramB), L.mk(MEMO_PROGRAM_ID),
      L.mk(positionAuthority, true), L.mk(position, false, true), L.mk(positionTokenAccount),
      L.mk(tokenMintA), L.mk(tokenMintB), L.mk(tokenOwnerAccountA, false, true),
      L.mk(tokenOwnerAccountB, false, true), L.mk(tokenVaultA, false, true), L.mk(tokenVaultB, false, true),
      L.mk(tickArrayLower, false, true), L.mk(tickArrayUpper, false, true),
    ],
    data: Buffer.concat([DISC.increaseLiquidityV2, u128le(liquidity), u64le(tokenMaxA), u64le(tokenMaxB), Buffer.from([0])]),
  });
}
function ixSwapV2({ pool, tokenProgramA, tokenProgramB, tokenAuthority, tokenOwnerAccountA, tokenOwnerAccountB, amount, otherAmountThreshold = 0n, sqrtPriceLimit, aToB, amountSpecifiedIsInput = true }) {
  const wp = pool;
  const tickSpacing = wp.tickSpacing;
  const tickCurrent = wp.tickCurrentIndex;
  const span = 88 * tickSpacing;
  const s0 = startTickIndex(tickCurrent, tickSpacing);
  const dir = aToB ? -1 : 1;
  const ta0 = deriveTickArrayPda(wp.key, s0);
  const ta1 = deriveTickArrayPda(wp.key, s0 + dir * span);
  const ta2 = deriveTickArrayPda(wp.key, s0 + dir * 2 * span);
  const limit = sqrtPriceLimit ?? 0n; // Orca v2 NO_EXPLICIT_SQRT_PRICE_LIMIT sentinel (auto min/max)
  return new TransactionInstruction({
    programId: ORCA,
    keys: [
      L.mk(tokenProgramA), L.mk(tokenProgramB), L.mk(MEMO_PROGRAM_ID), L.mk(tokenAuthority, true),
      L.mk(wp.key, false, true), L.mk(wp.tokenMintA), L.mk(wp.tokenMintB),
      L.mk(tokenOwnerAccountA, false, true), L.mk(wp.tokenVaultA, false, true),
      L.mk(tokenOwnerAccountB, false, true), L.mk(wp.tokenVaultB, false, true),
      L.mk(ta0, false, true), L.mk(ta1, false, true), L.mk(ta2, false, true),
      L.mk(deriveOraclePda(wp.key), false, true),
    ],
    data: Buffer.concat([
      DISC.swapV2, u64le(amount), u64le(otherAmountThreshold), u128le(limit),
      Buffer.from([amountSpecifiedIsInput ? 1 : 0, aToB ? 1 : 0, 0]),
    ]),
  });
}

// Build the 14 remaining accounts required by Orca initialize_pool_v2 (mintA <= mintB order expected).
function orcaInitPoolAccounts({ orcaConfig, mintA, mintB, tokenProgramA, tokenProgramB, funder, tickSpacing, vaultA, vaultB }) {
  const pdas = deriveOrcaPdas(orcaConfig, mintA, mintB, tickSpacing);
  const vaultAKp = vaultA || Keypair.generate();
  const vaultBKp = vaultB || Keypair.generate();
  const accounts = [
    L.mk(orcaConfig), L.mk(mintA), L.mk(mintB), L.mk(pdas.tokenBadgeA), L.mk(pdas.tokenBadgeB),
    L.mk(funder.publicKey, true, true), L.mk(pdas.whirlpool, false, true),
    L.mk(vaultAKp.publicKey, true, true), L.mk(vaultBKp.publicKey, true, true),
    L.mk(pdas.feeTier), L.mk(tokenProgramA), L.mk(tokenProgramB), L.mk(SYSTEM_PROGRAM_ID), L.mk(RENT_SYSVAR),
  ];
  return { pdas, vaultAKp, vaultBKp, accounts };
}

module.exports = {
  Q64, MIN_TICK_INDEX, MAX_TICK_INDEX, MIN_SQRT_PRICE_X64, MAX_SQRT_PRICE_X64, ORCA_NFT_UPDATE_AUTH,
  DISC, u16le, i32le, u64le, u128le,
  deriveOrcaPdas, deriveOraclePda, derivePositionPda, startTickIndex, deriveTickArrayPda,
  sqrtPriceFromTickIndex, tickIndexFromSqrtPrice, liquidityForTokenA, liquidityForTokenB,
  parseWhirlpool, parsePosition, ixInitPoolV2, ixInitDynamicTickArray, ixOpenPositionT22, ixIncreaseLiquidityV2, ixSwapV2,
  orcaInitPoolAccounts,
};
