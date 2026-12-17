#!/usr/bin/env node
/** E2E pump creator-fee claim (composer collect_fees kind=0) + pump-route crank_fees buyback/burn.
 *  Usage: node pump_fee_crank_test.cjs <MINT>   (defaults to SENDIT) */
process.env.NODE_PATH = process.env.NODE_PATH || '/Users/stacc/.gemini/antigravity/scratch/kash-longtail-stack/ops/pump-sdk-deps/node_modules';
require('module').Module._initPaths();
const fs = require('fs'); const path = require('path');
const L = require('./uat_lib.cjs'); const SDK = require('./sdk-js/index.cjs');
const { createRequire } = require('module'); const req = createRequire('/Users/stacc/.gemini/antigravity/scratch/kash-longtail-stack/ops/pump-sdk-deps/package.json');
const { PublicKey, Connection, SystemProgram } = req('@solana/web3.js');
const { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID } = req('@solana/spl-token');
const pump = req('@pump-fun/pump-sdk');
const conn = new Connection(process.env.UAT_RPC || 'https://solana-rpc.publicnode.com', 'confirmed');
const WSOL = new PublicKey('So11111111111111111111111111111111111111112');
const PUMP_PROGRAM = new PublicKey('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function rawWsol(ata) { const a = await L.getAccount(ata).catch(() => null); return a && a.data && a.data.length >= 72 ? a.data.readBigUInt64LE(64) : 0n; }
async function main() {
  const mintStr = process.argv[2] || 'Dm4v2thXTmVjKZdexsTgmDcXtyXz4NBSzn8HAiLnV9s3';
  const mint = new PublicKey(mintStr);
  const mintAcc = await L.getAccount(mint); const baseProg = mintAcc.owner;
  const route = SDK.routePda(mint)[0]; const creatorAuth = SDK.creatorAuthPda(mint)[0];
  const routeData = L.RouteSchema.read((await L.getAccount(route)).data);
  const config = L.ConfigSchema.read((await L.getAccount(L.configPda()[0])).data);
  console.log('mint', mintStr.slice(0, 8), 'baseProg', baseProg.toBase58().slice(0, 8), 'route', route.toBase58().slice(0, 8), 'backTo', routeData.back_to.toBase58().slice(0, 8), 'treasury', config.treasury.toBase58().slice(0, 8));
  // 1) init WSOL GraphVault if missing + ensure all WSOL token accounts exist
  const gv = SDK.graphVaultPda(WSOL)[0];
  const [pumpUser] = PublicKey.findProgramAddressSync([Buffer.from('pump-user'), mint.toBuffer()], new PublicKey('GW9GbUmt39QZ7spBxMWAESjGcbZmJZccvTQ93gCBpD68'));
  if (!(await L.getAccount(gv))) { console.log('initializing WSOL GraphVault...'); await L.sendIxs([SDK.builders.initGraphVault({ payer: L.payer.publicKey, quoteMint: WSOL })], [], 'initGraphVault WSOL'); }
  const gvAta = await L.ensureAta(WSOL, gv, TOKEN_PROGRAM_ID);
  const treasuryAta = await L.ensureAta(WSOL, config.treasury, TOKEN_PROGRAM_ID);
  const crankerAta = await L.ensureAta(WSOL, L.payer.publicKey, TOKEN_PROGRAM_ID);
  const backAta = await L.ensureAta(WSOL, routeData.back_to, TOKEN_PROGRAM_ID);
  const feeVault = await L.ensureAta(WSOL, route, TOKEN_PROGRAM_ID);
  const baseBuy = await L.ensureAta(mint, route, baseProg);
  const pumpUserBase = await L.ensureAta(mint, pumpUser, baseProg);
  const pumpUserQuote = await L.ensureAta(WSOL, pumpUser, TOKEN_PROGRAM_ID);
  { const puBal = await L.conn.getBalance(pumpUser).catch(() => 0); if (puBal < 2_000_000) { await L.sendIxs([SystemProgram.transfer({ fromPubkey: L.payer.publicKey, toPubkey: pumpUser, lamports: 5_000_000 - puBal })], [], 'fund pumpUser'); } }
  // Pump creator vault + its WSOL ATA
  const creatorVault = pump.creatorVaultPda(creatorAuth);
  const creatorVaultAta = getAssociatedTokenAddressSync(WSOL, creatorVault, true, TOKEN_PROGRAM_ID);
  const creatorTokenAta = getAssociatedTokenAddressSync(WSOL, creatorAuth, true, TOKEN_PROGRAM_ID);
  const cvAtaInfo = await L.getAccount(creatorVaultAta).catch(() => null);
  const ctAtaInfo = await L.getAccount(creatorTokenAta).catch(() => null);
  const preIxs = [];
  if (!cvAtaInfo) preIxs.push(createAssociatedTokenAccountIdempotentInstruction(L.payer.publicKey, creatorVaultAta, creatorVault, WSOL, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID));
  if (!ctAtaInfo) preIxs.push(createAssociatedTokenAccountIdempotentInstruction(L.payer.publicKey, creatorTokenAta, creatorAuth, WSOL, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID));
  const cvInfo = await L.getAccount(creatorVault).catch(() => null);
  console.log('pump creatorVault', creatorVault.toBase58().slice(0, 8), 'lamports', (cvInfo ? cvInfo.lamports / 1e9 : 0).toFixed(5), 'wsolAta exists', !!cvAtaInfo, 'feeVault pre', await rawWsol(feeVault));
  if (preIxs.length) await L.sendIxs(preIxs, [], 'prep pump vault ATA');
  // 2) claim creator fees -> route fee vault
  const eventAuth = pump.PUMP_EVENT_AUTHORITY_PDA;
  const rem = [
    L.mk(creatorAuth, false, true), L.mk(creatorTokenAta, false, true), L.mk(creatorVault, false, true), L.mk(creatorVaultAta, false, true),
    L.mk(WSOL), L.mk(TOKEN_PROGRAM_ID), L.mk(ASSOCIATED_TOKEN_PROGRAM_ID), L.mk(SystemProgram.programId), L.mk(eventAuth), L.mk(PUMP_PROGRAM),
  ];
  const claimIx = SDK.builders.collectFees({ payer: L.payer.publicKey, baseMint: mint, kind: 0, quoteMint: WSOL, quoteFeeVault: feeVault, quoteTokenProgram: TOKEN_PROGRAM_ID, orcaProgram: L.ORCA, remaining: rem });
  let claimSig = null;
  try { claimSig = await L.sendIxs([claimIx], [], 'pump collect_fees kind0'); console.log('CLAIM OK sig', claimSig); }
  catch (e) { console.log('CLAIM ERR', String(e.message || e).slice(0, 900)); }
  const afterClaim = await rawWsol(feeVault);
  console.log('feeVault after claim', afterClaim.toString(), 'delta', (afterClaim - 0n).toString());
  // 3) crank_fees on pump route (buyback + burn)
  const bbRecipient = new PublicKey('5eHhjP8JaYkz83CWwvGU2uMUXefd3AazWGx4gpcuEEYD');
  const bc = pump.bondingCurvePda(mint);
  const rem14 = [
    L.mk(pump.GLOBAL_PDA), L.mk(bc, false, true), L.mk(getAssociatedTokenAddressSync(mint, bc, true, baseProg), false, true),
    L.mk(getAssociatedTokenAddressSync(WSOL, bc, true, TOKEN_PROGRAM_ID), false, true), L.mk(pump.userVolumeAccumulatorPda(pumpUser), false, true),
    L.mk(pump.PUMP_FEE_CONFIG_PDA), L.mk(bbRecipient, false, true), L.mk(SystemProgram.programId), L.mk(eventAuth), L.mk(PUMP_PROGRAM),
    L.mk(pumpUser, false, true), L.mk(pumpUserBase, false, true), L.mk(pumpUserQuote, false, true), L.mk(ASSOCIATED_TOKEN_PROGRAM_ID),
  ];
  const crankIx = L.IX.crankFees({ cranker: L.payer, baseMint: mint, quoteMint: WSOL, quoteTokenProgram: TOKEN_PROGRAM_ID, baseTokenProgram: baseProg, feeVault, backAta, crankerAta, graphVaultAta: gvAta, treasuryAta, baseBuybackVault: baseBuy, graphVault: gv, remaining: rem14, minTokensOut: 1n });
  let crankSig = null;
  try { crankSig = await L.sendIxs([crankIx], [], 'pump crank_fees'); console.log('CRANK OK sig', crankSig); }
  catch (e) { console.log('CRANK ERR', String(e.message || e).slice(0, 400)); console.log('CRANK LOGS', JSON.stringify((e.logs||[]).slice(-60))); }
  if (crankSig) {
    const r2 = L.RouteSchema.read((await L.getAccount(route)).data);
    console.log('route totals: fees', r2.total_fees.toString(), 'buyback', r2.total_buyback.toString(), 'bounty', r2.total_bounty.toString(), 'burned', r2.total_burned.toString(), 'buybacks', r2.buybacks.toString(), 'back', r2.total_back.toString(), 'graph', r2.total_graph.toString());
    console.log('wsol: feeVault', (await rawWsol(feeVault)).toString(), 'cranker', (await rawWsol(crankerAta)).toString(), 'back', (await rawWsol(backAta)).toString(), 'treasury', (await rawWsol(treasuryAta)).toString(), 'graph', (await rawWsol(gvAta)).toString());
  }
  fs.writeFileSync(path.join(__dirname, 'state', 'pump_fee_crank_receipt.json'), JSON.stringify({ ts: new Date().toISOString(), mint: mintStr, route: route.toBase58(), claimSig, crankSig }, null, 2));
}
main().catch((e) => { console.error('FAILED', String(e.message || e).slice(0, 2000)); process.exit(1); });
