# Kingmaker Launch Composer — program spec (draft 2026-12-17)

One permissionless Solana program that composes Pump.fun / PumpSwap launches with fee routing, creator-fee buybacks, Orca side-pool blessing under our configs, and incentivized cranks.

## Live context this plugs into

- mac1 `Jaretts-MacBook-Pro.local`: 49 `com.stacc.*` / `fun.stacc.*` / etc. LaunchAgents loaded; `com.stacc.kash.dash-hub` runs `ops/telemetry_hub.ts` (every 1s builds `/snapshot` and pushes https://kash-dash.jarettrsdunn.workers.dev/latest) and pulls mac2 state via SSH every 6s (`POST /m2`).
- mac2 `Williams-MacBook-Pro-2.local`: 31 LaunchAgents; the four that feed kash-dash are `com.stacc.torosol.{fleet,deadzone,keeper,empire-harvester}` via state files `fleet_inducer_state.json`, `meteora_deadzone_live_state.json`, `keeper_state.json`, `empire_fee_harvester_v1_state.json`.
- kash-dash strategy tiles are built in `ops/telemetry_hub.ts`; adding a tile for this program is one entry in `strategys` + reading a state JSON.
- Orca ownership: config `2JFwRaPCGHEaMKBqHWzAx4bZS8ZRQ9GohUzG3fKYB52Z` (grandfathered 12Nqk2jy config, ts 256, 100bp default) and Kingmaker config `7f194XfjynGkn3ayWmfzBqBssBFyUep31We6GtXfFVC` (600bp, ts 256). `fee_authority` and `collect_protocol_fees_authority` = `12Nqk2jyA3XNe3rPxAaLFixytmohnMrBfCsdwrCfWNm2`; DAO cut 0%; protocol share 25%; LP share 75%.
  - Pool init (`initialize_pool_v2`), dynamic tick arrays, open position, increase liquidity need **no 12N signature**.
  - `set_fee_rate` and `collect_protocol_fees_v2` need 12N (one-time handoff to ComposerConfig PDA makes them permissionless).
- Pump: creator vault is `PDA(["creator-vault", creator], pump)` / AMM `PDA(["creator_vault", coin_creator], pump_amm)`. A program PDA set as `creator` / `coin_creator` can sign `collect_creator_fee_v2` / `collect_coin_creator_fee` via `invoke_signed`; `sweep_creator_fee` is permissionless.
- Closed programs: on-chain ProgramData closed = dead program IDs (account still executable, cannot redeploy same address). Source + keypairs remain usable for fresh program IDs or as modules in a live upgradeable program.
  - Closed IDs: `FKmWqyTjigXye2escSanximyM8N6pm4SPdQCeNi6n9EH` (maxtier), `826BVFL3MTKJgc81BbLhdQYBYYgDRzTBXJCTnoBpUX4H` (kash-longtail), `GuF6t23vMVp2aNahBynLtWCs44Zkkfz6QdvxaJ3vGdmR` (kash-perp), `DBYLkLSCrtQgP87QwKxGbXGNcVfgXbbcTp8HXxqR5EEE` (plasma), `DrWbq9vYZwRJXEr9XZ2K2V2qaZAxxQdTWrdgwhfZPAzL` (kash-tranche), `Hn4eSdQBRFm8WbGBR9Hjnhqe5wsSR3ciFqXccQa6WExV` (kash-lending), `2K3KDuGMerUZsXw9xzihyZcUL2mp41HAptnh6Lcd7j9J` (delta-lp-vault), `AZTjMdeNxb6GGEpqbmE67w36X5ohoN2zxjC7WAy6u9bZ` (real-world-gacha), `FyFCRQhPQL3fJETgaVfE41AkYzHquHzJwhMBMGABByvC` + `4wvM7wd7ffSeJxyDZtqwpaXFMr7v64ijF9bJUCtj8yu1` (100x-broker hooked/dnvault), `6LkXTywAym1ZEM229yGMN3zXAMtgyDf5cZHVVbFtyTNm` (kash-wrap thin adapter), `6bRsr7p43ABMLtw4ctKFyq1iez5XtTBJnYFDaZYq9WXs` + `5KTyVWiK4uT5HXqZdg9Cr2vxERi6AFTjXvHjiYrc8YXH` + `6cTQx6vvnJomCoKVa5buNyjzUGu2B8odyG4eD9D6mfwL` (ray-gauges), `7LHp1cBFPnEMvyLHbbQ9qsXtDby8JdTv1QFrYkcNDPeN` (kash_protocol monolith).
  - Sources: `programs/kash_{longtail,perp,tranche,lending,wrap,protocol}`, maxtier in `~/recovery/staccbot-tg-untracked/maxtier`; others keypair-only locally.
  - Live programs (reuse CPI/IDL patterns): `62sN5ruWpmEssLxmfwgvEPpsE9oAcUAhJgtWeDdNahHP` (toro-protocol wrap), `Fwd8W2RJ3ptGutucK1aTUYfe8iXj37WtjQBzUx7awF9K` (wrap_nav), `34xEGh8xQdeovFrvP4owSYFsSFWRXyPbfeRe23qHWsbT` (blender venue), `HirHjxmZgxUyigcAPQQVwhu2Q1JxSAtxPcjhHfUKdBkM` (blender vaults), `9ThRixp46TwtAhjxn2apyojMogQr3vvXUCBCsNrhFSgC` (blender binary), `HKiSnPXaozmjKS3LavS4ic6w5JghC15gQKX7RYAwC24V` (doublemint), `4GMGc9aorW8GAWhAY3GrskuEX5PWnxwka9XGvYvz8Fvj` (holo-escrow), plus `toroWtvp7DNVwSBp3RiYf3g8yydrmRUgmmvfHkwBbqG` on mac2.
- Existing off-chain code to port: `ops/pump_launcher.ts`, `ops/live_arb_inducer.ts` (exact Orca ix encodings + Pump fee claims), `ops/seed_orca_pol_mesh.ts`, `ops/graph_inducer.ts`, `ops/fee_wall_engine.ts`.

## Program accounts (all PDAs, no admin custody)

| Account | Seeds | Fields |
|---|---|---|
| `ComposerConfig` | `["composer"]` | bump, admin (params only), orca_program, orca_config, pump_program, pump_amm_program, bounty_bps (500), min_bounty (quote atoms), max_bounty_bps (1500), max_slippage_bps (300), paused flags |
| `Route` | `["route", base_mint]` | bump, base_mint, quote_mint, venue u8 (PumpCurve/PumpSwap/PumpCoinQuote), creator_authority_bump, bonding_curve, pool, orca_config, orca_pool, orca_position, tick_spacing, blessed bool, paused bool, lifetime stats (fees_collected, bounty_paid, quote_bought, base_bought, base_burned, buybacks, last_crank_slot) |
| `CreatorAuthority` | `["creator", base_mint]` | signer PDA set as Pump `creator` / PumpSwap `coin_creator`; signs fee collection |
| `QuoteFeeVault` | ATA(route PDA, quote_mint) | holds collected creator + Orca fees until crank |
| `BaseBuybackVault` | ATA(route PDA, base_mint) | receives swap output, then burns in same instruction |

## Instructions

1. `launch_pump_v2` (permissionless launcher)
   - CPI `Pump.create_v2` with `creator = CreatorAuthority PDA` (works for SOL, USDC, or pump-coin quote up to depth 5 via official remaining accounts).
   - Optional dev buy via `create_v2_and_buy_v2`; initialize `Route`, vaults.
2. `bless_orca_pool` (permissionless)
   - CPI Orca `initialize_pool_v2` under our config (use `7f194Xfj...` 600bp for Kingmaker; `2JFwRaPC...` 100bp for cold), `initialize_dynamic_tick_array` x2, `open_position_with_token_extensions`, `increase_liquidity_v2`.
   - One-sided ask ladder seeded from 85% of dev-bought base tokens; ephemeral token-vault A/B and position-mint keypairs are transaction signers forwarded to CPI.
   - Position NFT goes to route-owned token account; marks `blessed = true`, emits `PoolBlessedEvent`.
3. `crank_buyback` (permissionless, pays cranker)
   - Optional CPI `Pump.sweep_creator_fee` / `PumpSwap.sweep_creator_fee`; then `Pump.collect_creator_fee_v2` or `PumpSwap.collect_coin_creator_fee` signed by CreatorAuthority into QuoteFeeVault.
   - Measure quote delta; `bounty = clamp(delta * bounty_bps / 10_000, min_bounty, delta * max_bounty_bps / 10_000)`; pay cranker quote ATA; if `delta` below threshold return Ok (no-op).
   - Swap `delta - bounty` quote→base: route `Pump.buy_exact_quote_in_v3` (curve), `PumpSwap.buy_exact_quote_in_v2` (migrated canonical pool), or `Orca.swap_v2`; enforce min_out against route config max_slippage_bps (oracle = curve/pool reserves or caller min_out bounded).
   - Burn base output via Token / Token-2022 `burn` signed by route PDA. Update stats, emit `BuybackEvent`.
4. `crank_orca_fees` (permissionless)
   - `collect_fees_v2` from route-owned position (LP 75%) + `collect_protocol_fees_v2` for pool (25%) once config `collect_protocol_fees_authority` is handed to `ComposerConfig` PDA (one-time 12N signature).
   - Same bounty/buyback/burn split.
5. `arb_swap` (optional)
   - Two-leg atomic swap across graph edges (curve ↔ PumpSwap ↔ Orca) using caller funds; caller keeps profit (`min_profit`), optional `arb_fee_bps` of profit to QuoteFeeVault. External searchers can also arb the public venues directly.
6. `set_route_params` / pause — admin only, bounded (cannot move funds, cannot change PDAs/authorities).

## Fee facts driving the math (popped live)

- Pump curve, SOL/USDC quote: protocol 95 + creator 30 bps (125 bps total) + block0 tax 100 bps only in creation slot for non-tax-exempt wallets.
- Pump curve, pump-coin quote (exotic): flat protocol 95 + creator 30 bps; per-coin `creator_fee_bps > 0` replaces creator 30 (79.8% of 124,557 nested coins have custom; common 30/100/300 bps).
- PumpSwap canonical SOL pool: tiered (tier 0: 2 LP / 93 protocol / 30 creator; 420 SOL mcap: 20/5/95; decays to 20/5/5 at 98.4k SOL). Pump-coin quote (exotic): flat 20 LP / 5 protocol / 5 creator at any mcap; creator override replaces 5. Non-canonical pool: 25/5/0.
- Orca Kingmaker config: 600 bps pool fee = 75% LP (route position) + 25% protocol (config collect authority), 0% Orca DAO cut.
- Buyback crank payout: default 5% of collected fees; set threshold so average bounty > tx + priority cost (at 0.0005 SOL threshold, sim avg 0.00003 SOL = ~2x tx cost — thin; 0.002 SOL threshold = ~0.0001 SOL = ~6.7x). Recommend 10% bounty or 0.002–0.005 SOL minimum threshold.

## Kingmakers gist translation + honesty

- Gist (Pons/Robinhood): 259 liquidity rigs added side-pool liquidity on >=5 launches; charts first blessed by a rig graduated 12.0% vs 5.6% matched (main), 13.4% vs 10.0% (holdout) — 1.3–2.1x; effect concentrated 15 min–12 h; rigs' curve flow -0.20 ETH; profit mostly from graduated pools; retail loss unbounded.
- On Solana, the program is the persistent permissionless rig: every launch is "blessed" with an Orca side pool under our 600bp config at launch; creator fees buy back+burn the launch token; arbs keep curve/PumpSwap/Orca aligned and pay our fee -> fee income -> more buyback. This reproduces the gist mechanism (side-pool liquidity + fee-funded demand), not a guaranteed up-only chart. Do not wash trade / fake volume; no wash trading in gist (rigs added real LP).
- `e2e_sim.py` output: demand scenario (0.04 SOL/step, 24 steps) curve +6.29%, 78,492 tokens burned, 4 cranks, bounty 0.00012 SOL total; supply scenario (0.02 SOL/step) curve -3.14% despite 2 buyback cranks — buyback is a bid, not a floor.

## E2E rollout

1. Local: `python3 ops/launch_composer/e2e_sim.py` (runs now).
2. Surfpool/LiteSVM fork: build program, deploy to local fork, launch one Pump coin via composer, create Orca pool under 7f194Xfj (or 2JFwRaPC) on fork, simulate buys, call crank_buyback, assert bounty/burn/ownership; simulate arb and assert profit split.
3. One-time authority handoff (12Nqk2jy signs): `set_collect_protocol_fees_authority` and optionally `set_fee_authority` on chosen config -> ComposerConfig PDA.
4. Mainnet: deploy fresh program ID (closed IDs cannot be reused), launch one test coin, run crank loop via new launchd label (optional, since permissionless), publish tile to kash-dash (`strategys` + state JSON).
