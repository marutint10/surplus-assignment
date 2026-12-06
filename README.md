# Reliable Webhook Processor

A TypeScript webhook processing service for the Surpluss Full Stack Software Engineer assessment. The goal is to accept events durably and process them with independent background workers while handling duplicate deliveries, retries and worker crashes.

## Current status

The application includes a Next.js operations dashboard, a NestJS API, and two workers that claim events, retry ordinary failures, and recover abandoned attempts. The one-shot migration service prepares PostgreSQL before the API and workers start.

## Quick start

Run `docker compose up` from the repository root to start the complete application with the local defaults. Open the dashboard at [http://127.0.0.1:3001](http://127.0.0.1:3001). The images use Node.js 22. Use Node.js 22.13 or later and npm for host development.

To start in the background and wait for the health checks, use a Compose version that supports `up --wait`.

```bash
docker compose up --wait
docker compose ps -a
docker compose logs migrate worker-1 worker-2
curl -i http://127.0.0.1:3000/health
curl -i 'http://127.0.0.1:3001/api/webhooks?limit=1'
```

On Windows PowerShell, use `curl.exe`. `GET /health` executes `SELECT 1` and returns HTTP 200 with `{"status":"ok"}` on success or HTTP 503 on query failure. The `migrate` service should exit with code 0. The worker logs should contain `Worker worker-1 initialized` and `Worker worker-2 initialized`.

The optional root `.env` uses the variables in [`.env.example`](./.env.example). The dashboard, API, and PostgreSQL publish on loopback at `FRONTEND_PORT` (3001), `API_PORT` (3000), and `POSTGRES_PORT` (5432). Compose sets the frontend's server-only `BACKEND_URL` to `http://api:3000`. Changing a published port leaves that internal address unchanged. PostgreSQL initializes from `POSTGRES_USER`, `POSTGRES_PASSWORD`, and `POSTGRES_DB`. Use URL-safe values for these local settings because Compose interpolates them into the backend connection URL. Changing initialization values after the first startup also requires updating the existing database.

`MAX_ATTEMPTS` defaults to 5 and accepts positive PostgreSQL integers up to 2,147,483,647. The API copies it into each newly accepted event. Resending an event preserves its original budget.

Workers accept `WORKER_POLL_MS` (250), `RETRY_BASE_MS` (1000), and `RETRY_MAX_MS` (30000). Each value is a positive integer up to 2,147,483,647. The retry cap must be at least the base delay.

Stop the stack with the following command. The named `postgres-data` volume persists across container recreation.

```bash
docker compose down
```

## Architecture

```mermaid
flowchart LR
    Sender[Webhook sender] -->|POST /webhooks| API[NestJS API]
    Browser[Operations dashboard] -->|Same-origin /api/webhooks| Frontend[Next.js route handler]
    Frontend -->|Operations endpoints| API
    API -->|Insert or verify| DB[(PostgreSQL)]
    Workers[Two independent workers] -->|Claim, recover, finalize| DB
    Migration[One-shot migration service] -->|Apply versioned SQL| DB
```

Compose starts PostgreSQL, then runs `migrate` after PostgreSQL becomes healthy. The API and both workers start after `migrate` exits successfully. The frontend waits for API readiness. The API, workers, and migration service share one image. The migrator applies the SQL in `backend/drizzle/` and records it in the Drizzle migration journal.

### Ingestion

Send a JSON object with a nonblank string `eventId`, nonblank string `type`, and object `data` containing a nonblank string `orderId`. The API preserves the exact ID and stores the complete accepted object as JSONB, including extra fields.

| Status | When returned |
| --- | --- |
| 202 | New valid event committed, valid duplicate, or invalid remaining fields with an exact ID already visible in committed state |
| 400 | Malformed JSON, invalid body or ID, or invalid remaining fields with no committed event for that ID |
| 503 | PostgreSQL unavailable during persistence or duplicate verification |

Every accepted response contains `{"eventId":"…","accepted":true}`. Valid submissions use `INSERT ... ON CONFLICT (event_id) DO NOTHING`. The unique event key makes concurrent submissions converge on one row. If remaining fields are invalid, the API performs a read by the exact ID. That read can return 400 while a concurrent valid first delivery is still uncommitted. Duplicates preserve the original payload, timestamps, status, and budget.

### Operational APIs

| Route | Request and response |
| --- | --- |
| `GET /webhooks` | Accepts `limit` (1–100, default 50), `offset` (0–2,147,483,647, default 0), and optional `status` (`pending`, `processing`, `retry_wait`, `completed`, or `failed`). Returns HTTP 200 with `{ events, limit, offset, hasMore }`, ordered by newest creation time and then newest internal ID. |
| `GET /webhooks/:eventId` | Returns HTTP 200 with the event summary, original `payload`, ordinal-sorted `attempts`, and `processedOrder` or `null`, all from one database snapshot. Unknown event IDs return 404. |
| `POST /webhooks/:eventId/retry` | Accepts `{ "expectedAttemptCount": 5 }` with a nonnegative integer up to 2,147,483,647. Returns HTTP 202 with `{ eventId, accepted: true }` when the event is failed and its lifetime count matches. Unknown IDs return 404. Ineligible status or stale count returns 409. |

Event summaries expose `eventId`, `type`, `status`, `attemptCount`, `attemptsInCycle`, `maxAttempts`, `createdAt`, `updatedAt`, `nextAttemptAt`, `completedAt`, and `lastError`. Each attempt includes `attemptNumber`, `workerId`, `startedAt`, `finishedAt`, `result`, and `error`. A processed order includes `eventId`, `orderId`, and `processedAt`. Timestamps are ISO 8601 UTC. An unfinished attempt has a null finish time.

URL-encode the exact event ID as a path segment. Invalid query parameters, IDs, or retry bodies return 400. PostgreSQL unavailability returns 503. List responses omit payloads, attempt history, and business records.

Retry locks the event row and rechecks its current status and lifetime count before changing it. It sets the event to `pending`, makes it due immediately using database time, clears the last error, and resets `attemptsInCycle` to zero. The original payload, lifetime count, configured maximum, and attempt history are preserved. A concurrent retry with the same count can succeed only once. A delayed repeat still returns 409 if the new cycle has already failed with a higher lifetime count. On 409, reload the detail before deciding whether to retry again.

### Operations dashboard

The dashboard lists ten events per page with status filtering, lifetime attempt counts, current retry budget usage, UTC timestamps, and the last error. Select an event ID to inspect its accepted JSON payload, attempt history with worker IDs and outcomes, and any processed order. The payload is displayed as stored by PostgreSQL, preserving large numeric values.

List and open detail views poll at three-second intervals after their previous requests settle. Reads and retry actions share a serial request queue within the page. For failed events, **Retry event** sends the lifetime attempt count shown in the detail view. A 409 displays a conflict message and refreshes the list and detail. The NestJS API determines retry eligibility.

The browser uses the Next.js route handler at `/api/webhooks` for listing, detail, and manual retry. The backend's ingestion endpoint remains at `POST /webhooks` on the API port.

### Worker processing

Each worker alternates between due and recovery scans in batches of up to 32 candidates. It advances past locked candidates and wraps each scan independently. For a candidate it can own, the worker keeps one checked-out PostgreSQL session and its advisory lock from claim through finalization. A short claim transaction increments both attempt counters and inserts the running attempt. Processing runs outside the transaction.

A successful attempt inserts the `processed_orders` row, marks the attempt succeeded, and completes the event in one transaction. Ordinary failure keeps the budget slot charged. PostgreSQL stores the next due time using capped exponential backoff, or marks the event permanently failed when the budget is exhausted.

After PostgreSQL releases a lost owner's lock, a worker can mark the attempt abandoned and refund one budget slot in the same transaction. Recovery computes backoff from the count before the refund. The lifetime attempt number remains unchanged, so the next claim receives a higher ordinal. Uncertain sessions are discarded. On SIGTERM, workers stop claiming and cancel simulations, giving an already-started finalization up to six seconds to settle before discarding its session.

| `data.simulate` | Result |
| --- | --- |
| Omitted or `ok` | Succeeds |
| `fail_then_succeed:N` | Fails lifetime attempts 1 through N, then succeeds |
| `always_fail` | Fails every attempt |
| `slow:N` | Waits N seconds, then succeeds |

`N` is a nonnegative safe integer. Malformed simulations fail as ordinary processing errors.

## Project structure

```text
backend/             # NestJS API and worker entry points
  src/main.ts        # HTTP API bootstrap
  src/worker.ts      # Standalone worker bootstrap
  src/config/        # Environment validation
  src/database/      # PostgreSQL provider, domain schema, migration runner
  src/migrate.ts     # One-shot migration entry point
  src/health/        # Database health endpoint
  src/webhooks/      # Ingestion, operational queries, and manual retry
  src/worker/        # Polling, session ownership, transitions, and simulation
  drizzle/           # Versioned SQL and Drizzle migration metadata
  scripts/verify.ts  # Reproducible Docker demonstrations and burst measurement
  test/              # Automated tests
  .env.example       # Host backend configuration
frontend/            # Next.js App Router dashboard and same-origin API route
  app/               # Page, event details, styles, and proxy
  lib/               # Typed API client and polling
  tests/             # TypeScript unit and Chromium browser tests
  .env.example       # Host frontend configuration
docker-compose.yml   # Local services
.env.example         # Compose configuration
AGENTS.md            # Engineering instructions for coding agents
design.md            # Requirements, design and acceptance criteria
```

## Tech stack and decisions

| Technology | Why |
| --- | --- |
| TypeScript / NestJS | Required stack for the shared typed API and standalone workers |
| PostgreSQL | Required database and chosen persistent queue, keeping event storage and scheduling in one system |
| Drizzle ORM / Kit / pg | Typed queries, versioned migrations, and connection pooling |
| class-validator / class-transformer | Global DTO validation and transformation |
| Jest / ts-jest | Configuration and HTTP tests in TypeScript |
| ESLint / Prettier | Linting and formatting |
| Docker Compose | Reproducible multi-container startup |
| Next.js / React / Tailwind CSS | Operations page, server-side forwarding, and responsive styles |
| Playwright | TypeScript unit checks and Chromium verification against Compose |

## Common development commands

Run these commands from the repository root.

```bash
npm --prefix backend ci
npm --prefix backend run build
npm --prefix backend run lint
npm --prefix backend run format:check
npm --prefix backend test
docker compose config --quiet
npm --prefix frontend ci
npm --prefix frontend run build
npm --prefix frontend run typecheck
npm --prefix frontend run lint
npm --prefix frontend run format:check
npm --prefix frontend test
```

Use `npm.cmd` in PowerShell if execution policy requires it. Run `docker compose logs --tail=100` for recent service logs or `npm --prefix backend run format` to apply formatting.

### Run the backend on the host

With the full stack stopped, start PostgreSQL with `docker compose up --wait postgres`. Create `backend/.env` from [`backend/.env.example`](./backend/.env.example) and match `DATABASE_URL` to the published PostgreSQL port and credentials. The backend reads this file when started through the npm scripts. Its `PORT` defaults to 3000. Each worker requires a distinct, nonblank `WORKER_ID`.

```bash
npm --prefix backend run build
npm --prefix backend run db:migrate
npm --prefix backend start
```

To start a worker in a separate terminal, run `npm --prefix backend run start:worker`. Stop host processes with Ctrl+C and stop PostgreSQL with `docker compose down`. With `DATABASE_URL` configured, `npm --prefix backend run db:generate -- --name <name>` generates a migration after schema changes and `npm --prefix backend run db:check` checks migration metadata. Apply migrations using one runner at a time.

### Run the frontend on the host

Leave port 3001 free for Next.js. Start the API and workers on the host or run `docker compose up --wait api worker-1 worker-2` to start the backend services and their dependencies. Run `npm --prefix frontend ci`, then `npm --prefix frontend run dev`. Open [http://127.0.0.1:3001](http://127.0.0.1:3001).

The frontend defaults to `BACKEND_URL=http://127.0.0.1:3000` for host development. To use another API port, set `BACKEND_URL` in `frontend/.env.local` using [`frontend/.env.example`](./frontend/.env.example) as a template. The value is read on the server.

## Verification and limitations

### Verify the dashboard

Run from the repository root with the default ports free. The browser suite submits real events, so use a dedicated Compose project with the default retry settings. The named project volume is retained and each test run uses fresh event IDs.

```bash
docker compose -p surpluss-phase6 up --wait
npm --prefix frontend ci
npm --prefix frontend exec -- playwright install chromium
npm --prefix frontend test
npm --prefix frontend run test:e2e
docker compose -p surpluss-phase6 down
```

If you published different ports, set `PLAYWRIGHT_BASE_URL` and `TEST_API_URL` to the dashboard and API URLs before running the browser suite. For an interactive check while Compose is up, submit events with the [manual worker commands](#manual-worker-checks) and use the dashboard to inspect their attempts and retry a failed event. To see the actual API outage state on the dedicated project, run `docker compose -p surpluss-phase6 stop api`, refresh the dashboard, and then run `docker compose -p surpluss-phase6 start api`. Polling restores the list when the API returns.

### Phase 6 results

The production frontend build, TypeScript checks, lint, and formatting passed. All 3 frontend unit tests and 4 Chromium tests passed. Browser coverage included real pagination and filtering, loading and filtered-empty states, the details panel at desktop and narrow viewport widths, automatic processing updates, temporary and permanent failures, and manual retry with both 202 and 409. The 409 came from a competing request against the live API.

The full Docker Compose stack started on the default ports with both workers running, the migrator exiting successfully, and PostgreSQL, the API, and the frontend healthy. Stopping the API container returned 503 through the dashboard proxy and displayed an outage message. The event table recovered through polling after the API restarted. All 45 backend unit and HTTP tests and 31 PostgreSQL integration tests also passed.

### Run the backend demonstrations

From the repository root, use an isolated Compose project with the sample database credentials and separate loopback ports. The TypeScript driver asserts each scenario and exits with a nonzero status on failure. `core` checks sequential and concurrent duplicates, temporary and permanent failures, overlapping workers, an actual `docker kill`, concurrent and delayed manual retry, a database outage, and persistence after container recreation.

```powershell
$env:API_PORT = '5500'
$env:POSTGRES_PORT = '55435'
$env:FRONTEND_PORT = '5501'
$env:MAX_ATTEMPTS = '3'
$env:WORKER_POLL_MS = '250'
$env:RETRY_BASE_MS = '1000'
$env:RETRY_MAX_MS = '30000'
docker compose -p surpluss-phase5 --env-file .env.example up --wait
npm.cmd --prefix backend run verify -- core
$verifyScript = (Resolve-Path backend/scripts/verify.ts).Path
docker run --rm --network surpluss-phase5_default -e VERIFY_COMPOSE_NETWORK=1 --mount "type=bind,source=$verifyScript,target=/app/verify.mts,readonly" --entrypoint node surpluss-backend:local --experimental-strip-types /app/verify.mts burst

$env:MAX_ATTEMPTS = '1'
docker compose -p surpluss-phase5 --env-file .env.example up --wait
npm.cmd --prefix backend run verify -- crash
docker compose -p surpluss-phase5 --env-file .env.example down
```

`burst` launches 500 unique `ok` events together on the Compose network, with a concurrent health probe. It measures client-observed request latency through the response body, and elapsed time from launch until a database poll sees every acknowledged event in a terminal state. It checks that all 500 complete with exactly one matching business record per ID within 60 seconds. The project retains its volume. Each run generates fresh event IDs.

### Phase 5 results

All 45 unit and HTTP tests and 31 real PostgreSQL integration tests passed. Live Docker runs confirmed 27 duplicate deliveries, including 24 simultaneous submissions, converged on one attempt and one business row. Slow attempts overlapped by 2.772 seconds across the two workers. Temporary failure succeeded on attempt three, with observed retry gaps of 1,023 and 2,033 ms. Permanent failure stopped after three attempts and produced no business row. Killing an owner on the final budget slot led to one abandoned attempt, one refunded slot, and one business row from the survivor. A separate SIGTERM check stopped the active owner in 345 ms and the survivor completed its event with one business row. Concurrent manual retry returned 202 and 409, and delayed replay returned 409 after the new cycle failed. During a PostgreSQL outage, ingestion, duplicate verification, and health returned 503. Existing results persisted after Compose recreation.

The audit reproduced two API bugs. A detail read of an accepted, deeply nested payload could overflow the JavaScript stack. Detail responses now use PostgreSQL's JSON representation directly to preserve nesting and exact numbers. Generic UTF-16 decoding could interpret a big-endian body using the wrong byte order. Ingestion now detects the correct byte order, and tests cover big-endian bodies with and without a BOM.

| Burst metric | Compose network | Windows published port |
| --- | ---: | ---: |
| Submissions | 500 | 500 |
| HTTP 202 acknowledgements | 500 | 420 |
| Failed requests | 0 | 80 (`ECONNREFUSED`) |
| Per-request latency, min / p50 / p95 / p99 / max | 206 / 387 / 510 / 538 / 555 ms | 85 / 305 / 346 / 350 / 351 ms |
| Last response or transport error observed | 598 ms | 411 ms |
| All acknowledged events observed terminal | 2,302 ms | 2,031 ms |
| Final event states | 500 completed | 420 completed, 80 absent |
| Processed business records | 500 | 420 |
| Missing / duplicate / mismatched business records among acknowledged IDs | 0 / 0 / 0 | 0 / 0 / 0 |
| Concurrent health probe | 200 in 168 ms | 200 in 133 ms |

An earlier published-port run acknowledged 397 requests and recorded 103 transport failures. Every acknowledged event completed with one business row in both published-port runs. The limit was observed on the published-port path in this environment. The same 500-request scenario passed on the Compose network. To reproduce the published-port comparison, run `npm.cmd --prefix backend run verify -- burst` while the isolated stack is up. The driver reports connection failures and exits nonzero if any submission fails.

### PostgreSQL integration tests

The integration suites run the real HTTP app and independent worker sessions against randomly named databases on a dedicated PostgreSQL instance. They apply the checked-in migrations and drop only their own test databases. The PostgreSQL user needs permission to create and manage them.

```bash
docker run --rm -d --name surpluss-integration --tmpfs /var/lib/postgresql/data -p 127.0.0.1:55432:5432 -e POSTGRES_USER=surpluss -e POSTGRES_PASSWORD=surpluss -e POSTGRES_DB=surpluss_test postgres:17-bookworm
docker exec surpluss-integration pg_isready -h 127.0.0.1 -U surpluss -d surpluss_test
export TEST_DATABASE_URL=postgresql://surpluss:surpluss@127.0.0.1:55432/surpluss_test
npm --prefix backend run test:integration
docker stop surpluss-integration
```

Wait for `pg_isready` to report that PostgreSQL accepts connections. In PowerShell, set the test URL with `$env:TEST_DATABASE_URL = 'postgresql://surpluss:surpluss@127.0.0.1:55432/surpluss_test'` and use `npm.cmd` if needed.

### Manual ingestion check

With Compose up, submit the same ID twice in PowerShell. Both requests should return 202. The worker should eventually complete the event and insert one business row.

```powershell
$id = "manual-$([guid]::NewGuid())"
$body = @{ eventId = $id; type = 'order.created'; data = @{ orderId = 'ORD-1001'; extra = $true } } | ConvertTo-Json -Compress
1..2 | ForEach-Object {
  (Invoke-WebRequest -Uri http://127.0.0.1:3000/webhooks -Method Post -ContentType 'application/json' -Body $body).StatusCode
}
docker compose exec -T postgres psql -U surpluss -d surpluss -c "SELECT event_id, status, attempt_count FROM webhook_events WHERE event_id = '$id'; SELECT order_id FROM processed_orders WHERE event_id = '$id';"
```

### Manual retry check

For a one-attempt demonstration, start Compose with `MAX_ATTEMPTS=1`. The setting applies to new events. The PowerShell example waits for an `always_fail` event, retries it with its observed lifetime count, then submits the same request after the new cycle has failed. The first retry returns 202 and the late repeat returns 409.

```powershell
$env:MAX_ATTEMPTS = '1'
docker compose up --wait
$base = 'http://127.0.0.1:3000/webhooks'
$id = "manual-retry-$([guid]::NewGuid())"
$eventUrl = "$base/$([uri]::EscapeDataString($id))"
$payload = @{ eventId = $id; type = 'order.created'; data = @{ orderId = $id; simulate = 'always_fail' } } | ConvertTo-Json -Compress
Invoke-RestMethod $base -Method Post -ContentType 'application/json' -Body $payload

function Wait-ForFailed($url, $count) {
  $deadline = (Get-Date).AddSeconds(15)
  do {
    $event = Invoke-RestMethod $url
    if ($event.status -eq 'failed' -and $event.attemptCount -eq $count) { return $event }
    Start-Sleep -Milliseconds 100
  } until ((Get-Date) -ge $deadline)
  throw "No failed event with attempt count $count"
}

$first = Wait-ForFailed $eventUrl 1
$retryBody = @{ expectedAttemptCount = $first.attemptCount } | ConvertTo-Json -Compress
$retryBody | curl.exe -sS -i -H 'Content-Type: application/json' --data-binary '@-' "$eventUrl/retry"
$second = Wait-ForFailed $eventUrl 2
$retryBody | curl.exe -sS -i -H 'Content-Type: application/json' --data-binary '@-' "$eventUrl/retry"
$second | ConvertTo-Json -Depth 10
Invoke-RestMethod "${base}?status=failed&limit=10&offset=0"
Remove-Item Env:MAX_ATTEMPTS
```

### Manual worker checks

With the default attempt budget, send the examples below. Compare the slow attempts' start and finish times for overlapping execution on distinct workers. The temporary failure should complete on its third attempt and the permanent failure should stop at its configured budget.

```powershell
function Send-WorkerExample($eventId, $simulation) {
  $body = @{ eventId = $eventId; type = 'order.created'; data = @{ orderId = $eventId; simulate = $simulation } } | ConvertTo-Json -Compress
  Invoke-RestMethod http://127.0.0.1:3000/webhooks -Method Post -ContentType 'application/json' -Body $body
}
$run = "worker-$([guid]::NewGuid())"
Send-WorkerExample "$run-slow-1" 'slow:5'
Send-WorkerExample "$run-slow-2" 'slow:5'
Send-WorkerExample "$run-retry" 'fail_then_succeed:2'
Send-WorkerExample "$run-fail" 'always_fail'
docker compose exec -T postgres psql -U surpluss -d surpluss -c "SELECT event_id, attempt_number, worker_id, started_at, finished_at, result FROM processing_attempts WHERE event_id LIKE '$run-%' ORDER BY event_id, attempt_number;"
```

After those events settle, submit a separate slow event and kill the container that owns it. Leave the surviving worker running and repeat the last query until the event completes. Expect an abandoned first attempt, a successful second attempt on the survivor, and one business row. Restart the killed worker after the check.

```powershell
$crash = "$run-crash"
Send-WorkerExample $crash 'slow:15'
$deadline = (Get-Date).AddSeconds(10)
do {
  $owner = docker compose exec -T postgres psql -U surpluss -d surpluss -Atc "SELECT worker_id FROM processing_attempts WHERE event_id = '$crash' AND result = 'running';"
  if (-not $owner) { Start-Sleep -Milliseconds 100 }
} until ($owner -or (Get-Date) -ge $deadline)
if (-not $owner) { throw 'No running attempt observed' }
docker kill (docker compose ps -q $owner)
docker compose exec -T postgres psql -U surpluss -d surpluss -c "SELECT status, attempt_count, attempts_in_cycle FROM webhook_events WHERE event_id = '$crash'; SELECT attempt_number, worker_id, result FROM processing_attempts WHERE event_id = '$crash' ORDER BY attempt_number; SELECT count(*) AS business_rows FROM processed_orders WHERE event_id = '$crash';"
# After recovery completes:
docker compose start $owner
```

### Limitations

Recovery waits for PostgreSQL to detect disconnects. A hung worker with a live session can keep an event locked. During a network partition, local simulation can overlap before the former owner notices session loss. The lock and finalization checks protect database ownership and the atomic business write. An event can exceed its configured maximum in lifetime attempts because abandonment refunds the cycle slot. Repeated infrastructure failures can keep an event from reaching a terminal state.

PostgreSQL parses the original JSON to preserve numeric precision and stores it as JSONB with canonical formatting. PostgreSQL text, JSONB, and index limits can reject otherwise well-formed input, such as a null character in a string.

Offset pages can shift as new events arrive or statuses change. Standard URL clients normalize literal `.` and `..` event IDs as path segments, even when percent-encoded. A future query-parameter route or opaque lookup key could make those IDs addressable without changing ingestion.

The dashboard and API have no authentication and publish on loopback for local use.

## Documentation

- [System design](./design.md) for the architecture, worker protocol, and acceptance criteria.
- [Agent instructions](./AGENTS.md) for engineering conventions and verification.
- [Original assessment PDF](<./Surpluss_Assessment_Reliable_Webhook_Processor (1) (1).pdf>) for submission requirements.
