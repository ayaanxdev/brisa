from __future__ import annotations

import time
from collections import deque
from dataclasses import dataclass

from fastapi import Request


@dataclass(frozen=True)
class RateLimitDecision:
    allowed: bool
    retry_after_seconds: int = 0


class SlidingWindowRateLimiter:
    """Pure-Python sliding-window per-IP rate limiter with bounded memory."""

    def __init__(self, *, max_tracked_ips: int = 4096) -> None:
        self._buckets: dict[str, deque[float]] = {}
        self._max_tracked_ips = max_tracked_ips

    def clear(self) -> None:
        self._buckets.clear()

    def check(
        self,
        client_id: str,
        *,
        max_requests: int,
        window_seconds: int,
        now: float | None = None,
    ) -> RateLimitDecision:
        if max_requests <= 0 or window_seconds <= 0:
            return RateLimitDecision(allowed=True)

        current = time.monotonic() if now is None else now
        cutoff = current - float(window_seconds)

        bucket = self._buckets.pop(client_id, None)
        if bucket is None:
            if len(self._buckets) >= self._max_tracked_ips:
                self._prune_expired(cutoff)
                while len(self._buckets) >= self._max_tracked_ips and self._buckets:
                    oldest_key = next(iter(self._buckets))
                    self._buckets.pop(oldest_key, None)
            bucket = deque()
        self._buckets[client_id] = bucket

        while bucket and bucket[0] <= cutoff:
            bucket.popleft()

        if len(bucket) >= max_requests:
            retry_after = max(1, int(bucket[0] + window_seconds - current) + 1)
            return RateLimitDecision(allowed=False, retry_after_seconds=retry_after)

        bucket.append(current)
        return RateLimitDecision(allowed=True)

    def tracked_ip_count(self) -> int:
        return len(self._buckets)

    def _prune_expired(self, cutoff: float) -> None:
        stale_keys = [
            key
            for key, bucket in self._buckets.items()
            if not bucket or bucket[-1] <= cutoff
        ]
        for key in stale_keys:
            self._buckets.pop(key, None)


def extract_client_ip(
    request: Request,
    *,
    trust_proxy_headers: bool,
    trusted_proxy_hops: int = 1,
) -> str:
    """Resolve caller IP safely using the rightmost untrusted X-Forwarded-For entry."""
    if trust_proxy_headers:
        xff = request.headers.get("x-forwarded-for", "")
        if xff:
            parts = [part.strip() for part in xff.split(",") if part.strip()]
            if parts:
                hop_idx = max(0, len(parts) - max(1, trusted_proxy_hops))
                return parts[hop_idx]

    if request.client and request.client.host:
        return request.client.host
    return "unknown"
