# Reliable Webhook Processor

A TypeScript webhook processing service for the Surpluss Full Stack Software Engineer assessment. The goal is to accept events durably and process them with independent background workers while handling duplicate deliveries, retries and worker crashes.

## Current status

Phase 1 provides a NestJS API, PostgreSQL, two idle worker containers, and startup configuration validation. The API and workers use the same backend image. Each worker initializes a standalone NestJS context and logs its assigned ID.

Webhook ingestion, domain migrations, processing, retries, recovery, attempt history, manual retry, demonstration scripts, and the Next.js frontend are planned. See the [system design](./design.md) for the approved behavior.

## Quick start

Use Docker with a Compose version that supports `up --wait`. The image uses Node.js 22. Use Node.js 22.13 or later and npm for host development. Run these commands from the repository root.

```bash
docker compose up --build --wait
docker compose ps
docker compose logs worker-1 worker-2
curl -i http://127.0.0.1:3000/health
```

On Windows PowerShell, use `curl.exe`. `GET /health` executes `SELECT 1` and returns HTTP 200 with `{"status":"ok"}` on success or HTTP 503 on query failure. The worker logs should contain `Worker worker-1 initialized` and `Worker worker-2 initialized`.

The optional root `.env` uses the variables in [`.env.example`](./.env.example). The API and PostgreSQL publish on loopback at `API_PORT` (3000) and `POSTGRES_PORT` (5432). PostgreSQL initializes from `POSTGRES_USER`, `POSTGRES_PASSWORD`, and `POSTGRES_DB`. Use URL-safe values for these local settings because Compose interpolates them into the backend connection URL. Changing initialization values after the first startup also requires updating the existing database.

Stop the stack with the following command. The named `postgres-data` volume persists across container recreation.

```bash
docker compose down
```

The final submission needs clean-clone startup with `docker compose up`, including the Next.js service and any migration dependency.

## Architecture

```mermaid
flowchart LR
    Client[Health check] --> API[NestJS API]
    API -->|SELECT 1| DB[(PostgreSQL)]
```

Compose starts `postgres`, `api`, `worker-1`, and `worker-2`. The backend containers wait for the PostgreSQL health check. Each backend process creates a lazy connection pool that Nest closes on shutdown. The API uses the pool for readiness checks, while the workers stay idle.

The approved design uses PostgreSQL for both event storage and job queuing to keep persistence and scheduling in one system. Once implemented, workers will hold per-event session advisory locks and commit the business row, attempt outcome, and completion state in one transaction. Recovery will refund an abandoned attempt's reserved retry slot while preserving its lifetime attempt number.

## Project structure

```text
backend/             # NestJS API and worker entry points
  src/main.ts        # HTTP API bootstrap
  src/worker.ts      # Standalone worker bootstrap
  src/config/        # Environment validation
  src/database/      # PostgreSQL/Drizzle provider
  src/health/        # Database health endpoint
  src/worker/        # Worker module and idle lifecycle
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
| Drizzle ORM / Kit / pg | Typed queries, tooling for future migrations, and connection pooling |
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

With the full stack stopped, start PostgreSQL with `docker compose up --wait postgres`. Create `backend/.env` from [`backend/.env.example`](./backend/.env.example) and match `DATABASE_URL` to the published PostgreSQL port and credentials. The backend reads this file when started through the npm scripts. Its `PORT` defaults to 3000. Each worker requires a nonblank `WORKER_ID`. Set a distinct value in each worker's environment when running more than one instance.

```bash
npm --prefix backend run build
npm --prefix backend start
```

To start a worker in a separate terminal, run `npm --prefix backend run start:worker`. Stop host processes with Ctrl+C and stop PostgreSQL with `docker compose down`.

## Verification and limitations

The Jest suites cover configuration and the health endpoint's HTTP responses using a mocked database provider. The Phase 1 Docker verification separately exercised PostgreSQL, observed health change from 200 to 503 and back to 200 after restart, confirmed the two worker IDs, and checked that the PostgreSQL cluster persisted across container recreation.

The health endpoint measures API connectivity to a single PostgreSQL instance. Worker startup logs confirm initialization. The planned recovery mechanism depends on PostgreSQL detecting the loss of the owning session. A hung session or network partition may delay recovery, and local computation may overlap before the former owner detects session loss. Repeated worker crashes may keep a future event from reaching a terminal state.

## Next steps

First verify migrations and durable ingestion, including concurrent duplicate deliveries. Then verify worker ownership, retry exhaustion, and crash windows against real PostgreSQL before adding operational APIs, the frontend, and reproducible demonstrations.

## Documentation

- [System design](./design.md) for the architecture, worker protocol, and acceptance criteria.
- [Agent instructions](./AGENTS.md) for engineering conventions and verification.
- [Original assessment PDF](<./Surpluss_Assessment_Reliable_Webhook_Processor (1) (1).pdf>) for submission requirements.
