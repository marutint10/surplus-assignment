# Verification

Run the commands below from the repository root. See the [README](../README.md) for startup and configuration.

## Reproduce the core and burst demonstrations

Use a fresh PowerShell session at the repository root with Node.js and Docker. The driver uses the sample database credentials, unique event IDs, and an isolated Compose project. `core` verifies sequential and 24 parallel duplicate submissions, a temporary failure, a permanent failure, overlapping slow jobs on the two workers, actual `docker kill` and recovery, stale manual retry, database outage, and persistence after container recreation.

```powershell
npm.cmd --prefix backend ci
$env:COMPOSE_PROJECT_NAME = "surpluss-demo-$([guid]::NewGuid().ToString('N').Substring(0,8))"
$env:API_PORT = '5500'
$env:POSTGRES_PORT = '55435'
$env:FRONTEND_PORT = '5501'
$env:MAX_ATTEMPTS = '3'
$env:WORKER_POLL_MS = '250'
$env:RETRY_BASE_MS = '1000'
$env:RETRY_MAX_MS = '30000'
docker compose --env-file .env.example up --wait
npm.cmd --prefix backend run verify -- core

$verifyScript = (Resolve-Path backend/scripts/verify.ts).Path
docker run --rm --network "$($env:COMPOSE_PROJECT_NAME)_default" -e VERIFY_COMPOSE_NETWORK=1 --mount "type=bind,source=$verifyScript,target=/app/verify.mts,readonly" --entrypoint node surpluss-backend:local --experimental-strip-types /app/verify.mts burst

# Optional comparison through the Windows published API port
npm.cmd --prefix backend run verify -- burst

$env:MAX_ATTEMPTS = '1'
docker compose --env-file .env.example up --wait
npm.cmd --prefix backend run verify -- crash
docker compose --env-file .env.example down
```

Each burst launches 500 requests concurrently and probes API health during the load. The driver checks acknowledgements and database rows against a 60-second deadline. The published-port comparison exits nonzero if any request fails.

## Automated tests

Run from the repository root with Node.js and npm. Use `npm.cmd` in PowerShell if needed.

```bash
npm --prefix backend ci
npm --prefix backend run build
npm --prefix backend exec -- tsc --noEmit -p backend/tsconfig.json
npm --prefix backend run lint
npm --prefix backend run format:check
npm --prefix backend test

npm --prefix frontend ci
npm --prefix frontend run build
npm --prefix frontend run typecheck
npm --prefix frontend run lint
npm --prefix frontend run format:check
npm --prefix frontend test
docker compose config --quiet
```

To check migration metadata, set `DATABASE_URL` to a valid PostgreSQL connection URL and run `npm --prefix backend run db:check`. The command validates configuration and migration metadata without connecting.

For the real PostgreSQL tests, start a dedicated instance. The suites use randomly named databases and clean up only those test databases. After `pg_isready` reports ready, set `TEST_DATABASE_URL` to the test connection shown below.

```powershell
docker run --rm -d --name surpluss-integration --tmpfs /var/lib/postgresql/data -p 127.0.0.1:55432:5432 -e POSTGRES_USER=surpluss -e POSTGRES_PASSWORD=surpluss -e POSTGRES_DB=surpluss_test postgres:17-bookworm
docker exec surpluss-integration pg_isready -U surpluss -d surpluss_test -h 127.0.0.1
$env:TEST_DATABASE_URL = 'postgresql://surpluss:surpluss@127.0.0.1:55432/surpluss_test'
npm.cmd --prefix backend run test:integration
docker stop surpluss-integration
```

For the Chromium suite, use an isolated stack with default ports and retry settings. Tests submit real events and use unique IDs. Stop any stack using the same ports first.

```bash
docker compose -p surpluss-browser up --wait
npm --prefix frontend exec -- playwright install chromium
npm --prefix frontend run test:e2e
docker compose -p surpluss-browser down
```

## Verification results

The final review passed 45 backend unit and HTTP tests, 31 real PostgreSQL integration tests, 3 frontend unit tests, and 4 Chromium tests. Both builds, TypeScript checks, lint, formatting, and Compose validation passed. The first Drizzle metadata check rejected an unset `DATABASE_URL`. It passed with the configuration documented above.

Plain `docker compose up` started a fresh local clone with an empty database. The migration applied before the API and workers started. Both workers initialized under distinct IDs, and the API and dashboard were healthy. An isolated, tracked-files-only snapshot with the final demo changes also started without a host npm install or environment file. Two HTTP 202 responses for the same event produced one attempt and one business row.

The live core demonstration converged 27 deliveries on one attempt and one business row. The independent workers overlapped by 2,995 ms. Temporary failure succeeded on attempt three after observed gaps of 1,023 and 2,031 ms. Permanent failure stopped after three attempts with zero business rows. An actual `docker kill` produced an abandoned attempt and one committed business row on the surviving worker. Concurrent retries returned 202 and 409, and a delayed repeat returned 409. During the database outage, ingestion, duplicate lookup, and readiness returned 503. The first demo run stopped on a closed socket immediately after restart. The driver now retries the same event ID for a bounded period on transient failures. The rerun verified recovery and persistence after container recreation.

In the separate one-slot run, the surviving worker reclaimed the event after the refund and committed one business row. The recovery due time was 1,001 ms after abandonment.

| Final burst run | Compose network | Windows published port |
| --- | ---: | ---: |
| Concurrent submissions / HTTP 202 / failed requests | 500 / 500 / 0 | 500 / 500 / 0 |
| Request latency, min / p50 / p95 / p99 / max (ms) | 409 / 640 / 958 / 1,004 / 1,011 | 395 / 796 / 803 / 804 / 812 |
| Last response (ms) | 1,108 | 911 |
| All events observed terminal (ms) | 4,196 | 3,365 |
| Final states / matching business rows | 500 completed / 500 | 500 completed / 500 |
| Missing / duplicate / mismatched business rows | 0 / 0 / 0 | 0 / 0 / 0 |
| Concurrent readiness probe | 200 in 248 ms | 200 in 298 ms |

Earlier Windows published-port runs acknowledged 420 and 397 out of 500. The remaining 80 and 103 requests received `ECONNREFUSED`, respectively. Every acknowledged event in those runs completed with one matching business row. The final published-port pass shows the failures did not reproduce on that run.

## Configuration

Compose accepts these settings from the optional root [`.env` template](../.env.example).

| Variables | Defaults |
| --- | --- |
| `API_PORT`, `FRONTEND_PORT`, `POSTGRES_PORT` | `3000`, `3001`, `5432`, published on loopback |
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` | `surpluss` for local development. Use URL-safe values for Compose's connection URL. Changing initialization settings alone does not change an existing database. |
| `MAX_ATTEMPTS` | `5`, persisted for new events and reused for each manual retry cycle |
| `WORKER_POLL_MS`, `RETRY_BASE_MS`, `RETRY_MAX_MS` | `250`, `1000`, `30000`. The retry cap must be at least the base. |

For host development use Node.js 22.13+ (22.x) and npm. The [backend template](../backend/.env.example) documents `DATABASE_URL`, `PORT`, and the distinct `WORKER_ID` needed by each host worker. Start the backend services alone with `docker compose up --wait api worker-1 worker-2`. To develop the frontend on the host, leave port 3001 free and run `npm --prefix frontend ci` and `npm --prefix frontend run dev`. Its server-side [`BACKEND_URL`](../frontend/.env.example) defaults to `http://127.0.0.1:3000` and can be set in `frontend/.env.local`.

## API and simulations

| Endpoint | Behavior |
| --- | --- |
| `GET /health` | PostgreSQL round trip, returning 200 or 503 |
| `POST /webhooks` | Send a JSON object with nonblank strings `eventId`, `type`, and `data.orderId`. Returns 202 for a durable acceptance or duplicate, 400 for invalid new input or malformed JSON, and 503 when PostgreSQL is unavailable. |
| `GET /webhooks` | Summaries with `limit` (1–100, default 50), `offset` (default 0), and optional `status`. Returns `{ events, limit, offset, hasMore }` ordered by newest creation time and internal ID. |
| `GET /webhooks/:eventId` | Summary, original payload, ordered attempts, and processed order or null. Unknown IDs return 404. |
| `POST /webhooks/:eventId/retry` | Send `{"expectedAttemptCount":5}` with the observed lifetime count. Returns 202 for a matching failed event, 404 for an unknown ID, and 409 for a stale or ineligible request. |

Statuses are `pending`, `processing`, `retry_wait`, `completed`, and `failed`. URL-encode the exact event ID as a path segment. A retry preserves the original payload, maximum, lifetime count, and history. For a quick example, submit this body to `POST /webhooks` and open the event in the dashboard.

```json
{"eventId":"example-1","type":"order.created","data":{"orderId":"ORD-1001","simulate":"fail_then_succeed:2"}}
```

| `data.simulate` | Behavior |
| --- | --- |
| Absent or `ok` | Succeeds immediately |
| `fail_then_succeed:N` | Fails the first N lifetime attempts, then succeeds if budget remains |
| `always_fail` | Fails every attempt |
| `slow:N` | Waits N seconds, then succeeds |

N is a nonnegative safe integer. Malformed simulations are ordinary processing failures.
