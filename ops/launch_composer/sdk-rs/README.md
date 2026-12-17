# launch-composer-sdk

Rust SDK for Launch Composer (Solana mainnet `GW9GbUmt39QZ7spBxMWAESjGcbZmJZccvTQ93gCBpD68`).

Zero-dependency instruction-data encoders for all 21 instructions (discriminators 0-20), account size constants, embedded IDL JSON, PDA seed helpers and mainnet constants. Handles the six-bucket split, creator/dev LP shares with 5% dev 331n floor, Orca graph/LP cranks, locked creator/dev positions, direct fee claims, Pump create_v2 launches and commit-reveal / Switchboard v3 randomness.
