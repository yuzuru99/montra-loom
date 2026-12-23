# Montra Loom

**Multi-Composite Look-Through Portfolio X-Ray, True Anti-Overlap HYPE Mix Planner & Live-Simulated Official-Contract Execution on Elysium Mainnet (`Chain ID 99901`).**

Live App: **https://montra-loom.cloud.run**

Built for the **Montra Composites Competition** (*Not a token* track) with **no custom contracts**: every on-chain action (`1-Tx Atomic Batch Zap`, `Zap In`, `Sell to HYPE / zapOut`, `Harvest`, `Redeem In-Kind`) targets Montra's official contracts dynamically verified against the pinned Montra Registry (`0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7`) plus canonical `Multicall3`, and is simulated live on Elysium before signing.

---

## Why Montra Loom?

Holding multiple Montra Composites creates hidden single-stock concentration:
- `MEGACAP` holds ~30% `wNVDAx`, and `COMPUTE` holds ~32% `wNVDAx`.
- `ELON` holds ~55% `EQSPCX`, and `COMPUTE` holds ~26% `EQSPCX`.
- On live Elysium Mainnet (`99901`), a wallet holding all four flagships (`BEDROCK`, `MEGACAP`, `COMPUTE`, `ELON`) can end up with **~35–39% of its entire portfolio concentrated in just two stocks (`wNVDAx` + `EQSPCX`)** without realizing it.

Montra Loom solves this across three focused screens:

1. **Mix & Zap (`/` default view — natural unconnected UX)**
   - Enter any HYPE budget (`>= 0.01 HYPE`) and pick from **6 distinct weave modes**:
     - **Anti-Overlap** — actively penalizes shared legs to achieve **0.0% hidden overlap** on clean splits (`BEDROCK 35% / MEGACAP 40% / COMPUTE 0% / ELON 25%`) while minimizing HHI.
     - **Max Diversity** — pure **Herfindahl-Hirschman Index (HHI)** minimization across all 4 flagships (`HHI ~1198`).
     - **Balanced** (~50/50 crypto & US equities with zero overlap), **Crypto** (`>= 60%` crypto), **AI & Tech** (`>= 85%` US equity & AI), and **Custom** sliders.
   - **Before → After Portfolio Impact:** when connected (or explicitly rebalancing from a Wallet X-Ray address), shows live **Before → After** deltas for Total Portfolio, Hidden Overlap, HHI Concentration, and Top Single Asset, plus a **`New Split | Combined`** toggle on the **Look-Through Loom SVG** (with responsive full-asset mobile breakdown).
   - **1-Signature Atomic Multi-Basket Zap (`Multicall3.aggregate3Value` → `CompositeZapV3.zapIn`):** mints 2–6 composites in **1 single wallet signature** (all-or-nothing with `0 wei` retained in `Multicall3` and all unspent HYPE auto-refunded directly to the user's wallet). Pass-1 quotes sequentially inside `Multicall3` so cross-basket shared-pool price impact is priced accurately, with a 1-click toggle to `Step-by-Step (N tx)`.
   - **Live-Simulated Checkout Modal:** simulates every `zapBatch`, `zapIn`, `zapOut`, `redeem`, and `harvest` on Elysium RPC (`eth_call` + `eth_estimateGas` + Montra's `ceil(estimate × 1.5) + 150,000` gas limit), displays real simulated HYPE spend/payout vs NAV and live gas cost, decodes `Slipped`, `Short`, `Expired`, `BadRoute`, and `PartialFill` reverts, withholds signable calldata in preview mode, re-verifies recipient & re-simulates right before signing, and waits for on-chain `eth_getTransactionReceipt` confirmation.

2. **Wallet X-Ray (Connect Wallet or Explicit Read-Only `0x…` Lookup)**
   - Strict separation between your connected wallet and read-only lookups — inspecting a public `0x…` address never alters Mix Planner unless you explicitly click **Balance in Mix & Zap →**, and never renders Sell/Redeem/Harvest buttons on read-only wallets.
   - Scans **all 50+ Montra Composites in 1 RPC batch** via Elysium's `Multicall3` (`0xcA11bde05977b3631167028862bE2a173976CA11`), then calls on-chain `previewRedeem(balance)` + `assets()` + `claimMask()`.
   - **Direct Exit to HYPE (`CompositeZapV3.zapOut`):** sell any held composite (25% / 50% / 100%) directly back to native HYPE without manually swapping 8 underlying tokens — uses guided 2-step **exact ERC-20 `approve`** (never unlimited) → **`zapOut`** with live `stateOverride` pre-simulation, honest slippage caps, `-15%` extreme-impact protection, and optional in-kind `Redeem`.
   - Flags Montra API `house` lookalike composites, clarifies **Rewards Inside Baskets** (included in NAV), and compares `previewRedeem` **before vs after `harvest(safeMask)`** atomically via Multicall3 so Sell/Redeem only warns to harvest first when real claimable rewards exist.

3. **Market Flow & Standalone Alert Script**
   - Live Elysium Mainnet liquidity & capital flow insights: real-time **US Equity Market Session** (`America/New_York`, including NYSE/Nasdaq early closes such as Dec 24 at `13:00 ET`), top Uniswap v4 LP depth move, same-tx **Atomic Arbitrage** pulse (`mint + pool_sell` / `pool_buy + redeem`), `house` lookalike alerts, and highest-flow flagship.
   - Paginated live mainnet activity tape (10 events/page, including `buy`/`sell` in Swaps & Mints) where clicking any account opens its full look-through X-Ray.
   - Live public JSON API (`GET /api/flow`) and a downloadable single-file zero-dependency Python alert script (`bot/loom_flow_bot.py`, served at `/downloads/loom_flow_bot.py`) with baseline startup seeding (zero historical spam) and exponential backoff retries (`5s → 60s`).

---

## Verified Official Contracts Used (No Custom Contracts)

| Contract | Elysium Mainnet (`99901`) Address | Verification |
| :--- | :--- | :--- |
| **Montra Registry (Pinned)** | `0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7` | Pinned root |
| **CompositeFactory** | `0x8263E6DA770ee872c48A57E934Fc633f519205ab` | Verified via `Registry.get("compositeFactory")` |
| **CompositeZapV3** | `0x8D92c4691A737840C7555Fc00FbbB84df5190490` | Verified via `Registry.get("compositeZap")` |
| **Uniswap v4 PoolManager** | `0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1` | Verified via `Registry.get("poolManager")` |
| **Multicall3** | `0xcA11bde05977b3631167028862bE2a173976CA11` | Live on Elysium `99901` |

---

## Quick Start

```bash
pip install -r requirements.txt
uvicorn backend.server:app --host 0.0.0.0 --port 8765
```

### Run Live Mainnet Verification Tests
```bash
python3 tests/test_loom_live.py
```

### Run the Standalone Alert Script (Zero Dependencies)
```bash
# One-shot live check against https://montra-loom.cloud.run/api/flow
python3 bot/loom_flow_bot.py --once --min-lp-hype 5

# Continuous monitoring (seeds existing events on startup, retries with backoff on transient errors)
python3 bot/loom_flow_bot.py --interval 30 --min-lp-hype 5 --webhook "$LOOM_WEBHOOK_URL"
```

---

## Public JSON API Endpoints

- `GET /api/health` — Live Elysium block, Registry verification status, and upstream cache metrics
- `GET /api/overview` — Live composites, flagships, pairwise overlap matrix, US market hours (incl. early closes), and curated public wallets
- `GET /api/wallet/{address}` — On-chain `Multicall3` + `previewRedeem` look-through X-Ray & atomic harvest reward check
- `POST /api/plan` — 6-mode overlap-aware & HHI-minimizing HYPE mix optimizer with `combinedExposure` Before/After metrics
- `POST /api/tx/zap-in` — Registry-verified, live-simulated `CompositeZapV3.zapIn(Buy)` builder (non-signable in preview mode)
- `POST /api/tx/zap-batch` — 1-signature atomic multi-basket `Multicall3.aggregate3Value` → `CompositeZapV3.zapIn` builder (non-signable in preview mode)
- `POST /api/tx/zap-out` — Direct Exit to HYPE builder (`Exact ERC-20 Approve` → `CompositeZapV3.zapOut`) with live `stateOverride` quote & `-15%` extreme-impact protection
- `POST /api/tx/harvest` — Bit-checked, live-simulated `Composite.harvest(safeMask)` builder
- `POST /api/tx/redeem` — Live-simulated `Composite.redeem(...)` builder with `minOut` slippage cap & atomic harvest-first check
- `GET /api/flow` — Live mainnet liquidity insights, `house` lookalike alerts & activity tape
- `GET /downloads/loom_flow_bot.py` — Standalone zero-dependency Python alert script download
