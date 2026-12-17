//! No-op mock venue program for Launch Composer e2e tests.
//! Loaded at Orca Whirlpool / Pump / PumpSwap program IDs to exercise
//! Launch Composer's account validation and raw CPI plumbing without
//! needing live venue state.

#[no_mangle]
pub unsafe extern "C" fn entrypoint(_input: *mut u8) -> u64 {
    0
}
