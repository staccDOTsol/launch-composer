import sys, json, base64
from . import IDL, PROGRAM_ID, CENTRAL_TOKEN_MINT, TOROSOL_MINT, ORCA_KINGMAKER_CONFIG, ORCA_COLD_CONFIG, DEV_WALLET, ENCODERS, decode_account
def main():
    args = sys.argv[1:]
    cmd = args[0] if args else "help"
    if cmd == "idl": print(json.dumps(IDL, indent=2))
    elif cmd in ("addresses", "address"):
        print(json.dumps({"PROGRAM_ID": PROGRAM_ID, "CENTRAL": CENTRAL_TOKEN_MINT, "TOROSOL": TOROSOL_MINT, "KINGMAKER": ORCA_KINGMAKER_CONFIG, "COLD": ORCA_COLD_CONFIG, "DEV_WALLET": DEV_WALLET}, indent=2))
    elif cmd in ("instructions", "list"):
        print(json.dumps([{"name": i["name"], "discriminator": i["discriminator"][0], "args": i["args"], "accounts": len(i["accounts"])} for i in IDL["instructions"]], indent=2))
    elif cmd == "encode":
        name = args[1]; params = json.loads(args[2]) if len(args) > 2 else {}
        if isinstance(params.get("split"), dict): params["split"] = [params["split"][k] for k in ("buyback","back","graph_extend","lp_add","bounty","treasury")]
        print(ENCODERS[name](**params).hex())
    elif cmd == "decode":
        print(json.dumps(decode_account(args[1], args[2]), indent=2))
    elif cmd == "nash":
        print(json.dumps({"mechanisms": ["split","lock","crank","arb","buyback","venue","sniper","copytrade","metadata","partner","crank_lp","pause"], "key_equilibria": ["(Fair split, Build) under 5% dev floor + locked positions", "(Lock, Buy) coordination", "(Crank, Crank) when bounty > cost", "(Arb, Arb) when spread > 1200bps + gas"]}, indent=2))
    else:
        print("launch-composer-py commands: idl | addresses | instructions | encode <ix> <json> | decode <AccountType> <base64> | nash")
if __name__ == "__main__": main()
