# toro compose — Launch Composer

**Mechanism design for Solana launchpads.** A live Anchor v2 / Pinocchio program that turns launch trading fees into locked Orca liquidity, token burns, a permissionless crank economy and an incentive-compatible launch graph — plus SDKs, CLI, UI, on-chain config indexer and an N×N daemon matrix.

- **Program (mainnet):** `GW9GbUmt39QZ7spBxMWAESjGcbZmJZccvTQ93gCBpD68` (SBPFv3, 215,904 B)
- **UI:** https://nash.trading (Nash tables for every mechanism)
- **Central quote asset:** `CafNJDCEJ1cBZzAt6gboYezTmW6RLE4bJr6NrVWopump` (Token-2022, 6 dp)
- **Secondary quote:** `Gmd2K22WVRjhMH7eFfAWNa2y782zKSgHcgd8Gd457Mzt` (toroSOL, Token-2022, 9 dp, 500 bps transfer fee)
- **Orca configs:** Kingmaker 600 bps `7f194XfjynGkn3ayWmfzBqBssBFyUep31We6GtXfFVC` · Cold 100 bps `2JFwRaPCGHEaMKBqHWzAx4bZS8ZRQ9GohUzG3fKYB52Z`
- **stacc:** `staccEBz4i3XjyaUHVyHnpw9xBoW7D6P1qMPnUPd76MTh` (hard floor 500 bps of LP adds; combined creator+dev cap 5000 bps)
- **Config PDA:** `Fi7cn7miba1GgAVjQBpGK2iKiB5UpXTvkJzt4tNmNAdw`
- **ProgramData:** `9c1CZGsnPHkBEAS1eChsPg9xejQzKY9NBnuUtvNp4xSz` (upgrade authority: holoio vault)

## Quote policy — CENTRAL first, toroSOL second, then VRF/Nash random

- **Orca pool expansion:** `CafNJDCEJ1cBZzAt6gboYezTmW6RLE4bJr6NrVWopump` (CENTRAL) is the **first quote for every launch exploding into Orca pools** → toroSOL `Gmd2K22WVRjhMH7eFfAWNa2y782zKSgHcgd8Gd457Mzt` second → then the quote is **randomized by Nash + VRF** (`sha256(seed || index)` over the eligible quote universe). Explicit mints always win.
- **Pump — "if it can quote, do quote":** this is a **player/daemon launch strategy only**. Our daemons try the requested quote on Pump `create_v2` and let Pump QuoteControl decide (probes show WSOL/USDC accepted, CENTRAL/toroSOL rejected with `UnsupportedQuoteMint 6063`), then fall back per plan. **The program and users are not restricted at all** — `launch_route_quote` and `launch_pump_v2` accept any quote mint.
- Encoded in JS/Rust/Python SDKs (`select_orca_quote`, `select_quote`, `pump_quote_plan`, CLI `quote`), the UI create form (CENTRAL → toroSOL → 🎲 random by Nash+VRF with editable seed), and every creator cell of the 100-mode daemon matrix.

Read the full plaintext longform thesis and receipts in [docs/BRYCE_TWEET.txt](docs/BRYCE_TWEET.txt) (identical copy at `docs/TWEET_BRYCE.md`).

## What is in this repo

| Path | What |
|---|---|
| `programs/launch_composer/` | Anchor v2 program source (`lib.rs`, `state.rs`, `cpi.rs`), 21 instructions (discriminators 0–20), unit + SBF e2e tests |
| `ops/launch_composer/uat_*.cjs` | Surfpool mainnet-fork UAT suite: **126/126** checks (61 + 23 + 22 + 20) with real Orca pools, locked positions, split LP adds, fee claims, buyback burn and arb |
| `ops/launch_composer/mainnet_*.cjs` | Mainnet smoke (5 funded players, **11/11**), Phase 5 locked-position/split/claim/crank (**10/10 verified on-chain**), Pump `create_v2` launches (**6/6**, 4 real coins + 2 capability probes), toroSOL full cycle + resume (**11/11 verified on-chain**) |
| `ops/launch_composer/reindex.cjs` | On-chain config indexer: Raydium LaunchLab (10,474 platform configs observed, 5 live-decoded), Meteora DBC (882 PartnerMetadata decoded), launches, routes, graph edges |
| `ops/launch_composer/arb_crank.cjs` | Launchd daemon: GraphEdge discovery, Orca pool parsing, two-leg spread scan |
| `ops/launch_composer/daemon_matrix/` | **N×N daemon matrix**: 10 creator channels × 10 in-eco actor strategies = **100 modes**, each with Nash/mechanism annotation + quote-policy plan (CENTRAL → toroSOL → VRF/Nash random; Pump "if it can quote, do quote" for daemons only); discovers local AI CLIs (Claude Code, Codex, Grok, Goose, aichat, Ollama) |
| `ops/launch_composer/ui/` | `nash.trading` frontend: Explore, Create (all launchpad paths + inputs), Arb Reindex, **Nash Tables** (12 factual equilibrium matrices computed live), Clout Brag |
| `ops/launch_composer/sdk-js/` | npm `launch-composer-sdk`: all 21 instruction builders, PDA helpers, account decoders, embedded IDL, CLI (`npx launch-composer idl|addresses|instructions|pda|decode|encode|nash`) |
| `ops/launch_composer/sdk-rs/` | Rust crate `launch-composer-sdk` — zero dependencies, encoders for all 21 instructions, split/share validators, embedded IDL |
| `ops/launch_composer/sdk-py/` | Python package `launch-composer-sdk` + CLI `launch-composer-py` — zero dependencies, encoders, decoders, IDL |
| `ops/launch_composer/idl/launch_composer.json` | Anchor IDL (21 instructions, 5 accounts, 27 errors, constants) |
| `ops/launch_composer/launchd/` | `com.stacc.launch-composer.reindex` (8 s) and `com.stacc.launch-composer.arb-crank` (4 s) |
| `ops/launch_composer/state/` | Sanitized on-chain reports and receipts (no keypairs, no secrets) |
| `docs/` | Longform thesis/tweet, Nash tables reference, architecture |

## Instruction set (21)

`0 init_config` · `1 launch_route` · `2 configure_split` · `3 init_graph_vault` · `4 bless_orca_pool` · `5 collect_fees` · `6 crank_fees` · `7 commit_randomness` · `8 reveal_randomness` · `9 fulfill_vrf` · `10 crank_graph_extend` · `11 crank_lp_add` · `12 crank_arb` · `13 set_config` · `14 set_route_paused` · `15 set_lp_shares` · `16 lock_lp_position` · `17 crank_lp_add_split` · `18 collect_lp_fees` · `19 launch_pump_v2` · `20 launch_route_quote`

Highlights:
- **Six-bucket split** (buyback / back-to-creator / graph-extend / LP-add / crank bounty / treasury), validated to sum to 10,000 bps on-chain. Creator+graph fees route into `GraphVault` per quote mint.
- **Separate locked LP positions**: `crank_lp_add_split` atomically opens/adds to three real Orca positions (GraphVault PDA, creator PDA, dev stacc PDA); `lock_lp_position` permanently freezes creator and stacc positions via Orca `lock_position` (both funder and position_authority sign as PDAs). Claims use Orca `update_fees_and_rewards` → `collect_fees_v2`.
- **Randomness**: commit–reveal (SHA-256, slot-gated) and Switchboard On-Demand v3 validation; one-shot per request; drives graph seed bps, tick spacing and buyback min-out.
- **Pump `create_v2` via CPI** with custom quote mints and real metadata, creating the route in the same instruction.
- **Multi-quote routes**: CENTRAL, toroSOL (Token-2022 `transfer_checked` with 5% fee accounted), WSOL, USDC.

## Verified receipts (mainnet)

- **Surfpool fork UAT:** 126/126 (Phase 1 61, Phase 2 23, Phase 3 22, Phase 4 20) — real Orca pools, locked creator/dev positions, split LP into frozen positions, fee claims (+44,995 creator / +20,997 devstacc / +233,976 GraphVault), profitable arb (3,252,595 gross / 162,629 fee), buyback burn 1,503,982.
- **Mainnet Phase 5 on-chain (10/10):** pool `J76dJQ19ybdXNpUJjavyR8PAkPej1m8NCduw83omchgx`, edge `6oGweFKz…`, `lpAdds=2`, `totalLpAdded=32,000,000`, creator/dev positions frozen with LockConfig, `crank_fees` totals fees 5,000,000 / bought 1,500,000 / burned 1,282,148, fee vault zero.
- **Mainnet Pump `create_v2` (6/6):** SENDIT WSOL `Dm4v2thX…` tx `4TxjryvMRC…`; METCAT USDC `9v6eA18q…` tx `2WxHthkCCF…`; KMWIF WSOL `DhCSXKNQ…` tx `2VvsnzEr9i…`; CHADQ USDC `FdyMRkMW…` tx `2pCW3aqACG…`. Metadata gist: https://gist.github.com/staccDOTsol/4419a972552753885b39bf7bd8cbebc1. CENTRAL/toroSOL probes hit Pump QuoteControl `UnsupportedQuoteMint (6063)` — protocol fact; these quotes are first-class on composer Orca routes via `launch_route_quote`.
- **toroSOL full cycle on mainnet — 11/11 verified:** acquired via direct Orca swap on SOL/toroSOL pool `3m5V1UfeYiFUiMRQxvdZQv6kktUcSCHzbMa4HsVSt2Up` (tx `ULbgBhVoRpduxWv3…`, +74,827,886 atoms); GraphVault ATA `4PybrYT5qpM2e7U4h8UX7A6X4VvPVz5HTakyp8kkdEq9`. Real toroSOL-quoted Orca Kingmaker pool `3mkDuoLA…` (tickSpacing 64, cheap sparse dynamic tick arrays), 3 real positions, split LP adds 1500/700, then split into **locked** creator/dev positions (lock txs `39RuEpMT2g…`, `3fcrBXWR5r…`; token state=2 + LockConfig). Real swaps `3aBBYNDaTM…`, `2pYxaKKAJa…`; `collect_lp_fees` paid creator +24,188 / dev stacc +11,287 / GraphVault +162,474 (first pass) and +8,767 / +4,091 / +45,590 (second pass). `crank_fees` tx `fdnDQuGqAq…`: feeVaultReceived 1,188,000 → buyback swap + burn. On-chain read-back (`state/mainnet_toros_complete_report.json`): route fees 5,643,000 / buyback 1,692,900 / burned 1,367,059 / buybacks 3, fee vault zero, GraphVault toroSOL ATA 29,773,027. Issues fixed: 182-byte Token-2022 toroSOL accounts, dynamic tick-array sequence (6038) resolved with fresh pool reads + adaptive in-range swaps + polling past stale RPC reads.
- **Config index (live):** 10,474 LaunchLab platform configs / 695 globals observed, 882 Meteora DBC PartnerMetadata + 1 PoolConfig decoded, 5 LaunchLab platforms live-decoded, persisted to `state/onchain_configs_cache.json` and `ui/configs.js`.
- **SDKs/CLI:** crates.io `launch-composer-sdk` 0.1.1 · PyPI `launch-composer-sdk` 0.1.1 · npm `launch-composer-sdk` 0.1.1 accepted via npm staged publishing (temporary `0.0.0-stage` placeholder live while npm finishes processing the tarball). v0.1.1 adds the `quote` policy + `pumpQuotePlan` across JS/Rust/Python SDKs and CLIs.

## Quickstart

```bash
# Rust SDK
cargo test --manifest-path ops/launch_composer/sdk-rs/Cargo.toml

# Python SDK
PYTHONPATH=ops/launch_composer/sdk-py python3 -c "import launch_composer_sdk as s; print(s.set_lp_shares(1500,700).hex())"

# JS SDK + CLI (needs @solana/web3.js)
NODE_PATH=/path/to/node_modules node ops/launch_composer/sdk-js/bin/launch-composer.cjs addresses
NODE_PATH=/path/to/node_modules node ops/launch_composer/sdk-js/bin/launch-composer.cjs nash

# Build SBF v3 binary
cd programs/launch_composer && cargo build-sbf --tools-version v1.57 --arch v3 --sbf-out-dir /tmp/sbfv3lc

# Run daemons (dry-run by default)
node ops/launch_composer/daemon_matrix/matrix_daemon.cjs --list
node ops/launch_composer/reindex.cjs
node ops/launch_composer/arb_crank.cjs
```

Scripts use `UAT_RPC` (default mainnet public RPC) and `UAT_PAYER` (path to a funded keypair JSON, never committed). Armed paths are gated behind explicit env flags (`LAUNCH_COMPOSER_ARMED=1`, `MATRIX_ARMED=1`).

## License

Apache-2.0
