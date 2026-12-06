import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Pool } from 'pg';

const project = process.env.COMPOSE_PROJECT_NAME ?? 'surpluss-phase5';
const prefix = `phase5-${randomUUID()}`;

function compose(...args: string[]): string {
  return execFileSync(
    'docker',
    ['compose', '-p', project, '--env-file', '.env.example', ...args],
    {
      cwd: resolve(process.cwd(), '..'),
      encoding: 'utf8',
      timeout: 90_000,
    },
  ).trim();
}

function servicePort(service: string, port: string): number {
  const binding = compose('port', service, port);
  const actual = /^127\.0\.0\.1:(\d+)$/.exec(binding)?.[1];
  assert.ok(actual, `Expected loopback port for ${service}, got ${binding}`);
  return Number(actual);
}

async function until<T>(
  label: string,
  read: () => Promise<T | undefined>,
  deadline: number,
): Promise<T> {
  while (performance.now() < deadline) {
    const result = await read();
    if (result !== undefined && performance.now() <= deadline) return result;
    await sleep(25);
  }
  throw new Error(`Deadline exceeded: ${label}`);
}

type EventRow = {
  status: 'pending' | 'processing' | 'retry_wait' | 'completed' | 'failed';
  attemptCount: number;
  attemptsInCycle: number;
  maxAttempts: number;
  nextAttemptAt: Date;
  orderCount: number;
  orderId: string | null;
};

type Attempt = {
  number: number;
  worker: 'worker-1' | 'worker-2';
  result: string;
  startedAt: Date;
  finishedAt: Date | null;
};

async function run(mode: 'core' | 'burst' | 'crash') {
  const internal = process.env.VERIFY_COMPOSE_NETWORK === '1';
  assert.ok(
    !internal || mode === 'burst',
    'Compose-network mode only runs the burst',
  );
  const base = internal
    ? 'http://api:3000'
    : `http://127.0.0.1:${servicePort('api', '3000')}`;
  const poolConfig = {
    host: internal ? 'postgres' : '127.0.0.1',
    port: internal ? 5432 : servicePort('postgres', '5432'),
    user: 'surpluss',
    password: 'surpluss',
    database: 'surpluss',
    connectionTimeoutMillis: 2_000,
    query_timeout: 5_000,
  };
  function observer(): Pool {
    const pool = new Pool(poolConfig);
    pool.on('error', (error) => {
      console.warn(
        'PostgreSQL observer lost an idle connection:',
        error.message,
      );
    });
    return pool;
  }
  let db = observer();
  async function withoutObserver(
    work: () => void | Promise<void>,
  ): Promise<void> {
    await db.end();
    try {
      await work();
    } finally {
      db = observer();
    }
  }
  function request(path: string, body?: unknown) {
    return fetch(base + path, {
      signal: AbortSignal.timeout(10_000),
      ...(body === undefined
        ? {}
        : {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }),
    });
  }

  function post(id: string, simulate = 'ok', orderId = id) {
    return request('/webhooks', {
      eventId: id,
      type: 'order.created',
      data: { orderId, simulate },
    });
  }

  async function submit(
    id: string,
    simulate?: string,
    orderId?: string,
  ): Promise<void> {
    const result = await post(id, simulate, orderId);
    assert.equal(result.status, 202, await result.text());
  }

  async function state(id: string): Promise<EventRow> {
    const {
      rows: [event],
    } = await db.query<EventRow>(
      `
      SELECT e.status, e.attempt_count AS "attemptCount", e.attempts_in_cycle AS "attemptsInCycle",
        e.max_attempts AS "maxAttempts", e.next_attempt_at AS "nextAttemptAt",
        count(o.event_id)::int AS "orderCount", min(o.order_id) AS "orderId"
      FROM webhook_events e LEFT JOIN processed_orders o USING (event_id)
      WHERE e.event_id = $1 GROUP BY e.id
    `,
      [id],
    );
    assert.ok(event, `Missing event ${id}`);
    return event;
  }

  async function history(id: string): Promise<Attempt[]> {
    const { rows } = await db.query<Attempt>(
      `
      SELECT attempt_number AS number, worker_id AS worker, result,
        started_at AS "startedAt", finished_at AS "finishedAt"
      FROM processing_attempts WHERE event_id = $1 ORDER BY attempt_number
    `,
      [id],
    );
    return rows;
  }

  function waitState(
    id: string,
    status: EventRow['status'],
    count?: number,
    timeout = 60_000,
  ) {
    return until(
      `${id} to reach ${status}`,
      async () => {
        const event = await state(id);
        if (
          event.status === status &&
          (count === undefined || event.attemptCount === count)
        )
          return event;
      },
      performance.now() + timeout,
    );
  }

  async function crash() {
    const id = `${prefix}-crash`;
    await submit(id, 'slow:8');
    const before = await waitState(id, 'processing', 1);
    const [running] = await history(id);
    assert.equal(running.result, 'running');
    assert.ok(running.worker === 'worker-1' || running.worker === 'worker-2');
    const container = compose('ps', '-q', running.worker);
    assert.match(container, /^[0-9a-f]+$/);
    let restarted = false;
    try {
      execFileSync('docker', ['kill', container], { timeout: 10_000 });
      const refunded = await waitState(id, 'retry_wait', 1);
      assert.equal(refunded.attemptsInCycle, 0);
      assert.equal(refunded.orderCount, 0);
      const done = await waitState(id, 'completed', 2);
      const [abandoned, succeeded] = await history(id);
      assert.equal(abandoned.result, 'abandoned');
      assert.equal(succeeded.result, 'succeeded');
      assert.notEqual(succeeded.worker, abandoned.worker);
      assert.ok(abandoned.finishedAt);
      const backoffMs = +refunded.nextAttemptAt - +abandoned.finishedAt;
      assert.ok(backoffMs > 0);
      assert.ok(succeeded.startedAt >= refunded.nextAttemptAt);
      assert.equal(done.attemptsInCycle, 1);
      assert.equal(done.orderCount, 1);
      assert.equal(done.orderId, id);
      compose('start', running.worker);
      restarted = true;
      const marker = `${prefix}-after-restart`;
      await submit(marker);
      await waitState(marker, 'completed', 1);
      assert.deepEqual(await state(id), done);
      assert.deepEqual(await history(id), [abandoned, succeeded]);
      console.log(
        JSON.stringify({
          scenario: 'docker kill',
          eventId: id,
          budget: before.maxAttempts,
          killedWorker: abandoned.worker,
          recoveredBy: succeeded.worker,
          backoffMs,
          businessRows: done.orderCount,
        }),
      );
    } finally {
      if (!restarted) compose('start', running.worker);
    }
  }

  async function core() {
    const duplicate = `${prefix}-duplicate`;
    await submit(duplicate, 'ok', 'original');
    await submit(duplicate, 'ok', 'original');
    await Promise.all(
      Array.from({ length: 24 }, () =>
        submit(duplicate, 'always_fail', 'conflict'),
      ),
    );
    assert.equal(
      (await request('/webhooks', { eventId: duplicate })).status,
      202,
    );
    assert.equal(
      (await request('/webhooks', { eventId: `${prefix}-invalid` })).status,
      400,
    );
    const deduplicated = await waitState(duplicate, 'completed', 1);
    assert.equal(deduplicated.orderId, 'original');
    assert.equal(deduplicated.orderCount, 1);
    console.log(
      JSON.stringify({
        scenario: 'duplicate deliveries',
        requests: 27,
        attempts: 1,
        businessRows: 1,
      }),
    );

    const temporary = `${prefix}-temporary`;
    const permanent = `${prefix}-permanent`;
    const parallel = [`${prefix}-parallel-1`, `${prefix}-parallel-2`];
    await Promise.all(parallel.map((id) => submit(id, 'slow:3')));
    await submit(temporary, 'fail_then_succeed:2');
    await submit(permanent, 'always_fail');
    const [first, second] = await Promise.all(
      parallel.map((id) => waitState(id, 'completed', 1)),
    );
    const [[a], [b]] = await Promise.all(parallel.map(history));
    assert.equal(first.orderCount, 1);
    assert.equal(second.orderCount, 1);
    assert.notEqual(a.worker, b.worker);
    assert.ok(a.finishedAt && b.finishedAt);
    const overlapMs =
      Math.min(+a.finishedAt, +b.finishedAt) -
      Math.max(+a.startedAt, +b.startedAt);
    assert.ok(overlapMs > 0);
    console.log(
      JSON.stringify({
        scenario: 'parallel',
        workers: [a.worker, b.worker],
        overlapMs,
        businessRows: 2,
      }),
    );

    const completed = await waitState(temporary, 'completed', 3);
    const attempts = await history(temporary);
    assert.equal(completed.orderCount, 1);
    assert.deepEqual(
      attempts.map((attempt) => attempt.result),
      ['failed', 'failed', 'succeeded'],
    );
    const retryGapsMs = attempts.slice(1).map((attempt, index) => {
      const finished = attempts[index].finishedAt;
      assert.ok(finished);
      return +attempt.startedAt - +finished;
    });
    assert.ok(retryGapsMs[0] >= 1_000 && retryGapsMs[1] >= 2_000);
    console.log(
      JSON.stringify({
        scenario: 'temporary failure',
        attempts: 3,
        retryGapsMs,
        businessRows: 1,
      }),
    );

    const failed = await waitState(permanent, 'failed');
    assert.equal(failed.attemptCount, failed.maxAttempts);
    assert.equal(failed.attemptsInCycle, failed.maxAttempts);
    assert.equal(failed.orderCount, 0);
    const oldHistory = await history(permanent);
    assert.ok(oldHistory.every((attempt) => attempt.result === 'failed'));
    await crash();
    assert.deepEqual(await state(permanent), failed);
    assert.deepEqual(await history(permanent), oldHistory);
    console.log(
      JSON.stringify({
        scenario: 'permanent failure',
        attempts: failed.maxAttempts,
        businessRows: 0,
      }),
    );

    const retryPath = `/webhooks/${permanent}/retry`;
    const retryBody = { expectedAttemptCount: failed.attemptCount };
    const retries = await Promise.all([
      request(retryPath, retryBody),
      request(retryPath, retryBody),
    ]);
    assert.deepEqual(
      retries.map((response) => response.status).sort(),
      [202, 409],
    );
    const newer = await waitState(permanent, 'failed', 2 * failed.maxAttempts);
    const newerHistory = await history(permanent);
    assert.equal((await request(retryPath, retryBody)).status, 409);
    assert.deepEqual(await state(permanent), newer);
    assert.deepEqual(await history(permanent), newerHistory);
    assert.deepEqual(newerHistory.slice(0, oldHistory.length), oldHistory);
    console.log(
      JSON.stringify({
        scenario: 'manual retry',
        concurrentStatuses: [202, 409],
        delayedStatus: 409,
        lifetimeAttempts: newer.attemptCount,
      }),
    );

    const outage = `${prefix}-outage`;
    await withoutObserver(async () => {
      try {
        compose('stop', 'postgres');
        const outageResponses = await Promise.all([
          post(outage),
          request('/webhooks', { eventId: duplicate }),
          request('/health'),
        ]);
        assert.deepEqual(
          outageResponses.map((response) => response.status),
          [503, 503, 503],
        );
      } finally {
        compose('up', '--wait', 'postgres');
      }
    });
    // The published port may still close a stale connection after PostgreSQL
    // becomes healthy. Repeat the same event ID only for transient failures.
    await until(
      'API to accept the outage event after PostgreSQL restarts',
      async () => {
        let response: Response;
        try {
          response = await post(outage);
        } catch (error: unknown) {
          if (error instanceof TypeError && error.message === 'fetch failed')
            return;
          throw error;
        }
        const body = await response.text();
        if (response.status === 503) return;
        assert.equal(response.status, 202, body);
        return true;
      },
      performance.now() + 20_000,
    );
    const recovered = await waitState(outage, 'completed', 1);
    assert.equal(recovered.orderCount, 1);
    console.log(
      JSON.stringify({
        scenario: 'database outage',
        insert: 503,
        duplicateLookup: 503,
        health: 503,
        recovered: true,
      }),
    );
    await withoutObserver(() => {
      compose('down');
      compose('up', '--wait');
    });
    assert.deepEqual(await state(outage), recovered);
    assert.deepEqual(await state(duplicate), deduplicated);
    console.log(
      JSON.stringify({ scenario: 'Compose recreation', persistedEvents: 2 }),
    );
  }

  async function burst() {
    const ids = Array.from({ length: 500 }, (_, i) => `${prefix}-burst-${i}`);
    const started = performance.now();
    const deadline = started + 60_000;
    // Launch all requests before awaiting any response. The health probe shares the load.
    const submissions = ids.map(async (id) => {
      const sent = performance.now();
      try {
        const response = await post(id);
        const text = await response.text();
        const body: unknown = response.status === 202 ? JSON.parse(text) : null;
        const ok =
          response.status === 202 &&
          typeof body === 'object' &&
          body !== null &&
          'eventId' in body &&
          body.eventId === id &&
          'accepted' in body &&
          body.accepted === true;
        return {
          id,
          ok,
          status: String(response.status),
          latency: performance.now() - sent,
        };
      } catch (error: unknown) {
        const cause: unknown = error instanceof Error ? error.cause : undefined;
        const reason =
          typeof cause === 'object' &&
          cause !== null &&
          'code' in cause &&
          typeof cause.code === 'string'
            ? cause.code
            : error instanceof Error
              ? error.name
              : 'Unknown error';
        return {
          id,
          ok: false,
          status: reason,
          latency: performance.now() - sent,
        };
      }
    });
    const probeStart = performance.now();
    const probe = request('/health').then(
      (response) => ({
        status: response.status,
        latencyMs: performance.now() - probeStart,
      }),
      () => ({ status: null, latencyMs: performance.now() - probeStart }),
    );
    const [{ results, ingestionDurationMs }, health] = await Promise.all([
      Promise.all(submissions).then((results) => ({
        results,
        ingestionDurationMs: performance.now() - started,
      })),
      probe,
    ]);
    const acknowledged = results.filter((result) => result.ok);
    const failed = results.filter((result) => !result.ok);
    const read = () =>
      db.query<{
        eventId: string;
        status: EventRow['status'];
        orders: number;
        orderId: string | null;
      }>(
        `
      SELECT e.event_id AS "eventId", e.status, count(o.event_id)::int AS orders, min(o.order_id) AS "orderId"
      FROM webhook_events e LEFT JOIN processed_orders o USING (event_id)
      WHERE e.event_id = ANY($1::text[]) GROUP BY e.id
    `,
        [ids],
      );
    let observed = await read();
    let metDeadline = true;
    try {
      observed = await until(
        'all acknowledged burst events terminal',
        async () => {
          observed = await read();
          const terminal = new Set(
            observed.rows
              .filter(
                (row) => row.status === 'completed' || row.status === 'failed',
              )
              .map((row) => row.eventId),
          );
          if (acknowledged.every((result) => terminal.has(result.id)))
            return observed;
        },
        deadline,
      );
    } catch (error: unknown) {
      if (
        !(error instanceof Error) ||
        !error.message.startsWith('Deadline exceeded:')
      )
        throw error;
      metDeadline = false;
    }

    const byId = new Map(observed.rows.map((row) => [row.eventId, row]));
    const distribution: Record<EventRow['status'] | 'missing', number> = {
      pending: 0,
      processing: 0,
      retry_wait: 0,
      completed: 0,
      failed: 0,
      missing: 0,
    };
    for (const id of ids) distribution[byId.get(id)?.status ?? 'missing'] += 1;
    const missingBusinessRecords = acknowledged.filter(
      ({ id }) => !byId.get(id)?.orders,
    ).length;
    const duplicateBusinessRecords = observed.rows.reduce(
      (sum, row) => sum + Math.max(0, row.orders - 1),
      0,
    );
    const mismatchedBusinessRecords = observed.rows.filter(
      (row) => row.orders > 0 && row.orderId !== row.eventId,
    ).length;
    const businessRows = observed.rows.reduce(
      (sum, row) => sum + row.orders,
      0,
    );
    const sorted = results
      .map((result) => result.latency)
      .sort((a, b) => a - b);
    const percentile = (p: number) =>
      Math.round(sorted[Math.ceil(sorted.length * p) - 1]);
    console.log(
      JSON.stringify(
        {
          scenario: 'burst',
          run: prefix,
          submitted: ids.length,
          acknowledged: acknowledged.length,
          failedRequests: failed.length,
          failureReasons: Object.fromEntries(
            [...new Set(failed.map((result) => result.status))].map(
              (status) => [
                status,
                failed.filter((result) => result.status === status).length,
              ],
            ),
          ),
          latencyMs: {
            min: Math.round(sorted[0]),
            p50: percentile(0.5),
            p95: percentile(0.95),
            p99: percentile(0.99),
            max: percentile(1),
          },
          ingestionDurationMs: Math.round(ingestionDurationMs),
          processingObservedMs: Math.round(performance.now() - started),
          deadlineMs: 60_000,
          metDeadline,
          health,
          finalStates: distribution,
          businessRows,
          missingBusinessRecords,
          duplicateBusinessRecords,
          mismatchedBusinessRecords,
        },
        null,
        2,
      ),
    );
    assert.equal(failed.length, 0);
    assert.ok(metDeadline);
    assert.equal(health.status, 200);
    assert.equal(distribution.completed, ids.length);
    assert.equal(businessRows, ids.length);
    assert.equal(
      missingBusinessRecords +
        duplicateBusinessRecords +
        mismatchedBusinessRecords,
      0,
    );
  }

  try {
    if (mode === 'core') await core();
    else if (mode === 'crash') await crash();
    else await burst();
  } finally {
    await db.end();
  }
}

const mode = process.argv[2];
if (mode !== 'core' && mode !== 'burst' && mode !== 'crash') {
  throw new Error('Usage: npm run verify -- core|burst|crash');
}
run(mode).catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
