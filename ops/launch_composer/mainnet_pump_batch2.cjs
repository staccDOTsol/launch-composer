#!/usr/bin/env node
/** Mainnet Pump batch 2 through launch_composer launch_pump_v2 (discrim 19):
 *  generate real metadata → public gist → 4 new launches by 4 player creators → real pre-bond
 *  buys + sells by our player daemons via pump_trade.pumpBuySell → check bonding curve complete
 *  state (post-bond path trades only if actually bonded). Writes state/mainnet_pump_batch2.json. */
process.env.UAT_RPC = process.env.UAT_RPC || 'https://solana-rpc.publicnode.com';
process.env.UAT_PAYER = process.env.UAT_PAYER || process.env.HOME + '/.config/holoio/vault.json';
const fs = require('fs'), path = require('path'), { execFileSync } = require('child_process');
const L = require('./uat_lib.cjs'); const P = require('./pump_helpers.cjs'); const { pumpBuySell, WSOL } = require('./pump_trade.cjs');
const { createRequire } = require('module');
const req = createRequire('/Users/stacc/.gemini/antigravity/scratch/kash-longtail-stack/ops/pump-sdk-deps/package.json');
const { Keypair, PublicKey, Transaction, ComputeBudgetProgram, SystemProgram } = req('@solana/web3.js');
const { OnlinePumpSdk } = req('@pump-fun/pump-sdk');
const { Connection } = req('@solana/web3.js');
const STATE = path.join(__dirname, 'state'), META_DIR = path.join(STATE, 'generated_metadata');
fs.mkdirSync(META_DIR, { recursive: true });
const results = [];
function rec(id, ok, detail) { results.push({ id, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${id} — ${detail}`); }
function genSvg(sym, name, seed) { let h = 2166136261; for (const c of seed) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619) >>> 0; } const pal = ['#c8ff3d', '#5ce1e6', '#ff5c7a', '#ffd166', '#b49cff', '#3ce08a']; const c1 = pal[h % 6], c2 = pal[(h >> 4) % 6]; return `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="470"><defs><radialGradient id="g" cx="18%" cy="12%"><stop offset="0" stop-color="${c1}"/><stop offset="1" stop-color="#07080b"/></radialGradient><radialGradient id="g2" cx="90%" cy="100%"><stop offset="0" stop-color="${c2}" stop-opacity=".85"/><stop offset="1" stop-color="#07080b" stop-opacity="0"/></radialGradient></defs><rect width="800" height="470" fill="#07080b"/><rect width="800" height="470" fill="url(#g)" opacity=".55"/><rect width="800" height="470" fill="url(#g2)"/><text x="42" y="70" fill="#fff" font-family="monospace" font-size="16" opacity=".65">toro compose · mainnet launch · generated metadata</text><text x="42" y="240" fill="#fff" font-family="Arial Black,Arial" font-weight="900" font-size="118">$${sym}</text><text x="44" y="292" fill="${c1}" font-family="monospace" font-size="26" font-weight="700">${name}</text><rect x="42" y="345" width="560" height="56" rx="14" fill="#fff" opacity=".1"/><text x="62" y="380" fill="#fff" font-family="monospace" font-size="18">launch_pump_v2 · CENTRAL first · toroSOL second · VRF/Nash</text></svg>`; }
async function waitSig(sig, ms = 60000) { const end = Date.now() + ms; while (Date.now() < end) { const r = await L.rpcCall('getSignatureStatuses', [[sig], { searchTransactionHistory: true }]).catch(() => ({ value: [null] })); const st = r.value && r.value[0]; if (st) { if (st.err) throw new Error('on-chain ' + JSON.stringify(st.err) + ' sig=' + sig); if (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized') return sig; } await L.sleep(400); } throw new Error('confirm timeout ' + sig); }
async function waitAcc(pk, pred = null, ms = 25000) { const end = Date.now() + ms; let a = null; while (Date.now() < end) { a = await L.getAccount(pk).catch(() => null); if (a && (!pred || pred(a))) return a; await L.sleep(400); } return a; }

(async () => {
  const players = JSON.parse(fs.readFileSync(path.join(STATE, 'mainnet_players.json'), 'utf8')).map((s) => Keypair.fromSecretKey(Uint8Array.from(s)));
  // top up players for launch rent + trading
  for (const [i, p] of players.entries()) {
    const bal = (await L.getAccount(p.publicKey))?.lamports || 0;
    if (bal < 400_000_000) { await L.sendIxs([SystemProgram.transfer({ fromPubkey: L.payer.publicKey, toPubkey: p.publicKey, lamports: 400_000_000 - bal })], [], `topup p${i}`); await L.sleep(500); }
  }
  const specs = [
    { idx: 0, name: 'Toro Dip', symbol: 'DIPR', file: 'DIPR.json', desc: 'Toro Dip — mainnet launch via toro compose launch_pump_v2; Kingmaker cascade + locked creator/stacc LP' },
    { idx: 1, name: 'Graph Cascade', symbol: 'CASC', file: 'CASC.json', desc: 'Graph Cascade — real Orca graph extension + fee split buyback burn launch' },
    { idx: 2, name: 'Kingmaker Bull', symbol: 'KMBL', file: 'KMBL.json', desc: 'Kingmaker Bull — 600bp Kingmaker fee cascade launch on Pump curves + Orca' },
    { idx: 3, name: 'Stacc Flow', symbol: 'STCF', file: 'STCF.json', desc: 'Stacc Flow — stacc dev LP floor 5%, buyback burn, permissionless crank economy' },
  ];
  // 1) generate metadata files + gist
  const files = [];
  for (const s of specs) {
    const svg = genSvg(s.symbol, s.name, s.symbol + s.name + Date.now());
    const image = 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64');
    const meta = { name: s.name, symbol: s.symbol, description: s.desc, image, external_url: 'https://nash-trading.jarettrsdunn.workers.dev', attributes: [{ trait_type: 'program', value: 'GW9GbUmt39QZ7spBxMWAESjGcbZmJZccvTQ93gCBpD68' }, { trait_type: 'launchpad', value: 'pump.fun create_v2 via launch_composer' }, { trait_type: 'quote_policy', value: 'CENTRAL → toroSOL → VRF/Nash' }, { trait_type: 'dev_lp_floor_bps', value: '500' }], generated_at: new Date().toISOString() };
    fs.writeFileSync(path.join(META_DIR, s.file), JSON.stringify(meta, null, 2));
    fs.writeFileSync(path.join(META_DIR, s.file.replace('.json', '.svg')), svg);
    files.push(path.join(META_DIR, s.file));
  }
  let gistRaw = null;
  try {
    const out = execFileSync('gh', ['gist', 'create', ...files, '--desc', 'toro compose mainnet Pump batch 2 generated metadata'], { encoding: 'utf8' });
    const url = (out.match(/https:\/\/gist\.github\.com\/\S+/) || [])[0];
    if (!url) throw new Error('no gist url: ' + out);
    const id = url.split('/').pop();
    const user = execFileSync('gh', ['api', 'user', '--jq', '.login'], { encoding: 'utf8' }).trim();
    gistRaw = `https://gist.githubusercontent.com/${user}/${id}/raw/`;
    fs.writeFileSync(path.join(STATE, 'metadata_gist_batch2.txt'), url + '\n' + gistRaw);
    rec('META-gist', true, `url=${url} raw=${gistRaw}`);
  } catch (e) { rec('META-gist', false, String(e.message || e).slice(0, 300)); throw e; }

  const conn = new Connection(process.env.UAT_RPC, 'confirmed'); const online = new OnlinePumpSdk(conn);
  const launches = [];
  for (const s of specs) {
    const player = players[s.idx]; const mint = Keypair.generate(); const uri = gistRaw + s.file;
    try {
      const b = await P.buildLaunchPumpV2Ix({ player: player.publicKey, mint: mint.publicKey, name: s.name, symbol: s.symbol, uri, quoteMint: WSOL, quoteTokenProgram: P.TOKEN });
      const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 650_000 }), b.ix);
      tx.feePayer = player.publicKey; tx.recentBlockhash = (await L.rpcCall('getLatestBlockhash', [{ commitment: 'confirmed' }])).value.blockhash; tx.sign(player, mint);
      const sim = await conn.simulateTransaction(tx);
      if (sim.value.err) throw new Error('sim err ' + JSON.stringify(sim.value.err) + ' logs ' + (sim.value.logs || []).slice(-8).join(' | ').slice(0, 900));
      const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 3 }); await waitSig(sig);
      const routeAcc = await waitAcc(L.routePda(mint.publicKey)[0], (a) => a && a.data.length === 400);
      if (!routeAcc) throw new Error('route account missing after launch');
      const l = { id: `PUMP2-${s.symbol}`, name: s.name, symbol: s.symbol, mint: mint.publicKey.toBase58(), quoteMint: WSOL.toBase58(), creator: player.publicKey.toBase58(), route: L.routePda(mint.publicKey)[0].toBase58(), uri, file: s.file, tx: sig, ts: new Date().toISOString() };
      launches.push(l);
      rec(l.id, true, `mint=${l.mint.slice(0, 8)} route=${l.route.slice(0, 8)} creator=${l.creator.slice(0, 8)} tx=${sig.slice(0, 12)} uri=${s.file}`);
    } catch (e) { rec(`PUMP2-${s.symbol}`, false, String(e.message || e).slice(0, 1500)); }
  }
  // 2) real pre-bond (and post-bond if complete) buys/sells via pump_trade.pumpBuySell
  const tradeResults = [];
  for (const [i, l] of launches.entries()) {
    const trader = players[(i + 1) % players.length === l.creator ? (i + 2) % players.length : (i + 1) % players.length];
    try {
      const st0 = await online.fetchBuyState(new PublicKey(l.mint), trader.publicKey, P.TOKEN, WSOL).catch(() => null);
      const completeBefore = !!(st0 && st0.bondingCurve && (st0.bondingCurve.complete || st0.bondingCurve.isComplete));
      const trade = await pumpBuySell({ user: trader, mint: l.mint, quoteMint: WSOL, quoteAtoms: 1_500_000n, slippage: 25 });
      const st1 = await online.fetchBuyState(new PublicKey(l.mint), trader.publicKey, P.TOKEN, WSOL).catch(() => null);
      const completeAfter = !!(st1 && st1.bondingCurve && (st1.bondingCurve.complete || st1.bondingCurve.isComplete));
      const t = { id: `TRADE-${l.symbol}`, ok: true, actor: trader.publicKey.toBase58(), mint: l.mint, preBond: !completeBefore, bondedAfter: completeAfter, trade };
      tradeResults.push(t); rec(t.id, true, `actor=${t.actor.slice(0, 8)} quoteIn=${trade.quoteIn} tokensBought=${trade.tokensBought} quoteOut=${trade.expectedQuoteOut} buy=${trade.buySig.slice(0, 10)} sell=${trade.sellSig.slice(0, 10)} bonded=${completeAfter}`);
    } catch (e) {
      const t = { id: `TRADE-${l.symbol}`, ok: false, error: String(e.message || e).slice(0, 800) }; tradeResults.push(t); rec(t.id, false, t.error.slice(0, 900));
    }
  }
  // 3) append real launches to mainnet_pump_launches.json for reindex/UI
  try {
    const pj = JSON.parse(fs.readFileSync(path.join(STATE, 'mainnet_pump_launches.json'), 'utf8'));
    const byMint = new Map((pj.launches || []).map((x) => [x.mint, x]));
    for (const l of launches) {
      const existing = byMint.get(l.mint) || {};
      byMint.set(l.mint, { ...existing, mint: l.mint, name: l.name, symbol: l.symbol, quoteMint: l.quoteMint, creator: l.creator, route: l.route, uri: l.uri, tx: l.tx, file: l.file, batch: 2 });
    }
    pj.launches = [...byMint.values()]; pj.updatedAt = new Date().toISOString();
    fs.writeFileSync(path.join(STATE, 'mainnet_pump_launches.json'), JSON.stringify(pj, null, 2));
  } catch (e) { console.log('warn update pump launches json', e.message); }
  const passed = results.filter((x) => x.ok).length, failed = results.length - passed;
  console.log(`\n=== PUMP BATCH 2 SUMMARY: ${passed} passed, ${failed} failed ===`);
  fs.writeFileSync(path.join(STATE, 'mainnet_pump_batch2.json'), JSON.stringify({ ts: new Date().toISOString(), passed, failed, results, launches, trades: tradeResults }, null, 2));
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('FATAL', e.message || e); process.exit(1); });
