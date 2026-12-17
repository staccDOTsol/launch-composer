# Bryce crowd longform — final tweet text

> Above the fold, first line: **CafNJDCEJ1cBZzAt6gboYezTmW6RLE4bJr6NrVWopump** is the central quote asset of toro compose. Everything routes around it: splits, buybacks, GraphVaults, toroSOL pairs. We didn't ship another launchpad — we shipped the mechanism-design layer that turns launch fees into locked Orca liquidity, burns, and a permissionless crank economy. Live on Solana mainnet. Receipts in repo: https://github.com/staccDOTsol/launch-composer · UI: https://nash.trading

**HYPOTHESIS (stated before the build):** Launchpads don't fail on throughput, they fail on incentive compatibility. If every actor — creator, dev, buyer, seller, sniper, copytrader, cranker, arbitrageur — faces a truthful payoff on-chain (5% hard floor for dev 331n, permanently locked creator/dev Orca positions, six-bucket fee split validated on-chain, random graph extension, arb profit shared with the graph vault), permissionless actors do the work a team would otherwise do by hand. The chain is commodity. Mechanism design is the product.

---

**1/ WHAT WE SET OUT TO DO — painpoints, ethos, provenance**

Painpoints we refused to accept:
- Launch fees are rent extraction. Creators promise "LP locked" with a screenshot; devs dump; snipers front-run; buyers can't verify commitments; cranking is charity; arbitrage leaks value out of the ecosystem.
- Launchpads are gatekept venues, not composable infrastructure: Pump, Meteora DBC/DAMM/DLMM, Raydium LaunchLab/CPMM/CLMM, Orca, bonk.fun/believe/boop/moonshot — every new token is a silo with its own config maze.
- Token-2022 transfer-fee quotes (toroSOL, 500 bps) are treated as second-class citizens.

Ethos:
- Truth on-chain or it didn't happen: every claim has a program account, a tx signature, or an executable test.
- Mechanism over marketing: instead of writing "aligned incentives" in a pitch deck, put a payoff matrix on the page and compute every pure and mixed Nash equilibrium live in JS.
- Permissionless: no admin custody of user funds; pause is bounded to route creation; configs and partner metadata are indexed from chain.
- Dev floor is non-negotiable: 331n gets ≥5% of every LP add (500 bps), combined creator+dev ≤50%, both locked separately forever via Orca `lock_position`. Creators can't vote themselves out of the floor.

Provenance:
- Anchor v2 (`anchor-lang 2.0.0-rc.4`) + Pinocchio, built and deployed as SBPFv3 (mainnet rejects v0/1/2; local Solana CLI refuses v3, so we wrote our own JS loader deployer with `ExtendProgram` and slot-gated upgrades).
- Program: `GW9GbUmt39QZ7spBxMWAESjGcbZmJZccvTQ93gCBpD68` — 21 instructions, discriminators 0–20.
- Orca configs used: Kingmaker 600 bps `7f194XfjynGkn3ayWmfzBqBssBFyUep31We6GtXfFVC` and Cold 100 bps `2JFwRaPCGHEaMKBqHWzAx4bZS8ZRQ9GohUzG3fKYB52Z`; on-chain authorities verified = our configured authority.
- Quotes: CENTRAL `CafNJDCEJ1cBZzAt6gboYezTmW6RLE4bJr6NrVWopump` (native quote), toroSOL `Gmd2K22WVRjhMH7eFfAWNa2y782zKSgHcgd8Gd457Mzt` (Token-2022 9 dp, 5% fee), WSOL, USDC.

---

**2/ HIT RATE ON SPEC ITEMS — details, issues overcome, receipts**

Spec hit rate: **12 shipped, 2 partially shipped, 1 blocked by a third party** (15 items).

1. ✅ Anchor v2 program live on mainnet, SBPFv3, 215,904 B — ProgramData `9c1CZGsnPHkBEAS1eChsPg9xejQzKY9NBnuUtvNp4xSz`. Issue: mainnet rejected SBPF v0/1/2 and CLI 3.1.14 refused v3 → custom SBPFv3 deploy/upgrade loader with 10,240-byte `ExtendProgram` and one-slot wait.
2. ✅ 21 live instructions incl. `launch_route_quote` (custom quote mints) and `launch_pump_v2` (Pump `create_v2` CPI with custom quote + route init atomically).
3. ✅ Six-bucket fee split on-chain with hard validation (sum 10,000; bounty ≤2,000; graph buckets ≤6,000) — receipts in Phase 5.
4. ✅ Creator + dev 331n LP shares, dev floor 500 bps, combined cap 5,000 bps; three separate Orca positions in one instruction (`crank_lp_add_split`, 45 remaining accounts, v0 + Address Lookup Table on mainnet).
5. ✅ Permanent locks via real Orca `lock_position`; issue: Orca requires both funder (idx 0) and position_authority (idx 1) as signers — fixed with dual seeds; frozen state=2 + LockConfig verified on-chain.
6. ✅ Fee claims: Orca `update_fees_and_rewards` then `collect_fees_v2`, 15 remaining accounts; mainnet claims paid creator +44,995, dev 331n +20,997, GraphVault +233,976.
7. ✅ `crank_fees`: routes 6 buckets, swaps buyback leg through real Orca `swap_v2`, burns the bought base; Phase 5 totals fees 5,000,000 / bought 1,500,000 / burned 1,282,148; toroSOL-quote crank landed 2,475,000 atoms fees / 742,500 buyback / 649,946 burned.
8. ✅ Commit–reveal + Switchboard v3 randomness with one-shot consumption, slot gating, SHA-256 seed binding, VRF account bound at commit.
9. ✅ Surfpool mainnet-fork UAT **126/126**: Phase 1 61, Phase 2 23, Phase 3 22, Phase 4 20 — real Orca pools, profitable arb (3,252,595 gross / 162,629 fee), buyback burn 1,503,982.
10. ✅ Mainnet smoke **11/11** with 5 funded players as creators/buyers/sellers; mainnet Phase 5 on-chain verified **10/10**; Pump `create_v2` **6/6** — 4 real launches (SENDIT WSOL tx `4TxjryvMRC…`, METCAT USDC tx `2WxHthkCCF…`, KMWIF WSOL tx `2VvsnzEr9i…`, CHADQ USDC tx `2pCW3aqACG…`) with generated metadata gist `https://gist.github.com/staccDOTsol/4419a972552753885b39bf7bd8cbebc1`.
11. ✅ On-chain config index: 10,474 Raydium LaunchLab platform configs / 695 globals observed, 882 Meteora DBC PartnerMetadata + 1 PoolConfig decoded live, 5 LaunchLab platforms decoded, persisted to cache + UI every 8 s in launchd.
12. ✅ Mechanism-design UI live at **nash.trading**: Explore, Create (all launchpad paths + inputs), Arb Reindex, **Nash Tables** (12 matrices, pure NE by enumeration + 2×2 mixed NE by closed form), Clout Brag. Issue: Cloudflare Pages API returned 500 on old endpoint → deployed as Worker + assets with custom domain route.
13. 🟡 toroSOL full cycle: graph extend real toroSOL-quoted Orca pool `3mkDuoLA…`, 3 real positions, split LP adds landed, second split into locked positions landed, `crank_fees` landed. Issue: Token-2022 toroSOL accounts need 182 bytes for TransferFeeAmount (165 fails); swap tick arrays must span both directions. Lock replay + dev-claim with larger swap finishing now (8/11 recorded, 9th landed after report).
14. 🟡 SDK/CLI published on **crates.io** (`launch-composer-sdk` 0.1.0) and **PyPI** (`launch-composer-sdk` 0.1.0, CLI `launch-composer-py`), IDL 21 ix / 5 accounts / 27 errors. npm `@staccdot/launch-composer-sdk` built and packed — blocked by npm EOTP (2FA OTP required; needs a human hand with an authenticator).
15. ❌ Pump protocol itself rejects CENTRAL/toroSOL as `create_v2` quote via QuoteControl `UnsupportedQuoteMint (6063)` — third-party gate, not our bug. Documented; composer's `launch_route_quote` makes CENTRAL and toroSOL first-class on Orca routes.

Not yet done, no spin: real mainnet Pump buys + sells with more launches, armed `crank_arb` on a live same-base two-pool pair, npm publish with OTP.

---

**3/ ECLIPSED EXPECTATION RATE — what beat the imagination**

- **5/6 local AI CLIs discovered and working** (Claude Code 2.1.346, Codex 0.177.4, Grok 2.0.21, Goose 1.32.0, aichat; Ollama installed but server stopped) inside a **10×10 = 100-mode daemon matrix** — creators via local AI CLIs, trend searches (xAI/Grok, X), on-chain momentum, copycat config launchers × creator agent, in-eco buyer, try-hard sniper trainee, in-eco copytrader, LP cranker, fee cranker, arb cranker, graph extender, lock manager, risk sentinel. Every cell carries its Nash rationale and dry-runs by default; armed mode gated.
- **Nash tables for everything became a design primitive**, not a page: 12 live-computed matrices, NE cells highlighted, mixed equilibria solved. The UI now literally argues in payoff matrices: lock game, volunteer's dilemma crank game, arb game, buyback bid game, venue game, sniper trainer, copytrader coordination, metadata, partner configs, LP split, pause game, split game.
- **toroSOL through a 5% Token-2022 transfer fee** worked end-to-end on real Orca once we fixed 182-byte accounts and full tick-array coverage — accounting for the withheld fee on every split.
- **On-chain config index with zero backend**: two discriminators and curated keys surfaced 10,474 LaunchLab platform configs and 882 DBC partners into the UI from public RPC, refreshed on a launchd timer.
- **Pump `create_v2` CPI with real metadata and real players as creators** — 4 live coins on first mainnet batch; the CENTRAL/toroSOL rejection turned into a concrete protocol finding (6063) rather than a silent failure.
- **Two devnet-to-mainnet deployment constraints solved in one afternoon** (SBPFv3 deployment + Anchor v2 system-tag compatibility discovered on surfpool 1.10, not 1.1.x) then all four UAT phases green.
- **nash.trading registered and live** the same day.

The bet was that incentive compatibility is the product. The tables, the locks, the bounties and the burns all point at the same equilibrium: **creators lock, buyers buy, crankers crank, arbitrageurs arbitrage — because the payoff says so.**

Repo: https://github.com/staccDOTsol/launch-composer
UI: https://nash.trading
Program: `GW9GbUmt39QZ7spBxMWAESjGcbZmJZccvTQ93gCBpD68`
Central quote: `CafNJDCEJ1cBZzAt6gboYezTmW6RLE4bJr6NrVWopump`
