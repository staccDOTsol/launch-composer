# @staccdot/launch-composer-sdk

Anchor v2 Launch Composer SDK and CLI for Solana mainnet program `GW9GbUmt39QZ7spBxMWAESjGcbZmJZccvTQ93gCBpD68`.

Includes all 21 instructions (discriminators 0-20), PDA helpers, account decoders, embedded IDL, and CLI:

    npx @staccdot/launch-composer-sdk idl
    npx @staccdot/launch-composer-sdk addresses
    npx @staccdot/launch-composer-sdk decode Route <base64>
    npx @staccdot/launch-composer-sdk pda composer-config

Highlights: six-bucket per-launch fee split, creator/dev LP shares with hard 5% dev 331n floor, Orca graph extension and LP adds, locked creator/dev Orca positions via lock_position, direct fee claims, Pump create_v2 custom-quote launches, commit-reveal and Switchboard v3 randomness validation.

Mainnet constants: CENTRAL `CafNJDCEJ1cBZzAt6gboYezTmW6RLE4bJr6NrVWopump`, toroSOL `Gmd2K22WVRjhMH7eFfAWNa2y782zKSgHcgd8Gd457Mzt`, Kingmaker `7f194XfjynGkn3ayWmfzBqBssBFyUep31We6GtXfFVC`, Cold `2JFwRaPCGHEaMKBqHWzAx4bZS8ZRQ9GohUzG3fKYB52Z`, Dev 331n `331nEBz4i3XjyaUHVyHnpw9xBoW7D6P1qMPnUPd76Mth`.
