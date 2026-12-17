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
const SDK = require('./sdk-js/index.cjs');
const { PublicKey, TransactionInstruction, SystemProgram, SYSVAR_RENT_PUBKEY } = require('@solana/web3.js');
const STATE = path.join(__dirname, 'state');
const UI_META = path.join(__dirname, 'ui', 'metadata');
const METAPLEX = new PublicKey('metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s');
const BLOB_UPLOAD_BASE = process.env.BLOB_UPLOAD_BASE || 'https://84-32-248-55.sslip.io/blob';
function borshString(v) { const b = Buffer.from(String(v || ''), 'utf8'); const len = Buffer.alloc(4); len.writeUInt32LE(b.length); return Buffer.concat([len, b]); }
function metadataPda(mint) { return PublicKey.findProgramAddressSync([Buffer.from('metadata'), METAPLEX.toBuffer(), mint.toBuffer()], METAPLEX)[0]; }
async function blobPut(key, body, ct, token) { const r = await fetch(`${BLOB_UPLOAD_BASE}/${key}`, { method: 'PUT', headers: { 'x-blob-token': token, 'content-type': ct }, body }); if (!r.ok) throw new Error(`blob PUT ${key} ${r.status}: ${(await r.text()).slice(0, 120)}`); return r.json().catch(() => ({})); }
async function hostAiMetadata(mint, quoteKind) {
  const perDir = path.join(STATE, 'ai_meta_tmp', mint.toBase58());
  fs.mkdirSync(perDir, { recursive: true });
  const rec = SDK.generateTokenMetadata({
    mint: mint.toBase58(),
    outDir: perDir,
    publicBase: 'https://live.nash.trading/blob',
    concept: `degen Solana launch on toro compose direct route, quote ${quoteKind}, locked creator + stacc LP cascade, real Orca Kingmaker pool`,
  });
  fs.mkdirSync(UI_META, { recursive: true });
  fs.copyFileSync(path.join(perDir, mint.toBase58() + '.json'), path.join(UI_META, mint.toBase58() + '.json'));
  let imgPath = null;
  if (rec.imageFile) { imgPath = path.join(perDir, rec.imageFile); fs.copyFileSync(imgPath, path.join(UI_META, rec.imageFile)); }
  let blobTok = ''; try { blobTok = fs.readFileSync(path.join(STATE, 'blob_token.txt'), 'utf8').trim(); } catch (_) {}
  if (imgPath) {
    const imgBuf = fs.readFileSync(imgPath); const ext = path.extname(rec.imageFile).toLowerCase();
    const imgCt = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
    await blobPut(rec.imageFile, imgBuf, imgCt, blobTok);
  }
  const metaRecord = {
    name: rec.name,
    symbol: rec.symbol,
    description: rec.description,
    image: rec.image,
    external_url: rec.external_url,
    attributes: rec.attributes,
    ai_generated: true,
    ai_cli: rec.ai_cli,
    ai_image_prompt: rec.ai_image_prompt || '',
    mint: mint.toBase58(),
  };
  await blobPut(mint.toBase58() + '.json', Buffer.from(JSON.stringify(metaRecord, null, 2)), 'application/json', blobTok);
  let ok = false;
  for (let att = 0; att < 15; att++) {
    try {
      const [r1, r2] = await Promise.all([fetch(rec.metadataUrl + '?t=' + Date.now()), fetch(rec.imageUrl + '?t=' + Date.now())]);
      if (r1.ok && r2.ok) { ok = true; break; }
    } catch (_) {}
    await sleep(600);
  }
  if (!ok) throw new Error('hosted AI metadata not 200');
  return {
    name: String(rec.name || 'Toro Coin').slice(0, 32),
    symbol: String(rec.symbol || mint.toBase58().slice(0, 4)).replace(/[^A-Za-z0-9]/g, '').slice(0, 10).toUpperCase() || 'COIN',
    uri: `https://live.nash.trading/blob/${mint.toBase58()}.json`,
    imageUrl: rec.image,
    aiCli: rec.ai_cli,
  };
}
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
    let hostedMeta = null;
    try {
      hostedMeta = await hostAiMetadata(mint, quoteKind);
      log(`META ${hostedMeta.symbol} name="${hostedMeta.name}" image=${hostedMeta.imageUrl} via ${hostedMeta.aiCli}`);
    } catch (e) {
      log(`META_WARN ${mint.toBase58().slice(0, 8)} ${String(e.message || e).slice(0, 300)}`);
    }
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
    if (hostedMeta) {
      try {
        const mPda = metadataPda(mint);
        const data = Buffer.concat([
          Buffer.from([33]),
          borshString(hostedMeta.name),
          borshString(hostedMeta.symbol),
          borshString(hostedMeta.uri),
          Buffer.from([0, 0]),
          Buffer.from([0]),
          Buffer.from([0]),
          Buffer.from([0]),
          Buffer.from([1]),
          Buffer.from([0]),
        ]);
        const ixMeta = new TransactionInstruction({
          programId: METAPLEX,
          keys: [
            { pubkey: mPda, isSigner: false, isWritable: true },
            { pubkey: mint, isSigner: false, isWritable: false },
            { pubkey: creator.publicKey, isSigner: true, isWritable: false },
            { pubkey: creator.publicKey, isSigner: true, isWritable: true },
            { pubkey: creator.publicKey, isSigner: false, isWritable: false },
            { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
            { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
          ],
          data,
        });
        const msig = await L.sendIxs([ixMeta], [], `metadata ${hostedMeta.symbol}`);
        log(`META_ONCHAIN ${hostedMeta.symbol} pda=${mPda.toBase58()} sig=${msig.slice(0, 12)}`);
      } catch (e) {
        log(`META_ONCHAIN_WARN ${mint.toBase58().slice(0, 8)} ${String(e.message || e).slice(0, 300)}`);
      }
    }
    const rd = L.RouteSchema.read(routeAcc.data);
    const sym = hostedMeta ? hostedMeta.symbol : mint.toBase58().slice(0, 4).toUpperCase();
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
      name: hostedMeta ? hostedMeta.name : null,
      imageUrl: hostedMeta ? hostedMeta.imageUrl : null,
      metadataUri: hostedMeta ? hostedMeta.uri : null,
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
