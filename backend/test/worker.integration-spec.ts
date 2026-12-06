import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Logger, type INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { asc, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { escapeIdentifier, Pool } from 'pg';
import {
  validateEnvironment,
  type Environment,
} from '../src/config/environment';
import { DatabaseService } from '../src/database/database.service';
import { migrateDatabase } from '../src/database/migrations';
import {
  processedOrders,
  processingAttempts,
  webhookEvents,
} from '../src/database/schema';
import {
  EVENT_LOCK_NAMESPACE,
  WorkerSession,
} from '../src/worker/worker-session';
import { WorkerService } from '../src/worker/worker.service';
import {
  claimEvent,
  finalizeEvent,
  recoverEvent,
} from '../src/worker/worker-transitions';

jest.setTimeout(25_000);

const retry = { base: 80, cap: 320 };

async function waitFor<T>(
  read: () => Promise<T | undefined>,
  message: string,
): Promise<T> {
  const deadline = performance.now() + 10_000;
  do {
    const found = await read();
    if (found !== undefined) return found;
    await delay(15);
  } while (performance.now() < deadline);
  throw new Error(message);
}

describe('worker lifecycle with PostgreSQL', () => {
  const name = `surpluss_test_${randomUUID().replaceAll('-', '')}`;
  const quotedName = escapeIdentifier(name);
  const originalUrl = process.env.DATABASE_URL;
  const shutdown = new AbortController().signal;
  const workers = new Map<WorkerService, DatabaseService>();
  const sessions = new Set<WorkerSession>();
  let admin: Pool | undefined;
  let pool: Pool | undefined;
  let app: INestApplication | undefined;
  let created = false;
  let db: ReturnType<typeof drizzle>;
  let databaseUrl: string;
  let endpoint: string;

  beforeAll(async () => {
    const configured = process.env.TEST_DATABASE_URL;
    if (!configured)
      throw new Error(
        'Set TEST_DATABASE_URL to the dedicated surpluss_test instance',
      );
    const url = new URL(configured);
    if (
      !['postgres:', 'postgresql:'].includes(url.protocol) ||
      url.pathname !== '/surpluss_test'
    ) {
      throw new Error(
        'TEST_DATABASE_URL must target the dedicated surpluss_test database',
      );
    }
    url.searchParams.delete('dbname');
    url.searchParams.delete('database');
    admin = new Pool({
      connectionString: url.href,
      connectionTimeoutMillis: 3_000,
    });
    const {
      rows: [target],
    } = await admin.query<{ name: string }>(
      'SELECT current_database() AS name',
    );
    if (target?.name !== 'surpluss_test')
      throw new Error('Unexpected integration database');
    await admin.query(`CREATE DATABASE ${quotedName}`);
    created = true;
    url.pathname = `/${name}`;
    databaseUrl = url.href;
    await migrateDatabase(databaseUrl);
    pool = new Pool({
      connectionString: databaseUrl,
      connectionTimeoutMillis: 3_000,
    });
    db = drizzle(pool);
    process.env.DATABASE_URL = databaseUrl;
    const { createApp } = await import('../src/create-app');
    app = await createApp({ logger: false, abortOnError: false });
    await app.listen(0, '127.0.0.1');
    endpoint = `${await app.getUrl()}/webhooks`;
    Logger.overrideLogger(false);
  });

  beforeEach(async () => {
    const {
      rows: [target],
    } = await observer().query<{ name: string }>(
      'SELECT current_database() AS name',
    );
    if (target?.name !== name)
      throw new Error('Refusing to reset a non-sandbox database');
    await observer().query(
      'TRUNCATE processed_orders, processing_attempts, webhook_events',
    );
  });

  afterEach(async () => {
    // Release test-owned locks before stopping workers or clearing the sandbox.
    sessions.forEach((session) => session.discard());
    sessions.clear();
    await Promise.all([...workers.keys()].map(stopWorker));
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    if (originalUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalUrl;
    try {
      await app?.close();
    } finally {
      try {
        await pool?.end();
        if (created) await admin?.query(`DROP DATABASE ${quotedName}`);
      } finally {
        await admin?.end();
      }
    }
  });

  function observer(): Pool {
    if (!pool) throw new Error('Integration database was not initialized');
    return pool;
  }

  function startWorker(workerId: string, backoff = retry): WorkerService {
    const config = new ConfigService<Environment, true>(
      validateEnvironment({
        DATABASE_URL: databaseUrl,
        WORKER_ID: workerId,
        WORKER_POLL_MS: '15',
        RETRY_BASE_MS: String(backoff.base),
        RETRY_MAX_MS: String(backoff.cap),
      }),
    );
    const database = new DatabaseService(config);
    const worker = new WorkerService(database, config);
    workers.set(worker, database);
    worker.onApplicationBootstrap();
    return worker;
  }

  async function stopWorker(worker: WorkerService): Promise<void> {
    const database = workers.get(worker);
    workers.delete(worker);
    try {
      await worker.onModuleDestroy();
    } finally {
      await database?.onApplicationShutdown();
    }
  }

  async function seed(simulate?: unknown, maxAttempts = 3) {
    const eventId = randomUUID();
    const data = {
      orderId: 'ORDER-1',
      ...(simulate === undefined ? {} : { simulate }),
    };
    const [event] = await db
      .insert(webhookEvents)
      .values({
        eventId,
        type: 'order.created',
        payload: { eventId, data },
        maxAttempts,
      })
      .returning();
    return event;
  }

  async function state(id: string) {
    const [event] = await db
      .select()
      .from(webhookEvents)
      .where(eq(webhookEvents.eventId, id));
    const attempts = await db
      .select()
      .from(processingAttempts)
      .where(eq(processingAttempts.eventId, id))
      .orderBy(asc(processingAttempts.attemptNumber));
    const orders = await db
      .select()
      .from(processedOrders)
      .where(eq(processedOrders.eventId, id));
    return { event, attempts, orders };
  }

  async function waitForStatus(
    eventId: string,
    status: 'processing' | 'retry_wait' | 'completed' | 'failed',
  ) {
    return waitFor(async () => {
      const snapshot = await state(eventId);
      return snapshot.event.status === status ? snapshot : undefined;
    }, `Event ${eventId} did not reach ${status}`);
  }

  async function sessionFrom(source = observer()): Promise<WorkerSession> {
    const session = new WorkerSession(await source.connect());
    sessions.add(session);
    return session;
  }

  async function own(id: number): Promise<WorkerSession> {
    const session = await sessionFrom();
    expect(await session.tryLock(id)).toBe(true);
    return session;
  }

  async function claim(id: number, session: WorkerSession) {
    const claimed = await claimEvent(session, id, 'first-owner', shutdown);
    if (!claimed) throw new Error('Fixture could not be claimed');
    return claimed;
  }

  async function owningPid(id: number): Promise<number> {
    return waitFor(async () => {
      const {
        rows: [row],
      } = await observer().query<{ pid: number }>(
        `
        SELECT pid FROM pg_locks WHERE locktype = 'advisory'
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND classid = $1 AND objid = $2 AND objsubid = 2 AND granted
      `,
        [EVENT_LOCK_NAMESPACE, id],
      );
      return row?.pid;
    }, 'Expected a session advisory lock');
  }

  async function terminate(pid: number): Promise<void> {
    const {
      rows: [result],
    } = await observer().query<{ terminated: boolean }>(
      'SELECT pg_terminate_backend($1, 3000) AS terminated',
      [pid],
    );
    expect(result.terminated).toBe(true);
  }

  // The original SQL runs on PostgreSQL before the test alters what its caller observes.
  function afterStatement(
    session: WorkerSession,
    matches: (text: string) => boolean,
    action: () => Promise<never> | Promise<void>,
  ): void {
    const real = session.query.bind(session);
    jest.spyOn(session, 'query').mockImplementation(async (text, values) => {
      const result = await real(text, values);
      if (matches(text)) await action();
      return result;
    });
  }

  it('processes defaults and zero counts once while separate workers overlap on independent slow events', async () => {
    const fixtures = await Promise.all([
      seed(),
      seed('ok'),
      seed('fail_then_succeed:0'),
      seed('slow:2'),
      seed('slow:2'),
    ]);
    startWorker('one');
    startWorker('two');
    const results = await Promise.all(
      fixtures.map((event) => waitForStatus(event.eventId, 'completed')),
    );
    for (const { attempts, orders, event } of results) {
      expect(attempts.map((attempt) => attempt.result)).toEqual(['succeeded']);
      expect(orders).toHaveLength(1);
      expect(event.attemptsInCycle).toBe(1);
    }
    const [a, b] = results.slice(-2).map((result) => result.attempts[0]);
    expect(a.workerId).not.toBe(b.workerId);
    expect(a.startedAt.getTime()).toBeLessThan(b.finishedAt?.getTime() ?? 0);
    expect(b.startedAt.getTime()).toBeLessThan(a.finishedAt?.getTime() ?? 0);
  });

  it('keeps slow ownership through repeated recovery scans and commits one order after concurrent duplicate HTTP deliveries', async () => {
    const id = randomUUID();
    const body = JSON.stringify({
      eventId: id,
      type: 'order.created',
      data: { orderId: 'original', simulate: 'slow:2' },
    });
    startWorker('one');
    startWorker('two');
    const responses = await Promise.all(
      Array.from({ length: 24 }, () =>
        fetch(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
          signal: AbortSignal.timeout(3000),
        }),
      ),
    );
    expect(responses.map((response) => response.status)).toEqual(
      Array<number>(24).fill(202),
    );
    const running = await waitForStatus(id, 'processing');
    const pid = await owningPid(running.event.id);
    const midAttempt = await waitFor(async () => {
      const snapshot = await state(id);
      if (
        performance.timeOrigin +
          performance.now() -
          running.attempts[0].startedAt.getTime() >
        400
      )
        return snapshot;
    }, 'Did not observe the slow attempt through several polling periods');
    expect(midAttempt.attempts.map((attempt) => attempt.result)).toEqual([
      'running',
    ]);
    expect(midAttempt.orders).toHaveLength(0);
    expect(await owningPid(running.event.id)).toBe(pid);
    const done = await waitForStatus(id, 'completed');
    expect(done.attempts.map((attempt) => attempt.result)).toEqual([
      'succeeded',
    ]);
    expect(done.orders.map((order) => order.orderId)).toEqual(['original']);
  });

  it('persists backoff and stops ordinary failures at the configured maximum', async () => {
    const temporary = await seed('fail_then_succeed:2');
    const failures = await Promise.all(
      ['always_fail', 'fail_then_succeed:3', 'fail_then_succeed:10', null].map(
        (simulate) => seed(simulate),
      ),
    );
    startWorker('one');
    startWorker('two');
    const completed = await waitForStatus(temporary.eventId, 'completed');
    expect(completed.attempts.map((attempt) => attempt.result)).toEqual([
      'failed',
      'failed',
      'succeeded',
    ]);
    for (const [i, expected] of [80, 160].entries()) {
      const elapsed =
        completed.attempts[i + 1].startedAt.getTime() -
        (completed.attempts[i].finishedAt?.getTime() ?? 0);
      expect(elapsed).toBeGreaterThanOrEqual(expected);
    }
    const terminal = await Promise.all(
      failures.map((event) => waitForStatus(event.eventId, 'failed')),
    );
    const independentlyProcessed = await seed();
    await waitForStatus(independentlyProcessed.eventId, 'completed');
    for (const { event, attempts, orders } of terminal) {
      expect(event.attemptCount).toBe(3);
      expect(event.attemptsInCycle).toBe(3);
      expect(attempts.map((attempt) => attempt.result)).toEqual([
        'failed',
        'failed',
        'failed',
      ]);
      expect(orders).toHaveLength(0);
      expect((await state(event.eventId)).attempts).toEqual(attempts);
    }
  });

  it('advances beyond full locked batches in both scans and wraps to work behind the cursor', async () => {
    const pending = [];
    for (let index = 0; index < 33; index += 1) pending.push(await seed());
    await observer().query(`UPDATE webhook_events SET next_attempt_at =
      date_trunc('second', now() - interval '1 second') + id % 1000 * interval '1 microsecond'`);
    const blocked = await observer().connect();
    try {
      for (const event of pending.slice(0, 32)) {
        await blocked.query(
          'SELECT pg_advisory_lock($1::integer, $2::integer)',
          [EVENT_LOCK_NAMESPACE, event.id],
        );
      }
      const recoverable = [];
      for (let index = 0; index < 33; index += 1) {
        const event = await seed(undefined, 1);
        const holder = await own(event.id);
        await claim(event.id, holder);
        await holder.close();
        recoverable.push(event);
        if (index < 32) {
          await blocked.query(
            'SELECT pg_advisory_lock($1::integer, $2::integer)',
            [EVENT_LOCK_NAMESPACE, event.id],
          );
        }
      }
      startWorker('scanner');
      await waitForStatus(pending[32].eventId, 'completed');
      const recovered = await waitForStatus(
        recoverable[32].eventId,
        'completed',
      );
      expect(recovered.attempts.map((attempt) => attempt.result)).toEqual([
        'abandoned',
        'succeeded',
      ]);
      expect((await state(pending[0].eventId)).event.status).toBe('pending');
      await blocked.query(
        'SELECT pg_advisory_unlock($1::integer, $2::integer)',
        [EVENT_LOCK_NAMESPACE, pending[0].id],
      );
      await waitForStatus(pending[0].eventId, 'completed');
    } finally {
      blocked.release(true);
    }
  });

  it('cancels a slow worker on connection loss and refunds its final slot before a fresh claim', async () => {
    const event = await seed('slow:2', 1);
    const original = startWorker('original', { base: 500, cap: 500 });
    await waitForStatus(event.eventId, 'processing');
    const pid = await owningPid(event.id);
    startWorker('survivor', { base: 500, cap: 500 });
    await terminate(pid);
    await stopWorker(original);
    const deferred = await waitForStatus(event.eventId, 'retry_wait');
    expect(deferred.event.attemptCount).toBe(1);
    expect(deferred.event.attemptsInCycle).toBe(0);
    expect(deferred.attempts.map((attempt) => attempt.result)).toEqual([
      'abandoned',
    ]);
    expect(
      deferred.event.nextAttemptAt.getTime() -
        (deferred.attempts[0].finishedAt?.getTime() ?? 0),
    ).toBeGreaterThanOrEqual(500);
    const done = await waitForStatus(event.eventId, 'completed');
    expect(
      done.attempts.map((attempt) => [
        attempt.attemptNumber,
        attempt.workerId,
        attempt.result,
      ]),
    ).toEqual([
      [1, 'original', 'abandoned'],
      [2, 'survivor', 'succeeded'],
    ]);
    expect(done.event.attemptsInCycle).toBe(1);
    expect(done.orders).toHaveLength(1);
  });

  it('cancels an in-flight slow simulation on graceful shutdown and uses lifetime ordinals after abandonment', async () => {
    const slow = await seed('slow:2', 1);
    const worker = startWorker('graceful');
    await waitForStatus(slow.eventId, 'processing');
    await stopWorker(worker);
    expect((await state(slow.eventId)).orders).toHaveLength(0);
    const simulated = await seed('fail_then_succeed:1', 1);
    const original = await own(simulated.id);
    await claim(simulated.id, original);
    await original.close();
    startWorker('recovery');
    const done = await waitForStatus(simulated.eventId, 'completed');
    expect(done.attempts.map((attempt) => attempt.result)).toEqual([
      'abandoned',
      'succeeded',
    ]);
    expect(done.event.attemptsInCycle).toBe(1);
    expect(
      (await waitForStatus(slow.eventId, 'completed')).attempts[0].result,
    ).toBe('abandoned');
  });

  it('rolls back a business insert when the owning session dies before commit', async () => {
    const event = await seed();
    const owner = await own(event.id);
    const claimed = await claim(event.id, owner);
    const pid = await owningPid(event.id);
    let reachedInsert = false;
    afterStatement(
      owner,
      (text) => text.includes('INSERT INTO processed_orders'),
      async () => {
        reachedInsert = true;
        expect((await state(event.eventId)).orders).toHaveLength(0);
        await terminate(pid);
      },
    );
    await expect(
      finalizeEvent(owner, claimed, { orderId: 'ORDER-1' }, retry),
    ).rejects.toThrow();
    expect(reachedInsert).toBe(true);
    expect((await state(event.eventId)).orders).toHaveLength(0);
    startWorker('recovery');
    const done = await waitForStatus(event.eventId, 'completed');
    expect(done.attempts.map((attempt) => attempt.result)).toEqual([
      'abandoned',
      'succeeded',
    ]);
    expect(done.orders).toHaveLength(1);
  });

  it('never repeats a committed business transaction when the commit response is lost', async () => {
    const event = await seed();
    const owner = await own(event.id);
    const claimed = await claim(event.id, owner);
    afterStatement(
      owner,
      (text) => text === 'COMMIT',
      async () => {
        await terminate(await owningPid(event.id));
        throw new Error('Commit response lost');
      },
    );
    await expect(
      finalizeEvent(owner, claimed, { orderId: 'ORDER-1' }, retry),
    ).rejects.toThrow('Commit response lost');
    expect(owner.signal.aborted).toBe(true);
    startWorker('recovery');
    const marker = await seed();
    await waitForStatus(marker.eventId, 'completed');
    const done = await state(event.eventId);
    expect(done.event.status).toBe('completed');
    expect(done.attempts.map((attempt) => attempt.result)).toEqual([
      'succeeded',
    ]);
    expect(done.orders).toHaveLength(1);
  });

  it('rolls back an interrupted refund then applies it once across racing recovery workers', async () => {
    const event = await seed(undefined, 1);
    const original = await own(event.id);
    await claim(event.id, original);
    await original.close();
    const interrupted = await own(event.id);
    const pid = await owningPid(event.id);
    afterStatement(
      interrupted,
      (text) => text.includes('attempts_in_cycle -'),
      async () => terminate(pid),
    );
    await expect(
      recoverEvent(interrupted, event.id, retry, shutdown),
    ).rejects.toThrow();
    const before = await state(event.eventId);
    expect(before.event.status).toBe('processing');
    expect(before.event.attemptsInCycle).toBe(1);
    expect(before.attempts.map((attempt) => attempt.result)).toEqual([
      'running',
    ]);

    startWorker('recoverer-1', { base: 500, cap: 500 });
    startWorker('recoverer-2', { base: 500, cap: 500 });
    const refunded = await waitForStatus(event.eventId, 'retry_wait');
    expect(refunded.event.attemptsInCycle).toBe(0);
    const completed = await waitForStatus(event.eventId, 'completed');
    expect(completed.attempts.map((attempt) => attempt.result)).toEqual([
      'abandoned',
      'succeeded',
    ]);
    expect(completed.event.attemptsInCycle).toBe(1);
    expect(completed.orders).toHaveLength(1);
  });

  it('discards clients after uncertain lock and unlock results or client-side read timeouts', async () => {
    const event = await seed();
    const uncertainLock = await sessionFrom();
    const loseResponse = () => Promise.reject(new Error('Lock response lost'));
    afterStatement(
      uncertainLock,
      (text) => text.includes('pg_try_advisory_lock'),
      loseResponse,
    );
    await expect(uncertainLock.tryLock(event.id)).rejects.toThrow(
      'Lock response lost',
    );
    expect(uncertainLock.signal.aborted).toBe(true);
    const uncertainUnlock = await own(event.id);
    afterStatement(
      uncertainUnlock,
      (text) => text.includes('pg_advisory_unlock'),
      loseResponse,
    );
    await expect(uncertainUnlock.close()).rejects.toThrow('Lock response lost');
    expect(uncertainUnlock.signal.aborted).toBe(true);

    const shortPool = new Pool({
      connectionString: databaseUrl,
      query_timeout: 150,
    });
    try {
      const timeout = await sessionFrom(shortPool);
      expect(await timeout.tryLock(event.id)).toBe(true);
      await expect(timeout.query('SELECT pg_sleep(1)')).rejects.toThrow(
        'Query read timeout',
      );
      expect(timeout.signal.aborted).toBe(true);
    } finally {
      await shortPool.end();
    }
    startWorker('recovery');
    expect(
      (await waitForStatus(event.eventId, 'completed')).orders,
    ).toHaveLength(1);
  });

  it('does not refund an attempt twice after the recovery commit response is lost', async () => {
    const event = await seed(undefined, 1);
    const original = await own(event.id);
    await claim(event.id, original);
    await original.close();
    const interrupted = await own(event.id);
    afterStatement(
      interrupted,
      (text) => text === 'COMMIT',
      () => Promise.reject(new Error('Recovery commit response lost')),
    );
    await expect(
      recoverEvent(interrupted, event.id, retry, shutdown),
    ).rejects.toThrow('Recovery commit response lost');
    const next = await waitFor(async () => {
      const session = await sessionFrom();
      if (await session.tryLock(event.id)) return session;
      await session.close();
    }, 'Recovery session did not release the lock');
    expect(await recoverEvent(next, event.id, retry, shutdown)).toBeUndefined();
    await next.close();
    const refunded = await state(event.eventId);
    expect(refunded.event.attemptCount).toBe(1);
    expect(refunded.event.attemptsInCycle).toBe(0);
    expect(refunded.attempts.map((attempt) => attempt.result)).toEqual([
      'abandoned',
    ]);
  });

  it('surfaces an invariant violation for a matching business row on an unfinished event', async () => {
    const event = await seed();
    const owner = await own(event.id);
    const claimed = await claim(event.id, owner);
    await db.insert(processedOrders).values({
      eventId: event.eventId,
      orderId: 'ORDER-1',
      processedAt: new Date(),
    });
    await expect(
      finalizeEvent(owner, claimed, { orderId: 'ORDER-1' }, retry),
    ).rejects.toThrow('unfinished event');
    await owner.close();
    const snapshot = await state(event.eventId);
    expect(snapshot.event.status).toBe('processing');
    expect(snapshot.attempts.map((attempt) => attempt.result)).toEqual([
      'running',
    ]);
    expect(snapshot.orders).toHaveLength(1);
  });
});
