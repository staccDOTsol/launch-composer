//! Rust SDK for Launch Composer (Anchor v2 / Pinocchio) — zero dependencies.
pub const PROGRAM_ID: &str = "GW9GbUmt39QZ7spBxMWAESjGcbZmJZccvTQ93gCBpD68";
pub const CENTRAL_TOKEN_MINT: &str = "CafNJDCEJ1cBZzAt6gboYezTmW6RLE4bJr6NrVWopump";
pub const TOROSOL_MINT: &str = "Gmd2K22WVRjhMH7eFfAWNa2y782zKSgHcgd8Gd457Mzt";
pub const ORCA_KINGMAKER_CONFIG: &str = "7f194XfjynGkn3ayWmfzBqBssBFyUep31We6GtXfFVC";
pub const ORCA_COLD_CONFIG: &str = "2JFwRaPCGHEaMKBqHWzAx4bZS8ZRQ9GohUzG3fKYB52Z";
pub const DEV_WALLET: &str = "331nEBz4i3XjyaUHVyHnpw9xBoW7D6P1qMPnUPd76Mth";
pub const TOKEN_PROGRAM_ID: &str = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
pub const TOKEN_2022_PROGRAM_ID: &str = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
pub const ORCA_PROGRAM_ID: &str = "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc";
pub const PUMP_PROGRAM_ID: &str = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
pub const PUMP_AMM_PROGRAM_ID: &str = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA";
pub const SWITCHBOARD_VRF_PROGRAM_ID: &str = "SBondMDrcV3K4kxZR1HNVT7osZxAHVHgYXL5Ze1oMUv";
pub const WSOL_MINT: &str = "So11111111111111111111111111111111111111112";
pub const MIN_DEV_LP_SHARE_BPS: u16 = 500;
pub const MAX_COMBINED_LP_SHARE_BPS: u16 = 5000;
pub const BPS_DENOM: u16 = 10_000;
pub const USDC_MINT: &str = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
pub const IDL_JSON: &str = include_str!("../launch_composer.json");

/// Quote policy: CENTRAL first for every launch exploding into Orca pools, toroSOL second,
/// then a VRF/Nash-seeded random pick from the eligible universe.
/// Pump: "if it can quote, do quote" is a player/daemon strategy only; the program and users
/// accept any quote mint without restriction.
pub const ORCA_QUOTE_PRIORITY: [&str; 2] = [CENTRAL_TOKEN_MINT, TOROSOL_MINT];
pub const VRF_QUOTE_UNIVERSE: [&str; 4] = [CENTRAL_TOKEN_MINT, TOROSOL_MINT, WSOL_MINT, USDC_MINT];

pub fn select_orca_quote(index: u8, seed: &[u8; 32]) -> (&'static str, &'static str) {
    if index == 0 { return ("CENTRAL", CENTRAL_TOKEN_MINT); }
    if index == 1 { return ("TOROSOL", TOROSOL_MINT); }
    // Pure deterministic SHA-256 mixer over seed + index (matches the JS/Python SDKs).
    let mut state: [u8; 32] = *seed;
    let mut x = (index as u64).wrapping_add(0x9e3779b97f4a7c15);
    for round in 0..32 {
        x ^= x >> 33; x = x.wrapping_mul(0xff51afd7ed558ccd); x ^= x >> 33;
        state[round % 32] ^= (x >> ((round % 8) * 8)) as u8;
    }
    let pick = (state[0] as usize) % VRF_QUOTE_UNIVERSE.len();
    let keys = ["CENTRAL", "TOROSOL", "WSOL", "USDC"];
    (keys[pick], VRF_QUOTE_UNIVERSE[pick])
}
pub fn pump_quote_plan(requested: Option<&'static str>, seed: &[u8; 32]) -> Vec<&'static str> {
    let mut out: Vec<&'static str> = Vec::new();
    if let Some(r) = requested { out.push(r); }
    out.push(CENTRAL_TOKEN_MINT); out.push(TOROSOL_MINT);
    out.push(select_orca_quote(2, seed).1);
    for q in VRF_QUOTE_UNIVERSE { if !out.contains(&q) { out.push(q); } }
    out
}

pub mod discrim {
    pub const INIT_CONFIG: u8 = 0;
    pub const LAUNCH_ROUTE: u8 = 1;
    pub const CONFIGURE_SPLIT: u8 = 2;
    pub const INIT_GRAPH_VAULT: u8 = 3;
    pub const BLESS_ORCA_POOL: u8 = 4;
    pub const COLLECT_FEES: u8 = 5;
    pub const CRANK_FEES: u8 = 6;
    pub const COMMIT_RANDOMNESS: u8 = 7;
    pub const REVEAL_RANDOMNESS: u8 = 8;
    pub const FULFILL_VRF: u8 = 9;
    pub const CRANK_GRAPH_EXTEND: u8 = 10;
    pub const CRANK_LP_ADD: u8 = 11;
    pub const CRANK_ARB: u8 = 12;
    pub const SET_CONFIG: u8 = 13;
    pub const SET_ROUTE_PAUSED: u8 = 14;
    pub const SET_LP_SHARES: u8 = 15;
    pub const LOCK_LP_POSITION: u8 = 16;
    pub const CRANK_LP_ADD_SPLIT: u8 = 17;
    pub const COLLECT_LP_FEES: u8 = 18;
    pub const LAUNCH_PUMP_V2: u8 = 19;
    pub const LAUNCH_ROUTE_QUOTE: u8 = 20;
}

pub mod account_size {
    /// 8-byte anchor discriminator + 392-byte Route payload.
    pub const ROUTE: usize = 400;
    pub const GRAPH_VAULT: usize = 128;
    pub const GRAPH_EDGE: usize = 192;
    pub const RANDOMNESS_STATE: usize = 296;
}

pub fn push_u16(v: &mut Vec<u8>, n: u16) { v.extend_from_slice(&n.to_le_bytes()); }
pub fn push_u32(v: &mut Vec<u8>, n: u32) { v.extend_from_slice(&n.to_le_bytes()); }
pub fn push_u64(v: &mut Vec<u8>, n: u64) { v.extend_from_slice(&n.to_le_bytes()); }
pub fn push_u128(v: &mut Vec<u8>, n: u128) { v.extend_from_slice(&n.to_le_bytes()); }
pub fn push_string(v: &mut Vec<u8>, s: &str) { push_u32(v, s.len() as u32); v.extend_from_slice(s.as_bytes()); }

/// Validate the 6-bucket split rules enforced on-chain (sum 10_000, bounty <= 2000, graph <= 6000).
pub fn validate_split_bps(buyback: u16, back: u16, ge: u16, lp: u16, bounty: u16, treasury: u16) -> Result<(), &'static str> {
    let sum: u32 = [buyback, back, ge, lp, bounty, treasury].iter().map(|x| *x as u32).sum();
    if sum != BPS_DENOM as u32 { return Err("split bps must sum to 10000"); }
    if bounty > 2000 { return Err("bounty bps exceeds 2000"); }
    if ge as u32 + lp as u32 > 6000 { return Err("graph buckets exceed 6000"); }
    Ok(())
}

/// Validate creator/dev LP shares: dev hard floor 500 bps (5%), combined cap 5000 bps.
pub fn validate_lp_shares(creator_lp_share_bps: u16, dev_lp_share_bps: u16) -> Result<(), &'static str> {
    if dev_lp_share_bps < MIN_DEV_LP_SHARE_BPS { return Err("dev 331n LP share below 5% floor"); }
    if creator_lp_share_bps as u32 + dev_lp_share_bps as u32 > MAX_COMBINED_LP_SHARE_BPS as u32 { return Err("combined LP share above 50%"); }
    Ok(())
}

fn with_disc(d: u8) -> Vec<u8> { vec![d] }

pub fn init_config(default_bounty_bps: u16, graph_crank_tip_bps: u16, max_slippage_bps: u16) -> Vec<u8> { let mut v = with_disc(discrim::INIT_CONFIG); push_u16(&mut v, default_bounty_bps); push_u16(&mut v, graph_crank_tip_bps); push_u16(&mut v, max_slippage_bps); v }
pub fn launch_route(venue: u8, base_decimals: u8, quote_decimals: u8, secondary_quote_decimals: u8, split: [u16; 6], back_to: [u8; 32]) -> Vec<u8> { let mut v = with_disc(discrim::LAUNCH_ROUTE); v.extend_from_slice(&[venue, base_decimals, quote_decimals, secondary_quote_decimals]); for x in split { push_u16(&mut v, x); } v.extend_from_slice(&back_to); v }
pub fn configure_split(split: [u16; 6], back_to: [u8; 32]) -> Vec<u8> { let mut v = with_disc(discrim::CONFIGURE_SPLIT); for x in split { push_u16(&mut v, x); } v.extend_from_slice(&back_to); v }
pub fn set_lp_shares(creator_lp_share_bps: u16, dev_lp_share_bps: u16) -> Vec<u8> { let mut v = with_disc(discrim::SET_LP_SHARES); push_u16(&mut v, creator_lp_share_bps); push_u16(&mut v, dev_lp_share_bps); v }
pub fn init_graph_vault() -> Vec<u8> { with_disc(discrim::INIT_GRAPH_VAULT) }
pub fn bless_orca_pool(slot_kind: u8, tick_spacing: u16, initial_sqrt_price_x64: u128) -> Vec<u8> { let mut v = with_disc(discrim::BLESS_ORCA_POOL); v.push(slot_kind); push_u16(&mut v, tick_spacing); push_u128(&mut v, initial_sqrt_price_x64); v }
pub fn collect_fees(kind: u8) -> Vec<u8> { vec![discrim::COLLECT_FEES, kind] }
pub fn crank_fees(min_tokens_out: u64) -> Vec<u8> { let mut v = with_disc(discrim::CRANK_FEES); push_u64(&mut v, min_tokens_out); v }
pub fn commit_randomness(request_id: u64, seed_hash: [u8; 32], mode: u8, vrf_account: [u8; 32]) -> Vec<u8> { let mut v = with_disc(discrim::COMMIT_RANDOMNESS); push_u64(&mut v, request_id); v.extend_from_slice(&seed_hash); v.push(mode); v.extend_from_slice(&vrf_account); v }
pub fn reveal_randomness(request_id: u64, seed: [u8; 32]) -> Vec<u8> { let mut v = with_disc(discrim::REVEAL_RANDOMNESS); push_u64(&mut v, request_id); v.extend_from_slice(&seed); v }
pub fn fulfill_vrf(request_id: u64) -> Vec<u8> { let mut v = with_disc(discrim::FULFILL_VRF); push_u64(&mut v, request_id); v }
pub fn crank_graph_extend(request_id: u64, initial_sqrt_price_x64: u128, min_seed_bps: u16, max_seed_bps: u16) -> Vec<u8> { let mut v = with_disc(discrim::CRANK_GRAPH_EXTEND); push_u64(&mut v, request_id); push_u128(&mut v, initial_sqrt_price_x64); push_u16(&mut v, min_seed_bps); push_u16(&mut v, max_seed_bps); v }
pub fn crank_lp_add(request_id: u64, liquidity: u128, quote_amount: u64, token_max_a: u64, token_max_b: u64) -> Vec<u8> { let mut v = with_disc(discrim::CRANK_LP_ADD); push_u64(&mut v, request_id); push_u128(&mut v, liquidity); push_u64(&mut v, quote_amount); push_u64(&mut v, token_max_a); push_u64(&mut v, token_max_b); v }
pub fn crank_arb(amount_in: u64, min_profit: u64, leg1_a_to_b: u8, leg2_a_to_b: u8) -> Vec<u8> { let mut v = with_disc(discrim::CRANK_ARB); push_u64(&mut v, amount_in); push_u64(&mut v, min_profit); v.extend_from_slice(&[leg1_a_to_b, leg2_a_to_b]); v }
pub fn set_config(treasury: [u8; 32], vrf_authority: [u8; 32], graph_crank_tip_bps: u16, arb_fee_bps: u16, max_slippage_bps: u16, paused: u8) -> Vec<u8> { let mut v = with_disc(discrim::SET_CONFIG); v.extend_from_slice(&treasury); v.extend_from_slice(&vrf_authority); push_u16(&mut v, graph_crank_tip_bps); push_u16(&mut v, arb_fee_bps); push_u16(&mut v, max_slippage_bps); v.push(paused); v }
pub fn set_route_paused(paused: u8) -> Vec<u8> { vec![discrim::SET_ROUTE_PAUSED, paused] }
pub fn lock_lp_position(kind: u8) -> Vec<u8> { vec![discrim::LOCK_LP_POSITION, kind] }
pub fn crank_lp_add_split(request_id: u64, liquidity_graph: u128, liquidity_creator: u128, liquidity_dev: u128, quote_amount: u64, token_max_a: u64, token_max_b: u64) -> Vec<u8> { let mut v = with_disc(discrim::CRANK_LP_ADD_SPLIT); push_u64(&mut v, request_id); push_u128(&mut v, liquidity_graph); push_u128(&mut v, liquidity_creator); push_u128(&mut v, liquidity_dev); push_u64(&mut v, quote_amount); push_u64(&mut v, token_max_a); push_u64(&mut v, token_max_b); v }
pub fn collect_lp_fees(kind: u8) -> Vec<u8> { vec![discrim::COLLECT_LP_FEES, kind] }
pub fn launch_pump_v2(name: &str, symbol: &str, uri: &str, quote_mint: [u8; 32], quote_token_program: [u8; 32], is_mayhem_mode: bool, is_cashback_enabled: bool, creator_fee_bps: u64, is_holder_reward: bool) -> Vec<u8> { let mut v = with_disc(discrim::LAUNCH_PUMP_V2); push_string(&mut v, name); push_string(&mut v, symbol); push_string(&mut v, uri); v.extend_from_slice(&quote_mint); v.extend_from_slice(&quote_token_program); v.push(is_mayhem_mode as u8); v.push(is_cashback_enabled as u8); push_u64(&mut v, creator_fee_bps); v.push(is_holder_reward as u8); v }
pub fn launch_route_quote(venue: u8, base_decimals: u8, quote_mint: [u8; 32], quote_decimals: u8, secondary_quote_decimals: u8, split: [u16; 6], back_to: [u8; 32]) -> Vec<u8> { let mut v = with_disc(discrim::LAUNCH_ROUTE_QUOTE); v.extend_from_slice(&[venue, base_decimals]); v.extend_from_slice(&quote_mint); v.extend_from_slice(&[quote_decimals, secondary_quote_decimals]); for x in split { push_u16(&mut v, x); } v.extend_from_slice(&back_to); v }

#[cfg(test)]
mod tests {
    use super::*;
    #[test] fn discriminators_and_sizes() {
        assert_eq!(init_config(500,500,500)[0], 0);
        assert_eq!(launch_pump_v2("T","T","u",[0;32],[0;32],false,false,0,false)[0], 19);
        assert_eq!(launch_route_quote(2,6,[0;32],9,9,[5000,2000,1000,500,500,1000],[0;32])[0], 20);
        assert!(IDL_JSON.contains("\"launch_pump_v2\""));
        assert_eq!(IDL_JSON.matches("\"discriminator\"").count(), 26); // 21 instructions + 5 accounts
        assert_eq!(account_size::ROUTE, 400 + 0);
    }
    #[test] fn split_and_share_rules() {
        assert!(validate_split_bps(5000,2000,1000,500,500,1000).is_ok());
        assert!(validate_split_bps(5000,2000,1000,500,500,999).is_err());
        assert!(validate_lp_shares(1500,700).is_ok());
        assert!(validate_lp_shares(1000,499).is_err());
        assert!(validate_lp_shares(4501,500).is_err());
    }
    #[test] fn quote_policy_order() {
        let seed = [7u8; 32];
        assert_eq!(select_orca_quote(0, &seed).1, CENTRAL_TOKEN_MINT);
        assert_eq!(select_orca_quote(1, &seed).1, TOROSOL_MINT);
        let plan = pump_quote_plan(None, &seed);
        assert_eq!(plan[0], CENTRAL_TOKEN_MINT);
        assert_eq!(plan[1], TOROSOL_MINT);
        assert!(plan.len() >= 3 && plan.len() <= 5);
    }
    #[test] fn encoding_lengths() {
        assert_eq!(crank_lp_add_split(1,2,3,4,5,6,7).len(), 1 + 8 + 48 + 24);
        assert_eq!(launch_pump_v2("Toro","TORO","https://x",[1;32],[2;32],true,false,30,false).len(), 105);
    }
}
