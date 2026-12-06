import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

export const webhookStatus = pgEnum('webhook_status', [
  'pending',
  'processing',
  'retry_wait',
  'completed',
  'failed',
]);

export const attemptResult = pgEnum('attempt_result', [
  'running',
  'succeeded',
  'failed',
  'abandoned',
]);

export const webhookEvents = pgTable(
  'webhook_events',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    eventId: text('event_id').notNull().unique(),
    type: text('type').notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    status: webhookStatus('status').notNull().default('pending'),
    attemptCount: integer('attempt_count').notNull().default(0),
    attemptsInCycle: integer('attempts_in_cycle').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull(),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (event) => [
    check(
      'webhook_events_attempt_budget_check',
      sql`${event.attemptCount} >= 0
        AND ${event.attemptsInCycle} >= 0
        AND ${event.maxAttempts} > 0
        AND ${event.attemptsInCycle} <= ${event.attemptCount}
        AND ${event.attemptsInCycle} <= ${event.maxAttempts}`,
    ),
    check(
      'webhook_events_payload_object_check',
      sql`jsonb_typeof(${event.payload}) = 'object'`,
    ),
    index('webhook_events_due_idx')
      .on(event.nextAttemptAt, event.id)
      .where(sql`${event.status} IN ('pending', 'retry_wait')`),
    index('webhook_events_recovery_idx')
      .on(event.id)
      .where(sql`${event.status} = 'processing'`),
  ],
);

export const processingAttempts = pgTable(
  'processing_attempts',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    eventId: text('event_id')
      .notNull()
      .references(() => webhookEvents.eventId),
    attemptNumber: integer('attempt_number').notNull(),
    workerId: text('worker_id').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    result: attemptResult('result').notNull(),
    error: text('error'),
  },
  (attempt) => [
    unique('processing_attempts_event_ordinal_unique').on(
      attempt.eventId,
      attempt.attemptNumber,
    ),
    uniqueIndex('processing_attempts_one_running_idx')
      .on(attempt.eventId)
      .where(sql`${attempt.result} = 'running'`),
    check(
      'processing_attempts_positive_ordinal_check',
      sql`${attempt.attemptNumber} > 0`,
    ),
    check(
      'processing_attempts_finish_time_check',
      sql`(${attempt.result} = 'running') = (${attempt.finishedAt} IS NULL)`,
    ),
  ],
);

export const processedOrders = pgTable('processed_orders', {
  eventId: text('event_id')
    .primaryKey()
    .references(() => webhookEvents.eventId),
  orderId: text('order_id').notNull(),
  processedAt: timestamp('processed_at', { withTimezone: true }).notNull(),
});
