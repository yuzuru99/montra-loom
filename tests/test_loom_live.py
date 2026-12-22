"""Live verification test suite for Montra Loom against Elysium Mainnet (99901)."""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from datetime import datetime
from zoneinfo import ZoneInfo

from backend.loom_engine import LoomEngine, get_us_market_status
from backend.rpc_engine import (
    MONTRA_REGISTRY_ADDRESS,
    SEL_HARVEST,
    SEL_IS_COMPOSITE,
    SEL_REDEEM,
    SEL_ZAP_IN,
    montra_recommended_gas,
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

    # 2. Verify Dec 24 Early Close (NYSE/Nasdaq close 13:00 ET, NOT open at 14:00 ET!)
    et = ZoneInfo("America/New_York")
    dec24_open = get_us_market_status(datetime(2026, 12, 24, 12, 30, tzinfo=et))
    dec24_1400 = get_us_market_status(datetime(2026, 12, 24, 14, 0, tzinfo=et))
    dec24_1730 = get_us_market_status(datetime(2026, 12, 24, 17, 30, tzinfo=et))
    assert dec24_open["isRegularOpen"] is True, f"Expected Dec 24 12:30 ET open, got {dec24_open}"
    assert dec24_1400["isRegularOpen"] is False, f"Dec 24 14:00 ET must NOT be regular open: {dec24_1400}"
    assert dec24_1400["status"] == "extended"
    assert dec24_1730["status"] == "closed"
    print(f"[PASS] Dec 24 early close verified: 12:30={dec24_open['status']}, 14:00={dec24_1400['status']}, 17:30={dec24_1730['status']}")

    # 3. Verify Overview & Pairwise Overlap
    ov = eng.get_overview()
    assert len(ov["flagships"]) >= 4
    assert len(ov["pairwiseOverlap"]) >= 2
    assert len(ov["publicWallets"]) >= 2, f"Expected >=2 curated public wallets, got {len(ov['publicWallets'])}"
    compute_addr = next(f["address"] for f in ov["flagships"] if f["symbol"] == "COMPUTE")
    print(f"[PASS] Overview: {ov['ecosystem']['totalComposites']} composites, {len(ov['publicWallets'])} public wallet shortcuts")

    # 4. Verify Multicall3 + previewRedeem Wallet X-Ray
    w = eng.analyze_wallet(CREATOR_WALLET)
    assert w["positionCount"] >= 4
    assert w["overlapCount"] >= 2
    assert w["overlapSharePct"] > 25.0
    for u in w["underlying"]:
        assert u["units"] is not None and u["units"] > 0
    print(f"[PASS] Wallet X-Ray: {w['positionCount']} positions, ${w['totalPortfolioUsd']:.2f}, {w['overlapSharePct']:.1f}% hidden overlap")

    # 5. Verify True Anti-Overlap (0.0% overlap) vs Max Diversity (lowest HHI) vs AI & Tech + Before/After
    pl_ao = eng.plan_mix(10.0, mode="anti_overlap")
    pl_md = eng.plan_mix(10.0, mode="max_diversity")
    pl_ai = eng.plan_mix(10.0, mode="ai_tech")
    assert pl_ao["plannedExposure"]["overlapSharePct"] == 0.0, f"Anti-Overlap must be 0.0%, got {pl_ao['plannedExposure']['overlapSharePct']}%"
    assert abs(sum(a["weightPct"] for a in pl_ao["allocations"]) - 100.0) < 0.2
    assert pl_md["plannedExposure"]["hhi"] < pl_ao["plannedExposure"]["hhi"], "Max Diversity should achieve lower HHI than Anti-Overlap"
    ao_w = {a["symbol"]: a["weightPct"] for a in pl_ao["allocations"]}
    ai_w = {a["symbol"]: a["weightPct"] for a in pl_ai["allocations"]}
    assert ao_w != ai_w, f"Anti-Overlap and AI & Tech must produce distinct splits: {ao_w}"
    print(
        f"[PASS] Mix Modes: Anti-Overlap={pl_ao['plannedExposure']['overlapSharePct']}% ov / HHI {pl_ao['plannedExposure']['hhi']} | "
        f"Max Diversity=HHI {pl_md['plannedExposure']['hhi']} | AI&Tech={pl_ai['plannedExposure']['classBreakdown']['US Equity / Private Tech']}% eq"
    )

    # Verify Before/After combinedExposure on existing wallet
    pl_reb = eng.plan_mix(10.0, mode="anti_overlap", wallet_address=CREATOR_WALLET)
    assert pl_reb["existingWallet"] is not None
    assert pl_reb["existingWallet"]["beforeHhi"] > 0
    assert pl_reb["combinedExposure"]["totalUsd"] > pl_reb["existingWallet"]["existingUsd"]
    assert len(pl_reb["combinedExposure"]["baskets"]) >= 3
    assert len(pl_reb["combinedExposure"]["underlying"]) >= 5
    print(
        f"[PASS] Before/After Rebalance: ${pl_reb['existingWallet']['existingUsd']:.2f} -> ${pl_reb['combinedExposure']['totalUsd']:.2f} | "
        f"HHI {pl_reb['existingWallet']['beforeHhi']:.0f} -> {pl_reb['combinedExposure']['hhi']:.0f}"
    )

    # 6. Verify Burn-Address Protection & Non-Signable Preview Mode
    for bad_addr in ("0x0000000000000000000000000000000000000001", "0x0000000000000000000000000000000000000000"):
        try:
            eng.build_zap_in_tx(BEDROCK, bad_addr, hype_amount=1.0, slippage_bps=150)
            raise AssertionError(f"Burn/zero address {bad_addr} MUST be rejected!")
        except ValueError:
            pass

    tx_prev = eng.build_zap_in_tx(BEDROCK, None, hype_amount=1.0, slippage_bps=100)
    assert tx_prev["previewOnly"] is True
    assert tx_prev["signable"] is False
    assert tx_prev["data"] is None, "Preview mode MUST NOT return signable calldata!"
    assert tx_prev["recipient"] is None
    assert tx_prev["slippageBps"] == 100, "1% slippage MUST NOT be silently clamped to 1.5%"
    assert tx_prev["simulation"]["routeOk"] is True
    assert tx_prev["simulatedCostHype"] > 0.99
    assert tx_prev["gasLimitDec"] == montra_recommended_gas(tx_prev["estimatedGas"])
    print(
        f"[PASS] Preview safety & 1% slippage: data=None, signable=False, sim={tx_prev['simulatedCostHype']:.4f} HYPE, "
        f"gas={tx_prev['estimatedGas']} -> Montra limit {tx_prev['gasLimitDec']}"
    )

    # 7. Verify Live Pre-Sign Simulation catches COMPUTE 25 HYPE revert at 1.5% and passes at 5%
    tx_rev = eng.build_zap_in_tx(compute_addr, None, hype_amount=25.0, slippage_bps=150)
    assert tx_rev["simulation"]["routeOk"] is False, "COMPUTE 25 HYPE @ 1.5% should catch SpendExceeded revert"
    assert tx_rev["signable"] is False
    assert "SpendExceeded" in (tx_rev["simulation"].get("decodedError") or "") or "slippage" in (tx_rev["simulation"].get("message") or "").lower()
    tx_ok25 = eng.build_zap_in_tx(compute_addr, None, hype_amount=25.0, slippage_bps=500)
    assert tx_ok25["simulation"]["routeOk"] is True, f"COMPUTE 25 HYPE @ 5% should simulate cleanly: {tx_ok25['simulation']}"
    print(
        f"[PASS] Pre-sign simulation: COMPUTE 25 HYPE @ 1.5% caught revert ({tx_rev['simulation']['decodedError']}); "
        f"@ 5% passed (sim={tx_ok25['simulatedCostHype']:.4f} HYPE)"
    )

    # 8. Verify Official Contract Calldata Builders (Harvest, Redeem with harvest-first warning, Real-recipient ZapIn)
    tx_h = eng.build_harvest_tx(BEDROCK, sender_address=CREATOR_WALLET)
    assert tx_h["data"].startswith("0x" + SEL_HARVEST.hex())
    assert tx_h["simulation"]["routeOk"] is True
    assert tx_h["gasLimit"] is not None
    print(f"[PASS] Official Composite.harvest(safeMask={tx_h['safeMask']}) simulated (gas limit {tx_h['gasLimitDec']})")

    tx_r = eng.build_redeem_tx(BEDROCK, CREATOR_WALLET, shares_pct=25.0, slippage_bps=100)
    assert tx_r["data"].startswith("0x" + SEL_REDEEM.hex())
    assert tx_r["simulation"]["ok"] is True
    assert tx_r["gasLimit"] is not None
    assert tx_r["hasUnharvestedRewards"] is True
    assert any("Harvest before redeeming" in w_msg for w_msg in tx_r["warnings"])
    print(f"[PASS] Official Composite.redeem(25%) simulated ({len(tx_r['expectedOutputs'])} legs, harvest-first warning active)")

    tx_z = eng.build_zap_in_tx(BEDROCK, CREATOR_WALLET, hype_amount=1.0, slippage_bps=200)
    assert tx_z["data"].startswith("0x" + SEL_ZAP_IN.hex())
    assert tx_z["to"].lower() == reg["compositeZap"].lower()
    assert tx_z["recipient"].lower() == CREATOR_WALLET.lower()
    assert tx_z["gasLimit"] is not None
    print(f"[PASS] Official CompositeZapV3.zapIn bound to recipient ({(len(tx_z['data']) - 2)//2} bytes, sim={tx_z['simulatedCostHype']:.4f} HYPE)")

    # 9. Verify Market Flow Feed, house lookalike detection, and canonical /c/ Montra URLs
    assert ov["flagships"][0]["montraUrl"].startswith("https://composites.montramarkets.xyz/c/")
    assert w["positions"][0]["montraUrl"].startswith("https://composites.montramarkets.xyz/c/")
    fl = eng.get_flow_feed(60)
    assert fl["counts"]["total"] > 0
    assert len(fl["notices"]) >= 2
    assert len(fl["lookalikeComposites"]) >= 1, "Expected Montra house lookalike composites to be detected"
    assert any(n.get("category") == "house_lookalikes" for n in fl["notices"])
    for ev in fl["events"]:
        if ev["kind"] in ("buy", "sell") and not ev["isAtomicArb"]:
            assert ev["category"] == "swap", f"Event kind={ev['kind']} must map to swap category"
    print(
        f"[PASS] Market Flow Feed: {fl['counts']['total']} events, {len(fl['lookalikeComposites'])} house lookalikes flagged"
    )
    print("\nALL MONTRA LOOM v8 LIVE VERIFICATION TESTS PASSED.")


if __name__ == "__main__":
    run_all()
