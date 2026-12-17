//! SBF e2e test on Agave LiteSVM 0.18 for Launch Composer: init_config, launch_route,
//! configure_split (creator-configurable by launch), init_graph_vault, commit/reveal
//! randomness, and Switchboard-v3-style fulfillment.

use litesvm::LiteSVM;
use sha2::{Digest, Sha256};
use solana_clock::Clock;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_message::{Message, VersionedMessage};
use solana_pubkey::Pubkey;
use solana_signer::Signer;
use solana_transaction::versioned::VersionedTransaction;
use std::path::PathBuf;

fn program_id() -> Pubkey { "GW9GbUmt39QZ7spBxMWAESjGcbZmJZccvTQ93gCBpD68".parse().unwrap() }
fn system_program_id() -> Pubkey { "11111111111111111111111111111111".parse().unwrap() }
fn so_path() -> PathBuf { PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("target/deploy/launch_composer.so") }
fn click() -> Clock {
    Clock { slot: 100, epoch_start_timestamp: 1_700_000_000, epoch: 1, leader_schedule_epoch: 2, unix_timestamp: 1_700_000_000 }
}
fn send(svm: &mut LiteSVM, payer: &Keypair, ixs: &[Instruction]) -> Result<(), String> {
    let msg = Message::new_with_blockhash(ixs, Some(&payer.pubkey()), &svm.latest_blockhash());
    let tx = VersionedTransaction::try_new(VersionedMessage::Legacy(msg), &[payer]).unwrap();
    svm.send_transaction(tx).map(|_| ()).map_err(|e| format!("{e:?}"))
}

#[test]
fn launch_composer_e2e_sbf() {
    let bytes = std::fs::read(so_path()).expect("build launch_composer.so first");
    let pid = program_id();
    let mut svm = LiteSVM::new();
    svm.add_program(pid, &bytes).expect("add program");
    let payer = Keypair::new();
    svm.airdrop(&payer.pubkey(), 10_000_000_000).unwrap();
    svm.set_sysvar(&click());

    let central: Pubkey = "CafNJDCEJ1cBZzAt6gboYezTmW6RLE4bJr6NrVWopump".parse().unwrap();
    let base = Keypair::new().pubkey();
    let (config_pda, _) = Pubkey::find_program_address(&[b"composer-config"], &pid);
    let (route_pda, _) = Pubkey::find_program_address(&[b"route", base.as_ref()], &pid);
    let (graph_pda, _) = Pubkey::find_program_address(&[b"graph-vault", central.as_ref()], &pid);

    // 0. init_config(300 bounty, 500 graph tip, 300 slippage)
    let mut data = vec![0u8];
    data.extend_from_slice(&300u16.to_le_bytes());
    data.extend_from_slice(&500u16.to_le_bytes());
    data.extend_from_slice(&300u16.to_le_bytes());
    let ix = Instruction::new_with_bytes(pid, &data, vec![
        AccountMeta::new(payer.pubkey(), true), AccountMeta::new(config_pda, false), AccountMeta::new_readonly(system_program_id(), false),
    ]);
    send(&mut svm, &payer, &[ix]).expect("init_config");

    // 1. launch_route with creator-configurable split (8000/1000/300/200/300/200 = 10000)
    let mut data = vec![1u8];
    data.push(0); // venue pump curve
    data.push(6); data.push(6); data.push(9); // decimals
    for b in [8000u16, 1000, 300, 200, 300, 200] { data.extend_from_slice(&b.to_le_bytes()); }
    data.extend_from_slice(payer.pubkey().as_ref()); // back_to
    let ix = Instruction::new_with_bytes(pid, &data, vec![
        AccountMeta::new(payer.pubkey(), true), AccountMeta::new(config_pda, false),
        AccountMeta::new_readonly(base, false), AccountMeta::new(route_pda, false),
        AccountMeta::new_readonly(system_program_id(), false),
    ]);
    send(&mut svm, &payer, &[ix]).expect("launch_route");

    // reject bad split sum
    let bad_base = Keypair::new().pubkey();
    let (bad_route, _) = Pubkey::find_program_address(&[b"route", bad_base.as_ref()], &pid);
    let mut bad = vec![1u8, 0, 6, 6, 9];
    for b in [8000u16, 1000, 300, 200, 300, 999] { bad.extend_from_slice(&b.to_le_bytes()); }
    bad.extend_from_slice(payer.pubkey().as_ref());
    let ix = Instruction::new_with_bytes(pid, &bad, vec![
        AccountMeta::new(payer.pubkey(), true), AccountMeta::new(config_pda, false),
        AccountMeta::new_readonly(bad_base, false), AccountMeta::new(bad_route, false),
        AccountMeta::new_readonly(system_program_id(), false),
    ]);
    let bad_res = send(&mut svm, &payer, &[ix]);
    assert!(bad_res.is_err(), "bad split must fail: {bad_res:?}");

    // 2. configure_split: creator changes split by launch
    let mut data = vec![2u8];
    for b in [7000u16, 1500, 500, 300, 400, 300] { data.extend_from_slice(&b.to_le_bytes()); }
    data.extend_from_slice(payer.pubkey().as_ref());
    let ix = Instruction::new_with_bytes(pid, &data, vec![
        AccountMeta::new_readonly(payer.pubkey(), true), AccountMeta::new_readonly(config_pda, false), AccountMeta::new(route_pda, false),
    ]);
    send(&mut svm, &payer, &[ix]).expect("configure_split");

    // 3. init_graph_vault for central token
    let ix = Instruction::new_with_bytes(pid, &[3u8], vec![
        AccountMeta::new(payer.pubkey(), true), AccountMeta::new_readonly(config_pda, false),
        AccountMeta::new_readonly(central, false), AccountMeta::new(graph_pda, false),
        AccountMeta::new_readonly(system_program_id(), false),
    ]);
    send(&mut svm, &payer, &[ix]).expect("init_graph_vault");

    // 4. commit-reveal randomness (request_id 7)
    let request_key = Keypair::new().pubkey();
    let (rand_pda, _) = Pubkey::find_program_address(&[b"randomness", request_key.as_ref()], &pid);
    let seed = [42u8; 32];
    let hash: [u8; 32] = Sha256::digest(seed).into();
    let mut data = vec![7u8];
    data.extend_from_slice(&7u64.to_le_bytes());
    data.extend_from_slice(&hash);
    data.push(0u8);
    data.extend_from_slice(&[0u8; 32]);
    let ix = Instruction::new_with_bytes(pid, &data, vec![
        AccountMeta::new(payer.pubkey(), true), AccountMeta::new_readonly(request_key, false),
        AccountMeta::new(rand_pda, false), AccountMeta::new_readonly(system_program_id(), false),
    ]);
    send(&mut svm, &payer, &[ix]).expect("commit_randomness");

    // same-slot reveal must fail
    let mut data = vec![8u8];
    data.extend_from_slice(&7u64.to_le_bytes());
    data.extend_from_slice(&seed);
    let ix = Instruction::new_with_bytes(pid, &data, vec![
        AccountMeta::new_readonly(payer.pubkey(), true), AccountMeta::new_readonly(request_key, false),
        AccountMeta::new(rand_pda, false),
    ]);
    assert!(send(&mut svm, &payer, &[ix.clone()]).is_err(), "same-slot reveal must fail");

    // advance slot, reveal succeeds with wrong seed failure first (fresh signer so tx sig is new)
    svm.set_sysvar(&Clock { slot: 101, ..click() });
    let relayer = Keypair::new();
    svm.airdrop(&relayer.pubkey(), 1_000_000_000).unwrap();
    let mut wrong = vec![8u8];
    wrong.extend_from_slice(&7u64.to_le_bytes());
    wrong.extend_from_slice(&[41u8; 32]);
    let wrong_ix = Instruction::new_with_bytes(pid, &wrong, vec![
        AccountMeta::new_readonly(relayer.pubkey(), true), AccountMeta::new_readonly(request_key, false),
        AccountMeta::new(rand_pda, false),
    ]);
    assert!(send(&mut svm, &relayer, &[wrong_ix]).is_err(), "wrong seed must fail");
    let reveal_ix = Instruction::new_with_bytes(pid, &data, vec![
        AccountMeta::new_readonly(relayer.pubkey(), true), AccountMeta::new_readonly(request_key, false),
        AccountMeta::new(rand_pda, false),
    ]);
    send(&mut svm, &relayer, &[reveal_ix]).expect("reveal_randomness");

    // 5. Switchboard-v3-style VRF commit + fulfill by configured vrf_authority
    let request_key2 = Keypair::new().pubkey();
    let (rand2_pda, _) = Pubkey::find_program_address(&[b"randomness", request_key2.as_ref()], &pid);
    let sb_rand = Keypair::new().pubkey();
    let mut data = vec![7u8];
    data.extend_from_slice(&9u64.to_le_bytes());
    data.extend_from_slice(&[0u8; 32]);
    data.push(1u8);
    data.extend_from_slice(sb_rand.as_ref());
    let ix = Instruction::new_with_bytes(pid, &data, vec![
        AccountMeta::new(payer.pubkey(), true), AccountMeta::new_readonly(request_key2, false),
        AccountMeta::new(rand2_pda, false), AccountMeta::new_readonly(system_program_id(), false),
    ]);
    send(&mut svm, &payer, &[ix]).expect("commit vrf");
    svm.set_sysvar(&Clock { slot: 102, ..click() });
    set_switchboard_randomness(&mut svm, sb_rand, payer.pubkey(), 101, 102, [77u8; 32]);
    // unbound Switchboard account (valid fields, wrong pubkey) must fail
    let sb_unbound = Keypair::new().pubkey();
    set_switchboard_randomness(&mut svm, sb_unbound, payer.pubkey(), 101, 102, [88u8; 32]);
    let fulfill_data = { let mut d = vec![9u8]; d.extend_from_slice(&9u64.to_le_bytes()); d };
    let unbound_relayer = Keypair::new();
    svm.airdrop(&unbound_relayer.pubkey(), 1_000_000_000).unwrap();
    let unbound_ix = Instruction::new_with_bytes(pid, &fulfill_data, vec![
        AccountMeta::new_readonly(unbound_relayer.pubkey(), true), AccountMeta::new_readonly(config_pda, false),
        AccountMeta::new_readonly(request_key2, false), AccountMeta::new(rand2_pda, false),
        AccountMeta::new_readonly(sb_unbound, false),
    ]);
    assert!(send(&mut svm, &unbound_relayer, &[unbound_ix]).is_err(), "unbound Switchboard account must fail");
    // stale reveal slot must fail
    svm.set_sysvar(&Clock { slot: 103, ..click() });
    let stale_relayer = Keypair::new();
    svm.airdrop(&stale_relayer.pubkey(), 1_000_000_000).unwrap();
    let stale_ix = Instruction::new_with_bytes(pid, &fulfill_data, vec![
        AccountMeta::new_readonly(stale_relayer.pubkey(), true), AccountMeta::new_readonly(config_pda, false),
        AccountMeta::new_readonly(request_key2, false), AccountMeta::new(rand2_pda, false),
        AccountMeta::new_readonly(sb_rand, false),
    ]);
    assert!(send(&mut svm, &stale_relayer, &[stale_ix]).is_err(), "stale Switchboard reveal must fail");
    svm.set_sysvar(&Clock { slot: 102, ..click() });
    let relayer_sb = Keypair::new();
    svm.airdrop(&relayer_sb.pubkey(), 1_000_000_000).unwrap();
    let ix = Instruction::new_with_bytes(pid, &fulfill_data, vec![
        AccountMeta::new_readonly(relayer_sb.pubkey(), true), AccountMeta::new_readonly(config_pda, false),
        AccountMeta::new_readonly(request_key2, false), AccountMeta::new(rand2_pda, false),
        AccountMeta::new_readonly(sb_rand, false),
    ]);
    send(&mut svm, &relayer_sb, &[ix]).expect("fulfill_vrf");

    for pda in [config_pda, route_pda, graph_pda, rand_pda, rand2_pda] {
        let acc = svm.get_account(&pda).expect("pda exists");
        assert_eq!(acc.owner, pid);
    }
}

// =============================================================================
// Extended venue/graph/arb e2e with mock Orca + Pump programs & real SPL Token
// =============================================================================

use solana_account::Account;

fn spl_token() -> Pubkey { "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA".parse().unwrap() }
fn orca_program_id() -> Pubkey { "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc".parse().unwrap() }
fn pump_program_id() -> Pubkey { "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P".parse().unwrap() }
fn memo_id() -> Pubkey { "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr".parse().unwrap() }
fn rent_sysvar() -> Pubkey { "SysvarRent111111111111111111111111111111111".parse().unwrap() }
fn central_mint() -> Pubkey { "CafNJDCEJ1cBZzAt6gboYezTmW6RLE4bJr6NrVWopump".parse().unwrap() }
fn kingmaker_config() -> Pubkey { "7f194XfjynGkn3ayWmfzBqBssBFyUep31We6GtXfFVC".parse().unwrap() }
fn switchboard_id() -> Pubkey { "SBondMDrcV3K4kxZR1HNVT7osZxAHVHgYXL5Ze1oMUv".parse().unwrap() }
fn set_switchboard_randomness(svm: &mut LiteSVM, key: Pubkey, authority: Pubkey, seed_slot: u64, reveal_slot: u64, value: [u8; 32]) {
    let mut d = vec![0u8; 408];
    d[0..8].copy_from_slice(&[10, 66, 229, 135, 220, 239, 217, 114]);
    d[8..40].copy_from_slice(authority.as_ref());
    d[104..112].copy_from_slice(&seed_slot.to_le_bytes());
    d[144..152].copy_from_slice(&reveal_slot.to_le_bytes());
    d[152..184].copy_from_slice(&value);
    svm.set_account(key, Account { lamports: 10_000_000, data: d, owner: switchboard_id(), executable: false, rent_epoch: 0 }).unwrap();
}

fn mock_so_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/mock_venue/target/deploy/mock_venue.so")
}
fn send_signed(svm: &mut LiteSVM, payer: &Keypair, extra: &[&Keypair], ixs: &[Instruction]) -> Result<(), String> {
    let msg = Message::new_with_blockhash(ixs, Some(&payer.pubkey()), &svm.latest_blockhash());
    let mut all: Vec<&Keypair> = vec![payer];
    for s in extra { if !all.iter().any(|x| x.pubkey() == s.pubkey()) { all.push(s); } }
    let tx = VersionedTransaction::try_new(VersionedMessage::Legacy(msg), &all).unwrap();
    svm.send_transaction(tx).map(|_| ()).map_err(|e| format!("{e:?}"))
}
fn mint_data(decimals: u8) -> Vec<u8> {
    let mut d = vec![0u8; 82];
    d[36..44].copy_from_slice(&1_000_000_000_000u64.to_le_bytes());
    d[44] = decimals;
    d[45] = 1;
    d
}
fn token_data(mint: Pubkey, owner: Pubkey, amount: u64) -> Vec<u8> {
    let mut d = vec![0u8; 165];
    d[0..32].copy_from_slice(mint.as_ref());
    d[32..64].copy_from_slice(owner.as_ref());
    d[64..72].copy_from_slice(&amount.to_le_bytes());
    d[108] = 1;
    d
}
fn set_mint(svm: &mut LiteSVM, key: Pubkey, decimals: u8) {
    svm.set_account(key, Account { lamports: 10_000_000, data: mint_data(decimals), owner: spl_token(), executable: false, rent_epoch: 0 }).unwrap();
}
fn set_token(svm: &mut LiteSVM, key: Pubkey, mint: Pubkey, owner: Pubkey, amount: u64) {
    svm.set_account(key, Account { lamports: 10_000_000, data: token_data(mint, owner, amount), owner: spl_token(), executable: false, rent_epoch: 0 }).unwrap();
}
fn token_amount(svm: &LiteSVM, key: &Pubkey) -> u64 {
    let acc = svm.get_account(key).expect("token account");
    u64::from_le_bytes(acc.data[64..72].try_into().unwrap())
}
fn dummy(svm: &mut LiteSVM) -> Pubkey {
    let k = Keypair::new();
    svm.airdrop(&k.pubkey(), 10_000_000).unwrap();
    k.pubkey()
}

#[test]
fn launch_composer_venues_graph_arb_e2e_sbf() {
    let bytes = std::fs::read(so_path()).expect("build launch_composer.so first");
    let mock = std::fs::read(mock_so_path()).expect("build mock_venue.so first");
    let pid = program_id();
    let orca_id = orca_program_id();
    let pump_id = pump_program_id();
    let spl = spl_token();
    let mut svm = LiteSVM::new();
    svm.add_program(pid, &bytes).expect("add composer");
    svm.add_program(orca_id, &mock).expect("add mock orca");
    svm.add_program(pump_id, &mock).expect("add mock pump");
    let payer = Keypair::new();
    svm.airdrop(&payer.pubkey(), 50_000_000_000).unwrap();
    svm.set_sysvar(&click());

    let central = central_mint();
    let base = dummy(&mut svm);
    set_mint(&mut svm, central, 6);
    set_mint(&mut svm, base, 6);
    let (config_pda, _) = Pubkey::find_program_address(&[b"composer-config"], &pid);
    let (route_pda, _) = Pubkey::find_program_address(&[b"route", base.as_ref()], &pid);
    let (graph_pda, _) = Pubkey::find_program_address(&[b"graph-vault", central.as_ref()], &pid);
    let (gv_auth, _) = Pubkey::find_program_address(&[b"graph-vault", central.as_ref()], &pid);
    let (creator_auth, _) = Pubkey::find_program_address(&[b"creator", base.as_ref()], &pid);

    // init_config
    let mut data = vec![0u8];
    data.extend_from_slice(&500u16.to_le_bytes());
    data.extend_from_slice(&500u16.to_le_bytes());
    data.extend_from_slice(&300u16.to_le_bytes());
    let ix = Instruction::new_with_bytes(pid, &data, vec![
        AccountMeta::new(payer.pubkey(), true), AccountMeta::new(config_pda, false), AccountMeta::new_readonly(system_program_id(), false),
    ]);
    send(&mut svm, &payer, &[ix]).expect("init_config");

    // launch_route: split buyback=0, back=4000, graph_extend=3000, lp_add=2000, bounty=500, treasury=500
    let mut data = vec![1u8, 0, 6, 6, 9];
    for b in [0u16, 4000, 3000, 2000, 500, 500] { data.extend_from_slice(&b.to_le_bytes()); }
    data.extend_from_slice(payer.pubkey().as_ref());
    let ix = Instruction::new_with_bytes(pid, &data, vec![
        AccountMeta::new(payer.pubkey(), true), AccountMeta::new(config_pda, false),
        AccountMeta::new_readonly(base, false), AccountMeta::new(route_pda, false),
        AccountMeta::new_readonly(system_program_id(), false),
    ]);
    send(&mut svm, &payer, &[ix]).expect("launch_route");

    // init_graph_vault for central token
    let ix = Instruction::new_with_bytes(pid, &[3u8], vec![
        AccountMeta::new(payer.pubkey(), true), AccountMeta::new_readonly(config_pda, false),
        AccountMeta::new_readonly(central, false), AccountMeta::new(graph_pda, false),
        AccountMeta::new_readonly(system_program_id(), false),
    ]);
    send(&mut svm, &payer, &[ix]).expect("init_graph_vault");

    // randomness req 1: commit-reveal (unused, for graph extend)
    let rk1 = dummy(&mut svm);
    let (rand1, _) = Pubkey::find_program_address(&[b"randomness", rk1.as_ref()], &pid);
    let seed = [7u8; 32];
    let hash: [u8; 32] = Sha256::digest(seed).into();
    let mut data = vec![7u8];
    data.extend_from_slice(&1u64.to_le_bytes());
    data.extend_from_slice(&hash);
    data.push(0u8);
    data.extend_from_slice(&[0u8; 32]);
    let ix = Instruction::new_with_bytes(pid, &data, vec![
        AccountMeta::new(payer.pubkey(), true), AccountMeta::new_readonly(rk1, false),
        AccountMeta::new(rand1, false), AccountMeta::new_readonly(system_program_id(), false),
    ]);
    send(&mut svm, &payer, &[ix]).expect("commit rand1");
    svm.set_sysvar(&Clock { slot: 101, ..click() });
    let relayer = Keypair::new();
    svm.airdrop(&relayer.pubkey(), 1_000_000_000).unwrap();
    let mut data = vec![8u8];
    data.extend_from_slice(&1u64.to_le_bytes());
    data.extend_from_slice(&seed);
    let ix = Instruction::new_with_bytes(pid, &data, vec![
        AccountMeta::new_readonly(relayer.pubkey(), true), AccountMeta::new_readonly(rk1, false), AccountMeta::new(rand1, false),
    ]);
    send(&mut svm, &relayer, &[ix]).expect("reveal rand1");

    // randomness req 2: switchboard-v3 mode fulfilled (unused, for lp add)
    let rk2 = dummy(&mut svm);
    let (rand2, _) = Pubkey::find_program_address(&[b"randomness", rk2.as_ref()], &pid);
    let sb_rand2 = Keypair::new().pubkey();
    let mut data = vec![7u8];
    data.extend_from_slice(&2u64.to_le_bytes());
    data.extend_from_slice(&[0u8; 32]);
    data.push(1u8);
    data.extend_from_slice(sb_rand2.as_ref());
    let ix = Instruction::new_with_bytes(pid, &data, vec![
        AccountMeta::new(payer.pubkey(), true), AccountMeta::new_readonly(rk2, false),
        AccountMeta::new(rand2, false), AccountMeta::new_readonly(system_program_id(), false),
    ]);
    send(&mut svm, &payer, &[ix]).expect("commit rand2");
    svm.set_sysvar(&Clock { slot: 102, ..click() });
    set_switchboard_randomness(&mut svm, sb_rand2, payer.pubkey(), 101, 102, [33u8; 32]);
    let mut data = vec![9u8];
    data.extend_from_slice(&2u64.to_le_bytes());
    let ix = Instruction::new_with_bytes(pid, &data, vec![
        AccountMeta::new_readonly(payer.pubkey(), true), AccountMeta::new_readonly(config_pda, false),
        AccountMeta::new_readonly(rk2, false), AccountMeta::new(rand2, false),
        AccountMeta::new_readonly(sb_rand2, false),
    ]);
    send(&mut svm, &payer, &[ix]).expect("fulfill rand2");

    // ---- crank_fees (buyback=0 -> pure split distribution) ----
    let cranker = Keypair::new();
    svm.airdrop(&cranker.pubkey(), 2_000_000_000).unwrap();
    let fee_vault = dummy(&mut svm);
    let back_ata = dummy(&mut svm);
    let cranker_ata = dummy(&mut svm);
    let graph_ata = dummy(&mut svm);
    let treasury_ata = dummy(&mut svm);
    let base_buyback = dummy(&mut svm);
    set_token(&mut svm, fee_vault, central, route_pda, 1_000_000);
    set_token(&mut svm, back_ata, central, payer.pubkey(), 0);
    set_token(&mut svm, cranker_ata, central, cranker.pubkey(), 0);
    set_token(&mut svm, graph_ata, central, graph_pda, 2_000_000);
    set_token(&mut svm, treasury_ata, central, payer.pubkey(), 0);
    set_token(&mut svm, base_buyback, base, route_pda, 0);
    let mut data = vec![6u8];
    data.extend_from_slice(&0u64.to_le_bytes());
    let ix = Instruction::new_with_bytes(pid, &data, vec![
        AccountMeta::new(cranker.pubkey(), true), AccountMeta::new(config_pda, false), AccountMeta::new(route_pda, false),
        AccountMeta::new(graph_pda, false), AccountMeta::new_readonly(central, false), AccountMeta::new_readonly(spl, false),
        AccountMeta::new(fee_vault, false), AccountMeta::new(back_ata, false), AccountMeta::new(cranker_ata, false),
        AccountMeta::new(graph_ata, false), AccountMeta::new(treasury_ata, false), AccountMeta::new(base, false),
        AccountMeta::new_readonly(spl, false), AccountMeta::new(base_buyback, false),
        AccountMeta::new_readonly(orca_program_id(), false),
    ]);
    send(&mut svm, &cranker, &[ix]).expect("crank_fees");
    assert_eq!(token_amount(&svm, &fee_vault), 0);
    assert_eq!(token_amount(&svm, &back_ata), 400_000);
    assert_eq!(token_amount(&svm, &cranker_ata), 50_000);
    assert_eq!(token_amount(&svm, &graph_ata), 2_500_000);
    assert_eq!(token_amount(&svm, &treasury_ata), 50_000);
    // dust-free sum preserved
    assert_eq!(token_amount(&svm, &back_ata) + token_amount(&svm, &cranker_ata) + token_amount(&svm, &treasury_ata) + 500_000, 1_000_000);

    // ---- collect_fees kind=0 (mock Pump collect_creator_fee_v2) ----
    let d1 = dummy(&mut svm); let d2 = dummy(&mut svm); let d3 = dummy(&mut svm);
    let mut accounts = vec![
        AccountMeta::new_readonly(cranker.pubkey(), true), AccountMeta::new_readonly(config_pda, false),
        AccountMeta::new(route_pda, false), AccountMeta::new_readonly(creator_auth, false),
        AccountMeta::new_readonly(central, false), AccountMeta::new(fee_vault, false),
        AccountMeta::new_readonly(spl, false), AccountMeta::new_readonly(orca_id, false),
        // remaining 10 (creator is writable in Pump collect_creator_fee_v2 per IDL)
        AccountMeta::new(creator_auth, false), AccountMeta::new(fee_vault, false),
        AccountMeta::new(d1, false), AccountMeta::new(d2, false),
        AccountMeta::new_readonly(central, false), AccountMeta::new_readonly(spl, false),
        AccountMeta::new_readonly(dummy(&mut svm), false), AccountMeta::new_readonly(system_program_id(), false),
        AccountMeta::new_readonly(d3, false), AccountMeta::new_readonly(pump_id, false),
    ];
    let ix = Instruction::new_with_bytes(pid, &[5u8, 0u8], std::mem::take(&mut accounts));
    send(&mut svm, &cranker, &[ix]).expect("collect_fees kind0");

    // ---- bless_orca_pool primary (mock Orca initialize_pool_v2) ----
    let orca_cfg = kingmaker_config();
    svm.airdrop(&orca_cfg, 10_000_000).unwrap();
    let pool = dummy(&mut svm);
    let vault_a = Keypair::new(); let vault_b = Keypair::new();
    svm.airdrop(&vault_a.pubkey(), 10_000_000).unwrap();
    svm.airdrop(&vault_b.pubkey(), 10_000_000).unwrap();
    let badge_a = dummy(&mut svm); let badge_b = dummy(&mut svm); let fee_tier = dummy(&mut svm);
    let mut data = vec![4u8, 0u8];
    data.extend_from_slice(&256u16.to_le_bytes());
    data.extend_from_slice(&(1u128 << 64).to_le_bytes());
    let mut metas = vec![
        AccountMeta::new(cranker.pubkey(), true), AccountMeta::new_readonly(config_pda, false),
        AccountMeta::new(route_pda, false), AccountMeta::new_readonly(base, false),
        AccountMeta::new_readonly(central, false), AccountMeta::new_readonly(orca_id, false),
        AccountMeta::new_readonly(orca_cfg, false), AccountMeta::new(pool, false),
        // remaining 14 for Orca initialize_pool_v2
        AccountMeta::new_readonly(orca_cfg, false), AccountMeta::new_readonly(base, false),
        AccountMeta::new_readonly(central, false), AccountMeta::new_readonly(badge_a, false),
        AccountMeta::new_readonly(badge_b, false), AccountMeta::new(cranker.pubkey(), true),
        AccountMeta::new(pool, false), AccountMeta::new(vault_a.pubkey(), true),
        AccountMeta::new(vault_b.pubkey(), true), AccountMeta::new_readonly(fee_tier, false),
        AccountMeta::new_readonly(spl, false), AccountMeta::new_readonly(spl, false),
        AccountMeta::new_readonly(system_program_id(), false), AccountMeta::new_readonly(rent_sysvar(), false),
    ];
    let ix = Instruction::new_with_bytes(pid, &data, std::mem::take(&mut metas));
    send_signed(&mut svm, &cranker, &[&vault_a, &vault_b], &[ix]).expect("bless_orca_pool");
    // duplicate primary bless must fail
    let pool_dup = dummy(&mut svm);
    let mut metas2 = vec![
        AccountMeta::new(cranker.pubkey(), true), AccountMeta::new_readonly(config_pda, false),
        AccountMeta::new(route_pda, false), AccountMeta::new_readonly(base, false),
        AccountMeta::new_readonly(central, false), AccountMeta::new_readonly(orca_id, false),
        AccountMeta::new_readonly(orca_cfg, false), AccountMeta::new(pool_dup, false),
        AccountMeta::new_readonly(orca_cfg, false), AccountMeta::new_readonly(base, false),
        AccountMeta::new_readonly(central, false), AccountMeta::new_readonly(badge_a, false),
        AccountMeta::new_readonly(badge_b, false), AccountMeta::new(cranker.pubkey(), true),
        AccountMeta::new(pool_dup, false), AccountMeta::new(vault_a.pubkey(), true),
        AccountMeta::new(vault_b.pubkey(), true), AccountMeta::new_readonly(fee_tier, false),
        AccountMeta::new_readonly(spl, false), AccountMeta::new_readonly(spl, false),
        AccountMeta::new_readonly(system_program_id(), false), AccountMeta::new_readonly(rent_sysvar(), false),
    ];
    let ix = Instruction::new_with_bytes(pid, &data, std::mem::take(&mut metas2));
    assert!(send_signed(&mut svm, &cranker, &[&vault_a, &vault_b], &[ix]).is_err(), "duplicate bless must fail");

    // ---- crank_graph_extend (uses req1 revealed seed; mock Orca init; real quote seed transfer) ----
    let base2 = dummy(&mut svm);
    set_mint(&mut svm, base2, 6);
    let (edge, _) = Pubkey::find_program_address(&[b"edge", base2.as_ref(), central.as_ref()], &pid);
    let pool2 = dummy(&mut svm);
    let vault_c = Keypair::new(); let vault_d = Keypair::new();
    svm.airdrop(&vault_c.pubkey(), 10_000_000).unwrap();
    svm.airdrop(&vault_d.pubkey(), 10_000_000).unwrap();
    set_token(&mut svm, vault_c.pubkey(), central, pool2, 0);
    let cranker_before = token_amount(&svm, &cranker_ata);
    let gv_before = token_amount(&svm, &graph_ata);
    let mut data = vec![10u8];
    data.extend_from_slice(&1u64.to_le_bytes());
    data.extend_from_slice(&(1u128 << 64).to_le_bytes());
    data.extend_from_slice(&500u16.to_le_bytes());
    data.extend_from_slice(&1000u16.to_le_bytes());
    let mut metas = vec![
        AccountMeta::new(cranker.pubkey(), true), AccountMeta::new(config_pda, false), AccountMeta::new(graph_pda, false),
        AccountMeta::new_readonly(rk1, false), AccountMeta::new(rand1, false),
        AccountMeta::new_readonly(central, false), AccountMeta::new_readonly(spl, false),
        AccountMeta::new(graph_ata, false), AccountMeta::new(cranker_ata, false),
        AccountMeta::new_readonly(base2, false), AccountMeta::new(pool2, false),
        AccountMeta::new_readonly(orca_id, false), AccountMeta::new_readonly(orca_cfg, false),
        AccountMeta::new(edge, false), AccountMeta::new_readonly(system_program_id(), false),
        // remaining 14 Orca initialize_pool_v2: mintA=central (quote), mintB=base2
        AccountMeta::new_readonly(orca_cfg, false), AccountMeta::new_readonly(central, false),
        AccountMeta::new_readonly(base2, false), AccountMeta::new_readonly(badge_a, false),
        AccountMeta::new_readonly(badge_b, false), AccountMeta::new(cranker.pubkey(), true),
        AccountMeta::new(pool2, false), AccountMeta::new(vault_c.pubkey(), true),
        AccountMeta::new(vault_d.pubkey(), true), AccountMeta::new_readonly(fee_tier, false),
        AccountMeta::new_readonly(spl, false), AccountMeta::new_readonly(spl, false),
        AccountMeta::new_readonly(system_program_id(), false), AccountMeta::new_readonly(rent_sysvar(), false),
    ];
    let ix = Instruction::new_with_bytes(pid, &data, std::mem::take(&mut metas));
    send_signed(&mut svm, &cranker, &[&vault_c, &vault_d], &[ix]).expect("crank_graph_extend");
    let seeded = token_amount(&svm, &vault_c.pubkey());
    let tip = token_amount(&svm, &cranker_ata) - cranker_before;
    assert!(seeded > 0, "pool quote vault must be seeded");
    assert!(tip > 0, "cranker must be tipped");
    assert_eq!(gv_before - token_amount(&svm, &graph_ata), seeded + tip);
    assert_eq!(svm.get_account(&edge).unwrap().owner, pid);

    // ---- crank_lp_add (uses req2 fulfilled VRF; mock Orca increase_liquidity_v2) ----
    let quote_acct_a = dummy(&mut svm);
    let base_acct_b = dummy(&mut svm);
    set_token(&mut svm, quote_acct_a, central, pool2, 0);
    set_token(&mut svm, base_acct_b, base2, pool2, 0);
    let pos = dummy(&mut svm); let pos_nft = dummy(&mut svm);
    let tick_lo = dummy(&mut svm); let tick_hi = dummy(&mut svm);
    let cranker_before2 = token_amount(&svm, &cranker_ata);
    let gv_before2 = token_amount(&svm, &graph_ata);
    let mut data = vec![11u8];
    data.extend_from_slice(&2u64.to_le_bytes());
    data.extend_from_slice(&1_000_000u128.to_le_bytes());
    data.extend_from_slice(&100_000u64.to_le_bytes());
    data.extend_from_slice(&100_000u64.to_le_bytes());
    data.extend_from_slice(&1_000_000u64.to_le_bytes());
    let mut metas = vec![
        AccountMeta::new(cranker.pubkey(), true), AccountMeta::new(config_pda, false),
        AccountMeta::new_readonly(orca_id, false),
        AccountMeta::new_readonly(rk2, false), AccountMeta::new(rand2, false),
        AccountMeta::new(graph_pda, false), AccountMeta::new_readonly(central, false),
        AccountMeta::new_readonly(spl, false), AccountMeta::new(graph_ata, false),
        AccountMeta::new(cranker_ata, false), AccountMeta::new(edge, false),
        // remaining 15 Orca increase_liquidity_v2
        AccountMeta::new(pool2, false), AccountMeta::new_readonly(spl, false), AccountMeta::new_readonly(spl, false),
        AccountMeta::new_readonly(memo_id(), false), AccountMeta::new_readonly(gv_auth, false),
        AccountMeta::new(pos, false), AccountMeta::new_readonly(pos_nft, false),
        AccountMeta::new_readonly(central, false), AccountMeta::new_readonly(base2, false),
        AccountMeta::new(quote_acct_a, false), AccountMeta::new(base_acct_b, false),
        AccountMeta::new(vault_c.pubkey(), false), AccountMeta::new(vault_d.pubkey(), false),
        AccountMeta::new(tick_lo, false), AccountMeta::new(tick_hi, false),
    ];
    let ix = Instruction::new_with_bytes(pid, &data, std::mem::take(&mut metas));
    send(&mut svm, &cranker, &[ix]).expect("crank_lp_add");
    assert_eq!(token_amount(&svm, &quote_acct_a), 100_000);
    let tip2 = token_amount(&svm, &cranker_ata) - cranker_before2;
    assert_eq!(tip2, 5_000);
    assert_eq!(gv_before2 - token_amount(&svm, &graph_ata), 105_000);

    // ---- crank_arb no-profit path reaches both mock Orca swap CPIs and rejects with slippage error ----
    let w1 = dummy(&mut svm); let w2 = dummy(&mut svm); let w3 = dummy(&mut svm); let w4 = dummy(&mut svm);
    let t0 = dummy(&mut svm); let t1 = dummy(&mut svm); let t2 = dummy(&mut svm); let oracle = dummy(&mut svm);
    let mid_ata = dummy(&mut svm);
    set_token(&mut svm, mid_ata, base2, cranker.pubkey(), 0);
    let mut metas = vec![
        AccountMeta::new(cranker.pubkey(), true), AccountMeta::new_readonly(config_pda, false),
        AccountMeta::new_readonly(orca_id, false),
        AccountMeta::new(route_pda, false), AccountMeta::new_readonly(central, false),
        AccountMeta::new_readonly(spl, false), AccountMeta::new(cranker_ata, false), AccountMeta::new(mid_ata, false),
        AccountMeta::new(graph_pda, false), AccountMeta::new(graph_ata, false),
    ];
    // leg1: quote(cranker_ata) -> base(mid_ata); leg2: base(mid_ata) -> quote(cranker_ata)
    for leg in 0..2 {
        let (in_ata, out_ata) = if leg == 0 { (cranker_ata, mid_ata) } else { (mid_ata, cranker_ata) };
        let (mint_in, mint_out) = if leg == 0 { (central, base2) } else { (base2, central) };
        metas.extend([
            AccountMeta::new_readonly(spl, false), AccountMeta::new_readonly(spl, false), AccountMeta::new_readonly(memo_id(), false),
            AccountMeta::new_readonly(cranker.pubkey(), true), AccountMeta::new(pool2, false),
            AccountMeta::new_readonly(mint_in, false), AccountMeta::new_readonly(mint_out, false),
            AccountMeta::new(in_ata, false), AccountMeta::new(w2, false), AccountMeta::new(out_ata, false), AccountMeta::new(w4, false),
            AccountMeta::new(t0, false), AccountMeta::new(t1, false), AccountMeta::new(t2, false), AccountMeta::new(oracle, false),
        ]);
    }
    let mut data = vec![12u8];
    data.extend_from_slice(&1000u64.to_le_bytes());
    data.extend_from_slice(&1u64.to_le_bytes());
    data.push(1u8); data.push(1u8);
    let ix = Instruction::new_with_bytes(pid, &data, std::mem::take(&mut metas));
    let arb_res = send(&mut svm, &cranker, &[ix]);
    assert!(arb_res.is_err(), "no-profit arb must fail: {arb_res:?}");
    let msg = format!("{arb_res:?}");
    assert!(msg.contains("SlippageExceeded") || msg.contains("Custom(6"), "unexpected arb error: {msg}");
    let _ = (w1, w3);
}
