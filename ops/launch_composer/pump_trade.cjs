#!/usr/bin/env node
/** Real mainnet Pump buy/sell executor (player-scoped) using @pump-fun/pump-sdk.
 *  Usage standalone: UAT_PAYER=... node pump_trade.cjs <mint> <quoteAtomAmount> [playerIndex]
 *  WSOL-quoted curves only for the standalone path (wraps SOL → WSOL ATA, buys, then sells all base).
 *  Also exports pumpBuySell() for the 24/7 player daemon matrix. */
const fs = require('fs'), path = require('path');
const { createRequire } = require('module');
const DEPS = '/Users/stacc/.gemini/antigravity/scratch/kash-longtail-stack/ops/pump-sdk-deps/package.json';
const req = createRequire(DEPS);
const { Connection, Keypair, PublicKey, Transaction, ComputeBudgetProgram, SystemProgram } = req('@solana/web3.js');
const { createAssociatedTokenAccountIdempotentInstruction, createSyncNativeInstruction, createCloseAccountInstruction, getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } = req('@solana/spl-token');
const BN = req('bn.js');
const pump = req('@pump-fun/pump-sdk');
const { OnlinePumpSdk, PUMP_SDK, getBuyTokenAmountFromSolAmount, getSellSolAmountFromTokenAmount } = pump;

const RPC = process.env.UAT_RPC || 'https://solana-rpc.publicnode.com';
const TRADE_RPC = process.env.PUMP_TRADE_RPC || RPC;
const WSOL = new PublicKey('So11111111111111111111111111111111111111112');
const STATE = path.join(__dirname, 'state');
const RECEIPTS = path.join(STATE, 'pump_trade_receipts.json');

async function waitSig(conn, sig, ms = 45000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const r = await conn.getSignatureStatuses([sig], { searchTransactionHistory: true }).catch(() => ({ value: [null] }));
    const st = r.value && r.value[0];
    if (st) { if (st.err) throw new Error('on-chain err ' + JSON.stringify(st.err) + ' sig=' + sig); if (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized') return sig; }
    await new Promise((r) => setTimeout(r, 180));
  }
  throw new Error('confirm timeout ' + sig);
}
async function sendTx(conn, payer, ixs, label) {
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), ...ixs);
  tx.feePayer = payer.publicKey;
  tx.recentBlockhash = (await conn.getLatestBlockhash('confirmed')).blockhash;
  tx.sign(payer);
  let sig;
  try {
    sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 3 });
  } catch (e) {
    let logs = e.logs || [];
    if (!logs.length) { try { logs = (await conn.simulateTransaction(tx)).value.logs || []; } catch (_) {} }
    throw new Error(`${label} send failed: ${e.message} | logs: ${logs.slice(-15).join(' | ').slice(0, 1500)}`);
  }
  await waitSig(conn, sig);
  return sig;
}
function loadReceipts() { try { return JSON.parse(fs.readFileSync(RECEIPTS, 'utf8')); } catch { return { ts: null, trades: [] }; } }
function saveReceipt(r) {
  const all = loadReceipts(); const prev = all.totals || {};
  const prevTrades = Number(prev.trades ?? (all.trades || []).length);
  const prevQuote = BigInt(prev.quoteLamports ?? (all.trades || []).reduce((a, t) => a + BigInt(t.quoteIn || 0), 0n));
  all.totals = { trades: prevTrades + 1, quoteLamports: (prevQuote + BigInt(r.quoteIn || 0)).toString() };
  all.ts = new Date().toISOString(); all.trades = [r, ...(all.trades || [])].slice(0, 200);
  fs.writeFileSync(RECEIPTS, JSON.stringify(all, null, 2));
}

/** Real Pump buy then sell on a curve. quoteMint WSOL wraps SOL, USDC spends existing USDC ATA. */
async function pumpBuySell({ user, mint, quoteMint = WSOL, quoteAtoms = 3_000_000n, slippage = 15, sellFractionBps = 10000 }) {
  const conn = new Connection(TRADE_RPC, 'confirmed');
  const online = new OnlinePumpSdk(conn);
  const mintPk = new PublicKey(mint);
  const quotePk = new PublicKey(quoteMint);
  const isWsol = quotePk.equals(WSOL);
  const quoteProg = TOKEN_PROGRAM_ID;
  const mintInfo = await conn.getAccountInfo(mintPk);
  if (!mintInfo) throw new Error('mint account missing ' + mintPk.toBase58());
  const baseProg = mintInfo.owner; // Pump create_v2 mints are Token-2022 — derive ATAs on the mint's real owner
  const quoteAta = getAssociatedTokenAddressSync(quotePk, user.publicKey, false, quoteProg);
  const baseAta = getAssociatedTokenAddressSync(mintPk, user.publicKey, false, baseProg);
  const pre = [createAssociatedTokenAccountIdempotentInstruction(user.publicKey, quoteAta, user.publicKey, quotePk, quoteProg), createAssociatedTokenAccountIdempotentInstruction(user.publicKey, baseAta, user.publicKey, mintPk, baseProg)];
  if (isWsol) pre.push(SystemProgram.transfer({ fromPubkey: user.publicKey, toPubkey: quoteAta, lamports: Number(quoteAtoms) }), createSyncNativeInstruction(quoteAta));
  const preBaseAcc = await conn.getAccountInfo(baseAta, 'confirmed').catch(() => null); const baseBalAtStart = preBaseAcc && preBaseAcc.data.length >= 72 ? preBaseAcc.data.readBigUInt64LE(64) : 0n;
  const [global, feeConfig, buyState] = await Promise.all([online.fetchGlobal(), online.fetchFeeConfig(), online.fetchBuyState(mintPk, user.publicKey, baseProg, quotePk)]);
  const quoteAmount = new BN(quoteAtoms.toString());
  const tokensOut = getBuyTokenAmountFromSolAmount({ global, feeConfig, mintSupply: buyState.bondingCurve.tokenTotalSupply, bondingCurve: buyState.bondingCurve, amount: quoteAmount, quoteMint: buyState.quoteMint || quotePk, quoteTransferFee: buyState.quoteTransferFee });
  if (tokensOut.isZero()) throw new Error('Pump quoted 0 tokens out');
  const buyIxs = await PUMP_SDK.buyV2Instructions({ global, bondingCurveAccountInfo: buyState.bondingCurveAccountInfo, bondingCurve: buyState.bondingCurve, associatedUserAccountInfo: buyState.associatedUserAccountInfo, mint: mintPk, user: user.publicKey, amount: tokensOut, quoteAmount, slippage, tokenProgram: baseProg, quoteTokenProgram: quoteProg });
  const buySig = await sendTx(conn, user, [...pre, ...buyIxs], 'buy');
  // read confirmed base balance from raw account data (public RPC blocks indexed getTokenAccountBalance)
  const rawBal = async (ata) => { const a = await conn.getAccountInfo(ata, 'confirmed').catch(() => null); return a && a.data.length >= 72 ? a.data.readBigUInt64LE(64) : 0n; };
  const preBase = baseBalAtStart; let baseBal = 0n; for (let i = 0; i < 40; i++) { baseBal = (await rawBal(baseAta)) - preBase; if (baseBal > 0n) break; await new Promise((r) => setTimeout(r, 500)); }
  if (baseBal <= 0n) throw new Error('no base tokens after buy');
  const sellAmt = (baseBal * BigInt(sellFractionBps)) / 10000n;
  const sellState = await online.fetchSellState(mintPk, user.publicKey, baseProg, quotePk);
  const outQuote = getSellSolAmountFromTokenAmount({ global, feeConfig, mintSupply: sellState.bondingCurve.tokenTotalSupply, bondingCurve: sellState.bondingCurve, amount: new BN(sellAmt.toString()), quoteTransferFee: sellState.quoteTransferFee });
  const sellIxs = await PUMP_SDK.sellV2Instructions({ global, bondingCurveAccountInfo: sellState.bondingCurveAccountInfo, bondingCurve: sellState.bondingCurve, mint: mintPk, user: user.publicKey, amount: new BN(sellAmt.toString()), quoteAmount: outQuote, slippage, tokenProgram: baseProg, quoteTokenProgram: quoteProg });
  if (isWsol) sellIxs.push(createCloseAccountInstruction(quoteAta, user.publicKey, user.publicKey, [], quoteProg));
  const sellSig = await sendTx(conn, user, sellIxs, 'sell');
  const rec = { ts: new Date().toISOString(), player: user.publicKey.toBase58(), mint: mintPk.toBase58(), quoteMint: quotePk.toBase58(), quoteIn: quoteAtoms.toString(), tokensBought: tokensOut.toString(), baseBalanceBeforeSell: baseBal.toString(), tokensSold: sellAmt.toString(), expectedQuoteOut: outQuote.toString(), buySig, sellSig };
  saveReceipt(rec);
  return rec;
}

module.exports = { pumpBuySell, WSOL, RPC };

if (require.main === module) {
  (async () => {
    const mint = process.argv[2] || 'Dm4v2thXTmVjKZdexsTgmDcXtyXz4NBSzn8HAiLnV9s3'; // SENDIT WSOL
    const quoteAtoms = BigInt(process.argv[3] || '3000000'); // 0.003 SOL
    const idx = Number(process.argv[4] || 4);
    const players = JSON.parse(fs.readFileSync(path.join(STATE, 'mainnet_players.json'), 'utf8')).map((s) => Keypair.fromSecretKey(Uint8Array.from(s)));
    const user = players[idx];
    console.log('pump buy/sell player', idx, user.publicKey.toBase58(), 'mint', mint, 'quote', quoteAtoms.toString());
    const rec = await pumpBuySell({ user, mint, quoteAtoms });
    console.log(JSON.stringify(rec, null, 2));
  })().catch((e) => { console.error('FAIL', e.message || e); process.exit(1); });
}
