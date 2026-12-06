# Reliable Webhook Processor

A TypeScript webhook processing service for the Surpluss Full Stack Software Engineer assessment. The goal is to accept events durably and process them with independent background workers while handling duplicate deliveries, retries and worker crashes.

## Current status

Phase 2 adds durable webhook ingestion, the PostgreSQL domain schema, and a one-shot migration service. The NestJS API serves `POST /webhooks` and `GET /health`. Both workers initialize, log their IDs, and stay idle.

Worker claiming, business processing, retry execution, crash recovery, operational APIs, and the Next.js frontend are planned. See the [system design](./design.md) for their approved behavior.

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

The approved design uses PostgreSQL for both event storage and job queuing to keep persistence and scheduling in one system. Once implemented, workers will hold per-event session advisory locks and commit the business row, attempt outcome, and completion state in one transaction. Recovery will refund an abandoned attempt's reserved retry slot while preserving its lifetime attempt number.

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
  src/worker/        # Worker module and idle lifecycle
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

Phase 2 verification passed 23 foundation tests and 10 PostgreSQL integration tests. Live Compose verification confirmed migration ordering, one persisted event after 24 concurrent conflicting duplicates, HTTP 503 on both ingestion paths during a database outage, and the same accepted row after container recreation.

### PostgreSQL integration tests

The integration suite starts the real HTTP app against a randomly named database on a dedicated PostgreSQL instance. It applies the checked-in migrations, exercises concurrent submissions and a database outage, then drops only its own test database. The PostgreSQL user needs permission to create and manage that database.

```bash
docker run --rm -d --name surpluss-integration --tmpfs /var/lib/postgresql/data -p 127.0.0.1:55432:5432 -e POSTGRES_USER=surpluss -e POSTGRES_PASSWORD=surpluss -e POSTGRES_DB=surpluss_test postgres:17-bookworm
docker exec surpluss-integration pg_isready -h 127.0.0.1 -U surpluss -d surpluss_test
export TEST_DATABASE_URL=postgresql://surpluss:surpluss@127.0.0.1:55432/surpluss_test
npm --prefix backend run test:integration
docker stop surpluss-integration
```

Wait for `pg_isready` to report that PostgreSQL accepts connections. In PowerShell, set the test URL with `$env:TEST_DATABASE_URL = 'postgresql://surpluss:surpluss@127.0.0.1:55432/surpluss_test'` and use `npm.cmd` if needed.

### Manual ingestion check

With Compose up, run the same request twice in PowerShell, then query the persisted event. Both requests should return 202 and the query should show one pending event with zero attempts.

```powershell
$id = "manual-$([guid]::NewGuid())"
$body = @{ eventId = $id; type = 'order.created'; data = @{ orderId = 'ORD-1001'; extra = $true } } | ConvertTo-Json -Compress
1..2 | ForEach-Object {
  (Invoke-WebRequest -Uri http://127.0.0.1:3000/webhooks -Method Post -ContentType 'application/json' -Body $body).StatusCode
}
docker compose exec -T postgres psql -U surpluss -d surpluss -c "SELECT event_id, status, attempt_count, max_attempts, payload FROM webhook_events WHERE event_id = '$id';"
```

### Limitations

Phase 2 verifies acceptance and persistence. Accepted events remain pending while workers are idle. PostgreSQL parses the original JSON to preserve numeric precision and stores it as JSONB with canonical formatting. PostgreSQL text, JSONB, and index limits can reject otherwise well-formed input, such as a null character in a string. An ID must be representable in PostgreSQL text, and a payload that cannot be stored is eligible only for duplicate acknowledgement through its valid committed ID.

## Next steps

Implement worker ownership, retry exhaustion, and crash recovery next. Verify crash windows against real PostgreSQL before adding operational APIs and the frontend.

## Documentation

- [System design](./design.md) for the architecture, worker protocol, and acceptance criteria.
- [Agent instructions](./AGENTS.md) for engineering conventions and verification.
- [Original assessment PDF](<./Surpluss_Assessment_Reliable_Webhook_Processor (1) (1).pdf>) for submission requirements.
