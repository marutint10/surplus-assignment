import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { asc, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { escapeIdentifier, Pool } from 'pg';
import { migrateDatabase } from '../src/database/migrations';
import {
  validateEnvironment,
  type Environment,
} from '../src/config/environment';
import { DatabaseService } from '../src/database/database.service';
import { WorkerService } from '../src/worker/worker.service';
import {
  processedOrders,
  processingAttempts,
  webhookEvents,
} from '../src/database/schema';

jest.setTimeout(20_000);

describe('Webhook API with PostgreSQL', () => {
  const name = `surpluss_test_${randomUUID().replaceAll('-', '')}`;
  const database = escapeIdentifier(name);
  const originalDatabaseUrl = process.env.DATABASE_URL;
  const originalMaxAttempts = process.env.MAX_ATTEMPTS;
  let admin: Pool | undefined;
  let created = false;
  let pool: Pool | undefined;
  let app: INestApplication | undefined;
  let db: ReturnType<typeof drizzle>;
  let endpoint: string;

  beforeAll(async () => {
    if (!process.env.TEST_DATABASE_URL) {
      throw new Error(
        'Set TEST_DATABASE_URL to the dedicated surpluss_test PostgreSQL instance',
      );
    }
    const url = new URL(process.env.TEST_DATABASE_URL);
    if (
      !['postgres:', 'postgresql:'].includes(url.protocol) ||
      url.pathname !== '/surpluss_test'
    ) {
      throw new Error(
        'TEST_DATABASE_URL must point to the dedicated surpluss_test database',
      );
    }

    // Keep the pathname authoritative on both the admin and sandbox connections.
    url.searchParams.delete('dbname');
    url.searchParams.delete('database');
    admin = new Pool({
      connectionString: url.href,
      connectionTimeoutMillis: 3_000,
    });
    const current = await admin.query<{ name: string }>(
      'SELECT current_database() AS name',
    );
    if (current.rows[0]?.name !== 'surpluss_test') {
      throw new Error('The integration connection did not reach surpluss_test');
    }
    await admin.query(`CREATE DATABASE ${database}`);
    created = true;
    url.pathname = `/${name}`;
    pool = new Pool({
      connectionString: url.href,
      connectionTimeoutMillis: 3_000,
    });
    pool.on('error', (error) => {
      if (!('code' in error) || error.code !== '57P01') {
        throw error;
      }
    });
    db = drizzle(pool);
    await migrateDatabase(url.href);

    process.env.DATABASE_URL = url.href;
    process.env.MAX_ATTEMPTS = '7';
    const { createApp } = await import('../src/create-app');
    app = await createApp({ logger: false, abortOnError: false });
    await app.listen(0, '127.0.0.1');
    endpoint = `${await app.getUrl()}/webhooks`;
  });

  afterAll(async () => {
    if (originalDatabaseUrl === undefined) {
      delete process.env.DATABASE_URL;
    } else {
      process.env.DATABASE_URL = originalDatabaseUrl;
    }
    if (originalMaxAttempts === undefined) {
      delete process.env.MAX_ATTEMPTS;
    } else {
      process.env.MAX_ATTEMPTS = originalMaxAttempts;
    }
    try {
      await app?.close();
    } finally {
      try {
        await pool?.end();
        if (created) {
          await admin?.query(`DROP DATABASE ${database}`);
        }
      } finally {
        await admin?.end();
      }
    }
  });

  function post(body: unknown): Promise<Response> {
    return fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8_000),
    });
  }

  function event(eventId: string, orderId = 'ORD-1001') {
    return {
      eventId,
      type: 'order.created',
      data: { orderId, extra: { nested: [true, null, 'value'] } },
      metadata: { source: 'integration' },
    };
  }

  function rows(eventId: string) {
    return db
      .select()
      .from(webhookEvents)
      .where(eq(webhookEvents.eventId, eventId));
  }

  function get(path = ''): Promise<Response> {
    return fetch(`${endpoint}${path}`, { signal: AbortSignal.timeout(8_000) });
  }

  function retry(eventId: string, body: unknown): Promise<Response> {
    return fetch(`${endpoint}/${encodeURIComponent(eventId)}/retry`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8_000),
    });
  }

  function history(eventId: string) {
    return db
      .select()
      .from(processingAttempts)
      .where(eq(processingAttempts.eventId, eventId))
      .orderBy(asc(processingAttempts.attemptNumber));
  }

  async function seedFailed() {
    const payload = event(randomUUID());
    const finishedAt = new Date('2025-01-01T00:00:00.000Z');
    return db.transaction(async (tx) => {
      const [failed] = await tx
        .insert(webhookEvents)
        .values({
          eventId: payload.eventId,
          type: payload.type,
          payload: {
            ...payload,
            data: { ...payload.data, simulate: 'always_fail' },
          },
          status: 'failed',
          attemptCount: 1,
          attemptsInCycle: 1,
          maxAttempts: 1,
          lastError: 'Simulated processing failure',
          nextAttemptAt: finishedAt,
        })
        .returning();
      await tx.insert(processingAttempts).values({
        eventId: failed.eventId,
        attemptNumber: 1,
        workerId: 'fixture-worker',
        startedAt: finishedAt,
        finishedAt,
        result: 'failed',
        error: failed.lastError,
      });
      return failed;
    });
  }

  it('acknowledges a committed event with exact ID, full payload, and initialized budget', async () => {
    const payload = event(` ${randomUUID()} `, ' ORD-1001 ');
    const response = await post(payload);

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual({
      eventId: payload.eventId,
      accepted: true,
    });
    const persisted = await rows(payload.eventId);
    expect(persisted).toEqual([
      expect.objectContaining({
        eventId: payload.eventId,
        type: payload.type,
        payload,
        status: 'pending',
        attemptCount: 0,
        attemptsInCycle: 0,
        maxAttempts: 7,
        lastError: null,
        completedAt: null,
      }),
    ]);
    expect(persisted[0].nextAttemptAt).toBeInstanceOf(Date);
    expect(await rows(payload.eventId.trim())).toEqual([]);
    expect(
      await db
        .select()
        .from(processingAttempts)
        .where(eq(processingAttempts.eventId, payload.eventId)),
    ).toEqual([]);
    expect(
      await db
        .select()
        .from(processedOrders)
        .where(eq(processedOrders.eventId, payload.eventId)),
    ).toEqual([]);
  });

  it('acknowledges sequential and 24 simultaneous identical duplicates without modifying the row', async () => {
    const payload = event(randomUUID());
    expect((await post(payload)).status).toBe(202);
    const before = await rows(payload.eventId);
    expect(before).toHaveLength(1);
    expect((await post(payload)).status).toBe(202);

    const responses = await Promise.all(
      Array.from({ length: 24 }, () => post(payload)),
    );
    expect(responses.map((response) => response.status)).toEqual(
      Array<number>(24).fill(202),
    );
    expect(await rows(payload.eventId)).toEqual(before);
  });

  it('accepts 24 conflicting first deliveries and persists exactly one complete immutable payload', async () => {
    const eventId = randomUUID();
    const candidates = Array.from({ length: 24 }, (_, i) => ({
      ...event(eventId, `order-${i}`),
      type: `order.variant-${i}`,
      sequence: i,
    }));

    const responses = await Promise.all(
      candidates.map((payload) => post(payload)),
    );

    expect(responses.map((response) => response.status)).toEqual(
      Array<number>(24).fill(202),
    );
    const persisted = await rows(eventId);
    expect(persisted).toHaveLength(1);
    expect(candidates).toContainEqual(persisted[0].payload);
    expect(persisted[0].type).toBe(persisted[0].payload.type);
    expect((await post(event(eventId, 'later'))).status).toBe(202);
    expect(await rows(eventId)).toEqual(persisted);
  });

  it('acknowledges identifiable invalid duplicates and rejects invalid new events', async () => {
    const payload = event(randomUUID());
    expect((await post(payload)).status).toBe(202);
    const before = await rows(payload.eventId);

    for (const invalid of [
      {},
      { type: ' ', data: [] },
      { type: 'custom', data: { orderId: ' ' } },
    ]) {
      const duplicate = await post({ ...invalid, eventId: payload.eventId });
      expect(duplicate.status).toBe(202);
      await expect(duplicate.json()).resolves.toEqual({
        eventId: payload.eventId,
        accepted: true,
      });

      const newId = randomUUID();
      expect((await post({ ...invalid, eventId: newId })).status).toBe(400);
      expect(await rows(newId)).toEqual([]);
    }
    expect(await rows(payload.eventId)).toEqual(before);
  });

  it('validates invalid duplicates against committed rows only', async () => {
    if (!pool) throw new Error('Integration pool was not initialized');
    const writer = await pool.connect();
    const payload = event(randomUUID());

    try {
      await writer.query('BEGIN');
      await drizzle(writer).insert(webhookEvents).values({
        eventId: payload.eventId,
        type: payload.type,
        payload,
        maxAttempts: 7,
      });
      expect((await post({ eventId: payload.eventId })).status).toBe(400);
      await writer.query('COMMIT');
    } finally {
      await writer.query('ROLLBACK').finally(() => writer.release());
    }

    expect((await post({ eventId: payload.eventId })).status).toBe(202);
    expect(await rows(payload.eventId)).toHaveLength(1);
  });

  it('rejects malformed JSON, non-object bodies, and missing or invalid IDs without accepting rows', async () => {
    const before = await db.$count(webhookEvents);
    for (const invalid of [
      null,
      42,
      'eventId',
      [],
      {},
      { eventId: 10 },
      { eventId: ' ' },
    ]) {
      expect((await post(invalid)).status).toBe(400);
    }

    const malformed = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"eventId":"malformed",',
      signal: AbortSignal.timeout(8_000),
    });
    expect(malformed.status).toBe(400);
    const form = await fetch(endpoint, {
      method: 'POST',
      body: new URLSearchParams({
        eventId: 'form',
        type: 'order.created',
        'data[orderId]': 'order',
      }),
      signal: AbortSignal.timeout(8_000),
    });
    expect(form.status).toBe(400);
    expect(await db.$count(webhookEvents)).toBe(before);
  });

  it('preserves JSON numbers beyond JavaScript integer precision', async () => {
    const eventId = randomUUID();
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: `{"eventId":"${eventId}","type":"order.created","data":{"orderId":"order","counter":9007199254740993}}`,
      signal: AbortSignal.timeout(8_000),
    });
    expect(response.status).toBe(202);
    const [stored] = await db
      .select({
        counter: sql<string>`${webhookEvents.payload} -> 'data' ->> 'counter'`,
      })
      .from(webhookEvents)
      .where(eq(webhookEvents.eventId, eventId));
    expect(stored.counter).toBe('9007199254740993');
    const detail = await get(`/${eventId}`);
    expect(detail.status).toBe(200);
    expect(await detail.text()).toMatch(/"counter":\s*9007199254740993/);
  });

  it('handles a PostgreSQL-unrepresentable payload without losing accepted fields', async () => {
    const payload = event(randomUUID());
    const unsupported = { ...payload, extra: '\u0000' };
    expect((await post(unsupported)).status).toBe(400);
    expect(await rows(payload.eventId)).toEqual([]);
    expect((await post(payload)).status).toBe(202);
    const before = await rows(payload.eventId);
    expect((await post(unsupported)).status).toBe(202);
    expect(await rows(payload.eventId)).toEqual(before);
    expect((await post(event('\u0000'))).status).toBe(400);
    expect((await post(event('id-\ufffd'))).status).toBe(202);
    expect((await post(event('id-\ud800'))).status).toBe(400);
  });

  it('reads deeply nested accepted payloads without rounding or overflowing the JavaScript stack', async () => {
    const eventId = randomUUID();
    const nested = '['.repeat(12_000) + '9007199254740993' + ']'.repeat(12_000);
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: `{"eventId":"${eventId}","type":"order.created","data":{"orderId":"order"},"extra":${nested}}`,
      signal: AbortSignal.timeout(8_000),
    });
    expect(response.status).toBe(202);
    const detail = await get(`/${eventId}`);
    expect(detail.status).toBe(200);
    expect(detail.headers.get('content-type')).toMatch(/^application\/json/);
    expect(await detail.text()).toContain(nested);
  });

  it.each([true, false])(
    'preserves big-endian UTF-16 JSON with BOM=%s',
    async (bom) => {
      const payload = event(randomUUID(), 'UTF-16BE');
      const raw = Buffer.from(
        `${bom ? '\ufeff' : ''}${JSON.stringify(payload)}`,
        'utf16le',
      ).swap16();
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-16' },
        body: new Uint8Array(raw),
        signal: AbortSignal.timeout(8_000),
      });
      expect(response.status).toBe(202);
      expect((await rows(payload.eventId))[0]?.payload).toEqual(payload);
    },
  );

  it('returns 503 for both paths during PostgreSQL unavailability and accepts safe retries', async () => {
    if (!admin) throw new Error('Integration admin pool was not initialized');
    const existing = event(randomUUID());
    const pending = event(randomUUID());
    expect((await post(existing)).status).toBe(202);
    const before = await rows(existing.eventId);
    await admin.query(`ALTER DATABASE ${database} ALLOW_CONNECTIONS false`);

    try {
      await admin.query(
        'SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE datname = $1',
        [name],
      );
      expect((await post(pending)).status).toBe(503);
      expect((await post({ eventId: existing.eventId })).status).toBe(503);
      expect((await get()).status).toBe(503);
      expect((await get(`/${existing.eventId}`)).status).toBe(503);
      expect(
        (await retry(existing.eventId, { expectedAttemptCount: 1 })).status,
      ).toBe(503);
    } finally {
      await admin.query(`ALTER DATABASE ${database} ALLOW_CONNECTIONS true`);
    }

    expect((await post(pending)).status).toBe(202);
    expect((await post(pending)).status).toBe(202);
    expect((await post({ eventId: existing.eventId })).status).toBe(202);
    expect(await rows(pending.eventId)).toHaveLength(1);
    expect(await rows(existing.eventId)).toEqual(before);
  });

  it('enforces attempt budgets, running attempt uniqueness, and the business event key', async () => {
    const payload = event(randomUUID());
    const entry = {
      eventId: payload.eventId,
      payload,
      type: payload.type,
      maxAttempts: 7,
    };
    await expect(
      db.insert(webhookEvents).values({ ...entry, attemptsInCycle: 1 }),
    ).rejects.toMatchObject({ cause: { code: '23514' } });
    expect((await post(payload)).status).toBe(202);
    expect(await db.$count(processingAttempts)).toBe(0);
    expect(await db.$count(processedOrders)).toBe(0);
    const attempt = {
      eventId: payload.eventId,
      attemptNumber: 1,
      workerId: 'test',
      startedAt: new Date(),
    };
    await db
      .insert(processingAttempts)
      .values({ ...attempt, result: 'running' });
    await expect(
      db
        .insert(processingAttempts)
        .values({ ...attempt, attemptNumber: 2, result: 'running' }),
    ).rejects.toMatchObject({
      cause: {
        code: '23505',
        constraint: 'processing_attempts_one_running_idx',
      },
    });
    await expect(
      db
        .insert(processingAttempts)
        .values({ ...attempt, result: 'failed', finishedAt: new Date() }),
    ).rejects.toMatchObject({
      cause: {
        code: '23505',
        constraint: 'processing_attempts_event_ordinal_unique',
      },
    });
    const order = {
      eventId: payload.eventId,
      orderId: payload.data.orderId,
      processedAt: new Date(),
    };
    await db.transaction(async (tx) => {
      await tx.insert(processedOrders).values(order);
      await tx
        .update(processingAttempts)
        .set({ result: 'succeeded', finishedAt: new Date() })
        .where(eq(processingAttempts.eventId, payload.eventId));
      await tx
        .update(webhookEvents)
        .set({
          status: 'completed',
          completedAt: new Date(),
          attemptCount: 1,
          attemptsInCycle: 1,
        })
        .where(eq(webhookEvents.eventId, payload.eventId));
    });
    await expect(
      db.insert(processedOrders).values(order),
    ).rejects.toMatchObject({ cause: { code: '23505' } });
    const before = await rows(payload.eventId);
    expect((await post(event(payload.eventId, 'later'))).status).toBe(202);
    expect((await post({ eventId: payload.eventId })).status).toBe(202);
    expect(await rows(payload.eventId)).toEqual(before);
  });

  it('lists filtered summaries with a stable timestamp/ID order and bounded pagination', async () => {
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    const createdAt = new Date('2100-01-01T00:00:00.000Z');
    for (const eventId of ids) {
      const payload = event(eventId);
      await db.insert(webhookEvents).values({
        eventId,
        type: payload.type,
        payload,
        status: 'failed',
        attemptCount: 1,
        attemptsInCycle: 1,
        maxAttempts: 1,
        createdAt,
      });
      await db.insert(processingAttempts).values({
        eventId,
        attemptNumber: 1,
        workerId: 'list-fixture',
        startedAt: createdAt,
        finishedAt: createdAt,
        result: 'failed',
      });
    }

    const defaultPage = await get();
    expect(defaultPage.status).toBe(200);
    await expect(defaultPage.json()).resolves.toMatchObject({
      limit: 50,
      offset: 0,
    });
    const first = await get('?status=failed&limit=2');
    const second = await get('?status=failed&limit=2&offset=2');
    expect([first.status, second.status]).toEqual([200, 200]);
    await expect(first.json()).resolves.toMatchObject({
      events: [ids[2], ids[1]].map((eventId) => ({
        eventId,
        status: 'failed',
        createdAt: createdAt.toISOString(),
      })),
      limit: 2,
      offset: 0,
      hasMore: true,
    });
    await expect(second.json()).resolves.toMatchObject({
      events: [expect.objectContaining({ eventId: ids[0] })],
      limit: 2,
      offset: 2,
      hasMore: false,
    });
    const empty = await get('?offset=2147483647&limit=100');
    await expect(empty.json()).resolves.toEqual({
      events: [],
      limit: 100,
      offset: 2147483647,
      hasMore: false,
    });
    const pending: unknown = await (
      await get('?status=pending&limit=1')
    ).json();
    expect(JSON.stringify(pending)).toContain('"status":"pending"');
    expect(JSON.stringify(pending)).not.toMatch(
      /"(payload|attempts|processedOrder|id)":/,
    );
  });

  it('rejects malformed pagination, unknown statuses, and unknown query parameters', async () => {
    for (const query of [
      'limit=0',
      'limit=101',
      'limit=2.5',
      'limit=',
      'limit=1&limit=2',
      'limit=1e1',
      'limit=1%0A',
      'offset=-1',
      'offset=2147483648',
      'status=',
      'status=FAILED',
      'status=failed&status=pending',
      'sort=type',
    ]) {
      expect((await get(`?${query}`)).status).toBe(400);
    }
  });

  it('returns detail for the exact encoded ID with ordered attempts and a processed order', async () => {
    const payload = event(` /café?#%${randomUUID()} `);
    const path = `/${encodeURIComponent(payload.eventId)}`;
    expect((await post(payload)).status).toBe(202);
    await expect((await get(path)).json()).resolves.toMatchObject({
      eventId: payload.eventId,
      status: 'pending',
      payload,
      attempts: [],
      processedOrder: null,
    });
    const startedAt = new Date('2025-01-01T00:00:00.000Z');
    const finishedAt = new Date('2025-01-01T00:00:01.000Z');
    await db.transaction(async (tx) => {
      await tx.insert(processingAttempts).values([
        {
          eventId: payload.eventId,
          attemptNumber: 2,
          workerId: 'second',
          startedAt,
          finishedAt,
          result: 'succeeded',
        },
        {
          eventId: payload.eventId,
          attemptNumber: 1,
          workerId: 'first',
          startedAt,
          finishedAt,
          result: 'failed',
          error: 'test error',
        },
      ]);
      await tx.insert(processedOrders).values({
        eventId: payload.eventId,
        orderId: payload.data.orderId,
        processedAt: finishedAt,
      });
      await tx
        .update(webhookEvents)
        .set({
          status: 'completed',
          attemptCount: 2,
          attemptsInCycle: 2,
          completedAt: finishedAt,
        })
        .where(eq(webhookEvents.eventId, payload.eventId));
    });

    const response = await get(path);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      eventId: payload.eventId,
      payload,
      status: 'completed',
      completedAt: finishedAt.toISOString(),
      attempts: [
        {
          attemptNumber: 1,
          workerId: 'first',
          startedAt: startedAt.toISOString(),
          finishedAt: finishedAt.toISOString(),
          result: 'failed',
          error: 'test error',
        },
        {
          attemptNumber: 2,
          workerId: 'second',
          startedAt: startedAt.toISOString(),
          finishedAt: finishedAt.toISOString(),
          result: 'succeeded',
          error: null,
        },
      ],
      processedOrder: {
        eventId: payload.eventId,
        orderId: payload.data.orderId,
        processedAt: finishedAt.toISOString(),
      },
    });
    expect(
      (await get(`/${encodeURIComponent(payload.eventId.trim())}`)).status,
    ).toBe(404);
    expect(
      (await retry(payload.eventId, { expectedAttemptCount: 2 })).status,
    ).toBe(409);
  });

  it('validates retry requests and leaves ineligible or stale rows unchanged', async () => {
    const failed = await seedFailed();
    for (const body of [
      {},
      null,
      [],
      [{ expectedAttemptCount: 1 }],
      { expectedAttemptCount: '1' },
      { expectedAttemptCount: 1.5 },
      { expectedAttemptCount: -1 },
      { expectedAttemptCount: 2147483648 },
      { expectedAttemptCount: 1, status: 'pending' },
    ]) {
      expect((await retry(failed.eventId, body)).status).toBe(400);
    }
    expect((await get('/%20')).status).toBe(400);
    expect((await retry(' ', { expectedAttemptCount: 1 })).status).toBe(400);
    expect(
      (await retry(randomUUID(), { expectedAttemptCount: 1 })).status,
    ).toBe(404);
    expect(
      (await retry(failed.eventId, { expectedAttemptCount: 0 })).status,
    ).toBe(409);
    expect(await rows(failed.eventId)).toEqual([failed]);
  });

  it('serializes concurrent retries on a PostgreSQL row lock and resets the budget once', async () => {
    const failed = await seedFailed();
    const priorHistory = await history(failed.eventId);
    if (!pool) throw new Error('Integration pool was not initialized');
    const holder = await pool.connect();
    let responses: Promise<Response[]> | undefined;
    let blocked: number;
    try {
      await holder.query('BEGIN');
      await holder.query(
        'SELECT event_id FROM webhook_events WHERE event_id = $1 FOR UPDATE',
        [failed.eventId],
      );
      const before = Date.now();
      responses = Promise.all(
        [1, 1].map((expectedAttemptCount) =>
          retry(failed.eventId, { expectedAttemptCount }),
        ),
      );
      const deadline = before + 1_800;
      do {
        const {
          rows: [waiting],
        } = await pool.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%webhook_events%for update%'",
        );
        blocked = waiting.count;
        if (blocked >= 2) break;
        await delay(15);
      } while (Date.now() < deadline);
    } finally {
      await holder.query('ROLLBACK').finally(() => holder.release());
    }

    const result = await responses;
    expect(blocked).toBeGreaterThanOrEqual(2);
    expect(result?.map((response) => response.status).sort()).toEqual([
      202, 409,
    ]);
    const accepted = result?.find((response) => response.status === 202);
    await expect(accepted?.json()).resolves.toEqual({
      eventId: failed.eventId,
      accepted: true,
    });
    const [updated] = await rows(failed.eventId);
    expect(updated).toEqual({
      ...failed,
      status: 'pending',
      attemptsInCycle: 0,
      lastError: null,
      nextAttemptAt: updated.updatedAt,
      updatedAt: updated.updatedAt,
    });
    expect(updated.updatedAt.getTime()).toBeGreaterThan(
      failed.nextAttemptAt.getTime(),
    );
    expect(await history(failed.eventId)).toEqual(priorHistory);
    expect(
      (await retry(failed.eventId, { expectedAttemptCount: 1 })).status,
    ).toBe(409);
  });

  it('rejects delayed duplicate retries after a real worker exhausts the fresh cycle', async () => {
    const failed = await seedFailed();
    const priorHistory = await history(failed.eventId);
    expect(
      (await retry(failed.eventId, { expectedAttemptCount: 1 })).status,
    ).toBe(202);

    const config = new ConfigService<Environment, true>(
      validateEnvironment({
        DATABASE_URL: process.env.DATABASE_URL,
        WORKER_ID: 'manual-retry-worker',
        WORKER_POLL_MS: '15',
      }),
    );
    const database = new DatabaseService(config);
    const worker = new WorkerService(database, config);
    worker.onApplicationBootstrap();
    try {
      const deadline = Date.now() + 8_000;
      let [nextFailure] = await rows(failed.eventId);
      while (
        Date.now() < deadline &&
        (nextFailure.status !== 'failed' || nextFailure.attemptCount !== 2)
      ) {
        await delay(15);
        [nextFailure] = await rows(failed.eventId);
      }
      expect(nextFailure).toMatchObject({
        status: 'failed',
        attemptCount: 2,
        attemptsInCycle: 1,
      });
      expect(nextFailure.payload).toEqual(failed.payload);
      expect(nextFailure.maxAttempts).toBe(1);
      const nextHistory = await history(failed.eventId);
      expect(nextHistory[0]).toEqual(priorHistory[0]);
      expect(nextHistory[1]).toMatchObject({
        attemptNumber: 2,
        workerId: 'manual-retry-worker',
        result: 'failed',
      });
      expect(nextHistory).toHaveLength(2);

      expect(
        (await retry(failed.eventId, { expectedAttemptCount: 1 })).status,
      ).toBe(409);
      expect(await rows(failed.eventId)).toEqual([nextFailure]);
      expect(await history(failed.eventId)).toEqual(nextHistory);
    } finally {
      try {
        await worker.onModuleDestroy();
      } finally {
        await database.onApplicationShutdown();
      }
    }
  });
});
