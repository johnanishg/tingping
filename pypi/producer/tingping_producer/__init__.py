"""tingping-producer: offline-first event producer for a tingping server.

    from tingping_producer import TingPingProducer

    producer = TingPingProducer("https://api.example.com/tingping/dispatch", "tp_live_key", "secret")
    producer.send(tenant_id="comp_99", title="New Sales Invoice", collapse_key="comp_99_sync")

Every ``send()`` lands in a local SQLite outbox first and is delivered in order, signed
with HMAC-SHA256, retrying with jittered backoff until the server accepts it. Standard
library only. See PROTOCOL.md in the repository for the wire protocol.
"""

from .backoff import PRODUCER_BACKOFF, BackoffConfig, backoff_delay, parse_retry_after
from .client import (
    USER_AGENT,
    AsyncTingPingProducer,
    AsyncTransport,
    HttpResponse,
    ProducerClosedError,
    ProducerStats,
    TingPingProducer,
    Transport,
    classify_status,
    serialize_body,
    urllib_transport,
)
from .queue import OUTBOX_SCHEMA, OutboxQueue, OutboxRow
from .send_input import build_dispatch_body
from .signer import compute_signature, sign_request
from .ulid import encode_ulid, new_event_id

__version__ = "0.1.0"

__all__ = [
    "OUTBOX_SCHEMA",
    "PRODUCER_BACKOFF",
    "USER_AGENT",
    "AsyncTingPingProducer",
    "AsyncTransport",
    "BackoffConfig",
    "HttpResponse",
    "OutboxQueue",
    "OutboxRow",
    "ProducerClosedError",
    "ProducerStats",
    "TingPingProducer",
    "Transport",
    "__version__",
    "backoff_delay",
    "build_dispatch_body",
    "classify_status",
    "compute_signature",
    "encode_ulid",
    "new_event_id",
    "parse_retry_after",
    "serialize_body",
    "sign_request",
    "urllib_transport",
]
