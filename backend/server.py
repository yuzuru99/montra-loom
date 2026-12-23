"""FastAPI backend & static web server for Montra Loom."""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from .loom_engine import LoomEngine
from .montra_client import MontraAPIError, MontraClient
from .rpc_engine import ElysiumRPC, ElysiumRPCError, is_valid_address

ROOT_DIR = Path(__file__).resolve().parent.parent
WEB_DIR = ROOT_DIR / "web"

client = MontraClient()
rpc = ElysiumRPC()
engine = LoomEngine(client=client, rpc=rpc)


async def _prewarm_caches() -> None:
    """Warm overview + registry caches on container startup to slash first-visit latency."""
    try:
        await asyncio.to_thread(engine.get_overview)
    except Exception:
        pass


@asynccontextmanager
async def lifespan(_app: FastAPI):
    warm_task = asyncio.create_task(_prewarm_caches())
    try:
        yield
    finally:
        if not warm_task.done():
            warm_task.cancel()


app = FastAPI(
    title="Montra Loom",
    description="Multi-composite look-through portfolio X-Ray, anti-overlap HYPE mix planner, and verified official-contract execution on Elysium Mainnet.",
    version="1.0.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def add_cache_control(request, call_next):
    response = await call_next(request)
    if request.url.path == "/" or request.url.path.startswith("/static/"):
        response.headers["Cache-Control"] = "no-cache, must-revalidate"
    return response


class MixPlanRequest(BaseModel):
    budgetHype: float = Field(default=10.0, ge=0.01, le=100000.0)
    mode: str = Field(default="anti_overlap")
    customWeights: dict[str, float] | None = None
    walletAddress: str | None = None
    slippageBps: int = Field(default=150, ge=25, le=1000)


class HarvestTxRequest(BaseModel):
    compositeAddress: str
    senderAddress: str | None = None


class RedeemTxRequest(BaseModel):
    compositeAddress: str
    walletAddress: str
    sharesPct: float = Field(default=100.0, ge=1.0, le=100.0)
    slippageBps: int = Field(default=100, ge=10, le=1000)


class ZapInTxRequest(BaseModel):
    compositeAddress: str
    recipientAddress: str | None = None
    senderAddress: str | None = None
    hypeAmount: float = Field(ge=0.001, le=50000.0)
    slippageBps: int = Field(default=150, ge=50, le=1000)


class ZapOutTxRequest(BaseModel):
    compositeAddress: str
    walletAddress: str
    sharesPct: float = Field(default=100.0, ge=1.0, le=100.0)
    slippageBps: int = Field(default=150, ge=50, le=1000)


class ZapBatchItem(BaseModel):
    compositeAddress: str
    hypeAmount: float = Field(ge=0.001, le=50000.0)


class ZapBatchTxRequest(BaseModel):
    items: list[ZapBatchItem] = Field(min_length=1, max_length=6)
    recipientAddress: str | None = None
    senderAddress: str | None = None
    slippageBps: int = Field(default=150, ge=50, le=1000)


@app.get("/api/health")
async def health() -> dict[str, Any]:
    reg = await asyncio.to_thread(rpc.get_verified_registry)
    return {
        "ok": True,
        "service": "montra-loom",
        "chainId": reg["chainId"],
        "blockNumber": reg["blockNumber"],
        "registryVerified": reg["verifiedOnChain"],
        "apiMetrics": client.metrics.summary(),
    }


@app.get("/api/overview")
async def get_overview() -> dict[str, Any]:
    try:
        return await asyncio.to_thread(engine.get_overview)
    except (MontraAPIError, ElysiumRPCError) as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@app.get("/api/wallet/{address}")
async def get_wallet(address: str) -> dict[str, Any]:
    if not is_valid_address(address):
        raise HTTPException(status_code=400, detail="Please enter a valid 0x Elysium wallet address (42 characters).")
    try:
        return await asyncio.to_thread(engine.analyze_wallet, address)
    except (MontraAPIError, ElysiumRPCError) as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/plan")
async def post_plan(req: MixPlanRequest) -> dict[str, Any]:
    if req.walletAddress and req.walletAddress.strip() and not is_valid_address(req.walletAddress):
        raise HTTPException(status_code=400, detail="Invalid walletAddress supplied to Mix Planner.")
    try:
        return await asyncio.to_thread(
            engine.plan_mix,
            budget_hype=req.budgetHype,
            mode=req.mode,
            custom_weights=req.customWeights,
            wallet_address=req.walletAddress,
            slippage_bps=req.slippageBps,
        )
    except (MontraAPIError, ElysiumRPCError) as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/tx/harvest")
async def post_tx_harvest(req: HarvestTxRequest) -> dict[str, Any]:
    if not is_valid_address(req.compositeAddress):
        raise HTTPException(status_code=400, detail="Invalid composite address.")
    if req.senderAddress and not is_valid_address(req.senderAddress):
        raise HTTPException(status_code=400, detail="Invalid sender address.")
    try:
        return await asyncio.to_thread(engine.build_harvest_tx, req.compositeAddress, req.senderAddress)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except (MontraAPIError, ElysiumRPCError) as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@app.post("/api/tx/redeem")
async def post_tx_redeem(req: RedeemTxRequest) -> dict[str, Any]:
    if not is_valid_address(req.compositeAddress) or not is_valid_address(req.walletAddress):
        raise HTTPException(status_code=400, detail="Invalid composite or wallet address.")
    try:
        return await asyncio.to_thread(
            engine.build_redeem_tx,
            composite_address=req.compositeAddress,
            wallet_address=req.walletAddress,
            shares_pct=req.sharesPct,
            slippage_bps=req.slippageBps,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except (MontraAPIError, ElysiumRPCError) as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@app.post("/api/tx/zap-in")
async def post_tx_zap_in(req: ZapInTxRequest) -> dict[str, Any]:
    if not is_valid_address(req.compositeAddress):
        raise HTTPException(status_code=400, detail="Invalid composite address.")
    if req.recipientAddress and not is_valid_address(req.recipientAddress):
        raise HTTPException(status_code=400, detail="Invalid recipient address.")
    if req.senderAddress and not is_valid_address(req.senderAddress):
        raise HTTPException(status_code=400, detail="Invalid sender address.")
    try:
        return await asyncio.to_thread(
            engine.build_zap_in_tx,
            composite_address=req.compositeAddress,
            recipient_address=req.recipientAddress,
            hype_amount=req.hypeAmount,
            slippage_bps=req.slippageBps,
            sender_address=req.senderAddress,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except (MontraAPIError, ElysiumRPCError) as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@app.post("/api/tx/zap-out")
async def post_tx_zap_out(req: ZapOutTxRequest) -> dict[str, Any]:
    if not is_valid_address(req.compositeAddress) or not is_valid_address(req.walletAddress):
        raise HTTPException(status_code=400, detail="Invalid composite or wallet address.")
    try:
        return await asyncio.to_thread(
            engine.build_zap_out_tx,
            composite_address=req.compositeAddress,
            wallet_address=req.walletAddress,
            shares_pct=req.sharesPct,
            slippage_bps=req.slippageBps,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except (MontraAPIError, ElysiumRPCError) as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@app.post("/api/tx/zap-batch")
async def post_tx_zap_batch(req: ZapBatchTxRequest) -> dict[str, Any]:
    for item in req.items:
        if not is_valid_address(item.compositeAddress):
            raise HTTPException(status_code=400, detail=f"Invalid composite address: {item.compositeAddress}")
    if req.recipientAddress and not is_valid_address(req.recipientAddress):
        raise HTTPException(status_code=400, detail="Invalid recipient address.")
    if req.senderAddress and not is_valid_address(req.senderAddress):
        raise HTTPException(status_code=400, detail="Invalid sender address.")
    try:
        return await asyncio.to_thread(
            engine.build_zap_batch_tx,
            items=[{"compositeAddress": i.compositeAddress, "hypeAmount": i.hypeAmount} for i in req.items],
            recipient_address=req.recipientAddress,
            slippage_bps=req.slippageBps,
            sender_address=req.senderAddress,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except (MontraAPIError, ElysiumRPCError) as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@app.get("/api/flow")
@app.get("/api/guard")
async def get_flow(limit: int = Query(default=60, ge=20, le=100)) -> dict[str, Any]:
    try:
        return await asyncio.to_thread(engine.get_flow_feed, limit=limit)
    except (MontraAPIError, ElysiumRPCError) as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


if WEB_DIR.exists():
    app.mount("/static", StaticFiles(directory=str(WEB_DIR)), name="static")


FAVICON_SVG = (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none">'
    '<rect width="24" height="24" rx="6" fill="#060a10"/>'
    '<path d="M3 6.5 C 9 6.5, 11 17.5, 21 17.5" stroke="#45e3b0" stroke-width="2" stroke-linecap="round"/>'
    '<path d="M3 17.5 C 9 17.5, 11 6.5, 21 6.5" stroke="#8ab4ff" stroke-width="2" stroke-linecap="round"/>'
    '<circle cx="12" cy="12" r="2.2" fill="#060a10" stroke="#45e3b0" stroke-width="1.5"/>'
    "</svg>"
)


@app.get("/downloads/loom_flow_bot.py")
async def download_flow_bot() -> FileResponse:
    bot_path = ROOT_DIR / "bot" / "loom_flow_bot.py"
    if not bot_path.exists():
        raise HTTPException(status_code=404, detail="Watcher script not found.")
    return FileResponse(
        str(bot_path),
        media_type="text/x-python",
        filename="loom_flow_bot.py",
    )


@app.get("/favicon.ico")
async def favicon() -> Response:
    return Response(content=FAVICON_SVG, media_type="image/svg+xml")


@app.get("/")
async def index() -> FileResponse:
    return FileResponse(str(WEB_DIR / "index.html"))
