# tingping Wire Protocol — v1

This document is the **single source of truth** for every byte that crosses a
process boundary in tingping. The npm packages (`@tingping/*`) and the PyPI
packages (`tingping-*`) implement it independently. They are held together by the
shared fixtures in [`tests/contract/`](tests/contract/), which both test suites
execute.

> **Lockstep rule.** Any change to this file must land in the same pull request as
> the matching changes in `npm/`, `pypi/` and `tests/contract/`. See
> [`CLAUDE.md`](CLAUDE.md).

Key words **MUST**, **MUST NOT**, **SHOULD** and **MAY** are used as in RFC 2119.

---

## 1. Conventions

| Topic | Rule |
|---|---|
| Encoding | All HTTP bodies and WebSocket frames are UTF-8 JSON. |
| Field names | `snake_case` on the wire. SDKs MAY expose idiomatic names (`userId` in TypeScript), but MUST serialize to the names in this document. |
| Times | Integer **Unix epoch milliseconds** unless the field name ends in `_seconds`. |
| Integers | JSON numbers with no fractional part. `true`/`false` are never integers. A value such as `3000.0` is accepted as the integer `3000`. |
| String lengths | Counted in Unicode code points (not UTF-16 units, not bytes). |
| Unknown fields | Receivers MUST ignore unknown object keys (forward compatibility). |
| Optional fields | An optional field may be absent or `null`; both mean "not set". |
| Base path | Every endpoint below is relative to a configurable base path. The default is `/tingping`. |

---

## 2. Endpoints

| Method | Path | Authentication | Purpose |
|---|---|---|---|
| `GET` | `/health` | none | Liveness probe. Returns `200 {"status":"ok"}`. |
| `GET` | `/vapid-public-key` | none | Returns `200 {"public_key":"<base64url>"}`; `404 NOT_CONFIGURED` when Web Push is not configured. |
| `POST` | `/devices/register` | client (§3.2) | Upsert a device registration. |
| `POST` | `/devices/unregister` | client (§3.2) | Remove a device registration. |
| `POST` | `/dispatch` | producer HMAC (§3.1) | Submit a notification event. |
| `GET` | `/ws` | client (§3.2) | WebSocket upgrade for real-time delivery (§6). |

Servers embedded inside a host framework (for example a FastAPI router) MAY leave
404/405 responses for unknown paths and methods to the host framework.

---

## 3. Authentication

### 3.1 Producer requests (`POST /dispatch`) — HMAC-SHA256

Every producer request MUST carry three headers:

| Header | Value |
|---|---|
| `X-API-Key` | Producer identifier, e.g. `tp_live_agent_01`. Selects the shared secret. |
| `X-Timestamp` | Decimal string of the sender's current Unix time in milliseconds. MUST match `^[0-9]{1,16}$`. |
| `X-Signature` | Lowercase hex HMAC-SHA256 digest (64 characters). |

**Signing string**

```
signing_string = X-Timestamp + "." + RAW_BODY
signature      = lowercase_hex( HMAC_SHA256( key = UTF8(api_secret), message = UTF8(signing_string) ) )
```

* `X-Timestamp` is used **exactly as transmitted** (no re-formatting).
* `RAW_BODY` is the exact byte sequence of the HTTP request body. Servers MUST verify
  the signature over the raw bytes **before** JSON parsing.
* Servers MUST compare signatures in constant time. Servers lowercase the received
  value before comparing; a value that is not 64 hex characters is invalid.
* Producers MUST compute a fresh timestamp and signature for **every** attempt,
  including retries.

**Verification order.** Servers MUST apply checks in this order and stop at the first
failure:

1. Body larger than **65 536 bytes** → `413 PAYLOAD_TOO_LARGE`
2. Any of the three headers missing or empty → `401 MISSING_AUTH_HEADERS`
3. `X-Timestamp` does not match `^[0-9]{1,16}$` → `401 INVALID_TIMESTAMP`
4. `|server_now_ms − X-Timestamp| > 300 000` → `401 TIMESTAMP_OUT_OF_WINDOW` (exactly
   300 000 is accepted)
5. Unknown `X-API-Key` → `401 UNKNOWN_API_KEY`
6. Signature mismatch → `401 INVALID_SIGNATURE`
7. Body is not valid UTF-8 JSON → `400 INVALID_JSON`
8. Body fails the schema in §4.3 → `400 VALIDATION_ERROR`

Canonical test vectors live in [`tests/contract/hmac_vectors.json`](tests/contract/hmac_vectors.json).

### 3.2 Client requests (register, unregister, WebSocket)

Client endpoints are authenticated by the **host application's** existing auth (for
example `Authorization: Bearer <user_jwt>`). tingping calls a host-supplied
`authenticate` hook with the incoming request. The hook returns either

* an **identity** `{ user_id, tenant_id? }`, or
* nothing (`null` / `None`) → the request is rejected with `401 UNAUTHENTICATED`
  (HTTP) or close code `4401` (WebSocket).

Browsers cannot set headers on a WebSocket handshake, so clients send their bearer
token in **both** places they can:

* `Authorization: Bearer <token>` header (HTTP requests; React Native WebSockets), and
* `access_token=<token>` query parameter (WebSocket handshakes).

`authenticate` hooks SHOULD accept either.

When an identity is returned:

* `register`: `user_id` in the body MUST equal the identity's `user_id`, and when both
  the identity and the body carry a `tenant_id` they MUST be equal; otherwise
  `403 FORBIDDEN`. When the body has no `tenant_id` and the identity has one, the
  identity's `tenant_id` is stored. If the token was registered to a different user
  before, that user's open WebSocket sessions for the token are closed with `4403`.
* `unregister`: the device is removed only if it belongs to the identity's user;
  otherwise the request still succeeds (`200`) and nothing is removed (idempotent,
  and does not reveal whether the token exists).
* WebSocket: the `user_id` query parameter MUST equal the identity's `user_id`,
  otherwise close `4403`.

When the host configures **no** `authenticate` hook, the server runs in
*unauthenticated development mode*: bodies are trusted as-is and the server SHOULD
log a warning once. This mode MUST NOT be used in production.

---

## 4. REST schemas

### 4.1 `POST /devices/register`

```json
{
  "user_id": "usr_101",
  "tenant_id": "comp_99",
  "platform": "web",
  "token": "device_or_endpoint_unique_id",
  "subscription": {
    "endpoint": "https://updates.push.services.mozilla.com/wpush/v2/...",
    "keys": { "p256dh": "BNcR...DkM=", "auth": "tBHI...CXg==" }
  },
  "topics": ["invoices", "payments"],
  "device_meta": { "os": "Windows 11", "app_version": "1.0.0" },
  "encryption_key": null
}
```

| Field | Type | Rules |
|---|---|---|
| `user_id` | string | **required**, 1–256 code points |
| `tenant_id` | string \| null | optional, 1–256 code points |
| `platform` | string | **required**, one of `web`, `ios`, `android` |
| `token` | string | **required**, 1–4096 code points. Unique device identifier. For iOS this is the APNs device token; for web and Android it is a stable client-generated id. The same value is used as `device_id` on the WebSocket. |
| `subscription` | object \| null | optional. Only valid when `platform` is `web`. `endpoint` must be a string starting with `https://` (or `http://` for local development); `keys.p256dh` and `keys.auth` must be non-empty strings. Other keys (e.g. `expirationTime`) are ignored. |
| `topics` | string[] | optional, default `[]`. At most 100 entries, each 1–128 code points. Duplicates are removed, first occurrence wins. |
| `device_meta` | object \| null | optional, default `{}`. Opaque to tingping. |
| `encryption_key` | string \| null | optional. Standard base64 (with padding) of exactly 32 random bytes: must match `^[A-Za-z0-9+/]{43}=$`. Enables payload encryption for relay transports (§7.3). |

Registration is an **upsert keyed by `token`**: re-registering a token replaces the
previous record, including its owner.

**Response** `200`:

```json
{ "status": "ok", "token": "device_or_endpoint_unique_id" }
```

### 4.2 `POST /devices/unregister`

```json
{ "token": "device_or_endpoint_unique_id" }
```

`token` is **required**, 1–4096 code points. Response `200 {"status":"ok"}`.
Unregistering an unknown token is not an error. The server also discards any
store-and-forward frames buffered for that device and closes its open WebSocket
sessions with code `1000` (reason `UNREGISTERED`).

### 4.3 `POST /dispatch`

```json
{
  "id": "evt_01J8X9Z2A4",
  "target": { "user_id": "usr_101", "tenant_id": null, "topic": null },
  "notification": {
    "title": "Payment Received",
    "body": "Invoice #INV-2045 settled for ₹45,000",
    "icon": "https://portal.example.com/icon.png",
    "click_action": "/invoices/INV-2045"
  },
  "data": { "voucher_id": "INV-2045", "amount": 45000, "sync_type": "RECEIPT" },
  "options": {
    "collapse_key": "comp_99_receipts",
    "collapse_window_ms": 3000,
    "ttl_seconds": 86400,
    "priority": "high"
  }
}
```

| Field | Type | Rules |
|---|---|---|
| `id` | string | **required**, 1–128 code points. Producer-generated event id and **idempotency key** (§7.5). |
| `target` | object | **required**. Fields `user_id`, `tenant_id`, `topic`: each string (1–256 code points) or null. **At least one** must be set. When several are set the audience is the **intersection** (e.g. `tenant_id` + `topic` = devices of that tenant subscribed to that topic). |
| `notification` | object \| null | optional. `title`: **required** string, 1–512. `body`: string ≤ 4096, default `""`. `icon`, `click_action`: string ≤ 2048, optional. |
| `data` | object \| null | optional, default `{}`. Arbitrary JSON object. |
| `options` | object \| null | optional. See below. |

A dispatch MUST have a `notification` or a non-empty `data` (or both); otherwise
`400 VALIDATION_ERROR`. A dispatch without `notification` is a **data-only** message.

`options`:

| Field | Type | Default | Rules |
|---|---|---|---|
| `collapse_key` | string \| null | null | 1–128 code points |
| `collapse_window_ms` | integer \| null | `3000` when `collapse_key` is set, else ignored | 0–60 000 |
| `ttl_seconds` | integer \| null | `86400` | 0–2 419 200 (28 days). `0` = deliver now or never. |
| `priority` | string \| null | `"normal"` | `"high"` or `"normal"` |

**Response** `202`:

```json
{ "status": "accepted", "event_id": "evt_01J8X9Z2A4" }
```

or, when the event id was already accepted within the idempotency window,

```json
{ "status": "duplicate", "event_id": "evt_01J8X9Z2A4" }
```

Producers MUST treat both as success. A `202` does not mean any device received the
message: matching zero devices is not an error.

### 4.4 Error envelope

Every non-2xx response produced by tingping has this body:

```json
{ "error": { "code": "INVALID_SIGNATURE", "message": "human readable text" } }
```

`code` values are normative. `message` text is not, and differs between runtimes.

| Status | `code` | Meaning |
|---|---|---|
| 400 | `INVALID_JSON` | Body is not valid UTF-8 JSON. |
| 400 | `VALIDATION_ERROR` | Body violates a schema in §4. |
| 401 | `MISSING_AUTH_HEADERS` | §3.1 step 2 |
| 401 | `INVALID_TIMESTAMP` | §3.1 step 3 |
| 401 | `TIMESTAMP_OUT_OF_WINDOW` | §3.1 step 4 |
| 401 | `UNKNOWN_API_KEY` | §3.1 step 5 |
| 401 | `INVALID_SIGNATURE` | §3.1 step 6 |
| 401 | `UNAUTHENTICATED` | Client `authenticate` hook rejected the request. |
| 403 | `FORBIDDEN` | Identity does not match the body (§3.2). |
| 404 | `NOT_FOUND` | Unknown path (MAY be produced by the host framework instead). |
| 404 | `NOT_CONFIGURED` | Requested feature (e.g. VAPID) is not configured. |
| 405 | `METHOD_NOT_ALLOWED` | Wrong method (MAY be produced by the host framework instead). |
| 413 | `PAYLOAD_TOO_LARGE` | Body larger than 65 536 bytes. |
| 426 | `UPGRADE_REQUIRED` | Plain HTTP request to `/ws`. |
| 500 | `INTERNAL_ERROR` | Unexpected server failure (storage adapter threw, …). |
| 503 | `SHUTTING_DOWN` | The server is shutting down; retry later. |

### 4.5 Producer retry classification

Producers MUST classify responses as follows:

| Response | Action |
|---|---|
| `2xx` | Delivered — delete from the outbox. |
| network error, timeout, `401`, `408`, `425`, `429`, `5xx` | **Retry** with backoff (§7.4). A `Retry-After` header (seconds) raises the delay to at least that value, still capped at the maximum delay. |
| any other `4xx` | **Dead-letter**: never retried automatically. |

`401` is retryable on purpose: clock skew and rotated secrets are usually fixed by
operators, and every retry is re-signed with a fresh timestamp.

---

## 5. Device registration record

The record handed to the storage adapter (§8) has the register fields plus a server
timestamp:

| Wire / Python name | TypeScript name | Type |
|---|---|---|
| `user_id` | `userId` | string |
| `tenant_id` | `tenantId` | string \| null |
| `platform` | `platform` | `"web" \| "ios" \| "android"` |
| `token` | `token` | string |
| `subscription` | `subscription` | `{ endpoint, keys: { p256dh, auth } }` \| null |
| `topics` | `topics` | string[] |
| `device_meta` | `deviceMeta` | object |
| `encryption_key` | `encryptionKey` | string \| null |
| `updated_at` | `updatedAt` | integer ms |

---

## 6. WebSocket protocol (`GET /ws`)

### 6.1 Handshake

```
wss://api.example.com/tingping/ws?user_id=usr_101&device_id=dev_88&access_token=<jwt>
```

| Query parameter | Rules |
|---|---|
| `user_id` | **required** |
| `device_id` | **required**; the `token` of a device registered to `user_id` |
| `access_token` | optional; for `authenticate` hooks (§3.2) |

The server **accepts the upgrade first**, then validates, and closes with an
application close code when validation fails. This keeps behaviour identical across
server frameworks.

| Close code | Reason string | Meaning | Client action |
|---|---|---|---|
| `1000` | — | Normal closure | Reconnect only if still wanted |
| `1001` | `GOING_AWAY` | Server shutting down | Reconnect with backoff |
| `4400` | `BAD_REQUEST` | Missing `user_id` / `device_id` | Stop |
| `4401` | `UNAUTHENTICATED` | `authenticate` rejected | Stop (`unauthorized` state) |
| `4403` | `FORBIDDEN` | `user_id` ≠ identity | Stop (`unauthorized` state) |
| `4404` | `DEVICE_NOT_REGISTERED` | `device_id` is not registered to `user_id` | Re-register, then reconnect once |
| `4408` | `HEARTBEAT_TIMEOUT` | No frame from the client for `heartbeat_timeout_ms` (default 60 000) | Reconnect with backoff |

After a successful validation the server sends `READY`, then flushes every buffered
frame for the device (§7.2) in FIFO order.

### 6.2 Frames

All frames are JSON text messages. Binary messages are invalid.

**Client → server**

```json
{ "type": "PING" }
{ "type": "ACK", "message_id": "msg_9912" }
```

**Server → client**

```json
{ "type": "READY", "device_id": "dev_88", "heartbeat_interval_ms": 25000, "server_time": 1735689600000 }
{ "type": "PONG" }
{ "type": "ERROR", "code": "INVALID_FRAME", "message": "human readable" }
```

```json
{
  "type": "NOTIFICATION",
  "message_id": "msg_01J8XA0000000000000000000",
  "event_id": "evt_01J8X9Z2A4",
  "collapse_key": "comp_99_receipts",
  "collapsed_count": 1,
  "notification": {
    "title": "Payment Received",
    "body": "Invoice #INV-2045 settled for ₹45,000",
    "icon": null,
    "click_action": null
  },
  "data": { "voucher_id": "INV-2045" },
  "timestamp": 1735689600000
}
```

NOTIFICATION frames always carry **exactly** these keys. `notification` is either
`null` (data-only message) or an object with exactly `title`, `body` (string, `""`
when unset), `icon` and `click_action` (string or `null`). `collapse_key` is `null`
when unset. `message_id` is an opaque string of at most 64 characters, unique per
delivered message. Golden examples: [`tests/contract/frames.json`](tests/contract/frames.json).

### 6.3 Heartbeat

* Clients send `PING` every `heartbeat_interval_ms` (default **25 000**).
* The server answers each `PING` with `PONG`.
* Clients that receive no frame within **10 000 ms** of a `PING` MUST close the
  socket and reconnect.
* Servers close with `4408` when no frame (of any type) arrives for
  `heartbeat_timeout_ms` (default **60 000**).

### 6.4 Invalid frames

A client frame that is not JSON, is not an object, has an unknown `type`, or is an
`ACK` without a non-empty string `message_id` is answered with an `ERROR` frame
(`code: "INVALID_FRAME"`). The connection stays open. ACKs for unknown message ids
are ignored silently.

### 6.5 Client duties

* Send `ACK` for every `NOTIFICATION` received, **including duplicates**.
* De-duplicate by `message_id` (delivery is at-least-once). SDKs keep the last 500
  ids.
* Reconnect with jittered exponential backoff (§7.4) from 1 000 ms up to 30 000 ms.
  Reset the backoff after a `READY`.

---

## 7. Delivery semantics

### 7.1 Audience resolution

The server queries the storage adapter using the most selective target field
present (`user_id`, then `tenant_id`, then `topic`) and filters the result in memory
by the remaining fields. Duplicate tokens are delivered once.

### 7.2 Fan-out and store-and-forward

For each resolved device the server builds one NOTIFICATION frame (a single
`message_id` is shared by all devices of one dispatch) and then:

1. If `ttl_seconds > 0`, appends the frame to the device's **offline buffer** with
   `expires_at = timestamp + ttl_seconds × 1000`. The buffer holds at most 500 frames
   per device; the oldest is evicted first.
2. If the device has one or more open WebSocket sessions, sends the frame on all of
   them. Push transports are **not** used. The frame stays buffered until a session
   `ACK`s it, so a frame lost on a dying socket is re-sent after reconnect.
3. Otherwise, if a push driver serves the device (§7.3), it is invoked:

   | Driver result | Effect |
   |---|---|
   | `delivered` — the OS can show the full notification | remove the frame from the buffer |
   | `wakeup` — only a wake-up signal or truncated payload was sent | keep buffered |
   | `gone` — `404`/`410`, `BadDeviceToken`, `Unregistered` | `remove_device(token)` and discard the device's buffer |
   | `failed` — anything else | keep buffered |

4. Otherwise the frame simply waits in the buffer.

On reconnect, buffered frames that have not expired are sent in FIFO order, and are
deleted when ACKed or when they expire.

### 7.3 Push transports

**Payload fitting.** Push services cap payload sizes, so a driver encodes its
complete payload (compact JSON, UTF-8) and, while it exceeds **3 800 bytes**, applies
the next truncation level to the frame it embeds:

| Level | Change (cumulative) |
|---|---|
| 0 | none |
| 1 | `data` → `{}` and the key `"truncated": true` is added |
| 2 | `notification.body` → `""` |
| 3 | `notification.icon`, `notification.click_action` → `null` |
| 4 | `notification.title` → its first 64 code points |

A payload sent at level ≥ 1 yields the driver result `wakeup`, so the full frame stays
buffered for the WebSocket. Vectors: [`tests/contract/push_truncation.json`](tests/contract/push_truncation.json).

**Web Push (W3C, VAPID).** The push message body is the (fitted) NOTIFICATION frame
JSON. Headers: `TTL: ttl_seconds`, `Urgency: high` for `priority: "high"` otherwise
`normal`. A `404` or `410` from the push service means `gone`.

**APNs (HTTP/2, `.p8` token auth).** The APNs driver serves `ios` devices whose `token`
is an APNs device token: 64–200 hexadecimal characters (either case), even length.
Any other `ios` token (an app without APNs integration that registers a generated id)
is WebSocket-only: no driver is invoked and frames wait in the buffer (§7.2 step 4).
Vectors: `token_support` in [`tests/contract/apns_requests.json`](tests/contract/apns_requests.json).
Requests go to `/3/device/<token>` with
`apns-topic: <bundle id>`, `apns-priority: 10` (alert, `high`) or `5`,
`apns-expiration: floor(timestamp/1000) + ttl_seconds` (`0` when ttl is 0), and
`apns-collapse-id`: the `collapse_key` when it is at most 64 bytes, otherwise the
lowercase hex SHA-256 of it. Payloads:

* **alert** (device has no `encryption_key`, frame has a `notification`):
  `{"aps":{"alert":{"title":…,"body":…},"sound":"default","thread-id":<collapse_key, if set>},"tp":<frame>}`
  → push type `alert`, result `delivered` (or `wakeup` when fitted at level ≥ 1; the
  alert title/body come from the fitted frame).
* **encrypted** (device has an `encryption_key`):
  `{"aps":{"alert":{"title":<configured placeholder>,"body":""},"mutable-content":1},"tp_enc":<sealed frame>}`
  → push type `alert`, result `delivered`. A Notification Service Extension decrypts
  `tp_enc` (§7.6) and replaces the content on the device.
* **background** (data-only frame, or driver configured in `silent` mode):
  `{"aps":{"content-available":1},"tp_wake":{"message_id":…}}` → push type
  `background`, `apns-priority: 5`, result `wakeup`. The app wakes, connects the
  WebSocket and receives the buffered frame.

**Android.** *Mode A (Zero-Google):* the app keeps the WebSocket open inside a
foreground service; there is no push driver, and frames wait in the buffer while the
socket is down. *Mode B (hybrid wakeup):* hosts register a custom driver for
`android` (UnifiedPush, ntfy, a vendor relay, …) through the public driver interface.

### 7.4 Backoff (producers and clients)

```
base(attempt)  = min(max_ms, initial_ms × multiplier^(attempt − 1))      attempt ≥ 1
delay(attempt) = floor( min(max_ms, base × (1 + jitter × (2r − 1))) )     r ∈ [0, 1)
```

| | `initial_ms` | `multiplier` | `max_ms` | `jitter` |
|---|---|---|---|---|
| Producer outbox | 1 000 | 2 | 60 000 | 0.2 |
| Client WebSocket | 1 000 | 2 | 30 000 | 0.2 |

Vectors: [`tests/contract/backoff_vectors.json`](tests/contract/backoff_vectors.json).

### 7.5 Idempotency

The server remembers `(X-API-Key, id)` for **24 hours** (bounded to the 100 000 most
recent entries). A repeated pair is answered `202 {"status":"duplicate"}` and is not
delivered again.

### 7.6 Burst collapse

Events that share a `collapse_key` **and** an identical `target` (all three fields)
fall into one bucket:

1. The first event opens the bucket and starts a **fixed** window of its
   `collapse_window_ms` (later events do not extend it).
2. Later events in the window are merged; `collapsed_count` counts all of them.
3. When the window closes one message is delivered. By default it carries the
   **latest** event's `notification`, `data`, `id` (as `event_id`) and `ttl_seconds`;
   `priority` is `high` if any merged event was `high`. Hosts may override the merge
   with a formatter hook.
4. With `collapse_window_ms: 0` the event is delivered immediately with
   `collapsed_count: 1`; the key is still used as the push collapse identifier.

Scenarios: [`tests/contract/collapse_scenarios.json`](tests/contract/collapse_scenarios.json).

### 7.7 Payload encryption (relay transports)

```
sealed = base64( nonce[12] || AES-256-GCM(key, nonce, UTF8(frame_json), aad = none) || tag[16] )
```

`key` is the 32 bytes decoded from the device's `encryption_key`; `nonce` is 12
random bytes per message. The layout equals CryptoKit's `AES.GCM.SealedBox.combined`.
Vectors: [`tests/contract/encryption_vectors.json`](tests/contract/encryption_vectors.json).

---

## 8. Storage adapter contract

Hosts connect tingping to their own database by implementing five methods. Python
uses `snake_case` method names and `async def`.

| TypeScript | Python | Responsibility |
|---|---|---|
| `saveDevice(record)` | `save_device(record)` | Upsert by `token`. |
| `removeDevice(token)` | `remove_device(token)` | Delete; unknown tokens are not an error. |
| `getDevicesByUserId(userId)` | `get_devices_by_user_id(user_id)` | All devices of a user. |
| `getDevicesByTenantId(tenantId)` | `get_devices_by_tenant_id(tenant_id)` | All devices of a tenant. |
| `getDevicesByTopic(topic)` | `get_devices_by_topic(topic)` | All devices subscribed to a topic. |

Both runtimes ship an `InMemoryStorageAdapter` and an adapter conformance suite.

---

## 9. Identifiers

Producers generate event ids as `evt_` + a 26-character **ULID** (48-bit millisecond
timestamp + 80 random bits, Crockford base32, uppercase). Servers generate message ids
as `msg_` + ULID. Ids are opaque to receivers; the ULID form only makes them sortable
by time. Vectors: [`tests/contract/ulid_vectors.json`](tests/contract/ulid_vectors.json).

---

## 10. Producer outbox (shared on-disk format)

Both producer SDKs persist events in the same SQLite schema, so an outbox written by
one runtime can be drained by the other:

```sql
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS tingping_outbox (
  seq             INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id        TEXT    NOT NULL UNIQUE,
  body            TEXT    NOT NULL,          -- exact JSON bytes that get signed and sent
  status          TEXT    NOT NULL DEFAULT 'pending',  -- 'pending' | 'dead'
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,          -- epoch ms
  last_error      TEXT,
  created_at      INTEGER NOT NULL           -- epoch ms
);
CREATE INDEX IF NOT EXISTS tingping_outbox_status_seq ON tingping_outbox (status, seq);
```

Delivery is strictly **FIFO by `seq`**: a retrying head blocks the rows behind it, so
events reach the server in the order they were produced. Rows are deleted on success
and moved to `dead` on a dead-letter response (§4.5).
