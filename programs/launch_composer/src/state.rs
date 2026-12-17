//! State, constants, events and errors for the Kingmaker Launch Composer (Anchor v2 / Pinocchio).
//!
//! Design invariants:
//! - Every launch is paired first against CENTRAL_TOKEN_MINT (`CafNJ...pump`) and second
//!   against TOROSOL_MINT (`Gmd2...`) in Orca Whirlpools under our 600bp Kingmaker config.
//! - The launch creator configures the fee split by launch (`Route`). All parts sum to 10,000 bps.
//! - Cranks are permissionless and paid in the quote mint from the split's bounty bucket.
//! - Graph extension and LP depth are funded in-program from the split's graph buckets and
//!   randomized with commit-reveal / Switchboard v3 VRF state so nobody can grind parameters.

use anchor_lang::prelude::*;

// =============================================================================
// Mainnet constants (live, Dec 2026)
// =============================================================================

pub const CENTRAL_TOKEN_MINT: Address = anchor_lang::address!("CafNJDCEJ1cBZzAt6gboYezTmW6RLE4bJr6NrVWopump");
pub const TOROSOL_MINT: Address = anchor_lang::address!("Gmd2K22WVRjhMH7eFfAWNa2y782zKSgHcgd8Gd457Mzt");
pub const ORCA_WHIRLPOOL_PROGRAM_ID: Address =
    anchor_lang::address!("whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc");
pub const ORCA_KINGMAKER_CONFIG: Address =
    anchor_lang::address!("7f194XfjynGkn3ayWmfzBqBssBFyUep31We6GtXfFVC");
pub const ORCA_COLD_CONFIG: Address =
    anchor_lang::address!("2JFwRaPCGHEaMKBqHWzAx4bZS8ZRQ9GohUzG3fKYB52Z");
pub const PUMP_PROGRAM_ID: Address =
    anchor_lang::address!("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
pub const PUMP_AMM_PROGRAM_ID: Address =
    anchor_lang::address!("pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA");
pub const SWITCHBOARD_VRF_PROGRAM_ID: Address =
    anchor_lang::address!("SBondMDrcV3K4kxZR1HNVT7osZxAHVHgYXL5Ze1oMUv");
pub const TOKEN_PROGRAM_ID: Address =
    anchor_lang::address!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
pub const TOKEN_2022_PROGRAM_ID: Address =
    anchor_lang::address!("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
pub const SYSTEM_PROGRAM_ID: Address = anchor_lang::address!("11111111111111111111111111111111");
pub const ASSOCIATED_TOKEN_PROGRAM_ID: Address =
    anchor_lang::address!("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
pub const WSOL_MINT: Address =
    anchor_lang::address!("So11111111111111111111111111111111111111112");
pub const PUMP_GLOBAL: Address =
    anchor_lang::address!("4wTV1YmiEkRvAtNtsSGPtUrqRYQMe5SKy2uB4Jjaxnjf");
pub const MEMO_PROGRAM_ID: Address =
    anchor_lang::address!("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

// PDA seeds
pub const CONFIG_SEED: &[u8] = b"composer-config";
pub const ROUTE_SEED: &[u8] = b"route";
pub const CREATOR_SEED: &[u8] = b"creator";
pub const GRAPH_VAULT_SEED: &[u8] = b"graph-vault";
pub const RANDOMNESS_SEED: &[u8] = b"randomness";
pub const EDGE_SEED: &[u8] = b"edge";
pub const DEV_SEED: &[u8] = b"dev";

/// Dev wallet (331n) receiving the mandatory minimum share of Orca LP adds in a separate locked position.
pub const DEV_WALLET: Address =
    anchor_lang::address!("331nEBz4i3XjyaUHVyHnpw9xBoW7D6P1qMPnUPd76Mth");
pub const MIN_DEV_LP_SHARE_BPS: u16 = 500; // 5% minimum of every Orca LP add
pub const MAX_COMBINED_LP_SHARE_BPS: u16 = 5_000; // graph keeps >= 50%

pub const BPS_DENOM: u16 = 10_000;
/// Orca Whirlpool v2 sqrt-price bounds (Q64.64).
pub const ORCA_MIN_SQRT_PRICE_X64: u128 = 4_295_048_016;
pub const ORCA_MAX_SQRT_PRICE_X64: u128 = 79_226_673_515_401_279_992_447_579_055;
pub const MAX_BOUNTY_BPS: u16 = 2_000;
pub const MAX_GRAPH_BPS: u16 = 6_000;
pub const MIN_BOUNTY_ATOMS: u64 = 1;

// Venue enum values
pub const VENUE_PUMP_CURVE: u8 = 0;
pub const VENUE_PUMP_AMM: u8 = 1;
pub const VENUE_ORCA: u8 = 2;

// Randomness modes / states
pub const RAND_MODE_COMMIT_REVEAL: u8 = 0;
pub const RAND_MODE_SWITCHBOARD_V3: u8 = 1;
pub const RAND_STATE_COMMITTED: u8 = 0;
pub const RAND_STATE_REVEALED: u8 = 1;
pub const RAND_STATE_FULFILLED: u8 = 2;
pub const RAND_STATE_USED: u8 = 3;

// =============================================================================
// Accounts
// =============================================================================

/// Global singleton configuration PDA `[CONFIG_SEED]`.
#[account]
pub struct ComposerConfig {
    pub authority: Address,
    pub central_token_mint: Address,
    pub secondary_quote_mint: Address,
    pub orca_program: Address,
    pub orca_kingmaker_config: Address,
    pub orca_cold_config: Address,
    pub pump_program: Address,
    pub pump_amm_program: Address,
    pub vrf_program: Address,
    pub vrf_authority: Address,
    pub treasury: Address,
    pub min_crank_amount: u64,
    pub total_fees_routed: u64,
    pub total_buyback: u64,
    pub total_back_to_creator: u64,
    pub total_graph_alloc: u64,
    pub total_bounty: u64,
    pub total_treasury: u64,
    pub total_burned: u64,
    pub total_graph_edges: u64,
    pub total_lp_adds: u64,
    pub total_randomness_consumed: u64,
    pub default_buyback_bps: u16,
    pub default_back_bps: u16,
    pub default_graph_extend_bps: u16,
    pub default_lp_add_bps: u16,
    pub default_bounty_bps: u16,
    pub default_treasury_bps: u16,
    pub graph_crank_tip_bps: u16,
    pub arb_fee_bps: u16,
    pub max_slippage_bps: u16,
    pub paused: u8,
    pub bump: u8,
    pub _pad: [u8; 4],
}

/// Per-launch route PDA `[ROUTE_SEED, base_mint]` with creator-configurable split.
#[account]
pub struct Route {
    pub base_mint: Address,
    pub quote_mint: Address,
    pub secondary_quote_mint: Address,
    pub creator: Address,
    pub creator_authority: Address,
    pub back_to: Address,
    pub orca_pool_primary: Address,
    pub orca_pool_secondary: Address,
    pub launch_slot: u64,
    pub last_crank_slot: u64,
    pub last_collect_slot: u64,
    pub total_fees: u64,
    pub total_buyback: u64,
    pub total_back: u64,
    pub total_graph: u64,
    pub total_bounty: u64,
    pub total_treasury: u64,
    pub total_burned: u64,
    pub buybacks: u64,
    pub graph_edges: u64,
    pub lp_adds: u64,
    pub buyback_bps: u16,
    pub back_to_creator_bps: u16,
    pub graph_extend_bps: u16,
    pub lp_add_bps: u16,
    pub bounty_bps: u16,
    pub treasury_bps: u16,
    /// Configurable share (bps of each Orca LP-add quote amount) routed to a separate
    /// creator-authority-owned Orca position (lockable via Orca lock_position).
    pub creator_lp_share_bps: u16,
    /// Configurable share (bps of each Orca LP-add quote amount) routed to a separate
    /// dev-authority-owned Orca position. Enforced >= MIN_DEV_LP_SHARE_BPS (5%).
    pub dev_lp_share_bps: u16,
    pub venue: u8,
    pub base_decimals: u8,
    pub quote_decimals: u8,
    pub secondary_quote_decimals: u8,
    pub creator_authority_bump: u8,
    pub bump: u8,
    pub blessed_primary: u8,
    pub blessed_secondary: u8,
    pub paused: u8,
    pub _pad: [u8; 7],
}

impl Route {
    pub fn validate_lp_shares(creator_lp_share_bps: u16, dev_lp_share_bps: u16) -> Result<()> {
        require!(dev_lp_share_bps >= MIN_DEV_LP_SHARE_BPS, ComposerError::InvalidBps);
        require!(
            (creator_lp_share_bps as u32) + (dev_lp_share_bps as u32)
                <= MAX_COMBINED_LP_SHARE_BPS as u32,
            ComposerError::InvalidBps
        );
        Ok(())
    }

    pub fn validate_split(&self) -> Result<()> {
        validate_split_bps(
            self.buyback_bps,
            self.back_to_creator_bps,
            self.graph_extend_bps,
            self.lp_add_bps,
            self.bounty_bps,
            self.treasury_bps,
        )
    }
}

/// Per-quote-mint graph funding vault PDA `[GRAPH_VAULT_SEED, quote_mint]`.
#[account]
pub struct GraphVault {
    pub quote_mint: Address,
    pub authority: Address,
    pub total_deposited: u64,
    pub total_spent_extend: u64,
    pub total_spent_lp: u64,
    pub total_crank_tips: u64,
    pub edges_created: u64,
    pub lp_adds: u64,
    pub authority_bump: u8,
    pub bump: u8,
    pub _pad: [u8; 6],
}

/// Graph edge created by permissionless cranks `[EDGE_SEED, base_mint, quote_mint]`.
#[account]
pub struct GraphEdge {
    pub base_mint: Address,
    pub quote_mint: Address,
    pub orca_pool: Address,
    pub created_by: Address,
    pub initial_sqrt_price_x64: [u8; 16],
    pub created_slot: u64,
    pub seed_amount: u64,
    pub lp_adds: u64,
    pub total_lp_added: u64,
    pub tick_spacing: u16,
    pub seed_bps: u16,
    pub bump: u8,
    pub _pad: [u8; 3],
}

/// Commit-reveal / Switchboard v3 VRF state PDA `[RANDOMNESS_SEED, request_id_le]`.
#[account]
pub struct RandomnessState {
    pub requester: Address,
    pub vrf_account: Address,
    pub seed_hash: [u8; 32],
    pub seed: [u8; 32],
    pub vrf_result: [u8; 32],
    pub request_id: u64,
    pub created_slot: u64,
    pub revealed_slot: u64,
    pub fulfilled_slot: u64,
    pub mode: u8,
    pub state: u8,
    pub used_count: u8,
    pub bump: u8,
    pub _pad: [u8; 4],
}

/// Pure split validation used at launch, configure and distribution.
pub fn validate_split_bps(
    buyback_bps: u16,
    back_bps: u16,
    graph_extend_bps: u16,
    lp_add_bps: u16,
    bounty_bps: u16,
    treasury_bps: u16,
) -> Result<()> {
    let sum = (buyback_bps as u32)
        .checked_add(back_bps as u32)
        .and_then(|v| v.checked_add(graph_extend_bps as u32))
        .and_then(|v| v.checked_add(lp_add_bps as u32))
        .and_then(|v| v.checked_add(bounty_bps as u32))
        .and_then(|v| v.checked_add(treasury_bps as u32))
        .ok_or(ComposerError::MathOverflow)?;
    require!(sum == BPS_DENOM as u32, ComposerError::InvalidSplitSum);
    require!(bounty_bps <= MAX_BOUNTY_BPS, ComposerError::BountyTooHigh);
    require!(
        (graph_extend_bps as u32) + (lp_add_bps as u32) <= MAX_GRAPH_BPS as u32,
        ComposerError::GraphShareTooHigh
    );
    Ok(())
}

/// Split amounts for an input fee amount. Returns (buyback, back, graph_extend, lp_add, bounty, treasury, dust_to_buyback).
pub fn split_amount(amount: u64, b_buy: u16, b_back: u16, b_ge: u16, b_lp: u16, b_tip: u16, b_treas: u16) -> Result<[u64; 6]> {
    let a = amount as u128;
    let mut out = [0u64; 6];
    let bps = [b_buy, b_back, b_ge, b_lp, b_tip, b_treas];
    let mut allocated: u128 = 0;
    for i in 0..6 {
        let v = a
            .checked_mul(bps[i] as u128)
            .ok_or(ComposerError::MathOverflow)?
            / (BPS_DENOM as u128);
        out[i] = u64::try_from(v).map_err(|_| ComposerError::MathOverflow)?;
        allocated += v;
    }
    // Dust goes to buyback bucket so 100% is always routed.
    let dust = a.checked_sub(allocated).ok_or(ComposerError::MathOverflow)?;
    out[0] = out[0]
        .checked_add(u64::try_from(dust).map_err(|_| ComposerError::MathOverflow)?)
        .ok_or(ComposerError::MathOverflow)?;
    Ok(out)
}

/// Map VRF/commit-reveal bytes into deterministic bounded choices for graph cranks.
pub fn derive_random_u64(seed: &[u8; 32], salt: u64) -> u64 {
    let mut x = [0u8; 8];
    for i in 0..8 {
        x[i] = seed[i] ^ seed[(i + 8) % 32] ^ (salt as u8).wrapping_add(i as u8);
    }
    u64::from_le_bytes(x)
}

// =============================================================================
// Switchboard On-Demand v3 RandomnessAccountData layout parser
// =============================================================================

/// Anchor discriminator of Switchboard On-Demand `RandomnessAccountData`.
pub const SWITCHBOARD_RANDOMNESS_DISCRIMINATOR: [u8; 8] = [10, 66, 229, 135, 220, 239, 217, 114];
pub const SWITCHBOARD_RANDOMNESS_MIN_LEN: usize = 408;
const SB_AUTHORITY_OFF: usize = 8;
const SB_SEED_SLOT_OFF: usize = 104;
const SB_REVEAL_SLOT_OFF: usize = 144;
const SB_VALUE_OFF: usize = 152;

/// Validates a Switchboard On-Demand v3 randomness account payload:
/// length >= 408 (8-byte discriminator + 400-byte RandomnessAccountData),
/// discriminator, authority == requester, seed_slot < slot, reveal_slot == slot.
pub fn parse_switchboard_randomness(
    data: &[u8],
    expected_authority: &Address,
    clock_slot: u64,
) -> Result<[u8; 32]> {
    require!(data.len() >= SWITCHBOARD_RANDOMNESS_MIN_LEN, ComposerError::VrfNotFulfilled);
    require!(data[0..8] == SWITCHBOARD_RANDOMNESS_DISCRIMINATOR, ComposerError::VrfNotFulfilled);
    require!(&data[SB_AUTHORITY_OFF..SB_AUTHORITY_OFF + 32] == expected_authority.as_ref(), ComposerError::Unauthorized);
    let seed_slot = u64::from_le_bytes(data[SB_SEED_SLOT_OFF..SB_SEED_SLOT_OFF + 8].try_into().unwrap());
    let reveal_slot = u64::from_le_bytes(data[SB_REVEAL_SLOT_OFF..SB_REVEAL_SLOT_OFF + 8].try_into().unwrap());
    require!(seed_slot < clock_slot, ComposerError::RevealTooEarly);
    require!(reveal_slot == clock_slot, ComposerError::VrfNotFulfilled);
    let mut out = [0u8; 32];
    out.copy_from_slice(&data[SB_VALUE_OFF..SB_VALUE_OFF + 32]);
    Ok(out)
}

// =============================================================================
// Events
// =============================================================================

#[event]
pub struct ConfigInitialized {
    pub authority: Address,
    pub central_token_mint: Address,
    pub secondary_quote_mint: Address,
    pub orca_kingmaker_config: Address,
    pub vrf_program: Address,
}

#[event]
pub struct RouteLaunched {
    pub base_mint: Address,
    pub quote_mint: Address,
    pub secondary_quote_mint: Address,
    pub creator: Address,
    pub creator_authority: Address,
    pub buyback_bps: u16,
    pub back_to_creator_bps: u16,
    pub graph_extend_bps: u16,
    pub lp_add_bps: u16,
    pub bounty_bps: u16,
    pub treasury_bps: u16,
    pub launch_slot: u64,
}

#[event]
pub struct SplitUpdated {
    pub base_mint: Address,
    pub buyback_bps: u16,
    pub back_to_creator_bps: u16,
    pub graph_extend_bps: u16,
    pub lp_add_bps: u16,
    pub bounty_bps: u16,
    pub treasury_bps: u16,
    pub back_to: Address,
}

#[event]
pub struct PoolBlessed {
    pub base_mint: Address,
    pub quote_mint: Address,
    pub orca_pool: Address,
    pub slot_kind: u8, // 0 = central primary, 1 = toroSOL secondary
    pub tick_spacing: u16,
    pub initial_sqrt_price_x64: u128,
    pub slot: u64,
}

#[event]
pub struct FeesDistributed {
    pub base_mint: Address,
    pub total: u64,
    pub buyback: u64,
    pub back_to_creator: u64,
    pub graph_extend: u64,
    pub lp_add: u64,
    pub bounty: u64,
    pub treasury: u64,
    pub burned: u64,
    pub cranker: Address,
    pub slot: u64,
}

#[event]
pub struct RandomnessCommitted {
    pub request_id: u64,
    pub requester: Address,
    pub seed_hash: [u8; 32],
    pub mode: u8,
    pub slot: u64,
}

#[event]
pub struct RandomnessRevealed {
    pub request_id: u64,
    pub seed: [u8; 32],
    pub slot: u64,
}

#[event]
pub struct RandomnessFulfilled {
    pub request_id: u64,
    pub vrf_result: [u8; 32],
    pub slot: u64,
}

#[event]
pub struct GraphEdgeExtended {
    pub base_mint: Address,
    pub quote_mint: Address,
    pub orca_pool: Address,
    pub tick_spacing: u16,
    pub seed_amount: u64,
    pub cranker_tip: u64,
    pub request_id: u64,
    pub slot: u64,
}

#[event]
pub struct LpDepthAdded {
    pub base_mint: Address,
    pub quote_mint: Address,
    pub orca_pool: Address,
    pub liquidity: u128,
    pub quote_amount: u64,
    pub cranker_tip: u64,
    pub request_id: u64,
    pub slot: u64,
}

#[event]
pub struct LpSplitAdded {
    pub base_mint: Address,
    pub quote_mint: Address,
    pub orca_pool: Address,
    pub graph_share: u64,
    pub creator_share: u64,
    pub dev_share: u64,
    pub liquidity_graph: u128,
    pub liquidity_creator: u128,
    pub liquidity_dev: u128,
    pub cranker_tip: u64,
    pub request_id: u64,
    pub slot: u64,
}

#[event]
pub struct LpFeesClaimed {
    pub base_mint: Address,
    pub quote_mint: Address,
    pub kind: u8, // 0 graph, 1 creator, 2 dev 331n
    pub pool: Address,
    pub authority: Address,
    pub beneficiary: Address,
    pub fee_a: u64,
    pub fee_b: u64,
}

#[event]
pub struct LpPositionLocked {
    pub base_mint: Address,
    pub kind: u8, // 1 = creator position, 2 = dev (331n) position
    pub position: Address,
    pub authority: Address,
}

#[event]
pub struct ArbExecuted {
    pub base_mint: Address,
    pub quote_mint: Address,
    pub profit: u64,
    pub fee_to_graph: u64,
    pub cranker: Address,
    pub slot: u64,
}

// =============================================================================
// Errors
// =============================================================================

#[error_code]
pub enum ComposerError {
    #[msg("Split bps must sum to exactly 10,000")]
    InvalidSplitSum,
    #[msg("Bounty bps exceeds hard cap")]
    BountyTooHigh,
    #[msg("Graph buckets exceed hard cap")]
    GraphShareTooHigh,
    #[msg("Invalid bps parameter")]
    InvalidBps,
    #[msg("Invalid or unauthorized signer")]
    Unauthorized,
    #[msg("Account or mint does not match route/config")]
    InvalidAccount,
    #[msg("Invalid venue id")]
    InvalidVenue,
    #[msg("Quote mint must be the canonical central token or toroSOL")]
    InvalidQuoteMint,
    #[msg("Route is paused")]
    RoutePaused,
    #[msg("Composer is paused")]
    Paused,
    #[msg("Route not blessed for that slot")]
    NotBlessed,
    #[msg("Already initialized")]
    AlreadyInitialized,
    #[msg("Crank amount below minimum")]
    CrankAmountTooSmall,
    #[msg("Randomness not committed")]
    RandomnessNotReady,
    #[msg("Randomness already used")]
    RandomnessUsed,
    #[msg("Commit hash mismatch")]
    CommitMismatch,
    #[msg("Switchboard v3 mode requires oracle fulfillment")]
    VrfNotFulfilled,
    #[msg("Switchboard v3 mode only")]
    NotVrfMode,
    #[msg("Commit-reveal mode only")]
    NotCommitMode,
    #[msg("Reveal must occur in a later slot than commit")]
    RevealTooEarly,
    #[msg("Slippage/profit bound failed")]
    SlippageExceeded,
    #[msg("Not enough remaining accounts for CPI")]
    MissingAccounts,
    #[msg("Arithmetic overflow")]
    MathOverflow,
    #[msg("Token program is not SPL Token or Token-2022")]
    InvalidTokenProgram,
    #[msg("Invalid token account")]
    InvalidTokenAccount,
    #[msg("Invalid program id")]
    InvalidProgram,
    #[msg("Insufficient graph vault balance")]
    InsufficientGraphVault,
}
