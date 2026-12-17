//! Kingmaker Launch Composer — Anchor v2 (Pinocchio-backed) single program.
//!
//! Composes launchpad fee routing with:
//! - creator-configurable split per launch (buyback / back-to-creator / graph_extend / lp_add / bounty / treasury)
//! - fixed first LP quote = CENTRAL_TOKEN_MINT (CafNJ...pump) and second = toroSOL (Gmd2...)
//! - permissionless, bounty-incentivized fee collection and buyback-and-burn
//! - crate-level Orca graph edges (new pools) + LP depth adds funded by the graph buckets
//! - commit-reveal and Switchboard v3 VRF-gated randomness so graph parameters cannot be ground
//! - permissionless atomic two-leg arb settlement with profit share to graph vault

#![cfg_attr(not(feature = "idl-build"), no_std)]

use anchor_lang::prelude::*;
extern crate alloc;
use alloc::string::String;
use alloc::vec::Vec;
use sha2::{Digest, Sha256};

pub mod cpi;
pub mod state;
use cpi::*;
use state::*;

declare_id!("GW9GbUmt39QZ7spBxMWAESjGcbZmJZccvTQ93gCBpD68");

#[program]
pub mod launch_composer {
    use super::*;

    #[discrim = 0]
    pub fn init_config(
        ctx: &mut Context<InitConfig>,
        default_bounty_bps: u16,
        graph_crank_tip_bps: u16,
        max_slippage_bps: u16,
    ) -> Result<()> {
        require!(default_bounty_bps <= MAX_BOUNTY_BPS, ComposerError::BountyTooHigh);
        require!(graph_crank_tip_bps <= MAX_BOUNTY_BPS, ComposerError::InvalidBps);
        require!(max_slippage_bps <= 5_000, ComposerError::InvalidBps);
        let c = &mut ctx.accounts.config;
        c.authority = *ctx.accounts.payer.address();
        c.central_token_mint = CENTRAL_TOKEN_MINT;
        c.secondary_quote_mint = TOROSOL_MINT;
        c.orca_program = ORCA_WHIRLPOOL_PROGRAM_ID;
        c.orca_kingmaker_config = ORCA_KINGMAKER_CONFIG;
        c.orca_cold_config = ORCA_COLD_CONFIG;
        c.pump_program = PUMP_PROGRAM_ID;
        c.pump_amm_program = PUMP_AMM_PROGRAM_ID;
        c.vrf_program = SWITCHBOARD_VRF_PROGRAM_ID;
        c.vrf_authority = *ctx.accounts.payer.address();
        c.treasury = *ctx.accounts.payer.address();
        c.default_buyback_bps = 8_000;
        c.default_back_bps = 1_000;
        c.default_graph_extend_bps = 300;
        c.default_lp_add_bps = 200;
        c.default_bounty_bps = default_bounty_bps.max(300);
        c.default_treasury_bps = 500;
        c.graph_crank_tip_bps = graph_crank_tip_bps;
        c.arb_fee_bps = 500;
        c.max_slippage_bps = max_slippage_bps;
        c.min_crank_amount = MIN_BOUNTY_ATOMS;
        c.paused = 0;
        c.bump = ctx.bumps.config;
        c._pad = [0u8; 4];
        c.total_fees_routed = 0;
        c.total_buyback = 0;
        c.total_back_to_creator = 0;
        c.total_graph_alloc = 0;
        c.total_bounty = 0;
        c.total_treasury = 0;
        c.total_burned = 0;
        c.total_graph_edges = 0;
        c.total_lp_adds = 0;
        c.total_randomness_consumed = 0;
        log_event(&ConfigInitialized {
            authority: c.authority,
            central_token_mint: CENTRAL_TOKEN_MINT,
            secondary_quote_mint: TOROSOL_MINT,
            orca_kingmaker_config: ORCA_KINGMAKER_CONFIG,
            vrf_program: SWITCHBOARD_VRF_PROGRAM_ID,
        })?;
        Ok(())
    }

    #[discrim = 1]
    #[allow(clippy::too_many_arguments)]
    pub fn launch_route(
        ctx: &mut Context<LaunchRoute>,
        venue: u8,
        base_decimals: u8,
        quote_decimals: u8,
        secondary_quote_decimals: u8,
        buyback_bps: u16,
        back_to_creator_bps: u16,
        graph_extend_bps: u16,
        lp_add_bps: u16,
        bounty_bps: u16,
        treasury_bps: u16,
        back_to: Address,
    ) -> Result<()> {
        require!(ctx.accounts.config.paused == 0, ComposerError::Paused);
        require!(venue <= VENUE_ORCA, ComposerError::InvalidVenue);
        validate_split_bps(
            buyback_bps,
            back_to_creator_bps,
            graph_extend_bps,
            lp_add_bps,
            bounty_bps,
            treasury_bps,
        )?;
        let base = *ctx.accounts.base_mint.address();
        require!(
            !lp_addr_eq(&base, &CENTRAL_TOKEN_MINT) && !lp_addr_eq(&base, &TOROSOL_MINT),
            ComposerError::InvalidQuoteMint
        );
        let (creator_authority, ca_bump) =
            Address::find_program_address(&[CREATOR_SEED, base.as_ref()], &crate::ID);
        let clock = Clock::get()?;
        let route = &mut ctx.accounts.route;
        route.base_mint = base;
        route.quote_mint = CENTRAL_TOKEN_MINT;
        route.secondary_quote_mint = TOROSOL_MINT;
        route.creator = *ctx.accounts.creator.address();
        route.creator_authority = creator_authority;
        route.creator_authority_bump = ca_bump;
        route.back_to = if back_to == Address::default() {
            route.creator
        } else {
            back_to
        };
        route.orca_pool_primary = Address::default();
        route.orca_pool_secondary = Address::default();
        route.venue = venue;
        route.base_decimals = base_decimals;
        route.quote_decimals = quote_decimals;
        route.secondary_quote_decimals = secondary_quote_decimals;
        route.bump = ctx.bumps.route;
        route.blessed_primary = 0;
        route.blessed_secondary = 0;
        route.paused = 0;
        route.creator_lp_share_bps = 1_000; // default 10% of Orca LP adds -> locked creator position
        route.dev_lp_share_bps = MIN_DEV_LP_SHARE_BPS; // mandatory 5% -> locked dev (331n) position
        route._pad = [0u8; 7];
        route.buyback_bps = buyback_bps;
        route.back_to_creator_bps = back_to_creator_bps;
        route.graph_extend_bps = graph_extend_bps;
        route.lp_add_bps = lp_add_bps;
        route.bounty_bps = bounty_bps;
        route.treasury_bps = treasury_bps;
        route.launch_slot = clock.slot;
        route.last_crank_slot = 0;
        route.last_collect_slot = 0;
        route.total_fees = 0;
        route.total_buyback = 0;
        route.total_back = 0;
        route.total_graph = 0;
        route.total_bounty = 0;
        route.total_treasury = 0;
        route.total_burned = 0;
        route.buybacks = 0;
        route.graph_edges = 0;
        route.lp_adds = 0;
        log_event(&RouteLaunched {
            base_mint: route.base_mint,
            quote_mint: route.quote_mint,
            secondary_quote_mint: route.secondary_quote_mint,
            creator: route.creator,
            creator_authority: route.creator_authority,
            buyback_bps,
            back_to_creator_bps,
            graph_extend_bps,
            lp_add_bps,
            bounty_bps,
            treasury_bps,
            launch_slot: clock.slot,
        })?;
        Ok(())
    }

    #[discrim = 2]
    #[allow(clippy::too_many_arguments)]
    pub fn configure_split(
        ctx: &mut Context<ConfigureSplit>,
        buyback_bps: u16,
        back_to_creator_bps: u16,
        graph_extend_bps: u16,
        lp_add_bps: u16,
        bounty_bps: u16,
        treasury_bps: u16,
        back_to: Address,
    ) -> Result<()> {
        require!(
            lp_addr_eq(ctx.accounts.creator.address(), &ctx.accounts.route.creator),
            ComposerError::Unauthorized
        );
        validate_split_bps(
            buyback_bps,
            back_to_creator_bps,
            graph_extend_bps,
            lp_add_bps,
            bounty_bps,
            treasury_bps,
        )?;
        let route = &mut ctx.accounts.route;
        route.buyback_bps = buyback_bps;
        route.back_to_creator_bps = back_to_creator_bps;
        route.graph_extend_bps = graph_extend_bps;
        route.lp_add_bps = lp_add_bps;
        route.bounty_bps = bounty_bps;
        route.treasury_bps = treasury_bps;
        if back_to != Address::default() {
            route.back_to = back_to;
        }
        log_event(&SplitUpdated {
            base_mint: route.base_mint,
            buyback_bps,
            back_to_creator_bps,
            graph_extend_bps,
            lp_add_bps,
            bounty_bps,
            treasury_bps,
            back_to: route.back_to,
        })?;
        Ok(())
    }

    #[discrim = 3]
    pub fn init_graph_vault(ctx: &mut Context<InitGraphVault>) -> Result<()> {
        let quote = *ctx.accounts.quote_mint.address();
        require!(
            lp_addr_eq(&quote, &CENTRAL_TOKEN_MINT)
                || lp_addr_eq(&quote, &TOROSOL_MINT)
                || lp_addr_eq(&quote, &WSOL_MINT)
                || lp_addr_eq(&quote, &USDC_MINT),
            ComposerError::InvalidQuoteMint
        );
        let (authority, authority_bump) =
            Address::find_program_address(&[GRAPH_VAULT_SEED, quote.as_ref()], &crate::ID);
        let gv = &mut ctx.accounts.graph_vault;
        gv.quote_mint = quote;
        gv.authority = authority;
        gv.authority_bump = authority_bump;
        gv.bump = ctx.bumps.graph_vault;
        gv._pad = [0u8; 6];
        gv.total_deposited = 0;
        gv.total_spent_extend = 0;
        gv.total_spent_lp = 0;
        gv.total_crank_tips = 0;
        gv.edges_created = 0;
        gv.lp_adds = 0;
        Ok(())
    }

    #[discrim = 4]
    pub fn bless_orca_pool(
        ctx: &mut Context<BlessOrcaPool>,
        slot_kind: u8,
        tick_spacing: u16,
        initial_sqrt_price_x64: u128,
    ) -> Result<()> {
        require!(ctx.accounts.config.paused == 0, ComposerError::Paused);
        require!(ctx.accounts.route.paused == 0, ComposerError::RoutePaused);
        require!(slot_kind <= 1, ComposerError::InvalidAccount);
        let base = ctx.accounts.route.base_mint;
        require!(
            lp_addr_eq(ctx.accounts.base_mint.address(), &base),
            ComposerError::InvalidAccount
        );
        let expected_quote = if slot_kind == 0 {
            ctx.accounts.route.quote_mint
        } else {
            ctx.accounts.route.secondary_quote_mint
        };
        require!(
            lp_addr_eq(&expected_quote, if slot_kind == 0 { &CENTRAL_TOKEN_MINT } else { &TOROSOL_MINT }),
            ComposerError::InvalidQuoteMint
        );
        require!(
            lp_addr_eq(ctx.accounts.quote_mint.address(), &expected_quote),
            ComposerError::InvalidQuoteMint
        );
        if slot_kind == 0 {
            require!(ctx.accounts.route.blessed_primary == 0, ComposerError::InvalidAccount);
        } else {
            require!(ctx.accounts.route.blessed_primary == 1, ComposerError::NotBlessed);
            require!(ctx.accounts.route.blessed_secondary == 0, ComposerError::InvalidAccount);
        }
        require!(
            lp_addr_eq(ctx.accounts.orca_program.address(), &ctx.accounts.config.orca_program)
                && ctx.accounts.orca_program.account().executable(),
            ComposerError::InvalidProgram
        );
        let is_kingmaker = lp_addr_eq(
            ctx.accounts.orca_config.address(),
            &ctx.accounts.config.orca_kingmaker_config,
        );
        let is_cold = lp_addr_eq(
            ctx.accounts.orca_config.address(),
            &ctx.accounts.config.orca_cold_config,
        );
        require!(is_kingmaker || is_cold, ComposerError::InvalidProgram);
        require!(tick_spacing > 0 && tick_spacing <= 1024, ComposerError::InvalidBps);

        let rem = ctx.remaining_accounts();
        require!(rem.len() >= 14, ComposerError::MissingAccounts);
        require!(
            lp_addr_eq(rem[0].address(), ctx.accounts.orca_config.address())
                && lp_addr_eq(rem[5].address(), ctx.accounts.payer.address())
                && lp_addr_eq(rem[6].address(), ctx.accounts.orca_pool.address())
                && rem[6].is_writable(),
            ComposerError::InvalidAccount
        );
        // mints must be base + expected quote in either order
        let m1 = rem[1].address();
        let m2 = rem[2].address();
        require!(
            (lp_addr_eq(m1, &base) && lp_addr_eq(m2, &expected_quote))
                || (lp_addr_eq(m1, &expected_quote) && lp_addr_eq(m2, &base)),
            ComposerError::InvalidAccount
        );
        orca_initialize_pool_v2(
            [
                &rem[0], &rem[1], &rem[2], &rem[3], &rem[4], &rem[5], &rem[6], &rem[7], &rem[8],
                &rem[9], &rem[10], &rem[11], &rem[12], &rem[13],
            ],
            tick_spacing,
            initial_sqrt_price_x64,
        )?;
        let clock = Clock::get()?;
        let route = &mut ctx.accounts.route;
        if slot_kind == 0 {
            route.orca_pool_primary = *ctx.accounts.orca_pool.address();
            route.blessed_primary = 1;
        } else {
            route.orca_pool_secondary = *ctx.accounts.orca_pool.address();
            route.blessed_secondary = 1;
        }
        log_event(&PoolBlessed {
            base_mint: base,
            quote_mint: expected_quote,
            orca_pool: *ctx.accounts.orca_pool.address(),
            slot_kind,
            tick_spacing,
            initial_sqrt_price_x64,
            slot: clock.slot,
        })?;
        Ok(())
    }

    #[discrim = 5]
    pub fn collect_fees(ctx: &mut Context<CollectFees>, kind: u8) -> Result<()> {
        require!(ctx.accounts.config.paused == 0, ComposerError::Paused);
        require!(ctx.accounts.route.paused == 0, ComposerError::RoutePaused);
        let base = ctx.accounts.route.base_mint;
        let route_key = *ctx.accounts.route.account().address();
        require!(
            lp_addr_eq(ctx.accounts.creator_authority.address(), &ctx.accounts.route.creator_authority),
            ComposerError::InvalidAccount
        );
        require!(
            lp_addr_eq(ctx.accounts.quote_mint.address(), &ctx.accounts.route.quote_mint),
            ComposerError::InvalidQuoteMint
        );
        let qprog = *ctx.accounts.quote_token_program.address();
        require!(
            lp_addr_eq(ctx.accounts.orca_program.address(), &ctx.accounts.config.orca_program)
                && ctx.accounts.orca_program.account().executable(),
            ComposerError::InvalidProgram
        );
        let _ = verify_token_account(
            ctx.accounts.quote_fee_vault.account(),
            &ctx.accounts.route.quote_mint,
            Some(&route_key),
            &qprog,
        )?;
        let rem = ctx.remaining_accounts();
        match kind {
            0 => {
                // Pump collect_creator_fee_v2: Pump requires creator_token_account = ATA(creator_authority, quote_mint);
                // after claiming, program routes it into the route-owned quote_fee_vault (PDA-signed TransferChecked).
                require!(rem.len() >= 10, ComposerError::MissingAccounts);
                require!(
                    lp_addr_eq(rem[0].address(), ctx.accounts.creator_authority.address())
                        && lp_addr_eq(rem[4].address(), ctx.accounts.quote_mint.address())
                        && lp_addr_eq(rem[5].address(), &qprog)
                        && lp_addr_eq(rem[9].address(), &PUMP_PROGRAM_ID),
                    ComposerError::InvalidAccount
                );
                pump_collect_creator_fee_v2([
                    &rem[0], &rem[1], &rem[2], &rem[3], &rem[4], &rem[5], &rem[6], &rem[7],
                    &rem[8], &rem[9],
                ])?;
                // Pump CollectCreatorFeeV2 for WSOL curves transfers native SOL into the creator
                // authority PDA. Wrap it into the route-owned WSOL fee vault via System transfer +
                // SyncNative (both PDAs sign inside this program; no caller-supplied rates/amounts).
                let ca_ai = &rem[0];
                let ca_lamports = ca_ai.lamports();
                let reserve: u64 = 1_000_000;
                if ca_lamports > reserve {
                    let claimed = ca_lamports - reserve;
                    let ca_bump = [ctx.accounts.route.creator_authority_bump];
                    let ca_seeds: &[&[u8]] = &[CREATOR_SEED, base.as_ref(), &ca_bump];
                    system_transfer(ca_ai, ctx.accounts.quote_fee_vault.account(), claimed, ca_seeds)?;
                    token_sync_native(&qprog, ctx.accounts.quote_fee_vault.account())?;
                }
            }
            2 => {
                // PumpSwap collect_coin_creator_fee
                require!(rem.len() >= 8, ComposerError::MissingAccounts);
                require!(
                    lp_addr_eq(rem[0].address(), ctx.accounts.quote_mint.address())
                        && lp_addr_eq(rem[1].address(), &qprog)
                        && lp_addr_eq(rem[2].address(), ctx.accounts.creator_authority.address())
                        && lp_addr_eq(rem[5].address(), ctx.accounts.quote_fee_vault.address())
                        && lp_addr_eq(rem[7].address(), &PUMP_AMM_PROGRAM_ID),
                    ComposerError::InvalidAccount
                );
                pump_amm_collect_coin_creator_fee([
                    &rem[0], &rem[1], &rem[2], &rem[3], &rem[4], &rem[5], &rem[6], &rem[7],
                ])?;
            }
            3 => {
                // Orca collect_fees_v2 (position owned by route PDA)
                require!(rem.len() >= 13, ComposerError::MissingAccounts);
                require!(
                    lp_addr_eq(rem[1].address(), &route_key)
                        && (lp_addr_eq(rem[6].address(), ctx.accounts.quote_fee_vault.address())
                            || lp_addr_eq(rem[8].address(), ctx.accounts.quote_fee_vault.address())),
                    ComposerError::InvalidAccount
                );
                let bump = [ctx.accounts.route.bump];
                let seeds: &[&[u8]] = &[ROUTE_SEED, base.as_ref(), &bump];
                orca_collect_fees_v2(
                    [
                        &rem[0], &rem[1], &rem[2], &rem[3], &rem[4], &rem[5], &rem[6], &rem[7],
                        &rem[8], &rem[9], &rem[10], &rem[11], &rem[12],
                    ],
                    seeds,
                )?;
            }
            _ => return Err(ComposerError::InvalidVenue.into()),
        }
        let clock = Clock::get()?;
        ctx.accounts.route.last_collect_slot = clock.slot;
        Ok(())
    }

    #[discrim = 6]
    pub fn crank_fees(
        ctx: &mut Context<CrankFees>,
        min_tokens_out: u64,
    ) -> Result<()> {
        let rem = ctx.remaining_accounts();
        require!(ctx.accounts.config.paused == 0, ComposerError::Paused);
        require!(ctx.accounts.route.paused == 0, ComposerError::RoutePaused);
        ctx.accounts.route.validate_split()?;
        let base = ctx.accounts.route.base_mint;
        let quote = ctx.accounts.route.quote_mint;
        let route_key = *ctx.accounts.route.account().address();
        let qprog = *ctx.accounts.quote_token_program.address();
        let bprog = *ctx.accounts.base_token_program.address();
        require!(
            lp_addr_eq(ctx.accounts.orca_program.address(), &ctx.accounts.config.orca_program)
                && ctx.accounts.orca_program.account().executable(),
            ComposerError::InvalidProgram
        );
        require!(
            lp_addr_eq(ctx.accounts.quote_mint.address(), &quote)
                && lp_addr_eq(ctx.accounts.base_mint.address(), &base),
            ComposerError::InvalidAccount
        );
        require!(
            lp_addr_eq(&ctx.accounts.graph_vault.quote_mint, &quote),
            ComposerError::InvalidAccount
        );
        let _ = verify_token_account(
            ctx.accounts.quote_fee_vault.account(),
            &quote,
            Some(&route_key),
            &qprog,
        )?;
        let _ = verify_token_account(
            ctx.accounts.creator_back_ata.account(),
            &quote,
            Some(&ctx.accounts.route.back_to),
            &qprog,
        )?;
        let _ = verify_token_account(
            ctx.accounts.cranker_quote_ata.account(),
            &quote,
            Some(ctx.accounts.cranker.address()),
            &qprog,
        )?;
        let (gv_auth, gv_auth_bump) =
            Address::find_program_address(&[GRAPH_VAULT_SEED, quote.as_ref()], &crate::ID);
        let (expected_gv, _) =
            Address::find_program_address(&[GRAPH_VAULT_SEED, quote.as_ref()], &crate::ID);
        require!(
            lp_addr_eq(ctx.accounts.graph_vault.account().address(), &expected_gv),
            ComposerError::InvalidAccount
        );
        let _ = verify_token_account(
            ctx.accounts.graph_vault_ata.account(),
            &quote,
            Some(&gv_auth),
            &qprog,
        )?;
        let _ = verify_token_account(
            ctx.accounts.treasury_ata.account(),
            &quote,
            Some(&ctx.accounts.config.treasury),
            &qprog,
        )?;
        let _ = verify_token_account(
            ctx.accounts.base_buyback_vault.account(),
            &base,
            Some(&route_key),
            &bprog,
        )?;

        let amount = read_token_balance(ctx.accounts.quote_fee_vault.account())?;
        require!(amount >= ctx.accounts.config.min_crank_amount, ComposerError::CrankAmountTooSmall);
        let b_buy = ctx.accounts.route.buyback_bps;
        let b_back = ctx.accounts.route.back_to_creator_bps;
        let b_ge = ctx.accounts.route.graph_extend_bps;
        let b_lp = ctx.accounts.route.lp_add_bps;
        let b_tip = ctx.accounts.route.bounty_bps;
        let b_treas = ctx.accounts.route.treasury_bps;
        let parts = split_amount(amount, b_buy, b_back, b_ge, b_lp, b_tip, b_treas)?;
        let buyback = parts[0];
        let back = parts[1];
        let ge = parts[2];
        let lp = parts[3];
        let bounty = parts[4];
        let treasury = parts[5];
        let graph_amt = ge.checked_add(lp).ok_or(ComposerError::MathOverflow)?;

        let bump = [ctx.accounts.route.bump];
        let route_seeds: &[&[u8]] = &[ROUTE_SEED, base.as_ref(), &bump];
        let route_ai = ctx.accounts.route.account();
        let qdec = ctx.accounts.route.quote_decimals;
        let qmint_ai = ctx.accounts.quote_mint.account();
        let fee_vault_ai = ctx.accounts.quote_fee_vault.account();

        if back > 0 {
            token_transfer_checked(
                &qprog,
                fee_vault_ai,
                qmint_ai,
                ctx.accounts.creator_back_ata.account(),
                route_ai,
                back,
                qdec,
                route_seeds,
            )?;
        }
        if bounty > 0 {
            token_transfer_checked(
                &qprog,
                fee_vault_ai,
                qmint_ai,
                ctx.accounts.cranker_quote_ata.account(),
                route_ai,
                bounty,
                qdec,
                route_seeds,
            )?;
        }
        if treasury > 0 {
            token_transfer_checked(
                &qprog,
                fee_vault_ai,
                qmint_ai,
                ctx.accounts.treasury_ata.account(),
                route_ai,
                treasury,
                qdec,
                route_seeds,
            )?;
        }
        if graph_amt > 0 {
            token_transfer_checked(
                &qprog,
                fee_vault_ai,
                qmint_ai,
                ctx.accounts.graph_vault_ata.account(),
                route_ai,
                graph_amt,
                qdec,
                route_seeds,
            )?;
        }

        let (pump_user_key, pump_user_bump) = Address::find_program_address(&[PUMP_USER_SEED, base.as_ref()], &crate::ID);
        let pu_bump_arr = [pump_user_bump];
        let pu_seeds: &[&[u8]] = &[PUMP_USER_SEED, base.as_ref(), &pu_bump_arr];
        let mut burned = 0u64;
        if buyback > 0 {
            let venue = ctx.accounts.route.venue;
            match venue {
                VENUE_PUMP_CURVE => {
                    require!(rem.len() >= 14, ComposerError::MissingAccounts);
                    require!(
                        lp_addr_eq(rem[7].address(), &SYSTEM_PROGRAM_ID)
                            && lp_addr_eq(rem[9].address(), &PUMP_PROGRAM_ID)
                            && lp_addr_eq(rem[10].address(), &pump_user_key)
                            && lp_addr_eq(rem[13].address(), &ASSOCIATED_TOKEN_PROGRAM_ID),
                        ComposerError::InvalidAccount
                    );
                    let _ = verify_token_account(&rem[11], &base, Some(&pump_user_key), &bprog)?;
                    let _ = verify_token_account(&rem[12], &quote, Some(&pump_user_key), &qprog)?;
                    // fund pump-user's WSOL ATA, unwrap it into native SOL held by pump_user
                    // (Pump buy_exact_quote_in_v3 pulls native SOL for WSOL quotes), then recreate
                    // the empty ATA so Pump's account list stays initialized.
                    token_transfer_checked(
                        &qprog,
                        fee_vault_ai,
                        qmint_ai,
                        &rem[12],
                        route_ai,
                        buyback,
                        qdec,
                        route_seeds,
                    )?;
                    token_close_account(&qprog, &rem[12], &rem[10], &rem[10], pu_seeds)?;
                    create_ata_idempotent(
                        &rem[10],
                        &rem[12],
                        &rem[10],
                        qmint_ai,
                        &rem[7],
                        ctx.accounts.quote_token_program.account(),
                        pu_seeds,
                    )?;
                    pump_buy_exact_quote_in_v3(
                        [
                            &rem[0],
                            ctx.accounts.base_mint.account(),
                            qmint_ai,
                            ctx.accounts.base_token_program.account(),
                            ctx.accounts.quote_token_program.account(),
                            &rem[1],
                            &rem[2],
                            &rem[3],
                            &rem[10],
                            &rem[11],
                            &rem[12],
                            &rem[4],
                            &rem[5],
                            &rem[6],
                            &rem[7],
                            &rem[8],
                            &rem[9],
                        ],
                        buyback,
                        min_tokens_out,
                        pu_seeds,
                    )?;
                }
                VENUE_PUMP_AMM => {
                    require!(rem.len() >= 17, ComposerError::MissingAccounts);
                    require!(
                        lp_addr_eq(rem[1].address(), &route_key)
                            && lp_addr_eq(rem[4].address(), ctx.accounts.quote_mint.address())
                            && lp_addr_eq(rem[5].address(), ctx.accounts.base_buyback_vault.address())
                            && lp_addr_eq(rem[6].address(), ctx.accounts.quote_fee_vault.address()),
                        ComposerError::InvalidAccount
                    );
                    pump_amm_buy_exact_quote_in_v2(
                        [
                            &rem[0], &rem[1], &rem[2], &rem[3], &rem[4], &rem[5], &rem[6],
                            &rem[7], &rem[8], &rem[9], &rem[10], &rem[11], &rem[12], &rem[13],
                            &rem[14], &rem[15], &rem[16],
                        ],
                        buyback,
                        min_tokens_out,
                        route_seeds,
                    )?;
                }
                VENUE_ORCA => {
                    require!(rem.len() >= 15, ComposerError::MissingAccounts);
                    require!(lp_addr_eq(rem[3].address(), &route_key), ComposerError::InvalidAccount);
                    let mint_a_is_quote = lp_addr_eq(rem[5].address(), &quote);
                    let mint_b_is_quote = lp_addr_eq(rem[6].address(), &quote);
                    require!(
                        (mint_a_is_quote && lp_addr_eq(rem[6].address(), &base))
                            || (mint_b_is_quote && lp_addr_eq(rem[5].address(), &base)),
                        ComposerError::InvalidAccount
                    );
                    let a_to_b = mint_a_is_quote;
                    // Orca swap_v2 layout: [7]=token_owner_account_a, [9]=token_owner_account_b
                    // (indices 8/10 are the pool token vaults and must NOT be compared to our vaults).
                    if a_to_b {
                        require!(
                            lp_addr_eq(rem[7].address(), ctx.accounts.quote_fee_vault.address())
                                && lp_addr_eq(rem[9].address(), ctx.accounts.base_buyback_vault.address()),
                            ComposerError::InvalidAccount
                        );
                    } else {
                        require!(
                            lp_addr_eq(rem[9].address(), ctx.accounts.quote_fee_vault.address())
                                && lp_addr_eq(rem[7].address(), ctx.accounts.base_buyback_vault.address()),
                            ComposerError::InvalidAccount
                        );
                    }
                    let sqrt_limit = if a_to_b {
                        ORCA_MIN_SQRT_PRICE_X64 + 1
                    } else {
                        ORCA_MAX_SQRT_PRICE_X64 - 1
                    };
                    orca_swap_v2(
                        [
                            &rem[0], &rem[1], &rem[2], &rem[3], &rem[4], &rem[5], &rem[6],
                            &rem[7], &rem[8], &rem[9], &rem[10], &rem[11], &rem[12], &rem[13],
                            &rem[14],
                        ],
                        buyback,
                        min_tokens_out,
                        sqrt_limit,
                        true,
                        a_to_b,
                        route_seeds,
                    )?;
                }
                _ => return Err(ComposerError::InvalidVenue.into()),
            }
            let is_pump_curve = ctx.accounts.route.venue == VENUE_PUMP_CURVE;
            let (burn_ai, burn_auth_ai, burn_seeds): (&AccountView, &AccountView, &[&[u8]]) = if is_pump_curve {
                (&rem[11], &rem[10], pu_seeds)
            } else {
                (ctx.accounts.base_buyback_vault.account(), route_ai, route_seeds)
            };
            let b_before_burn = read_token_balance(burn_ai)?;
            if b_before_burn > 0 {
                token_burn(
                    &bprog,
                    burn_ai,
                    ctx.accounts.base_mint.account(),
                    burn_auth_ai,
                    b_before_burn,
                    burn_seeds,
                )?;
                burned = b_before_burn;
            }
        }

        let clock = Clock::get()?;
        let cranker_key = *ctx.accounts.cranker.address();
        let route = &mut ctx.accounts.route;
        route.last_crank_slot = clock.slot;
        route.total_fees = route.total_fees.checked_add(amount).ok_or(ComposerError::MathOverflow)?;
        route.total_buyback = route.total_buyback.checked_add(buyback).ok_or(ComposerError::MathOverflow)?;
        route.total_back = route.total_back.checked_add(back).ok_or(ComposerError::MathOverflow)?;
        route.total_graph = route.total_graph.checked_add(graph_amt).ok_or(ComposerError::MathOverflow)?;
        route.total_bounty = route.total_bounty.checked_add(bounty).ok_or(ComposerError::MathOverflow)?;
        route.total_treasury = route.total_treasury.checked_add(treasury).ok_or(ComposerError::MathOverflow)?;
        route.total_burned = route.total_burned.checked_add(burned).ok_or(ComposerError::MathOverflow)?;
        route.buybacks = route.buybacks.checked_add(1).ok_or(ComposerError::MathOverflow)?;

        let gv = &mut ctx.accounts.graph_vault;
        gv.total_deposited = gv.total_deposited.checked_add(graph_amt).ok_or(ComposerError::MathOverflow)?;
        let _ = gv_auth_bump;

        let cfg = &mut ctx.accounts.config;
        cfg.total_fees_routed = cfg.total_fees_routed.checked_add(amount).ok_or(ComposerError::MathOverflow)?;
        cfg.total_buyback = cfg.total_buyback.checked_add(buyback).ok_or(ComposerError::MathOverflow)?;
        cfg.total_back_to_creator = cfg.total_back_to_creator.checked_add(back).ok_or(ComposerError::MathOverflow)?;
        cfg.total_graph_alloc = cfg.total_graph_alloc.checked_add(graph_amt).ok_or(ComposerError::MathOverflow)?;
        cfg.total_bounty = cfg.total_bounty.checked_add(bounty).ok_or(ComposerError::MathOverflow)?;
        cfg.total_treasury = cfg.total_treasury.checked_add(treasury).ok_or(ComposerError::MathOverflow)?;
        cfg.total_burned = cfg.total_burned.checked_add(burned).ok_or(ComposerError::MathOverflow)?;

        log_event(&FeesDistributed {
            base_mint: base,
            total: amount,
            buyback,
            back_to_creator: back,
            graph_extend: ge,
            lp_add: lp,
            bounty,
            treasury,
            burned,
            cranker: cranker_key,
            slot: clock.slot,
        })?;
        Ok(())
    }

    #[discrim = 7]
    pub fn commit_randomness(
        ctx: &mut Context<CommitRandomness>,
        request_id: u64,
        seed_hash: [u8; 32],
        mode: u8,
        vrf_account: Address,
    ) -> Result<()> {
        require!(mode <= RAND_MODE_SWITCHBOARD_V3, ComposerError::InvalidBps);
        if mode == RAND_MODE_SWITCHBOARD_V3 {
            // Bind the exact Switchboard randomness account at commit time so the
            // requester cannot shop across multiple revealed VRF accounts later.
            require!(vrf_account != Address::default(), ComposerError::InvalidAccount);
        }
        let clock = Clock::get()?;
        let r = &mut ctx.accounts.randomness;
        r.requester = *ctx.accounts.requester.address();
        r.vrf_account = vrf_account;
        r.seed_hash = seed_hash;
        r.seed = [0u8; 32];
        r.vrf_result = [0u8; 32];
        r.request_id = request_id;
        r.created_slot = clock.slot;
        r.revealed_slot = 0;
        r.fulfilled_slot = 0;
        r.mode = mode;
        r.state = RAND_STATE_COMMITTED;
        r.used_count = 0;
        r.bump = ctx.bumps.randomness;
        r._pad = [0u8; 4];
        log_event(&RandomnessCommitted {
            request_id,
            requester: r.requester,
            seed_hash,
            mode,
            slot: clock.slot,
        })?;
        Ok(())
    }

    #[discrim = 8]
    pub fn reveal_randomness(
        ctx: &mut Context<RevealRandomness>,
        request_id: u64,
        seed: [u8; 32],
    ) -> Result<()> {
        let clock = Clock::get()?;
        let r = &ctx.accounts.randomness;
        require!(r.request_id == request_id, ComposerError::InvalidAccount);
        require!(r.mode == RAND_MODE_COMMIT_REVEAL, ComposerError::NotCommitMode);
        require!(r.state == RAND_STATE_COMMITTED, ComposerError::RandomnessNotReady);
        require!(clock.slot > r.created_slot, ComposerError::RevealTooEarly);
        let digest = Sha256::digest(seed);
        require!(digest.as_slice() == r.seed_hash, ComposerError::CommitMismatch);
        let r = &mut ctx.accounts.randomness;
        r.seed = seed;
        r.state = RAND_STATE_REVEALED;
        r.revealed_slot = clock.slot;
        log_event(&RandomnessRevealed { request_id, seed, slot: clock.slot })?;
        Ok(())
    }

    #[discrim = 9]
    pub fn fulfill_vrf(ctx: &mut Context<FulfillVrf>, request_id: u64) -> Result<()> {
        let clock = Clock::get()?;
        let requester = ctx.accounts.randomness.requester;
        require!(ctx.accounts.randomness.request_id == request_id, ComposerError::InvalidAccount);
        require!(ctx.accounts.randomness.mode == RAND_MODE_SWITCHBOARD_V3, ComposerError::NotVrfMode);
        require!(
            ctx.accounts.randomness.state == RAND_STATE_COMMITTED && ctx.accounts.randomness.used_count == 0,
            ComposerError::RandomnessNotReady
        );
        require!(clock.slot > ctx.accounts.randomness.created_slot, ComposerError::RevealTooEarly);
        // Real Switchboard On-Demand v3 validation: bound account recorded at commit,
        // owner == configured VRF program, discriminator/authority/seed_slot/reveal_slot/
        // live-value rules enforced.
        require!(
            lp_addr_eq(
                ctx.accounts.switchboard_randomness.address(),
                &ctx.accounts.randomness.vrf_account
            ),
            ComposerError::InvalidAccount
        );
        require!(
            lp_addr_eq(&ctx.accounts.config.vrf_program, &SWITCHBOARD_VRF_PROGRAM_ID),
            ComposerError::InvalidProgram
        );
        let sb = ctx.accounts.switchboard_randomness.account();
        require!(sb.owned_by(&ctx.accounts.config.vrf_program), ComposerError::InvalidProgram);
        let sb_data = sb.try_borrow()?;
        let parsed = parse_switchboard_randomness(&sb_data, &requester, clock.slot)?;
        drop(sb_data);
        let r = &mut ctx.accounts.randomness;
        r.vrf_result = parsed;
        r.state = RAND_STATE_FULFILLED;
        r.fulfilled_slot = clock.slot;
        log_event(&RandomnessFulfilled { request_id, vrf_result: parsed, slot: clock.slot })?;
        Ok(())
    }

    #[discrim = 10]
    #[allow(clippy::too_many_arguments)]
    pub fn crank_graph_extend(
        ctx: &mut Context<CrankGraphExtend>,
        request_id: u64,
        initial_sqrt_price_x64: u128,
        min_seed_bps: u16,
        max_seed_bps: u16,
    ) -> Result<()> {
        require!(ctx.accounts.config.paused == 0, ComposerError::Paused);
        require!(min_seed_bps >= 100 && min_seed_bps <= max_seed_bps && max_seed_bps <= 3_000, ComposerError::InvalidBps);
        let quote = ctx.accounts.graph_vault.quote_mint;
        let qprog = *ctx.accounts.quote_token_program.address();
        require!(
            lp_addr_eq(ctx.accounts.quote_mint.address(), &quote)
                && (lp_addr_eq(&quote, &CENTRAL_TOKEN_MINT) || lp_addr_eq(&quote, &TOROSOL_MINT) || lp_addr_eq(&quote, &WSOL_MINT) || lp_addr_eq(&quote, &USDC_MINT)),
            ComposerError::InvalidQuoteMint
        );
        let (gv_auth, gv_bump) = Address::find_program_address(&[GRAPH_VAULT_SEED, quote.as_ref()], &crate::ID);
        require!(
            lp_addr_eq(&ctx.accounts.graph_vault.authority, &gv_auth)
                && lp_addr_eq(ctx.accounts.graph_vault.account().address(), &gv_auth)
                && lp_addr_eq(&ctx.accounts.graph_vault.quote_mint, &quote),
            ComposerError::InvalidAccount
        );
        let _ = verify_token_account(
            ctx.accounts.graph_vault_ata.account(),
            &quote,
            Some(&gv_auth),
            &qprog,
        )?;
        let _ = verify_token_account(
            ctx.accounts.cranker_quote_ata.account(),
            &quote,
            Some(ctx.accounts.cranker.address()),
            &qprog,
        )?;
        let base = *ctx.accounts.base_mint.address();
        require!(!lp_addr_eq(&base, &quote), ComposerError::InvalidAccount);
        let clock = Clock::get()?;
        let is_kingmaker = lp_addr_eq(
            ctx.accounts.orca_config.address(),
            &ctx.accounts.config.orca_kingmaker_config,
        );
        let is_cold = lp_addr_eq(
            ctx.accounts.orca_config.address(),
            &ctx.accounts.config.orca_cold_config,
        );
        require!(is_kingmaker || is_cold, ComposerError::InvalidProgram);
        let seed_bytes = consume_random_bytes(&mut ctx.accounts.randomness, request_id, clock.slot, ctx.accounts.config.paused)?;
        // Randomly pick a tick spacing that exists as a fee tier on the selected Orca config:
        // Kingmaker (600bp) has [64,128,256,512]; Cold (100bp) has [32,64,128,256].
        let r0 = derive_random_u64(&seed_bytes, 11);
        let tick_spacing = if is_kingmaker {
            match r0 & 3 {
                0 => 512u16,
                1 => 256u16,
                2 => 128u16,
                _ => 64u16,
            }
        } else {
            match r0 & 3 {
                0 => 256u16,
                1 => 128u16,
                2 => 64u16,
                _ => 32u16,
            }
        };
        let r1 = derive_random_u64(&seed_bytes, 29);
        let span = (max_seed_bps - min_seed_bps) as u64 + 1;
        let seed_bps = (min_seed_bps as u64 + (r1 % span)) as u16;
        let gv_balance = read_token_balance(ctx.accounts.graph_vault_ata.account())?;
        let seed_amount = ((gv_balance as u128) * (seed_bps as u128) / 10_000) as u64;
        let tip_bps = ctx.accounts.config.graph_crank_tip_bps as u128;
        let cranker_tip = ((seed_amount as u128) * tip_bps / 10_000) as u64;
        require!(seed_amount > 0, ComposerError::InsufficientGraphVault);
        require!(
            seed_amount.checked_add(cranker_tip).ok_or(ComposerError::MathOverflow)? <= gv_balance,
            ComposerError::InsufficientGraphVault
        );
        let rem = ctx.remaining_accounts();
        require!(rem.len() >= 14, ComposerError::MissingAccounts);
        require!(
            lp_addr_eq(rem[0].address(), ctx.accounts.orca_config.address())
                && lp_addr_eq(rem[5].address(), ctx.accounts.cranker.address())
                && lp_addr_eq(rem[6].address(), ctx.accounts.orca_pool.address())
                && rem[6].is_writable(),
            ComposerError::InvalidAccount
        );
        let m1 = rem[1].address();
        let m2 = rem[2].address();
        let a_is_quote = lp_addr_eq(m1, &quote);
        require!(
            (a_is_quote && lp_addr_eq(m2, &base)) || (lp_addr_eq(m1, &base) && lp_addr_eq(m2, &quote)),
            ComposerError::InvalidAccount
        );
        orca_initialize_pool_v2(
            [
                &rem[0], &rem[1], &rem[2], &rem[3], &rem[4], &rem[5], &rem[6], &rem[7], &rem[8],
                &rem[9], &rem[10], &rem[11], &rem[12], &rem[13],
            ],
            tick_spacing,
            initial_sqrt_price_x64,
        )?;
        // Fund the quote vault with the seeded quote amount + pay cranker tip from graph vault.
        let gv_seeds_bump = [gv_bump];
        let gv_seeds: &[&[u8]] = &[GRAPH_VAULT_SEED, quote.as_ref(), &gv_seeds_bump];
        let qmint_ai = ctx.accounts.quote_mint.account();
        let qdec = read_mint_decimals(qmint_ai, &qprog)?;
        let pool_quote_vault = if a_is_quote { &rem[7] } else { &rem[8] };
        token_transfer_checked(
            &qprog,
            ctx.accounts.graph_vault_ata.account(),
            qmint_ai,
            pool_quote_vault,
            ctx.accounts.graph_vault.account(),
            seed_amount,
            qdec,
            gv_seeds,
        )?;
        if cranker_tip > 0 {
            token_transfer_checked(
                &qprog,
                ctx.accounts.graph_vault_ata.account(),
                qmint_ai,
                ctx.accounts.cranker_quote_ata.account(),
                ctx.accounts.graph_vault.account(),
                cranker_tip,
                qdec,
                gv_seeds,
            )?;
        }
        let e = &mut ctx.accounts.edge;
        e.base_mint = base;
        e.quote_mint = quote;
        e.orca_pool = *ctx.accounts.orca_pool.address();
        e.tick_spacing = tick_spacing;
        e.seed_bps = seed_bps;
        e.created_slot = clock.slot;
        e.created_by = *ctx.accounts.cranker.address();
        e.initial_sqrt_price_x64 = initial_sqrt_price_x64.to_le_bytes();
        e.seed_amount = seed_amount;
        e.lp_adds = 0;
        e.total_lp_added = 0;
        e.bump = ctx.bumps.edge;
        e._pad = [0u8; 3];
        let gv = &mut ctx.accounts.graph_vault;
        gv.total_spent_extend = gv.total_spent_extend.checked_add(seed_amount).ok_or(ComposerError::MathOverflow)?;
        gv.total_crank_tips = gv.total_crank_tips.checked_add(cranker_tip).ok_or(ComposerError::MathOverflow)?;
        gv.edges_created = gv.edges_created.checked_add(1).ok_or(ComposerError::MathOverflow)?;
        let cfg = &mut ctx.accounts.config;
        cfg.total_graph_edges = cfg.total_graph_edges.checked_add(1).ok_or(ComposerError::MathOverflow)?;
        cfg.total_randomness_consumed = cfg.total_randomness_consumed.checked_add(1).ok_or(ComposerError::MathOverflow)?;
        log_event(&GraphEdgeExtended {
            base_mint: base,
            quote_mint: quote,
            orca_pool: *ctx.accounts.orca_pool.address(),
            tick_spacing,
            seed_amount,
            cranker_tip,
            request_id,
            slot: clock.slot,
        })?;
        Ok(())
    }

    #[discrim = 11]
    #[allow(clippy::too_many_arguments)]
    pub fn crank_lp_add(
        ctx: &mut Context<CrankLpAdd>,
        request_id: u64,
        liquidity: u128,
        quote_amount: u64,
        token_max_a: u64,
        token_max_b: u64,
    ) -> Result<()> {
        require!(ctx.accounts.config.paused == 0, ComposerError::Paused);
        require!(
            lp_addr_eq(ctx.accounts.orca_program.address(), &ctx.accounts.config.orca_program)
                && ctx.accounts.orca_program.account().executable(),
            ComposerError::InvalidProgram
        );
        let quote = ctx.accounts.graph_vault.quote_mint;
        let qprog = *ctx.accounts.quote_token_program.address();
        require!(lp_addr_eq(ctx.accounts.quote_mint.address(), &quote), ComposerError::InvalidQuoteMint);
        let (gv_auth, gv_bump) = Address::find_program_address(&[GRAPH_VAULT_SEED, quote.as_ref()], &crate::ID);
        require!(
            lp_addr_eq(&ctx.accounts.graph_vault.authority, &gv_auth)
                && lp_addr_eq(ctx.accounts.graph_vault.account().address(), &gv_auth)
                && lp_addr_eq(&ctx.accounts.graph_vault.quote_mint, &quote),
            ComposerError::InvalidAccount
        );
        let edge_base = ctx.accounts.edge.base_mint;
        let (expected_edge, _) = Address::find_program_address(
            &[EDGE_SEED, edge_base.as_ref(), quote.as_ref()],
            &crate::ID,
        );
        require!(
            lp_addr_eq(ctx.accounts.edge.account().address(), &expected_edge),
            ComposerError::InvalidAccount
        );
        let _ = verify_token_account(ctx.accounts.graph_vault_ata.account(), &quote, Some(&gv_auth), &qprog)?;
        let _ = verify_token_account(ctx.accounts.cranker_quote_ata.account(), &quote, Some(ctx.accounts.cranker.address()), &qprog)?;
        require!(lp_addr_eq(&ctx.accounts.edge.quote_mint, &quote), ComposerError::InvalidAccount);
        let clock = Clock::get()?;
        let _seed_bytes = consume_random_bytes(&mut ctx.accounts.randomness, request_id, clock.slot, ctx.accounts.config.paused)?;
        let gv_balance = read_token_balance(ctx.accounts.graph_vault_ata.account())?;
        let tip = ((quote_amount as u128) * (ctx.accounts.config.graph_crank_tip_bps as u128) / 10_000) as u64;
        require!(quote_amount.checked_add(tip).ok_or(ComposerError::MathOverflow)? <= gv_balance, ComposerError::InsufficientGraphVault);
        let rem = ctx.remaining_accounts();
        require!(rem.len() >= 15, ComposerError::MissingAccounts);
        require!(
            lp_addr_eq(rem[0].address(), &ctx.accounts.edge.orca_pool),
            ComposerError::InvalidAccount
        );
        require!(lp_addr_eq(rem[4].address(), &gv_auth), ComposerError::InvalidAccount);
        let quote_idx_a = lp_addr_eq(rem[7].address(), &quote);
        let quote_idx_b = lp_addr_eq(rem[8].address(), &quote);
        let base_idx_a = lp_addr_eq(rem[7].address(), &edge_base);
        let base_idx_b = lp_addr_eq(rem[8].address(), &edge_base);
        require!(
            (quote_idx_a && base_idx_b) || (quote_idx_b && base_idx_a),
            ComposerError::InvalidAccount
        );
        let quote_owner_idx = if quote_idx_a { 9 } else { 10 };
        let gv_bump_arr = [gv_bump];
        let gv_seeds: &[&[u8]] = &[GRAPH_VAULT_SEED, quote.as_ref(), &gv_bump_arr];
        let qmint_lp = ctx.accounts.quote_mint.account();
        let qdec_lp = read_mint_decimals(qmint_lp, &qprog)?;
        token_transfer_checked(
            &qprog,
            ctx.accounts.graph_vault_ata.account(),
            qmint_lp,
            &rem[quote_owner_idx],
            ctx.accounts.graph_vault.account(),
            quote_amount,
            qdec_lp,
            gv_seeds,
        )?;
        if tip > 0 {
            token_transfer_checked(
                &qprog,
                ctx.accounts.graph_vault_ata.account(),
                qmint_lp,
                ctx.accounts.cranker_quote_ata.account(),
                ctx.accounts.graph_vault.account(),
                tip,
                qdec_lp,
                gv_seeds,
            )?;
        }
        orca_increase_liquidity_v2(
            [
                &rem[0], &rem[1], &rem[2], &rem[3], &rem[4], &rem[5], &rem[6], &rem[7], &rem[8],
                &rem[9], &rem[10], &rem[11], &rem[12], &rem[13], &rem[14],
            ],
            liquidity,
            token_max_a,
            token_max_b,
            gv_seeds,
        )?;
        let edge_pool = ctx.accounts.edge.orca_pool;
        let e = &mut ctx.accounts.edge;
        e.lp_adds = e.lp_adds.checked_add(1).ok_or(ComposerError::MathOverflow)?;
        e.total_lp_added = e.total_lp_added.checked_add(quote_amount).ok_or(ComposerError::MathOverflow)?;
        let gv = &mut ctx.accounts.graph_vault;
        gv.total_spent_lp = gv.total_spent_lp.checked_add(quote_amount).ok_or(ComposerError::MathOverflow)?;
        gv.total_crank_tips = gv.total_crank_tips.checked_add(tip).ok_or(ComposerError::MathOverflow)?;
        gv.lp_adds = gv.lp_adds.checked_add(1).ok_or(ComposerError::MathOverflow)?;
        let cfg = &mut ctx.accounts.config;
        cfg.total_lp_adds = cfg.total_lp_adds.checked_add(1).ok_or(ComposerError::MathOverflow)?;
        cfg.total_randomness_consumed = cfg.total_randomness_consumed.checked_add(1).ok_or(ComposerError::MathOverflow)?;
        log_event(&LpDepthAdded {
            base_mint: edge_base,
            quote_mint: quote,
            orca_pool: edge_pool,
            liquidity,
            quote_amount,
            cranker_tip: tip,
            request_id,
            slot: clock.slot,
        })?;
        Ok(())
    }

    #[discrim = 12]
    pub fn crank_arb(
        ctx: &mut Context<CrankArb>,
        amount_in: u64,
        min_profit: u64,
        leg1_a_to_b: u8,
        leg2_a_to_b: u8,
    ) -> Result<()> {
        require!(ctx.accounts.config.paused == 0, ComposerError::Paused);
        require!(
            lp_addr_eq(ctx.accounts.orca_program.address(), &ctx.accounts.config.orca_program)
                && ctx.accounts.orca_program.account().executable(),
            ComposerError::InvalidProgram
        );
        let quote = ctx.accounts.route.quote_mint;
        let base = ctx.accounts.route.base_mint;
        let qprog = *ctx.accounts.quote_token_program.address();
        require!(lp_addr_eq(ctx.accounts.quote_mint.address(), &quote), ComposerError::InvalidQuoteMint);
        require!(leg1_a_to_b <= 1 && leg2_a_to_b <= 1, ComposerError::InvalidBps);
        let (gv_auth, _) = Address::find_program_address(&[GRAPH_VAULT_SEED, quote.as_ref()], &crate::ID);
        require!(
            lp_addr_eq(ctx.accounts.graph_vault.account().address(), &gv_auth)
                && lp_addr_eq(&ctx.accounts.graph_vault.authority, &gv_auth)
                && lp_addr_eq(&ctx.accounts.graph_vault.quote_mint, &quote),
            ComposerError::InvalidAccount
        );
        let _ = verify_token_account(
            ctx.accounts.cranker_quote_ata.account(),
            &quote,
            Some(ctx.accounts.cranker.address()),
            &qprog,
        )?;
        let _ = verify_token_account(
            ctx.accounts.graph_vault_ata.account(),
            &quote,
            Some(&gv_auth),
            &qprog,
        )?;
        require!(
            lp_addr_eq(&read_token_mint(ctx.accounts.cranker_mid_ata.account())?, &base),
            ComposerError::InvalidAccount
        );
        let before = read_token_balance(ctx.accounts.cranker_quote_ata.account())?;
        let mid_before = read_token_balance(ctx.accounts.cranker_mid_ata.account())?;
        let rem = ctx.remaining_accounts();
        require!(rem.len() >= 30, ComposerError::MissingAccounts);
        let cranker_key = *ctx.accounts.cranker.address();
        let quote_ata_key = *ctx.accounts.cranker_quote_ata.account().address();
        let mid_ata_key = *ctx.accounts.cranker_mid_ata.account().address();
        require!(
            lp_addr_eq(rem[3].address(), &cranker_key) && lp_addr_eq(rem[18].address(), &cranker_key),
            ComposerError::InvalidAccount
        );
        require!(
            rem[4].owned_by(&ctx.accounts.config.orca_program) && rem[19].owned_by(&ctx.accounts.config.orca_program),
            ComposerError::InvalidProgram
        );
        let l1_a2b = leg1_a_to_b != 0;
        let l2_a2b = leg2_a_to_b != 0;
        let (l1_in_idx, l1_out_idx) = if l1_a2b { (7usize, 9usize) } else { (9usize, 7usize) };
        require!(
            lp_addr_eq(rem[l1_in_idx].address(), &quote_ata_key)
                && lp_addr_eq(rem[l1_out_idx].address(), &mid_ata_key),
            ComposerError::InvalidAccount
        );
        require!(
            (l1_a2b
                && lp_addr_eq(rem[5].address(), &quote)
                && lp_addr_eq(rem[6].address(), &base))
                || (!l1_a2b
                    && lp_addr_eq(rem[5].address(), &base)
                    && lp_addr_eq(rem[6].address(), &quote)),
            ComposerError::InvalidAccount
        );
        require!(
            (l2_a2b
                && lp_addr_eq(rem[20].address(), &base)
                && lp_addr_eq(rem[21].address(), &quote))
                || (!l2_a2b
                    && lp_addr_eq(rem[20].address(), &quote)
                    && lp_addr_eq(rem[21].address(), &base)),
            ComposerError::InvalidAccount
        );
        let limit1 = if l1_a2b {
            ORCA_MIN_SQRT_PRICE_X64 + 1
        } else {
            ORCA_MAX_SQRT_PRICE_X64 - 1
        };
        orca_swap_v2(
            [
                &rem[0], &rem[1], &rem[2], &rem[3], &rem[4], &rem[5], &rem[6], &rem[7], &rem[8],
                &rem[9], &rem[10], &rem[11], &rem[12], &rem[13], &rem[14],
            ],
            amount_in,
            0,
            limit1,
            true,
            l1_a2b,
            &[],
        )?;
        // Second leg sized from actual first-leg output in cranker_mid_ata.
        let mid_after = read_token_balance(ctx.accounts.cranker_mid_ata.account())?;
        let mid_amount = mid_after.checked_sub(mid_before).ok_or(ComposerError::MathOverflow)?;
        require!(mid_amount > 0, ComposerError::CrankAmountTooSmall);
        let (l2_in_idx, l2_out_idx) = if l2_a2b { (22usize, 24usize) } else { (24usize, 22usize) };
        require!(
            lp_addr_eq(rem[l2_in_idx].address(), &mid_ata_key)
                && lp_addr_eq(rem[l2_out_idx].address(), &quote_ata_key),
            ComposerError::InvalidAccount
        );
        let limit2 = if l2_a2b {
            ORCA_MIN_SQRT_PRICE_X64 + 1
        } else {
            ORCA_MAX_SQRT_PRICE_X64 - 1
        };
        orca_swap_v2(
            [
                &rem[15], &rem[16], &rem[17], &rem[18], &rem[19], &rem[20], &rem[21], &rem[22],
                &rem[23], &rem[24], &rem[25], &rem[26], &rem[27], &rem[28], &rem[29],
            ],
            mid_amount,
            0,
            limit2,
            true,
            l2_a2b,
            &[],
        )?;
        let after = read_token_balance(ctx.accounts.cranker_quote_ata.account())?;
        let profit = after.saturating_sub(before);
        require!(profit >= min_profit && profit > 0, ComposerError::SlippageExceeded);
        let fee = ((profit as u128) * (ctx.accounts.config.arb_fee_bps as u128) / 10_000) as u64;
        if fee > 0 {
            token_transfer_checked(
                &qprog,
                ctx.accounts.cranker_quote_ata.account(),
                ctx.accounts.quote_mint.account(),
                ctx.accounts.graph_vault_ata.account(),
                ctx.accounts.cranker.account(),
                fee,
                ctx.accounts.route.quote_decimals,
                &[],
            )?;
        }
        let clock = Clock::get()?;
        let gv = &mut ctx.accounts.graph_vault;
        gv.total_deposited = gv.total_deposited.checked_add(fee).ok_or(ComposerError::MathOverflow)?;
        let _ = base;
        log_event(&ArbExecuted {
            base_mint: base,
            quote_mint: quote,
            profit,
            fee_to_graph: fee,
            cranker: cranker_key,
            slot: clock.slot,
        })?;
        Ok(())
    }

    #[discrim = 13]
    pub fn set_config(
        ctx: &mut Context<SetConfig>,
        treasury: Address,
        vrf_authority: Address,
        graph_crank_tip_bps: u16,
        arb_fee_bps: u16,
        max_slippage_bps: u16,
        paused: u8,
    ) -> Result<()> {
        require!(
            lp_addr_eq(ctx.accounts.authority.address(), &ctx.accounts.config.authority),
            ComposerError::Unauthorized
        );
        require!(graph_crank_tip_bps <= MAX_BOUNTY_BPS && arb_fee_bps <= MAX_BOUNTY_BPS, ComposerError::InvalidBps);
        require!(max_slippage_bps <= 5_000 && paused <= 1, ComposerError::InvalidBps);
        let c = &mut ctx.accounts.config;
        if treasury != Address::default() { c.treasury = treasury; }
        if vrf_authority != Address::default() { c.vrf_authority = vrf_authority; }
        c.graph_crank_tip_bps = graph_crank_tip_bps;
        c.arb_fee_bps = arb_fee_bps;
        c.max_slippage_bps = max_slippage_bps;
        c.paused = paused;
        Ok(())
    }

    #[discrim = 14]
    pub fn set_route_paused(ctx: &mut Context<SetRoutePaused>, paused: u8) -> Result<()> {
        require!(paused <= 1, ComposerError::InvalidBps);
        require!(
            lp_addr_eq(ctx.accounts.creator.address(), &ctx.accounts.route.creator),
            ComposerError::Unauthorized
        );
        ctx.accounts.route.paused = paused;
        Ok(())
    }

    /// Creator-configurable split of every Orca LP-add quote amount between:
    /// graph primary position (remainder), separate creator position, separate dev (331n) position.
    /// Dev share is hard-floored at 5% (500 bps); combined creator+dev share capped at 50%.
    #[discrim = 15]
    pub fn set_lp_shares(
        ctx: &mut Context<ConfigureSplit>,
        creator_lp_share_bps: u16,
        dev_lp_share_bps: u16,
    ) -> Result<()> {
        require!(
            lp_addr_eq(ctx.accounts.creator.address(), &ctx.accounts.route.creator),
            ComposerError::Unauthorized
        );
        Route::validate_lp_shares(creator_lp_share_bps, dev_lp_share_bps)?;
        let route = &mut ctx.accounts.route;
        route.creator_lp_share_bps = creator_lp_share_bps;
        route.dev_lp_share_bps = dev_lp_share_bps;
        Ok(())
    }

    /// Permissionless lock of a PDA-owned creator/dev Orca position via Orca `lock_position`
    /// (LockType::Permanent). kind: 1 = creator authority, 2 = dev (331n) authority.
    #[discrim = 16]
    pub fn lock_lp_position(ctx: &mut Context<LockLpPosition>, kind: u8) -> Result<()> {
        require!(kind == 1 || kind == 2, ComposerError::InvalidBps);
        let base = ctx.accounts.route.base_mint;
        let (expected_auth, bump) = if kind == 1 {
            let (a, b) = Address::find_program_address(&[CREATOR_SEED, base.as_ref()], &crate::ID);
            require!(b == ctx.accounts.route.creator_authority_bump, ComposerError::InvalidAccount);
            (a, b)
        } else {
            Address::find_program_address(&[DEV_SEED, base.as_ref()], &crate::ID)
        };
        require!(
            lp_addr_eq(ctx.accounts.position_authority.address(), &expected_auth),
            ComposerError::Unauthorized
        );
        require!(
            lp_addr_eq(ctx.accounts.orca_program.address(), &ctx.accounts.config.orca_program)
                && ctx.accounts.orca_program.account().executable(),
            ComposerError::InvalidProgram
        );
        let bump_arr = [bump];
        let seed_prefix: &[u8] = if kind == 1 { CREATOR_SEED } else { DEV_SEED };
        let seeds: &[&[u8]] = &[seed_prefix, base.as_ref(), &bump_arr];
        orca_lock_position(
            [
                ctx.accounts.payer.account(),
                ctx.accounts.position_authority.account(),
                ctx.accounts.position.account(),
                ctx.accounts.position_mint.account(),
                ctx.accounts.position_token_account.account(),
                ctx.accounts.lock_config.account(),
                ctx.accounts.whirlpool.account(),
                ctx.accounts.token_2022_program.account(),
                ctx.accounts.system_program.account(),
            ],
            seeds,
        )?;
        log_event(&LpPositionLocked {
            base_mint: base,
            kind,
            position: *ctx.accounts.position.address(),
            authority: expected_auth,
        })?;
        Ok(())
    }

    /// Atomic split LP-add (3 separate Orca positions in one instruction):
    /// graph primary (GraphVault PDA), creator locked position (creator PDA), dev 331n locked
    /// position (dev PDA). Consumes one revealed/fulfilled randomness request; pays cranker tip.
    /// remaining_accounts = 3 x 15 Orca increase_liquidity_v2 account blocks in that order.
    #[discrim = 17]
    #[allow(clippy::too_many_arguments)]
    pub fn crank_lp_add_split(
        ctx: &mut Context<CrankLpAddSplit>,
        request_id: u64,
        liquidity_graph: u128,
        liquidity_creator: u128,
        liquidity_dev: u128,
        quote_amount: u64,
        token_max_a: u64,
        token_max_b: u64,
    ) -> Result<()> {
        require!(ctx.accounts.config.paused == 0, ComposerError::Paused);
        require!(
            lp_addr_eq(ctx.accounts.orca_program.address(), &ctx.accounts.config.orca_program)
                && ctx.accounts.orca_program.account().executable(),
            ComposerError::InvalidProgram
        );
        let quote = ctx.accounts.graph_vault.quote_mint;
        let qprog = *ctx.accounts.quote_token_program.address();
        require!(lp_addr_eq(ctx.accounts.quote_mint.address(), &quote), ComposerError::InvalidQuoteMint);
        let (gv_auth, gv_bump) = Address::find_program_address(&[GRAPH_VAULT_SEED, quote.as_ref()], &crate::ID);
        require!(
            lp_addr_eq(&ctx.accounts.graph_vault.authority, &gv_auth)
                && lp_addr_eq(ctx.accounts.graph_vault.account().address(), &gv_auth)
                && lp_addr_eq(&ctx.accounts.graph_vault.quote_mint, &quote),
            ComposerError::InvalidAccount
        );
        let base = ctx.accounts.route.base_mint;
        let (expected_edge, _) = Address::find_program_address(
            &[EDGE_SEED, base.as_ref(), quote.as_ref()],
            &crate::ID,
        );
        require!(
            lp_addr_eq(ctx.accounts.edge.account().address(), &expected_edge)
                && lp_addr_eq(&ctx.accounts.edge.base_mint, &base)
                && lp_addr_eq(&ctx.accounts.edge.quote_mint, &quote),
            ComposerError::InvalidAccount
        );
        Route::validate_lp_shares(ctx.accounts.route.creator_lp_share_bps, ctx.accounts.route.dev_lp_share_bps)?;
        require!(
            lp_addr_eq(&read_token_mint(ctx.accounts.cranker_quote_ata.account())?, &quote),
            ComposerError::InvalidAccount
        );
        let clock = Clock::get()?;
        let _seed_bytes = consume_random_bytes(&mut ctx.accounts.randomness, request_id, clock.slot, ctx.accounts.config.paused)?;
        let gv_balance = read_token_balance(ctx.accounts.graph_vault_ata.account())?;
        let tip = ((quote_amount as u128) * (ctx.accounts.config.graph_crank_tip_bps as u128) / 10_000) as u64;
        require!(
            quote_amount.checked_add(tip).ok_or(ComposerError::MathOverflow)? <= gv_balance,
            ComposerError::InsufficientGraphVault
        );
        let creator_share = ((quote_amount as u128) * (ctx.accounts.route.creator_lp_share_bps as u128) / 10_000) as u64;
        let dev_share = ((quote_amount as u128) * (ctx.accounts.route.dev_lp_share_bps as u128) / 10_000) as u64;
        let graph_share = quote_amount
            .checked_sub(creator_share)
            .and_then(|v| v.checked_sub(dev_share))
            .ok_or(ComposerError::MathOverflow)?;
        require!(creator_share > 0 && dev_share > 0 && graph_share > 0, ComposerError::CrankAmountTooSmall);
        let (creator_auth, creator_bump) = Address::find_program_address(&[CREATOR_SEED, base.as_ref()], &crate::ID);
        let (dev_auth, dev_bump) = Address::find_program_address(&[DEV_SEED, base.as_ref()], &crate::ID);
        require!(creator_bump == ctx.accounts.route.creator_authority_bump, ComposerError::InvalidAccount);
        let rem = ctx.remaining_accounts();
        require!(rem.len() >= 45, ComposerError::MissingAccounts);
        let base_mint = base;
        let qmint_ai = ctx.accounts.quote_mint.account();
        let gv_seeds_bump = [gv_bump];
        let gv_seeds: &[&[u8]] = &[GRAPH_VAULT_SEED, quote.as_ref(), &gv_seeds_bump];
        let creator_seeds_bump = [creator_bump];
        let creator_seeds: &[&[u8]] = &[CREATOR_SEED, base_mint.as_ref(), &creator_seeds_bump];
        let dev_seeds_bump = [dev_bump];
        let dev_seeds: &[&[u8]] = &[DEV_SEED, base_mint.as_ref(), &dev_seeds_bump];
        let expected_auths = [gv_auth, creator_auth, dev_auth];
        let shares = [graph_share, creator_share, dev_share];
        let liqs = [liquidity_graph, liquidity_creator, liquidity_dev];
        for k in 0..3usize {
            let b = k * 15;
            let auth = &rem[b + 4];
            require!(lp_addr_eq(auth.address(), &expected_auths[k]), ComposerError::InvalidAccount);
            require!(lp_addr_eq(rem[b].address(), &ctx.accounts.edge.orca_pool), ComposerError::InvalidAccount);
            let qa = lp_addr_eq(rem[b + 7].address(), &quote);
            let qb = lp_addr_eq(rem[b + 8].address(), &quote);
            let ba = lp_addr_eq(rem[b + 7].address(), &base_mint);
            let bb = lp_addr_eq(rem[b + 8].address(), &base_mint);
            require!((qa && bb) || (qb && ba), ComposerError::InvalidAccount);
            require!(liqs[k] > 0, ComposerError::CrankAmountTooSmall);
            let quote_owner_idx = if qa { b + 9 } else { b + 10 };
            let qm_dec = read_mint_decimals(ctx.accounts.quote_mint.account(), &qprog)?;
            token_transfer_checked(
                &qprog,
                ctx.accounts.graph_vault_ata.account(),
                ctx.accounts.quote_mint.account(),
                &rem[quote_owner_idx],
                ctx.accounts.graph_vault.account(),
                shares[k],
                qm_dec,
                gv_seeds,
            )?;
            let signer_seeds: &[&[u8]] = if k == 0 { gv_seeds } else if k == 1 { creator_seeds } else { dev_seeds };
            orca_increase_liquidity_v2(
                [
                    &rem[b], &rem[b + 1], &rem[b + 2], &rem[b + 3], &rem[b + 4], &rem[b + 5],
                    &rem[b + 6], &rem[b + 7], &rem[b + 8], &rem[b + 9], &rem[b + 10], &rem[b + 11],
                    &rem[b + 12], &rem[b + 13], &rem[b + 14],
                ],
                liqs[k],
                token_max_a,
                token_max_b,
                signer_seeds,
            )?;
        }
        if tip > 0 {
            let qm_dec = read_mint_decimals(ctx.accounts.quote_mint.account(), &qprog)?;
            token_transfer_checked(
                &qprog,
                ctx.accounts.graph_vault_ata.account(),
                ctx.accounts.quote_mint.account(),
                ctx.accounts.cranker_quote_ata.account(),
                ctx.accounts.graph_vault.account(),
                tip,
                qm_dec,
                gv_seeds,
            )?;
        }
        let edge_pool = ctx.accounts.edge.orca_pool;
        let e = &mut ctx.accounts.edge;
        e.lp_adds = e.lp_adds.checked_add(1).ok_or(ComposerError::MathOverflow)?;
        e.total_lp_added = e.total_lp_added.checked_add(quote_amount).ok_or(ComposerError::MathOverflow)?;
        let gv = &mut ctx.accounts.graph_vault;
        gv.total_spent_lp = gv.total_spent_lp.checked_add(quote_amount).ok_or(ComposerError::MathOverflow)?;
        gv.total_crank_tips = gv.total_crank_tips.checked_add(tip).ok_or(ComposerError::MathOverflow)?;
        gv.lp_adds = gv.lp_adds.checked_add(1).ok_or(ComposerError::MathOverflow)?;
        let cfg = &mut ctx.accounts.config;
        cfg.total_lp_adds = cfg.total_lp_adds.checked_add(1).ok_or(ComposerError::MathOverflow)?;
        cfg.total_randomness_consumed = cfg.total_randomness_consumed.checked_add(1).ok_or(ComposerError::MathOverflow)?;
        log_event(&LpSplitAdded {
            base_mint: base_mint,
            quote_mint: quote,
            orca_pool: edge_pool,
            graph_share,
            creator_share,
            dev_share,
            liquidity_graph,
            liquidity_creator,
            liquidity_dev,
            cranker_tip: tip,
            request_id,
            slot: clock.slot,
        })?;
        let _ = qmint_ai;
        Ok(())
    }

    /// Permissionless claim of Orca position fees for separate graph/creator/dev locked positions.
    /// kind: 0 = graph primary position (beneficiary GraphVault authority -> GraphVault ATA),
    ///       1 = creator position (beneficiary route.creator wallet),
    ///       2 = dev 331n locked position (beneficiary DEV_WALLET 331n).
    /// remaining_accounts = 13 Orca collect_fees_v2 accounts:
    /// [whirlpool, position_authority, position, position_token_account, mint_a, mint_b,
    ///  token_owner_account_a, token_vault_a, token_owner_account_b, token_vault_b,
    ///  token_program_a, token_program_b, memo]
    #[discrim = 18]
    pub fn collect_lp_fees(ctx: &mut Context<CollectLpFees>, kind: u8) -> Result<()> {
        require!(kind <= 2, ComposerError::InvalidBps);
        require!(
            lp_addr_eq(ctx.accounts.orca_program.address(), &ctx.accounts.config.orca_program)
                && ctx.accounts.orca_program.account().executable(),
            ComposerError::InvalidProgram
        );
        let base = ctx.accounts.route.base_mint;
        let quote = ctx.accounts.edge.quote_mint;
        let (expected_edge, _) = Address::find_program_address(
            &[EDGE_SEED, base.as_ref(), quote.as_ref()],
            &crate::ID,
        );
        require!(
            lp_addr_eq(ctx.accounts.edge.account().address(), &expected_edge)
                && lp_addr_eq(&ctx.accounts.edge.base_mint, &base),
            ComposerError::InvalidAccount
        );
        let (authority, beneficiary, seeds_owned): (Address, Address, (u8, u8)) = match kind {
            0 => {
                let (a, b) = Address::find_program_address(&[GRAPH_VAULT_SEED, quote.as_ref()], &crate::ID);
                (a, a, (0, b))
            }
            1 => (ctx.accounts.route.creator_authority, ctx.accounts.route.creator, (1, ctx.accounts.route.creator_authority_bump)),
            _ => {
                let (a, b) = Address::find_program_address(&[DEV_SEED, base.as_ref()], &crate::ID);
                (a, DEV_WALLET, (2, b))
            }
        };
        let rem = ctx.remaining_accounts();
        require!(rem.len() >= 15, ComposerError::MissingAccounts);
        require!(lp_addr_eq(rem[0].address(), &ctx.accounts.edge.orca_pool), ComposerError::InvalidAccount);
        require!(lp_addr_eq(rem[1].address(), &authority), ComposerError::Unauthorized);
        let m4_base = lp_addr_eq(rem[4].address(), &base);
        let m4_quote = lp_addr_eq(rem[4].address(), &quote);
        let m5_base = lp_addr_eq(rem[5].address(), &base);
        let m5_quote = lp_addr_eq(rem[5].address(), &quote);
        require!((m4_base && m5_quote) || (m4_quote && m5_base), ComposerError::InvalidAccount);
        let mint_a = if m4_base { base } else { quote };
        let mint_b = if m4_base { quote } else { base };
        let tp_a = *rem[10].address();
        let tp_b = *rem[11].address();
        let bal_a0 = verify_token_account(&rem[6], &mint_a, Some(&beneficiary), &tp_a)?;
        let bal_b0 = verify_token_account(&rem[8], &mint_b, Some(&beneficiary), &tp_b)?;
        // Checkpoint fees/rewards into position.fee_owed_a/b (required before collect_fees_v2).
        orca_update_fees_and_rewards([&rem[0], &rem[2], &rem[13], &rem[14]])?;
        let bump_arr = [seeds_owned.1];
        let prefix: &[u8] = if seeds_owned.0 == 0 { GRAPH_VAULT_SEED } else if seeds_owned.0 == 1 { CREATOR_SEED } else { DEV_SEED };
        let qref = quote;
        let bref = base;
        let seeds: &[&[u8]] = &[prefix, if seeds_owned.0 == 0 { qref.as_ref() } else { bref.as_ref() }, &bump_arr];
        orca_collect_fees_v2(
            [
                &rem[0], &rem[1], &rem[2], &rem[3], &rem[4], &rem[5], &rem[6], &rem[7],
                &rem[8], &rem[9], &rem[10], &rem[11], &rem[12],
            ],
            seeds,
        )?;
        let bal_a1 = read_token_balance(&rem[6])?;
        let bal_b1 = read_token_balance(&rem[8])?;
        let fee_a = bal_a1.saturating_sub(bal_a0);
        let fee_b = bal_b1.saturating_sub(bal_b0);
        log_event(&LpFeesClaimed {
            base_mint: base,
            quote_mint: quote,
            kind,
            pool: *rem[0].address(),
            authority,
            beneficiary,
            fee_a,
            fee_b,
        })?;
        Ok(())
    }

    /// Permissionless Pump.fun create_v2 launch with arbitrary quote mint (CENTRAL, toroSOL,
    /// WSOL, USDC or pump-coin quote), initializing the launch Route in the same instruction.
    /// The Pump coin creator is set to the route's creator_authority PDA so creator fees can be
    /// routed through the composer. remaining_accounts = Pump create_v2 accounts excluding
    /// mint (provided as signer) and user (provided as creator): 14 accounts for WSOL quote,
    /// 18 accounts for exotic quote (+ quote_mint, quote_ata, quote_token_program, quote_control).
    #[discrim = 19]
    #[allow(clippy::too_many_arguments)]
    pub fn launch_pump_v2(
        ctx: &mut Context<LaunchPumpV2>,
        name: String,
        symbol: String,
        uri: String,
        quote_mint: Address,
        quote_token_program: Address,
        is_mayhem_mode: bool,
        is_cashback_enabled: bool,
        creator_fee_bps: u64,
        is_holder_reward: bool,
    ) -> Result<()> {
        require!(ctx.accounts.config.paused == 0, ComposerError::Paused);
        require!(name.len() <= 32 && symbol.len() <= 10 && uri.len() <= 200, ComposerError::InvalidBps);
        require!(quote_mint != Address::default(), ComposerError::InvalidQuoteMint);
        let mint_key = *ctx.accounts.mint.address();
        let (creator_authority, ca_bump) =
            Address::find_program_address(&[CREATOR_SEED, mint_key.as_ref()], &crate::ID);
        let (mint_authority, _) =
            Address::find_program_address(&[b"mint-authority"], &PUMP_PROGRAM_ID);
        let (bonding_curve, _) =
            Address::find_program_address(&[b"bonding-curve", mint_key.as_ref()], &PUMP_PROGRAM_ID);
        let rem = ctx.remaining_accounts();
        require!(rem.len() >= 14, ComposerError::MissingAccounts);
        require!(lp_addr_eq(rem[0].address(), &mint_authority), ComposerError::InvalidAccount);
        require!(lp_addr_eq(rem[1].address(), &bonding_curve), ComposerError::InvalidAccount);
        require!(lp_addr_eq(rem[3].address(), &PUMP_GLOBAL), ComposerError::InvalidAccount);
        require!(lp_addr_eq(rem[4].address(), &SYSTEM_PROGRAM_ID), ComposerError::InvalidAccount);
        require!(lp_addr_eq(rem[5].address(), &TOKEN_2022_PROGRAM_ID), ComposerError::InvalidAccount);
        require!(lp_addr_eq(rem[6].address(), &ASSOCIATED_TOKEN_PROGRAM_ID), ComposerError::InvalidAccount);
        require!(
            lp_addr_eq(rem[13].address(), &ctx.accounts.config.pump_program)
                && ctx.accounts.config.pump_program == PUMP_PROGRAM_ID,
            ComposerError::InvalidProgram
        );
        let is_wsol = lp_addr_eq(&quote_mint, &WSOL_MINT);
        if !is_wsol {
            require!(rem.len() >= 18, ComposerError::MissingAccounts);
            require!(lp_addr_eq(rem[14].address(), &quote_mint), ComposerError::InvalidQuoteMint);
            require!(lp_addr_eq(rem[16].address(), &quote_token_program), ComposerError::InvalidAccount);
        }
        let mut data: Vec<u8> = Vec::with_capacity(128);
        data.extend_from_slice(&[214, 144, 76, 236, 95, 139, 49, 180]);
        for s in [name.as_str(), symbol.as_str(), uri.as_str()] {
            data.extend_from_slice(&(s.len() as u32).to_le_bytes());
            data.extend_from_slice(s.as_bytes());
        }
        data.extend_from_slice(creator_authority.as_ref());
        data.push(if is_mayhem_mode { 1 } else { 0 });
        data.push(if is_cashback_enabled { 1 } else { 0 });
        data.extend_from_slice(&creator_fee_bps.to_le_bytes());
        data.push(if is_holder_reward { 1 } else { 0 });
        let creator_ai = ctx.accounts.creator.account();
        let mint_ai = ctx.accounts.mint.account();
        let mut accs: Vec<&AccountView> = Vec::with_capacity(20);
        accs.push(mint_ai);
        accs.push(&rem[0]);
        accs.push(&rem[1]);
        accs.push(&rem[2]);
        accs.push(&rem[3]);
        accs.push(creator_ai);
        accs.push(&rem[4]);
        accs.push(&rem[5]);
        accs.push(&rem[6]);
        accs.push(&rem[7]);
        accs.push(&rem[8]);
        accs.push(&rem[9]);
        accs.push(&rem[10]);
        accs.push(&rem[11]);
        accs.push(&rem[12]);
        accs.push(&rem[13]);
        if !is_wsol {
            accs.push(&rem[14]);
            accs.push(&rem[15]);
            accs.push(&rem[16]);
            accs.push(&rem[17]);
        }
        let writable: Vec<bool> = if is_wsol {
            alloc::vec![true, false, true, true, false, true, false, false, false, true, false, true, true, true, false, false]
        } else {
            alloc::vec![true, false, true, true, false, true, false, false, false, true, false, true, true, true, false, false, false, true, false, false]
        };
        pump_create_v2_raw(&accs, &writable, &[0, 5], &data)?;
        let clock = Clock::get()?;
        let creator_key = *ctx.accounts.creator.address();
        let route = &mut ctx.accounts.route;
        route.base_mint = mint_key;
        route.quote_mint = quote_mint;
        route.secondary_quote_mint = TOROSOL_MINT;
        route.creator = creator_key;
        route.creator_authority = creator_authority;
        route.creator_authority_bump = ca_bump;
        route.back_to = creator_key;
        route.orca_pool_primary = Address::default();
        route.orca_pool_secondary = Address::default();
        route.venue = VENUE_PUMP_CURVE;
        route.base_decimals = 6;
        route.quote_decimals = if quote_mint == TOROSOL_MINT || quote_mint == WSOL_MINT { 9 } else { 6 };
        route.secondary_quote_decimals = 9;
        route.bump = ctx.bumps.route;
        route.blessed_primary = 0;
        route.blessed_secondary = 0;
        route.paused = 0;
        route.creator_lp_share_bps = 1_000;
        route.dev_lp_share_bps = MIN_DEV_LP_SHARE_BPS;
        route._pad = [0u8; 7];
        route.buyback_bps = 8_000;
        route.back_to_creator_bps = 1_000;
        route.graph_extend_bps = 300;
        route.lp_add_bps = 200;
        route.bounty_bps = 300;
        route.treasury_bps = 200;
        route.launch_slot = clock.slot;
        route.last_crank_slot = 0;
        route.last_collect_slot = 0;
        route.total_fees = 0;
        route.total_buyback = 0;
        route.total_back = 0;
        route.total_graph = 0;
        route.total_bounty = 0;
        route.total_treasury = 0;
        route.total_burned = 0;
        route.buybacks = 0;
        route.graph_edges = 0;
        route.lp_adds = 0;
        log_event(&RouteLaunched {
            base_mint: mint_key,
            quote_mint,
            secondary_quote_mint: TOROSOL_MINT,
            creator: creator_key,
            creator_authority,
            buyback_bps: route.buyback_bps,
            back_to_creator_bps: route.back_to_creator_bps,
            graph_extend_bps: route.graph_extend_bps,
            lp_add_bps: route.lp_add_bps,
            bounty_bps: route.bounty_bps,
            treasury_bps: route.treasury_bps,
            launch_slot: clock.slot,
        })?;
        Ok(())
    }

    /// Create a Route for an arbitrary quote mint (e.g. toroSOL, CENTRAL, WSOL, USDC) so
    /// crank_fees / graph / LP-add / claims can operate on multi-quote launches.
    #[discrim = 20]
    #[allow(clippy::too_many_arguments)]
    pub fn launch_route_quote(
        ctx: &mut Context<LaunchRoute>,
        venue: u8,
        base_decimals: u8,
        quote_mint: Address,
        quote_decimals: u8,
        secondary_quote_decimals: u8,
        buyback_bps: u16,
        back_to_creator_bps: u16,
        graph_extend_bps: u16,
        lp_add_bps: u16,
        bounty_bps: u16,
        treasury_bps: u16,
        back_to: Address,
    ) -> Result<()> {
        require!(ctx.accounts.config.paused == 0, ComposerError::Paused);
        require!(venue <= VENUE_ORCA, ComposerError::InvalidVenue);
        validate_split_bps(buyback_bps, back_to_creator_bps, graph_extend_bps, lp_add_bps, bounty_bps, treasury_bps)?;
        let base = *ctx.accounts.base_mint.address();
        require!(quote_mint != Address::default() && !lp_addr_eq(&quote_mint, &base), ComposerError::InvalidQuoteMint);
        require!(!lp_addr_eq(&base, &CENTRAL_TOKEN_MINT) && !lp_addr_eq(&base, &TOROSOL_MINT), ComposerError::InvalidQuoteMint);
        let (creator_authority, ca_bump) = Address::find_program_address(&[CREATOR_SEED, base.as_ref()], &crate::ID);
        let clock = Clock::get()?;
        let creator = *ctx.accounts.creator.address();
        let route = &mut ctx.accounts.route;
        route.base_mint = base;
        route.quote_mint = quote_mint;
        route.secondary_quote_mint = TOROSOL_MINT;
        route.creator = creator;
        route.creator_authority = creator_authority;
        route.creator_authority_bump = ca_bump;
        route.back_to = if back_to == Address::default() { creator } else { back_to };
        route.orca_pool_primary = Address::default();
        route.orca_pool_secondary = Address::default();
        route.venue = venue;
        route.base_decimals = base_decimals;
        route.quote_decimals = quote_decimals;
        route.secondary_quote_decimals = secondary_quote_decimals;
        route.bump = ctx.bumps.route;
        route.blessed_primary = 0;
        route.blessed_secondary = 0;
        route.paused = 0;
        route.creator_lp_share_bps = 1_000;
        route.dev_lp_share_bps = MIN_DEV_LP_SHARE_BPS;
        route._pad = [0u8; 7];
        route.buyback_bps = buyback_bps;
        route.back_to_creator_bps = back_to_creator_bps;
        route.graph_extend_bps = graph_extend_bps;
        route.lp_add_bps = lp_add_bps;
        route.bounty_bps = bounty_bps;
        route.treasury_bps = treasury_bps;
        route.launch_slot = clock.slot;
        route.last_crank_slot = 0;
        route.last_collect_slot = 0;
        route.total_fees = 0;
        route.total_buyback = 0;
        route.total_back = 0;
        route.total_graph = 0;
        route.total_bounty = 0;
        route.total_treasury = 0;
        route.total_burned = 0;
        route.buybacks = 0;
        route.graph_edges = 0;
        route.lp_adds = 0;
        log_event(&RouteLaunched {
            base_mint: base,
            quote_mint,
            secondary_quote_mint: TOROSOL_MINT,
            creator,
            creator_authority,
            buyback_bps,
            back_to_creator_bps,
            graph_extend_bps,
            lp_add_bps,
            bounty_bps,
            treasury_bps,
            launch_slot: clock.slot,
        })?;
        Ok(())
    }

    /// Live Orca fee controller: the PROGRAM decides both the per-pool LP fee_rate and the
    /// protocol_fee_rate from live pool tick velocity (EWMA stored on-chain). Caller passes no
    /// rates. Permissionless crank; CPIs Orca set_fee_rate + set_protocol_fee_rate signed by the
    /// program's ORCA_AUTH_SEED PDA (which owns the reassigned grandfathered Orca config).
    #[discrim = 21]
    pub fn crank_orca_fee_policy(ctx: &mut Context<CrankOrcaFeePolicy>) -> Result<()> {
        let clock = Clock::get()?;
        let config = &ctx.accounts.config;
        require!(
            lp_addr_eq(ctx.accounts.orca_program.address(), &config.orca_program)
                && ctx.accounts.orca_program.account().executable(),
            ComposerError::InvalidProgram
        );
        let orca_config_key = *ctx.accounts.orca_config.address();
        let is_kingmaker = lp_addr_eq(&orca_config_key, &config.orca_kingmaker_config);
        let is_cold = lp_addr_eq(&orca_config_key, &config.orca_cold_config);
        require!(is_kingmaker || is_cold, ComposerError::InvalidProgram);
        let (expected_auth, auth_bump) = Address::find_program_address(&[ORCA_AUTH_SEED], &crate::ID);
        require!(
            lp_addr_eq(ctx.accounts.orca_authority.address(), &expected_auth),
            ComposerError::Unauthorized
        );
        let pool_key = *ctx.accounts.orca_pool.address();
        let pool_view = ctx.accounts.orca_pool.account();
        require!(pool_view.owned_by(&config.orca_program), ComposerError::InvalidProgram);
        let (tick_spacing, cur_fee_rate, cur_protocol_fee_rate, cur_tick) = {
            let data = pool_view.try_borrow()?;
            require!(data.len() >= 653, ComposerError::InvalidAccount);
            require!(lp_addr_eq(&data[8..40], orca_config_key.as_ref()), ComposerError::InvalidAccount);
            (
                u16::from_le_bytes(data[41..43].try_into().unwrap()),
                u16::from_le_bytes(data[45..47].try_into().unwrap()),
                u16::from_le_bytes(data[47..49].try_into().unwrap()),
                i32::from_le_bytes(data[81..85].try_into().unwrap()),
            )
        };
        let first = ctx.accounts.fee_policy.updates == 0
            && ctx.accounts.fee_policy.whirlpool == Address::default();
        if !first {
            require!(
                lp_addr_eq(ctx.accounts.fee_policy.whirlpool.as_ref(), pool_key.as_ref())
                    && lp_addr_eq(ctx.accounts.fee_policy.orca_config.as_ref(), orca_config_key.as_ref()),
                ComposerError::InvalidAccount
            );
            require!(
                clock.slot >= ctx.accounts.fee_policy.last_slot.saturating_add(ORCA_POLICY_MIN_INTERVAL_SLOTS),
                ComposerError::PolicyCooldown
            );
        }
        let last_tick = if first { cur_tick } else { ctx.accounts.fee_policy.last_tick };
        let slot_delta = if first { 1 } else { clock.slot.saturating_sub(ctx.accounts.fee_policy.last_slot) };
        let ema_prev = if first { 0 } else { ctx.accounts.fee_policy.ema_tick_velocity };
        let (new_ema, vol_bps, new_fee, new_proto) = compute_orca_fee_policy(
            cur_fee_rate,
            cur_protocol_fee_rate,
            tick_spacing,
            cur_tick,
            last_tick,
            slot_delta,
            ema_prev,
            first,
        )?;
        let bump_arr = [auth_bump];
        let seeds: &[&[u8]] = &[ORCA_AUTH_SEED, &bump_arr];
        orca_set_fee_rate(
            [
                ctx.accounts.orca_config.account(),
                ctx.accounts.orca_pool.account(),
                ctx.accounts.orca_authority.account(),
            ],
            new_fee,
            seeds,
        )?;
        orca_set_protocol_fee_rate(
            [
                ctx.accounts.orca_config.account(),
                ctx.accounts.orca_pool.account(),
                ctx.accounts.orca_authority.account(),
            ],
            new_proto,
            seeds,
        )?;
        let fp = &mut ctx.accounts.fee_policy;
        if first {
            fp.whirlpool = pool_key;
            fp.orca_config = orca_config_key;
            fp.bump = ctx.bumps.fee_policy;
        }
        fp.last_slot = clock.slot;
        fp.last_update_ts = clock.unix_timestamp;
        fp.last_tick = cur_tick;
        fp.last_vol_bps = vol_bps;
        fp.last_fee_rate = new_fee;
        fp.last_protocol_fee_rate = new_proto;
        fp.ema_tick_velocity = new_ema;
        fp.updates = fp.updates.saturating_add(1);
        log_event(&OrcaFeePolicyUpdated {
            pool: pool_key,
            orca_config: orca_config_key,
            fee_rate: new_fee,
            protocol_fee_rate: new_proto,
            vol_bps,
            ema_tick_velocity: new_ema,
            tick: cur_tick,
            updates: fp.updates,
            cranker: *ctx.accounts.cranker.address(),
            slot: clock.slot,
        })?;
        Ok(())
    }

    /// Permissionless protocol-fee sweep: CPIs Orca collect_protocol_fees_v2 signed by the
    /// program's ORCA_AUTH_SEED PDA and sends both pool tokens to program-authority-owned
    /// protocol vaults. Tracks per-pool lifetime protocol fees in OrcaFeePolicy.
    #[discrim = 22]
    pub fn crank_orca_collect_protocol_fees(
        ctx: &mut Context<CrankOrcaCollectProtocolFees>,
    ) -> Result<()> {
        let clock = Clock::get()?;
        let config = &ctx.accounts.config;
        require!(
            lp_addr_eq(ctx.accounts.orca_program.address(), &config.orca_program)
                && ctx.accounts.orca_program.account().executable(),
            ComposerError::InvalidProgram
        );
        let orca_config_key = *ctx.accounts.orca_config.address();
        let is_kingmaker = lp_addr_eq(&orca_config_key, &config.orca_kingmaker_config);
        let is_cold = lp_addr_eq(&orca_config_key, &config.orca_cold_config);
        require!(is_kingmaker || is_cold, ComposerError::InvalidProgram);
        let (expected_auth, auth_bump) = Address::find_program_address(&[ORCA_AUTH_SEED], &crate::ID);
        require!(
            lp_addr_eq(ctx.accounts.orca_authority.address(), &expected_auth),
            ComposerError::Unauthorized
        );
        require!(
            lp_addr_eq(ctx.accounts.fee_policy.whirlpool.as_ref(), ctx.accounts.orca_pool.address().as_ref())
                && lp_addr_eq(ctx.accounts.fee_policy.orca_config.as_ref(), orca_config_key.as_ref()),
            ComposerError::InvalidAccount
        );
        let pool_view = ctx.accounts.orca_pool.account();
        require!(pool_view.owned_by(&config.orca_program), ComposerError::InvalidProgram);
        let (mint_a, mint_b, vault_a, vault_b, owed_a, owed_b) = {
            let data = pool_view.try_borrow()?;
            require!(data.len() >= 653, ComposerError::InvalidAccount);
            require!(lp_addr_eq(&data[8..40], orca_config_key.as_ref()), ComposerError::InvalidAccount);
            let mut ma = [0u8; 32]; ma.copy_from_slice(&data[101..133]);
            let mut mb = [0u8; 32]; mb.copy_from_slice(&data[181..213]);
            let mut va = [0u8; 32]; va.copy_from_slice(&data[133..165]);
            let mut vb = [0u8; 32]; vb.copy_from_slice(&data[213..245]);
            (
                Address::new_from_array(ma),
                Address::new_from_array(mb),
                Address::new_from_array(va),
                Address::new_from_array(vb),
                u64::from_le_bytes(data[85..93].try_into().unwrap()),
                u64::from_le_bytes(data[93..101].try_into().unwrap()),
            )
        };
        require!(owed_a > 0 || owed_b > 0, ComposerError::NothingToCollect);
        require!(
            lp_addr_eq(ctx.accounts.token_mint_a.address(), &mint_a)
                && lp_addr_eq(ctx.accounts.token_mint_b.address(), &mint_b),
            ComposerError::InvalidAccount
        );
        require!(
            lp_addr_eq(ctx.accounts.token_vault_a.address(), &vault_a)
                && lp_addr_eq(ctx.accounts.token_vault_b.address(), &vault_b),
            ComposerError::InvalidAccount
        );
        require!(
            is_supported_token_program(ctx.accounts.token_program_a.address())
                && ctx.accounts.token_mint_a.account().owned_by(ctx.accounts.token_program_a.address())
                && is_supported_token_program(ctx.accounts.token_program_b.address())
                && ctx.accounts.token_mint_b.account().owned_by(ctx.accounts.token_program_b.address()),
            ComposerError::InvalidTokenProgram
        );
        require!(
            lp_addr_eq(ctx.accounts.memo_program.address(), &MEMO_PROGRAM_ID),
            ComposerError::InvalidProgram
        );
        for dest in [
            ctx.accounts.token_destination_a.account(),
            ctx.accounts.token_destination_b.account(),
        ] {
            let d = dest.try_borrow()?;
            require!(d.len() >= 165, ComposerError::InvalidTokenAccount);
            require!(lp_addr_eq(&d[32..64], expected_auth.as_ref()), ComposerError::Unauthorized);
            require!(
                lp_addr_eq(&d[0..32], mint_a.as_ref()) || lp_addr_eq(&d[0..32], mint_b.as_ref()),
                ComposerError::InvalidTokenAccount
            );
        }
        let bump_arr = [auth_bump];
        let seeds: &[&[u8]] = &[ORCA_AUTH_SEED, &bump_arr];
        orca_collect_protocol_fees_v2(
            [
                ctx.accounts.orca_config.account(),
                ctx.accounts.orca_pool.account(),
                ctx.accounts.orca_authority.account(),
                ctx.accounts.token_mint_a.account(),
                ctx.accounts.token_mint_b.account(),
                ctx.accounts.token_vault_a.account(),
                ctx.accounts.token_vault_b.account(),
                ctx.accounts.token_destination_a.account(),
                ctx.accounts.token_destination_b.account(),
                ctx.accounts.token_program_a.account(),
                ctx.accounts.token_program_b.account(),
                ctx.accounts.memo_program.account(),
            ],
            seeds,
        )?;
        let fp = &mut ctx.accounts.fee_policy;
        fp.total_collected_a = fp.total_collected_a.saturating_add(owed_a);
        fp.total_collected_b = fp.total_collected_b.saturating_add(owed_b);
        fp.last_collected_slot = clock.slot;
        log_event(&OrcaProtocolFeesCollected {
            pool: *ctx.accounts.orca_pool.address(),
            mint_a,
            mint_b,
            amount_a: owed_a,
            amount_b: owed_b,
            cranker: *ctx.accounts.cranker.address(),
            slot: clock.slot,
        })?;
        Ok(())
    }
}

/// Logs an Anchor event via sol_log_data without requiring bounded event_cpi methods.
fn log_event<E: anchor_lang::Event>(event: &E) -> Result<()> {
    let mut buf = anchor_lang::FixedVec::<u8, 1024>::new();
    anchor_lang::Event::try_write_data(event, &mut buf)?;
    anchor_lang::sol_log_data(&[buf.as_slice()]);
    Ok(())
}

/// Consumes revealed/fulfilled randomness exactly once and returns its 32 entropy bytes.
fn consume_random_bytes(
    randomness: &mut Account<RandomnessState>,
    request_id: u64,
    _slot: u64,
    _paused: u8,
) -> Result<[u8; 32]> {
    require!(randomness.request_id == request_id, ComposerError::InvalidAccount);
    require!(randomness.used_count == 0, ComposerError::RandomnessUsed);
    let bytes = match randomness.mode {
        RAND_MODE_COMMIT_REVEAL => {
            require!(randomness.state == RAND_STATE_REVEALED, ComposerError::RandomnessNotReady);
            randomness.seed
        }
        RAND_MODE_SWITCHBOARD_V3 => {
            require!(randomness.state == RAND_STATE_FULFILLED, ComposerError::VrfNotFulfilled);
            randomness.vrf_result
        }
        _ => return Err(ComposerError::InvalidBps.into()),
    };
    randomness.used_count = 1;
    randomness.state = RAND_STATE_USED;
    Ok(bytes)
}

// =============================================================================
// Instruction accounts
// =============================================================================

#[derive(Accounts)]
pub struct InitConfig {
    #[account(mut)]
    pub payer: Signer,
    #[account(init, payer = payer, seeds = [CONFIG_SEED], bump)]
    pub config: Account<ComposerConfig>,
    pub system_program: Program<System>,
}

#[derive(Accounts)]
pub struct LaunchRoute {
    #[account(mut)]
    pub creator: Signer,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<ComposerConfig>,
    /// CHECK: base mint address; route PDA seed.
    pub base_mint: UncheckedAccount,
    #[account(init, payer = creator, seeds = [ROUTE_SEED, base_mint.address().as_ref()], bump)]
    pub route: Account<Route>,
    pub system_program: Program<System>,
}

#[derive(Accounts)]
pub struct ConfigureSplit {
    pub creator: Signer,
    pub config: Account<ComposerConfig>,
    #[account(mut, seeds = [ROUTE_SEED, route.base_mint.as_ref()], bump = route.bump)]
    pub route: Account<Route>,
}

#[derive(Accounts)]
pub struct InitGraphVault {
    #[account(mut)]
    pub payer: Signer,
    pub config: Account<ComposerConfig>,
    /// CHECK: central token or toroSOL.
    pub quote_mint: UncheckedAccount,
    #[account(init, payer = payer, seeds = [GRAPH_VAULT_SEED, quote_mint.address().as_ref()], bump)]
    pub graph_vault: Account<GraphVault>,
    pub system_program: Program<System>,
}

#[derive(Accounts)]
pub struct BlessOrcaPool {
    #[account(mut)]
    pub payer: Signer,
    pub config: Account<ComposerConfig>,
    #[account(mut, seeds = [ROUTE_SEED, route.base_mint.as_ref()], bump = route.bump)]
    pub route: Account<Route>,
    /// CHECK: must equal route.base_mint.
    pub base_mint: UncheckedAccount,
    /// CHECK: must equal primary (central) or secondary (toroSOL) quote.
    pub quote_mint: UncheckedAccount,
    /// CHECK: must equal config.orca_program.
    pub orca_program: UncheckedAccount,
    /// CHECK: must equal kingmaker or cold config.
    pub orca_config: UncheckedAccount,
    /// CHECK: Orca whirlpool PDA (writable).
    #[account(mut)]
    pub orca_pool: UncheckedAccount,
}

#[derive(Accounts)]
pub struct CollectFees {
    pub payer: Signer,
    pub config: Account<ComposerConfig>,
    #[account(mut, seeds = [ROUTE_SEED, route.base_mint.as_ref()], bump = route.bump)]
    pub route: Account<Route>,
    /// CHECK: PDA [CREATOR_SEED, base_mint].
    #[account(mut)]
    pub creator_authority: UncheckedAccount,
    /// CHECK: route quote mint.
    pub quote_mint: UncheckedAccount,
    /// CHECK: route-owned quote fee vault ATA.
    #[account(mut)]
    pub quote_fee_vault: UncheckedAccount,
    /// CHECK: SPL Token / Token-2022 program.
    pub quote_token_program: UncheckedAccount,
    /// CHECK: must equal config.orca_program (executable; required for Orca CPIs).
    pub orca_program: UncheckedAccount,
}

#[derive(Accounts)]
pub struct CrankFees {
    #[account(mut)]
    pub cranker: Signer,
    #[account(mut)]
    pub config: Account<ComposerConfig>,
    #[account(mut, seeds = [ROUTE_SEED, route.base_mint.as_ref()], bump = route.bump)]
    pub route: Account<Route>,
    /// CHECK: graph vault PDA [GRAPH_VAULT_SEED, quote_mint].
    #[account(mut)]
    pub graph_vault: Account<GraphVault>,
    /// CHECK: route quote mint (central token).
    pub quote_mint: UncheckedAccount,
    /// CHECK: SPL Token program of quote mint.
    pub quote_token_program: UncheckedAccount,
    /// CHECK: route-owned quote ATA holding fees.
    #[account(mut)]
    pub quote_fee_vault: UncheckedAccount,
    /// CHECK: back_to owner quote ATA.
    #[account(mut)]
    pub creator_back_ata: UncheckedAccount,
    /// CHECK: cranker quote ATA.
    #[account(mut)]
    pub cranker_quote_ata: UncheckedAccount,
    /// CHECK: graph vault PDA-owned quote ATA.
    #[account(mut)]
    pub graph_vault_ata: UncheckedAccount,
    /// CHECK: treasury quote ATA.
    #[account(mut)]
    pub treasury_ata: UncheckedAccount,
    /// CHECK: route base mint (writable because buyback burns mint supply).
    #[account(mut)]
    pub base_mint: UncheckedAccount,
    /// CHECK: SPL Token program of base mint.
    pub base_token_program: UncheckedAccount,
    /// CHECK: route PDA-owned base buyback vault.
    #[account(mut)]
    pub base_buyback_vault: UncheckedAccount,
    /// CHECK: must equal config.orca_program (executable; required for Orca buyback CPI).
    pub orca_program: UncheckedAccount,
}

#[derive(Accounts)]
pub struct CommitRandomness {
    #[account(mut)]
    pub requester: Signer,
    /// CHECK: caller-provided request seed key (any address; binds the randomness PDA).
    pub request_key: UncheckedAccount,
    #[account(init, payer = requester, seeds = [RANDOMNESS_SEED, request_key.address().as_ref()], bump)]
    pub randomness: Account<RandomnessState>,
    pub system_program: Program<System>,
}

#[derive(Accounts)]
pub struct RevealRandomness {
    pub payer: Signer,
    /// CHECK: request seed key used at commit.
    pub request_key: UncheckedAccount,
    #[account(mut, seeds = [RANDOMNESS_SEED, request_key.address().as_ref()], bump = randomness.bump)]
    pub randomness: Account<RandomnessState>,
}

#[derive(Accounts)]
pub struct FulfillVrf {
    pub payer: Signer,
    pub config: Account<ComposerConfig>,
    /// CHECK: request seed key used at commit.
    pub request_key: UncheckedAccount,
    #[account(mut, seeds = [RANDOMNESS_SEED, request_key.address().as_ref()], bump = randomness.bump)]
    pub randomness: Account<RandomnessState>,
    /// CHECK: Switchboard On-Demand v3 randomness account owned by config.vrf_program.
    pub switchboard_randomness: UncheckedAccount,
}

#[derive(Accounts)]
pub struct CrankGraphExtend {
    #[account(mut)]
    pub cranker: Signer,
    #[account(mut)]
    pub config: Account<ComposerConfig>,
    /// CHECK: graph vault PDA for quote_mint.
    #[account(mut)]
    pub graph_vault: Account<GraphVault>,
    /// CHECK: request seed key used at commit.
    pub request_key: UncheckedAccount,
    #[account(mut, seeds = [RANDOMNESS_SEED, request_key.address().as_ref()], bump = randomness.bump)]
    pub randomness: Account<RandomnessState>,
    /// CHECK: quote mint.
    pub quote_mint: UncheckedAccount,
    /// CHECK: quote token program.
    pub quote_token_program: UncheckedAccount,
    /// CHECK: graph vault quote ATA.
    #[account(mut)]
    pub graph_vault_ata: UncheckedAccount,
    /// CHECK: cranker quote ATA.
    #[account(mut)]
    pub cranker_quote_ata: UncheckedAccount,
    /// CHECK: new graph edge base mint.
    pub base_mint: UncheckedAccount,
    /// CHECK: new Orca pool account.
    #[account(mut)]
    pub orca_pool: UncheckedAccount,
    /// CHECK: must equal config.orca_program.
    pub orca_program: UncheckedAccount,
    /// CHECK: must equal config kingmaker/cold config.
    pub orca_config: UncheckedAccount,
    #[account(init, payer = cranker, seeds = [EDGE_SEED, base_mint.address().as_ref(), quote_mint.address().as_ref()], bump)]
    pub edge: Account<GraphEdge>,
    pub system_program: Program<System>,
}

#[derive(Accounts)]
pub struct CrankLpAdd {
    #[account(mut)]
    pub cranker: Signer,
    #[account(mut)]
    pub config: Account<ComposerConfig>,
    /// CHECK: must equal config.orca_program (executable; required for Orca CPI).
    pub orca_program: UncheckedAccount,
    /// CHECK: request seed key used at commit.
    pub request_key: UncheckedAccount,
    #[account(mut, seeds = [RANDOMNESS_SEED, request_key.address().as_ref()], bump = randomness.bump)]
    pub randomness: Account<RandomnessState>,
    /// CHECK: graph vault PDA.
    #[account(mut)]
    pub graph_vault: Account<GraphVault>,
    /// CHECK: quote mint.
    pub quote_mint: UncheckedAccount,
    /// CHECK: quote token program.
    pub quote_token_program: UncheckedAccount,
    /// CHECK: graph vault quote ATA.
    #[account(mut)]
    pub graph_vault_ata: UncheckedAccount,
    /// CHECK: cranker quote ATA.
    #[account(mut)]
    pub cranker_quote_ata: UncheckedAccount,
    /// CHECK: target graph edge (PDA verified in handler).
    #[account(mut)]
    pub edge: Account<GraphEdge>,
}

#[derive(Accounts)]
pub struct CrankArb {
    #[account(mut)]
    pub cranker: Signer,
    pub config: Account<ComposerConfig>,
    /// CHECK: must equal config.orca_program (executable; required for Orca swap CPIs).
    pub orca_program: UncheckedAccount,
    #[account(mut, seeds = [ROUTE_SEED, route.base_mint.as_ref()], bump = route.bump)]
    pub route: Account<Route>,
    /// CHECK: route quote mint.
    pub quote_mint: UncheckedAccount,
    /// CHECK: quote token program.
    pub quote_token_program: UncheckedAccount,
    /// CHECK: cranker quote ATA (read before/after for profit).
    #[account(mut)]
    pub cranker_quote_ata: UncheckedAccount,
    /// CHECK: cranker intermediate-token ATA (first-leg output, second-leg input).
    #[account(mut)]
    pub cranker_mid_ata: UncheckedAccount,
    /// CHECK: graph vault PDA for quote mint.
    #[account(mut)]
    pub graph_vault: Account<GraphVault>,
    /// CHECK: graph vault quote ATA.
    #[account(mut)]
    pub graph_vault_ata: UncheckedAccount,
}

#[derive(Accounts)]
pub struct LockLpPosition {
    #[account(mut)]
    pub payer: Signer,
    pub config: Account<ComposerConfig>,
    #[account(seeds = [ROUTE_SEED, route.base_mint.as_ref()], bump = route.bump)]
    pub route: Account<Route>,
    /// CHECK: must equal creator or dev PDA authority for route.base_mint.
    pub position_authority: UncheckedAccount,
    /// CHECK: Orca position PDA.
    #[account(mut)]
    pub position: UncheckedAccount,
    /// CHECK: Token-2022 position NFT mint.
    pub position_mint: UncheckedAccount,
    /// CHECK: position token account (will be frozen by Orca lock_position).
    #[account(mut)]
    pub position_token_account: UncheckedAccount,
    /// CHECK: Orca lock_config PDA (init by Orca lock_position).
    #[account(mut)]
    pub lock_config: UncheckedAccount,
    /// CHECK: Orca whirlpool of the position.
    pub whirlpool: UncheckedAccount,
    /// CHECK: must equal config.orca_program.
    pub orca_program: UncheckedAccount,
    /// CHECK: SPL Token-2022 program.
    pub token_2022_program: UncheckedAccount,
    pub system_program: Program<System>,
}

#[derive(Accounts)]
pub struct CrankLpAddSplit {
    #[account(mut)]
    pub cranker: Signer,
    #[account(mut)]
    pub config: Account<ComposerConfig>,
    /// CHECK: must equal config.orca_program.
    pub orca_program: UncheckedAccount,
    #[account(mut, seeds = [ROUTE_SEED, route.base_mint.as_ref()], bump = route.bump)]
    pub route: Account<Route>,
    /// CHECK: request seed key used at commit.
    pub request_key: UncheckedAccount,
    #[account(mut, seeds = [RANDOMNESS_SEED, request_key.address().as_ref()], bump = randomness.bump)]
    pub randomness: Account<RandomnessState>,
    /// CHECK: graph vault PDA for quote_mint.
    #[account(mut)]
    pub graph_vault: Account<GraphVault>,
    /// CHECK: quote mint.
    pub quote_mint: UncheckedAccount,
    /// CHECK: quote token program.
    pub quote_token_program: UncheckedAccount,
    /// CHECK: graph vault quote ATA.
    #[account(mut)]
    pub graph_vault_ata: UncheckedAccount,
    /// CHECK: cranker quote ATA.
    #[account(mut)]
    pub cranker_quote_ata: UncheckedAccount,
    /// CHECK: target graph edge.
    #[account(mut)]
    pub edge: Account<GraphEdge>,
}

#[derive(Accounts)]
pub struct LaunchPumpV2 {
    #[account(mut)]
    pub creator: Signer,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<ComposerConfig>,
    #[account(mut)]
    pub mint: Signer,
    #[account(init, payer = creator, seeds = [ROUTE_SEED, mint.address().as_ref()], bump)]
    pub route: Account<Route>,
    pub system_program: Program<System>,
}

#[derive(Accounts)]
pub struct CollectLpFees {
    pub payer: Signer,
    pub config: Account<ComposerConfig>,
    #[account(seeds = [ROUTE_SEED, route.base_mint.as_ref()], bump = route.bump)]
    pub route: Account<Route>,
    pub edge: Account<GraphEdge>,
    /// CHECK: must equal config.orca_program (executable).
    pub orca_program: UncheckedAccount,
}

#[derive(Accounts)]
pub struct SetConfig {
    pub authority: Signer,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<ComposerConfig>,
}

#[derive(Accounts)]
pub struct SetRoutePaused {
    pub creator: Signer,
    pub config: Account<ComposerConfig>,
    #[account(mut, seeds = [ROUTE_SEED, route.base_mint.as_ref()], bump = route.bump)]
    pub route: Account<Route>,
}

#[derive(Accounts)]
pub struct CrankOrcaFeePolicy {
    #[account(mut)]
    pub cranker: Signer,
    pub config: Account<ComposerConfig>,
    /// CHECK: must equal config.orca_program (executable).
    pub orca_program: UncheckedAccount,
    /// CHECK: must equal config.orca_kingmaker_config or config.orca_cold_config.
    pub orca_config: UncheckedAccount,
    /// CHECK: writable Orca whirlpool whose fee rates are tuned.
    #[account(mut)]
    pub orca_pool: UncheckedAccount,
    /// CHECK: PDA [ORCA_AUTH_SEED] signing live Orca fee updates.
    pub orca_authority: UncheckedAccount,
    #[account(init_if_needed, payer = cranker, seeds = [ORCA_POLICY_SEED, orca_pool.address().as_ref()], bump)]
    pub fee_policy: Account<OrcaFeePolicy>,
    pub system_program: Program<System>,
}

#[derive(Accounts)]
pub struct CrankOrcaCollectProtocolFees {
    pub cranker: Signer,
    pub config: Account<ComposerConfig>,
    /// CHECK: must equal config.orca_program (executable).
    pub orca_program: UncheckedAccount,
    /// CHECK: must equal config.orca_kingmaker_config or config.orca_cold_config.
    pub orca_config: UncheckedAccount,
    /// CHECK: writable Orca whirlpool.
    #[account(mut)]
    pub orca_pool: UncheckedAccount,
    /// CHECK: PDA [ORCA_AUTH_SEED] signing Orca protocol fee collection.
    pub orca_authority: UncheckedAccount,
    #[account(mut, seeds = [ORCA_POLICY_SEED, orca_pool.address().as_ref()], bump = fee_policy.bump)]
    pub fee_policy: Account<OrcaFeePolicy>,
    /// CHECK: pool token mint A.
    pub token_mint_a: UncheckedAccount,
    /// CHECK: pool token mint B.
    pub token_mint_b: UncheckedAccount,
    /// CHECK: pool token vault A (writable).
    #[account(mut)]
    pub token_vault_a: UncheckedAccount,
    /// CHECK: pool token vault B (writable).
    #[account(mut)]
    pub token_vault_b: UncheckedAccount,
    /// CHECK: program-authority-owned protocol vault A (writable).
    #[account(mut)]
    pub token_destination_a: UncheckedAccount,
    /// CHECK: program-authority-owned protocol vault B (writable).
    #[account(mut)]
    pub token_destination_b: UncheckedAccount,
    /// CHECK: token program for mint A (SPL Token or Token-2022).
    pub token_program_a: UncheckedAccount,
    /// CHECK: token program for mint B (SPL Token or Token-2022).
    pub token_program_b: UncheckedAccount,
    /// CHECK: memo program (MemoSq4...).
    pub memo_program: UncheckedAccount,
}

// =============================================================================
// Pure unit tests (cargo test)
// =============================================================================

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn split_sums_and_dust_to_buyback() {
        let parts = split_amount(1_000_003, 8000, 1000, 300, 200, 300, 200).unwrap();
        assert_eq!(parts.iter().sum::<u64>(), 1_000_003);
        assert!(parts[0] >= 800_002);
    }

    #[test]
    fn split_validation() {
        assert!(validate_split_bps(8000, 1000, 300, 200, 300, 200).is_ok());
        assert!(validate_split_bps(8000, 1000, 300, 200, 300, 300).is_err());
        assert!(validate_split_bps(3000, 0, 4000, 2000, 1000, 0).is_ok());
        assert!(validate_split_bps(1000, 0, 5000, 3000, 1000, 0).is_err());
        assert!(validate_split_bps(8000, 0, 500, 500, 3000, 0).is_err());
    }

    #[test]
    fn commit_hash_uses_sha256() {
        let seed = [7u8; 32];
        let h = Sha256::digest(seed);
        assert_eq!(h.len(), 32);
        assert_ne!(h.as_slice(), &[0u8; 32]);
    }

    #[test]
    fn random_choice_is_deterministic() {
        let seed = [9u8; 32];
        assert_eq!(derive_random_u64(&seed, 11), derive_random_u64(&seed, 11));
        assert_ne!(derive_random_u64(&seed, 11), derive_random_u64(&seed, 29));
    }

    fn sb_data(authority: Address, seed_slot: u64, reveal_slot: u64, value: [u8; 32]) -> [u8; 408] {
        let mut d = [0u8; 408];
        d[0..8].copy_from_slice(&SWITCHBOARD_RANDOMNESS_DISCRIMINATOR);
        d[8..40].copy_from_slice(authority.as_ref());
        d[104..112].copy_from_slice(&seed_slot.to_le_bytes());
        d[144..152].copy_from_slice(&reveal_slot.to_le_bytes());
        d[152..184].copy_from_slice(&value);
        d
    }

    #[test]
    fn lp_share_rules_and_dev_floor() {
        assert!(Route::validate_lp_shares(1000, 500).is_ok());
        assert!(Route::validate_lp_shares(4500, 500).is_ok());
        assert!(Route::validate_lp_shares(0, 500).is_ok());
        // dev hard floor 5%
        assert!(Route::validate_lp_shares(1000, 499).is_err());
        assert!(Route::validate_lp_shares(1000, 0).is_err());
        // combined cap 50%
        assert!(Route::validate_lp_shares(4501, 500).is_err());
        assert!(Route::validate_lp_shares(3000, 2500).is_err());
    }

    #[test]
    fn orca_fee_policy_live_math() {
        // First update on a quiet 600bp pool: fee ratchets down 100bp; protocol rate ratchets up 5pts.
        let (ema, vol, fee, proto) = compute_orca_fee_policy(60_000, 1, 64, 100, 100, 1, 0, true).unwrap();
        assert_eq!(ema, 0);
        assert_eq!(vol, 0);
        assert_eq!(fee, 50_000);
        assert_eq!(proto, 600); // clamped to 1% floor (100) then ratchets +500
        // 1 tick-spacing per slot velocity (ema=64000) => max vol bps, fee target 60_000, proto target 100.
        let (_ema2, vol2, fee2, proto2) = compute_orca_fee_policy(3_000, 2_500, 64, 64, 0, 1, 64_000, false).unwrap();
        assert_eq!(vol2, 10_000);
        assert_eq!(fee2, 13_000); // ratchet up by max step 10_000 from floor
        assert_eq!(proto2, 2_000); // ratchet down by max step 500
        // Bounds always enforced.
        for cf in [0u16, 500, 60_000, 65_535] {
            for cp in [0u16, 1, 2_500, 9_999] {
                let (_e, v, f, p) = compute_orca_fee_policy(cf, cp, 1, 0, 100, 5, 50_000, false).unwrap();
                assert!(v <= 10_000 && f >= ORCA_MIN_POLICY_FEE_RATE && f <= ORCA_MAX_FEE_RATE && p >= ORCA_MIN_PROTOCOL_FEE_RATE && p <= ORCA_MAX_PROTOCOL_FEE_RATE);
            }
        }
    }

    #[test]
    fn switchboard_parse_rules() {
        let auth = Address::new_from_array([1u8; 32]);
        let other = Address::new_from_array([2u8; 32]);
        let val = [5u8; 32];
        let d = sb_data(auth, 100, 102, val);
        assert_eq!(parse_switchboard_randomness(&d, &auth, 102).unwrap(), val);
        assert!(parse_switchboard_randomness(&d, &other, 102).is_err());
        assert!(parse_switchboard_randomness(&d, &auth, 103).is_err());
        let d2 = sb_data(auth, 102, 102, val);
        assert!(parse_switchboard_randomness(&d2, &auth, 102).is_err());
        let mut d3 = d; d3[0] = 0;
        assert!(parse_switchboard_randomness(&d3, &auth, 102).is_err());
        assert!(parse_switchboard_randomness(&d[..407], &auth, 102).is_err());
    }
}
