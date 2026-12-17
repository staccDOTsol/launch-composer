// @staccdot/launch-composer-sdk — full Anchor v2 client + encoders (all 21 instructions).
const fs = require('fs');
const path = require('path');
const { PublicKey, TransactionInstruction, SystemProgram } = require('@solana/web3.js');
const IDL = JSON.parse(fs.readFileSync(path.join(__dirname, 'launch_composer.json'), 'utf8'));
const PROGRAM_ID = new PublicKey('GW9GbUmt39QZ7spBxMWAESjGcbZmJZccvTQ93gCBpD68');
const SYSTEM_PROGRAM_ID = SystemProgram.programId;
const RENT_SYSVAR = new PublicKey('SysvarRent111111111111111111111111111111111');
const MEMO_PROGRAM_ID = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
const CONSTANTS = Object.fromEntries((IDL.constants || []).map((c) => [c.name, c.value]));
const CENTRAL = new PublicKey(CONSTANTS.CENTRAL_TOKEN_MINT);
const TOROSOL = new PublicKey(CONSTANTS.TOROSOL_MINT);
const KINGMAKER = new PublicKey(CONSTANTS.ORCA_KINGMAKER_CONFIG);
const COLD = new PublicKey(CONSTANTS.ORCA_COLD_CONFIG);
const DEV_WALLET = new PublicKey(CONSTANTS.DEV_WALLET);
const ORCA = new PublicKey('whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc');
const PUMP = new PublicKey('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');
const PUMP_AMM = new PublicKey('pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA');
const SWITCHBOARD = new PublicKey('SBondMDrcV3K4kxZR1HNVT7osZxAHVHgYXL5Ze1oMUv');
const TOKEN = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const TOKEN22 = new PublicKey('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb');
const ATA = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
const WSOL = new PublicKey('So11111111111111111111111111111111111111112');
const USDC = new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
const DEFAULTS = new PublicKey(new Uint8Array(32));
const crypto = require('crypto');
// Quote policy (canonical):
// - Orca pool expansion: CENTRAL first for every launch exploding into Orca pools, toroSOL second,
//   then a quote selected by Nash/VRF seed from the eligible universe.
// - Pump: "if it can quote, do quote" — player/daemon strategy only: try the requested quote, let
//   Pump QuoteControl decide, fall back when rejected. The program and users accept any quote mint
//   with no restriction (launch_route_quote / launch_pump_v2 take arbitrary quote_mint pubkeys).
const VRF_QUOTE_UNIVERSE = [
  { key: 'CENTRAL', mint: 'CafNJDCEJ1cBZzAt6gboYezTmW6RLE4bJr6NrVWopump' },
  { key: 'TOROSOL', mint: 'Gmd2K22WVRjhMH7eFfAWNa2y782zKSgHcgd8Gd457Mzt' },
  { key: 'WSOL', mint: 'So11111111111111111111111111111111111111112' },
  { key: 'USDC', mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' },
];
const QUOTE_POLICY = {
  orca: [
    { order: 1, key: 'CENTRAL', mint: 'CafNJDCEJ1cBZzAt6gboYezTmW6RLE4bJr6NrVWopump', rule: 'first quote for every launch exploding into Orca pools' },
    { order: 2, key: 'TOROSOL', mint: 'Gmd2K22WVRjhMH7eFfAWNa2y782zKSgHcgd8Gd457Mzt', rule: 'second quote' },
    { order: 3, key: 'VRF_NASH_RANDOM', rule: 'sha256(seed || index) selects an eligible quote from VRF_QUOTE_UNIVERSE' },
  ],
  pump: { rule: 'if it can quote, do quote', scope: 'player/daemon launch strategy ONLY — program and users are unrestricted', candidates: VRF_QUOTE_UNIVERSE.map((q) => q.mint) },
  unrestricted: true,
  randomUniverse: VRF_QUOTE_UNIVERSE,
};
function selectOrcaQuote(index = 0, seed = null) {
  if (index === 0) return { key: 'CENTRAL', mint: VRF_QUOTE_UNIVERSE[0].mint, source: 'policy:first-orca-quote' };
  if (index === 1) return { key: 'TOROSOL', mint: VRF_QUOTE_UNIVERSE[1].mint, source: 'policy:second-orca-quote' };
  const seedBuf = Buffer.isBuffer(seed) ? seed : Buffer.from(seed || crypto.randomBytes(32));
  const d = crypto.createHash('sha256').update(seedBuf).update(Buffer.from([index & 0xff])).digest();
  const pick = VRF_QUOTE_UNIVERSE[d[0] % VRF_QUOTE_UNIVERSE.length];
  return { key: pick.key, mint: pick.mint, source: `policy:vrf-nash-random:idx=${index}:digest=${d.subarray(0, 4).toString('hex')}` };
}
function selectQuote({ requested, index = 0, seed = null } = {}) {
  if (requested && requested !== 'random') return { key: 'REQUESTED', mint: String(requested), source: 'explicit' };
  return selectOrcaQuote(index, seed);
}
function pumpQuotePlan({ requested, seed = null } = {}) {
  // "if it can quote, do quote": requested quote first (unless explicitly random), then policy order,
  // then VRF/Nash pick; caller tries each candidate on Pump create_v2 and stops on first accepted by QuoteControl.
  const base = requested && requested !== 'random' ? [{ key: 'REQUESTED', mint: String(requested), source: 'explicit' }] : [];
  const policy = [selectOrcaQuote(0, seed), selectOrcaQuote(1, seed), selectOrcaQuote(2, seed)];
  const seen = new Set(); const plan = [];
  for (const c of [...base, ...policy, ...VRF_QUOTE_UNIVERSE.map((q) => ({ key: q.key, mint: q.mint, source: 'fallback' }))]) {
    if (!seen.has(c.mint)) { seen.add(c.mint); plan.push(c); }
  }
  return { rule: QUOTE_POLICY.pump.rule, scope: QUOTE_POLICY.pump.scope, candidates: plan };
}

const u16le = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
const u32le = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
const u64le = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const u128le = (n) => { const v = BigInt(n); const b = Buffer.alloc(16); b.writeBigUInt64LE(v & ((1n << 64n) - 1n), 0); b.writeBigUInt64LE(v >> 64n, 8); return b; };
const borshString = (s) => { const b = Buffer.from(String(s), 'utf8'); return Buffer.concat([u32le(b.length), b]); };
const pk = (p) => (p instanceof PublicKey ? p : new PublicKey(p));
const pda = (seeds, programId = PROGRAM_ID) => PublicKey.findProgramAddressSync(seeds.map((s) => (typeof s === 'string' ? Buffer.from(s) : s instanceof PublicKey ? s.toBuffer() : Buffer.from(s))), programId);
const configPda = () => pda(['composer-config']);
const routePda = (baseMint) => pda(['route', pk(baseMint).toBuffer()]);
const creatorAuthPda = (baseMint) => pda(['creator', pk(baseMint).toBuffer()]);
const devAuthPda = (baseMint) => pda(['dev', pk(baseMint).toBuffer()]);
const graphVaultPda = (quoteMint) => pda(['graph-vault', pk(quoteMint).toBuffer()]);
const orcaAuthorityPda = () => pda(['orca-authority']);
const orcaFeePolicyPda = (whirlpool) => pda(['orca-fee-policy', pk(whirlpool).toBuffer()]);
const pumpUserPda = (baseMint) => pda(['pump-user', pk(baseMint).toBuffer()]);
const edgePda = (baseMint, quoteMint) => pda(['edge', pk(baseMint).toBuffer(), pk(quoteMint).toBuffer()]);
const randomnessPda = (requestKey) => pda(['randomness', pk(requestKey).toBuffer()]);
const mk = (pubkey, isSigner = false, isWritable = false) => ({ pubkey: pk(pubkey), isSigner, isWritable });
const ix = (name, disc, parts, keys) => new TransactionInstruction({ programId: PROGRAM_ID, keys, data: Buffer.concat([Buffer.from(Array.isArray(disc) ? disc : [disc]), ...parts]) });

// ---------- Generic local generative-AI CLI discovery (for ANY CLI/SDK user, not hardcoded to one machine) ----------
const CHILD = require('child_process');
const OS = require('os');
const KNOWN_AI_CLIS = {
  grok: { name: 'Grok Build CLI', text: true, image: true, video: true, adapter: 'grok', versionArgs: ['--version'], authPaths: ['~/.grok/auth.json'], imageHint: /GenerateImage|imagine/i },
  gork: { name: 'Grok Build CLI (gork alias)', text: true, image: true, video: true, adapter: 'grok', versionArgs: ['--version'], authPaths: ['~/.grok/auth.json'], imageHint: /GenerateImage|imagine/i },
  agent: { name: 'Grok Build CLI (agent alias)', text: true, image: true, video: true, adapter: 'grok', versionArgs: ['--version'], authPaths: ['~/.grok/auth.json'], imageHint: /GenerateImage|imagine/i },
  codex: { name: 'Codex CLI', text: true, image: true, adapter: 'codex', versionArgs: ['--version'], authPaths: ['~/.codex/auth.json'], imageHint: /image_gen|imagegen/i },
  claude: { name: 'Claude Code CLI', text: true, image: false, adapter: 'claude', versionArgs: ['--version'], authPaths: ['~/.claude/settings.json'] },
  goose: { name: 'Goose CLI', text: true, image: false, adapter: 'goose', versionArgs: ['--version'], authPaths: ['~/.config/goose/config.yaml'] },
  aichat: { name: 'aichat gateway CLI', text: true, image: false, adapter: 'aichat', versionArgs: ['--help'], authPaths: [] },
  hermes: { name: 'Hermes Agent CLI', text: true, image: true, video: true, adapter: 'hermes', versionArgs: ['--version'], authPaths: ['~/.hermes/auth.json', '~/.hermes/.env'], imageHint: /image_gen|Image Generation/i },
  divebar: { name: 'divebar provider CLI', text: true, image: false, adapter: 'divebar', versionArgs: ['--help'], authPaths: [] },
  'llama-diffusion-cli': { name: 'llama-diffusion-cli', text: false, image: true, local: true, adapter: 'llama-diffusion', versionArgs: ['--version'], authPaths: [] },
  ollama: { name: 'Ollama', text: true, image: false, local: true, adapter: 'ollama', versionArgs: ['--version'], authPaths: [] },
  'cursor-agent': { name: 'Cursor Agent CLI', text: true, image: false, adapter: 'cursor', versionArgs: ['--version'], authPaths: [] },
  opencode: { name: 'OpenCode CLI', text: true, image: false, adapter: 'opencode', versionArgs: ['--version'], authPaths: [] },
  aider: { name: 'Aider CLI', text: true, image: false, adapter: 'aider', versionArgs: ['--version'], authPaths: [] },
  gemini: { name: 'Gemini CLI', text: true, image: false, adapter: 'gemini', versionArgs: ['--version'], authPaths: [] },
  llama: { name: 'llama-cli', text: true, image: false, local: true, adapter: 'llama', versionArgs: ['--version'], authPaths: [] },
};
const DISCOVERY_NAME_RE = /(^|[-_.])(ai|agent|llm|claude|codex|grok|gork|goose|gemini|qwen|hermes|divebar|ollama|lmstudio|cursor|opencode|aider|amp|chatgpt|openai|imagegen|imagen|imagine|flux|diffus|mflux|comfy|draw|vision|replicate|fal|fabric|mods|llama)([-_.]|$)/i;
const CAP_IMAGE_RE = /image[_ -]?gen|generateimage|imagine|gpt-image|text-to-image|image generation|diffusion|flux|sdxl|dall-?e|--image|draw a picture/i;
const CAP_TEXT_RE = /prompt|chat|completion|llm|agent|model/i;
function whichAll(bin) {
  const dirs = [...new Set([...(process.env.PATH || '').split(path.delimiter), path.join(OS.homedir(), '.local/bin'), path.join(OS.homedir(), '.grok/bin'), '/opt/homebrew/bin', '/usr/local/bin'].filter(Boolean))];
  const out = [];
  for (const d of dirs) { try { const p = path.join(d, bin); const st = fs.statSync(p); if (st.isFile() || st.isSymbolicLink()) out.push(p); } catch (_) {} }
  return [...new Set(out)];
}
function probeExec(bin, args, timeoutMs = 2500) {
  try { const r = CHILD.spawnSync(bin, args || ['--version'], { encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'] }); return { ok: r.status === 0 || (r.stdout || r.stderr || '').length > 0, status: r.status, out: ((r.stdout || '') + '\n' + (r.stderr || '')).trim().slice(0, 500) }; } catch (e) { return { ok: false, status: -1, out: String(e.message || e).slice(0, 200) }; }
}
function discoverGenerativeCLIs(opts = {}) {
  const timeoutMs = opts.timeoutMs || 2500;
  const found = new Map();
  const dirs = [...new Set([...(process.env.PATH || '').split(path.delimiter), path.join(OS.homedir(), '.local/bin'), path.join(OS.homedir(), '.grok/bin'), '/opt/homebrew/bin', '/usr/local/bin', ...(opts.extraDirs || [])].filter(Boolean))];
  const names = new Set(Object.keys(KNOWN_AI_CLIS));
  for (const d of dirs) { try { for (const f of fs.readdirSync(d)) { if (names.has(f) || DISCOVERY_NAME_RE.test(f)) { try { const st = fs.statSync(path.join(d, f)); if (st.isFile() || st.isSymbolicLink()) names.add(f); } catch (_) {} } } } catch (_) {} }
  for (const name of names) {
    const paths = whichAll(name); if (!paths.length) continue;
    const real = (() => { try { return fs.realpathSync(paths[0]); } catch (_) { return paths[0]; } })();
    const key = real + '|' + name;
    if (found.has(key)) continue;
    const spec = KNOWN_AI_CLIS[name] || {};
    const v = probeExec(paths[0], spec.versionArgs || ['--version'], timeoutMs);
    const h = probeExec(paths[0], ['--help'], timeoutMs);
    const help = (v.out || '') + '\n' + (h.out || '');
    const imageCap = spec.image === true || CAP_IMAGE_RE.test(help) || (/imagine|imagegen/i.test(name));
    const textCap = spec.text !== false;
    const local = spec.local === true;
    let auth = 'not-required';
    if (spec.authPaths && spec.authPaths.length) {
      let present = false; for (const ap of spec.authPaths) { try { const p = ap.replace(/^~/, OS.homedir()); const st = fs.statSync(p); if (st.size > 2) present = true; } catch (_) {} }
      auth = present ? 'credentials-present' : 'login-missing';
    }
    const usable = !!v.ok && !(spec.authPaths && spec.authPaths.length && auth === 'login-missing');
    found.set(key, { id: name, name: spec.name || name, path: paths[0], realpath: real, version: (v.out || h.out || '').split('\n')[0].slice(0, 120), usable, auth, capabilities: { text: textCap, image: imageCap, video: spec.video === true, local }, adapter: spec.adapter || 'generic', known: !!KNOWN_AI_CLIS[name] });
  }
  return [...found.values()].sort((a, b) => Number(b.capabilities.image) - Number(a.capabilities.image) || Number(b.usable) - Number(a.usable) || a.id.localeCompare(b.id));
}
function generateImageWithCLI({ prompt, outPath, cliId = null, timeoutMs = 180000 } = {}) {
  const clis = discoverGenerativeCLIs();
  const pick = cliId ? clis.find((c) => c.id === cliId) : clis.find((c) => c.usable && c.capabilities.image && !c.capabilities.local);
  if (!pick) throw new Error('no usable image-capable generative CLI discovered');
  const full = `Use your image generation tool to generate ONE image for this prompt, then save/copy the generated image file to exactly this path: ${outPath}\nPrompt: ${prompt}\nReply with the saved path only.`;
  let args;
  if (pick.adapter === 'grok') args = ['--always-approve', '-p', full];
  else if (pick.adapter === 'hermes') args = ['--yolo', '-z', full];
  else if (pick.adapter === 'codex') args = ['exec', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', full];
  else throw new Error('no non-interactive image adapter for discovered CLI: ' + pick.id);
  const r = CHILD.spawnSync(pick.path, args, { encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'] });
  return { cli: pick.id, path: pick.path, status: r.status, stdout: (r.stdout || '').slice(-500), stderr: (r.stderr || '').slice(-300), saved: fs.existsSync(outPath) };
}
// ---------- Autonomous pre-launch generative metadata (name/symbol/desc/image BEFORE launch) ----------
function parseJsonBlock(text) { const ms=[...String(text||'').matchAll(/\{[\s\S]*?\}/g)].map(m=>m[0]); for(let i=ms.length-1;i>=0;i--){try{const j=JSON.parse(ms[i]); if(j&&j.name&&j.symbol)return j}catch(_){}} return null; }
function generateTokenMetadata({ mint, outDir, publicBase = 'https://nash.trading/metadata', concept = '', cliId = null, timeoutMs = 240000, fresh = false } = {}) {
  if (!mint || !outDir) throw new Error('mint and outDir required');
  const fs = require('fs');
  fs.mkdirSync(outDir, { recursive: true });
  const metaJsonPath = path.join(outDir, mint + '.json');
  if (!fresh && fs.existsSync(metaJsonPath)) { try { const j = JSON.parse(fs.readFileSync(metaJsonPath, 'utf8')); if (j.ai_generated) return { ...j, metadataUrl: `${publicBase}/${mint}.json`, cached: true }; } catch (_) {} }
  const clis = discoverGenerativeCLIs();
  const pick = cliId ? clis.find((c) => c.id === cliId) : (clis.find((c) => c.usable && c.capabilities.image && !c.capabilities.local && c.adapter === 'grok') || clis.find((c) => c.usable && c.capabilities.image && !c.capabilities.local));
  if (!pick) throw new Error('no usable non-local image-capable generative CLI discovered');
  const imgPath = path.join(outDir, mint + '.jpg');
  try { if (fresh) fs.unlinkSync(imgPath); } catch (_) {}
  const prompt = `You are the launch metadata engine for a real Solana mainnet token launch. Mint: ${mint}. ${concept ? 'Concept: ' + concept + '. ' : ''}Invent degen crypto-twitter metadata: a fresh name (max 20 chars), ticker (3-6 uppercase letters), a punchy 1-2 sentence description, and an image concept. Then use your GenerateImage tool to generate ONE square 1:1 crypto-twitter pfp-quality degen mascot/concept illustration: bold iconic character or object, high-contrast neon/dark palette, crisp sticker or 3D render energy, eye-catching, NO text, NO letters, NO watermarks. Save the generated image to exactly ${imgPath} (use cp if needed; JPEG/PNG content fine). Reply with ONLY one JSON object on the last line: {"name":"...","symbol":"...","description":"...","image_prompt":"..."}`;
  let args; if (pick.adapter === 'grok') args = ['--always-approve', '-p', prompt]; else if (pick.adapter === 'hermes') args = ['--yolo', '-z', prompt]; else if (pick.adapter === 'codex') args = ['exec', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', prompt]; else throw new Error('no non-interactive adapter for ' + pick.id);
  const started = Date.now();
  const r = CHILD.spawnSync(pick.path, args, { cwd: outDir, encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 8 * 1024 * 1024 });
  const stdout = (r.stdout || '') + '\n' + (r.stderr || '');
  let img = fs.existsSync(imgPath) ? imgPath : null;
  if (!img) { try { const cands = fs.readdirSync(outDir).filter((f) => /\.(png|jpe?g|webp)$/i.test(f)).map((f) => ({ p: path.join(outDir, f), m: fs.statSync(path.join(outDir, f)).mtimeMs })).filter((x) => x.m >= started - 5000).sort((a, b) => b.m - a.m); if (cands[0]) { fs.copyFileSync(cands[0].p, imgPath); img = imgPath; } } catch (_) {} }
  const meta = parseJsonBlock(stdout);
  if (!img || !meta) throw new Error(`metadata generation failed via ${pick.id}: image=${!!img} json=${!!meta} :: ${stdout.slice(-300)}`);
  const b = fs.readFileSync(img); let ext = '.jpg'; if (b[0] === 0x89 && b[1] === 0x50) ext = '.png'; else if (b.slice(8, 12).toString() === 'WEBP') ext = '.webp';
  const finalImg = path.join(outDir, mint + ext); if (finalImg !== img) fs.copyFileSync(img, finalImg);
  const name = String(meta.name).slice(0, 32), symbol = String(meta.symbol).replace(/[^A-Za-z0-9]/g, '').slice(0, 8).toUpperCase() || 'COIN';
  const imageFile = mint + ext;
  const record = { name, symbol, description: String(meta.description || '').slice(0, 280), image: `${publicBase}/${imageFile}`, external_url: `https://solscan.io/token/${mint}`, attributes: [{ trait_type: 'program', value: 'GW9GbUmt39QZ7spBxMWAESjGcbZmJZccvTQ93gCBpD68' }, { trait_type: 'ai_generated', value: 'true' }, { trait_type: 'ai_cli', value: pick.id }, { trait_type: 'ai_prompt', value: String(meta.image_prompt || '').slice(0, 200) }, { trait_type: 'generated_at', value: new Date().toISOString() }], ai_generated: true, ai_cli: pick.id, ai_image_prompt: String(meta.image_prompt || ''), imageFile, mint, metadataUrl: `${publicBase}/${mint}.json`, imageUrl: `${publicBase}/${imageFile}`, ms: Date.now() - started };
  fs.writeFileSync(metaJsonPath, JSON.stringify(record, null, 2));
  return record;
}
function defaultSplitArgs(p = {}) {
  return [u16le(p.buybackBps ?? 5000), u16le(p.backToCreatorBps ?? 2000), u16le(p.graphExtendBps ?? 1000), u16le(p.lpAddBps ?? 500), u16le(p.bountyBps ?? 500), u16le(p.treasuryBps ?? 1000), (p.backTo ? pk(p.backTo) : DEFAULTS).toBuffer()];
}
function launchRouteKeys(creator, baseMint, route) {
  return [mk(creator, true, true), mk(configPda()[0], false, true), mk(baseMint), mk(route || routePda(baseMint)[0], false, true), mk(SYSTEM_PROGRAM_ID)];
}
// Instruction builders (all 21)
const builders = {
  initConfig(p = {}) { return ix('initConfig', 0, [u16le(p.defaultBountyBps ?? 500), u16le(p.graphCrankTipBps ?? 500), u16le(p.maxSlippageBps ?? 500)], [mk(p.payer, true, true), mk(configPda()[0], false, true), mk(SYSTEM_PROGRAM_ID)]); },
  launchRoute(p = {}) { return ix('launchRoute', 1, [Buffer.from([p.venue ?? 2, p.baseDecimals ?? 6, p.quoteDecimals ?? 6, p.secondaryQuoteDecimals ?? 9]), ...defaultSplitArgs(p)], launchRouteKeys(p.creator, p.baseMint)); },
  launchRouteQuote(p = {}) { return ix('launchRouteQuote', 20, [Buffer.from([p.venue ?? 2, p.baseDecimals ?? 6]), pk(p.quoteMint).toBuffer(), Buffer.from([p.quoteDecimals ?? 9, p.secondaryQuoteDecimals ?? 9]), ...defaultSplitArgs(p)], launchRouteKeys(p.creator, p.baseMint)); },
  configureSplit(p = {}) { return ix('configureSplit', 2, defaultSplitArgs(p), [mk(p.creator, true), mk(configPda()[0]), mk(routePda(p.baseMint)[0], false, true)]); },
  setLpShares(p = {}) { return ix('setLpShares', 15, [u16le(p.creatorLpShareBps ?? 1000), u16le(p.devLpShareBps ?? 500)], [mk(p.creator, true), mk(configPda()[0]), mk(routePda(p.baseMint)[0], false, true)]); },
  initGraphVault(p = {}) { return ix('initGraphVault', 3, [], [mk(p.payer, true, true), mk(configPda()[0]), mk(p.quoteMint), mk(graphVaultPda(p.quoteMint)[0], false, true), mk(SYSTEM_PROGRAM_ID)]); },
  blessOrcaPool(p = {}) { const keys = [mk(p.payer, true, true), mk(configPda()[0]), mk(routePda(p.baseMint)[0], false, true), mk(p.baseMint), mk(p.quoteMint), mk(p.orcaProgram ?? ORCA), mk(p.orcaConfig ?? KINGMAKER), mk(p.orcaPool, false, true), ...(p.remaining || [])]; return ix('blessOrcaPool', 4, [Buffer.from([p.slotKind ?? 0]), u16le(p.tickSpacing ?? 64), u128le(p.initialSqrtPriceX64 ?? (1n << 64n))], keys); },
  collectFees(p = {}) { const base = p.baseMint; return ix('collectFees', 5, [Buffer.from([p.kind ?? 0])], [mk(p.payer, true), mk(configPda()[0]), mk(routePda(base)[0], false, true), mk(p.creatorAuthority || creatorAuthPda(base)[0], false, true), mk(p.quoteMint || CENTRAL), mk(p.quoteFeeVault, false, true), mk(p.quoteTokenProgram || TOKEN22), mk(p.orcaProgram || ORCA), ...(p.remaining || [])]); },
  crankFees(p = {}) { const q = p.quoteMint || CENTRAL; const keys = [mk(p.cranker, true, true), mk(configPda()[0], false, true), mk(routePda(p.baseMint)[0], false, true), mk(p.graphVault || graphVaultPda(q)[0], false, true), mk(q), mk(p.quoteTokenProgram || TOKEN22), mk(p.quoteFeeVault, false, true), mk(p.creatorBackAta, false, true), mk(p.crankerQuoteAta, false, true), mk(p.graphVaultAta, false, true), mk(p.treasuryAta, false, true), mk(p.baseMint, false, true), mk(p.baseTokenProgram || TOKEN), mk(p.baseBuybackVault, false, true), mk(p.orcaProgram || ORCA), ...(p.remaining || [])]; return ix('crankFees', 6, [u64le(p.minTokensOut ?? 0)], keys); },
  commitRandomness(p = {}) { return ix('commitRandomness', 7, [u64le(p.requestId ?? 0), Buffer.from(p.seedHash || new Uint8Array(32)), Buffer.from([p.mode ?? 0]), (p.vrfAccount ? pk(p.vrfAccount) : DEFAULTS).toBuffer()], [mk(p.requester, true, true), mk(p.requestKey), mk(randomnessPda(p.requestKey)[0], false, true), mk(SYSTEM_PROGRAM_ID)]); },
  revealRandomness(p = {}) { return ix('revealRandomness', 8, [u64le(p.requestId ?? 0), Buffer.from(p.seed)], [mk(p.payer || p.requester, true), mk(p.requestKey), mk(randomnessPda(p.requestKey)[0], false, true)]); },
  fulfillVrf(p = {}) { return ix('fulfillVrf', 9, [u64le(p.requestId ?? 0)], [mk(p.payer, true), mk(configPda()[0]), mk(p.requestKey), mk(randomnessPda(p.requestKey)[0], false, true), mk(p.switchboardRandomness)]); },
  crankGraphExtend(p = {}) { const q = p.quoteMint || CENTRAL; return ix('crankGraphExtend', 10, [u64le(p.requestId ?? 0), u128le(p.initialSqrtPriceX64 ?? (1n << 64n)), u16le(p.minSeedBps ?? 500), u16le(p.maxSeedBps ?? 1000)], [mk(p.cranker, true, true), mk(configPda()[0], false, true), mk(graphVaultPda(q)[0], false, true), mk(p.requestKey), mk(randomnessPda(p.requestKey)[0], false, true), mk(q), mk(p.quoteTokenProgram || TOKEN22), mk(p.graphVaultAta, false, true), mk(p.crankerQuoteAta, false, true), mk(p.baseMint), mk(p.orcaPool, false, true), mk(p.orcaProgram || ORCA), mk(p.orcaConfig || KINGMAKER), mk(p.edge || edgePda(p.baseMint, q)[0], false, true), mk(SYSTEM_PROGRAM_ID), ...(p.remaining || [])]); },
  crankLpAdd(p = {}) { const q = p.quoteMint || CENTRAL; return ix('crankLpAdd', 11, [u64le(p.requestId ?? 0), u128le(p.liquidity), u64le(p.quoteAmount), u64le(p.tokenMaxA), u64le(p.tokenMaxB)], [mk(p.cranker, true, true), mk(configPda()[0], false, true), mk(p.orcaProgram || ORCA), mk(p.requestKey), mk(randomnessPda(p.requestKey)[0], false, true), mk(graphVaultPda(q)[0], false, true), mk(q), mk(p.quoteTokenProgram || TOKEN22), mk(p.graphVaultAta, false, true), mk(p.crankerQuoteAta, false, true), mk(p.edge, false, true), ...(p.remaining || [])]); },
  crankArb(p = {}) { const q = p.quoteMint || CENTRAL; return ix('crankArb', 12, [u64le(p.amountIn), u64le(p.minProfit ?? 0), Buffer.from([p.leg1AToB ?? 0, p.leg2AToB ?? 1])], [mk(p.cranker, true, true), mk(configPda()[0]), mk(p.orcaProgram || ORCA), mk(routePda(p.baseMint)[0], false, true), mk(q), mk(p.quoteTokenProgram || TOKEN22), mk(p.crankerQuoteAta, false, true), mk(p.crankerMidAta, false, true), mk(p.graphVault || graphVaultPda(q)[0], false, true), mk(p.graphVaultAta, false, true), ...(p.remaining || [])]); },
  setConfig(p = {}) { return ix('setConfig', 13, [(p.treasury ? pk(p.treasury) : DEFAULTS).toBuffer(), (p.vrfAuthority ? pk(p.vrfAuthority) : DEFAULTS).toBuffer(), u16le(p.graphCrankTipBps ?? 500), u16le(p.arbFeeBps ?? 500), u16le(p.maxSlippageBps ?? 500), Buffer.from([p.paused ?? 0])], [mk(p.authority, true), mk(configPda()[0], false, true)]); },
  setRoutePaused(p = {}) { return ix('setRoutePaused', 14, [Buffer.from([p.paused ?? 0])], [mk(p.creator, true), mk(configPda()[0]), mk(routePda(p.baseMint)[0], false, true)]); },
  lockLpPosition(p = {}) { return ix('lockLpPosition', 16, [Buffer.from([p.kind ?? 1])], [mk(p.payer, true, true), mk(configPda()[0]), mk(routePda(p.baseMint)[0]), mk(p.positionAuthority), mk(p.position, false, true), mk(p.positionMint), mk(p.positionTokenAccount, false, true), mk(p.lockConfig, false, true), mk(p.whirlpool), mk(p.orcaProgram || ORCA), mk(p.token2022Program || TOKEN22), mk(SYSTEM_PROGRAM_ID)]); },
  crankLpAddSplit(p = {}) { const q = p.quoteMint || CENTRAL; return ix('crankLpAddSplit', 17, [u64le(p.requestId ?? 0), u128le(p.liquidityGraph), u128le(p.liquidityCreator), u128le(p.liquidityDev), u64le(p.quoteAmount), u64le(p.tokenMaxA), u64le(p.tokenMaxB)], [mk(p.cranker, true, true), mk(configPda()[0], false, true), mk(p.orcaProgram || ORCA), mk(routePda(p.baseMint)[0], false, true), mk(p.requestKey), mk(randomnessPda(p.requestKey)[0], false, true), mk(p.graphVault || graphVaultPda(q)[0], false, true), mk(q), mk(p.quoteTokenProgram || TOKEN22), mk(p.graphVaultAta, false, true), mk(p.crankerQuoteAta, false, true), mk(p.edge, false, true), ...(p.remaining || [])]); },
  collectLpFees(p = {}) { return ix('collectLpFees', 18, [Buffer.from([p.kind ?? 0])], [mk(p.payer, true), mk(configPda()[0]), mk(routePda(p.baseMint)[0]), mk(p.edge), mk(p.orcaProgram || ORCA), ...(p.remaining || [])]); },
  launchPumpV2(p = {}) { return ix('launchPumpV2', 19, [borshString(p.name), borshString(p.symbol), borshString(p.uri), pk(p.quoteMint).toBuffer(), pk(p.quoteTokenProgram || (pk(p.quoteMint).equals(WSOL) ? TOKEN : TOKEN22)).toBuffer(), Buffer.from([p.isMayhemMode ? 1 : 0, p.isCashbackEnabled ? 1 : 0]), u64le(p.creatorFeeBps ?? 0), Buffer.from([p.isHolderReward ? 1 : 0])], [mk(p.creator, true, true), mk(configPda()[0], false, true), mk(p.mint, true, true), mk(routePda(p.mint)[0], false, true), mk(SYSTEM_PROGRAM_ID), ...(p.remaining || [])]); },
  // Live Orca fee controller (program decides protocol + per-pool fee rates; caller passes no rates)
  crankOrcaFeePolicy(p = {}) {
    const auth = p.orcaAuthority || orcaAuthorityPda()[0];
    const policy = p.feePolicy || orcaFeePolicyPda(p.orcaPool)[0];
    return ix('crankOrcaFeePolicy', 21, [], [
      mk(p.cranker, true, true), mk(p.config || configPda()[0], false, false), mk(p.orcaProgram || ORCA, false, false),
      mk(p.orcaConfig || KINGMAKER, false, false), mk(p.orcaPool, false, true), mk(auth, false, false),
      mk(policy, false, true), mk(SYSTEM_PROGRAM_ID, false, false),
    ]);
  },
  crankOrcaCollectProtocolFees(p = {}) {
    const auth = p.orcaAuthority || orcaAuthorityPda()[0];
    const policy = p.feePolicy || orcaFeePolicyPda(p.orcaPool)[0];
    return ix('crankOrcaCollectProtocolFees', 22, [], [
      mk(p.cranker, true, false), mk(p.config || configPda()[0], false, false), mk(p.orcaProgram || ORCA, false, false),
      mk(p.orcaConfig || KINGMAKER, false, false), mk(p.orcaPool, false, true), mk(auth, false, false), mk(policy, false, true),
      mk(p.tokenMintA, false, false), mk(p.tokenMintB, false, false), mk(p.tokenVaultA, false, true), mk(p.tokenVaultB, false, true),
      mk(p.tokenDestinationA, false, true), mk(p.tokenDestinationB, false, true), mk(p.tokenProgramA, false, false),
      mk(p.tokenProgramB, false, false), mk(p.memoProgram || MEMO_PROGRAM_ID, false, false),
    ]);
  },
};
for (const [name, fn] of Object.entries(builders)) builders[name] = fn;
const ixAliases = { init_config: 'initConfig', launch_route: 'launchRoute', launch_route_quote: 'launchRouteQuote', configure_split: 'configureSplit', set_lp_shares: 'setLpShares', init_graph_vault: 'initGraphVault', bless_orca_pool: 'blessOrcaPool', collect_fees: 'collectFees', crank_fees: 'crankFees', commit_randomness: 'commitRandomness', reveal_randomness: 'revealRandomness', fulfill_vrf: 'fulfillVrf', crank_graph_extend: 'crankGraphExtend', crank_lp_add: 'crankLpAdd', crank_arb: 'crankArb', set_config: 'setConfig', set_route_paused: 'setRoutePaused', lock_lp_position: 'lockLpPosition', crank_lp_add_split: 'crankLpAddSplit', collect_lp_fees: 'collectLpFees', launch_pump_v2: 'launchPumpV2' };

// Account decoders
const READERS = {
  OrcaFeePolicy: [['whirlpool','pubkey'],['orca_config','pubkey'],['last_slot','u64'],['last_update_ts','i64'],['updates','u64'],['total_collected_a','u64'],['total_collected_b','u64'],['last_collected_slot','u64'],['ema_tick_velocity','u32'],['last_tick','i32'],['last_vol_bps','u16'],['last_fee_rate','u16'],['last_protocol_fee_rate','u16'],['bump','u8'],['_pad','bytes:1']],
  ComposerConfig: [[ 'authority','pubkey'],['central_token_mint','pubkey'],['secondary_quote_mint','pubkey'],['orca_program','pubkey'],['orca_kingmaker_config','pubkey'],['orca_cold_config','pubkey'],['pump_program','pubkey'],['pump_amm_program','pubkey'],['vrf_program','pubkey'],['vrf_authority','pubkey'],['treasury','pubkey'],['min_crank_amount','u64'],['total_fees_routed','u64'],['total_buyback','u64'],['total_back_to_creator','u64'],['total_graph_alloc','u64'],['total_bounty','u64'],['total_treasury','u64'],['total_burned','u64'],['total_graph_edges','u64'],['total_lp_adds','u64'],['total_randomness_consumed','u64'],['default_buyback_bps','u16'],['default_back_bps','u16'],['default_graph_extend_bps','u16'],['default_lp_add_bps','u16'],['default_bounty_bps','u16'],['default_treasury_bps','u16'],['graph_crank_tip_bps','u16'],['arb_fee_bps','u16'],['max_slippage_bps','u16'],['paused','u8'],['bump','u8'],['_pad','bytes:4'] ],
  Route: [[ 'base_mint','pubkey'],['quote_mint','pubkey'],['secondary_quote_mint','pubkey'],['creator','pubkey'],['creator_authority','pubkey'],['back_to','pubkey'],['orca_pool_primary','pubkey'],['orca_pool_secondary','pubkey'],['launch_slot','u64'],['last_crank_slot','u64'],['last_collect_slot','u64'],['total_fees','u64'],['total_buyback','u64'],['total_back','u64'],['total_graph','u64'],['total_bounty','u64'],['total_treasury','u64'],['total_burned','u64'],['buybacks','u64'],['graph_edges','u64'],['lp_adds','u64'],['buyback_bps','u16'],['back_to_creator_bps','u16'],['graph_extend_bps','u16'],['lp_add_bps','u16'],['bounty_bps','u16'],['treasury_bps','u16'],['creator_lp_share_bps','u16'],['dev_lp_share_bps','u16'],['venue','u8'],['base_decimals','u8'],['quote_decimals','u8'],['secondary_quote_decimals','u8'],['creator_authority_bump','u8'],['bump','u8'],['blessed_primary','u8'],['blessed_secondary','u8'],['paused','u8'],['_pad','bytes:7'] ],
  GraphVault: [[ 'quote_mint','pubkey'],['authority','pubkey'],['total_deposited','u64'],['total_spent_extend','u64'],['total_spent_lp','u64'],['total_crank_tips','u64'],['edges_created','u64'],['lp_adds','u64'],['authority_bump','u8'],['bump','u8'],['_pad','bytes:6'] ],
  GraphEdge: [[ 'base_mint','pubkey'],['quote_mint','pubkey'],['orca_pool','pubkey'],['created_by','pubkey'],['initial_sqrt_price_x64','bytes:16'],['created_slot','u64'],['seed_amount','u64'],['lp_adds','u64'],['total_lp_added','u64'],['tick_spacing','u16'],['seed_bps','u16'],['bump','u8'],['_pad','bytes:3'] ],
  RandomnessState: [[ 'requester','pubkey'],['vrf_account','pubkey'],['seed_hash','bytes:32'],['seed','bytes:32'],['vrf_result','bytes:32'],['request_id','u64'],['created_slot','u64'],['revealed_slot','u64'],['fulfilled_slot','u64'],['mode','u8'],['state','u8'],['used_count','u8'],['bump','u8'],['_pad','bytes:4'] ],
};
function decodeAccount(type, data) {
  const schema = READERS[type]; if (!schema) throw new Error('unknown account type ' + type);
  const b = Buffer.from(data); let off = 8; const o = {};
  for (const [name, t] of schema) {
    if (t === 'pubkey') { o[name] = new PublicKey(b.subarray(off, off + 32)); off += 32; }
    else if (t === 'u8') { o[name] = b[off]; off += 1; }
    else if (t === 'u16') { o[name] = b.readUInt16LE(off); off += 2; }
    else if (t === 'u64') { o[name] = b.readBigUInt64LE(off); off += 8; }
    else if (t === 'u128') { o[name] = b.readBigUInt64LE(off) | (b.readBigUInt64LE(off + 8) << 64n); off += 16; }
    else if (t === 'u32') { o[name] = b.readUInt32LE(off); off += 4; }
    else if (t === 'i32') { o[name] = b.readInt32LE(off); off += 4; }
    else if (t === 'i64') { o[name] = b.readBigInt64LE(off); off += 8; }
    else if (t.startsWith('bytes:')) { const n = Number(t.split(':')[1]); o[name] = Buffer.from(b.subarray(off, off + n)); off += n; }
  }
  return o;
}
function encodeInstruction(name, args = [], accounts = []) { return new TransactionInstruction({ programId: PROGRAM_ID, keys: accounts, data: Buffer.concat([Buffer.from([(IDL.instructions.find((i) => i.name === name || i.name === ixAliases[name]) || { discriminator: [0] }).discriminator[0]]), ...args]) }); }
function buildInstruction(name, params = {}) { const key = ixAliases[name] || name; if (!builders[key]) throw new Error('unknown instruction ' + name); return builders[key](params); }
class LaunchComposerClient {
  constructor(connection, programId = PROGRAM_ID) { this.connection = connection; this.programId = programId; }
  instruction(name, params) { return buildInstruction(name, params); }
  decodeAccount(type, data) { return decodeAccount(type, data); }
  async fetchAccount(type, address) { const info = await this.connection.getAccountInfo(pk(address)); if (!info) return null; return decodeAccount(type, info.data); }
}
module.exports = { PROGRAM_ID, IDL, CONSTANTS, CENTRAL, TOROSOL, KINGMAKER, COLD, DEV_WALLET, ORCA, PUMP, PUMP_AMM, SWITCHBOARD, TOKEN, TOKEN22, ATA, WSOL, USDC, orcaAuthorityPda, orcaFeePolicyPda, pumpUserPda, QUOTE_POLICY, VRF_QUOTE_UNIVERSE, selectOrcaQuote, selectQuote, pumpQuotePlan, discoverGenerativeCLIs, generateImageWithCLI, generateTokenMetadata, KNOWN_AI_CLIS, configPda, routePda, creatorAuthPda, devAuthPda, graphVaultPda, edgePda, randomnessPda, buildInstruction, encodeInstruction, decodeAccount, READERS, LaunchComposerClient, builders, ixAliases };
