"""Process-wide per-origin HTTP connection pool with bounded concurrency and clean shutdown.

Security invariants (M7-03 / G03):
- Clients are keyed strictly by authorized origin (scheme, host, port).
- No API key, Authorization header, or upstream cookies are ever stored on a pooled client.
- follow_redirects=False and trust_env=False prevent redirect and proxy bypasses.
- Graceful shutdown stops accepting new requests, drains in-flight calls, and closes all pools.
"""

from __future__ import annotations

import asyncio
import os
import threading
import time
from collections.abc import AsyncIterator, Iterator
from contextlib import asynccontextmanager, contextmanager
from http.cookiejar import CookieJar
from urllib.parse import SplitResult

import httpx

from app.telemetry import AsyncTracingTransport, TracingTransport


class _NullCookieJar(CookieJar):
    """Stateless cookie jar so upstream Set-Cookie headers can never leak across users/workspaces."""

    def set_cookie(self, cookie) -> None:  # type: ignore[override]
        return

    def extract_cookies(self, response, request) -> None:  # type: ignore[override]
        return


def _env_int(name: str, default: int, minimum: int = 1, maximum: int = 2048) -> int:
    raw = (os.getenv(name) or "").strip()
    if not raw:
        return default
    try:
        val = int(raw)
    except ValueError:
        return default
    return max(minimum, min(maximum, val))


def _env_float(name: str, default: float, minimum: float = 0.1, maximum: float = 300.0) -> float:
    raw = (os.getenv(name) or "").strip()
    if not raw:
        return default
    try:
        val = float(raw)
    except ValueError:
        return default
    return max(minimum, min(maximum, val))


def origin_key(url: SplitResult) -> tuple[str, str, int]:
    scheme = url.scheme.lower()
    host = (url.hostname or "").lower()
    port = url.port if url.port is not None else (443 if scheme == "https" else 80)
    return (scheme, host, port)


class PoolRejected(Exception):
    """Raised when the outbound pool is overloaded or draining."""

    def __init__(self, category: str) -> None:
        super().__init__(category)
        self.category = category


class OutboundPool:
    """Thread-safe per-origin httpx.Client pool with bounded in-flight concurrency."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._cond = threading.Condition(self._lock)
        self._clients: dict[tuple[str, str, int], httpx.Client] = {}
        self._draining = False
        self._active = 0
        self._max_inflight = _env_int("AI_MAX_INFLIGHT", 128, minimum=1, maximum=1024)
        self._queue_wait = _env_float("AI_QUEUE_WAIT_SECONDS", 15.0, minimum=0.05, maximum=120.0)
        self._max_connections = _env_int("AI_HTTP_MAX_CONNECTIONS", 128, minimum=1, maximum=1024)
        self._max_keepalive = _env_int("AI_HTTP_MAX_KEEPALIVE", 128, minimum=0, maximum=1024)
        self._keepalive_expiry = _env_float("AI_HTTP_KEEPALIVE_EXPIRY", 60.0, minimum=1.0, maximum=300.0)

    def _limits(self) -> httpx.Limits:
        return httpx.Limits(
            max_connections=self._max_connections,
            max_keepalive_connections=min(self._max_keepalive, self._max_connections),
            keepalive_expiry=self._keepalive_expiry,
        )

    def get_client(self, key: tuple[str, str, int]) -> httpx.Client:
        with self._lock:
            if self._draining:
                raise PoolRejected("shutting_down")
            client = self._clients.get(key)
            if client is None or client.is_closed:
                limits = self._limits()
                transport = TracingTransport(httpx.HTTPTransport(limits=limits))
                client = httpx.Client(
                    follow_redirects=False,
                    trust_env=False,
                    cookies=_NullCookieJar(),
                    limits=limits,
                    transport=transport,
                )
                self._clients[key] = client
            return client

    @contextmanager
    def acquire_slot(self, max_wait: float | None = None) -> Iterator[None]:
        wait_budget = self._queue_wait if max_wait is None else min(self._queue_wait, max(0.0, max_wait))
        deadline = time.monotonic() + wait_budget
        with self._cond:
            while not self._draining and self._active >= self._max_inflight:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise PoolRejected("overloaded")
                self._cond.wait(timeout=remaining)
            if self._draining:
                raise PoolRejected("shutting_down")
            self._active += 1
        try:
            yield
        finally:
            with self._cond:
                self._active -= 1
                self._cond.notify_all()

    def shutdown(self, drain_timeout: float = 10.0) -> None:
        deadline = time.monotonic() + max(0.0, drain_timeout)
        with self._cond:
            self._draining = True
            self._cond.notify_all()
            while self._active > 0:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                self._cond.wait(timeout=remaining)
            clients = list(self._clients.values())
            self._clients.clear()
        for client in clients:
            if not client.is_closed:
                client.close()

    def reset(self) -> None:
        """Close all pooled clients and reload configuration from env (for tests)."""
        with self._cond:
            clients = list(self._clients.values())
            self._clients.clear()
            self._draining = False
            self._active = 0
            self._max_inflight = _env_int("AI_MAX_INFLIGHT", 128, minimum=1, maximum=1024)
            self._queue_wait = _env_float("AI_QUEUE_WAIT_SECONDS", 15.0, minimum=0.05, maximum=120.0)
            self._max_connections = _env_int("AI_HTTP_MAX_CONNECTIONS", 128, minimum=1, maximum=1024)
            self._max_keepalive = _env_int("AI_HTTP_MAX_KEEPALIVE", 128, minimum=0, maximum=1024)
            self._keepalive_expiry = _env_float("AI_HTTP_KEEPALIVE_EXPIRY", 60.0, minimum=1.0, maximum=300.0)
            self._cond.notify_all()
        for client in clients:
            if not client.is_closed:
                client.close()

    def stats(self) -> dict[str, int | bool]:
        with self._lock:
            return {
                "origins": len(self._clients),
                "active_inflight": self._active,
                "max_inflight": self._max_inflight,
                "draining": self._draining,
            }


_SHARED_POOL = OutboundPool()


class AsyncOutboundPool:
    """Event-loop-scoped, origin-isolated, sharded httpx.AsyncClient pool.

    Sharding httpcore.AsyncConnectionPool (default 8 shards, capped to
    AI_HTTP_MAX_CONNECTIONS total) eliminates httpcore's O(N^2) pool-lock
    contention at 50-100+ concurrency while first-fit shard selection keeps
    low-concurrency traffic pinned to shard 0 for maximum connection reuse.
    """

    def __init__(self) -> None:
        self._shards: dict[tuple[int, tuple[str, str, int]], list[httpx.AsyncClient]] = {}
        self._shard_active: dict[tuple[int, tuple[str, str, int]], list[int]] = {}
        self._conds: dict[int, asyncio.Condition] = {}
        self._draining = False
        self._active = 0
        self._reload_config()

    def _reload_config(self) -> None:
        self._max_inflight = _env_int("AI_MAX_INFLIGHT", 128, minimum=1, maximum=1024)
        self._queue_wait = _env_float("AI_QUEUE_WAIT_SECONDS", 15.0, minimum=0.05, maximum=120.0)
        self._max_connections = _env_int("AI_HTTP_MAX_CONNECTIONS", 128, minimum=1, maximum=1024)
        self._max_keepalive = _env_int("AI_HTTP_MAX_KEEPALIVE", 128, minimum=0, maximum=1024)
        self._keepalive_expiry = _env_float("AI_HTTP_KEEPALIVE_EXPIRY", 60.0, minimum=1.0, maximum=300.0)
        self._shard_count = _env_int("AI_HTTP_POOL_SHARDS", 8, minimum=1, maximum=32)

    def _per_shard_limits(self) -> tuple[int, httpx.Limits]:
        shards = min(self._shard_count, self._max_connections)
        per_max = max(1, (self._max_connections + shards - 1) // shards)
        per_ka = min(per_max, max(0, (self._max_keepalive + shards - 1) // shards))
        return shards, httpx.Limits(
            max_connections=per_max,
            max_keepalive_connections=per_ka,
            keepalive_expiry=self._keepalive_expiry,
        )

    def _cond(self) -> asyncio.Condition:
        loop_id = id(asyncio.get_running_loop())
        cond = self._conds.get(loop_id)
        if cond is None:
            cond = asyncio.Condition()
            self._conds[loop_id] = cond
        return cond

    def _make_client(self, limits: httpx.Limits) -> httpx.AsyncClient:
        transport = AsyncTracingTransport(httpx.AsyncHTTPTransport(limits=limits))
        return httpx.AsyncClient(
            follow_redirects=False,
            trust_env=False,
            cookies=_NullCookieJar(),
            limits=limits,
            transport=transport,
        )

    @asynccontextmanager
    async def lease_client(
        self, key: tuple[str, str, int], max_wait: float | None = None
    ) -> AsyncIterator[httpx.AsyncClient]:
        wait_budget = self._queue_wait if max_wait is None else min(self._queue_wait, max(0.0, max_wait))
        deadline = time.monotonic() + wait_budget
        cond = self._cond()
        async with cond:
            while not self._draining and self._active >= self._max_inflight:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise PoolRejected("overloaded")
                try:
                    await asyncio.wait_for(cond.wait(), timeout=remaining)
                except TimeoutError:
                    raise PoolRejected("overloaded") from None
            if self._draining:
                raise PoolRejected("shutting_down")
            self._active += 1

        loop_id = id(asyncio.get_running_loop())
        cache_key = (loop_id, key)
        shard_count, limits = self._per_shard_limits()
        clients = self._shards.get(cache_key)
        counts = self._shard_active.get(cache_key)
        if clients is None or counts is None or len(clients) != shard_count:
            clients = [self._make_client(limits) for _ in range(shard_count)]
            counts = [0] * shard_count
            self._shards[cache_key] = clients
            self._shard_active[cache_key] = counts

        # First-fit up to soft cap (keeping c=1..12 pinned to shard 0 for full reuse),
        # otherwise pick least-loaded shard to avoid httpcore single-pool lock contention.
        soft_cap = max(1, min(12, limits.max_connections or 12))
        chosen = -1
        for i, count in enumerate(counts):
            if count < soft_cap:
                chosen = i
                break
        if chosen < 0:
            chosen = min(range(shard_count), key=lambda i: counts[i])

        if clients[chosen].is_closed:
            clients[chosen] = self._make_client(limits)
        counts[chosen] += 1
        try:
            yield clients[chosen]
        finally:
            counts[chosen] = max(0, counts[chosen] - 1)
            async with cond:
                self._active -= 1
                cond.notify_all()

    async def ashutdown(self, drain_timeout: float = 10.0) -> None:
        self._draining = True
        loop_id = id(asyncio.get_running_loop())
        cond = self._conds.get(loop_id)
        if cond is not None:
            deadline = time.monotonic() + max(0.0, drain_timeout)
            async with cond:
                cond.notify_all()
                while self._active > 0:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        break
                    try:
                        await asyncio.wait_for(cond.wait(), timeout=remaining)
                    except TimeoutError:
                        break
        to_close: list[httpx.AsyncClient] = []
        for k in [k for k in list(self._shards.keys()) if k[0] == loop_id]:
            to_close.extend(self._shards.pop(k, []))
            self._shard_active.pop(k, None)
        self._conds.pop(loop_id, None)
        for client in to_close:
            if not client.is_closed:
                await client.aclose()
        if not self._shards:
            self._draining = False

    async def areset(self) -> None:
        self._draining = False
        to_close: list[httpx.AsyncClient] = []
        for group in self._shards.values():
            to_close.extend(group)
        self._shards.clear()
        self._shard_active.clear()
        self._conds.clear()
        self._active = 0
        self._reload_config()
        for client in to_close:
            if not client.is_closed:
                await client.aclose()

    def stats(self) -> dict[str, int | bool]:
        return {
            "origins": len(self._shards),
            "shards": sum(len(v) for v in self._shards.values()),
            "active_inflight": self._active,
            "max_inflight": self._max_inflight,
            "draining": self._draining,
        }


_SHARED_ASYNC_POOL = AsyncOutboundPool()


def shared_http_pool() -> OutboundPool:
    return _SHARED_POOL


def shared_async_http_pool() -> AsyncOutboundPool:
    return _SHARED_ASYNC_POOL


def pool_enabled() -> bool:
    return (os.getenv("AI_HTTP_POOL_ENABLED") or "1").strip() not in ("0", "false", "False", "off")


def async_io_enabled() -> bool:
    return (os.getenv("AI_ASYNC_IO") or "1").strip() not in ("0", "false", "False", "off")
