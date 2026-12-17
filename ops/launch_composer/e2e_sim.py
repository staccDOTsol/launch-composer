#!/usr/bin/env python3
"""
Kingmaker Launch Composer — deterministic e2e economic simulation (v2).

Models one Pump.fun launch through the full proposed composer loop:
  launch -> dev buy -> Orca side-pool blessing (600bps config) ->
  external flow -> creator-fee accrual -> permissionless crank_buyback
  (bounty + market buy + burn) -> Orca fee capture -> arb alignment.

Live protocol params (Dec 2026):
  Pump Global: virtual SOL 30 / virtual tokens 1.073B; SOL-pair curve fees
  protocol 95 bps + creator 30 bps = 125 bps.
  Orca Kingmaker config 7f194Xfj: 600 bps LP fee, 25% protocol share, 0% DAO cut.
  Composer crank: 5% of collected creator fees to cranker; rest buys & burns.
"""
SOL_USD = 57.85
VIRTUAL_SOL = 30.0
VIRTUAL_TOK = 1_073_000_000.0
TOTAL_SUPPLY = 1_000_000_000.0
CURVE_PROTOCOL_BPS = 95
CURVE_CREATOR_BPS = 30
ORCA_FEE_BPS = 600
ORCA_PROTOCOL_SHARE = 0.25
ORCA_LP_SHARE = 0.75
BOUNTY_BPS = 500
TX_FEE_SOL = 0.000015


class Curve:
    def __init__(self):
        self.vsol = VIRTUAL_SOL
        self.vtok = VIRTUAL_TOK
        self.creator_fees = 0.0
        self.protocol_fees = 0.0
        self.buyback_fees = 0.0
        self.lp_fees = 0.0

    def price(self):
        return self.vsol / self.vtok

    def buy(self, sol_in):
        fee = sol_in * (CURVE_PROTOCOL_BPS + CURVE_CREATOR_BPS) / 10_000
        net = sol_in - fee
        tok = self.vtok * net / (self.vsol + net)
        self.vsol += net
        self.vtok -= tok
        self.creator_fees += sol_in * CURVE_CREATOR_BPS / 10_000
        self.protocol_fees += sol_in * CURVE_PROTOCOL_BPS / 10_000
        return tok, fee

    def sell(self, tok_in):
        gross = self.vsol * tok_in / (self.vtok + tok_in)
        fee = gross * (CURVE_PROTOCOL_BPS + CURVE_CREATOR_BPS) / 10_000
        net = gross - fee
        self.vsol -= net
        self.vtok += tok_in
        self.creator_fees += gross * CURVE_CREATOR_BPS / 10_000
        self.protocol_fees += gross * CURVE_PROTOCOL_BPS / 10_000
        return net, fee


def run(mode="demand", steps=24, flow_sol=0.04, buyback_threshold=0.0005, orca_share=0.40):
    c = Curve()
    dev_tok, _ = c.buy(0.025)
    orca_base_inventory = dev_tok * 0.85   # one-sided ask ladder from 85% of dev buy
    orca_inventory_start = orca_base_inventory
    orca_lp_fees = 0.0
    orca_proto_fees = 0.0
    burned = 0.0
    buyback_sol = 0.0
    bounties = 0.0
    cranks = 0
    start_price = c.price()
    print(f"\n=== scenario: {mode} | steps={steps} flow={flow_sol} SOL/step threshold={buyback_threshold} SOL ===")
    print(f"dev buy 0.025 SOL -> {dev_tok:,.0f} tokens; Orca ask seed {orca_base_inventory:,.0f} tokens @ {start_price*1e6:.3f} uSOL/tok")
    print(f"{'ep':>2} {'flow':>7} {'curve_uSOL':>10} {'chg%':>6} {'creator_fee':>10} {'bounty':>8} {'buyback':>8} {'burned_tok':>10} {'supply':>11} {'orca_inv':>10} {'orca_fee':>8}")
    print(f"{0:>2} {0.025:>7.4f} {c.price()*1e6:>10.3f} {0:>6.2f} {c.creator_fees:>10.5f} {0:>8.5f} {0:>8.5f} {0:>10,.0f} {TOTAL_SUPPLY:>11,.0f} {orca_base_inventory:>10,.0f} {0:>8.5f}")
    for ep in range(1, steps + 1):
        flow = flow_sol if mode == "demand" else -flow_sol
        orca_fee_ep = 0.0
        if flow > 0:
            # external demand: orca_share goes to Orca ask ladder while inventory lasts, rest to curve
            want_orca_quote = flow * orca_share
            # approx base needed at current spot (+0) ; cap by inventory
            base_need = want_orca_quote / max(c.price(), 1e-15)
            if base_need <= orca_base_inventory:
                orca_quote = want_orca_quote
                orca_base_inventory -= base_need
            else:
                orca_quote = orca_base_inventory * c.price()
                orca_base_inventory = 0.0
            orca_fee_ep = orca_quote * ORCA_FEE_BPS / 10_000
            orca_lp_fees += orca_fee_ep * ORCA_LP_SHARE
            orca_proto_fees += orca_fee_ep * ORCA_PROTOCOL_SHARE
            c.buy(flow - orca_quote)
        else:
            # sell pressure goes to the curve (Orca side ladder is ask-only until deepened)
            # convert SOL sell size to tokens at current price
            c.sell(abs(flow) / max(c.price(), 1e-15))
            # If Orca has a bid from 2-sided liquidity, keep simple: no Orca sell route here.
        # permissionless crank
        collected = c.creator_fees
        bounty = 0.0
        spend = 0.0
        if collected >= buyback_threshold:
            c.creator_fees = 0.0
            bounty = collected * BOUNTY_BPS / 10_000
            spend = collected - bounty
            bounties += bounty
            buyback_sol += spend
            cranks += 1
            bought, _ = c.buy(spend)
            burned += bought
        if ep % 2 == 0 or ep == steps:
            chg = (c.price() / start_price - 1) * 100
            print(f"{ep:>2} {flow:>7.4f} {c.price()*1e6:>10.3f} {chg:>6.2f} {collected:>10.5f} {bounty:>8.5f} {spend:>8.5f} "
                  f"{burned:>10,.0f} {TOTAL_SUPPLY-burned:>11,.0f} {orca_base_inventory:>10,.0f} {orca_fee_ep:>8.5f}")
    end = c.price()
    print(f"summary: curve {start_price*1e6:.3f} -> {end*1e6:.3f} uSOL/tok ({(end/start_price-1)*100:+.2f}%) | "
          f"burned {burned:,.0f} tok ({burned/TOTAL_SUPPLY*100:.4f}%) | buyback {buyback_sol:.5f} SOL | "
          f"cranks {cranks} bounties {bounties:.5f} SOL | Orca LP {orca_lp_fees:.5f} + proto {orca_proto_fees:.5f} SOL")
    if cranks:
        print(f"crank economics: avg bounty {bounties/cranks:.6f} SOL vs tx cost ~{TX_FEE_SOL:.6f} SOL ({bounties/cranks/TX_FEE_SOL:.1f}x)")
    print(f"orca inventory left {orca_base_inventory:,.0f} / {orca_inventory_start:,.0f} tokens")


if __name__ == "__main__":
    run("demand", steps=24, flow_sol=0.04, buyback_threshold=0.0005, orca_share=0.40)
    run("supply", steps=24, flow_sol=0.02, buyback_threshold=0.0005, orca_share=0.40)
