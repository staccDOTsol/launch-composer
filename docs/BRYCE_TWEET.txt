CafNJDCEJ1cBZzAt6gboYezTmW6RLE4bJr6NrVWopump is the central quote asset of toro compose — the FIRST quote for every launch exploding into Orca pools. Quote policy: CENTRAL first → toroSOL second → then the quote is randomized by Nash + VRF. Pump is "if it can quote, do quote" — that rule is only for our player/daemons; the program and users are not restricted at all (any quote mint works).

We didn't build another launchpad. We built the mechanism-design layer that turns launch fees into locked Orca liquidity, burns, and a permissionless crank economy. Live on Solana mainnet.

Repo: https://github.com/staccDOTsol/launch-composer
UI: https://nash.trading (HTTPS live 200) / https://nash-trading.jarettrsdunn.workers.dev
Program: GW9GbUmt39QZ7spBxMWAESjGcbZmJZccvTQ93gCBpD68

HYPOTHESIS (stated before the build): Launchpads don't fail on throughput, they fail on incentive compatibility. If every actor — creator, dev, buyer, seller, sniper, copytrader, cranker, arbitrageur — faces a truthful on-chain payoff (5% hard floor for dev stacc, permanently locked creator/dev Orca positions, six-bucket fee split validated on-chain, random graph extension, arb profit shared with the graph vault), permissionless actors do the work a team would otherwise do by hand. The chain is commodity. Mechanism design is the product.

1/ WHAT WE SET OUT TO DO — painpoints, ethos, provenance

Painpoints we refused to accept:
• Launch fees are rent extraction. Creators promise "LP locked" with a screenshot; devs dump; snipers front-run; buyers can't verify commitments; cranking is charity; arbitrage leaks value out of the ecosystem.
• Launchpads are gatekept venues, not composable infrastructure: Pump, Meteora DBC/DAMM/DLMM, Raydium LaunchLab/CPMM/CLMM, Orca, bonk.fun/believe/boop/moonshot — every new token is a silo with its own config maze.
• Token-2022 transfer-fee quotes like toroSOL are treated as second-class citizens.

Ethos:
• Truth on-chain or it didn't happen: every claim has a program account, a tx signature, or an executable test.
• Mechanism over marketing: instead of writing "aligned incentives" in a deck, put a payoff matrix on the page and compute every pure and mixed Nash equilibrium live in JS.
• Permissionless and unrestricted: no admin custody; pause is bounded to route creation; configs and partner metadata are indexed from chain; any quote mint can be passed to launch_route_quote / launch_pump_v2 — the program enforces payoffs, not a preferred-asset list.
• The dev floor is non-negotiable: stacc gets ≥5% of every LP add (500 bps), combined creator+dev ≤50%, both locked separately forever via Orca lock_position. Creators can't vote themselves out of the floor.

Provenance:
• Anchor v2 (anchor-lang 2.0.0-rc.4) + Pinocchio, built and deployed as SBPFv3. Mainnet rejects v0/1/2; local Solana CLI refuses v3 — so we wrote our own JS loader deployer with ExtendProgram and slot-gated upgrades.
• 21 instructions, discriminators 0–20.
• Orca configs: Kingmaker 600 bps 7f194XfjynGkn3ayWmfzBqBssBFyUep31We6GtXfFVC and Cold 100 bps 2JFwRaPCGHEaMKBqHWzAx4bZS8ZRQ9GohUzG3fKYB52Z; on-chain authorities verified.
• Quote order: CENTRAL CafN…pump first, toroSOL Gmd2K22WVRjhMH7eFfAWNa2y782zKSgHcgd8Gd457Mzt second, then VRF/Nash-randomized from eligible quotes. Explicit mints always win — program/users unrestricted.

2/ HIT RATE ON SPEC ITEMS — details, issues overcome, receipts

Spec hit rate: 16 shipped, 1 external capability handled (Pump QuoteControl), plus explicit next-batch items below.

✅ Anchor v2 program live on mainnet, SBPFv3, 215,904 B — ProgramData 9c1CZGsnPHkBEAS1eChsPg9xejQzKY9NBnuUtvNp4xSz. Issue: mainnet rejected SBPF v0/1/2 and CLI 3.1.14 refused v3 → custom SBPFv3 deployer with 10,240-byte ExtendProgram and one-slot wait.

✅ 21 live instructions incl. launch_route_quote (any custom quote mint) and launch_pump_v2 (Pump create_v2 CPI with a quote mint and route init atomically; quote mint is caller-chosen, not constrained by us).

✅ Six-bucket fee split on-chain with hard validation (sum 10,000; bounty ≤2,000; graph buckets ≤6,000).

✅ Creator + dev stacc LP shares, dev floor 500 bps, combined cap 5,000 bps; three separate Orca positions in one instruction (crank_lp_add_split, 45 remaining accounts, v0 + Address Lookup Table on mainnet).

✅ Permanent locks via real Orca lock_position. Issue: Orca requires both funder and position_authority as signers — fixed with dual PDA seeds; frozen state=2 + LockConfig verified on-chain.

✅ Fee claims: Orca update_fees_and_rewards then collect_fees_v2, 15 remaining accounts; mainnet claims paid creator +44,995, dev stacc +20,997, GraphVault +233,976.

✅ crank_fees: routes 6 buckets, swaps buyback leg through real Orca swap_v2, burns the bought base. CENTRAL Phase 5 totals: fees 5,000,000 / bought 1,500,000 / burned 1,282,148.

✅ Commit–reveal + Switchboard v3 randomness with one-shot consumption, slot gating, SHA-256 seed binding, VRF account bound at commit.

✅ Surfpool mainnet-fork UAT 126/126 (61 + 23 + 22 + 20): real Orca pools, profitable arb (3,252,595 gross / 162,629 fee), buyback burn 1,503,982.

✅ Mainnet smoke 11/11 with 5 funded players as creators/buyers/sellers; mainnet Phase 5 on-chain verified 10/10; Pump create_v2 8 real launches in two batches. Batch 1: SENDIT WSOL tx 4TxjryvMRC…, METCAT USDC tx 2WxHthkCCF…, KMWIF WSOL tx 2VvsnzEr9i…, CHADQ USDC tx 2pCW3aqACG… metadata gist https://gist.github.com/staccDOTsol/4419a972552753885b39bf7bd8cbebc1. Batch 2: DIPR mint CGaoe865… tx 3AjysEuvkiDw…, CASC mint CxPjNPtp… tx yYaBYw5YSuzL…, KMBL mint 2SAWRmdp… tx 3niLVFACXKzz…, STCF mint EYtto4DS… tx 3sG7uionqDmR… metadata gist https://gist.github.com/staccDOTsol/92939ff03c1e4f06a134573f6e0d255b; all four had real pre-bond buys AND sells by our players (DIPR buy 3F7ryha5gm / sell gViHHWGE2B; CASC 2v5QzF8NVX / zQarjGQbeN; KMBL 552BvDK1SD / bncChWNgim; STCF 2UXT2J2cfP / 3wWBeWTMu5) — none bonded yet, so post-bond trades execute only if a curve actually grads (bonded=false recorded honestly).

✅ On-chain config index: 10,474 Raydium LaunchLab platform configs / 695 globals observed, 882 Meteora DBC PartnerMetadata + 1 PoolConfig decoded live, 5 LaunchLab platforms decoded, persisted to cache + UI every 8 s in launchd.

✅ Prod-only live UI at nash.trading (HTTPS 200 live) + nash-trading.jarettrsdunn.workers.dev — ONLY program GW9GbUmt39QZ7spBxMWAESjGcbZmJZccvTQ93gCBpD68 launches and their Orca pools: 30 real composer routes, 30/30 generated metadata art+JSON, 8 pump create_v2 launches, real fees/burned/LP adds/split bars/Orca pool liquidity, GraphEdges table, custom lime favicon (data-URI + /favicon.ico 200), editorial dark design, fixed stale-listener crash.

✅ 5-player-only 24/7 E2E GRID — zero external users (12 real txs per cycle, launchd com.stacc.launch-composer.player-e2e cycle 1 DONE 12/12 in 22.3s, next cycle every 180s): buyer swap 2u1uyptf… (1.2M CENTRAL → 1,003,702 base on Kingmaker pool J76dJQ19…), buyer→seller transfer SabXku6t…, seller swap 3TRLVinD… (+532,852 CENTRAL), sniper/copytrader copy buy 5qzq1cT4… + sell 3hir8nd3…, creator agent buy 4A1EPZdT…; claims paid from player-generated fees: creator +33,297, stacc +15,539, GraphVault +173,144; creator fee 3AqGDHGw…; crank_fees 2WRLybKw… turned 250,000 fee into buyback 75,000 + burn 62,225 + graph +100,000 + bounty 12,500 + treasury 12,500 + creator back 50,000; creator/stacc positions stay frozen state=2. Poetry in motion: trades → Kingmaker fees → locked creator/stacc + graph cascades → buyback burn.

✅ toroSOL full cycle — 11/11 verified on mainnet (initial flow 8/11 + resume 3/3):
  • real toroSOL-quoted Orca Kingmaker pool 3mkDuoLA…, GraphVault seeded from 50M toroSOL gross → 44,458,425 net after the Token-2022 transfer fee;
  • 3 real Orca positions, split LP adds 1500/700 → later split into LOCKED creator/dev positions;
  • locks landed on mainnet: creator sig 39RuEpMT2g…, dev stacc sig 3fcrBXWR5r… — both token accounts state=2 (frozen) with real Orca LockConfig accounts;
  • real Orca swaps 3aBBYNDaTM… and 2pYxaKKAJa…; collect_lp_fees paid creator +24,188, dev stacc +11,287, GraphVault +162,474 (first pass) and +8,767 / +4,091 / +45,590 (second pass);
  • crank_fees sig fdnDQuGqAq…: feeVaultReceived 1,188,000 → split + real buyback swap + burn; cumulative route totals fees 5,643,000 / buyback 1,692,900 / burned 1,367,059 / buybacks 3, fee vault zero, GraphVault toroSOL ATA 29,773,027.
  Issues overcome: Token-2022 toroSOL accounts need 182 bytes for the TransferFeeAmount extension (165 fails); dynamic tick arrays are the new cheap sparse version (148 bytes empty / 260 bytes with one initialized tick, not the old dense arrays) and a swap only has 3 tick arrays in the sequence — pushing price past the initialized liquidity band at tick 2816 ran out of initialized dynamic arrays → TickArraySequenceInvalidIndex 6038. Fixed with fresh pool reads, adaptive in-range swaps, and polling past stale RPC reads.

✅ SDK/CLI: crates.io launch-composer-sdk 0.1.1, PyPI launch-composer-sdk 0.1.1 and npm launch-composer-sdk 0.1.1 (latest) all live, adding the quote policy (CENTRAL → toroSOL → VRF/Nash random; Pump plan "if it can quote, do quote" for daemons) across JS/Rust/Python SDKs + CLI quote command.

✅ Pump "if it can quote, do quote" (daemon/player strategy): our launch daemons try the requested quote on Pump create_v2 and let Pump QuoteControl decide. Reality check from probes: QuoteControl accepts WSOL/USDC and rejects CENTRAL/toroSOL with 6063 — recorded as a capability fact, not a blocker. The daemon falls back per plan; the program and users are not restricted: launch_route_quote puts CENTRAL first on Orca, toroSOL second, and arbitrary quote mints always work.

No spin — still cooking: more Pump launches and post-bond trades when a curve actually bonds, armed crank_arb on a live same-base two-pool pair, live tx adapters for graph_extender/arb_cranker/risk_harvester matrix cells (currently honest live_eval on real on-chain reads). nash.trading HTTPS blocker is GONE: Let's Encrypt cert issued and direct https://nash.trading/ returns 200 after SSL/TLS Full (strict) was set on the zone — other builds did not need it because their zones already had working certs/SSL defaults; this new zone had TLS off/unissued.

3/ ECLIPSED EXPECTATION RATE — what beat the imagination

• 5/6 local AI CLIs discovered and working (Claude Code 2.1.346, Codex 0.177.4, Grok 2.0.21, Goose 1.32.0, aichat; Ollama installed but server stopped) inside a 10×10 = 100-mode daemon matrix now RUNNING 24/7 via launchd. Each 180s cycle rotates one creator channel row and executes live with our 5 players: runE2E 12 real Kingmaker txs + real Pump curve buy/sell + creator-channel idea via local CLI/adapters (cycle 1: channel=claude_code DONE, e2e=12, pump buy=5oukKCGq… sell=4ANXNDUCv5…, modes=10/100; full 100-mode sweep every 10 cycles ≈ 30 min).

• Nash tables for everything became a design primitive, not a page: 12 live-computed matrices, NE cells highlighted, mixed equilibria solved. The UI literally argues in payoff matrices: lock game, volunteer's dilemma crank game, arb game, buyback bid game, venue game, sniper trainer, copytrader coordination, metadata game, partner config game, LP split game, pause game, split game. The quote policy itself is a game: CENTRAL first (commitment), toroSOL second (depth), VRF/Nash-random after (anti-grinding).

• Dynamic tick arrays turned out to be the cheap sparse version — 148 bytes empty, 260 bytes with one initialized tick, versus the old dense arrays — and the 6038 after crossing the liquidity edge became a precise mechanism insight: swap sizing must stay inside initialized liquidity or explicitly extend dynamic arrays.

• toroSOL through the Token-2022 transfer fee worked end-to-end on real Orca — graph extend, split LP into permanently locked creator/dev positions, direct fee claims for creator/stacc/GraphVault, and crank_fees buyback swap + burn, all verified on-chain 11/11.

• Prod-only indexing with zero backend: live mainnet composer queries + 30 generated metadata artworks for 30 program routes (8 pump create_v2), 10,485 LaunchLab platform configs observed, 5 decoded live, 882 DBC PartnerMetadata decoded, refreshed on a launchd timer; UI streams mainnet slot every 2.5s, charts from real OHLCV, and swaps/launches through your own wallet. nash.trading serves over real HTTPS (Let's Encrypt).

• Pump create_v2 CPI with real metadata and real players as creators: 4 live coins on the first mainnet batch; the CENTRAL/toroSOL probe produced a concrete QuoteControl fact (6063) and a clean daemon fallback instead of a silent failure.

• Two deployment constraints solved in one afternoon: SBPFv3 deployment + Anchor v2 system-tag compatibility (surfpool 1.10, not 1.1.x), then all four UAT phases green.

The bet was that incentive compatibility is the product. The tables, locks, bounties and burns all point at the same equilibrium: creators lock, buyers buy, crankers crank, arbitrageurs arbitrage — because the payoff says so.

Repo: https://github.com/staccDOTsol/launch-composer
UI: https://nash-trading.jarettrsdunn.workers.dev
Program: GW9GbUmt39QZ7spBxMWAESjGcbZmJZccvTQ93gCBpD68
Central quote (first for Orca): CafNJDCEJ1cBZzAt6gboYezTmW6RLE4bJr6NrVWopump
