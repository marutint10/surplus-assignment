# Reliable Webhook Processor

A NestJS webhook processor built for the Surpluss engineering assessment, with durable ingestion, two background workers, automatic retries, crash recovery and a Next.js operations dashboard.

## Quick Start

Install Docker with Compose support for `pull_policy: build` and `up --wait`. From the repository root:

```bash
docker compose up
```

No `.env` file, host npm install or existing database is required. The first build needs registry access.

| Service | URL |
| --- | --- |
| Dashboard | http://127.0.0.1:3001 |
| Backend API | http://127.0.0.1:3000 |
| Health check | http://127.0.0.1:3000/health |

```bash
docker compose ps -a                       # Check services
docker compose logs -f worker-1 worker-2    # Follow worker logs
docker compose down                        # Stop; retain database data
```

The migration service exits with code 0 before the API and workers start. Both workers run in separate containers.

## Architecture

The API persists events before returning HTTP 202. Two independent workers poll PostgreSQL for due or abandoned events. The dashboard uses a same-origin Next.js API route.

PostgreSQL serves as both database and queue, avoiding cross-system consistency problems. Polling adds database load and pickup latency; session locks occupy a connection but avoid fixed lease expiry for slow jobs.

### Correctness Guarantees

- **Duplicate protection:** A unique event ID and `INSERT ... ON CONFLICT DO NOTHING` preserve the first accepted payload under concurrent deliveries.
- **Worker coordination:** Each worker retains the same PostgreSQL session and advisory lock from claim through finalization. Slow processing does not hold an open transaction.
- **Atomic completion:** The business record, successful attempt and completed event state commit in one transaction. A unique `processed_orders.event_id` ensures one business record per successful event. Local execution may repeat; the guarantee applies to the committed database effect.
- **Retries:** Ordinary failures use capped exponential backoff and stop when the persisted retry budget is exhausted.
- **Crash recovery:** After session ownership is released, another worker marks the abandoned attempt and refunds its reserved retry slot atomically, even on the final slot.
- **Manual retry:** Resets the current retry budget without resetting lifetime attempt numbers. The observed attempt count prevents stale or duplicate requests from starting another retry cycle.

## Tech Stack

| Technology | Purpose |
| --- | --- |
| TypeScript, NestJS, class-validator | API, standalone workers and request validation |
| PostgreSQL, Drizzle ORM/Kit, node-postgres | Persistence, migrations, job queue, explicit transactions and locks |
| Next.js, React, Tailwind CSS | Operations dashboard |
| Jest, Playwright | Automated backend, integration and browser tests |
| Docker Compose | Reproducible startup and service ordering |

## Project Structure

```text
backend/src/       API, workers and database modules
backend/drizzle/   Versioned migrations
backend/scripts/   Demonstration and burst driver
backend/test/      Backend tests
frontend/          Next.js dashboard and tests
docs/              Verification instructions and results
design.md          System design
TASKS.md           Implementation progress
docker-compose.yml Complete local stack
```

## Configuration

Defaults work out of the box. See [`.env.example`](./.env.example) for ports, database and worker settings. The default retry budget is 5 attempts, with 1-second exponential backoff capped at 30 seconds. Host development and tests require Node.js 22.13+ (22.x) and npm.

## API

| Method | Endpoint | Description |
| --- | --- | --- |
| GET | `/health` | Database readiness |
| POST | `/webhooks` | Accept an event or duplicate (202) |
| GET | `/webhooks` | Paginated event listing; `limit`, `offset`, `status` |
| GET | `/webhooks/:eventId` | Event details, attempts and business record |
| POST | `/webhooks/:eventId/retry` | Retry a failed event using `expectedAttemptCount` |

Example request (submit to `POST /webhooks`):

```json
{
  "eventId": "example-1",
  "type": "order.created",
  "data": {
    "orderId": "ORD-1001",
    "simulate": "fail_then_succeed:2"
  }
}
```

| `data.simulate` | Behavior |
| --- | --- |
| Absent or `ok` | Succeeds immediately |
| `fail_then_succeed:N` | Fails the first N lifetime attempts, then succeeds if budget remains |
| `always_fail` | Fails every attempt |
| `slow:N` | Waits N seconds, then succeeds |

Open the dashboard to inspect the event and its attempt history. Manual retry returns 409 if the event is not failed or the supplied lifetime attempt count is stale.

## Testing and Verification

See [Verification](./docs/verification.md) for copyable commands to run the automated suites and reproduce duplicate delivery, temporary and permanent failure, parallel processing, actual worker termination and recovery, manual retry, database outage, and the 500-event burst.

**83 automated tests passed:** 76 backend and 7 frontend. Both builds, type checks, lint, formatting and Compose validation passed. Startup was verified on a fresh local clone and a tracked-files-only snapshot with the final demo changes.

| Final burst (500 concurrent requests) | Compose network | Windows published port |
| --- | ---: | ---: |
| Accepted / completed | 500 / 500 | 500 / 500 |
| All events observed terminal | 4.196 s | 3.365 s |
| Missing or duplicate business rows | 0 | 0 |

Earlier published-port runs had 80 and 103 connection refusals. All acknowledged events completed correctly; the failures did not reproduce in the final run and their cause remains unconfirmed.

## Known Limitations

- Recovery depends on PostgreSQL detecting session loss. A hung live session can retain ownership, and local execution may briefly overlap during a network partition. Atomic finalization protects committed database effects.
- Repeated infrastructure failures may keep an event from reaching a terminal state; refunded attempts can make lifetime attempts exceed `MAX_ATTEMPTS`.
- JSONB normalizes formatting, and PostgreSQL storage limits reject some valid JSON inputs. Literal `.` and `..` event IDs are subject to URL normalization on detail and retry routes.
- Offset pagination may shift as events arrive or change state. The system uses one PostgreSQL instance, has no retention policy or authentication, and publishes local services on loopback.

## Next Steps

1. Add queue-age, failure and connection monitoring to detect stalled work.
2. Add webhook signature verification and operator access controls before external exposure.
3. Measure load to guide indexing, retention and capacity. External business effects require an idempotency contract and an outbox or equivalent delivery design.

## Documentation

- [System design](./design.md)
- [Implementation progress](./TASKS.md)
- [Verification guide](./docs/verification.md)
