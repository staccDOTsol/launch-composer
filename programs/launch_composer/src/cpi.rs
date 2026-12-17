//! Raw Pineocchio CPI builders + token readers for Launch Composer (Anchor v2).
//! Kept non-generic / stack-buffered to keep SBF .text small (same pattern as toro-protocol).

extern crate alloc;
use alloc::vec::Vec;

use anchor_lang::prelude::*;
use pinocchio::{
    cpi::{invoke_signed_with_slice, Seed, Signer as PSigner},
    instruction::{InstructionAccount, InstructionView},
    AccountView,
};

use crate::state::*;

pub fn lp_addr_eq<T: AsRef<[u8]> + ?Sized, U: AsRef<[u8]> + ?Sized>(a: &T, b: &U) -> bool {
    a.as_ref() == b.as_ref()
}

fn make_signer_seeds<'a>(seeds: &'a [&'a [u8]]) -> Result<[Seed<'a>; 4]> {
    if seeds.is_empty() || seeds.len() > 4 {
        return Err(ComposerError::InvalidAccount.into());
    }
    let mut arr = [
        Seed::from(&[][..]),
        Seed::from(&[][..]),
        Seed::from(&[][..]),
        Seed::from(&[][..]),
    ];
    for (i, s) in seeds.iter().enumerate() {
        arr[i] = Seed::from(*s);
    }
    Ok(arr)
}

fn invoke_dynamic(
    program_id: &Address,
    accounts: &[&AccountView],
    writable: &[bool],
    signer_indices: &[usize],
    data: &[u8],
    pda_seeds: &[&[u8]],
) -> Result<()> {
    let metas: Vec<InstructionAccount> = accounts
        .iter()
        .zip(writable.iter())
        .enumerate()
        .map(|(i, (acc, &w))| {
            InstructionAccount::new(acc.address(), w, signer_indices.contains(&i))
        })
        .collect();
    let ix = InstructionView {
        program_id,
        accounts: &metas,
        data,
    };
    if pda_seeds.is_empty() {
        invoke_signed_with_slice(&ix, accounts, &[])?;
    } else {
        let seed_arr = make_signer_seeds(pda_seeds)?;
        let signer = PSigner::from(&seed_arr[..pda_seeds.len()]);
        invoke_signed_with_slice(&ix, accounts, &[signer])?;
    }
    Ok(())
}

#[inline]
fn invoke_fixed<const N: usize>(
    program_id: &Address,
    accounts: [&AccountView; N],
    writable: [bool; N],
    signer_indices: &[usize],
    data: &[u8],
    pda_seeds: &[&[u8]],
) -> Result<()> {
    invoke_dynamic(program_id, &accounts, &writable, signer_indices, data, pda_seeds)
}

// =============================================================================
// Token / Mint readers (SPL Token + Token-2022 compatible)
// =============================================================================

pub fn is_supported_token_program(program_id: &Address) -> bool {
    lp_addr_eq(program_id, &TOKEN_PROGRAM_ID) || lp_addr_eq(program_id, &TOKEN_2022_PROGRAM_ID)
}

pub fn read_token_balance(account: &AccountView) -> Result<u64> {
    let data = account.try_borrow()?;
    if data.len() < 72 {
        return Err(ComposerError::InvalidTokenAccount.into());
    }
    Ok(u64::from_le_bytes(data[64..72].try_into().unwrap()))
}

pub fn read_token_mint(account: &AccountView) -> Result<Address> {
    let data = account.try_borrow()?;
    if data.len() < 165 {
        return Err(ComposerError::InvalidTokenAccount.into());
    }
    let mut out = [0u8; 32];
    out.copy_from_slice(&data[0..32]);
    Ok(Address::new_from_array(out))
}

pub fn read_mint_decimals(mint: &AccountView, expected_program: &Address) -> Result<u8> {
    require!(mint.owned_by(expected_program), ComposerError::InvalidTokenAccount);
    let data = mint.try_borrow()?;
    if data.len() < 82 || data[45] == 0 {
        return Err(ComposerError::InvalidTokenAccount.into());
    }
    Ok(data[44])
}

pub fn verify_token_account(
    account: &AccountView,
    expected_mint: &Address,
    expected_owner: Option<&Address>,
    expected_program: &Address,
) -> Result<u64> {
    require!(
        is_supported_token_program(expected_program) && account.owned_by(expected_program),
        ComposerError::InvalidTokenProgram
    );
    let data = account.try_borrow()?;
    if data.len() < 165 || data[108] == 0 {
        return Err(ComposerError::InvalidTokenAccount.into());
    }
    require!(&data[0..32] == expected_mint.as_ref(), ComposerError::InvalidTokenAccount);
    if let Some(owner) = expected_owner {
        require!(&data[32..64] == owner.as_ref(), ComposerError::InvalidTokenAccount);
    }
    Ok(u64::from_le_bytes(data[64..72].try_into().unwrap()))
}

// =============================================================================
// SPL Token / Token-2022 CPIs
// =============================================================================

#[allow(clippy::too_many_arguments)]
pub fn token_transfer_checked(
    token_program: &Address,
    source: &AccountView,
    mint: &AccountView,
    destination: &AccountView,
    authority: &AccountView,
    amount: u64,
    decimals: u8,
    pda_seeds: &[&[u8]],
) -> Result<()> {
    require!(is_supported_token_program(token_program), ComposerError::InvalidTokenProgram);
    let mut data = [0u8; 10];
    data[0] = 12; // TransferChecked
    data[1..9].copy_from_slice(&amount.to_le_bytes());
    data[9] = decimals;
    invoke_fixed(
        token_program,
        [source, mint, destination, authority],
        [true, false, true, false],
        &[3],
        &data,
        pda_seeds,
    )
}

pub fn token_burn(
    token_program: &Address,
    account: &AccountView,
    mint: &AccountView,
    authority: &AccountView,
    amount: u64,
    pda_seeds: &[&[u8]],
) -> Result<()> {
    require!(is_supported_token_program(token_program), ComposerError::InvalidTokenProgram);
    let mut data = [0u8; 9];
    data[0] = 8; // Burn
    data[1..9].copy_from_slice(&amount.to_le_bytes());
    invoke_fixed(
        token_program,
        [account, mint, authority],
        [true, true, false],
        &[2],
        &data,
        pda_seeds,
    )
}

/// SystemProgram transfer signed by a program PDA.
pub fn system_transfer(
    from: &AccountView,
    to: &AccountView,
    lamports: u64,
    pda_seeds: &[&[u8]],
) -> Result<()> {
    let mut data = [0u8; 12];
    data[0..4].copy_from_slice(&2u32.to_le_bytes());
    data[4..12].copy_from_slice(&lamports.to_le_bytes());
    invoke_fixed(
        &SYSTEM_PROGRAM_ID,
        [from, to],
        [true, true],
        &[0],
        &data,
        pda_seeds,
    )
}

/// SPL Token `SyncNative` (tag 17): updates a native (WSOL) account amount from its lamports.
pub fn token_sync_native(token_program: &Address, account: &AccountView) -> Result<()> {
    require!(is_supported_token_program(token_program), ComposerError::InvalidTokenProgram);
    let data: [u8; 1] = [17];
    invoke_fixed(token_program, [account], [true], &[], &data, &[])
}

/// SPL Token CloseAccount (tag 9): [account(w), destination(w), authority(signer)].
pub fn token_close_account(
    token_program: &Address,
    account: &AccountView,
    destination: &AccountView,
    authority: &AccountView,
    pda_seeds: &[&[u8]],
) -> Result<()> {
    require!(is_supported_token_program(token_program), ComposerError::InvalidTokenProgram);
    let data: [u8; 1] = [9];
    invoke_fixed(token_program, [account, destination, authority], [true, true, false], &[2], &data, pda_seeds)
}

/// Associated Token Account CreateIdempotent (tag 1):
/// [payer(s,w), ata(w), owner, mint, system_program, token_program]
pub fn create_ata_idempotent(
    payer: &AccountView,
    ata: &AccountView,
    owner: &AccountView,
    mint: &AccountView,
    system_program: &AccountView,
    token_program: &AccountView,
    pda_seeds: &[&[u8]],
) -> Result<()> {
    let data: [u8; 1] = [1];
    invoke_fixed(
        &ASSOCIATED_TOKEN_PROGRAM_ID,
        [payer, ata, owner, mint, system_program, token_program],
        [true, true, false, false, false, false],
        &[0],
        &data,
        pda_seeds,
    )
}

/// SPL Token / Token-2022 legacy `Transfer` (tag 3, no decimals arg).
pub fn token_transfer_legacy(
    token_program: &Address,
    source: &AccountView,
    destination: &AccountView,
    authority: &AccountView,
    amount: u64,
    pda_seeds: &[&[u8]],
) -> Result<()> {
    require!(is_supported_token_program(token_program), ComposerError::InvalidTokenProgram);
    let mut data = [0u8; 9];
    data[0] = 3;
    data[1..9].copy_from_slice(&amount.to_le_bytes());
    invoke_fixed(
        token_program,
        [source, destination, authority],
        [true, true, false],
        &[2],
        &data,
        pda_seeds,
    )
}

// =============================================================================
// Pump / PumpSwap fee collection (all permissionless per live IDLs)
// =============================================================================

/// Pump `collect_creator_fee_v2` (10 accounts):
/// [creator(w), creator_token_account(w), creator_vault(w), creator_vault_token_account(w),
///  quote_mint, quote_token_program, associated_token_program, system_program,
///  event_authority, program]
pub fn pump_collect_creator_fee_v2(accounts: [&AccountView; 10]) -> Result<()> {
    let data: [u8; 8] = [207, 17, 138, 242, 4, 34, 19, 56];
    invoke_fixed(
        &PUMP_PROGRAM_ID,
        accounts,
        [true, true, true, true, false, false, false, false, false, false],
        &[],
        &data,
        &[],
    )
}

/// Pump `collect_creator_fee` (SOL native, 5 accounts):
/// [creator(w), creator_vault(w), system_program, event_authority, program]
pub fn pump_collect_creator_fee_sol(accounts: [&AccountView; 5]) -> Result<()> {
    let data: [u8; 8] = [20, 22, 86, 123, 198, 28, 219, 132];
    invoke_fixed(
        &PUMP_PROGRAM_ID,
        accounts,
        [true, true, false, false, false],
        &[],
        &data,
        &[],
    )
}

/// PumpSwap `collect_coin_creator_fee` (8 accounts):
/// [quote_mint, quote_token_program, coin_creator, coin_creator_vault_authority,
///  coin_creator_vault_ata(w), coin_creator_token_account(w), event_authority, program]
pub fn pump_amm_collect_coin_creator_fee(accounts: [&AccountView; 8]) -> Result<()> {
    let data: [u8; 8] = [160, 57, 89, 42, 181, 139, 43, 66];
    invoke_fixed(
        &PUMP_AMM_PROGRAM_ID,
        accounts,
        [false, false, false, false, true, true, false, false],
        &[],
        &data,
        &[],
    )
}

/// Pump `buy_exact_quote_in_v3` (17 accounts; user is signer):
/// [global, base_mint, quote_mint, base_token_program, quote_token_program, bonding_curve(w),
///  associated_base_bonding_curve(w), associated_quote_bonding_curve(w), user(signer),
///  associated_base_user(w), associated_quote_user(w), user_volume_accumulator(w), fee_config,
///  buyback_fee_recipient(w), system_program, event_authority, program]
pub fn pump_buy_exact_quote_in_v3(
    accounts: [&AccountView; 17],
    spendable_quote_in: u64,
    min_tokens_out: u64,
    pda_seeds: &[&[u8]],
) -> Result<()> {
    let mut data = [0u8; 25];
    data[0..8].copy_from_slice(&[225, 247, 80, 30, 213, 179, 132, 136]);
    data[8..16].copy_from_slice(&spendable_quote_in.to_le_bytes());
    data[16..24].copy_from_slice(&min_tokens_out.to_le_bytes());
    data[24] = 0; // OptionBool partial_fill = None
    invoke_fixed(
        &PUMP_PROGRAM_ID,
        accounts,
        [
            false, false, false, false, false, true, true, true, true, true, true, true, false,
            true, false, false, false,
        ],
        &[8],
        &data,
        pda_seeds,
    )
}

/// PumpSwap `buy_exact_quote_in_v2` (17 accounts; user is signer):
/// [pool(w), user(signer), global_config, base_mint, quote_mint, user_base_token_account(w),
///  user_quote_token_account(w), pool_base_token_account(w), pool_quote_token_account(w),
///  base_token_program, quote_token_program, system_program, user_volume_accumulator(w),
///  fee_config, buyback_fee_recipient(w), event_authority, program]
pub fn pump_amm_buy_exact_quote_in_v2(
    accounts: [&AccountView; 17],
    spendable_quote_in: u64,
    min_base_amount_out: u64,
    pda_seeds: &[&[u8]],
) -> Result<()> {
    let mut data = [0u8; 24];
    data[0..8].copy_from_slice(&[194, 171, 28, 70, 104, 77, 91, 47]);
    data[8..16].copy_from_slice(&spendable_quote_in.to_le_bytes());
    data[16..24].copy_from_slice(&min_base_amount_out.to_le_bytes());
    invoke_fixed(
        &PUMP_AMM_PROGRAM_ID,
        accounts,
        [
            true, false, false, false, false, true, true, true, true, false, false, false, true,
            false, true, false, false,
        ],
        &[1],
        &data,
        pda_seeds,
    )
}

// =============================================================================
// Orca Whirlpool v2 raw CPIs
// =============================================================================

/// Orca `initialize_pool_v2` (14 accounts):
/// [config, mint_a, mint_b, token_badge_a, token_badge_b, funder(s,w), whirlpool(w),
///  token_vault_a(s,w), token_vault_b(s,w), fee_tier, token_program_a, token_program_b,
///  system_program, rent]
pub fn orca_initialize_pool_v2(
    accounts: [&AccountView; 14],
    tick_spacing: u16,
    initial_sqrt_price_x64: u128,
) -> Result<()> {
    let mut data = [0u8; 26];
    data[0..8].copy_from_slice(&[207, 45, 87, 242, 27, 63, 204, 67]);
    data[8..10].copy_from_slice(&tick_spacing.to_le_bytes());
    data[10..26].copy_from_slice(&initial_sqrt_price_x64.to_le_bytes());
    invoke_fixed(
        &ORCA_WHIRLPOOL_PROGRAM_ID,
        accounts,
        [
            false, false, false, false, false, true, true, true, true, false, false, false, false,
            false,
        ],
        &[5, 7, 8],
        &data,
        &[],
    )
}

/// Orca `initialize_dynamic_tick_array` (4 accounts):
/// [whirlpool, funder(s,w), tick_array(w), system_program]
pub fn orca_initialize_dynamic_tick_array(
    accounts: [&AccountView; 4],
    start_tick: i32,
) -> Result<()> {
    let mut data = [0u8; 13];
    data[0..8].copy_from_slice(&[41, 33, 165, 200, 120, 231, 142, 50]);
    data[8..12].copy_from_slice(&start_tick.to_le_bytes());
    data[12] = 1;
    invoke_fixed(
        &ORCA_WHIRLPOOL_PROGRAM_ID,
        accounts,
        [false, true, true, false],
        &[1],
        &data,
        &[],
    )
}

/// Orca `update_fees_and_rewards` (4 accounts):
/// [whirlpool(w), position(w), tick_array_lower, tick_array_upper]
pub fn orca_update_fees_and_rewards(accounts: [&AccountView; 4]) -> Result<()> {
    let data: [u8; 8] = [154, 230, 250, 13, 236, 209, 75, 223];
    invoke_fixed(
        &ORCA_WHIRLPOOL_PROGRAM_ID,
        accounts,
        [true, true, false, false],
        &[],
        &data,
        &[],
    )
}

/// Orca `collect_fees_v2` (13 accounts):
/// [whirlpool, position_authority(s), position(w), position_token_account, mint_a, mint_b,
///  token_owner_account_a(w), token_vault_a(w), token_owner_account_b(w), token_vault_b(w),
///  token_program_a, token_program_b, memo]
pub fn orca_collect_fees_v2(accounts: [&AccountView; 13], pda_seeds: &[&[u8]]) -> Result<()> {
    let mut data = [0u8; 9];
    data[0..8].copy_from_slice(&[207, 117, 95, 191, 229, 180, 226, 15]);
    data[8] = 0;
    invoke_fixed(
        &ORCA_WHIRLPOOL_PROGRAM_ID,
        accounts,
        [
            false, false, true, false, false, false, true, true, true, true, false, false, false,
        ],
        &[1],
        &data,
        pda_seeds,
    )
}

/// Orca `swap_v2` (15 accounts, same layout as toro-protocol).
pub fn orca_swap_v2(
    accounts: [&AccountView; 15],
    amount: u64,
    other_amount_threshold: u64,
    sqrt_price_limit: u128,
    amount_specified_is_input: bool,
    a_to_b: bool,
    pda_seeds: &[&[u8]],
) -> Result<()> {
    let mut data = [0u8; 43];
    data[0..8].copy_from_slice(&[43, 4, 237, 11, 26, 201, 30, 98]);
    data[8..16].copy_from_slice(&amount.to_le_bytes());
    data[16..24].copy_from_slice(&other_amount_threshold.to_le_bytes());
    data[24..40].copy_from_slice(&sqrt_price_limit.to_le_bytes());
    data[40] = amount_specified_is_input as u8;
    data[41] = a_to_b as u8;
    data[42] = 0;
    invoke_fixed(
        &ORCA_WHIRLPOOL_PROGRAM_ID,
        accounts,
        [
            false, false, false, false, true, false, false, true, true, true, true, true, true,
            true, true,
        ],
        &[3],
        &data,
        pda_seeds,
    )
}

/// Orca `lock_position` (9 accounts), LockType::Permanent (enum index 0):
/// [funder(s,w), position_authority(s), position, position_mint, position_token_account(w),
///  lock_config(w), whirlpool, token_2022_program, system_program]
pub fn orca_lock_position(accounts: [&AccountView; 9], pda_seeds: &[&[u8]]) -> Result<()> {
    // discriminator [227, 62, 2, 252, 247, 10, 171, 185] + LockType::Permanent variant 0 u8
    let data: [u8; 9] = [227, 62, 2, 252, 247, 10, 171, 185, 0];
    invoke_fixed(
        &ORCA_WHIRLPOOL_PROGRAM_ID,
        accounts,
        [true, false, false, false, true, true, false, false, false],
        // Orca LockPosition requires BOTH funder (index 0) and position_authority (index 1) to sign.
        &[0, 1],
        &data,
        pda_seeds,
    )
}

/// Orca `increase_liquidity_v2` (15 accounts):
/// [whirlpool(w), token_program_a, token_program_b, memo, position_authority(s),
///  position(w), position_token_account, mint_a, mint_b, token_owner_account_a(w),
///  token_owner_account_b(w), token_vault_a(w), token_vault_b(w), tick_array_lower(w),
///  tick_array_upper(w)]
pub fn orca_increase_liquidity_v2(
    accounts: [&AccountView; 15],
    liquidity: u128,
    token_max_a: u64,
    token_max_b: u64,
    pda_seeds: &[&[u8]],
) -> Result<()> {
    // layout: 8 disc + 16 liquidity + 8 token_max_a + 8 token_max_b + 1 remaining = 41 bytes
    let mut data = [0u8; 41];
    data[0..8].copy_from_slice(&[133, 29, 89, 223, 69, 238, 176, 10]);
    data[8..24].copy_from_slice(&liquidity.to_le_bytes());
    data[24..32].copy_from_slice(&token_max_a.to_le_bytes());
    data[32..40].copy_from_slice(&token_max_b.to_le_bytes());
    data[40] = 0;
    invoke_fixed(
        &ORCA_WHIRLPOOL_PROGRAM_ID,
        accounts,
        [
            true, false, false, false, false, true, false, false, false, true, true, true, true,
            true, true,
        ],
        &[4],
        &data,
        pda_seeds,
    )
}


/// Orca `set_fee_rate` (3 accounts):
/// [whirlpools_config, whirlpool(w), fee_authority(s)] + fee_rate u16
pub fn orca_set_fee_rate(
    accounts: [&AccountView; 3],
    fee_rate: u16,
    pda_seeds: &[&[u8]],
) -> Result<()> {
    let mut data = [0u8; 10];
    data[0..8].copy_from_slice(&[53, 243, 137, 65, 8, 140, 158, 6]);
    data[8..10].copy_from_slice(&fee_rate.to_le_bytes());
    invoke_fixed(
        &ORCA_WHIRLPOOL_PROGRAM_ID,
        accounts,
        [false, true, false],
        &[2],
        &data,
        pda_seeds,
    )
}

/// Orca `set_protocol_fee_rate` (3 accounts):
/// [whirlpools_config, whirlpool(w), fee_authority(s)] + protocol_fee_rate u16
pub fn orca_set_protocol_fee_rate(
    accounts: [&AccountView; 3],
    protocol_fee_rate: u16,
    pda_seeds: &[&[u8]],
) -> Result<()> {
    let mut data = [0u8; 10];
    data[0..8].copy_from_slice(&[95, 7, 4, 50, 154, 79, 156, 131]);
    data[8..10].copy_from_slice(&protocol_fee_rate.to_le_bytes());
    invoke_fixed(
        &ORCA_WHIRLPOOL_PROGRAM_ID,
        accounts,
        [false, true, false],
        &[2],
        &data,
        pda_seeds,
    )
}

/// Orca `collect_protocol_fees_v2` (12 accounts):
/// [whirlpools_config, whirlpool(w), collect_protocol_fees_authority(s), token_mint_a,
///  token_mint_b, token_vault_a(w), token_vault_b(w), token_destination_a(w),
///  token_destination_b(w), token_program_a, token_program_b, memo_program]
/// + Option<RemainingAccountsInfo>::None (0x00)
pub fn orca_collect_protocol_fees_v2(
    accounts: [&AccountView; 12],
    pda_seeds: &[&[u8]],
) -> Result<()> {
    let data: [u8; 9] = [103, 128, 222, 134, 114, 200, 22, 200, 0];
    invoke_fixed(
        &ORCA_WHIRLPOOL_PROGRAM_ID,
        accounts,
        [
            false, true, false, false, false, true, true, true, true, false, false, false,
        ],
        &[2],
        &data,
        pda_seeds,
    )
}

/// Raw Pump `create_v2` CPI with arbitrary variable-length account list (16 or 20 accounts).
pub fn pump_create_v2_raw(
    accounts: &[&AccountView],
    writable: &[bool],
    signer_indices: &[usize],
    data: &[u8],
) -> Result<()> {
    invoke_dynamic(&PUMP_PROGRAM_ID, accounts, writable, signer_indices, data, &[])
}
