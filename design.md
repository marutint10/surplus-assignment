# Reliable Webhook Processor - System Design

## 1. Purpose

Build a small, reliable webhook service for the Surpluss Full Stack Software Engineer assessment. The system accepts events durably, processes them asynchronously with independent workers, and remains recoverable under duplicate deliveries, transient failures and worker crashes.

The Surpluss assessment PDF defines the project requirements.
This document records the approved system architecture,
feature breakdown, implementation approach, engineering
decisions, constraints, and acceptance criteria.

### Scope

| ID | Feature | Priority |
| --- | --- | --- |
| F1 | Durable ingestion and duplicate delivery handling | Core |
| F2 | Real business action: one `processed_orders` row per successful event | Core |
| F3 | Concurrent workers with exclusive per-event ownership | Core |
| F4 | Automatic retries, backoff and permanent failure | Core |
| F5 | Crash recovery, including crashes during business action | Core |
| F6 | Attempt history | Stretch feature. The worker uses durable attempt records for core recovery |
| F7 | Manual retry with fresh budget | Stretch |
| F8 | Next.js operations page | Stretch feature; frontend container required for submission |
| F9 | Reproducible demonstrations and 500-event burst | Core scenarios; burst is stretch |

TypeScript is required across backend, workers, frontend, tests and executable demonstration scripts. NestJS, Next.js and PostgreSQL are mandatory. Authentication, user management, polished UI, cloud infrastructure, deployment pipelines and notifications are out of scope.

## 2. Architecture

One Git repository, independent backend and frontend applications, npm lockfiles for each. PostgreSQL is the durable queue and the database. The API and workers share the backend source/image but run separate entry points. A dedicated one-shot migration service runs before the API and workers start.

```mermaid
flowchart TD
    Sender[Webhook sender] -->|POST /webhooks| API[NestJS HTTP API]
    UI[Next.js operations page] -->|Read events / manual retry| API
    API --> DB[(PostgreSQL)]
    W1[NestJS worker 1] <--> DB
    W2[NestJS worker 2] <--> DB
    M[One-shot migration service] --> DB
```

| Component | Responsibility |
| --- | --- |
| API | Validate, persist, acknowledge, expose operational reads and manual retry |
| PostgreSQL | Source of truth for events, attempts, business effects and worker coordination |
| Workers | Claim due events, recover abandoned attempts, simulate processing, finalize outcomes |
| Frontend | Inspect event state and history, trigger manual retry |
| Migration service | Apply checked-in Drizzle migrations before application startup |

### Technology choices

- NestJS and `@nestjs/config`: existing dependency injection, validated settings and application lifecycle.
- Drizzle ORM/Kit and `pg`: typed schema, migrations and queries; explicit parameterized SQL where session locks or transaction semantics require it.
- `class-validator` / `class-transformer`: request validation without dropping accepted payload fields.
- Jest: unit tests and real PostgreSQL integration tests.
- Next.js: a single functional operations page; no elaborate client state library.
- Docker Compose: reproducible local runtime; named PostgreSQL volume.

PostgreSQL-only processing avoids a separate queue and the problem of atomically writing to PostgreSQL and publishing to Redis. Polling and session ownership trade some throughput and connection capacity for a simpler consistency model. Do not add Redis or BullMQ unless the design is explicitly revised.

### Target repository layout

```text
backend/
  src/
    config/
    database/                 # provider, schema, migration runner
    health/
    webhooks/                 # ingestion, read and manual retry services
    worker/                   # polling, claim/recovery, processing, finalization
    app.module.ts
    main.ts                   # HTTP server
    worker.ts                 # standalone NestJS application context
  drizzle/                    # generated versioned SQL migrations
  test/
  Dockerfile
  package.json
frontend/                     # independent Next.js application
scripts/                      # TypeScript demonstration and verification scripts
AGENTS.md
design.md
README.md
docker-compose.yml
.env.example
```

Adapt filenames to the Phase 1 implementation rather than moving working code unnecessarily.

## 3. Data model

Use `timestamptz` for all timestamps and database time for eligibility and persisted transitions. Serialize timestamps as ISO 8601 UTC in HTTP responses. Use snake_case for SQL, camelCase for TypeScript. Keep migrations versioned and do not use schema push during startup.

### 3.1 `webhook_events`

| Column | Type / rules |
| --- | --- |
| id | integer identity, primary key; stable advisory lock key |
| event_id | text, NOT NULL, UNIQUE; external idempotency key |
| type | text, NOT NULL |
| payload | jsonb, NOT NULL; complete first accepted JSON object |
| status | enum: pending, processing, retry_wait, completed, failed; default pending |
| attempt_count | integer, NOT NULL, default 0. Lifetime number of committed claims, including abandoned attempts |
| attempts_in_cycle | integer, NOT NULL, default 0. Budget consumption in the current cycle, including the slot reserved by a running attempt |
| max_attempts | integer, NOT NULL. Positive budget persisted at ingestion and reused for each manual retry cycle |
| next_attempt_at | timestamptz, NOT NULL; due time for pending/retry_wait |
| last_error | nullable text |
| created_at | timestamptz, default now() |
| updated_at | timestamptz, default now(); changed on state transitions |
| completed_at | nullable timestamptz; set on success only |

Constraints: nonnegative counters; `attempts_in_cycle <= attempt_count` and `attempts_in_cycle <= max_attempts`; `max_attempts > 0`. Add partial indexes for due work `(next_attempt_at, id)` for pending/retry_wait and for processing events `(id)` for recovery scans. Add an event-list ordering index only if useful. Keep payload, event_id and type immutable after ingestion. JSONB preserves values, not byte-for-byte formatting or key ordering.

### 3.2 `processing_attempts`

| Column | Type / rules |
| --- | --- |
| id | generated primary key |
| event_id | text, NOT NULL, FK to webhook_events.event_id |
| attempt_number | positive integer, NOT NULL; lifetime ordinal |
| worker_id | text, NOT NULL |
| started_at | timestamptz, NOT NULL |
| finished_at | nullable timestamptz |
| result | enum: running, succeeded, failed, abandoned |
| error | nullable text |

Require a unique constraint on `(event_id, attempt_number)` and a partial unique index on `event_id` where `result = 'running'`. A running attempt has no finish time. Terminal attempts have one. For abandonment, record when recovery finalized the attempt. Manual retry preserves the full history.

### 3.3 `processed_orders`

| Column | Type / rules |
| --- | --- |
| event_id | text, primary key and FK to webhook_events.event_id |
| order_id | text, NOT NULL |
| processed_at | timestamptz, NOT NULL |

`event_id` is unique, not `order_id`: different events may reference the same order. This table represents the actual business action and must only be written as part of processing.

### 3.4 Invariants

1. At most one accepted event exists per external event ID. The first accepted payload is immutable, and duplicate acknowledgement leaves every field unchanged.
2. A completed event has exactly one committed business row. A business row on any unfinished event is an invariant violation, including a row with the expected order ID.
3. A processing event has exactly one running attempt with ordinal `attempt_count` and one reserved budget slot. The claim, both counter increments, and running attempt commit together.
4. Lifetime attempt numbers increase with every committed claim. Current-cycle consumption stays between zero and the persisted maximum. Success and ordinary failure keep their slots charged. Abandonment refunds one reserved slot and preserves the lifetime number.
5. Completion, ordinary failure, abandonment, and manual retry require a current state match. Once a transition's preconditions hold, each expected insert or state update must affect exactly one row. An unexpected write result rolls back and is surfaced as an invariant violation.
6. The business row, successful attempt, and event completion commit together in PostgreSQL. The business action consists of this database write.

## 4. Event lifecycle

```mermaid
stateDiagram-v2
    [*] --> pending: durable ingestion
    pending --> processing: claim
    retry_wait --> processing: due claim
    processing --> completed: atomic success
    processing --> retry_wait: ordinary failure with budget remaining
    processing --> retry_wait: abandonment refunds a slot
    processing --> failed: ordinary failure on final slot
    failed --> pending: manual retry with matching lifetime count
```

An event can be claimed when it is `pending` or `retry_wait`, its due time has arrived, and its cycle has budget remaining. A `processing` event can only go through recovery after the recovery worker acquires its advisory lock. `completed` is terminal. A `failed` event can reenter `pending` through manual retry with the matching lifetime count. Duplicate delivery never schedules a new attempt.

## 5. F1 — Webhook ingestion

The ingestion endpoint is `POST /webhooks`.

```json
{
  "eventId": "evt_123",
  "type": "order.created",
  "data": {
    "orderId": "ORD-1001",
    "customerId": "CUS-42",
    "simulate": "fail_then_succeed:2"
  }
}
```

| Request | HTTP status |
| --- | --- |
| New event with a valid payload | 202 |
| Existing event with an identical payload | 202 |
| Existing event with a different valid payload | 202 |
| Existing event with a valid `eventId` and invalid remaining fields | 202 |
| New event with invalid remaining fields | 400 |
| Missing or invalid `eventId`, or body that is not a JSON object | 400 |
| Malformed JSON | 400 |
| Database unavailable during persistence or duplicate verification | 503 |

1. Validate that the parsed body is a JSON object with a nonblank string `eventId`. Preserve the exact string in lookup, storage, and acknowledgement. Use whitespace checks only to detect blank values.
2. A fully valid payload also has a nonblank string `type`, an object `data` that excludes null and arrays, and a nonblank string `data.orderId`. Accept any nonblank type and optional customer data. Interpret `data.simulate` during processing, where malformed simulation values count as ordinary processing errors.
3. For fully valid payloads, use atomic `INSERT ... ON CONFLICT (event_id) DO NOTHING`. A new row starts pending with zero counters and the configured `max_attempts`. Acknowledge after the statement's transaction commits. This path needs no read before the insert.
4. For invalid remaining fields with a valid `eventId`, read committed database state by the exact ID. Return 202 if a row is visible and 400 otherwise. If a valid first delivery is still uncommitted when this read occurs, 400 is acceptable. Return 503 when the database is unavailable and the read cannot be completed.

Use endpoint-specific validation that preserves the complete parsed JSON object, including additional properties. Keep the current global NestJS validation for unrelated endpoints. Duplicate handling performs no updates, including after completion or permanent failure. An uncertain acknowledgement caused by connection loss is safe to retry using the same ID.

All 202 responses use `{ "eventId": "evt_123", "accepted": true }`. Ingestion creates only the event row. Workers create attempts and business rows later.

## 6. F3 — Worker coordination and claiming

### 6.1 Ownership mechanism

Use PostgreSQL **session-level advisory locks** with a reserved two-integer namespace and the event's internal ID: `pg_try_advisory_lock(namespace, id)`. Choose a fixed application namespace (e.g. 73101). Use a checked-out, dedicated `pg` client for the entire attempt. Do not use a generic pool query for the lock, process on another connection, or substitute transaction-level locks for the session lock.

An advisory lock is cooperative and remains held across transaction commits until released or the database session terminates. There is no fixed lease expiry, so a valid `slow:N` job does not lose ownership merely because it runs a long time. Keep database transactions short, even for long processing delays. See [PostgreSQL explicit locking](https://www.postgresql.org/docs/current/explicit-locking.html).

### 6.2 Polling and candidate selection

Each worker handles one event at a time and alternates between due-work and recovery batches, even when a batch finds work. Read candidates without row locks or a transaction held across the batch. Fetch at most 32 candidates per batch. Due work is ordered by `(next_attempt_at, id)` and recovery work by `id`. Keep a separate keyset cursor for each scan and advance it after every candidate examined, including busy or stale candidates. If a successful claim or recovery ends a batch early, resume from the last examined candidate on that scan's next turn.

Start each sweep with the highest visible eligible key as its upper bound. Use database time as the due cutoff for the due-work sweep. Query strictly after the cursor through the upper bound. On exhaustion, clear that scan's cursor and bounds so its next turn wraps to the beginning with a fresh cutoff and upper bound. Work behind the cursor or beyond the upper bound is considered on a later sweep. When neither scan finds actionable work in a pair of turns, wait for the configured poll interval before continuing. Keep a single non-overlapping asynchronous polling loop per worker.

For each candidate:

1. Check out a dedicated client and register connection-error and cancellation handling before trying ownership.
2. Attempt the advisory lock for this specific ID using a standalone parameterized query. A definite false result skips the candidate. An uncertain result requires disposing of the client. Keep lock acquisition out of the batch query.
3. On that same client, begin a short transaction and read the current row `FOR UPDATE`. Recheck the state for either scan. For a due claim, also recheck the due time and remaining budget. For recovery, verify the running attempt and its existing reservation, including when that reservation fills the budget.
4. For a due-work candidate still eligible, increment both counters, mark processing, update timestamps, and insert the running attempt with the new lifetime number and worker ID in the same transaction. Require one row for each write. Start processing only after a confirmed claim commit.
5. For a recovery candidate still in processing, perform the recovery flow in section 9. Schedule a later due claim after the recovery backoff.
6. If the candidate is no longer eligible for its scan, end the transaction and release ownership.
7. After a confirmed due claim, execute processing outside a transaction while retaining the session lock. Finalize on the original client only.
8. In `finally`, clean up according to the connection rules below.

Acquire the lock once per checkout. Keep the owning client exclusive to that attempt or recovery operation. Release the lock before waiting out backoff.

### 6.3 Connection loss and shutdown

Attach client error and end handlers for the checkout and use a cancellable timer for simulation. Loss of the session or an uncertain result cancels local work and blocks any further attempt writes. Finalization requires the original owning client and the expected event status and attempt number. Infrastructure errors enter recovery from durable state.

Set bounded connection and statement waits. A `pg` client read timeout can leave the server executing an already-sent statement. Treat a read timeout, connection loss, or unconfirmed lock acquisition, commit, or unlock as an uncertain session state. Destroy that client instead of issuing further SQL or returning it to the pool. A later owner reads the committed state to determine whether a claim, finalization, or refund took effect. Never reconnect to finalize an old attempt.

For a healthy client with known state, roll back any transaction still open during cleanup. If the client acquired the lock, confirm its release with one successful unlock before returning the client to the pool. A failed rollback, unexpected unlock result, or unconfirmed cleanup requires destroying the client. Release or destroy the checkout once and remove attempt-scoped handlers.

On SIGTERM, stop polling and claiming, cancel sleeps and simulation, and allow already-started finalization to resolve within a shutdown grace period shorter than Docker's stop timeout. If a claim was already in flight, settle or discard its session without starting simulation. Await worker cleanup before closing the pool. At the deadline, destroy the owning client if cleanup or finalization is uncertain. A committed claim left unfinished remains eligible for abandonment recovery once its lock is gone.

On SIGKILL or connection loss, PostgreSQL releases the lock when it ends the owning session. Configure TCP keepalives to help detect dead peers and keep job duration independent of connection and statement timeouts. A partition or a hung worker with a live database session can delay recovery. Session loss can precede local detection, so local simulation may overlap during a partition. The lock protects database ownership, and the owning session and transaction checks protect committed effects.

## 7. F2 — Business action and failure simulation

Interpret `data.simulate` against the lifetime attempt number allocated at claim. Default to `ok` only when absent. Valid N is a nonnegative safe integer, parsed from decimal digits; allow zero and values above retry cap. Reject malformed, negative or unsafe values as a processing error, with ordinary bounded retry behavior. Use an abortable, chunked delay if N exceeds a single Node timer's range; do not silently clamp a valid duration.

| Value | Behavior |
| --- | --- |
| absent / ok | Succeed immediately |
| fail_then_succeed:N | Fail when attempt_number <= N; otherwise succeed |
| always_fail | Fail every attempt |
| slow:N | Wait N seconds and then succeed |

A successful simulation performs the business action in one short transaction on the owning client.

1. Lock and verify the event is processing and the expected lifetime attempt is running. Insert `processed_orders(order_id, event_id, processed_at)` using the original payload.
2. Mark that attempt succeeded and set its finish time.
3. Mark the event completed, set its completion time, and clear `last_error`.

Require exactly one affected row for each operation before committing. Treat a business insert conflict as an invariant violation and roll back, even when the existing row has the expected order ID. The unique business key remains a second defense. Success keeps the attempt's reserved budget slot charged.

A crash after insert and before commit rolls back the business row and completion updates. A crash after commit leaves all success state durable, and recovery skips the completed event. If the commit response is lost, discard the owning client and let the next owner inspect persisted state. The transaction gives a successful event exactly one committed business row. Execution of the attempt function can repeat after recovery.

## 8. F4 — Automatic retries and backoff

Persist the configured maximum per event (default 5, including the initial slot). Each committed claim advances the lifetime ordinal and reserves one slot in the current cycle. Success and ordinary processing failure keep the slot charged. Recovery of infrastructure abandonment refunds that reservation under section 9.

For an ordinary processing error, verify the processing event and expected running attempt on the owning client. In one transaction, mark the attempt failed with its finish time and error, and update the event. Require each update to affect exactly one row.

- If `attempts_in_cycle < max_attempts`, set `retry_wait` and `next_attempt_at = database_now + delay`.
- If `attempts_in_cycle = max_attempts`, set `failed`. Retain the error and schedule no further work. Eligibility is determined by status, so the terminal row's `next_attempt_at` is unused.

The delay for a positive slot count `n` is `min(RETRY_MAX_MS, RETRY_BASE_MS * 2^(n - 1))`, with saturation to avoid overflow. Use the charged `attempts_in_cycle` for ordinary failure and its pre-refund value for abandonment. Defaults are a positive base of 1 second and a cap of 30 seconds. Persist the due time using database time, release ownership before waiting, and expose a bounded error message without sensitive fields.

With a budget of three on a fresh event and no abandonment, `fail_then_succeed:2` succeeds on lifetime attempt three. `fail_then_succeed:3`, larger counts, and `always_fail` exhaust the cycle after three ordinary failures. A restart preserves counters and due times. The simulation uses lifetime ordinals, so an abandonment can advance it without spending a budget slot.

## 9. F5 — Crash recovery

Every worker periodically examines processing candidates. It must acquire the same advisory lock to recover an event. Recovery scans skip an event while its slow worker still owns the lock.

With exclusive ownership, use a single short transaction on that client.

1. Lock and reread the event. If its status is no longer `processing`, end the transaction without recovery. Otherwise verify a positive reserved slot count and the one running attempt with ordinal `attempt_count`.
2. Mark that attempt `abandoned` with its finish time and recovery reason, conditional on it still being the expected running attempt.
3. Decrement `attempts_in_cycle` by exactly one, preserve `attempt_count`, and set `retry_wait`, the recovery reason, and the next due time. Compute the positive recovery delay from the **pre-refund** count, including when the resulting count is zero.
4. Require exactly one affected row for each update and commit together. An unexpected state or missing attempt aborts the transaction and is surfaced as an invariant violation.

The refund and state transition commit together, so a second recovery owner cannot refund the same attempt again. If recovery rolls back, the event stays processing with its running attempt and reservation intact. If recovery commits, the event stays in `retry_wait` until a due claim creates a new running attempt with a higher lifetime ordinal. A final-slot abandonment refunds that slot and leaves the event eligible for another attempt after backoff.

| Crash point | Durable state / recovery |
| --- | --- |
| Before claim commits | No committed attempt; due event remains eligible |
| After claim, before/during simulation | Recover the running attempt as abandoned and refund its reservation |
| After business INSERT, before success commit | The whole success transaction rolls back. Recover the attempt as abandoned and refund its reservation |
| After success commit, before releasing lock | Completed with one business row and its slot charged. Skip recovery |
| During ordinary failure or recovery transaction | The next owner rereads durable state to determine whether the transition committed |

This design avoids lease renewal, lease expiry races and recovery based on guesswork about job duration. It depends on PostgreSQL detecting a dead connection; hung live sessions are not forcibly reclaimed.

## 10. F6/F7 — Attempt history and manual retry

Record every committed attempt, its worker, lifetime ordinal, start and finish timestamps, result, and error. Running attempts have no finish timestamp. Attempt finalization and the event transition always share a transaction.

`POST /webhooks/:eventId/retry` takes the URL-encoded event ID and a JSON body such as `{ "expectedAttemptCount": 5 }`. Require a nonnegative integer in the stored counter's range. Invalid request bodies receive 400.

In one transaction, find and lock the event by exact ID. Return 404 for an unknown event. Atomically update the row only when both `status = 'failed'` and `attempt_count = expectedAttemptCount`. Return 409 if the event is stale or ineligible. A successful update affects exactly one row, sets `pending`, resets `attempts_in_cycle` to zero, sets `next_attempt_at` and `updated_at` from database time, clears `last_error`, and returns 202 after commit. Preserve `attempt_count`, the original payload, `max_attempts`, and attempt history.

Concurrent retries using the same observed attempt count can reset the cycle only once. A delayed repeat also receives 409 if a later cycle has already failed, because that cycle's lifetime attempt count is higher. After an ambiguous response the caller can fetch the current event state. `fail_then_succeed:N` continues to use the lifetime number.

## 11. Operational API and F8 — Frontend

Proposed endpoints (keep consistent with actual implementation):

| Method / path | Purpose |
| --- | --- |
| GET /health | Existing real database readiness check |
| POST /webhooks | Durable acceptance |
| GET /webhooks?limit=50&offset=0&status=... | Paginated event summaries, stable created_at/id ordering, optional status filter |
| GET /webhooks/:eventId | Event details, payload, attempts ordered by ordinal and business row if present |
| POST /webhooks/:eventId/retry | Manual retry of a failed event using `expectedAttemptCount` |

Bound page size (e.g. 100), validate filters and pagination, parameterize SQL. Define typed response DTOs. Include eventId, type, status, attemptCount, attemptsInCycle, maxAttempts, timestamps and lastError; return history on detail to avoid unbounded list payloads. Avoid returning driver internals. Offset pagination is acceptable for this small dashboard; concurrent arrivals may shift pages.

The Next.js page shows event ID, type, status, attempts, last error, and timestamps. The selected event displays attempt history with worker, start and finish times, outcome, and error. Provide loading, empty, and error states, refresh or modest polling without overlapping requests, pagination, and a retry button for failed events. Send the displayed event's lifetime `attemptCount` as `expectedAttemptCount` and refresh after a retry response, including 409. Use a same-origin Next.js proxy or server route to reach the API's Docker service URL. Keep domain processing in the backend.

## 12. Configuration and runtime

Preserve actual Phase 1 settings. Proposed new keys:

| Key | Default / rule |
| --- | --- |
| DATABASE_URL | Existing validated configuration; Compose uses internal postgres hostname |
| WORKER_ID | Required for worker, worker-1 / worker-2 in Compose |
| MAX_ATTEMPTS | 5. Positive integer written to new events as the persisted cycle budget. Abandoned reservations are refunded |
| WORKER_POLL_MS | 250; positive integer |
| RETRY_BASE_MS | 1000; positive integer |
| RETRY_MAX_MS | 30000; >= base |

Use validated safe integer ranges compatible with DB/timers; document actual bounds. Existing API port 3000; proposed frontend host port 3001. Ensure pool capacity for long-held worker clients plus normal lifecycle requirements. Each worker gets one in-flight job initially; scale by adding containers. Log event ID, attempt number, worker ID, transition, duration and error with Nest logger or existing logging setup; no full payloads/secrets.

Compose: PostgreSQL health check + persistent volume; migration service waits for database and exits successfully; API and workers wait for migration success; frontend waits for API readiness where practical. `docker compose up` from a clean clone must bring up everything, with local defaults and no external credentials. Runtime image includes migration runner and files; production dependencies only as practical. No worker starts migrations itself. `docker compose down` retains data; never delete volumes as routine verification.

## 13. F9 — Verification and demonstration plan

Tests are TypeScript. Unit-test parsing, backoff and state decisions; integration-test with real PostgreSQL and independent sessions/processes. Use an isolated test database/Compose project and explicit safety checks; never truncate development data. Do not substitute mocked locks for concurrency verification. Use condition-based waits with deadlines rather than relying on arbitrary sleeps. Capture actual test results and elapsed times, not invented metrics.

| Scenario | Acceptance criteria |
| --- | --- |
| Valid ingestion | 202, durable row, exact event ID, extra JSON fields at the top level and in `data`, and zero counters before processing |
| Sequential and 20+ simultaneous duplicates | Every valid request returns 202. One event persists and successful processing produces one business row |
| Concurrent conflicting valid payloads | All requests return 202. The winning payload is one complete submitted payload and remains unchanged on subsequent delivery |
| Identifiable malformed duplicate and invalid new event | A parsed duplicate with an exact valid ID but invalid remaining fields returns 202 with the stored row unchanged. A new event with the same kind of invalid payload returns 400 and creates no row |
| Invalid payload racing a first delivery | If the invalid request checks before the first valid insert commits, it may return 400. A later identifiable duplicate returns 202 without changing the accepted row |
| Missing/invalid event ID, non-object body, or malformed JSON | 400 with no event written |
| API DB outage | Both valid persistence and identifiable duplicate verification return 503 when PostgreSQL is unavailable. Retrying after an uncertain acknowledgement produces at most one accepted row |
| Default/ok, fail_then_succeed:0 | Successful, one business row |
| Temporary failure | In a fresh cycle without abandonment, the first N attempts fail, persisted backoff is observed, and the next succeeds if there is a slot |
| Permanent failure and N >= budget | Test `always_fail`, `fail_then_succeed:N` with N equal to the budget, and N above it. Without abandonment, the final allowed attempt fails, the event stays failed, and no new attempt or business row appears |
| Lifetime simulation ordinal after abandonment | An abandoned attempt advances the next ordinal used by `fail_then_succeed:N` while recovery refunds its cycle slot |
| Parallel slow independent events | Two separate worker IDs, overlapping processing intervals, each one business row |
| Slow event under contention | Observe repeated recovery scans during a long valid simulation. The owning session retains the lock, no other attempt starts, and exactly one business row commits |
| Polling fairness | Fill an early batch with locked candidates and verify later candidates are discovered. Keep both streams populated and verify due work and abandoned work both advance. Add or reschedule work behind the cursor and verify it is picked up after wraparound |
| Worker killed during a slow event | Use actual `docker kill` on the owning worker container. The survivor marks the old attempt abandoned, refunds its slot, observes the due time, and eventually commits one business row |
| Crash on the final available slot | With a one-slot budget, kill the worker on attempt one. The event goes to `retry_wait`, the cycle count goes from one to zero, and the recovery delay remains positive. A new lifetime attempt can finish with one slot charged |
| Atomic recovery and exactly-once refund | Race recovery workers on one abandoned attempt. One marks it abandoned and refunds one slot. Interrupt recovery before commit and verify the reservation and running attempt both remain. Interrupt after commit and verify another recovery does not refund again |
| Crash after business insert, before commit | Use a test barrier inside the transaction and kill the worker or terminate its owning session. The insert and success updates roll back. Recovery refunds the reservation, and successful reprocessing commits exactly one row |
| Crash after business commit | Kill the worker after commit and before unlock. The event stays completed with one row and no further attempt or refund |
| Connection loss and uncertain SQL outcomes | Exercise connection loss, an ambiguous lock result, a client read timeout, a missing commit response, and an unconfirmed unlock. Verify affected sessions are discarded, stale work cannot finalize via another client, and the next owner follows durable state without duplicate writes or refunds |
| Manual retry | Unknown ID returns 404. Ineligible status or mismatched count returns 409. One of two concurrent requests with the current count returns 202. The cycle usage resets and lifetime count, payload, maximum and history persist |
| Delayed duplicate manual retry | Let a manually retried event exhaust its new cycle. Replay the original request with its old count. It returns 409 and the newer failed state stays unchanged |
| Restart/migrations | Existing events persist. Clean clone startup and subsequent restarts apply migrations in order |
| 500-event burst (stretch) | Launch 500 concurrent submissions with unique IDs. Measure responsiveness and record acknowledgements, errors, latency, final event states and business-row counts. Verify every submitted event reaches a terminal state within a documented deadline |

Provide reproducible sample commands, seed data, or scripts for every core demonstration. Run the burst with 500 concurrent submissions if claiming stretch coverage. Use test-only barriers to reach exact crash windows. Verify real container death with `docker kill` in addition to tests that terminate a database session.

## 14. Implementation sequence

1. Foundation - initialize NestJS, PostgreSQL, configuration,
   health checks, Docker Compose and independent worker processes.

2. Schema, migrations and ingestion - implement database schemas,
   constraints, versioned migrations, durable webhook ingestion,
   duplicate protection and real PostgreSQL integration tests.

3. Worker implementation - implement ownership, claim, simulation,
   finalization, retry and recovery as a coherent vertical slice.
   Do not enable active workers that leave events indefinitely
   processing while later features are pending.

4. Operational APIs and manual retry - implement event listing,
   event details, attempt history and atomic manual retry transitions.

5. Worker integration and failure verification - verify all core
   scenarios including concurrency, crash windows and slow jobs;
   then perform the burst test.

6. Next.js operations page and complete Compose startup.

7. Final review - verify the submission requirements from a
   clean clone and provide the GitHub repository link.

If time is limited, prioritize core correctness and the required
frontend startup over optional UI polish and the burst stretch.

## 15. Trade-offs and future work

- Session advisory locks avoid fixed lease expiry but occupy a DB session per active worker, rely on cooperative ownership and recovery waits for server-side disconnect detection. No guarantee of progress during a DB outage or a worker that remains connected but hung. Do not claim strict non-overlap of arbitrary local/external execution during network partitions.
- DB polling adds latency and load. Small batches, indexes and bounded waits are suitable for this assessment; measure before adopting notifications or a separate queue.
- Exactly-once committed effects rely on a single PostgreSQL transaction and database durability; external effects need an idempotency contract/outbox and independent recovery design.
- Abandonment refunds the reservation, including on the final slot. Lifetime attempts can exceed `MAX_ATTEMPTS` within one cycle. Repeated infrastructure failures can keep an event from reaching a terminal state. Backoff spaces out recovery attempts, and its deterministic timing can synchronize events at larger scale.
- The conditional manual retry uses the lifetime count as a version of the failed state. A retry against an outdated view returns 409 and requires a refresh.
- One PostgreSQL instance, no retention policy, no authentication (local assessment only), offset pagination and limited observability. No production HA or security claim.
- Next priorities after correctness: better failure/connection monitoring and operational alerts; production-grade webhook authentication and access controls before external exposure; then load testing, retention and scaling based on measured constraints. External side effects require a separate design before introduction.

## 16. Submission acceptance criteria

- [ ] Core requirements verified against real PostgreSQL and worker containers.
- [ ] Provide a GitHub repository link with normal commit history.
- [ ] Plain `docker compose up` from a clean clone starts PostgreSQL, the NestJS API, Next.js, and at least two separate worker containers. Document any required setup and verify migration ordering.
- [ ] Run at least two meaningful automated tests. At least one covers concurrency, duplicate processing, retries, or crash recovery.
- [ ] Provide reproducible demonstration commands for every core scenario and document actual verification results.
- [ ] The README covers the actual architecture, library choices, correctness guarantees, concrete known limitations, decisions and their rationale, and future priorities with rationale.
- [ ] Document implemented stretch features and any omissions. Include actual 500-concurrent-submission results if claiming burst coverage.
- [ ] Keep secrets, generated build output, and test database data out of Git.
- [ ] Review whether the supplied assessment PDF may be included in a public repository before publishing.
