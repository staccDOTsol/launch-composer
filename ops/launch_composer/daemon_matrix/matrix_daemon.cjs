#!/usr/bin/env node
/**
 * Launch Composer N x N daemon matrix.
 * 10 creator channels x 10 in-eco actor strategies = 100 daemon modes.
 * Every cell carries its game-theoretic rationale / Nash equilibrium annotation.
 * Default mode is DRY_RUN; set MATRIX_ARMED=1 + MATRIX_KEYPAIR to dispatch armed adapters.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const BASE = path.dirname(__dirname);
const STATE = path.join(BASE, 'state');
fs.mkdirSync(STATE, { recursive: true });
const MATRIX_PATH = path.join(STATE, 'daemon_matrix.json');
const RUNS_PATH = path.join(STATE, 'daemon_matrix_runs.jsonl');
const CLIS_PATH = path.join(STATE, 'local_ai_clis.json');
const ARMED = process.env.MATRIX_ARMED === '1';
const args = process.argv.slice(2);
const listOnly = args.includes('--list');
const once = args.includes('--once');
const modeArg = args.find((a) => a.startsWith('--mode='));

const QUOTE_POLICY = {
  orca: [
    { order: 1, key: 'CENTRAL', mint: 'CafNJDCEJ1cBZzAt6gboYezTmW6RLE4bJr6NrVWopump', rule: 'first quote for every launch exploding into Orca pools' },
    { order: 2, key: 'TOROSOL', mint: 'Gmd2K22WVRjhMH7eFfAWNa2y782zKSgHcgd8Gd457Mzt', rule: 'second quote' },
    { order: 3, key: 'VRF_NASH_RANDOM', rule: 'sha256(vrf/Nash seed || index) selects from eligible quote universe' },
  ],
  pump: { rule: 'if it can quote, do quote', scope: 'player/daemon launch strategy ONLY — program and users are unrestricted', candidates: ['CafNJDCEJ1cBZzAt6gboYezTmW6RLE4bJr6NrVWopump', 'Gmd2K22WVRjhMH7eFfAWNa2y782zKSgHcgd8Gd457Mzt', 'So11111111111111111111111111111111111111112', 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'] },
};
function selectOrcaQuote(index, seed = 'matrix') {
  const uni = ['CafNJDCEJ1cBZzAt6gboYezTmW6RLE4bJr6NrVWopump', 'Gmd2K22WVRjhMH7eFfAWNa2y782zKSgHcgd8Gd457Mzt', 'So11111111111111111111111111111111111111112', 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'];
  const keys = ['CENTRAL', 'TOROSOL', 'WSOL', 'USDC'];
  if (index === 0) return { key: 'CENTRAL', mint: uni[0], source: 'policy:first-orca-quote' };
  if (index === 1) return { key: 'TOROSOL', mint: uni[1], source: 'policy:second-orca-quote' };
  const d = require('crypto').createHash('sha256').update(String(seed)).update(Buffer.from([index & 0xff])).digest();
  const p = d[0] % uni.length;
  return { key: keys[p], mint: uni[p], source: `policy:vrf-nash-random:idx=${index}:digest=${d.subarray(0, 4).toString('hex')}` };
}
function pumpQuotePlan(requested = null, seed = 'matrix') {
  const base = requested && requested !== 'random' ? [{ key: 'REQUESTED', mint: String(requested), source: 'explicit' }] : [];
  const all = [...base, selectOrcaQuote(0, seed), selectOrcaQuote(1, seed), selectOrcaQuote(2, seed), ...QUOTE_POLICY.pump.candidates.map((m, i) => ({ key: ['CENTRAL', 'TOROSOL', 'WSOL', 'USDC'][i], mint: m, source: 'fallback' }))];
  const seen = new Set(); const out = [];
  for (const c of all) if (!seen.has(c.mint)) { seen.add(c.mint); out.push(c); }
  return out;
}
const CREATOR_CHANNELS = [
  { id: 'claude_code', label: 'Claude Code (local CLI)', kind: 'local_ai_cli', bin: 'claude', versionArgs: ['--version'], nash: 'Delegated principal: creates when clout + fee share > cringe + compute cost; truthful metadata dominant when indexer surfaces real art.' },
  { id: 'codex_cli', label: 'Codex CLI (local)', kind: 'local_ai_cli', bin: 'codex', versionArgs: ['--version'], nash: 'Best-response creator: clones winning split profiles; mixed equilibrium over symbol/art style until clout saturates.' },
  { id: 'grok_cli', label: 'Grok CLI (local)', kind: 'local_ai_cli', bin: 'grok', versionArgs: ['--version'], nash: 'Trend-following principal: launches when narrative velocity > fee + gas; NE shifts to trend launches when copycats enter.' },
  { id: 'goose_cli', label: 'Goose CLI (local)', kind: 'local_ai_cli', bin: 'goose', versionArgs: ['--version'], nash: 'Autonomous agent creator: commit-reveal metadata prevents front-running; dominant strategy is ship with locked LP.' },
  { id: 'ollama_local', label: 'Ollama local model', kind: 'local_ai_cli', bin: 'ollama', versionArgs: ['list'], nash: 'Sovereign local-model creator: zero API cost -> creation threshold drops; equilibrium shifts from selective to high-throughput launches.' },
  { id: 'aichat_cli', label: 'aichat CLI', kind: 'local_ai_cli', bin: 'aichat', versionArgs: ['--help'], nash: 'Low-friction shell creator: best response to low gas is spawn; mixed NE with human curators.' },
  { id: 'xai_grok_trends', label: 'xAI / Grok trend search', kind: 'trend_search', adapter: 'xai_grok', nash: 'Information-acquisition game: pay for trend signal only if first-mover creator surplus > search cost.' },
  { id: 'x_trends', label: 'X / Twitter trends adapter', kind: 'trend_search', adapter: 'x_trends', nash: 'Coordination game on narrative: launch when mentions z-score > threshold; NE herds then mean-reverts.' },
  { id: 'onchain_momentum', label: 'On-chain momentum scanner', kind: 'onchain_signal', adapter: 'reindex', nash: 'Mechanism designer: launch where DBC/Raydium partner config flow > fees; dominant strategy is quote diversity.' },
  { id: 'copycat_config', label: 'Copycat popular config launcher', kind: 'copy_config', adapter: 'copy_configs', nash: 'Imitation game: copying top Meteora DBC / Raydium LaunchLab configs is best response until saturation; mutation avoids zero-profit.' },
];
const ACTOR_STRATEGIES = [
  { id: 'creator_agent', label: 'Creator agent', actor: 'creator', nash: 'Principal chooses split + lock; equilibrium (Fair split, Build) under 5% dev floor and locked creator/dev positions.' },
  { id: 'buyer_in_eco', label: 'Buyer (within eco)', actor: 'buyer', nash: 'Buy only if locked LP + buyback split > exit risk; NE (Lock, Buy) when commitment is on-chain.' },
  { id: 'tryhard_sniper', label: 'Try-hard sniper trainee', actor: 'sniper', nash: 'Snipe vs Pass: sniper EV falls when creator/dev positions are locked; mixed NE p = cringeCost / (snipeGain + cringeCost).' },
  { id: 'copytrader_in_eco', label: 'Copytrader (within eco)', actor: 'copytrader', nash: 'Copy leader if transparent route + fee split > discovery cost; NE (Copy, Disclose).' },
  { id: 'lp_cranker', label: 'LP cranker', actor: 'crank_lp', nash: 'Volunteer dilemma: crank if graph tip > gas; dominant when tip/gas > 1.' },
  { id: 'fee_cranker', label: 'Fee cranker', actor: 'crank_fees', nash: 'Crank if fee bucket * bounty > gas; NE (Crank, Crank) when fees above threshold.' },
  { id: 'arb_cranker', label: 'Arb cranker', actor: 'crank_arb', nash: 'Arb if spread > 2x600bp + gas; 5% profit share is neutral above break-even.' },
  { id: 'graph_extender', label: 'Graph extender', actor: 'crank_graph', nash: 'Extend graph if seed bucket > rent; randomness prevents grinding, making honest extension dominant.' },
  { id: 'lock_manager', label: 'Lock manager', actor: 'lock', nash: 'Commitment game: locking is costly signal; (Lock, Buy) dominates (Unlock, Avoid) when buyer observes lock.' },
  { id: 'risk_harvester', label: 'Risk sentinel + treasury harvester', actor: 'harvest', nash: 'Harvest only above gas + slippage; pause authority bounded -> (Pause, Trust) needs verifiable rules.' },
];
function discoverClis() {
  const out = {};
  for (const c of CREATOR_CHANNELS) {
    if (!c.bin) continue;
    const p = (() => { try { return execFileSync('/bin/zsh', ['-lc', `command -v ${c.bin}`], { encoding: 'utf8', timeout: 3000 }).trim(); } catch { return ''; } })();
    let version = null, working = false;
    if (p) {
      try { version = execFileSync(p, c.versionArgs || ['--version'], { encoding: 'utf8', timeout: 6000, stdio: ['ignore', 'pipe', 'pipe'] }).trim().split('\n')[0].slice(0, 120); working = true; } catch (e) { version = String(e.message || e).slice(0, 120); working = false; }
    }
    out[c.id] = { bin: c.bin, path: p || null, working, version };
  }
  return out;
}
function buildMatrix(clis) {
  const cells = [];
  for (const c of CREATOR_CHANNELS) {
    const discovered = clis[c.id];
    const available = c.bin ? !!(discovered && discovered.working) : true; // trend/onchain/copy adapters available in dry-run
    for (const a of ACTOR_STRATEGIES) {
      cells.push({
        id: `${c.id}__${a.id}`, creator_channel: c.id, creator_label: c.label, creator_kind: c.kind, creator_available: available,
        actor: a.id, actor_label: a.label, actor_kind: a.actor, cadence_s: a.actor === 'buyer' || a.actor === 'sniper' || a.actor === 'crank_arb' ? 4 : a.actor === 'creator' ? 30 : 10,
        dry_run_default: true, guardrails: { max_spend_lamports_per_cycle: a.actor === 'creator' ? 50000000 : 5000000, require_simulation: true, allow_pause_on_error: true, eco_only: true },
        quote_policy: a.actor === 'creator' ? { orca: ['CENTRAL', 'TOROSOL', 'VRF_NASH_RANDOM'], pump: 'if it can quote, do quote', pump_plan: pumpQuotePlan(null, `${c.id}:${a.id}`), scope: 'player/daemon strategy only; program + users unrestricted' } : { orca_quote_universe: ['CENTRAL', 'TOROSOL', 'VRF_NASH_RANDOM'], unrestricted: true },
        nash: { creator: c.nash, actor: a.nash }, dispatch: dispatchCell(c, a),
      });
    }
  }
  return { ts: new Date().toISOString(), N_creators: CREATOR_CHANNELS.length, N_actors: ACTOR_STRATEGIES.length, total_modes: cells.length, quote_policy: { ...QUOTE_POLICY, unrestricted: true }, creator_channels: CREATOR_CHANNELS.map(({ nash, ...r }) => r), actor_strategies: ACTOR_STRATEGIES.map(({ nash, ...r }) => r), clis, cells };
}
function dispatchCell(c, a) {
  const map = {
    buyer: { skill: 'pump_buy', status: 'adapter_pending', note: 'requires Pump SDK buyV2Instructions + WSOL wrap' },
    sniper: { skill: 'sniper_sim', status: 'adapter_pending', note: 'simulate early buy/sell, train on failed snipes' },
    copytrader: { skill: 'copy_trade', status: 'adapter_pending', note: 'watch eco leaders, mirror routes' },
    crank_lp: { skill: 'crank_lp_add_split', status: 'adapter_ready', note: 'uses launch_composer SDK; needs locked positions' },
    crank_fees: { skill: 'crank_fees', status: 'adapter_ready', note: 'fee-vault threshold + min_tokens_out' },
    crank_arb: { skill: 'crank_arb', status: 'adapter_ready', note: 'pair discovery from arb_edges.json; requires same-base two-pool pair' },
    crank_graph: { skill: 'crank_graph_extend', status: 'adapter_ready', note: 'commit-reveal entropy + Orca pool init' },
    lock: { skill: 'lock_lp_position', status: 'adapter_ready', note: 'Orca lock_position, LockType::Permanent' },
    harvest: { skill: 'collect_lp_fees+collect_fees', status: 'adapter_ready', note: 'harvest when fees > gas' },
    creator: { skill: 'launch_pump_v2_or_route_quote', status: c.kind === 'local_ai_cli' ? 'needs_local_cli' : 'adapter_ready', note: c.kind === 'local_ai_cli' ? `invokes ${c.bin || 'local CLI'}` : 'trend/onchain/copycat creator adapter' },
  };
  return { ...map[a.actor], creator_channel: c.id };
}
const clis = discoverClis();
fs.writeFileSync(CLIS_PATH, JSON.stringify({ ts: new Date().toISOString(), clis }, null, 2));
const matrix = buildMatrix(clis);
fs.writeFileSync(MATRIX_PATH, JSON.stringify(matrix, null, 2));
if (listOnly) {
  console.log(`MATRIX ${matrix.N_creators}x${matrix.N_actors} = ${matrix.total_modes} modes`);
  for (const [id, v] of Object.entries(clis)) console.log(`  CLI ${id}: working=${v.working} ${v.version || ''}`);
  for (const cell of matrix.cells.slice(0, 5)) console.log(`  ${cell.id} cadence=${cell.cadence_s}s skill=${cell.dispatch.skill} status=${cell.dispatch.status}`);
  process.exit(0);
}
const targets = modeArg ? matrix.cells.filter((c) => c.id === modeArg.split('=')[1]) : matrix.cells;
const runTs = new Date().toISOString();
const runs = [];
for (const cell of targets) {
  const line = { ts: runTs, id: cell.id, creator_channel: cell.creator_channel, creator_available: cell.creator_available, actor: cell.actor, skill: cell.dispatch.skill, status: cell.dispatch.status, armed: ARMED, action: ARMED ? 'armed_guard' : 'dry_run', nash: cell.nash.actor };
  runs.push(line);
}
fs.appendFileSync(RUNS_PATH, runs.map((r) => JSON.stringify(r)).join('\n') + '\n');
const byCreator = {}; for (const c of matrix.creator_channels) byCreator[c.id] = matrix.cells.filter((x) => x.creator_channel === c.id).length;
const avail = Object.values(clis).filter((x) => x.working).length;
console.log(`${runTs} [matrix] N*N=${matrix.N_creators}x${matrix.N_actors}=${matrix.total_modes} dry_runs=${runs.length} local_clis_working=${avail}/${Object.keys(clis).length} armed=${ARMED} quote_policy=CENTRAL->TOROSOL->VRF_NASH_RANDOM pump='if it can quote, do quote'(daemon only) creator_modes=${JSON.stringify(byCreator)}`);
if (once) process.exit(0);
