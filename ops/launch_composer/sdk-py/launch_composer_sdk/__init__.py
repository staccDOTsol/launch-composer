"""Launch Composer Python SDK (pure Python, zero third-party dependencies)."""
import json, os, struct, base64

PROGRAM_ID = "GW9GbUmt39QZ7spBxMWAESjGcbZmJZccvTQ93gCBpD68"
CENTRAL_TOKEN_MINT = "CafNJDCEJ1cBZzAt6gboYezTmW6RLE4bJr6NrVWopump"
TOROSOL_MINT = "Gmd2K22WVRjhMH7eFfAWNa2y782zKSgHcgd8Gd457Mzt"
ORCA_KINGMAKER_CONFIG = "7f194XfjynGkn3ayWmfzBqBssBFyUep31We6GtXfFVC"
ORCA_COLD_CONFIG = "2JFwRaPCGHEaMKBqHWzAx4bZS8ZRQ9GohUzG3fKYB52Z"
DEV_WALLET = "331nEBz4i3XjyaUHVyHnpw9xBoW7D6P1qMPnUPd76Mth"
MIN_DEV_LP_SHARE_BPS = 500
MAX_COMBINED_LP_SHARE_BPS = 5000
WSOL_MINT = "So11111111111111111111111111111111111111112"

import hashlib
USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
# Quote policy: CENTRAL first for every launch exploding into Orca pools, toroSOL second,
# then VRF/Nash-randomized from the eligible universe. Pump: "if it can quote, do quote" is a
# player/daemon strategy only — the program and users accept any quote mint unrestricted.
ORCA_QUOTE_PRIORITY = [CENTRAL_TOKEN_MINT, TOROSOL_MINT]
VRF_QUOTE_UNIVERSE = [
    ("CENTRAL", CENTRAL_TOKEN_MINT),
    ("TOROSOL", TOROSOL_MINT),
    ("WSOL", WSOL_MINT),
    ("USDC", USDC_MINT),
]
QUOTE_POLICY = {
    "orca": [
        {"order": 1, "key": "CENTRAL", "mint": CENTRAL_TOKEN_MINT, "rule": "first quote for every launch exploding into Orca pools"},
        {"order": 2, "key": "TOROSOL", "mint": TOROSOL_MINT, "rule": "second quote"},
        {"order": 3, "key": "VRF_NASH_RANDOM", "rule": "sha256(seed || index) selects an eligible quote"},
    ],
    "pump": {"rule": "if it can quote, do quote", "scope": "player/daemon launch strategy only — program and users unrestricted"},
    "unrestricted": True,
}

def select_orca_quote(index=0, seed=b"nash-vrf"):
    if index == 0: return {"key": "CENTRAL", "mint": CENTRAL_TOKEN_MINT, "source": "policy:first-orca-quote"}
    if index == 1: return {"key": "TOROSOL", "mint": TOROSOL_MINT, "source": "policy:second-orca-quote"}
    d = hashlib.sha256(bytes(seed) + bytes([index & 0xFF])).digest()
    key, mint = VRF_QUOTE_UNIVERSE[d[0] % len(VRF_QUOTE_UNIVERSE)]
    return {"key": key, "mint": mint, "source": "policy:vrf-nash-random:idx=%d:digest=%s" % (index, d[:4].hex())}

def select_quote(requested=None, index=0, seed=b"nash-vrf"):
    if requested and requested != "random": return {"key": "REQUESTED", "mint": requested, "source": "explicit"}
    return select_orca_quote(index, seed)

def pump_quote_plan(requested=None, seed=b"nash-vrf"):
    base = [{"key": "REQUESTED", "mint": requested, "source": "explicit"}] if requested and requested != "random" else []
    cands = base + [select_orca_quote(i, seed) for i in (0, 1, 2)] + [{"key": k, "mint": m, "source": "fallback"} for k, m in VRF_QUOTE_UNIVERSE]
    seen, out = set(), []
    for c in cands:
        if c["mint"] not in seen: seen.add(c["mint"]); out.append(c)
    return {"rule": QUOTE_POLICY["pump"]["rule"], "scope": QUOTE_POLICY["pump"]["scope"], "candidates": out}

with open(os.path.join(os.path.dirname(__file__), "launch_composer.json"), "r", encoding="utf-8") as _f:
    IDL = json.load(_f)

DISC = {i["name"]: i["discriminator"][0] for i in IDL["instructions"]}

_ALPH = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
def b58encode(b: bytes) -> str:
    n = int.from_bytes(b, "big"); s = ""
    while n: n, r = divmod(n, 58); s = _ALPH[r] + s
    z = len(b) - len(b.lstrip(b"\0"))
    return "1" * z + s
def b58decode(s: str) -> bytes:
    n = 0
    for c in s: n = n * 58 + _ALPH.index(c)
    b = n.to_bytes((n.bit_length() + 7) // 8, "big") if n else b""
    z = len(s) - len(s.lstrip("1"))
    return b"\0" * z + b

def _u16(n): return struct.pack("<H", int(n) & 0xFFFF)
def _u32(n): return struct.pack("<I", int(n) & 0xFFFFFFFF)
def _u64(n): return struct.pack("<Q", int(n) & 0xFFFFFFFFFFFFFFFF)
def _u128(n): return (int(n) & ((1 << 128) - 1)).to_bytes(16, "little")
def _pk(p): return b58decode(p) if isinstance(p, str) else bytes(p)
def _str(s): b = str(s).encode("utf-8"); return _u32(len(b)) + b

def validate_split_bps(buyback, back, ge, lp, bounty, treasury):
    if buyback + back + ge + lp + bounty + treasury != 10000: raise ValueError("split bps must sum to 10000")
    if bounty > 2000: raise ValueError("bounty bps exceeds 2000")
    if ge + lp > 6000: raise ValueError("graph buckets exceed 6000")
    return True
def validate_lp_shares(creator_bps, dev_bps):
    if dev_bps < MIN_DEV_LP_SHARE_BPS: raise ValueError("dev 331n LP share below 5% floor")
    if creator_bps + dev_bps > MAX_COMBINED_LP_SHARE_BPS: raise ValueError("combined LP share above 50%")
    return True

def init_config(default_bounty_bps=500, graph_crank_tip_bps=500, max_slippage_bps=500):
    return bytes([DISC["init_config"]]) + _u16(default_bounty_bps) + _u16(graph_crank_tip_bps) + _u16(max_slippage_bps)
def launch_route(venue, base_decimals, quote_decimals, secondary_quote_decimals, split, back_to):
    validate_split_bps(*split)
    return bytes([DISC["launch_route"]]) + bytes([venue, base_decimals, quote_decimals, secondary_quote_decimals]) + b"".join(_u16(x) for x in split) + _pk(back_to)
def configure_split(split, back_to):
    validate_split_bps(*split)
    return bytes([DISC["configure_split"]]) + b"".join(_u16(x) for x in split) + _pk(back_to)
def set_lp_shares(creator_lp_share_bps, dev_lp_share_bps):
    validate_lp_shares(creator_lp_share_bps, dev_lp_share_bps)
    return bytes([DISC["set_lp_shares"]]) + _u16(creator_lp_share_bps) + _u16(dev_lp_share_bps)
def init_graph_vault(): return bytes([DISC["init_graph_vault"]])
def bless_orca_pool(slot_kind, tick_spacing, initial_sqrt_price_x64): return bytes([DISC["bless_orca_pool"], slot_kind]) + _u16(tick_spacing) + _u128(initial_sqrt_price_x64)
def collect_fees(kind): return bytes([DISC["collect_fees"], kind])
def crank_fees(min_tokens_out=0): return bytes([DISC["crank_fees"]]) + _u64(min_tokens_out)
def commit_randomness(request_id, seed_hash, mode=0, vrf_account=b"\0"*32): return bytes([DISC["commit_randomness"]]) + _u64(request_id) + bytes(seed_hash) + bytes([mode]) + _pk(vrf_account)
def reveal_randomness(request_id, seed): return bytes([DISC["reveal_randomness"]]) + _u64(request_id) + bytes(seed)
def fulfill_vrf(request_id): return bytes([DISC["fulfill_vrf"]]) + _u64(request_id)
def crank_graph_extend(request_id, initial_sqrt_price_x64, min_seed_bps=500, max_seed_bps=1000): return bytes([DISC["crank_graph_extend"]]) + _u64(request_id) + _u128(initial_sqrt_price_x64) + _u16(min_seed_bps) + _u16(max_seed_bps)
def crank_lp_add(request_id, liquidity, quote_amount, token_max_a, token_max_b): return bytes([DISC["crank_lp_add"]]) + _u64(request_id) + _u128(liquidity) + _u64(quote_amount) + _u64(token_max_a) + _u64(token_max_b)
def crank_arb(amount_in, min_profit=0, leg1_a_to_b=0, leg2_a_to_b=1): return bytes([DISC["crank_arb"]]) + _u64(amount_in) + _u64(min_profit) + bytes([leg1_a_to_b, leg2_a_to_b])
def set_config(treasury, vrf_authority, graph_crank_tip_bps=500, arb_fee_bps=500, max_slippage_bps=500, paused=0): return bytes([DISC["set_config"]]) + _pk(treasury) + _pk(vrf_authority) + _u16(graph_crank_tip_bps) + _u16(arb_fee_bps) + _u16(max_slippage_bps) + bytes([paused])
def set_route_paused(paused): return bytes([DISC["set_route_paused"], paused])
def lock_lp_position(kind): return bytes([DISC["lock_lp_position"], kind])
def crank_lp_add_split(request_id, liquidity_graph, liquidity_creator, liquidity_dev, quote_amount, token_max_a, token_max_b): return bytes([DISC["crank_lp_add_split"]]) + _u64(request_id) + _u128(liquidity_graph) + _u128(liquidity_creator) + _u128(liquidity_dev) + _u64(quote_amount) + _u64(token_max_a) + _u64(token_max_b)
def collect_lp_fees(kind): return bytes([DISC["collect_lp_fees"], kind])
def launch_pump_v2(name, symbol, uri, quote_mint, quote_token_program, is_mayhem_mode=False, is_cashback_enabled=False, creator_fee_bps=0, is_holder_reward=False): return bytes([DISC["launch_pump_v2"]]) + _str(name) + _str(symbol) + _str(uri) + _pk(quote_mint) + _pk(quote_token_program) + bytes([1 if is_mayhem_mode else 0, 1 if is_cashback_enabled else 0]) + _u64(creator_fee_bps) + bytes([1 if is_holder_reward else 0])
def launch_route_quote(venue, base_decimals, quote_mint, quote_decimals, secondary_quote_decimals, split, back_to):
    validate_split_bps(*split)
    return bytes([DISC["launch_route_quote"]]) + bytes([venue, base_decimals]) + _pk(quote_mint) + bytes([quote_decimals, secondary_quote_decimals]) + b"".join(_u16(x) for x in split) + _pk(back_to)

READERS = {
 "ComposerConfig": [("authority","pk"),("central_token_mint","pk"),("secondary_quote_mint","pk"),("orca_program","pk"),("orca_kingmaker_config","pk"),("orca_cold_config","pk"),("pump_program","pk"),("pump_amm_program","pk"),("vrf_program","pk"),("vrf_authority","pk"),("treasury","pk"),("min_crank_amount","u64"),("total_fees_routed","u64"),("total_buyback","u64"),("total_back_to_creator","u64"),("total_graph_alloc","u64"),("total_bounty","u64"),("total_treasury","u64"),("total_burned","u64"),("total_graph_edges","u64"),("total_lp_adds","u64"),("total_randomness_consumed","u64"),("default_buyback_bps","u16"),("default_back_bps","u16"),("default_graph_extend_bps","u16"),("default_lp_add_bps","u16"),("default_bounty_bps","u16"),("default_treasury_bps","u16"),("graph_crank_tip_bps","u16"),("arb_fee_bps","u16"),("max_slippage_bps","u16"),("paused","u8"),("bump","u8"),("_pad","bytes:4")],
 "Route": [("base_mint","pk"),("quote_mint","pk"),("secondary_quote_mint","pk"),("creator","pk"),("creator_authority","pk"),("back_to","pk"),("orca_pool_primary","pk"),("orca_pool_secondary","pk"),("launch_slot","u64"),("last_crank_slot","u64"),("last_collect_slot","u64"),("total_fees","u64"),("total_buyback","u64"),("total_back","u64"),("total_graph","u64"),("total_bounty","u64"),("total_treasury","u64"),("total_burned","u64"),("buybacks","u64"),("graph_edges","u64"),("lp_adds","u64"),("buyback_bps","u16"),("back_to_creator_bps","u16"),("graph_extend_bps","u16"),("lp_add_bps","u16"),("bounty_bps","u16"),("treasury_bps","u16"),("creator_lp_share_bps","u16"),("dev_lp_share_bps","u16"),("venue","u8"),("base_decimals","u8"),("quote_decimals","u8"),("secondary_quote_decimals","u8"),("creator_authority_bump","u8"),("bump","u8"),("blessed_primary","u8"),("blessed_secondary","u8"),("paused","u8"),("_pad","bytes:7")],
 "GraphVault": [("quote_mint","pk"),("authority","pk"),("total_deposited","u64"),("total_spent_extend","u64"),("total_spent_lp","u64"),("total_crank_tips","u64"),("edges_created","u64"),("lp_adds","u64"),("authority_bump","u8"),("bump","u8"),("_pad","bytes:6")],
 "GraphEdge": [("base_mint","pk"),("quote_mint","pk"),("orca_pool","pk"),("created_by","pk"),("initial_sqrt_price_x64","bytes:16"),("created_slot","u64"),("seed_amount","u64"),("lp_adds","u64"),("total_lp_added","u64"),("tick_spacing","u16"),("seed_bps","u16"),("bump","u8"),("_pad","bytes:3")],
 "RandomnessState": [("requester","pk"),("vrf_account","pk"),("seed_hash","bytes:32"),("seed","bytes:32"),("vrf_result","bytes:32"),("request_id","u64"),("created_slot","u64"),("revealed_slot","u64"),("fulfilled_slot","u64"),("mode","u8"),("state","u8"),("used_count","u8"),("bump","u8"),("_pad","bytes:4")],
}
def decode_account(kind, data):
    if isinstance(data, str): data = base64.b64decode(data)
    schema = READERS[kind]; off = 8; out = {}
    for name, t in schema:
        if t == "pk": out[name] = b58encode(data[off:off+32]); off += 32
        elif t == "u8": out[name] = data[off]; off += 1
        elif t == "u16": out[name] = struct.unpack_from("<H", data, off)[0]; off += 2
        elif t == "u64": out[name] = struct.unpack_from("<Q", data, off)[0]; off += 8
        elif t == "u128": out[name] = int.from_bytes(data[off:off+16], "little"); off += 16
        elif t.startswith("bytes:"): n = int(t.split(":")[1]); out[name] = data[off:off+n].hex(); off += n
    return out

ENCODERS = {
 "init_config": init_config, "launch_route": launch_route, "configure_split": configure_split, "set_lp_shares": set_lp_shares,
 "init_graph_vault": init_graph_vault, "bless_orca_pool": bless_orca_pool, "collect_fees": collect_fees, "crank_fees": crank_fees,
 "commit_randomness": commit_randomness, "reveal_randomness": reveal_randomness, "fulfill_vrf": fulfill_vrf,
 "crank_graph_extend": crank_graph_extend, "crank_lp_add": crank_lp_add, "crank_arb": crank_arb, "set_config": set_config,
 "set_route_paused": set_route_paused, "lock_lp_position": lock_lp_position, "crank_lp_add_split": crank_lp_add_split,
 "collect_lp_fees": collect_lp_fees, "launch_pump_v2": launch_pump_v2, "launch_route_quote": launch_route_quote,
}
__all__ = ["PROGRAM_ID","CENTRAL_TOKEN_MINT","TOROSOL_MINT","WSOL_MINT","USDC_MINT","ORCA_KINGMAKER_CONFIG","ORCA_COLD_CONFIG","DEV_WALLET","IDL","DISC","ENCODERS","QUOTE_POLICY","VRF_QUOTE_UNIVERSE","select_orca_quote","select_quote","pump_quote_plan","decode_account","validate_split_bps","validate_lp_shares"] + list(ENCODERS)
