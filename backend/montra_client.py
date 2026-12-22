"""Rate-limit-aware, TTL-cached client for the Montra Composites public API."""

from __future__ import annotations

import asyncio
import json
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from typing import Any

DEFAULT_BASE_URL = "https://api.montramarkets.xyz"


@dataclass
class CacheEntry:
    value: Any
    expires_at: float
    stored_at: float


@dataclass
class ClientMetrics:
    requests_total: int = 0
    cache_hits: int = 0
    cache_misses: int = 0
    rate_limit_retries: int = 0
    errors_total: int = 0
    last_latency_ms: float = 0.0
    latencies_ms: list[float] = field(default_factory=list)

    def record_latency(self, ms: float) -> None:
        self.last_latency_ms = round(ms, 2)
        self.latencies_ms.append(ms)
        if len(self.latencies_ms) > 100:
            self.latencies_ms = self.latencies_ms[-100:]

    def summary(self) -> dict[str, Any]:
        avg_ms = (
            round(sum(self.latencies_ms) / len(self.latencies_ms), 2)
            if self.latencies_ms
            else 0.0
        )
        total_lookups = self.cache_hits + self.cache_misses
        hit_rate = round((self.cache_hits / total_lookups) * 100, 1) if total_lookups else 0.0
        return {
            "requestsTotal": self.requests_total,
            "cacheHits": self.cache_hits,
            "cacheMisses": self.cache_misses,
            "cacheHitRatePct": hit_rate,
            "rateLimitRetries": self.rate_limit_retries,
            "errorsTotal": self.errors_total,
            "lastLatencyMs": self.last_latency_ms,
            "avgLatencyMs": avg_ms,
        }


class MontraAPIError(RuntimeError):
    """Raised when the Montra Composites API returns an unrecoverable error."""

    def __init__(self, message: str, status_code: int | None = None, path: str = ""):
        super().__init__(message)
        self.status_code = status_code
        self.path = path


class MontraClient:
    """Thread-safe synchronous + async-compatible Montra Composites API client."""

    def __init__(
        self,
        base_url: str = DEFAULT_BASE_URL,
        timeout: float = 12.0,
        max_retries: int = 3,
        user_agent: str = "MontraLoom/1.0",
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout
        self.max_retries = max_retries
        self.user_agent = user_agent
        self._cache: dict[str, CacheEntry] = {}
        self._inflight: dict[str, threading.Event] = {}
        self._lock = threading.Lock()
        self.metrics = ClientMetrics()

    def clear_cache(self) -> None:
        with self._lock:
            self._cache.clear()

    def _get_cached(self, key: str) -> Any | None:
        now = time.monotonic()
        with self._lock:
            entry = self._cache.get(key)
            if entry and entry.expires_at > now:
                self.metrics.cache_hits += 1
                return entry.value
            if entry:
                self._cache.pop(key, None)
            self.metrics.cache_misses += 1
        return None

    def _set_cached(self, key: str, value: Any, ttl_seconds: float) -> None:
        if ttl_seconds <= 0:
            return
        now = time.monotonic()
        with self._lock:
            self._cache[key] = CacheEntry(
                value=value,
                expires_at=now + ttl_seconds,
                stored_at=now,
            )

    def get_json(
        self,
        path: str,
        params: dict[str, Any] | None = None,
        ttl_seconds: float = 15.0,
        bypass_cache: bool = False,
    ) -> Any:
        query_items = []
        if params:
            for k, v in sorted(params.items()):
                if v is not None and v != "":
                    query_items.append((k, str(v)))
        qs = urllib.parse.urlencode(query_items)
        full_path = f"{path}?{qs}" if qs else path

        leader_event: threading.Event | None = None
        if not bypass_cache and ttl_seconds > 0:
            wait_event: threading.Event | None = None
            with self._lock:
                now = time.monotonic()
                entry = self._cache.get(full_path)
                if entry and entry.expires_at > now:
                    self.metrics.cache_hits += 1
                    return entry.value
                if entry:
                    self._cache.pop(full_path, None)
                wait_event = self._inflight.get(full_path)
                if wait_event is None:
                    self.metrics.cache_misses += 1
                    leader_event = threading.Event()
                    self._inflight[full_path] = leader_event

            if wait_event is not None:
                wait_event.wait(timeout=self.timeout + 2.0)
                cached = self._get_cached(full_path)
                if cached is not None:
                    return cached

        url = f"{self.base_url}{full_path}"
        last_error: Exception | None = None

        try:
            for attempt in range(self.max_retries + 1):
                req = urllib.request.Request(
                    url,
                    headers={
                        "Accept": "application/json",
                        "User-Agent": self.user_agent,
                    },
                    method="GET",
                )
                t0 = time.perf_counter()
                try:
                    with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                        body = resp.read().decode("utf-8")
                        elapsed_ms = (time.perf_counter() - t0) * 1000.0
                        with self._lock:
                            self.metrics.requests_total += 1
                            self.metrics.record_latency(elapsed_ms)
                        payload = json.loads(body)
                        self._set_cached(full_path, payload, ttl_seconds)
                        return payload
                except urllib.error.HTTPError as exc:
                    status = exc.code
                    if status == 429 and attempt < self.max_retries:
                        retry_after_raw = exc.headers.get("Retry-After") if exc.headers else None
                        try:
                            delay = min(float(retry_after_raw), 10.0) if retry_after_raw else (0.75 * (2**attempt))
                        except ValueError:
                            delay = 0.75 * (2**attempt)
                        with self._lock:
                            self.metrics.rate_limit_retries += 1
                        time.sleep(delay)
                        last_error = exc
                        continue
                    if 500 <= status < 600 and attempt < self.max_retries:
                        time.sleep(0.5 * (2**attempt))
                        last_error = exc
                        continue
                    with self._lock:
                        self.metrics.errors_total += 1
                    err_body = ""
                    try:
                        err_body = exc.read().decode("utf-8", errors="replace")[:300]
                    except Exception:
                        pass
                    raise MontraAPIError(
                        f"HTTP {status} on {full_path}: {err_body or exc.reason}",
                        status_code=status,
                        path=full_path,
                    ) from exc
                except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as exc:
                    if attempt < self.max_retries:
                        time.sleep(0.4 * (2**attempt))
                        last_error = exc
                        continue
                    with self._lock:
                        self.metrics.errors_total += 1
                    raise MontraAPIError(
                        f"Request failed on {full_path}: {exc}",
                        path=full_path,
                    ) from exc

            raise MontraAPIError(
                f"Exhausted retries on {full_path}: {last_error}",
                path=full_path,
            )
        finally:
            if leader_event is not None:
                with self._lock:
                    if self._inflight.get(full_path) is leader_event:
                        self._inflight.pop(full_path, None)
                leader_event.set()

    async def aget_json(
        self,
        path: str,
        params: dict[str, Any] | None = None,
        ttl_seconds: float = 15.0,
        bypass_cache: bool = False,
    ) -> Any:
        return await asyncio.to_thread(
            self.get_json,
            path,
            params,
            ttl_seconds,
            bypass_cache,
        )

    def get_config(self, bypass_cache: bool = False) -> dict[str, Any]:
        return self.get_json("/api/composites/config", ttl_seconds=60.0, bypass_cache=bypass_cache)

    def list_composites(
        self,
        sort: str = "held",
        show: str = "all",
        limit: int = 100,
        search: str | None = None,
        asset: str | None = None,
        creator: str | None = None,
        cursor: str | None = None,
        bypass_cache: bool = False,
    ) -> dict[str, Any]:
        return self.get_json(
            "/api/composites",
            params={
                "sort": sort,
                "show": show,
                "limit": max(1, min(100, int(limit))),
                "search": search,
                "asset": asset,
                "creator": creator,
                "cursor": cursor,
            },
            ttl_seconds=15.0,
            bypass_cache=bypass_cache,
        )

    def list_all_composites(self, show: str = "all", bypass_cache: bool = False) -> list[dict[str, Any]]:
        results: list[dict[str, Any]] = []
        cursor: str | None = None
        for _ in range(10):
            page = self.list_composites(
                sort="held",
                show=show,
                limit=100,
                cursor=cursor,
                bypass_cache=bypass_cache,
            )
            batch = page.get("composites") or []
            results.extend(batch)
            cursor = page.get("next")
            if not cursor or not batch:
                break
        return results

    def get_composite(self, address: str, bypass_cache: bool = False) -> dict[str, Any]:
        addr = address.strip().lower()
        return self.get_json(f"/api/composites/{addr}", ttl_seconds=15.0, bypass_cache=bypass_cache)

    def get_holders(self, address: str, limit: int = 50, bypass_cache: bool = False) -> dict[str, Any]:
        addr = address.strip().lower()
        return self.get_json(
            f"/api/composites/{addr}/holders",
            params={"limit": max(1, min(100, int(limit)))},
            ttl_seconds=30.0,
            bypass_cache=bypass_cache,
        )

    def get_activity(
        self,
        limit: int = 50,
        cursor: str | None = None,
        bypass_cache: bool = False,
    ) -> dict[str, Any]:
        return self.get_json(
            "/api/composites/activity",
            params={"limit": max(1, min(100, int(limit))), "cursor": cursor},
            ttl_seconds=10.0,
            bypass_cache=bypass_cache,
        )

    def get_assets(
        self,
        search: str | None = None,
        limit: int = 100,
        bypass_cache: bool = False,
    ) -> dict[str, Any]:
        return self.get_json(
            "/api/composites/assets",
            params={"search": search, "limit": max(1, min(100, int(limit)))},
            ttl_seconds=90.0,
            bypass_cache=bypass_cache,
        )
