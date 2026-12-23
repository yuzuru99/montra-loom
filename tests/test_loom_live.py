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

    # 7. Verify Live-Quote Slippage Caps (COMPUTE 5/25 @ 1.5%, ELON 1 @ 1%), deterministic on-chain Slipped, PartialFill, and >=3% NAV warning
    elon_addr = next(f["address"] for f in ov["flagships"] if f["symbol"] == "ELON")
    tx_c5 = eng.build_zap_in_tx(compute_addr, None, hype_amount=5.0, slippage_bps=150)
    assert tx_c5["simulation"]["routeOk"] is True and tx_c5["quotedFromPool"] is True, f"COMPUTE 5 HYPE @ 1.5% failed: {tx_c5['simulation']}"
    assert 1.45 <= tx_c5["effectiveCapPct"] <= 1.55, f"COMPUTE 5 cap mismatch: +{tx_c5['effectiveCapPct']}%"

    tx_c25 = eng.build_zap_in_tx(compute_addr, None, hype_amount=25.0, slippage_bps=150)
    assert tx_c25["simulation"]["routeOk"] is True and tx_c25["quotedFromPool"] is True, f"COMPUTE 25 HYPE @ 1.5% failed: {tx_c25['simulation']}"
    assert tx_c25["builtAt"] > 0 and tx_c25["deadline"] - tx_c25["builtAt"] == 600

    tx_e1 = eng.build_zap_in_tx(elon_addr, None, hype_amount=1.0, slippage_bps=100)
    assert tx_e1["simulation"]["routeOk"] is True and tx_e1["quotedFromPool"] is True, f"ELON 1 HYPE @ 1% failed: {tx_e1['simulation']}"

    # Deterministic on-chain Slipped revert check (never flakes with market price drift)
    from backend.rpc_engine import (
        SEL_ASSETS,
        SIMULATION_DUMMY_RECIPIENT,
        WHYPE_ADDRESS,
        decode_address_array,
        decode_revert_error,
        encode_zap_in,
    )
    import time as _time
    b_detail = eng.client.get_composite(BEDROCK)
    b_assets = [a.lower() for a in decode_address_array(eng.rpc.aggregate3([(BEDROCK, False, SEL_ASSETS)])[0][1])]
    b_rec_map = {r["address"].lower(): r for r in (b_detail.get("recipe") or [])}
    b_routes = [
        [] if a == WHYPE_ADDRESS.lower() else [
            {"currency0": h["currency0"], "currency1": h["currency1"], "fee": int(h["fee"]), "tickSpacing": int(h["tickSpacing"]), "hooks": h["hooks"]}
            for h in (b_rec_map[a].get("route") or {}).get("hops", [])
        ]
        for a in b_assets
    ]
    b_syms = [b_rec_map[a].get("symbol") or a[:8] for a in b_assets]
    tight_caps = [1 for _ in b_assets]
    tight_cd = encode_zap_in(BEDROCK, int(1e18), b_routes, tight_caps, SIMULATION_DUMMY_RECIPIENT, int(_time.time()) + 600)
    sim_short = eng.rpc.simulate_tx(reg["compositeZap"], tight_cd, value_wei=sum(tight_caps), leg_symbols=b_syms)
    assert sim_short["routeOk"] is False and (sim_short.get("decodedError") or {}).get("code") == "Short", f"Expected live Short, got {sim_short}"
    sim_slipped = eng.rpc.simulate_tx(reg["compositeZap"], tight_cd, value_wei=int(2e18), leg_symbols=b_syms)
    assert sim_slipped["routeOk"] is False and (sim_slipped.get("decodedError") or {}).get("code") == "Slipped", f"Expected deterministic Slipped, got {sim_slipped}"

    # Verify >= 3% pool-above-NAV warning fires (+6.4%) AND extreme +25% manipulated-pool deviation is hard-blocked by 1.15x cap
    orig_get_comp = eng.client.get_composite
    try:
        def _nav_factor(mult):
            def _wrapped(addr, bypass_cache=False):
                d = orig_get_comp(addr, bypass_cache=bypass_cache)
                if addr.lower() == BEDROCK.lower():
                    d = dict(d)
                    d["value"] = {**(d.get("value") or {}), "hype": float((d.get("value") or {})["hype"]) * mult}
                return d
            return _wrapped
        eng.client.get_composite = _nav_factor(0.94)
        tx_nav_warn = eng.build_zap_in_tx(BEDROCK, None, hype_amount=1.0, slippage_bps=150)
        assert tx_nav_warn["simulation"]["routeOk"] is True
        assert tx_nav_warn["costDeltaPct"] >= 3.0, f"Expected >=3% delta, got {tx_nav_warn['costDeltaPct']}"
        assert any("above NAV" in w_msg for w_msg in tx_nav_warn["warnings"]), f"Missing >=3% NAV warning: {tx_nav_warn['warnings']}"

        eng.client.get_composite = _nav_factor(0.80)  # Simulates pool +25% above NAV -> MUST block!
        tx_nav_block = eng.build_zap_in_tx(BEDROCK, None, hype_amount=1.0, slippage_bps=150)
        assert tx_nav_block["simulation"]["routeOk"] is False and tx_nav_block["signable"] is False, f"+25% above NAV MUST be blocked: {tx_nav_block['simulation']}"
    finally:
        eng.client.get_composite = orig_get_comp

    tx_pf = eng.build_zap_in_tx(compute_addr, None, hype_amount=200.0, slippage_bps=500)
    assert tx_pf["simulation"]["routeOk"] is False, "COMPUTE 200 HYPE should catch PartialFill"
    pf_err = tx_pf["simulation"].get("decodedError") or {}
    assert pf_err.get("code") == "PartialFill" and pf_err.get("insufficientLiquidity") is True, f"Expected PartialFill, got {pf_err}"

    # Verify honest slippage cap + live gas cost + micro-zap gas warning + Expired/Short decoders
    tx_small = eng.build_zap_in_tx(BEDROCK, None, hype_amount=0.01, slippage_bps=150)
    assert tx_small["simulation"]["routeOk"] is True, f"0.01 HYPE zap failed: {tx_small['simulation']}"
    assert 1.45 <= tx_small["effectiveCapPct"] <= 1.55, f"Slippage cap inflated! Got +{tx_small['effectiveCapPct']}%"
    assert tx_small["estGasCostHype"] and tx_small["estGasCostHype"] > 0, "Missing estGasCostHype"
    assert tx_small["estGasCostUsd"] and tx_small["estGasCostUsd"] > 0, "Missing estGasCostUsd"

    tx_micro = eng.build_zap_in_tx(BEDROCK, None, hype_amount=0.001, slippage_bps=150)
    assert tx_micro["simulation"]["routeOk"] is True, f"0.001 HYPE micro zap failed: {tx_micro['simulation']}"
    assert tx_micro["gasToValuePct"] and tx_micro["gasToValuePct"] >= 15.0, f"Expected high gas ratio on 0.001 HYPE: {tx_micro['gasToValuePct']}"
    assert any("gas" in w_msg.lower() for w_msg in tx_micro["warnings"]), f"Expected high-gas warning: {tx_micro['warnings']}"
    exp_dec = decode_revert_error({"message": "execution reverted", "data": "0xf80dbaea" + "0" * 64})
    assert exp_dec["code"] == "Expired", exp_dec
    short_dec = decode_revert_error({"message": "execution reverted", "data": "0x994fecf5" + hex(10**18)[2:].zfill(64) + hex(2 * 10**18)[2:].zfill(64)})
    assert short_dec["code"] == "Short" and "1.000000" in short_dec["message"], short_dec
    print(
        f"[PASS] Live-quote caps, NAV warning & decoders: COMPUTE 5/25 @1.5% & ELON 1 @1% OK; "
        f"0.01 HYPE cap=+{tx_small['effectiveCapPct']:.2f}% (gas ~{tx_small['estGasCostHype']:.5f} HYPE / ${tx_small['estGasCostUsd']:.3f}); "
        f"Slipped/PartialFill/Expired/Short & >=3% NAV warning OK"
    )

    # 8. Verify Failed Registry (0x0 Zap) is NEVER cached and ALWAYS rejected before signing/simulating
    from backend.rpc_engine import ZERO_ADDRESS
    sim_zero = eng.rpc.simulate_tx(ZERO_ADDRESS, "0x12345678", value_wei=10**18)
    assert sim_zero["ok"] is False and sim_zero["routeOk"] is False, "simulate_tx(0x0) MUST fail!"
    orig_get_reg = eng.rpc.get_verified_registry
    try:
        eng.rpc.get_verified_registry = lambda force=False: {
            **reg,
            "compositeZap": ZERO_ADDRESS,
            "verifiedOnChain": False,
        }
        try:
            eng.build_zap_in_tx(BEDROCK, CREATOR_WALLET, hype_amount=1.0, slippage_bps=150)
            raise AssertionError("build_zap_in_tx MUST reject unverified/0x0 Registry!")
        except ValueError as exc:
            assert "Registry" in str(exc)
    finally:
        eng.rpc.get_verified_registry = orig_get_reg
    # Verify failed registry batch isn't cached
    orig_batch = eng.rpc.batch
    eng.rpc._registry_cache = None
    try:
        eng.rpc.batch = lambda reqs: [{"result": "0x1"}, {"result": "0x1"}, {"result": "0x"}]
        bad_reg = eng.rpc.get_verified_registry(force=True)
        assert bad_reg["verifiedOnChain"] is False
        assert eng.rpc._registry_cache is None, "Failed Registry response MUST NOT be cached!"
    finally:
        eng.rpc.batch = orig_batch
    eng.rpc.get_verified_registry(force=True)
    print("[PASS] Registry 0x0 guard: unverified Registry rejected, simulate_tx(0x0) blocked, failed lookup never cached")

    # 9. Verify Official Contract Calldata Builders (Harvest, Redeem with honest atomic harvest check, Real-recipient ZapIn)
    tx_h = eng.build_harvest_tx(BEDROCK, sender_address=CREATOR_WALLET)
    assert tx_h["data"].startswith("0x" + SEL_HARVEST.hex())
    assert tx_h["simulation"]["routeOk"] is True
    assert tx_h["gasLimit"] is not None and tx_h["estGasCostHype"] > 0
    print(f"[PASS] Official Composite.harvest(safeMask={tx_h['safeMask']}) simulated (gas ~{tx_h['estGasCostHype']:.5f} HYPE, limit {tx_h['gasLimitDec']})")

    tx_r = eng.build_redeem_tx(BEDROCK, CREATOR_WALLET, shares_pct=25.0, slippage_bps=100)
    assert tx_r["data"].startswith("0x" + SEL_REDEEM.hex())
    assert tx_r["simulation"]["ok"] is True
    assert tx_r["gasLimit"] is not None and tx_r["estGasCostHype"] > 0
    assert tx_r["hasUnharvestedRewards"] is False, "BEDROCK has 0 live harvest delta -> must NOT show false harvest warning!"
    assert not any("Harvest before redeeming" in w_msg for w_msg in tx_r["warnings"])
    print(f"[PASS] Official Composite.redeem(25%) simulated ({len(tx_r['expectedOutputs'])} legs, gas ~{tx_r['estGasCostHype']:.5f} HYPE, atomic harvest check honest)")

    tx_z = eng.build_zap_in_tx(BEDROCK, CREATOR_WALLET, hype_amount=1.0, slippage_bps=200)
    assert tx_z["data"].startswith("0x" + SEL_ZAP_IN.hex())
    assert tx_z["to"].lower() == reg["compositeZap"].lower()
    assert tx_z["recipient"].lower() == CREATOR_WALLET.lower()
    assert tx_z["gasLimit"] is not None and tx_z["estGasCostHype"] > 0
    print(f"[PASS] Official CompositeZapV3.zapIn bound to recipient ({(len(tx_z['data']) - 2)//2} bytes, sim={tx_z['simulatedCostHype']:.4f} HYPE, cap=+{tx_z['effectiveCapPct']:.2f}%)")

    # 10. Verify Market Flow Feed, house lookalike detection, and canonical /c/ Montra URLs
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
        # Account = wallet that signed the tx, never Multicall3 or an arb contract
        if ev["txHash"]:
            on_chain = eng.rpc.call("eth_getTransactionByHash", [ev["txHash"]])
            assert ev["accountFull"].lower() == on_chain["from"].lower(), f"Wrong account on {ev['txHash']}"
    lp_keys = [(ev["txHash"], ev["composite"]) for ev in fl["events"] if ev["category"] == "lp"]
    assert len(lp_keys) == len(set(lp_keys)), "One LP row per tx + composite expected"
    print(
        f"[PASS] Market Flow Feed: {fl['counts']['total']} events, {len(fl['lookalikeComposites'])} house lookalikes flagged"
    )

    # 11. Verify Official CompositeZapV3.zapOut (Direct Exit to HYPE, exact ERC-20 approve, extreme-impact guard)
    from backend.rpc_engine import (
        MULTICALL3_ADDRESS,
        SEL_AGGREGATE3_VALUE,
        decode_aggregate3_result,
        encode_aggregate3_value,
        keccak256,
    )

    for bad_addr in ("0x0000000000000000000000000000000000000001", "0x0000000000000000000000000000000000000000"):
        try:
            eng.build_zap_out_tx(BEDROCK, bad_addr, shares_pct=25.0, slippage_bps=150)
            raise AssertionError(f"zapOut MUST reject zero/burn address {bad_addr}")
        except ValueError:
            pass

    tx_out = eng.build_zap_out_tx(BEDROCK, CREATOR_WALLET, shares_pct=25.0, slippage_bps=150)
    assert tx_out["action"] == "zapOut"
    assert tx_out["signable"] is True and tx_out["simulation"]["ok"] is True
    assert tx_out["expectedHypeOut"] > 0 and tx_out["minHypeOut"] > 0
    assert tx_out["minHypeOut"] <= tx_out["expectedHypeOut"]
    assert tx_out["estGasCostHype"] and tx_out["estGasCostHype"] > 0
    assert tx_out["hasUnharvestedRewards"] is False, "BEDROCK has 0 live harvest delta -> zapOut must NOT show false harvest warning"
    if tx_out["needsApproval"]:
        assert tx_out["step"] == "approve"
        assert tx_out["to"].lower() == BEDROCK.lower()
        assert tx_out["data"].startswith("0x095ea7b3"), "Step 1 must encode ERC-20 approve"
        # Ensure exact share approval, NEVER unlimited uint256.max (ffff...)
        assert not tx_out["data"].lower().endswith("f" * 64), "Approval MUST be exact shares, NEVER unlimited!"
    print(
        f"[PASS] Official CompositeZapV3.zapOut (BEDROCK 25%): step={tx_out['step']}, "
        f"{tx_out['shares']:.4f} sh -> sim {tx_out['expectedHypeOut']:.5f} HYPE (min {tx_out['minHypeOut']:.5f}, {tx_out['vsNavPct']:+.2f}% vs NAV)"
    )

    # Verify <= -15% extreme-impact pool crash is hard-blocked on zapOut
    orig_get_comp2 = eng.client.get_composite
    try:
        def _inflated_nav(addr, bypass_cache=False):
            d = orig_get_comp2(addr, bypass_cache=bypass_cache)
            if addr.lower() == BEDROCK.lower():
                d = dict(d)
                d["value"] = {**(d.get("value") or {}), "hype": float((d.get("value") or {})["hype"]) * 1.30}
            return d
        eng.client.get_composite = _inflated_nav
        tx_out_block = eng.build_zap_out_tx(BEDROCK, CREATOR_WALLET, shares_pct=25.0, slippage_bps=150)
        assert tx_out_block["signable"] is False and tx_out_block["data"] is None
        assert (tx_out_block["simulation"].get("decodedError") or {}).get("code") == "ExtremeImpact"
    finally:
        eng.client.get_composite = orig_get_comp2
    print("[PASS] zapOut extreme-impact guard: <= -15% below NAV hard-blocked (ExtremeImpact)")

    # 12. Verify 1-Signature Atomic Multi-Basket Zap (Multicall3.aggregate3Value -> CompositeZapV3.zapIn)
    megacap_addr = next(f["address"] for f in ov["flagships"] if f["symbol"] == "MEGACAP")
    ao_items = [
        {"compositeAddress": BEDROCK, "hypeAmount": 0.035},
        {"compositeAddress": megacap_addr, "hypeAmount": 0.040},
        {"compositeAddress": elon_addr, "hypeAmount": 0.025},
    ]
    for bad_addr in ("0x0000000000000000000000000000000000000001", "0x0000000000000000000000000000000000000000"):
        try:
            eng.build_zap_batch_tx(ao_items, bad_addr, slippage_bps=150)
            raise AssertionError(f"zapBatch MUST reject zero/burn recipient {bad_addr}")
        except ValueError:
            pass

    tx_b_prev = eng.build_zap_batch_tx(ao_items, None, slippage_bps=150)
    assert tx_b_prev["action"] == "zapBatch" and tx_b_prev["atomic"] is True
    assert tx_b_prev["previewOnly"] is True and tx_b_prev["signable"] is False and tx_b_prev["data"] is None
    assert tx_b_prev["to"].lower() == MULTICALL3_ADDRESS.lower()
    assert tx_b_prev["simulation"]["routeOk"] is True and tx_b_prev["quotedFromPool"] is True
    assert 1.45 <= tx_b_prev["effectiveCapPct"] <= 1.55, f"Batch cap mismatch: +{tx_b_prev['effectiveCapPct']}%"
    assert tx_b_prev["estGasCostHype"] and tx_b_prev["estGasCostHype"] > 0

    # Connected 3-basket atomic batch + live on-chain 0-wei retained & recipient refund proof via Multicall3
    tx_b_conn = eng.build_zap_batch_tx(ao_items, CREATOR_WALLET, slippage_bps=150, sender_address=CREATOR_WALLET)
    assert tx_b_conn["data"] is not None and tx_b_conn["data"].startswith("0x" + SEL_AGGREGATE3_VALUE.hex())
    assert tx_b_conn["basketCount"] == 3 and tx_b_conn["to"].lower() == MULTICALL3_ADDRESS.lower()

    sel_get_eth_bal = keccak256(b"getEthBalance(address)")[:4]
    mc3_bal_cd = sel_get_eth_bal + bytes.fromhex(MULTICALL3_ADDRESS[2:].lower().zfill(64))
    rec_bal_cd = sel_get_eth_bal + bytes.fromhex(CREATOR_WALLET[2:].lower().zfill(64))
    batch_val_wei = int(tx_b_conn["value"], 16)
    proof_cd = encode_aggregate3_value([
        (MULTICALL3_ADDRESS, False, 0, mc3_bal_cd),
        (MULTICALL3_ADDRESS, False, 0, rec_bal_cd),
        (MULTICALL3_ADDRESS, False, batch_val_wei, bytes.fromhex(tx_b_conn["data"][2:])),
        (MULTICALL3_ADDRESS, False, 0, mc3_bal_cd),
        (MULTICALL3_ADDRESS, False, 0, rec_bal_cd),
    ])
    proof_hex = eng.rpc.call(
        "eth_call",
        [{"to": MULTICALL3_ADDRESS, "data": proof_cd, "value": hex(batch_val_wei)}, "latest"],
    )
    proof_res = decode_aggregate3_result(proof_hex)
    assert all(ok for ok, _ in proof_res), "Atomic 0-wei proof eth_call failed!"
    mc3_before = int.from_bytes(proof_res[0][1][:32], "big")
    rec_before = int.from_bytes(proof_res[1][1][:32], "big")
    mc3_after = int.from_bytes(proof_res[3][1][:32], "big")
    rec_after = int.from_bytes(proof_res[4][1][:32], "big")
    # Outer eth_call credits msg.value (batch_val_wei) to Multicall3 on entry before sub-call 0 runs:
    retained_wei = mc3_after - (mc3_before - batch_val_wei)
    assert retained_wei == 0, f"Multicall3 retained {retained_wei} wei!"
    assert rec_after > rec_before, "Expected unspent HYPE auto-refund directly to recipient!"
    refund_hype = (rec_after - rec_before) / 1e18

    # 4-basket shared-pool atomic stress test (AI & Tech 25 HYPE: BEDROCK + MEGACAP + COMPUTE + ELON)
    ai_items = [
        {"compositeAddress": BEDROCK, "hypeAmount": 2.5},
        {"compositeAddress": megacap_addr, "hypeAmount": 7.5},
        {"compositeAddress": compute_addr, "hypeAmount": 7.5},
        {"compositeAddress": elon_addr, "hypeAmount": 7.5},
    ]
    tx_b_4 = eng.build_zap_batch_tx(ai_items, None, slippage_bps=150)
    assert tx_b_4["simulation"]["routeOk"] is True and tx_b_4["quotedFromPool"] is True, f"4-basket 25 HYPE failed: {tx_b_4['simulation']}"
    assert 1.45 <= tx_b_4["effectiveCapPct"] <= 1.55
    print(
        f"[PASS] 1-Tx Atomic Batch (Multicall3): 3-basket 0.1 HYPE (0 wei stuck, +{refund_hype:.5f} HYPE refunded to recipient) "
        f"& 4-basket 25 HYPE shared-pool stress (sim={tx_b_4['simulatedCostHype']:.4f}, cap=+{tx_b_4['effectiveCapPct']:.2f}%) OK"
    )
    print("\nALL MONTRA LOOM v12 LIVE VERIFICATION TESTS PASSED.")


if __name__ == "__main__":
    run_all()
