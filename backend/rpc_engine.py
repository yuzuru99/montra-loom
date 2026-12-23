"""Pure-Python Elysium (Chain 99901) JSON-RPC, Multicall3 & Montra Official ABI Engine.

Zero external crypto dependencies:
- Standard Ethereum Keccak-256 (0x01 domain separator)
- Registry verification against pinned Montra Registry 0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7
- Single-batch Multicall3 wallet scanner across all 45+ Montra composites + on-chain previewRedeem
- Exact Solidity ABI calldata builders for official Montra contracts:
    * Composite.harvest(uint256)
    * Composite.redeem(uint256,address,uint256,uint256[])
    * CompositeZapV3.zapIn((address,uint256,(address,address,uint24,int24,address)[][],uint256[],address,uint256))
    * ERC20.approve(address,uint256)
"""

from __future__ import annotations

import json
import re
import threading
import time
import urllib.error
import urllib.request
from typing import Any

ELYSIUM_CHAIN_ID = 99901
ELYSIUM_RPC_URL = "https://rpc.montramarkets.xyz"
PUBLIC_ELYSIUM_RPC_URL = "https://rpc.elysium.kinetiq.xyz"
ELYSIUM_EXPLORER_URL = "https://elysium.kinetiq.xyz/explorer"

# Official pinned Montra Registry & Elysium Multicall3
MONTRA_REGISTRY_ADDRESS = "0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7"
MULTICALL3_ADDRESS = "0xcA11bde05977b3631167028862bE2a173976CA11"
WHYPE_ADDRESS = "0xbA876237B0F021A6c6D852d6c26E107997cC5E81"
ZERO_ADDRESS = "0x0000000000000000000000000000000000000000"
SIMULATION_DUMMY_RECIPIENT = "0x0000000000000000000000000000000000000001"
BURN_SENTINEL_ADDRESSES = {
    ZERO_ADDRESS,
    "0x0000000000000000000000000000000000000001",
    "0x000000000000000000000000000000000000dead",
}

ADDR_RE = re.compile(r"^0x[0-9a-fA-F]{40}$")

# --- Pure-Python Ethereum Keccak-256 ---

_RC = (
    0x0000000000000001, 0x0000000000008082, 0x800000000000808A, 0x8000000080008000,
    0x000000000000808B, 0x0000000080000001, 0x8000000080008081, 0x8000000000008009,
    0x000000000000008A, 0x0000000000000088, 0x0000000080008009, 0x000000008000000A,
    0x000000008000808B, 0x800000000000008B, 0x8000000000008089, 0x8000000000008003,
    0x8000000000008002, 0x8000000000000080, 0x000000000000800A, 0x800000008000000A,
    0x8000000080008081, 0x8000000000008080, 0x0000000080000001, 0x8000000080008008,
)
_ROT = (
    (0, 36, 3, 41, 18),
    (1, 44, 10, 45, 2),
    (62, 6, 43, 15, 61),
    (28, 55, 25, 21, 56),
    (27, 20, 39, 8, 14),
)
_MASK64 = (1 << 64) - 1


def _rotl64(x: int, n: int) -> int:
    return ((x << n) | (x >> (64 - n))) & _MASK64


def _keccak_f(st: list[list[int]]) -> None:
    for rc in _RC:
        c = [st[x][0] ^ st[x][1] ^ st[x][2] ^ st[x][3] ^ st[x][4] for x in range(5)]
        d = [c[(x - 1) % 5] ^ _rotl64(c[(x + 1) % 5], 1) for x in range(5)]
        for x in range(5):
            for y in range(5):
                st[x][y] ^= d[x]
        b = [[0] * 5 for _ in range(5)]
        for x in range(5):
            for y in range(5):
                b[y][(2 * x + 3 * y) % 5] = _rotl64(st[x][y], _ROT[x][y])
        for x in range(5):
            for y in range(5):
                st[x][y] = b[x][y] ^ ((~b[(x + 1) % 5][y]) & b[(x + 2) % 5][y])
        st[0][0] ^= rc


def keccak256(data: bytes) -> bytes:
    rate = 136
    padded = bytearray(data)
    padded.append(0x01)
    while len(padded) % rate != rate - 1:
        padded.append(0x00)
    padded.append(0x80)
    st = [[0] * 5 for _ in range(5)]
    for off in range(0, len(padded), rate):
        block = padded[off : off + rate]
        for i in range(rate // 8):
            st[i % 5][i // 5] ^= int.from_bytes(block[i * 8 : (i + 1) * 8], "little")
        _keccak_f(st)
    out = bytearray()
    for i in range(4):
        out.extend(st[i % 5][i // 5].to_bytes(8, "little"))
    return bytes(out)


def selector(signature: str) -> bytes:
    return keccak256(signature.encode("ascii"))[:4]


# Precomputed canonical 4-byte selectors (verified live against Elysium 99901)
SEL_REGISTRY_GET = selector("get(bytes32)")  # 0x8eaa6ac0
SEL_IS_COMPOSITE = selector("isComposite(address)")  # 0xae6a0bab
SEL_BALANCE_OF = selector("balanceOf(address)")  # 0x70a08231
SEL_ALLOWANCE = selector("allowance(address,address)")  # 0xdd62ed3e
SEL_PREVIEW_REDEEM = selector("previewRedeem(uint256)")  # 0x4cdad506
SEL_ASSETS = selector("assets()")  # 0x71a97305
SEL_CLAIM_MASK = selector("claimMask()")  # 0x380ffbf6
SEL_HARVEST = selector("harvest(uint256)")  # 0xddc63262
SEL_REDEEM = selector("redeem(uint256,address,uint256,uint256[])")  # 0x815822c1
SEL_AGGREGATE3 = selector("aggregate3((address,bool,bytes)[])")  # 0x82ad56cb
SEL_AGGREGATE3_VALUE = selector("aggregate3Value((address,bool,uint256,bytes)[])")  # 0x174dea71
SEL_ZAP_IN = selector(
    "zapIn((address,uint256,(address,address,uint24,int24,address)[][],uint256[],address,uint256))"
)  # 0x90f92706
SEL_ZAP_OUT = selector(
    "zapOut((address,uint256,uint256,uint256[],(address,address,uint24,int24,address)[][],uint256[],address,uint256))"
)  # 0x0ce44e04
SEL_APPROVE = selector("approve(address,uint256)")  # 0x095ea7b3

SEL_ERR_BAD_ROUTE = "0x" + selector("BadRoute(uint256)").hex()
SEL_ERR_NATIVE_REFUSED = "0x" + selector("NativeRefused()").hex()


def is_valid_address(addr: str) -> bool:
    return bool(addr and ADDR_RE.match(addr.strip()))


def normalize_address(addr: str) -> str:
    clean = addr.strip()
    if not ADDR_RE.match(clean):
        raise ValueError(f"Invalid Elysium address: {addr}")
    return clean.lower()


def checksum_address(addr: str) -> str:
    clean = normalize_address(addr)[2:]
    hashed = keccak256(clean.encode("ascii")).hex()
    return "0x" + "".join(
        ch.upper() if ch in "abcdef" and int(hashed[i], 16) >= 8 else ch
        for i, ch in enumerate(clean)
    )


# --- Minimal Exact Solidity ABI Encoders / Decoders ---


def enc_uint256(val: int) -> bytes:
    if val < 0 or val >= (1 << 256):
        raise ValueError(f"uint256 out of range: {val}")
    return val.to_bytes(32, "big")


def enc_int24(val: int) -> bytes:
    if val < -(1 << 23) or val >= (1 << 23):
        raise ValueError(f"int24 out of range: {val}")
    return val.to_bytes(32, "big", signed=True)


def enc_address(addr: str) -> bytes:
    raw = bytes.fromhex(normalize_address(addr)[2:])
    return b"\x00" * 12 + raw


def enc_bool(val: bool) -> bytes:
    return enc_uint256(1 if val else 0)


def enc_bytes(data: bytes) -> bytes:
    pad = (32 - (len(data) % 32)) % 32
    return enc_uint256(len(data)) + data + (b"\x00" * pad)


def enc_uint256_array(values: list[int]) -> bytes:
    return enc_uint256(len(values)) + b"".join(enc_uint256(v) for v in values)


def enc_pool_key(hop: dict[str, Any]) -> bytes:
    """Encode static tuple PoolKey(address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)."""
    return (
        enc_address(hop["currency0"])
        + enc_address(hop["currency1"])
        + enc_uint256(int(hop["fee"]))
        + enc_int24(int(hop["tickSpacing"]))
        + enc_address(hop["hooks"])
    )


def enc_pool_key_array(hops: list[dict[str, Any]]) -> bytes:
    return enc_uint256(len(hops)) + b"".join(enc_pool_key(h) for h in hops)


def enc_pool_key_matrix(routes: list[list[dict[str, Any]]]) -> bytes:
    """Encode dynamic PoolKey[][] array."""
    n = len(routes)
    encoded_rows = [enc_pool_key_array(r) for r in routes]
    head = bytearray()
    tail = bytearray()
    offset = 32 * n
    for row in encoded_rows:
        head.extend(enc_uint256(offset))
        tail.extend(row)
        offset += len(row)
    return enc_uint256(n) + bytes(head) + bytes(tail)


# OpenZeppelin v5 ERC-7201 storage namespace for ERC20Upgradeable (`openzeppelin.storage.ERC20`):
# slot 0 = _balances, slot 1 = _allowances (verified live on Montra Composite contracts!)
_OZ_ERC7201_ERC20_BASE = (
    int.from_bytes(
        keccak256(enc_uint256(int.from_bytes(keccak256(b"openzeppelin.storage.ERC20"), "big") - 1)),
        "big",
    )
    & ~0xFF
)


def oz_erc7201_allowance_slot(owner: str, spender: str) -> str:
    """Return the exact storage slot for Composite._allowances[owner][spender] (OZ v5 ERC-7201)."""
    outer = keccak256(enc_address(owner) + enc_uint256(_OZ_ERC7201_ERC20_BASE + 1))
    return "0x" + keccak256(enc_address(spender) + outer).hex()


def encode_balance_of(account: str) -> bytes:
    return SEL_BALANCE_OF + enc_address(account)


def encode_allowance(owner: str, spender: str) -> bytes:
    return SEL_ALLOWANCE + enc_address(owner) + enc_address(spender)


def encode_approve(spender: str, amount_wei: int) -> str:
    return "0x" + (SEL_APPROVE + enc_address(spender) + enc_uint256(amount_wei)).hex()


def encode_preview_redeem(shares_wei: int) -> bytes:
    return SEL_PREVIEW_REDEEM + enc_uint256(shares_wei)


def encode_is_composite(composite: str) -> bytes:
    return SEL_IS_COMPOSITE + enc_address(composite)


def encode_registry_get(key_ascii: str) -> bytes:
    raw = key_ascii.encode("ascii")
    if len(raw) > 32:
        raise ValueError("Registry key exceeds 32 bytes")
    return SEL_REGISTRY_GET + raw.ljust(32, b"\x00")


def encode_harvest(mask: int) -> str:
    return "0x" + (SEL_HARVEST + enc_uint256(mask)).hex()


def encode_redeem(shares_wei: int, to: str, skip_mask: int, min_out: list[int]) -> str:
    """Encode Composite.redeem(uint256 shares, address to, uint256 skipMask, uint256[] minOut)."""
    # 4 top-level args: 3 static + 1 dynamic at offset 0x80 (128)
    payload = (
        SEL_REDEEM
        + enc_uint256(shares_wei)
        + enc_address(to)
        + enc_uint256(skip_mask)
        + enc_uint256(128)
        + enc_uint256_array(min_out)
    )
    return "0x" + payload.hex()


def encode_zap_in(
    composite: str,
    shares_wei: int,
    routes: list[list[dict[str, Any]]],
    max_spend: list[int],
    to: str,
    deadline: int,
) -> str:
    """Encode CompositeZapV3.zapIn(Buy calldata b) where Buy is a dynamic tuple."""
    routes_bytes = enc_pool_key_matrix(routes)
    max_spend_bytes = enc_uint256_array(max_spend)

    head_size = 6 * 32  # 192 bytes
    routes_offset = head_size
    max_spend_offset = head_size + len(routes_bytes)

    buy_struct = (
        enc_address(composite)
        + enc_uint256(shares_wei)
        + enc_uint256(routes_offset)
        + enc_uint256(max_spend_offset)
        + enc_address(to)
        + enc_uint256(deadline)
        + routes_bytes
        + max_spend_bytes
    )
    # Single dynamic tuple parameter starts at offset 0x20 (32)
    return "0x" + (SEL_ZAP_IN + enc_uint256(32) + buy_struct).hex()


def encode_zap_out(
    composite: str,
    shares_wei: int,
    skip_mask: int,
    min_assets: list[int],
    routes: list[list[dict[str, Any]]],
    min_out: list[int],
    to: str,
    deadline: int,
) -> str:
    """Encode CompositeZapV3.zapOut(Sell calldata s) where Sell is a dynamic tuple."""
    # Sell has 8 fields (head_size = 256):
    # 0: composite (address, static)
    # 1: shares (uint256, static)
    # 2: skipMask (uint256, static)
    # 3: minAssets (uint256[], dynamic -> offset)
    # 4: routes (PoolKey[][], dynamic -> offset)
    # 5: minOut (uint256[], dynamic -> offset)
    # 6: to (address, static)
    # 7: deadline (uint256, static)
    min_assets_bytes = enc_uint256_array(min_assets)
    routes_bytes = enc_pool_key_matrix(routes)
    min_out_bytes = enc_uint256_array(min_out)

    head_size = 8 * 32  # 256 bytes
    min_assets_off = head_size
    routes_off = min_assets_off + len(min_assets_bytes)
    min_out_off = routes_off + len(routes_bytes)

    sell_struct = (
        enc_address(composite)
        + enc_uint256(shares_wei)
        + enc_uint256(skip_mask)
        + enc_uint256(min_assets_off)
        + enc_uint256(routes_off)
        + enc_uint256(min_out_off)
        + enc_address(to)
        + enc_uint256(deadline)
        + min_assets_bytes
        + routes_bytes
        + min_out_bytes
    )
    return "0x" + (SEL_ZAP_OUT + enc_uint256(32) + sell_struct).hex()


def encode_aggregate3(calls: list[tuple[str, bool, bytes]]) -> str:
    """Encode Multicall3.aggregate3(Call3[] calldata calls)."""
    n = len(calls)
    encoded_items: list[bytes] = []
    for target, allow_failure, call_data in calls:
        # Call3 is dynamic: (address target, bool allowFailure, bytes callData)
        item = enc_address(target) + enc_bool(allow_failure) + enc_uint256(96) + enc_bytes(call_data)
        encoded_items.append(item)

    arr_head = bytearray()
    arr_tail = bytearray()
    offset = 32 * n
    for item in encoded_items:
        arr_head.extend(enc_uint256(offset))
        arr_tail.extend(item)
        offset += len(item)

    arr_encoded = enc_uint256(n) + bytes(arr_head) + bytes(arr_tail)
    return "0x" + (SEL_AGGREGATE3 + enc_uint256(32) + arr_encoded).hex()


def encode_aggregate3_value(calls: list[tuple[str, bool, int, bytes]]) -> str:
    """Encode Multicall3.aggregate3Value(Call3Value[] calldata calls)."""
    n = len(calls)
    encoded_items: list[bytes] = []
    for target, allow_failure, value_wei, call_data in calls:
        # Call3Value is dynamic: (address target, bool allowFailure, uint256 value, bytes callData) -> offset 128
        item = (
            enc_address(target)
            + enc_bool(allow_failure)
            + enc_uint256(value_wei)
            + enc_uint256(128)
            + enc_bytes(call_data)
        )
        encoded_items.append(item)

    arr_head = bytearray()
    arr_tail = bytearray()
    offset = 32 * n
    for item in encoded_items:
        arr_head.extend(enc_uint256(offset))
        arr_tail.extend(item)
        offset += len(item)

    arr_encoded = enc_uint256(n) + bytes(arr_head) + bytes(arr_tail)
    return "0x" + (SEL_AGGREGATE3_VALUE + enc_uint256(32) + arr_encoded).hex()


def decode_uint256_array(data: bytes) -> list[int]:
    if len(data) < 64:
        return []
    offset = int.from_bytes(data[0:32], "big")
    if offset + 32 > len(data):
        return []
    length = int.from_bytes(data[offset : offset + 32], "big")
    out: list[int] = []
    pos = offset + 32
    for _ in range(length):
        if pos + 32 > len(data):
            break
        out.append(int.from_bytes(data[pos : pos + 32], "big"))
        pos += 32
    return out


def decode_zap_out_result(hex_result: str) -> tuple[list[int], list[int]]:
    """Decode CompositeZapV3.zapOut return tuple (uint256[] amounts, uint256[] out)."""
    raw = bytes.fromhex(hex_result[2:] if hex_result.startswith("0x") else hex_result)
    if len(raw) < 128:
        return [], []
    off0 = int.from_bytes(raw[0:32], "big")
    off1 = int.from_bytes(raw[32:64], "big")
    if off0 + 32 > len(raw) or off1 + 32 > len(raw):
        return [], []
    amounts = decode_uint256_array(enc_uint256(32) + raw[off0:])
    outs = decode_uint256_array(enc_uint256(32) + raw[off1:])
    return amounts, outs


def decode_address_array(data: bytes) -> list[str]:
    if len(data) < 64:
        return []
    offset = int.from_bytes(data[0:32], "big")
    if offset + 32 > len(data):
        return []
    length = int.from_bytes(data[offset : offset + 32], "big")
    out: list[str] = []
    pos = offset + 32
    for _ in range(length):
        if pos + 32 > len(data):
            break
        out.append("0x" + data[pos + 12 : pos + 32].hex())
        pos += 32
    return out


def decode_aggregate3_result(hex_result: str) -> list[tuple[bool, bytes]]:
    raw = bytes.fromhex(hex_result[2:] if hex_result.startswith("0x") else hex_result)
    if len(raw) < 64:
        return []
    arr_offset = int.from_bytes(raw[0:32], "big")
    length = int.from_bytes(raw[arr_offset : arr_offset + 32], "big")
    base = arr_offset + 32
    results: list[tuple[bool, bytes]] = []
    for i in range(length):
        elem_rel = int.from_bytes(raw[base + i * 32 : base + (i + 1) * 32], "big")
        elem_pos = base + elem_rel
        success = int.from_bytes(raw[elem_pos : elem_pos + 32], "big") != 0
        bytes_rel = int.from_bytes(raw[elem_pos + 32 : elem_pos + 64], "big")
        bytes_pos = elem_pos + bytes_rel
        b_len = int.from_bytes(raw[bytes_pos : bytes_pos + 32], "big")
        ret_data = raw[bytes_pos + 32 : bytes_pos + 32 + b_len]
        results.append((success, ret_data))
    return results


# --- Live Elysium JSON-RPC Client & Pre-Sign Transaction Simulator ---


def decode_revert_error(rpc_error: dict[str, Any] | None, leg_symbols: list[str] | None = None) -> dict[str, Any]:
    """Decode Montra CompositeZapV3 / EVM revert payloads into clear user-facing diagnostics."""
    if not rpc_error:
        # No JSON-RPC error object at all: network failure or HTTP 429, not a contract revert.
        return {
            "code": "RpcUnavailable",
            "insufficientFunds": False,
            "insufficientLiquidity": False,
            "message": "Elysium RPC is busy or unreachable. Nothing was sent. Try again in a few seconds.",
        }
    err = rpc_error
    raw_msg = str(err.get("message") or "Execution reverted on Elysium.")
    data_hex = str(err.get("data") or "")

    # 1. Native balance insufficient funds check from Elysium node
    m_insuf = re.search(r"have\s+(\d+)\s+want\s+(\d+)", raw_msg)
    if "insufficient funds" in raw_msg.lower():
        have_hype = round(int(m_insuf.group(1)) / 1e18, 4) if m_insuf else None
        want_hype = round(int(m_insuf.group(2)) / 1e18, 4) if m_insuf else None
        msg = (
            f"Wallet has {have_hype:.4f} HYPE, needs at least {want_hype:.4f} HYPE (max cap + gas)."
            if (have_hype is not None and want_hype is not None)
            else "Wallet has insufficient HYPE for this transaction cap + gas."
        )
        return {
            "code": "InsufficientFunds",
            "insufficientFunds": True,
            "haveHype": have_hype,
            "wantHype": want_hype,
            "message": msg,
        }

    # 2. CompositeZapV3 Slipped(uint256 legIndex, uint256 spent, uint256 maxSpend) -> 0x26c4c2fa
    if data_hex.startswith("0x26c4c2fa") and len(data_hex) >= 10 + 192:
        raw = bytes.fromhex(data_hex[10:])
        leg_idx = int.from_bytes(raw[0:32], "big")
        spent_wei = int.from_bytes(raw[32:64], "big")
        max_wei = int.from_bytes(raw[64:96], "big")
        leg_sym = leg_symbols[leg_idx] if (leg_symbols and 0 <= leg_idx < len(leg_symbols)) else f"leg #{leg_idx}"
        spent_hype = spent_wei / 1e18
        max_hype = max_wei / 1e18
        over_pct = ((spent_wei - max_wei) / max_wei * 100.0) if max_wei > 0 else 0.0
        return {
            "code": "Slipped",
            "insufficientFunds": False,
            "insufficientLiquidity": False,
            "legIndex": leg_idx,
            "legSymbol": leg_sym,
            "spentHype": round(spent_hype, 4),
            "maxSpendHype": round(max_hype, 4),
            "overagePct": round(over_pct, 2),
            "message": (
                f"Slippage cap exceeded on {leg_sym} (Slipped): live pool route needs {spent_hype:.4f} HYPE "
                f"vs {max_hype:.4f} HYPE max cap (+{over_pct:.2f}%). Increase slippage or lower allocation size."
            ),
        }

    # 3. CompositeZapV3 PartialFill(uint256 legIndex) -> 0xbd4c547b
    if data_hex.startswith("0xbd4c547b"):
        leg_idx = None
        leg_sym = "an underlying pool"
        if len(data_hex) >= 10 + 64:
            raw = bytes.fromhex(data_hex[10 : 10 + 64])
            leg_idx = int.from_bytes(raw[0:32], "big")
            leg_sym = leg_symbols[leg_idx] if (leg_symbols and 0 <= leg_idx < len(leg_symbols)) else f"leg #{leg_idx}"
        return {
            "code": "PartialFill",
            "insufficientFunds": False,
            "insufficientLiquidity": True,
            "legIndex": leg_idx,
            "legSymbol": leg_sym,
            "message": (
                f"Insufficient pool liquidity on {leg_sym} (PartialFill): Uniswap v4 pools cannot fill this size in one zap. "
                "Lower your allocation size or split into smaller tranches."
            ),
        }

    # 4. CompositeZapV3 Expired(uint256) -> 0xf80dbaea (plus Expired() 0x203d82d8 / DeadlineExpired() 0x1ab7da6b)
    if (
        data_hex.startswith("0xf80dbaea")
        or data_hex.startswith("0x203d82d8")
        or data_hex.startswith("0x1ab7da6b")
    ):
        return {
            "code": "Expired",
            "insufficientFunds": False,
            "insufficientLiquidity": False,
            "message": "Transaction deadline expired (Expired). Refresh quote to build a fresh transaction before signing.",
        }

    # 5. CompositeZapV3 Short(uint256 have, uint256 need) -> 0x994fecf5
    if data_hex.startswith("0x994fecf5"):
        if len(data_hex) >= 10 + 128:
            raw = bytes.fromhex(data_hex[10 : 10 + 128])
            v0 = int.from_bytes(raw[0:32], "big") / 1e18
            v1 = int.from_bytes(raw[32:64], "big") / 1e18
            msg = (
                f"Insufficient HYPE value sent (Short): attached {v0:.6f} HYPE vs {v1:.6f} HYPE required. "
                "Refresh quote or increase slippage buffer."
            )
        else:
            msg = "Insufficient HYPE value sent (Short) to cover total leg spend. Refresh quote or increase slippage buffer."
        return {
            "code": "Short",
            "insufficientFunds": False,
            "insufficientLiquidity": False,
            "message": msg,
        }

    # 6. CompositeZapV3 BadRoute(uint256 index) & NativeRefused()
    if data_hex.startswith(SEL_ERR_BAD_ROUTE):
        leg_idx = None
        leg_sym = "an underlying leg"
        if len(data_hex) >= 10 + 64:
            raw = bytes.fromhex(data_hex[10 : 10 + 64])
            leg_idx = int.from_bytes(raw[0:32], "big")
            leg_sym = leg_symbols[leg_idx] if (leg_symbols and 0 <= leg_idx < len(leg_symbols)) else f"leg #{leg_idx}"
        return {
            "code": "BadRoute",
            "insufficientFunds": False,
            "insufficientLiquidity": False,
            "legIndex": leg_idx,
            "legSymbol": leg_sym,
            "message": f"Invalid swap route on {leg_sym} (BadRoute). Refresh quote or use Redeem in-kind.",
        }

    if data_hex.startswith(SEL_ERR_NATIVE_REFUSED):
        return {
            "code": "NativeRefused",
            "insufficientFunds": False,
            "insufficientLiquidity": False,
            "message": "Recipient address refused native HYPE transfer (NativeRefused).",
        }

    # 7. Standard Solidity Error(string) -> 0x08c379a0
    if data_hex.startswith("0x08c379a0") and len(data_hex) >= 10 + 128:
        try:
            raw = bytes.fromhex(data_hex[10:])
            str_off = int.from_bytes(raw[0:32], "big")
            str_len = int.from_bytes(raw[str_off : str_off + 32], "big")
            reason = raw[str_off + 32 : str_off + 32 + str_len].decode("utf-8", errors="replace")
            return {
                "code": "RevertString",
                "insufficientFunds": False,
                "insufficientLiquidity": False,
                "message": f"Contract reverted: {reason}",
            }
        except Exception:
            pass

    return {
        "code": "ExecutionReverted",
        "insufficientFunds": False,
        "insufficientLiquidity": False,
        "data": data_hex or None,
        "message": f"Simulation reverted: {raw_msg}" + (f" ({data_hex[:10]})" if data_hex.startswith("0x") else ""),
    }


def montra_recommended_gas(estimated_gas: int) -> int:
    """Official Montra integration gas sizing: ceil(estimate * 1.5) + 150,000."""
    return ((int(estimated_gas) * 3) + 1) // 2 + 150_000


class ElysiumRPCError(RuntimeError):
    def __init__(self, message: str, rpc_error: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.rpc_error = rpc_error or {}


class ElysiumRPC:
    """Thread-safe Elysium Mainnet (99901) JSON-RPC client with short TTL cache for registry/block."""

    def __init__(
        self,
        rpc_url: str = ELYSIUM_RPC_URL,
        public_rpc_url: str = PUBLIC_ELYSIUM_RPC_URL,
        timeout: float = 12.0,
    ) -> None:
        self.rpc_url = rpc_url
        self.public_rpc_url = public_rpc_url
        self.timeout = timeout
        self._tx_sender_cache: dict[str, str] = {}
        self._lock = threading.Lock()
        self._registry_cache: tuple[float, dict[str, Any]] | None = None
        self._registry_inflight: threading.Event | None = None
        self._verified_composites: set[tuple[str, str]] = set()

    def _call_url(self, url: str, method: str, params: list[Any], retries: int = 0) -> Any:
        payload = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode("utf-8")
        last_exc: Exception | None = None
        for attempt in range(retries + 1):
            req = urllib.request.Request(
                url,
                data=payload,
                headers={"Content-Type": "application/json", "User-Agent": "MontraLoom/1.0"},
                method="POST",
            )
            try:
                with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                    body = json.loads(resp.read().decode("utf-8"))
                if "error" in body and body["error"]:
                    raise ElysiumRPCError(f"RPC {method} error: {body['error']}", rpc_error=body["error"])
                return body.get("result")
            except urllib.error.HTTPError as exc:
                if exc.code == 429 and attempt < retries:
                    time.sleep(0.6 * (attempt + 1))
                    last_exc = exc
                    continue
                raise ElysiumRPCError(f"RPC {method} failed: {exc}") from exc
            except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as exc:
                if attempt < retries:
                    time.sleep(0.4 * (attempt + 1))
                    last_exc = exc
                    continue
                raise ElysiumRPCError(f"RPC {method} failed: {exc}") from exc
        raise ElysiumRPCError(f"RPC {method} failed: {last_exc}")

    def call(self, method: str, params: list[Any]) -> Any:
        return self._call_url(self.rpc_url, method, params, retries=0)

    def call_public_override(self, method: str, params: list[Any]) -> Any:
        """Call Elysium's public RPC (which serves eth_call stateOverride, per Montra /docs/integrate)."""
        return self._call_url(self.public_rpc_url, method, params, retries=2)

    def simulate_tx(
        self,
        to: str,
        data: str,
        value_wei: int = 0,
        sender: str | None = None,
        leg_symbols: list[str] | None = None,
        decode_zap_spend: bool = False,
        require_sender_for_route: bool = False,
        gas_price_wei: int | None = None,
    ) -> dict[str, Any]:
        """Simulate transaction via live eth_call + eth_estimateGas and compute Montra 1.5x + 150k gas + HYPE gas fee."""
        norm_to = normalize_address(to)
        if norm_to in BURN_SENTINEL_ADDRESSES:
            err_obj = {
                "code": "InvalidTarget",
                "insufficientFunds": False,
                "insufficientLiquidity": False,
                "message": "Refusing to simulate or execute against a zero or burn contract address.",
            }
            return {
                "ok": False,
                "routeOk": False,
                "senderOk": False,
                "senderChecked": bool(sender),
                "insufficientFunds": False,
                "estimatedGas": None,
                "gasLimit": None,
                "gasLimitDec": None,
                "gasPriceWei": None,
                "gasPriceGwei": None,
                "estGasCostHype": None,
                "spentPerLegWei": None,
                "spentTotalHype": None,
                "decodedError": err_obj,
                "message": err_obj["message"],
            }

        base_call: dict[str, Any] = {"to": norm_to, "data": data}
        if value_wei > 0:
            base_call["value"] = hex(value_wei)

        route_call = dict(base_call)
        if require_sender_for_route and sender:
            route_call["from"] = normalize_address(sender)

        route_ok = False
        spent_legs_wei: list[int] | None = None
        est_gas: int | None = None
        decoded_err: dict[str, Any] | None = None

        # Resolve gas price from argument or cached registry without extra roundtrip
        resolved_gas_wei = gas_price_wei
        if resolved_gas_wei is None:
            with self._lock:
                if self._registry_cache and self._registry_cache[1].get("gasPriceWei"):
                    resolved_gas_wei = int(self._registry_cache[1]["gasPriceWei"])

        # Batch initial eth_call + eth_estimateGas (+ optional sender eth_call & eth_gasPrice) in 1 RPC roundtrip!
        batch_reqs: list[tuple[str, list[Any]]] = [
            ("eth_call", [route_call, "latest"]),
            ("eth_estimateGas", [route_call, "latest"]),
        ]
        sender_call_idx: int | None = None
        if sender and not require_sender_for_route:
            sender_call = dict(base_call)
            sender_call["from"] = normalize_address(sender)
            sender_call_idx = len(batch_reqs)
            batch_reqs.append(("eth_call", [sender_call, "latest"]))
        gas_price_idx: int | None = None
        if resolved_gas_wei is None:
            gas_price_idx = len(batch_reqs)
            batch_reqs.append(("eth_gasPrice", []))

        batch_items = self.batch(batch_reqs)
        route_item = batch_items[0]
        gas_item = batch_items[1]

        if "error" in route_item and route_item["error"]:
            decoded_err = decode_revert_error(route_item["error"], leg_symbols=leg_symbols)
        else:
            route_ok = True
            res_hex = route_item.get("result")
            if decode_zap_spend and res_hex and res_hex.startswith("0x") and len(res_hex) > 10:
                spent_legs_wei = decode_uint256_array(bytes.fromhex(res_hex[2:]))

        if route_ok and "error" not in gas_item and gas_item.get("result"):
            try:
                est_gas = int(gas_item["result"], 16)
            except (ValueError, TypeError):
                est_gas = None

        if gas_price_idx is not None and "error" not in batch_items[gas_price_idx] and batch_items[gas_price_idx].get("result"):
            try:
                resolved_gas_wei = int(batch_items[gas_price_idx]["result"], 16)
            except (ValueError, TypeError):
                resolved_gas_wei = None

        # Sender-specific eth_call preflight (required by Montra /docs/integrate)
        sender_ok = route_ok
        insufficient_funds = False
        sender_err: dict[str, Any] | None = None
        if sender_call_idx is not None:
            s_item = batch_items[sender_call_idx]
            if "error" in s_item and s_item["error"]:
                sender_ok = False
                sender_err = decode_revert_error(s_item["error"], leg_symbols=leg_symbols)
                insufficient_funds = bool(sender_err.get("insufficientFunds"))
            else:
                sender_ok = True
                if est_gas is None:
                    try:
                        sender_call = dict(base_call)
                        sender_call["from"] = normalize_address(sender)
                        est_gas = int(self.call("eth_estimateGas", [sender_call, "latest"]), 16)
                    except ElysiumRPCError:
                        pass
        elif require_sender_for_route and decoded_err:
            insufficient_funds = bool(decoded_err.get("insufficientFunds"))

        rec_gas = montra_recommended_gas(est_gas) if est_gas else None
        est_gas_cost_hype = (
            round((est_gas * resolved_gas_wei) / 1e18, 6)
            if (est_gas and resolved_gas_wei and resolved_gas_wei > 0)
            else None
        )
        gas_price_gwei = round(resolved_gas_wei / 1e9, 4) if (resolved_gas_wei and resolved_gas_wei > 0) else None
        active_err = decoded_err if not route_ok else sender_err
        ok = bool(route_ok and sender_ok)

        if ok:
            msg = f"Simulation passed on Elysium (est. {est_gas:,} gas · limit {rec_gas:,})." if (est_gas and rec_gas) else "Simulation passed on Elysium."
        else:
            msg = (active_err or {}).get("message") or "Simulation failed on Elysium."

        return {
            "ok": ok,
            "routeOk": route_ok,
            "senderOk": sender_ok,
            "senderChecked": bool(sender),
            "insufficientFunds": insufficient_funds,
            "estimatedGas": est_gas,
            "gasLimit": hex(rec_gas) if rec_gas else None,
            "gasLimitDec": rec_gas,
            "gasPriceWei": resolved_gas_wei,
            "gasPriceGwei": gas_price_gwei,
            "estGasCostHype": est_gas_cost_hype,
            "spentPerLegWei": spent_legs_wei,
            "spentTotalHype": round(sum(spent_legs_wei) / 1e18, 6) if spent_legs_wei else None,
            "decodedError": active_err,
            "message": msg,
        }

    def batch(self, requests: list[tuple[str, list[Any]]]) -> list[Any]:
        payload = json.dumps(
            [{"jsonrpc": "2.0", "id": idx + 1, "method": m, "params": p} for idx, (m, p) in enumerate(requests)]
        ).encode("utf-8")
        req = urllib.request.Request(
            self.rpc_url,
            data=payload,
            headers={"Content-Type": "application/json", "User-Agent": "MontraLoom/1.0"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                items = json.loads(resp.read().decode("utf-8"))
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as exc:
            raise ElysiumRPCError(f"RPC batch failed: {exc}") from exc

        by_id = {item["id"]: item for item in items}
        return [by_id.get(idx + 1, {}) for idx in range(len(requests))]

    def get_tx_senders(self, tx_hashes: list[str]) -> dict[str, str]:
        """Map txHash -> tx.from (the wallet that signed). Mined senders never change, so they are cached for good."""
        wanted = [h.lower() for h in dict.fromkeys(tx_hashes) if h]
        with self._lock:
            missing = [h for h in wanted if h not in self._tx_sender_cache]
        for i in range(0, len(missing), 25):
            chunk = missing[i : i + 25]
            try:
                items = self.batch([("eth_getTransactionByHash", [h]) for h in chunk])
            except ElysiumRPCError:
                break  # Tape still renders; unresolved rows fall back to Montra's own account/to fields.
            with self._lock:
                for h, item in zip(chunk, items):
                    sender = ((item or {}).get("result") or {}).get("from")
                    if sender:
                        self._tx_sender_cache[h] = sender.lower()
                while len(self._tx_sender_cache) > 5000:
                    self._tx_sender_cache.pop(next(iter(self._tx_sender_cache)))
        with self._lock:
            return {h: self._tx_sender_cache[h] for h in wanted if h in self._tx_sender_cache}

    def aggregate3(self, calls: list[tuple[str, bool, bytes]]) -> list[tuple[bool, bytes]]:
        if not calls:
            return []
        data = encode_aggregate3(calls)
        res = self.call("eth_call", [{"to": MULTICALL3_ADDRESS, "data": data}, "latest"])
        return decode_aggregate3_result(res)

    def get_verified_registry(self, force: bool = False) -> dict[str, Any]:
        """Verify Montra's live official contract addresses directly against pinned Registry 0xF1E2...2aa7."""
        now = time.monotonic()
        leader_event: threading.Event | None = None
        wait_event: threading.Event | None = None
        with self._lock:
            if not force and self._registry_cache and self._registry_cache[0] > now:
                return self._registry_cache[1]
            if not force and self._registry_inflight is not None:
                wait_event = self._registry_inflight
            else:
                leader_event = threading.Event()
                self._registry_inflight = leader_event

        if wait_event is not None:
            wait_event.wait(timeout=self.timeout + 2.0)
            with self._lock:
                if self._registry_cache and self._registry_cache[0] > time.monotonic():
                    return self._registry_cache[1]

        try:
            calls = [
                (MONTRA_REGISTRY_ADDRESS, True, encode_registry_get("compositeFactory")),
                (MONTRA_REGISTRY_ADDRESS, True, encode_registry_get("compositeZap")),
                (MONTRA_REGISTRY_ADDRESS, True, encode_registry_get("poolManager")),
            ]
            batch_res = self.batch([
                ("eth_blockNumber", []),
                ("eth_gasPrice", []),
                ("eth_call", [{"to": MULTICALL3_ADDRESS, "data": encode_aggregate3(calls)}, "latest"]),
            ])
            block_num = int(batch_res[0].get("result", "0x0"), 16)
            gas_wei = int(batch_res[1].get("result", "0x0"), 16)
            mc_res = decode_aggregate3_result(batch_res[2].get("result", "0x"))

            def _extract_addr(idx: int) -> str:
                if idx < len(mc_res) and mc_res[idx][0] and len(mc_res[idx][1]) >= 32:
                    return checksum_address("0x" + mc_res[idx][1][-20:].hex())
                return ZERO_ADDRESS

            factory = _extract_addr(0)
            zap = _extract_addr(1)
            pool_manager = _extract_addr(2)

            verified_ok = (
                factory.lower() not in BURN_SENTINEL_ADDRESSES
                and zap.lower() not in BURN_SENTINEL_ADDRESSES
                and pool_manager.lower() not in BURN_SENTINEL_ADDRESSES
            )
            verified = {
                "chainId": ELYSIUM_CHAIN_ID,
                "chainName": "Elysium Mainnet",
                "rpcUrl": ELYSIUM_RPC_URL,
                "explorerUrl": ELYSIUM_EXPLORER_URL,
                "blockNumber": block_num,
                "gasPriceWei": gas_wei,
                "gasPriceGwei": round(gas_wei / 1e9, 4),
                "registry": MONTRA_REGISTRY_ADDRESS,
                "multicall3": MULTICALL3_ADDRESS,
                "compositeFactory": factory,
                "compositeZap": zap,
                "poolManager": pool_manager,
                "whype": WHYPE_ADDRESS,
                "verifiedOnChain": verified_ok,
                "checkedAt": int(time.time()),
            }
            # NEVER cache failed Registry resolutions!
            if verified_ok:
                with self._lock:
                    self._registry_cache = (time.monotonic() + 30.0, verified)
            return verified
        finally:
            if leader_event is not None:
                with self._lock:
                    if self._registry_inflight is leader_event:
                        self._registry_inflight = None
                leader_event.set()

    def scan_wallet_composites(self, wallet: str, composite_addresses: list[str]) -> dict[str, Any]:
        """Scan native HYPE + all Montra composite balances + live on-chain previewRedeem in 2 fast RPC calls."""
        norm_wallet = normalize_address(wallet)
        bal_calls = [(addr, True, encode_balance_of(norm_wallet)) for addr in composite_addresses]

        batch_res = self.batch([
            ("eth_blockNumber", []),
            ("eth_getBalance", [norm_wallet, "latest"]),
            ("eth_call", [{"to": MULTICALL3_ADDRESS, "data": encode_aggregate3(bal_calls)}, "latest"]),
        ])
        block_num = int(batch_res[0].get("result", "0x0"), 16)
        hype_wei = int(batch_res[1].get("result", "0x0"), 16)
        bal_decoded = decode_aggregate3_result(batch_res[2].get("result", "0x"))

        held_balances: dict[str, int] = {}
        for addr, (ok, raw) in zip(composite_addresses, bal_decoded):
            if ok and len(raw) >= 32:
                bal = int.from_bytes(raw[:32], "big")
                if bal > 0:
                    held_balances[addr.lower()] = bal

        # Second batch: for every held composite, call on-chain previewRedeem(bal), assets(), claimMask()
        redeem_map: dict[str, dict[str, Any]] = {}
        if held_balances:
            held_addrs = list(held_balances.keys())
            detail_calls: list[tuple[str, bool, bytes]] = []
            for addr in held_addrs:
                detail_calls.append((addr, True, encode_preview_redeem(held_balances[addr])))
                detail_calls.append((addr, True, SEL_ASSETS))
                detail_calls.append((addr, True, SEL_CLAIM_MASK))
            detail_res = self.aggregate3(detail_calls)
            for idx, addr in enumerate(held_addrs):
                ok_pr, raw_pr = detail_res[idx * 3]
                ok_as, raw_as = detail_res[idx * 3 + 1]
                ok_cm, raw_cm = detail_res[idx * 3 + 2]
                redeem_map[addr] = {
                    "balanceWei": held_balances[addr],
                    "previewAmountsWei": decode_uint256_array(raw_pr) if ok_pr else [],
                    "assets": decode_address_array(raw_as) if ok_as else [],
                    "claimMask": int.from_bytes(raw_cm[:32], "big") if (ok_cm and len(raw_cm) >= 32) else 0,
                }

        return {
            "wallet": checksum_address(norm_wallet),
            "blockNumber": block_num,
            "nativeHypeWei": hype_wei,
            "nativeHype": hype_wei / 1e18,
            "scannedCount": len(composite_addresses),
            "holdings": redeem_map,
        }

    def check_harvest_bits(self, composite: str, claim_mask: int) -> dict[str, Any]:
        """Dry-run harvest(1 << i) via Multicall3 eth_call so users never hit a reverting leg."""
        norm = normalize_address(composite)
        bits = [i for i in range(16) if (claim_mask >> i) & 1]
        if not bits:
            return {"claimMask": 0, "safeMask": 0, "healthyBits": [], "revertingBits": []}

        calls = [(norm, True, SEL_HARVEST + enc_uint256(1 << b)) for b in bits]
        res = self.aggregate3(calls)
        healthy: list[int] = []
        reverting: list[int] = []
        safe_mask = 0
        for b, (ok, _) in zip(bits, res):
            if ok:
                healthy.append(b)
                safe_mask |= 1 << b
            else:
                reverting.append(b)
        return {
            "claimMask": claim_mask,
            "safeMask": safe_mask,
            "healthyBits": healthy,
            "revertingBits": reverting,
        }

    def check_unharvested_rewards(
        self,
        composite: str,
        shares_wei: int,
        claim_mask: int,
        safe_mask: int | None = None,
    ) -> dict[str, Any]:
        """Atomically compare previewRedeem(shares) BEFORE vs AFTER harvest(safeMask) in one Multicall3 eth_call."""
        norm = normalize_address(composite)
        if claim_mask <= 0 or shares_wei <= 0:
            return {"hasClaimableRewards": False, "safeMask": 0, "beforeWei": [], "afterWei": [], "deltasWei": []}

        if safe_mask is None:
            safe_mask = self.check_harvest_bits(norm, claim_mask)["safeMask"]
        if safe_mask <= 0:
            return {"hasClaimableRewards": False, "safeMask": 0, "beforeWei": [], "afterWei": [], "deltasWei": []}

        try:
            mc = self.aggregate3([
                (norm, True, encode_preview_redeem(shares_wei)),
                (norm, True, SEL_HARVEST + enc_uint256(safe_mask)),
                (norm, True, encode_preview_redeem(shares_wei)),
            ])
        except ElysiumRPCError:
            return {"hasClaimableRewards": False, "safeMask": safe_mask, "beforeWei": [], "afterWei": [], "deltasWei": []}

        if len(mc) < 3 or not (mc[0][0] and mc[1][0] and mc[2][0]):
            return {"hasClaimableRewards": False, "safeMask": safe_mask, "beforeWei": [], "afterWei": [], "deltasWei": []}

        before = decode_uint256_array(mc[0][1])
        after = decode_uint256_array(mc[2][1])
        if not before or len(before) != len(after):
            return {"hasClaimableRewards": False, "safeMask": safe_mask, "beforeWei": before, "afterWei": after, "deltasWei": []}

        deltas = [max(0, a - b) for a, b in zip(after, before)]
        return {
            "hasClaimableRewards": any(d > 0 for d in deltas),
            "safeMask": safe_mask,
            "beforeWei": before,
            "afterWei": after,
            "deltasWei": deltas,
        }

    def verify_is_composite(self, factory: str, composite: str) -> bool:
        norm_factory = normalize_address(factory)
        if norm_factory in BURN_SENTINEL_ADDRESSES:
            return False
        norm_comp = normalize_address(composite)
        key = (norm_factory, norm_comp)
        with self._lock:
            if key in self._verified_composites:
                return True
        res = self.call(
            "eth_call",
            [{"to": norm_factory, "data": "0x" + encode_is_composite(norm_comp).hex()}, "latest"],
        )
        raw = bytes.fromhex(res[2:] if res and res.startswith("0x") else "")
        ok = bool(len(raw) >= 32 and int.from_bytes(raw[:32], "big") != 0)
        if ok:
            with self._lock:
                self._verified_composites.add(key)
        return ok
