#!/usr/bin/env node
/** 24/7 player grid daemon: runs the 5-player mainnet E2E (Kingmaker + cascades) on a loop.
 *  Every cycle = 12 real mainnet actions by our 5 players, zero external users.
 *  Writes state/player_daemon_status.json + appends state/player_daemon.log. */
const fs = require('fs'), path = require('path');
const { runE2E } = require('./player_e2e.cjs');
const STATE = path.join(__dirname, 'state');
const INTERVAL_MS = Number(process.env.PLAYER_GRID_INTERVAL_MS || 180000);
const LOG = path.join(STATE, 'player_daemon.log');
const STATUS = path.join(STATE, 'player_daemon_status.json');
function log(line) { const l = `${new Date().toISOString()} ${line}\n`; fs.appendFileSync(LOG, l); console.log(l.trim()); }
(async () => {
  const cyclesArg = process.argv.find((a) => a.startsWith('--cycles='));
  const maxCycles = cyclesArg ? Number(cyclesArg.split('=')[1]) : Infinity;
  let cycle = 0;
  while (cycle < maxCycles) {
    cycle++;
    const started = Date.now();
    try {
      log(`[grid] cycle ${cycle} start`);
      const out = await runE2E({ log: (m) => log('[grid] ' + m) });
      const status = { ts: new Date().toISOString(), cycle, ok: true, actions: out.receipts.length, durationMs: Date.now() - started, latest: out.receipts.map((r) => ({ actor: r.actor, action: r.action, sig: r.sig || r.tx || null })) };
      fs.writeFileSync(STATUS, JSON.stringify(status, null, 2));
      log(`[grid] cycle ${cycle} DONE ${out.receipts.length} real mainnet actions in ${Date.now() - started}ms`);
    } catch (e) {
      const status = { ts: new Date().toISOString(), cycle, ok: false, error: String(e.message || e).slice(0, 600), durationMs: Date.now() - started };
      fs.writeFileSync(STATUS, JSON.stringify(status, null, 2));
      log(`[grid] cycle ${cycle} FAIL ${status.error}`);
    }
    if (cycle < maxCycles) await new Promise((r) => setTimeout(r, INTERVAL_MS));
  }
})();
