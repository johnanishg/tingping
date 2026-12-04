from __future__ import annotations

from collections.abc import Iterator
from pathlib import Path

import pytest

from tingping_producer import OutboxQueue


@pytest.fixture
def queue(tmp_path: Path) -> Iterator[OutboxQueue]:
    q = OutboxQueue(str(tmp_path / "outbox.db"))
    yield q
    q.close()


def test_fifo_head_and_duplicate_event_ids(queue: OutboxQueue) -> None:
    assert queue.head() is None
    assert queue.enqueue("evt_1", '{"id":"evt_1"}', 100)
    assert queue.enqueue("evt_2", '{"id":"evt_2"}', 101)
    assert not queue.enqueue("evt_1", '{"id":"evt_1","other":true}', 102)
    head = queue.head()
    assert head is not None
    assert (head.event_id, head.body, head.status, head.attempts, head.next_attempt_at, head.created_at) == (
        "evt_1",
        '{"id":"evt_1"}',
        "pending",
        0,
        100,
        100,
    )
    assert queue.pending_count() == 2


def test_sent_rows_are_deleted(queue: OutboxQueue) -> None:
    queue.enqueue("evt_1", "{}", 1)
    queue.enqueue("evt_2", "{}", 1)
    first = queue.head()
    assert first is not None
    queue.mark_sent(first.seq)
    assert queue.find("evt_1") is None
    second = queue.head()
    assert second is not None and second.event_id == "evt_2"


def test_retry_keeps_the_head_in_place(queue: OutboxQueue) -> None:
    queue.enqueue("evt_1", "{}", 1)
    queue.enqueue("evt_2", "{}", 1)
    head = queue.head()
    assert head is not None
    queue.mark_retry(head.seq, 1, 5_000, "HTTP 503")
    again = queue.head()
    assert again is not None
    assert (again.event_id, again.attempts, again.next_attempt_at, again.last_error) == ("evt_1", 1, 5_000, "HTTP 503")


def test_retry_now_only_moves_waits_forward(queue: OutboxQueue) -> None:
    queue.enqueue("evt_1", "{}", 1)
    queue.enqueue("evt_2", "{}", 1)
    first = queue.head()
    assert first is not None
    queue.mark_retry(first.seq, 1, 9_000, "x")
    queue.retry_now(500)
    assert [queue.find(e).next_attempt_at for e in ("evt_1", "evt_2")] == [500, 1]  # type: ignore[union-attr]


def test_dead_letters_leave_the_queue_and_can_be_requeued_at_the_end(queue: OutboxQueue) -> None:
    for i in range(1, 4):
        queue.enqueue(f"evt_{i}", "{}", i)
    first = queue.head()
    assert first is not None
    queue.mark_dead(first.seq, 3, "HTTP 400 VALIDATION_ERROR")
    assert queue.pending_count() == 2 and queue.dead_count() == 1
    [dead] = queue.dead_letters()
    assert (dead.event_id, dead.status, dead.attempts, dead.last_error) == (
        "evt_1",
        "dead",
        3,
        "HTTP 400 VALIDATION_ERROR",
    )

    assert queue.requeue_dead(1_000) == 1
    assert queue.dead_count() == 0
    order = []
    while (row := queue.head()) is not None:
        order.append((row.event_id, row.attempts, row.created_at))
        queue.mark_sent(row.seq)
    assert order == [("evt_2", 0, 2), ("evt_3", 0, 3), ("evt_1", 0, 1)]


def test_purge_and_limit(queue: OutboxQueue) -> None:
    for i in range(5):
        queue.enqueue(f"evt_{i}", "{}", i)
        row = queue.head()
        assert row is not None
        queue.mark_dead(row.seq, 1, "x")
    assert [r.event_id for r in queue.dead_letters(2)] == ["evt_0", "evt_1"]
    assert queue.purge_dead() == 5
    assert queue.dead_count() == 0


def test_rows_survive_reopening(tmp_path: Path) -> None:
    path = str(tmp_path / "outbox.db")
    first = OutboxQueue(path)
    first.enqueue("evt_1", '{"a":1}', 7)
    first.close()
    second = OutboxQueue(path)
    row = second.head()
    second.close()
    assert row is not None and row.body == '{"a":1}'
