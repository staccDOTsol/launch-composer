#!/usr/bin/env node
/** Mainnet Pump create_v2 custom-quote launches through launch_composer launch_pump_v2 (discrim 19).
 * Uses 5 funded players as creators, real gist-hosted generated metadata, real Pump program.
 * Executes supported quotes (WSOL, USDC); probes CENTRAL/toroSOL and records Pump UnsupportedQuoteMint.
 */
process.env.UAT_RPC = process.env.UAT_RPC || 'https://solana-rpc.publicnode.com';
process.env.UAT_PAYER = process.env.UAT_PAYER || process.env.HOME + '/.config/holoio/vault.json';
const fs = require('fs'), path = require('path');
const L = require('./uat_lib.cjs');
const P = require('./pump_helpers.cjs');
const { Keypair, PublicKey, Transaction, ComputeBudgetProgram, SystemProgram } = require('/Users/stacc/.gemini/antigravity/scratch/kash-longtail-stack/ops/pump-sdk-deps/node_modules/@solana/web3.js');
const STATE = path.join(__dirname, 'state');
const GIST = 'https://gist.githubusercontent.com/staccDOTsol/4419a972552753885b39bf7bd8cbebc1/raw/';
const results = []; function rec(id, ok, detail) { results.push({ id, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${id} — ${detail}`); }

async function waitAcc(pk, pred = null, ms = 20000) { const end = Date.now() + ms; let a = null; while (Date.now() < end) { a = await L.getAccount(pk).catch(() => null); if (a && (!pred || pred(a))) return a; await L.sleep(450); } return a; }

async function buildAndSimOrSend({ player, mint, name, symbol, uri, quoteMint, quoteTokenProgram, doSend }) {
  const b = await P.buildLaunchPumpV2Ix({ player: player.publicKey, mint: mint.publicKey, name, symbol, uri, quoteMint, quoteTokenProgram });
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), b.ix);
  tx.feePayer = player.publicKey;
  tx.recentBlockhash = (await L.rpcCall('getLatestBlockhash', [{ commitment: 'confirmed' }])).value.blockhash;
  tx.sign(player, mint);
  const raw = tx.serialize();
  if (raw.length > 1232) throw new Error('tx too large ' + raw.length);
  const sim = await L.conn.simulateTransaction(tx);
  if (sim.value.err) return { err: sim.value.err, logs: sim.value.logs || [], b, simOnly: true };
  if (!doSend) return { err: null, logs: sim.value.logs || [], b, simOnly: true };
  const sig = await L.conn.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 3 });
  for (let i = 0; i < 150; i++) {
    const r = await L.rpcCall('getSignatureStatuses', [[sig], { searchTransactionHistory: true }]).catch(() => ({ value: [null] }));
    const st = r.value && r.value[0];
    if (st) { if (st.err) throw new Error('on-chain ' + JSON.stringify(st.err)); if (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized') return { err: null, sig, b, logs: sim.value.logs || [] }; }
    await L.sleep(300);
  }
  throw new Error('confirm timeout ' + sig);
}

(async () => {
  console.log('MAINNET PUMP launch_pump_v2 program', L.PROGRAM_ID.toBase58());
  const players = JSON.parse(fs.readFileSync(path.join(STATE, 'mainnet_players.json'), 'utf8')).map((s) => Keypair.fromSecretKey(Uint8Array.from(s)));
  // top up players as creators (Pump create_v2 pays mint/bonding curve/metadata/route rent)
  for (const p of players) {
    const bal = (await L.getAccount(p.publicKey))?.lamports || 0;
    if (bal < 220_000_000) await L.sendIxs([SystemProgram.transfer({ fromPubkey: L.payer.publicKey, toPubkey: p.publicKey, lamports: 220_000_000 - bal })], [], 'topup player');
  }
  const launches = [
    { idx: 0, name: 'Toro Sendit', symbol: 'SENDIT', file: 'SENDIT.json', quote: P.WSOL, tp: P.TOKEN, label: 'WSOL' },
    { idx: 1, name: 'Meteora Cat', symbol: 'METCAT', file: 'METCAT.json', quote: new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'), tp: P.TOKEN, label: 'USDC' },
    { idx: 2, name: 'Kingmaker Wif', symbol: 'KMWIF', file: 'KMWIF.json', quote: P.WSOL, tp: P.TOKEN, label: 'WSOL' },
    { idx: 3, name: 'PumpSwap Chad', symbol: 'CHADQ', file: 'CHADQ.json', quote: new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'), tp: P.TOKEN, label: 'USDC' },
  ];
  const out = [];
  for (const spec of launches) {
    const player = players[spec.idx];
    const mint = Keypair.generate();
    const uri = GIST + spec.file;
    try {
      const r = await buildAndSimOrSend({ player, mint, name: spec.name, symbol: spec.symbol, uri, quoteMint: spec.quote, quoteTokenProgram: spec.tp, doSend: true });
      if (r.err) throw new Error('sim err ' + JSON.stringify(r.err));
      const routeAcc = await waitAcc(r.b.route, (a) => { try { return L.RouteSchema.read(a.data).base_mint.equals(mint.publicKey); } catch (_) { return false; } });
      const routeData = L.RouteSchema.read(routeAcc.data);
      const mintAcc = await waitAcc(mint.publicKey, (a) => a.owner.equals(P.TOKEN22) && a.data.length >= 82);
      const bc = await L.pda([Buffer.from('bonding-curve'), mint.publicKey.toBuffer()], L.PUMP)[0];
      const bcAcc = await L.getAccount(bc);
      if (!routeData.creator.equals(player.publicKey) || routeData.venue !== 0 || !routeData.quote_mint.equals(spec.quote)) throw new Error('route mismatch');
      if (!routeData.creator_authority.equals(r.b.creatorAuthority)) throw new Error('creator auth mismatch');
      if (!mintAcc || !mintAcc.owner.equals(P.TOKEN22)) throw new Error('mint not created by Pump');
      if (!bcAcc || !bcAcc.owner.equals(L.PUMP)) throw new Error('bonding curve missing');
      out.push({ symbol: spec.symbol, name: spec.name, quote: spec.label, quoteMint: spec.quote.toBase58(), mint: mint.publicKey.toBase58(), route: r.b.route.toBase58(), creator: player.publicKey.toBase58(), uri, sig: r.sig, bondingCurve: bc.toBase58() });
      rec(`PUMP-${spec.symbol}-${spec.label}`, true, `mint=${mint.publicKey.toBase58().slice(0, 8)} route=${r.b.route.toBase58().slice(0, 8)} creator=${player.publicKey.toBase58().slice(0, 8)} sig=${r.sig.slice(0, 10)} uri=${spec.file}`);
    } catch (e) { rec(`PUMP-${spec.symbol}-${spec.label}`, false, String(e.message || e).slice(0, 320)); }
  }
  // Probe CENTRAL / toroSOL as Pump quotes (Pump program itself currently rejects with UnsupportedQuoteMint 6063)
  for (const [sym, qm, tp] of [['CENTRAL', new PublicKey('CafNJDCEJ1cBZzAt6gboYezTmW6RLE4bJr6NrVWopump'), P.TOKEN22], ['ToroSOL', new PublicKey('Gmd2K22WVRjhMH7eFfAWNa2y782zKSgHcgd8Gd457Mzt'), P.TOKEN22]]) {
    try {
      const r = await buildAndSimOrSend({ player: players[4], mint: Keypair.generate(), name: 'Probe ' + sym, symbol: 'PRB', uri: GIST + 'SENDIT.json', quoteMint: qm, quoteTokenProgram: tp, doSend: false });
      const txt = JSON.stringify(r.err || '') + '\n' + (r.logs || []).join('\n');
      rec(`PUMP-PROBE-${sym}`, !!r.err && (txt.includes('UnsupportedQuoteMint') || txt.includes('6063')), r.err ? `Pump rejected quote on-chain: UnsupportedQuoteMint (6063) — Pump QuoteControl currently allows SOL/USDC/pump coins only` : 'unexpectedly accepted');
    } catch (e) { rec(`PUMP-PROBE-${sym}`, false, String(e.message || e).slice(0, 240)); }
  }
  const passed = results.filter((x) => x.ok).length, failed = results.length - passed;
  console.log(`\n=== MAINNET PUMP LAUNCH SUMMARY: ${passed} passed, ${failed} failed (${results.length}) ===`);
  fs.writeFileSync(path.join(STATE, 'mainnet_pump_launches.json'), JSON.stringify({ ts: new Date().toISOString(), passed, failed, results, launches: out }, null, 2));
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
