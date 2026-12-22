# Montra Loom

**Multi-Composite Look-Through Portfolio X-Ray, Anti-Overlap HYPE Mix Planner & Direct Official-Contract Execution on Elysium Mainnet (`Chain ID 99901`).**

Live App: **https://montra-loom.cloud.run**

Built for the **Montra Composites Competition** (*Not a token* track) with **$0 custom contract deployment** and **zero intermediary contract risk**: every on-chain action (`Zap In`, `Harvest`, `Redeem In-Kind`) targets Montra's official contracts dynamically verified against the pinned Montra Registry (`0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7`).

---

## Why Montra Loom?

Holding multiple Montra Composites creates hidden single-stock concentration:
- `MEGACAP` holds ~30% `wNVDAx`, and `COMPUTE` holds ~32% `wNVDAx`.
- `ELON` holds ~55% `EQSPCX`, and `COMPUTE` holds ~26% `EQSPCX`.
- On live Elysium Mainnet (`99901`), a wallet holding all four flagships (`BEDROCK`, `MEGACAP`, `COMPUTE`, `ELON`) can end up with **~35–39% of its entire portfolio concentrated in just two stocks (`wNVDAx` + `EQSPCX`)** without realizing it.

Montra Loom solves this across three focused screens:

1. **Mix & Zap (`/` default view — natural unconnected UX)**
   - Enter any HYPE budget and weave objective (**Anti-Overlap**, **Balanced**, **Crypto**, **AI & Tech**, or **Custom** sliders).
   - Optimizes flagship weights over a 1,771-point Simplex grid by minimizing the **Herfindahl-Hirschman Index (HHI)** of true underlying assets (and can rebalance *on top of* an existing wallet's holdings).
   - Visualizes every basket-to-token thread in an interactive **Look-Through Loom SVG** where overlapping legs pulse in coral.
   - Compares Uniswap v4 Pool vs `CompositeZapV3` execution paths and opens a centered **Guided Checkout Modal** (`You Pay → You Receive`, 4-step equal-column queue, route leg breakdown, and collapsible Registry + ABI calldata inspector) built directly from live `recipe[].route.hops` with slippage cap (`maxSpend`) & `deadline`.

2. **Wallet X-Ray (Connect Wallet or Explicit Read-Only `0x…` Lookup)**
   - Never pretends a public wallet is yours — connects cleanly via EIP-1193 (MetaMask/Rabby) on **Elysium Mainnet (`99901`)**, or lets you explicitly inspect any public `0x…` address in strict read-only mode (`READ-ONLY · PUBLIC ADDRESS` banner, no Redeem/Harvest buttons shown for other wallets).
   - Scans **all 47+ Montra Composites in 1 RPC batch** via Elysium's `Multicall3` (`0xcA11bde05977b3631167028862bE2a173976CA11`), then calls on-chain `previewRedeem(balance)` + `assets()` + `claimMask()`.
   - Displays exact human-readable token units (zero raw wei), hidden overlap attribution, accrued `rewardsInside`, and — for your own connected wallet — direct official-contract **Harvest** (per-bit revert preflight) & **Redeem In-Kind** (`minOut` slippage protection).

3. **Market Flow & Standalone Alert Script**
   - Live Elysium Mainnet liquidity & capital flow insights: real-time **US Equity Market Session** (`America/New_York`), top Uniswap v4 LP depth move, same-tx **Atomic Arbitrage** pulse (`mint + pool_sell` / `pool_buy + redeem`), and highest-flow flagship.
   - Paginated live mainnet activity tape (10 events/page) where clicking any account opens its full look-through X-Ray.
   - Live public JSON API (`GET /api/flow`) and a downloadable single-file zero-dependency Python alert script (`bot/loom_flow_bot.py`, served directly at `/downloads/loom_flow_bot.py`) for Telegram, Discord, and Slack webhooks.

---

## Verified Official Contracts Used (No Custom Intermediary Contract)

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

# Continuous monitoring with Telegram/Discord/Slack webhook
python3 bot/loom_flow_bot.py --interval 30 --min-lp-hype 5 --webhook "$LOOM_WEBHOOK_URL"
```

---

## Public JSON API Endpoints

- `GET /api/health` — Live Elysium block, Registry verification status, and upstream cache metrics
- `GET /api/overview` — Live composites, flagships, pairwise overlap matrix, US market hours, and curated public wallets
- `GET /api/wallet/{address}` — On-chain `Multicall3` + `previewRedeem` look-through X-Ray
- `POST /api/plan` — HHI-minimizing anti-overlap HYPE mix optimizer (supports existing wallet rebalancing)
- `POST /api/tx/zap-in` — Verified `CompositeZapV3.zapIn(Buy)` calldata builder
- `POST /api/tx/harvest` — Bit-checked `Composite.harvest(safeMask)` calldata builder
- `POST /api/tx/redeem` — Slippage-protected `Composite.redeem(...)` calldata builder
- `GET /api/flow` — Live mainnet liquidity insights & activity tape
- `GET /downloads/loom_flow_bot.py` — Standalone zero-dependency Python alert script download
