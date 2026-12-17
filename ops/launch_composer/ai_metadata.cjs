#!/usr/bin/env node
/** Autonomous AI metadata daemon for every toro compose launch.
 *  Uses the SDK's generic local generative-CLI discovery (discoverGenerativeCLIs) to pick any
 *  usable, non-local image-capable CLI (grok / hermes / codex ...), then has that CLI invent
 *  degen CT name + ticker + description AND generate the 1:1 mascot art via its image tool.
 *  Writes state/ai_metadata.json + ui/metadata/<mint>.json/.jpg for reindex to serve.
 *  Usage: node ai_metadata.cjs [--once] [--limit=N] [--mint=<mint>] [--interval=60000] */
process.env.NODE_PATH = process.env.NODE_PATH || '/Users/stacc/.gemini/antigravity/scratch/kash-longtail-stack/ops/pump-sdk-deps/node_modules';
require('module').Module._initPaths();
const fs = require('fs'), path = require('path'), { spawnSync } = require('child_process');
const SDK = require('./sdk-js/index.cjs');
const BASE = __dirname, STATE = path.join(BASE, 'state'), AI_DIR = path.join(STATE, 'ai_art'), META_DIR = path.join(BASE, 'ui', 'metadata');
fs.mkdirSync(AI_DIR, { recursive: true }); fs.mkdirSync(META_DIR, { recursive: true });
const AI_META_PATH = path.join(STATE, 'ai_metadata.json');
const LOG = path.join(STATE, 'ai_metadata.log');
const args = process.argv.slice(2); const arg = (k, d = null) => { const a = args.find((x) => x.startsWith('--' + k + '=')); return a ? a.split('=').slice(1).join('=') : d; };
const once = args.includes('--once'); const limit = Number(arg('limit', once ? 1 : 0)); const wantMint = arg('mint'); const interval = Number(arg('interval', 45000));
function log(m) { const l = `${new Date().toISOString()} [ai-meta] ${m}`; fs.appendFileSync(LOG, l + '\n'); console.log(l); }
function loadJson(p, d) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return d; } }
function saveAiMeta(m) { fs.writeFileSync(AI_META_PATH + '.tmp', JSON.stringify(m, null, 2)); fs.renameSync(AI_META_PATH + '.tmp', AI_META_PATH); }
function pickImageCLI() {
  const clis = SDK.discoverGenerativeCLIs().filter((c) => c.usable && c.capabilities.image && !c.capabilities.local);
  const pref = clis.find((c) => c.adapter === 'grok') || clis.find((c) => c.adapter === 'hermes') || clis.find((c) => c.adapter === 'codex');
  if (!pref) throw new Error('no usable non-local image-capable generative CLI discovered');
  return pref;
}
function runCLI(cli, prompt, timeoutMs = 200000) {
  let a;
  if (cli.adapter === 'grok') a = ['--always-approve', '-p', prompt];
  else if (cli.adapter === 'hermes') a = ['--yolo', '-z', prompt];
  else if (cli.adapter === 'codex') a = ['exec', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', prompt];
  else throw new Error('no non-interactive adapter for ' + cli.id);
  return spawnSync(cli.path, a, { cwd: AI_DIR, encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 8 * 1024 * 1024 });
}
function parseMetaJson(text) {
  const matches = [...String(text || '').matchAll(/\{[\s\S]*?\}/g)].map((m) => m[0]);
  for (let i = matches.length - 1; i >= 0; i--) { try { const j = JSON.parse(matches[i]); if (j && j.name && j.symbol) return j; } catch (_) {} }
  return null;
}
function findNewestImage(sinceMs) {
  let best = null; for (const d of [AI_DIR]) { try { for (const f of fs.readdirSync(d)) { if (!/\.(png|jpe?g|webp)$/i.test(f)) continue; const p = path.join(d, f); const st = fs.statSync(p); if (st.mtimeMs >= sinceMs - 5000 && (!best || st.mtimeMs > best.mtimeMs)) best = { path: p, mtime: st.mtimeMs }; } } catch (_) {} }
  return best ? best.path : null;
}
function ensureExt(dstBase, srcPath) {
  const b = fs.readFileSync(srcPath); let ext = '.jpg';
  if (b[0] === 0x89 && b[1] === 0x50) ext = '.png'; else if (b.slice(8, 12).toString() === 'WEBP') ext = '.webp'; else if (b.slice(0, 4).toString() === 'GIF8') ext = '.gif';
  const dst = dstBase + ext; fs.copyFileSync(srcPath, dst); return ext;
}
const padNames = { 'pump.fun': 'pump.fun create_v2', 'composer': 'toro compose Kingmaker cascade' };
async function nextLaunch(aiMeta) {
  const reindex = loadJson(path.join(STATE, 'reindex.json'), { launches: [] });
  const all = (reindex.launches || []).filter((l) => !aiMeta[l.mint]);
  if (wantMint) return all.find((l) => l.mint === wantMint) || null;
  return all[0] || null;
}
async function generateFor(l) {
  const cli = pickImageCLI();
  const outImage = path.join(AI_DIR, l.mint + '.jpg');
  try { fs.unlinkSync(outImage); } catch (_) {}
  const started = Date.now();
  const hint = l.pad === 'pump.fun' ? `launched on pump.fun create_v2 through toro compose (quote ${l.quoteSymbol || 'SOL'})` : `launched through toro compose and exploded into an Orca Kingmaker pool (quote ${l.quoteSymbol || 'WIRE'}, 600bp cascade, locked creator + stacc LP, fees → buyback burn)`;
  const prompt = `You are the autonomous degen crypto-twitter metadata engine for a real Solana mainnet coin. Mint: ${l.mint}. Context: ${hint}. Existing ticker hint: ${l.sym}. Invent fresh, memeable degen crypto-twitter metadata for this coin: a name (max 20 chars), a ticker (3-6 uppercase letters), a punchy 1-2 sentence description in degen CT voice, and an image concept. Then use your GenerateImage tool to generate ONE square 1:1 crypto-twitter profile-picture quality illustration of that mascot/concept: bold iconic character or object, high contrast neon/dark palette, crisp sticker or 3D render energy, eye-catching, NO text, NO letters, NO watermarks. After generating, copy the image file to exactly this path: ${outImage} (use cp; JPEG or PNG content both fine). Reply with ONLY one JSON object on the last line: {"name":"...","symbol":"...","description":"...","image_prompt":"..."}`;
  const r = runCLI(cli, prompt);
  const stdout = (r.stdout || '') + '\n' + (r.stderr || '');
  const meta = parseMetaJson(stdout);
  let imgPath = fs.existsSync(outImage) ? outImage : findNewestImage(started);
  if (!imgPath) return { ok: false, error: 'no image saved by ' + cli.id + ' :: ' + stdout.slice(-300) };
  if (imgPath !== outImage) { try { fs.copyFileSync(imgPath, outImage); } catch (_) {} }
  if (!meta) return { ok: false, error: 'no metadata JSON parsed from ' + cli.id + ' output :: ' + stdout.slice(-300) };
  // normalize + save
  const name = String(meta.name).slice(0, 32), symbol = String(meta.symbol).replace(/[^A-Za-z0-9]/g, '').slice(0, 8).toUpperCase() || 'COIN';
  const ext = ensureExt(path.join(META_DIR, l.mint), outImage);
  const imageUrl = `https://nash.trading/metadata/${l.mint}${ext}`;
  const record = { ts: new Date().toISOString(), mint: l.mint, name, symbol, description: String(meta.description || '').slice(0, 280), image_prompt: String(meta.image_prompt || '').slice(0, 400), imageFile: path.basename(path.join(META_DIR, l.mint + ext)), imageUrl, cli: cli.id, cliPath: cli.path, route: l.route, originalSymbol: l.sym, originalName: l.name };
  const aiMeta = loadJson(AI_META_PATH, {}); aiMeta[l.mint] = record; saveAiMeta(aiMeta);
  const metaJson = { name, symbol, description: record.description, image: imageUrl, external_url: `https://solscan.io/token/${l.mint}`, attributes: [{ trait_type: 'program', value: SDK.PROGRAM_ID.toBase58() }, { trait_type: 'launchpad', value: padNames[l.pad] || l.pad }, { trait_type: 'quote', value: l.quoteSymbol || l.quote }, { trait_type: 'route', value: l.route }, { trait_type: 'ai_generated', value: 'true' }, { trait_type: 'ai_cli', value: cli.id }, { trait_type: 'ai_model_session', value: (new Date()).toISOString() }], ai_generated: true, ai_cli: cli.id, ai_prompt: record.image_prompt };
  fs.writeFileSync(path.join(META_DIR, l.mint + '.json'), JSON.stringify(metaJson, null, 2));
  try { fs.writeFileSync(path.join(STATE, 'generated_metadata', (l.sym || symbol) + '.ai.json'), JSON.stringify(metaJson, null, 2)); } catch (_) {}
  return { ok: true, name, symbol, ext, cli: cli.id, ms: Date.now() - started };
}
(async () => {
  for (;;) {
    const aiMeta = loadJson(AI_META_PATH, {});
    let done = 0;
    while (true) {
      if (limit && done >= limit) break;
      const l = await nextLaunch(aiMeta);
      if (!l) break;
      try {
        log(`generating ${l.sym} ${l.mint.slice(0, 8)} via discovered CLI…`);
        const r = await generateFor(l);
        if (r.ok) { log(`OK ${r.symbol} "${r.name}" (${r.ext}) via ${r.cli} in ${r.ms}ms → ${l.mint.slice(0, 8)}`); aiMeta[l.mint] = loadJson(AI_META_PATH, {})[l.mint]; done++; }
        else { log(`FAIL ${l.mint.slice(0, 8)}: ${r.error}`); await new Promise((res) => setTimeout(res, 3000)); }
      } catch (e) { log(`ERR ${l.mint.slice(0, 8)}: ${String(e.message || e).slice(0, 300)}`); await new Promise((res) => setTimeout(res, 3000)); }
    }
    if (once) break;
    await new Promise((res) => setTimeout(res, interval));
  }
})();
