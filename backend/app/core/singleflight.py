from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable, Hashable
from dataclasses import dataclass
from typing import Any


@dataclass
class _InFlightEntry:
    task: asyncio.Task[Any]
    waiters: int = 0


class SingleFlight:
    """Coalesce concurrent async calls sharing the same key into one in-flight task."""

    def __init__(self) -> None:
        self._in_flight: dict[Hashable, _InFlightEntry] = {}

    def in_flight_count(self) -> int:
        return len(self._in_flight)

    async def do[T](self, key: Hashable, fn: Callable[[], Awaitable[T]]) -> T:
        entry = self._in_flight.get(key)
        if entry is None:
            task = asyncio.create_task(fn())
            entry = _InFlightEntry(task=task)
            self._in_flight[key] = entry

            def _cleanup(done_task: asyncio.Task[Any]) -> None:
                if not done_task.cancelled():
                    # Consume any exception if all waiters left before reading it.
                    done_task.exception()
                if self._in_flight.get(key) is entry:
                    self._in_flight.pop(key, None)

            task.add_done_callback(_cleanup)

        entry.waiters += 1
        try:
            return await asyncio.shield(entry.task)
        finally:
            entry.waiters -= 1
            if entry.waiters <= 0:
                if not entry.task.done():
                    entry.task.cancel()
                elif not entry.task.cancelled():
                    # Consume exception if the last waiter was cancelled before reading it.
                    entry.task.exception()
                if self._in_flight.get(key) is entry:
                    self._in_flight.pop(key, None)


singleflight = SingleFlight()
