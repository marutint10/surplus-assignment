# Reliable Webhook Processor

A TypeScript webhook processing service for the Surpluss Full Stack Software Engineer assessment. The goal is to accept events durably and process them with independent background workers while handling duplicate deliveries, retries and worker crashes.

## Current status

Phase 3 adds two active workers that claim and process stored events, retry ordinary failures, and recover abandoned attempts. The NestJS API serves `POST /webhooks` and `GET /health`. The one-shot migration service prepares PostgreSQL before the API and workers start.

Operational APIs, manual retry, and the Next.js frontend are planned. See the [system design](./design.md) for their approved behavior.

## Quick start

Use Docker with a Compose version that supports `up --wait`. The image uses Node.js 22. Use Node.js 22.13 or later and npm for host development. Run these commands from the repository root.

```bash
docker compose up --wait
docker compose ps -a
docker compose logs migrate worker-1 worker-2
curl -i http://127.0.0.1:3000/health
```

On Windows PowerShell, use `curl.exe`. `GET /health` executes `SELECT 1` and returns HTTP 200 with `{"status":"ok"}` on success or HTTP 503 on query failure. The `migrate` service should exit with code 0. The worker logs should contain `Worker worker-1 initialized` and `Worker worker-2 initialized`.

The optional root `.env` uses the variables in [`.env.example`](./.env.example). The API and PostgreSQL publish on loopback at `API_PORT` (3000) and `POSTGRES_PORT` (5432). PostgreSQL initializes from `POSTGRES_USER`, `POSTGRES_PASSWORD`, and `POSTGRES_DB`. Use URL-safe values for these local settings because Compose interpolates them into the backend connection URL. Changing initialization values after the first startup also requires updating the existing database.

`MAX_ATTEMPTS` defaults to 5 and accepts positive PostgreSQL integers up to 2,147,483,647. The API copies it into each newly accepted event. Resending an event preserves its original budget.

Workers accept `WORKER_POLL_MS` (250), `RETRY_BASE_MS` (1000), and `RETRY_MAX_MS` (30000). Each value is a positive integer up to 2,147,483,647. The retry cap must be at least the base delay.

Stop the stack with the following command. The named `postgres-data` volume persists across container recreation.

```bash
docker compose down
```

The final submission needs clean-clone startup with `docker compose up`, including the Next.js service and any migration dependency.

## Architecture

```mermaid
flowchart LR
    Sender[Webhook sender] -->|POST /webhooks| API[NestJS API]
    API -->|Insert or verify| DB[(PostgreSQL)]
    Workers[Two independent workers] -->|Claim, recover, finalize| DB
    Migration[One-shot migration service] -->|Apply versioned SQL| DB
```

Compose starts PostgreSQL, then runs `migrate` after PostgreSQL becomes healthy. The API and both workers start after `migrate` exits successfully. All four backend services share one image. The migrator applies the SQL in `backend/drizzle/` and records it in the Drizzle migration journal.

### Ingestion

Send a JSON object with a nonblank string `eventId`, nonblank string `type`, and object `data` containing a nonblank string `orderId`. The API preserves the exact ID and stores the complete accepted object as JSONB, including extra fields.

| Status | When returned |
| --- | --- |
| 202 | New valid event committed, valid duplicate, or invalid remaining fields with an exact ID already visible in committed state |
| 400 | Malformed JSON, invalid body or ID, or invalid remaining fields with no committed event for that ID |
| 503 | PostgreSQL unavailable during persistence or duplicate verification |

Every accepted response contains `{"eventId":"…","accepted":true}`. Valid submissions use `INSERT ... ON CONFLICT (event_id) DO NOTHING`. The unique event key makes concurrent submissions converge on one row. If remaining fields are invalid, the API performs a read by the exact ID. That read can return 400 while a concurrent valid first delivery is still uncommitted. Duplicates preserve the original payload, timestamps, status, and budget.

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
  src/webhooks/      # Ingestion and duplicate handling
  src/worker/        # Polling, session ownership, transitions, and simulation
  drizzle/           # Versioned SQL and Drizzle migration metadata
  test/              # Automated tests
  .env.example       # Host backend configuration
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
| Next.js (planned) | Required frontend, simple operations page |

## Common development commands

Run these commands from the repository root.

```bash
npm --prefix backend ci
npm --prefix backend run build
npm --prefix backend run lint
npm --prefix backend run format:check
npm --prefix backend test
docker compose config --quiet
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

## Verification and limitations

Phase 3 verification passed 45 unit and HTTP tests and 22 PostgreSQL integration tests. The suites cover ingestion, concurrent workers, terminal retries, polling fairness, rollback and recovery on session loss, and uncertain lock, commit, and unlock results. Live Docker verification confirmed overlapping work and recovered a slow event after killing its owner on the last retry slot. The survivor refunded the slot, observed backoff, and committed one business row.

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

## Next steps

Add operational reads and conditional manual retry next so an operator can inspect attempt history and safely requeue a failed event. Then expose those operations in the Next.js frontend.

## Documentation

- [System design](./design.md) for the architecture, worker protocol, and acceptance criteria.
- [Agent instructions](./AGENTS.md) for engineering conventions and verification.
- [Original assessment PDF](<./Surpluss_Assessment_Reliable_Webhook_Processor (1) (1).pdf>) for submission requirements.
