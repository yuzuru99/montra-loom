"""Core analytics, look-through decomposition, anti-overlap optimizer & live guard for Montra Loom."""

from __future__ import annotations

import math
import time
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from typing import Any
from zoneinfo import ZoneInfo

from .montra_client import MontraClient
from .rpc_engine import (
    BURN_SENTINEL_ADDRESSES,
    ELYSIUM_EXPLORER_URL,
    MULTICALL3_ADDRESS,
    SIMULATION_DUMMY_RECIPIENT,
    WHYPE_ADDRESS,
    ElysiumRPC,
    ElysiumRPCError,
    checksum_address,
    decode_address_array,
    decode_aggregate3_result,
    decode_revert_error,
    decode_uint256_array,
    decode_zap_out_result,
    encode_aggregate3_value,
    encode_allowance,
    encode_approve,
    encode_harvest,
    encode_preview_redeem,
    encode_redeem,
    encode_zap_in,
    encode_zap_out,
    montra_recommended_gas,
    normalize_address,
    oz_erc7201_allowance_slot,
    SEL_ASSETS,
)

NY_TZ = ZoneInfo("America/New_York")
DYNAMIC_FEE_FLAG = 8388608  # 0x800000 Uniswap v4 dynamic fee hook flag

# Token asset-class helpers
STABLE_SYMBOLS = {"USDC", "USDT", "DAI", "USDE", "USDS", "FEUSD"}
EQUITY_PREFIXES = ("EQ", "wSPY", "wQQQ", "wNVDA", "wAAPL", "wMSFT", "wTSLA", "wAMZN", "wGOOG", "wMETA")

# NYSE/NASDAQ full-day holidays and 13:00 ET early-close sessions (2026–2027)
US_HOLIDAYS = {
    (2026, 12, 25),  # Christmas Day
    (2027, 1, 1),    # New Year's Day
    (2027, 1, 18),   # MLK Jr. Day
    (2027, 2, 15),   # Presidents' Day
    (2027, 3, 26),   # Good Friday
    (2027, 5, 31),   # Memorial Day
    (2027, 6, 18),   # Juneteenth (observed)
    (2027, 7, 5),    # Independence Day (observed)
    (2027, 9, 6),    # Labor Day
    (2027, 11, 25),  # Thanksgiving
    (2027, 12, 24),  # Christmas (observed)
}
US_EARLY_CLOSE_DATES = {
    (2026, 11, 27),  # Day after Thanksgiving (13:00 ET close)
    (2026, 12, 24),  # Christmas Eve (13:00 ET close)
    (2027, 7, 2),    # Day before Independence Day observed (13:00 ET close)
    (2027, 11, 26),  # Day after Thanksgiving (13:00 ET close)
}


def classify_asset(symbol: str) -> str:
    sym = (symbol or "").strip()
    upper = sym.upper()
    if upper in STABLE_SYMBOLS:
        return "Stablecoin"
    if sym.startswith(EQUITY_PREFIXES) or (sym.startswith("w") and sym.endswith("x") and len(sym) >= 4):
        return "US Equity / Private Tech"
    return "Crypto / Elysium"


def is_equity_symbol(symbol: str) -> bool:
    return classify_asset(symbol) == "US Equity / Private Tech"


def get_us_market_status(now_utc: datetime | None = None) -> dict[str, Any]:
    """Return accurate NYSE/NASDAQ trading hours (including 13:00 ET early-close days like Dec 24)."""
    dt_utc = now_utc or datetime.now(timezone.utc)
    dt_ny = dt_utc.astimezone(NY_TZ)
    weekday = dt_ny.weekday()  # 0=Mon .. 6=Sun
    date_key = (dt_ny.year, dt_ny.month, dt_ny.day)
    minutes = dt_ny.hour * 60 + dt_ny.minute
    is_early_close = date_key in US_EARLY_CLOSE_DATES
    regular_close = 13 * 60 if is_early_close else 16 * 60
    extended_close = 17 * 60 if is_early_close else 20 * 60

    if weekday >= 5 or date_key in US_HOLIDAYS:
        status = "closed"
        label = "US Equity Markets Closed"
        detail = "Weekend or US holiday — equity-backed composites (MEGACAP, ELON, COMPUTE) rely on off-hours books and may show wider spreads."
    elif 9 * 60 + 30 <= minutes < regular_close:
        status = "open"
        label = "US Equity Early-Close Session" if is_early_close else "US Equity Markets Open"
        detail = (
            "NYSE/NASDAQ early-close session (09:30–13:00 ET) — regular liquidity ends early at 13:00 ET today."
            if is_early_close
            else "Regular NYSE/NASDAQ session (09:30–16:00 ET) — stock leg liquidity is active."
        )
    elif 4 * 60 <= minutes < 9 * 60 + 30:
        status = "extended"
        label = "US Pre-Market Session"
        detail = (
            "Pre-market on an early-close day (04:00–09:30 ET; regular session closes at 13:00 ET) — spreads can widen before open."
            if is_early_close
            else "Pre-market hours (04:00–09:30 ET) — stock-backed composite spreads can widen before 09:30 ET open."
        )
    elif regular_close <= minutes < extended_close:
        status = "extended"
        label = "US After-Hours (Early Close)" if is_early_close else "US After-Hours Session"
        detail = (
            "NYSE/NASDAQ closed early at 13:00 ET today (after-hours 13:00–17:00 ET) — equity-backed spreads may widen significantly."
            if is_early_close
            else "After-hours trading (16:00–20:00 ET) — stock-backed composite books may be thinner than regular hours."
        )
    else:
        status = "closed"
        label = "US Equity Markets Closed"
        detail = "Overnight hours (ET) — stock-backed composites (MEGACAP, ELON, COMPUTE) may carry wider spreads until 09:30 ET."

    return {
        "status": status,
        "label": label,
        "detail": detail,
        "nyTime": dt_ny.strftime("%a %H:%M %Z"),
        "isRegularOpen": status == "open",
        "isEarlyCloseDay": is_early_close,
    }


def _safe_float(val: Any, default: float = 0.0) -> float:
    if val is None:
        return default
    try:
        return float(val)
    except (ValueError, TypeError):
        return default


def _wei_to_float(val: Any, decimals: int = 18) -> float:
    if val is None:
        return 0.0
    try:
        return int(str(val)) / (10**decimals)
    except (ValueError, TypeError):
        return 0.0


def _compute_hype_usd(composites: list[dict[str, Any]]) -> float:
    for c in composites:
        val = c.get("value") or {}
        usd = _safe_float(val.get("usd"))
        hype = _safe_float(val.get("hype"))
        if usd > 0 and hype > 0:
            return usd / hype
    return 0.0


def _symbol_collision_map(composites: list[dict[str, Any]]) -> dict[str, int]:
    counts = Counter((c.get("symbol") or "").strip().upper() for c in composites)
    return {k: v for k, v in counts.items() if k and v > 1}


def _summarize_composite(c: dict[str, Any], collisions: dict[str, int]) -> dict[str, Any]:
    val = c.get("value") or {}
    pool = c.get("pool") or {}
    legs = c.get("legs") or []
    rewards = c.get("rewardsInside") or []
    stranded = c.get("stranded") or []
    sym = c.get("symbol") or ""
    is_house_impersonator = bool(c.get("house")) and not bool(c.get("byMontra"))

    has_equity = any(is_equity_symbol(l.get("symbol", "")) for l in legs)
    rewards_usd = sum(_safe_float(r.get("usd")) for r in rewards)
    depth_hype = _wei_to_float(pool.get("depthHype"), 18) if pool.get("depthHype") else 0.0
    reserve_hype = _wei_to_float(pool.get("reserveHype"), 18) if pool.get("reserveHype") else 0.0
    vol24_hype = _wei_to_float(pool.get("volume24hHype"), 18) if pool.get("volume24hHype") else 0.0
    premium_bps = pool.get("premiumBps")

    flags: list[str] = []
    if is_house_impersonator:
        flags.append("house_impersonator")
    if stranded:
        flags.append("stranded_rewards")
    if collisions.get(sym.upper(), 0) > 1 and not c.get("byMontra"):
        flags.append("duplicate_symbol")
    if c.get("inKindOnly"):
        flags.append("in_kind_only")
    elif depth_hype < 1.0:
        flags.append("thin_pool")
    if rewards_usd > 0:
        flags.append("accruing_rewards")
    if has_equity:
        flags.append("us_equity_legs")

    return {
        "address": c["address"].lower(),
        "name": c.get("name") or sym,
        "symbol": sym,
        "byMontra": bool(c.get("byMontra")),
        "house": bool(c.get("house")),
        "isHouseLookalike": is_house_impersonator,
        "barred": bool(c.get("barred")),
        "nameShared": bool(c.get("nameShared")),
        "heldUsd": round(_safe_float(c.get("heldUsd")), 2),
        "holders": int(c.get("holders") or 0),
        "navUsd": round(_safe_float(val.get("usd")), 4),
        "navHype": round(_safe_float(val.get("hype")), 6),
        "hypercoreUsd": round(_safe_float((val.get("hypercore") or {}).get("usd")), 4)
        if val.get("hypercore")
        else None,
        "change24hPct": round(_safe_float(val.get("change24hPct")), 2)
        if val.get("change24hPct") is not None
        else None,
        "change30dPct": round(_safe_float(c.get("change30dPct")), 2)
        if c.get("change30dPct") is not None
        else None,
        "poolPriceHype": round(_safe_float(pool.get("price")), 6) if pool.get("price") else None,
        "premiumBps": round(float(premium_bps), 1) if premium_bps is not None else None,
        "depthHype": round(depth_hype, 3),
        "reserveHype": round(reserve_hype, 3),
        "volume24hHype": round(vol24_hype, 3),
        "inKindOnly": bool(c.get("inKindOnly")),
        "strandedCount": len(stranded),
        "rewardsInsideUsd": round(rewards_usd, 6),
        "rewardsInsideCount": len(rewards),
        "hasEquityLegs": has_equity,
        "flags": flags,
        "legs": [
            {
                "address": (l.get("address") or "").lower(),
                "symbol": l.get("symbol") or "",
                "kind": l.get("kind") or "",
                "weightPct": round(_safe_float(l.get("weightBps")) / 100.0, 2),
                "assetClass": classify_asset(l.get("symbol") or ""),
            }
            for l in legs
        ],
        "montraUrl": f"https://composites.montramarkets.xyz/c/{c['address'].lower()}",
    }


def _compute_exposure_metrics(
    basket_weights: dict[str, float],
    flagship_by_sym: dict[str, dict[str, Any]],
    total_usd: float = 100.0,
) -> dict[str, Any]:
    """Decompose a basket weight map (sum ~ 1.0) into true underlying assets, overlap, and HHI."""
    token_usd: dict[str, float] = defaultdict(float)
    token_addr: dict[str, str] = {}
    token_sources: dict[str, list[dict[str, Any]]] = defaultdict(list)

    for sym, w in basket_weights.items():
        if w <= 1e-9 or sym not in flagship_by_sym:
            continue
        comp = flagship_by_sym[sym]
        basket_usd = total_usd * w
        for leg in comp["legs"]:
            leg_sym = leg["symbol"]
            leg_frac = leg["weightPct"] / 100.0
            part_usd = basket_usd * leg_frac
            token_usd[leg_sym] += part_usd
            token_addr[leg_sym] = leg["address"]
            token_sources[leg_sym].append({
                "composite": sym,
                "sharePct": round((part_usd / total_usd) * 100.0, 2) if total_usd > 0 else 0.0,
                "usd": round(part_usd, 2),
            })

    rows: list[dict[str, Any]] = []
    hhi = 0.0
    overlap_pct = 0.0
    overlapping_tokens: list[dict[str, Any]] = []
    class_totals: dict[str, float] = defaultdict(float)

    for leg_sym, usd_val in sorted(token_usd.items(), key=lambda x: -x[1]):
        pct = (usd_val / total_usd) * 100.0 if total_usd > 0 else 0.0
        srcs = sorted(token_sources[leg_sym], key=lambda x: -x["sharePct"])
        is_overlap = len(srcs) >= 2
        hhi += pct * pct
        asset_class = classify_asset(leg_sym)
        class_totals[asset_class] += pct
        row = {
            "symbol": leg_sym,
            "address": token_addr.get(leg_sym, ""),
            "assetClass": asset_class,
            "usd": round(usd_val, 2),
            "sharePct": round(pct, 2),
            "isOverlap": is_overlap,
            "sourceCount": len(srcs),
            "sources": srcs,
        }
        rows.append(row)
        if is_overlap:
            overlap_pct += pct
            overlapping_tokens.append(row)

    effective_assets = round(10000.0 / hhi, 2) if hhi > 0 else 0.0
    max_single = rows[0] if rows else {"symbol": "-", "sharePct": 0.0}

    return {
        "underlying": rows,
        "uniqueAssets": len(rows),
        "hhi": round(hhi, 1),
        "effectiveAssets": effective_assets,
        "maxSingleSymbol": max_single["symbol"],
        "maxSinglePct": max_single["sharePct"],
        "overlapCount": len(overlapping_tokens),
        "overlapSharePct": round(overlap_pct, 2),
        "overlappingTokens": overlapping_tokens,
        "classBreakdown": {k: round(v, 2) for k, v in sorted(class_totals.items(), key=lambda x: -x[1])},
    }


class LoomEngine:
    """High-level orchestration layer for Montra Loom."""

    def __init__(self, client: MontraClient | None = None, rpc: ElysiumRPC | None = None) -> None:
        self.client = client or MontraClient()
        self.rpc = rpc or ElysiumRPC()
        self._public_wallets_cache: tuple[float, list[dict[str, Any]]] | None = None

    def _get_curated_public_wallets(
        self,
        flagships: list[dict[str, Any]],
        pool_manager: str,
    ) -> list[dict[str, Any]]:
        """Discover real public mainnet wallets for OPTIONAL user-clicked read-only inspection."""
        now = time.monotonic()
        if self._public_wallets_cache and self._public_wallets_cache[0] > now:
            return self._public_wallets_cache[1]

        excluded = {
            pool_manager.lower(),
            "0x000000000000000000000000000000000000dead",
            "0x0000000000000000000000000000000000000000",
        }
        wallet_baskets: dict[str, list[str]] = defaultdict(list)
        wallet_tags: dict[str, str] = {}

        def _fetch_holders(comp: dict[str, Any]) -> tuple[str, list[dict[str, Any]]]:
            try:
                res = self.client.get_holders(comp["address"], limit=20)
                items = res.get("holders") if isinstance(res, dict) else res
                return comp["symbol"], list(items or [])
            except Exception:
                return comp["symbol"], []

        if flagships:
            with ThreadPoolExecutor(max_workers=min(6, len(flagships))) as pool:
                holder_batches = list(pool.map(_fetch_holders, flagships))
        else:
            holder_batches = []

        for sym, items in holder_batches:
            for row in items:
                addr = (row.get("address") or "").lower()
                if not addr or addr in excluded:
                    continue
                pct = _safe_float(row.get("sharePct") or row.get("pct"))
                bal_raw = _safe_float(row.get("shares") or row.get("balance"))
                if pct <= 0 and bal_raw <= 0 and not row.get("label"):
                    continue
                if sym not in wallet_baskets[addr]:
                    wallet_baskets[addr].append(sym)
                if row.get("label") and addr not in wallet_tags:
                    wallet_tags[addr] = str(row["label"])

        ranked = sorted(
            wallet_baskets.items(),
            key=lambda kv: (len(kv[1]), 1 if kv[0] in wallet_tags else 0),
            reverse=True,
        )
        curated: list[dict[str, Any]] = []
        for addr, syms in ranked[:4]:
            tag = wallet_tags.get(addr)
            if tag == "creator":
                label = f"Montra Creator ({len(syms)} baskets)"
            elif len(syms) >= 2:
                label = f"Multi-Basket Holder ({len(syms)} baskets)"
            else:
                label = f"Public Holder ({syms[0]})"
            curated.append({
                "address": checksum_address(addr),
                "short": f"{addr[:6]}…{addr[-4:]}",
                "label": label,
                "baskets": syms,
            })

        self._public_wallets_cache = (now + 120.0, curated)
        return curated

    def get_overview(self) -> dict[str, Any]:
        """Default unconnected landing data: real live flagships, structural overlap, market hours & registry."""
        with ThreadPoolExecutor(max_workers=2) as pool:
            f_comps = pool.submit(self.client.list_all_composites, "all")
            f_reg = pool.submit(self.rpc.get_verified_registry)
            composites = f_comps.result()
            registry = f_reg.result()

        collisions = _symbol_collision_map(composites)
        hype_usd = _compute_hype_usd(composites)
        market_hours = get_us_market_status()

        summaries = [_summarize_composite(c, collisions) for c in composites]
        flagships = [s for s in summaries if s["byMontra"]]
        flagship_by_sym = {s["symbol"]: s for s in flagships}

        # Pairwise overlap matrix across Montra flagships
        pairwise: list[dict[str, Any]] = []
        for i in range(len(flagships)):
            for j in range(i + 1, len(flagships)):
                a, b = flagships[i], flagships[j]
                legs_a = {l["symbol"]: l["weightPct"] for l in a["legs"]}
                legs_b = {l["symbol"]: l["weightPct"] for l in b["legs"]}
                shared = sorted(set(legs_a) & set(legs_b))
                if shared:
                    pairwise.append({
                        "pair": [a["symbol"], b["symbol"]],
                        "sharedTokens": [
                            {
                                "symbol": tok,
                                "weightInA": legs_a[tok],
                                "weightInB": legs_b[tok],
                                "combinedAvgPct": round((legs_a[tok] + legs_b[tok]) / 2.0, 2),
                            }
                            for tok in shared
                        ],
                    })

        # Baseline: equal-weight 25/25/25/25 across all 4 flagships
        equal_weights = {s["symbol"]: 1.0 / len(flagships) for s in flagships} if flagships else {}
        equal_baseline = _compute_exposure_metrics(equal_weights, flagship_by_sym, total_usd=1000.0)

        # Stats across entire composite ecosystem
        total_held_usd = sum(s["heldUsd"] for s in summaries)
        flagship_held_usd = sum(s["heldUsd"] for s in flagships)
        stranded_list = [s for s in summaries if s["strandedCount"] > 0]
        accruing_list = [s for s in summaries if s["rewardsInsideUsd"] > 0]

        public_wallets = self._get_curated_public_wallets(flagships, registry["poolManager"])

        return {
            "registry": registry,
            "marketHours": market_hours,
            "hypeUsd": round(hype_usd, 4),
            "ecosystem": {
                "totalComposites": len(summaries),
                "flagshipCount": len(flagships),
                "totalHeldUsd": round(total_held_usd, 2),
                "flagshipSharePct": round((flagship_held_usd / total_held_usd) * 100.0, 1)
                if total_held_usd > 0
                else 0.0,
                "strandedCount": len(stranded_list),
                "accruingRewardsCount": len(accruing_list),
                "duplicateSymbolGroups": len(collisions),
            },
            "flagships": flagships,
            "pairwiseOverlap": pairwise,
            "equalSplitBaseline": equal_baseline,
            "publicWallets": public_wallets,
            "allComposites": summaries,
        }

    def analyze_wallet(self, wallet_address: str) -> dict[str, Any]:
        """Real on-chain Multicall3 + previewRedeem look-through portfolio & overlap X-Ray."""
        norm_wallet = normalize_address(wallet_address)
        with ThreadPoolExecutor(max_workers=2) as pool:
            f_comps = pool.submit(self.client.list_all_composites, "all")
            f_reg = pool.submit(self.rpc.get_verified_registry)
            composites = f_comps.result()
            registry = f_reg.result()

        collisions = _symbol_collision_map(composites)
        hype_usd = _compute_hype_usd(composites)
        market_hours = get_us_market_status()

        by_addr = {c["address"].lower(): c for c in composites}
        all_addrs = list(by_addr.keys())
        scan = self.rpc.scan_wallet_composites(norm_wallet, all_addrs)

        positions: list[dict[str, Any]] = []
        token_totals: dict[str, dict[str, Any]] = {}
        total_portfolio_usd = 0.0
        total_rewards_usd = 0.0
        warnings: list[dict[str, str]] = []

        held_entries = [(addr, data) for addr, data in scan["holdings"].items() if addr in by_addr]

        def _enrich_position(item: tuple[str, dict[str, Any]]) -> tuple[str, dict[str, Any], dict[str, Any], dict[str, Any], dict[str, Any]]:
            comp_addr, chain_data = item
            bal_wei = chain_data["balanceWei"]
            claim_mask = int(chain_data.get("claimMask") or 0)

            def _harvest_info() -> tuple[dict[str, Any], dict[str, Any]]:
                if claim_mask <= 0:
                    return (
                        {"claimMask": 0, "safeMask": 0, "healthyBits": [], "revertingBits": []},
                        {"hasClaimableRewards": False, "safeMask": 0, "deltasWei": []},
                    )
                hc = self.rpc.check_harvest_bits(comp_addr, claim_mask)
                hd = (
                    self.rpc.check_unharvested_rewards(comp_addr, bal_wei, claim_mask, safe_mask=hc["safeMask"])
                    if hc["safeMask"] > 0
                    else {"hasClaimableRewards": False, "safeMask": 0, "deltasWei": []}
                )
                return hc, hd

            with ThreadPoolExecutor(max_workers=2) as subpool:
                f_detail = subpool.submit(self.client.get_composite, comp_addr)
                f_harv = subpool.submit(_harvest_info)
                detail = f_detail.result()
                hc, hd = f_harv.result()
            return comp_addr, chain_data, detail, hc, hd

        if held_entries:
            with ThreadPoolExecutor(max_workers=min(8, len(held_entries))) as pool:
                enriched_positions = list(pool.map(_enrich_position, held_entries))
        else:
            enriched_positions = []

        for comp_addr, chain_data, detail, harvest_check, harvest_delta in enriched_positions:
            meta = by_addr[comp_addr]
            summary = _summarize_composite(meta, collisions)

            bal_wei = chain_data["balanceWei"]
            shares = bal_wei / 1e18
            total_supply = _wei_to_float(meta.get("supply"), 18)
            ownership_pct = (shares / total_supply) * 100.0 if total_supply > 0 else 0.0

            # Match on-chain previewRedeem(balance) against recipe[] metadata
            recipe = detail.get("recipe") or []
            recipe_by_addr = {r["address"].lower(): r for r in recipe}
            onchain_assets = [a.lower() for a in chain_data.get("assets") or []]
            onchain_amounts = chain_data.get("previewAmountsWei") or []

            leg_breakdowns: list[dict[str, Any]] = []
            pos_usd_from_legs = 0.0

            if onchain_assets and len(onchain_assets) == len(onchain_amounts):
                for asset_addr, raw_amt in zip(onchain_assets, onchain_amounts):
                    rec = recipe_by_addr.get(asset_addr, {})
                    dec = int(rec.get("decimals") or 18)
                    sym = rec.get("symbol") or asset_addr[:8]
                    unit_usd = _safe_float(rec.get("usd"))
                    units = raw_amt / (10**dec)
                    val_usd = units * unit_usd
                    pos_usd_from_legs += val_usd
                    leg_breakdowns.append({
                        "address": asset_addr,
                        "symbol": sym,
                        "decimals": dec,
                        "units": round(units, 6),
                        "usd": round(val_usd, 4),
                        "assetClass": classify_asset(sym),
                        "source": "onchain_previewRedeem",
                    })
            else:
                # Fallback if previewRedeem reverted (e.g. reentrancy/broken edge case)
                pos_usd_fallback = shares * summary["navUsd"]
                pos_usd_from_legs = pos_usd_fallback
                for leg in summary["legs"]:
                    part_usd = pos_usd_fallback * (leg["weightPct"] / 100.0)
                    leg_breakdowns.append({
                        "address": leg["address"],
                        "symbol": leg["symbol"],
                        "decimals": 18,
                        "units": None,
                        "usd": round(part_usd, 4),
                        "assetClass": leg["assetClass"],
                        "source": "api_weight_fallback",
                    })

            pos_usd = pos_usd_from_legs if pos_usd_from_legs > 0 else shares * summary["navUsd"]
            pos_hype = pos_usd / hype_usd if hype_usd > 0 else 0.0
            total_portfolio_usd += pos_usd

            # Wallet's pro-rata share of rewardsInside
            pos_rewards_usd = summary["rewardsInsideUsd"] * shares
            total_rewards_usd += pos_rewards_usd

            claim_mask = int(chain_data.get("claimMask") or 0)

            # Accumulate true underlying across all positions
            for leg in leg_breakdowns:
                key = leg["symbol"]
                if key not in token_totals:
                    token_totals[key] = {
                        "symbol": key,
                        "address": leg["address"],
                        "assetClass": leg["assetClass"],
                        "units": 0.0,
                        "hasExactUnits": True,
                        "usd": 0.0,
                        "sources": [],
                    }
                if leg["units"] is None:
                    token_totals[key]["hasExactUnits"] = False
                else:
                    token_totals[key]["units"] += leg["units"]
                token_totals[key]["usd"] += leg["usd"]
                token_totals[key]["sources"].append({
                    "composite": summary["symbol"],
                    "compositeAddress": comp_addr,
                    "usd": round(leg["usd"], 2),
                })

            if summary["isHouseLookalike"]:
                warnings.append({
                    "severity": "high",
                    "title": f"Unofficial lookalike composite: {summary['symbol']} mimics Montra naming",
                    "detail": "Montra's API flags this non-official composite as mimicking Montra house branding (house=true). Always verify the contract address before buying.",
                })
            if summary["strandedCount"] > 0:
                warnings.append({
                    "severity": "high",
                    "title": f"{summary['symbol']} has permanently stranded reward legs",
                    "detail": "Its immutable claimMask missed a launch reward leg at creation. Your underlying shares can still be redeemed normally.",
                })
            if harvest_check["revertingBits"]:
                warnings.append({
                    "severity": "medium",
                    "title": f"{summary['symbol']} has a reverting harvest leg",
                    "detail": "Montra Loom automatically excludes broken bits from the Harvest transaction so healthy reward legs still clear.",
                })

            positions.append({
                "address": checksum_address(comp_addr),
                "symbol": summary["symbol"],
                "name": summary["name"],
                "byMontra": summary["byMontra"],
                "house": summary["house"],
                "isHouseLookalike": summary["isHouseLookalike"],
                "shares": round(shares, 6),
                "sharesWei": str(bal_wei),
                "ownershipPct": round(ownership_pct, 4),
                "navUsd": summary["navUsd"],
                "valueUsd": round(pos_usd, 2),
                "valueHype": round(pos_hype, 4),
                "portfolioPct": 0.0,  # filled after total sum
                "rewardsUsd": round(pos_rewards_usd, 4),
                "claimMask": claim_mask,
                "safeHarvestMask": harvest_check["safeMask"],
                "hasClaimableRewards": bool(harvest_delta["hasClaimableRewards"]),
                "canHarvest": bool(harvest_check["safeMask"] > 0 and harvest_delta["hasClaimableRewards"]),
                "hasEquityLegs": summary["hasEquityLegs"],
                "flags": summary["flags"],
                "legs": leg_breakdowns,
                "montraUrl": summary["montraUrl"],
            })

        positions.sort(key=lambda x: -x["valueUsd"])
        for p in positions:
            p["portfolioPct"] = round((p["valueUsd"] / total_portfolio_usd) * 100.0, 2) if total_portfolio_usd > 0 else 0.0

        # Build look-through underlying table + overlap & HHI metrics
        underlying: list[dict[str, Any]] = []
        overlapping_tokens: list[dict[str, Any]] = []
        hhi = 0.0
        overlap_share_pct = 0.0
        class_totals: dict[str, float] = defaultdict(float)

        for sym, row in sorted(token_totals.items(), key=lambda x: -x[1]["usd"]):
            share_pct = (row["usd"] / total_portfolio_usd) * 100.0 if total_portfolio_usd > 0 else 0.0
            hhi += share_pct * share_pct
            class_totals[row["assetClass"]] += share_pct
            for s in row["sources"]:
                s["sharePct"] = round((s["usd"] / total_portfolio_usd) * 100.0, 2) if total_portfolio_usd > 0 else 0.0
            row["sources"].sort(key=lambda x: -x["sharePct"])
            is_overlap = len(row["sources"]) >= 2
            item = {
                "symbol": sym,
                "address": checksum_address(row["address"]) if row["address"] else "",
                "assetClass": row["assetClass"],
                "units": round(row["units"], 6) if row["hasExactUnits"] else None,
                "usd": round(row["usd"], 2),
                "hype": round(row["usd"] / hype_usd, 4) if hype_usd > 0 else 0.0,
                "sharePct": round(share_pct, 2),
                "isOverlap": is_overlap,
                "sourceCount": len(row["sources"]),
                "sources": row["sources"],
            }
            underlying.append(item)
            if is_overlap:
                overlap_share_pct += share_pct
                overlapping_tokens.append(item)

        effective_assets = round(10000.0 / hhi, 2) if hhi > 0 else 0.0
        equity_pct = round(class_totals.get("US Equity / Private Tech", 0.0), 2)

        if overlapping_tokens and overlap_share_pct >= 25.0:
            top_names = " + ".join(t["symbol"] for t in overlapping_tokens[:2])
            warnings.append({
                "severity": "medium",
                "title": f"Hidden overlap: {top_names} account for {round(overlap_share_pct, 1)}% of this portfolio",
                "detail": "Multiple composites in this wallet hold the same underlying tokens. Use Mix & Zap to balance new HYPE away from doubled exposure.",
            })
        if equity_pct > 0 and not market_hours["isRegularOpen"]:
            warnings.append({
                "severity": "info",
                "title": f"{equity_pct}% of holdings are US equity-backed ({market_hours['label']})",
                "detail": market_hours["detail"],
            })

        return {
            "wallet": scan["wallet"],
            "blockNumber": scan["blockNumber"],
            "scannedComposites": scan["scannedCount"],
            "nativeHype": round(scan["nativeHype"], 4),
            "nativeHypeUsd": round(scan["nativeHype"] * hype_usd, 2),
            "hypeUsd": round(hype_usd, 4),
            "totalPortfolioUsd": round(total_portfolio_usd, 2),
            "totalPortfolioHype": round(total_portfolio_usd / hype_usd, 4) if hype_usd > 0 else 0.0,
            "totalRewardsUsd": round(total_rewards_usd, 4),
            "positionCount": len(positions),
            "uniqueUnderlying": len(underlying),
            "hhi": round(hhi, 1),
            "effectiveAssets": effective_assets,
            "overlapCount": len(overlapping_tokens),
            "overlapSharePct": round(overlap_share_pct, 2),
            "classBreakdown": {k: round(v, 2) for k, v in sorted(class_totals.items(), key=lambda x: -x[1])},
            "marketHours": market_hours,
            "registry": registry,
            "positions": positions,
            "underlying": underlying,
            "overlappingTokens": overlapping_tokens,
            "warnings": warnings,
        }

    def plan_mix(
        self,
        budget_hype: float,
        mode: str = "anti_overlap",
        custom_weights: dict[str, float] | None = None,
        wallet_address: str | None = None,
        slippage_bps: int = 150,
    ) -> dict[str, Any]:
        """Compute overlap-aware HYPE split across Montra's verified liquid flagships."""
        budget_hype = max(0.01, min(100000.0, float(budget_hype)))
        slippage_bps = max(25, min(1000, int(slippage_bps)))

        with ThreadPoolExecutor(max_workers=2) as pool:
            f_comps = pool.submit(self.client.list_all_composites, "all")
            f_reg = pool.submit(self.rpc.get_verified_registry)
            composites = f_comps.result()
            registry = f_reg.result()
        collisions = _symbol_collision_map(composites)
        hype_usd = _compute_hype_usd(composites)
        market_hours = get_us_market_status()
        budget_usd = budget_hype * hype_usd

        # Eligible: verified Montra flagships with non-stranded, trusted NAV
        flagships = [_summarize_composite(c, collisions) for c in composites if c.get("byMontra")]
        flagships.sort(key=lambda x: ["BEDROCK", "MEGACAP", "COMPUTE", "ELON"].index(x["symbol"]) if x["symbol"] in ("BEDROCK", "MEGACAP", "COMPUTE", "ELON") else 99)
        by_sym = {f["symbol"]: f for f in flagships}
        syms = [f["symbol"] for f in flagships]

        # Optional existing holdings from wallet (tracked per-basket & per-token for exact Before/After)
        existing_usd_by_token: dict[str, float] = defaultdict(float)
        existing_sources_by_token: dict[str, dict[str, float]] = defaultdict(lambda: defaultdict(float))
        existing_total_usd = 0.0
        existing_wallet_summary: dict[str, Any] | None = None

        if wallet_address and wallet_address.strip():
            w_report = self.analyze_wallet(wallet_address)
            existing_total_usd = w_report["totalPortfolioUsd"]
            for u in w_report["underlying"]:
                existing_usd_by_token[u["symbol"]] += u["usd"]
                for src in u.get("sources") or []:
                    existing_sources_by_token[u["symbol"]][src["composite"]] += float(src.get("usd") or 0.0)
            existing_wallet_summary = {
                "wallet": w_report["wallet"],
                "existingUsd": w_report["totalPortfolioUsd"],
                "beforeHhi": w_report["hhi"],
                "beforeEffectiveAssets": w_report["effectiveAssets"],
                "beforeOverlapCount": w_report["overlapCount"],
                "beforeOverlapSharePct": w_report["overlapSharePct"],
                "beforeMaxSingleSymbol": w_report["underlying"][0]["symbol"] if w_report["underlying"] else "-",
                "beforeMaxSinglePct": w_report["underlying"][0]["sharePct"] if w_report["underlying"] else 0.0,
            }

        def evaluate_weights(w_map: dict[str, float]) -> tuple[float, dict[str, Any]]:
            """Score combined portfolio (existing + new budget) by HHI, true multi-basket overlap, and class fit."""
            comb_usd: dict[str, float] = defaultdict(float, existing_usd_by_token)
            comb_baskets: dict[str, set[str]] = {
                tok: set(b_map.keys()) for tok, b_map in existing_sources_by_token.items()
            }
            new_baskets: dict[str, int] = defaultdict(int)
            new_usd: dict[str, float] = defaultdict(float)
            comb_total = existing_total_usd + budget_usd
            for sym, w in w_map.items():
                if w <= 1e-6 or sym not in by_sym:
                    continue
                alloc_usd = budget_usd * w
                for leg in by_sym[sym]["legs"]:
                    tok = leg["symbol"]
                    part = alloc_usd * (leg["weightPct"] / 100.0)
                    comb_usd[tok] += part
                    new_usd[tok] += part
                    new_baskets[tok] += 1
                    comb_baskets.setdefault(tok, set()).add(sym)

            hhi = 0.0
            crypto_pct = 0.0
            equity_pct = 0.0
            max_pct = 0.0
            comb_overlap_pct = 0.0
            new_overlap_pct = 0.0
            for tok, u_usd in comb_usd.items():
                pct = (u_usd / comb_total) * 100.0 if comb_total > 0 else 0.0
                hhi += pct * pct
                max_pct = max(max_pct, pct)
                if len(comb_baskets.get(tok, set())) >= 2:
                    comb_overlap_pct += pct
                if is_equity_symbol(tok):
                    equity_pct += pct
                else:
                    crypto_pct += pct
            for tok, n_usd in new_usd.items():
                if new_baskets[tok] >= 2 and budget_usd > 0:
                    new_overlap_pct += (n_usd / budget_usd) * 100.0
            return hhi, {
                "cryptoPct": crypto_pct,
                "equityPct": equity_pct,
                "maxPct": max_pct,
                "overlapPct": comb_overlap_pct,
                "newOverlapPct": new_overlap_pct,
            }

        # Optimize weights across the 4 flagships using a clean 5%-step simplex grid (1,771 exact points)
        chosen_weights: dict[str, float] = {}
        if mode == "custom" and custom_weights:
            raw_sum = sum(max(0.0, float(custom_weights.get(s, 0.0))) for s in syms)
            if raw_sum <= 0:
                chosen_weights = {s: 1.0 / len(syms) for s in syms}
            else:
                chosen_weights = {s: max(0.0, float(custom_weights.get(s, 0.0))) / raw_sum for s in syms}
        else:
            best_score = float("inf")
            best_w: dict[str, float] = {s: 1.0 / len(syms) for s in syms}
            steps = 20  # 5% increments -> 1,771 exact simplex points for 4 flagships
            for i in range(steps + 1):
                for j in range(steps + 1 - i):
                    for k in range(steps + 1 - i - j):
                        m = steps - i - j - k
                        cand = {
                            syms[0]: i / steps,
                            syms[1]: j / steps,
                            syms[2]: k / steps,
                            syms[3]: m / steps,
                        } if len(syms) == 4 else {s: 1.0 / len(syms) for s in syms}

                        hhi, stats = evaluate_weights(cand)
                        penalty = 0.0
                        if mode == "anti_overlap":
                            # Strictly eliminate doubled underlying exposure (0% overlap on clean splits) while minimizing HHI
                            penalty = stats["newOverlapPct"] * 35.0 + stats["overlapPct"] * 12.0
                        elif mode == "max_diversity":
                            # Pure HHI minimization across all 4 flagships
                            penalty = 0.0
                        elif mode == "balanced":
                            # Target ~50% crypto / ~50% US equities without doubling up
                            penalty = ((stats["cryptoPct"] - 50.0) ** 2) * 2.0 + stats["newOverlapPct"] * 18.0
                        elif mode == "crypto_core":
                            if stats["cryptoPct"] < 60.0:
                                penalty = ((60.0 - stats["cryptoPct"]) ** 2) * 3.0
                            penalty += stats["newOverlapPct"] * 14.0
                        elif mode == "ai_tech":
                            if stats["equityPct"] < 85.0:
                                penalty = ((85.0 - stats["equityPct"]) ** 2) * 3.0
                        # Small nudge to avoid micro 5% dust allocations if unnecessary
                        dust = sum(1 for v in cand.values() if 0 < v < 0.10) * 18.0
                        score = hhi + penalty + dust
                        if score < best_score:
                            best_score = score
                            best_w = cand
            chosen_weights = best_w

        # Metrics for new money alone, naive equal split, and combined post-rebalance portfolio
        naive_weights = {s: 1.0 / len(syms) for s in syms}
        naive_metrics = _compute_exposure_metrics(naive_weights, by_sym, total_usd=budget_usd)
        planned_new_metrics = _compute_exposure_metrics(chosen_weights, by_sym, total_usd=budget_usd)

        # Combined after-purchase underlying (true per-basket union of existing wallet + planned new split)
        combined_rows: list[dict[str, Any]] = []
        comb_map: dict[str, dict[str, Any]] = {}
        comb_total = existing_total_usd + budget_usd
        for tok, b_map in existing_sources_by_token.items():
            comb_map[tok] = {
                "symbol": tok,
                "assetClass": classify_asset(tok),
                "existingUsd": sum(b_map.values()),
                "addedUsd": 0.0,
                "baskets": defaultdict(float, b_map),
            }
        for sym, w in chosen_weights.items():
            if w <= 1e-6 or sym not in by_sym:
                continue
            alloc_usd = budget_usd * w
            for leg in by_sym[sym]["legs"]:
                tok = leg["symbol"]
                part = alloc_usd * (leg["weightPct"] / 100.0)
                if tok not in comb_map:
                    comb_map[tok] = {
                        "symbol": tok,
                        "assetClass": leg["assetClass"],
                        "existingUsd": 0.0,
                        "addedUsd": 0.0,
                        "baskets": defaultdict(float),
                    }
                comb_map[tok]["addedUsd"] += part
                comb_map[tok]["baskets"][sym] += part

        comb_hhi = 0.0
        comb_overlap_pct = 0.0
        comb_overlap_count = 0
        comb_basket_totals: dict[str, float] = defaultdict(float)
        for tok, row in sorted(comb_map.items(), key=lambda x: -(x[1]["existingUsd"] + x[1]["addedUsd"])):
            tot_u = row["existingUsd"] + row["addedUsd"]
            pct = (tot_u / comb_total) * 100.0 if comb_total > 0 else 0.0
            comb_hhi += pct * pct
            srcs = []
            for b_sym, b_usd in sorted(row["baskets"].items(), key=lambda x: -x[1]):
                if b_usd <= 1e-6:
                    continue
                comb_basket_totals[b_sym] += b_usd
                srcs.append({
                    "composite": b_sym,
                    "usd": round(b_usd, 2),
                    "sharePct": round((b_usd / comb_total) * 100.0, 2) if comb_total > 0 else 0.0,
                })
            is_ov = len(srcs) >= 2
            if is_ov:
                comb_overlap_pct += pct
                comb_overlap_count += 1
            combined_rows.append({
                "symbol": tok,
                "assetClass": row["assetClass"],
                "existingUsd": round(row["existingUsd"], 2),
                "addedUsd": round(row["addedUsd"], 2),
                "usd": round(tot_u, 2),
                "totalUsd": round(tot_u, 2),
                "sharePct": round(pct, 2),
                "isOverlap": is_ov,
                "sourceCount": len(srcs),
                "sources": srcs,
            })

        comb_top = combined_rows[0] if combined_rows else {"symbol": "-", "sharePct": 0.0}
        comb_baskets_summary = [
            {
                "symbol": b_sym,
                "usd": round(b_usd, 2),
                "weightPct": round((b_usd / comb_total) * 100.0, 1) if comb_total > 0 else 0.0,
            }
            for b_sym, b_usd in sorted(comb_basket_totals.items(), key=lambda x: -x[1])
        ]

        # Build execution legs per recommended flagship + proactive size/slippage warnings
        allocations: list[dict[str, Any]] = []
        size_warnings: list[str] = []
        for sym in syms:
            w = chosen_weights.get(sym, 0.0)
            comp = by_sym[sym]
            alloc_hype = budget_hype * w
            alloc_usd = budget_usd * w
            est_shares = (alloc_hype / comp["navHype"]) if (comp["navHype"] > 0 and alloc_hype > 0) else 0.0

            prem = comp["premiumBps"]
            depth = comp["depthHype"]
            size_warn = None
            if alloc_hype >= 15.0:
                size_warn = f"{sym} ({alloc_hype:.1f} HYPE) is large for underlying Uniswap v4 leg liquidity — expect higher price impact; consider >= 2.5%–5% slippage or smaller tranches."
                size_warnings.append(size_warn)
            elif alloc_hype > 0 and depth > 0 and alloc_hype > depth * 1.5 and alloc_hype >= 6.0:
                size_warn = f"{sym} ({alloc_hype:.1f} HYPE) exceeds pool depth ({depth:.1f} HYPE); Zap In will verify exact leg slippage via live simulation."

            if alloc_hype <= 0:
                route_rec = "Skip (0%)"
                route_reason = "Omitted to prevent doubling exposure to already-covered stocks."
            elif comp["inKindOnly"] or depth < max(1.0, alloc_hype * 0.8):
                route_rec = "Zap In (Official CompositeZapV3)"
                route_reason = f"Pool depth ({depth:.2f} HYPE) is tight for this size; minting directly via CompositeZapV3 avoids pool impact."
            elif prem is not None and prem <= 20.0:
                route_rec = "Uniswap v4 Pool (or Zap In)"
                route_reason = f"Pool trades at {prem:+.0f} bps vs NAV with {depth:.2f} HYPE depth — favorable secondary market price."
            else:
                route_rec = "Zap In (Official CompositeZapV3)"
                prem_txt = f"{prem:+.0f} bps" if prem is not None else "above NAV"
                route_reason = f"Pool trades {prem_txt} vs basket NAV — minting via CompositeZapV3 avoids paying pool premium."

            allocations.append({
                "symbol": sym,
                "name": comp["name"],
                "address": checksum_address(comp["address"]),
                "weightPct": round(w * 100.0, 1),
                "allocationHype": round(alloc_hype, 6),
                "allocationUsd": round(alloc_usd, 4),
                "navHype": comp["navHype"],
                "navUsd": comp["navUsd"],
                "estimatedShares": round(est_shares, 6),
                "premiumBps": prem,
                "depthHype": depth,
                "hasEquityLegs": comp["hasEquityLegs"],
                "routeRecommendation": route_rec,
                "routeReason": route_reason,
                "sizeWarning": size_warn,
                "montraUrl": comp["montraUrl"],
                "legs": comp["legs"],
            })

        return {
            "mode": mode,
            "budgetHype": round(budget_hype, 6),
            "budgetUsd": round(budget_usd, 4),
            "hypeUsd": round(hype_usd, 4),
            "slippageBps": slippage_bps,
            "marketHours": market_hours,
            "registry": registry,
            "existingWallet": existing_wallet_summary,
            "sizeWarnings": size_warnings,
            "allocations": allocations,
            "plannedExposure": planned_new_metrics,
            "combinedExposure": {
                "totalUsd": round(comb_total, 2),
                "hhi": round(comb_hhi, 1),
                "effectiveAssets": round(10000.0 / comb_hhi, 2) if comb_hhi > 0 else 0.0,
                "overlapCount": comb_overlap_count,
                "overlapSharePct": round(comb_overlap_pct, 2),
                "maxSingleSymbol": comb_top["symbol"],
                "maxSinglePct": comb_top["sharePct"],
                "baskets": comb_baskets_summary,
                "underlying": combined_rows,
            },
            "comparisonVsNaive": {
                "naiveHhi": naive_metrics["hhi"],
                "plannedHhi": planned_new_metrics["hhi"],
                "hhiImprovement": round(naive_metrics["hhi"] - planned_new_metrics["hhi"], 1),
                "naiveOverlapSharePct": naive_metrics["overlapSharePct"],
                "plannedOverlapSharePct": planned_new_metrics["overlapSharePct"],
                "naiveMaxSingleSymbol": naive_metrics["maxSingleSymbol"],
                "naiveMaxSinglePct": naive_metrics["maxSinglePct"],
                "plannedMaxSingleSymbol": planned_new_metrics["maxSingleSymbol"],
                "plannedMaxSinglePct": planned_new_metrics["maxSinglePct"],
            },
        }

    # --- Official Verified Montra Transaction Calldata Builders (With Live Simulation & Montra Gas) ---

    def _require_verified_registry(self) -> dict[str, Any]:
        """Refuse to build or simulate any transaction if live Registry verification failed or returned 0x0."""
        registry = self.rpc.get_verified_registry()
        if (
            not registry.get("verifiedOnChain")
            or normalize_address(registry.get("compositeFactory") or "") in BURN_SENTINEL_ADDRESSES
            or normalize_address(registry.get("compositeZap") or "") in BURN_SENTINEL_ADDRESSES
        ):
            raise ValueError(
                "Montra Registry on-chain verification failed (official contract addresses unavailable). "
                "Refusing to build transaction."
            )
        return registry

    def build_harvest_tx(self, composite_address: str, sender_address: str | None = None) -> dict[str, Any]:
        """Build verified Composite.harvest(safeMask) calldata with per-bit revert protection & live simulation."""
        registry = self._require_verified_registry()
        norm = normalize_address(composite_address)
        with ThreadPoolExecutor(max_workers=2) as pool:
            f_valid = pool.submit(self.rpc.verify_is_composite, registry["compositeFactory"], norm)
            f_detail = pool.submit(self.client.get_composite, norm)
            if not f_valid.result():
                raise ValueError("Target address is not a verified Montra Composite in CompositeFactory.")
            detail = f_detail.result()

        claim_mask = int(detail.get("claimMask") or 0)
        if claim_mask == 0:
            raise ValueError(f"{detail.get('symbol', 'This composite')} has no claimable launch reward legs (claimMask = 0).")

        bit_check = self.rpc.check_harvest_bits(norm, claim_mask)
        if bit_check["safeMask"] == 0:
            raise ValueError("All claimMask bits currently revert on-chain; harvesting is paused to protect gas.")

        calldata = encode_harvest(bit_check["safeMask"])
        norm_sender = normalize_address(sender_address) if sender_address else None
        sim = self.rpc.simulate_tx(
            to=norm,
            data=calldata,
            value_wei=0,
            sender=norm_sender,
            require_sender_for_route=False,
            gas_price_wei=registry.get("gasPriceWei"),
        )
        val_info = detail.get("value") or {}
        hype_usd = (_safe_float(val_info.get("usd")) / _safe_float(val_info.get("hype"))) if _safe_float(val_info.get("hype")) > 0 else 0.0
        est_gas_hype = sim.get("estGasCostHype")
        est_gas_usd = round(est_gas_hype * hype_usd, 4) if (est_gas_hype is not None and hype_usd > 0) else None

        return {
            "action": "harvest",
            "signable": bool(norm_sender and sim["ok"]),
            "builtAt": int(time.time()),
            "chainId": registry["chainId"],
            "to": checksum_address(norm),
            "recipient": checksum_address(norm_sender) if norm_sender else None,
            "sender": checksum_address(norm_sender) if norm_sender else None,
            "value": "0x0",
            "data": calldata if norm_sender else None,
            "calldataBytes": (len(calldata) - 2) // 2,
            "estimatedGas": sim["estimatedGas"],
            "gasLimit": sim["gasLimit"],
            "gasLimitDec": sim["gasLimitDec"],
            "gasPriceGwei": sim.get("gasPriceGwei") or registry.get("gasPriceGwei"),
            "estGasCostHype": est_gas_hype,
            "estGasCostUsd": est_gas_usd,
            "simulation": sim,
            "verifiedContract": True,
            "contractLabel": f"Official Montra Composite ({detail.get('symbol')})",
            "registryProof": registry["registry"],
            "composite": checksum_address(norm),
            "symbol": detail.get("symbol"),
            "safeMask": bit_check["safeMask"],
            "healthyBits": bit_check["healthyBits"],
            "revertingBits": bit_check["revertingBits"],
            "summary": f"Harvest healthy launch rewards inside {detail.get('symbol')} (mask {bit_check['safeMask']}).",
            "warnings": (
                ["Skipped reverting reward legs so healthy legs still succeed."]
                if bit_check["revertingBits"]
                else []
            ),
        }

    def build_redeem_tx(
        self,
        composite_address: str,
        wallet_address: str,
        shares_pct: float = 100.0,
        slippage_bps: int = 100,
    ) -> dict[str, Any]:
        """Build verified Composite.redeem(shares, to, 0, minOut) calldata with live sender simulation & atomic harvest check."""
        registry = self._require_verified_registry()
        norm_comp = normalize_address(composite_address)
        norm_wallet = normalize_address(wallet_address)
        if norm_wallet in BURN_SENTINEL_ADDRESSES:
            raise ValueError("Cannot redeem to a burn or zero address.")

        shares_pct = max(1.0, min(100.0, float(shares_pct)))
        slippage_bps = max(10, min(1000, int(slippage_bps)))

        with ThreadPoolExecutor(max_workers=3) as pool:
            f_valid = pool.submit(self.rpc.verify_is_composite, registry["compositeFactory"], norm_comp)
            f_scan = pool.submit(self.rpc.scan_wallet_composites, norm_wallet, [norm_comp])
            f_detail = pool.submit(self.client.get_composite, norm_comp)
            if not f_valid.result():
                raise ValueError("Target address is not a verified Montra Composite in CompositeFactory.")
            scan = f_scan.result()
            detail = f_detail.result()

        holding = scan["holdings"].get(norm_comp)
        if not holding or holding["balanceWei"] <= 0:
            raise ValueError("Wallet holds 0 shares of this composite on Elysium Mainnet.")

        full_bal = holding["balanceWei"]
        shares_wei = full_bal if shares_pct >= 99.999 else int((full_bal * int(round(shares_pct * 100))) // 10000)
        if shares_wei <= 0:
            raise ValueError("Redeem amount is too small.")

        # Query exact on-chain previewRedeem(shares_wei) & assets()
        mc = self.rpc.aggregate3([
            (norm_comp, False, encode_preview_redeem(shares_wei)),
            (norm_comp, False, SEL_ASSETS),
        ])
        expected_amounts = decode_uint256_array(mc[0][1])
        assets = [a.lower() for a in decode_address_array(mc[1][1])]
        if not expected_amounts or len(expected_amounts) != len(assets):
            raise ValueError("On-chain previewRedeem did not return asset outputs.")

        min_out = [int((amt * (10000 - slippage_bps)) // 10000) for amt in expected_amounts]
        calldata = encode_redeem(shares_wei, norm_wallet, 0, min_out)

        rec_map = {r["address"].lower(): r for r in (detail.get("recipe") or [])}
        human_outputs = []
        for asset_addr, exp_amt, min_amt in zip(assets, expected_amounts, min_out):
            rec = rec_map.get(asset_addr, {})
            dec = int(rec.get("decimals") or 18)
            sym = rec.get("symbol") or asset_addr[:8]
            human_outputs.append({
                "symbol": sym,
                "address": checksum_address(asset_addr),
                "expectedUnits": round(exp_amt / (10**dec), 6),
                "minUnits": round(min_amt / (10**dec), 6),
                "usd": round((exp_amt / (10**dec)) * _safe_float(rec.get("usd")), 2),
            })

        claim_mask = int(detail.get("claimMask") or 0)
        with ThreadPoolExecutor(max_workers=2) as pool:
            f_sim = pool.submit(
                self.rpc.simulate_tx,
                norm_comp,
                calldata,
                0,
                norm_wallet,
                None,
                False,
                True,
                registry.get("gasPriceWei"),
            )
            f_harv = pool.submit(self.rpc.check_unharvested_rewards, norm_comp, shares_wei, claim_mask)
            sim = f_sim.result()
            harvest_delta = f_harv.result()

        rewards_inside = detail.get("rewardsInside") or []
        rewards_usd = round(sum(_safe_float(r.get("usd")) for r in rewards_inside), 4)
        has_unharvested = bool(harvest_delta["hasClaimableRewards"])
        can_harvest_first = bool(has_unharvested and harvest_delta["safeMask"] > 0)

        val_info = detail.get("value") or {}
        hype_usd = (_safe_float(val_info.get("usd")) / _safe_float(val_info.get("hype"))) if _safe_float(val_info.get("hype")) > 0 else 0.0
        est_gas_hype = sim.get("estGasCostHype")
        est_gas_usd = round(est_gas_hype * hype_usd, 4) if (est_gas_hype is not None and hype_usd > 0) else None

        warnings: list[str] = []
        if has_unharvested:
            warnings.append(
                f"Harvest before redeeming: {detail.get('symbol')} has live claimable rewards that increase your previewRedeem output. "
                "Any unharvested rewards when you redeem go to remaining holders."
            )
        warnings.append("Redeeming sends WHYPE (wrapped HYPE) and underlying ERC-20 tokens directly to your wallet.")

        return {
            "action": "redeem",
            "signable": bool(sim["ok"]),
            "builtAt": int(time.time()),
            "chainId": registry["chainId"],
            "to": checksum_address(norm_comp),
            "recipient": checksum_address(norm_wallet),
            "wallet": checksum_address(norm_wallet),
            "sender": checksum_address(norm_wallet),
            "composite": checksum_address(norm_comp),
            "symbol": detail.get("symbol"),
            "value": "0x0",
            "data": calldata,
            "calldataBytes": (len(calldata) - 2) // 2,
            "estimatedGas": sim["estimatedGas"],
            "gasLimit": sim["gasLimit"],
            "gasLimitDec": sim["gasLimitDec"],
            "gasPriceGwei": sim.get("gasPriceGwei") or registry.get("gasPriceGwei"),
            "estGasCostHype": est_gas_hype,
            "estGasCostUsd": est_gas_usd,
            "simulation": sim,
            "hasUnharvestedRewards": has_unharvested,
            "canHarvestFirst": can_harvest_first,
            "rewardsInsideUsd": rewards_usd,
            "verifiedContract": True,
            "contractLabel": f"Official Montra Composite ({detail.get('symbol')})",
            "registryProof": registry["registry"],
            "shares": round(shares_wei / 1e18, 6),
            "sharesWei": str(shares_wei),
            "slippageBps": slippage_bps,
            "expectedOutputs": human_outputs,
            "summary": f"Redeem {shares_wei / 1e18:.4f} {detail.get('symbol')} in-kind into {len(human_outputs)} underlying tokens (pays WHYPE, never native HYPE).",
            "warnings": warnings,
        }

    def build_zap_in_tx(
        self,
        composite_address: str,
        recipient_address: str | None,
        hype_amount: float,
        slippage_bps: int = 150,
        sender_address: str | None = None,
    ) -> dict[str, Any]:
        """Build & live-simulate verified CompositeZapV3.zapIn(Buy). Preview mode never returns signable calldata."""
        registry = self._require_verified_registry()
        norm_comp = normalize_address(composite_address)

        is_preview = recipient_address is None or not str(recipient_address).strip()
        if is_preview:
            norm_to = SIMULATION_DUMMY_RECIPIENT
            norm_sender = None
        else:
            norm_to = normalize_address(recipient_address)
            if norm_to in BURN_SENTINEL_ADDRESSES:
                raise ValueError("Refusing to build Zap calldata for a zero or burn recipient address. Connect a real wallet.")
            norm_sender = normalize_address(sender_address) if sender_address else norm_to

        hype_amount = max(0.001, min(50000.0, float(hype_amount)))
        slippage_bps = max(50, min(1000, int(slippage_bps)))

        with ThreadPoolExecutor(max_workers=3) as pool:
            f_valid = pool.submit(self.rpc.verify_is_composite, registry["compositeFactory"], norm_comp)
            f_detail = pool.submit(self.client.get_composite, norm_comp)
            f_assets = pool.submit(self.rpc.aggregate3, [(norm_comp, False, SEL_ASSETS)])
            if not f_valid.result():
                raise ValueError("Target address is not a verified Montra Composite in CompositeFactory.")
            detail = f_detail.result()
            mc = f_assets.result()

        if detail.get("inKindOnly"):
            raise ValueError(f"{detail.get('symbol')} is in-kind only and cannot be zapped with HYPE.")

        val_info = detail.get("value") or {}
        nav_hype = _safe_float(val_info.get("hype"))
        nav_usd = _safe_float(val_info.get("usd"))
        hype_usd = (nav_usd / nav_hype) if (nav_usd > 0 and nav_hype > 0) else 0.0
        if nav_hype <= 0:
            raise ValueError("Composite NAV in HYPE is unavailable.")

        # Read exact on-chain assets() order so routes[i] and maxSpend[i] align 100% with contract
        onchain_assets = [a.lower() for a in decode_address_array(mc[0][1])]
        rec_map = {r["address"].lower(): r for r in (detail.get("recipe") or [])}
        leg_weight_map = {l["address"].lower(): _safe_float(l.get("weightBps")) / 10000.0 for l in (detail.get("legs") or [])}

        # Target shares so total expected spend ~ hype_amount; msg.value matches user's exact slippage bps
        target_shares = hype_amount / nav_hype
        shares_wei = max(10**10, int(target_shares * 1e18))

        # Build routes & NAV estimates first, then quote live on-chain leg costs before applying user slippage_bps
        routes: list[list[dict[str, Any]]] = []
        nav_est_hype: list[float] = []
        leg_weights_pct: list[float] = []
        hop_descs: list[str] = []
        leg_symbols: list[str] = []
        quote_max_spend: list[int] = []

        for asset_addr in onchain_assets:
            rec = rec_map.get(asset_addr)
            if not rec:
                raise ValueError(f"Missing route metadata for leg {asset_addr}.")
            w_frac = leg_weight_map.get(asset_addr, 1.0 / max(1, len(onchain_assets)))
            leg_est = hype_amount * w_frac
            nav_est_hype.append(leg_est)
            leg_weights_pct.append(round(w_frac * 100.0, 2))
            leg_sym = rec.get("symbol") or asset_addr[:8]
            leg_symbols.append(leg_sym)
            # Guarded quote-only cap (+15% max leg deviation above NAV, min 0.001 HYPE) to read live pool cost while blocking manipulated pools
            quote_max_spend.append(max(int(math.ceil(leg_est * 1.15 * 1e18)), 10**15))

            if asset_addr == WHYPE_ADDRESS.lower():
                routes.append([])
                hop_descs.append("Direct HYPE → WHYPE wrap")
            else:
                hops = (rec.get("route") or {}).get("hops") or []
                if not hops:
                    raise ValueError(f"No live PoolKey route available for {leg_sym}.")
                routes.append([
                    {
                        "currency0": h["currency0"],
                        "currency1": h["currency1"],
                        "fee": int(h["fee"]),
                        "tickSpacing": int(h["tickSpacing"]),
                        "hooks": h["hooks"],
                    }
                    for h in hops
                ])
                hop_descs.append(f"{len(hops)}-hop Uniswap v4 route")

        now_ts = int(time.time())
        deadline = now_ts + 600  # 10 minutes
        slip_mult = 1.0 + (slippage_bps / 10000.0)

        # Pass 1: Live on-chain pool quote via eth_call so per-leg maxSpend tracks live pool prices, not stale NAV weights
        quoted_legs_wei: list[int] | None = None
        try:
            quote_calldata = encode_zap_in(
                composite=norm_comp,
                shares_wei=shares_wei,
                routes=routes,
                max_spend=quote_max_spend,
                to=SIMULATION_DUMMY_RECIPIENT,
                deadline=deadline,
            )
            q_hex = self.rpc.call(
                "eth_call",
                [
                    {
                        "to": registry["compositeZap"],
                        "data": quote_calldata,
                        "value": hex(sum(quote_max_spend)),
                    },
                    "latest",
                ],
            )
            if q_hex and q_hex.startswith("0x") and len(q_hex) > 10:
                parsed = decode_uint256_array(bytes.fromhex(q_hex[2:]))
                if len(parsed) == len(onchain_assets) and sum(parsed) > 0:
                    quoted_legs_wei = parsed
        except Exception:
            quoted_legs_wei = None

        max_spend: list[int] = []
        route_summary: list[dict[str, Any]] = []
        for idx, asset_addr in enumerate(onchain_assets):
            leg_est = nav_est_hype[idx]
            if quoted_legs_wei is not None:
                base_wei = quoted_legs_wei[idx]
                leg_max_wei = int(math.ceil(base_wei * slip_mult)) + 10**11
            else:
                # Fallback when live quote itself reverts (e.g., PartialFill): Pass 2 returns exact decoded revert
                leg_max_wei = int(math.ceil(leg_est * slip_mult * 1e18)) + 10**11
            max_spend.append(leg_max_wei)
            route_summary.append({
                "symbol": leg_symbols[idx],
                "weightPct": leg_weights_pct[idx],
                "estHype": round(leg_est, 6),
                "simulatedHype": round(quoted_legs_wei[idx] / 1e18, 6) if quoted_legs_wei is not None else None,
                "maxHype": round(leg_max_wei / 1e18, 6),
                "route": hop_descs[idx],
            })

        total_value_wei = sum(max_spend)
        calldata = encode_zap_in(
            composite=norm_comp,
            shares_wei=shares_wei,
            routes=routes,
            max_spend=max_spend,
            to=norm_to,
            deadline=deadline,
        )

        # Pass 2: Live on-chain eth_call + eth_estimateGas (+ sender balance check) on the EXACT final calldata
        sim = self.rpc.simulate_tx(
            to=registry["compositeZap"],
            data=calldata,
            value_wei=total_value_wei,
            sender=norm_sender,
            leg_symbols=leg_symbols,
            decode_zap_spend=True,
            require_sender_for_route=False,
            gas_price_wei=registry.get("gasPriceWei"),
        )

        spent_legs = sim.get("spentPerLegWei") or []
        if len(spent_legs) == len(route_summary):
            for row, s_wei in zip(route_summary, spent_legs):
                row["simulatedHype"] = round(s_wei / 1e18, 6)

        ref_base_wei = sum(spent_legs) if (spent_legs and sum(spent_legs) > 0) else (sum(quoted_legs_wei) if quoted_legs_wei else int(hype_amount * 1e18))
        effective_cap_pct = round(((total_value_wei / ref_base_wei) - 1.0) * 100.0, 2) if ref_base_wei > 0 else round(slippage_bps / 100.0, 2)

        simulated_cost_hype = sim.get("spentTotalHype")
        display_cost_hype = round(simulated_cost_hype, 6) if simulated_cost_hype is not None else round(hype_amount, 6)
        cost_delta_pct = round(((display_cost_hype - hype_amount) / hype_amount) * 100.0, 2) if hype_amount > 0 else 0.0
        est_gas_hype = sim.get("estGasCostHype")
        est_gas_usd = round(est_gas_hype * hype_usd, 4) if (est_gas_hype is not None and hype_usd > 0) else None
        gas_to_value_pct = (
            round((est_gas_hype / display_cost_hype) * 100.0, 1)
            if (est_gas_hype is not None and display_cost_hype > 0)
            else None
        )

        market_hours = get_us_market_status()
        has_eq = any(is_equity_symbol(r["symbol"]) for r in route_summary)

        warnings: list[str] = []
        if not is_preview:
            warnings.append(
                f"Unspent HYPE above actual leg execution cost is automatically refunded by CompositeZapV3 to {checksum_address(norm_to)[:10]}…."
            )
        if simulated_cost_hype is not None and cost_delta_pct >= 3.0:
            warnings.append(
                f"Pool price above NAV: live Uniswap v4 execution ({display_cost_hype:.4f} HYPE) is +{cost_delta_pct:.2f}% above basket NAV "
                f"({hype_amount:.4f} HYPE) due to price impact or pool spread. Consider a smaller tranche or waiting for tighter pools."
            )
        if est_gas_hype is not None and display_cost_hype > 0:
            gas_usd_str = f" (≈ ${est_gas_usd:.3f})" if est_gas_usd is not None else ""
            if est_gas_hype >= display_cost_hype:
                warnings.append(
                    f"Gas exceeds zap value: estimated network gas (~{est_gas_hype:.5f} HYPE{gas_usd_str}) is larger than this {display_cost_hype:.4f} HYPE zap. Consider a larger allocation."
                )
            elif gas_to_value_pct is not None and gas_to_value_pct >= 15.0:
                warnings.append(
                    f"High gas overhead: estimated network gas (~{est_gas_hype:.5f} HYPE{gas_usd_str}) is ~{gas_to_value_pct:.0f}% of this zap size. Consider a larger allocation."
                )
        if has_eq and not market_hours["isRegularOpen"]:
            warnings.append(f"{market_hours['label']}: consider using >= 2.5% slippage buffer or waiting for regular US market hours.")

        return {
            "action": "zapIn",
            "previewOnly": is_preview,
            "signable": bool((not is_preview) and sim["ok"]),
            "builtAt": now_ts,
            "chainId": registry["chainId"],
            "to": registry["compositeZap"],
            "recipient": None if is_preview else checksum_address(norm_to),
            "sender": None if is_preview else checksum_address(norm_sender),
            "value": hex(total_value_wei),
            "valueHype": round(total_value_wei / 1e18, 6),
            "estCostHype": round(hype_amount, 6),
            "simulatedCostHype": display_cost_hype,
            "costDeltaPct": cost_delta_pct,
            # NEVER return signable calldata in preview mode!
            "data": None if is_preview else calldata,
            "calldataBytes": (len(calldata) - 2) // 2,
            "estimatedGas": sim["estimatedGas"],
            "gasLimit": sim["gasLimit"],
            "gasLimitDec": sim["gasLimitDec"],
            "gasPriceGwei": sim.get("gasPriceGwei") or registry.get("gasPriceGwei"),
            "estGasCostHype": est_gas_hype,
            "estGasCostUsd": est_gas_usd,
            "gasToValuePct": gas_to_value_pct,
            "simulation": sim,
            "verifiedContract": True,
            "contractLabel": "Official Montra CompositeZapV3",
            "registryProof": registry["registry"],
            "composite": checksum_address(norm_comp),
            "symbol": detail.get("symbol"),
            "shares": round(shares_wei / 1e18, 6),
            "sharesWei": str(shares_wei),
            "slippageBps": slippage_bps,
            "effectiveCapPct": effective_cap_pct,
            "quotedFromPool": quoted_legs_wei is not None,
            "deadline": deadline,
            "legs": route_summary,
            "summary": f"Mint {shares_wei / 1e18:.4f} {detail.get('symbol')} via official CompositeZapV3 (sim. {display_cost_hype:.4f} HYPE, max cap {total_value_wei / 1e18:.4f} HYPE).",
            "warnings": warnings,
        }

    def build_zap_out_tx(
        self,
        composite_address: str,
        wallet_address: str,
        shares_pct: float = 100.0,
        slippage_bps: int = 150,
    ) -> dict[str, Any]:
        """Build & live-simulate CompositeZapV3.zapOut(Sell) (or exact ERC20.approve first when allowance < shares)."""
        registry = self._require_verified_registry()
        norm_comp = normalize_address(composite_address)
        norm_wallet = normalize_address(wallet_address)
        if norm_wallet in BURN_SENTINEL_ADDRESSES:
            raise ValueError("Cannot sell composite shares for a zero or burn wallet address.")

        shares_pct = max(1.0, min(100.0, float(shares_pct)))
        slippage_bps = max(50, min(1000, int(slippage_bps)))
        zap_addr = registry["compositeZap"]

        with ThreadPoolExecutor(max_workers=3) as pool:
            f_valid = pool.submit(self.rpc.verify_is_composite, registry["compositeFactory"], norm_comp)
            f_scan = pool.submit(self.rpc.scan_wallet_composites, norm_wallet, [norm_comp])
            f_detail = pool.submit(self.client.get_composite, norm_comp)
            if not f_valid.result():
                raise ValueError("Target address is not a verified Montra Composite in CompositeFactory.")
            scan = f_scan.result()
            detail = f_detail.result()

        if detail.get("inKindOnly"):
            raise ValueError(f"{detail.get('symbol')} is in-kind only — use Redeem in-kind instead of Sell to HYPE.")

        holding = scan["holdings"].get(norm_comp)
        if not holding or holding["balanceWei"] <= 0:
            raise ValueError("Wallet holds 0 shares of this composite on Elysium Mainnet.")

        full_bal = holding["balanceWei"]
        shares_wei = full_bal if shares_pct >= 99.999 else int((full_bal * int(round(shares_pct * 100))) // 10000)
        if shares_wei <= 0:
            raise ValueError("Sell amount is too small.")

        # Query exact on-chain previewRedeem(shares_wei), assets(), and live ERC-20 allowance(wallet, compositeZap)
        mc = self.rpc.aggregate3([
            (norm_comp, False, encode_preview_redeem(shares_wei)),
            (norm_comp, False, SEL_ASSETS),
            (norm_comp, False, encode_allowance(norm_wallet, zap_addr)),
        ])
        min_assets = decode_uint256_array(mc[0][1])
        onchain_assets = [a.lower() for a in decode_address_array(mc[1][1])]
        live_allowance_wei = int.from_bytes(mc[2][1][:32], "big") if len(mc[2][1]) >= 32 else 0
        if not min_assets or len(min_assets) != len(onchain_assets):
            raise ValueError("On-chain previewRedeem did not return asset outputs.")

        needs_approval = live_allowance_wei < shares_wei
        rec_map = {r["address"].lower(): r for r in (detail.get("recipe") or [])}
        routes: list[list[dict[str, Any]]] = []
        leg_symbols: list[str] = []
        leg_decimals: list[int] = []
        hop_descs: list[str] = []
        in_kind_legs: list[str] = []

        for asset_addr in onchain_assets:
            rec = rec_map.get(asset_addr, {})
            sym = rec.get("symbol") or asset_addr[:8]
            dec = int(rec.get("decimals") or 18)
            leg_symbols.append(sym)
            leg_decimals.append(dec)
            if asset_addr == WHYPE_ADDRESS.lower():
                routes.append([])
                hop_descs.append("Direct WHYPE → HYPE unwrap")
            else:
                hops = (rec.get("route") or {}).get("hops") or []
                if hops:
                    routes.append([
                        {
                            "currency0": h["currency0"],
                            "currency1": h["currency1"],
                            "fee": int(h["fee"]),
                            "tickSpacing": int(h["tickSpacing"]),
                            "hooks": h["hooks"],
                        }
                        for h in hops
                    ])
                    hop_descs.append(f"{len(hops)}-hop Uniswap v4 → HYPE")
                else:
                    routes.append([])
                    hop_descs.append("Returned in-kind (no HYPE pool)")
                    in_kind_legs.append(sym)

        now_ts = int(time.time())
        deadline = now_ts + 600
        allowance_slot = oz_erc7201_allowance_slot(norm_wallet, zap_addr)
        state_override = {norm_comp: {"stateDiff": {allowance_slot: "0x" + hex(shares_wei)[2:].zfill(64)}}}

        # Pass 1: Live on-chain zapOut quote (with allowance override if not yet approved) + atomic harvest check in parallel
        quote_cd = encode_zap_out(
            composite=norm_comp,
            shares_wei=shares_wei,
            skip_mask=0,
            min_assets=min_assets,
            routes=routes,
            min_out=[0] * len(onchain_assets),
            to=norm_wallet,
            deadline=deadline,
        )

        def _run_quote() -> tuple[list[int] | None, list[int] | None, dict[str, Any] | None]:
            try:
                if needs_approval:
                    q_hex = self.rpc.call_public_override(
                        "eth_call",
                        [{"from": norm_wallet, "to": zap_addr, "data": quote_cd}, "latest", state_override],
                    )
                else:
                    q_hex = self.rpc.call(
                        "eth_call",
                        [{"from": norm_wallet, "to": zap_addr, "data": quote_cd}, "latest"],
                    )
                amts, outs = decode_zap_out_result(q_hex)
                if len(outs) == len(onchain_assets):
                    return amts, outs, None
                return None, None, {"code": "EmptyQuote", "message": "Live zapOut quote returned empty outputs."}
            except ElysiumRPCError as exc:
                return None, None, decode_revert_error(exc.rpc_error, leg_symbols=leg_symbols)

        claim_mask = int(detail.get("claimMask") or 0)
        with ThreadPoolExecutor(max_workers=2) as pool:
            f_quote = pool.submit(_run_quote)
            f_harv = pool.submit(self.rpc.check_unharvested_rewards, norm_comp, shares_wei, claim_mask)
            redeemed_amts, quoted_outs_wei, quote_err = f_quote.result()
            harvest_delta = f_harv.result()

        val_info = detail.get("value") or {}
        nav_hype = _safe_float(val_info.get("hype"))
        nav_usd = _safe_float(val_info.get("usd"))
        hype_usd = (nav_usd / nav_hype) if (nav_usd > 0 and nav_hype > 0) else 0.0
        nav_value_hype = (shares_wei / 1e18) * nav_hype if nav_hype > 0 else 0.0

        # Compute per-leg minOut[] per official Montra /docs/integrate:
        # WHYPE unwraps 1:1 -> minAssets[i]; empty non-WHYPE route -> 0 (in-kind); routed -> quoted_out * (1 - slippage)
        min_out: list[int] = []
        leg_rows: list[dict[str, Any]] = []
        for idx, asset_addr in enumerate(onchain_assets):
            q_out = quoted_outs_wei[idx] if quoted_outs_wei is not None else 0
            if asset_addr == WHYPE_ADDRESS.lower():
                m_out = min_assets[idx]
            elif not routes[idx]:
                m_out = 0
            else:
                m_out = (q_out * (10000 - slippage_bps)) // 10000
            min_out.append(m_out)
            dec = leg_decimals[idx]
            redeemed_units = (redeemed_amts[idx] if redeemed_amts else min_assets[idx]) / (10**dec)
            leg_rows.append({
                "symbol": leg_symbols[idx],
                "redeemedUnits": round(redeemed_units, 6),
                "expectedHype": round(q_out / 1e18, 6) if quoted_outs_wei is not None else None,
                "minHype": round(m_out / 1e18, 6),
                "route": hop_descs[idx],
                "inKind": bool(asset_addr != WHYPE_ADDRESS.lower() and not routes[idx]),
            })

        expected_hype_out = round(sum(quoted_outs_wei) / 1e18, 6) if quoted_outs_wei is not None else 0.0
        min_hype_out = round(sum(min_out) / 1e18, 6)
        vs_nav_pct = (
            round(((expected_hype_out - nav_value_hype) / nav_value_hype) * 100.0, 2)
            if (quoted_outs_wei is not None and nav_value_hype > 0)
            else 0.0
        )
        extreme_below_nav = bool(quoted_outs_wei is not None and nav_value_hype > 0 and vs_nav_pct <= -15.0)

        zap_out_calldata = encode_zap_out(
            composite=norm_comp,
            shares_wei=shares_wei,
            skip_mask=0,
            min_assets=min_assets,
            routes=routes,
            min_out=min_out,
            to=norm_wallet,
            deadline=deadline,
        )
        gas_price_wei = registry.get("gasPriceWei")

        # Pass 2: Simulate the exact transaction the user will sign next!
        est_zapout_gas_hype: float | None = None
        if quote_err is not None:
            sim: dict[str, Any] = {
                "ok": False,
                "routeOk": False,
                "senderOk": False,
                "senderChecked": True,
                "insufficientFunds": bool(quote_err.get("insufficientFunds")),
                "estimatedGas": None,
                "gasLimit": None,
                "gasLimitDec": None,
                "gasPriceWei": gas_price_wei,
                "gasPriceGwei": registry.get("gasPriceGwei"),
                "estGasCostHype": None,
                "decodedError": quote_err,
                "message": quote_err.get("message") or "Live zapOut simulation reverted on Elysium.",
            }
            step = "approve" if needs_approval else "sell"
            tx_to = checksum_address(norm_comp) if needs_approval else zap_addr
            tx_data = None
        elif extreme_below_nav:
            err_msg = (
                f"Pool exit value ({expected_hype_out:.4f} HYPE) is {vs_nav_pct:.1f}% below basket NAV "
                f"({nav_value_hype:.4f} HYPE). Blocked to protect you from extreme pool impact — use Redeem in-kind instead."
            )
            sim = {
                "ok": False,
                "routeOk": False,
                "senderOk": False,
                "senderChecked": True,
                "insufficientFunds": False,
                "estimatedGas": None,
                "gasLimit": None,
                "gasLimitDec": None,
                "gasPriceWei": gas_price_wei,
                "gasPriceGwei": registry.get("gasPriceGwei"),
                "estGasCostHype": None,
                "decodedError": {"code": "ExtremeImpact", "message": err_msg},
                "message": err_msg,
            }
            step = "approve" if needs_approval else "sell"
            tx_to = checksum_address(norm_comp) if needs_approval else zap_addr
            tx_data = None
        elif needs_approval:
            step = "approve"
            tx_to = checksum_address(norm_comp)
            tx_data = encode_approve(zap_addr, shares_wei)
            # Simulate approve directly on Montra RPC + verify final zapOut calldata with allowance override
            def _verify_final_zapout() -> tuple[bool, int | None, dict[str, Any] | None]:
                try:
                    self.rpc.call_public_override(
                        "eth_call",
                        [{"from": norm_wallet, "to": zap_addr, "data": zap_out_calldata}, "latest", state_override],
                    )
                    z_gas = None
                    try:
                        gh = self.rpc.call_public_override(
                            "eth_estimateGas",
                            [{"from": norm_wallet, "to": zap_addr, "data": zap_out_calldata}, "latest", state_override],
                        )
                        z_gas = int(gh, 16) if gh else None
                    except Exception:
                        z_gas = None
                    return True, z_gas, None
                except ElysiumRPCError as exc:
                    return False, None, decode_revert_error(exc.rpc_error, leg_symbols=leg_symbols)

            with ThreadPoolExecutor(max_workers=2) as pool:
                f_app = pool.submit(
                    self.rpc.simulate_tx,
                    norm_comp,
                    tx_data,
                    0,
                    norm_wallet,
                    None,
                    False,
                    True,
                    gas_price_wei,
                )
                f_zver = pool.submit(_verify_final_zapout)
                app_sim = f_app.result()
                z_ok, z_gas, z_err = f_zver.result()

            if not z_ok and z_err:
                sim = {
                    **app_sim,
                    "ok": False,
                    "routeOk": False,
                    "decodedError": z_err,
                    "message": z_err.get("message") or "zapOut simulation reverted on Elysium.",
                }
                tx_data = None
            else:
                sim = app_sim
                if z_gas and gas_price_wei:
                    est_zapout_gas_hype = round((z_gas * gas_price_wei) / 1e18, 6)
        else:
            step = "sell"
            tx_to = zap_addr
            tx_data = zap_out_calldata
            sim = self.rpc.simulate_tx(
                to=zap_addr,
                data=zap_out_calldata,
                value_wei=0,
                sender=norm_wallet,
                leg_symbols=leg_symbols,
                require_sender_for_route=True,
                gas_price_wei=gas_price_wei,
            )

        est_gas_hype = sim.get("estGasCostHype")
        display_gas_hype = (
            round(est_gas_hype + est_zapout_gas_hype, 6)
            if (needs_approval and est_gas_hype is not None and est_zapout_gas_hype is not None)
            else est_gas_hype
        )
        est_gas_usd = round(display_gas_hype * hype_usd, 4) if (display_gas_hype is not None and hype_usd > 0) else None
        gas_to_value_pct = (
            round((display_gas_hype / expected_hype_out) * 100.0, 1)
            if (display_gas_hype is not None and expected_hype_out > 0)
            else None
        )

        has_unharvested = bool(harvest_delta["hasClaimableRewards"])
        can_harvest_first = bool(has_unharvested and harvest_delta["safeMask"] > 0)
        market_hours = get_us_market_status()
        has_eq = any(is_equity_symbol(s) for s in leg_symbols)

        warnings: list[str] = []
        if has_unharvested:
            warnings.append(
                f"Harvest before selling: {detail.get('symbol')} has live claimable rewards that increase your payout. "
                "Any unharvested rewards when you sell go to remaining holders."
            )
        if not extreme_below_nav and quoted_outs_wei is not None and vs_nav_pct <= -3.0:
            warnings.append(
                f"Pool exit below NAV: live Uniswap v4 exit ({expected_hype_out:.4f} HYPE) is {vs_nav_pct:.2f}% below basket NAV "
                f"({nav_value_hype:.4f} HYPE). Consider a smaller tranche or Redeem in-kind."
            )
        if in_kind_legs:
            warnings.append(f"Unrouted legs ({', '.join(in_kind_legs)}) will be sent to your wallet in-kind alongside HYPE.")
        if display_gas_hype is not None and expected_hype_out > 0:
            gas_usd_str = f" (≈ ${est_gas_usd:.3f})" if est_gas_usd is not None else ""
            if display_gas_hype >= expected_hype_out:
                warnings.append(
                    f"Gas exceeds payout: estimated network gas (~{display_gas_hype:.5f} HYPE{gas_usd_str}) is larger than the {expected_hype_out:.4f} HYPE payout."
                )
            elif gas_to_value_pct is not None and gas_to_value_pct >= 15.0:
                warnings.append(
                    f"High gas overhead: estimated network gas (~{display_gas_hype:.5f} HYPE{gas_usd_str}) is ~{gas_to_value_pct:.0f}% of your HYPE payout."
                )
        if has_eq and not market_hours["isRegularOpen"]:
            warnings.append(f"{market_hours['label']}: equity pool spreads may be wider right now.")

        return {
            "action": "zapOut",
            "step": step,
            "needsApproval": needs_approval,
            "signable": bool(sim["ok"] and tx_data is not None),
            "builtAt": now_ts,
            "chainId": registry["chainId"],
            "to": tx_to,
            "spender": zap_addr,
            "zapContract": zap_addr,
            "recipient": checksum_address(norm_wallet),
            "wallet": checksum_address(norm_wallet),
            "sender": checksum_address(norm_wallet),
            "composite": checksum_address(norm_comp),
            "symbol": detail.get("symbol"),
            "value": "0x0",
            "data": tx_data,
            "calldataBytes": (len(tx_data) - 2) // 2 if tx_data else 0,
            "estimatedGas": sim["estimatedGas"],
            "gasLimit": sim["gasLimit"],
            "gasLimitDec": sim["gasLimitDec"],
            "gasPriceGwei": sim.get("gasPriceGwei") or registry.get("gasPriceGwei"),
            "estGasCostHype": display_gas_hype,
            "approveGasHype": est_gas_hype if needs_approval else 0.0,
            "estZapOutGasHype": est_zapout_gas_hype if needs_approval else est_gas_hype,
            "estGasCostUsd": est_gas_usd,
            "gasToValuePct": gas_to_value_pct,
            "simulation": sim,
            "hasUnharvestedRewards": has_unharvested,
            "canHarvestFirst": can_harvest_first,
            "verifiedContract": True,
            "contractLabel": (
                f"Step 1/2: Exact ERC-20 Approve ({detail.get('symbol')}) → CompositeZapV3"
                if needs_approval
                else "Step 2/2: Official Montra CompositeZapV3.zapOut"
            ),
            "registryProof": registry["registry"],
            "shares": round(shares_wei / 1e18, 6),
            "sharesWei": str(shares_wei),
            "sharesPct": shares_pct,
            "slippageBps": slippage_bps,
            "expectedHypeOut": expected_hype_out,
            "minHypeOut": min_hype_out,
            "navValueHype": round(nav_value_hype, 6),
            "vsNavPct": vs_nav_pct,
            "deadline": deadline,
            "legs": leg_rows,
            "summary": (
                f"Approve exact {shares_wei / 1e18:.4f} {detail.get('symbol')} for CompositeZapV3, then sell directly for ≈ {expected_hype_out:.4f} HYPE."
                if needs_approval
                else f"Sell {shares_wei / 1e18:.4f} {detail.get('symbol')} via CompositeZapV3 directly for ≈ {expected_hype_out:.4f} HYPE (min {min_hype_out:.4f} HYPE)."
            ),
            "warnings": warnings,
        }

    def build_zap_batch_tx(
        self,
        items: list[dict[str, Any]],
        recipient_address: str | None,
        slippage_bps: int = 150,
        sender_address: str | None = None,
    ) -> dict[str, Any]:
        """Build & live-simulate a 1-signature atomic multi-basket Zap via official Multicall3.aggregate3Value -> CompositeZapV3.zapIn."""
        if not items or len(items) > 6:
            raise ValueError("Atomic batch requires between 1 and 6 composites.")
        if len(items) == 1:
            return self.build_zap_in_tx(
                composite_address=items[0]["compositeAddress"],
                recipient_address=recipient_address,
                hype_amount=float(items[0]["hypeAmount"]),
                slippage_bps=slippage_bps,
                sender_address=sender_address,
            )

        registry = self._require_verified_registry()
        zap_addr = registry["compositeZap"]
        is_preview = recipient_address is None or not str(recipient_address).strip()
        if is_preview:
            norm_to = SIMULATION_DUMMY_RECIPIENT
            norm_sender = None
        else:
            norm_to = normalize_address(recipient_address)
            if norm_to in BURN_SENTINEL_ADDRESSES:
                raise ValueError("Refusing to build atomic Zap calldata for a zero or burn recipient address. Connect a real wallet.")
            norm_sender = normalize_address(sender_address) if sender_address else norm_to

        slippage_bps = max(50, min(1000, int(slippage_bps)))
        slip_mult = 1.0 + (slippage_bps / 10000.0)
        now_ts = int(time.time())
        deadline = now_ts + 600

        # 1. Parallel verify + fetch metadata & on-chain assets() for every composite in the batch
        def _prep_basket(raw_item: dict[str, Any]) -> dict[str, Any]:
            norm_comp = normalize_address(raw_item["compositeAddress"])
            amt = max(0.001, min(50000.0, float(raw_item["hypeAmount"])))
            with ThreadPoolExecutor(max_workers=3) as sub:
                f_valid = sub.submit(self.rpc.verify_is_composite, registry["compositeFactory"], norm_comp)
                f_detail = sub.submit(self.client.get_composite, norm_comp)
                f_assets = sub.submit(self.rpc.aggregate3, [(norm_comp, False, SEL_ASSETS)])
                if not f_valid.result():
                    raise ValueError(f"Address {norm_comp} is not a verified Montra Composite in CompositeFactory.")
                detail = f_detail.result()
                mc = f_assets.result()

            if detail.get("inKindOnly"):
                raise ValueError(f"{detail.get('symbol')} is in-kind only and cannot be zapped with HYPE.")
            val_info = detail.get("value") or {}
            nav_hype = _safe_float(val_info.get("hype"))
            nav_usd = _safe_float(val_info.get("usd"))
            if nav_hype <= 0:
                raise ValueError(f"Composite NAV in HYPE is unavailable for {detail.get('symbol')}.")
            hype_usd_local = (nav_usd / nav_hype) if nav_usd > 0 else 0.0

            onchain_assets = [a.lower() for a in decode_address_array(mc[0][1])]
            rec_map = {r["address"].lower(): r for r in (detail.get("recipe") or [])}
            leg_weight_map = {l["address"].lower(): _safe_float(l.get("weightBps")) / 10000.0 for l in (detail.get("legs") or [])}
            shares_wei = max(10**10, int((amt / nav_hype) * 1e18))

            routes: list[list[dict[str, Any]]] = []
            nav_est: list[float] = []
            weights_pct: list[float] = []
            hop_descs: list[str] = []
            leg_syms: list[str] = []
            quote_caps: list[int] = []
            for asset_addr in onchain_assets:
                rec = rec_map.get(asset_addr)
                if not rec:
                    raise ValueError(f"Missing route metadata for leg {asset_addr} in {detail.get('symbol')}.")
                w_frac = leg_weight_map.get(asset_addr, 1.0 / max(1, len(onchain_assets)))
                leg_est = amt * w_frac
                nav_est.append(leg_est)
                weights_pct.append(round(w_frac * 100.0, 2))
                lsym = rec.get("symbol") or asset_addr[:8]
                leg_syms.append(lsym)
                # Same 1.15x manipulated-pool guard per leg!
                quote_caps.append(max(int(math.ceil(leg_est * 1.15 * 1e18)), 10**15))
                if asset_addr == WHYPE_ADDRESS.lower():
                    routes.append([])
                    hop_descs.append("Direct HYPE → WHYPE wrap")
                else:
                    hops = (rec.get("route") or {}).get("hops") or []
                    if not hops:
                        raise ValueError(f"No live PoolKey route available for {lsym}.")
                    routes.append([
                        {
                            "currency0": h["currency0"],
                            "currency1": h["currency1"],
                            "fee": int(h["fee"]),
                            "tickSpacing": int(h["tickSpacing"]),
                            "hooks": h["hooks"],
                        }
                        for h in hops
                    ])
                    hop_descs.append(f"{len(hops)}-hop Uniswap v4 route")

            q_cd = encode_zap_in(norm_comp, shares_wei, routes, quote_caps, SIMULATION_DUMMY_RECIPIENT, deadline)
            return {
                "composite": checksum_address(norm_comp),
                "normComp": norm_comp,
                "symbol": detail.get("symbol") or norm_comp[:8],
                "hypeAmount": amt,
                "hypeUsd": hype_usd_local,
                "sharesWei": shares_wei,
                "onchainAssets": onchain_assets,
                "routes": routes,
                "navEst": nav_est,
                "weightsPct": weights_pct,
                "hopDescs": hop_descs,
                "legSymbols": leg_syms,
                "quoteCaps": quote_caps,
                "quoteCalldata": q_cd,
                "quoteValueWei": sum(quote_caps),
            }

        with ThreadPoolExecutor(max_workers=min(6, len(items))) as pool:
            prepped = list(pool.map(_prep_basket, items))

        hype_usd = next((b["hypeUsd"] for b in prepped if b["hypeUsd"] > 0), 0.0)
        total_est_hype = sum(b["hypeAmount"] for b in prepped)

        # 2. Pass 1: Sequential atomic quote INSIDE Multicall3.aggregate3Value so cross-basket shared-pool impact is priced accurately!
        quote_mc_calls = [
            (zap_addr, False, b["quoteValueWei"], bytes.fromhex(b["quoteCalldata"][2:]))
            for b in prepped
        ]
        quote_mc_cd = encode_aggregate3_value(quote_mc_calls)
        quote_total_val = sum(b["quoteValueWei"] for b in prepped)

        quoted_per_basket: list[list[int]] | None = None
        quote_fail_err: dict[str, Any] | None = None
        try:
            q_res_hex = self.rpc.call(
                "eth_call",
                [{"to": MULTICALL3_ADDRESS, "data": quote_mc_cd, "value": hex(quote_total_val)}, "latest"],
            )
            mc_decoded = decode_aggregate3_result(q_res_hex)
            if len(mc_decoded) == len(prepped) and all(ok for ok, _ in mc_decoded):
                parsed_all: list[list[int]] = []
                for b, (_, ret_b) in zip(prepped, mc_decoded):
                    sp = decode_uint256_array(ret_b)
                    if len(sp) != len(b["onchainAssets"]) or sum(sp) <= 0:
                        parsed_all = []
                        break
                    parsed_all.append(sp)
                if len(parsed_all) == len(prepped):
                    quoted_per_basket = parsed_all
        except ElysiumRPCError as exc:
            # Pinpoint which basket reverted by probing with allowFailure=True in one single eth_call!
            quote_fail_err = decode_revert_error(exc.rpc_error)
            try:
                probe_calls = [
                    (zap_addr, True, b["quoteValueWei"], bytes.fromhex(b["quoteCalldata"][2:]))
                    for b in prepped
                ]
                probe_hex = self.rpc.call(
                    "eth_call",
                    [{"to": MULTICALL3_ADDRESS, "data": encode_aggregate3_value(probe_calls), "value": hex(quote_total_val)}, "latest"],
                )
                probe_dec = decode_aggregate3_result(probe_hex)
                for b, (ok_b, ret_b) in zip(prepped, probe_dec):
                    if not ok_b:
                        sub_err = decode_revert_error({"message": "execution reverted", "data": "0x" + ret_b.hex()}, leg_symbols=b["legSymbols"])
                        quote_fail_err = {
                            **sub_err,
                            "basketSymbol": b["symbol"],
                            "message": f"{b['symbol']}: {sub_err['message']}",
                        }
                        break
            except Exception:
                pass

        # 3. Build final per-basket maxSpend + atomic aggregate3Value calldata (allowFailure = False!)
        final_mc_calls: list[tuple[str, bool, int, bytes]] = []
        basket_summaries: list[dict[str, Any]] = []
        all_legs_flat: list[dict[str, Any]] = []
        total_value_wei = 0

        for b_idx, b in enumerate(prepped):
            q_legs = quoted_per_basket[b_idx] if quoted_per_basket is not None else None
            max_spend: list[int] = []
            b_legs: list[dict[str, Any]] = []
            for l_idx in range(len(b["onchainAssets"])):
                leg_est = b["navEst"][l_idx]
                if q_legs is not None:
                    l_max = int(math.ceil(q_legs[l_idx] * slip_mult)) + 10**11
                else:
                    l_max = int(math.ceil(leg_est * slip_mult * 1e18)) + 10**11
                max_spend.append(l_max)
                leg_row = {
                    "basket": b["symbol"],
                    "symbol": b["legSymbols"][l_idx],
                    "weightPct": b["weightsPct"][l_idx],
                    "estHype": round(leg_est, 6),
                    "simulatedHype": round(q_legs[l_idx] / 1e18, 6) if q_legs is not None else None,
                    "maxHype": round(l_max / 1e18, 6),
                    "route": b["hopDescs"][l_idx],
                }
                b_legs.append(leg_row)
                all_legs_flat.append(leg_row)

            b_val_wei = sum(max_spend)
            total_value_wei += b_val_wei
            final_cd = encode_zap_in(b["normComp"], b["sharesWei"], b["routes"], max_spend, norm_to, deadline)
            final_mc_calls.append((zap_addr, False, b_val_wei, bytes.fromhex(final_cd[2:])))
            b_sim_hype = round(sum(q_legs) / 1e18, 6) if q_legs is not None else round(b["hypeAmount"], 6)
            basket_summaries.append({
                "symbol": b["symbol"],
                "composite": b["composite"],
                "shares": round(b["sharesWei"] / 1e18, 6),
                "sharesWei": str(b["sharesWei"]),
                "estCostHype": round(b["hypeAmount"], 6),
                "simulatedCostHype": b_sim_hype,
                "valueHype": round(b_val_wei / 1e18, 6),
                "legs": b_legs,
            })

        batch_calldata = encode_aggregate3_value(final_mc_calls)
        gas_price_wei = registry.get("gasPriceWei")

        # 4. Pass 2: Final live eth_call + eth_estimateGas (+ sender HYPE balance check) on Multicall3.aggregate3Value!
        if quote_fail_err is not None and quoted_per_basket is None:
            sim: dict[str, Any] = {
                "ok": False,
                "routeOk": False,
                "senderOk": False,
                "senderChecked": bool(norm_sender),
                "insufficientFunds": bool(quote_fail_err.get("insufficientFunds")),
                "estimatedGas": None,
                "gasLimit": None,
                "gasLimitDec": None,
                "gasPriceWei": gas_price_wei,
                "gasPriceGwei": registry.get("gasPriceGwei"),
                "estGasCostHype": None,
                "spentPerLegWei": None,
                "spentTotalHype": None,
                "decodedError": quote_fail_err,
                "message": quote_fail_err.get("message") or "Atomic batch simulation reverted on Elysium.",
            }
        else:
            sim = self.rpc.simulate_tx(
                to=MULTICALL3_ADDRESS,
                data=batch_calldata,
                value_wei=total_value_wei,
                sender=norm_sender,
                decode_zap_spend=False,
                require_sender_for_route=False,
                gas_price_wei=gas_price_wei,
            )

        quoted_total_wei = sum(sum(q) for q in quoted_per_basket) if quoted_per_basket is not None else None
        simulated_cost_hype = round(quoted_total_wei / 1e18, 6) if (sim["routeOk"] and quoted_total_wei) else None
        display_cost_hype = simulated_cost_hype if simulated_cost_hype is not None else round(total_est_hype, 6)
        ref_base_wei = quoted_total_wei if (quoted_total_wei and quoted_total_wei > 0) else int(total_est_hype * 1e18)
        effective_cap_pct = round(((total_value_wei / ref_base_wei) - 1.0) * 100.0, 2) if ref_base_wei > 0 else round(slippage_bps / 100.0, 2)
        cost_delta_pct = round(((display_cost_hype - total_est_hype) / total_est_hype) * 100.0, 2) if total_est_hype > 0 else 0.0

        est_gas_hype = sim.get("estGasCostHype")
        est_gas_usd = round(est_gas_hype * hype_usd, 4) if (est_gas_hype is not None and hype_usd > 0) else None
        gas_to_value_pct = (
            round((est_gas_hype / display_cost_hype) * 100.0, 1)
            if (est_gas_hype is not None and display_cost_hype > 0)
            else None
        )

        market_hours = get_us_market_status()
        has_eq = any(is_equity_symbol(r["symbol"]) for r in all_legs_flat)
        sym_list_str = " + ".join(b["symbol"] for b in basket_summaries)

        warnings: list[str] = []
        if not is_preview:
            warnings.append(
                f"Atomic 1-tx execution via Multicall3: all {len(basket_summaries)} baskets mint or revert together; 0 wei retained in Multicall3 and all unspent HYPE auto-refunds directly to {checksum_address(norm_to)[:10]}…."
            )
        if simulated_cost_hype is not None and cost_delta_pct >= 3.0:
            warnings.append(
                f"Pool price above NAV: combined live Uniswap v4 execution ({display_cost_hype:.4f} HYPE) is +{cost_delta_pct:.2f}% above basket NAV "
                f"({total_est_hype:.4f} HYPE). Consider a smaller split or waiting for tighter pools."
            )
        if est_gas_hype is not None and display_cost_hype > 0:
            gas_usd_str = f" (≈ ${est_gas_usd:.3f})" if est_gas_usd is not None else ""
            if est_gas_hype >= display_cost_hype:
                warnings.append(
                    f"Gas exceeds zap value: estimated network gas (~{est_gas_hype:.5f} HYPE{gas_usd_str}) is larger than this {display_cost_hype:.4f} HYPE split."
                )
            elif gas_to_value_pct is not None and gas_to_value_pct >= 15.0:
                warnings.append(
                    f"High gas overhead: estimated network gas (~{est_gas_hype:.5f} HYPE{gas_usd_str}) is ~{gas_to_value_pct:.0f}% of this split."
                )
        if has_eq and not market_hours["isRegularOpen"]:
            warnings.append(f"{market_hours['label']}: consider using >= 2.5% slippage buffer or waiting for regular US market hours.")

        return {
            "action": "zapBatch",
            "atomic": True,
            "basketCount": len(basket_summaries),
            "previewOnly": is_preview,
            "signable": bool((not is_preview) and sim["ok"]),
            "builtAt": now_ts,
            "chainId": registry["chainId"],
            "to": MULTICALL3_ADDRESS,
            "compositeZap": zap_addr,
            "recipient": None if is_preview else checksum_address(norm_to),
            "sender": None if is_preview else checksum_address(norm_sender),
            "value": hex(total_value_wei),
            "valueHype": round(total_value_wei / 1e18, 6),
            "estCostHype": round(total_est_hype, 6),
            "simulatedCostHype": display_cost_hype,
            "costDeltaPct": cost_delta_pct,
            # NEVER return signable calldata in preview mode!
            "data": None if is_preview else batch_calldata,
            "calldataBytes": (len(batch_calldata) - 2) // 2,
            "estimatedGas": sim["estimatedGas"],
            "gasLimit": sim["gasLimit"],
            "gasLimitDec": sim["gasLimitDec"],
            "gasPriceGwei": sim.get("gasPriceGwei") or registry.get("gasPriceGwei"),
            "estGasCostHype": est_gas_hype,
            "estGasCostUsd": est_gas_usd,
            "gasToValuePct": gas_to_value_pct,
            "simulation": sim,
            "verifiedContract": True,
            "contractLabel": f"Official Multicall3 → CompositeZapV3 ({len(basket_summaries)} baskets, 1 tx)",
            "registryProof": registry["registry"],
            "symbol": sym_list_str,
            "slippageBps": slippage_bps,
            "effectiveCapPct": effective_cap_pct,
            "quotedFromPool": quoted_per_basket is not None,
            "deadline": deadline,
            "baskets": basket_summaries,
            "legs": all_legs_flat,
            "summary": f"Atomically mint {sym_list_str} in 1 transaction via Multicall3 → CompositeZapV3 (sim. {display_cost_hype:.4f} HYPE, max cap {total_value_wei / 1e18:.4f} HYPE).",
            "warnings": warnings,
        }

    # --- Market Flow & Activity Tape ---

    def get_guard_feed(self, limit: int = 60) -> dict[str, Any]:
        """Human-readable Elysium mainnet activity tape & capital flow insights."""
        composites = self.client.list_all_composites(show="all")
        registry = self.rpc.get_verified_registry()
        collisions = _symbol_collision_map(composites)
        hype_usd = _compute_hype_usd(composites)
        market_hours = get_us_market_status()
        summaries = [_summarize_composite(c, collisions) for c in composites]
        by_addr = {s["address"]: s for s in summaries}

        # Always read Montra's full 100-event page: one LP reposition alone can emit 16 events.
        act = self.client.get_activity(limit=100)
        raw_events = act.get("items") or act.get("activity") or act.get("events") or (act if isinstance(act, list) else [])
        # The oldest tx on a page can be cut in half (its "add" without its "remove"), so leave it out.
        if isinstance(act, dict) and act.get("next") and raw_events:
            oldest_tx = raw_events[-1].get("txHash")
            raw_events = [ev for ev in raw_events if ev.get("txHash") != oldest_tx] or raw_events
        senders = self.rpc.get_tx_senders([ev.get("txHash") or "" for ev in raw_events])

        # Detect same-tx atomic arbitrage (mint + pool_sell or pool_buy + redeem in identical txHash)
        tx_kinds: dict[str, set[str]] = defaultdict(set)
        for ev in raw_events:
            txh = (ev.get("txHash") or "").lower()
            if txh:
                tx_kinds[txh].add(ev.get("kind") or "")

        atomic_txs = {
            txh
            for txh, ks in tx_kinds.items()
            if ("mint" in ks and "pool_sell" in ks) or ("pool_buy" in ks and "redeem" in ks)
        }

        kind_labels = {
            "add": ("LP Added", "lp"),
            "remove": ("LP Removed", "lp"),
            "mint": ("Minted", "mint"),
            "redeem": ("Redeemed", "redeem"),
            "buy": ("Zap / Buy", "swap"),
            "sell": ("Sell", "swap"),
            "pool_buy": ("Pool Buy", "swap"),
            "pool_sell": ("Pool Sell", "swap"),
            "harvest": ("Rewards Harvested", "reward"),
            "create": ("Created", "other"),
        }

        def _event_hype(ev: dict[str, Any], comp: dict[str, Any] | None) -> float:
            hype = _wei_to_float(ev.get("hype"), 18) if ev.get("hype") else 0.0
            shares = _wei_to_float(ev.get("shares"), 18)
            nav = comp["navHype"] if comp else 0.0
            if ev.get("kind") in ("add", "remove"):
                return hype + shares * nav  # LP ranges hold HYPE, shares, or both
            return hype if hype > 0 else shares * nav

        # Per tx + composite: total LP added vs removed, so moving a range is not shown as new or lost liquidity.
        lp_totals: dict[tuple[str, str], list[float]] = defaultdict(lambda: [0.0, 0.0])
        arb_pool_hype: dict[str, float] = defaultdict(float)
        traded: set[tuple[str, str]] = set()
        for ev in raw_events:
            key = ((ev.get("txHash") or "").lower(), (ev.get("composite") or "").lower())
            kind = ev.get("kind")
            if kind in ("add", "remove"):
                lp_totals[key][0 if kind == "add" else 1] += _event_hype(ev, by_addr.get(key[1]))
            elif kind in ("pool_buy", "pool_sell"):
                arb_pool_hype[key[0]] += _event_hype(ev, by_addr.get(key[1]))
            if kind in ("buy", "sell", "mint", "redeem"):
                traded.add(key)

        feed: list[dict[str, Any]] = []
        counts = Counter()
        seen_atomic_tx: set[str] = set()
        seen_lp: set[tuple[str, str]] = set()

        for ev in raw_events:
            kind = ev.get("kind") or "unknown"
            txh = (ev.get("txHash") or "").lower()
            comp_addr = (ev.get("composite") or "").lower()
            comp = by_addr.get(comp_addr)
            sym = ev.get("symbol") or (comp["symbol"] if comp else "?")
            shares = _wei_to_float(ev.get("shares"), 18)
            hype_amt = _event_hype(ev, comp)
            net_hype: float | None = None

            is_atomic = txh in atomic_txs
            if is_atomic:
                if txh in seen_atomic_tx:
                    continue
                seen_atomic_tx.add(txh)
                hype_amt = arb_pool_hype.get(txh) or hype_amt
                label = "Atomic Arb (Mint + Sell)" if "mint" in tx_kinds[txh] else "Atomic Arb (Buy + Redeem)"
                category = "arb"
            elif kind in ("add", "remove"):
                if (txh, comp_addr) in seen_lp:
                    continue
                seen_lp.add((txh, comp_addr))
                added, removed = lp_totals[(txh, comp_addr)]
                net_hype = added - removed
                category = "lp"
                if added > 0 and removed > 0 and abs(net_hype) <= 0.05 * max(added, removed):
                    kind, label, hype_amt = "reposition", "LP Repositioned", max(added, removed)
                elif net_hype >= 0:
                    kind, label, hype_amt = "add", "LP Added", net_hype
                else:
                    kind, label, hype_amt = "remove", "LP Removed", -net_hype
            elif kind == "harvest" and (txh, comp_addr) in traded:
                continue  # Automatic claim inside a zap/redeem, not a separate action.
            else:
                label, category = kind_labels.get(kind, (kind.replace("_", " ").title(), "other"))

            counts[category] += 1
            usd_amt = hype_amt * hype_usd
            # The signer, not Multicall3 or an arb contract that happened to call the composite.
            acct = senders.get(txh) or (ev.get("to") or ev.get("account") or "").lower()
            feed.append({
                "id": ev.get("id") or f"{txh}-{kind}",
                "kind": kind,
                "category": category,
                "label": label,
                "isAtomicArb": is_atomic,
                "isHouseLookalike": bool(comp and comp.get("isHouseLookalike")),
                "symbol": sym,
                "composite": checksum_address(comp_addr) if comp_addr else "",
                "shares": round(shares, 4),
                "hype": round(hype_amt, 4),
                "netHype": round(net_hype, 4) if net_hype is not None else None,
                "usd": round(usd_amt, 2),
                "account": f"{acct[:6]}…{acct[-4:]}" if len(acct) >= 10 else acct,
                "accountFull": checksum_address(acct) if len(acct) == 42 else acct,
                "block": ev.get("block"),
                "timestamp": ev.get("t"),
                "txHash": txh,
                "explorerTxUrl": f"{ELYSIUM_EXPLORER_URL}/tx/{txh}" if txh else None,
            })

        feed = feed[: max(20, min(100, int(limit)))]
        counts = Counter(f["category"] for f in feed)

        # Market Flow & Liquidity Insights (pure portfolio & capital flow signals)
        notices: list[dict[str, Any]] = []
        notices.append({
            "severity": "positive" if market_hours["isRegularOpen"] else "info",
            "category": "market_hours",
            "title": market_hours["label"],
            "detail": market_hours["detail"],
        })

        # Largest recent Uniswap v4 LP liquidity move
        lp_events = [f for f in feed if f["category"] == "lp" and f["kind"] != "reposition" and f["hype"] > 0]
        moved = [f for f in feed if f["kind"] == "reposition"]
        if lp_events:
            top_lp = max(lp_events, key=lambda x: x["hype"])
            verb = "removed from" if top_lp["kind"] == "remove" else "added to"
            notices.append({
                "severity": "medium" if top_lp["kind"] == "remove" else "positive",
                "category": "lp_shift",
                "title": f"Top pool liquidity move: {top_lp['hype']:.2f} HYPE {verb} {top_lp['symbol']}",
                "detail": f"Uniswap v4 depth shifted recently (${top_lp['usd']:.2f}). Compare Pool vs official CompositeZapV3 in Mix & Zap before sizing large entries.",
                "symbol": top_lp["symbol"],
                "composite": top_lp["composite"],
            })
        elif moved:
            mv_syms = ", ".join(dict.fromkeys(f["symbol"] for f in moved))
            notices.append({
                "severity": "info",
                "category": "lp_shift",
                "title": f"{len(moved)} LP range move{'s' if len(moved) != 1 else ''}, no net liquidity change",
                "detail": f"Providers re-centred their Uniswap v4 ranges in {mv_syms}. They removed and re-added the same liquidity in one tx.",
            })

        # Same-tx atomic arbitrage pulse proving live NAV peg maintenance
        arb_events = [f for f in feed if f["isAtomicArb"]]
        if arb_events:
            arb_hype = sum(f["hype"] for f in arb_events)
            arb_syms = list(dict.fromkeys(f["symbol"] for f in arb_events))
            notices.append({
                "severity": "info",
                "category": "atomic_arb",
                "title": f"{len(arb_events)} same-tx atomic arbs ({arb_hype:.2f} HYPE volume)",
                "detail": "Active baskets: " + ", ".join(arb_syms[:4]) + ". Arbitrageurs mint and rebalance pools in one tx, keeping flagship prices tightly anchored to NAV.",
            })

        # Most active composite by recent mainnet HYPE flow
        vol_by_sym: dict[str, float] = defaultdict(float)
        cnt_by_sym: dict[str, int] = defaultdict(int)
        for f in feed:
            if f["kind"] == "reposition":
                continue
            vol_by_sym[f["symbol"]] += f["hype"]
            cnt_by_sym[f["symbol"]] += 1
        if vol_by_sym:
            ranked_vol = sorted(vol_by_sym.items(), key=lambda x: -x[1])
            top_sym, top_vol = ranked_vol[0]
            runners = ", ".join(f"{s} ({v:.1f} HYPE)" for s, v in ranked_vol[1:4])
            notices.append({
                "severity": "positive",
                "category": "top_flow",
                "title": f"Highest recent flow: {top_sym} ({top_vol:.2f} HYPE across {cnt_by_sym[top_sym]} events)",
                "detail": (f"Next most active: {runners}. " if runners else "") + "Click any wallet address in the tape below to inspect its full look-through holdings in Wallet X-Ray.",
            })

        accruing = sorted([s for s in summaries if s["rewardsInsideUsd"] > 0], key=lambda x: -x["rewardsInsideUsd"])
        stranded = [s for s in summaries if s["strandedCount"] > 0]
        lookalikes = [s for s in summaries if s["isHouseLookalike"]]
        if lookalikes:
            lk_syms = ", ".join(s["symbol"] for s in lookalikes[:8])
            notices.append({
                "severity": "high",
                "category": "house_lookalikes",
                "title": f"{len(lookalikes)} unofficial composites mimic Montra branding (house flag)",
                "detail": f"Flagged by Montra API as non-official lookalikes: {lk_syms}. Always check the official Registry & contract address before buying.",
            })

        return {
            "registry": registry,
            "marketHours": market_hours,
            "hypeUsd": round(hype_usd, 4),
            "counts": {
                "total": len(feed),
                "lp": counts["lp"],
                "arb": counts["arb"],
                "swap": counts["swap"],
                "mint": counts["mint"],
                "redeem": counts["redeem"],
            },
            "notices": notices,
            "accruingComposites": accruing[:10],
            "strandedComposites": stranded[:10],
            "lookalikeComposites": lookalikes[:10],
            "events": feed,
        }

    def get_flow_feed(self, limit: int = 60) -> dict[str, Any]:
        """Alias for Market Flow live liquidity & activity feed."""
        return self.get_guard_feed(limit=limit)
