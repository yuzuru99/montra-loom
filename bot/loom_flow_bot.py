#!/usr/bin/env python3
"""Montra Loom — Standalone Elysium Market Flow & Wallet Alert Bot.

Single-file, zero external dependencies (Python 3.9+ stdlib only).
Polls the live Montra Loom API on Elysium Mainnet (99901) and optionally forwards
real-time alerts to Telegram, Discord, or Slack webhooks.

Quick start:
  python3 loom_flow_bot.py --once
  python3 loom_flow_bot.py --interval 30 --min-lp-hype 5 --webhook "$WEBHOOK_URL"
  python3 loom_flow_bot.py --wallet 0xYOUR_ADDRESS --once
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.request

DEFAULT_API_BASE = "https://montra-loom.cloud.run"


def fetch_json(url: str) -> dict:
    req = urllib.request.Request(
        url,
        headers={"Accept": "application/json", "User-Agent": "MontraLoomFlowBot/1.0"},
    )
    with urllib.request.urlopen(req, timeout=15) as resp:
        return json.loads(resp.read().decode("utf-8"))


def send_webhook(url: str, text: str) -> None:
    if not url:
        return
    if "api.telegram.org" in url:
        payload = json.dumps({"text": text, "disable_web_page_preview": True}).encode("utf-8")
    else:
        payload = json.dumps({"content": text, "text": text}).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=payload,
        headers={"Content-Type": "application/json", "User-Agent": "MontraLoomFlowBot/1.0"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=10):
        pass


def run_once(
    api_base: str,
    min_lp_hype: float,
    wallet: str | None,
    seen_txs: set[str],
    webhook: str,
    seed_only: bool = False,
) -> list[str]:
    base = api_base.rstrip("/")
    flow = fetch_json(f"{base}/api/flow?limit=60")
    reg = flow.get("registry", {})
    mh = flow.get("marketHours", {})
    counts = flow.get("counts", {})
    alerts: list[str] = []

    mode_tag = " [BASELINE SEED]" if seed_only else ""
    print(
        f"[Montra Loom Flow]{mode_tag} Elysium #{int(reg.get('blockNumber', 0)):,} | "
        f"HYPE=${float(flow.get('hypeUsd', 0)):.2f} | "
        f"{mh.get('label', '')} ({mh.get('nyTime', '')}) | "
        f"{counts.get('lp', 0)} LP, {counts.get('arb', 0)} Arb"
    )

    events = flow.get("events", [])
    if seed_only:
        seeded = 0
        for ev in events:
            txh = ev.get("txHash") or ev.get("id")
            if txh:
                seen_txs.add(txh)
                seeded += 1
        print(f"  · Baseline seeded with {seeded} existing events (alerting on new on-chain events only).")
        return []

    for ev in events:
        txh = ev.get("txHash") or ev.get("id")
        if not txh or txh in seen_txs:
            continue
        hype = float(ev.get("hype", 0))
        usd = float(ev.get("usd", 0))
        # "reposition" = same liquidity removed and re-added in one tx, so nothing to alert on
        if ev.get("category") == "lp" and ev.get("kind") != "reposition" and hype >= min_lp_hype:
            verb = "LP REMOVED" if ev.get("kind") == "remove" else "LP ADDED"
            msg = f"[{verb}] {ev.get('symbol')}: {hype:.3f} HYPE (${usd:.2f}) | {ev.get('explorerTxUrl') or ''}"
            alerts.append(msg)
            seen_txs.add(txh)
        elif ev.get("isAtomicArb") and hype >= 0.15:
            msg = f"[ATOMIC ARB] {ev.get('symbol')}: {ev.get('label')} ({hype:.3f} HYPE / ${usd:.2f}) | {ev.get('explorerTxUrl') or ''}"
            alerts.append(msg)
            seen_txs.add(txh)

    if wallet:
        w = fetch_json(f"{base}/api/wallet/{wallet.strip()}")
        alerts.append(
            f"[WALLET X-RAY {w['wallet'][:10]}…] Total=${float(w.get('totalPortfolioUsd', 0)):.2f} "
            f"({w.get('positionCount', 0)} baskets) | Overlap={float(w.get('overlapSharePct', 0)):.1f}% | "
            f"HHI={float(w.get('hhi', 0)):.0f}"
        )

    for line in alerts:
        print("  *", line)
        if webhook:
            try:
                send_webhook(webhook, line)
            except Exception as exc:
                print(f"  ! Webhook delivery failed: {exc}", file=sys.stderr)

    return alerts


def main() -> int:
    parser = argparse.ArgumentParser(description="Montra Loom Standalone Market Flow & Wallet Alert Bot")
    parser.add_argument("--api", type=str, default=os.environ.get("LOOM_API_BASE", DEFAULT_API_BASE), help="Montra Loom API base URL")
    parser.add_argument("--once", action="store_true", help="Run a single poll and exit")
    parser.add_argument("--interval", type=int, default=30, help="Polling interval in seconds")
    parser.add_argument("--min-lp-hype", type=float, default=5.0, help="Alert threshold for LP moves in HYPE")
    parser.add_argument("--wallet", type=str, default=None, help="Optional Elysium 0x wallet to monitor")
    parser.add_argument("--webhook", type=str, default=os.environ.get("LOOM_WEBHOOK_URL", ""), help="Telegram / Discord / Slack webhook URL")
    args = parser.parse_args()

    seen: set[str] = set()
    if args.once:
        run_once(args.api, args.min_lp_hype, args.wallet, seen, args.webhook, seed_only=False)
        return 0

    poll_interval = max(10, args.interval)
    seeded = False
    backoff = 5

    try:
        while True:
            try:
                if not seeded:
                    run_once(args.api, args.min_lp_hype, args.wallet, seen, args.webhook, seed_only=True)
                    seeded = True
                else:
                    run_once(args.api, args.min_lp_hype, args.wallet, seen, args.webhook, seed_only=False)
                backoff = 5
                time.sleep(poll_interval)
            except Exception as exc:
                print(f"[Montra Loom Flow] Transient poll error: {exc} — retrying in {backoff}s", file=sys.stderr)
                time.sleep(backoff)
                backoff = min(60, backoff * 2)
    except KeyboardInterrupt:
        print("\n[Montra Loom Flow] Stopped cleanly.")
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
