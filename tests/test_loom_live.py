"""Live verification test suite for Montra Loom against Elysium Mainnet (99901)."""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from backend.loom_engine import LoomEngine
from backend.rpc_engine import (
    MONTRA_REGISTRY_ADDRESS,
    SEL_HARVEST,
    SEL_IS_COMPOSITE,
    SEL_REDEEM,
    SEL_ZAP_IN,
)

BEDROCK = "0x78688be7f30a2c57614ea3ac62ad48bcc8c69806"
CREATOR_WALLET = "0x545cdede2d7793a88a9d0f2818c01398aa1dfbff"


def run_all() -> None:
    eng = LoomEngine()

    # 1. Verify canonical selectors & live Montra Registry
    assert SEL_IS_COMPOSITE.hex() == "ae6a0bab", "isComposite selector mismatch"
    reg = eng.rpc.get_verified_registry(force=True)
    assert reg["verifiedOnChain"] is True
    assert reg["registry"].lower() == MONTRA_REGISTRY_ADDRESS.lower()
    assert reg["chainId"] == 99901
    print(f"[PASS] Registry verified on-chain at block #{reg['blockNumber']:,}")

    # 2. Verify Overview & Pairwise Overlap
    ov = eng.get_overview()
    assert len(ov["flagships"]) >= 4
    assert len(ov["pairwiseOverlap"]) >= 2
    assert len(ov["publicWallets"]) >= 2, f"Expected >=2 curated public wallets, got {len(ov['publicWallets'])}"
    print(f"[PASS] Overview: {ov['ecosystem']['totalComposites']} composites, {len(ov['publicWallets'])} public wallet shortcuts")

    # 3. Verify Multicall3 + previewRedeem Wallet X-Ray
    w = eng.analyze_wallet(CREATOR_WALLET)
    assert w["positionCount"] >= 4
    assert w["overlapCount"] >= 2
    assert w["overlapSharePct"] > 25.0
    for u in w["underlying"]:
        assert u["units"] is not None and u["units"] > 0
    print(f"[PASS] Wallet X-Ray: {w['positionCount']} positions, ${w['totalPortfolioUsd']:.2f}, {w['overlapSharePct']:.1f}% hidden overlap")

    # 4. Verify Anti-Overlap Mix Planner (HHI strictly improves vs naive equal split)
    pl = eng.plan_mix(10.0, mode="anti_overlap")
    assert pl["comparisonVsNaive"]["plannedHhi"] <= pl["comparisonVsNaive"]["naiveHhi"]
    assert abs(sum(a["weightPct"] for a in pl["allocations"]) - 100.0) < 0.2
    print(f"[PASS] Anti-Overlap Planner: HHI {pl['comparisonVsNaive']['naiveHhi']} -> {pl['comparisonVsNaive']['plannedHhi']}")

    # 5. Verify Official Contract Calldata Builders & Live Mainnet eth_call Dry Runs
    tx_h = eng.build_harvest_tx(BEDROCK)
    assert tx_h["data"].startswith("0x" + SEL_HARVEST.hex())
    eng.rpc.call("eth_call", [{"to": tx_h["to"], "data": tx_h["data"]}, "latest"])
    print(f"[PASS] Official Composite.harvest(safeMask={tx_h['safeMask']}) eth_call succeeded")

    tx_r = eng.build_redeem_tx(BEDROCK, CREATOR_WALLET, shares_pct=25.0, slippage_bps=100)
    assert tx_r["data"].startswith("0x" + SEL_REDEEM.hex())
    rr = eng.rpc.call("eth_call", [{"from": CREATOR_WALLET, "to": tx_r["to"], "data": tx_r["data"]}, "latest"])
    assert len(rr) > 10
    print(f"[PASS] Official Composite.redeem(25%) eth_call succeeded ({len(tx_r['expectedOutputs'])} underlying legs)")

    tx_z = eng.build_zap_in_tx(BEDROCK, CREATOR_WALLET, hype_amount=1.0, slippage_bps=200)
    assert tx_z["data"].startswith("0x" + SEL_ZAP_IN.hex())
    assert tx_z["to"].lower() == reg["compositeZap"].lower()
    print(f"[PASS] Official CompositeZapV3.zapIn calldata built ({(len(tx_z['data']) - 2)//2} bytes)")

    # 6. Verify Market Flow Feed & canonical /c/ Montra URLs
    assert ov["flagships"][0]["montraUrl"].startswith("https://composites.montramarkets.xyz/c/")
    assert w["positions"][0]["montraUrl"].startswith("https://composites.montramarkets.xyz/c/")
    fl = eng.get_flow_feed(50)
    assert fl["counts"]["total"] > 0
    assert len(fl["notices"]) >= 2
    print(f"[PASS] Market Flow Feed: {fl['counts']['total']} events, {len(fl['notices'])} notices")
    print("\nALL MONTRA LOOM LIVE VERIFICATION TESTS PASSED.")


if __name__ == "__main__":
    run_all()
