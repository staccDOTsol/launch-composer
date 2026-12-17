#!/usr/bin/env node
/** Option A composer-route launch lane:
 *  - creates a fresh SPL base mint (6 decimals)
 *  - launches a real toro compose Route quoted in WIRE (CENTRAL, 6dp) or toroSOL (9dp)
 *  - records the new route in state/composer_launches.json so the launch loop can
 *    immediately invoke orca_pool_spawner with the exact new route (no waiting for reindex).
 *  Usage: node composer_launch.cjs [count]
 *  Env: COMPOSER_QUOTE=WIRE|TOROSOL to force quote; default alternates WIRE/toroSOL per mint.
 */
process.env.UAT_RPC = process.env.UAT_RPC || 'https://solana-rpc.publicnode.com';
process.env.UAT_PAYER = process.env.UAT_PAYER || process.env.COMPOSER_PAYER || '/Users/stacc/.config/holoio/spawner_player.json';
process.env.NODE_PATH = process.env.NODE_PATH || '/Users/stacc/.gemini/antigravity/scratch/kash-longtail-stack/ops/pump-sdk-deps/node_modules';
require('module').Module._initPaths();
const fs = require('fs'), path = require('path');
const L = require('./uat_lib.cjs');
const STATE = path.join(__dirname, 'state');
const RECEIPTS = path.join(STATE, 'composer_launches.json');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (m) => console.log(`${new Date().toISOString()} [composer] ${m}`);

async function waitAcc(pk, pred = null, ms = 20000) {
  const end = Date.now() + ms; let a = null;
  while (Date.now() < end) {
    a = await L.getAccount(pk).catch(() => null);
    if (a && (!pred || pred(a))) return a;
    await sleep(350);
  }
  return a;
}

(async () => {
  const N = Math.max(1, Number(process.argv[2] || 1));
  const forced = String(process.env.COMPOSER_QUOTE || '').toUpperCase();
  const creator = L.payer;
  const playerSol = await L.conn.getBalance(creator.publicKey).catch(() => 0);
  if (playerSol < 50_000_000) throw new Error(`composer payer SOL low ${playerSol / 1e9}`);
  const launches = [];
  for (let i = 0; i < N; i++) {
    const quoteKind = forced === 'WIRE' || forced === 'TOROSOL' ? forced : (i % 2 === 0 ? 'WIRE' : 'TOROSOL');
    const quoteMint = quoteKind === 'WIRE' ? L.CENTRAL : L.TOROSOL;
    const quoteDecimals = quoteKind === 'WIRE' ? 6 : 9;
    const mintKp = await L.createTestMint(6);
    const mint = mintKp.publicKey;
    const route = L.routePda(mint)[0];
    const ix = L.IX.launchRouteQuote({
      creator,
      baseMint: mint,
      venue: 2,
      baseDecimals: 6,
      quoteMint,
      quoteDecimals,
      secondaryQuoteDecimals: 9,
      buyback: 3000,
      back: 2000,
      graphExtend: 2000,
      lpAdd: 2000,
      bounty: 500,
      treasury: 500,
      backTo: creator.publicKey,
    });
    let sig = null, lastErr = null;
    for (let attempt = 0; attempt < 3 && !sig; attempt++) {
      try {
        sig = await L.sendIxs([ix], [], `composer launch ${quoteKind}`);
      } catch (e) {
        lastErr = e;
        const m = String(e.message || e);
        if (/already in use|already exists|simulation failed|custom program error/i.test(m)) break;
        await sleep(700);
      }
    }
    if (!sig) throw lastErr || new Error('launch failed');
    const routeAcc = await waitAcc(route, (a) => {
      try { return L.RouteSchema.read(a.data).base_mint.equals(mint); } catch (_) { return false; }
    });
    if (!routeAcc) throw new Error('route account not confirmed ' + route.toBase58());
    const rd = L.RouteSchema.read(routeAcc.data);
    const sym = mint.toBase58().slice(0, 4).toUpperCase();
    const rec = {
      ts: new Date().toISOString(),
      id: 'COMPOSER-' + sym,
      pad: 'composer',
      mint: mint.toBase58(),
      route: route.toBase58(),
      quote: quoteMint.toBase58(),
      quoteSymbol: quoteKind === 'WIRE' ? 'WIRE' : 'toroSOL',
      creator: creator.publicKey.toBase58(),
      sig,
      slot: Number(rd.launchSlot || 0),
      sym,
    };
    launches.push(rec);
    log(`COMPOSER_LAUNCH ${JSON.stringify(rec)}`);
  }
  // lock-serialized append to state/composer_launches.json
  const lock = path.join(STATE, 'composer_launches.lock'); const t0 = Date.now(); let locked = false;
  while (!locked) {
    try { const fd = fs.openSync(lock, 'wx'); fs.writeSync(fd, String(process.pid)); fs.closeSync(fd); locked = true; }
    catch (e) { if (Date.now() - t0 > 60000) throw new Error('composer_launches lock timeout'); await sleep(250); }
  }
  try {
    let doc = { updatedAt: null, launches: [] };
    try { const cur = JSON.parse(fs.readFileSync(RECEIPTS, 'utf8')); if (cur && Array.isArray(cur.launches)) doc = cur; } catch (_) {}
    const byMint = new Map(doc.launches.map((x) => [x.mint, x]));
    for (const l of launches) byMint.set(l.mint, l);
    doc.launches = [...byMint.values()].slice(-500);
    doc.updatedAt = new Date().toISOString();
    const tmp = RECEIPTS + '.tmp.' + process.pid; fs.writeFileSync(tmp, JSON.stringify(doc, null, 2)); fs.renameSync(tmp, RECEIPTS);
  } finally { try { fs.unlinkSync(lock); } catch (_) {} }
  log(`done launches=${launches.length}`);
})().catch((e) => { console.error('FATAL ' + String(e.message || e)); process.exit(1); });
