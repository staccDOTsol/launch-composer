# launch_composer (Anchor v2 / Pinocchio)

Permissionless launchpad fee-routing composer for Solana mainnet.

- Program ID: `GW9GbUmt39QZ7spBxMWAESjGcbZmJZccvTQ93gCBpD68`
- Framework: `anchor-lang = 2.0.0-rc.4` (Pinocchio-backed) + raw Pinocchio CPIs
- Build: `cargo build-sbf --tools-version v1.57`
- Test: `cargo test` (default rustc 1.98.1, `litesvm 0.18.2`)
- Mock venue fixture: `tests/mock_venue` (`cargo build-sbf --tools-version v1.57 --manifest-path tests/mock_venue/Cargo.toml`)

## Mainnet constants

- Central token / primary LP quote: `CafNJDCEJ1cBZzAt6gboYezTmW6RLE4bJr6NrVWopump`
- Secondary LP quote: `Gmd2K22WVRjhMH7eFfAWNa2y782zKSgHcgd8Gd457Mzt` (toroSOL)
- Orca Whirlpools: `whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc`
- Orca Kingmaker config (600bp): `7f194XfjynGkn3ayWmfzBqBssBFyUep31We6GtXfFVC`
- Orca cold config (100bp): `2JFwRaPCGHEaMKBqHWzAx4bZS8ZRQ9GohUzG3fKYB52Z`
- Pump: `6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P`; PumpSwap `pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA`
- Switchboard v3 VRF: `SBondMDrcV3K4kxZR1HNVT7osZxAHVHgYXL5Ze1oMUv`

## Instructions (`#[discrim = n]`)

| Disc | Instruction | Purpose |
|---:|---|---|
| 0 | `init_config` | Config PDA `[b"composer-config"]` |
| 1 | `launch_route` | Per-launch Route PDA `[b"route", base_mint]` with creator-configurable split (6 bps buckets summing to 10,000) |
| 2 | `configure_split` | Creator-only split update by launch |
| 3 | `init_graph_vault` | Per-quote GraphVault PDA `[b"graph-vault", quote_mint]` |
| 4 | `bless_orca_pool` | Permissionless Orca `initialize_pool_v2` CPI; primary = central token, secondary = toroSOL (secondary requires primary) |
| 5 | `collect_fees` | Permissionless Pump/PumpSwap/Orca fee collection into route quote vault |
| 6 | `crank_fees` | Split distribution (buyback/back-to-creator/graph_extend/lp_add/bounty/treasury); optional venue buyback CPI + burn |
| 7 | `commit_randomness` | Commit seed hash / VRF mode at RandomnessState PDA `[b"randomness", request_key]` |
| 8 | `reveal_randomness` | Later-slot SHA-256 commit-reveal verification |
| 9 | `fulfill_vrf` | Switchboard-v3-style oracle fulfillment gated by `config.vrf_authority` |
| 10 | `crank_graph_extend` | Consumes randomness, picks tick spacing [256/128/64/32] + seed bps, Orca pool init CPI, seeds pool quote vault from GraphVault, pays cranker tip, creates GraphEdge PDA |
| 11 | `crank_lp_add` | Consumes randomness, Orca `increase_liquidity_v2` CPI funded from GraphVault, pays cranker tip, updates GraphEdge |
| 12 | `crank_arb` | Two-leg Orca swap_v2 caller-funded arb; profit share to GraphVault |
| 13 | `set_config` | Authority-only bounded config update |
| 14 | `set_route_paused` | Creator-only pause per launch |

## Tests

- `cargo test`: 5 host unit tests + 2 SBF e2e tests (`tests/e2e_sbf.rs`) on LiteSVM 0.18.2.
- E2E covers: init_config, launch_route (bad split rejected), configure_split, init_graph_vault, commit/reveal randomness (same-slot & wrong-seed rejected), fulfill_vrf, crank_fees split with real SPL Token transfers, collect_fees mock Pump CPI, bless_orca_pool mock Orca CPI + duplicate rejection, crank_graph_extend with revealed seed + real quote transfer + GraphEdge init, crank_lp_add with fulfilled VRF + real quote transfer + tip, crank_arb no-profit path reaching both mock Orca swap CPIs and rejecting with slippage.

## Final additions (mainnet shipped)
- Program deployed + upgraded on Solana mainnet (SBPFv3): `GW9GbUmt39QZ7spBxMWAESjGcbZmJZccvTQ93gCBpD68`, ProgramData `9c1CZGsnPHkBEAS1eChsPg9xejQzKY9NBnuUtvNp4xSz`, authority `iyS2ASZVYvW1FUBsuzbNeAmzCpxQXCavmGFBHL9zPxD` (vault), binary 192,632 B.
- `set_lp_shares` (discrim 15): creator-configurable creator/dev LP share bps of Orca LP adds; dev 331n hard floor 500 bps (5%); combined cap 5000 bps.
- `lock_lp_position` (discrim 16): permissionless lock of creator/dev PDA-owned Orca positions via Orca `lock_position` (LockType::Permanent).
- `crank_lp_add_split` (discrim 17): atomic 3-position real Orca `increase_liquidity_v2` (graph + creator + dev 331n), 45 remaining accounts, v0 LUT in UAT.
- `collect_lp_fees` (discrim 18): real Orca `update_fees_and_rewards` + `collect_fees_v2` for graph/creator/dev positions; pays creator wallet, 331n `331nEBz4i3XjyaUHVyHnpw9xBoW7D6P1qMPnUPd76Mth`, or graph vault authority.

## Mainnet toroSOL / multi-quote + Pump + indexing additions
- `launch_pump_v2` (discrim 19): Pump `create_v2` raw CPI with custom quote support; mainnet launches executed for WSOL + USDC quotes with 5 players and real gist-hosted generated metadata (Pump itself rejects CENTRAL/toroSOL quotes with `UnsupportedQuoteMint` 6063).
- `launch_route_quote` (discrim 20): Route initialization for arbitrary quote mint/decimals (e.g., toroSOL 9dp).
- Token-2022 fix: all composer quote transfers (graph extend seed/tip, LP add shares/tip, arb fee) now use `transfer_checked` instead of legacy `Transfer`, fixing real toroSOL (Token-2022 + transfer-fee) CPIs.
- `arb_crank.cjs`: real on-chain GraphEdge → Orca pool → vault reserve discovery, pair spread/net-bps calculation, writes `state/arb_edges.json`; dry-run default, armed path gated by `LAUNCH_COMPOSER_ARMED=1` + `LAUNCH_COMPOSER_KEYPAIR`.
- toroSOL acquired on mainnet via direct Orca swap on SOL/toroSOL pool `3m5V1UfeYiFUiMRQxvdZQv6kktUcSCHzbMa4HsVSt2Up`; 50M atoms sent to toroSOL GraphVault (49.5M net after 5% T22 fee).
